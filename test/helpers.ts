/**
 * 工作流自动化测试的公共夹具。
 *
 * 设计目标：不启动真实 DSH 运行时、不依赖真实时钟和磁盘持久化目录，只替换边界依赖，
 * 让真实的 WorkflowEngine / GateRunner / validateWorkflowSource 等生产代码参与测试。
 *
 * 夹具组成与真实实现的对应关系：
 * - FakeClock + FakeSessions：模拟会话适配边界（src/types.ts 的 SessionAdapter）。
 *   FakeSessions 不创建真实 Agent，而是用内存事件日志和可注入 hooks 复现 DSH 的会话状态
 *   （active/running/queue/pendingInput）与 turn 事件，供引擎对账和崩溃恢复测试使用。
 * - MemoryStore：替代 FileStore，读写完整 StoreState（runs/audits/commands/trusts/workspaceAudits）
 *   的深拷贝；恢复测试通过 structuredClone 快照在“进程重启”后重建引擎。
 * - GateRunner（默认真实实现）：产物门禁真实读取临时工作区文件、计算 sha256、运行 JSON Schema；
 *   命令门禁真实通过非交互 shell 执行子进程。恢复测试中会替换为可注入故障的 GateExecutor。
 * - 临时工作区：makeWorkspace() 在 os.tmpdir() 下用 mkdtemp 创建独立目录，并预建
 *   `.dsh-plugin-workflow/workflows` 与 `.dsh-plugin-workflow/roles`；每个测试使用自己的目录，
 *   通过 node:test 的 t.after 清理，测试之间不共享文件系统状态。
 *
 * 时间与异步语义（维护测试时最重要）：
 * 引擎的命令提交与后台驱动（kick → queueMicrotask → _driveOnce）都在 Promise/microtask 中推进，
 * 重试退避与阶段超时则依赖注入的 Clock 定时器。因此：
 * - 测试用 waitFor 轮询真实时间，等待后台驱动达到某个可观察状态；
 * - 用到 FakeClock 的场景必须显式 `await clock.advance(ms)`；FakeClock 会按到期时间触发定时器，
 *   并在每次触发后 flush microtask，使引擎的 kick/drive 链在正确的假时间点运行；
 * - sleep 使用真实定时器，只用于给后台驱动“让出时间窗口”（例如断言某个动作“尚未发生”）。
 *
 * 每个测试显式构造并清理自己的夹具，夹具本身不做跨测试的状态重置。
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { WorkflowEngine } from '../src/engine.js';
import { GateRunner } from '../src/gate-runner.js';
import { MemoryStore } from '../src/store.js';
import type {
  Clock,
  CreateSessionRequest,
  GateExecutor,
  ModelOverride,
  PromptSessionRequest,
  SessionAdapter,
  SessionEvent,
  SessionStateLike,
  StageDef,
  StoreState,
  WorkflowDefinitionV1,
} from '../src/types.js';
import { errorMessage } from '../src/util.js';

/**
 * 生成一次性的命令幂等键（commandId）。
 *
 * 引擎以 commandId 为键缓存命令结果，并在同一 commandId 被复用于其他方法/工作区时以
 * `command/conflict` 拒绝。测试默认每次调用生成新 id；只有专门验证重放/冲突的用例才复用同一个 id。
 * @returns 形如 `cmd_<随机十六进制>` 的唯一命令 id。
 */
export function cmd(): string {
  return `cmd_${randomUUID()}`;
}

/**
 * 真实（墙上时钟）等待，不受 FakeClock 影响。
 *
 * 用于 waitFor 的轮询间隔，以及需要让后台 microtask 驱动产生副作用后再断言“没有发生某事”的
 * 短等待（例如等待 30–40ms 后确认没有提前派发、没有创建下游会话）。
 * @param ms 毫秒数。
 * @returns 等待完成后 resolve 的 Promise。
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 轮询等待某个条件成立，超时抛出带 label 与最后一次异常的 Error。
 *
 * 引擎的 startRun/approveGate 等命令只负责提交状态并触发后台驱动，会话创建、prompt、对账、
 * 门禁推进发生在其后的微任务里；所以测试先 waitFor 可观察条件，再断言持久化状态。
 * 谓词抛出的异常会被暂存并继续重试，直到超时后附带显示。
 * @param predicate 每次轮询执行的同步或异步判定函数；返回 true 表示条件达成。
 * @param options.timeout 真实时间超时（默认 3000ms），不是假时钟时间。
 * @param options.interval 两次轮询之间的真实等待（默认 10ms）。
 * @param options.label 超时错误中用于定位失败场景的标签。
 * @returns 条件成立时 resolve 的 Promise；超时 reject。
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeout = 3000, interval = 10, label = 'condition' }: { timeout?: number; interval?: number; label?: string } = {},
): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeout) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${errorMessage(lastError)}` : ''}`);
}

/**
 * 冲刷当前已排队的 microtask 与一轮 setImmediate 宏任务，让后台驱动推进到下一个等待点。
 *
 * 引擎的 kick() 用 queueMicrotask 启动，驱动链中又有多处 await（读写会话、保存 store 等）。
 * 这里先连续 await 6 次 Promise.resolve() 推进微任务，再让出到 setImmediate 之后继续推进微任务，
 * 使一次定时器回调触发的引擎工作尽量跑完。它不会等待真实 I/O 或真实定时器完成，也不替代 waitFor。
 * @returns 冲刷完成后的 Promise。
 */
