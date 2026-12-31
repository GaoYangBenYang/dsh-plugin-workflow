import type { SessionEvent, SessionStateLike, WorkflowLogger } from './types.js';

/**
 * 真实 DSH 宿主 API 的最小结构化接口边界。
 *
 * 设计原因：
 * - 插件核心（特别是 `WorkflowEngine` 与 `DshSessionAdapter`）只依赖本文件声明的窄接口，不 import DSH 的
 *   运行时模块，从而减少核心对宿主实现的耦合；DSH 升级时，只需要重新核对并调整这一层与 `session-adapter.ts`。
 * - 这些接口按 DSH `0.4.0-rc.1` 实际形态裁剪，只包含工作流插件读取/调用的字段与方法，
 *   不是完整宿主 API，也不是 DSH 的稳定公共契约；宿主多出的字段在结构类型下仍可传入。
 * - 便于隔离测试：测试可以用普通对象实现这些接口作为替身，不需要启动真实 Host。
 *
 * 本文件只使用 `import type`，编译后不产生运行时依赖。可选成员与通过 `ctx.get` 探测的可选服务
 * （`sessions`、`sessionPersistence`、`sessionData`、`agentPresets`、`workingDirectory`）
 * 用于表达宿主版本/装配差异，由适配层在运行时按能力探测并降级。
 */

/**
 * DSH 运行时中一个已创建 Agent 的不透明引用。
 *
 * 插件不会构造该对象，只在调用 Working Directory 服务时原样传递：
 * `id` 是 Agent 标识，`session.id` 是所属 Session 标识（`workingDirectory.get` 只读取后者）。
 * 真实 DSH 对象可能带有更多字段；这里只声明插件实际访问的部分。
 */
export interface DshAgentRef {
  readonly id: string;
  readonly session: { readonly id: string };
}

/**
 * `SessionController.create` 的请求（DSH 0.4.0-rc.1 形态的裁剪）。
 *
 * 注意：该版本要求 `workspaceId` 与 `cwd` 只能提供其中之一。
 * 插件总是先以 `workspaceId` 创建并附着到 Workspace（见 `DshSessionAdapter.create`），
 * 阶段子目录随后通过 `DshWorkingDirectory.set` 修正；`sessionId` 由工作流 Host 侧生成并传入，
 * 用于幂等复用空白会话。模型不在 create 中指定，而是创建后调用可选的 `selectModel`。
 */
export interface DshSessionCreateRequest {
  sessionId: string;
  workspaceId?: string;
  cwd?: string;
  agentPreset?: string;
}

/** DSH `sessionController.rename` 的请求：目标 Session 与完整标题文本。 */
export interface DshSessionRenameRequest {
  /** 要重命名的 Session id。 */
  readonly sessionId: string;
  /** 用户标题；DSH 会清洗控制字符、折叠空白并按配置的 maxTitleBytes 截断。 */
  readonly title: string;
}

/** DSH `sessionController.rename` 的返回值：实际接受的标题与持久化事件序号。 */
export interface DshSessionRenameResult {
  /** 经宿主规范化/截断后真正写入的标题。 */
  readonly title: string;
  /** `session/title` 事件在会话日志中的 seq。 */
  readonly seq: number;
}

/**
 * 创建后单独选择的模型覆盖参数；字段与插件内部的 `ModelOverride` 对齐，
 * 由工作流定义经引擎快照后传入。`DshSessionController.selectModel` 会在此之上附加 `sessionId`。
 */
export interface DshModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

/**
 * DSH Session 控制面的最小门面：创建/复用会话、模型选择、Agent 解析、状态读取、派发与取消。
 *
 * 兼容边界（按 DSH 0.4.0-rc.1 裁剪）：
 * - `selectModel` 与 `resolveAgent` 声明为可选：并非所有宿主装配都提供；适配层会探测 `selectModel`
 *   以决定是否支持模型覆盖，并在缺少 `resolveAgent` 时拒绝调整阶段 cwd（见 `DshSessionAdapter`）。
 * - `prompt` 的 `requestId` 必填，作为幂等键；插件只使用 `mode: 'queue'`，不打断用户正在进行的 turn。
 * - `prompt` 返回的 `{ accepted: true }` 只表示入队/受理，不代表 turn 执行完成；完成与否必须通过
 *   `state` 与会话事件判断。
 * - `cancel` 是同步调用且只表示受理，不等待 Session 空闲。
 */
