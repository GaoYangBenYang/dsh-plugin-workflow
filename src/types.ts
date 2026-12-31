/**
 * dsh-plugin-workflow 的共享类型契约（Host 侧唯一类型源）。
 *
 * 本文件同时服务四类消费者，任何字段变更都会跨边界传播，务必谨慎：
 * 1. Host 状态机（src/engine.ts）与门禁/会话适配层：描述 Run → Stage → Attempt → Gate 的运行时状态；
 * 2. 持久化存储（src/store.ts）：`StoreState` 会以 JSON 写入 Host 专属状态文件（默认 `$DSH_HOME/dsh-plugin-workflow/state.json`），
 *    因此这里出现的所有持久化字段都必须可 JSON 序列化，不能放函数、Map/Set、类实例或循环引用；
 * 3. RPC 读模型与工作台（src/rpc.ts、client.ts）：`RunViewRecord`、`RunDetail`、`DefinitionItem` 等是跨进程/HTTP 边界返回给客户端的视图，
 *    与存储模型刻意分离（例如剔除 workspaceRoot 与角色正文）；
 * 4. DSH 宿主适配边界（src/session-adapter.ts、src/dsh.ts）：`SessionAdapter`、`SessionEvent` 等描述 DSH 暴露的最小能力集合。
 *
 * 约定：
 * - 版本字段：工作流定义与 Stage Result 使用 `schemaVersion: 1`；`StoreState.schemaVersion` 同为 1，不匹配时旧状态文件会被视为损坏并备份回退。
 *   `WorkflowDefinitionV1.version` 是作者维护的语义版本号，不参与存储迁移；真正的身份由 `definitionHash` 决定。
 * - 时间：所有持久化记录中的 `*At` 字段以及 `AuditEntry.time`、`retryAt`、`trustedAt` 等均由注入时钟 `Clock.now()` 生成的 ISO 8601 UTC 字符串（`nowIso()`，毫秒精度），
 *   与 `SessionEvent.seq` 这类会话内单调序号是两套不同坐标系，不能用时间排序替代 seq 边界。
 * - 哈希：`definitionHash`、`sourceHash`、角色/文件/审计哈希统一采用 `sha256:<64 位小写十六进制>` 的 `digest()` 形式；ID 使用 `newId(prefix)` 生成。
 * - 视图/存储分离：`RunRecord` 是权威存储模型；`RunViewRecord` 通过 `Omit` 剔除本机绝对路径 `workspaceRoot` 与角色正文 `roles`，不得把二者补回读模型。
 * - 错误：面向调用方的失败以 `WorkflowError` 的稳定 `code` 表达；跨 RPC/命令幂等表时序列化为 `SerializedWorkflowError`。
 * - 严格 TypeScript：不得用显式 `any` 或类型检查绕过注释绕过这里的类型；扩字段时同步检查 JSON 持久化、RPC 与工作台读取方。
 */

// ============================================================================
// 1. JSON 与校验基础类型
// ============================================================================

/**
 * JSON 可序列化基础类型。
 * 用于约束 YAML 中的 JSON Schema 声明、持久化 payload 等“必须能无损通过 JSON 往返”的数据；
 * 类型层面无法排除 `undefined` 与 `NaN`，调用方仍需保证传入值可被 `JSON.stringify` 稳定表示。
 */
export type JsonPrimitive = string | number | boolean | null;
/** 任意 JSON 值：原始值、数组或字符串键对象；用于 `jsonSchema` 等内联 JSON 数据。 */
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
/** JSON 对象：键为字符串、值为 `JsonValue`；注意它不是任意 `Record<string, unknown>`，不能放入函数或 undefined。 */
export type JsonObject = { [key: string]: JsonValue };

/**
 * 单条校验/证据问题。
 * - `code`：稳定的机器可读错误码，常见命名空间有 `schema/*`、`template/*`、`path/*`、`ref/*`、`graph/*`、`model/*`、`preset/*`
 *   以及工件门失败时的 `artifact/*`；UI 与测试应匹配 code，不要依赖 message 文案。
 * - `path`：JSON-Pointer 风格的位置（如 `/stages/0/gates/1/path`、`/artifacts/0`），根位置为 `/`；
 *   用于 YAML 定义校验、Stage Result 校验与 `GateEvidence.errors`。
 * - `message`：面向人的说明，语言与措辞可能随实现调整。
 */
export interface ValidationIssue {
  /** 稳定错误码；调用方据此决定提示与修复动作。 */
  code: string;
  /** JSON-Pointer 风格定位路径；根位置为 `/`。 */
  path: string;
  /** 人类可读的错误说明（不保证跨版本逐字稳定）。 */
  message: string;
}

/**
 * 工作流输入声明（P0 仅支持 `type: 'text'` 的字符串输入）。
 * - `label`：工作台展示名，校验后保证非空。
 * - `required`：必填时为 true；缺少输入且没有 `default` 会以 `input/invalid` 拒绝启动。
 * - `default`：可选默认值；必填输入不允许同时声明 default（校验报 `schema/type-mismatch`），且 default 必须匹配 `pattern`。
 * - `pattern`：可选正则源串（最长 256 字符），对最终解析出的值做 `RegExp.test`；非法正则在定义校验期报错。
 *
 * 运行时（`runs.start`）会把输入解析成字符串表并写入 `RunRecord.inputs`：可选输入缺省为空字符串，
 * 单值最长 100000 字符，未知键报 `input/invalid`；解析后的值可通过模板变量 `{{input.<key>}}` 进入 prompt 与工件门路径。
 */
export interface InputDef {
  /** P0 固定为 `text`；其它类型在校验期被拒绝。 */
  type: 'text';
  /** 工作台展示名（非空）。 */
  label: string;
  /** 是否必填；与 `default` 互斥（required 为 true 时不得声明 default）。 */
  required: boolean;
  /** 可选默认值；仅在调用方未提供该输入时使用。 */
  default?: string;
  /** 可选正则源串（最长 256 字符），对解析后的值及 default 生效。 */
  pattern?: string;
}

/**
 * 阶段级模型覆盖，写入 `StageDef.model` 并在会话创建/空白会话恢复时传给 DSH。
 * 仅当宿主 `SessionAdapter.supportsModelOverride` 为 true 时允许出现，否则定义校验报 `model/unsupported`。
 * - `provider` / `model`：必填非空字符串，字段名与 `SessionController.selectModel` 请求一致，工作流不解析其含义。
 * - `reasoningEffort`：可选字符串，语义由 DSH/模型提供方解释，工作流透传。
 * - `maxTokens`：可选生成 token 上限，校验范围为 1..10,000,000 的整数。
 * 模型只在会话仍为空白（没有 user/message 事件）时应用或重放；一旦有用户消息，`ensureModel` 不会切换模型。
 */
export interface ModelOverride {
  /** 模型提供方 id（非空）。 */
  provider: string;
  /** 模型 id（非空）。 */
  model: string;
  /** 可选推理强度设置，原样透传给 DSH。 */
  reasoningEffort?: string;
  /** 可选最大生成 token 数；由模型宿主解释。 */
  maxTokens?: number;
}

/**
 * 工件门：检查工作区内的文件是否存在、是普通文件，并可选校验 JSON Schema。
 * - `path`：工作区相对 POSIX 路径，支持模板变量 `{{run.id}}`、`{{attempt}}`、`{{input.<key>}}`；
 *   禁止绝对路径、`..` 与通配符；定义校验会用样例值检查渲染后路径不会逃逸工作区。
 * - `jsonSchema`：可选 JSON Schema（对象形式）；存在时读取文件并按 schema 校验（普通工件读取上限 16 MiB，规范 Stage Result 上限 1 MiB）。
 * - 若渲染后的 path 恰好等于规范 Stage Result 路径
 *   `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json`，Host 会自动按严格 Stage Result v1 规则校验，
 *   并把解析后的 `stageResult` 快照写入证据（此时无需再显式声明 jsonSchema）。
 */
export interface ArtifactGate {
  /** 判别字段：工件门。 */
  type: 'artifact';
  /** 工件的工作区相对 POSIX 路径，可含受支持的模板变量。 */
  path: string;
  /** 可选 JSON Schema；对文件内容（解析为 JSON 后）或规范 Stage Result 再做校验。 */
  jsonSchema?: JsonObject;
}

/**
 * 命令门：在限定目录下用非交互式 shell 执行声明命令，退出码为 0 且未超时才通过。
 * - `command`：原样交给 shell 的字符串（Windows 使用 `%ComSpec%`/cmd.exe，其它平台 `/bin/sh`）；禁止模板变量。
 *   用户信任定义即意味着允许在本机执行该命令与后续门禁命令。
 * - `cwd`：工作区相对 POSIX 目录；YAML 可省略，规范化时默认取所属阶段的 cwd，因此此类型中必填；禁止模板变量，
 *   必须位于工作区内且为已存在目录。
 * - `timeoutMs`：超时毫秒数，默认 600000（10 分钟），校验范围 1000..3600000；超时会终止子进程并记 `command/timeout`。
 * 证据中的 `cwd` 记录相对路径；stdout+stderr 捕获上限由 `WorkflowConfig.gateOutputBytes` / `GateRunner.maxOutputBytes` 决定，
 * 输出先后经字节截断、脱敏与字符截断。
 */
export interface CommandGate {
  /** 判别字段：命令门。 */
  type: 'command';
  /** 交给 shell 执行的命令文本（不做模板替换）。 */
  command: string;
  /** 命令工作目录（工作区相对 POSIX 路径）；省略时会归一化为所属阶段 cwd。 */
  cwd: string;
  /** 超时毫秒数，范围 1000..3600000，默认 600000。 */
  timeoutMs: number;
}

/**
 * 人工门：暂停自动推进，等待用户在工作台明确批准或拒绝。
 * - `label`：展示给审批人的说明，非空，禁止模板变量。
 * - 每个阶段最多一个 manual gate（否则 `gate/manual-multiple`）；同一阶段内所有自动门禁总是先评估并通过后，
 *   才会请求人工审批。拒绝必须提供 feedback（`gate/feedback-required`），反馈进入下一 Attempt 的 RetryContext/prompt。
 */
export interface ManualGate {
  /** 判别字段：人工门。 */
  type: 'manual';
  /** 人工审批项的展示说明（非空）。 */
  label: string;
}

/** 三类门禁的判别联合，以 `type` 字段区分；`StageDef.gates` 的数组顺序即评估顺序。 */
export type GateDef = ArtifactGate | CommandGate | ManualGate;
/** 门禁类型字面量：`artifact` | `command` | `manual`。 */
export type GateType = GateDef['type'];

