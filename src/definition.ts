/**
 * 工作流定义校验：从 YAML 文本/字节到规范化 `WorkflowDefinitionV1`（P0）的完整管线。
 *
 * 管线概览：
 * 1. 字节级门禁：string 按 UTF-8 编码（Buffer 原样使用），计算 `sourceHash` 并检查
 *    512 KiB 上限；随后做受限 YAML 解析（重复键拒绝、别名展开上限 100）。
 * 2. 严格 schema：顶层、input、stage、model、gate 各有字段白名单，未知字段一律报
 *    `schema/unknown-field`；类型/范围/格式错误累积为带 `code`/`path`/`message` 的
 *    `ValidationIssue`。
 * 3. 模板安全：仅 stage prompt 与 artifact gate path 允许 `{{...}}` 占位符；变量白名单为
 *    `run.id`、`attempt` 与 `input.<输入 id>`。其他字段出现 `{{` 报
 *    `template/disallowed-field`；模板中未知或畸形占位符报 `template/unknown-variable`。
 * 4. 阶段图（P0）：stages 1–32 个，id 唯一；严格线性链——非末 stage 的 `onSuccess` 必须
 *    等于紧邻下一 stage 的 id，末 stage 必须省略 `onSuccess`；不支持分支、跳转或并行。
 * 5. 宿主相关校验（`workspaceRoot` 非空且存在 stage 时）：stage cwd 与 command gate cwd
 *    必须是工作区内已存在目录；artifact gate path 以 `sample` 替换占位符后做真实路径/
 *    符号链接边界检查；model override 是否受支持；agentPreset 是否可由 `checkPreset`
 *    解析；角色文件 `.dsh-plugin-workflow/roles/<role>.md` 是否可读（≤512 KiB），并记录
 *    哈希/内容/路径。
 * 6. 成功时组装归一化定义并计算 `definitionHash`；全量校验结果以返回值表达，不抛业务异常。
 *
 * 哈希的区别（调用方与测试依赖）：
 * - `sourceHash`：对输入原始字节计算的 sha256（string 按 UTF-8）。任何字节变化——注释、
 *   空白、排版、YAML 写法——都会改变它；用于审计/展示源文件内容，不参与信任键。
 * - `definitionHash`：对归一化后的 `WorkflowDefinitionV1` 做递归键排序的 `canonicalJson`
 *   后再 sha256。语义相同但注释/排版不同的定义得到相同值；它包含是否声明 description
 *   及归一化默认值后的字段，不含 `sourceHash`、角色内容、角色哈希或角色路径。engine 用
 *   它与 `roleHashes` 一起构造信任键（trust key），并用它做 `expectedDefinitionHash` 比对。
 *   这样 definitionHash 只反映工作流结构/语义；角色变更由 roleHashes 单独触发重新信任，
 *   角色内容另作运行快照，不会把两件事混进同一个哈希。
 *
 * 角色与信任：
 * - `roleHashes` / `roleContents` / `rolePaths` 仅在成功时返回，且只在宿主检查循环中读取
 *   角色文件后填充；角色内容只存在于返回值中，不进入 definition 或 definitionHash。
 *   engine 把 `roleContents` 暂存于内存 WeakMap，并在 `startRun` 时复制进
 *   `RunRecord.roles` 快照（随后随运行状态持久化）；`roleHashes` 参与信任绑定。
 *   startRun 时以该快照为准，避免运行期间角色文件再次被修改导致执行内容漂移。
 * - 本模块不读取或写入信任存储，也不决定某个定义是否可信；“信任绑定”由调用方
 *   （engine）基于 definitionHash + roleHashes 等完成。
 *
 * 错误累积策略：
 * - 业务校验错误全部 push 到 `errors`（`{ code, path, message }`，path 为 JSON-Pointer
 *   风格但键名不做 `/`、`~` 转义），直到确认 `errors.length > 0` 时才统一返回失败；
 * - 仅输入类型、512 KiB 大小、YAML 解析、根非对象等前置门槛会提前返回单条错误；
 * - 结构损坏的子项（非对象 stage/gate、非法 gate type）会提前返回 undefined 并跳过该
 *   子项的后续检查，其余子项与后续阶段继续校验；文件系统与 preset 检查异常均被捕获为 issue；
 * - 本模块唯一显式 `throw` 是成功路径上的内部不变量检查，正常校验失败不会抛出。
 *
 * 如调整 `types.ts` 的 `WorkflowDefinitionV1` / `StageDef` / `GateDef` 结构，必须同步更新
 * 下方字段白名单与各 `validate*` 函数。
 */
import path from 'node:path';
import { parseDocument } from 'yaml';
import { compileJsonSchema } from './files.js';
import { readWorkspaceFile, resolveInsideWorkspace, isDirectoryInside, normalizeRelativePath } from './files.js';
import { WorkflowError } from './errors.js';
import type {
  ArtifactGate, CommandGate, GateDef, GateType, InputDef, JsonObject, ManualGate, ModelOverride,
  RoleContents, RoleHashes, RolePaths, StageDef, ValidationIssue, ValidationResult, WorkflowDefinitionV1,
} from './types.js';
import { canonicalJson, digest, errorMessage, isPlainObject } from './util.js';

/**
 * 工作流定义与 stage 的 id 格式：小写字母开头，后接 0–63 个小写字母/数字/连字符
 * （总长 1–64）。`engine.ts` 中校验 `definitionId` 的同名正则与此保持一致，修改需同步。
 */
const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
/**
 * input id 与 role id 共用的格式：小写字母开头，后接最多 31 个小写字母/数字/连字符
 * （总长 1–32）。input id 还会拼接为模板变量 `input.<id>`，并进入模板白名单。
 */
const INPUT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * 模板占位符：非贪婪匹配 `{{ ... }}`，可跨行；捕获组 1 为占位符原文（使用处会 trim）。
 * 该正则在 `validateTemplate`、`renderTemplate` 与 artifact 路径静态抽样处共享。
 * 非贪婪匹配不能识别嵌套 `{{`；残留的未闭合 `{{` 由各调用方在剥离合法占位符后单独检测。
 */
const TEMPLATE_PATTERN = /\{\{([\s\S]*?)\}\}/g;
/**
 * 顶层工作流定义的字段白名单。任何未列出的键都会被 `checkUnknownKeys` 以
 * `schema/unknown-field` 拒绝（严格 schema，不保留扩展字段）。
 */
const TOP_KEYS = new Set(['schemaVersion', 'id', 'name', 'description', 'version', 'inputs', 'stages']);
/** `inputs.<key>` 定义对象允许的字段；未知字段同样拒绝。 */
const INPUT_KEYS = new Set(['type', 'label', 'required', 'default', 'pattern']);
/** 单个 stage 允许的字段；与 types.ts 的 `StageDef` 及 `validateStage` 保持同步。 */
const STAGE_KEYS = new Set([
  'id', 'name', 'role', 'agentPreset', 'model', 'prompt', 'cwd', 'writeScope',
  'timeoutMs', 'maxAttempts', 'backoffMs', 'freshSessionOnRetry', 'gates', 'onSuccess',
]);
/** `stage.model` 对象允许的字段；provider/model 必填，其余可选。 */
const MODEL_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'maxTokens']);
/**
 * 每种 gate 类型允许的字段集合。`validateGate` 先校验 `type`，再按类型取对应集合拒绝
 * 未知字段；三类 gate 的字段集合互不通用。
 */
const GATE_KEYS: Record<GateType, Set<string>> = {
  artifact: new Set(['type', 'path', 'jsonSchema']),
  command: new Set(['type', 'command', 'cwd', 'timeoutMs']),
  manual: new Set(['type', 'label']),
};

/**
 * `validateTemplate` 的结果。
 *
 * @property ok - 是否没有未知或畸形占位符（等价于 `unknown.length === 0`）。
 * @property variables - 模板中所有匹配到的占位符变量名（trim 后），按出现顺序保留重复项；
 *   即使变量未知也会记录。
 * @property unknown - 未知变量名列表；每个未知占位符按出现次数记录。若剥离所有合法占位符后
 *   仍残留 `{{`（未闭合或畸形占位符），会额外追加从首个残留 `{{` 开始、最多 40 个字符的
 *   原文作为一条 unknown。因此 `unknown` 里既可能是变量名，也可能是畸形片段。
 */
export interface TemplateValidation {
  ok: boolean;
  variables: string[];
  unknown: string[];
}

