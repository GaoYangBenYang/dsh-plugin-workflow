import path from 'node:path';
import type {
  DshAgentRef, DshPresetRegistry, DshSessionAdapterContext, DshSessionController, DshSessionData,
  DshSessionPersistence, DshSessions, DshWorkingDirectory,
} from './dsh.js';
import type {
  CreateSessionRequest, ModelOverride, PromptSessionRequest, SessionAdapter, SessionEvent,
  SessionStateLike, WorkflowLogger,
} from './types.js';
import { errorCode, errorMessage } from './util.js';

/**
 * 真实 DSH 会话控制面到插件核心 `SessionAdapter` 的适配实现。
 *
 * 该文件是插件与 DSH `0.4.0-rc.1` 宿主行为之间最薄也最关键的兼容层：引擎只依赖
 * `types.ts` 的 `SessionAdapter`/`SessionEvent`，所有 DSH 特有形状与限制都集中在这里消化。
 *
 * DSH 0.4.0-rc.1 兼容要点：
 * - `SessionController.create` 只接受 `workspaceId` 或 `cwd` 二选一：本适配器优先传 `workspaceId`，
 *   忽略同时给出的 `cwd`；阶段子目录在创建后通过 `WorkingDirectory.set`（`ensureCwd`）应用。
 * - 模型覆盖不在 create 中传递，而是创建后调用可选的 `selectModel`；`supportsModelOverride`
 *   在构造时根据该能力是否存在决定，缺失时模型覆盖相关调用退化为空操作（定义校验会拒绝带 model 的定义）。
 * - 存活的 Agent 即使空闲，DSH 也报告 `active: true, running: false`；因此稳定空闲不能看 `active`，
 *   而是 `isSessionStableIdle` 的 `running === false && queue 为空 && pendingInput 为空`。
 * - 会话事件通过 `baselineSeq` + attempt 唯一 marker 关联真实 turn（见 `findAttemptPrompt` /
 *   `analyzeAttemptEvents`）：只承认派发基线之后、事件文本包含本次 marker 的 user/message，
 *   以及基线后的 turn/start 与属于同一 turn 且晚于任务消息的 turn/end；`turn/end` 本身不代表门禁通过。
 * - 可选服务（`sessions`、`sessionPersistence`、`sessionData`、`agentPresets`、`workingDirectory`）
 *   通过 `ctx.get` 运行时探测；缺失时按方法语义降级（`hasSession` 回退、`readEvents` 抛错、
 *   `ensureCwd` 明确报错等），不要把某个服务缺失当作会话不存在。
 *
 * 失败语义：本层不吞业务错误（除 `hasSession` 中明确的“不存在”回退外），DSH 抛出的错误原样向上传播，
 * 由引擎按 dispatch/create/reconcile 阶段记录为失败并写入审计；只有“查询会话是否存在”这类用于
 * 恢复判断的调用才使用 best-effort 回退。
 */

/**
 * 从 DSH prompt/content 结构中提取纯文本，用于在会话事件里定位本次派发的 marker。
 *
 * 支持的形态：
 * - 字符串：原样返回；
 * - 数组：逐项处理，元素为字符串或 `{ type: 'text', text: string }` 时取其文本，
 *   其他类型（图片、工具调用等）贡献空字符串；结果用 `\n` 连接（因此非文本块会留下空行）；
 * - 其他（null、对象、数字等）：返回空字符串。
 *
 * 这是宽容的只读提取，不抛错、不递归解析嵌套结构、不 trim；只用于 marker 匹配，
 * 不用于向用户展示或写回会话内容。
 *
 * @param content DSH 事件中的 `content` 字段（形状不可信）。
 * @returns 提取出的文本；无法识别时为空字符串。
 */
function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const block = part as { type?: unknown; text?: unknown };
        if (block.type === 'text' && typeof block.text === 'string') return block.text;
      }
      return '';
    })
    .join('\n');
}