/**
 * 阶段定义（通过校验并归一化后的形态，保存在 `WorkflowDefinitionV1.stages` 与运行快照中）。
 * 所有字段都会进入 `definitionHash`，因此修改任意值都需要重新确认信任。
 *
 * 字段语义：
 * - `id`：阶段唯一标识，`^[a-z][a-z0-9-]{0,63}$`，同时用作 `RunRecord.stages` 的键与产物路径片段。
 * - `name`：展示名，非空。
 * - `role`：可选角色名（与输入 id 同规则），引用 `.dsh-plugin-workflow/roles/<role>.md`；角色正文在校验时读取并做哈希，
 *   启动 Run 时快照进 `RunRecord.roles`，用于 prompt 注入与审计绑定。
 * - `agentPreset`：可选 DSH Agent Preset id；校验期经 `SessionAdapter.checkPreset` 检查（不可用报 `preset/unresolvable`）。
 * - `model`：可选的阶段级模型覆盖，见 `ModelOverride`。
 * - `prompt`：阶段任务模板，非空；仅支持 `{{run.id}}`、`{{attempt}}`、`{{input.<key>}}` 三类变量，
 *   运行时由 `renderTemplate` 渲染，并附加执行契约、角色、输入、上游交接、写入边界与门禁清单。
 * - `cwd`：阶段工作目录，工作区相对 POSIX 路径，默认 `.`；必须是已存在目录且禁止模板变量。
 * - `writeScope`：可选写入范围声明（归一化后的工作区相对 glob 数组）。仅写入 prompt 供 Agent 与人工审阅，
 *   Host 不做沙箱强制；`undefined` 表示未声明，`[]` 表示期望不修改任何工作区文件。
 * - `timeoutMs`：阶段超时毫秒数，默认 1800000（30 分钟），校验范围 1000..86400000；
 *   计时起点是 prompt 被受理的时间（`AttemptRecord.acceptedAt`），不是创建会话的时间。超时后进入 `waiting_attention`，不自动重试。
 * - `maxAttempts`：自动尝试上限，默认 3，校验范围 1..10；仅当已开始尝试数小于该值时才自动安排重试。
 *   人工 `stages.retry` 不受此上限约束，但必须提供非空 reason 并留下审计。
 * - `backoffMs`：自动重试退避毫秒数，默认 0，范围 0..3600000；其绝对时间持久化为 `RunRecord.retryAt`，Host 重启后仍遵守。
 * - `freshSessionOnRetry`：默认 false。为 true 时每次尝试都新建会话；为 false 时复用该阶段最近一次会话
 *   （首次尝试、尚无会话或上次会话创建失败除外）。
 * - `gates`：至少一个门禁，最多一个 manual；顺序即评估顺序，自动门禁全部通过后才轮到人工门禁。
 * - `onSuccess`：仅非末尾阶段声明，且必须指向紧随其后的阶段（P0 只支持线性单链）；末尾阶段必须省略。
 *   阶段成功后 Host 把它设为下一个 `currentStageId`，未声明时整条 Run 进入 `succeeded`。
 */
export interface StageDef {
  /** 阶段 id；工作流内唯一，`^[a-z][a-z0-9-]{0,63}$`。 */
  id: string;
  /** 阶段展示名（非空）。 */
  name: string;
  /** 可选角色名；对应角色文件 `.dsh-plugin-workflow/roles/<role>.md`。 */
  role?: string;
  /** 可选 DSH Agent Preset id；不可用时定义校验失败。 */
  agentPreset?: string;
  /** 可选阶段级模型覆盖；宿主不支持时定义校验失败。 */
  model?: ModelOverride;
  /** 阶段任务 prompt 模板（非空）；允许模板变量且会注入执行契约与门禁说明。 */
  prompt: string;
  /** 阶段工作目录（工作区相对 POSIX 路径，默认 `.`），必须存在。 */
  cwd: string;
  /** 可选写入范围声明（glob 数组，仅供 prompt 提示与审阅，不是沙箱）；未声明时整体省略。 */
  writeScope?: string[];
  /** 阶段超时毫秒数，从 prompt 被受理的时刻起算。 */
  timeoutMs: number;
  /** 自动尝试次数上限（1..10）；人工重试不计入此上限。 */
  maxAttempts: number;
  /** 自动重试退避毫秒数（≥0），持久化到 RunRecord.retryAt。 */
  backoffMs: number;
  /** 重试时是否强制新建会话；false 表示尽量复用阶段最近会话。 */
  freshSessionOnRetry: boolean;
  /** 门禁定义列表（非空，最多一个 manual）；顺序即评估顺序。 */
  gates: GateDef[];
  /** 成功后的下一阶段 id；仅非末尾阶段声明，且必须紧邻其后。 */
  onSuccess?: string;
}

/**
 * 工作流定义 v1（通过校验后的规范化语义模型）。
 * - `schemaVersion`：固定 1；其它值被拒绝（`schema/type-mismatch`）。
 * - `id`：定义标识，`^[a-z][a-z0-9-]{0,63}$`，必须与 YAML 文件名（去掉扩展名）一致（否则 `schema/id-filename-mismatch`）；
 *   工作区布局为 `.dsh-plugin-workflow/workflows/<id>.yaml`。
 * - `name`：展示名（非空）；`description`：可选说明。
 * - `version`：作者维护的版本号（整数 ≥ 1），仅用于展示/审计；身份与信任绑定的是 `definitionHash`，不会因手工改版本号自动失效。
 * - `inputs`：输入声明表，最多 32 个，键须匹配 `^[a-z][a-z0-9-]{0,31}$`。
 * - `stages`：1..32 个线性阶段；`stages[0]` 是唯一入口，后续通过每个阶段的 `onSuccess` 串联。
 *
 * `definitionHash = digest(canonicalJson(definition))`（语义哈希，与 YAML 排版/注释无关）；
 * `sourceHash` 是原始 YAML 字节的哈希；信任记录绑定 `definitionHash + roleHashes`。启动 Run 时会保存整份定义快照，
 * 因此后续改文件不影响已启动 Run 的语义。
 */
export interface WorkflowDefinitionV1 {
  /** 定义 schema 版本，固定为 1。 */
  schemaVersion: 1;
  /** 定义 id，须与文件名 `<id>.yaml` 一致。 */
  id: string;
  /** 定义展示名（非空）。 */
  name: string;
  /** 可选说明文本。 */
  description?: string;
  /** 作者维护的语义版本号（整数 ≥ 1）；展示用，不参与哈希身份比较。 */
  version: number;
  /** 输入声明表；键为输入 id（`^[a-z][a-z0-9-]{0,31}$`），最多 32 项。 */
  inputs: Record<string, InputDef>;
  /** 线性阶段列表（1..32 项），顺序即执行顺序。 */
  stages: StageDef[];
}

/**
 * 定义校验结果（判别联合，以 `ok` 区分）。
 * - 成功：`errors` 恒为空元组 `[]`，并返回规范化后的 `definition`、语义哈希 `definitionHash`、源文件哈希 `sourceHash`
 *   以及角色三张映射（哈希、正文、路径）。
 * - 失败：只返回 `errors` 与 `sourceHash`（即使 YAML 解析失败也会返回源字节哈希），不会返回定义或哈希。
 *   调用方应整体拒绝加载/信任/启动，而不是只处理第一条错误。
 * 两个分支都带 `sourceHash`，便于工作台在“仅注释/排版变化”时提示源哈希变化而无需重新信任。
 */
export type ValidationResult =
  | {
      /** 校验通过。 */
      ok: true;
      /** 成功分支恒为空数组（元组类型，便于直接赋值给 errors: [] 的条目）。 */
      errors: [];
      /** 规范化后的工作流定义。 */
      definition: WorkflowDefinitionV1;
      /** 语义定义哈希：`digest(canonicalJson(definition))`，格式 `sha256:<64 hex>`。 */
      definitionHash: string;
      /** 原始 YAML 字节的哈希（`sha256:<64 hex>`），用于展示与审计，不参与信任绑定。 */
      sourceHash: string;
      /** 角色名 → 角色文件内容哈希（仅包含实际引用且成功读取的角色）。 */
      roleHashes: RoleHashes;
      /** 角色名 → 角色文件正文（UTF-8 文本）。 */
      roleContents: RoleContents;
      /** 角色名 → 角色文件工作区相对路径。 */
      rolePaths: RolePaths;
    }
  | {
      /** 校验失败（读取/解析/语义/引用等任一问题）。 */
      ok: false;
      /** 发现的全部校验问题。 */
      errors: ValidationIssue[];
      /** 原始 YAML 字节的哈希（即使解析失败也会提供）。 */
      sourceHash: string;
    };

/** 角色名 → 角色文件内容的 `sha256:<hex>` 哈希（键只包含定义中实际引用且成功读取的角色）。 */
export type RoleHashes = Record<string, string>;
/** 角色名 → `.dsh-plugin-workflow/roles/<role>.md` 的原始 UTF-8 文本；用于 Run 启动时写入 `RunRecord.roles` 快照并注入 prompt。 */
export type RoleContents = Record<string, string>;
/** 角色名 → 工作区相对 POSIX 路径（固定为 `.dsh-plugin-workflow/roles/<role>.md`）；用于展示与审计。 */
export type RolePaths = Record<string, string>;

/**
 * 阶段结果自报状态。它只是 Agent 的交接声明，不构成门禁通过或阶段成功的证据：
 * - `success`：自报完成；
 * - `partial`：自报部分完成；
 * - `blocked`：自报受阻。
 * 工作台会显著提示 partial/blocked，但阶段是否成功仍只由 Host 门禁决定。
 */
export type StageResultStatus = 'success' | 'partial' | 'blocked';

/**
 * Stage Result v1：Agent 写入规范路径 `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json`
 * 的 JSON 契约；Host 读取时按严格形状校验，未知字段直接拒绝（`schema/unknown-field`）。
 * - `schemaVersion`：固定 1。
 * - `status`：见 `StageResultStatus`，仅作声明。
 * - `summary`：非空字符串，最长 16000 字符。
 * - `artifacts`：工作区相对 POSIX 路径数组；校验时逐项确认不会逃逸工作区（不要求文件此刻存在）。
 *   门禁通过后其值会与通过的工件门路径合并进 `StageRunRecord.artifacts`。
 * - `commits`：可选，提交哈希列表；每项须为 7–64 位小写十六进制。
 * - `openIssues`：必填的未决问题列表（可为空数组）。
 * - `requestedReview`：可选，请求复核的条目列表。
 * 各数组最多 256 项，单条字符串非空且不超过 4000 字符；总文件大小上限 1 MiB（`validateStageResultFile` 默认值）。
 */
export interface StageResultV1 {
  /** 结果 schema 版本，固定为 1。 */
  schemaVersion: 1;
  /** Agent 自报状态；不直接决定阶段成败。 */
  status: StageResultStatus;
  /** 完成摘要（非空，≤16000 字符）。 */
  summary: string;
  /** 产物路径列表（工作区相对 POSIX 路径，最多 256 项）。 */
  artifacts: string[];
  /** 可选提交哈希列表（7–64 位小写十六进制）。 */
  commits?: string[];
  /** 未决问题列表（必填，可为空数组，最多 256 项）。 */
  openIssues: string[];
  /** 可选复核请求列表。 */
  requestedReview?: string[];
}

// ============================================================================
// 2. 门禁执行契约（Host 门禁循环与可替换的 GateExecutor 之间的接口）
// ============================================================================

/**
 * 门禁失败摘要。
 * - `code`：稳定错误码（如 `artifact/missing`、`artifact/not-file`、`artifact/schema-failed`、`artifact/invalid-json`、
 *   `command/spawn-failed`、`command/timeout`、`command/cwd-missing`、`gate/rejected`）；
 * - `message`：面向人的说明。
 */
export interface GateErrorInfo {
  /** 稳定失败码；客户端/测试按 code 分支。 */
  code: string;
  /** 可读失败说明。 */
  message: string;
}

/**
 * JSON Schema 校验问题（来自 Ajv）。
 * - `path`：实例路径（Ajv `instancePath`，无前缀时归一化为 `/`）；
 * - `message`：Ajv 的可读问题描述；
 * - `keyword`：触发问题的 JSON Schema 关键字（如 `required`、`type`、`additionalProperties`）。
 */
export interface GateSchemaIssue {
  /** 实例路径（JSON-Pointer 风格，根为 `/`）。 */
  path: string;
  /** 可读问题描述。 */
  message: string;
  /** 触发校验失败的关键字（若 Ajv 提供）。 */
  keyword?: string;
}

/**
 * 门禁证据：由 GateExecutor 产出、由引擎写入 `GateResult.evidence`，并以其摘要进入审计。
 * 它是“工件/命令/人工决策的快照 + 校验结论”，所有字段按门禁类型可选；读取方不能假设某字段必然存在。
 * 注意：`output`/`feedback` 等自由文本可能含敏感信息；进入审计时引擎会再经 `safeAuditSummary` 脱敏/截断，
 * 完整 evidence 只保存在 Host 状态中，不写入工作区运行目录。
 * @remarks 字段按门禁类型可选；命令输出是截断/脱敏后的诊断文本，不是完整日志。
 */