export async function flush(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

/**
 * FakeClock 内部登记的定时器条目。
 * at 是假时钟绝对时间（毫秒，与 nowIso 使用的 epoch 对齐）；id 单调递增，用于同一到期时刻的稳定顺序。
 */
interface FakeTimer {
  /** 注册时分配的单调递增 id；同一到期时刻按 id 升序触发（FIFO）。 */
  id: number;
  /** 到期时的假时钟绝对时间（毫秒）。 */
  at: number;
  /** 到期时同步执行的回调；引擎在这里调用 kick()。 */
  fn: () => void;
}

/**
 * 可控的假时钟，实现引擎使用的 Clock 接口（now/setTimeout/clearTimeout）。
 *
 * 引擎只在两类地方注册定时器：retry_wait 的下一次重试时间，以及 running 阶段每
 * min(1000ms, 剩余超时) 的看门狗/超时检查（见 engine._rescheduleAlarms）。FakeClock
 * 把这些定时器放进内存表，由测试显式推进，因此可以精确断言“到 retryAt 之前不重试”、
 * “恰好到 retryAt 才重试”和阶段超时边界，而无需真实 sleep。
 *
 * 默认起点固定为 2026-01-01T00:00:00.000Z，使 run/attempt 的 ISO 时间戳可预测；
 * 时间只由 advance 改变，now() 本身不会自动流逝。
 */
export class FakeClock implements Clock {
  /** 当前假时间（epoch 毫秒）。 */
  time: number;
  /** 下一个定时器 id；从 1 开始。 */
  nextId: number;
  /** 尚未触发的定时器表，键为 id。 */
  timers: Map<number, FakeTimer>;

  /**
   * @param start 初始假时间，默认 2026-01-01T00:00:00.000Z。
   */
  constructor(start = Date.UTC(2026, 0, 1, 0, 0, 0)) {
    this.time = start;
    this.nextId = 1;
    this.timers = new Map();
  }

  /**
   * @returns 当前假时间（epoch 毫秒）；引擎通过 nowIso 转成 ISO 字符串时间戳。
   */
  now(): number {
    return this.time;
  }

  /**
   * 注册一次性定时器；delay 为负数时按 0 处理（已在过去/立即到期）。
   * @param fn 到期回调（引擎用来 kick(runId)）。
   * @param delay 相对当前假时间的毫秒延迟。
   * @returns 定时器 id，可传回 clearTimeout 取消。
   */
  setTimeout(fn: () => void, delay: number): number {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.time + Math.max(0, delay), fn });
    return id;
  }

  /**
   * 取消指定 id 的定时器；对不存在的句柄是安全的空操作。
   * @param handle setTimeout 返回的 id。
   */
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /**
   * 将假时间向前推进 ms 毫秒，并按“到期时间升序、同一时刻按注册 id 升序”逐个触发定时器。
   *
   * 触发每个定时器时先把 this.time 设为该定时器的到期时刻（不是最终目标时间），删除该条目
   * （一次性语义）后执行回调，再 await flush()，让回调触发的引擎 kick/_driveOnce 链在正确的
   * 假时间点上读取 clock.now()、评估 retryAt/超时并可能注册新的定时器。因此同一批 advance 中，
   * 引擎新注册且仍在目标范围内的定时器也会被触发。所有到期定时器处理完后，把时间设为
   * start+ms 并再 flush 一次。
   *
   * 注意：advance 不会推进真实定时器（sleep/waitFor/node:test 超时仍按真实时间）；
   * 回调本身抛出的同步异常会从 advance 传出。
   * @param ms 相对当前假时间要推进的毫秒数。
   * @returns 全部到期定时器触发并冲刷完 microtask 后 resolve 的 Promise。
   */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      const next = [...this.timers.values()]
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!next) break;
      this.timers.delete(next.id);
      this.time = next.at;
      next.fn();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

/**
 * FakeSessions 暴露给引擎的会话运行时状态，结构对应 SessionStateLike（src/types.ts）。
 * 引擎只使用 running/queue/pendingInput 判断稳定空闲（isSessionStableIdle），
 * 并在取消/恢复路径用 active||running 判断是否需要发送取消 IPC。
 */
export interface FakeSessionState {
  /** 事件游标；初始 -1，模拟 DSH 状态快照中的 cursor 字段（当前引擎未使用）。 */
  cursor: number;
  /** Agent 是否存活；真实 DSH 的空闲 Agent 仍为 active=true，取消后为 false。 */
  active: boolean;
  /** 当前是否正在处理 turn；进行中为 true，轮次结束后为 false。 */
  running: boolean;
  /** 排队中的 turn；FakeSessions 始终为空数组，稳定空闲要求其长度为 0。 */
  queue: unknown[];
  /** 待处理的输入（如人工批准/追加输入）；FakeSessions 始终为空数组，非空视为不空闲。 */
  pendingInput: string[];
}

/**
 * FakeSessions 中一个会话的全部内存状态：
 * - events 是可追加的事件日志（user/message、turn/start、turn/end），引擎通过 readEvents 读取它做对账；
 * - nextSeq 保证事件 seq 单调递增，baselineSeq/turn 关联依赖该序号；
 * - state 通过 getState 返回克隆，用于稳定空闲判定；
 * - turn 记录已发出的最大 turn 号。
 */