/**
 * `validateWorkflowSource` 的输入选项。
 *
 * @property workspaceRoot - 工作区根。非空且至少有一个 stage 时，才执行所有依赖宿主环境的
 *   校验：stage/gate cwd 存在性与越界、artifact 路径真实解析、角色文件读取、agentPreset
 *   解析、model override 支持检查；为空字符串时跳过这些检查（纯 schema、模板、图校验仍
 *   执行）。工作区根不存在或不可读时，各检查会以对应阶段的路径收集错误，而不是提前中断。
 * @property rawText - YAML 原文；string 按 UTF-8 编码用于字节级 `sourceHash` 与 512 KiB
 *   上限判断，Buffer 按原始字节使用（推荐读取层直接传 Buffer，避免再次编码）。
 * @property fileName - 可选的工作流文件名（通常为 `<id>.yaml`）；提供时会校验去掉
 *   `.yaml`/`.yml`（大小写不敏感）后的文件名与定义 `id` 完全一致，否则报
 *   `schema/id-filename-mismatch`。省略时跳过该校验（例如内存中的定义校验）。
 * @property checkPreset - 可选的 Agent preset 解析函数；仅当提供、`workspaceRoot` 非空、
 *   存在 stage 且 stage 声明了 `agentPreset` 时按 stage 调用（不做缓存）。返回 `false`
 *   或抛错都会产生 `preset/unresolvable`，抛出的错误消息会拼进错误信息；未提供则跳过
 *   存在性校验，仅做非空格式校验。
 * @property supportsModelOverride - 宿主机是否支持按 stage 覆盖模型，默认 `true`；为
 *   `false` 时每个声明了 `model` 的 stage 报 `model/unsupported`。该检查同样位于依赖
 *   宿主的循环内，`workspaceRoot` 为空时不会执行。
 */
export interface ValidateWorkflowSourceOptions {
  workspaceRoot: string;
  rawText: string | Buffer;
  fileName?: string;
  checkPreset?: (id: string) => boolean | Promise<boolean>;
  supportsModelOverride?: boolean;
}

/**
 * 构造模板变量白名单：固定提供 `run.id`、`attempt`，以及每个已归一化输入 key 对应的
 * `input.<key>`。角色名、stage id、环境变量等都不在模板可引用范围内。
 *
 * @param inputKeys - `validateInputs` 归一化结果的键集合。
 * @returns 变量名 Set；`validateTemplate` 只读检查，不修改它。
 */
function variableWhitelist(inputKeys: readonly string[]): Set<string> {
  return new Set(['run.id', 'attempt', ...inputKeys.map((key) => `input.${key}`)]);
}

/**
 * 检查模板中出现的变量是否全部在白名单内，并检测未闭合或畸形占位符。
 *
 * 使用共享的 `TEMPLATE_PATTERN` 扫描全部 `{{...}}`（非贪婪、可跨行）；对每个匹配取捕获组
 * 并 trim 作为变量名，记录到 `variables`；不在 `allowedVariables` 中的名称记录到
 * `unknown`。随后从模板中剥离所有已匹配的占位符，若剩余文本仍包含 `{{`，说明存在未闭合
 * 或畸形占位符，追加一段原文片段到 `unknown`。本函数不渲染、不检查运行时取值、不校验
 * 变量值是否为空，也不抛异常。
 *
 * @param template - 待检查的模板字符串（prompt 或 artifact gate path）。
 * @param allowedVariables - 允许的变量名集合（见 `variableWhitelist`）。
 * @returns `{ ok, variables, unknown }`；`ok` 仅取决于 `unknown` 是否为空。
 * @remarks 同名变量重复出现会重复记录；空白占位符 `{{}}` 的变量名为空串，同样作为未知
 *   变量报出；`{{a}}}` 这类多余右花括号不会被检测（只检测残留的 `{{`）。畸形占位符片段
 *   最多取 40 个字符。该函数是纯函数，不读取工作区或模板渲染上下文。
 */
export function validateTemplate(template: string, allowedVariables: ReadonlySet<string>): TemplateValidation {
  const variables: string[] = [];
  const unknown: string[] = [];
  const matches = [...template.matchAll(TEMPLATE_PATTERN)];
  let stripped = '';
  let cursor = 0;
  // 遍历所有闭合占位符：一边从 stripped 中剔除它们（供畸形检测），一边记录变量名。
  for (const match of matches) {
    const index = match.index ?? 0;
    stripped += template.slice(cursor, index);
    const variable = (match[1] ?? '').trim();
    // 未知变量按出现次数记录；合法变量也保留在 variables 中。
    if (!allowedVariables.has(variable)) unknown.push(variable);
    variables.push(variable);
    cursor = index + match[0].length;
  }
  stripped += template.slice(cursor);
  // 合法占位符全部剥离后仍出现 '{{'：说明有未闭合/畸形占位符，截取最多 40 字符作为提示。
  if (stripped.includes('{{')) {
    const at = stripped.indexOf('{{');
    unknown.push(stripped.slice(at, at + 40));
  }
  return {
    ok: unknown.length === 0,
    variables,
    unknown,
  };
}

/**
 * 用变量表渲染模板：把每个 `{{var}}` 替换为对应值，只扫描一遍。
 *
 * 变量名会 trim；值通过 `String(values[variable])` 原样插入，不进行转义、不做二次模板展开
 * （即使值里包含 `{{...}}` 也不会再被替换）。替换结果中若仍残留未匹配的 `{{`，视为畸形
 * 占位符并失败。
 *
 * @param template - 模板字符串；调用方应保证已通过 `validateTemplate` 的白名单校验。
 * @param values - 变量名到值的映射；engine 在运行时构造 `run.id`、`attempt` 与
 *   `input.<key>`。
 * @returns 渲染后的字符串。
 * @throws {WorkflowError} 变量名不在 `values` 中时抛 `template/unknown-variable`
 *   （`Unknown template variable: <name>`）；剥离合法占位符后仍含 `{{` 时抛同一错误码
 *   （`Malformed or unknown template variable`）。
 * @remarks `variable in values` 会沿原型链查找，并非只查自有属性；安全性依赖调用方传入
 *   白名单校验过的模板与内部构造的普通对象值，不应对任意模板/变量表直接暴露。函数不校验
 *   替换值的内容（空串、引号、路径分隔符等由调用方后续处理；artifact 路径渲染后还会再次
 *   执行 `normalizeRelativePath`）。单独的右花括号 `}}` 不会被检测。
 */
export function renderTemplate(template: string, values: Record<string, string>): string {
  let cursor = 0;
  let output = '';
  let stripped = '';
  // 单次扫描渲染：只替换正则匹配到的闭合占位符，值原样插入、不再次扫描。
  for (const match of template.matchAll(TEMPLATE_PATTERN)) {
    const index = match.index ?? 0;
    stripped += template.slice(cursor, index);
    output += template.slice(cursor, index);
    const variable = (match[1] ?? '').trim();
    // 变量名 trim 后查表；缺失即失败（不会留下未替换的占位符原文）。
    if (!(variable in values)) {
      throw new WorkflowError('template/unknown-variable', `Unknown template variable: ${variable}`);
    }
    output += String(values[variable]);
    cursor = index + match[0].length;
  }
  stripped += template.slice(cursor);
  output += template.slice(cursor);
  // 与 validateTemplate 相同：用剥离后的文本检测残留的未闭合 '{{'。
  if (stripped.includes('{{')) {
    throw new WorkflowError('template/unknown-variable', 'Malformed or unknown template variable');
  }
  return output;
}

/**
 * 快速判断值是否为包含模板起始标记 `{{` 的字符串。
 *
 * 用于禁止模板的字段扫描（`disallowedTemplateDeep` 及若干字段的显式检查）。它只做子串
 * 判断，不解析占位符，也不区分是否闭合；任何包含 `{{` 的字符串都会被拒绝/上报。
 *
 * @param value - 任意值；非字符串返回 `false`。
 * @returns 是否为包含 `{{` 的字符串（类型守卫）。
 */
function hasTemplateMarker(value: unknown): value is string {
  return typeof value === 'string' && value.includes('{{');
}

/**
 * 严格 schema 的未知字段检查：遍历对象自有可枚举字符串键，不在 `allowed` 中的键各记一条
 * `schema/unknown-field`。
 *
 * @param value - 已确认是普通对象的待检对象。
 * @param allowed - 该位置允许的字段名集合（TOP_KEYS / INPUT_KEYS / STAGE_KEYS 等）。
 * @param base - 当前位置的路径前缀（根为空字符串，子对象如 `/inputs/foo`、`/stages/0`）。
 * @param errors - 累积错误数组；本函数不返回值，仅 push。
 * @remarks 路径用 `${base}/${key}` 拼接（base 为空时得到 `/<key>`），键名不转义 `/`、`~`；
 *   这是 JSON-Pointer 风格但不严格符合 RFC 6901。遍历顺序即 `Object.keys` 顺序，因此错误
 *   顺序取决于输入键顺序。只检查自有可枚举字符串键。
 */
function checkUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  base: string,
  errors: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      errors.push({ code: 'schema/unknown-field', path: `${base}/${key}`, message: `Unknown field: ${key}` });
    }
  }
}

/**
 * 读取必填字符串字段，并把缺失/类型错误收集到 `errors`（不抛异常）。
 *
 * @param value - 字段所在对象。
 * @param key - 字段名。
 * @param base - 当前对象路径前缀（根为空字符串）。
 * @param errors - 累积错误数组。
 * @param options.nonEmpty - 默认 `true`：字符串 `trim()` 后为空也视为非法；`false` 时允许
 *   空串。目前没有调用方传入 `false`，保留为可选项。
 * @returns 合法时返回原字符串（不 trim、不改写）；缺失、类型错误或空串时返回 `undefined`，
 *   由调用方以空串等回退值继续归一化（最终仍因 errors 非空而拒绝）。
 * @remarks 错误码约定：缺失 `schema/missing-field`；非字符串或空串 `schema/type-mismatch`；
 *   路径为 `${base}/${key}`（根字段为 `/<key>`）。存在性用 `key in value` 判断，而非
 *   `value[key] !== undefined`。
 */
function requireString(
  value: Record<string, unknown>,
  key: string,
  base: string,
  errors: ValidationIssue[],
  { nonEmpty = true }: { nonEmpty?: boolean } = {},
): string | undefined {
  const current = base ? `${base}/${key}` : `/${key}`;
  if (!(key in value)) {
    errors.push({ code: 'schema/missing-field', path: current, message: `Missing required field: ${key}` });
    return undefined;
  }
  const found = value[key];
  if (typeof found !== 'string') {
    errors.push({ code: 'schema/type-mismatch', path: current, message: `${key} must be a string` });
    return undefined;
  }
  if (nonEmpty && found.trim().length === 0) {
    errors.push({ code: 'schema/type-mismatch', path: current, message: `${key} must not be empty` });
    return undefined;
  }
  return found;
}

/**
 * 校验整数字段是否位于闭区间 `[min, max]`；不合法时记一条 `schema/type-mismatch`。
 *
 * @param value - 待校验值；`Number.isInteger` 会拒绝字符串、小数、NaN 与 Infinity。
 * @param min - 下界（含）。
 * @param max - 上界（含）。
 * @param fieldPath - 字段的完整错误路径，如 `/stages/0/timeoutMs`。
 * @param errors - 累积错误数组。
 * @remarks 错误消息中的字段名取 `fieldPath` 最后一段，消息形如
 *   `<field> must be an integer between <min> and <max>`；本函数不返回错误也不中断。
 *   多个调用点在传入前会把非 number 的原始值替换成默认值（例如 timeoutMs、maxAttempts、
 *   backoffMs 以及 command gate 的 timeoutMs），因此这些字段的非 number 输入通常不会单独
 *   报类型错误，而是静默回退默认值后再做范围检查；NaN/Infinity 因 `typeof number`
 *   会进入本函数并报错。
 */
function checkInteger(value: unknown, min: number, max: number, fieldPath: string, errors: ValidationIssue[]): void {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    errors.push({
      code: 'schema/type-mismatch',
      path: fieldPath,
      message: `${fieldPath.split('/').at(-1)} must be an integer between ${min} and ${max}`,
    });
  }
}

/**
 * 递归扫描“不允许模板变量”的值：任意深度的字符串只要包含 `{{` 就记一条
 * `template/disallowed-field`。
 *
 * @param value - 待扫描值；支持字符串、数组、普通对象。非 plain object（如 Date、类实例）
 *   以及数字、布尔、null 不会继续深入。
 * @param base - 当前路径前缀；数组元素用 `${base}/${index}`，对象属性用 `${base}/${key}`。
 * @param errors - 累积错误数组。
 * @remarks 该函数服务于“模板变量只允许出现在 stage prompt 与 artifact gate path”这一约束；
 *   prompt 与 artifact path 由 `validateTemplate` 按白名单单独校验，因此不传入本函数，
 *   否则合法模板会被误报。artifact gate 的 `jsonSchema` 是数据契约，不会被渲染，也不走
 *   模板扫描。扫描是子串级的：任何 `{{` 都会命中，不要求占位符合法。错误消息固定为
 *   `Template variables are only allowed in stage prompt and artifact path`。
 */