export interface GateEvidence {
  /** 工件门渲染后的工作区相对 POSIX 路径；命令/人工门通常不设置。 */
  path?: string;
  /** 工件文件大小（字节）；在成功 stat/读取工件后提供，部分校验失败路径可能不填。 */
  bytes?: number;
  /** 工件内容摘要，格式 `sha256:<64 hex>`；把产物内容绑定到门禁证据与下游交接。 */
  sha256?: string;
  /** 门禁失败摘要；规范 Stage Result 校验失败时伴随 `errors`，JSON Schema 失败时伴随 `schemaErrors`，其它失败通常只有本条。 */
  error?: GateErrorInfo;
  /** 规范 Stage Result 形状/路径校验失败时的详细问题（`schema/*`、`path/*`、`artifact/*` 等）。 */
  errors?: ValidationIssue[];
  /** 声明了 `jsonSchema` 且校验失败时的 Ajv 问题列表。 */
  schemaErrors?: GateSchemaIssue[];
  /** 规范 Stage Result 通过严格校验后的 Host 侧快照，用于下一阶段交接；仅规范路径的工件门会填充。 */
  stageResult?: StageResultV1;
  /** 门禁评估耗时（毫秒）；由 GateRunner 计时，引擎侧的前置失败（如 cwd 不存在）可能不提供。 */
  durationMs?: number;
  /** 命令门执行的原始命令文本。 */
  command?: string;
  /** 命令门工作目录的工作区相对 POSIX 路径（不是本机绝对路径，供展示/审计）。 */
  cwd?: string;
  /** 子进程退出码；启动失败、被信号终止或未运行时为 null。 */
  exitCode?: number | null;
  /** 终止子进程的信号名（如 `SIGKILL`）；正常退出时为 null。 */
  signal?: string | null;
  /** 是否因超时被终止；超时时 `ok` 必为 false 且 `error.code` 为 `command/timeout`。 */
  timedOut?: boolean;
  /** 本次命令门的超时配置（毫秒）。 */
  timeoutMs?: number;
  /** 捕获的 stdout/stderr 合并字节是否超过 `GateRunner.maxOutputBytes` 而被截断（字节级上限，不是最终 8000 字符上限）。 */
  outputTruncated?: boolean;
  /** 脱敏并截断（最多 8000 字符）后的 stdout/stderr 合并输出，用于诊断；不是完整日志。 */
  output?: string;
  /** 人工门决策者（当前实现固定为 `user`）；自动门不设置。 */
  actor?: string;
  /** 人工门批准/拒绝时填写的反馈（拒绝时必填；已 trim 并截断到 4000 字符）。 */
  feedback?: string;
  /** 人工门在定义中的展示标签（决策时回填）。 */
  label?: string;
  /**
   * 评估代数（可选）。当前实现只在 `GateResult.generation` 上维护代数，`GateEvidence` 中不会写入该字段；
   * 若未来写入，应与所属 `GateResult.generation` 一致，读取方不应依赖其存在。
   */
  generation?: number;
}

/**
 * 门禁评估结果。`ok` 是唯一判定位（true 通过 / false 不通过），`evidence` 是写入 `GateResult.evidence` 的证据快照。
 * 约定：预期内的门禁失败（文件缺失、schema 不符、命令非零退出/超时等）应正常返回 `{ ok: false, evidence }`，而不是抛出异常；
 * `GateRunner` 即如此实现。引擎在 artifact/command 分支也会兜底 catch 自定义 executor 的异常并转成 `ok: false` 的 outcome，
 * 但兜底错误码按分支使用固定回退值（`path/outside-workspace` / `command/cwd-invalid`），因此 executor 仍应避免抛出、以保留准确证据。
 */
export interface GateOutcome {
  /** 门禁是否通过；只有 true 才允许继续后续门禁或阶段。 */
  ok: boolean;
  /** 证据快照；失败时至少应带 `error`（或 `errors`/`schemaErrors`）以便诊断。 */
  evidence: GateEvidence;
}

/**
 * 工件门执行请求。
 * - `workspaceRoot`：已解析的工作区根绝对路径；执行器必须只在该根内解析 `gatePath`，不能信任模板渲染后的路径。
 * - `gatePath`：模板渲染并做逃逸检查后的工作区相对 POSIX 路径。
 * - `jsonSchema`：定义中声明的 JSON Schema（若有）；由执行器按 schema 校验工件内容。
 * - `canonicalResult`：仅当 `gatePath` 等于规范 Stage Result 路径时为 true；此时执行器应额外按 Stage Result v1
 *   严格校验，并把规范化快照写入 `GateEvidence.stageResult`。
 */
export interface GateArtifactRequest {
  /** 工作区根绝对路径（已真实解析）。 */
  workspaceRoot: string;
  /** 工件的工作区相对 POSIX 路径（已按模板渲染）。 */
  gatePath: string;
  /** 可选的 JSON Schema 声明。 */
  jsonSchema?: JsonObject;
  /** 是否为规范 Stage Result 路径；true 时启用 Stage Result v1 严格校验与快照。 */
  canonicalResult?: boolean;
}

/**
 * 命令门执行请求。
 * - `command`：要执行的 shell 命令（原样）。
 * - `cwd`：已解析并验证位于工作区内的绝对工作目录。
 * - `relativeCwd`：展示/证据用的工作区相对 POSIX 路径，不得用于启动进程。
 * - `timeoutMs`：毫秒超时；执行器须在超时后终止进程并返回 `ok: false`、`timedOut: true` 与 `command/timeout` 错误。
 */
export interface GateCommandRequest {
  /** 交给 shell 的命令文本。 */
  command: string;
  /** 已解析的绝对工作目录（工作区内）。 */
  cwd: string;
  /** 工作区相对 POSIX 路径，仅用于展示与证据记录。 */
  relativeCwd: string;
  /** 超时毫秒数。 */
  timeoutMs: number;
}

/**
 * 门禁执行器抽象：默认实现是 `GateRunner`（本地文件/命令），测试可注入替身。
 * 两个方法都应把可预期失败表达为 `ok: false` 的证据结果，而不是抛出；返回值会被引擎持久化为门禁结论。
 * 同一门禁可能因恢复/重跑被再次调用（契约要求评估可重复执行，尤其命令门必须可重复运行）；
 * 执行器不得读取工作区外的文件或执行未声明的副作用。
 */
export interface GateExecutor {
  /** 评估工件门：存在性、普通文件、可选 JSON Schema 与规范 Stage Result 校验。 */
  evaluateArtifact(request: GateArtifactRequest): Promise<GateOutcome>;
  /** 执行命令门：在 `cwd` 下运行 `command`，退出码 0 且未超时才算通过。 */
  runCommand(request: GateCommandRequest): Promise<GateOutcome>;
}

// ============================================================================
// 3. 运行状态与记录（Run → Stage → Attempt → GateResult）
// ============================================================================

/**
 * Run 顶层状态：
 * - `queued`：已创建并持久化，后台驱动尚未推进第一阶段（通常只存在于启动命令落盘后的瞬间）。
 * - `running`：正在推进阶段、等待 Agent 回合完成或评估自动门禁。
 * - `waiting_user`：当前阶段的人工门禁待审批；只有该状态允许 `gates.approve` / `gates.reject`。
 * - `paused`：用户暂停；不打断已在运行的 Agent 回合，恢复时按阶段实际状态重新计算为 running/waiting_user/failed。
 * - `failed`：当前阶段失败、需要人工处理，或已超过自动重试上限；仍持有工作区锁，可通过 `stages.retry` 或 `cancel` 离开。
 * - `succeeded`：所有阶段通过门禁且末尾阶段没有 onSuccess（终态，释放工作区锁）。
 * - `cancelled`：用户取消（终态，释放工作区锁）。
 * 同一工作区同时只允许一个非终态 Run（queued/running/waiting_user/paused/failed 都属于活跃集合）。
 */
export type RunStatus = 'queued' | 'running' | 'waiting_user' | 'paused' | 'failed' | 'succeeded' | 'cancelled';
/**
 * 阶段/尝试状态（同时用于 `StageRunRecord.status` 与 `AttemptRecord.status`，多数转换中二者同步）：
 * - `pending`：尚未开始（Run 创建时为所有阶段预置的初始状态）。
 * - `creating`：已预分配 attemptId/requestId/sessionId，正在按预分配 sessionId 创建或确认会话。
 * - `dispatching`：会话已就绪，正在计算/持久化派发基线（baselineSeq、promptDigest、promptMarker）并发送 prompt。
 * - `running`：prompt 已受理（或经会话日志对账确认已受理），等待当前 Attempt 的回合结束。
 * - `waiting_gate`：当前回合正常结束，正在/等待评估门禁（人工门禁待审批时 Run 为 `waiting_user`）。
 * - `retry_wait`：自动重试已排期（`RunRecord.retryAt` 与 `StageRunRecord.pendingRetry` 同时存在），等待退避到期。
 * - `waiting_attention`：需要人工介入（回合异常结束、阶段超时、会话不可用、派发结果未知、驱动异常等），不会自动重试。
 * - `succeeded` / `failed` / `cancelled`：终态，分别表示全部门禁通过、失败、被用户取消。
 */
export type StageStatus =
  | 'pending'
  | 'creating'
  | 'dispatching'
  | 'running'
  | 'waiting_gate'
  | 'retry_wait'
  | 'waiting_attention'
  | 'succeeded'
  | 'failed'
  | 'cancelled';
/**
 * 单个门禁评估结果状态：
 * - `pending`：已持久化评估意图但尚无结论（自动门禁执行中，或人工门禁等待用户决定）。
 *   恢复时仍为 pending 的自动门禁会被标为 `stale` 并以新 generation 重新评估；人工门禁的 pending 保留等待用户。
 * - `stale`：旧评估已作废（如 Host 重启或重评前的未完成评估）；绝不能当作通过，只会触发新的评估或等待重评。
 * - `passed`：评估通过（`ok: true`）；人工批准也记为 passed。
 * - `failed`：评估失败（`ok: false`）；人工拒绝也记为 failed。
 */
export type GateResultStatus = 'pending' | 'stale' | 'passed' | 'failed';

/**
 * 一次 Attempt 的失败记录（用于 `AttemptRecord.failure`、`StageRunRecord.failure` 与 `RetryContext.previousFailure`）。
 * - `phase`：写入时的阶段/环节标签（如 `create`、`dispatch`、`turn`、`timeout`、`reconcile`，驱动异常时可能为当时的 stage 状态如 `running`）；
 *   门禁失败、人工拒绝、取消或超上限失败产生的 `AttemptFailure` 可能省略该字段。会话创建失败时 `phase === 'create'`
 *   是“需要重新确认/创建会话”的判据之一。
 * - `code`：稳定失败码（如 `session/create-failed`、`session/prompt-failed`、`session/unknown`、`session/unavailable`、
 *   `turn/<kind>`、`stage/timeout`、`gate-failed`、`gate-rejected`、`engine/error`）。
 * - `message`：已截断（通常 ≤2000 字符）的可读说明。
 * - `at`：ISO UTC 时间。
 * - `reason`：仅异常回合结束（`turn/end` 的 `reason.kind !== 'completed'`）时记录 DSH 的结构化 reason；其它失败不设置。
 */
export interface AttemptFailure {
  /** 失败环节标签（可选，见类型说明）。 */
  phase?: string;
  /** 稳定失败/错误码。 */
  code: string;
  /** 可读失败说明（通常已截断）。 */
  message: string;
  /** 失败发生时间（ISO UTC）。 */
  at: string;
  /** 异常回合结束时的原始结构化 reason；其它失败不设置。 */
  reason?: unknown;
}