/**
 * 从一条会话事件中提取用户消息文本，供 attempt marker 关联使用。
 *
 * 事件形态（代码兼容两种内容布局）：
 * - 仅处理 `type === 'user/message'` 的事件，其余（含 null/undefined）返回空字符串；
 * - 内容通常位于 `event.data.message.content`（消息包装形态），也可能直接位于 `event.data.content`
 *   （扁平形态）；若 `data.message` 是对象则优先从它取 `content`，否则回退到 `data.content`；
 * - 文本数组由 `blockText` 拼接，非文本块忽略。
 *
 * 返回值未经 trim/规范化；调用方用 `includes(marker)` 子串匹配，只要 marker 出现在用户消息文本中即算命中
 * （marker 由引擎生成并嵌入 prompt，包含 runId/stageId/attemptId/requestId）。
 *
 * @param event 会话事件，可为 null/undefined。
 * @returns 用户消息文本；非用户消息或无法提取时为空字符串。
 */
export function extractUserMessageText(event: SessionEvent | null | undefined): string {
  if (!event || event.type !== 'user/message') return '';
  const data = event.data ?? {};
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  return blockText(message.content ?? data.content);
}

/**
 * 在会话事件快照中查找属于本次 Attempt 的用户任务消息。
 *
 * 判定条件：
 * 1. `event.seq > baselineSeq`：严格晚于派发前记录的基线，避免匹配到同一 Session 中历史 attempt
 *    或用户此前的同名消息；
 * 2. `extractUserMessageText(event)` 包含 `marker`：marker 由引擎为每个 attempt 生成并写入 prompt，
 *    正常情况下唯一。
 *
 * 按事件数组顺序返回第一条命中，不另行按 seq 排序（依赖 DSH `snapshotEvents()` 返回按提交顺序排列的数组）。
 * 若 `marker` 为空字符串，任何用户消息都会命中，因此调用方必须传入非空的 attempt marker。
 * 事件读取失败不在此处理；未命中返回 `null`，由引擎决定继续等待/watchdog 对账或超时。
 *
 * @param events 按 seq 递增排列的会话事件快照。
 * @param baselineSeq 派发前最后一个已提交事件的 seq（无事件时为 -1）。
 * @param marker 本次 attempt 的唯一标记字符串。
 * @returns 命中的 `user/message` 事件，或 `null`。
 */
export function findAttemptPrompt(
  events: readonly SessionEvent[],
  baselineSeq: number,
  marker: string,
): SessionEvent | null {
  return events.find((event) => event.seq > baselineSeq && extractUserMessageText(event).includes(marker)) ?? null;
}

/**
 * 一次 Attempt 的事件关联结果；各字段在关联链条中途失败时为 `null`：
 * `taskEvent` 是携带 marker 的用户消息；`turnStart` 是基线后的第一个 turn/start；
 * `turnEnd` 是与该 turn 匹配且晚于任务消息的 turn/end；`reason` 取自 `turnEnd.data.reason`
 * （正常完成时 `kind === 'completed'`，其余原因被引擎视为异常 turn）。
 */
export interface AttemptEventAnalysis {
  /** 命中 marker 的 `user/message` 事件；未找到时为 null。 */
  taskEvent: SessionEvent | null;
  /** 基线之后找到的第一个 `turn/start`；未找到时为 null。 */
  turnStart: SessionEvent | null;
  /** 与 turnStart 的 `data.turn` 匹配且在任务消息之后到达的 `turn/end`；未找到时为 null。 */
  turnEnd: SessionEvent | null;
  /** `turnEnd.data.reason`（`{ kind?, ... }`）；无 turnEnd 或字段缺失时为 null。 */
  reason: { kind?: string; [key: string]: unknown } | null;
}

