/**
 * DeepSeek Harness 工作流插件的 Host 核心引擎。
 *
 * 本模块把“工作流定义 + Host 持久化状态 + DSH 会话”编排成可恢复、可审计、
 * 可幂等重放的状态机。它不渲染界面、不实现 DSH 会话存储，也不是 RPC 层：
 * `plugin.ts` 在插件启动时创建唯一实例并注入依赖，`rpc.ts` 把前端请求转成
 * 这里的公开方法调用，`onChange` 再通过事件流通知前端刷新。
 *
 * ## 依赖边界
 * - `store`：`WorkflowStore`，负责整份 `StoreState` 的原子读写（FileStore 写临时
 *   文件后 rename）；引擎自身不直接碰磁盘状态文件。
 * - `adapter`：`SessionAdapter`，封装 DSH 会话的创建、事件读取、状态查询、
 *   提示词投递与取消；生产实现是 `DshSessionAdapter`，测试可注入假实现。
 * - `gateRunner`：`GateExecutor`，执行 artifact/command 两类自动门禁；缺省为
 *   `GateRunner`。门禁属于外部副作用，因此采用“写意图 → 锁外评估 → 锁内记账”。
 * - `clock`：时间与定时器抽象，统一产生 ISO 时间戳并驱动重试/超时 watchdog。
 * - `resolveWorkspace` / `listWorkspaces`：由插件层的工作区门面提供，负责把
 *   workspaceId 解析为工作区根目录等元数据。
 * - `logger` / `config` / `onChange`：日志、调用方配置透传与状态变更通知。
 *
 * ## 核心数据与生命周期
 * 一份 Run 对应 `RunRecord`，按定义顺序串行执行阶段；只有 `currentStageId`
 * 对应的阶段会被驱动。每个阶段一次“尝试”对应 `AttemptRecord`，它持有预分配
 * 的 `sessionId`、`requestId`、`baselineSeq`、`promptDigest`、`promptMarker`
 * 以及 `gateResults`。运行状态（`RunStatus`）在
 * `queued → running → waiting_user → running → succeeded` 之间推进，
 * 失败进入 `failed`（需人工重试或取消），暂停进入 `paused`（`pausedFrom`
 * 记录暂停前状态），人工取消或成功进入终态 `cancelled` / `succeeded`。
 * 阶段状态（`StageStatus`）描述驱动进度：
 * `pending → creating → dispatching → running → waiting_gate → succeeded`；
 * 失败路径会落到 `retry_wait`（等待自动重试退避）、`failed` 或
 * `waiting_attention`（需人工介入重试），取消时落到 `cancelled`。
 *
 * 一个 workspace 同时只允许一个活动 Run（见 `ACTIVE_RUN`，其中特意包含
 * `failed`：失败的 Run 必须先重试或取消才会释放工作区）。阶段按定义顺序
 * 串行执行；下游阶段的会话是惰性的——只有驱动到该阶段、进入 `creating` 时
 * 才会调用 `adapter.create`。会话 ID 在创建前就预分配并随状态落盘，因此
 * “状态已保存但会话尚未创建”“会话已创建但状态尚未保存”这两个崩溃窗口都能
 * 通过 `hasSession` 对账恢复。
 *
 * ## 后台驱动模型（`kick` / `_driveOnce`）
 * 引擎没有常驻轮询线程，而是事件驱动 + 微任务推进：
 * - 命令提交（`_afterCommandCommit`）、启动恢复（`init`）、会话事件
 *   （`handleSessionEvent`）、watchdog 定时器（`_rescheduleAlarms`）都会调用
 *   `kick(runId)`。
 * - `kick` 同步返回，把真正的工作放到 `queueMicrotask` 中；同一 runId 同一时刻
 *   只有一个驱动循环（`driving`），循环期间到来的重复 kick 合并到 `driveAgain`，
 *   避免并发驱动同一个 Run。
 * - 循环反复调用 `_driveOnce`：`_driveOnce` 先在锁内取快照，再按当前阶段状态
 *   分发给 `_beginAttempt` / `_createStageSession` / `_dispatchAttempt` /
 *   `_reconcileRunning` / `_advanceGates` / `_beginRetryIfDue`。返回 `true`
 *   表示“无需等待外部事件，可立即继续推进”，返回 `false` 表示已停下等待
 *   （等待会话创建、turn 结束、人工门禁、退避定时器）或遇到需要人工处理的失败。
 * - 驱动过程中未捕获的异常由 `kick` 捕获，记录日志并调用 `_recordDriveFailure`
 *   把当前尝试落到 `waiting_attention`，防止同一异常反复空转。
 *
 * ## Host 命令、幂等与并发
 * 所有会改变状态的人类/前端命令都经 `_runCommand`：
 * - 同一 `commandId` 重复提交时，若 method 与 workspaceId 相同则直接重放首次
 *   结果（成功返回克隆值，失败抛出保存的错误）；不同操作复用同一 ID 会
 *   `command/conflict`。
 * - 命令执行前对整份 `state` 做深拷贝备份；抛错时整体回滚内存态。`WorkflowError`
 *   会把失败结果记入 `commands` 并尽力保存，非 `WorkflowError` 的未知异常不登记。
 * - 运行期的状态写入都经 `AsyncMutex`（`this.lock`）串行化（`init` 的装载阶段
 *   是启动期单线程例外）；读 API 未加锁，但返回的详情视图会 `clone`，避免调用方
 *   改到内存状态。
 * - 每次对 Run 的实质变更都调用 `_touch`：递增 `run.revision`、刷新 `updatedAt`
 *   并向该 Run 的审计链追加一条带哈希的审计记录。前端命令携带
 *   `expectedRevision`，由 `_checkRevision` 做 CAS 校验；人工门禁决定还额外校验
 *   `gateIndex` / `gateEvaluationId`，人工重试额外校验 `targetAttempt`。
 *
 * ## 门禁与进度保障
 * 每个阶段一次尝试的门禁顺序是固定的：先按定义顺序执行所有自动门禁
 * （artifact/command），全部通过后才处理人工门禁（manual）。自动门禁在一次
 * 尝试内按 `gateEvaluationId`（含 generation）记账，每次评估前先把 `pending`
 * 意图落盘，评估结果只允许写回匹配且仍为 `pending` 的那一条，迟到/过期的评估
 * 会被丢弃；进程重启时遗留的非人工 `pending` 结果在 `init` 中标为 `stale`，
 * 之后由 `_advanceGates` 以新 generation 重新评估。人工门禁则把 Run 置为
 * `waiting_user`，等待 `approveGate`/`rejectGate`：批准后继续汇总产物并推进
 * 阶段，拒绝后按重试预算进入自动退避重试或直接失败。
 * 进度保障由两条路径共同完成：`handleSessionEvent` 在收到相关会话的
 * `turn/start`、`turn/end`、`user/message` 时尽快 kick；`_rescheduleAlarms`
 * 为 `retry_wait` 设置精确的退避定时器，为 `running` 阶段最多每 1 秒唤醒一次
 * 以对账 turn 完成、稳定空闲与阶段超时。`dispose` 会清除所有定时器并停止
 * 后续驱动。
 *
 * ## 锁约定（维护本文件最重要的一条）
 * 名称以 `Locked` 结尾的方法（`_prepareNextAttemptLocked`、
 * `_failInDispatchLocked`、`_scheduleRetryOrFailLocked`）都假设调用方已经持有
 * `this.lock`；它们既不自行加锁，也不得在内部再次调用 `this.lock.run`
 * （`AsyncMutex` 不可重入，会等待自身而死锁）。这类方法通常只修改内存状态，
 * 由调用方在锁内统一 `await this._save()` 并触发 `_afterDriveCommit()`。其余
 * 私有方法要么自己加锁，要么是纯读取/纯计算；`_advanceGates` 是特例：锁内决策、
 * 锁外评估、再回锁内记账。需要注意 `_dispatchAttempt` 与 `_reconcileRunning`
 * 为防重复投递/竞态，会在持锁状态下调用适配器。
 *
 * ## 公开 API 与私有方法
 * 不带下划线且非 `Locked` 的方法是 RPC 可调用的稳定入口：只读查询
 * （`listWorkspaces`、`listDefinitions`、`getDefinition`、`listRuns`、`getRun`、
 * `verifyAudit`、`openSession`）与命令（`trustDefinition`、`revokeTrust`、
 * `startRun`、`pauseRun`、`resumeRun`、`cancelRun`、`retryStage`、
 * `approveGate`/`rejectGate`）。`_decideGate` 虽以下划线命名，但属于公开 API
 * 的实现细节，仅供 `approveGate` / `rejectGate` 复用。生命周期入口为
 * `init`、`dispose`、`handleSessionEvent`，其余带下划线的方法均为内部实现，
 * 修改时需同时检查调用点与锁约定。
 */

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { appendAudit, safeAuditSummary, verifyAuditChain, type AuditVerification } from './audit.js';
import { renderTemplate, validateWorkflowSource } from './definition.js';
import { WorkflowError, fail } from './errors.js';
import {
  isDirectoryInside,
  normalizeRelativePath,
  readWorkspaceFile,
  resolveInsideWorkspace,
  type ResolvedFile,
  type ResolvedPath,
} from './files.js';
import { GateRunner, gateEvidenceSummary } from './gate-runner.js';
import {
  DshSessionAdapter,
  analyzeAttemptEvents,
  findAttemptPrompt,
  isSessionStableIdle,
} from './session-adapter.js';
import { AsyncMutex, SystemClock, emptyState } from './store.js';
import type {
  AttemptRecord,
  Clock,
  CommandParams,
  DecideGateParams,
  DefinitionDetailResult,
  DefinitionItem,
  DefinitionListResult,
  GateDef,
  GateExecutor,
  GateOutcome,
  GateResult,
  ManualGate,
  MaybePromise,
  OpenSessionParams,
  OpenSessionResult,
  RetryContext,
  RetryStageParams,
  RevokeTrustParams,
  RoleContents,
  RoleHashes,
  RoleSnapshot,
  RunActions,
  RunDetail,
  RunListQuery,
  RunListResult,
  RunRecord,
  RunRevisionParams,
  RunStatus,
  RunViewRecord,
  SessionAdapter,
  SessionEvent,
  SessionReference,
  SessionStateLike,
  StageDef,
  StageRunRecord,
  StageStatus,
  StartRunParams,
  StoreState,
  TrustDefinitionParams,
  WorkflowConfig,
  WorkflowDefinitionV1,
  WorkflowLogger,
  WorkflowStore,
  WorkspaceInfo,
} from './types.js';
import {
  canonicalJson,
  clone,
  digest,
  errorCode,
  errorMessage,
  errorStack,
  isPlainObject,
  newId,
  nowIso,
  truncate,
} from './util.js';

/**
 * 工作流定义 ID 的格式约束：小写字母开头，后接小写字母、数字或连字符，总长
 * 1–64。用于 `getDefinition`、信任定义与启动 Run 等入口的快速拒绝；工作区 ID、
 * Run ID、阶段 ID 由各自的解析/校验逻辑处理，不走这个正则。
 */
const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
/**
 * 仍“占用工作区”的 Run 状态集合：`startRun` 用它在同一工作区内做互斥。
 * 注意这里包含 `failed`：失败的 Run 仍保留其会话、阶段与重试入口，必须先
 * `retryStage` 或 `cancelRun` 释放工作区，避免同一工作区并行跑两个工作流。
 * 但后台驱动只自动推进 `queued` / `running`，`failed`、`paused`、
 * `waiting_user` 需要人工动作才会继续。
 */
const ACTIVE_RUN: ReadonlySet<RunStatus> = new Set<RunStatus>(['queued', 'running', 'waiting_user', 'paused', 'failed']);
/**
 * 终态 Run 状态：`succeeded` 或 `cancelled`。终态 Run 不再被驱动、不可取消，
 * 也不能再次重试阶段或决定门禁；其审计链仍可读取与校验。
 */
const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set<RunStatus>(['succeeded', 'cancelled']);
/** 阶段被取消时写入的统一状态字面量（也直接复用 `StageStatus` 的 `'cancelled'`）。 */
const STAGE_CANCELLED: StageStatus = 'cancelled';
/**
 * 非运行态的阶段状态集合（等待处理、失败、成功、取消）。当前文件内没有读取方，
 * 是保留的语义分组；各处状态判断仍以显式条件为准，修改状态分支时需同步核对。
 */
const NON_RUNNING_STAGE: ReadonlySet<StageStatus> = new Set<StageStatus>([
  'waiting_attention', 'failed', 'succeeded', 'cancelled',
]);

/**
 * 构造 `WorkflowEngine` 所需的依赖与可选项。
 *
 * `store`、`adapter`、`resolveWorkspace` 是必需依赖；其余都有默认值或可选实现。
 * 引擎在构造时只做依赖装配与空状态初始化，真正的状态装载、恢复与调度在
 * `init()` 中完成。
 */
export interface WorkflowEngineOptions {
  /** 状态持久化端口：`init` 调用 `load()`，每次提交调用 `save(state)`。 */
  store: WorkflowStore;
  /** 会话适配器：创建/确认会话、读取事件与运行状态、投递提示词、取消会话，并回答预设/模型覆盖能力。 */
  adapter: SessionAdapter;
  /** 自动门禁执行器（artifact 校验与 command 执行）；省略时使用内建 `GateRunner`。 */
  gateRunner?: GateExecutor;
  /** 时钟与定时器抽象；省略时使用 `SystemClock`。所有审计时间戳与 watchdog 都基于它，测试可注入假时钟。 */
  clock?: Clock;
  /** 必需：按 workspaceId 解析工作区元数据（含根目录）。未知工作区返回 `undefined`，引擎会抛 `workspace/not-found`。允许同步或异步。 */
  resolveWorkspace: (workspaceId: string) => MaybePromise<WorkspaceInfo | undefined>;
  /** 可选：列举工作区，供 `listWorkspaces()` 使用；省略时返回空数组。 */
  listWorkspaces?: () => MaybePromise<WorkspaceInfo[]>;
  /** 可选日志器；省略时使用 `console`。引擎只调用可选的 `warn` / `error`。 */
  logger?: WorkflowLogger;
  /** 调用方配置透传（如 `stateDir`、`gateOutputBytes` 由插件层消费）；引擎保存引用，当前不直接读取其中的字段。 */
  config?: WorkflowConfig;
  /** 状态成功提交后的通知回调（插件层用它广播事件流）。应保持轻量且不要抛异常：命令提交路径未捕获其异常，驱动路径的异常会落入 `_recordDriveFailure`。 */
  onChange?: () => void;
}

/**
 * `_advanceGates` 单轮锁内决策的结果：
 * - `stop`：本轮不推进（等待自动门禁外部评估、等待人工决定、已失败或 Run 已不在可推进状态）。
 * - `again`：阶段已成功并切到下一阶段，驱动应立即再跑一轮以启动下一阶段。
 * - `evaluate`：已持久化一条自动门禁的 `pending` 意图，调用方需在锁外执行门禁评估后回写结果。
 */
type GateLoopAction =
  | { kind: 'stop' }
  | { kind: 'again' }
  | { kind: 'evaluate'; evaluate: GateEvaluationContext };

/**
 * 一次自动门禁评估所需的不可变快照。它由锁内决策生成并在锁外使用，包含：
 * 定位 Run/阶段/尝试与门禁的标识、评估时使用的工作区根与阶段工作目录、用于
 * 渲染 artifact 路径或模板的变量，以及本次评估的唯一 `gateEvaluationId`
 * （结果回写时据此忽略过期评估）。
 */
interface GateEvaluationContext {
  /** Run ID。 */
  runId: string;
  /** 阶段 ID。 */
  stageId: string;
  /** 阶段定义中的工作目录（工作区相对路径，用于推导 command 门禁默认 cwd）。 */
  stageCwd: string;
  /** 当前尝试 ID（回写结果时校验仍是当前尝试）。 */
  attemptId: string;
  /** 当前尝试序号（从 1 开始，用于规范结果路径判定）。 */
  attemptNo: number;
  /** 门禁定义。 */
  gate: GateDef;
  /** 门禁在阶段 `gates` 数组中的下标（对应 `attempt.gateResults[].gateIndex`）。 */
  gateIndex: number;
  /** 本次评估的唯一 ID（含 generation，用于区分同一门禁的多次评估）。 */
  gateEvaluationId: string;
  /** 工作区根目录（绝对路径，供门禁解析工作区内路径）。 */
  workspaceRoot: string;
  /** 渲染 artifact 门禁路径等模板时使用的变量（见 `attemptVars`）。 */
  vars: Record<string, string>;
}

/**
 * 生成单次尝试的模板变量，供 `renderTemplate` 渲染阶段 `prompt` 与 artifact 门禁
 * 路径使用。变量集固定为：`run.id`（Run ID）、`attempt`（从 1 开始的尝试序号）、
 * 以及每个已归一化输入对应的 `input.<key>`。全部值都是字符串；不包含阶段 ID、
 * 角色、上游结果或重试反馈，那些内容由 `_buildPrompt` 直接拼装。
 */
function attemptVars(run: RunRecord, attempt: AttemptRecord): Record<string, string> {
  const values: Record<string, string> = { 'run.id': run.id, attempt: String(attempt.attempt) };
  for (const [key, value] of Object.entries(run.inputs)) values[`input.${key}`] = String(value);
  return values;
}

/**
 * 返回阶段结果（Stage Result）的规范工作区相对路径（POSIX 分隔符）：
 * `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<attempt>/result.json`。
 *
 * 这是 Host 与阶段会话之间的完成契约：`_buildPrompt` 用它告诉会话把结果写到
 * 哪里，`_advanceGates` 用它判断 artifact 门禁路径是否就是本次尝试的规范结果
 * （决定 `GateRunner` 是否按 Stage Result 结构做强校验）。该路径参与持久化
 * Run 的恢复语义，修改格式会导致进行中的尝试与门禁判定失配。
 */
export function canonicalResultPath(runId: string, stageId: string, attempt: number): string {
  return `.dsh-plugin-workflow/runs/${runId}/${stageId}/attempt-${attempt}/result.json`;
}

/**
 * 生成用于在一次尝试的提示词开头打标的关联标记：
 * `[workflow-task <runId>/<stageId>/<attemptId>/<requestId>]`。
 *
 * 会话事件流是只追加的，且重试可能复用同一会话；Host 不能只靠“最后一条用户
 * 消息”判断提示词是否已投递，因此用包含本次尝试 ID 与请求 ID 的唯一标记，
 * 配合持久化的 `baselineSeq` 在事件流中定位本次尝试的 `user/message`（见
 * `findAttemptPrompt` / `analyzeAttemptEvents`）。标记同时存到
 * `attempt.promptMarker`，保证重启后对账使用同一字符串。
 */
function promptMarker(runId: string, stageId: string, attempt: AttemptRecord): string {
  return `[workflow-task ${runId}/${stageId}/${attempt.attemptId}/${attempt.requestId}]`;
}

/**
 * 把门禁定义渲染成便于人工阅读/展示的单行描述（artifact 路径与 JSON Schema
 * 提示、command 与 cwd/超时、manual 标签）。这是导出的展示辅助函数，不参与
 * 引擎内的门禁执行或判定。
 */
export function describeGate(gate: GateDef): string {
  if (gate.type === 'artifact') return `artifact: ${gate.path}${gate.jsonSchema ? ' (JSON Schema)' : ''}`;
  if (gate.type === 'command') return `command: ${gate.command} (cwd: ${gate.cwd}, timeout: ${gate.timeoutMs}ms)`;
  return `manual approval: ${gate.label}`;
}