export interface FakeSessionRecord {
  /** 会话 id（等于引擎预分配的 sessionId）。 */
  id: string;
  /** 下一条事件的 seq；从 0 开始递增。 */
  nextSeq: number;
  /** 会话事件日志，按追加顺序保存；readEvents 返回其深拷贝。 */
  events: SessionEvent[];
  /** 运行时状态；completeTurn/cancel 会修改它。 */
  state: FakeSessionState;
  /** 已产生的最大 turn 编号；completeTurn 默认在其上加 1。 */
  turn: number;
}

/**
 * 夹具的可注入钩子，在 FakeSessions 执行 create/prompt 的关键位置被 await 调用。
 *
 * 这些钩子用两种方式模拟真实故障：
 * 1. 直接抛错，使引擎在“副作用前后”的不同窗口失败；
 * 2. 在抛错前记录 `structuredClone(store.value)` 快照，供 recovery.test.ts 重启引擎。
 *
 * 与引擎状态机的对应关系（崩溃窗口）：
 * - beforeCreate：create 调用已计数/记录，但会话尚未加入 sessions 表 → 引擎持久化的
 *   只是 creating 意图（C1）。afterCreate：会话已加入表，但引擎还未写入确认状态（C2）。
 * - beforePrompt：prompt 已计数/记录，但会话日志里还没有 user/message → 引擎状态仍是
 *   dispatching（C3）。afterPrompt：user/message 与 active/running 状态已写入，但引擎还
 *   未记录 acceptedAt（C4）。
 * 钩子可以返回 Promise；抛错会被 FakeSessions 传播给引擎。
 */
export interface FakeSessionHooks {
  /** 在 create 开始后、会话写入 sessions 表之前调用。 */
  beforeCreate?: (options: CreateSessionRequest) => unknown;
  /** 在会话已写入 sessions 表之后、create 返回之前调用。 */
  afterCreate?: (options: CreateSessionRequest) => unknown;
  /** 在 prompt 计数/记录之后、追加 user/message 并置 active/running 之前调用。 */
  beforePrompt?: (request: PromptSessionRequest) => unknown;
  /** 在 user/message 已追加且 active/running 已置位之后、prompt 返回之前调用。 */
  afterPrompt?: (request: PromptSessionRequest) => unknown;
}

/**
 * FakeSessions.completeTurn 的参数：模拟一次 DSH turn 的开始与结束。
 * 默认 reason 为 { kind: 'completed' }；引擎仅在 kind === 'completed' 时才进入门禁，
 * 其他 reason（例如 error）会让阶段进入 waiting_attention。
 */
export interface CompleteTurnOptions {
  /** 写入 turn/end 事件的 reason；默认 { kind: 'completed' }。 */
  reason?: { kind?: string; [key: string]: unknown };
  /** 结束时是否把会话置为稳定空闲（默认 true）：running=false、queue/pendingInput 清空，active 保持 true。 */
  idle?: boolean;
  /** 指定 turn 编号；缺省为 session.turn + 1。用于需要固定 turn 关联的测试。 */
  turnNumber?: number;
}

/**
 * 内存版 SessionAdapter，替代真实 DshSessionAdapter 主持引擎测试。
 *
 * 它模拟真实 DSH 适配层中与引擎状态机相关的部分，而不是完整 DSH：
 * - create/ensureModel/prompt/cancel/getState/readEvents/hasSession/checkPreset 全部在内存完成；
 * - create 以调用方预分配的 sessionId 为键建记录；prompt 追加 user/message 并置 active/running；
 * - completeTurn 追加成对的 turn/start、turn/end 事件，并按真实 DSH 语义把空闲会话保持为
 *   active=true 但 running=false、队列与 pendingInput 为空，使 isSessionStableIdle 返回 true；
 * - 通过 onEvent 回调把每个事件同步桥接到 WorkflowEngine.handleSessionEvent，驱动对账。
 *
 * 与真实适配层的差异（维护断言时需注意）：
 * - 不校验 workspaceId/cwd/agentPreset/model，也没有实现 ensureCwd；模型覆盖只体现在
 *   supportsModelOverride=true 和 no-op 的 ensureModel 上；
 * - prompt 不会按 requestId 去重，也不会校验会话是否已有运行中的 turn：重复派发检测由引擎的
 *   baselineSeq + promptMarker 对账负责，测试通过 promptRecords/事件日志验证“至多一次”；
 * - 会话在“重启”后仍保留在同一个 FakeSessions 实例中，代表 DSH 侧持久存在的会话日志；
 *   清空 hooks 或设置 onEvent=null 是 recovery 测试控制故障注入/旧引擎桥接的手段。
 */
