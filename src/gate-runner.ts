import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { readWorkspaceFile, resolveInsideWorkspace, validateJsonSchema } from './files.js';
import { validateStageResultFile } from './stage-result.js';
import type { GateArtifactRequest, GateCommandRequest, GateEvidence, GateExecutor, GateOutcome } from './types.js';
import { errorCode, errorMessage, redactOutput, truncate } from './util.js';

/**
 * 门禁执行器的真实实现：产物门禁（artifact gate）与命令门禁（command gate）。
 *
 * `GateRunner implements GateExecutor`，由 `WorkflowEngine` 在 Attempt 进入 `waiting_gate` 后按定义顺序调用，
 * 返回的 `GateOutcome` 会写入 Attempt 的门禁结果与审计记录。`GateExecutor` 接口定义在 `types.ts`，
 * 便于测试替身与引擎解耦。
 *
 * 产物门禁流程：
 * 1. 路径解析：所有产物路径都是工作区相对 POSIX 路径；通过 `resolveInsideWorkspace` 做词法 + 真实路径校验，
 *    拒绝绝对路径、`..`、反斜杠、逃逸符号链接；返回的 `path` 是解析后的绝对路径。
 * 2. 类型/大小/哈希：必须是普通文件（拒绝目录、设备、FIFO 等），流式计算 SHA-256（证据中带 `sha256:` 前缀）。
 * 3. 规范 Stage Result（`canonicalResult=true`）：对当前 Attempt 的规范结果文件调用
 *    `validateStageResultFile`，一次读取（1 MiB 上限，超限在读取后判定）同时校验 JSON、规范字段结构
 *    （必需/可选字段、禁止未知字段、`artifacts` 路径）并给出字节数与哈希；随后按需应用声明的 `jsonSchema`。
 * 4. 普通产物：先确认存在、是普通文件并计算 SHA-256；仅当声明了 `jsonSchema` 时再读取（≤16 MiB）、
 *    JSON.parse 并做 schema 校验；未声明 schema 时不解析内容。
 * 5. 证据字段：成功时记录 `path`、`bytes`、`sha256`、`durationMs`（规范模式另带裁剪后的 `stageResult`）；
 *    失败时记录 `error:{code,message}` 及 `durationMs`，并按失败阶段附带 `errors`（规范结构问题）、
 *    `schemaErrors`（schema 问题）或 `bytes`/`sha256`。所有失败都转成 `{ ok:false, evidence }`，不 reject。
 *
 * 命令门禁流程：
 * 1. shell 选择：Windows 用 `ComSpec`（默认 `cmd.exe`），其他平台用 `/bin/sh`；命令字符串整体交由 shell 解释。
 *    `spawn(command, [], { shell, cwd, env: {...process.env}, windowsHide: true, stdio: ['ignore','pipe','pipe'] })`。
 * 2. 输出收集：stdout 与 stderr 合并到同一个有界字节缓冲（按到达顺序，不区分来源）；超过 `maxOutputBytes`
 *    后丢弃后续输出并标记 `outputTruncated`；截断可能切断多字节 UTF-8 字符。
 * 3. 证据输出：结算时先 `redactOutput`（有限正则脱敏），再 `truncate(..., 8000)` 按 JS 字符串长度截断；
 *    `output` 只是证据，不参与通过/失败判定。
 * 4. 超时：`timeoutMs` 到点后置 `timedOut` 并调用 `killTree(child)`（Windows 尝试 `taskkill /T /F` 进程树，
 *    POSIX 仅对直接子进程发 `SIGKILL`）；最终仍以子进程 `close` 事件结算，没有二次强制结算定时器。
 * 5. 结算：`ok = exitCode === 0 && !timedOut`；`close` 与 `error` 事件通过 `settled` 标志保证只结算一次；
 *    spawn 同步失败或异步 `error` 返回 `command/spawn-failed`；超时另外附带 `command/timeout`。
 *
 * 安全边界（重要）：
 * - 产物内容视为不可信数据：只读取、哈希与做 JSON/结构校验，不执行其中任何内容或路径。
 * - 命令门禁在本机以当前 Host 用户权限执行，继承完整 `process.env`；本模块不做沙箱、命令白名单、权限降级、
 *   环境变量清理或 stdin 交互（stdin 为 ignore）。命令来自工作流定义，运行前必须已通过定义的 trust 流程；
 *   定义 trust 与工作区边界由引擎/上层负责。
 * - 输出脱敏是尽力而为的正则替换（`Bearer` 与常见 `key=value` 形态；例如带引号的 JSON 字段值不保证被覆盖），
 *   不能替代在命令/环境层避免输出密钥；截断与脱敏都不改变门禁结果。
 */