/**
 * 下一次 Attempt 的上下文：在自动重试、人工重试或人工拒绝后生成，先持久化在 `StageRunRecord.pendingRetry`
 * （自动重试）或直接随新 Attempt 存入 `AttemptRecord.retryContext`，并渲染进下一次 Attempt 的 prompt（Retry context 段）。
 * - `reason`：触发原因，取值如 `gate-failed`、`gate-rejected`、`manual-retry`，兜底自动重试为 `retry`。
 * - `feedback`：给下一次尝试的修复说明（人工重试来源为 `reason` 去空白；人工拒绝来源为审批 feedback，决策时已 trim 并截断到 4000 字符；
 *   自动门禁失败为固定提示）；审计中的审批反馈摘要会另行脱敏/截断。
 * - `failedAttempt`：触发本次重试的 Attempt 编号。
 * - `previousFailure`：上一次失败记录，可能为空。
 * - `at`：上下文生成时间（ISO UTC）。
 */
export interface RetryContext {
  /** 重试原因代码（`gate-failed` / `gate-rejected` / `manual-retry` / `retry`）。 */
  reason: string;
  /** 给下一次尝试的修复说明，会渲染进 prompt。 */
  feedback: string;
  /** 触发重试的 Attempt 编号。 */
  failedAttempt: number;
  /** 上一次失败记录；可能为空。 */
  previousFailure?: AttemptFailure | null;
  /** 生成时间（ISO UTC）。 */
  at: string;
}

/**
 * 某个 Attempt 内、某个门禁索引的评估记录。`attempt.gateResults` 按 `gateIndex` 升序保存，每个 gateIndex 仅一条记录；
 * 重新评估时原地覆盖（generation 递增），旧评估的异步结果依据 `gateEvaluationId` 不匹配而被丢弃，不能覆盖新状态。
 * - `gateIndex`：对应 `StageDef.gates` 的 0 起始下标（UI/提示中展示为 `gateIndex + 1`）。
 * - `type`：门禁类型副本，便于不查定义即可展示。
 * - `gateEvaluationId`：本次评估的全局唯一标识，格式 `<runId>:<stageId>:<attempt>:<gateIndex>:<generation>`；
 *   引擎先持久化该 id 再执行门禁，回写结果、人工决策与审计都按它定位，防止迟到/重复结果覆盖新状态。
 * - `generation`：同一 gateIndex 的评估代数，从 1 开始；每次重新发起评估（如 pending 被标 stale 后恢复重跑）递增。
 * - `status`：见 `GateResultStatus`。
 * - `ok`：最终判定，`passed` 为 true、`failed` 为 false；`pending`/`stale` 时为 null。
 * - `startedAt` / `finishedAt`：评估开始与得出最终结论的 ISO UTC 时间；`staleAt` 为被标 stale 的时间。
 * - `actor` / `feedback` / `decidedAt`：仅人工门禁决策时写入（actor 当前固定为 `user`；拒绝时 feedback 必填）。
 * - `failure`：门禁失败摘要；当前实现主要记录人工拒绝（`gate/rejected`），自动门禁失败详情在 `evidence.error`/`evidence.errors`。
 * - `evidence`：门禁证据快照，见 `GateEvidence`。
 */
export interface GateResult {
  /** 在阶段 `gates` 数组中的 0 起始下标。 */
  gateIndex: number;
  /** 门禁类型副本。 */
  type: GateType;
  /** 评估唯一 id：`<runId>:<stageId>:<attempt>:<gateIndex>:<generation>`。 */
  gateEvaluationId: string;
  /** 同一 gateIndex 的评估代数，从 1 开始，重评时递增。 */
  generation: number;
  /** 当前评估状态，见 `GateResultStatus`。 */
  status: GateResultStatus;
  /** 最终判定；pending/stale 时 null，passed 时 true，failed 时 false。 */
  ok: boolean | null;
  /** 本次评估开始时间（ISO UTC）。 */
  startedAt?: string;
  /** 本次评估得出结论的时间（ISO UTC）。 */
  finishedAt?: string;
  /** 被标记为 stale 的时间（ISO UTC）。 */
  staleAt?: string;
  /** 人工门决策者（当前固定 `user`）。 */
  actor?: string;
  /** 人工门决策反馈（批准时可为空串；拒绝时必填）。 */
  feedback?: string;
  /** 人工门决定时间（ISO UTC）。 */
  decidedAt?: string;
  /** 门禁失败摘要（当前实现用于人工拒绝）。 */
  failure?: GateErrorInfo;
  /** 门禁证据快照。 */
  evidence?: GateEvidence;
}

/**
 * 单次 Attempt 记录：一次“派发 prompt + 等待回合 + 门禁验收”的完整周期。重试会创建新的 Attempt（编号递增且不复用），
 * 旧 Attempt 保留在 `StageRunRecord.attemptRecords` 中供审计与 UI 回看。
 * - `attemptId`：Attempt 唯一 id（`att_...`）。
 * - `attempt`：阶段内从 1 递增的编号，用于规范 Stage Result 路径中的 `attempt-<n>` 与模板变量 `{{attempt}}`。
 * - `stageId`：所属阶段 id。
 * - `sessionId`：本 Attempt 使用的会话；复用阶段会话时与之前 Attempt 相同，新建时为预分配的 `ses_wf_...`。
 * - `requestId`：本 Attempt 预分配并持久化的 DSH prompt 幂等键（`req_...`）。同一 Attempt 的派发重发/恢复对账必须复用它，
 *   新 Attempt 才生成新 requestId。它也编码进 prompt 首行标记，用于在会话事件日志中定位本次任务消息。
 * - `status`：Attempt 当前状态（语义同 `StageStatus`，通常跟随 `StageRunRecord.status`）。
 * - `baselineSeq`：派发准备时记录的前置最大事件 `seq`（空会话为 -1），作为本次 Attempt 的事件边界；只有 `seq > baselineSeq`
 *   且带本 Attempt prompt 标记的用户消息、随后的 turn/start 与匹配 turn/end 才归属本 Attempt。写入前为 null
 *   （写入后即使消息重发/恢复对账也保持不变）。
 * - `promptDigest`：完整渲染后 prompt 文本的 `digest()`（`sha256:<hex>`），用于审计派发内容；首次派发准备时与 baselineSeq 一起写入，之前为 null。
 * - `promptMarker`：prompt 首行任务标记 `[workflow-task <runId>/<stageId>/<attemptId>/<requestId>]`；用于确认 prompt 是否受理
 *   及关联后续回合。旧数据可能缺失，恢复对账时会按同规则重新生成。
 * - `acceptedAt`：prompt 被受理（或由日志对账确认已受理）的 ISO UTC 时间；阶段超时从此时间起算；未受理前为 null。
 * - `endSeq`：匹配到的 `turn/end` 事件 seq；回合尚未正常结束时为 null。
 * - `turn`：匹配回合的编号（取自 turn/start 或 turn/end 的 `data.turn`）；未知时为 null。
 * - `createdAt` / `updatedAt`：创建与最近更新时间（ISO UTC）。
 * - `finishedAt`：进入成功/失败/取消终态的时间；`failedAt`：失败路径写入的时间（create/dispatch 等部分路径设置，
 *   其它失败可能只写 finishedAt），读取方应以 `failure` 判断失败。
 * - `failure`：最近一次失败记录，见 `AttemptFailure`。
 * - `gateResults`：本 Attempt 的门禁评估结果，按 gateIndex 升序；初始为空数组。
 * - `retryContext`：本 Attempt 若不是首次尝试，记录触发它的重试上下文（人工/自动原因与反馈），会渲染进 prompt；首次尝试不设置。
 */
export interface AttemptRecord {
  /** Attempt 唯一 id（`att_...`）。 */
  attemptId: string;
  /** 阶段内 Attempt 编号（从 1 开始）。 */
  attempt: number;
  /** 所属阶段 id。 */
  stageId: string;
  /** 本 Attempt 使用的 DSH 会话 id。 */
  sessionId: string;
  /** 本 Attempt 的 prompt 幂等键（`req_...`），编码进 prompt 标记。 */
  requestId: string;
  /** Attempt 当前状态。 */
  status: StageStatus;
  /** 派发前的事件基线 seq（空会话为 -1）；未准备派发前为 null。 */
  baselineSeq: number | null;
  /** 渲染后 prompt 的摘要（`sha256:<hex>`）；未准备派发前为 null。 */
  promptDigest: string | null;
  /** prompt 首行任务标记；旧数据可能缺失，恢复对账时按同规则重建。 */
  promptMarker?: string;
  /** prompt 被受理/对账确认受理的时间（ISO UTC）；未受理前为 null。 */
  acceptedAt: string | null;
  /** 匹配到的 turn/end 事件 seq；未正常结束为 null。 */
  endSeq: number | null;
  /** 匹配回合编号；未知为 null。 */
  turn: number | null;
  /** 创建时间（ISO UTC）。 */
  createdAt: string;
  /** 最近更新时间（ISO UTC）。 */
  updatedAt: string;
  /** 进入终态（成功/失败/取消）的时间（ISO UTC）。 */
  finishedAt?: string;
  /** 部分失败路径写入的失败时间（ISO UTC）；以 `failure` 为准判断失败。 */
  failedAt?: string;
  /** 最近一次失败记录。 */
  failure?: AttemptFailure;
  /** 本 Attempt 的门禁结果（按 gateIndex 升序，每个索引仅一条）。 */
  gateResults: GateResult[];
  /** 重试上下文（仅重试产生的 Attempt 设置），会渲染进 prompt。 */
  retryContext?: RetryContext;
}

/**
 * 单个阶段的运行记录（`RunRecord.stages` 以阶段 id 为键；Run 创建时按定义预置全部阶段，初始均为 `pending`）。
 * - `id`：阶段 id（同 `StageDef.id`）。
 * - `status`：阶段状态，见 `StageStatus`。
 * - `sessionIds`：为该阶段预分配/创建过的会话 id，按时间顺序。首次尝试插入一个；`freshSessionOnRetry` 为 true 时每次新尝试再追加；
 *   复用会话时长度不变。最近一次会话为 `sessionIds.at(-1)`。
 * - `attempts`：已开始的 Attempt 数量（也等于最新 Attempt 编号；0 表示尚未开始）；用于 `maxAttempts` 与 `targetAttempt` 校验。
 * - `attemptRecords`：按时间顺序保存的 Attempt 记录，最后一个为当前 Attempt。
 * - `artifacts`：阶段成功时汇总的产物路径（来自通过的工件门 `evidence.path` 与各门禁 `evidence.stageResult.artifacts`），去重保存。
 * - `failure`：当前阶段失败摘要或 null；成功、开始新尝试时清空，失败/取消/超时等写入。
 * - `pendingRetry`：`retry_wait` 期间待消费的自动重试上下文；新尝试开始后清空；null 表示没有排期中的重试上下文。
 */
export interface StageRunRecord {
  /** 阶段 id。 */
  id: string;
  /** 阶段状态。 */
  status: StageStatus;
  /** 该阶段分配过的会话 id 列表（按时间顺序）。 */
  sessionIds: string[];
  /** 已开始的 Attempt 数量/最新 Attempt 编号（0 表示未开始）。 */
  attempts: number;
  /** 按时间顺序的 Attempt 记录（最后一个是当前 Attempt）。 */
  attemptRecords: AttemptRecord[];
  /** 阶段成功时汇总的产物路径列表（去重）。 */
  artifacts: string[];
  /** 当前阶段失败摘要；无失败时为 null。 */
  failure: AttemptFailure | null;
  /** 排期中的自动重试上下文；无则为 null/省略。 */
  pendingRetry?: RetryContext | null;
}

/**
 * Run 启动时冻结的单个角色快照。
 * - `hash`：角色文件内容的 `sha256:<hex>`（与定义校验/信任记录中的角色哈希一致）。
 * - `content`：角色文件原始正文，仅保存在 Host 私有 `RunRecord.roles` 中用于渲染 prompt；
 *   不出现在 `RunViewRecord`/RPC 读模型中（客户端只需 `roleHashes` 校验身份，无需传输正文）。
 */
export interface RoleSnapshot {
  /** 角色文件内容哈希（`sha256:<hex>`）。 */
  hash: string;
  /** 角色文件正文（Host 私有，不进入读模型）。 */
  content: string;
}