export class FakeSessions implements SessionAdapter {
  /** 驱动会话事件时间戳的假时钟。 */
  clock: FakeClock;
  /** 会话记录表；key 为 sessionId。 */
  sessions: Map<string, FakeSessionRecord>;
  /** create 调用总次数（含失败/抛错的调用）；恢复测试常断言它不增加。 */
  createCalls: number;
  /** prompt 调用总次数（含钩子抛错的调用）。 */
  promptCalls: number;
  /** cancel 调用过的 sessionId 列表（按调用顺序）。 */
  cancelCalls: string[];
  /** 每次 create 的请求参数副本。 */
  createRecords: CreateSessionRequest[];
  /** 每次 prompt 的请求参数副本（仅 sessionId/requestId/text）。 */
  promptRecords: PromptSessionRequest[];
  /** 每次 ensureTitle 实际写入的新标题（相同 sessionId 重复相同标题会被去重，模拟用户标题的幂等语义）。 */
  titleCalls: Array<{ sessionId: string; title: string }>;
  /** sessionId → 已应用的用户标题；单独保存以免向事件流插入 session/title 事件改变既有 seq 断言。 */
  sessionTitles: Map<string, string>;
  /** 当前故障注入钩子；恢复测试在重启前会清空。 */
  hooks: FakeSessionHooks;
  /** 是否声明支持按阶段覆盖模型；true 使定义校验不会报 model/unsupported。 */
  supportsModelOverride: boolean;
  /** 事件桥接回调；createEngine 会把它接到新引擎，恢复测试在重建前可能置 null 断开旧引擎。 */
  onEvent: ((sessionId: string, event: SessionEvent) => void) | null;

  /** 初始化空的会话表、计数器与钩子。 */
  constructor(clock: FakeClock) {
    this.clock = clock;
    this.sessions = new Map();
    this.createCalls = 0;
    this.promptCalls = 0;
    this.cancelCalls = [];
    this.createRecords = [];
    this.promptRecords = [];
    this.titleCalls = [];
    this.sessionTitles = new Map();
    this.hooks = {};
    this.supportsModelOverride = true;
    this.onEvent = null;
  }

  /**
   * 构造一个空白会话记录：无事件、cursor=-1、active/running=false、turn=0。
   * @param id 预分配的会话 id。
   * @returns 尚未登记到 sessions 表的新记录。
   */
  newSession(id: string): FakeSessionRecord {
    return {
      id,
      nextSeq: 0,
      events: [],
      state: { cursor: -1, active: false, running: false, queue: [], pendingInput: [] },
      turn: 0,
    };
  }

  /**
   * 预先登记一个空白会话，模拟 DSH 中已存在但尚未收到 prompt 的会话。
   * 用于需要 hasSession 返回 true 但事件日志为空的场景（例如恢复时复用已有会话）。
   * @param id 会话 id。
   */
  seedBlank(id: string): void {
    this.sessions.set(id, this.newSession(id));
  }

  /**
   * 取出会话记录；不存在时抛出带 code='session/not-found' 的错误，模拟适配器错误码。
   * @param id 会话 id。
   * @returns 对应的可变记录。
   */
  require(id: string): FakeSessionRecord {
    const session = this.sessions.get(id);
    if (!session) {
      const error = new Error(`Session ${id} not found`);
      throw Object.assign(error, { code: 'session/not-found' });
    }
    return session;
  }

  /**
   * 定义校验时的 agentPreset 可用性检查；夹具恒返回 true，因此测试定义里出现任何 preset
   * 都不会触发 preset/unresolvable（除非用例另行覆盖）。
   * @param _id 预设 id（忽略）。
   * @returns 恒为 true。
   */
  async checkPreset(_id: string): Promise<boolean> {
    return true;
  }

  /**
   * 判断会话是否在内存会话表中；只检查存在性，不读取持久化服务。
   * 恢复逻辑据此决定是创建新会话还是复用预分配的 sessionId（C1/C2）。
   * @param id 会话 id。
   * @returns 已登记时为 true。
   */
  async hasSession(id: string): Promise<boolean> {
    return this.sessions.has(id);
  }

  /**
   * 模拟会话创建：计数并记录请求，随后按钩子→建表→钩子的顺序执行。
   * - beforeCreate 在会话入表前运行，抛错可模拟“意图已持久化但 create 未完成”（C1）；
   * - 若 sessions 中尚无该 id 才创建空白记录，因此同一 id 的重复 create 不会产生第二个会话；
   * - afterCreate 在入表后运行，抛错模拟“会话已创建但引擎未确认”（C2）。
   * 注意：与真实 DshSessionAdapter 不同，这里直接信任调用方传入的 sessionId，不调用
   * sessionController，也不校验 workspaceId 与 cwd 互斥。
   * @param options 引擎下发的创建请求（sessionId/workspaceId/cwd/agentPreset/model）。
   * @returns 包含预分配 sessionId 的结果。
   */
  async create(options: CreateSessionRequest): Promise<{ sessionId: string }> {
    this.createCalls += 1;
    this.createRecords.push(options);
    if (this.hooks.beforeCreate) await this.hooks.beforeCreate(options);
    if (!this.sessions.has(options.sessionId)) {
      this.sessions.set(options.sessionId, this.newSession(options.sessionId));
    }
    if (this.hooks.afterCreate) await this.hooks.afterCreate(options);
    return { sessionId: options.sessionId };
  }

  /**
   * 空操作：夹具不模拟模型选择。真实适配器的 ensureModel 会在此对仍为空白、尚无 user/message
   * 的会话重新应用模型覆盖，以闭合“创建后、选模型前”崩溃窗口（本测试套件未直接覆盖该方法）。
   * @param _sessionId 会话 id（忽略）。
   * @param _model 模型覆盖（忽略）。
   */
  async ensureModel(_sessionId: string, _model: ModelOverride | undefined): Promise<void> {
    // Model overrides are not simulated by the fake adapter.
  }