/**
 * `GateRunner` 的可调上限。
 *
 * - `maxOutputBytes`：单次命令门禁在内存中保留的 stdout+stderr 合并字节上限，默认 64 KiB（65536）；
 *   超出后丢弃后续输出并标记 `outputTruncated=true`。它限制的是证据保留量，不限制子进程实际输出量。
 * - `defaultTimeoutMs`：保留的默认命令超时配置，默认 10 分钟（600000 ms）。`GateCommandRequest.timeoutMs`
 *   是必填字段，当前 `runCommand` 直接使用请求里的 `timeoutMs`，不会回退读取 `this.defaultTimeoutMs`；
 *   该字段只是保存并暴露构造配置（引擎总是传定义中的超时，插件也未设置此项）。
 */
export interface GateRunnerOptions {
  maxOutputBytes?: number;
  defaultTimeoutMs?: number;
}

/**
 * 以流式方式计算普通文件的 SHA-256，返回小写十六进制（**不带** `sha256:` 前缀，由调用方添加）。
 *
 * 使用 `createReadStream` 分块更新哈希，内存占用与文件大小无关；但仍会从头到尾读取完整文件。
 * 本函数假定调用方已完成“路径位于工作区内且是普通文件”的校验（见 `evaluateArtifact`），
 * 自身不检查文件类型、大小或符号链接。读取/权限错误会原样抛出，由上层 `try/catch` 转成证据。
 *
 * @param filePath 已解析的绝对文件路径。
 * @returns 文件内容的 SHA-256 十六进制摘要。
 * @throws 文件读取失败时抛出 Node.js 文件系统错误。
 */
async function hashRegularFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * 尽力终止命令子进程（及其后代），不抛错、不返回是否成功。
 *
 * 行为：
 * - Windows：若子进程有 pid，启动 `taskkill.exe /pid <pid> /T /F` 尝试终止整棵进程树
 *   （`windowsHide: true`、`stdio: 'ignore'`）；若 taskkill 启动失败（`error` 事件）则回退
 *   `child.kill('SIGKILL')`。不等待 taskkill 完成，也不检查其退出码。
 * - 其他平台：只对直接子进程调用 `child.kill('SIGKILL')`，不会遍历/杀死孙进程或进程组。
 *   由于命令通过 shell 执行，孙进程在超时后可能仍然存活；需要严格隔离时应由更高层使用进程组/容器等机制。
 * - 任何同步异常都被吞掉，并再尝试一次 `child.kill('SIGKILL')`；子进程可能已经退出，失败不抛错。
 *
 * @param child `spawn` 返回的子进程句柄。
 */
function killTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