export interface DshSessionController {
  /**
   * 创建（或复用空白）Session。
   *
   * DSH 0.4.0-rc.1 要求 `workspaceId` 与 `cwd` 只能提供其一（由适配层保证）；
   * `sessionId` 在 DSH 中可选，但本插件总是传入由引擎生成的 id，用于幂等创建/恢复。
   * 模型覆盖不在 create 中传递，需在创建成功后调用可选的 `selectModel`。
   *
   * @param request 创建参数。
   * @returns 创建结果，包含 Session id 与可选的 Agent Preset 回显。
   * @throws DSH 创建失败时抛出，错误由适配层/引擎处理。
   */
  create(request: DshSessionCreateRequest): Promise<{ sessionId: string; agentPreset?: string }>;
  /**
   * 可选能力：为指定 Session 写入显式用户标题（`session/title`，source.kind='user'）。
   *
   * DSH 0.4.0-rc.1 的实现先 `resolveAgent(sessionId)` 确认会话存活，再调用
   * `sessionTitle.rename(session, title)`：标题被规范化并按 `maxTitleBytes` 截断，
   * 追加持久化事件并抑制后续自动标题生成。本能力缺失时，适配层 `ensureTitle`
   * 会记录 warning 并跳过命名（不影响阶段创建/派发）。
   *
   * @param request 目标 Session 与标题。
   * @returns 宿主实际接受的标题与事件 seq。
   * @throws 会话不存在、标题规范化后为空、或部署未挂载 session-title 服务时抛出。
   */
  rename?(request: DshSessionRenameRequest): Promise<DshSessionRenameResult>;
  /**
   * 可选能力：为指定 Session 选择模型覆盖。缺失时适配层认为宿主不支持按阶段覆盖模型，
   * 定义校验会拒绝声明了 `model` 的阶段（`model/unsupported`）。
   *
   * @param request 目标 Session 与模型选择参数。
   * @returns 宿主实际选中的模型参数。
   * @throws 选择失败时抛出；此时 Session 可能已经创建。
   */
  selectModel?(request: DshModelSelection & { sessionId: string }): Promise<{ selected: DshModelSelection }>;
  /**
   * 可选能力：解析 Session 当前存活的 Agent 引用，供 Working Directory 服务使用。
   * 结果用 `{ agent?, error? }` 表达；适配层在 `error !== undefined` 或缺少 `agent` 时抛错。
   *
   * @param sessionId 目标 Session id。
   * @returns Agent 引用或错误信息。
   */
  resolveAgent?(sessionId: string): Promise<{ agent?: DshAgentRef; error?: unknown }>;
  /**
   * 读取 Session 状态快照（`active`、`running`、`queue`、`pendingInput` 等，见 `SessionStateLike`）。
   * 调用方传入 `AbortSignal` 以便取消；适配器每次创建新的 controller 且不主动 abort、不设超时。
   *
   * @param request 目标 Session。
   * @param signal 中止信号。
   * @returns 状态快照。
   * @throws 查询失败或被中止时抛出。
   */
  state(request: { sessionId: string }, signal: AbortSignal): Promise<SessionStateLike>;
  /**
   * 向 Session 入队或插入一条用户消息（`mode: 'queue' | 'steer'`；插件只用 `queue`）。
   * `requestId` 是必填幂等键，同一请求重试时应保持不变；`content` 为文本块数组。
   *
   * @param request 请求 id、Session id、模式与内容块。
   * @param signal 中止信号。
   * @returns 受理结果 `{ accepted: true }`（不代表 turn 完成）。
   * @throws 派发失败时抛出；调用方需结合事件日志判断是否其实已受理。
   */
  prompt(
    request: {
      requestId: string;
      sessionId: string;
      mode: 'queue' | 'steer';
      content: readonly { type: 'text'; text: string }[];
    },
    signal: AbortSignal,
  ): Promise<{ accepted: true }>;
  /**
   * 请求取消 Session 当前执行；同步返回受理结果，不等待停止完成。
   *
   * @param request 目标 Session。
   * @returns `{ accepted: true }`。
   */
  cancel(request: { sessionId: string }): { accepted: true };
}

/**
 * 可选的 Agent Preset 注册表（通过 `ctx.get('agentPresets')` 获取）。
 *
 * `list()` 返回宿主可识别的 preset；`broken` 非空表示该 preset 已损坏/不可用，
 * 适配层只把“存在且未损坏”的 id 视为可用。服务缺失或 `list` 不存在时按不可用处理。
 */
