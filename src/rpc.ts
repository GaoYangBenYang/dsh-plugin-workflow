import type { WorkflowEngine } from './engine.js';
import { errorJSON, WorkflowError } from './errors.js';
import type {
  DecideGateParams,
  DefinitionDetailResult,
  DefinitionListResult,
  OpenSessionParams,
  OpenSessionResult,
  RetryStageParams,
  RevokeTrustParams,
  RunDetail,
  RunListQuery,
  RunListResult,
  RunRevisionParams,
  StartRunParams,
  TrustDefinitionParams,
  WorkflowLogger,
  WorkspaceInfo,
} from './types.js';
import { errorMessage, errorStack, isPlainObject } from './util.js';

/**
 * 浏览器工作台与 DSH Host 之间的工作流传输层：RPC + SSE。
 *
 * ## RPC 契约
 * - 路由：`POST /api/workflow/rpc`（由 `plugin.ts` 通过 DSH 鉴权 fetch 服务注册；本模块不做鉴权）。
 * - 请求体：JSON 对象 `{ method: string, params?: object }`；`Content-Type` 的媒体类型必须是
 *   `application/json`（允许带 charset 等参数，大小写与首尾空白会被归一化），请求体上限 1 MiB（UTF-8 字节）。
 * - 成功响应：HTTP 200，`{ "ok": true, "value": <结果> }`。
 * - 失败响应：`{ "ok": false, "error": { code, message, details } }`。
 *   - 业务错误（`WorkflowError`，包括参数形状不合法 `request/invalid`、未知方法 `request/unknown-method`
 *     与引擎抛出的所有业务错误）：HTTP 200 + `ok:false`；
 *   - 未预期异常：HTTP 500 + `ok:false`，`error.code` 为 `internal/error`，并用 `logger.error` 记录带堆栈的日志；
 *     堆栈不会进入响应体。
 * - 传输层错误：405（非 POST）与 415（Content-Type 不合法）返回纯文本正文；
 *   400（读取请求体失败 / 非法 JSON / 信封形状不合法）、413（超过 1 MiB）、503（引擎未就绪）
 *   返回 `ok:false` JSON 信封（错误码分别为 `request/read-failed`、`request/invalid-json`、
 *   `request/invalid`、`request/too-large`、`workflow/not-ready`）。
 *
 * 完整检查顺序见 `createWorkflowRpcHandler`：405 → 415 → 400(读失败) → 413 → 400(JSON) →
 * 400(信封) → 503(未就绪) → 200/500(dispatch)。因此请求体/信封不合法时即使引擎未就绪也先得到 400；
 * 未知方法在未就绪时先得到 503，就绪后才得到 200 + `request/unknown-method`。
 *
 * ## 职责边界
 * 本层只做请求路由、参数形状收敛（把 `unknown` 收窄为字符串/整数/字符串映射）与响应封装；
 * 标识符格式、版本/修订号匹配、命令幂等、定义信任、状态机合法性等业务校验全部由 `WorkflowEngine` 完成。
 * `read*` 辅助函数只检查 JSON 类型形状，不做 trim、长度、枚举或范围约束；`null` 对可选参数按“未提供”处理。
 *
 * ## SSE 事件流
 * `GET /api/workflow/events`（`plugin.ts` 注册，就绪检查后调用 `eventHub.subscribe`）返回
 * `text/event-stream`。事件负载只是提示，不是增量状态：
 * - 连接建立后立即发送 `data: {"type":"connected"}`；
 * - 状态变化时由引擎 `onChange` 触发 `broadcast`，发送 `data: {"type":"changed"}`；
 * - 每 15 秒发送一行注释心跳 `: heartbeat <timestamp>` 以保持连接/探测断开；心跳定时器 `unref()`，不阻止进程退出。
 * - 客户端收到 `changed` 后应重新调用 RPC 读取最新数据；事件流不保证不丢、不重放，也不携带 Run 数据。
 *
 * 所有响应都基于 Fetch API 的 `Request`/`Response`（DSH Host 运行时提供），本模块不直接监听端口。
 */

/**
 * RPC 请求体上限（1 MiB）。`createWorkflowRpcHandler` 在读取完整文本后按 UTF-8 字节数检查，
 * 超限返回 HTTP 413 `request/too-large`。检查发生在 JSON.parse 之前，因此超限请求不会被解析；
 * 但 `request.text()` 已经读完请求体（Host 以 `requestBody: 'buffered'` 提供缓冲请求），
 * 本上限不是流式/内存级的硬保护。
 */
const MAX_RPC_BODY = 1024 * 1024;