/**
 * 门禁执行器实现（`GateExecutor`）。
 *
 * 生命周期与并发：
 * - 实例只持有只读配置（`maxOutputBytes`、`defaultTimeoutMs`），每次 `evaluateArtifact`/`runCommand`
 *   都使用独立局部状态，不共享缓冲区、计时器或可变字段；可被并发调用。
 * - 本类不持有工作流状态、不写审计、不做重试；这些由引擎在收到 `GateOutcome` 后处理。
 *
 * 安全边界与信任模型：
 * - 产物内容视为不可信数据：路径被限制在工作区内，内容只解析/校验，不执行。
 * - 命令在本机以当前用户权限通过 shell 执行并继承 `process.env`；本类不做沙箱/白名单/权限降级，
 *   命令的可信性来自已信任的工作流定义（引擎的 trust 流程）。输出脱敏与截断只是证据处理，不影响 `ok`。
 * - 证据只记录工作区相对路径/相对 cwd（`relativeCwd`）而不是解析出的绝对路径；`command` 原样记录。
 */
export class GateRunner implements GateExecutor {
  /** 命令输出保留上限（字节）；构造后只读。 */
  readonly maxOutputBytes: number;
  /** 默认命令超时配置（毫秒）；构造后只读。当前 `runCommand` 直接使用请求的 `timeoutMs`，不读取此字段作为回退。 */
  readonly defaultTimeoutMs: number;