/**
 * Correlate a prompt marker with the next turn that actually started after the
 * dispatch baseline. `turn/end` never counts unless it belongs to that turn and
 * arrives after the task message.
 *
 * 将本次派发 marker 与基线之后真正启动并结束的 turn 关联起来。
 *
 * 关联顺序（任一步缺失即提前返回部分结果，不抛错）：
 * 1. `taskEvent`：`findAttemptPrompt(events, baselineSeq, marker)`；
 * 2. `turnStart`：第一条 `type === 'turn/start'` 且 `seq > baselineSeq` 的事件；
 * 3. `turnEnd`：`type === 'turn/end'`、`seq > max(baselineSeq, taskEvent.seq)` 且
 *    `data.turn === turnStart.data?.turn` 的事件。要求出现在任务消息之后并匹配 turn 编号，
 *    是为了不把旧 turn/其他 turn 的结束事件误认成本次 turn 结束；`turn/end` 本身不等于门禁通过；
 * 4. `reason`：`turnEnd.data.reason ?? null`。
 *
 * 兼容/限制：
 * - `turnStart` 只按 baselineSeq 过滤（并取数组顺序第一条），不校验它是否晚于 `taskEvent`；
 *   正常情况下提示词先落为 user/message，随后才有 turn/start。若同一 Session 在基线与本次 prompt
 *   之间被其他来源触发了 turn，可能关联到该 turn；marker 只约束任务消息，不约束 turn/start 的来源。
 * - `turnStart.data.turn` 缺失时，`turnEnd` 的匹配退化为 `undefined === undefined`，关联强度下降。
 * - 事件顺序依赖 `snapshotEvents()` 的提交顺序；乱序事件可能导致选择非最小 seq 的 turnStart。
 * - 该函数是纯函数，不读取时钟、不修改事件数组；引擎在 watchdog/reconcile 中反复调用它进行对账。
 *
 * @param events 按提交顺序排列的会话事件快照。
 * @param baselineSeq 派发前记录的 seq 基线（未记录时为 -1）。
 * @param marker 本次 attempt 的唯一任务 marker。
 * @returns 关联结果；缺失的环节以 null 表示。
 */
export function analyzeAttemptEvents(
  events: readonly SessionEvent[],
  baselineSeq: number,
  marker: string,
): AttemptEventAnalysis {
  const taskEvent = findAttemptPrompt(events, baselineSeq, marker);
  const result: AttemptEventAnalysis = {
    taskEvent,
    turnStart: null,
    turnEnd: null,
    reason: null,
  };
  if (!taskEvent) return result;
  const turnStart = events.find((event) => event.type === 'turn/start' && event.seq > baselineSeq);
  if (!turnStart) return result;
  result.turnStart = turnStart;
  const turn = turnStart.data?.turn;
  const turnEnd = events.find(
    (event) => event.type === 'turn/end'
      && event.seq > Math.max(baselineSeq, taskEvent.seq)
      && event.data?.turn === turn,
  );
  if (!turnEnd) return result;
  result.turnEnd = turnEnd;
  result.reason = turnEnd.data?.reason ?? null;
  return result;
}

/**
 * 判断 Session 是否处于“稳定空闲”，即可以安全进入门禁评估的状态。
 *
 * 判定条件（全部满足才为 true）：
 * - state 存在；`null`/`undefined` 视为未知，返回 false（保守处理，继续等待）；
 * - `state.running === false`（Driver 未在运行；字段缺失或非布尔 false 都不满足）；
 * - `state.queue` 为 null/undefined 或长度为 0（没有排队中的输入）；
 * - `state.pendingInput` 为空/缺失（没有待处理的用户输入）。
 *
 * DSH 0.4.0-rc.1 对存活 Agent（即使空闲）也会报告 `active: true`，因此这里故意忽略 `active`；
 * 刚冷启动的 Session 报告 `active: false, running: false` 且队列/输入为空时同样判定为稳定空闲。
 * `cursor` 及 Tool 调用等其他字段不参与判定；状态读取失败由调用方处理（引擎会记为失败，错误码缺失时记
 * `session/unavailable`）。
 *
 * @param state `SessionController.state` 返回的状态快照，可为 null/undefined。
 * @returns 稳定空闲时为 true；状态缺失或仍活跃时为 false。
 */
export function isSessionStableIdle(state: SessionStateLike | null | undefined): boolean {
  if (!state) return false;
  const queueEmpty = state.queue === null || state.queue === undefined || state.queue.length === 0;
  const pendingEmpty = !state.pendingInput || state.pendingInput.length === 0;
  // DSH reports `active: true` for every live Agent, including an idle one.
  // The stable-idle condition is driver quiescence plus an empty inbox;
  // a cold Session reports active=false and satisfies it as well.
  // 因此这里只检查 running/queue/pendingInput，不读取 active；queue/pendingInput 缺失或为空数组都算空。
  return state.running === false && queueEmpty && pendingEmpty;
}

