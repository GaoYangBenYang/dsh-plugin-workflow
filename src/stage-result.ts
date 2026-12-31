/**
 * 规范 Stage Result v1 的契约校验与文件级验证。
 *
 * Stage Result 是执行阶段写入工作区的交接声明（规范路径由 engine 的
 * `canonicalResultPath` 生成：`.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json`）。
 * 它是声明而非成功证明：Host 的 gate 才决定阶段是否通过。本模块定义其严格 schema，
 * 并实现“路径边界 → 磁盘文件 → JSON → 结构 → artifacts 边界复检”的校验链。
 *
 * v1 字段（未知顶层字段一律拒绝）：
 * - 必填：schemaVersion（必须为数字 1）、status（success | partial | blocked）、
 *   summary（非空字符串，最多 16,000 个 UTF-16 码元）、artifacts（字符串数组）、
 *   openIssues（字符串数组）；
 * - 可选：commits（7–64 位小写十六进制字符串数组）、requestedReview（字符串数组）。
 * - artifacts / commits / openIssues / requestedReview 四个数组最多 256 项；每项必须是
 *   非空字符串且长度不超过 4,000 个 UTF-16 码元。
 * - artifacts 每项还必须是工作区相对 POSIX 路径：调用
 *   `normalizeRelativePath(item, { allowDot: false })`，即拒绝根路径 `.`、绝对路径、
 *   反斜杠、盘符前缀、NUL、`..` 以及通配符 `*`（`allowGlob` 默认 false）。结构校验只做
 *   词法检查，不回写规范化后的路径。
 * - commits 每项必须匹配 `/^[0-9a-f]{7,64}$/`（小写十六进制，7–64 位）。
 *
 * 文件级校验（validateStageResultFile）：
 * - 默认最大 1 MiB；gate-runner 以 `{ maxBytes: 1024 * 1024 }` 调用；
 * - 目标路径经 `resolveInsideWorkspace` 检查词法与符号链接边界；文件必须存在且可读；
 * - 读取后按实际字节数检查大小，再按 UTF-8 JSON 解析，再执行结构校验；
 * - 最后逐个把 artifacts 路径再次交给 `resolveInsideWorkspace`，确认声明路径在解析时刻
 *   仍不逃逸（包括已存在前缀的符号链接检查）；
 * - 重要：本模块不检查 artifacts 指向的文件是否存在、是否为常规文件或大小是否超限；
 *   这些只是交接声明。规范 Stage Result 文件通过后，Host 也不会在此处逐个 stat artifact。
 *   普通 artifact gate 的存在性/常规文件检查在 gate-runner 中完成，且与这里无关；
 * - Stage Result 文件本身也没有显式的 `isFile` 检查：目录等会在 `readFile` 阶段失败并
 *   归为 `artifact/unreadable`。大小上限在完整读取之后才判断，因此不是读取前的内存保护。
 * - 失败时返回结构化 `ValidationIssue[]`，不抛校验异常；成功时返回从本次实际读取字节
 *   计算的 `sha256`、字节数 `bytes`、规范化相对路径 `path` 与 `workspaceRoot`，作为该次
 *   快照的证据。
 *
 * 与 gate-runner 的衔接：engine 只有在渲染后的 artifact gate 路径等于该 attempt 的规范
 * 结果路径时才传 `canonicalResult: true`。gate-runner 调用 `validateStageResultFile`：
 * 失败时把首个错误写入 `GateEvidence.error` 并保留完整 `errors`；成功后再按需用 gate 上
 * 声明的 `jsonSchema` 调用 `validateJsonSchema`。最终证据包含 `path`、`bytes`、`sha256`
 * 与 `stageResult`；engine 用 `stageResult` 构造下游阶段的“上游交接”文本，并把声明的
 * artifacts 并入阶段产物列表。
 *
 * 安全假设：Stage Result 来自工作区，属于不可信输入；JSON 必须是标准格式（无注释、无尾
 * 逗号）。UTF-8 BOM 不会被剥离，会按非法 JSON 拒绝。文件在校验后仍可能被改写，因此
 * `sha256` 只是读取时刻的字节快照，不是对后续内容的保证。
 */
import { readFile } from 'node:fs/promises';
import { normalizeRelativePath, resolveInsideWorkspace, validateJsonSchema, type JsonSchemaValidation } from './files.js';
import type { JsonObject, StageResultV1, ValidationIssue } from './types.js';
import { errorMessage, isPlainObject, sha256 } from './util.js';