  /**
   * @param options 可选上限配置；`maxOutputBytes` 默认 64 KiB，`defaultTimeoutMs` 默认 600000 ms。
   *                构造器不校验数值合法性（例如负数/0），调用方需保证配置来自可信来源。
   */
  constructor({ maxOutputBytes = 64 * 1024, defaultTimeoutMs = 600000 }: GateRunnerOptions = {}) {
    this.maxOutputBytes = maxOutputBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  /**
   * 评估产物门禁：工作区内的普通文件存在性/类型/哈希，以及可选的 JSON / 规范 Stage Result 校验。
   *
   * 两种模式：
   * 1. `canonicalResult=true`（引擎仅在门禁路径等于当前 Attempt 的规范 Stage Result 路径时设置）：
   *    调用 `validateStageResultFile(workspaceRoot, gatePath, { maxBytes: 1 MiB })` 一次性读取并校验规范
   *    Stage Result v1 结构（必需/可选字段、禁止未知字段、`artifacts` 路径规范化等），同时得到 `bytes` 与
   *    `sha256`；若声明了 `jsonSchema`，再对同一个已解析对象应用 `validateJsonSchema`（支持按 `$schema`
   *    选择 Ajv 2020-12 或默认方言）。结构失败返回 `errors` 列表，schema 失败返回 `schemaErrors`。
   * 2. 普通产物：先 `resolveInsideWorkspace(workspaceRoot, gatePath, { allowDot: false })` 做工作区内安全解析
   *    （拒绝绝对路径、`..`、反斜杠、越界符号链接，拒绝空路径/`.`），不存在返回 `artifact/missing`；
   *    `stat` 后拒绝非普通文件（`artifact/not-file`）；流式计算 SHA-256（带 `sha256:` 前缀）。
   *    仅当声明 `jsonSchema` 时再以 16 MiB 上限读取文本、`JSON.parse`（失败 `artifact/invalid-json`）
   *    并做 schema 校验（失败 `artifact/schema-failed`）；未声明 schema 时不解析内容，任意普通文件均可通过，
   *    只记录大小与哈希。
   *
   * 证据字段：
   * - 成功：`path`（原始门禁相对路径，不暴露绝对路径）、`bytes`、`sha256`、`durationMs`；
   *   规范模式额外带按字段挑选的 `stageResult`（schemaVersion/status/summary/artifacts/openIssues，
   *   以及存在时的 commits/requestedReview）。普通模式成功不包含文件内容。
   * - 失败：`path`、`durationMs`、`error:{ code, message }`；规范结构失败带完整 `errors`，
   *   schema 失败带 `schemaErrors`；能读到文件时尽量带 `bytes`/`sha256`。
   *
   * 重要实现细节：
   * - 普通模式下哈希与（可选的）JSON 读取是两次独立文件访问，未加锁；若产物被并发修改，`sha256`
   *   可能不对应本次 schema 校验解析到的内容，证据不是原子快照。规范模式从同一次读取同时得到哈希与内容。
   * - 大小上限的检查时机不同：`validateStageResultFile` 先完整读取文件再判断是否超过 1 MiB（超限返回
   *   `artifact/too-large`），而 `readWorkspaceFile` 先 `stat` 大小，超过 16 MiB 就不会读取内容。
   * - 若声明的 `jsonSchema` 本身无法编译，`validateJsonSchema` 返回 `ok:false` 且 `errors: []`
   *   （编译错误在 `schemaError` 字段），这里按 `artifact/schema-failed` 处理且只保留 `schemaErrors`，
   *   编译错误文本不会进入证据；门禁仍会失败。
   * - 本方法不主动抛出业务错误：`try` 块内所有异常（路径越界、工作区不存在、权限、读取/解析等）都在外层
   *   `try/catch` 中转为 `{ ok:false, evidence }`；能保留底层 `errorCode` 时保留，否则错误码回退为
   *   `artifact/unreadable`。仅 catch 块自身的基础设施异常才可能 reject。
   * - 普通产物若声明了 schema，超限（`path/too-large`）等读取错误也会落入 catch 并保留错误码。
   *
   * @param request 门禁请求：`workspaceRoot`（受信任的工作区根目录）、`gatePath`（工作区相对 POSIX 路径）、
   *                可选 `jsonSchema`、是否 `canonicalResult`。
   * @returns 通过/失败结论及证据；不会因校验失败而 reject。
   */
  async evaluateArtifact({
    workspaceRoot, gatePath, jsonSchema, canonicalResult = false,
  }: GateArtifactRequest): Promise<GateOutcome> {
    // durationMs 按墙钟时间统计，覆盖文件访问、哈希与 schema 校验；失败路径也尽量记录耗时。
    const started = Date.now();
    try {
      if (canonicalResult) {
        // 规范 Stage Result：单次读取同时得到结构、字节数与哈希（1 MiB 上限在读取后检查，超限返回 artifact/too-large）；
        // 结构失败只返回 errors，不保留内容。
        const checked = await validateStageResultFile(workspaceRoot, gatePath, { maxBytes: 1024 * 1024 });
        if (!checked.ok) {
          return {
            ok: false,
            evidence: {
              path: gatePath,
              error: { code: checked.errors[0]?.code ?? 'artifact/invalid', message: checked.errors[0]?.message ?? 'Stage Result is invalid' },
              errors: checked.errors,
              durationMs: Date.now() - started,
            },
          };
        }
        if (jsonSchema) {
          // 对已解析的规范结果应用门禁声明的附加 JSON Schema；schema 编译失败也会以 ok:false/errors:[] 的形式
          // 进入下面的失败分支（artifact/schema-failed）。
          const extra = validateJsonSchema(checked.value, jsonSchema);
          if (!extra.ok) {
            return {
              ok: false,
              evidence: {
                path: gatePath,
                sha256: checked.sha256,
                bytes: checked.bytes,
                error: { code: 'artifact/schema-failed', message: 'Stage Result failed the declared jsonSchema' },
                schemaErrors: extra.errors,
                durationMs: Date.now() - started,
              },
            };
          }
        }
        const value = checked.value;
        return {
          ok: true,
          evidence: {
            path: gatePath,
            bytes: checked.bytes,
            sha256: checked.sha256,
            // 证据只保留约定的 Stage Result 字段副本（结构校验已拒绝未知字段）；
            // commits/requestedReview 仅在定义存在时加入，避免出现 undefined 属性。
            stageResult: {
              schemaVersion: value.schemaVersion,
              status: value.status,
              summary: value.summary,
              artifacts: value.artifacts,
              openIssues: value.openIssues,
              ...(value.commits !== undefined ? { commits: value.commits } : {}),
              ...(value.requestedReview !== undefined ? { requestedReview: value.requestedReview } : {}),
            },
            durationMs: Date.now() - started,
          },
        };
      }
      // 普通产物：先做工作区内安全解析（allowDot:false 拒绝空路径/`.`），只接受已存在的普通文件。
      const resolved = await resolveInsideWorkspace(workspaceRoot, gatePath, { allowDot: false });
      if (!resolved.exists) {
        return {
          ok: false,
          evidence: {
            path: gatePath,
            error: { code: 'artifact/missing', message: 'Artifact does not exist' },
            durationMs: Date.now() - started,
          },
        };
      }
      const info = await stat(resolved.path);
      if (!info.isFile()) {
        return {
          ok: false,
          evidence: {
            path: gatePath,
            error: { code: 'artifact/not-file', message: 'Artifact is not a regular file' },
            durationMs: Date.now() - started,
          },
        };
      }
      // 流式 SHA-256，证据格式为 `sha256:<hex>`；读取失败会落入外层 catch，
      // 错误码优先保留底层 code（如权限/路径错误），否则回退 artifact/unreadable。
      const sha256 = `sha256:${await hashRegularFile(resolved.path)}`;
      if (jsonSchema) {
        // 仅当声明 jsonSchema 时才读取并解析 JSON；16 MiB 上限由 readWorkspaceFile 强制，超限抛 path/too-large
        // 并落入 catch。注意这里与上面的哈希是两次独立读取（TOCTOU，见方法注释）。
        const file = await readWorkspaceFile(workspaceRoot, gatePath, { maxBytes: 16 * 1024 * 1024 });
        let value: unknown;
        // JSON 解析失败保留 bytes/sha256，便于定位是哪个产物内容非法。
        try {
          value = JSON.parse(file.text) as unknown;
        } catch (error) {
          return {
            ok: false,
            evidence: {
              path: gatePath,
              bytes: file.size,
              sha256,
              error: { code: 'artifact/invalid-json', message: errorMessage(error) },
              durationMs: Date.now() - started,
            },
          };
        }
        // schema 校验失败记录 schemaErrors；即便通过，这里也不执行/信任产物声明的内容。
        const checked = validateJsonSchema(value, jsonSchema);
        if (!checked.ok) {
          return {
            ok: false,
            evidence: {
              path: gatePath,
              bytes: file.size,
              sha256,
              error: { code: 'artifact/schema-failed', message: 'Artifact failed jsonSchema validation' },
              schemaErrors: checked.errors,
              durationMs: Date.now() - started,
            },
          };
        }
      }
      // 未声明 schema 时只证明“存在、普通文件、可计算哈希”；声明了 schema 时另证明 JSON 可解析且符合 schema。
      return {
        ok: true,
        evidence: { path: gatePath, bytes: info.size, sha256, durationMs: Date.now() - started },
      };
    } catch (error) {
      // 兜底：任何未在分支内转成证据的异常都变成 ok:false；尽量保留底层错误码，否则视为产物不可读。
      return {
        ok: false,
        evidence: {
          path: gatePath,
          error: {
            code: errorCode(error) ?? 'artifact/unreadable',
            message: errorMessage(error),
          },
          durationMs: Date.now() - started,
        },
      };
    }
  }

  /**
   * 执行命令门禁并收集证据。
   *
   * 执行方式：
   * - 通过本机 shell 执行完整命令字符串：Windows 用 `process.env.ComSpec ?? 'cmd.exe'`，其他平台用 `/bin/sh`；
   *   `spawn(command, [], { shell, cwd, env: {...process.env}, windowsHide: true, stdio: ['ignore','pipe','pipe'] })`。
   *   命令的管道、重定向、链式语法由 shell 解释；stdin 为 ignore（读取 stdin 会立即 EOF）。
   * - `cwd` 必须是引擎已校验过的绝对目录；证据里的 `cwd` 记录工作区相对路径 `relativeCwd`。
   * - 环境变量为 Host 当前环境的浅拷贝；本类不做清理/过滤。
   *
   * 输出收集与上限：
   * - stdout 与 stderr 合并进入同一字节缓冲（按 `data` 事件到达顺序；不保留流来源与时间戳）。
   * - 最多保留 `maxOutputBytes` 字节（默认 64 KiB）；任何流使总量超过上限时，只保留剩余前缀，
   *   丢弃后续所有字节并置 `outputTruncated=true`。截断可能切断多字节 UTF-8 字符，末尾残缺序列解码为 U+FFFD。
   * - 结算时先 `redactOutput`（尽力脱敏 `Bearer` 与常见 `key=value` 形态），再 `truncate(..., 8000)`
   *   按 JS 字符串长度（UTF-16 code unit）截断；最终 `output` 不超过 8000 个 code unit。
   *   `outputTruncated` 只反映字节上限是否命中，不反映 8000 长度的二次截断。
   * - 截断与脱敏只作用于证据；`ok` 只由退出码与是否超时决定。
   *
   * 超时与结算：
   * - 计时器在 spawn 返回后启动；到 `timeoutMs` 时置 `timedOut=true` 并调用 `killTree(child)`，但 Promise
   *   仍等待子进程 `close` 事件才结算；没有二次强制定时器，若子进程不退出（或其后代仍持有 stdout/stderr 管道，
   *   使 `close` 迟迟不触发），调用会一直挂起。
   * - `close` 结算：`exitCode` 为退出码（被信号终止时为 null），`signal` 为信号名或 null；
   *   超时时始终 `ok:false` 并附带 `command/timeout` 错误；非零退出码不附加 `error` 字段。
   * - spawn 同步异常或子进程异步 `error` 事件：返回 `command/spawn-failed`；异步 `error` 路径固定
   *   `output:''`（即使此前已收集部分输出也不保留），`exitCode:null`，`timedOut`/`outputTruncated` 为当前值。
   * - `error` 与 `close` 都可能触发；`settled` 标志保证只 resolve 一次并清理超时定时器。
   * - 本方法不 reject，所有可预期失败都编码在 `GateOutcome` 中。
   *
   * 安全提示：命令以 Host 用户权限执行并继承环境变量；输出脱敏是有限正则（例如带引号的 JSON
   * 字段值不保证被遮盖），不能替代在命令/环境层避免输出密钥。
   *
   * @param request 命令门禁请求：命令字符串、已解析绝对 `cwd`、工作区相对 `relativeCwd`（只用于证据）、
   *                超时毫秒数 `timeoutMs`。
   * @returns 执行结论与证据；不会 reject。
   */
  async runCommand({ command, cwd, relativeCwd, timeoutMs }: GateCommandRequest): Promise<GateOutcome> {
    // 每次调用使用独立计时起点与本地上限快照；maxOutputBytes 取构造时的只读配置。
    const started = Date.now();
    const maxOutputBytes = this.maxOutputBytes;
    // shell 选择：Windows 优先 ComSpec，POSIX 固定 /bin/sh；命令字符串整体交给 shell 解析。
    const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';
    return new Promise<GateOutcome>((resolve) => {
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        // spawn 的同步异常单独捕获；异步的 'error' 事件在下方处理。
        // stdio[0]='ignore' 使命令无法读取交互输入；env 是 process.env 的浅拷贝；windowsHide 避免弹出控制台窗口。
        child = spawn(command, [], {
          cwd,
          shell,
          env: { ...process.env },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        // 同步启动失败（例如参数非法/资源不足）：没有子进程可清理，直接返回 spawn-failed 证据。
        resolve({
          ok: false,
          evidence: {
            command,
            cwd: relativeCwd,
            timeoutMs,
            exitCode: null,
            timedOut: false,
            durationMs: Date.now() - started,
            outputTruncated: false,
            output: '',
            error: { code: 'command/spawn-failed', message: errorMessage(error) },
          },
        });
        return;
      }
      // 输出上限状态：stored 为已保留字节数，truncated 一旦置位就不再接收任何后续输出。
      let stored = 0;
      let truncated = false;
      const chunks: Buffer[] = [];
      // 合并 stdout/stderr 到同一个有界缓冲：剩余空间不足时只保留前缀并标记截断；超限后直接忽略后续块。
      // 注意这是按 data 事件到达顺序拼接，stderr/stdout 的相对时序只在块级别保留。
      const append = (chunk: Buffer): void => {
        if (truncated) return;
        const remaining = maxOutputBytes - stored;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          stored += Math.max(remaining, 0);
          truncated = true;
          return;
        }
        chunks.push(chunk);
        stored += chunk.byteLength;
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      let timedOut = false;
      let settled = false;
      // 超时只触发 killTree 并置 timedOut；最终仍由 close 结算。unref 避免定时器单独阻止进程退出。
      // 没有二次强制结算：若被 kill 的进程（或其孙进程）不退出，或后代仍持有 stdio 管道使 close 不触发，
      // Promise 可能长期挂起。
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      timer.unref?.();
      // 异步启动失败（例如 shell 不存在）：固定返回空输出（丢弃已收集块），清理定时器并用 settled 防止 close 再结算。
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: false,
          evidence: {
            command,
            cwd: relativeCwd,
            timeoutMs,
            exitCode: null,
            timedOut,
            durationMs: Date.now() - started,
            outputTruncated: truncated,
            output: '',
            error: { code: 'command/spawn-failed', message: errorMessage(error) },
          },
        });
      });
      // 正常退出或被信号终止都在 close 结算：exitCode 为 null 表示被信号终止；
      // 先合并字节、脱敏、按 8000 长度截断得到证据，再由退出码与超时决定 ok。
      // error 只在超时时附加 command/timeout；非零退出码不附加 error 字段。
      child.once('close', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const raw = Buffer.concat(chunks).toString('utf8');
        const output = truncate(redactOutput(raw), 8000);
        resolve({
          ok: exitCode === 0 && !timedOut,
          evidence: {
            command,
            cwd: relativeCwd,
            timeoutMs,
            exitCode,
            signal: signal ?? null,
            timedOut,
            durationMs: Date.now() - started,
            outputTruncated: truncated,
            output,
            ...(timedOut ? { error: { code: 'command/timeout', message: `Command timed out after ${timeoutMs} ms` } } : {}),
          },
        });
      });
    });
  }
}