/**
 * 一次 Run 的权威存储模型（Host 私有，不直接用于 RPC 视图；对外使用 `RunViewRecord`）。
 * 由 `runs.start` 创建并持久化在 `StoreState.runs[runId]`，此后每次状态/审计变化通过 `_touch` 同步递增 `revision` 与 `updatedAt`。
 * - `id`：Run id（`wf_...`），也是产物目录 `.dsh-plugin-workflow/runs/<runId>/...` 与审计列表 `StoreState.audits[runId]` 的归属键。
 * - `definitionId` / `definitionName` / `definitionVersion`：启动时定义的标识与展示信息快照。
 * - `definitionHash`：启动时语义哈希（`sha256:<hex>`）；`sourceHash`：启动时 YAML 源文件哈希；`roleHashes`：启动时角色哈希表。
 *   三者与 `TrustRecord` 的绑定内容对应，也是“已启动 Run 语义不随后续文件修改而变”的依据。
 * - `workspaceId` / `workspaceTitle`：所属 DSH 工作区标识与标题（title 缺失时回退为 id）。
 * - `workspaceRoot`：工作区根绝对路径，仅 Host 内部用于解析文件与门禁 cwd；RPC 视图会剔除。
 * - `definition`：通过校验的完整定义快照；驱动推进、超时/重试、门禁评估都读取它，而不是重新读 YAML。
 * - `roles`：启动时冻结的角色哈希+正文快照（供 prompt 注入）；RPC 视图会剔除，仅保留 `roleHashes`。
 * - `status`：见 `RunStatus`。
 * - `currentStageId`：当前阶段 id；始终指向存在的 `stages` 键，阶段成功后推进到 `StageDef.onSuccess`。
 * - `inputs`：解析并校验后的输入键值表（字符串；可选缺省为 `''`），键集合与定义 `inputs` 一致。
 * - `revision`：单调递增的乐观并发版本号，初始 0；每次 `_touch`（状态与审计变更）加 1。
 *   写命令用 `expectedRevision` 做 CAS，不匹配返回 `run/revision-conflict`；审计条目的 `revision` 记录变更后的值。
 * - `createdAt` / `updatedAt`：ISO UTC 创建时间与最近变更时间（每次 `_touch` 同步更新 updatedAt）。
 * - `failure`：Run 级失败摘要（阶段 id、尝试号、错误码、消息）或 null；成功、开始新尝试、自动重试排期（非暂停时）等会清空。
 * - `retryAt`：自动重试的绝对时间（ISO UTC）；存在排期中重试时非 null（通常在 retry_wait 期间，暂停不会清除），
 *   重试开始/失败/取消/成功时清空；Host 重启后仍据此等待。
 * - `pausedFrom`：暂停前的 RunStatus（仅 `running` 或 `waiting_user`）；未暂停时为 null，恢复时据此并结合阶段实况重算目标状态。
 * - `stages`：阶段 id → `StageRunRecord`；Run 创建时按定义预置全部阶段（初始 `pending`）。
 * @remarks Host 私有存储模型；对外返回前必须经 `_publicRun` 转成 `RunViewRecord`，不要直接序列化本类型。
 */
export interface RunRecord {
  /** Run id（`wf_...`）。 */
  id: string;
  /** 定义 id 快照。 */
  definitionId: string;
  /** 定义展示名快照。 */
  definitionName: string;
  /** 定义版本号快照（作者维护值）。 */
  definitionVersion: number;
  /** 定义语义哈希快照（`sha256:<hex>`）。 */
  definitionHash: string;
  /** YAML 源文件哈希快照（`sha256:<hex>`）。 */
  sourceHash: string;
  /** 角色哈希表快照（角色名 → `sha256:<hex>`）。 */
  roleHashes: RoleHashes;
  /** 所属工作区 id。 */
  workspaceId: string;
  /** 所属工作区标题（缺省回退为 id）。 */
  workspaceTitle: string;
  /** 工作区根本机绝对路径（Host 私有，RPC 视图剔除）。 */
  workspaceRoot: string;
  /** 启动时的完整定义快照（权威运行语义来源）。 */
  definition: WorkflowDefinitionV1;
  /** 启动时冻结的角色快照（角色名 → 哈希+正文；Host 私有，RPC 视图剔除）。 */
  roles: Record<string, RoleSnapshot>;
  /** Run 顶层状态，见 `RunStatus`。 */
  status: RunStatus;
  /** 当前阶段 id。 */
  currentStageId: string;
  /** 解析后的输入键值表（全部为字符串）。 */
  inputs: Record<string, string>;
  /** 乐观并发版本号，初始 0，每次状态/审计变更递增 1。 */
  revision: number;
  /** 创建时间（ISO UTC）。 */
  createdAt: string;
  /** 最近更新时间（ISO UTC），与 revision 同步变更。 */
  updatedAt: string;
  /** Run 级失败摘要；无失败时为 null，失败时写入摘要，成功/开始新尝试等会清空。 */
  failure: { stageId?: string; attempt?: number; code: string; message: string } | null;
  /** 自动重试的绝对时间（ISO UTC）；无排期中重试时为 null。 */
  retryAt: string | null;
  /** 暂停前的状态（running/waiting_user）；未暂停为 null。 */
  pausedFrom: RunStatus | null;
  /** 阶段 id → 阶段运行记录；包含定义中的全部阶段。 */
  stages: Record<string, StageRunRecord>;
}

/**
 * 暴露给工作台/RPC 的 Run 读模型：在 `RunRecord` 基础上去掉 `workspaceRoot` 与 `roles` 两个 Host 私有字段。
 * - `workspaceRoot` 是 Host 本机绝对路径，客户端只需要 `workspaceId`/`workspaceTitle`，不应把本机路径扩散到 RPC 边界；
 * - `roles` 是角色正文快照，只用于 Host 渲染 prompt（信任/审计绑定用的哈希已在 `roleHashes` 中），客户端无需也不应接收角色正文。
 * 视图是快照（引擎克隆后返回），客户端修改它不会影响 Host 状态；写操作必须带 `expectedRevision`，并以返回的新视图为准。
 */
export type RunViewRecord = Omit<RunRecord, 'workspaceRoot' | 'roles'>;

/**
 * 当前视图下允许的写操作（由引擎 `_computeActions` 根据 Run/Stage/Attempt 实时计算）。
 * 工作台应直接按这些布尔值决定按钮可用性，不要自行推断状态机；最终仍由 Host 命令校验（revision、状态、workspace 等）。
 * - `pause`：Run 为 `running` 或 `waiting_user`。
 * - `resume`：Run 为 `paused`。
 * - `cancel`：Run 尚未终结（非 `succeeded`/`cancelled`）。
 * - `retry`：Run 为 `failed`，且当前阶段为 `waiting_attention` 或 `failed`（人工重试，可超过 maxAttempts，需 reason）。
 * - `approve`：Run 为 `waiting_user` 且当前阶段为 `waiting_gate`（用于批准/拒绝人工门禁）。
 * - `openSession`：最近一次 Attempt 已有 sessionId、不是创建阶段失败，且当前阶段已越过 `pending`/`creating`
 *   （即存在可打开的阶段会话）。
 */
export interface RunActions {
  /** 是否可暂停：Run 为 running/waiting_user。 */
  pause: boolean;
  /** 是否可恢复：Run 为 paused。 */
  resume: boolean;
  /** 是否可取消：Run 尚未终结。 */
  cancel: boolean;
  /** 是否可人工重试：Run 为 failed 且当前阶段 waiting_attention/failed。 */
  retry: boolean;
  /** 是否可审批人工门禁：Run 为 waiting_user 且当前阶段 waiting_gate。 */
  approve: boolean;
  /** 是否可打开阶段会话：最近 Attempt 有可用会话且阶段不在 pending/creating。 */
  openSession: boolean;
}

// ============================================================================
// 4. 审计、信任、命令幂等与 Store 持久化模型
// ============================================================================

/**
 * 单条审计记录（哈希链节点），按归属列表追加且不应原地修改。
 * - `auditSeq`：同一列表内从 1 起始的连续序号（`appendAudit` 自动生成）；`verifyAuditChain` 要求 `auditSeq === index + 1`。
 * - `time`：ISO UTC 时间（来自注入时钟）。
 * - `runId`：归属 Run id；工作区级审计列表（`StoreState.workspaceAudits`）中使用伪 runId `workspace:<workspaceId>`。
 * - `revision`：Run 审计中为变更后的 `RunRecord.revision`（与状态变更同一次 `_touch`）；工作区审计中为该工作区审计列表自增的连续计数。
 * - `type`：事件类型（如 `run/started`、`stage/started`、`attempt/started`、`prompt/accepted`、`gate/intent`、
 *   `gate/passed`、`gate/approved`、`stage/retry-scheduled`、`run/succeeded`、`definition/trusted`）。
 * - `actor`：发起方，当前实现使用 `user`（用户命令）或 `host`（自动推进/恢复/门禁执行）。
 * - `payload`：事件附加数据，必须可 JSON 序列化；自由文本（命令输出、feedback、错误消息）应先用 `safeAuditSummary`
 *   脱敏截断，禁止写入密钥、完整 prompt 等敏感内容。
 * - `prevHash`：前一条记录的 `entryHash`；首条为 `AUDIT_GENESIS`（`sha256:` + 64 个 `0`）。
 * - `entryHash`：`digest(canonicalJson(除 entryHash 外的全部字段))`，用于校验本条内容与前向链未被篡改。
 */
export interface AuditEntry {
  /** 列表内从 1 起始的连续序号。 */
  auditSeq: number;
  /** 记录时间（ISO UTC）。 */
  time: string;
  /** 归属 Run id；工作区审计为 `workspace:<workspaceId>`。 */
  runId: string;
  /** Run 审计为变更后的 Run revision；工作区审计为列表内自增计数。 */
  revision: number;
  /** 事件类型（如 `gate/passed`、`run/succeeded`、`definition/trusted`）。 */
  type: string;
  /** 发起方：`user` 或 `host`。 */
  actor: string;
  /** 已脱敏的 JSON 安全事件数据。 */
  payload: Record<string, unknown>;
  /** 前一条记录的 `entryHash`，首条为 `AUDIT_GENESIS`。 */
  prevHash: string;
  /** 本条记录的哈希（`sha256:<64 hex>`），不含自身字段。 */
  entryHash: string;
}

/** 追加审计时调用方提供的字段（不含由 `appendAudit` 计算的 `auditSeq`、`prevHash`、`entryHash`）。 */
export interface AuditEntryInput {
  /** 记录时间（ISO UTC，通常来自 `nowIso(clock)`）。 */
  time: string;
  /** 归属 Run id（工作区审计时为伪 runId）。 */
  runId: string;
  /** 与本次状态变更对应的 revision（或工作区审计计数）。 */
  revision: number;
  /** 事件类型。 */
  type: string;
  /** 发起方（`user`/`host`）。 */
  actor: string;
  /** 已脱敏的 JSON 安全事件数据。 */
  payload: Record<string, unknown>;
}

/**
 * `runs.get` 与所有 Run 写命令的返回视图。
 * - `run`：剔除 Host 私有字段的 Run 视图（含 `revision`，供下一次 CAS 使用）。
 * - `audits`：该 Run 的完整审计链副本（按 `auditSeq` 升序），用于时间线展示与 `verifyAudit` 校验。
 * - `actions`：当前允许的操作；客户端应据此渲染按钮，并在写命令中回传 `run.revision`。
 */
export interface RunDetail {
  /** Run 的 RPC 视图（无 workspaceRoot/roles）。 */
  run: RunViewRecord;
  /** 该 Run 的完整审计链副本。 */
  audits: AuditEntry[];
  /** 当前允许的写操作。 */
  actions: RunActions;
}

/**
 * `WorkflowError` 的跨边界序列化形态（RPC 错误响应与命令幂等表）。
 * 仅包含稳定 `code`、可读 `message` 与结构化 `details`；不包含 `name`/`stack`。
 */
