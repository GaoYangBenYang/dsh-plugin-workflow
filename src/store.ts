/**
 * Host 状态持久化实现。
 *
 * - `WorkflowStore` 有两个实现：`MemoryStore`（测试/嵌入场景，纯内存深拷贝）与 `FileStore`（DSH Host 默认，单个 JSON 文件 + 原子替换）。
 *   引擎只通过 `WorkflowStore.load()` / `save()` 与之交互，并在 `AsyncMutex` 锁内把整个 `StoreState` 快照串行落盘。
 * - 默认文件位置由 `plugin.ts` 组装：`<stateDir>/state.json`，`stateDir` 默认 `$DSH_HOME/dsh-plugin-workflow`（未设置时回退 `~/.dsh`）。
 * - `FileStore.load()`：文件不存在（ENOENT）→ 空状态；JSON 无法解析或 `schemaVersion !== 1` → 把原文件改名为
 *   `<file>.corrupt-<Date.now()>` 备份、warn，并返回空状态（不会静默丢失现场）；其它读错误原样抛出。
 * - `FileStore.save()`：先写同目录临时文件（`<file>.<pid>.<Date.now()>.tmp`）、`fsync` 后 `rename` 覆盖目标，避免读者看到半写 JSON；
 *   只有 rename 失败会清理临时文件并包装成 `store/write-failed`，更早的 mkdir/open/write/sync/close 失败原样抛出（临时文件可能残留）。
 * - 存储层只做浅层 schema 校验（根对象 + `schemaVersion`，五个集合缺失/非对象时回退空对象），不验证 run/trust/command 的深层形状。
 * - `AsyncMutex` 用于引擎内部串行化所有状态读改写与保存，防止异步 I/O 交错；`SystemClock` 为定时器提供可注入实现，
 *   并对 Node 定时器 `unref()`，避免残留的重试/超时告警阻止 Host 进程退出。
 */
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { WorkflowError } from './errors.js';
import type { Clock, StoreState, WorkflowStore } from './types.js';
import { errorCode, errorMessage, isPlainObject } from './util.js';

/**
 * 创建一份全新的空 `StoreState`（`schemaVersion: 1`，五个集合均为全新的空对象）。
 * 每次调用返回独立对象，避免多个引擎/存储实例共享同一个空表而被交叉修改。
 * 用于：首次加载（ENOENT）、损坏回退、引擎构造时的占位状态。
 * @returns 新的空状态快照
 */
export function emptyState(): StoreState {
  return {
    schemaVersion: 1,
    runs: {},
    audits: {},
    commands: {},
    trusts: {},
    workspaceAudits: {},
  };
}

/**
 * 把已解析的 JSON 值归一化为 `StoreState`。
 * 仅校验：值是非数组普通对象且 `schemaVersion === 1`；否则抛错（由 `load` 捕获并走损坏备份路径）。
 * 五个集合各自检查是否为普通对象，不是则回退为空对象；未知顶层字段被丢弃，集合内元素不做形状校验。
 * 返回新对象，不复用入参顶层引用；集合值直接复用已解析的引用（调用方随后在内存中修改状态）。
 * @param value `JSON.parse` 的结果
 * @returns 结构完整的 `StoreState`
 * @throws {Error} 根不是普通对象或 schemaVersion 不受支持
 */
function parseStoredState(value: unknown): StoreState {
  if (!isPlainObject(value) || value.schemaVersion !== 1) {
    throw new Error('unsupported workflow store schemaVersion');
  }
  const initial = emptyState();
  const readObject = <T>(key: keyof StoreState): Record<string, T> => {
    const candidate = value[key];
    return isPlainObject(candidate) ? (candidate as Record<string, T>) : (initial[key] as Record<string, T>);
  };
  return {
    schemaVersion: 1,
    runs: readObject('runs'),
    audits: readObject('audits'),
    commands: readObject('commands'),
    trusts: readObject('trusts'),
    workspaceAudits: readObject('workspaceAudits'),
  };
}

