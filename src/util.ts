/**
 * 无业务依赖的通用工具：确定性序列化/哈希、ID 与时间、深拷贝、输入判定、文本截断脱敏以及 unknown 错误收敛。
 * 这些函数被定义校验、审计链、引擎与存储共同使用，语义一旦改变会同时影响 `definitionHash`、审计哈希与持久化格式
 * （例如 `canonicalJson` 的键排序或 `digest` 的前缀变化会让既有哈希全部失效），修改需谨慎并保持向后兼容。
 * 函数默认不吞异常（除显式兜底逻辑）；对 unknown 的字符串化/属性读取以“不因日志再次抛错”为目标，但不防护恶意 getter。
 */
import { createHash, randomBytes } from 'node:crypto';

/**
 * 生成确定性的 JSON 字符串：对象键按 UTF-16 码元升序排序，数组保持原顺序，无多余空白；用于对定义、信任键与审计条目做稳定哈希。
 * 语义：
 * - `null`、字符串、数字、布尔值按 `JSON.stringify` 规则输出（`NaN`/`Infinity` → `null`，`-0` → `0`）；BigInt 会抛 TypeError；
 * - 数组递归输出 `[a,b]`；对象递归按键排序输出 `{"k":v,...}`（不调用 `toJSON`，Date 等无自有可枚举键的对象会变成 `{}`）；
 * - 仅保证对 JSON 安全值（`JsonValue`：string/number/boolean/null/数组/纯对象）符合 JSON 语义。`undefined`、函数、Symbol
 *   不属于该值域：对象中值为 `undefined` 的键会输出为 `"key":undefined`（不是合法 JSON，也不会像 `JSON.stringify` 那样被省略），
 *   数组中的 `undefined` 会被 `join` 成空位，顶层 `undefined` 实际返回 `undefined`（与声明的 string 返回类型不符）；
 *   调用方应先保证输入可 JSON 序列化（校验后的定义/审计 payload 即满足）。
 * @param value 待规范化的值（应为 JSON 安全值）
 * @returns 无空白、键有序的 JSON 文本；对非 JSON 安全值行为如上所述
 * @remarks 仅用于 JSON 安全值的稳定哈希；若输入可能含 `undefined`、函数或 Symbol，应先归一化，或改用 `JSON.stringify` 语义。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}

/**
 * 计算 SHA-256 的小写十六进制摘要（64 字符，无前缀）。
 * 字符串按 UTF-8 编码；`Uint8Array`/Buffer 按原始字节处理。需要带算法前缀的统一形式请用 `digest`。
 * @param value 字符串（UTF-8）或字节数组
 * @returns 64 位小写十六进制摘要
 */
export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * 计算带算法前缀的内容摘要：`sha256:` + 64 位小写十六进制。
 * 全项目哈希统一使用该格式（definitionHash、sourceHash、roleHashes、文件 evidence.sha256、promptDigest、trust key、audit entryHash 等）；
 * 不要把裸十六进制与该格式混用，否则哈希比较/展示会不一致。
 * @param value 字符串（UTF-8）或字节数组
 * @returns `sha256:<64 hex>`
 */
export function digest(value: string | Uint8Array): string {
  return `sha256:${sha256(value)}`;
}

/**
 * 生成带前缀的随机 ID：`<prefix>_<24 位小写十六进制>`（12 字节 `randomBytes`）。
 * 不是 UUID，也不可排序；碰撞概率可忽略但不做全局唯一性登记。约定前缀：`wf`（Run）、`ses_wf`（阶段会话）、`att`（Attempt）、`req`（请求幂等键）。
 * 这些 ID 会写入持久化状态、会话日志与产物路径，因此只使用 `[a-z0-9_]` 安全字符。
 * @param prefix 前缀（不校验字符，调用方传入约定前缀）
 * @returns 新的随机 ID
 */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/**
 * 用注入时钟生成 ISO 8601 UTC 时间字符串（`Date#toISOString`，毫秒精度，形如 `2026-01-02T03:04:05.678Z`）。
 * 所有持久化的 `*At`、`time`、`retryAt`、`at` 字段都由此产生，测试可用假时钟得到确定时间；超时/退避用 `Date.parse` 读回。
 * @param clock 仅依赖 `now(): number`（Unix 毫秒）的时钟
 * @returns ISO UTC 时间字符串
 */
export function nowIso(clock: { now(): number }): string {
  return new Date(clock.now()).toISOString();
}

/**
 * 使用 `structuredClone` 做深拷贝，用于状态快照、视图返回、命令结果存储与重试上下文隔离。
 * 支持 JSON 安全值及 Date/Map/Set/ArrayBuffer 等结构化可克隆类型；函数、Symbol、DOM 节点、WeakMap 与类原型方法不会保留，
 * 不可克隆值会抛 `DataCloneError`。对纯 JSON 数据，结果等价于 JSON 往返，但会保留 `undefined`/`NaN` 且不调用 `toJSON`。
 * 调用方应只传入可结构化克隆的值。
 * @param value 待克隆的值
 * @returns 与输入结构相同、引用完全独立的新值
 */