// 顶层字段白名单。必须与 types.ts 的 StageResultV1 以及 engine 提示词中的完成契约保持同步；
// 任何未列出的顶层字段都会触发 schema/unknown-field。
const KEYS = new Set(['schemaVersion', 'status', 'summary', 'artifacts', 'commits', 'openIssues', 'requestedReview']);
// 必填字段：commits 与 requestedReview 可选；其余五个字段缺失都会报 schema/missing-field。
const REQUIRED = ['schemaVersion', 'status', 'summary', 'artifacts', 'openIssues'];

/**
 * 结构校验（`validateStageResultShape`）的结果。
 *
 * 成功分支携带原始值断言后的 `StageResultV1`；失败分支只携带错误列表，不返回部分对象。
 * 成功值已拒绝未知顶层字段，但不会克隆或规范化入参（例如 artifacts 中的 `a//b` 保持原样）。
 */
export type StageResultShapeResult =
  | { ok: true; value: StageResultV1 }
  | { ok: false; errors: ValidationIssue[] };

/**
 * 文件级校验（`validateStageResultFile`）的结果。
 *
 * 成功分支：
 * - `value`：通过结构校验的解析对象；
 * - `bytes` / `sha256`：本次实际读取的 Stage Result 文件字节数与 `sha256:<hex>` 哈希，
 *   用于绑定证据快照（与文件后续内容无关）；
 * - `workspaceRoot`：解析后的工作区根（realpath）；
 * - `path`：解析后的工作区相对 POSIX 路径（不是绝对路径）。
 * 失败分支只含 `ValidationIssue[]`，不返回部分结果。
 */
export type StageResultFileResult =
  | { ok: true; value: StageResultV1; bytes: number; sha256: string; workspaceRoot: string; path: string }
  | { ok: false; errors: ValidationIssue[] };

/**
 * 校验一个已解析 JSON 值是否符合规范 Stage Result v1 的结构约束（纯内存，不访问文件系统）。
 *
 * 校验顺序：先要求是普通对象（否则立即返回单条错误），再依次检查未知字段、必填字段、
 * schemaVersion、status、summary 以及四个数组字段（artifacts / commits / openIssues /
 * requestedReview）；数组项内再检查长度、类型以及 artifacts 路径 / commits 格式。所有结构
 * 错误收集到 `errors` 后一次性返回；没有错误时返回 `{ ok: true, value }`，`value` 就是
 * 入参对象本身（不克隆、不重写路径）。
 *
 * @param value - 已由 `JSON.parse` 得到的任意值。
 * @param _workspaceRoot - 当前未使用：本函数只做词法路径校验，不访问文件系统；保留该可选
 *   参数以兼容调用方签名（`validateStageResultFile` 会传入工作区根）。
 * @returns 结构校验结果；失败时只含 `errors`。
 * @remarks
 * - 结构错误全部通过返回值表达，不抛异常；
 * - `status` 用 `String(value.status)` 与三个字面量比对，不是严格的 `typeof === 'string'`
 *   校验（详见对应行内注释）；
 * - `summary` 只检查非空与长度，不 trim；长度单位为 UTF-16 码元（JS 字符串 `.length`）；
 * - 数组超长（>256）仍会继续逐项检查；单个非法项不会阻止后续项检查；
 * - 字段存在性用 `in` 判断，缺失与显式非法值使用不同错误码/路径。
 */