/**
 * 内存存储（测试/纯内存运行）：不接触文件系统，保留完整状态副本。
 * - `value`：当前“持久化”的状态；构造函数会对传入初始值做 `structuredClone`，调用方之后修改入参不会影响存储。
 * - `saves`：`save` 被成功调用的次数；测试用它断言命令/驱动是否按预期落盘（例如失败命令回滚后是否保存）。
 * - `load`/`save` 都通过 `structuredClone` 与调用方隔离：读出的对象可自由修改而不影响存储，保存时也复制传入快照。
 *   适合模拟“重启”（新建实例或重新 load），但不能模拟 JSON 序列化丢弃 undefined/函数等行为。
 */
export class MemoryStore implements WorkflowStore {
  /** 当前存储中的完整状态（深拷贝隔离）。 */
  value: StoreState;
  /** 成功调用 `save` 的累计次数；供测试断言持久化时机。 */
  saves = 0;

  /**
   * @param initial 初始状态；会被深拷贝，之后修改原对象不会影响存储
   */
  constructor(initial: StoreState = emptyState()) {
    this.value = structuredClone(initial);
  }

  /**
   * 返回当前状态的深拷贝，调用方可直接修改结果。
   * @returns 与存储隔离的状态副本
   */
  async load(): Promise<StoreState> {
    return structuredClone(this.value);
  }

  /**
   * 用传入状态的深拷贝整体替换当前状态，并递增 `saves`。
   * @param state 新的完整状态快照
   */
  async save(state: StoreState): Promise<void> {
    this.value = structuredClone(state);
    this.saves += 1;
  }
}

/**
 * 文件存储（Host 默认实现）：把完整 `StoreState` 以格式化 JSON（2 空格缩进）保存到一个文件。
 * 读路径：ENOENT → 空状态；JSON 解析失败 / 根形状非法 / `schemaVersion !== 1` → 将原文件改名为
 * `<file>.corrupt-<Date.now()>`（尽力而为，改名失败忽略）并调用 `warn`，然后返回空状态；其它读取错误（如权限）上抛。
 * 写路径：递归建目录 → 写同目录临时文件 → `fsync` → close → `rename` 原子替换；rename 失败时删除临时文件并抛 `store/write-failed`。
 * 并发：多个写入者同时保存会各自生成带 pid+时间戳的临时文件，最后 rename 的胜出；引擎侧用 `AsyncMutex` 保证单写者顺序。
 * @remarks 本地文件不提供跨进程事务或目录 fsync；`save` 只有 rename 失败会被包装成 `store/write-failed`。
 */
export class FileStore implements WorkflowStore {
  /** 状态文件的绝对/相对路径（由 `plugin.ts` 组装为 `<stateDir>/state.json`）。 */
  readonly file: string;
  /** 损坏/回退告警回调（插件注入为带 `workflow:` 前缀的 `logger.warn`）；默认空操作，方便测试静默。 */
  private readonly warn: (message: string) => void;

  /**
   * @param file 目标状态文件路径（父目录不存在时会在 save 时递归创建）
   * @param options.warn 读取到损坏状态时的告警回调，默认忽略
   */
  constructor(file: string, options: { warn?: (message: string) => void } = {}) {
    this.file = file;
    this.warn = options.warn ?? (() => {});
  }