/**
 * RPC 暴露给传输层的引擎方法子集（`Pick`）。
 *
 * 这里刻意只列出 `dispatchWorkflowRpc` 需要的 16 个引擎方法，而不是整个 `WorkflowEngine`：
 * - 用 `Pick` 让编译器在引擎方法改名/删除时于 rpc.ts 报错，保证方法映射不会静默失效；
 * - 传输层拿不到 `init`、`dispose`、`handleSessionEvent` 等生命周期/内部方法，缩小暴露面；
 * - 16 个引擎方法对应 17 个 RPC 方法名（`definitions.get` 与 `definitions.validate` 共用 `getDefinition`），
 *   具体映射见 `dispatchWorkflowRpc` 的分支注释。
 *
 * 说明：`sessions.open` 虽以动词命名，是只读定位阶段 Session 并做存在性检查，不创建会话；
 * `definitions.validate` 是 `definitions.get` 的只读别名；人工门禁不另设类型专用接口，
 * 统一通过 `gates.approve` / `gates.reject` 决定。
 */
export type WorkflowRpcEngine = Pick<
  WorkflowEngine,
  | 'listWorkspaces'
  | 'listDefinitions'
  | 'getDefinition'
  | 'trustDefinition'
  | 'revokeTrust'
  | 'startRun'
  | 'listRuns'
  | 'getRun'
  | 'pauseRun'
  | 'resumeRun'
  | 'cancelRun'
  | 'retryStage'
  | 'approveGate'
  | 'rejectGate'
  | 'openSession'
  | 'verifyAudit'
>;

/**
 * `createWorkflowRpcHandler` 的可选依赖。
 */
export interface WorkflowRpcHandlerOptions {
  /** 诊断日志出口，默认 `console`；只在未预期的非 `WorkflowError` 异常时调用 `error`。 */
  logger?: WorkflowLogger;
  /**
   * 引擎就绪探针，默认恒为 `true`（便于单元测试单独构造处理器）。
   * `plugin.ts` 传入 `() => ready && initError === null`；返回 false 时，请求在通过信封校验后得到
   * HTTP 503 + `workflow/not-ready`。就绪检查在 dispatch 之前执行。
   */
  isReady?: () => boolean;
}

/** 已确认是普通对象（非数组、非 null）的 RPC 参数表；值仍是不可信的 `unknown`，由各 `read*` 函数收窄。 */
type RpcParams = Record<string, unknown>;

/**
 * 校验 `params` 顶层形状：必须是普通对象（`isPlainObject`：原型为 `Object.prototype` 或 `null`，且不是数组）。
 * 省略 `params` 时调用方会传入 `{}`；显式传 `null` 或数组会在这里被拒绝。
 *
 * @param value 请求信封中的原始 `params`。
 * @returns 同一个对象引用（不复制、不剥离键），后续读取不会修改它。
 * @throws {WorkflowError} `request/invalid`，消息为 `params must be an object`。
 */
function readParams(value: unknown): RpcParams {
  if (!isPlainObject(value)) throw new WorkflowError('request/invalid', 'params must be an object');
  return value;
}

/**
 * 读取必填字符串参数。只做 `typeof === 'string'` 形状检查：
 * 不 trim、不限制空串/长度/字符集（这些由引擎按字段语义校验）。
 * 缺失（`undefined`）、`null`、数字等都会失败。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @param key 参数名，同时用于错误消息。
 * @returns 原始字符串（未做任何规范化）。
 * @throws {WorkflowError} `request/invalid`，消息 `${key} must be a string`，便于前端定位字段。
 */
function readString(params: RpcParams, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') {
    throw new WorkflowError('request/invalid', `${key} must be a string`);
  }
  return value;
}

/**
 * 读取可选字符串参数：`undefined` 与 `null` 都归一化为“未提供”（返回 `undefined`），
 * 其他非字符串值抛 `request/invalid`。空字符串是合法字符串，不会被当作未提供。
 * 调用方据此用条件展开省略可选字段（保持参数对象形状精确，避免向引擎传递 `undefined` 属性）。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @param key 参数名。
 * @returns 字符串，或未提供时的 `undefined`。
 * @throws {WorkflowError} `request/invalid`，消息 `${key} must be a string`（null/undefined 除外）。
 */
function readOptionalString(params: RpcParams, key: string): string | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new WorkflowError('request/invalid', `${key} must be a string`);
  }
  return value;
}

/**
 * 读取必填整数参数。使用 `Number.isInteger` 判断（接受 JSON 中的 `1.0` 表示法，拒绝小数）；
 * 不检查安全整数范围、符号或上下界——例如修订号/门禁序号的范围与一致性由引擎核对。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @param key 参数名。
 * @returns 整数值。
 * @throws {WorkflowError} `request/invalid`，消息 `${key} must be an integer`。
 */
function readInteger(params: RpcParams, key: string): number {
  const value = params[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new WorkflowError('request/invalid', `${key} must be an integer`);
  }
  return value;
}

/**
 * 读取可选整数参数：`undefined` 与 `null` 归一化为未提供；其他非整数（含小数、字符串）抛错。
 * 与 `readInteger` 一样不检查符号、安全范围或业务上下界。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @param key 参数名。
 * @returns 整数，或未提供时的 `undefined`。
 * @throws {WorkflowError} `request/invalid`，消息 `${key} must be an integer`。
 */
function readOptionalInteger(params: RpcParams, key: string): number | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new WorkflowError('request/invalid', `${key} must be an integer`);
  }
  return value;
}