export interface SerializedWorkflowError {
  /** 稳定错误码（`<domain>/<reason>`）。 */
  code: string;
  /** 可读错误说明。 */
  message: string;
  /** 结构化错误上下文（必须可 JSON 序列化）。 */
  details: Record<string, unknown>;
}

/**
 * 定义信任记录：用户显式确认“这个工作区里的这个定义 + 这组角色内容”可以执行门禁命令。
 * - `workspaceId` / `definitionId`：信任归属。
 * - `definitionHash`：被信任定义的语义哈希（`canonicalJson(definition)` 的 SHA-256）。
 * - `roleHashes`：被信任定义引用角色的哈希集合；角色文本或引用集合变化都会使其失效。
 * - `trustedAt`：信任写入时间（ISO UTC）。
 * 存储键由 `digest(canonicalJson({ workspaceId, definitionId, definitionHash, roleHashes }))` 计算（见 engine `_trustKey`）；
 * 任一维度变化都会生成新键，旧信任不再匹配。撤销信任只阻止后续新 Run，不影响已启动 Run 的快照与推进。
 */
export interface TrustRecord {
  /** 工作区 id。 */
  workspaceId: string;
  /** 定义 id。 */
  definitionId: string;
  /** 被信任定义的语义哈希（`sha256:<hex>`）。 */
  definitionHash: string;
  /** 被信任定义引用的角色哈希表。 */
  roleHashes: RoleHashes;
  /** 信任写入时间（ISO UTC）。 */
  trustedAt: string;
}

/**
 * 已成功执行命令的幂等记录（`StoreState.commands[commandId]`）。
 * - `method`：RPC 方法名（如 `runs.start`、`gates.approve`）；与 `workspaceId` 一起参与 commandId 复用冲突判断。
 * - `workspaceId`：命令所属工作区（若提供）；重试时是否携带必须与首次一致，否则 `command/conflict`。
 * - `ok: true`：成功标记。
 * - `value`：首次执行返回值的 JSON 快照（克隆存入，重放时再克隆返回）。
 * - `createdAt`：首次执行完成并记录的时间（ISO UTC）。
 */
export interface CommandRecordSuccess {
  /** 首次执行的 RPC 方法名。 */
  method: string;
  /** 命令所属工作区（若首次请求提供）。 */
  workspaceId?: string;
  /** 成功标记。 */
  ok: true;
  /** 首次执行返回值的 JSON 快照。 */
  value: unknown;
  /** 记录创建时间（ISO UTC）。 */
  createdAt: string;
}

/**
 * 已知业务失败（`WorkflowError`）的幂等记录。仅 `WorkflowError` 会被持久化：非 `WorkflowError` 会回滚状态且不写命令记录，
 * 以相同 commandId 重试会重新执行。重放该记录时引擎会重新抛出同 code/message/details 的 `WorkflowError`。
 */
export interface CommandRecordFailure {
  /** 首次执行的 RPC 方法名。 */
  method: string;
  /** 命令所属工作区（若首次请求提供）。 */
  workspaceId?: string;
  /** 失败标记。 */
  ok: false;
  /** 序列化后的错误信封。 */
  error: SerializedWorkflowError;
  /** 记录创建时间（ISO UTC）。 */
  createdAt: string;
}

/** commandId 的幂等记录判别联合：成功重放 `value`，已知失败重抛 `error`。 */
export type CommandRecord = CommandRecordSuccess | CommandRecordFailure;

/**
 * Host 专属状态的完整持久化快照（`state.json` 根对象；`schemaVersion` 固定 1）。
 * - `runs`：runId → `RunRecord`。
 * - `audits`：runId → 该 Run 的追加式审计链（数组顺序即 auditSeq 顺序）。
 * - `commands`：commandId → 命令幂等记录（成功结果或已知失败信封）；重复 commandId 直接重放/重抛，不重复执行。
 * - `trusts`：trustKey → `TrustRecord`（绑定 workspaceId + definitionId + definitionHash + roleHashes）。
 * - `workspaceAudits`：workspaceId → 工作区级审计链（定义信任/撤销信任等不属于单个 Run 的事件）。
 * 整个对象必须保持 JSON 可序列化；`FileStore.load` 只校验根对象与 `schemaVersion`，并按“缺失/非对象则回退空对象”归一化五个集合，
 * 不校验深层记录形状；写入采用临时文件 + fsync + rename 原子替换，读到损坏 JSON 或版本不匹配时会备份为 `.corrupt-<ts>` 并回退空状态。
 */
export interface StoreState {
  /** 状态 schema 版本，固定为 1；不匹配会被 `FileStore.load` 视为损坏。 */
  schemaVersion: 1;
  /** runId → Run 存储记录。 */
  runs: Record<string, RunRecord>;
  /** runId → 该 Run 的审计链（按 auditSeq 升序）。 */
  audits: Record<string, AuditEntry[]>;
  /** commandId → 命令幂等记录。 */
  commands: Record<string, CommandRecord>;
  /** trustKey → 定义信任记录。 */
  trusts: Record<string, TrustRecord>;
  /** workspaceId → 工作区级审计链。 */
  workspaceAudits: Record<string, AuditEntry[]>;
}

// ============================================================================
// 5. 外部适配边界（DSH 宿主、日志、时钟、存储）与插件配置
// ============================================================================

/**
 * DSH 工作区信息（由插件通过 `workspaceRegistry` 解析）。
 * - `id`：工作区 id，Run/信任/审计的归属键。
 * - `title`：展示标题；引擎在缺省时回退为 id。
 * - `root`：主环境工作目录的绝对路径（`workspaceRegistry.environments.mainDirectory`）；所有工作流路径都相对它解析。
 * - `sessionCount`：仅 `workspaces.list` 返回，来自 `workspace.sessionIds?.length ?? 0`；解析单个工作区时通常不填。
 */
export interface WorkspaceInfo {
  /** 工作区 id。 */
  id: string;
  /** 工作区展示标题。 */
  title: string;
  /** 工作区主目录绝对路径。 */
  root: string;
  /** 可选会话数量（仅列表接口提供）。 */
  sessionCount?: number;
}

/**
 * 最小日志接口，方法全部可选（测试可传无操作对象；DSH 上下文或 console 均可）。
 * 调用方负责在消息前加 `workflow:` 前缀并只记录诊断信息；日志可能包含错误栈与本机绝对路径，仅用于 Host 诊断，
 * 不应回传客户端或写入审计（敏感自由文本进入审计前必须脱敏截断）。
 */
export interface WorkflowLogger {
  /** 一般信息日志。 */
  info?(message: string): void;
  /** 告警日志（如存储损坏回退、取消失败、驱动超时取消失败等）。 */
  warn?(message: string): void;
  /** 错误日志（如驱动失败、RPC 非业务异常、初始化失败，通常附带堆栈）。 */
  error?(message: string): void;
}

/**
 * 可注入时钟，用于确定性测试与恢复语义。
 * - `now()`：Unix 毫秒时间戳（`Date.now()` 语义），用于生成 ISO 时间与计算超时/退避。
 * - `setTimeout(callback, ms)`：返回实现相关的定时器句柄；引擎用它安排自动重试与阶段超时告警，并在 `dispose`/重排时用 `clearTimeout` 取消。
 * - `clearTimeout(handle)`：取消先前返回的句柄。`SystemClock` 会对 Node 定时器调用 `unref()`，避免残留告警阻止 Host 进程退出。
 */
export interface Clock {
  /** 当前 Unix 毫秒时间戳。 */
  now(): number;
  /** 安排延迟毫秒数后的回调，返回可传给 `clearTimeout` 的句柄。 */
  setTimeout(callback: () => void, ms: number): unknown;
  /** 取消 `setTimeout` 返回的句柄。 */
  clearTimeout(handle: unknown): void;
}

/**
 * 状态存储抽象：`load()` 返回完整 `StoreState` 快照，`save(state)` 整体替换持久化内容。
 * 实现：`MemoryStore`（测试，深拷贝隔离并统计 saves）与 `FileStore`（Host 默认，JSON 文件 + 临时文件原子替换）。
 * 契约要点：引擎在 `AsyncMutex` 内串行化状态修改与保存（初始化的首次 load 除外）；存储实现不应保留调用方对象引用
 * （`MemoryStore` 用 structuredClone，`FileStore` 序列化）。文件实现在首次加载不存在/损坏时回退空状态。
 */
export interface WorkflowStore {
  /** 读取完整状态快照；文件实现会在 ENOENT/损坏时回退空状态。 */
  load(): Promise<StoreState>;
  /** 整体保存状态快照；失败应拒绝 promise（文件实现的 rename 失败会抛 `store/write-failed`）。 */
  save(state: StoreState): Promise<void>;
}

/**
 * DSH 会话事件（`SessionAdapter.readEvents` 返回的最小结构；宿主可能附带更多字段，用索引签名兼容）。
 * 工作流只依赖以下事实：
 * - `type`：只处理 `user/message`、`turn/start`、`turn/end`；其它类型忽略。类型本身允许任意字符串以兼容宿主新增事件。
 * - `seq`：会话内单调递增序号，是 Attempt 归属边界的唯一依据（`baselineSeq`）；事件时间不用于排序。
 * - `time`：可选事件时间戳（`number`，宿主提供时才有）；当前工作流不依赖它做边界或超时判断。
 * - `data.turn`：回合编号；`turn/end` 必须与本次 `turn/start` 的回合号一致才算本 Attempt 的完成。
 * - `data.reason` / `reason.kind`：回合结束原因；只有 `kind === 'completed'` 才允许进入门禁阶段，其它值（或缺失）按异常回合处理并进入 `waiting_attention`。
 * - `data.content` / `data.message.content`：用户消息正文，可能是字符串或内容块数组；`{ type: 'text', text }` 块会被提取并以换行连接，
 *   用于查找带本 Attempt prompt 标记的消息。
 * - `data.role`：可选消息角色字段；当前流程不据此分流。
 * - 其它字段：宿主可扩展；工作流不承诺读取。
 */
export interface SessionEvent {
  /** 事件类型；工作流仅识别 `user/message`、`turn/start`、`turn/end`。 */
  type: string;
  /** 会话内单调递增的事件序号（Attempt 边界与归属依据）。 */
  seq: number;
  /** 可选事件时间戳（宿主提供；工作流不使用）。 */
  time?: number;
  /** 事件负载（各事件类型字段不同，见类型说明）。 */
  data?: {
    /** 回合编号（turn/start 与 turn/end 对应）。 */
    turn?: number;
    /** 回合结束原因；`kind === 'completed'` 为正常结束。 */
    reason?: { kind?: string; [key: string]: unknown };
    /** 可选消息角色字段。 */
    role?: string;
    /** 可选消息正文（字符串或内容块数组）。 */
    content?: unknown;
    /** 可选消息对象；其 `content` 为用户消息正文来源。 */
    message?: { content?: unknown };
    /** 宿主可扩展的其它负载字段。 */
    [key: string]: unknown;
  };
  /** 宿主可扩展的其它顶层字段。 */
  [key: string]: unknown;
}

/**
 * DSH 会话运行态（`getState` 返回；用于判断回合结束后是否真正空闲，以及取消前是否仍在执行）。
 * - `cursor`：可选事件游标（宿主提供；当前工作流不读取，事件定位使用 `seq`）。
 * - `active`：是否存在活跃 Agent 实例——DSH 对空闲的活 Agent 也会报告 true，因此不能单独用 `active` 判断空闲；
 *   仅“尽力取消”时与 `running` 一起作为是否仍需 cancel 的判据。
 * - `running`：驱动是否正在执行回合；稳定空闲要求其为 false。
 * - `queue`：待处理队列；`null`（或运行时 undefined）与空数组都表示无排队输入。
 * - `pendingInput`：待处理收件箱字符串列表；必须为空。
 * `isSessionStableIdle` 的条件是：`running === false`、queue 为空、pendingInput 为空；冷会话（active=false）同样满足。
 */