/**
 * 工作流 Host 编排器：持有内存状态与后台驱动集合，对外提供查询/命令 API，
 * 对内串行推进 Run 状态机、执行门禁、记录审计并做崩溃恢复对账。
 *
 * 一个插件生命周期内通常只有一个实例（见 `plugin.ts`）；构造后必须先
 * `await init()` 完成状态装载与恢复，之后由 RPC 调用公开方法、由会话事件与
 * 定时器触发后台驱动。实例被 `dispose()` 后不再接受新的驱动。
 *
 * @remarks
 * 引擎自身不启动事件循环或 HTTP 服务；后台推进只发生在 `kick` 排入的微任务
 * 与注入的 `clock` 定时器回调中。宿主必须调用 `init()`、转发会话事件，并在
 * 卸载时调用 `dispose()`。
 */
export class WorkflowEngine {
  /** 状态持久化端口（构造时注入，见 `WorkflowEngineOptions.store`）。 */
  readonly store: WorkflowStore;
  /** 会话适配器（构造时注入，见 `WorkflowEngineOptions.adapter`）。 */
  readonly adapter: SessionAdapter;
  /** 自动门禁执行器；未注入时为内建 `GateRunner`。 */
  readonly gateRunner: GateExecutor;
  /** 时钟与定时器抽象；未注入时为 `SystemClock`。 */
  readonly clock: Clock;
  /** 工作区解析函数（构造时注入，必需）。 */
  readonly resolveWorkspace: (workspaceId: string) => MaybePromise<WorkspaceInfo | undefined>;
  /** `listWorkspaces` 构造参数的可选实现；为 `undefined` 时 `listWorkspaces()` 返回空数组。 */
  readonly listWorkspacesImpl: (() => MaybePromise<WorkspaceInfo[]>) | undefined;
  /** 日志器；未注入时为 `console`。 */
  readonly logger: WorkflowLogger;
  /** 调用方配置的引用（引擎只保存透传，不直接读取字段）。 */
  readonly config: WorkflowConfig;
  /** 状态提交后的通知回调（插件层用于广播事件流）。 */
  readonly onChange: () => void;
  /**
   * 串行化所有命令与驱动状态事务的互斥锁。`_runCommand` 与各驱动方法用
   * `lock.run` 包住“校验 + 修改 + 保存 + 通知”；`Locked` 后缀方法必须在持锁
   * 状态下调用。锁不可重入：持锁时不要再次调用 `this.lock.run`，否则 Promise
   * 链会等待自身而死锁。
   */
  readonly lock: AsyncMutex;
  /**
   * 内存中的完整持久化状态（runs/audits/commands/trusts/workspaceAudits）。
   * `init` 时从 store 装载或接受 `initial`，运行期所有修改都在 `lock` 内完成；
   * 命令失败时会被整体替换为执行前的深拷贝备份。读 API 返回的详情会克隆后
   * 再交给调用方，避免外部引用直接改到这里。
   */
  state: StoreState;
  /**
   * 每个 Run 至多一个的 watchdog 定时器表（runId → `clock.setTimeout` 句柄）。
   * 由 `_rescheduleAlarms` 整体重建：先清除旧定时器再按当前状态设置，回调只做
   * `kick(runId)`。`dispose` 会全部清除；定时器只负责唤醒驱动，不直接改状态。
   */
  readonly timers: Map<string, unknown>;
  /**
   * 当前正在执行（或已排队等待微任务执行）驱动循环的 Run ID 集合，用来保证
   * 同一 Run 的 `_driveOnce` 串行、不并发重入。
   */
  readonly driving: Set<string>;
  /** 驱动循环运行期间收到的再次 kick 请求；循环每轮开始时消费，结束后若仍存在则重新调度。 */
  readonly driveAgain: Set<string>;
  /** 生命周期标志：`dispose()` 后为 true，新的 `kick` 被忽略、循环尽快退出、不再重建定时器。 */
  disposed: boolean;
  /**
   * 定义校验结果的旁路缓存：仅对本次读取且校验通过的 `DefinitionItem` 对象，
   * 保存 role 文件原文（`RoleContents`）。角色原文不放进 `DefinitionItem`，避免
   * 经列表/详情 RPC 泄漏；`startRun` 在同一调用链里用刚读到的 item 从 WeakMap
   * 取回并快照到 `run.roles`。以对象身份为键，item 被回收后自动释放，不会跨
   * 两次读取复用（每次读取都会重新校验角色文件并生成新 item）。
   */
  private readonly roleContentsByItem = new WeakMap<DefinitionItem, RoleContents>();

  /**
   * 装配依赖并初始化空状态。三个必需依赖缺失时抛普通 `Error`（属于编程错误，
   * 不是面向用户的 `WorkflowError`）；可选依赖取默认值。此时尚未调用
   * `store.load()`，`state` 为空状态，需等待 `init()` 装载。
   */
  constructor({
    store,
    adapter,
    gateRunner,
    clock = new SystemClock(),
    resolveWorkspace,
    listWorkspaces,
    logger = console,
    config = {},
    onChange = () => {},
  }: WorkflowEngineOptions) {
    // 必需依赖做快速失败校验，避免构造出无法工作的实例。
    if (!store) throw new Error('WorkflowEngine requires a store');
    if (!adapter) throw new Error('WorkflowEngine requires a session adapter');
    if (typeof resolveWorkspace !== 'function') throw new Error('WorkflowEngine requires resolveWorkspace');
    this.store = store;
    this.adapter = adapter;
    this.gateRunner = gateRunner ?? new GateRunner();
    this.clock = clock;
    this.resolveWorkspace = resolveWorkspace;
    this.listWorkspacesImpl = listWorkspaces;
    this.logger = logger;
    this.config = config;
    this.onChange = onChange;
    this.lock = new AsyncMutex();
    // 初始为空状态；真正装载 store/initial 在 init() 中完成。
    this.state = emptyState();
    this.timers = new Map();
    this.driving = new Set();
    this.driveAgain = new Set();
    this.disposed = false;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * 装载持久化状态、执行重启恢复，并启动后台调度。由插件在启动时调用一次。
   *
   * 步骤：
   * 1. `initial` 存在时使用其深拷贝（测试/嵌入场景），否则从 `store.load()` 读取；
   *    对旧状态缺失的集合字段用 `??=` 补齐，避免历史数据/不完整初始状态导致
   *    后续访问抛错。
   * 2. `recover` 为真时，在锁内扫描所有非终态 Run：把当前阶段最后一次尝试中
   *    仍为 `pending` 的**非人工**门禁结果标记为 `stale`，记录 `staleAt` 与
   *    `gate/stale` 审计（reason: `host-restart`）。原因是外部自动门禁评估跨进程
   *    不会继续，旧结果不能信任；随后若有变化统一保存。人工门禁的 `pending`
   *    保持不变，因为它在等待用户决定，且对应 Run 可能正处于 `waiting_user`。
   * 3. 锁外对已取消的 Run 做一次 best-effort 会话取消清理
   *    （`_cancelRunSessionBestEffort`），处理上次进程遗留的活动会话。
   * 4. 重建 watchdog 定时器（`_rescheduleAlarms`），并对 `queued`/`running`
   *    的 Run 调用 `_kickActiveRuns()` 重新驱动，使崩溃前进行中的阶段继续对账；
   *    `paused`、`waiting_user`、`failed` 不会被自动推进。
   *
   * @param options 恢复选项，默认 `{}`。
   * @param options.recover 是否执行重启恢复；设为 `false` 时只装载状态并调度已有队列。
   * @param options.initial 可选的初始状态快照（会被克隆），优先于 `store.load()`。
   * @returns `this`，便于链式调用。
   */
  async init({ recover = true, initial }: { recover?: boolean; initial?: StoreState } = {}): Promise<this> {
    this.state = initial ? clone(initial) : await this.store.load();
    // 兼容旧版本/不完整初始状态：缺失的集合统一补空对象。
    this.state.runs ??= {};
    this.state.audits ??= {};
    this.state.commands ??= {};
    this.state.trusts ??= {};
    this.state.workspaceAudits ??= {};
    if (recover) {
      await this.lock.run(async () => {
        let changed = false;
        // 只修复仍可能被驱动的非终态 Run；终态 Run 的状态与审计已冻结。
        for (const run of Object.values(this.state.runs)) {
          if (TERMINAL_RUN.has(run.status)) continue;
          const stage = run.stages?.[run.currentStageId];
          const attempt = stage?.attemptRecords?.at(-1);
          if (!attempt) continue;
          // 非人工门禁的 pending 表示评估在崩溃前没有回写结果；旧评估已不可追踪，
          // 标记 stale 后由 _advanceGates 以新 generation 重新评估。
          for (const result of attempt.gateResults ?? []) {
            if (result.status === 'pending' && result.type !== 'manual') {
              result.status = 'stale';
              result.staleAt = nowIso(this.clock);
              this._touch(run, 'gate/stale', 'host', {
                stageId: stage.id,
                attempt: attempt.attempt,
                gateIndex: result.gateIndex,
                gateEvaluationId: result.gateEvaluationId,
                reason: 'host-restart',
              });
              changed = true;
            }
          }
        }
        // 恢复修改要先落盘，再进入后续驱动，确保 stale 标记不会因再次崩溃而丢失。
        if (changed) await this.store.save(this.state);
      });
      // 已取消 Run 的当前阶段可能残留仍活动的会话，启动时顺手尝试取消（失败仅告警）。
      for (const run of Object.values(this.state.runs)) {
        if (run.status === 'cancelled') await this._cancelRunSessionBestEffort(run);
      }
    }
    // 重建重试/超时定时器，并重新驱动可自动推进的 Run。
    this._rescheduleAlarms();
    this._kickActiveRuns();
    return this;
  }

  /**
   * 停止引擎的后台活动：置 `disposed` 标志、清除全部 watchdog 定时器并清空表。
   * 之后 `kick` 直接返回，`_rescheduleAlarms` 也不再创建定时器；已在执行的
   * 驱动循环会在下一次检查 `disposed` 时退出（正在执行的单个步骤仍可能先完成并
   * 保存自己的状态变更）。
   *
   * 注意：`dispose` 不保存状态、不取消 DSH 会话、不修改任何 Run；它只负责释放
   * 定时器与阻止后续驱动。通常由插件生命周期清理调用，并配合事件流关闭使用。
   */
  dispose() {
    this.disposed = true;
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer);
    this.timers.clear();
  }