export function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * 判断值是否为“普通对象”：非 null、非数组，且原型严格为 `Object.prototype` 或 `null`（`Object.create(null)`）。
 * 用于校验来自 YAML、RPC JSON、存储文件的对象，排除数组、Map/Set、Date、类实例与跨 realm（vm）对象；
 * 对 Proxy 的 `getPrototypeOf` 陷阱未做防护。
 * @param value 待判断的未知值
 * @returns 是普通对象时返回 true，并将类型收窄为 `Record<string, unknown>`
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * 把任意值转成字符串并限制长度。
 * - `null`/`undefined` → 空字符串；其它值用 `String(value)`；
 * - 长度不超过 `max` 时原样返回；
 * - 超长时保留开头 `max - 24` 个字符（至少 0 个），末尾追加固定提示 `\n…[truncated]`（13 个 UTF-16 码元），让读者知道尾部被截断。
 * 长度按 UTF-16 码元计（`String.length`），不是字节数，可能切在代理对中间；`max >= 13` 时结果长度不超过 max，
 * `max < 13` 时提示本身会超过 max（不保证硬上限）。它保留的是**头部**、丢弃尾部，不适合需要保留尾部错误信息的场景。
 * @param text 待截断文本（unknown，会转为字符串）
 * @param max 目标最大长度（UTF-16 码元）
 * @returns 截断后的字符串（超长时带截断提示）
 */
export function truncate(text: unknown, max: number): string {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 24))}\n…[truncated]`;
}

/**
 * 对命令输出/摘要文本做轻量脱敏（只处理有限的常见模式，不是通用 DLP）：
 * 1. `Bearer <token>`（大小写不敏感）→ `Bearer [REDACTED]`，保留 `Bearer` 原大小写；
 * 2. `token|password|passwd|secret|api_key|api-key|client_secret|authorization` 后跟可选空白与 `:` 或 `=`，再跟值
 *    → 保留键与分隔符，值替换为 `[REDACTED]`（值截止于空白或 `'`、`"`、`,`、`;`）。
 * 局限：仅匹配上述键名/格式；不处理 JSON 带引号键（如 `"password": "x"` 中键后紧跟引号不匹配）、Basic 认证、裸密钥、
 * 私钥文本、其它自定义头等；`api[_-]?key` 等变体覆盖有限。返回 `String(text ?? '')`，`null`/`undefined` 为空串。
 * 调用方应在截断前先调用本函数（当前 `GateRunner` 与 `safeAuditSummary` 均如此），但不能把脱敏结果当作“绝无敏感信息”的保证。
 * @param text 待脱敏文本（unknown）
 * @returns 脱敏后的字符串（长度不保证与输入相同）
 */
export function redactOutput(text: unknown): string {
  return String(text ?? '')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /((?:token|password|passwd|secret|api[_-]?key|client[_-]?secret|authorization)\s*[:=]\s*)[^\s'",;]+/gi,
      '$1[REDACTED]',
    );
}

/**
 * 从 unknown 提取可读错误消息：`Error` 取其 `message`，其它值 `String(error)`（普通对象可能得到 `[object Object]`）。
 * 不读取 `name`/`code`/`stack`，也不做脱敏或截断；写入持久化/日志前由调用方自行 `truncate`/`safeAuditSummary`。
 * @param error 任意抛出值
 * @returns 字符串消息
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 从 unknown 提取 `code`：仅当它是非 null 对象且自身/原型链上存在 `code` 属性时，读取并将其 `String()` 化；
 * 值为 `undefined`/`null` 或不存在时返回 undefined。它也会返回 `WorkflowError.code` 以及 Node 系统错误的 `ENOENT` 等；
 * 若 `code` 是对象/符号，`String()` 可能得到非预期文本（未做类型筛选），读取属性不捕获 getter 异常。
 * @param error 任意抛出值
 * @returns code 字符串；不存在或为 null/undefined 时为 undefined
 */
export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return code === undefined || code === null ? undefined : String(code);
  }
  return undefined;
}

/**
 * 提取错误名称：`Error` 实例返回其 `name`，其它值一律返回 `'Error'`。
 * 仅用于日志/诊断展示，不参与错误码判断。
 * @param error 任意抛出值
 * @returns 错误名称，未知值回退 `'Error'`
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * 提取诊断用堆栈：`Error` 实例返回 `stack ?? message`，非 Error 返回值经 `String` 化后的文本。
 * 结果可能包含本机路径或敏感上下文，只应写入 Host 日志（例如驱动失败、RPC 500 日志），不得放入 RPC 响应或审计 payload。
 * @param error 任意抛出值
 * @returns 堆栈或退化后的文本
 */
export function errorStack(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return String(error);
}