/**
 * `DshSessionAdapter` 的可选依赖。
 */
export interface DshSessionAdapterOptions {
  /** 诊断日志出口；缺省依次回退到 `ctx.logger`、`console`。 */
  logger?: WorkflowLogger;
}

/**
 * `SessionAdapter` 的真实 DSH 实现。
 *
 * 生命周期与依赖：
 * - 构造时保存 `ctx`，并快照 `ctx.sessionController` 与 logger；`controller` 之后不会被替换。
 * - `supportsModelOverride` 在构造时探测一次（`controller.selectModel` 是否为函数），之后不变；
 *   因此同一 Host 进程内能力变化不会被感知，插件重载后才会重新探测。
 * - 其余可选服务每次调用时通过 `ctx.get` 解析，便于与 DSH 服务装配顺序解耦，也方便用替身测试。
 * - 本类不持有事件订阅或定时器；事件订阅在 `plugin.ts`，轮询/对账在引擎。
 */
export class DshSessionAdapter implements SessionAdapter {
  /** 宿主编排上下文（只暴露 `sessionController`、`get`、`logger`，见 dsh.ts）。 */
  readonly ctx: DshSessionAdapterContext;
  /** 解析后的日志出口；当前实现未直接使用，保留给后续诊断（诊断日志由引擎负责）。 */
  readonly logger: WorkflowLogger;
  /** 构造时捕获的 `SessionController`；所有会话操作都走它。 */
  readonly controller: DshSessionController;
  /** 宿主是否声明支持 `selectModel`；false 时 create/ensureModel 跳过模型覆盖（定义校验据此拒绝 model 字段）。 */
  readonly supportsModelOverride: boolean;

  /**
   * @param ctx 适配器所需的最小上下文（由 `plugin.ts` 传入完整 DSH 插件上下文）。
   * @param options 可选 logger；缺省回退 `ctx.logger`，再回退 `console`。
   */
  constructor(ctx: DshSessionAdapterContext, { logger }: DshSessionAdapterOptions = {}) {
    this.ctx = ctx;
    this.logger = logger ?? ctx.logger ?? console;
    this.controller = ctx.sessionController;
    this.supportsModelOverride = typeof this.controller.selectModel === 'function';
  }

  /**
   * 校验 Agent Preset id 是否被宿主识别且可用。
   *
   * 通过可选服务 `agentPresets` 的 `list()` 查找：服务缺失、无 `list` 方法 → 返回 false（按不可用处理）；
   * 命中且 `broken` 为假值 → true；未命中或 `broken` 有值 → false。`list()` 抛出的错误不会被吞掉，
   * 会传播给定义校验流程（definition.ts 会捕获并把错误信息记录为 `preset/unresolvable`）。
   *
   * @param id 定义中声明的 `agentPreset` 标识。
   * @returns 存在且未损坏时为 true，否则 false。
   * @throws `agentPresets.list()` 失败时抛出。
   */
  async checkPreset(id: string): Promise<boolean> {
    const registry = this.ctx.get<DshPresetRegistry>('agentPresets');
    if (!registry || typeof registry.list !== 'function') return false;
    const presets = await registry.list();
    const found = presets.find((preset) => preset.id === id);
    return Boolean(found && !found.broken);
  }