  /**
   * 模拟阶段会话标题写入（真实适配器对应 `sessionController.rename` 的用户标题事件）。
   *
   * 仅记录 titleCalls/sessionTitles，不向 events 追加 `session/title` 事件：既有恢复/事件
   * 断言依赖 FakeSessions 的事件序号，直接插入标题事件会改变基线 seq。重复应用同一标题
   * 时跳过，模拟真实适配器“已有用户标题则不重复写入”的幂等行为。
   * @param sessionId 目标会话 id。
   * @param title 引擎约定的会话标题（`<工作流名>_<阶段名>`）。
   */
  async ensureTitle(sessionId: string, title: string): Promise<void> {
    if (this.sessionTitles.get(sessionId) === title) return;
    this.sessionTitles.set(sessionId, title);
    this.titleCalls.push({ sessionId, title });
  }

  /**
   * 模拟发送任务 prompt：计数、记录请求、执行 beforePrompt、追加 user/message 事件并把
   * 会话置为 active/running，最后执行 afterPrompt 并返回 accepted。
   * - beforePrompt 抛错时事件尚未写入日志，对应 C3（dispatching 意图已持久化、prompt 未生效）；
   * - afterPrompt 抛错时 user/message 已持久化、状态已变为运行中，但引擎来不及写 acceptedAt，对应 C4。
   * 不按 requestId 去重；重复调用会追加新的 user/message 与新的 promptRecords 条目，
   * 因此测试可通过日志中带 promptMarker 的 user/message 数量验证至多派发一次。
   * @param request 引擎的 prompt 请求（sessionId/requestId/text）。
   * @returns 受理结果 { accepted: true }。
   */
  async prompt({ sessionId, requestId, text }: PromptSessionRequest): Promise<{ accepted: true }> {
    this.promptCalls += 1;
    this.promptRecords.push({ sessionId, requestId, text });
    if (this.hooks.beforePrompt) await this.hooks.beforePrompt({ sessionId, requestId, text });
    const session = this.require(sessionId);
    session.events.push({
      type: 'user/message',
      seq: session.nextSeq++,
      time: this.clock.now(),
      data: { role: 'user', content: [{ type: 'text', text }] },
    });
    session.state.active = true;
    session.state.running = true;
    if (this.hooks.afterPrompt) await this.hooks.afterPrompt({ sessionId, requestId, text });
    return { accepted: true };
  }

  /**
   * 返回会话状态的深拷贝，避免引擎/测试直接修改内部状态。
   * @param sessionId 会话 id。
   * @returns 当前 active/running/queue/pendingInput/cursor 的克隆。
   */
  async getState(sessionId: string): Promise<FakeSessionState> {
    return structuredClone(this.require(sessionId).state);
  }

  /**
   * 返回事件日志的深拷贝（模拟 DSH 的 snapshotEvents 语义，读取不会暴露可变数组）。
   * @param sessionId 会话 id。
   * @returns 按 seq 顺序排列的事件副本。
   */
  async readEvents(sessionId: string): Promise<SessionEvent[]> {
    return structuredClone(this.require(sessionId).events);
  }

  /**
   * 模拟取消：记录 sessionId，若会话存在则置 active=false、running=false，并返回 accepted。
   * 即使会话不存在也会记入 cancelCalls，便于断言恢复路径是否尝试发送取消 IPC。
   * @param sessionId 会话 id。
   * @returns 受理结果 { accepted: true }。
   */
  async cancel(sessionId: string): Promise<{ accepted: true }> {
    this.cancelCalls.push(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) {
      session.state.active = false;
      session.state.running = false;
    }
    return { accepted: true };
  }

  /**
   * 模拟一轮 turn 完成：依次追加 turn/start 与 turn/end 事件，并分别通过 onEvent 通知引擎。
   *
   * 事件先入日志再回调；默认 idle=true 时，在 turn/end 入日志后把会话置为：
   * active=true（真实 DSH Agent 空闲时仍存活）、running=false、queue=[]、pendingInput=[]，
   * 这正是引擎 isSessionStableIdle 判定“可以进入门禁”的条件。若 idle=false，则保留
   * 之前的状态（通常 running 仍为 true），用于验证引擎不会在会话尚有活动/排队工作时推进。
   * 回调触发引擎 kick 并以微任务对账；start 与 end 事件都会触发，但引擎只有在看到
   * 匹配的 turn/end 且 reason.kind === 'completed'、会话稳定空闲后才进入 waiting_gate。
   * @param sessionId 会话 id。
   * @param options.reason turn/end 的 reason，默认 { kind: 'completed' }。
   * @param options.idle 是否将会话置为稳定空闲，默认 true。
   * @param options.turnNumber 指定 turn 编号；缺省递增 session.turn。
   */
  completeTurn(sessionId: string, { reason = { kind: 'completed' }, idle = true, turnNumber }: CompleteTurnOptions = {}): void {
    const session = this.require(sessionId);
    const turn = turnNumber ?? session.turn + 1;
    session.turn = Math.max(session.turn, turn);
    const startEvent: SessionEvent = {
      type: 'turn/start',
      seq: session.nextSeq++,
      time: this.clock.now(),
      data: { turn },
    };
    session.events.push(startEvent);
    // 事件先写入日志再回调：onEvent 同步触发引擎 handleSessionEvent → kick，微任务稍后读取日志。
    this.onEvent?.(sessionId, startEvent);
    const endEvent: SessionEvent = {
      type: 'turn/end',
      seq: session.nextSeq++,
      time: this.clock.now(),
      data: { turn, reason },
    };
    session.events.push(endEvent);
    if (idle) {
      // A live DSH Agent remains `active` while idle; only `running` and the
      // inbox emptiness describe driver quiescence.
      // 清空 queue/pendingInput 并置 running=false 是稳定空闲判定的必要条件；active 保持 true。
      session.state.active = true;
      session.state.running = false;
      session.state.queue = [];
      session.state.pendingInput = [];
    }
    this.onEvent?.(sessionId, endEvent);
  }