export interface SessionStateLike {
  /** 可选事件游标（当前工作流未使用）。 */
  cursor?: number;
  /** 是否存在活跃 Agent（空闲活 Agent 也为 true，不代表正在执行）。 */
  active: boolean;
  /** 驱动是否正在执行回合。 */
  running: boolean;
  /** 待处理队列；null/undefined 或空数组表示无排队输入。 */
  queue: readonly unknown[] | null;
  /** 待处理收件箱字符串列表；应为空。 */
  pendingInput: readonly string[];
}

/**
 * 创建（或复用空白）阶段会话请求。
 * - `sessionId`：预分配的 `ses_wf_...` 会话 id；同一 Attempt 的创建/恢复对账都复用该 id，保证崩溃后先确认会话是否已存在（不重复建会话）。
 * - `workspaceId` / `cwd`：DSH 0.4.0-rc.1 要求二选一；`DshSessionAdapter` 优先传 `workspaceId`（会话从工作区根开始），
 *   阶段子目录再由 `ensureCwd`（Working Directory 服务）移动到 `cwd`；两者同时给出时以 workspaceId 为准。
 * - `agentPreset`：可选 Agent Preset id（定义校验阶段已确认可用）。
 * - `model`：可选阶段模型覆盖；创建后若适配器支持会立即 selectModel，空白会话恢复时由 `ensureModel` 重放。
 */
export interface CreateSessionRequest {
  /** 预分配的会话 id（`ses_wf_...`）。 */
  sessionId: string;
  /** 所属工作区 id；与 `cwd` 二选一（适配器优先使用 workspaceId）。 */
  workspaceId?: string;
  /** 绝对工作目录；仅在未提供 workspaceId 时用于创建。 */
  cwd?: string;
  /** 可选 Agent Preset id。 */
  agentPreset?: string;
  /** 可选阶段模型覆盖。 */
  model?: ModelOverride;
}

/**
 * 发送阶段任务 prompt 的请求（必须幂等）。
 * - `sessionId`：目标阶段会话。
 * - `requestId`：DSH prompt 的幂等键，来自 `AttemptRecord.requestId`（每个 Attempt 唯一且持久化）。
 *   同一 Attempt 的派发重发/恢复对账必须复用同一个 requestId；已受理后不得用新 requestId 重复派发（引擎通过会话日志对账避免重复发送）。
 * - `text`：完整渲染后的 prompt，首行包含本 Attempt 的任务标记，用于在会话日志中定位与核对。
 */
export interface PromptSessionRequest {
  /** 目标会话 id。 */
  sessionId: string;
  /** 本次派发的幂等键（`req_...`）。 */
  requestId: string;
  /** 完整 prompt 文本（含首行任务标记与执行契约）。 */
  text: string;
}

/**
 * DSH 会话能力的窄适配层（默认实现 `DshSessionAdapter`；测试注入内存替身）。引擎在崩溃恢复后可能重复调用这些方法，
 * 因此它们必须能安全地重复探测会话/事件状态，且除明确失败外不产生重复副作用。
 * - `supportsModelOverride`：宿主是否支持 `selectModel`；false 时定义校验拒绝 `stage.model`（`model/unsupported`）。
 * - `checkPreset(id)`：Agent Preset 是否可用且未损坏；校验期调用，不可用报 `preset/unresolvable`。
 * - `hasSession(sessionId)`：会话是否存在（活会话/持久化/控制器探测）；用于创建前判断与 `sessions.open` 校验。
 * - `readEvents(sessionId)`：返回该会话完整事件快照，须按 `seq` 可比较；用于派发基线、prompt 对账与回合归属。
 * - `getState(sessionId)`：读取运行态（见 `SessionStateLike`）；正常回合结束后须达到稳定空闲才进入门禁。
 * - `create(request)`：创建或复用预分配 sessionId 的空白会话；返回宿主信息（引擎以 `hasSession` 结果为准）。
 * - `ensureModel?(sessionId, model)`：可选；仅在会话仍空白（无 user/message）时重放模型选择，用于关闭“创建成功但模型未选中即崩溃”的窗口。
 * - `ensureCwd?(sessionId, cwd)`：可选；把仍空白的工作区会话移动到阶段 cwd；已有消息时若当前 cwd 已知且不一致应报错（不允许中途迁移），
 *   当前 cwd 未知则跳过移动。
 * - `prompt(request)`：提交 prompt；须支持 `requestId` 幂等；resolve 表示受理，reject 表示结果未确认（引擎随后读日志对账，
 *   找到标记则视为已受理，确认未找到才失败，日志不可读则进入 `waiting_attention`）。
 * - `cancel(sessionId)`：请求取消当前回合（尽力而为；DSH cancel 不保证清空排队输入，引擎不依赖它清理队列）。
 */
export interface SessionAdapter {
  /** 宿主是否支持模型覆盖（`SessionController.selectModel` 存在）。 */
  supportsModelOverride: boolean;
  /** 检查 Agent Preset 是否存在且未损坏。 */
  checkPreset(id: string): Promise<boolean>;
  /** 检查预分配/已有会话是否存在。 */
  hasSession(sessionId: string): Promise<boolean>;
  /** 读取会话完整事件快照（按 `seq` 可比较）。 */
  readEvents(sessionId: string): Promise<SessionEvent[]>;
  /** 读取会话运行态。 */
  getState(sessionId: string): Promise<SessionStateLike>;
  /** 创建会话；已存在可复用空白会话时按宿主语义复用。 */
  create(request: CreateSessionRequest): Promise<unknown>;
  /** 可选：在空白会话上重新应用模型选择。 */
  ensureModel?(sessionId: string, model: ModelOverride | undefined): Promise<void>;
  /** 可选：把空白阶段会话移动到阶段 cwd（`null`/`undefined` 表示无需处理）。 */
  ensureCwd?(sessionId: string, cwd: string | null | undefined): Promise<void>;
  /**
   * 可选：确保阶段会话的展示标题为工作流约定的 `<工作流名>_<阶段名>`。
   *
   * 引擎在会话创建/确认后、派发提示词前调用一次（该步骤是 best-effort：失败只记 warning，
   * 不会让已创建的会话变成创建失败）。真实 DSH 实现通过 `sessionController.rename` 追加
   * `session/title`（source.kind='user'）事件；若会话已有用户标题（包括本插件之前写入或
   * 用户手动改名）则保持原样，避免恢复/重试时重复写入标题事件或覆盖用户改名。
   *
   * @param sessionId 已创建或复用的阶段会话 id。
   * @param title 期望标题，格式为 `${definitionName}_${stageDef.name}`。
   */
  ensureTitle?(sessionId: string, title: string): Promise<void>;
  /** 以 `requestId` 幂等地发送任务 prompt。 */
  prompt(request: PromptSessionRequest): Promise<unknown>;
  /** 请求取消会话当前执行。 */
  cancel(sessionId: string): Promise<unknown>;
}

/**
 * 插件配置（`apply(ctx, config)` 的第二参数；保留任意扩展键以向前兼容）。
 * - `stateDir`：Host 状态目录；缺省为 `$DSH_HOME/dsh-plugin-workflow`（未设置 DSH_HOME 时为 `~/.dsh/dsh-plugin-workflow`），
 *   状态文件固定为其中的 `state.json`；相对路径由 `plugin.ts` 用 `path.resolve` 解析。
 * - `gateOutputBytes`：命令门捕获 stdout+stderr 的最大字节数（默认 65536）；仅接受安全整数，否则回退默认值。
 * - `[key: string]: unknown`：其它键不参与当前逻辑，原样保留以兼容未来字段或测试注入。
 */