  /**
   * 判断 Session 是否存在（live 或持久化），用于创建/恢复流程的幂等判断。
   *
   * 回退顺序：
   * 1. 可选 `sessions` 服务的 `get(sessionId)`：命中即 true（live Session 可能是空白会话，只代表存在）；
   * 2. 可选 `sessionPersistence` 服务的 `stat(sessionId)`：返回真值即存在；返回假值即 false。
   *    若 `stat` 抛出的错误 code/消息匹配 `/not.?found/i`（如 `not-found`、`not_found`、`NOT FOUND`）视为不存在返回 false；
   *    其他错误原样重抛（持久层不可用不应被误判为“不存在”，否则可能重复创建会话）；
   * 3. 以上服务都不可用时，以 `controller.state({sessionId})` 探测：resolve 即 true，任何异常都返回 false。
   *
 * 第 3 步是最后兜底，无法区分“不存在”与“宿主暂时不可用”，可能把瞬时错误当成不存在；
 * 只有 live 未命中且持久化服务/`stat` 不可用时才走到这里。`stat` 路径同时把非 not-found 错误抛给调用方；
   * 引擎在 `openSession` 中会用 `.catch(() => false)` 兜底，在创建流程中则会把错误记为 failure。
   * 每次探测都新建 `AbortController` 且从不 abort，没有超时控制。
   *
   * @param sessionId 要检查的 Session id。
   * @returns 认为存在时为 true；不存在或最后兜底探测失败时为 false。
   * @throws 持久化服务 `stat` 抛出非 not-found 错误时向上抛出。
   */
  async hasSession(sessionId: string): Promise<boolean> {
    const live = this.ctx.get<DshSessions>('sessions')?.get(sessionId);
    if (live) return true;
    const persistence = this.ctx.get<DshSessionPersistence>('sessionPersistence');
    if (persistence && typeof persistence.stat === 'function') {
      try {
        return Boolean(await persistence.stat(sessionId));
      } catch (error) {
        if (/not.?found/i.test(`${errorCode(error) ?? ''} ${errorMessage(error)}`)) return false;
        throw error;
      }
    }
    try {
      await this.controller.state({ sessionId }, new AbortController().signal);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 读取指定 Session 的完整事件快照，供 marker 关联与状态对账使用。
   *
   * 读取顺序：
   * 1. 可选 `sessions` 服务中存在 live Session：直接返回其 `snapshotEvents()`（同步结果包在 Promise 中）；
   * 2. 否则要求 `sessionData` 服务可用：`open(sessionId, { mode: 'read' })` 打开只读数据视图，
   *    返回其 `snapshotEvents()`；句柄生命周期由 DSH 服务管理，适配器不保存也不显式关闭；
   * 3. 两者都不可用：抛出 Error（`Neither live Session data nor the Session Data service is available`）。
   *
   * 返回值假定按提交顺序（seq 递增）排列；本函数不排序、不复制、不做形状校验。读取/打开错误原样向上抛出，
 * 由引擎决定失败语义（dispatch 阶段读失败会记为 dispatch 失败、错误码缺失时记 `session/unknown`，
 * 阶段进入 waiting_attention；reconcile 阶段读失败同样进入 waiting_attention）。
   * 本适配器没有事件增量订阅或 seq 游标读取；每次调用都取完整快照。
   *
   * @param sessionId 目标 Session id。
   * @returns 会话事件快照数组。
   * @throws live 数据与会话数据服务均不可用，或底层读取失败时抛出错误。
   */
  async readEvents(sessionId: string): Promise<SessionEvent[]> {
    const live = this.ctx.get<DshSessions>('sessions')?.get(sessionId);
    if (live) return live.snapshotEvents();
    const dataService = this.ctx.get<DshSessionData>('sessionData');
    if (dataService && typeof dataService.open === 'function') {
      const data = await dataService.open(sessionId, { mode: 'read' });
      return data.snapshotEvents();
    }
    throw new Error('Neither live Session data nor the Session Data service is available');
  }

  /**
   * 读取 Session 状态快照（`active`、`running`、`queue`、`pendingInput` 等）。
   *
 * 直接调用 `controller.state({ sessionId }, signal)`，每次新建 `AbortController` 且不主动 abort，
 * 适配器层不设超时、不缓存、不做降级；错误原样抛出。引擎在 reconcile 中与 `readEvents` 并行调用，
 * 任一失败都会把 attempt 记为失败（错误码缺失时记 `session/unavailable`）并让阶段进入 waiting_attention。
   *
   * @param sessionId 目标 Session id。
   * @returns DSH 返回的状态对象（原样透传）。
   * @throws DSH 状态查询失败时抛出。
   */
  async getState(sessionId: string): Promise<SessionStateLike> {
    return this.controller.state({ sessionId }, new AbortController().signal);
  }

  /**
   * 创建（或复用）阶段 Session，并在支持时应用模型覆盖。
   *
   * 参数处理：
   * - 总是传 `sessionId`（由引擎为 attempt 生成，DSH 可复用同 id 的可复用空白会话）；
   * - DSH 0.4.0-rc.1 要求 `workspaceId` 与 `cwd` 只能传一个：若提供 `workspaceId` 则只传它，
   *   同时提供的 `cwd` 会被忽略（阶段子目录改由 `ensureCwd` 在创建后设置）；否则仅在提供 `cwd` 时传它；
   *   两者都未提供时请求中不包含位置字段，由 DSH 决定默认行为；
   * - `agentPreset` 仅在定义时传入；模型不进入 create 请求。
   *
   * 创建成功后，如声明了 `model`、宿主支持模型覆盖且 `selectModel` 可用，则立即调用
   * `selectModel({ sessionId, ...model })`（使用传入的 sessionId，不使用返回对象里的 sessionId）。
   * 若 `selectModel` 失败，虽然 DSH 侧 Session 已创建，本方法仍会 reject；引擎随后会探测 `hasSession`
   * 并在空白会话上重试 `ensureModel`/`ensureCwd`（见 engine.ts 的创建恢复逻辑）。
   * 返回 DSH 的创建结果（`{ sessionId, agentPreset? }`）原样透传，不做补齐。
   *
   * @param request 触发会话的创建参数，含 sessionId、可选 workspaceId/cwd/agentPreset/model。
   * @returns DSH `create` 的返回值。
   * @throws DSH create 或创建后的 selectModel 失败时抛出。
   */
  async create({ sessionId, workspaceId, cwd, agentPreset, model }: CreateSessionRequest): Promise<{ sessionId?: string; agentPreset?: string }> {
    const request: { sessionId: string; workspaceId?: string; cwd?: string; agentPreset?: string } = { sessionId };
    // DSH 0.4.0-rc.1 accepts exactly one of workspaceId or cwd. When attached
    // to a Workspace the session starts at its root; a stage subdirectory is
    // applied below through the dedicated Working Directory service.
    // 因此这里优先传 workspaceId 并忽略同时传入的 cwd；只有没有 workspaceId 时才传 cwd。
    // 阶段 cwd 由引擎转换为绝对路径后交给 ensureCwd，在会话仍为空白时通过 workingDirectory.set 应用。
    if (workspaceId !== undefined) request.workspaceId = workspaceId;
    else if (cwd !== undefined) request.cwd = cwd;
    if (agentPreset !== undefined) request.agentPreset = agentPreset;
    const created = await this.controller.create(request);
    if (model && this.supportsModelOverride && this.controller.selectModel) {
      await this.controller.selectModel({ sessionId, ...model });
    }
    return created;
  }

  /**
   * Ensure a stage session works in its declared directory. A session created
   * through workspaceId starts at the workspace root; moving a still-blank
   * session through the Working Directory service keeps it attached there.
   *
 * 背景：通过 `workspaceId` 创建的 Session 初始位于 Workspace 根目录；本方法在 Session 仍为空白时
 * 通过 Working Directory 服务把它移动到阶段子目录（`cwd` 为 null/undefined/空字符串时视为无需调整，
 * 直接返回）。引擎在创建/恢复流程中调用；本方法会自行检查 `user/message`，已开始的会话不会被移动。
   *
   * 流程与失败语义：
   * 1. 依赖检查：`workingDirectory` 服务或 `set` 不可用 → 抛错（不会静默保留在错误目录）；
   *    `controller.resolveAgent` 不可用 → 抛错（无法取得 Working Directory 所需的 Agent 引用）。
   * 2. `resolveAgent(sessionId)`：`error !== undefined` 或没有 `agent` 时抛出 `resolved.error ?? Error(...)`。
   * 3. 读取当前目录（`workingDirectory.get` 存在时）：若与目标 `cwd` 经 `path.resolve` 归一化后相同，直接返回。
   * 4. 读取事件快照：只要存在任何 `user/message`，就视为会话已经开始：
   *    - 当前目录已知且与目标不同 → 抛出明确错误（已开始于其他目录，不能移动）；
   *    - 当前目录未知 → 不再移动、静默返回（无法安全迁移已开始的会话）。
   * 5. 空白会话：调用 `workingDirectory.set(agent, cwd, new AbortController().signal)`，错误向上抛出。
   *
   * 说明：空白判定基于读取到的事件快照，检查与 `set` 之间没有原子性保证；Workflow 引擎按 attempt
   * 串行创建，正常路径下不会并发写入。`resolveAgent`/`workingDirectory.set` 的失败由引擎记为创建失败。
   *
   * @param sessionId 阶段 Session id。
   * @param cwd 目标绝对目录（引擎由 workspaceRoot 与阶段 cwd 计算）；为空则不做任何事。
   * @returns 调整完成（或无需调整）时 resolve。
   * @throws 所需服务不可用、Session 无法解析、或已启动的 Session 目录与目标不一致时抛出。
   */
  async ensureCwd(sessionId: string, cwd: string | null | undefined): Promise<void> {
    if (!cwd) return;
    const workingDirectory = this.ctx.get<DshWorkingDirectory>('workingDirectory');
    if (!workingDirectory || typeof workingDirectory.set !== 'function') {
      throw new Error('The Working Directory service is unavailable; cannot apply the stage cwd');
    }
    if (typeof this.controller.resolveAgent !== 'function') {
      throw new Error('SessionController.resolveAgent is unavailable; cannot apply the stage cwd');
    }
    const resolved = await this.controller.resolveAgent(sessionId);
    if (resolved.error !== undefined || !resolved.agent) throw resolved.error ?? new Error('Stage session is unavailable');
    const agent: DshAgentRef = resolved.agent;
    const current = typeof workingDirectory.get === 'function' ? workingDirectory.get(agent.session) : undefined;
    if (current && path.resolve(current) === path.resolve(cwd)) return;
    const events = await this.readEvents(sessionId);
    if (events.some((event) => event.type === 'user/message')) {
      if (current && path.resolve(current) !== path.resolve(cwd)) {
        throw new Error(`Stage session ${sessionId} already started in ${current}, not ${cwd}`);
      }
      return;
    }
    await workingDirectory.set(agent, cwd, new AbortController().signal);
  }

  /**
   * Re-apply a configured model only while a session is still blank. This closes
   * the crash window between session creation and model selection.
   *
   * 以下情况直接返回（空操作）：未配置 model、宿主不支持模型覆盖、`selectModel` 不可用。
   * 否则先读取事件：只要出现任何 `user/message` 就视为会话已开始，不再改写模型；
   * 仅当会话仍为空白时调用 `selectModel({ sessionId, ...model })`，错误向上抛出。
 * 引擎在会话已存在（重启对账/复用）或创建流程出错后探测到会话已建立时调用；
 * 与 `ensureCwd` 一样，这里的空白判定不是原子事务。
   *
   * @param sessionId 阶段 Session id。
   * @param model 要应用的模型覆盖；未配置时为空操作。
   * @returns 应用完成或无需应用时 resolve。
   * @throws 读取事件或 `selectModel` 失败时抛出。
   */
  async ensureModel(sessionId: string, model: ModelOverride | undefined): Promise<void> {
    if (!model || !this.supportsModelOverride || !this.controller.selectModel) return;
    const events = await this.readEvents(sessionId);
    if (events.some((event) => event.type === 'user/message')) return;
    await this.controller.selectModel({ sessionId, ...model });
  }

  /**
   * 为阶段会话设置 `<工作流名>_<阶段名>` 形式的固定用户标题（best-effort）。
   *
   * 行为与顺序：
   * 1. 去除首尾空白；空标题直接忽略。若宿主未暴露 `sessionController.rename`，记录
   *    warning 后返回（不阻断工作流创建/派发）。
   * 2. 读取会话事件并查找最近一条 `session/title`：
   *    - 若该标题的 `source.kind === 'user'`，说明标题已固定（本插件之前写入，或用户
   *      手动改名），直接返回，避免恢复/重试重复追加事件或覆盖用户选择；
   *    - 若只有自动标题（fallback/模型生成）或根本没有标题事件，则继续执行显式命名。
   *    事件读取失败时仅记录 warning 并继续尝试 rename，由 rename 返回权威错误。
   * 3. 调用 `controller.rename({ sessionId, title })`。DSH 负责清洗控制字符、折叠空白、
   *    按配置的 `maxTitleBytes` 截断标题并追加 `session/title` 事件（之后用户消息不再触发
   *    自动标题）。对超长的工作流名/阶段名，宿主可能返回截断后的标题；节点画布仍展示
   *    完整约定标题，会话列表以 DSH 实际接受的标题为准。
   *
   * 幂等性：rename 自身没有 requestId；本方法以“已有用户标题即跳过”的方式保证在
   * 同一会话的创建恢复路径上不会重复写入。异常交由调用方（引擎）按 best-effort 处理。
   *
   * @param sessionId 已创建/复用的阶段会话 id。
   * @param title 期望的完整会话标题（`definitionName_stageName`）。
   * @returns 成功写入或已存在用户标题时 resolve 的 Promise。
   */
  async ensureTitle(sessionId: string, title: string): Promise<void> {
    const normalizedTitle = title.trim();
    if (!normalizedTitle) return;
    const rename = this.controller.rename;
    if (typeof rename !== 'function') {
      this.logger.warn?.(`workflow: SessionController.rename is unavailable; session ${sessionId} keeps its automatic title`);
      return;
    }
    try {
      const events = await this.readEvents(sessionId);
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (!event || event.type !== 'session/title') continue;
        const data = event.data as { source?: unknown } | undefined;
        const source = data && typeof data.source === 'object' && data.source !== null
          ? data.source as { kind?: unknown }
          : undefined;
        // 已有用户标题（本插件的约定标题或用户手动改名）不再覆盖。
        if (source?.kind === 'user') return;
        // 最近一条是自动标题：显式用户标题应取代它，继续 rename。
        break;
      }
    } catch (error) {
      // 空白新会话或瞬态读取失败时，仍尝试 rename；rename 会给出权威结果/错误。
      this.logger.warn?.(`workflow: could not inspect session title for ${sessionId}: ${errorMessage(error)}`);
    }
    await rename.call(this.controller, { sessionId, title: normalizedTitle });
  }

  /**
   * 向 Session 派发任务提示词。
   *
   * 以 `mode: 'queue'` 入队（不 steer 正在进行的 turn），`requestId` 作为 DSH 的幂等键原样传递
   * （引擎为每个 attempt 持久化该值，并在 prompt 调用结果不确定时通过会话事件里的 marker 对账）；
   * 内容为单个 text block（引擎构建的完整 prompt，包含 attempt marker）。每次调用新建 AbortController
   * 且不主动 abort，适配器层不设超时。
   *
   * 返回值 `{ accepted: true }` 仅表示 DSH 受理了入队请求，不代表 turn 已执行或完成；
   * 调用抛错时也可能已经入队成功，因此引擎在 catch 后会重新读取事件并按 marker 对账。
   *
   * @param request sessionId、requestId 与完整提示词文本。
   * @returns DSH 的受理结果。
   * @throws DSH prompt 调用失败时抛出。
   */
  async prompt({ sessionId, requestId, text }: PromptSessionRequest): Promise<{ accepted: true }> {
    return this.controller.prompt(
      {
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
      new AbortController().signal,
    );
  }

  /**
   * 请求取消 Session 当前的执行（由引擎在阶段超时或 Run 取消时调用）。
   *
   * `controller.cancel` 是同步接口，返回 `{ accepted: true }`；本方法只是包一层 Promise。
   * 它不等待 Session 进入空闲，也不保证 turn 已停止；引擎对超时取消采用 best-effort（捕获并记录日志后继续推进失败状态）。
   *
   * @param sessionId 目标 Session id。
   * @returns DSH 的受理结果。
   */
  async cancel(sessionId: string): Promise<{ accepted: true }> {
    return this.controller.cancel({ sessionId });
  }
}