  /**
   * 语义别名：完成该会话最新的一轮 turn。当前实现直接调用 completeTurn，
   * 不校验 turn 是否对应当前尝试；保留独立名称让测试意图（“结束最新回合”）更清晰。
   * @param sessionId 会话 id。
   * @param options 与 completeTurn 相同。
   */
  completeLatest(sessionId: string, options: CompleteTurnOptions = {}): void {
    this.completeTurn(sessionId, options);
  }
}

/**
 * 测试工作区描述：引擎的 WorkspaceInfo 形状加上真实临时目录 root。
 * id 固定为 ws_test，与 createEngine 的 resolveWorkspace 及多数命令参数中的 workspaceId 对应。
 */
export interface TestWorkspace {
  /** 工作区 id；夹具固定为 ws_test。 */
  id: string;
  /** 展示名称。 */
  title: string;
  /** 临时工作区绝对路径；YAML、角色文件、门禁产物和结果文件都写在这里。 */
  root: string;
}

/**
 * 创建每个测试独占的临时工作区：
 * - 用 mkdtemp 在 os.tmpdir() 下生成唯一目录（前缀 dsh-workflow-test-）；
 * - 预建 `.dsh-plugin-workflow/workflows` 与 `.dsh-plugin-workflow/roles`，匹配引擎/校验器期望的布局；
 * - 返回固定 id=ws_test 的 TestWorkspace，供 createEngine 的 resolveWorkspace 命中。
 * 夹具不自动清理目录；调用方需通过 t.after(() => rm(root, { recursive: true, force: true })) 回收。
 * @returns 已创建目录的测试工作区。
 */
export async function makeWorkspace(): Promise<TestWorkspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-workflow-test-'));
  await mkdir(path.join(root, '.dsh-plugin-workflow', 'workflows'), { recursive: true });
  await mkdir(path.join(root, '.dsh-plugin-workflow', 'roles'), { recursive: true });
  return {
    id: 'ws_test',
    title: 'Test workspace',
    root,
  };
}

/**
 * 构造默认的两阶段演示工作流定义（id=demo），作为多数测试的基线：
 * - 输入 requirement、slug 均为必填文本，slug 带 `^[a-z0-9][a-z0-9-]{0,63}$` 校验；
 * - design 阶段：角色 designer，产物门禁 docs/{{input.slug}}-design.md 与规范路径的 result.json，
 *   再经人工门禁 “Approve the design”；onSuccess 指向 implement；
 * - implement 阶段：角色 implementer，仅校验规范 result.json 与人工门禁 “Approve implementation”，
 *   作为末阶段省略 onSuccess；
 * - 默认值：cwd='.'、timeoutMs=1800000、maxAttempts=3、backoffMs=0、freshSessionOnRetry=false。
 * 注意 design 的第一个产物门禁要求工作区存在 docs/<slug>-design.md，因此依赖设计产物的测试
 * 需先 writeArtifact；测试自动重试/超时场景常通过改写 gates 移除该门禁或改 stages。
 * overrides 在最后做浅层展开：既能注入 schema 非法字段供 definition.test.ts 使用，也能整体
 * 覆盖 inputs/stages；由于是浅展开，调用方通常在返回值上继续修改嵌套数组/对象。
 * @param overrides 顶层字段覆盖及额外测试字段。
 * @returns 新的 WorkflowDefinitionV1 对象（每次调用重新构造，避免测试间共享引用）。
 */
export function basicDefinition(
  overrides: Partial<WorkflowDefinitionV1> & Record<string, unknown> = {},
): WorkflowDefinitionV1 {
  const stages: StageDef[] = [
    {
      id: 'design',
      name: 'Design',
      role: 'designer',
      prompt: 'Design {{input.slug}} for {{input.requirement}}. Run {{run.id}} attempt {{attempt}}.',
      cwd: '.',
      timeoutMs: 1800000,
      maxAttempts: 3,
      backoffMs: 0,
      freshSessionOnRetry: false,
      gates: [
        {
          type: 'artifact',
          path: 'docs/{{input.slug}}-design.md',
        },
        {
          type: 'artifact',
          path: '.dsh-plugin-workflow/runs/{{run.id}}/design/attempt-{{attempt}}/result.json',
        },
        { type: 'manual', label: 'Approve the design' },
      ],
      onSuccess: 'implement',
    },
    {
      id: 'implement',
      name: 'Implement',
      role: 'implementer',
      prompt: 'Implement {{input.slug}} using the design.',
      cwd: '.',
      timeoutMs: 1800000,
      maxAttempts: 3,
      backoffMs: 0,
      freshSessionOnRetry: false,
      gates: [
        {
          type: 'artifact',
          path: '.dsh-plugin-workflow/runs/{{run.id}}/implement/attempt-{{attempt}}/result.json',
        },
        { type: 'manual', label: 'Approve implementation' },
      ],
    },
  ];
  return {
    schemaVersion: 1,
    id: 'demo',
    name: 'Demo flow',
    version: 1,
    inputs: {
      requirement: { type: 'text', label: 'Requirement', required: true },
      slug: { type: 'text', label: 'Slug', required: true, pattern: '^[a-z0-9][a-z0-9-]{0,63}$' },
    },
    stages,
    ...overrides,
  };
}