export function validateStageResultShape(value: unknown, _workspaceRoot?: string): StageResultShapeResult {
  const errors: ValidationIssue[] = [];
  // 内部错误收集器：统一 code/path/message 结构，所有失败在函数末尾整体返回。
  const error = (code: string, at: string, message: string): void => {
    errors.push({ code, path: at, message });
  };
  // 非对象直接短路；后续字段检查都假设 value 是普通对象。
  if (!isPlainObject(value)) {
    error('schema/type-mismatch', '/', 'Stage Result must be a JSON object');
    return { ok: false, errors };
  }
  // 严格拒绝未知字段：防止拼写错误或未声明的扩展混入契约。
  for (const key of Object.keys(value)) {
    if (!KEYS.has(key)) error('schema/unknown-field', `/${key}`, `Unknown field: ${key}`);
  }
  // 必填字段只检查存在性；类型与长度在下面按字段校验。
  for (const key of REQUIRED) {
    if (!(key in value)) error('schema/missing-field', `/${key}`, `Missing required field: ${key}`);
  }
  // schemaVersion 必须严格等于数字 1（字符串 "1"、2 等都不接受）。
  if ('schemaVersion' in value && value.schemaVersion !== 1) {
    error('schema/type-mismatch', '/schemaVersion', 'schemaVersion must be 1');
  }
  // 注意：这里经 String() 强制转换后再与白名单比对，并非严格的字符串类型校验；
  // 例如 JSON 数组 ['success'] 经 String() 也会变成 'success' 并通过。
  if ('status' in value && !['success', 'partial', 'blocked'].includes(String(value.status))) {
    error('schema/type-mismatch', '/status', 'status must be success, partial, or blocked');
  }
  // summary 必须是字符串：空串报类型错误（而非 missing），超过 16,000 码元报 too-long；不 trim。
  if ('summary' in value) {
    if (typeof value.summary !== 'string' || value.summary.length === 0) {
      error('schema/type-mismatch', '/summary', 'summary must be a non-empty string');
    } else if (value.summary.length > 16000) {
      error('schema/too-long', '/summary', 'summary must be at most 16,000 characters');
    }
  }
  // 四个数组字段共享条目规则；commits/requestedReview 可缺省，required 字段缺失已在上面报错。
  const arrays = ['artifacts', 'commits', 'openIssues', 'requestedReview'];
  for (const key of arrays) {
    if (!(key in value)) continue;
    const list = value[key];
    if (!Array.isArray(list)) {
      error('schema/type-mismatch', `/${key}`, `${key} must be an array`);
      continue;
    }
    // 超长仍继续逐项检查，以便一次收集更多问题。
    if (list.length > 256) {
      error('schema/too-long', `/${key}`, `${key} must have at most 256 entries`);
    }
    for (let index = 0; index < list.length; index += 1) {
      const item: unknown = list[index];
      const pointer = `/${key}/${index}`;
      // 每项必须是非空字符串且不超过 4,000 个 UTF-16 码元；不合法项跳过其专属格式检查。
      if (typeof item !== 'string' || item.length === 0 || item.length > 4000) {
        error('schema/type-mismatch', pointer, 'Entries must be non-empty strings of at most 4,000 characters');
        continue;
      }
      if (key === 'artifacts') {
        // artifacts 只做工作区相对 POSIX 路径的词法校验：不访问文件系统，也不检查
        // 存在性、文件类型或大小（文件级校验中也只做边界复检）。
        try {
          normalizeRelativePath(item, { allowDot: false });
        } catch (cause) {
          error('path/outside-workspace', pointer, errorMessage(cause));
        }
      } else if (key === 'commits' && !/^[0-9a-f]{7,64}$/.test(item)) {
        // commits 接受 7–64 位小写十六进制（短 SHA 或完整哈希）；大写或其他字符拒绝。
        error('schema/type-mismatch', pointer, 'Commit entries must be 7–64 lowercase hexadecimal characters');
      }
    }
  }
  // 有任何结构错误即失败；成功时返回原始对象引用（不克隆、不重写 artifacts）。
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as StageResultV1 };
}

/**
 * 校验磁盘上的规范 Stage Result 文件：路径边界 → 存在性 → 读取 → 大小 → JSON → 结构 →
 * artifacts 路径二次边界检查。
 *
 * @param workspaceRoot - 工作区根（经 `resolveInsideWorkspace` 规范化）。
 * @param relativePath - Stage Result 文件的工作区相对路径（通常由 artifact gate 路径模板
 *   渲染得到）。
 * @param options - 读取上限，默认 `maxBytes = 1024 * 1024`（1 MiB）。
 * @returns 成功时返回解析对象与快照信息（`bytes`、`sha256`、`path`、`workspaceRoot`）；
 *   失败时返回结构化 `errors`，不抛校验异常。
 * @throws 对预期的路径、读取、JSON 解析、结构与边界失败均返回 `{ ok: false, errors }`，
 *   不会主动抛 `WorkflowError`；未捕获的运行时异常不属于该契约。
 * @remarks
 * - 失败映射：`resolveInsideWorkspace` 抛出的任何错误一律转为 `path/outside-workspace`
 *   （path 为 `/`），包括工作区不存在/不可读等被包装出的错误；目标不存在
 *   `artifact/missing`；读取失败 `artifact/unreadable`；超过 `maxBytes`
 *   `artifact/too-large`；JSON 语法错误 `artifact/invalid-json`；结构错误沿用 shape 的
 *   code/path；artifacts 越界 `path/outside-workspace` 且 path 为 `/artifacts/<index>`。
 * - 大小检查在完整 `readFile` 之后执行，没有预检 `stat`；错误消息固定写
 *   “Stage Result exceeds 1 MiB”，即使调用方传入不同的 `maxBytes`。
 * - 不显式检查 Stage Result 文件是否为常规文件；目录等会在 `readFile` 阶段失败并归为
 *   `artifact/unreadable`。
 * - 对 `artifacts` 仅重新执行 `resolveInsideWorkspace` 以确认路径在解析时仍位于工作区
 *   （含已存在前缀的符号链接检查）；不要求文件存在、是常规文件或大小受限，也不校验
 *   artifact 的 JSON Schema（那是 gate 可选 `jsonSchema` 的职责，由 gate-runner 执行）。
 * - 返回的 `sha256`/`bytes` 对应本次读取到的字节快照；`path` 是规范化相对路径，
 *   `workspaceRoot` 是 realpath。文件随后仍可能被改写，快照不代表之后内容不变。
 */