export interface WorkflowConfig {
  /** 可选状态目录（相对路径按进程工作目录解析）。 */
  stateDir?: string;
  /** 可选命令门输出字节上限（仅安全整数生效；默认 65536）。 */
  gateOutputBytes?: number;
  /** 其它扩展配置键。 */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Engine read-model and command request types
// ---------------------------------------------------------------------------

// 以下类型是 Engine 对 RPC 层暴露的读模型与命令参数。它们都必须是 JSON 往返安全的（经 `Response.json` / 请求体传输），
// 不包含 `workspaceRoot`、角色正文、定义快照等 Host 私有数据；读接口返回 `revision` 与 `actions`，写接口携带 `commandId`
// 幂等键与（多数情况下）`expectedRevision` CAS 条件。RPC 方法到参数类型的映射见 `src/rpc.ts` 的 `dispatchWorkflowRpc`。

/** 工作区摘要（定义列表/详情响应中的工作区信息）：`id`、`title`（缺省时回退为 id）、`root` 绝对路径。 */
export interface WorkspaceSummary {
  /** 工作区 id。 */
  id: string;
  /** 工作区展示标题（缺省回退 id）。 */
  title: string;
  /** 工作区根绝对路径。 */
  root: string;
}

/**
 * 定义列表中“无法读取或未通过校验”的条目（`DefinitionItem` 的 `ok: false` 分支）。
 * - `id`：回退为文件名去掉 `.yaml` 后缀（读取/校验失败时不采用 YAML 内的 id，且不保证满足 id 命名规则）。
 * - `fileName`：工作区 `.dsh-plugin-workflow/workflows/` 下的文件名；`relativePath` 为工作区相对 POSIX 路径。
 * - `ok: false` 与 `errors`：读取失败（如 `definition/not-found`、`definition/unreadable`、`schema/too-large`）或校验失败的问题列表。
 * - `sourceHash`：仅在读到源文件并计算哈希后存在；文件读取失败时可能缺失。
 * - `definitionHash: null`、`roleHashes: {}`、`trusted: false`、`trustInfo: null`：不可用定义没有语义哈希与信任，固定为空值。
 */
export interface DefinitionErrorItem {
  /** 定义 id 或回退的文件名（不含 `.yaml` 后缀）。 */
  id: string;
  /** 文件名（如 `design.yaml`）。 */
  fileName: string;
  /** 工作区相对 POSIX 路径（`.dsh-plugin-workflow/workflows/<fileName>`）。 */
  relativePath: string;
  /** 判别字段：条目不可用。 */
  ok: false;
  /** 读取/校验问题列表。 */
  errors: ValidationIssue[];
  /** 源 YAML 哈希（若已读取到源文件）。 */
  sourceHash?: string;
  /** 不可用定义固定为 null。 */
  definitionHash: null;
  /** 不可用定义固定为空对象。 */
  roleHashes: RoleHashes;
  /** 不可用定义固定为 false。 */
  trusted: false;
  /** 不可用定义固定为 null。 */
  trustInfo: null;
}

/**
 * 通过校验的定义条目（`DefinitionItem` 的 `ok: true` 分支）。
 * - `definition`：规范化后的语义定义；`sourceHash` / `definitionHash` / `roleHashes`：源 YAML、语义定义、角色文件哈希。
 * - `trusted`：是否存在与当前 `workspaceId + definition.id + definitionHash + roleHashes` 精确匹配的信任记录。
 * - `trustInfo`：匹配到的信任记录（含 `trustedAt`），否则为 null；仅改 YAML 注释/排版时 `definitionHash` 与 `roleHashes` 不变，
 *   `trusted` 保持 true。
 */
export interface DefinitionValidItem {
  /** 定义 id（与文件名一致）。 */
  id: string;
  /** 文件名（如 `design.yaml`）。 */
  fileName: string;
  /** 工作区相对 POSIX 路径（`.dsh-plugin-workflow/workflows/<fileName>`）。 */
  relativePath: string;
  /** 判别字段：条目可用。 */
  ok: true;
  /** 成功分支恒为空数组。 */
  errors: [];
  /** 源 YAML 字节哈希（`sha256:<hex>`）。 */
  sourceHash: string;
  /** 规范化定义的语义哈希（`sha256:<hex>`），信任绑定使用它。 */
  definitionHash: string;
  /** 引用角色的哈希表（`sha256:<hex>`），信任绑定同时覆盖它。 */
  roleHashes: RoleHashes;
  /** 规范化后的工作流定义，供工作台展示/编辑参考。 */
  definition: WorkflowDefinitionV1;
  /** 当前精确哈希组合是否已被信任。 */
  trusted: boolean;
  /** 命中信任记录时的完整记录，否则为 null。 */
  trustInfo: TrustRecord | null;
}

/** 定义条目判别联合：`ok: true` 携带可运行定义与信任状态，`ok: false` 携带校验/读取错误；按 `ok` 收窄。 */
export type DefinitionItem = DefinitionErrorItem | DefinitionValidItem;

/** `definitions.list` 响应：工作区摘要 + 按文件名排序的全部 `.yaml` 定义条目（合法与非法都列出，由 `ok` 区分）。 */
export interface DefinitionListResult {
  /** 工作区摘要。 */
  workspace: WorkspaceSummary;
  /** 定义条目列表（文件名升序）。 */
  items: DefinitionItem[];
}

/** `definitions.get` / `definitions.validate` / 信任与撤销信任命令的响应：工作区摘要 + 单个定义条目（信任命令返回重新读取后的条目）。 */
export interface DefinitionDetailResult {
  /** 工作区摘要。 */
  workspace: WorkspaceSummary;
  /** 单个定义条目。 */
  item: DefinitionItem;
}

/** `runs.list` 查询参数：`workspaceId` 可选，提供时只返回该工作区的 Run。 */
export interface RunListQuery {
  /** 可选工作区过滤条件。 */
  workspaceId?: string;
}

/**
 * Run 列表项：`runs.list` 的轻量投影，不含定义快照、阶段记录、审计、角色或本机路径等数据。
 * 列表按 `createdAt` 降序（新 Run 在前）；`currentStageId` 与 `status` 用于列表展示，写操作前应通过 `runs.get`
 * 取完整视图与最新 `revision`。
 */
export interface RunListItem {
  /** Run id（`wf_...`）。 */
  id: string;
  /** 定义 id。 */
  definitionId: string;
  /** 定义展示名。 */
  definitionName: string;
  /** 定义版本号（作者维护值）。 */
  definitionVersion: number;
  /** 所属工作区 id。 */
  workspaceId: string;
  /** Run 顶层状态。 */
  status: RunStatus;
  /** 当前阶段 id。 */
  currentStageId: string;
  /** 当前乐观并发版本号。 */
  revision: number;
  /** 创建时间（ISO UTC）。 */
  createdAt: string;
  /** 最近更新时间（ISO UTC）。 */
  updatedAt: string;
}

/** `runs.list` 响应：列表项数组（可能为空，按 createdAt 降序）。 */
export interface RunListResult {
  /** Run 列表项。 */
  items: RunListItem[];
}

/**
 * `sessions.open` 参数：定位某个阶段已创建的会话，以便工作台打开会话视图。
 * - `runId` / `stageId`：目标 Run 与阶段（stage 必须存在，否则 `stage/not-found`）。
 * - `sessionId`：可选；提供时必须是该阶段 `sessionIds` 中记录过的会话，否则返回 `session/not-created`；
 *   省略时取最近一次 Attempt 的会话，其次 `sessionIds` 最后一个。会话若已不存在返回 `session/not-found`。
 * 该命令只读，不改变 Run revision，也不要求 expectedRevision。
 */
export interface OpenSessionParams {
  /** 目标 Run id。 */
  runId: string;
  /** 目标阶段 id。 */
  stageId: string;
  /** 可选：指定该阶段曾用过的会话 id；省略取最近会话。 */
  sessionId?: string;
}

/** `sessions.open` 成功响应：确认的会话 id 与所属 Run/阶段/工作区，供客户端导航到会话视图。 */
export interface OpenSessionResult {
  /** Run id。 */
  runId: string;
  /** 阶段 id。 */
  stageId: string;
  /** 确认存在的会话 id。 */
  sessionId: string;
  /** 所属工作区 id。 */
  workspaceId: string;
}

/**
 * 所有状态变更命令共有的幂等参数。
 * `commandId`：客户端为“一次逻辑写操作”生成的唯一键（非空、最长 200 字符）。Host 将首次执行结果（成功值或 `WorkflowError` 信封，非 `WorkflowError` 不落表）
 * 持久化在 `StoreState.commands[commandId]`；同一 commandId 再次到达时直接重放（成功）或重抛（失败），不重复产生副作用。
 * 复用同一 commandId 但 `method` 或 `workspaceId` 不同会返回 `command/conflict`；commandId 是全局命名空间（跨工作区/方法），
 * 客户端应保证唯一，重试同一逻辑操作时保持不变（包括是否携带 `workspaceId`，否则会被判为冲突）。
 */
export interface CommandParams {
  /** 客户端生成的全局唯一幂等键（1..200 字符）。 */
  commandId: string;
}

/**
 * `definitions.trust` 参数：显式信任一个精确的定义版本与角色集合。
 * - `workspaceId` / `definitionId`：目标定义（读取 `.dsh-plugin-workflow/workflows/<definitionId>.yaml`）。
 * - `expectedDefinitionHash`：调用方刚校验过的语义哈希。引擎要求它必须等于当前 `definitionHash`，否则返回 `definition/hash-mismatch`
 *   （省略也会因 `undefined !== hash` 而失败）；用于避免“UI 看过的是旧版、确认时已换内容”的误信任。
 * - `commandId`：幂等键（见 `CommandParams`）。
 * 信任记录已存在时命令成功且不重复写记录/审计；成功后返回重新读取的定义详情（含匹配的 `trustInfo`）。
 */
export interface TrustDefinitionParams extends CommandParams {
  /** 目标工作区 id。 */
  workspaceId: string;
  /** 目标定义 id。 */
  definitionId: string;
  /** 预期语义哈希；信任命令中实际必填，须与当前 `definitionHash` 完全一致。 */
  expectedDefinitionHash?: string;
}

/**
 * `definitions.revokeTrust` 参数：撤销工作区 + 定义的信任记录。
 * - `expectedDefinitionHash`：可选；提供时仅撤销该哈希的信任记录；省略时撤销该 `workspaceId + definitionId` 下的全部哈希记录。
 *   每条被删除的记录都会追加一条 `definition/trust-revoked` 工作区审计。
 * 撤销只阻止后续新 Run，不影响已启动 Run 的快照与推进；成功后返回重新读取的定义条目。
 */
export interface RevokeTrustParams extends CommandParams {
  /** 目标工作区 id。 */
  workspaceId: string;
  /** 目标定义 id。 */
  definitionId: string;
  /** 可选：只撤销该语义哈希；省略则撤销该定义的全部哈希记录。 */
  expectedDefinitionHash?: string;
}

/**
 * `runs.start` 参数：启动一次新的 Run。
 * - `workspaceId` / `definitionId`：目标工作区与定义（文件 `<definitionId>.yaml`）。
 * - `expectedDefinitionHash`：可选；提供时必须等于当前定义的语义哈希，否则 `definition/hash-mismatch`（防止启动已变更的定义）；
 *   省略时只要求当前定义已信任。
 * - `inputs`：可选输入表，键必须在定义 `inputs` 中；运行时按定义逐项解析默认值/必填/长度（每值 ≤100000 字符）/正则，
 *   最终写入 `RunRecord.inputs`；未知键或非法值返回 `input/invalid`。
 * - `commandId`：幂等键；同一 commandId 重试只产生一个 Run（成功结果被重放，包括返回的 Run 视图）。
 * 其他前置条件：该工作区没有活跃 Run（`workspace/busy`）；定义校验通过（`definition/invalid`）；精确哈希+角色组合已信任（`definition/untrusted`）。
 * 成功时只创建第一阶段的运行记录，后续阶段在前置阶段通过全部门禁后惰性创建会话。
 */
export interface StartRunParams extends CommandParams {
  /** 目标工作区 id。 */
  workspaceId: string;
  /** 目标定义 id。 */
  definitionId: string;
  /** 可选：预期的语义哈希；提供时须与当前定义匹配。 */
  expectedDefinitionHash?: string;
  /** 可选：调用方提供的输入键值；缺省项使用定义默认值或空串。 */
  inputs?: Record<string, string>;
}

/**
 * 带 Run CAS 校验的写命令基参数（`runs.pause` / `runs.resume` / `runs.cancel` / `stages.retry` / `gates.approve` / `gates.reject`）。
 * - `runId`：目标 Run；不存在返回 `run/not-found`。
 * - `workspaceId`：可选；提供时要求 Run 属于该工作区，否则 `workspace/mismatch`。
 * - `expectedRevision`：客户端上次读取到的 `RunRecord.revision`（必须为整数）。引擎要求严格相等，否则返回 `run/revision-conflict`，
 *   不执行命令、不递增 revision；成功后返回的新视图携带新的 revision。用于防止重复事件或并发请求覆盖新状态。
 */
export interface RunRevisionParams extends CommandParams {
  /** 目标 Run id。 */
  runId: string;
  /** 可选：所属工作区校验；提供时须与 Run 的 workspaceId 一致。 */
  workspaceId?: string;
  /** 期望的 Run revision（整数，严格相等比较）。 */
  expectedRevision: number;
}

/**
 * `stages.retry` 参数：人工重试当前阶段。
 * - `reason`：非空原因（trim 后写入 `RetryContext.feedback`，并渲染进下一次 Attempt 的 prompt）；为空返回 `stage/reason-required`。
 * - `targetAttempt`：可选；提供时必须等于当前阶段已开始的 Attempt 数（`stage.attempts`），否则 `attempt/not-current`，
 *   防止在旧视图上误重试。
 * 仅当 Run 为 `failed` 且当前阶段为 `waiting_attention` 或 `failed` 时允许（暂停中返回 `run/paused`，其它状态 `run/not-retryable`）；
 * 人工重试不受 `maxAttempts` 限制，会开始新的 Attempt（新 attemptId/requestId，是否新会话取决于 freshSessionOnRetry 与上次创建失败）。
 */
export interface RetryStageParams extends RunRevisionParams {
  /** 人工重试原因（非空字符串）。 */
  reason: string;
  /** 可选：期望的当前 Attempt 编号；用于检测视图是否过期。 */
  targetAttempt?: number;
}

/**
 * `gates.approve` / `gates.reject` 参数：对当前人工门禁作出决定（共用此结构，由两个 RPC 方法区分批准/拒绝）。
 * - `gateIndex`：可选；提供时必须等于当前阶段唯一 manual gate 在 `gates` 中的下标，否则 `gate/not-current`。
 * - `gateEvaluationId`：可选；提供时必须等于当前待决评估的 id，否则 `gate/not-current`（防止对过期代数的门禁做决定）。
 * - `feedback`：可选反馈（trim 后截断到 4000 字符）；拒绝时必须非空，否则 `gate/feedback-required`，反馈会进入下一次尝试。
 * 仅当 Run 为 `waiting_user`、当前阶段为 `waiting_gate` 且存在待决 manual gate 时可决定；若已得相反结论返回 `gate/already-decided`，
 * 重复同一决定幂等返回当前视图（不递增 Run revision，但命令幂等表仍会记录该 commandId）。批准/拒绝都会写审计，拒绝还可能触发自动重试或失败。
 */
export interface DecideGateParams extends RunRevisionParams {
  /** 可选：期望的 manual gate 下标；提供时须与当前 manual gate 一致。 */
  gateIndex?: number;
  /** 可选：期望的当前门禁评估 id；提供时须与当前 pending 结果一致。 */
  gateEvaluationId?: string;
  /** 可选：批准/拒绝反馈；拒绝时必填。 */
  feedback?: string;
}

/**
 * DSH `session/event` 回调中的会话引用最小形态：优先 `id`，兼容旧形态 `header.id`
 * （引擎用 `session.id ?? session.header?.id` 取得会话 id）。
 */
export interface SessionReference {
  /** 会话 id（首选）。 */
  id?: string;
  /** 兼容旧形态：会话头中的 id。 */
  header?: { id?: string };
}

/** 同步或异步返回值；用于 `resolveWorkspace` / `listWorkspaces` 等允许测试注入同步替身的回调。 */
export type MaybePromise<T> = T | Promise<T>;