export interface DshPresetRegistry {
  list(): Promise<{ id: string; broken?: string }[]>;
}

/**
 * 可选的 Session 持久化服务（通过 `ctx.get('sessionPersistence')` 获取），只用于存在性检查。
 *
 * `stat(sessionId)` resolve 真值表示会话已持久化，resolve 假值按不存在处理；reject 时适配层用
 * `/not.?found/i` 匹配错误 code/消息并视为不存在，其他拒绝则视为持久层故障并向上抛出，
 * 避免把“无法判断”误当成“不存在”。
 */
export interface DshSessionPersistence {
  stat(sessionId: string): Promise<unknown>;
}

/**
 * 内存中的 live Session 的最小视图（通过 `ctx.get('sessions').get(id)` 或 `session/event` 桥接获得）。
 *
 * - `id` / `header.id`：事件回调中用于关联 Session id，`engine.handleSessionEvent` 取 `id ?? header?.id`；
 * - `snapshotEvents()`：返回当前内存事件快照；插件假定数组按提交顺序（seq 递增）排列，
 *   marker 与 turn 关联依赖该顺序。
 * 其余宿主字段不在此接口中，插件也不读取。
 */
export interface DshLiveSession {
  id?: string;
  header?: { id?: string };
  snapshotEvents(): SessionEvent[];
}

/**
 * 可选的 live Session 注册表（通过 `ctx.get('sessions')` 获取）。
 *
 * `get` 同步返回 live Session 或 `undefined`。命中只说明会话当前存活，不保证已有消息或 turn；
 * 未命中也不代表会话不存在（可能仍持久化在磁盘，需再查 `sessionPersistence`/`sessionData`）。
 */
export interface DshSessions {
  get(sessionId: string): DshLiveSession | undefined;
}

/**
 * 只读会话数据视图（`DshSessionData.open(..., { mode: 'read' })` 的返回值）。
 *
 * 只暴露 `snapshotEvents()`；接口未声明关闭方法，句柄生命周期由宿主数据服务管理。
 */
export interface DshReadonlySessionData {
  snapshotEvents(): SessionEvent[];
}

/**
 * 可选的会话数据服务（通过 `ctx.get('sessionData')` 获取；`plugin.ts` 的 `inject` 也声明了它）。
 *
 * 用于读取非 live Session 的事件日志：`open(sessionId, { mode: 'read' })` 返回只读视图。
 * 只读模式不会创建/修改会话；打开失败或会话不存在时 reject，由适配层向上传播。
 */
export interface DshSessionData {
  open(sessionId: string, options: { mode: 'read' }): Promise<DshReadonlySessionData>;
}

/**
 * 可选的工作目录服务（通过 `ctx.get('workingDirectory')` 获取）。
 *
 * - `get(session)`：读取 Session 当前工作目录，未知时返回 `undefined`；
 * - `set(agent, path, signal)`：把 Agent 所属 Session 的工作目录设为绝对路径 `path`，异步完成。
 * 适配层用 `set` 把通过 Workspace 创建的空白 Session 移到阶段子目录；已开始对话的 Session 不会被移动。
 * 虽然类型中 `get` 声明为必需，适配层仍在运行时用 `typeof get === 'function'` 防御不同宿主版本；
 * `set` 失败会向上抛出，由引擎记为会话创建/准备失败。
 */
export interface DshWorkingDirectory {
  get(session: { readonly id: string }): string | undefined;
  set(agent: DshAgentRef, path: string, signal: AbortSignal): Promise<unknown>;
}

/**
 * DSH Workspace 记录的裁剪视图。
 *
 * - `defaultEnvironmentId` 用于从 `DshWorkspaceRegistry.environments.mainDirectory` 取工作流根目录；
 * - `sessionIds` 可选，适配插件映射 `sessionCount`（缺失时按 0 计）；插件不修改 Workspace 本身。
 */
export interface DshWorkspace {
  readonly id: string;
  readonly title: string;
  readonly defaultEnvironmentId: string;
  readonly sessionIds?: readonly string[];
}

/**
 * Workspace/Environment 注册表的最小视图（`plugin.ts` 的 `inject` 要求 `workspaceRegistry`）。
 *
 * `list()`/`get()` 返回 Workspace 记录；`environments.mainDirectory(environmentId)` 返回该环境的
 * 主目录，作为工作流根目录。插件只读，不新增/修改/删除 Workspace；每次请求实时查询，不做缓存。
 */
