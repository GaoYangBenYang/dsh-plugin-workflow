/**
 * 工作流稳定错误契约。
 *
 * - 预期内的业务失败统一抛出 `WorkflowError`：`code` 是稳定的机器可读标识（命名空间风格 `<domain>/<reason>`，
 *   例如 `definition/not-found`、`definition/hash-mismatch`、`input/invalid`、`run/revision-conflict`、`run/not-retryable`、
 *   `gate/not-waiting`、`gate/already-decided`、`stage/reason-required`、`command/invalid`、`request/invalid`、`store/write-failed`）。
 *   调用方/工作台/测试应依赖 `code` 做分支，`message` 仅作展示且措辞可能调整，`details` 提供结构化上下文（如 `revision`、`errors`）。
 * - `WorkflowError` 通过 `toJSON()`/`errorJSON()` 跨 RPC 与命令幂等表传递；`stack` 只进 Host 日志，不跨边界。
 * - 非 `WorkflowError`（程序缺陷、第三方库异常、Node 系统错误未被转换）一律被 `errorJSON` 包装成 `internal/error`，
 *   原始 code/details 会丢失，RPC 也按 HTTP 500 处理并记录堆栈。因此“可预期的拒绝”必须显式抛 `WorkflowError`/调用 `fail`，
 *   不要依赖普通 `Error` 的 message。
 * - 错误码没有集中枚举表：新增错误码前先搜索同类命名空间，保持 `<domain>/<reason>` 风格与既有拼写稳定；不要复用旧码表达新语义。
 */
import type { SerializedWorkflowError } from './types.js';

/**
 * 工作流业务错误：携带稳定 `code`、可读 `message` 与结构化 `details`。
 * - `name` 固定为 `WorkflowError`（便于日志识别）；
 * - `details` 默认 `{}`，应保持 JSON 可序列化（会进入 RPC 响应与 `StoreState.commands` 的失败记录），避免循环引用与密钥；
 * - 不覆盖 `stack`，由运行时生成；`toJSON` 不包含栈。
 * @remarks `code` 与 `details` 为 readonly；抛出后由 RPC/命令幂等表按 `SerializedWorkflowError` 传递，堆栈只进 Host 日志。
 */
export class WorkflowError extends Error {
  /** 稳定错误码，格式 `<domain>/<reason>`；客户端按它决定 UI 与重试策略。 */
  readonly code: string;
  /** 结构化错误上下文（如期望/实际哈希、当前 revision、校验问题数组）；必须可 JSON 序列化。 */
  readonly details: Record<string, unknown>;

  /**
   * @param code 稳定错误码（不要用 message 代替）
   * @param message 面向人的说明（现有实现多为英文短句）
   * @param details 附加结构化上下文，默认空对象
   */
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    this.details = details;
  }

  /**
   * 序列化为跨边界错误信封（用于 RPC 响应与命令幂等记录）。
   * @returns 仅含 `code`、`message`、`details` 的对象；不包含 `name`/`stack`。
   */
  toJSON(): SerializedWorkflowError {
    return { code: this.code, message: this.message, details: this.details };
  }
}

/**
 * 将任意未知错误归一化为 `SerializedWorkflowError`。
 * - `WorkflowError`：原样走 `toJSON()`，保留 code/details；
 * - 其它 `Error`：`code: 'internal/error'`、message 为原异常消息、details 为 `{}`；原始 `name`/`code`/`stack` 丢失；
 * - 非 `Error` 值：同样 `internal/error`，message 为 `String(error)`（如字符串、对象字面量）。
 * 该函数不主动抛异常、不记录日志（对带有异常 `toString` 的恶意对象做 `String()` 时仍可能抛出）。RPC 层据此仅对 `WorkflowError` 返回 HTTP 200 + `{ok:false,error}`，
 * 对其它错误返回 HTTP 500 并额外记录堆栈。
 * @param error 捕获到的未知错误
 * @returns 稳定的错误信封
 */
export function errorJSON(error: unknown): SerializedWorkflowError {
  if (error instanceof WorkflowError) return error.toJSON();
  return {
    code: 'internal/error',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  };
}

/**
 * 抛出 `WorkflowError` 的 never 辅助，用于控制流中“拒绝并终止”的分支；
 * 返回类型为 `never`，便于 TypeScript 在调用后收窄后续代码。
 * @param code 稳定错误码
 * @param message 面向人的错误说明
 * @param details 结构化上下文，默认 `{}`
 * @returns 永不返回；调用点之后代码不可达
 * @throws {WorkflowError} 总是抛出 `WorkflowError`
 */
export function fail(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new WorkflowError(code, message, details);
}