/**
 * 把工作流定义写入工作区并补齐默认角色文件：
 * - definition 为字符串时原样写入（用于注释/格式不影响哈希、原始 YAML 校验等场景），
 *   否则用 yaml.stringify 序列化；definition 缺少字符串 id（包括原始字符串输入）且未指定 fileName 时，
 *   文件名回退为 `workflow.yaml`（注意：若要覆盖已有 `<id>.yaml`，请显式传 fileName）；
 * - 默认写入 designer 与 implementer 两份角色说明，`roles` 可覆盖同名角色内容或追加新角色；
 * - 角色文件位于 `.dsh-plugin-workflow/roles/<role>.md`，其内容哈希参与定义信任绑定。
 * @param root 工作区根目录。
 * @param definition 定义对象或原始 YAML 文本。
 * @param options.fileName 覆盖默认文件名；options.roles 覆盖/追加角色 markdown 内容。
 * @returns 写入完成后的 Promise。
 */
export async function writeWorkflow(
  root: string,
  definition: unknown,
  { fileName, roles = {} }: { fileName?: string; roles?: Record<string, string> } = {},
): Promise<void> {
  const definitionId = definition && typeof definition === 'object'
    ? (definition as { id?: unknown }).id
    : undefined;
  const name = fileName ?? `${typeof definitionId === 'string' ? definitionId : 'workflow'}.yaml`;
  await writeFile(
    path.join(root, '.dsh-plugin-workflow', 'workflows', name),
    typeof definition === 'string' ? definition : stringify(definition),
    'utf8',
  );
  const defaultRoles: Record<string, string> = {
    designer: 'You are the designer. Produce a concise, reviewable design document.',
    implementer: 'You are the implementer. Follow the approved design and report verification.',
    ...roles,
  };
  for (const [role, content] of Object.entries(defaultRoles)) {
    await writeFile(path.join(root, '.dsh-plugin-workflow', 'roles', `${role}.md`), content, 'utf8');
  }
}

/**
 * 在规范路径 `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<attempt>/result.json`
 * 写入一份合法的 Stage Result v1 JSON，并返回其工作区相对路径。
 * 默认 status=success、summary、artifacts/openIssues 均满足严格 schema；`value` 可覆盖字段
 * （例如 status:'partial' 或 openIssues）；覆盖为 undefined 的字段会从 JSON 中消失，
 * 可用于构造缺失必填字段的非法结果。
 * 该路径必须与引擎的 canonicalResultPath 一致，产物门禁才会以 canonicalResult 模式校验它。
 * @param workspace 测试工作区。
 * @param runId 运行 id。
 * @param stageId 阶段 id。
 * @param attempt 尝试序号（从 1 开始）。
 * @param value 覆盖默认 Stage Result 字段。
 * @returns 写入文件的相对 POSIX 路径。
 */
export async function writeResult(
  workspace: TestWorkspace,
  runId: string,
  stageId: string,
  attempt: number,
  value: Record<string, unknown> = {},
): Promise<string> {
  const relative = `.dsh-plugin-workflow/runs/${runId}/${stageId}/attempt-${attempt}/result.json`;
  const absolute = path.join(workspace.root, ...relative.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, JSON.stringify({
    schemaVersion: 1,
    status: 'success',
    summary: 'Stage completed in test.',
    artifacts: [],
    openIssues: [],
    ...value,
  }, null, 2), 'utf8');
  return relative;
}

/**
 * 在测试工作区写入任意相对路径的夹具文件（默认内容 'artifact\n'），自动创建父目录。
 * design 阶段的产物门禁依赖 docs/<slug>-design.md 存在，因此使用 basicDefinition 的
 * 测试通常在启动运行前调用本函数。
 * @param workspace 测试工作区。
 * @param relative 工作区相对 POSIX 路径。
 * @param content 文件文本内容。
 * @returns 传入的相对路径，便于直接放入 Stage Result。
 */
export async function writeArtifact(workspace: TestWorkspace, relative: string, content = 'artifact\n'): Promise<string> {
  const absolute = path.join(workspace.root, ...relative.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, 'utf8');
  return relative;
}

/**
 * createEngine 的可选装配参数；除 workspace 外均有默认值。
 * 恢复测试通过传入相同的 clock/adapter、新的 store/initial 模拟进程重启：
 * clock 与 adapter 沿用使假时间和 DSH 侧会话日志跨重启保留，store/initial 则换成快照。
 */