export interface DshWorkspaceRegistry {
  readonly environments: { mainDirectory(environmentId: string): string };
  get(id: string): DshWorkspace | undefined;
  list(): DshWorkspace[];
}

/**
 * 通过 `DshConnection.fetch.register` 注册给 Host 的 fetch 路由描述。
 *
 * - `path`：Host 上的绝对路由路径（插件使用 `/api/workflow/rpc` 与 `/api/workflow/events`）；
 * - `methods`：允许的 HTTP 方法子集（插件 RPC 用 POST，SSE 用 GET）；
 * - `requestBody`：`'buffered'` 表示 Host 先缓冲完整请求体再调用 `fetch`（RPC 依赖它读取 `request.text()`；
 *   SSE 为 GET，同样登记为 buffered）；
 * - `fetch`：处理函数，接收 Host 构造的 `Request`（路由注册在鉴权后的 fetch 服务上，鉴权由 Host 完成），
 *   返回 `Response`；SSE 的流式响应也通过它返回。
 */
export interface DshFetchRoute {
  path: string;
  methods: readonly ('GET' | 'HEAD' | 'POST')[];
  requestBody: 'buffered' | 'streaming';
  fetch(request: Request): Promise<Response>;
}

/**
 * Host 连接服务中的鉴权 fetch 路由注册能力（`plugin.ts` 注入 `connection` 后只使用这一项）。
 *
 * `register(route)` 返回注销函数（`() => Promise<void>`）；插件把它作为 `ctx.effect` 的清理回调，
 * 在插件卸载时注销路由。
 */
export interface DshConnection {
  fetch: { register(route: DshFetchRoute): () => Promise<void> };
}

/**
 * Cordis 插件上下文的最小视图（`plugin.ts` 的 `apply` 使用）。
 *
 * 必需成员：会话控制器、Workspace 注册表、鉴权 fetch 路由注册；`logger` 可选；
 * `get<T>(name)` 用于按名称探测可选服务（适配器用它访问 `sessions`、`sessionPersistence`、
 * `sessionData`、`agentPresets`、`workingDirectory`）；`effect` 注册随插件生命周期清理的副作用；
 * `on('session/event', ...)` 订阅 DSH 会话事件并返回取消订阅函数（插件不保存返回值，由 Cordis 作用域管理）。
 * 该接口不是 Cordis 上下文的完整类型，只声明插件实际依赖的部分，也便于测试构造替身。
 */
export interface DshPluginContext {
  /** DSH Session 控制面；适配器构造时快照。 */
  readonly sessionController: DshSessionController;
  /** Workspace/Environment 查询；用于把 DSH Workspace 映射为工作流 WorkspaceInfo。 */
  readonly workspaceRegistry: DshWorkspaceRegistry;
  /** 鉴权 fetch 路由注册服务；插件通过它挂载 RPC 与 SSE 路由。 */
  readonly connection: DshConnection;
  /** 可选日志出口；缺省时插件回退到 `console`。 */
  readonly logger?: WorkflowLogger;
  /** 按服务名探测可选 DSH 服务；不存在时返回 `undefined`。 */
  get<T = unknown>(name: string): T | undefined;
  /**
   * 注册随插件作用域清理的副作用：`setup` 可返回清理函数（如路由注销、事件流关闭），
   * `label` 用于诊断。插件用它注册两个路由与引擎生命周期清理。
   */
  effect(setup: () => void | (() => unknown), label?: string): void;
  /**
   * 订阅 DSH 会话事件；回调收到 live Session 与事件对象。返回取消订阅函数。
   * 插件把事件转交给 `engine.handleSessionEvent`，由引擎按类型（turn/start、turn/end、user/message）
   * 与当前 attempt 的 sessionId 过滤。
   */
  on(
    event: 'session/event',
    listener: (session: DshLiveSession, event: SessionEvent) => void,
  ): () => void;
}

/**
 * Services used by the session adapter; kept narrow so it can be tested in isolation.
 *
 * 会话适配器所需的最小上下文：只保留 `sessionController`、可选服务查找 `get` 与 `logger`；
 * 不包含 fetch 路由、Workspace 注册表与事件订阅等插件装配职责，因此测试可用普通对象构造适配器。
 * 完整的 `DshPluginContext` 在结构上满足该类型；`sessionData` 等可选服务通过 `get` 在运行时获取。
 */
export type DshSessionAdapterContext = Pick<DshPluginContext, 'sessionController' | 'get' | 'logger'>;