/**
 * 读取可选字符串映射（用于 `runs.start` 的 `inputs`）：`undefined`/`null` 归一化为未提供；
 * 必须是普通对象，且每个值都是字符串，否则抛错（错误消息用 `${key}.${name}` 指出具体条目）。
 * 返回全新的普通对象（浅拷贝），因此不会把请求体对象引用泄漏给引擎；空对象 `{}` 视为提供了空输入表。
 * 键名与值都不在此处 trim/校验业务规则（例如定义的 input pattern 由引擎校验）。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @param key 参数名。
 * @returns 新的字符串映射，或未提供时的 `undefined`。
 * @throws {WorkflowError} `request/invalid`，对象本身非普通对象或某个值不是字符串。
 */
function readOptionalStringMap(params: RpcParams, key: string): Record<string, string> | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    throw new WorkflowError('request/invalid', `${key} must be an object of strings`);
  }
  const result: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      throw new WorkflowError('request/invalid', `${key}.${name} must be a string`);
    }
    result[name] = item;
  }
  return result;
}

/**
 * 从 RPC 参数构造 `TrustDefinitionParams`。
 *
 * 字段：
 * - `workspaceId`（必填字符串）、`definitionId`（必填字符串）、`commandId`（必填字符串，幂等键）；
 * - `expectedDefinitionHash`（可选字符串）：期望信任的准确定义哈希。传输层只负责原样传递；
 *   引擎在写入信任记录前要求它与当前计算出的哈希一致（缺失也会按不匹配处理）。
 * 必填项仅做类型检查，空串/非法 id 由引擎报对应业务错误。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 用于 `engine.trustDefinition` 的参数对象；未提供的可选字段不会出现在对象中。
 * @throws {WorkflowError} 参数缺失或类型不符时抛 `request/invalid`。
 */
function readTrustParams(params: RpcParams): TrustDefinitionParams {
  const workspaceId = readString(params, 'workspaceId');
  const definitionId = readString(params, 'definitionId');
  const commandId = readString(params, 'commandId');
  const expectedDefinitionHash = readOptionalString(params, 'expectedDefinitionHash');
  return {
    workspaceId,
    definitionId,
    commandId,
    ...(expectedDefinitionHash === undefined ? {} : { expectedDefinitionHash }),
  };
}

/**
 * 从 RPC 参数构造 `RevokeTrustParams`。
 *
 * 字段结构与 `readTrustParams` 相同：`workspaceId`、`definitionId`、`commandId` 必填字符串，
 * `expectedDefinitionHash` 可选字符串。语义差异由引擎决定：提供 `expectedDefinitionHash` 时只撤销
 * 该哈希对应的信任记录；省略时撤销该 workspace + definition 的全部信任记录（空串在引擎侧按未提供处理）。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 用于 `engine.revokeTrust` 的参数对象。
 * @throws {WorkflowError} 参数缺失或类型不符时抛 `request/invalid`。
 */
function readRevokeTrustParams(params: RpcParams): RevokeTrustParams {
  const workspaceId = readString(params, 'workspaceId');
  const definitionId = readString(params, 'definitionId');
  const commandId = readString(params, 'commandId');
  const expectedDefinitionHash = readOptionalString(params, 'expectedDefinitionHash');
  return {
    workspaceId,
    definitionId,
    commandId,
    ...(expectedDefinitionHash === undefined ? {} : { expectedDefinitionHash }),
  };
}

/**
 * 从 RPC 参数构造 `StartRunParams`。
 *
 * 字段：
 * - `workspaceId`、`definitionId`、`commandId`：必填字符串；`commandId` 由引擎持久化用于幂等重放/冲突检测；
 * - `expectedDefinitionHash`：可选字符串，引擎仅在提供（真值）时校验定义未变更；
 * - `inputs`：可选字符串映射（`readOptionalStringMap`），引擎按定义声明的输入规则校验并做模板替换。
 * 传输层不做 id 格式、信任状态或输入规则校验。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 用于 `engine.startRun` 的参数对象。
 * @throws {WorkflowError} 必填项缺失/类型不符或 `inputs` 形状不合法时抛 `request/invalid`。
 */
function readStartRunParams(params: RpcParams): StartRunParams {
  const workspaceId = readString(params, 'workspaceId');
  const definitionId = readString(params, 'definitionId');
  const commandId = readString(params, 'commandId');
  const expectedDefinitionHash = readOptionalString(params, 'expectedDefinitionHash');
  const inputs = readOptionalStringMap(params, 'inputs');
  return {
    workspaceId,
    definitionId,
    commandId,
    ...(expectedDefinitionHash === undefined ? {} : { expectedDefinitionHash }),
    ...(inputs === undefined ? {} : { inputs }),
  };
}