function disallowedTemplateDeep(value: unknown, base: string, errors: ValidationIssue[]): void {
  if (typeof value === 'string') {
    if (hasTemplateMarker(value)) {
      errors.push({
        code: 'template/disallowed-field',
        path: base,
        message: 'Template variables are only allowed in stage prompt and artifact path',
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    // 数组元素沿用同一路径规则继续深入；错误 path 使用元素下标。
    value.forEach((item, index) => disallowedTemplateDeep(item, `${base}/${index}`, errors));
    return;
  }
  if (isPlainObject(value)) {
    // 只递归普通对象；其他值类型不会被模板渲染，直接忽略。
    for (const [key, item] of Object.entries(value)) disallowedTemplateDeep(item, `${base}/${key}`, errors);
  }
}

/**
 * 校验并归一化 `inputs` 映射。
 *
 * @param inputs - 原始 YAML 值；`undefined` 视为未声明输入，返回 `{}`。
 * @param errors - 累积错误数组；所有结构问题都写入这里。
 * @returns 归一化后的输入定义映射：键顺序遵循 `Object.keys`（合法 input id 以字母开头，
 *   因此即原始声明顺序）；每个定义为对象的输入包含
 *   `type: 'text'`、`label`（失败回退 `''`）、`required`（仅 `true` 为真），以及可选的
 *   `default`/`pattern`（仅当原值为字符串时保留）。即使存在错误也返回尽力归一化的结果，
 *   用于构造模板变量白名单；最终是否采用由外层 errors 决定。
 * @remarks
 * - `inputs` 最多 32 个键；超限报错但仍继续逐项校验并归一化。
 * - 输入 id 必须匹配 `INPUT_PATTERN`；非法 id 仍会继续校验其定义（若定义是对象）。
 * - 只支持 `type: 'text'`；未知字段、必填 label、required/default/pattern 类型均按
 *   `schema/type-mismatch` 报错（label 的缺失/类型错由 `requireString` 报）。
 * - `required: true` 不允许同时声明 `default`；`pattern` 最长 256 字符，使用
 *   `new RegExp(def.pattern)` 编译（不自动加锚点或标志位）；编译失败报错；默认值为字符串
 *   且 pattern 可编译时必须匹配（使用 RegExp.test，无 g/y 标志，不产生状态）。
 * - label 与 default 不允许出现模板标记（`disallowedTemplateDeep`）。
 * - 只要 `def.pattern` 是字符串就原样保存到归一化结果（即便超长或正则非法；此时 errors
 *   已非空，最终不会采用该定义）。
 */
function validateInputs(inputs: unknown, errors: ValidationIssue[]): Record<string, InputDef> {
  // inputs 可省略；其他非对象形式直接报错并回退为空映射。
  if (inputs === undefined) return {};
  if (!isPlainObject(inputs)) {
    errors.push({ code: 'schema/type-mismatch', path: '/inputs', message: 'inputs must be an object' });
    return {};
  }
  const keys = Object.keys(inputs);
  // 数量上限；超限后仍继续逐项校验，以便一次报告全部问题。
  if (keys.length > 32) {
    errors.push({ code: 'schema/type-mismatch', path: '/inputs', message: 'At most 32 inputs are allowed' });
  }
  const normalized: Record<string, InputDef> = {};
  for (const key of keys) {
    const base = `/inputs/${key}`;
    const def = inputs[key];
    // 非法 id 记错但不中断：若定义本身是对象，仍继续校验并归一化（可能进入模板白名单）。
    if (!INPUT_PATTERN.test(key)) {
      errors.push({ code: 'schema/type-mismatch', path: base, message: `Invalid input id: ${key}` });
    }
    if (!isPlainObject(def)) {
      errors.push({ code: 'schema/type-mismatch', path: base, message: 'Input definition must be an object' });
      continue;
    }
    checkUnknownKeys(def, INPUT_KEYS, base, errors);
    // P0 只支持文本输入；required/default/pattern 约束见 InputDef 与下文。
    if (def.type !== 'text') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/type`, message: 'P0 inputs must have type text' });
    }
    const label = requireString(def, 'label', base, errors);
    if (def.required !== undefined && typeof def.required !== 'boolean') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/required`, message: 'required must be boolean' });
    }
    if (def.default !== undefined && typeof def.default !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/default`, message: 'default must be a string' });
    }
    if (def.required === true && def.default !== undefined) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/default`, message: 'A required input may not declare a default' });
    }
    // pattern 必须是 ≤256 字符的可编译正则；随后用它校验 default（仅当两者都是字符串）。
    let pattern: RegExp | undefined;
    if (def.pattern !== undefined) {
      if (typeof def.pattern !== 'string' || def.pattern.length > 256) {
        errors.push({ code: 'schema/type-mismatch', path: `${base}/pattern`, message: 'pattern must be a string of at most 256 characters' });
      } else {
        try {
          pattern = new RegExp(def.pattern);
        } catch (error) {
          errors.push({ code: 'schema/type-mismatch', path: `${base}/pattern`, message: `Invalid regular expression: ${errorMessage(error)}` });
        }
      }
    }
    if (typeof def.default === 'string' && pattern && !pattern.test(def.default)) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/default`, message: 'default does not match pattern' });
    }
    // label 与 default 是非模板字段：任何 '{{' 都会被拒绝。
    disallowedTemplateDeep(def.label, `${base}/label`, errors);
    if (typeof def.default === 'string') disallowedTemplateDeep(def.default, `${base}/default`, errors);
    // 仅保留已知字段并补默认值；错误场景下仍构造归一化项，供白名单与错误聚合使用。
    const normalizedInput: InputDef = {
      type: 'text',
      label: label ?? '',
      required: def.required === true,
    };
    if (typeof def.default === 'string') normalizedInput.default = def.default;
    if (typeof def.pattern === 'string') normalizedInput.pattern = def.pattern;
    normalized[key] = normalizedInput;
  }
  return normalized;
}

/**
 * 校验并归一化单个 gate（artifact / command / manual）。
 *
 * @param gate - 原始 YAML 值。
 * @param base - 该 gate 的错误路径前缀（如 `/stages/0/gates/1`）。
 * @param stageCwd - 所属 stage 归一化后的 cwd；command gate 未声明 cwd 时继承它。
 * @param variables - 模板变量白名单；仅 artifact gate 的 path 使用。
 * @param errors - 累积错误数组。
 * @returns 归一化后的 `GateDef`；若 gate 不是普通对象或 `type` 非法，立即返回 `undefined`
 *   （不再检查其余字段，也不产生归一化结果）。其他字段错误只记录到 `errors`，仍返回带回退
 *   值的规范 gate（最终由外层 errors 阻止定义通过）。
 * @remarks
 * - 三种 gate 先校验 `type`，再按 `GATE_KEYS[type]` 严格拒绝未知字段。
 * - artifact：`path` 必填字符串；通过 `validateTemplate` 做变量白名单校验（未知变量或
 *   畸形占位符报 `template/unknown-variable`），再把占位符替换为 `sample` 后执行一次
 *   `normalizeRelativePath(..., { allowDot: false })` 词法检查（非法/越界报
 *   `path/outside-workspace`）。这里不访问文件系统；真实路径/符号链接解析在
 *   `validateWorkflowSource` 的宿主检查阶段进行。`jsonSchema` 可选，必须是普通对象且可被
 *   AJV 编译；编译失败报 `schema/invalid-jsonschema`，成功则原样保存，不在此处执行数据
 *   校验，也不参与模板扫描。
 * - command：`command` 必填字符串；`command` 与 `cwd` 均禁止模板标记
 *   （`template/disallowed-field`，仅子串检查，不要求闭合）。`cwd` 可选：类型非法或词法
 *   越界时回退为 `stageCwd`；含模板标记时记录模板错误，但仍会继续尝试词法归一化（若词法
 *   合法则该字符串保留在归一化结果中，最终仍因 errors 非空被拒绝）。归一化后的 cwd 是
 *   工作区相对路径（运行期再相对工作区根解析）。`timeoutMs` 在 `typeof number` 时取值，
 *   否则回退 600000，再检查 1000–3,600,000 的整数范围。
 * - manual：`label` 必填字符串，禁止模板标记。
 */
function validateGate(
  gate: unknown,
  base: string,
  stageCwd: string,
  variables: ReadonlySet<string>,
  errors: ValidationIssue[],
): GateDef | undefined {
  // gate 必须是对象；type 非法时无法确定字段白名单，直接短路返回 undefined。
  if (!isPlainObject(gate)) {
    errors.push({ code: 'schema/type-mismatch', path: base, message: 'Gate must be an object' });
    return undefined;
  }
  const type = gate.type;
  // P0 仅支持三种 gate；先确认 type，再检查未知字段。
  if (type !== 'artifact' && type !== 'command' && type !== 'manual') {
    errors.push({ code: 'schema/type-mismatch', path: `${base}/type`, message: 'Gate type must be artifact, command, or manual' });
    return undefined;
  }
  checkUnknownKeys(gate, GATE_KEYS[type], base, errors);
  if (type === 'artifact') {
    const artifactPath = requireString(gate, 'path', base, errors);
    if (artifactPath !== undefined) {
      // artifact path 允许模板变量，但只能引用白名单变量（未知/畸形占位符会报错）。
      const template = validateTemplate(artifactPath, variables);
      for (const variable of template.unknown) {
        errors.push({
          code: 'template/unknown-variable',
          path: `${base}/path`,
          message: `Unknown template variable: ${variable}`,
        });
      }
      try {
        // 用 sample 替换所有闭合占位符后做词法检查；真实输入值在运行时渲染后还要再次校验。
        const sample = artifactPath.replace(TEMPLATE_PATTERN, 'sample');
        normalizeRelativePath(sample, { allowDot: false });
      } catch (error) {
        errors.push({ code: 'path/outside-workspace', path: `${base}/path`, message: errorMessage(error) });
      }
    }
    const normalized: ArtifactGate = { type, path: artifactPath ?? '' };
    if (gate.jsonSchema !== undefined) {
      if (!isPlainObject(gate.jsonSchema)) {
        errors.push({ code: 'schema/type-mismatch', path: `${base}/jsonSchema`, message: 'jsonSchema must be an object' });
      } else {
        try {
          // jsonSchema 只做编译校验并保留原对象；不在此处对任何数据执行它，也不做模板扫描。
          compileJsonSchema(gate.jsonSchema);
          normalized.jsonSchema = gate.jsonSchema as unknown as JsonObject;
        } catch (error) {
          errors.push({ code: 'schema/invalid-jsonschema', path: `${base}/jsonSchema`, message: `Invalid JSON Schema: ${errorMessage(error)}` });
        }
      }
    }
    return normalized;
  }
  if (type === 'command') {
    const command = requireString(gate, 'command', base, errors);
    // command 与 cwd 是执行面字段，禁止模板变量；这里仅检查是否含 '{{' 标记。
    if (command !== undefined && hasTemplateMarker(command)) {
      errors.push({ code: 'template/disallowed-field', path: `${base}/command`, message: 'Gate commands may not use template variables' });
    }
    if (gate.cwd !== undefined && typeof gate.cwd !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/cwd`, message: 'cwd must be a string' });
    } else if (typeof gate.cwd === 'string' && hasTemplateMarker(gate.cwd)) {
      errors.push({ code: 'template/disallowed-field', path: `${base}/cwd`, message: 'Gate cwd may not use template variables' });
    }
    // 非 number 的 timeoutMs 静默回退 600000，再由 checkInteger 做范围检查。
    const timeoutMs = typeof gate.timeoutMs === 'number' ? gate.timeoutMs : 600000;
    checkInteger(timeoutMs, 1000, 3600000, `${base}/timeoutMs`, errors);
    let cwd = stageCwd;
    if (typeof gate.cwd === 'string') {
      try {
        // cwd 允许 '.'（工作区根）；词法失败时保留继承的 stageCwd。
        cwd = normalizeRelativePath(gate.cwd, { allowDot: true });
      } catch (error) {
        errors.push({ code: 'path/outside-workspace', path: `${base}/cwd`, message: errorMessage(error) });
      }
    }
    const normalized: CommandGate = { type, command: command ?? '', cwd: cwd ?? '.', timeoutMs };
    return normalized;
  }
  // manual gate：label 必填且不参与模板渲染。
  const label = requireString(gate, 'label', base, errors);
  if (label !== undefined) disallowedTemplateDeep(label, `${base}/label`, errors);
  const normalized: ManualGate = { type, label: label ?? '' };
  return normalized;
}