  /**
   * 读取并解析状态文件。
   * - 文件不存在（ENOENT）：视为首次运行，返回 `emptyState()`；
   * - 读取失败（非 ENOENT）：原样抛出（不吞掉权限/IO 问题）；
   * - 内容损坏、根形状非法或版本不匹配：把文件改名为 `<file>.corrupt-<Date.now()>` 备份（失败则忽略），调用 `warn`，
   *   返回 `emptyState()`，让 Host 以空状态启动而不是卡死；后续成功保存会创建新文件。
   * @returns 解析并归一化后的状态快照
   */
  async load(): Promise<StoreState> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return emptyState();
      throw error;
    }
    try {
      return parseStoredState(JSON.parse(text) as unknown);
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      await rename(this.file, backup).catch(() => {});
      this.warn(`workflow store was unreadable and moved to ${backup}: ${errorMessage(error)}`);
      return emptyState();
    }
  }

  /**
   * 原子地整体写入状态：父目录递归创建 → 写临时文件 → `fsync` 数据 → close → rename 覆盖目标。
   * 临时文件名包含 pid 与毫秒时间戳，降低并发写碰撞概率；rename 在同一目录内进行，读者只会看到旧的完整文件或新的完整文件。
   * 失败语义：仅 rename 失败时删除临时文件并抛出 `WorkflowError('store/write-failed', ...)`；
   *   mkdir/open/writeFile/sync/close 失败保持原始错误向上抛出（可能残留 `.tmp` 文件，需人工/后续清理）。
   * 注意：未对父目录执行 fsync，断电级持久性依赖文件系统；`fsync` 只保证数据在 rename 前刷入文件。
   * 引擎在锁内调用本方法，保存的是整份状态（含审计链与命令幂等表），因此一次保存即一个一致快照。
   * @param state 要持久化的完整状态快照
   * @throws {WorkflowError} rename 覆盖目标失败时（code `store/write-failed`）
   */
  async save(state: StoreState): Promise<void> {
    const dir = path.dirname(this.file);
    await mkdir(dir, { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(temp, 'w');
    try {
      await handle.writeFile(JSON.stringify(state, null, 2), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true });
      throw new WorkflowError('store/write-failed', `Could not commit workflow store: ${errorMessage(error)}`);
    }
  }
}

/**
 * 简单异步互斥队列：把并发的 `run(fn)` 调用按调用顺序串行执行。
 * 实现为 promise 尾链：每个任务排在前一个任务（无论成功失败）之后开始；任务自身的结果/异常返回给它的调用者，
 * 内部尾链吞掉异常，因此一次失败不会阻断后续任务（后续任务仍会执行）。
 * 队列是 FIFO；`fn` 即使在队列空闲时也会在微任务中异步启动。不可重入：任务内部再次 `run` 会排到当前任务之后，
 * 若在任务内 await 同一个 mutex 的 `run` 会自我死锁，调用方需避免。
 * 引擎用同一把锁包住“读状态 → 改状态 → save”的完整临界区，避免驱动循环、RPC 命令与定时器回调交错。
 */
export class AsyncMutex {
  /** 队尾 promise；永远处于已解决状态（任务失败被转换为 undefined），用于串联下一个任务。 */
  #tail: Promise<void> = Promise.resolve();

  /**
   * 排队执行 `fn`。
   * @param fn 待串行执行的同步或异步函数
   * @returns 与 `fn` 结果/异常一致的 promise（异常只影响本次调用者，不影响队列后续任务）
   */
  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * 基于真实系统时间的 `Clock` 实现。
 * `setTimeout` 对返回的 Node 定时器调用 `unref()`：引擎为每个活跃 Run 安排重试/超时告警，若这些定时器保持引用，
 * 插件卸载或 Host 关闭后残留的告警会阻止 Node 事件循环退出；`unref` 让进程可以正常结束（引擎 `dispose` 也会主动清理）。
 */
export class SystemClock implements Clock {
  /** 当前 Unix 毫秒时间戳。 */
  now(): number {
    return Date.now();
  }

  /**
   * 安排一个不阻止进程退出的定时器。
   * @param callback 到期回调
   * @param ms 延迟毫秒数
   * @returns Node 定时器句柄（对上层类型隐藏为 unknown）
   */
  setTimeout(callback: () => void, ms: number): NodeJS.Timeout {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  }

  /**
   * 取消 `setTimeout` 返回的句柄；非句柄值由 Node 忽略。
   * @param handle 之前返回的定时器句柄
   */
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout);
  }
}