export async function validateStageResultFile(
  workspaceRoot: string,
  relativePath: string,
  { maxBytes = 1024 * 1024 }: { maxBytes?: number } = {},
): Promise<StageResultFileResult> {
  let resolved;
  try {
    // 1) 路径与符号链接边界；文件级解析失败统一归为 path/outside-workspace（路径 '/'）。
    resolved = await resolveInsideWorkspace(workspaceRoot, relativePath);
  } catch (error) {
    return { ok: false, errors: [{ code: 'path/outside-workspace', path: '/', message: errorMessage(error) }] };
  }
  // 2) 目标必须存在；缺失使用独立的 artifact/missing。
  if (!resolved.exists) {
    return { ok: false, errors: [{ code: 'artifact/missing', path: '/', message: 'Stage Result file does not exist' }] };
  }
  let bytes: Buffer;
  try {
    // 3) 读取整个文件；目录、权限等问题归为 artifact/unreadable（未做显式 isFile 检查）。
    bytes = await readFile(resolved.path);
  } catch (error) {
    return { ok: false, errors: [{ code: 'artifact/unreadable', path: '/', message: errorMessage(error) }] };
  }
  // 4) 大小上限在读取后判断（不是预检）；注意错误消息固定为 1 MiB，不随 maxBytes 变化。
  if (bytes.byteLength > maxBytes) {
    return { ok: false, errors: [{ code: 'artifact/too-large', path: '/', message: 'Stage Result exceeds 1 MiB' }] };
  }
  let value: unknown;
  try {
    // 5) 严格 JSON：不允许注释/尾逗号；UTF-8 BOM 也不会被剥离，会按非法 JSON 拒绝。
    value = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    return { ok: false, errors: [{ code: 'artifact/invalid-json', path: '/', message: errorMessage(error) }] };
  }
  // 6) 先做结构校验；结构失败直接返回 shape 的错误，不再检查 artifacts 边界。
  const shape = validateStageResultShape(value, workspaceRoot);
  if (!shape.ok) return { ok: false, errors: shape.errors };
  // 7) 仅重新确认声明的 artifact 路径仍在工作区内（含符号链接边界）；
  //    不检查存在性、文件类型或大小，也不重新规范化返回的字符串。
  for (let index = 0; index < shape.value.artifacts.length; index += 1) {
    const item = shape.value.artifacts[index];
    // JSON 数组不会产生 undefined；此判断是防御性编程，避免空槽把 undefined 传给路径解析。
    if (item === undefined) continue;
    try {
      await resolveInsideWorkspace(workspaceRoot, item);
    } catch (error) {
      // 任一 artifact 越界即失败，并报告首个失败项。
      return {
        ok: false,
        errors: [{ code: 'path/outside-workspace', path: `/artifacts/${index}`, message: errorMessage(error) }],
      };
    }
  }
  // 快照字段均来自本次读取/解析；path 是工作区相对路径，而非绝对路径。
  return {
    ok: true,
    value: shape.value,
    bytes: bytes.byteLength,
    sha256: `sha256:${sha256(bytes)}`,
    workspaceRoot: resolved.workspaceRoot,
    path: resolved.relative,
  };
}

/**
 * 对已经通过结构校验的 Stage Result 再应用调用方声明的 JSON Schema。
 *
 * @param result - 已通过 `validateStageResultShape` / `validateStageResultFile` 的 v1 结果。
 * @param schema - artifact gate 上声明的 `jsonSchema`。
 * @returns `JsonSchemaValidation`：与 `validateJsonSchema` 相同；schema 编译失败通过
 *   `schemaError` 返回，数据不匹配通过 `errors` 返回。
 * @remarks 这是对 `validateJsonSchema(result, schema)` 的薄封装，便于调用方语义化调用；
 *   它不执行结构校验、也不重新读取文件，调用方必须先完成 shape/file 校验。当前仓库内
 *   `gate-runner` 直接调用 `validateJsonSchema`，本函数未被内部引用（保留为导出 API）。
 *   schema 的 AJV 方言选择见 `files.ts` 的 `makeAjv`（`$schema` 含 2020-12 时用 AJV
 *   2020-12，否则用默认 AJV）。
 */
export function validateStageResultAgainstSchema(result: StageResultV1, schema: JsonObject): JsonSchemaValidation {
  return validateJsonSchema(result, schema);
}