export interface CreateEngineOptions {
  /** 目标测试工作区；resolveWorkspace 只识别该对象。 */
  workspace: TestWorkspace;
  /** 注入的假时钟；默认新建，纯内存会话状态不依赖真实时间。 */
  clock?: FakeClock;
  /** 宿主持久化存储；默认新的空 MemoryStore。 */
  store?: MemoryStore;
  /** 会话适配器替身；默认使用同一个 clock 新建 FakeSessions。 */
  adapter?: FakeSessions;
  /** 门禁执行器；默认真实 GateRunner（产物读写真实临时目录、命令真实执行）。 */
  gateRunner?: GateExecutor;
  /** 传给 engine.init 的初始状态；提供时绕过 store.load 直接以此状态启动，用于恢复测试。 */
  initial?: StoreState;
  /** 是否在 init 时执行恢复对账（默认 true）：标记悬空自动门禁为 stale、重挂定时器并 kick 活动运行。 */
  recover?: boolean;
}

/**
 * 组装真实的 WorkflowEngine，并把它接到夹具依赖上：
 * - resolveWorkspace 仅在 workspaceId === workspace.id（ws_test）时返回该工作区，其余返回 undefined；
 * - listWorkspaces 返回单元素数组 [workspace]；logger 为静默空实现，避免测试输出噪声；
 * - 调用 engine.init({ initial, recover }) 后才设置 adapter.onEvent 桥接：init 期间的恢复工作
 *   先完成，随后 FakeSessions 的每个事件才会同步送到 engine.handleSessionEvent 触发 kick。
 * 恢复测试在重建引擎前会先把 adapter.onEvent 置 null，防止已 dispose 的旧引擎在 init 期间
 * 仍收到事件；本函数返回前会重新接上新引擎。
 * 注意：传入的 gateRunner/store/adapter 会原样保存在返回值中，测试通过它们注入故障或断言调用。
 * @param options 工作区与可替换依赖。
 * @returns 引擎及实际使用的 store/adapter/clock/gateRunner 引用。
 */
export async function createEngine({
  workspace,
  clock = new FakeClock(),
  store = new MemoryStore(),
  adapter = new FakeSessions(clock),
  gateRunner = new GateRunner(),
  initial,
  recover = true,
}: CreateEngineOptions): Promise<{
  engine: WorkflowEngine;
  store: MemoryStore;
  adapter: FakeSessions;
  clock: FakeClock;
  gateRunner: GateExecutor;
}> {
  const engine = new WorkflowEngine({
    store,
    adapter,
    gateRunner,
    clock,
    resolveWorkspace: async (id) => (id === workspace.id ? workspace : undefined),
    listWorkspaces: async () => [workspace],
    logger: { info() {}, warn() {}, error() {} },
  });
  await engine.init({ initial, recover });
  adapter.onEvent = (sessionId, event) => engine.handleSessionEvent({ id: sessionId }, event);
  return { engine, store, adapter, clock, gateRunner };
}

/**
 * 走完整流程信任 demo 定义（或指定 id）：
 * 1. listDefinitions('ws_test') 读取并校验 YAML，按 id 找到条目；
 * 2. 条目必须存在且 ok，否则抛出带错误列表的错误；
 * 3. 以该条目当前的 definitionHash 作为 expectedDefinitionHash 调用 trustDefinition，
 *    并生成新的 commandId；返回列表条目以便调用方复用 definitionHash。
 * 信任记录绑定 workspaceId + definitionId + definitionHash + roleHashes；定义或角色文件发生
 * 语义变化后旧信任不再匹配，需要重新调用本函数。
 * @param engine 工作流引擎。
 * @param definitionId 要信任的定义 id，默认 demo。
 * @returns 校验通过的 DefinitionValidItem 列表条目。
 */
export async function trustDefinition(engine: WorkflowEngine, definitionId = 'demo') {
  const listed = await engine.listDefinitions('ws_test');
  const item = listed.items.find((entry) => entry.id === definitionId);
  if (!item) throw new Error(`Definition ${definitionId} was not listed`);
  if (!item.ok) throw new Error(`Definition ${definitionId} is invalid: ${JSON.stringify(item.errors)}`);
  await engine.trustDefinition({
    workspaceId: 'ws_test',
    definitionId,
    expectedDefinitionHash: item.definitionHash,
    commandId: cmd(),
  });
  return item;
}

/**
 * 启动 demo 工作流的便捷入口：先 trustDefinition（保证信任的是当前哈希），再用该哈希
 * 和新的 commandId 调用 startRun，返回启动后的 RunViewRecord。
 * 前置条件：调用方已通过 writeWorkflow 写入 demo.yaml 与角色文件；若 design 阶段含产物门禁，
 * 通常已 writeArtifact 写好 docs/<slug>-design.md。inputs 默认 requirement='Build it'、slug='demo'。
 * 注意：命令只提交 run；后台驱动异步创建会话并发送 prompt，测试需 waitFor 可观察状态。
 * @param engine 工作流引擎。
 * @param inputs 工作流输入（字符串映射）。
 * @returns 新建的运行视图（不含 roles/workspaceRoot）。
 */
export async function startDemo(
  engine: WorkflowEngine,
  inputs: Record<string, string> = { requirement: 'Build it', slug: 'demo' },
) {
  const item = await trustDefinition(engine, 'demo');
  const started = await engine.startRun({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: item.definitionHash,
    inputs,
    commandId: cmd(),
  });
  return started.run;
}

// Keep the structural contract visible to test authors.
/**
 * 保留 SessionStateLike 的结构契约可见性，让测试作者在写断言/夹具时能引用与引擎一致的
 * 会话状态形状；FakeSessionState 在结构上满足该类型。
 */
export type { SessionStateLike };