/**
 * 读取“针对 Run 的带修订号命令”公共参数，供 pause/resume/cancel/retry/gate 决定复用。
 *
 * 字段：
 * - `runId`、`commandId`：必填字符串；`commandId` 是非空、≤200 字符的幂等键（长度由引擎检查）；
 * - `expectedRevision`：必填整数，乐观并发控制；引擎要求它等于 Run 当前 `revision`，
 *   否则抛 `run/revision-conflict`；
 * - `workspaceId`：可选字符串；提供时引擎校验 Run 属于该 Workspace，否则抛 `workspace/mismatch`；
 *   省略时不做该检查。
 * 修订号过期属于正常并发失败，RPC 层按 `WorkflowError` 返回 HTTP 200 + `ok:false`，客户端应重新读取 Run。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 公共的 `RunRevisionParams`。
 * @throws {WorkflowError} 参数缺失或类型不符时抛 `request/invalid`。
 */
function readRunRevisionParams(params: RpcParams): RunRevisionParams {
  const runId = readString(params, 'runId');
  const commandId = readString(params, 'commandId');
  const expectedRevision = readInteger(params, 'expectedRevision');
  const workspaceId = readOptionalString(params, 'workspaceId');
  return {
    runId,
    commandId,
    expectedRevision,
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
}

/**
 * 从 RPC 参数构造 `RetryStageParams`（在 revision 参数基础上增加重试信息）。
 *
 * 字段：
 * - 公共的 `runId`/`commandId`/`expectedRevision`/`workspaceId`（见 `readRunRevisionParams`）；
 * - `reason`：必填字符串；引擎会 trim 并要求非空（`stage/reason-required`），作为重试上下文反馈给下一 Attempt；
 * - `targetAttempt`：可选整数；提供时引擎要求它等于当前阶段的最新 Attempt 序号，否则抛 `attempt/not-current`，
 *   用于避免对已被替代的 Attempt 执行重试。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 用于 `engine.retryStage` 的参数对象。
 * @throws {WorkflowError} 参数缺失或类型不符时抛 `request/invalid`。
 */
function readRetryStageParams(params: RpcParams): RetryStageParams {
  const base = readRunRevisionParams(params);
  const reason = readString(params, 'reason');
  const targetAttempt = readOptionalInteger(params, 'targetAttempt');
  return {
    ...base,
    reason,
    ...(targetAttempt === undefined ? {} : { targetAttempt }),
  };
}

/**
 * 从 RPC 参数构造 `DecideGateParams`，供 `gates.approve` 与 `gates.reject` 共用。
 *
 * 字段：
 * - 公共的 `runId`/`commandId`/`expectedRevision`/`workspaceId`（见 `readRunRevisionParams`）；
 * - `gateIndex`：可选整数；提供时引擎要求它等于当前人工门禁序号（`gate/not-current`）；
 * - `gateEvaluationId`：可选字符串；提供（真值）时要求与待决门禁评估匹配，防止对过期评估做决定；
 * - `feedback`：可选字符串；引擎 trim 后截断至 4000 字符，拒绝（reject）时必须非空（`gate/feedback-required`），
 *   批准时可省略。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 用于 `engine.approveGate` / `engine.rejectGate` 的参数对象。
 * @throws {WorkflowError} 参数缺失或类型不符时抛 `request/invalid`。
 */
function readDecideGateParams(params: RpcParams): DecideGateParams {
  const base = readRunRevisionParams(params);
  const gateIndex = readOptionalInteger(params, 'gateIndex');
  const gateEvaluationId = readOptionalString(params, 'gateEvaluationId');
  const feedback = readOptionalString(params, 'feedback');
  return {
    ...base,
    ...(gateIndex === undefined ? {} : { gateIndex }),
    ...(gateEvaluationId === undefined ? {} : { gateEvaluationId }),
    ...(feedback === undefined ? {} : { feedback }),
  };
}

/**
 * 从 RPC 参数构造 `OpenSessionParams`。
 *
 * `runId`、`stageId` 必填字符串；`sessionId` 可选字符串。引擎按以下规则定位阶段 Session：
 * 提供 `sessionId` 时必须属于该阶段的会话集合，否则报 `session/not-created`；
 * 省略时优先取最新 Attempt 的会话，再回退到阶段会话列表的最后一个，并要求适配器 `hasSession` 仍为真，
 * 否则报 `session/not-created` / `session/not-found`（空串在引擎侧按省略处理）。该 RPC 只读，不创建会话。
 *
 * @param params 已通过 `readParams` 的参数表。
 * @returns 用于 `engine.openSession` 的参数对象。
 * @throws {WorkflowError} 参数缺失或类型不符时抛 `request/invalid`。
 */
function readOpenSessionParams(params: RpcParams): OpenSessionParams {
  const runId = readString(params, 'runId');
  const stageId = readString(params, 'stageId');
  const sessionId = readOptionalString(params, 'sessionId');
  return {
    runId,
    stageId,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

/**
 * 创建 RPC fetch 处理器（挂载到 `POST /api/workflow/rpc`）。
 *
 * 处理顺序与各分支的状态码：
 * 1. 非 `POST` → HTTP 405 纯文本 `method not allowed`；
 * 2. `Content-Type` 媒体类型（取 `;` 之前、trim、小写）不等于 `application/json` → HTTP 415 纯文本；
 *    缺失 Content-Type 同样 415；
 * 3. 读取请求体失败 → HTTP 400 JSON 信封 `request/read-failed`；
 * 4. UTF-8 字节数超过 1 MiB → HTTP 413 JSON 信封 `request/too-large`（此时尚未 JSON.parse）；
 * 5. JSON 解析失败 → HTTP 400 JSON 信封 `request/invalid-json`；
 * 6. 顶层不是普通对象、`method` 不是字符串，或 `params` 既非 `undefined` 又非普通对象 → HTTP 400 JSON 信封
 *    `request/invalid`。额外字段被忽略；`params: null` 会被拒绝（不是“未提供”）；空 `method` 通过此步，
 *    随后按未知方法处理；
 * 7. `isReady()` 返回 false → HTTP 503 JSON 信封 `workflow/not-ready`（step 6 之后才检查，故坏请求优先 400）；
 * 8. 分派成功 → HTTP 200 JSON `{ ok: true, value }`（`value` 为引擎返回值的 JSON 序列化结果）；
 * 9. 分派抛错：`WorkflowError` → HTTP 200 JSON `{ ok: false, error: { code, message, details } }`；
 *    其他异常 → 记录 `workflow: RPC <method> failed: <stack>` 错误日志，HTTP 500 JSON，
 *    `errorJSON` 将其归一化为 `{ code: 'internal/error', message, details: {} }`（响应体不含堆栈）。
 *
 * 参数缺省：`params` 省略时以 `{}` 进入分派；各方法按自己的必填项报 `request/invalid`。
 * 所有响应均为 `Response`，正常情况下不向调用方 reject；仅 `isReady()` 回调、日志实现或 Response 构造等
 * 基础设施异常会抛出（这些异常不在本函数的 try/catch 覆盖范围内）。
 *
 * @param engine 提供 RPC 所需方法子集的引擎（`WorkflowRpcEngine`）。
 * @param options `logger` 与 `isReady` 探针；未提供时分别为 `console` 与恒真。
 * @returns 接收 Fetch `Request`、返回 `Response` 的异步处理器。
 */
export function createWorkflowRpcHandler(
  engine: WorkflowRpcEngine,
  { logger = console, isReady = () => true }: WorkflowRpcHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    // 传输层校验按成本从低到高排列：方法 → 媒体类型 → 读取体积 → JSON 解析 → 信封形状 → 就绪状态。
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') return new Response('content type must be application/json', { status: 415 });
    let text: string;
    try {
      text = await request.text();
    } catch (error) {
      // 读取失败使用 JSON 错误信封（405/415 是仅有的纯文本错误响应）；
      // 这里还没有 method 可用于日志前缀，且读取失败通常由客户端/连接导致，不写 error 日志。
      return Response.json(
        { ok: false, error: { code: 'request/read-failed', message: errorMessage(error), details: {} } },
        { status: 400 },
      );
    }
    // 上限按 UTF-8 字节数而不是 JS 字符串长度计算，避免多字节字符绕过体积限制。
    if (Buffer.byteLength(text, 'utf8') > MAX_RPC_BODY) {
      return Response.json(
        { ok: false, error: { code: 'request/too-large', message: 'Request body exceeds 1 MiB', details: {} } },
        { status: 413 },
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch (error) {
      // 非法 JSON 映射为 400 + request/invalid-json；错误消息原样取自 JSON.parse 抛出的错误并回显给客户端。
      return Response.json(
        { ok: false, error: { code: 'request/invalid-json', message: errorMessage(error), details: {} } },
        { status: 400 },
      );
    }
    // 信封形状：method 必须是字符串；params 可省略，若出现必须是普通对象（null 不视为省略）。
    // 额外顶层字段被忽略；这里不校验 method 是否属于已知方法列表（交给 dispatch 报 request/unknown-method）。
    if (!isPlainObject(body) || typeof body.method !== 'string' || (body.params !== undefined && !isPlainObject(body.params))) {
      return Response.json(
        { ok: false, error: { code: 'request/invalid', message: 'Expected { method, params }', details: {} } },
        { status: 400 },
      );
    }
    // 就绪检查放在请求形状校验之后：未就绪时格式正确的请求得到 503，格式错误的请求仍得到 400。
    // 未知方法也先得到 503（就绪后才由 dispatch 抛 request/unknown-method）。
    if (!isReady()) {
      return Response.json(
        { ok: false, error: { code: 'workflow/not-ready', message: 'Workflow engine is not ready', details: {} } },
        { status: 503 },
      );
    }
    const method = body.method;
    try {
      // 省略 params 时以空对象进入分派；params 的进一步形状校验由 readParams/read* 完成。
      const value = await dispatchWorkflowRpc(engine, method, body.params ?? {});
      return Response.json({ ok: true, value });
    } catch (error) {
      // 错误分类：WorkflowError 是业务/校验错误，HTTP 200 + ok:false 供前端按 code 处理；
      // 未预期异常记日志并返回 HTTP 500。无论哪种情况，都通过 errorJSON 归一化为同一信封形状。
      if (!(error instanceof WorkflowError)) {
        logger.error?.(`workflow: RPC ${method} failed: ${errorStack(error)}`);
      }
      const status = error instanceof WorkflowError ? 200 : 500;
      return Response.json({ ok: false, error: errorJSON(error) }, { status });
    }
  };
}

/**
 * 将 RPC 方法名分派到引擎方法，并把原始参数收敛为对应的参数对象。
 *
 * 约定：
 * - 先执行 `readParams(rawParams)`，因此 `params` 非普通对象时优先抛 `request/invalid`，
 *   即使 `method` 未知也会先报参数错误；
 * - 每个分支只做参数读取与引擎调用，不在这里做业务校验；引擎抛出的 `WorkflowError` 原样向上传播；
 * - 未知方法抛 `WorkflowError('request/unknown-method', 'Unknown workflow method: <method>')`；
 * - 返回值是引擎结果本身（尚未包成 `{ ok, value }`），由 `createWorkflowRpcHandler` 统一包装并进行 JSON 序列化；
 * - 分支中的 `satisfies` 只是编译期形状核对，运行时会被 TypeScript 擦除，不执行任何验证、裁剪或转换。
 *
 * 方法映射与返回类型（下表的返回类型是 Promise resolve 后的结果）：
 * | RPC 方法 | 引擎方法 | 返回类型 |
 * | --- | --- | --- |
 * | `workspaces.list` | `listWorkspaces()` | `{ items: WorkspaceInfo[] }` |
 * | `definitions.list` | `listDefinitions(workspaceId)` | `DefinitionListResult` |
 * | `definitions.get` / `definitions.validate` | `getDefinition(workspaceId, definitionId)` | `DefinitionDetailResult` |
 * | `definitions.trust` | `trustDefinition(params)` | `DefinitionDetailResult` |
 * | `definitions.revokeTrust` | `revokeTrust(params)` | `DefinitionDetailResult` |
 * | `runs.start` | `startRun(params)` | `RunDetail` |
 * | `runs.list` | `listRuns(query)` | `RunListResult` |
 * | `runs.get` | `getRun(runId)` | `RunDetail` |
 * | `runs.pause` / `runs.resume` / `runs.cancel` | `pauseRun` / `resumeRun` / `cancelRun(revisionParams)` | `RunDetail` |
 * | `stages.retry` | `retryStage(params)` | `RunDetail` |
 * | `gates.approve` / `gates.reject` | `approveGate` / `rejectGate(decideParams)` | `RunDetail` |
 * | `sessions.open` | `openSession(params)` | `OpenSessionResult` |
 * | `audit.verify` | `verifyAudit(runId)` | `AuditVerification & { runId, auditSeq, revision }` |
 *
 * 本函数不做 try/catch，所有异常（参数、未知方法、引擎错误、引擎缺陷）都交给调用方分类处理。
 * 导出它是为了允许测试/内部代码绕过 HTTP 直接复用同一份分派逻辑。
 *
 * @param engine 引擎（至少实现 `WorkflowRpcEngine` 的 16 个方法）。
 * @param method RPC 方法名（已确认是字符串）。
 * @param rawParams 原始 `params`（省略时为 `{}`）；必须是普通对象。
 * @returns 引擎方法的结果（同步值或 Promise 结果经 async 展平）。
 * @throws {WorkflowError} 参数形状不合法（`request/invalid`）或方法未知（`request/unknown-method`）。
 * @throws {unknown} 引擎抛出的其他错误原样向上传播。
 */
export async function dispatchWorkflowRpc(
  engine: WorkflowRpcEngine,
  method: string,
  rawParams: unknown,
): Promise<unknown> {
  const params = readParams(rawParams);
  switch (method) {
    case 'workspaces.list':
      // 列出当前 DSH 可见的 Workspace；引擎返回数组，这里 await 后包装为 { items }。
      // satisfies 只做编译期形状检查（运行时擦除），不会验证底层数据。
      return { items: await engine.listWorkspaces() } satisfies { items: WorkspaceInfo[] };
    case 'definitions.list': {
      // workspaceId 必填字符串；listDefinitions 返回 Promise<DefinitionListResult>（workspace + items）。
      // async 函数会原样展平返回的 Promise，这里不需要显式 await。
      const workspaceId = readString(params, 'workspaceId');
      return engine.listDefinitions(workspaceId) satisfies Promise<DefinitionListResult>;
    }
    case 'definitions.get':
    case 'definitions.validate': {
      // 两个 RPC 方法名是同一只读操作：都调用 getDefinition，返回定义详情
      // （含 ok/errors、哈希与 trust 状态）；validate 别名不会额外写状态或审计。
      const workspaceId = readString(params, 'workspaceId');
      const definitionId = readString(params, 'definitionId');
      return engine.getDefinition(workspaceId, definitionId) satisfies Promise<DefinitionDetailResult>;
    }
    case 'definitions.trust':
      // readTrustParams 收敛必填标识、commandId 幂等键与可选 expectedDefinitionHash；
      // trustDefinition 返回 Promise<DefinitionDetailResult>（写入信任后的最新详情）。
      return engine.trustDefinition(readTrustParams(params)) satisfies Promise<DefinitionDetailResult>;
    case 'definitions.revokeTrust':
      // 参数形状与 trust 相同；revokeTrust 返回 Promise<DefinitionDetailResult>。
      return engine.revokeTrust(readRevokeTrustParams(params)) satisfies Promise<DefinitionDetailResult>;
    case 'runs.start':
      // readStartRunParams 收集标识、commandId、可选 expectedDefinitionHash 与 inputs；
      // startRun 返回新 Run 的 Promise<RunDetail>（定义信任、工作区空闲检查等由引擎完成）。
      return engine.startRun(readStartRunParams(params)) satisfies Promise<RunDetail>;
    case 'runs.list': {
      // workspaceId 可省略；省略时查询全部工作区的 Run，提供时只返回该工作区的 Run。
      // listRuns 是同步方法（读取内存状态并排序），返回 RunListResult。
      const workspaceId = readOptionalString(params, 'workspaceId');
      const query: RunListQuery = workspaceId === undefined ? {} : { workspaceId };
      return engine.listRuns(query) satisfies RunListResult;
    }
    case 'runs.get':
      // 同步读取 Run 详情（run 视图、审计链、可执行动作）；未知 runId 由引擎抛 run/not-found。
      return engine.getRun(readString(params, 'runId')) satisfies RunDetail;
    case 'runs.pause':
      // pause/resume/cancel 共用 revision 参数（runId、commandId、expectedRevision、可选 workspaceId）；
      // 三者均返回 Promise<RunDetail>，状态机与修订号校验由引擎完成。
      return engine.pauseRun(readRunRevisionParams(params)) satisfies Promise<RunDetail>;
    case 'runs.resume':
      return engine.resumeRun(readRunRevisionParams(params)) satisfies Promise<RunDetail>;
    case 'runs.cancel':
      return engine.cancelRun(readRunRevisionParams(params)) satisfies Promise<RunDetail>;
    case 'stages.retry':
      // readRetryStageParams 在 revision 参数上增加必填 reason 与可选 targetAttempt，返回 Promise<RunDetail>。
      return engine.retryStage(readRetryStageParams(params)) satisfies Promise<RunDetail>;
    case 'gates.approve':
      // readDecideGateParams 在 revision 参数上增加可选 gateIndex/gateEvaluationId/feedback；
      // approveGate 与 rejectGate 均返回 Promise<RunDetail>，人工门禁校验与反馈规则由引擎执行。
      return engine.approveGate(readDecideGateParams(params)) satisfies Promise<RunDetail>;
    case 'gates.reject':
      return engine.rejectGate(readDecideGateParams(params)) satisfies Promise<RunDetail>;
    case 'sessions.open':
      // readOpenSessionParams 要求 runId、stageId，可选 sessionId；
      // openSession 只读定位并检查阶段 Session 是否存在，返回 Promise<OpenSessionResult>。
      return engine.openSession(readOpenSessionParams(params)) satisfies Promise<OpenSessionResult>;
    case 'audit.verify':
      // 同步校验指定 Run 的审计哈希链，返回 { runId, ...校验结果, auditSeq, revision }；
      // 该分支没有 satisfies 标注，返回值在传输层仍按 unknown 原样序列化。
      return engine.verifyAudit(readString(params, 'runId'));
    default:
      // 未知方法：抛出 WorkflowError，最终由 handler 转为 HTTP 200 + ok:false（code=request/unknown-method）。
      throw new WorkflowError('request/unknown-method', `Unknown workflow method: ${method}`);
  }
}

/** SSE 连接的最小状态：只保存流控制器；客户端身份就是对象引用（Set 成员）。 */
interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
}

/**
 * 工作流 SSE 事件中心（由 `plugin.ts` 在每次 `apply` 时创建并绑定到 `/api/workflow/events`）。
 *
 * 语义：
 * - 事件只是“数据已变化”的提示（`changed`），不带增量或版本号；浏览器收到后重新拉取 RPC 数据。
 * - 不提供事件回放/缓冲/序号；`broadcast` 时只发给当前已连接且仍可写的客户端。
 * - 连接断开（`request.signal` abort 或 ReadableStream cancel）与发送失败会自动从集合移除并停止心跳。
 * - 所有方法均为同步；`broadcast` 不等待慢客户端，也不处理背压。
 */
export interface WorkflowEventHub {
  /** 向所有在线客户端发送一帧 `changed` 提示；已关闭时为空操作，不抛错。 */
  broadcast(): void;
  /** 为一个 GET 请求建立 SSE 响应（200 + 初始 `connected` 帧 + 15s 心跳 + 断开清理）。 */
  subscribe(request: Request): Response;
  /** 关闭当前所有 SSE 客户端并停止广播；幂等，可重复调用。 */
  close(): void;
  /** 当前已登记的客户端数量（诊断/测试用，不代表就绪状态）。 */
  clientCount(): number;
}

/**
 * 创建独立的事件中心实例。
 *
 * 闭包持有 `clients`（当前连接集合）、共享的 UTF-8 编码器与 `closed` 标志；不同实例互不影响，
 * 便于插件重载与单元测试。实例本身不持有定时器：心跳定时器归每个订阅连接所有，并在清理时停止。
 *
 * @returns 实现了 `WorkflowEventHub` 的事件中心。
 */
export function createWorkflowEventHub(): WorkflowEventHub {
  const clients = new Set<SseClient>();
  const encoder = new TextEncoder();
  // closed 只影响 broadcast 与 close 的幂等行为；subscribe 不检查 closed（见下方 close 注释）。
  let closed = false;

  /**
   * 向所有在线客户端广播一帧 `data: {"type":"changed"}\n\n`。
   * 帧只编码一次并复用于所有客户端（`enqueue` 不会修改字节数组）；已关闭时直接返回。
   * 单个客户端 `enqueue` 抛错（流已关闭/取消/出错）时静默从集合移除，不重试、不记录日志。
   */
  function broadcast(): void {
    if (closed) return;
    const frame = encoder.encode(`data: ${JSON.stringify({ type: 'changed' })}\n\n`);
    for (const client of clients) {
      try {
        client.controller.enqueue(frame);
      } catch {
        // 控制器已不可写（客户端断开或流已关闭/出错）：移除该客户端，避免后续每次广播都失败。
        clients.delete(client);
      }
    }
  }

  /**
   * 为请求建立 SSE 流并返回 200 响应。
   *
   * 连接生命周期：
   * - 流启动时立即登记客户端并发送 `data: {"type":"connected"}\n\n` 初始帧；
   * - 每 15 秒发送注释行 `: heartbeat <timestamp>\n\n`（SSE 心跳，不会触发客户端 message 事件）；
   *   `heartbeat.unref?.()` 在 Node 下解除对事件循环的引用，避免空闲心跳单独阻止进程退出；
   * - `request.signal` abort（客户端断开/请求取消）时执行清理并尝试 `controller.close()`；
   * - 消费者调用 `ReadableStream.cancel()` 时同样清理；
   * - 心跳 `enqueue` 抛错时清理（视为连接已失效）。
   * 清理逻辑幂等：移除客户端、清除心跳并置空，abort 与 cancel 可能竞态先后触发，重复调用无副作用。
   *
   * 未就绪的 503 判断不在本方法内，而由 `plugin.ts` 的 SSE 路由处理器在调用 `subscribe` 之前完成。
   * 本方法不检查 `closed`：`close()` 之后新建的订阅仍会收到 connected 与心跳，但不会再收到 broadcast（见 `close`）。
   *
   * @param request 传入的 Fetch 请求，只使用其 `signal` 监听断开/取消。
   * @returns 200 响应，`content-type: text/event-stream; charset=utf-8`，禁用缓存/转换/代理缓冲。
   */
  function subscribe(request: Request): Response {
    let heartbeat: NodeJS.Timeout | null = null;
    let client: SseClient | undefined;
    // 清理闭包：client 仅在流 start 后赋值；重复调用时若已清理则为空操作。
    const cleanup = (): void => {
      if (!client) return;
      clients.delete(client);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        client = { controller };
        clients.add(client);
        try {
          // 初始帧：告诉客户端连接已建立；若客户端在流打开前已消失，忽略异常，后续由 abort/cancel/心跳失败清理。
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'connected' })}\n\n`));
        } catch { /* client vanished before opening */ }
        // 每 15 秒发送一行 SSE 注释作为心跳；发送失败即清理该客户端。unref 避免定时器单独撑住事件循环。
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: heartbeat ${Date.now()}\n\n`));
          } catch {
            cleanup();
          }
        }, 15000);
        heartbeat.unref?.();
        request.signal.addEventListener('abort', () => {
          // 客户端断开/请求取消：先移出集合、停心跳，再关闭流；controller 可能已关闭，忽略异常。
          cleanup();
          try { controller.close(); } catch { /* already closed */ }
        }, { once: true });
      },
      cancel() {
        // 流消费者取消（例如响应被取消）：只清理登记与心跳；流已处于取消态，无需再 close。
        cleanup();
      },
    });
    return new Response(stream, {
      status: 200,
      // SSE 需要的响应头：显式 UTF-8、禁用缓存与内容转换、关闭反向代理缓冲以保证事件实时送达。
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  }

  /**
   * 关闭事件中心：置 closed、关闭所有当前客户端的流并清空集合。
   *
   * 幂等：重复调用时集合已空，仅再次设置 closed；`controller.close()` 的异常（连接已断开）被忽略。
   * close 之后 `broadcast` 为空操作，`clientCount()` 为 0。注意 `subscribe` 未检查 closed：
   * close 之后新建的连接仍会收到 connected 与心跳，但收不到 changed；正常卸载流程中路由会注销且已有连接
   * 随 abort 清理。若需要“关闭后拒绝新订阅”，需要在 subscribe 中增加 closed 检查。
   */
  function close(): void {
    closed = true;
    for (const client of clients) {
      try { client.controller.close(); } catch { /* already closed */ }
    }
    clients.clear();
  }

  // 通过闭包暴露方法；clientCount 反映当前 Set 大小（包括刚登记但初始帧发送失败的连接，后者会在下次清理时移除）。
  return { broadcast, subscribe, close, clientCount: () => clients.size };
}