/**
 * 校验并归一化单个 stage。
 *
 * @param raw - 原始 YAML 值。
 * @param index - stage 在 `stages` 数组中的原始下标，用于错误路径 `/stages/<index>`。
 * @param variables - 模板变量白名单（prompt 与 artifact path 校验共用）。
 * @param errors - 累积错误数组。
 * @returns 归一化后的 `StageDef`；若 `raw` 不是普通对象则返回 `undefined`。其他字段错误
 *   只记录到 `errors`，仍返回带回退值的规范对象（外层因 errors 非空而拒绝该定义）。
 * @remarks
 * 字段与约束：
 * - 必填：`id`（匹配 `ID_PATTERN`）、`name`、`prompt`（模板白名单校验）、`gates`（非空
 *   数组）；未知字段按 `STAGE_KEYS` 拒绝。
 * - 可选：`role`（必须匹配 `INPUT_PATTERN`，此处只做格式校验，文件存在性在宿主检查阶段）、
 *   `agentPreset`（trim 后非空，不 trim 存储）、`model`（严格对象：provider/model 必填
 *   非空字符串，reasoningEffort 可选字符串，maxTokens 可选 1–10,000,000 整数）、`cwd`
 *   （默认 `.`，禁止模板，工作区相对路径）、`writeScope`（字符串数组；元素禁止模板并按
 *   glob 规则归一化；空数组合法，表示预期不写文件；当前只是 advisory，不是强制沙箱）、
 *   `onSuccess`（可选字符串，图关系由外层校验）、`timeoutMs`（默认 1,800,000，范围
 *   1,000–86,400,000）、`maxAttempts`（默认 3，范围 1–10）、`backoffMs`（默认 0，范围
 *   0–3,600,000）、`freshSessionOnRetry`（布尔，归一化为 `=== true`）。
 * - `timeoutMs`/`maxAttempts`/`backoffMs` 仅在原始值为 number 时采用，否则回退默认值后再做
 *   范围校验（因此非 number 通常静默回退；NaN/Infinity 因 `typeof number` 会报
 *   `schema/type-mismatch`）。
 * - `gates` 必须是数组且非空；至多一个 manual gate（否则 `gate/manual-multiple`）。无法
 *   形成 gate 的项（非对象或非法 type）会被过滤掉；归一化 gate 列表的索引可能因此与原始
 *   YAML 下标不同，后续 template 扫描的错误 path 以过滤后的索引为准。
 * - 归一化完成后统一扫描非模板字段中的 `{{`：prompt 与 artifact path 因走白名单校验而
 *   排除；writeScope 已在解析时逐项检查；其余 id/name/role/agentPreset/cwd/onSuccess、
 *   model 字段、command gate 的 command/cwd、manual gate 的 label 均会被扫描。
 */