/**
 * 从完整门禁证据中抽取用于审计/状态展示的摘要字段，避免把可能很大的 `output`、`stageResult`、
 * 校验问题列表等复制进审计记录。
 *
 * 保留字段固定为：`path`、`sha256`、`bytes`、`exitCode`、`timedOut`、`durationMs`、
 * `outputTruncated`、`error`（原样引用）。未被保留的字段（如 `output`、`command`、`cwd`、`signal`、
 * `stageResult`、`errors`、`schemaErrors`）不会进入摘要。
 * 缺失字段仍以 `undefined` 属性存在，序列化为 JSON 时会被省略；`evidence` 为 null/undefined 时返回 `null`。
 * 返回新对象，不修改原始证据；但 `error` 是同一个对象引用，调用方不应修改。
 *
 * @param evidence 完整门禁证据，可为 null/undefined。
 * @returns 固定字段的浅拷贝摘要，或 `null`。
 */
export function gateEvidenceSummary(evidence: GateEvidence | null | undefined): Partial<GateEvidence> | null {
  if (!evidence) return null;
  return {
    path: evidence.path,
    sha256: evidence.sha256,
    bytes: evidence.bytes,
    exitCode: evidence.exitCode,
    timedOut: evidence.timedOut,
    durationMs: evidence.durationMs,
    outputTruncated: evidence.outputTruncated,
    error: evidence.error,
  };
}