  /**
   * 会话事件旁路入口（由插件在 DSH `session/event` 上调用）。
   *
   * 只关心 `turn/start`、`turn/end`、`user/message` 三类事件，其他事件忽略；
   * 会话 ID 取自 `session.id` 或 `session.header.id`。遍历所有 `queued`/`running`
   * 的 Run，若其当前阶段最后一次尝试的 `sessionId` 匹配，则 `kick(runId)` 让
   * 驱动尽快对账（`_reconcileRunning` / `_dispatchAttempt` 会自行读取事件并
   * 判断是否与本次尝试相关）。这里不直接修改状态，也不等待驱动完成。
   *
   * 只关注活动 Run 是刻意为之：`waiting_user`、`paused`、`failed` 等状态不允许
   * 被事件自动推进；`_driveOnce` 也会再次校验状态。事件仅作为快速通道，
   * 即使丢失，watchdog 定时器仍会兜底对账。
   *
   * @param session 触发事件的会话引用（可为空）。
   * @param event 会话事件（可为空；类型与序号由 adapter 的事件流决定）。
   */
  handleSessionEvent(session: SessionReference | null | undefined, event: SessionEvent | null | undefined): void {
    if (!session || !event) return;
    if (!['turn/start', 'turn/end', 'user/message'].includes(event.type)) return;
    const sessionId = session.id ?? session.header?.id;
    for (const run of Object.values(this.state.runs)) {
      if (!['running', 'queued'].includes(run.status)) continue;
      const stage = run.stages?.[run.currentStageId];
      const attempt = stage?.attemptRecords?.at(-1);
      if (attempt?.sessionId === sessionId) {
        this.kick(run.id);
        break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Read APIs
  // ---------------------------------------------------------------------------

  /**
   * 列出工作区，供 UI 选择。存在注入的 `listWorkspaces` 实现时原样返回其结果，
   * 否则返回空数组；不做额外校验或缓存。
   */
  async listWorkspaces(): Promise<WorkspaceInfo[]> {
    if (typeof this.listWorkspacesImpl === 'function') return this.listWorkspacesImpl();
    return [];
  }

  /**
   * 列出某工作区下 `.dsh-plugin-workflow/workflows/*.yaml` 的定义清单（按文件名
   * 排序）。每个文件独立读取并校验：可读取/校验失败的项以 `ok: false` 的
   * `DefinitionItem` 返回并带上错误列表，不会中断整个列表；工作区不存在或
   * 工作流目录本身非法时才抛错；已列出的文件若在读取瞬间消失，也会因 `mustExist`
   * 抛 `definition/not-found`。
   *
   * 返回的 `trusted`/`trustInfo` 基于当前 `state.trusts` 与文件内容/角色哈希
   * 的实时比对，不缓存信任结论。角色原文只进入 `roleContentsByItem` WeakMap，
   * 不出现在返回值中。
   *
   * @param workspaceId 工作区 ID。
   * @returns 工作区摘要与定义项列表。
   * @throws 工作区不存在或工作流目录非法时抛 `WorkflowError`。
   */
  async listDefinitions(workspaceId: string): Promise<DefinitionListResult> {
    const workspace = await this._workspace(workspaceId);
    const items = await this._listDefinitionFiles(workspace);
    return {
      workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root },
      items,
    };
  }

  /**
   * 读取单个工作流定义详情。
   *
   * 校验顺序：解析工作区 → 校验 `definitionId` 符合 `ID_PATTERN`（否则
   * `definition/not-found`）→ 强制读取 `${definitionId}.yaml`（文件不存在同样
   * `definition/not-found`）。文件存在但 YAML/结构校验失败时不会抛错，而是返回
   * `ok: false` 且带 `errors` 的 item；信任状态与角色缓存语义同 `listDefinitions`。
   *
   * @param workspaceId 工作区 ID。
   * @param definitionId 定义 ID（同时是 YAML 文件名，不含扩展名）。
   * @returns 工作区摘要与定义项（可能为无效项）。
   * @throws 工作区不存在、ID 格式非法或定义文件不存在。
   */
  async getDefinition(workspaceId: string, definitionId: string): Promise<DefinitionDetailResult> {
    const workspace = await this._workspace(workspaceId);
    if (typeof definitionId !== 'string' || !ID_PATTERN.test(definitionId)) {
      fail('definition/not-found', `Invalid definition id: ${definitionId}`);
    }
    const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
    return { workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root }, item };
  }

  /**
   * 列出 Run 摘要（按 `createdAt` 倒序，最新在前）。可按 `workspaceId` 过滤；
   * 不校验该工作区是否存在，未知工作区只会得到空列表。只返回摘要字段，不含
   * 审计、阶段详情与失败信息；`revision` 可直接用于后续带 CAS 的命令。
   * 同步读取内存状态（不加锁），返回值逐项新建，不暴露内部对象引用。
   *
   * @param query 可选过滤条件。
   */
  listRuns(query: RunListQuery = {}): RunListResult {
    let runs = Object.values(this.state.runs);
    if (query.workspaceId) runs = runs.filter((run) => run.workspaceId === query.workspaceId);
    runs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return {
      items: runs.map((run) => ({
        id: run.id,
        definitionId: run.definitionId,
        definitionName: run.definitionName,
        definitionVersion: run.definitionVersion,
        workspaceId: run.workspaceId,
        status: run.status,
        currentStageId: run.currentStageId,
        revision: run.revision,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      })),
    };
  }

  /**
   * 读取单个 Run 的完整详情：对外视图（已剔除 `workspaceRoot` 与角色原文）、
   * 审计链副本，以及根据当前状态实时计算的可用动作。不修改状态。
   *
   * @param runId Run ID。
   * @returns `RunDetail` 视图。
   * @throws Run 不存在时抛 `run/not-found`。
   */
  getRun(runId: string): RunDetail {
    const run = this._requireRun(runId);
    return this._runDetail(run);
  }

  /**
   * 校验某个 Run 的审计链完整性（序号连续、`prevHash` 连续、`entryHash` 匹配），
   * 并附带当前审计链末尾的 `auditSeq`（空链为 0）与 Run 当前 `revision`。
   * 仅覆盖该 Run 的审计，不校验 workspace 级审计。验证结果由 `verifyAuditChain`
   * 返回；该方法不修改状态。
   *
   * @param runId Run ID。
   * @throws Run 不存在时抛 `run/not-found`。
   */
  verifyAudit(runId: string): AuditVerification & { runId: string; auditSeq: number; revision: number } {
    const run = this._requireRun(runId);
    const audits = this.state.audits[runId] ?? [];
    const check = verifyAuditChain(audits);
    return { runId, ...check, auditSeq: audits.at(-1)?.auditSeq ?? 0, revision: run.revision };
  }

  /**
   * 解析并确认一个阶段可打开的 DSH 会话，供前端跳转到会话页。
   *
   * 选择规则：显式传入 `sessionId` 时，必须出现在该阶段的 `sessionIds` 列表中
   * （否则视为尚无可用会话，抛 `session/not-created`）；未传入时优先取最后一次
   * 尝试的 `sessionId`，再退回 `sessionIds` 最后一项。选定后通过
   * `adapter.hasSession` 确认会话仍存在（读取失败按不存在处理），不存在则抛
   * `session/not-found`。此方法只读状态、不创建会话。
   *
   * @param params Run、阶段与可选会话 ID。
   * @returns 定位结果（含 `workspaceId` 供客户端切到对应工作区）。
   * @throws Run/阶段不存在或没有已存在的可用会话。
   */
  async openSession({ runId, stageId, sessionId }: OpenSessionParams): Promise<OpenSessionResult> {
    const run = this._requireRun(runId);
    const stage = run.stages[stageId];
    if (!stage) fail('stage/not-found', `Unknown stage: ${stageId}`);
    let chosen: string | null = null;
    if (sessionId) {
      if (stage.sessionIds.includes(sessionId)) chosen = sessionId;
    } else {
      chosen = stage.attemptRecords.at(-1)?.sessionId ?? stage.sessionIds.at(-1) ?? null;
    }
    if (!chosen) fail('session/not-created', 'This stage has no created session');
    const exists = await this.adapter.hasSession(chosen).catch(() => false);
    if (!exists) fail('session/not-found', 'The stage session no longer exists');
    return { runId, stageId, sessionId: chosen, workspaceId: run.workspaceId };
  }

  // ---------------------------------------------------------------------------
  // Definition trust
  // ---------------------------------------------------------------------------

  /**
   * 信任某个“精确内容”的工作流定义，使其可以启动 Run。
   *
   * 作为带 `commandId` 的幂等命令执行（method: `definitions.trust`）：校验工作区
   * 与定义 ID → 强制读取并校验定义（无效直接 `definition/invalid`，不记录信任）
   * → 若提供 `expectedDefinitionHash` 必须与当前 hash 一致（否则
   * `definition/hash-mismatch`）→ 以 `workspaceId + definitionId + definitionHash +
   * roleHashes` 计算信任键；首次出现时写入 `state.trusts` 并追加 workspace 级
   * `definition/trusted` 审计，已存在则不做任何变更（重复信任不产生重复审计）。
   * 最后重新读取定义，返回带最新 `trusted`/`trustInfo` 的详情。
   *
   * 信任键包含角色文件哈希：定义或任一角色文件内容变化都会改变信任键，旧信任
   * 自动失效，无需手工撤销。
   *
   * @param params 命令参数（含工作区、定义 ID、可选预期 hash 与 commandId）。
   * @throws `definition/not-found`、`definition/invalid`、`definition/hash-mismatch` 等。
   */
  async trustDefinition(params: TrustDefinitionParams): Promise<DefinitionDetailResult> {
    return this._runCommand({
      ...params,
      method: 'definitions.trust',
      workspaceId: params.workspaceId,
      fn: async () => {
        const workspace = await this._workspace(params.workspaceId);
        const definitionId = params.definitionId;
        if (!ID_PATTERN.test(definitionId ?? '')) fail('definition/not-found', 'Invalid definition id');
        const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
        if (!item.ok) fail('definition/invalid', 'Workflow definition is invalid', { errors: item.errors });
        if (params.expectedDefinitionHash !== item.definitionHash) {
          fail('definition/hash-mismatch', 'Definition hash changed before trust was recorded', {
            expected: params.expectedDefinitionHash,
            actual: item.definitionHash,
          });
        }
        const key = this._trustKey(workspace.id, item.definition.id, item.definitionHash, item.roleHashes);
        if (!this.state.trusts[key]) {
          this.state.trusts[key] = {
            workspaceId: workspace.id,
            definitionId: item.definition.id,
            definitionHash: item.definitionHash,
            roleHashes: item.roleHashes,
            trustedAt: nowIso(this.clock),
          };
          this._appendWorkspaceAudit(workspace.id, 'definition/trusted', 'user', {
            definitionId: item.definition.id,
            definitionHash: item.definitionHash,
            roleHashes: item.roleHashes,
          });
        }
        return {
          workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root },
          item: await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true }),
        };
      },
    });
  }

  /**
   * 撤销某个定义在当前工作区下的信任记录（可选按 `expectedDefinitionHash` 只撤销
   * 指定内容版本的信任）。匹配到的每条记录都会删除并追加一条 workspace 级
   * `definition/trust-revoked` 审计；没有匹配项也不报错（幂等删除）。随后重新
   * 读取并返回定义详情，使调用方看到最新 `trusted` 状态。
   *
   * 撤销只影响之后的新 Run 启动；已启动的 Run 保存了自身定义、角色快照与哈希，
   * 其执行与审计不受影响。
   *
   * @param params 命令参数（含工作区、定义 ID、可选预期 hash 与 commandId）。
   */
  async revokeTrust(params: RevokeTrustParams): Promise<DefinitionDetailResult> {
    return this._runCommand({
      ...params,
      method: 'definitions.revokeTrust',
      workspaceId: params.workspaceId,
      fn: async () => {
        const workspace = await this._workspace(params.workspaceId);
        const definitionId = params.definitionId;
        if (!ID_PATTERN.test(definitionId ?? '')) fail('definition/not-found', 'Invalid definition id');
        const matching = Object.entries(this.state.trusts)
          .filter(([, record]) => record.workspaceId === workspace.id
            && record.definitionId === definitionId
            && (!params.expectedDefinitionHash || record.definitionHash === params.expectedDefinitionHash));
        for (const [key, record] of matching) {
          delete this.state.trusts[key];
          this._appendWorkspaceAudit(workspace.id, 'definition/trust-revoked', 'user', {
            definitionId,
            definitionHash: record.definitionHash,
          });
        }
        const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
        return {
          workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root },
          item,
        };
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Run commands
  // ---------------------------------------------------------------------------

  /**
   * 在工作区启动一个新的工作流 Run，并返回其详情（初始 `revision` 已因
   * `run/started` 审计递增为 1）。实际推进由命令提交后的 `_kickActiveRuns`
   * 异步触发（微任务），本方法不等待第一个阶段执行。
   *
   * 校验顺序：解析工作区 → 检查该工作区是否已有活动 Run（`ACTIVE_RUN`，含
   * `failed`；有则 `workspace/busy`）→ 校验定义 ID → 读取并校验定义（无效抛
   * `definition/invalid`）→ 可选 `expectedDefinitionHash` 比对（不符抛
   * `definition/hash-mismatch`）→ 必须已信任当前定义内容与角色（否则
   * `definition/untrusted`）→ 归一化并校验输入（`_validateRunInputs`）。
   *
   * 创建内容：快照定义、定义/源码/角色哈希、工作区根与标题、归一化后的输入；
   * 所有阶段先建为 `pending` 且无尝试/会话/产物；把定义校验时缓存的角色原文
   * 按 `item.roleHashes` 键快照进 `run.roles`（缺失时为空串）；`currentStageId`
   * 指向定义第一个阶段；`revision = 0` 后由 `_touch('run/started')` 变为 1。
   * 同时初始化 `state.audits[runId] = []`。
   *
   * @param params 启动参数（命令 ID、工作区、定义 ID、可选预期 hash 与输入）。
   * @returns 新 Run 的详情视图。
   * @throws 上述各校验对应的 `WorkflowError`。
   */
  async startRun(params: StartRunParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'runs.start',
      workspaceId: params.workspaceId,
      fn: async () => {
        const workspace = await this._workspace(params.workspaceId);
        const busy = Object.values(this.state.runs).find(
          (run) => run.workspaceId === workspace.id && ACTIVE_RUN.has(run.status),
        );
        if (busy) fail('workspace/busy', 'This workspace already has an active workflow run', { runId: busy.id, status: busy.status });
        const definitionId = params.definitionId;
        if (!ID_PATTERN.test(definitionId ?? '')) fail('definition/invalid', 'Invalid definition id');
        const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
        if (!item.ok) fail('definition/invalid', 'Workflow definition is invalid', { errors: item.errors });
        if (params.expectedDefinitionHash && params.expectedDefinitionHash !== item.definitionHash) {
          fail('definition/hash-mismatch', 'The workflow definition has changed', {
            expected: params.expectedDefinitionHash,
            actual: item.definitionHash,
          });
        }
        if (!item.trusted) fail('definition/untrusted', 'Trust this exact workflow definition and role set before starting');
        const inputs = this._validateRunInputs(item.definition, params.inputs);
        const runId = newId('wf');
        const createdAt = nowIso(this.clock);
        const stages: Record<string, StageRunRecord> = {};
        for (const stageDef of item.definition.stages) {
          stages[stageDef.id] = {
            id: stageDef.id,
            status: 'pending',
            sessionIds: [],
            attempts: 0,
            attemptRecords: [],
            artifacts: [],
            failure: null,
          };
        }
        const roleContents = this.roleContentsByItem.get(item) ?? {};
        const roles: Record<string, RoleSnapshot> = {};
        for (const role of Object.keys(item.roleHashes)) {
          roles[role] = { hash: item.roleHashes[role], content: roleContents[role] ?? '' };
        }
        const run: RunRecord = {
          id: runId,
          definitionId: item.definition.id,
          definitionName: item.definition.name,
          definitionVersion: item.definition.version,
          definitionHash: item.definitionHash,
          sourceHash: item.sourceHash,
          roleHashes: item.roleHashes,
          workspaceId: workspace.id,
          workspaceTitle: workspace.title ?? workspace.id,
          workspaceRoot: workspace.root,
          definition: item.definition,
          roles,
          status: 'queued',
          currentStageId: item.definition.stages[0].id,
          inputs,
          revision: 0,
          createdAt,
          updatedAt: createdAt,
          failure: null,
          retryAt: null,
          pausedFrom: null,
          stages,
        };
        this.state.runs[runId] = run;
        this.state.audits[runId] = [];
        this._touch(run, 'run/started', 'user', {
          definitionId: run.definitionId,
          definitionVersion: run.definitionVersion,
          definitionHash: run.definitionHash,
          sourceHash: run.sourceHash,
          workspaceId: workspace.id,
          inputKeys: Object.keys(inputs),
        });
        return this._runDetail(run);
      },
    });
  }

  /**
   * 暂停 Run。仅允许从 `running` 或 `waiting_user` 进入暂停；把原状态记入
   * `pausedFrom` 后置为 `paused`，并追加 `run/paused` 审计。暂停只改变 Run 的
   * 调度状态：不会取消或中断已投递的 DSH 会话，也不会修改阶段/尝试状态。
   * 暂停后驱动不再推进该 Run，watchdog 也不再为它设置定时器；人工门禁挂起时
   * 仍可恢复。恢复由 `resumeRun` 完成。
   *
   * 校验顺序：Run 存在 → 可选工作区匹配 → `expectedRevision` CAS → 状态可暂停。
   *
   * @param params 含 `runId`、可选 `workspaceId`、`expectedRevision`、`commandId`。
   * @returns 更新后的 Run 详情。
   * @throws `run/not-found`、`workspace/mismatch`、`run/revision-conflict`、`run/not-pausable`。
   */
  async pauseRun(params: RunRevisionParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'runs.pause',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (!['running', 'waiting_user'].includes(run.status)) {
          fail('run/not-pausable', `Run cannot be paused from ${run.status}`, { status: run.status });
        }
        run.pausedFrom = run.status;
        run.status = 'paused';
        this._touch(run, 'run/paused', 'user', { stageId: run.currentStageId, from: run.pausedFrom });
        return this._runDetail(run);
      },
    });
  }

  /**
   * 恢复暂停的 Run，根据暂停前的状态与当前阶段进度重新计算应恢复到的 Run 状态：
   * - 当前阶段为 `waiting_attention` 或 `failed`：恢复到 `failed`，并补上
   *   `run.failure`（优先沿用阶段失败信息，否则合成 `stage/needs-attention`），
   *   以便用户随后 `retryStage`；
   * - 当前阶段为 `retry_wait`/`running`/`creating`/`dispatching`/`pending`：恢复为
   *   `running`（命令提交后会重新调度驱动与定时器，退避未到则等到 `retryAt`）；
   * - 当前阶段为 `waiting_gate`：若该阶段最后一次尝试的人工门禁结果仍为
   *   `pending`，恢复到 `waiting_user` 等待人工决定；否则恢复到 `running` 让
   *   驱动继续推进门禁；
   * - 其他情况：若暂停前是 `waiting_user` 则回到 `waiting_user`，否则 `running`。
   * 清空 `pausedFrom` 并追加 `run/resumed` 审计。
   *
   * 不会恢复 `succeeded`/`cancelled`（它们本来就是终态且不可暂停）；恢复为
   * `failed`/`waiting_user` 时不会自动启动驱动，需后续人工动作。
   *
   * 校验顺序：Run 存在 → 可选工作区匹配 → `expectedRevision` CAS → 状态必须为 `paused`。
   *
   * @param params 含 `runId`、可选 `workspaceId`、`expectedRevision`、`commandId`。
   * @returns 更新后的 Run 详情。
   * @throws `run/not-found`、`workspace/mismatch`、`run/revision-conflict`、`run/not-paused`。
   */
  async resumeRun(params: RunRevisionParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'runs.resume',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (run.status !== 'paused') fail('run/not-paused', 'Only a paused run can be resumed', { status: run.status });
        const stage = run.stages[run.currentStageId];
        let target: RunStatus = run.pausedFrom === 'waiting_user' ? 'waiting_user' : 'running';
        if (stage && (stage.status === 'waiting_attention' || stage.status === 'failed')) {
          target = 'failed';
          run.failure = { ...(stage.failure ?? { code: 'stage/needs-attention', message: 'Stage needs attention after pause' }), stageId: stage.id };
        } else if (stage && ['retry_wait', 'running', 'creating', 'dispatching', 'pending'].includes(stage.status)) {
          target = 'running';
        } else if (stage?.status === 'waiting_gate') {
          const attempt = stage.attemptRecords.at(-1);
          const manualIndex = this._stageDef(run, stage.id).gates.findIndex((gate) => gate.type === 'manual');
          const manualResult = manualIndex >= 0 ? attempt?.gateResults.find((result) => result.gateIndex === manualIndex) : null;
          target = manualResult && manualResult.status === 'pending' ? 'waiting_user' : 'running';
        }
        run.status = target;
        run.pausedFrom = null;
        this._touch(run, 'run/resumed', 'user', { stageId: stage?.id, status: target });
        return this._runDetail(run);
      },
    });
  }

  /**
   * 取消 Run：把 Run 置为终态 `cancelled`，清理 `pausedFrom`/`retryAt`，并把当前
   * 尚未成功的阶段及其进行中的尝试标记为取消（阶段保留 `run/cancelled` 失败
   * 说明并清掉 `pendingRetry`；未结束的尝试补 `finishedAt`）。已成功的阶段与
   * 已结束的尝试保持原样，历史尝试与审计不会被删除。追加 `run/cancelled` 审计。
   *
   * 状态提交成功后，会在锁外对当前阶段的会话做一次 best-effort 取消
   * （`_cancelRunSessionBestEffort`，仅当适配器报告会话 active/running 时调用
   * `cancel`，失败只记 warn）。该清理不是命令事务的一部分：若命令校验失败或
   * 抛错，不会执行；清理失败也不会回滚取消结果。
   *
   * 校验顺序：Run 存在 → 可选工作区匹配 → `expectedRevision` CAS → 非终态
   * （`succeeded`/`cancelled` 抛 `run/not-cancellable`）。
   *
   * @param params 含 `runId`、可选 `workspaceId`、`expectedRevision`、`commandId`。
   * @returns 取消后的 Run 详情。
   * @throws `run/not-found`、`workspace/mismatch`、`run/revision-conflict`、`run/not-cancellable`。
   */
  async cancelRun(params: RunRevisionParams): Promise<RunDetail> {
    const detail = await this._runCommand({
      ...params,
      method: 'runs.cancel',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (TERMINAL_RUN.has(run.status)) {
          fail('run/not-cancellable', `Run is already ${run.status}`, { status: run.status });
        }
        run.status = 'cancelled';
        run.pausedFrom = null;
        run.retryAt = null;
        const stage = run.stages[run.currentStageId];
        if (stage && stage.status !== 'succeeded' && stage.status !== STAGE_CANCELLED) {
          stage.status = STAGE_CANCELLED;
          stage.pendingRetry = null;
          stage.failure = { code: 'run/cancelled', message: 'Run was cancelled by the user', at: nowIso(this.clock) };
          const attempt = stage.attemptRecords.at(-1);
          if (attempt && !['succeeded', 'failed', 'cancelled'].includes(attempt.status)) {
            attempt.status = 'cancelled';
            attempt.finishedAt = nowIso(this.clock);
          }
        }
        this._touch(run, 'run/cancelled', 'user', { stageId: stage?.id ?? null });
        return this._runDetail(run);
      },
    });
    // 命令已成功提交后再做外部会话清理；失败只告警，不影响取消结果。
    await this._cancelRunSessionBestEffort(this.state.runs[params.runId]);
    return detail;
  }

  /**
   * 人工重试当前阶段：仅当 Run 处于 `failed` 且当前阶段为 `waiting_attention` 或
   * `failed` 时可用，必须提供非空 `reason`（去除首尾空白后完整写入下一次尝试的
   * `retryContext.feedback`，并带入下一次提示词的 Retry context）。`targetAttempt`
   * 可选，用于乐观校验调用方看到的尝试号仍是当前尝试（不等于 `stage.attempts`
   * 时抛 `attempt/not-current`）。
   *
   * 通过 `_prepareNextAttemptLocked` 立刻创建下一次尝试：按阶段配置决定新建
   * 会话还是复用上次会话（若上次失败发生在建会话阶段，仍走创建/确认流程）；
   * Run 回到 `running`、清空失败与退避信息，并记录 `attempt/started`（含
   * `manual-retry` 原因）。命令提交后驱动自动接手后续创建/投递；复用会话时
   * 直接进入 `dispatching` 并投递，新建会话时先进入 `creating`。暂停中的 Run
   * 不允许重试，需先恢复。
   *
   * 注意人工重试不会重置 `stage.attempts`：新尝试仍会递增该计数，后续再次失败
   * 时的自动重试预算按累计尝试数判断。
   *
   * 校验顺序：Run 存在 → 可选工作区匹配 → `expectedRevision` CAS → 非暂停 →
   * 必须 `failed` → 非空 reason → 当前阶段可重试 → `targetAttempt` 匹配。
   *
   * @param params 重试参数（含 reason、可选 targetAttempt、版本与命令 ID）。
   * @returns 重试已排队后的 Run 详情。
   * @throws `run/paused`、`run/not-retryable`、`stage/reason-required`、`attempt/not-current` 等。
   */
  async retryStage(params: RetryStageParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'stages.retry',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (run.status === 'paused') fail('run/paused', 'Resume the run before manually retrying its stage');
        if (run.status !== 'failed') fail('run/not-retryable', `Run is ${run.status}; only a failed run can retry its stage`);
        if (typeof params.reason !== 'string' || params.reason.trim().length === 0) {
          fail('stage/reason-required', 'A non-empty reason is required for a manual retry');
        }
        const stage = run.stages[run.currentStageId];
        if (!stage || !['waiting_attention', 'failed'].includes(stage.status)) {
          fail('run/not-retryable', 'The current stage does not need or allow a manual retry');
        }
        if (params.targetAttempt !== undefined && params.targetAttempt !== stage.attempts) {
          fail('attempt/not-current', 'The requested attempt is no longer current', { currentAttempt: stage.attempts });
        }
        const previous = stage.attemptRecords.at(-1);
        const retryContext = {
          reason: 'manual-retry',
          feedback: params.reason.trim(),
          failedAttempt: previous?.attempt ?? stage.attempts,
          previousFailure: previous?.failure ?? stage.failure ?? null,
          at: nowIso(this.clock),
        };
        this._prepareNextAttemptLocked(run, stage, retryContext, 'user');
        return this._runDetail(run);
      },
    });
  }

  /**
   * 批准当前挂起的人工门禁（`_decideGate` 的 `approve=true` 便捷入口）。
   *
   * @param params 含 Run、可选工作区、`expectedRevision`、可选
   *   `gateIndex`/`gateEvaluationId`/`feedback` 与 `commandId`。
   * @returns 决定后的 Run 详情（`run.status` 回到 `running`）。
   * @throws 见 `_decideGate`。
   */
  async approveGate(params: DecideGateParams): Promise<RunDetail> {
    return this._decideGate({ ...params, approve: true });
  }

  /**
   * 拒绝当前挂起的人工门禁（`_decideGate` 的 `approve=false` 便捷入口）。拒绝
   * 必须提供非空 `feedback` 作为下一次尝试的修正依据。
   *
   * @param params 含 Run、可选工作区、`expectedRevision`、可选
   *   `gateIndex`/`gateEvaluationId`、`feedback` 与 `commandId`。
   * @returns 决定后的 Run 详情（`run.status` 先回到 `running`；若重试预算仍够，
   *   阶段进入 `retry_wait` 且 Run 保持 `running`，否则阶段与 Run 落到 `failed`）。
   * @throws 见 `_decideGate`。
   */
  async rejectGate(params: DecideGateParams): Promise<RunDetail> {
    return this._decideGate({ ...params, approve: false });
  }

  /**
   * 人工门禁决定的统一实现，由 `approveGate`/`rejectGate` 调用；作为带幂等
   * `commandId` 的命令执行（method 为 `gates.approve` 或 `gates.reject`）。
   *
   * 校验顺序（全部在命令锁内）：
   * 1. Run 存在 → 可选工作区匹配 → `expectedRevision` CAS；
   * 2. Run 不可为 `paused`（`run/paused`），且必须为 `waiting_user`
   *    （否则 `gate/not-waiting`）；
   * 3. 当前阶段必须处于 `waiting_gate`，且定义中存在人工门禁（均为
   *    `gate/not-waiting`）；若调用方给了 `gateIndex`，必须等于当前人工门禁的
   *    下标（`gate/not-current`）；
   * 4. 最后一次尝试必须存在，且该门禁下标上已有门禁结果；若给了
   *    `gateEvaluationId` 必须与当前结果一致（否则 `gate/not-current`，避免基于
   *    过期评估或错误尝试做决定）；
   * 5. `feedback` 会 trim 并截断到 4000 字符；拒绝时反馈不能为空
   *    （`gate/feedback-required`）。
   *
   * 幂等与冲突：若该门禁结果已为 `passed`/`failed`，同方向重复决定直接返回当前
   * 详情（不再写状态/审计）；反方向则抛 `gate/already-decided`。因此“同命令 ID
   * 重放”和“不同命令 ID 重复批准”都是安全的，但不能改判。
   *
   * 记账：写入 `actor='user'`、`feedback`、`decidedAt`/`finishedAt`；证据中补充
   * `label`、`actor`、`feedback`。批准：结果置 `passed`/`ok=true`，Run 回到
   * `running`，追加 `gate/approved` 审计；随后驱动会继续 `_advanceGates`，复用
   * 已通过的自动门禁结果并汇总产物推进阶段。拒绝：结果置 `failed`/`ok=false`，
   * 写入 `gate/rejected` 失败信息与审计，Run 先回到 `running`，再交给
   * `_scheduleRetryOrFailLocked` 按重试预算安排 `retry_wait`（自动退避重试）或
   * 直接 `failed`。
   *
   * @param params 决定参数；`approve` 为 `true` 表示批准。
   * @returns 决定后的 Run 详情。
   * @throws 上述校验与幂等冲突对应的 `WorkflowError`。
   */
  async _decideGate(params: DecideGateParams & { approve: boolean }): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: params.approve ? 'gates.approve' : 'gates.reject',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (run.status === 'paused') fail('run/paused', 'Approve or reject only after resuming the run');
        if (run.status !== 'waiting_user') fail('gate/not-waiting', `Run is not waiting for a manual gate (${run.status})`);
        const stage = run.stages[run.currentStageId];
        const stageDef = this._stageDef(run, stage.id);
        if (stage.status !== 'waiting_gate') fail('gate/not-waiting', 'The current stage is not waiting at a gate');
        const gateIndex = stageDef.gates.findIndex((gate) => gate.type === 'manual');
        if (gateIndex < 0) fail('gate/not-waiting', 'The current stage has no manual gate');
        const manualGate = stageDef.gates[gateIndex];
        if (!manualGate || manualGate.type !== 'manual') fail('gate/not-waiting', 'The current stage has no manual gate');
        if (params.gateIndex !== undefined && params.gateIndex !== gateIndex) {
          fail('gate/not-current', 'The requested gate index is not the current manual gate', { gateIndex });
        }
        const attempt = stage.attemptRecords.at(-1);
        if (!attempt) fail('gate/not-current', 'There is no pending manual gate evaluation');
        const result = attempt.gateResults.find((item) => item.gateIndex === gateIndex);
        if (!result) fail('gate/not-current', 'There is no pending manual gate evaluation');
        if (params.gateEvaluationId && params.gateEvaluationId !== result.gateEvaluationId) {
          fail('gate/not-current', 'The requested gate evaluation is not current', { gateEvaluationId: result.gateEvaluationId });
        }
        const feedback = typeof params.feedback === 'string' ? truncate(params.feedback.trim(), 4000) : '';
        if (!params.approve && feedback.length === 0) {
          fail('gate/feedback-required', 'Rejecting a manual gate requires written feedback for the next attempt');
        }
        if (result.status === 'passed' || result.status === 'failed') {
          const same = (result.status === 'passed') === Boolean(params.approve);
          if (!same) fail('gate/already-decided', 'This gate already has the opposite decision', { decision: result.status === 'passed' ? 'approved' : 'rejected' });
          return this._runDetail(run);
        }
        const time = nowIso(this.clock);
        result.actor = 'user';
        result.feedback = feedback;
        result.decidedAt = time;
        result.finishedAt = time;
        if (params.approve) {
          result.status = 'passed';
          result.ok = true;
          result.evidence = { ...(result.evidence ?? {}), label: manualGate.label, actor: 'user', feedback };
          run.status = 'running';
          this._touch(run, 'gate/approved', 'user', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex,
            gateEvaluationId: result.gateEvaluationId,
            feedback: safeAuditSummary(feedback, 1000),
          });
        } else {
          result.status = 'failed';
          result.ok = false;
          result.failure = { code: 'gate/rejected', message: feedback || 'Rejected by user' };
          result.evidence = { ...(result.evidence ?? {}), label: manualGate.label, actor: 'user', feedback };
          run.status = 'running';
          this._touch(run, 'gate/rejected', 'user', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex,
            gateEvaluationId: result.gateEvaluationId,
            feedback: safeAuditSummary(feedback, 1000),
          });
          this._scheduleRetryOrFailLocked(run, stage, attempt, {
            reason: 'gate-rejected',
            message: feedback || 'Manual gate rejected',
            feedback: feedback || 'The manual gate was rejected. Revise the work and request a new review.',
          });
        }
        return this._runDetail(run);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Definition loading
  // ---------------------------------------------------------------------------

  /**
   * 解析工作区，不存在时抛出 `workspace/not-found`。`resolveWorkspace` 可同步或
   * 异步；所有需要工作区根目录的入口都先经过这里。
   */
  async _workspace(workspaceId: string): Promise<WorkspaceInfo> {
    const workspace = await this.resolveWorkspace(workspaceId);
    if (!workspace) fail('workspace/not-found', `Unknown workspace: ${workspaceId}`);
    return workspace;
  }

  /**
   * 列出工作区 `.dsh-plugin-workflow/workflows` 目录下所有 `.yaml` 文件名（仅
   * 顶层，按文件名排序）。目录解析/类型非法时抛 `definition/directory-invalid`；
   * 目录不存在返回空数组。这里只读目录，不读取文件内容。
   */
  async _workflowFiles(workspace: WorkspaceInfo): Promise<string[]> {
    let resolved: ResolvedPath;
    try {
      resolved = await resolveInsideWorkspace(workspace.root, '.dsh-plugin-workflow/workflows', { allowDot: true });
    } catch (error) {
      fail('definition/directory-invalid', `Workflow directory is outside the workspace or unreadable: ${errorMessage(error)}`);
    }
    if (!resolved.exists) return [];
    const info = await stat(resolved.path);
    if (!info.isDirectory()) fail('definition/directory-invalid', '.dsh-plugin-workflow/workflows must be a directory');
    const entries = await readdir(resolved.path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.name.endsWith('.yaml'))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => entry.name);
  }

  /**
   * 逐个读取并校验工作流文件，返回与文件顺序一致的 `DefinitionItem` 列表。
   * 单项读取/校验失败会变成 `ok:false` 的 item 继续处理下一项，不会让整个列表
   * 抛错（`mustExist: true` 对已列出的文件只在并发删除等竞态下才会触发）。
   */
  async _listDefinitionFiles(workspace: WorkspaceInfo): Promise<DefinitionItem[]> {
    const files = await this._workflowFiles(workspace);
    const items: DefinitionItem[] = [];
    for (const file of files) {
      const item = await this._readDefinitionFile(workspace, file, { mustExist: true });
      items.push(item);
    }
    return items;
  }

  /**
   * 读取并校验单个工作流定义文件，是定义列表、详情、信任与启动 Run 的共同入口。
   *
   * 读取路径固定为 `.dsh-plugin-workflow/workflows/${fileName}`，大小上限约
   * 512 KiB（多读 1 字节用于让底层识别超限）。行为：
   * - 文件不存在或不是普通文件：`mustExist` 为真时抛 `definition/not-found`；
   *   否则返回 `ok:false` 的错误项（`definition/not-found`）。
   * - 其他读取错误：不抛错，返回错误项；超限映射为 `schema/too-large`，其余为
   *   `definition/unreadable`。
   * - 校验通过：构造 `ok:true` 的 item，计算信任键查询 `state.trusts` 得到
   *   `trusted`/`trustInfo`，并把 `validation.roleContents` 存入
   *   `roleContentsByItem`（不随 item 返回）。校验器会检查定义结构、阶段图
   *   （线性 `onSuccess`）、角色文件、预设可用性与模型覆盖能力，并产出
   *   `sourceHash`（源文件）、`definitionHash`（规范化定义）与 `roleHashes`。
   * - 校验失败：返回 `ok:false` 的错误项，`id` 退回文件名（去掉 `.yaml` 后缀），
   *   `definitionHash` 为 `null`、`roleHashes` 为空、不缓存角色内容；错误列表
   *   来自校验器。
   *
   * 注意 `ok:false` 的 item 也可能带 `sourceHash`，但 `definitionHash` 始终为
   * `null`；信任与启动流程只接受 `ok:true` 的 item。每次调用都会生成新的 item
   * 对象，因此信任键相同但 WeakMap 条目不跨调用复用。
   *
   * @param workspace 已解析的工作区。
   * @param fileName 工作流目录内的 YAML 文件名（如 `release.yaml`）。
   * @param options.mustExist 文件缺失时是抛错还是返回错误项。
   * @returns 有效项或错误项。
   */
  async _readDefinitionFile(
    workspace: WorkspaceInfo,
    fileName: string,
    { mustExist = false }: { mustExist?: boolean } = {},
  ): Promise<DefinitionItem> {
    const relative = `.dsh-plugin-workflow/workflows/${fileName}`;
    const fallbackId = fileName.replace(/\.yaml$/, '');
    let file: ResolvedFile;
    try {
      file = await readWorkspaceFile(workspace.root, relative, { maxBytes: 512 * 1024 + 1 });
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      if (code !== undefined && ['path/not-found', 'path/not-file'].includes(code)) {
        if (mustExist) fail('definition/not-found', `Workflow definition not found: ${fallbackId}`);
        return {
          id: fallbackId,
          fileName,
          relativePath: relative,
          ok: false,
          errors: [{ code: 'definition/not-found', path: '/', message }],
          definitionHash: null,
          roleHashes: {},
          trusted: false,
          trustInfo: null,
        };
      }
      return {
        id: fallbackId,
        fileName,
        relativePath: relative,
        ok: false,
        errors: [{
          code: code === 'path/too-large' ? 'schema/too-large' : 'definition/unreadable',
          path: '/',
          message,
        }],
        definitionHash: null,
        roleHashes: {},
        trusted: false,
        trustInfo: null,
      };
    }
    const validation = await validateWorkflowSource({
      workspaceRoot: workspace.root,
      rawText: file.bytes,
      fileName,
      checkPreset: (id) => this.adapter.checkPreset(id),
      supportsModelOverride: this.adapter.supportsModelOverride !== false,
    });
    let item: DefinitionItem;
    if (validation.ok) {
      const key = this._trustKey(workspace.id, validation.definition.id, validation.definitionHash, validation.roleHashes);
      const trust = this.state.trusts[key];
      item = {
        id: validation.definition.id,
        fileName,
        relativePath: relative,
        ok: true,
        errors: [],
        sourceHash: validation.sourceHash,
        definitionHash: validation.definitionHash,
        roleHashes: validation.roleHashes,
        definition: validation.definition,
        trusted: Boolean(trust),
        trustInfo: trust ?? null,
      };
      this.roleContentsByItem.set(item, validation.roleContents);
    } else {
      item = {
        id: fallbackId,
        fileName,
        relativePath: relative,
        ok: false,
        errors: validation.errors,
        sourceHash: validation.sourceHash,
        definitionHash: null,
        roleHashes: {},
        trusted: false,
        trustInfo: null,
      };
    }
    return item;
  }

  /**
   * 计算信任记录的键：对 `{ workspaceId, definitionId, definitionHash, roleHashes }`
   * 做规范化 JSON 后取摘要。把工作区、定义内容和角色文件哈希绑定在一起，任一
   * 变化都会得到不同的键，使旧信任自动失效；`canonicalJson` 保证对象键顺序
   * 不影响结果。同一工作区中内容完全相同的定义共享同一条信任记录。
   */
  _trustKey(workspaceId: string, definitionId: string, definitionHash: string, roleHashes: RoleHashes): string {
    return digest(canonicalJson({ workspaceId, definitionId, definitionHash, roleHashes }));
  }

  /**
   * 校验并归一化 Run 输入，返回 `key → string` 的最终输入表（供模板变量、提示词
   * 展示与持久化使用）。
   *
   * 规则：`rawInputs` 省略时视为 `{}`，提供时必须是普通对象（否则
   * `input/invalid` / `/inputs`）；只允许定义中声明的输入键，未知键报错；按定义
   * 遍历每个输入：未提供时回退到 `default`，仍缺且 `required` 则报错，否则归一
   * 化为空串；最终值必须是字符串且长度不超过 100000；若定义了 `pattern` 则编译
   * 正则并测试值是否匹配（正常定义校验已拦截非法正则，这里的编译失败兜底抛
   * `definition/invalid`，不匹配抛 `input/invalid`）。所有错误携带
   * `path: /inputs/<key>` 便于前端定位。
   *
   * @param definition 已通过校验的工作流定义。
   * @param rawInputs 调用方传入的原始输入。
   * @returns 仅包含定义输入键的字符串映射（含默认值）。
   */
  _validateRunInputs(definition: WorkflowDefinitionV1, rawInputs: unknown): Record<string, string> {
    if (rawInputs !== undefined && !isPlainObject(rawInputs)) {
      fail('input/invalid', 'Run inputs must be an object', { path: '/inputs' });
    }
    const input = rawInputs ?? {};
    for (const key of Object.keys(input)) {
      if (!(key in definition.inputs)) {
        fail('input/invalid', `Unknown input: ${key}`, { path: `/inputs/${key}` });
      }
    }
    const result: Record<string, string> = {};
    for (const [key, def] of Object.entries(definition.inputs)) {
      let value = input[key];
      if (value === undefined) value = def.default;
      if (value === undefined) {
        if (def.required) fail('input/invalid', `Missing required input: ${key}`, { path: `/inputs/${key}` });
        value = '';
      }
      if (typeof value !== 'string') {
        fail('input/invalid', `Input ${key} must be a string`, { path: `/inputs/${key}` });
      }
      if (value.length > 100000) fail('input/invalid', `Input ${key} is too long`, { path: `/inputs/${key}` });
      if (def.pattern) {
        let pattern;
        try {
          pattern = new RegExp(def.pattern);
        } catch {
          fail('definition/invalid', `Invalid input pattern for ${key}`);
        }
        if (!pattern.test(value)) fail('input/invalid', `Input ${key} does not match its pattern`, { path: `/inputs/${key}` });
      }
      result[key] = value;
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Command idempotency and persistence
  // ---------------------------------------------------------------------------

  /**
   * 执行一个带 `commandId` 的幂等命令，并串行化所有状态变更。
   *
   * 流程：
   * 1. 校验 `commandId` 为非空字符串且长度不超过 200（`command/invalid`）。
   * 2. 在 `this.lock` 内先查 `state.commands[commandId]`：
   *    - 已存在且 `method`/`workspaceId` 相同：成功记录直接返回深拷贝的 `value`，
   *      失败记录重新抛出保存的 `WorkflowError`（code/message/details 原样）；
   *      因此同一命令 ID 的重试不会再次执行副作用，也不会重复递增 revision。
   *    - 已存在但 `method` 或 `workspaceId` 不同：抛 `command/conflict`，防止
   *      调用方误用 ID 重放成另一种操作。
   * 3. 新命令：先 `clone(this.state)` 整份备份，再执行 `fn`。
   * 4. 成功：把 `{ method, workspaceId, ok:true, value: clone(value), createdAt }`
   *    写入 `state.commands`，`_save()` 持久化，随后 `_afterCommandCommit()`
   *    （重建定时器、kick 活动 Run、触发 `onChange`），最后返回本次的 `value`。
   * 5. 失败：把内存状态整体恢复为备份（撤销 `fn` 对 runs/audits/trusts 等所有
   *    修改）。若错误是 `WorkflowError`，再把失败结果
   *    `{ method, workspaceId, ok:false, error: error.toJSON(), createdAt }` 记入
   *    `commands`，并尽力 `_save()`（失败被吞掉）；然后原样抛出错误。非
   *    `WorkflowError` 异常不登记失败记录、不参与幂等重放，仅回滚内存态后抛出。
   *
   * 说明：`fn` 应只做状态修改与只读 I/O；它在事务中的内存修改由备份/恢复保证
   * 原子。保存失败也走失败分支回滚内存态（若抛的是 `WorkflowError`，还会尝试
   * 登记失败记录并再次保存）。驱动器的状态事务不经过本方法，而是各自在
   * `lock.run` 内完成。
   *
   * @remarks
   * 备份覆盖整份 `StoreState`，命令 `fn` 内的所有内存修改都会随异常一起撤销；
   * 命令锁同时串行化驱动事务，`fn` 中的慢 I/O 会延后其他命令与后台推进。
   * @param command 命令描述：`commandId`、用于幂等冲突比对的 `method`、可选的
   *   `workspaceId`（也参与冲突比对）以及执行函数 `fn`。
   * @returns `fn` 成功时返回的值（重放时为首次结果的深拷贝）。
   * @throws 校验错误、命令冲突、`fn` 抛出的错误，或重放的已记录错误。
   */
  async _runCommand<T>({
    commandId,
    method,
    workspaceId,
    fn,
  }: {
    commandId: string;
    method: string;
    workspaceId?: string;
    fn: () => Promise<T>;
  }): Promise<T> {
    if (typeof commandId !== 'string' || commandId.length === 0 || commandId.length > 200) {
      fail('command/invalid', 'A non-empty commandId is required');
    }
    const result = await this.lock.run(async (): Promise<{ value: T }> => {
      const existing = this.state.commands[commandId];
      if (existing) {
        if (existing.method !== method || existing.workspaceId !== workspaceId) {
          fail('command/conflict', 'This commandId was already used for a different operation', {
            method: existing.method,
            workspaceId: existing.workspaceId,
          });
        }
        if (existing.ok) return { value: clone(existing.value) as T };
        throw new WorkflowError(existing.error.code, existing.error.message, existing.error.details);
      }
      const backup = clone(this.state);
      try {
        const value = await fn();
        this.state.commands[commandId] = {
          method,
          workspaceId,
          ok: true,
          value: clone(value),
          createdAt: nowIso(this.clock),
        };
        await this._save();
        this._afterCommandCommit();
        return { value };
      } catch (error) {
        // 任何失败都先整体回滚，保证不会留下“半修改”的内存状态。
        this.state = backup;
        if (error instanceof WorkflowError) {
          // 已知业务错误登记为失败命令，使同一 commandId 重试得到相同错误；尽力保存。
          this.state.commands[commandId] = {
            method,
            workspaceId,
            ok: false,
            error: error.toJSON(),
            createdAt: nowIso(this.clock),
          };
          await this._save().catch(() => {});
        }
        throw error;
      }
    });
    return result.value;
  }

  /**
   * 将当前内存状态交给持久化端口落盘。调用方必须已经持有 `this.lock`（或处于
   * 启动期单线程上下文）；成功返回后状态才算提交完成，随后才触发通知/调度。
   */
  async _save(): Promise<void> {
    await this.store.save(this.state);
  }

  /**
   * 命令成功提交后的统一收尾：重建重试/超时定时器、kick 处于 `queued`/`running`
   * 的 Run、触发 `onChange` 通知前端刷新。调用时仍在命令锁内；`kick` 只是排入
   * 微任务，不会在当前命令返回前重入执行。失败命令不会走到这里。
   */
  _afterCommandCommit(): void {
    this._rescheduleAlarms();
    this._kickActiveRuns();
    this.onChange();
  }

  /**
   * 驱动步骤提交后的收尾：重建定时器并触发 `onChange`。驱动方法本身返回
   * “是否继续”给 `kick` 的循环，因此这里不再调用 `_kickActiveRuns`，避免重复
   * 调度当前 Run。
   */
  _afterDriveCommit(): void {
    this._rescheduleAlarms();
    this.onChange();
  }

  /**
   * 向 workspace 级审计链追加一条记录（当前用于信任/撤销信任等不属于单个 Run
   * 的操作）。审计链按 `workspaceId` 独立存储，`runId` 记为
   * `workspace:<workspaceId>`，`revision` 使用该链自己的递增序号（从 1 开始），
   * 与任何 Run 的 revision 无关；`appendAudit` 负责序号与前向哈希。
   */
  _appendWorkspaceAudit(workspaceId: string, type: string, actor: string, payload: Record<string, unknown>): void {
    const list = (this.state.workspaceAudits[workspaceId] ??= []);
    const revision = (list.at(-1)?.revision ?? 0) + 1;
    appendAudit(list, {
      time: nowIso(this.clock),
      runId: `workspace:${workspaceId}`,
      revision,
      type,
      actor,
      payload,
    });
  }

  /**
   * 记录一次 Run 状态变更：先递增 `run.revision` 并刷新 `updatedAt`，再向该 Run
   * 的审计链追加一条记录（`revision` 与 `run.updatedAt` 对齐）。这是所有人工
   * 命令做 CAS 的版本来源，也是审计链与状态同步的关键；调用方负责随后 `_save()`。
   * `type`/`payload` 由各流程定义（如 `run/started`、`gate/passed`），带自由文本
   * 的 payload 通常经 `safeAuditSummary` 截断后再写入审计。
   */
  _touch(run: RunRecord, type: string, actor: string, payload: Record<string, unknown>): void {
    run.revision += 1;
    run.updatedAt = nowIso(this.clock);
    const audits = (this.state.audits[run.id] ??= []);
    appendAudit(audits, {
      time: run.updatedAt,
      runId: run.id,
      revision: run.revision,
      type,
      actor,
      payload,
    });
  }

  /**
   * 按 ID 取 Run，不存在（或 ID 非字符串）时抛 `run/not-found`。
   */
  _requireRun(runId: string): RunRecord {
    const run = typeof runId === 'string' ? this.state.runs[runId] : undefined;
    if (!run) fail('run/not-found', `Unknown run: ${runId}`);
    return run;
  }

  /**
   * 可选的归属校验：调用方提供 `workspaceId` 时要求 Run 属于该工作区，否则抛
   * `workspace/mismatch`（details 带 Run 真正的 workspaceId）；不提供时跳过校验。
   */
  _checkWorkspace(run: RunRecord, workspaceId: string | undefined): void {
    if (workspaceId !== undefined && run.workspaceId !== workspaceId) {
      fail('workspace/mismatch', 'Run does not belong to this workspace', { workspaceId: run.workspaceId });
    }
  }

  /**
   * CAS 版本校验：`expectedRevision` 必须是整数且等于 Run 当前 `revision`，否则
   * 抛 `run/revision-conflict`，details 返回当前 revision 与 status 供前端刷新
   * 后重试。非整数（缺失/NaN/字符串）一律视为冲突。
   */
  _checkRevision(run: RunRecord, expectedRevision: number): void {
    if (!Number.isInteger(expectedRevision) || expectedRevision !== run.revision) {
      fail('run/revision-conflict', 'The run changed since it was last read', {
        revision: run.revision,
        status: run.status,
      });
    }
  }

  /**
   * 生成可安全交给 UI/RPC 的 Run 视图：深拷贝后剔除 `workspaceRoot`（宿主机
   * 绝对路径）与 `roles`（角色文件原文快照）。保留 `definition`、输入、阶段与
   * 尝试、门禁结果等运行所需信息，供界面展示与排障；`workspaceRoot`/`roles`
   * 属于 Host 内部与提示词构造材料，不应经列表/详情接口外泄。由于先 `clone`，
   * 调用方修改返回对象不会影响引擎内的真实状态。
   */
  _publicRun(run: RunRecord): RunViewRecord {
    const { workspaceRoot: _workspaceRoot, roles: _roles, ...view } = clone(run);
    return view;
  }

  /**
   * 根据当前状态实时计算 UI 可执行动作，避免前端自行推断状态机：
   * - `pause`：Run 为 `running` 或 `waiting_user`；
   * - `resume`：Run 为 `paused`；
   * - `cancel`：Run 非终态（`succeeded`/`cancelled` 之外）；
   * - `retry`：Run 为 `failed`，且当前阶段处于 `waiting_attention` 或 `failed`；
   * - `approve`：Run 为 `waiting_user` 且当前阶段在 `waiting_gate`；
   * - `openSession`：最后一次尝试有 `sessionId`，且其失败阶段不是 `create`
   *   （建会话失败时预分配 ID 并不可用），并且当前阶段存在且不处于 `pending`/
   *   `creating`（此时还没有可用会话）。
   * 这些条件与各命令方法内的校验保持一致；若修改校验逻辑需同步更新本函数。
   */
  _computeActions(run: RunRecord): RunActions {
    const stage = run.stages?.[run.currentStageId];
    const attempt = stage?.attemptRecords?.at(-1);
    const hasUsableSession = Boolean(
      attempt?.sessionId
        && attempt.failure?.phase !== 'create'
        && stage !== undefined
        && !['pending', 'creating'].includes(stage.status),
    );
    return {
      pause: ['running', 'waiting_user'].includes(run.status),
      resume: run.status === 'paused',
      cancel: !TERMINAL_RUN.has(run.status),
      retry: run.status === 'failed' && stage !== undefined && ['waiting_attention', 'failed'].includes(stage.status),
      approve: run.status === 'waiting_user' && stage?.status === 'waiting_gate',
      openSession: hasUsableSession,
    };
  }

  /**
   * 组装 Run 详情响应：对外 Run 视图、审计链深拷贝、实时动作列表。每次调用都
   * 生成新对象与克隆数据，调用方可安全持有。
   */
  _runDetail(run: RunRecord): RunDetail {
    return {
      run: this._publicRun(run),
      audits: clone(this.state.audits[run.id] ?? []),
      actions: this._computeActions(run),
    };
  }

  // ---------------------------------------------------------------------------
  // Background driver
  // ---------------------------------------------------------------------------

  /**
   * 请求驱动所有可自动推进的 Run（`queued`/`running`）。`waiting_user`、`paused`、
   * `failed` 与终态不在此列：它们必须等待人工动作或（恢复后）重新入列。通常在
   * `init` 与命令提交后调用；`kick` 会合并重复请求。
   */
  _kickActiveRuns(): void {
    for (const run of Object.values(this.state.runs)) {
      if (['queued', 'running'].includes(run.status)) this.kick(run.id);
    }
  }

  /**
   * 请求在微任务中推进某个 Run。可重复调用，内部做了合并与串行化：
   *
   * - `disposed` 后直接忽略，避免卸载后继续改状态。
   * - 若该 Run 已有驱动循环（`driving` 含它），只把 ID 记入 `driveAgain`，由现有
   *   循环在本轮结束后消费；否则加入 `driving` 并 `queueMicrotask` 启动循环。
   * - 循环每轮先清除 `driveAgain`，再 `_driveOnce`：返回 `true` 立即继续；
   *   返回 `false` 时若期间又有新 kick（`driveAgain` 重新出现）也继续，否则退出。
   *   `disposed` 后立即退出。
   * - 未捕获异常会记录 `logger.error` 并调用 `_recordDriveFailure` 把 Run 落到需
   *   人工处理的状态（失败记录本身尽力而为）。
   * - `finally` 中移除 `driving`；若循环期间积累了新的 kick 且未卸载，则再次
   *   `kick` 重新排队，保证不丢唤醒。
   *
   * 注意：此方法同步返回，不等待驱动完成；驱动中的状态事务由各方法自行加锁。
   *
   * @param runId 要推进的 Run ID。
   */
  kick(runId: string): void {
    if (this.disposed) return;
    if (this.driving.has(runId)) {
      this.driveAgain.add(runId);
      return;
    }
    this.driving.add(runId);
    queueMicrotask(async () => {
      try {
        for (;;) {
          this.driveAgain.delete(runId);
          const more = await this._driveOnce(runId);
          if (this.disposed) break;
          if (!more) {
            if (this.driveAgain.has(runId)) continue;
            break;
          }
        }
      } catch (error) {
        this.logger.error?.(`workflow: driver failed for ${runId}: ${errorStack(error)}`);
        await this._recordDriveFailure(runId, error).catch(() => {});
      } finally {
        this.driving.delete(runId);
        if (this.driveAgain.has(runId) && !this.disposed) this.kick(runId);
      }
    });
  }

  /**
   * 执行一轮驱动分派：先在锁内读取 Run 当前阶段与最后一次尝试的快照，再按阶段
   * 状态分发给对应的步骤。快照只用于选择入口；每个步骤都会在锁内重新校验状态
   * 与 `attemptId`，因此快照过期或并发命令改变了状态时不会误推进。
   *
   * 分发表：
   * - `pending` → `_beginAttempt`：创建下一次尝试（首次进入阶段）；
   * - `creating` → `_createStageSession`：确认/创建 DSH 会话；
   * - `dispatching` → `_dispatchAttempt`：建立基线并投递提示词；
   * - `running` → `_reconcileRunning`：对账 turn 结束、稳定空闲、超时；
   * - `waiting_gate` → `_advanceGates`：执行/等待门禁并推进阶段；
   * - `retry_wait` → `_beginRetryIfDue`：退避到期后开始下一次尝试；
   * - 其他状态（`waiting_attention`、`failed`、`succeeded`、`cancelled`）→ 返回
   *   `false`，表示没有可自动推进的动作。
   * Run 不存在或已不是 `queued`/`running` 时也返回 `false`。
   *
   * @param runId Run ID。
   * @returns `true` 表示驱动应立即继续下一轮（刚刚完成了可立即推进的状态转换）；
   *   `false` 表示停下等待外部事件、人工操作或定时器，或该 Run 不应继续驱动。
   */
  async _driveOnce(runId: string): Promise<boolean> {
    const snapshot = await this.lock.run(() => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return null;
      const stage = run.stages[run.currentStageId];
      const attempt = stage?.attemptRecords?.at(-1);
      return {
        runStatus: run.status,
        stageId: stage?.id,
        stageStatus: stage?.status,
        attemptId: attempt?.attemptId,
      };
    });
    if (!snapshot || !snapshot.stageId) return false;
    switch (snapshot.stageStatus) {
      case 'pending':
        return this._beginAttempt(runId, snapshot.stageId);
      case 'creating':
        return this._createStageSession(runId, snapshot.stageId, snapshot.attemptId);
      case 'dispatching':
        return this._dispatchAttempt(runId, snapshot.stageId, snapshot.attemptId);
      case 'running':
        return this._reconcileRunning(runId, snapshot.stageId, snapshot.attemptId);
      case 'waiting_gate':
        return this._advanceGates(runId);
      case 'retry_wait':
        return this._beginRetryIfDue(runId, snapshot.stageId);
      default:
        return false;
    }
  }

  /**
   * 驱动过程中出现未预期异常时的兜底记账：把当前阶段最后一次尝试标记为失败
   * （`phase` 记录异常发生时阶段状态，`code` 取错误码或 `engine/error`，消息截断
   * 到 1000 字符），阶段置为 `waiting_attention`，Run 置为 `failed`，写入
   * `run.failure` 与 `engine/error` 审计并保存。
   *
   * 置为 `waiting_attention` 而不是自动重试，是为了避免同一引擎缺陷导致无限
   * 空转；用户可检查后通过 `retryStage` 继续。若 Run 不存在、已非活动状态、
   * 或当前阶段没有尝试记录，则不做任何修改。调用方（`kick`）会吞掉该方法自身
   * 的异常，保证驱动循环能退出。
   */
  async _recordDriveFailure(runId: string, error: unknown): Promise<void> {
    await this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return;
      const stage = run.stages[run.currentStageId];
      const attempt = stage?.attemptRecords?.at(-1);
      if (!stage || !attempt) return;
      const message = truncate(errorMessage(error), 1000);
      attempt.status = 'failed';
      attempt.failure = { phase: stage.status, code: errorCode(error) ?? 'engine/error', message, at: nowIso(this.clock) };
      attempt.finishedAt = nowIso(this.clock);
      stage.status = 'waiting_attention';
      stage.failure = attempt.failure;
      run.status = run.status === 'paused' ? 'paused' : 'failed';
      run.failure = { stageId: stage.id, attempt: attempt.attempt, code: 'engine/error', message };
      this._touch(run, 'engine/error', 'host', { stageId: stage.id, attempt: attempt.attempt, message: safeAuditSummary(message) });
      await this._save();
      this._afterDriveCommit();
    });
  }

  /**
   * 为处于 `pending` 的当前阶段创建第一次尝试：校验 Run 可驱动、阶段仍是
   * `pending` 且为当前阶段，然后调用 `_prepareNextAttemptLocked`（无重试上下文，
   * actor 为 `host`），保存并通知。返回 `true` 让驱动立即继续创建会话/投递。
   *
   * @param runId Run ID。
   * @param stageId 阶段 ID（来自 `_driveOnce` 快照，锁内会再次确认）。
   * @returns 尝试已创建返回 `true`；状态不满足返回 `false`。
   */
  async _beginAttempt(runId: string, stageId: string): Promise<boolean> {
    const progress = await this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      if (!stage || stage.status !== 'pending' || run.currentStageId !== stageId) return false;
      this._prepareNextAttemptLocked(run, stage, null, 'host');
      await this._save();
      this._afterDriveCommit();
      return true;
    });
    return progress;
  }

  /**
   * 处理 `retry_wait`：若退避时间 `run.retryAt` 尚未到达，只重建定时器并返回
   * `false`；到期后以阶段保存的 `pendingRetry`（缺失时用通用重试上下文兜底）
   * 调用 `_prepareNextAttemptLocked` 开始下一次尝试，保存并通知。`paused` 的 Run
   * 不会进入这里（驱动不处理 paused），暂停期间退避到期也不会提前开始，恢复后
   * 重新驱动的第一次检查即可继续。
   *
   * @param runId Run ID。
   * @param stageId 阶段 ID。
   * @returns 新尝试已创建返回 `true`；未到期或状态不满足返回 `false`。
   */
  async _beginRetryIfDue(runId: string, stageId: string): Promise<boolean> {
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      if (!stage || stage.status !== 'retry_wait' || run.currentStageId !== stageId) return false;
      if (run.retryAt && Date.parse(run.retryAt) > this.clock.now()) {
        this._rescheduleAlarms();
        return false;
      }
      const fallbackRetry: RetryContext = {
        reason: 'retry',
        feedback: 'The previous attempt failed. Continue from the current workspace state and satisfy every gate.',
        failedAttempt: stage.attempts,
        at: nowIso(this.clock),
      };
      this._prepareNextAttemptLocked(run, stage, stage.pendingRetry ?? fallbackRetry, 'host');
      await this._save();
      this._afterDriveCommit();
      return true;
    });
  }

  /**
   * 在锁内准备当前阶段的下一次尝试（首次启动、自动重试、人工重试共用）。调用
   * 前必须持有 `this.lock`；本方法只改内存状态并追加审计，不保存、不通知，由
   * 调用方负责 `_save()` 与 `_afterDriveCommit()`。
   *
   * 会话选择与 `fresh` 判定：
   * - 首次尝试（`attempts === 0`）、阶段尚无会话 ID，或阶段配置
   *   `freshSessionOnRetry === true` 时，预分配新的 `ses_wf` ID 并加入
   *   `stage.sessionIds`，本次尝试走新建会话流程；
   * - 否则复用 `sessionIds` 最后一项（仍不存在则兜底新分配），让重试在同一
   *   DSH 会话上下文中继续（保留历史对话）；若上次失败发生在 `create` 阶段
   *   （`previousAttempt.failure.phase === 'create'`），即使复用同一预分配 ID，
   *   也必须重新走 `creating`：上次没有留下可用会话，需要先对账存在性/创建后
   *   再投递。
   *
   * 新尝试记录字段：`attemptId`、递增的 `attempt` 序号、`sessionId`、`requestId`；
   * 初始状态为 `creating`（需要建会话）或 `dispatching`（可直接投递）；基线
   * `baselineSeq`、`promptDigest`、`acceptedAt`、`endSeq`、`turn` 全部清零，
   * `gateResults` 为空，重试时写入 `retryContext`。随后同步更新阶段与 Run：
   * `stage.attempts` 递增、追加尝试、阶段状态跟随尝试初始状态、清理阶段失败与
   * `pendingRetry`；Run 置为 `running`、当前阶段指向本阶段、清空 `retryAt`/
   * `pausedFrom`/`failure`。审计类型：首次为 `stage/started`，之后为
   * `attempt/started`，payload 记录会话是否新建、重试原因等。
   *
   * 幂等/恢复要点：预分配 `sessionId` 与尝试记录会在调用方保存后先于会话创建落盘，
   * 因此重启后可从 `creating` 或 `dispatching` 继续；`attemptId` 用来让旧尝试的
   * 迟到结果被 `_currentAttempt` 忽略。
   *
   * @param run Run 记录（调用方已校验可驱动）。
   * @param stage 当前阶段记录（`pending`/`retry_wait` 或人工重试场景）。
   * @param retryContext 重试上下文；首次启动为 `null`。
   * @param actor 审计操作者：`host`（自动/驱动）或 `user`（人工重试）。
   */
  _prepareNextAttemptLocked(
    run: RunRecord,
    stage: StageRunRecord,
    retryContext: RetryContext | null,
    actor: string,
  ): void {
    const stageDef = run.definition.stages.find((item) => item.id === stage.id);
    if (!stageDef) fail('definition/invalid', `Stage definition missing: ${stage.id}`);
    const previousAttempt = stage.attemptRecords.at(-1);
    const fresh = stage.attempts === 0 || stage.sessionIds.length === 0 || stageDef.freshSessionOnRetry === true;
    const previousSessionId = stage.sessionIds.at(-1);
    const sessionId = fresh ? newId('ses_wf') : (previousSessionId ?? newId('ses_wf'));
    if (fresh) stage.sessionIds.push(sessionId);
    // 上次建会话失败时并没有留下可用会话；复用它的预分配 ID 时，必须先重新
    // 对账存在性（或重新创建）后才能投递，而不能直接进入 dispatching。
    // A failed create did not leave a usable session. Reusing its preallocated
    // id must first reconcile existence (or create it) again before dispatch.
    const needsCreate = fresh || previousAttempt?.failure?.phase === 'create';
    const attemptNo = stage.attempts + 1;
    const time = nowIso(this.clock);
    const attempt: AttemptRecord = {
      attemptId: newId('att'),
      attempt: attemptNo,
      stageId: stage.id,
      sessionId,
      requestId: newId('req'),
      status: needsCreate ? 'creating' : 'dispatching',
      baselineSeq: null,
      promptDigest: null,
      acceptedAt: null,
      endSeq: null,
      turn: null,
      createdAt: time,
      updatedAt: time,
      gateResults: [],
      ...(retryContext ? { retryContext } : {}),
    };
    stage.attempts = attemptNo;
    stage.attemptRecords.push(attempt);
    stage.status = attempt.status;
    stage.failure = null;
    stage.pendingRetry = null;
    run.status = 'running';
    run.currentStageId = stage.id;
    run.retryAt = null;
    run.pausedFrom = null;
    run.failure = null;
    this._touch(run, attemptNo === 1 ? 'stage/started' : 'attempt/started', actor, {
      stageId: stage.id,
      attempt: attemptNo,
      attemptId: attempt.attemptId,
      sessionId,
      requestId: attempt.requestId,
      freshSession: fresh,
      reason: retryContext?.reason ?? null,
    });
  }

  /**
   * 从 Run 快照的定义中取阶段定义，缺失说明已持久化 Run 与定义不一致（不应
   * 发生），抛 `definition/invalid`。不做锁校验，调用方按上下文持锁或只读。
   */
  _stageDef(run: RunRecord, stageId: string): StageDef {
    const definition = run.definition.stages.find((item) => item.id === stageId);
    if (!definition) fail('definition/invalid', `Stage definition missing: ${stageId}`);
    return definition;
  }

  /**
   * 返回阶段最后一次尝试，仅当它仍是 `attemptId` 指定的那次尝试时；否则返回
   * `null`。用于在锁内校验异步/后台步骤操作的是否仍是当前尝试，防止旧尝试的
   * 迟到结算覆盖新尝试。
   */
  _currentAttempt(run: RunRecord, stage: StageRunRecord, attemptId: string | undefined): AttemptRecord | null {
    const attempt = stage.attemptRecords.at(-1);
    if (!attempt || attempt.attemptId !== attemptId) return null;
    return attempt;
  }

  /**
   * 为一次阶段尝试构造确定性的执行提示词与关联标记。
   *
   * 提示词由 Host 全权生成，阶段会话只负责执行当前阶段并写结果，不负责推进
   * 工作流；内容顺序固定（便于审计与 digest 可比）：
   * 1. 关联标记行（`promptMarker`）与总则：只完成本阶段、停止、不要自行开启
   *    下一阶段或决定门禁；
   * 2. `## Role`：若阶段声明 `role`，注入 Run 启动时快照的角色原文；
   * 3. `## Task`：用 `attemptVars`（`run.id`、`attempt`、`input.*`）渲染阶段
   *    `prompt` 模板；
   * 4. `## Run inputs`：列出归一化后的输入键值；
   * 5. `## Upstream handoff`：按定义顺序取上一阶段；若上一阶段最后一次尝试的
   *    artifact 门禁证据里捕获了 `stageResult`，内联其 JSON 与 SHA-256；否则
   *    说明未捕获、让会话自行检查共享工作区中的声明产物；
   * 6. `## Workspace and write boundary`：工作区根、阶段 cwd、写范围提示（未声明
   *    / `[]` / 建议列表），并明确写范围只是建议、Host 不强制、工作区与其他
   *    会话共享；
   * 7. `## Required completion contract`：要求把 Stage Result（schemaVersion 1）
   *    写到规范结果路径（`canonicalResultPath`），列出必填/可选字段、禁止未知
   *    字段，声明结果只是交接声明、成功与否由 Host 门禁决定；有角色时给出引用
   *    的角色快照 hash；
   * 8. `## Host-verified gates after your turn`：按定义顺序列出每个门禁（artifact
   *    路径按模板渲染并标注 JSON Schema；command 含 cwd/超时；manual 含标签）；
   * 9. `## Retry context`（仅重试时）：原因、上一次失败 JSON、反馈，以及要求
   *    针对失败证据修复并重新满足门禁的说明。
   *
   * 返回值中的 `marker` 与写入 `attempt.promptMarker`、用于事件流对账的标记一致；
   * 文本末尾固定带一个换行。调用方（`_dispatchAttempt`）会在投递前记录
   * `promptDigest`，但事件对账依赖的是标记而非 digest。
   *
   * @param run Run 记录。
   * @param stage 当前阶段记录。
   * @param attempt 本次尝试记录（读取重试上下文等）。
   * @returns 提示词全文与关联标记。
   */
  _buildPrompt(run: RunRecord, stage: StageRunRecord, attempt: AttemptRecord): { text: string; marker: string } {
    // 模板变量来自 Run 输入与尝试序号；结果路径与标记必须与投递/对账逻辑共用同一生成函数。
    const stageDef = this._stageDef(run, stage.id);
    const values = attemptVars(run, attempt);
    const renderedTask = renderTemplate(stageDef.prompt, values);
    const marker = promptMarker(run.id, stage.id, attempt);
    const resultRelative = canonicalResultPath(run.id, stage.id, attempt.attempt);
    // 上游交接取定义顺序中的上一阶段（线性图由定义校验保证），并优先使用 Host 捕获的 stageResult 快照。
    const upstream = run.definition.stages;
    const stageIndex = upstream.findIndex((item) => item.id === stage.id);
    const previousDef = stageIndex > 0 ? upstream[stageIndex - 1] : null;
    const previous = previousDef ? run.stages[previousDef.id] : null;
    const previousAttempt = previous?.attemptRecords.at(-1);
    const resultGate = previousAttempt?.gateResults.find((result) => result.type === 'artifact' && result.evidence?.stageResult);
    const upstreamResult = resultGate?.evidence?.stageResult;
    const role = stageDef.role ? run.roles[stageDef.role] ?? null : null;
    // 门禁清单按定义顺序如实展示给会话；真正的判定在 turn 结束后由 _advanceGates 执行。
    const gateLines = stageDef.gates.map((gate, index) => {
      if (gate.type === 'artifact') {
        return `${index + 1}. artifact ${renderTemplate(gate.path, values)}${gate.jsonSchema ? ' (must satisfy the declared JSON Schema)' : ''}`;
      }
      if (gate.type === 'command') {
        return `${index + 1}. command \`${gate.command}\` in ${gate.cwd} (timeout ${gate.timeoutMs} ms)`;
      }
      return `${index + 1}. manual approval: ${gate.label}`;
    });
    // 以下按固定顺序拼装提示词；任何调整都会改变 promptDigest，且必须与完成契约和门禁逻辑保持一致。
    const lines: string[] = [];
    lines.push(marker);
    lines.push('You are executing one stage of a deterministic DSH workflow.');
    lines.push(`Workflow: ${run.definitionName} (run ${run.id}, stage ${stage.id}, attempt ${attempt.attempt})`);
    lines.push('Complete the task below, then stop. Do not decide, announce, or start the next workflow stage; the Host will verify gates and create downstream sessions.');
    lines.push('');
    // 仅当阶段声明了角色且 Run 启动时快照到原文时注入 Role 段落。
    if (role) {
      lines.push('## Role');
      lines.push(role.content.trim());
      lines.push('');
    }
    lines.push('## Task');
    lines.push(renderedTask.trim());
    lines.push('');
    lines.push('## Run inputs');
    if (Object.keys(run.inputs).length === 0) {
      lines.push('(none)');
    } else {
      for (const [key, value] of Object.entries(run.inputs)) {
        lines.push(`- ${key}:`);
        lines.push(value);
      }
    }
    lines.push('');
    lines.push('## Upstream handoff');
    // 上游阶段未捕获 Stage Result 快照时降级为提示，不伪造交接内容。
    if (!previous) {
      lines.push('This is the first stage. There is no upstream result.');
    } else if (upstreamResult) {
      lines.push(`Stage ${previous.id} completed. Host-captured result.json snapshot:`);
      lines.push('```json');
      lines.push(JSON.stringify(upstreamResult, null, 2));
      lines.push('```');
      if (resultGate?.evidence?.sha256) lines.push(`Result SHA-256: ${resultGate.evidence.sha256}`);
    } else {
      lines.push(`Upstream stage ${previous.id} completed. No Stage Result snapshot was captured; inspect its declared artifacts in the shared workspace if needed.`);
    }
    lines.push('');
    lines.push('## Workspace and write boundary');
    lines.push(`Workspace root: ${run.workspaceRoot}`);
    lines.push(`Stage working directory: ${stageDef.cwd}`);
    // 写范围只是建议性说明，不是沙箱；Host 不强制执行，只要求不破坏共享工作区。
    if (stageDef.writeScope === undefined) {
      lines.push('Write scope: not declared by this workflow. Follow the project rules and stay within the task.');
    } else if (stageDef.writeScope.length === 0) {
      lines.push('Write scope: [] — you are expected not to modify files in the workspace.');
    } else {
      lines.push(`Expected write scope (advisory, not a sandbox): ${stageDef.writeScope.join(', ')}`);
    }
    lines.push('This workflow shares the workspace with other sessions. Do not discard unrelated changes. The Host does not enforce write scope.');
    lines.push('');
    // 完成契约把结果路径与字段写死；结果本身只是交接声明，成功与否由 Host 门禁判定。
    lines.push('## Required completion contract');
    lines.push(`Write a UTF-8 JSON Stage Result (schemaVersion 1) to ${resultRelative}.`);
    lines.push('Required fields: schemaVersion, status (success|partial|blocked), summary, artifacts (workspace-relative POSIX paths), openIssues. Optional: commits (7-64 lowercase hex), requestedReview. Do not add unknown fields.');
    lines.push('The Stage Result is a handoff declaration, not proof of success. Host gates decide success.');
    if (stageDef.role) lines.push(`Referenced role snapshot hash: ${run.roleHashes[stageDef.role] ?? 'unknown'}`);
    lines.push('');
    lines.push('## Host-verified gates after your turn');
    for (const line of gateLines) lines.push(line);
    // 重试时附带失败证据与反馈，要求针对原因修复后重新满足门禁。
    if (attempt.retryContext) {
      lines.push('');
      lines.push('## Retry context');
      lines.push(`Reason: ${attempt.retryContext.reason}`);
      if (attempt.retryContext.previousFailure) {
        lines.push(`Previous failure: ${JSON.stringify(attempt.retryContext.previousFailure)}`);
      }
      if (attempt.retryContext.feedback) lines.push(attempt.retryContext.feedback);
      lines.push('Address the failure evidence above and re-run the required checks. Do not claim that a gate passed without satisfying it.');
    }
    return { text: `${lines.join('\n')}\n`, marker };
  }

  /**
   * 确保当前尝试的 DSH 会话已存在且配置就绪，然后把阶段推进到 `dispatching`。
   *
   * 分两阶段执行：
   * 1. 锁内取快照（Run 可驱动、阶段 `creating`、`attemptId` 仍是当前尝试、当前
   *    阶段匹配），随后**释放锁**执行适配器 I/O：
   *    - 先 `hasSession(sessionId)` 确认会话是否已存在：不存在则 `adapter.create`
   *      （带工作区、阶段 cwd、agentPreset、model）并标记就绪；已存在则只做
   *      `ensureModel` 后标记就绪（视为上一进程已创建）。
   *    - 就绪后调用 `ensureCwd` 校正工作目录（`.` 表示工作区根，映射为 `null`，
   *      其他相对 cwd 按工作区根解析为绝对路径传入）。
   *    - `create`/确认过程抛错时进入异常对账：再次 `hasSession`，若会话其实已
   *      创建成功（例如 `create` 报错但实际落地，或并发创建），则重试
   *      `ensureModel`/`ensureCwd`；全部成功则视作已存在并清除错误，否则保留失败。
   *    - 会话就绪后、回到锁内之前，best-effort 调用 `adapter.ensureTitle`，把会话标题固定为
   *      `<definitionName>_<stageDef.name>`（如 `Demo flow_Design`）。该步骤发生在派发 prompt
   *      之前，因此 DSH 的自动标题生成不会抢先写入；失败只记录 warning，不使阶段创建失败。
   * 2. 回到锁内二次校验（Run 仍存在、阶段仍 `creating`、当前尝试未变、仍为当前阶段、非终态），
   *    按结果落账：
   *    - 未就绪：尝试失败（`phase: 'create'`，错误码取异常码或
   *      `session/create-failed`，消息截断 2000），阶段 `failed`、Run `failed`，
   *      写 `session/create-failed` 审计，保存并返回 `false`。`phase: 'create'`
   *      会被 `_prepareNextAttemptLocked` 识别：下次重试即使复用同一预分配 ID
   *      也重新确认/创建会话。
   *    - 就绪：尝试与阶段置为 `dispatching`；若 Run 还是 `queued` 则转
   *      `running`；写 `session/created` 或 `session/confirmed` 审计（取决于此前
   *      是否已存在），保存并返回 `true`。之后驱动会继续 `_dispatchAttempt`。
   *
   * 两个崩溃窗口：状态已保存为 `creating` 但 `create` 未发生（重启后从创建继续）；
   * `create` 已成功但状态尚未保存（重启后 `hasSession` 命中并确认）。会话 ID 预分配
   * 并持久化正是为了让这两条路径可对账。
   *
   * @param runId Run ID。
   * @param stageId 阶段 ID。
   * @param attemptId 当前尝试 ID（来自 `_driveOnce` 快照）。
   * @returns 会话就绪并已切到 `dispatching` 返回 `true`；否则返回 `false`。
   */
  async _createStageSession(runId: string, stageId: string, attemptId: string | undefined): Promise<boolean> {
    const snapshot = await this.lock.run(() => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return null;
      const stage = run.stages[stageId];
      const attempt = stage ? this._currentAttempt(run, stage, attemptId) : null;
      if (!stage || !attempt || stage.status !== 'creating' || run.currentStageId !== stageId) return null;
      const stageDef = this._stageDef(run, stage.id);
      return {
        workspaceId: run.workspaceId,
        workspaceRoot: run.workspaceRoot,
        stageId,
        stageCwd: stageDef.cwd,
        // 会话标题约定：`<工作流名>_<阶段名>`；阶段名即用户视角的职责定位。
        sessionTitle: `${run.definitionName}_${stageDef.name}`,
        sessionId: attempt.sessionId,
        agentPreset: stageDef.agentPreset,
        model: stageDef.model,
        attempt: clone(attempt),
      };
    });
    if (!snapshot) return false;
    let existed = false;
    let failure: unknown = null;
    let ready = false;
    // 阶段 cwd 是工作区相对 POSIX 路径：`.` 映射为 null（不覆盖适配器默认），其余按工作区根解析为绝对路径。
    const stageCwd = snapshot.stageCwd === '.' ? null : path.resolve(snapshot.workspaceRoot, ...snapshot.stageCwd.split('/'));
    // 会话 I/O 放在锁外执行，避免在全局命令锁内等待 create/ensure；结果稍后回锁内二次校验再提交。
    try {
      // 先查存在性：命中说明会话可能由上一条崩溃的进程创建，直接校正模型/工作目录即可。
      existed = await this.adapter.hasSession(snapshot.sessionId);
      if (!existed) {
        await this.adapter.create({
          sessionId: snapshot.sessionId,
          workspaceId: snapshot.workspaceId,
          cwd: stageCwd ?? undefined,
          agentPreset: snapshot.agentPreset,
          model: snapshot.model,
        });
        ready = true;
      } else {
        await this.adapter.ensureModel?.(snapshot.sessionId, snapshot.model);
        ready = true;
      }
      if (ready) await this.adapter.ensureCwd?.(snapshot.sessionId, stageCwd);
    } catch (error) {
      // 创建/确认抛错后再对账一次：区分“确实没建成”与“实际已建成但调用报错”。
      failure = error;
      let nowExists = false;
      try {
        nowExists = await this.adapter.hasSession(snapshot.sessionId);
      } catch {
        nowExists = false;
      }
      if (nowExists) {
        try {
          await this.adapter.ensureModel?.(snapshot.sessionId, snapshot.model);
          await this.adapter.ensureCwd?.(snapshot.sessionId, stageCwd);
          ready = true;
          existed = true;
          failure = null;
        } catch (modelError) {
          failure = modelError;
        }
      }
    }
    // 会话标题属于展示元数据：适配器按 DSH 用户标题规则写入并保持幂等；失败仅告警，
    // 不影响会话是否可用、也不阻断后续派发（宿主可能截断超长标题，节点画布仍显示完整约定名）。
    if (ready) {
      try {
        await this.adapter.ensureTitle?.(snapshot.sessionId, snapshot.sessionTitle);
      } catch (error) {
        this.logger.warn?.(`workflow: setting session title failed for ${snapshot.sessionId}: ${errorMessage(error)}`);
      }
    }
    // 回锁内二次校验：快照可能已过期（命令取消/阶段推进/尝试更替），不满足则不提交。
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run) return false;
      const stage = run.stages[stageId];
      const attempt = stage && this._currentAttempt(run, stage, attemptId);
      if (!attempt || stage.status !== 'creating' || run.currentStageId !== stageId) return false;
      if (TERMINAL_RUN.has(run.status)) return false;
      if (!ready) {
        // 未就绪：尝试、阶段、Run 均落到失败，phase='create' 供下次重试识别。
        const time = nowIso(this.clock);
        const message = failure instanceof Error ? failure.message : String(failure ?? 'Session creation failed');
        attempt.status = 'failed';
        attempt.failedAt = time;
        attempt.finishedAt = time;
        attempt.failure = {
          phase: 'create',
          code: errorCode(failure) ?? 'session/create-failed',
          message: truncate(message, 2000),
          at: time,
        };
        stage.status = 'failed';
        stage.failure = attempt.failure;
        run.status = 'failed';
        run.failure = { stageId, attempt: attempt.attempt, code: 'session/create-failed', message: attempt.failure.message };
        this._touch(run, 'session/create-failed', 'host', {
          stageId,
          attempt: attempt.attempt,
          sessionId: snapshot.sessionId,
          message: safeAuditSummary(message),
        });
        await this._save();
        this._afterDriveCommit();
        return false;
      }
      // 就绪：推进到 dispatching，驱动随后会投递提示词。
      attempt.status = 'dispatching';
      stage.status = 'dispatching';
      if (run.status === 'queued') run.status = 'running';
      this._touch(run, existed ? 'session/confirmed' : 'session/created', 'host', {
        stageId,
        attempt: attempt.attempt,
        sessionId: attempt.sessionId,
      });
      await this._save();
      this._afterDriveCommit();
      return true;
    });
  }

  /**
   * 把本次尝试的提示词投递到 DSH 会话，并处理“是否已投递”的不确定窗口。
   *
   * 全程在命令锁内执行（避免与其他状态事务并发发出重复提示词）。流程：
   * 1. 校验 Run 可驱动、阶段 `dispatching`、`attemptId` 仍是当前尝试且为当前阶段；
   *    构造提示词与 `promptDigest`。
   * 2. 读取会话事件。读取失败时调用 `_failInDispatchLocked(..., unknown=true)`
   *    （无法判断是否已有历史投递），保存并返回 `false`。
   * 3. 首次进入（`baselineSeq === null`）：取当前事件流最大 `seq`（无事件为 -1）
   *    作为基线，并持久化 `baselineSeq`、`promptDigest`、`promptMarker`，写
   *    `dispatch/prepared` 审计并保存。基线把旧尝试/旧会话历史排除在本次对账
   *    之外。若此前已保存过基线（例如上次进程在投递途中崩溃），则重读事件，
   *    读取失败时退回上一次读取结果，不覆盖已持久化的基线。
   * 4. 用 `findAttemptPrompt(events, baselineSeq, marker)` 检查本次提示词是否已在
   *    事件流中（按标记匹配 `user/message`）。命中说明提示词其实已送达（可能是
   *    上一条崩溃路径），直接对账为已接受：置 `acceptedAt`（保留已有值）、尝试/
   *    阶段 `running`、Run 恢复为 `running`（防御性保留 paused），写
   *    `prompt/reconciled` 审计（含 `userMessageSeq`），保存并返回 `true`。
   * 5. 未命中则调用 `adapter.prompt`（带 `requestId` 以支持去重）。成功：置
   *    `acceptedAt`、尝试/阶段 `running`、Run `running`，写 `prompt/accepted`
   *    审计，保存并返回 `true`。
   * 6. 投递抛错：再读一次事件，在事件流中查找标记。若能读到且找到：按第 4 步
   *    对账为已接受（审计带 `afterError` 摘要），保存并返回 `true`；若读不到，
   *    结果不确定；若读到但没找到，提示词确定未生效。两种情况都调用
   *    `_failInDispatchLocked(..., unknown = !readable)`，保存并返回 `false`。
   *
   * 设计动机：`adapter.prompt` 与事件持久化之间没有原子事务。先落盘基线/标记，
   * 再投递，再通过事件流查标记，可以把“请求已发出但状态未保存”“请求报错但实际
   * 已生效”区分开；无法确认时（事件读不到）宁可落到 `waiting_attention` 让人工
   * 确认，也不自动重发造成重复执行。
   *
   * @param runId Run ID。
   * @param stageId 阶段 ID。
   * @param attemptId 当前尝试 ID。
   * @returns 已接受或已对账为运行中返回 `true`；失败/不确定/状态不满足返回 `false`。
   */
  async _dispatchAttempt(runId: string, stageId: string, attemptId: string | undefined): Promise<boolean> {
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      const attempt = stage ? this._currentAttempt(run, stage, attemptId) : null;
      if (!stage || !attempt || stage.status !== 'dispatching' || run.currentStageId !== stageId) return false;
      const prompt = this._buildPrompt(run, stage, attempt);
      const promptDigest = digest(prompt.text);
      let events: SessionEvent[];
      try {
        events = await this.adapter.readEvents(attempt.sessionId);
      } catch (error) {
        await this._failInDispatchLocked(run, stage, attempt, error, true);
        await this._save();
        this._afterDriveCommit();
        return false;
      }
      // 基线只在首次进入时落盘；后续重入沿用已保存的基线，保证旧事件不会混入本次对账。
      if (attempt.baselineSeq === null) {
        attempt.baselineSeq = events.reduce((max, event) => Math.max(max, event.seq ?? -1), -1);
        attempt.promptDigest = promptDigest;
        attempt.promptMarker = prompt.marker;
        attempt.updatedAt = nowIso(this.clock);
        this._touch(run, 'dispatch/prepared', 'host', {
          stageId,
          attempt: attempt.attempt,
          requestId: attempt.requestId,
          baselineSeq: attempt.baselineSeq,
          promptDigest,
        });
        await this._save();
      } else {
        events = await this.adapter.readEvents(attempt.sessionId).catch(() => events);
      }
      // 事件流中已有本次标记，说明提示词之前已送达：直接对账而不是重发。
      const already = findAttemptPrompt(events, attempt.baselineSeq ?? -1, prompt.marker);
      if (already) {
        const time = nowIso(this.clock);
        attempt.acceptedAt = attempt.acceptedAt ?? time;
        attempt.status = 'running';
        stage.status = 'running';
        run.status = run.status === 'paused' ? 'paused' : 'running';
        this._touch(run, 'prompt/reconciled', 'host', {
          stageId,
          attempt: attempt.attempt,
          requestId: attempt.requestId,
          userMessageSeq: already.seq,
        });
        await this._save();
        this._afterDriveCommit();
        return true;
      }
      // 防御性兜底：即使前面校验通过后发生取消，也绝不投递提示词。
      if (run.status === 'cancelled') return false;
      // 投递异常不立即判失败，稍后读取事件确认是否其实已送达。
      let promptError: unknown = null;
      try {
        await this.adapter.prompt({ sessionId: attempt.sessionId, requestId: attempt.requestId, text: prompt.text });
      } catch (error) {
        promptError = error;
      }
      if (!promptError) {
        const time = nowIso(this.clock);
        attempt.acceptedAt = time;
        attempt.status = 'running';
        attempt.updatedAt = time;
        stage.status = 'running';
        run.status = 'running';
        this._touch(run, 'prompt/accepted', 'host', {
          stageId,
          attempt: attempt.attempt,
          requestId: attempt.requestId,
          sessionId: attempt.sessionId,
          promptDigest,
        });
        await this._save();
        this._afterDriveCommit();
        return true;
      }
      // 投递报错后先读事件确认是否其实已送达；读不到时结果不确定。
      let after: SessionEvent[] = [];
      let readable = true;
      try {
        after = await this.adapter.readEvents(attempt.sessionId);
      } catch {
        readable = false;
      }
      if (readable) {
        const found = findAttemptPrompt(after, attempt.baselineSeq ?? -1, prompt.marker);
        if (found) {
          attempt.acceptedAt = nowIso(this.clock);
          attempt.status = 'running';
          stage.status = 'running';
          run.status = 'running';
          this._touch(run, 'prompt/reconciled', 'host', {
            stageId,
            attempt: attempt.attempt,
            requestId: attempt.requestId,
            userMessageSeq: found.seq,
            afterError: safeAuditSummary(errorMessage(promptError)),
          });
          await this._save();
          this._afterDriveCommit();
          return true;
        }
      }
      // 事件读不到时无法确认是否送达（unknown=true），交给人工确认而不是自动重发。
      await this._failInDispatchLocked(run, stage, attempt, promptError, !readable);
      await this._save();
      this._afterDriveCommit();
      return false;
    });
  }

  /**
   * 在持有 `this.lock` 时记录一次提示词投递/投递前读取的失败（调用方负责随后
   * `_save()` 与 `_afterDriveCommit()`）。尝试置 `failed`、写 `failure`
   * （`phase: 'dispatch'`，错误码取异常码或按 `unknown` 选择 `session/unknown` /
   * `session/prompt-failed`，消息截断 2000），并记录时间戳。
   *
   * `unknown` 表示调用后无法确认提示词是否实际送达（例如后续读取事件也失败）：
   * 此时阶段与 Run 落到 `waiting_attention`/`failed`，写 `dispatch/unknown` 审计，
   * 由人工检查并通过 `retryStage` 继续；已知失败（`unknown=false`）则阶段 `failed`、
   * Run `failed`，写 `dispatch/failed` 审计。两种情况下 Run 都停在 `failed`（失败
   * 的 Run 仍占用工作区，需人工重试或取消）。最后调用 `_rescheduleAlarms()` 重建
   * watchdog（该 Run 已失败，因此不再有定时器；仍在锁内，不读写其他状态）。
   *
   * @param run Run 记录。
   * @param stage 阶段记录。
   * @param attempt 尝试记录。
   * @param error 触发失败的错误。
   * @param unknown 是否属于“投递结果未知”。
   */
  async _failInDispatchLocked(
    run: RunRecord,
    stage: StageRunRecord,
    attempt: AttemptRecord,
    error: unknown,
    unknown: boolean,
  ): Promise<void> {
    const time = nowIso(this.clock);
    const message = truncate(errorMessage(error), 2000);
    attempt.status = 'failed';
    attempt.failedAt = time;
    attempt.finishedAt = time;
    attempt.failure = {
      phase: 'dispatch',
      code: errorCode(error) ?? (unknown ? 'session/unknown' : 'session/prompt-failed'),
      message,
      at: time,
    };
    stage.status = unknown ? 'waiting_attention' : 'failed';
    stage.failure = attempt.failure;
    run.status = 'failed';
    run.failure = { stageId: stage.id, attempt: attempt.attempt, code: attempt.failure.code, message };
    this._touch(run, unknown ? 'dispatch/unknown' : 'dispatch/failed', 'host', {
      stageId: stage.id,
      attempt: attempt.attempt,
      requestId: attempt.requestId,
      code: attempt.failure.code,
      message: safeAuditSummary(message),
    });
    this._rescheduleAlarms();
  }

  /**
   * 对账处于 `running` 的尝试：读取会话事件与运行状态，判断 turn 是否完成、
   * 是否异常结束、会话是否稳定空闲以及是否超时。
   *
   * 允许 Run 状态为 `queued`/`running`/`paused`：暂停可能发生在 `_driveOnce`
   * 取快照之后，此时仍需记录会话已经产生的事实，但会保持 `paused` 不被改写；
   * `paused` 期间不触发超时取消。锁内完成全部读取与提交。
   *
   * 流程：
   * 1. 校验阶段 `running`、`attemptId` 仍是当前尝试且为当前阶段。并行读取事件与
   *    `adapter.getState`；读取失败则尝试失败（`phase:'reconcile'`，错误码取异常码
   *    或 `session/unavailable`），阶段 `waiting_attention`，Run 转 `failed`（暂停
   *    中保持暂停），写 `session/unavailable` 审计，保存并返回 `false`。
   * 2. 用 `analyzeAttemptEvents(events, baselineSeq, marker)` 关联本次提示词及其后
   *    的 turn：没有找到任务消息时返回 `false`，不写状态（提示词接受可能尚未
   *    持久化，由 watchdog 再次对账）。
   * 3. 找到 `turn/end`：记录 `endSeq` 与 `turn`；若结束原因不是 `completed`，按
   *    异常结束处理（尝试失败 `phase:'turn'`、错误码 `turn/<kind>`、保留原始
   *    reason，阶段 `waiting_attention`，Run `failed`，写 `turn/abnormal`，保存并
   *    返回 `false`）。若为 `completed`，还必须 `isSessionStableIdle(sessionState)`
   *    （驱动已停止、队列与待处理输入为空）；否则返回 `false` 等待下次对账，
   *    不能只看 `turn/end` 就宣告完成。稳定空闲后把尝试/阶段置为 `waiting_gate`，
   *    写 `turn/completed` 审计，保存并返回 `true`，驱动接下来执行门禁。
   * 4. 尚未 `turn/end`：若未暂停且已有 `acceptedAt`，检查 `acceptedAt + timeoutMs`；
   *    到期则 best-effort 调用 `adapter.cancel`（失败只 warn），把尝试按
   *    `stage/timeout` 置失败、阶段 `waiting_attention`、Run `failed`，写
   *    `stage/timed-out` 审计，保存并返回 `false`。未到期或无 `acceptedAt` 则
   *    返回 `false`，等待会话事件或 watchdog 再查。
   *
   * 超时以提示词被接受的时间为起点；watchdog 在 `running` 阶段最多每秒唤醒一次
   * 完成上述对账。
   *
   * @param runId Run ID。
   * @param stageId 阶段 ID。
   * @param attemptId 当前尝试 ID。
   * @returns turn 正常完成并进入 `waiting_gate` 返回 `true`；否则 `false`。
   */
  async _reconcileRunning(runId: string, stageId: string, attemptId: string | undefined): Promise<boolean> {
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running', 'paused'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      const attempt = stage ? this._currentAttempt(run, stage, attemptId) : null;
      if (!stage || !attempt || stage.status !== 'running' || run.currentStageId !== stageId) return false;
      const marker = attempt.promptMarker ?? promptMarker(run.id, stage.id, attempt);
      let events: SessionEvent[];
      let sessionState: SessionStateLike;
      // 事件流与运行状态一起读：turn/end 只说明对话结束，还要结合稳定空闲判断才能验收。
      try {
        [events, sessionState] = await Promise.all([
          this.adapter.readEvents(attempt.sessionId),
          this.adapter.getState(attempt.sessionId),
        ]);
      } catch (error) {
        const time = nowIso(this.clock);
        const message = truncate(errorMessage(error), 2000);
        attempt.status = 'failed';
        attempt.finishedAt = time;
        attempt.failure = { phase: 'reconcile', code: errorCode(error) ?? 'session/unavailable', message, at: time };
        stage.status = 'waiting_attention';
        stage.failure = attempt.failure;
        run.failure = { stageId, attempt: attempt.attempt, code: attempt.failure.code, message };
        if (run.status !== 'paused') run.status = 'failed';
        this._touch(run, 'session/unavailable', 'host', {
          stageId,
          attempt: attempt.attempt,
          sessionId: attempt.sessionId,
          message: safeAuditSummary(message),
        });
        await this._save();
        this._afterDriveCommit();
        return false;
      }
      const analysis = analyzeAttemptEvents(events, attempt.baselineSeq ?? -1, marker);
      if (!analysis.taskEvent) {
        // 找不到本次提示词标记：接受可能尚未落盘，保持等待，由 watchdog 再次对账（不写状态）。
        // Prompt acceptance may not be durable yet. The watchdog will reconcile again.
        return false;
      }
      if (analysis.turnEnd) {
        // 只有关联到本次提示词的 turn/end 才会被 analyzeAttemptEvents 返回。
        const kind = analysis.reason?.kind;
        attempt.endSeq = analysis.turnEnd.seq;
        attempt.turn = analysis.turnStart?.data?.turn ?? analysis.turnEnd.data?.turn ?? null;
        attempt.updatedAt = nowIso(this.clock);
        if (kind !== 'completed') {
          // 非 completed 的结束（取消、错误等）属于异常结束，需人工检查后重试，不自动重跑。
          const time = nowIso(this.clock);
          const message = `Turn ended with reason ${kind ?? 'unknown'}`;
          attempt.status = 'failed';
          attempt.finishedAt = time;
          attempt.failure = { phase: 'turn', code: `turn/${kind ?? 'unknown'}`, message, reason: analysis.reason, at: time };
          stage.status = 'waiting_attention';
          stage.failure = attempt.failure;
          run.failure = { stageId, attempt: attempt.attempt, code: attempt.failure.code, message };
          if (run.status !== 'paused') run.status = 'failed';
          this._touch(run, 'turn/abnormal', 'host', {
            stageId,
            attempt: attempt.attempt,
            turn: attempt.turn,
            endSeq: attempt.endSeq,
            reason: analysis.reason ?? null,
          });
          await this._save();
          this._afterDriveCommit();
          return false;
        }
        // turn/end 之后还要确认驱动已静止且无排队/待处理输入，避免在会话仍忙碌时提前判定完成。
        if (!isSessionStableIdle(sessionState)) {
          return false;
        }
        attempt.status = 'waiting_gate';
        stage.status = 'waiting_gate';
        this._touch(run, 'turn/completed', 'host', {
          stageId,
          attempt: attempt.attempt,
          turn: attempt.turn,
          endSeq: attempt.endSeq,
        });
        await this._save();
        this._afterDriveCommit();
        return true;
      }
      // 尚未结束：检查阶段超时（从提示词被接受开始计时；暂停时不判超时）。
      if (run.status !== 'paused' && attempt.acceptedAt) {
        const stageDef = this._stageDef(run, stage.id);
        const deadline = Date.parse(attempt.acceptedAt) + stageDef.timeoutMs;
        if (this.clock.now() >= deadline) {
          try {
            await this.adapter.cancel(attempt.sessionId);
          } catch (error) {
            this.logger.warn?.(`workflow: timeout cancel failed for ${attempt.sessionId}: ${errorMessage(error)}`);
          }
          const time = nowIso(this.clock);
          const message = `Stage exceeded its ${stageDef.timeoutMs} ms timeout`;
          attempt.status = 'failed';
          attempt.finishedAt = time;
          attempt.failure = { phase: 'timeout', code: 'stage/timeout', message, at: time };
          stage.status = 'waiting_attention';
          stage.failure = attempt.failure;
          run.status = 'failed';
          run.failure = { stageId, attempt: attempt.attempt, code: 'stage/timeout', message };
          this._touch(run, 'stage/timed-out', 'host', {
            stageId,
            attempt: attempt.attempt,
            timeoutMs: stageDef.timeoutMs,
          });
          await this._save();
          this._afterDriveCommit();
          return false;
        }
      }
      return false;
    });
  }

  /**
   * 推进当前阶段的门禁并结算阶段。采用“锁内决策 → 锁外评估 → 锁内记账”的循环，
   * 每轮都由同一段锁内逻辑决定下一步（`GateLoopAction`）：
   *
   * - 仅当 Run 为 `running`、当前阶段处于 `waiting_gate` 且最后一次尝试也在
   *   `waiting_gate` 时才处理；否则返回 `stop`。
   * - 自动门禁（artifact/command）始终先于人工门禁，且按定义顺序逐个处理：
   *   - 已有 `passed` 且 `ok === true` 的自动门禁跳过（便于崩溃恢复后不重复评估）；
   *   - 已 `failed` 或 `ok === false` 的自动门禁直接 `stop`（失败处理已在记账时完成）；
   *   - 若发现遗留的 `pending`（跨进程未回写的评估），先标记 `stale` 并记
   *     `gate/stale` 审计（reason: `retry-after-stale`），然后以
   *     `generation = 旧值 + 1`、新的 `gateEvaluationId`
   *     （`runId:stageId:attempt:gateIndex:generation`）重置为新的 `pending`；
   *   - 生成评估上下文并**先** `_save()` + `onChange()` 持久化 `pending` 意图（写前
   *     持久化），再返回 `evaluate` 让调用方在锁外执行门禁。这样即使评估期间
   *     进程崩溃，重启后也能看到 pending 并标 stale 重评；`gateEvaluationId`
   *     保证迟到的旧评估结果无法写回新评估。
   * - 所有自动门禁通过后处理人工门禁（定义校验保证每阶段最多一个）：
   *   - `passed`：继续结算阶段；
   *   - `failed`：`stop`（拒绝后的重试/失败已由 `_decideGate` 安排）；
   *   - 无结果或 `stale`：以新 generation 创建（或重置为）`pending` 结果并记录
   *     `gateEvaluationId`；若 Run 还不是 `waiting_user`，则置为 `waiting_user`、
   *     写 `gate/waiting-manual` 审计并保存/通知，然后 `stop` 等待用户
   *     `approveGate`/`rejectGate`。若结果已是 `pending` 且 Run 已是
   *     `waiting_user`，不重复写审计（防御性分支）。
   * - 结算阶段：汇总产物集合——通过且类型为 artifact 的门禁证据里的
   *   `evidence.path`，以及各门禁证据 `stageResult.artifacts` 中列出的路径
   *   （`Set` 去重，顺序按门禁结果）；写入 `stage.artifacts`，尝试与阶段置为
   *   `succeeded`、补 `finishedAt`、清阶段失败，写 `stage/succeeded` 审计（含
   *   产物列表）。若阶段没有 `onSuccess`（定义校验保证仅最后阶段如此），则 Run
   *   置为 `succeeded`、清 `failure`/`retryAt`，写 `run/succeeded` 并保存，返回
   *   `stop`；否则把 `currentStageId` 切到 `onSuccess`（线性定义中即下一阶段）、
   *   Run 保持 `running`，写 `stage/ready` 审计并保存，返回 `again`，由驱动继续
   *   下一阶段（驱动会在下一轮从 `pending` 开始新阶段）。
   *
   * 锁外评估：
   * - artifact：用上下文变量渲染门禁路径，做 `normalizeRelativePath` 合法性校验，
   *   判断是否等于本次尝试的 `canonicalResultPath`（规范 Stage Result 会由
   *   `GateRunner` 做结构强校验并产出 `evidence.stageResult` 供下游交接），调用
   *   `gateRunner.evaluateArtifact`；渲染/路径校验异常转为失败结果（错误码取异常
   *   码或 `path/outside-workspace`，证据带路径）。
   * - command：`gate.cwd ?? stageCwd` 解析为工作区内目录，校验存在且位于工作区内
   *   后调用 `gateRunner.runCommand`；cwd 缺失/非法转为失败证据，不执行命令。
   * - 未知门禁类型返回失败（`gate/unknown`，正常情况下定义校验已拦截）。
   *
   * 结果回写（重新加锁）仅在以下条件全部满足时生效：Run 存在且非终态、阶段仍为
   * 当前阶段、`attemptId` 仍是当前尝试、按 `gateEvaluationId` 能找到且该结果仍为
   * `pending`。这使过期评估（换尝试、换 generation、取消、已推进）被安静丢弃。
   * 通过：写 `gate/passed` 审计并保存，循环继续处理下一门禁；失败：写
   * `gate/failed` 审计，并调用 `_scheduleRetryOrFailLocked` 按 `maxAttempts` 与
   * `backoffMs` 安排自动重试或失败，保存后结束循环（返回 `false`）。
   *
   * @remarks
   * 自动门禁评估期间（锁外）可能发生取消、暂停、新命令或进程崩溃；结果回写前
   * 必须重新校验 Run/阶段/尝试/评估 ID，写前持久化与 stale 重评正是为此设计。
   * @param runId Run ID。
   * @returns 阶段成功推进到下一阶段且驱动应继续返回 `true`；否则（等待自动评估
   *   结果、等待人工、失败、已无进展）返回 `false`。
   */
  async _advanceGates(runId: string): Promise<boolean> {
    // 每轮锁内决定一个步骤：或停下等待，或持久化门禁意图后到锁外评估，再回锁内写回结果。
    for (;;) {
      const action = await this.lock.run(async (): Promise<GateLoopAction> => {
        const run = this.state.runs[runId];
        if (!run || run.status !== 'running') return { kind: 'stop' };
        const stage = run.stages[run.currentStageId];
        if (!stage) return { kind: 'stop' };
        const stageDef = this._stageDef(run, stage.id);
        const attempt = stage.attemptRecords.at(-1);
        if (!attempt || stage.status !== 'waiting_gate' || attempt.status !== 'waiting_gate') return { kind: 'stop' };
        const now = nowIso(this.clock);
        const gates = stageDef.gates;
        // 自动门禁按定义顺序串行执行，全部通过后才允许请求人工审批。
        // Automatic gates always finish before a manual approval is requested.
        const automatic = gates
          .map((gate, gateIndex) => ({ gate, gateIndex }))
          .filter(({ gate }) => gate.type !== 'manual');
        for (const { gate, gateIndex } of automatic) {
          let result = attempt.gateResults.find((item) => item.gateIndex === gateIndex);
          if (result?.ok === true && result.status === 'passed') continue;
          if (result?.status === 'failed' || result?.ok === false) {
            return { kind: 'stop' };
          }
          // 崩溃遗留的 pending：评估结果已不可信，先标 stale 再以新 generation 重新评估。
          if (result?.status === 'pending') {
            result.status = 'stale';
            result.staleAt = now;
            this._touch(run, 'gate/stale', 'host', {
              stageId: stage.id,
              attempt: attempt.attempt,
              gateIndex,
              gateEvaluationId: result.gateEvaluationId,
              reason: 'retry-after-stale',
            });
          }
          // generation 每次递增；gateEvaluationId 用于拒绝过期评估结果的回写。
          const generation = (result?.generation ?? 0) + 1;
          const gateEvaluationId = `${run.id}:${stage.id}:${attempt.attempt}:${gateIndex}:${generation}`;
          const next: GateResult = {
            gateIndex,
            type: gate.type,
            gateEvaluationId,
            generation,
            status: 'pending',
            ok: null,
            startedAt: now,
          };
          if (result) Object.assign(result, next);
          else attempt.gateResults.push(next);
          attempt.gateResults.sort((left, right) => left.gateIndex - right.gateIndex);
          this._touch(run, 'gate/intent', 'host', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex,
            type: gate.type,
            gateEvaluationId,
          });
          // 写前持久化：先落盘 pending 意图与审计，再离开锁执行外部门禁。
          await this._save();
          this.onChange();
          return {
            kind: 'evaluate',
            evaluate: {
              runId: run.id,
              stageId: stage.id,
              stageCwd: stageDef.cwd,
              attemptId: attempt.attemptId,
              attemptNo: attempt.attempt,
              gate,
              gateIndex,
              gateEvaluationId,
              workspaceRoot: run.workspaceRoot,
              vars: attemptVars(run, attempt),
            },
          };
        }
        // 所有自动门禁通过后才处理人工门禁；定义校验保证每阶段最多一个人工门禁。
        const manualIndex = gates.findIndex((gate) => gate.type === 'manual');
        if (manualIndex >= 0) {
          const manualGate = gates[manualIndex];
          if (!manualGate || manualGate.type !== 'manual') return { kind: 'stop' };
          let result = attempt.gateResults.find((item) => item.gateIndex === manualIndex);
          if (result?.status === 'passed') {
            // Continue to finalize the stage below.
          } else if (result?.status === 'failed') {
            return { kind: 'stop' };
          } else {
            // 无结果或 stale：生成/重置为当前 generation 的 pending 结果，等待用户决定。
            if (!result || result.status === 'stale') {
              const generation = (result?.generation ?? 0) + 1;
              const gateEvaluationId = `${run.id}:${stage.id}:${attempt.attempt}:${manualIndex}:${generation}`;
              if (result) {
                Object.assign(result, { generation, gateEvaluationId, status: 'pending', ok: null, startedAt: now });
              } else {
                attempt.gateResults.push({
                  gateIndex: manualIndex,
                  type: 'manual',
                  gateEvaluationId,
                  generation,
                  status: 'pending',
                  ok: null,
                  startedAt: now,
                });
                attempt.gateResults.sort((left, right) => left.gateIndex - right.gateIndex);
              }
              result = attempt.gateResults.find((item) => item.gateIndex === manualIndex);
            }
            if (!result) return { kind: 'stop' };
            if ((run.status as RunStatus) !== 'waiting_user') {
              run.status = 'waiting_user';
              this._touch(run, 'gate/waiting-manual', 'host', {
                stageId: stage.id,
                attempt: attempt.attempt,
                gateIndex: manualIndex,
                gateEvaluationId: result.gateEvaluationId,
                label: manualGate.label,
              });
              await this._save();
              this._afterDriveCommit();
            }
            return { kind: 'stop' };
          }
        }
        // 结算阶段：汇总通过门禁的路径与各门禁捕获的 stageResult.artifacts（去重）。
        const artifacts = new Set<string>();
        for (const result of attempt.gateResults) {
          if (result.ok && result.type === 'artifact' && result.evidence?.path) artifacts.add(result.evidence.path);
          for (const artifact of result.evidence?.stageResult?.artifacts ?? []) artifacts.add(artifact);
        }
        stage.artifacts = [...artifacts];
        attempt.status = 'succeeded';
        attempt.updatedAt = now;
        attempt.finishedAt = now;
        stage.status = 'succeeded';
        stage.failure = null;
        this._touch(run, 'stage/succeeded', 'host', {
          stageId: stage.id,
          attempt: attempt.attempt,
          artifacts: stage.artifacts,
        });
        // 没有下游阶段说明这是最后阶段：整个 Run 成功；否则切到 onSuccess 指向的下一阶段。
        if (!stageDef.onSuccess) {
          run.status = 'succeeded';
          run.failure = null;
          run.retryAt = null;
          this._touch(run, 'run/succeeded', 'host', { stageId: stage.id });
          await this._save();
          this._afterDriveCommit();
          return { kind: 'stop' };
        }
        run.currentStageId = stageDef.onSuccess;
        run.status = 'running';
        this._touch(run, 'stage/ready', 'host', { fromStageId: stage.id, toStageId: stageDef.onSuccess });
        await this._save();
        this._afterDriveCommit();
        return { kind: 'again' };
      });
      if (action.kind === 'stop') return false;
      if (action.kind === 'again') return true;
      // action.kind === 'evaluate'：在锁外执行外部门禁，随后回锁内按 gateEvaluationId 记账。
      const context = action.evaluate;
      let outcome: GateOutcome;
      // artifact 门禁：渲染并校验路径；规范结果路径会做 Stage Result 结构校验并捕获交接快照。
      if (context.gate.type === 'artifact') {
        let gatePath = context.gate.path;
        try {
          gatePath = renderTemplate(context.gate.path, context.vars);
          normalizeRelativePath(gatePath, { allowDot: false });
          const canonical = gatePath === canonicalResultPath(context.runId, context.stageId, context.attemptNo);
          outcome = await this.gateRunner.evaluateArtifact({
            workspaceRoot: context.workspaceRoot,
            gatePath,
            jsonSchema: context.gate.jsonSchema,
            canonicalResult: canonical,
          });
        } catch (error) {
          outcome = {
            ok: false,
            evidence: {
              path: gatePath,
              error: {
                code: errorCode(error) ?? 'path/outside-workspace',
                message: errorMessage(error),
              },
            },
          };
        }
      } else if (context.gate.type === 'command') {
        // command 门禁：cwd 必须位于工作区内且存在；命令由 GateRunner 以超时与输出上限执行。
        const relativeCwd = context.gate.cwd ?? context.stageCwd;
        try {
          const cwdInfo = await isDirectoryInside(context.workspaceRoot, relativeCwd);
          if (!cwdInfo.isDirectory) {
            outcome = {
              ok: false,
              evidence: {
                command: context.gate.command,
                cwd: relativeCwd,
                error: { code: 'command/cwd-missing', message: `Gate cwd is not an existing directory: ${relativeCwd}` },
              },
            };
          } else {
            outcome = await this.gateRunner.runCommand({
              command: context.gate.command,
              cwd: cwdInfo.path,
              relativeCwd,
              timeoutMs: context.gate.timeoutMs,
            });
          }
        } catch (error) {
          outcome = {
            ok: false,
            evidence: {
              command: context.gate.command,
              cwd: relativeCwd,
              error: {
                code: errorCode(error) ?? 'command/cwd-invalid',
                message: errorMessage(error),
              },
            },
          };
        }
      } else {
        outcome = { ok: false, evidence: { error: { code: 'gate/unknown', message: 'Unknown gate type' } } };
      }
      // 回锁内写回结果：只有仍匹配当前 Run/阶段/尝试且仍为 pending 的同一次评估才生效。
      await this.lock.run(async () => {
        const run = this.state.runs[runId];
        if (!run || TERMINAL_RUN.has(run.status)) return;
        const stage = run.stages[context.stageId];
        if (!stage || run.currentStageId !== context.stageId) return;
        const attempt = this._currentAttempt(run, stage, context.attemptId);
        if (!attempt) return;
        const result = attempt.gateResults.find((item) => item.gateEvaluationId === context.gateEvaluationId);
        if (!result || result.status !== 'pending') return;
        const time = nowIso(this.clock);
        result.status = outcome.ok ? 'passed' : 'failed';
        result.ok = outcome.ok;
        result.finishedAt = time;
        result.evidence = outcome.evidence;
        if (outcome.ok) {
          this._touch(run, 'gate/passed', 'host', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex: context.gateIndex,
            type: context.gate.type,
            gateEvaluationId: context.gateEvaluationId,
            evidence: gateEvidenceSummary(outcome.evidence),
          });
        } else {
          this._touch(run, 'gate/failed', 'host', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex: context.gateIndex,
            type: context.gate.type,
            gateEvaluationId: context.gateEvaluationId,
            evidence: gateEvidenceSummary(outcome.evidence),
          });
          this._scheduleRetryOrFailLocked(run, stage, attempt, {
            reason: 'gate-failed',
            message: `Gate ${context.gateIndex + 1} (${context.gate.type}) failed`,
            feedback: `Gate ${context.gateIndex + 1} (${context.gate.type}) failed. Inspect the gate evidence, fix the cause, and produce updated artifacts.`,
          });
        }
        await this._save();
        this._afterDriveCommit();
      });
      // 失败的自动门禁已安排重试或失败，结束推进；成功则继续循环检查后续门禁。
      if (!outcome.ok) return false;
    }
  }

  /**
   * 在持有 `this.lock` 时统一处理一次“阶段尝试失败”后的重试预算与退避决策
   * （自动门禁失败、人工门禁拒绝等共用）。调用方负责随后的保存与通知。
   *
   * 先把尝试标记为 `failed`（补 `finishedAt`，`failure = { code: reason, message,
   * at }`），并把同一失败写到阶段上。随后比较 `stage.attempts`（已包含本次失败
   * 尝试）与阶段定义 `maxAttempts`（定义校验限制 1–10，默认 3）：
   * - 还有预算（`attempts < maxAttempts`）：阶段进入 `retry_wait`，
   *   `pendingRetry` 记录原因、反馈、失败尝试号与失败详情；`run.retryAt` 设为
   *   `now + backoffMs`；Run 若非 `paused` 则置为 `running`（失败清空，等待退避
   *   后自动重试）；写 `stage/retry-scheduled` 审计（含重试时间、预算与反馈摘要）。
   *   之后由 watchdog 在 `retryAt` 唤醒 `_beginRetryIfDue`。若 Run 处于 `paused`，
   *   保持暂停，恢复后重新调度。
   * - 预算耗尽：阶段 `failed`、清空 `pendingRetry` 与 `run.retryAt`；Run 若非
   *   `paused` 则置为 `failed` 并写 `run.failure`；写 `stage/failed` 审计，并在
   *   未暂停时再写 `run/failed` 审计。Run 停在 `failed` 等待人工 `retryStage` 或
   *   `cancelRun`。
   *
   * 关于人工重试：`retryStage` 会直接创建新尝试并递增 `attempts`，不会重置该
   * 计数；因此累计尝试数达到 `maxAttempts` 后再次失败将直接落到 `failed`，
   * 只能继续人工重试或取消。
   *
   * @param run Run 记录。
   * @param stage 阶段记录。
   * @param attempt 本次失败的尝试记录。
   * @param failure 重试原因（同时写入尝试 failure.code）、失败消息、给下一次尝试的反馈文本。
   */
  _scheduleRetryOrFailLocked(
    run: RunRecord,
    stage: StageRunRecord,
    attempt: AttemptRecord,
    { reason, message, feedback }: { reason: string; message: string; feedback: string },
  ): void {
    const stageDef = this._stageDef(run, stage.id);
    const time = nowIso(this.clock);
    attempt.status = 'failed';
    attempt.finishedAt = time;
    attempt.failure = { code: reason, message, at: time };
    stage.failure = attempt.failure;
    // 预算按累计尝试数判断：stage.attempts 已包含本次失败尝试。
    if (stage.attempts < stageDef.maxAttempts) {
      const retryAt = new Date(this.clock.now() + stageDef.backoffMs).toISOString();
      stage.status = 'retry_wait';
      stage.pendingRetry = {
        reason,
        feedback,
        failedAttempt: attempt.attempt,
        previousFailure: attempt.failure,
        at: time,
      };
      run.retryAt = retryAt;
      if (run.status !== 'paused') run.status = 'running';
      run.failure = null;
      this._touch(run, 'stage/retry-scheduled', 'host', {
        stageId: stage.id,
        attempt: attempt.attempt,
        reason,
        retryAt,
        maxAttempts: stageDef.maxAttempts,
        backoffMs: stageDef.backoffMs,
        feedback: safeAuditSummary(feedback, 1200),
      });
    } else {
      stage.status = 'failed';
      stage.pendingRetry = null;
      run.retryAt = null;
      if (run.status !== 'paused') run.status = 'failed';
      run.failure = { stageId: stage.id, attempt: attempt.attempt, code: reason, message };
      this._touch(run, 'stage/failed', 'host', {
        stageId: stage.id,
        attempt: attempt.attempt,
        reason,
        maxAttempts: stageDef.maxAttempts,
        feedback: safeAuditSummary(feedback, 1200),
      });
      if (run.status !== 'paused') {
        this._touch(run, 'run/failed', 'host', { stageId: stage.id, reason });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Alarms and cancellation
  // ---------------------------------------------------------------------------

  /**
   * 根据当前状态整体重建 watchdog 定时器表（先清空旧定时器，再按需设置）。
   * 只服务于可自动推进的 Run（`queued`/`running`）：
   * - 当前阶段 `retry_wait` 且存在 `run.retryAt`：在退避到期时唤醒（延迟至少 0ms）；
   * - 当前阶段 `running` 且最后一次尝试已有 `acceptedAt`：在“最多 1 秒”后唤醒
   *   （取 `min(1000, 超时剩余)`），用于兜底检查 turn 完成/稳定空闲/超时；即使
   *   事件丢失也能周期性对账，超时临近时则精确到到期时刻。
   * 其他状态（`waiting_gate`、`waiting_user`、`paused`、`failed`、终态等）不设置
   * 定时器，由人工命令、会话事件或其他命令的提交来重新调度。
   *
   * 定时器回调只做一件事：从表里删除自己并 `kick(runId)`，不直接改状态；
   * `disposed` 后不会重建。`SystemClock.setTimeout` 返回的句柄已 `unref`，不会
   * 阻止进程退出。调用方可是命令/驱动提交路径（通常已持锁）或 `init` 的启动
   * 收尾；方法本身只读写定时器表与内存状态，不调用适配器。
   */
  _rescheduleAlarms(): void {
    if (this.disposed) return;
    const wanted = new Map<string, number>();
    for (const run of Object.values(this.state.runs)) {
      if (!['queued', 'running'].includes(run.status)) continue;
      const stage = run.stages[run.currentStageId];
      if (!stage) continue;
      if (stage.status === 'retry_wait' && run.retryAt) {
        wanted.set(run.id, Math.max(0, Date.parse(run.retryAt) - this.clock.now()));
      } else if (stage.status === 'running') {
        const attempt = stage.attemptRecords.at(-1);
        if (attempt?.acceptedAt) {
          const stageDef = this._stageDef(run, stage.id);
          const timeoutAt = Date.parse(attempt.acceptedAt) + stageDef.timeoutMs;
          wanted.set(run.id, Math.min(1000, Math.max(0, timeoutAt - this.clock.now())));
        }
      }
    }
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer);
    this.timers.clear();
    for (const [runId, delay] of wanted) {
      const timer = this.clock.setTimeout(() => {
        this.timers.delete(runId);
        this.kick(runId);
      }, delay);
      this.timers.set(runId, timer);
    }
  }

  /**
   * 对当前阶段最后一次尝试所关联的会话做一次 best-effort 取消，用于：
   * - `cancelRun` 命令提交之后清理正在进行的会话；
   * - `init` 恢复阶段清理上次进程遗留的已取消 Run。
   *
   * 仅当 `run` 存在、当前阶段有最后一次尝试且带 `sessionId`，并且阶段状态属于
   * `cancelled`/`waiting_attention`/`failed`/`running`/`creating`/`dispatching`/
   * `waiting_gate` 之一时才尝试；`succeeded`、`pending`、`retry_wait` 等不会触发。
   * 先 `getState`，仅当适配器报告 `active || running` 时才调用 `cancel`，避免对
   * 已空闲/已结束会话做无谓操作。任何读取/取消失败都只记录 `logger.warn`，
   * 不抛出、不回滚 Run 状态、不修改持久化状态；该清理不保证会话最终终止，
   * 只作为尽力而为的收尾。调用方应在锁外调用（`getState`/`cancel` 为适配器 I/O）。
   *
   * @param run 目标 Run（可能不存在，直接返回）。
   */
  async _cancelRunSessionBestEffort(run: RunRecord | undefined): Promise<void> {
    if (!run) return;
    const stage = run.stages[run.currentStageId];
    const attempt = stage?.attemptRecords.at(-1);
    if (!stage || !attempt?.sessionId) return;
    if (!['cancelled', 'waiting_attention', 'running', 'creating', 'dispatching', 'waiting_gate'].includes(stage.status)
      && stage.status !== 'failed') {
      return;
    }
    try {
      const state = await this.adapter.getState(attempt.sessionId);
      if (state && (state.active || state.running)) {
        await this.adapter.cancel(attempt.sessionId);
      }
    } catch (error) {
      this.logger.warn?.(`workflow: best-effort cancel failed for ${attempt.sessionId}: ${errorMessage(error)}`);
    }
  }
}

// 便捷再导出：引擎模块对外沿用对默认适配器与门禁执行器的符号导出。
// 注意引擎本身不直接实例化 DshSessionAdapter（由 plugin.ts 注入），仅在此转出。
export { DshSessionAdapter, GateRunner };