function validateStage(
  raw: unknown,
  index: number,
  variables: ReadonlySet<string>,
  errors: ValidationIssue[],
): StageDef | undefined {
  const base = `/stages/${index}`;
  // 非对象 stage 直接短路；后续字段检查都基于普通对象。
  if (!isPlainObject(raw)) {
    errors.push({ code: 'schema/type-mismatch', path: base, message: 'Stage must be an object' });
    return undefined;
  }
  checkUnknownKeys(raw, STAGE_KEYS, base, errors);
  const id = requireString(raw, 'id', base, errors);
  if (id !== undefined && !ID_PATTERN.test(id)) {
    errors.push({ code: 'schema/type-mismatch', path: `${base}/id`, message: 'Stage id must match ^[a-z][a-z0-9-]{0,63}$' });
  }
  const name = requireString(raw, 'name', base, errors);
  const prompt = requireString(raw, 'prompt', base, errors);
  // prompt 是模板承载字段：只允许引用白名单变量；未知/畸形占位符报 template/unknown-variable。
  if (prompt !== undefined) {
    const template = validateTemplate(prompt, variables);
    for (const variable of template.unknown) {
      errors.push({ code: 'template/unknown-variable', path: `${base}/prompt`, message: `Unknown template variable: ${variable}` });
    }
  }
  let role: string | undefined;
  // role 只做 id 格式校验（与 input id 同格式）；文件存在性在 validateWorkflowSource 中检查。
  if (raw.role !== undefined) {
    if (typeof raw.role !== 'string' || !INPUT_PATTERN.test(raw.role)) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/role`, message: 'role must match the input id pattern' });
    } else {
      role = raw.role;
    }
  }
  let agentPreset: string | undefined;
  // agentPreset 只做非空格式校验，原值（不 trim）保留；能否解析由 checkPreset 在宿主检查阶段判断。
  if (raw.agentPreset !== undefined) {
    if (typeof raw.agentPreset !== 'string' || raw.agentPreset.trim().length === 0) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/agentPreset`, message: 'agentPreset must be a non-empty string' });
    } else {
      agentPreset = raw.agentPreset;
    }
  }
  let model: ModelOverride | undefined;
  // model 是严格对象：未知键拒绝，provider/model 必填；其余字段做类型/范围检查。
  if (raw.model !== undefined) {
    if (!isPlainObject(raw.model)) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/model`, message: 'model must be an object' });
    } else {
      checkUnknownKeys(raw.model, MODEL_KEYS, `${base}/model`, errors);
      const provider = requireString(raw.model, 'provider', `${base}/model`, errors);
      const modelName = requireString(raw.model, 'model', `${base}/model`, errors);
      if (raw.model.reasoningEffort !== undefined && typeof raw.model.reasoningEffort !== 'string') {
        errors.push({ code: 'schema/type-mismatch', path: `${base}/model/reasoningEffort`, message: 'reasoningEffort must be a string' });
      }
      if (raw.model.maxTokens !== undefined) checkInteger(raw.model.maxTokens, 1, 10_000_000, `${base}/model/maxTokens`, errors);
      model = { provider: provider ?? '', model: modelName ?? '' };
      if (typeof raw.model.reasoningEffort === 'string') model.reasoningEffort = raw.model.reasoningEffort;
      if (typeof raw.model.maxTokens === 'number') model.maxTokens = raw.model.maxTokens;
    }
  }
  let cwd = '.';
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/cwd`, message: 'cwd must be a string' });
    } else if (hasTemplateMarker(raw.cwd)) {
      errors.push({ code: 'template/disallowed-field', path: `${base}/cwd`, message: 'cwd may not use template variables' });
    } else {
      try {
        // cwd 允许 '.'（工作区根）；词法检查失败时保留默认的 '.'。
        cwd = normalizeRelativePath(raw.cwd, { allowDot: true });
      } catch (error) {
        errors.push({ code: 'path/outside-workspace', path: `${base}/cwd`, message: errorMessage(error) });
      }
    }
  }
  let writeScope: string[] | undefined;
  // writeScope 仅作为提示/审计用的 glob 列表；允许 '*' 与整段 '**'，禁止根路径与 '..'。
  if (raw.writeScope !== undefined) {
    if (!Array.isArray(raw.writeScope) || raw.writeScope.some((item) => typeof item !== 'string')) {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/writeScope`, message: 'writeScope must be an array of strings' });
    } else {
      writeScope = [];
      for (let itemIndex = 0; itemIndex < raw.writeScope.length; itemIndex += 1) {
        const pattern: unknown = raw.writeScope[itemIndex];
        // 带模板标记的项直接拒绝并跳过；其余项按 glob 规则归一化，非法项不进入结果。
        if (hasTemplateMarker(pattern)) {
          errors.push({ code: 'template/disallowed-field', path: `${base}/writeScope/${itemIndex}`, message: 'writeScope may not use template variables' });
          continue;
        }
        try {
          writeScope.push(normalizeRelativePath(pattern, { allowDot: false, allowGlob: true }));
        } catch (error) {
          errors.push({ code: 'path/outside-workspace', path: `${base}/writeScope/${itemIndex}`, message: errorMessage(error) });
        }
      }
    }
  }
  // 数值字段：非 number 静默回退默认值，再统一做范围检查；NaN/Infinity 会被 checkInteger 拒绝。
  const timeoutMs = typeof raw.timeoutMs === 'number' ? raw.timeoutMs : 1800000;
  checkInteger(timeoutMs, 1000, 86400000, `${base}/timeoutMs`, errors);
  const maxAttempts = typeof raw.maxAttempts === 'number' ? raw.maxAttempts : 3;
  checkInteger(maxAttempts, 1, 10, `${base}/maxAttempts`, errors);
  const backoffMs = typeof raw.backoffMs === 'number' ? raw.backoffMs : 0;
  checkInteger(backoffMs, 0, 3600000, `${base}/backoffMs`, errors);
  if (raw.freshSessionOnRetry !== undefined && typeof raw.freshSessionOnRetry !== 'boolean') {
    errors.push({ code: 'schema/type-mismatch', path: `${base}/freshSessionOnRetry`, message: 'freshSessionOnRetry must be boolean' });
  }
  let gates: GateDef[] = [];
  let manualCount = 0;
  // 至少一个 gate；至多一个 manual gate。无法形成 gate 的项被过滤掉（错误已由 validateGate 记录）。
  if (!Array.isArray(raw.gates)) {
    errors.push({ code: 'schema/missing-field', path: `${base}/gates`, message: 'gates must be a non-empty array' });
  } else if (raw.gates.length === 0) {
    errors.push({ code: 'gate/empty', path: `${base}/gates`, message: 'A stage must declare at least one gate' });
  } else {
    const parsed = raw.gates.map((gate, gateIndex) => {
      const normalized = validateGate(gate, `${base}/gates/${gateIndex}`, cwd, variables, errors);
      if (normalized?.type === 'manual') manualCount += 1;
      return normalized;
    });
    gates = parsed.filter((gate): gate is GateDef => gate !== undefined);
    // manual gate 数量按归一化结果统计；非对象/非法 type 的项不会计入，但已有对应错误。
    if (manualCount > 1) {
      errors.push({ code: 'gate/manual-multiple', path: `${base}/gates`, message: 'A stage may declare at most one manual gate' });
    }
  }
  let onSuccess: string | undefined;
  // onSuccess 只做类型检查；它必须等于紧邻下一 stage 的 id（末 stage 必须省略），由外层图校验保证。
  if (raw.onSuccess !== undefined) {
    if (typeof raw.onSuccess !== 'string') {
      errors.push({ code: 'schema/type-mismatch', path: `${base}/onSuccess`, message: 'onSuccess must be a string' });
    } else {
      onSuccess = raw.onSuccess;
    }
  }
  // 无论是否有错误都构造归一化对象（错误由外层统一决定是否通过）；可选字段仅在存在时写入。
  const normalized: StageDef = {
    id: id ?? '',
    name: name ?? '',
    prompt: prompt ?? '',
    cwd,
    timeoutMs,
    maxAttempts,
    backoffMs,
    freshSessionOnRetry: raw.freshSessionOnRetry === true,
    gates,
  };
  if (role !== undefined) normalized.role = role;
  if (agentPreset !== undefined) normalized.agentPreset = agentPreset;
  if (model !== undefined) normalized.model = model;
  if (writeScope !== undefined) normalized.writeScope = writeScope;
  if (onSuccess !== undefined) normalized.onSuccess = onSuccess;
  // 统一扫描所有“不允许模板变量”的字符串：prompt 与 artifact gate path 走 validateTemplate
  // 白名单校验，故意不在此扫描；writeScope 已在上面逐项检查；artifact 的 jsonSchema 是
  // 数据契约、不会被渲染，也不扫描。对回退默认值（如空串）扫描是无害的。
  // Scan every non-template-bearing string in the stage (prompt and artifact paths are excluded by design).
  for (const [key, value] of [
    ['id', normalized.id], ['name', normalized.name], ['role', normalized.role],
    ['agentPreset', normalized.agentPreset], ['cwd', normalized.cwd], ['onSuccess', normalized.onSuccess],
  ] as const) {
    if (typeof value === 'string') disallowedTemplateDeep(value, `${base}/${key}`, errors);
  }
  // model 的字符串字段（provider/model/reasoningEffort）同样禁止模板；数字 maxTokens 会被忽略。
  for (const [key, value] of Object.entries(normalized.model ?? {})) {
    disallowedTemplateDeep(value, `${base}/model/${key}`, errors);
  }
  // command/manual gate 的非模板字段在归一化后被扫描；artifact 的 path/jsonSchema 不在此列。
  // 注意这里枚举的是过滤后的 normalized.gates，索引可能与原始 gates 下标不同。
  for (let gateIndex = 0; gateIndex < normalized.gates.length; gateIndex += 1) {
    const gate = normalized.gates[gateIndex];
    if (!gate) continue;
    const gateBase = `${base}/gates/${gateIndex}`;
    if (gate.type === 'command') {
      disallowedTemplateDeep(gate.command, `${gateBase}/command`, errors);
      disallowedTemplateDeep(gate.cwd, `${gateBase}/cwd`, errors);
    } else if (gate.type === 'manual') {
      disallowedTemplateDeep(gate.label, `${gateBase}/label`, errors);
    }
  }
  return normalized;
}

/** YAML 解析的内部结果：成功携带 JS 值，失败携带首条错误消息。 */
type YamlParseResult = { ok: true; value: unknown } | { ok: false; message: string };

/**
 * 以受限选项解析 YAML 文本，并把所有解析异常收敛为 `{ ok: false, message }`。
 *
 * @param rawText - 已解码的 YAML 字符串（调用方负责 512 KiB 上限与 UTF-8 解码）。
 * @returns 解析结果联合类型；失败时不抛出。
 * @remarks 安全与稳定性限制：
 * - `uniqueKeys: true`：映射中出现重复键时产生解析错误，避免后写覆盖前写的歧义；
 * - `prettyErrors: false`：保持错误消息稳定，减少版本或终端相关的格式差异；
 * - 只返回 `doc.errors[0]` 的消息，不聚合全部 YAML 错误；
 * - `toJS({ maxAliasCount: 100 })`：限制别名展开次数，缓解 alias bomb 或指数展开型 DoS；
 * - 512 KiB 大小上限由调用方 `validateWorkflowSource` 在解析前检查，本函数不检查；
 * - warnings 被忽略；解析成功不代表结构合法，结构由后续校验负责。
 */
function parseYaml(rawText: string): YamlParseResult {
  try {
    // 重复键视为错误；关闭 prettyErrors 以保持错误文本稳定。
    const doc = parseDocument(rawText, { uniqueKeys: true, prettyErrors: false });
    if (doc.errors.length > 0) {
      // 只取首条错误：ValidationIssue 只携带一条 invalid-yaml 消息。
      return { ok: false, message: doc.errors[0]?.message ?? 'Invalid YAML' };
    }
    // 限制别名展开次数（默认 100），防止构造指数级膨胀的别名图。
    const value: unknown = doc.toJS({ maxAliasCount: 100 });
    return { ok: true, value };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}

/**
 * 解析并校验一份工作流 YAML 定义，返回归一化结果及哈希。
 *
 * 校验管线（顺序即代码执行顺序）：
 * 1. 将输入编码为字节，计算字节级 `sourceHash`；检查类型与 512 KiB 上限（超出即返回
 *    `schema/too-large`，不再解析）；
 * 2. `parseYaml` 受限解析（重复键拒绝、别名展开上限 100）；解析失败返回
 *    `schema/invalid-yaml`；
 * 3. 根必须是普通对象；严格检查顶层未知字段、`schemaVersion === 1`、`id`（格式及与
 *    `fileName` 的一致性）、`name`、`description`、`version`（整数 ≥ 1）；
 * 4. 校验并归一化 `inputs`，据此生成模板变量白名单；
 * 5. 校验每个 stage 及其 gate/model（见 `validateStage`/`validateGate`），随后检查 stage
 *    id 唯一性以及 P0 线性阶段图：非末 stage 的 `onSuccess` 必须等于紧邻下一 stage 的 id，
 *    末 stage 必须省略 `onSuccess`；
 * 6. 扫描顶层 name/id/description 等非模板字段中的 `{{`；
 * 7. 若 `workspaceRoot` 非空且存在 stage：逐 stage 检查宿主依赖项——cwd 存在且为工作区
 *    内目录、artifact 路径以 `sample` 替换占位符后做真实路径/符号链接解析、command gate
 *    cwd 存在且为目录、model override 是否受支持、agentPreset 是否可由 `checkPreset`
 *    解析、角色文件 `.dsh-plugin-workflow/roles/<role>.md` 是否可读（≤512 KiB）并记录
 *    哈希/内容/路径；
 * 8. 若已收集到任何错误，返回 `{ ok: false, errors, sourceHash }`；否则组装规范化
 *    `WorkflowDefinitionV1`，计算 `definitionHash` 并返回定义、两种哈希及角色信息。
 *
 * 哈希语义：
 * - `sourceHash = sha256:<raw bytes>`：对输入原始字节（string 按 UTF-8）计算。注释、空白、
 *   排版、YAML 写法变化都会改变它；用于审计/展示源文件内容，不参与信任键；
 * - `definitionHash = sha256(canonicalJson(definition))`：对归一化后的定义做递归键排序的
 *   规范 JSON 再哈希。语义相同但注释/排版不同的定义得到相同值；不包含角色内容/哈希/路径，
 *   也不包含 sourceHash。调用方（engine）用 definitionHash + roleHashes 等构造信任键，并用
 *   definitionHash 做 `expectedDefinitionHash` 比对。
 *
 * 失败语义：
 * - 业务校验错误全部累积在 `errors`（`{ code, path, message }`）中返回，不抛异常；仅输入
 *   类型、大小、YAML 解析、根非对象这些前置门槛会提前返回单条错误，其余阶段尽量收集全部
 *   问题（未知字段、模板、图、路径、preset、model 支持、角色读取）；
 * - 文件系统与 `checkPreset` 错误都被捕获并转为路径/引用类错误；`checkPreset` 抛出的消息
 *   会拼进 preset 错误；
 * - 本函数体中唯一的显式 `throw` 是内部不变量检查（errors 为空却缺少必需标量），正常情况
 *   下不可达。
 *
 * 返回结构（`ValidationResult`，定义见 types.ts）：
 * - 成功：`ok=true`、`errors=[]`、`definition`（归一化定义）、`definitionHash`、
 *   `sourceHash`、`roleHashes`、`roleContents`、`rolePaths`；
 * - 失败：`ok=false`、`errors`（已收集的全部问题）、`sourceHash`；不返回 definition 与
 *   角色信息。
 *
 * 信任绑定由调用方完成：本函数只返回定义与哈希，不读取也不写入信任存储，不决定是否信任。
 *
 * @param options - 见 `ValidateWorkflowSourceOptions`。
 * @returns `Promise<ValidationResult>`；成功时含归一化定义、definitionHash、sourceHash、
 *   roleHashes/roleContents/rolePaths；失败时含 errors 与 sourceHash（不返回定义与角色信息）。
 * @throws {Error} 仅内部不变量被破坏时抛出（`Validated definition is missing required
 *   scalar fields`）；正常校验失败不会抛出。
 * @remarks 依赖宿主的第 7 步在 `workspaceRoot` 为空或 `stages` 为空时整体跳过，此时角色
 *   映射为空，且不校验 cwd、artifact 路径、gate cwd、role、preset 与 model 支持。角色文件
 *   按 role 去重：读取成功一次后缓存到结果；读取失败不写入缓存，后续引用同一 role 的
 *   stage 会再次尝试并各自报错。角色内容由 engine 暂存于内存并在 `startRun` 时写入运行
 *   快照，不进入 definition/definitionHash。
 */
export async function validateWorkflowSource({
  workspaceRoot,
  rawText,
  fileName,
  checkPreset,
  supportsModelOverride = true,
}: ValidateWorkflowSourceOptions): Promise<ValidationResult> {
  const errors: ValidationIssue[] = [];
  // 字节级 sourceHash：Buffer 原样使用，string 按 UTF-8 编码；失败结果也会携带它。
  const rawBytes = Buffer.isBuffer(rawText) ? rawText : Buffer.from(rawText, 'utf8');
  const sourceHash = `sha256:${digest(rawBytes).slice(7)}`;
  // 防御性类型检查：为让失败结果也带 sourceHash，它位于哈希计算之后；类型签名内
  // （string | Buffer）不会走到失败分支，绕过类型传入 null/undefined 等可能在 Buffer.from
  // 处先抛错。
  if (typeof rawText !== 'string' && !Buffer.isBuffer(rawText)) {
    return { ok: false, errors: [{ code: 'schema/type-mismatch', path: '/', message: 'Workflow source must be text' }], sourceHash };
  }
  // 512 KiB 字节上限：超限直接失败，不解析 YAML；恰好 512 KiB 允许。
  if (rawBytes.byteLength > 512 * 1024) {
    return {
      ok: false,
      errors: [{ code: 'schema/too-large', path: '/', message: 'Workflow definition exceeds 512 KiB' }],
      sourceHash,
    };
  }
  // YAML 解析限制见 parseYaml；仅取首条解析错误消息。
  const parsed = parseYaml(rawBytes.toString('utf8'));
  if (!parsed.ok) {
    return {
      ok: false,
      errors: [{ code: 'schema/invalid-yaml', path: '/', message: parsed.message }],
      sourceHash,
    };
  }
  const source = parsed.value;
  // 根必须是映射对象；数组、标量、null 都直接失败（后续字段检查都基于对象）。
  if (!isPlainObject(source)) {
    return {
      ok: false,
      errors: [{ code: 'schema/type-mismatch', path: '/', message: 'Workflow definition must be a mapping' }],
      sourceHash,
    };
  }
  // 严格顶层字段白名单；未知字段先于其他字段检查记录。
  checkUnknownKeys(source, TOP_KEYS, '', errors);
  if (!('schemaVersion' in source)) {
    errors.push({ code: 'schema/missing-field', path: '/schemaVersion', message: 'Missing required field: schemaVersion' });
  } else if (source.schemaVersion !== 1) {
    errors.push({ code: 'schema/type-mismatch', path: '/schemaVersion', message: 'schemaVersion must be 1' });
  }
  const id = requireString(source, 'id', '', errors);
  if (id !== undefined && !ID_PATTERN.test(id)) {
    errors.push({ code: 'schema/type-mismatch', path: '/id', message: 'id must match ^[a-z][a-z0-9-]{0,63}$' });
  }
  // 提供 fileName 时校验 id 与文件名一致：去掉末尾 .yaml/.yml（大小写不敏感）后须完全相等。
  // 这便于按 id 定位文件并避免定义与文件名混淆；fileName 可省略（如内存校验）。
  if (id !== undefined && fileName !== undefined) {
    const expected = fileName.replace(/\.ya?ml$/i, '');
    if (id !== expected) {
      errors.push({ code: 'schema/id-filename-mismatch', path: '/id', message: `Definition id must match file name ${expected}` });
    }
  }
  const name = requireString(source, 'name', '', errors);
  if (source.description !== undefined && typeof source.description !== 'string') {
    errors.push({ code: 'schema/type-mismatch', path: '/description', message: 'description must be a string' });
  }
  // version 必须是 ≥1 的整数（无上限）；缺失与类型错误使用不同错误码。
  if (!('version' in source)) {
    errors.push({ code: 'schema/missing-field', path: '/version', message: 'Missing required field: version' });
  } else if (!Number.isInteger(source.version) || (source.version as number) < 1) {
    errors.push({ code: 'schema/type-mismatch', path: '/version', message: 'version must be an integer >= 1' });
  }
  // 只做结构校验；归一化后的 inputs 键（仅定义为对象的输入）用于构造模板白名单。
  const inputs = validateInputs(source.inputs, errors);
  const inputKeys = Object.keys(inputs);
  const variables = variableWhitelist(inputKeys);
  let stages: (StageDef | undefined)[] = [];
  if (!Array.isArray(source.stages)) {
    errors.push({ code: 'schema/missing-field', path: '/stages', message: 'stages must be a non-empty array' });
  } else {
    // 阶段数 1–32；即使超限仍继续逐 stage 校验以累积错误。
    if (source.stages.length === 0 || source.stages.length > 32) {
      errors.push({ code: 'schema/type-mismatch', path: '/stages', message: 'stages must contain between 1 and 32 items' });
    }
    stages = source.stages.map((stage, index) => validateStage(stage, index, variables, errors));
    // id 必须唯一；缺失/非字符串 id 的 stage 已被归一化为 ''，格式非法的字符串 id 则保留
    // 原值参与比较，因此可能与其他错误同时出现。
    const ids = stages.map((stage) => stage?.id).filter((value): value is string => typeof value === 'string');
    if (new Set(ids).size !== ids.length) {
      errors.push({ code: 'schema/type-mismatch', path: '/stages', message: 'Stage ids must be unique' });
    }
    // P0 阶段图是严格线性链：按数组顺序逐一检查 onSuccess 指向紧邻下一个 stage。
    stages.forEach((stage, index) => {
      if (!stage) return;
      const isLast = index === stages.length - 1;
      if (isLast) {
        // 末 stage 必须省略 onSuccess（不能指向任何后续/自身 stage）。
        if (stage.onSuccess !== undefined) {
          errors.push({ code: 'graph/non-linear', path: `/stages/${index}/onSuccess`, message: 'The last stage must omit onSuccess' });
        }
      } else {
        // 非末 stage 必须声明 onSuccess，且必须等于紧邻下一 stage 的 id。
        // 若目标完全不存在报 ref/stage-not-found；存在但不是紧邻下一 stage 报 graph/non-linear。
        const expectedNext = stages[index + 1]?.id;
        if (stage.onSuccess === undefined) {
          errors.push({ code: 'graph/non-linear', path: `/stages/${index}/onSuccess`, message: 'A non-terminal stage must declare onSuccess' });
        } else if (stage.onSuccess !== expectedNext) {
          if (!ids.includes(stage.onSuccess)) {
            errors.push({ code: 'ref/stage-not-found', path: `/stages/${index}/onSuccess`, message: `Unknown stage: ${stage.onSuccess}` });
          } else {
            errors.push({ code: 'graph/non-linear', path: `/stages/${index}/onSuccess`, message: `P0 requires onSuccess to name the immediately following stage (${expectedNext})` });
          }
        }
      }
    });
  }
  // 顶层元数据同样禁止模板变量；name/id 仅当为字符串时扫描（description 若为非字符串，
  // disallowedTemplateDeep 对非字符串是 no-op，类型错误已在上方记录）。
  if (source.description !== undefined) disallowedTemplateDeep(source.description, '/description', errors);
  if (typeof name === 'string') disallowedTemplateDeep(name, '/name', errors);
  if (id !== undefined) disallowedTemplateDeep(id, '/id', errors);

  // 角色信息按 role 去重：内容/哈希/路径只在成功读取后写入结果；不放入 definition。
  const roleHashes: RoleHashes = {};
  const roleContents: RoleContents = {};
  const rolePaths: RolePaths = {};
  // 以下检查依赖真实工作区/宿主适配器；workspaceRoot 为空或没有 stage 时整体跳过
  // （纯静态校验模式，roleHashes/roleContents/rolePaths 保持为空）。
  if (workspaceRoot && stages.length > 0) {
    for (const stage of stages) {
      if (!stage) continue;
      // indexOf 依赖对象引用；stages 中每个成功项都是 validateStage 新建的独立对象，
      // 用于在跳过 undefined 项时仍得到与原始数组一致的 stage 下标。
      const stageIndex = stages.indexOf(stage);
      // stage.cwd 一律归一化为工作区相对路径（默认 '.'），这里验证它在工作区内且确实是目录。
      if (stage.cwd !== undefined) {
        try {
          const info = await isDirectoryInside(workspaceRoot, stage.cwd);
          if (!info.isDirectory) {
            errors.push({ code: 'path/not-found', path: `/stages/${stageIndex}/cwd`, message: `Stage cwd is not an existing directory: ${stage.cwd}` });
          }
        } catch (error) {
          errors.push({ code: 'path/outside-workspace', path: `/stages/${stageIndex}/cwd`, message: errorMessage(error) });
        }
      }
      for (let gateIndex = 0; gateIndex < stage.gates.length; gateIndex += 1) {
        const gate = stage.gates[gateIndex];
        if (!gate) continue;
        const gateBase = `/stages/${stageIndex}/gates/${gateIndex}`;
        if (gate.type === 'artifact') {
          try {
            // artifact gate：把模板占位符替换为 sample 后再做一次真实路径/符号链接边界检查；
            // 不要求目标已存在（exists=false 也合法）。真实输入值在运行时渲染后会再次校验。
            const sample = gate.path.replace(TEMPLATE_PATTERN, 'sample');
            await resolveInsideWorkspace(workspaceRoot, sample);
          } catch (error) {
            errors.push({ code: 'path/outside-workspace', path: `${gateBase}/path`, message: errorMessage(error) });
          }
        } else if (gate.type === 'command') {
          try {
            // command gate：cwd（未声明时继承 stage cwd）必须是已存在的工作区目录，与运行时一致。
            const info = await isDirectoryInside(workspaceRoot, gate.cwd ?? stage.cwd);
            if (!info.isDirectory) {
              errors.push({ code: 'path/not-found', path: `${gateBase}/cwd`, message: `Gate cwd is not an existing directory: ${gate.cwd}` });
            }
          } catch (error) {
            errors.push({ code: 'path/outside-workspace', path: `${gateBase}/cwd`, message: errorMessage(error) });
          }
        }
      }
      // model override 检查也放在宿主循环内：仅当 workspaceRoot 非空时才会执行。
      if (stage.model && !supportsModelOverride) {
        errors.push({ code: 'model/unsupported', path: `/stages/${stageIndex}/model`, message: 'This host adapter does not support per-stage model overrides' });
      }
      // checkPreset 的异常不向外抛：把异常消息作为原因转为 preset/unresolvable。
      if (stage.agentPreset !== undefined && typeof checkPreset === 'function') {
        let resolved = false;
        let reason = 'preset is unavailable';
        try {
          resolved = await checkPreset(stage.agentPreset);
        } catch (error) {
          reason = errorMessage(error);
        }
        if (!resolved) {
          errors.push({ code: 'preset/unresolvable', path: `/stages/${stageIndex}/agentPreset`, message: `Agent preset cannot be resolved: ${stage.agentPreset} (${reason})` });
        }
      }
      // 角色文件固定位于 `.dsh-plugin-workflow/roles/<role>.md`；role 已通过 INPUT_PATTERN，
      // 只含小写字母/数字/连字符，不存在路径穿越风险。读取上限 512 KiB。
      if (stage.role !== undefined && !(stage.role in roleHashes)) {
        const rolePath = path.posix.join('.dsh-plugin-workflow', 'roles', `${stage.role}.md`);
        try {
          const role = await readWorkspaceFile(workspaceRoot, rolePath, { maxBytes: 512 * 1024 });
          // 读取成功才缓存：同一角色只读一次；roleHashes 参与调用方信任绑定。
          roleHashes[stage.role] = role.sha256;
          roleContents[stage.role] = role.text;
          rolePaths[stage.role] = role.relative;
        } catch (error) {
          // 读取失败不写入缓存：后续引用同一角色的 stage 会再次尝试并各自报一条错误。
          errors.push({ code: 'ref/role-not-found', path: `/stages/${stageIndex}/role`, message: `Role file is unavailable: ${rolePath} (${errorMessage(error)})` });
        }
      }
    }
  }
  // 收集到的所有问题（结构、图、路径、引用、preset、model 支持）统一在此失败返回；不抛异常。
  if (errors.length > 0) {
    return { ok: false, errors, sourceHash };
  }
  // 过滤掉结构非法的 stage 后组装最终定义；到此 errors 为空，所有必需标量应已合法。
  const validStages = stages.filter((stage): stage is StageDef => stage !== undefined);
  // 不变量：errors 为空却缺少必需标量，说明校验逻辑存在内部缺陷（正常输入不可达）。
  if (id === undefined || name === undefined || typeof source.version !== 'number') {
    throw new Error('Validated definition is missing required scalar fields');
  }
  const definition: WorkflowDefinitionV1 = {
    schemaVersion: 1,
    id,
    name,
    ...(typeof source.description === 'string' ? { description: source.description } : {}),
    version: source.version,
    inputs,
    stages: validStages,
  };
  // definitionHash 仅基于归一化定义（canonicalJson 递归排序对象键），不包含 sourceHash、
  // 角色哈希/内容/路径，也不包含被拒绝的未知字段。
  const definitionHash = digest(canonicalJson(definition));
  // 成功结果额外携带角色哈希/内容/路径：roleHashes 供调用方信任绑定，roleContents 供
  // engine 在 startRun 时写入运行快照，rolePaths 为角色文件的工作区相对路径；均不属于 definition。
  return {
    ok: true,
    errors: [],
    definition,
    definitionHash,
    sourceHash,
    roleHashes,
    roleContents,
    rolePaths,
  };
}

/**
 * 返回工作区插件数据目录的本地路径：`<root>/.dsh-plugin-workflow`。
 *
 * @param root - 工作区根路径（字符串拼接，不要求存在）。
 * @returns 使用平台原生分隔符的路径。
 * @remarks 仅做 `path.join`，不做任何校验、规范化或存在性检查；当前仓库内没有其他文件
 *   引用它，保留为便利/兼容导出。
 */
export function workflowDirectory(root: string): string {
  return path.join(root, '.dsh-plugin-workflow');
}
