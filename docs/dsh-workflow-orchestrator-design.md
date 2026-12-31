# DSH 工作流编排插件设计文档

| 项目 | 内容 |
| --- | --- |
| 状态 | Draft v0.3 |
| 日期 | 2026-12-29 |
| 目标运行版本 | DSH `0.4.0-rc.1` |
| 插件包名 | `dsh-plugin-workflow` |
| 界面显示名称（暂定） | 工作流 |
| 文档范围 | 产品定义、Host 编排架构、数据模型、Schema 契约、信任与并发策略、UI、MVP 计划 |

### 修订记录

- v0.2：初稿，产品定义、Host 编排架构、数据模型、UI 与 MVP 计划。
- v0.3：补充 P0 正式契约与校验规则（附录 A/B）；补全 Run/Stage/Attempt 状态转换、幂等键与持久化字段；补充定义信任模型、写入范围边界与同工作区并发策略；对照 DSH `0.4.0-rc.1` 修正 `SessionPromptRequest.requestId` 等接口细节；增加崩溃注入测试方案。

## 1. 摘要

`dsh-plugin-workflow` 是一个 DSH 插件，用来把多个相互独立的 Agent 会话组织成可重复执行、可观测、可恢复的工作流。

典型流程：

```text
设计 → 设计评审 → 实现 → 测试 → Code Review → 发布准备
```

每个阶段使用自己的会话和上下文。下一阶段会话**不预先创建**，而是等上一阶段执行结束并通过验收后，才由 Host 编排器按需创建、命名、加入工作区并自动发送首个任务。

插件由两部分组成：

- **Host 插件**：确定性工作流引擎，负责状态机、验收、会话生命周期和持久化。
- **Client 插件**：位于 DSH 主内容区的可视化工作台，负责展示流程、状态、证据和人工操作。

核心原则：**Agent 负责完成阶段任务，Host 插件负责决定下一步；工作流推进不依赖某个聊天模型“记得提醒”。**

## 2. 目标与非目标

### 2.1 目标

- 用 YAML 定义可版本化、可审阅的工作流。
- 每个阶段使用独立、持久化的 DSH 会话。
- 阶段完成后自动运行验收，而不是仅凭 Agent 宣称“已完成”。
- 只在真正进入下一阶段时创建下一会话；未走到的分支不产生会话。
- 支持暂停、恢复、人工审批、失败重试、取消，以及 DSH 重启后的状态恢复。
- 在 DSH 的完整主面板中提供流程可视化和操作入口。
- 阶段之间的交接以文件、提交、结构化结果和明确的接口约定为准，不默认复制完整对话历史。

### 2.2 非目标

- P0 不做跨设备同步或多人协作。
- P0 不做拖拽式工作流编辑器；先支持文件定义和只读流程图。
- P0 不做并行分支、条件分支和循环；数据模型预留这些能力。
- P0 不做“任意代码工作流”或通用 CI 替代品。
- P0 不自动提交代码、创建 PR 或部署发布，只准备发布阶段所需结果。
- 不修改 DSH 外壳与现有“插件”“自动化任务”页面。
- P0 不提供阶段级文件写入沙箱（`writeScope` 仅作声明与证据提示），也不强制隔离用户或其他会话对同一工作区的并发编辑。

## 3. 设计原则

1. **确定性编排**：推进规则由 Host 代码执行，不依赖模型遵循一段“请通知下一位”的提示。
2. **门禁驱动**：阶段回合结束只是触发验收的事件，不等于阶段成功。
3. **惰性创建**：工作流开始时只创建第一阶段会话；后续阶段在就绪时创建。
4. **会话隔离，产物共享**：会话上下文彼此独立，工作区和仓库文件共享；通过显式产物交接。
5. **持久化优先**：先记录意图和状态，再产生外部效果；所有效果具备幂等性。
6. **事件驱动**：基于已提交的会话事件和持久状态推进，不轮询界面状态。
7. **可观测**：每次状态变化记录原因、门禁证据、关联会话和错误，能够解释“为什么没有进入下一步”。
8. **最小权限**：工作流只能执行定义中声明且用户已信任的操作；客户端不能提交任意命令。

## 4. 术语

| 术语 | 定义 |
| --- | --- |
| Workflow Definition | 工作流定义：阶段、提示词、门禁、重试和转换规则。 |
| Run | 一次工作流运行，拥有独立的 `runId` 和阶段状态。 |
| Stage | 工作流中的逻辑阶段，例如 `design`、`implement`、`test`。 |
| Stage Run | 某次 Run 中一个阶段的运行实例。 |
| Attempt | 同一 Stage Run 的一次执行尝试；重试会增加尝试次数。 |
| Gate | 验收门禁：产物、命令或人工审批等判定条件。 |
| Artifact | 阶段产物：设计文档、测试报告、补丁或结构化 `result.json`。 |
| Stage Session | 承载某个阶段任务的 DSH 普通会话。 |
| Orchestrator | 运行在 Host 插件中的确定性工作流引擎。 |

## 5. 总体架构

```mermaid
flowchart TB
  subgraph Client["DSH Client（浏览器/桌面渲染进程）"]
    Nav["sidebar.panellist<br/>工作流导航入口"]
    Workbench["main[workflow]<br/>工作流工作台"]
  end

  subgraph Host["DSH Host 主进程"]
    Remote["Workflow Remote API"]
    Engine["Workflow Engine<br/>状态机与推进器"]
    Gates["Gate Runner"]
    Store[("Workflow Store<br/>定义缓存/运行状态")]
    Observer["Durable Session Event Observer"]
  end

  subgraph Runtime["DSH Session Runtime"]
    Controller["Session Controller / Agent API"]
    S1["Stage Session: design"]
    S2["Stage Session: implement"]
    S3["Stage Session: test"]
  end

  Workspace[("工作区文件系统<br/>代码与产物")]

  Nav --> Workbench
  Workbench <-->|"typed Remote methods + streams"| Remote
  Remote --> Engine
  Engine --> Store
  Engine --> Gates
  Engine --> Controller
  Controller --> S1
  Controller --> S2
  Controller --> S3
  S1 <--> Workspace
  S2 <--> Workspace
  S3 <--> Workspace
  Runtime --> Observer
  Observer --> Engine
  Gates --> Workspace
```

### 5.1 职责边界

| 组件 | 负责 | 不负责 |
| --- | --- | --- |
| Client 插件 | 页面、可视化、操作入口、状态订阅 | 直接读写存储、创建会话、执行命令 |
| Host 插件 | 状态机、会话创建与提示、门禁、持久化、恢复 | 代替模型完成阶段任务 |
| Session / Agent | 理解任务、调用工具、读写代码、产出结果 | 决定工作流下一阶段 |
| Gate Runner | 验证文件、运行受信任的检查命令、收集证据 | 相信模型自报的成功结果 |

Host 插件运行在 DSH Host 进程内，不是额外启动的服务器。DSH 关闭后不会继续执行；重新启动时由编排器对账恢复。

## 6. P0 的执行模型

### 6.1 使用独立普通会话

P0 每个阶段使用一个普通的、持久化的 DSH 会话，通过 Host 的 Session Controller 创建和驱动。

选择普通会话而不是子代理会话的原因：

- 每个阶段都是一等会话，可在工作区侧边栏中打开、重命名和继续追问。
- 工作流不必依赖一个长期存活的 Lead 聊天会话。
- 会话创建接口支持调用方指定 `sessionId`、工作区、目录和 Agent Preset，便于幂等创建。

P1 可以增加“托管子代理”驱动模式，用于需要嵌套或更紧密父会话关系的流程；P0 不实现双驱动。

### 6.2 创建与启动接口

Host 编排器通过 DSH Host 服务完成：

```text
createOrReuseStageSession
  → SessionController.create({
      sessionId: <预分配的 stage session id>,
      workspaceId: <目标工作区>,
      cwd: <可选目标目录>,
      agentPreset: <阶段配置的 preset>
    })
  → 持久化 dispatch 意图（attempt、requestId、sessionId、prompt 哈希、起始 seq）
  → SessionController.prompt({
      requestId: <该 Attempt 预分配并持久化的 requestId>,
      sessionId,
      mode: "queue",
      content: [
        { type: "text", text: <阶段任务与交接信息> }
      ]
    })
```

接口名以当前 DSH 实际版本为准，Host 插件应通过一个窄适配层封装，避免把插件业务代码直接绑定到内部实现细节。

对照 DSH `0.4.0-rc.1`：`SessionCreateRequest` 的 `sessionId`、`workspaceId`、`cwd`、`agentPreset` 均可选；`SessionPromptRequest` 的 `requestId` 为必填，`content` 类型为 `PromptContentPart[]`，`mode` 为 `queue` 或 `steer`。工作流 P0 只使用 `queue`，并把 `requestId` 作为每次派发的幂等键持久化。`create` 在给定 `sessionId` 仍可复用时复用该空白会话，因此 Host 不需要按标题查找或复用用户会话。

### 6.3 何时创建下一会话

下一阶段会话只在同时满足以下条件后创建：

1. 上一阶段会话已进入稳定空闲状态：`active`/`running` 为假，`queue` 与 `pendingInput` 为空（可通过 `SessionController.state`/`wait` 读取或等待）。
2. 当前 Attempt 对应的最后一个回合已提交 `turn/end`，且 `reason.kind === "completed"`；`aborted`、`blocked`、`error`、`max-tokens`、`interrupted`、`forked` 都不算正常结束。
3. 阶段声明的所有自动门禁通过。
4. 如果需要人工审批，审批已经通过。
5. 流程定义中的转换目标是该阶段。
6. 运行没有被暂停或取消。

首次启动工作流时可以立即创建第一阶段；其余阶段保持“未创建”状态。未命中的条件分支永远不会创建对应会话。

## 7. 工作流定义

P0 定义文件位于工作区内，例如：

```text
.dsh-plugin-workflow/workflows/plugin-delivery.yaml
```

示意图：

```yaml
schemaVersion: 1
id: plugin-delivery
name: 插件交付流水线
description: 从设计到 Review 的顺序交付流程
version: 1

inputs:
  requirement:
    type: text
    label: 需求描述
    required: true
  slug:
    type: text
    label: 产物标识
    required: true
    pattern: "^[a-z0-9][a-z0-9-]{0,63}$"

stages:
  - id: design
    name: 设计
    role: designer
    agentPreset: default
    prompt: |
      根据需求完成插件设计，并将方案写入 docs/plugins/{{input.slug}}-design.md。
      完成后按 Stage Result 契约写出 result.json。
    cwd: .
    writeScope:
      - docs/plugins/**
    timeoutMs: 1800000
    maxAttempts: 2
    backoffMs: 30000
    freshSessionOnRetry: false
    gates:
      - type: artifact
        path: docs/plugins/{{input.slug}}-design.md
      - type: artifact
        path: .dsh-plugin-workflow/runs/{{run.id}}/design/attempt-{{attempt}}/result.json
      - type: manual
        label: 确认设计方案
    onSuccess: implement

  - id: implement
    name: 实现
    role: implementer
    agentPreset: default
    prompt: |
      阅读设计文档与上一阶段 result.json，按角色说明完成实现与自测。
    cwd: .
    writeScope:
      - src/**
      - test/**
      - package.json
    timeoutMs: 3600000
    maxAttempts: 3
    backoffMs: 60000
    freshSessionOnRetry: false
    gates:
      - type: artifact
        path: .dsh-plugin-workflow/runs/{{run.id}}/implement/attempt-{{attempt}}/result.json
      - type: command
        command: pnpm test
        cwd: .
        timeoutMs: 600000
    onSuccess: test

  - id: test
    name: 测试
    role: tester
    agentPreset: default
    prompt: |
      根据设计文档、实现差异和测试要求，运行并完善测试。
    cwd: .
    writeScope:
      - test/**
    timeoutMs: 1800000
    maxAttempts: 2
    backoffMs: 30000
    freshSessionOnRetry: false
    gates:
      - type: artifact
        path: .dsh-plugin-workflow/runs/{{run.id}}/test/attempt-{{attempt}}/result.json
      - type: command
        command: pnpm test
        cwd: .
        timeoutMs: 600000
    onSuccess: review

  - id: review
    name: Code Review
    role: reviewer
    agentPreset: default
    prompt: |
      审查当前差异、测试结果和设计约束，输出风险与结论。
    cwd: .
    writeScope: []
    timeoutMs: 1800000
    maxAttempts: 2
    backoffMs: 30000
    freshSessionOnRetry: false
    gates:
      - type: artifact
        path: .dsh-plugin-workflow/runs/{{run.id}}/review/attempt-{{attempt}}/result.json
      - type: manual
        label: 确认 Review 结论
```

这是 P0 顺序流程的完整字段示例：`review` 省略 `onSuccess`，为终止阶段；§13.7 的六阶段图是另一个展示示例，两者不是同一份定义。完整字段、默认值和校验规则见附录 A。

### 7.1 P0 支持的阶段能力

- 顺序执行和明确的 `onSuccess` 下一阶段；P0 只允许线性单链，`stages[0]` 为起始阶段，省略 `onSuccess` 的阶段为终止阶段。
- 阶段级 `role`、`agentPreset`、可选 `model` 覆盖、工作目录和 `writeScope` 声明。
- 自动门禁（`artifact`、`command`）和 `manual` 人工审批门禁；同一阶段的门禁按声明顺序评估并做逻辑与。
- 自动重试（`maxAttempts`、`backoffMs`、`freshSessionOnRetry`）、阶段超时和人工重试。
- 暂停、恢复、取消和人工重试。
- 运行输入、受限模板变量和产物路径；P0 输入类型只支持 `text`。
- 字段、默认值、约束和校验错误见附录 A；`result.json` 契约见附录 B。

### 7.2 为后续保留的扩展

- `transitions` 条件分支。
- `dependsOn` 与并行阶段组。
- 每个并行分支独立工作树或目录。
- 自定义门禁类型（由其他 DSH 插件注册）。
- 子代理执行驱动。

### 7.3 定义文件、布局与运行快照

工作流采用“一份语义定义，多种编辑视图”：

| 数据 | 位置 | 是否影响执行 |
| --- | --- | --- |
| 工作流语义定义 | `.dsh-plugin-workflow/workflows/<id>.yaml` | 是；YAML 是定义的文本表示 |
| 可视化布局 | `.dsh-plugin-workflow/layouts/<id>.json` | 否；仅保存节点坐标、画布缩放等展示信息 |
| 运行状态 | Host Workflow Store | 是；与某个 Run 绑定 |

- 人工、Agent 和可视化编辑器修改的是同一份语义定义。
- 节点位置与执行逻辑分离；删除布局文件不影响执行，只触发自动布局。
- Host 对所有写入执行 Schema 校验、引用校验和门禁命令安全校验。
- 每次 Run 启动时保存定义内容和哈希快照；运行中修改定义只影响后续新 Run。
- 定义哈希分为语义哈希 `definitionHash`（解析后定义的规范化 JSON 的 SHA-256）与源文件哈希 `sourceHash`（原始 YAML 字节的 SHA-256）。信任记录、运行快照和幂等对账以 `definitionHash` 为绑定对象，`sourceHash` 用于展示与审计。
- 运行快照同时保存引用角色的文本及哈希；只改注释或排版不改变语义哈希，但会改变源文件哈希。
- 模板只允许附录 A.4 的受限变量集合，不执行任意 JavaScript 或工作流定义里的脚本。

### 7.4 `AGENTS.md` 与工作流定义的边界

`AGENTS.md` 不放工作流的完整可执行定义，两者职责不同：

| 文件 | 职责 | 是否由工作流引擎解析 |
| --- | --- | --- |
| `AGENTS.md` | 项目规则、命令约定、修改边界、工作流编写与使用说明 | 否 |
| `.dsh-plugin-workflow/workflows/<id>.yaml` | 阶段、Prompt、门禁、重试和转换规则 | 是 |

原因：

- 工作流定义需要稳定的 Schema、字段级校验、版本化、运行快照和可视化读写，`AGENTS.md` 的自由文本不适合作为执行配置。
- 各阶段会话会读取仓库的 `AGENTS.md` 获得项目规则；工作流定义只补充阶段特定目标、输入和门禁，不重复搬运通用规范。
- 若把完整工作流写进 `AGENTS.md`，每次画布保存都要重写说明文件，且会增加模型在每个会话中的固定上下文。

`AGENTS.md` 中只需保留简短指针：

```markdown
## 工作流

- 工作流由 `dsh-plugin-workflow` 执行，定义位于 `.dsh-plugin-workflow/workflows/*.yaml`。
- 修改工作流前阅读 `docs/dsh-workflow-orchestrator-design.md` 第 7 节及附录 A/B 的 Schema 与校验规则。
- 不要在工作流定义或结果文件中写入密钥、设备绝对路径和未经验证的破坏性命令。
- 阶段会话共享当前工作区，只修改本阶段声明的产物范围。
```

如果某段流程只是希望 Agent “照这些步骤做事”，而不是由 Host 追踪状态、门禁和恢复，可以写在普通说明文档中；一旦需要自动推进和可视化，就应使用工作流定义文件。

### 7.5 角色身份、行为与规范的分层

每个会话确实需要一个明确的角色，但不建议为每个会话创建独立的 `AGENTS.md`。DSH 的指令加载规则是：读取用户全局文件，以及从项目根到当前会话工作目录的 `AGENTS.md` / `CLAUDE.md` 链；它**不会根据会话角色自动挑选某个角色目录下的 `AGENTS.md`**。同一工作区里的设计、实现、测试会话，默认会读到同一组项目指令。

推荐分层：

| 内容 | 建议落点 | 作用 |
| --- | --- | --- |
| 所有角色共用的工程规范、命令、禁区 | 项目根 `AGENTS.md`（需要时可加目录级 `AGENTS.md`） | 随会话工作目录自动加载，所有阶段共享 |
| 角色身份、职责边界、工作方法、检查清单 | `.dsh-plugin-workflow/roles/<role>.md` | 每个角色一份，工作流在创建阶段会话时注入或引用 |
| 角色可用的工具、权限、默认模型、系统级 Persona | DSH Agent Preset | 限制能做什么；可选的 `agentPreset` 字段引用 |
| 本阶段目标、输入、产物、门禁、禁止事项 | `.dsh-plugin-workflow/workflows/<id>.yaml` 的 stage Prompt 与 gates | 只描述这一次阶段任务，不重复搬运完整角色手册 |
| 会话实例 | 运行时创建 | 是角色的一个执行实例，不单独维护身份文档 |

建议目录：

```text
.dsh-plugin-workflow/
  workflows/
    plugin-delivery.yaml
  roles/
    designer.md
    implementer.md
    tester.md
    reviewer.md
```

工作流阶段可以同时引用角色和 DSH Preset：

```yaml
stages:
  - id: implement
    name: 实现
    role: implementer
    agentPreset: standard
    prompt: |
      根据 design/result.json 与设计文档完成实现。
    gates:
      - type: command
        command: pnpm test
```

Host 创建该阶段会话时，把角色说明、阶段 Prompt、Run 输入和上游产物摘要组合成明确的初始任务。角色说明不是完整聊天历史，也不应该每阶段复制几百行重复指令。

边界原则：

- **规范靠单一来源维护**：编码约定写根 `AGENTS.md`，角色说明写 `.dsh-plugin-workflow/roles/*.md`，阶段目标写 workflow YAML，避免三处互相复制。
- **软约束写说明，硬约束用机制**：例如“Review 不修改业务代码”除了写进角色说明，最好由 Agent Preset 限制工具，或由 Host 的写入范围与验收检查约束；“测试必须通过”必须作为门禁命令，而不是只写进角色 Prompt。
- **角色随定义版本化**：Run 启动时除了保存 workflow 快照，也记录引用角色的内容哈希/快照，确保后续修改角色文件不会悄悄改变正在进行的运行。
- **引用必须存在**：`role` 引用的 `.dsh-plugin-workflow/roles/<role>.md` 必须存在且为工作区内普通文件；缺失时定义无效，不启动 Run。
- **长文档按需读取**：角色说明保持短小；较长的检查清单可以放在角色文档的独立文件中，由初始 Prompt 指向具体路径，让 Agent 按需读取。
- **名称准确**：DSH 识别的项目说明文件名是 `AGENTS.md`（复数），不是 `AGENT.md`。角色专用文件用 `.dsh-plugin-workflow/roles/*.md` 可以避免与自动加载指令混淆。

因此，“一个角色一份说明”是合理的；“每个会话一份 `AGENTS.md`”通常会造成重复、上下文浪费和加载错位。

## 8. 阶段完成、验收与交接

### 8.1 完成事件与门禁分离

编排器监听已提交的会话事件（例如 `turn/end`），用来判断是否需要重新评估阶段状态。但不会因为收到 `turn/end` 就直接进入下一阶段。

以下情况都不能算自动通过：

- Agent 在回复中声称“已完成”。
- 回合因错误、中断、取消或 token 上限结束。
- 阶段还有未完成的待处理输入、人工回答或后台任务。
- Agent 自己报告的测试退出码。

门禁必须由 Host 和受信任的执行服务独立验证。

### 8.2 Stage Result 契约

每个由 Agent 执行的阶段都应在以下位置写结构化结果：

```text
.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json
```

示例：

```json
{
  "schemaVersion": 1,
  "status": "success",
  "summary": "完成插件配置加载与热更新设计，形成可实现的接口约定。",
  "artifacts": ["docs/plugins/mastergo-sync-design.md"],
  "commits": ["8e3f0b7"],
  "openIssues": [],
  "requestedReview": ["安全边界", "重启恢复"]
}
```

`result.json` 是**交接声明**，不是成功证明。Host 只校验结构（附录 B）、记录摘要与哈希，不执行其中的内容，也不从其中读取任何命令；阶段是否成功只由声明的门禁决定。工作区的 `.dsh-plugin-workflow/runs/` 对 Agent 可写，因此其中产物一律按不可信输入处理，Host 的审计与证据副本另存于 Host 存储。

若 `result.json` 缺失或不符合 Schema，相应的 `artifact` 门禁失败并进入重试或失败流程；不能因为 Agent 在回复中声称完成而跳过。

如果阶段没有产物或门禁只需要人工审批，则可用最后一条已提交的 Assistant 回复作为人工审阅材料，但不会自动当作门禁通过。

### 8.3 P0 门禁类型

| 类型 | 判定 |
| --- | --- |
| `artifact` | 指定路径在工作区内存在；如声明 `jsonSchema` 则通过 JSON Schema 校验；证据记录路径、字节数与 SHA-256。 |
| `command` | Host 在指定工作目录用受信任执行器运行定义中声明的命令，退出码为 0 才通过；记录退出码、耗时、截断并脱敏后的输出摘要和 `gateEvaluationId`。 |
| `manual` | 用户在 Client 中明确批准或拒绝，记录 actor、时间与反馈；拒绝或批准均只对当前 Attempt 有效。 |

同一阶段的门禁按声明顺序评估并做逻辑与；自动门禁全部通过后才请求人工审批。P0 每阶段最多一个 `manual` 门禁。自动门禁失败时不会创建下游阶段，也不会请求人工审批。

当 `artifact` 门禁渲染后的路径等于当前阶段的规范 Stage Result 路径 `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json` 时，Host 自动套用附录 B 的 Stage Result v1 Schema 校验，无需重复声明 `jsonSchema`；其他 artifact 门禁仅在声明了 `jsonSchema` 时做 Schema 校验。

门禁命令只能来自用户信任的本地工作流定义快照，不能由 Agent 结果文件或 Client 请求动态注入。`command` 与 `cwd` 不接受模板变量；路径不得越出工作区。P0 要求门禁命令可重复执行，因为 Host 崩溃恢复时可能重新运行自动门禁。门禁的信任模型与共享工作区带来的残余风险见 §14。

### 8.4 阶段交接

下一会话的首个任务包含：

- Run 输入和阶段指令。
- Host 存储的上游阶段 `result.json` 快照摘要（`status`/`summary`/`openIssues`）和产物路径。
- 相关 Git commit、分支或差异范围。
- 本阶段必须产出的文件和验收条件。
- 明确的完成契约和禁止事项。

默认**不把上一会话完整聊天历史灌入下一会话**。阶段之间通过可审阅的产物交接，避免上下文膨胀和无关信息泄漏。

## 9. 运行状态机

### 9.1 Run 状态

```text
queued → running → succeeded
           │  ├── waiting_user ──(审批决定)──→ running
           │  ├── paused ──(resume)──→ running / waiting_user
           │  ├── failed ──(stages.retry)──→ running
           │  └── cancelled
           └── cancelled
```

| 当前状态 | 触发 | 下一状态 | 说明 |
| --- | --- | --- | --- |
| — | `runs.start` 通过定义、输入、信任与工作区锁校验 | `queued` | 持久化 Run 与定义/角色快照；校验失败不创建 Run、不创建任何会话。 |
| `queued` | 首个阶段意图已持久化 | `running` | 仅表示启动瞬间；正常情况很快进入 `running`。 |
| `running` | 当前阶段等待人工门禁 | `waiting_user` | 自动门禁已全部通过；拒绝或批准后回到 `running` 再继续处理，拒绝可能随后耗尽尝试进入 `failed`。 |
| `waiting_user` | `gates.approve` / `gates.reject` | `running` | 决定先持久化再产生副作用；重复决定幂等。 |
| `running` / `waiting_user` | `runs.pause` | `paused` | 暂停不打断已在运行的回合；暂停期间不派发新 prompt、不评估门禁、不接受审批、不创建下游会话。 |
| `paused` | `runs.resume` | `waiting_user` 或 `running` | 若当前阶段仍在等待人工门禁则回 `waiting_user`，否则回 `running`；恢复后从持久状态对账继续。 |
| `running` | 自动重试耗尽或启动阶段异常 | `failed` | 可恢复失败：等待人工 `stages.retry` 或取消。 |
| `failed` | `stages.retry`（带原因） | `running` | 人工重试可超过 `maxAttempts`，必须记录原因与 actor。 |
| 除 `succeeded`、`cancelled` 外任意状态 | `runs.cancel` | `cancelled` | 对活动会话调用 `SessionController.cancel`；不派发新任务；迟到事件忽略。 |
| `running` | 终止阶段全部门禁通过 | `succeeded` | 终态。 |

Run 的 `queued` 期间不会创建任何会话；最终失败或取消时不会自动创建下游阶段。

### 9.2 Stage Run / Attempt 状态

```text
pending
  → creating
  → dispatching
  → running
  → waiting_gate
  → succeeded

waiting_gate → retry_wait → dispatching（复用会话追加修复回合）
waiting_gate → retry_wait → creating    （freshSessionOnRetry 为真或尚无会话）
waiting_gate → failed
running → waiting_attention
waiting_attention → dispatching | creating（人工重试）
failed → dispatching | creating（人工重试）
任意活动状态 → cancelled
```

状态转换表（P0）：

| 当前状态 | 触发与条件 | 下一状态 | 副作用与持久化 |
| --- | --- | --- | --- |
| `pending` | 上游已完成全部门禁，Run 可推进，且首次执行 | `creating` | 预分配 `attemptId`、`requestId`、`sessionId`；写入创建意图。 |
| `pending` / `retry_wait` / `waiting_attention` / `failed` | 决定新建会话（首次、`freshSessionOnRetry: true`，或无可用会话） | `creating` | 递增 Attempt；预分配新的 `attemptId`、`requestId`、`sessionId`；写意图。 |
| `pending` / `retry_wait` / `waiting_attention` / `failed` | 决定复用阶段会话 | `dispatching` | 递增 Attempt；预分配新 `requestId`；写 dispatch 意图和起始 seq。 |
| `creating` | `create` 成功，或重启对账确认该 `sessionId` 已存在 | `dispatching` | 记录已确认的 `sessionId`、`promptDigest`、`baselineSeq`；准备派发。 |
| `creating` | `create` 明确失败，或重启对账后仍未找到该 `sessionId` | `failed` | 保存错误与未创建状态；不创建下游；人工重试前按同一预分配 ID 再对账。 |
| `dispatching` | `prompt` 返回受理，或会话日志确认已受理 | `running` | 写入 `acceptedAt`；只有 seq 大于 `baselineSeq` 且属于当前 Attempt 的事件可参与推进。 |
| `dispatching` | `prompt` 调用失败或结果未知，对账确认未受理 | `failed` | 保存错误；人工重试前再次确认会话无对应消息，再创建新 Attempt。 |
| `dispatching` | `prompt` 调用失败或超时，但日志中已有本 Attempt 的任务消息 | `running` | 补写 `acceptedAt`，转 `running`；不重发。 |
| `dispatching` | 无法连接会话或对账结果仍未知 | `waiting_attention` | 记录无法确认的原因；等待人工检查或重试；绝不盲目重发。 |
| `running` | 当前 Attempt 收到已提交的 `turn/end(completed)`，且会话空闲（`queue`、`pendingInput` 为空） | `waiting_gate` | 写入 `endSeq`、`turn`；按声明顺序评估门禁。 |
| `running` | `turn/end` 的 reason 不是 `completed`，或阶段超时 | `waiting_attention` | 记录原因；超时时先调用 `cancel`；不派发下游、不自动重试。 |
| `waiting_gate` | 所有门禁通过 | `succeeded` | 持久化门禁证据；非终止阶段才创建/派发下一阶段；终止阶段使 Run 进入 `succeeded`。 |
| `waiting_gate` | 自动门禁失败或人工拒绝，且 `attempts < maxAttempts` | `retry_wait` | 记录证据/反馈，计算 `retryAt = now + backoffMs`；不创建下游会话。 |
| `waiting_gate` | 自动门禁失败或人工拒绝，且 `attempts >= maxAttempts` | `failed` | 记录证据；等待人工重试或取消，不创建下游会话。 |
| `waiting_gate` | 自动门禁全部通过且存在 `manual` 门禁 | `waiting_gate`（保持） | Run 进入 `waiting_user`；不派发新任务。 |
| `retry_wait` | `retryAt` 到期且 Run 未暂停/取消 | `dispatching` 或 `creating` | 按 `freshSessionOnRetry` 与已有会话状态选择；恢复时不得提前派发。 |
| `waiting_attention` / `failed` | 人工 `stages.retry`（必填原因） | `dispatching` 或 `creating` | 人工重试不受 `maxAttempts` 限制但需记录；Run 回到 `running`。 |
| 除 `succeeded`、`cancelled` 外的任意状态 | `runs.cancel` | `cancelled` | Run 进入 `cancelled`；取消当前会话活动回合；忽略迟到事件。 |

Attempt 是“一次派发 + 一次验收”的完整周期：初始 `attempt = 1`，每次重新派发（自动重试或人工重试）递增，编号永不复用。每个 Attempt 记录 `attemptId`、`attempt`、`sessionId`、`requestId`、`promptDigest`、`baselineSeq`、`endSeq`、`turn` 和结果；门禁结果通过 `gateEvaluationId` 归属到具体 Attempt 与门禁序号。`waiting_attention` 或 `failed` 时当前 Attempt 记为失败，阶段状态单独保留，等待人工决定。

关键约束：

- `pending` 和 `creating` 阶段可以没有 `sessionId`。
- `dispatching`、`running`、`waiting_gate`、`waiting_attention`、`retry_wait`、`succeeded`、`failed` 必须有 `sessionId`；`cancelled` 可能没有。
- 同一 Run 在 P0 同时只能有一个活动阶段。
- 任意阶段在上一阶段全部门禁通过且 Run 未暂停/取消前，不得创建其下游阶段会话。
- 状态转换带 `revision` 条件，防止重复事件或并发请求覆盖新状态。
- 只有当前 Attempt、且 seq 大于 `baselineSeq` 的新提交事件可以触发推进；`turn/end` 本身永远不等于门禁通过。
- 候选 `turn/end` 必须对应本次已受理派发的回合；无法与当前 Attempt 对应的结束事件只记录审计，不驱动状态。
- 人工拒绝与自动门禁失败一样计为一次失败 Attempt，并消耗自动重试预算；超过 `maxAttempts` 后阶段进入 `failed`。人工 `stages.retry` 不改变已有 Attempt 证据，只追加新的 Attempt。

## 10. 惰性创建与幂等

### 10.1 标准推进流程

```text
0. 校验定义、输入、信任记录与工作区锁；保存 Run 与定义/角色快照
1. 保存阶段意图：stage=implement, attempt=1, attemptId, requestId, sessionId, status=creating
2. 以预分配 sessionId 调用 SessionController.create；已有可复用空白会话则按接口语义复用
3. 持久化 dispatch 意图：status=dispatching, promptDigest, baselineSeq（派发前最后一个已提交 seq）
4. 以持久化 requestId 调用 SessionController.prompt（mode=queue）
5. 记录 prompt 已受理（acceptedAt），转为 running
6. 订阅/观察该会话持久事件；等待当前 Attempt 的 turn/end(completed) 与会话空闲
7. 进入 waiting_gate，按声明顺序评估门禁；全部门禁通过且 Run 可推进时，才为下一阶段预分配 sessionId 并回到第 1 步
```

同一阶段会话内修复（`freshSessionOnRetry: false`）时跳过创建步骤：为新的 Attempt 持久化 `dispatching` 意图与新 `requestId`，复用原 `sessionId`，提交带门禁证据或人工反馈的修复 prompt。`prompt` 已受理但状态尚未写入时，只能依据持久会话日志和 `requestId`/基线 seq 对账，不得重新发送一个新请求。

### 10.2 必须处理的重复与崩溃场景

| 场景 | 策略 |
| --- | --- |
| 同一完成事件重复到达 | 检查状态、`revision` 与当前 Attempt 边界；已推进或已结束则忽略，不重复评估产生副作用。 |
| 会话创建成功但状态未写入 | 重启后按预分配 `sessionId` 对账；存在且属于本 Run 则接续，不存在则用同一 `sessionId` 重新创建；绝不创建第二个会话。 |
| 会话已创建但 prompt 未发送 | 对比持久化 `baselineSeq` 与会话日志；若该 Attempt 尚无用户消息则用同一 `requestId` 发送；若已有对应任务消息则视为已受理，转为观察。 |
| prompt 已受理但状态未写入 | 读取会话日志/状态确认 `user/message` 或受理状态后写 `acceptedAt` 并转 `running`；不重复提交 prompt。 |
| 同一派发因重试被再次调用 | 复用同一 `requestId`；同一 Attempt 内不得为相同内容生成新 `requestId`。新 Attempt 才分配新 `requestId`。 |
| 门禁执行中进程崩溃 | 执行前持久化 `gateEvaluationId` 与意图；重启后 artifact 门禁重新检查，`command` 门禁重新执行（P0 定义要求可重复执行）；结果未知的记录标为 stale，绝不当作通过。人工审批已持久化的决定是最终结果，不重复询问。 |
| 人工审批重复/冲突请求 | 按 `gateEvaluationId` 与 `commandId` 去重；重复同一决定返回已存结果，等待期间相反决定以 `revision-conflict` / `gate-already-decided` 拒绝；决定先落盘再触发后续状态。 |
| Host 重启时阶段正运行 | 按 `sessionId` 读取持久会话与回合边界：仍在运行则继续观察；已有提交的 `turn/end` 则补做验收；若 DSH 报告回合中断/失败则进入 `waiting_attention`。不重新发送同一提示。 |
| 退避等待中 Host 重启 | `retryAt` 已持久化；恢复时只从剩余等待时间继续，不提前派发，也不重复派发。 |
| 用户取消后事件才到 | `cancelled` 优先，忽略迟到的推进事件，不创建任何下游会话。 |
| 同一工作区并发启动多个 Run | 按 §16.3 的工作区锁拒绝新启动（`workspace/busy`），不创建会话。 |

### 10.3 幂等键与事件关联

| 键 | 生成/持久化时机 | 用途与约束 |
| --- | --- | --- |
| `runId` | `runs.start` 持久化前 | 标识 Run；运行记录、产物目录、审计日志的归属键。同一个 `commandId` 重试只产生一个 Run。 |
| `commandId` | 每个会改变状态的 Client 请求开始时 | 写请求去重；Host 持久化最近结果，重复请求返回首次结果。见 §12。 |
| `attemptId` | 每个 Attempt 派发前 | 关联 Attempt、门禁证据和审计事件；不可变、不复用。 |
| `sessionId` | 创建会话前预分配；`freshSessionOnRetry: false` 时同一阶段的所有 Attempt 复用同一 `sessionId`，为 true 时每个 Attempt 新分配 | 创建幂等与重启对账；绝不复用用户已有会话或历史 Run 的会话。 |
| `requestId` | 每次 prompt 派发前预分配并持久化 | DSH `SessionPromptRequest` 的必填身份；同一逻辑派发的重试必须复用，不得用于不同内容或不同 Attempt。 |
| `gateEvaluationId` | 每次门禁评估前持久化，格式建议 `<runId>:<stageId>:<attempt>:<gateIndex>:<generation>` | 关联门禁证据，保证重复事件、恢复重跑和人工决定可去重；`generation` 只在恢复重跑时递增。 |

预分配给工作流会话的 `sessionId` 只归属于本 Run 的某个阶段或 Attempt，绝不复用用户已有会话。`freshSessionOnRetry: true` 时，每个 Attempt 使用新的预分配 `sessionId` 并记录到该阶段的 `sessionIds` 数组；旧的失败会话保留供审计，但不再被推进。

## 11. 持久化模型

### 11.1 状态归属

- **工作流定义**：工作区文件，可纳入 Git；运行快照中的定义哈希、角色哈希、输入与门禁证据存 Host 存储。
- **运行状态**：Host 插件的持久存储（DSH Storage Domain / 其后端），按 Run 与事件表保存；不向 DSH 会话日志追加自定义事件类型。
- **定义信任记录**：Host 持久存储，按工作区保存受信任的 `definitionHash` 与角色哈希集合（见 §14）。
- **阶段产物**：工作区内的 `.dsh-plugin-workflow/runs/<runId>/...`，由阶段会话写入，按不可信输入处理；Host 对需要的文件做 Schema、路径与哈希校验，证据副本与审计不存于此。建议把 `.dsh-plugin-workflow/runs/` 加入 `.gitignore`；`workflows/` 与 `roles/` 可纳入版本管理。
- **会话日志**：仍由 DSH 自己维护；编排器只读取、驱动和引用，不复制或改写 DSH 会话日志。

### 11.2 Run 记录示意

```json
{
  "id": "wf_01J...",
  "definitionId": "plugin-delivery",
  "definitionVersion": 1,
  "definitionHash": "sha256:9f...",
  "roleHashes": {
    "designer": "sha256:...",
    "implementer": "sha256:..."
  },
  "workspaceId": "workspace_...",
  "status": "running",
  "currentStageId": "implement",
  "inputs": {
    "requirement": "...",
    "slug": "mastergo-sync"
  },
  "revision": 12,
  "createdAt": "2026-12-29T06:00:00.000Z",
  "updatedAt": "2026-12-29T06:12:00.000Z",
  "stages": {
    "design": {
      "status": "succeeded",
      "sessionIds": ["ses_design_1"],
      "attempts": 1,
      "attemptRecords": [
        {
          "attemptId": "att_design_1",
          "attempt": 1,
          "sessionId": "ses_design_1",
          "requestId": "req_design_1",
          "status": "succeeded",
          "baselineSeq": 3,
          "endSeq": 42,
          "turn": 2,
          "promptDigest": "sha256:..."
        }
      ],
      "gateResults": [
        {
          "gateIndex": 0,
          "type": "artifact",
          "gateEvaluationId": "wf_01J:design:1:0:1",
          "ok": true,
          "evidence": {
            "path": "docs/plugins/mastergo-sync-design.md",
            "sha256": "sha256:..."
          }
        },
        {
          "gateIndex": 1,
          "type": "artifact",
          "gateEvaluationId": "wf_01J:design:1:1:1",
          "ok": true,
          "evidence": {
            "path": ".dsh-plugin-workflow/runs/wf_01J/design/attempt-1/result.json",
            "sha256": "sha256:..."
          }
        },
        {
          "gateIndex": 2,
          "type": "manual",
          "gateEvaluationId": "wf_01J:design:1:2:1",
          "ok": true,
          "actor": "user",
          "feedback": "同意进入实现"
        }
      ],
      "artifacts": ["docs/plugins/mastergo-sync-design.md"]
    },
    "implement": {
      "status": "running",
      "sessionIds": ["ses_impl_1"],
      "attempts": 1,
      "attemptRecords": [
        {
          "attemptId": "att_impl_1",
          "attempt": 1,
          "sessionId": "ses_impl_1",
          "requestId": "req_impl_1",
          "status": "running",
          "baselineSeq": 0,
          "acceptedAt": "2026-12-29T06:10:00.000Z",
          "endSeq": null,
          "turn": null,
          "promptDigest": "sha256:..."
        }
      ]
    },
    "test": {
      "status": "pending",
      "sessionIds": [],
      "attempts": 0,
      "attemptRecords": []
    }
  }
}
```

关键点：`definitionHash` 绑定运行定义与信任记录；每个 Attempt 记录派发与验收的会话边界；`gateResults` 按 Attempt 和 `gateEvaluationId` 存储；人工决定、修复原因、恢复动作等详情在 §11.3 的审计日志中追加。示例省略的可选字段（如 `retryAt`、`failure`、`nextStage`、命令输出摘要）由实现补充，但上述幂等键与事件边界字段不得省略。

### 11.3 审计与日志

Host 必须在 **Host 专属持久存储**中保留追加式事件日志；不写入 Agent 可写的工作区运行目录，也不向 DSH 会话日志追加自定义事件。日志至少满足：

- 每条事件包含 `auditSeq`（每个 Run 单调递增）、`time`、`runId`、`revision`、`type`、`actor`、脱敏后的 payload、`prevHash` 与本条 `entryHash`，形成可检测篡改的哈希链。
- 只追加：应用层不提供更新/删除单条日志的接口。DSH Storage Domain 对外是 KV 表 API 时，以单调序号作键只插入不覆盖，并定期保存校验点或快照。
- 记录范围：
  - run/stage 状态转换
  - attempt 记录与边界事件
  - 门禁意图、评估结果、命令退出码与脱敏输出摘要
  - 会话创建、prompt 受理、回合结束与对账结果
  - 定义信任/撤销信任、人工审批与人工重试的原因
  - 错误、恢复动作、取消与清理
- 状态转换、转换意图与对应审计记录必须原子提交，或至少先写意图与审计再产生外部副作用；不得出现状态已推进但审计缺失。

日志不记录模型密钥和完整环境变量；命令输出应设置长度上限并脱敏。Run 数据的清理本身也应记录审计。

## 12. Host / Client 接口

接口命名为示意，实际实现遵循 DSH 当前 Remote 与权限约定。

| 方法 | 方向 | 语义 |
| --- | --- | --- |
| `definitions.list` | Client → Host | 列出当前工作区可用工作流定义、校验状态、`definitionHash`、角色哈希与信任状态。 |
| `definitions.get` / `definitions.validate` | Client → Host | 读取或校验一个定义；P0 用于校验结果展示与信任确认，P1 可视化编辑复用。 |
| `definitions.trust` | Client → Host | P0：用户显式确认已校验定义后，记录 `definitionHash` 与角色哈希为受信任；请求带 `commandId` 与预期哈希。 |
| `definitions.revokeTrust` | Client → Host | P0：撤销信任；阻止后续新 Run，不追溯修改已启动 Run 的快照。 |
| `definitions.save` | Client → Host | P1：校验结构化定义并规范写回 YAML；处理文件版本冲突。 |
| `definitions.subscribe` | Host → Client | 监听定义文件变化；外部编辑与未保存草稿冲突时提示用户。 |
| `runs.start` | Client → Host | 以 `definitionId`、预期 `definitionHash`、输入与 `commandId` 启动 Run；必须先满足已信任、输入有效、工作区空闲；只创建第一阶段会话。 |
| `runs.list` / `runs.get` | Client → Host | 查询运行历史和当前详情。 |
| `runs.subscribe` | Host → Client | 推送 Run/Stage 的增量状态。 |
| `runs.pause` / `runs.resume` | Client → Host | 暂停或恢复推进；语义见 §9.1，暂停不打断当前阶段已运行的回合。 |
| `runs.cancel` | Client → Host | 取消运行及活动阶段，不派发新任务。 |
| `stages.retry` | Client → Host | 人工重试阶段，带原因、`commandId`、`expectedRevision` 与目标 Attempt；可超过 `maxAttempts` 但必须审计。 |
| `gates.approve` / `gates.reject` | Client → Host | 处理当前 Attempt 的人工门禁，携带 `gateEvaluationId` 或 `gateIndex`、反馈、`commandId`、`expectedRevision`。 |
| `sessions.open` | Client → Host | 返回/打开阶段会话；导航行为通过 Client 会话服务完成。 |

Client 不直接提交 shell 命令、文件系统路径或任意服务调用；所有输入先经过 Host Schema 校验和权限检查。

所有会改变状态的 Host 方法遵循同一写约定：

- 每个请求携带客户端生成的唯一 `commandId`；Host 将它与运行记录或幂等表持久化。重复的 `commandId` 返回首次执行结果，不重复产生副作用。
- 携带 `expectedRevision` 的请求以 CAS 校验；过期时返回 `run/revision-conflict` 和最新状态视图，不静默覆盖。审批、重试、取消、暂停/恢复都适用。
- 审批只对当前 Attempt 与指定门禁有效；同一决定的重复请求幂等返回，已决定后的相反决定以 `gate/already-decided` 拒绝。
- 读取接口返回 `revision`、状态与当前允许的操作；Client 不自行推断权限，也不在本地模拟状态推进。
- 典型错误码：`definition/invalid`、`definition/untrusted`、`definition/hash-mismatch`、`workspace/busy`、`run/revision-conflict`、`run/paused`、`run/not-retryable`、`gate/already-decided`。

## 13. Client 工作台设计

### 13.1 入口

使用 DSH 当前 UI 扩展方式：

- 在 `sidebar.panellist` 注册 `id: "workflow"` 的图标、排序和“工作流”文案。
- 在 `main` 的 keyed 插槽用同一个 id 注册完整主面板。
- 通过 `ctx.layout.selectPanel("workflow")` 切换页面。
- 可选地在 `sidebar.panellist.trailing` 显示运行中数量。

不修改 DSH 外壳、左侧会话栏、原生右侧栏和内置页面。

### 13.2 页面布局

```text
┌──────────────┬────────────────────────────────────┐
│ 流程/运行列表 │ 工作流：插件交付流水线                │
│              │ [运行] [暂停] [取消]                 │
│ 模板          │                                    │
│  • 交付流水线  │  设计 ✓ ── 实现 ● ── 测试 ○ ── 审查 ○ │
│              │                                    │
│ 运行历史      │  当前阶段：实现                    │
│  • #102 运行中 │  ┌ 会话：未创建 / 已创建 [打开]      │
│  • #101 成功   │  │ 尝试：1/3                       │
│              │  │ 门禁：产物 / 测试 / 人工确认       │
│              │  └ 证据与最近事件                   │
└──────────────┴────────────────────────────────────┘
```

状态语义：

- `pending`：未创建，灰色空心。
- `creating`：创建会话中，加载态。
- `dispatching`：提交/受理首个或修复任务中。
- `running`：回合执行中。
- `waiting_gate`：等待自动验收或人工审批。
- `retry_wait`：等待重试。
- `waiting_attention`：模型错误、中断或超时，需要人工处理。
- `succeeded` / `cancelled`：终态；`failed` 为可人工重试的失败态。

Run 级另显示 `queued`、`running`、`waiting_user`、`paused`、`failed`、`succeeded`、`cancelled`；暂停与人工等待用页面顶部横幅展示。每个阶段节点均有一个“未创建”占位状态；只有持久化记录中真正存在 `sessionId` 后才显示“打开会话”。节点状态与证据一律来自 Host，不在本地模拟。

### 13.3 交互

- 启动工作流时填写定义声明的输入。
- 查看定义的校验结果、语义哈希、角色哈希与门禁命令，并显式确认或撤销信任。
- 查看阶段节点、尝试次数、门禁和时间线。
- 人工门禁批准/拒绝并填写反馈。
- 暂停、恢复、自动/人工重试、取消；失败或异常阶段显示可执行的操作与原因。
- 打开阶段会话、查看产物和失败原因。

P0 提供只读流程可视化和运行操作；可视化编辑、拖拽连线和条件表达式属于 P1。

### 13.4 UI 约束

- 使用 DSH 主题 Token 和 Client locale，不硬编码颜色或文案。
- 遵循现有页面的标题、留白、按钮与键盘可访问性。
- 不直接追加 DOM 到 `document.body`，不读取其他插件的 DOM。
- 页面不直接调用浏览器原生 shell 或文件 API。

### 13.5 工作流的编写方式

P0 以 **文件优先**：

1. 用户手动创建或修改 `.dsh-plugin-workflow/workflows/*.yaml`。
2. 用户也可以直接让 DSH 的 Agent 按 Schema 编写或修改工作流；工作流定义就是仓库里的普通文件。
3. P0 可提供内置、只读的起始模板（空流程、实现流水线、Review 流水线）；从模板新建只会生成定义文件草稿。用户自定义的可复用工作流模板属于 P2、可复用节点模板属于 P1，均不在 P0 范围。
4. Host 校验定义，Client 按定义渲染只读流程图，并展示 `definitionHash`、角色哈希与全部门禁命令。
5. 用户在信任确认中显式确认该定义后，在运行对话框填写输入并启动 Run；Agent 编写或模板生成的定义在确认前都是未受信任草稿。

P1 增加与 YAML 等价的 **可视化编辑**，但不会引入第二套独立模型：

```text
YAML / 代码视图  ⇄  结构化定义  ⇄  可视化表单 / 画布
                          ↓
                    Host 校验与保存
```

- 画布和 YAML 视图同时可用，保存前都必须经过同一套 Host 校验。
- 可视化编辑器通过结构化定义修改流程；Host 将其写回 YAML 文件。
- 可视化保存以规范格式输出 YAML；手工注释和特殊排版可能被规范化。需要保留注释时，直接使用代码/YAML 编辑方式。
- 外部编辑导致文件变化时，通过文件监听刷新。若本地画布存在未保存修改，则显示差异并让用户选择重新加载或保留草稿，不静默覆盖。
- 若使用 Agent 辅助编写，也先产出草稿、校验错误和差异预览，再写入文件。

### 13.6 可视化编排界面（P1）

> §13.6–13.8 描述 P1 的可视化编排与节点编辑能力，仅作为演进参考，不进入 P0 实现与验收范围。P0 只实现 §13.1–13.5 的只读流程视图与运行操作。

工作流库与编辑区位于同一个 `main` 主面板中：

```text
┌─────────────────────────────────────────────────────────────┐
│ 工作流 / 插件交付流水线         [校验] [保存] [预览] [运行]   │
├──────────────┬───────────────────────────┬──────────────────┤
│ 阶段/组件     │ 画布                      │ 属性检查器        │
│  + 设计       │  ┌─ 设计 ─────┐            │ 名称：设计        │
│  + 实现       │  │ 设计       │            │ Preset：default   │
│  + 测试       │  └─────┬──────┘            │ Prompt：⌨️       │
│  + Review    │        ▼                   │ 门禁：+ 产物      │
│              │  ┌─ 实现 ─────┐            │        + 命令      │
│ 模板          │  │ 实现       │            │        + 人工      │
│  + 交付流水线  │  └─────┬──────┘            │ 重试：3 次        │
│              │        ▼                   │ 超时：30 分钟      │
│              │  ┌─ 测试 ─────┐            │                  │
│              │  └───────────┘            │                  │
├──────────────┴───────────────────────────┴──────────────────┤
│ 校验结果：1 个错误 · stage "test" 缺少门禁   [定位]          │
└─────────────────────────────────────────────────────────────┘
```

编排模式的核心交互：

- **添加阶段**：从阶段库或模板添加节点，也可从节点下方“+”添加下一阶段。
- **连接阶段**：从输出端口拖到目标阶段输入端口；无布局文件时自动垂直/水平布局。
- **选择节点**：右侧属性面板编辑名称、Agent Preset、Prompt、门禁、重试、超时和工作目录。
- **删除与复制**：删除节点时检查连线；复制节点生成新 id。支持画布内撤销/重做。
- **P0 约束下**：只允许一条顺序主链；P1 开放条件分支和并行后，节点有多个输出端口，连线带条件标签。
- **校验与定位**：问题面板列出错误与警告，例如缺少开始阶段、目标不存在、门禁为空、存在未连接阶段、路径越界；点击可定位到节点。
- **试预览**：用示例输入渲染每个阶段的 Prompt 和预计路径，不创建会话、不执行命令。
- **运行前确认**：只读预览本次运行将使用的定义版本、输入、门禁命令和工作区。

运行与编排使用**同一张图的两套模式**：

| 模式 | 节点显示 | 边 | 操作 |
| --- | --- | --- | --- |
| 编排 | 阶段名、配置摘要、校验状态 | 成功路径/条件 | 增删节点、连线、编辑属性、保存 |
| 运行 | 未创建/创建中/派发中/运行中/等待门禁/等待人工处理/成功/失败等状态 | 已走路径、可选路径 | 审批、暂停、重试、打开会话 |

运行模式下节点仍是上述流程图的同一结构，但状态来自 Host，而不是前端本地模拟。点击节点可打开右侧详情：尝试次数、各个门禁证据、创建出的会话、产物和最近事件。

### 13.7 示例：插件交付流水线

以“设计 → 设计评审 → 实现 → 测试 → Code Review → 发布准备”为例，推荐把**需要 Agent 会话执行的工作**画成阶段卡片，把**检查和审批**画成两个阶段之间的门禁节点。

```text
[01 设计] ──◇ 设计评审 ──▶ [02 实现] ──◇ 产物检查 ──▶ [03 测试]
                                                               │
                                                               ▼
[05 发布准备] ◀──◇ Review 验收── [04 Code Review] ◀──◇ 测试命令 ──┘
       │
       └──◇ 发布准备确认──▶ 完成
```

这里的“设计评审”是人工门禁，不是空会话。如果确实需要一个独立的 Agent 做设计审查，则把它改为 `design-review` 阶段卡片（带自己的 role 和 Prompt），设计阶段后只保留产物门禁即可。同理，Code Review 可以作为 reviewer 阶段，也可以只是人工门禁；视觉形状对应执行语义，不能混用。

示例图对应的定义：

| 图中元素 | 执行语义 | 定义中的字段 |
| --- | --- | --- |
| `01 设计` 卡片 | designer 会话，产出设计文档 | `id: design`、`role`、`agentPreset`、`prompt`、`gates` |
| `◇ 设计评审` | 不创建会话，等待人工批准 | `type: manual` 门禁；可附带设计文档 `artifact` 门禁 |
| `02 实现` 卡片 | implementer 会话，读取设计产物 | `onSuccess: implement`，保存上游产物摘要 |
| `测试` 后的 `◇ 测试命令` | Host 运行命令并验证退出码 | `type: command`, `command: pnpm test` |
| `04 Code Review` 卡片 | reviewer 会话，输出审查结论 | `role: reviewer`、`agentPreset`、`prompt` |
| `◇ Review 验收` | 采不采纳 Review 结论由人决定 | `type: manual` |
| `05 发布准备` 卡片 | 准备发布说明和检查清单，不直接部署 | `role: release`、产物门禁 |
| `◇ 发布准备确认` | 人工确认后才算 Run 成功 | `type: manual` |

#### 编排模式

1. 从“交付流水线”模板创建，画布按从左到右的自动布局展示阶段和门禁。
2. 选中阶段卡片，在右侧属性面板配置 role、Agent Preset、Prompt、产物、重试和超时。
3. 选中门禁节点，选择门禁类型（产物、命令、人工），配置路径、命令或审批说明。
4. “+”只在合法位置添加阶段或门禁；门禁只能位于两个阶段之间，不能成为单独的会话来源。
5. 校验面板检查：人工审批必须有提示文案、命令必须来自已信任定义快照、门禁引用的产物路径必须位于工作区、所有阶段可达。
6. 保存后布局写入 `.dsh-plugin-workflow/layouts/`，定义写入 YAML，二者都不影响正在进行的 Run。

#### 运行模式

以 Run 正处在设计阶段为例：

```text
[01 设计 ● 运行中] ──◇ 设计评审 ◇ 等待中──▶ [02 实现 ○ 未创建]
[03 测试 ○ 未创建] ── [04 Code Review ○ 未创建] ── [05 发布准备 ○ 未创建]
```

- 设计回合结束且产物检查通过后，`设计评审` 变为等待审批；实现阶段仍然是“未创建”，不会提前分配会话。
- 用户在设计评审门禁填写意见并批准后，Host 才创建实现会话，节点出现“创建中 → 运行中”和“打开会话”。
- 测试命令通过后，测试节点显示成功；测试门禁保留命令、退出码、耗时和摘要，失败时显示失败证据与重试入口。
- 未走到的分支、未通过的门禁和未创建的阶段使用虚线、降级颜色和“未创建”文案，不使用误导性的成功颜色。
- 运行完成后，顶部显示 Run 成功；所有阶段卡片可点开，查看关联会话、尝试次数、产物和门禁证据。

卡片上默认只显示：序号、阶段名、状态、角色标签、门禁数量和重试次数。Prompt 和长产物路径不直接塞进画布，放在右侧检查器，避免六阶段流程在窄窗口里难以阅读；主面板宽度不足时自动切换为纵向时间线。

### 13.8 以流程节点为中心的编辑模型

工作流的编排结构：

```text
WorkflowDefinition
  ├── 输入与输出
  ├── 节点列表（流程节点）
  ├── 连线（成功后的下一个节点）
  └── 门禁/重试/超时等规则
```

一个**流程节点**是一个可独立理解和配置的执行单元，通常对应一个 Agent 会话。门禁是节点的通过条件或阶段之间的检查点，不默认创建空会话。节点自带规则，连线只负责表示“通过后去哪”，避免把业务判断藏进 Prompt 或散落在多个表单中。

#### 点击节点后的规则设计页

点击画布上的阶段节点，先打开右侧摘要检查器；点击“展开编辑”，进入该节点的详细规则页：

```text
工作流 / 插件交付流水线 / 节点 / 实现

身份
  角色：implementer
  Agent Preset：standard
  模型覆盖：跟随用户默认

输入
  工作流输入：requirement
  上游产物：design/result.json、设计文档

任务
  Prompt / 约束 / 明确禁止事项

输出与交接
  必需产物、result.json、提交或差异、摘要

通过条件
  自动门禁：产物检查 / 命令检查
  人工门禁：可选的评审节点

失败策略
  最大重试次数、同会话修复或新会话重试、超时、失败后停止

流程
  通过后：测试
```

人工/命令等门禁节点同样可点击，打开的是门禁规则编辑器：类型、检查命令或产物路径、审批说明、批准/拒绝后的流转。它不出现“角色、Prompt、会话”等无关字段。

交互约束：

- 画布卡片只显示摘要；完整规则在检查器或节点详情页编辑，避免画布拥挤。
- 节点详情页支持返回画布、撤销/重做、未保存提示、同一套校验；校验错误可以定位回画布对应节点。
- 节点详情页与 YAML 片段视图等价，修改后预览渲染后的 Prompt 和输入输出映射。
- 节点输入/输出契约必须显式；下游只能引用已声明且已通过的产物。
- “通过后连接谁”属于工作流连线；Prompt、门禁和重试策略属于节点。修改节点规则不应悄悄改动其他节点。

#### 节点实例与可复用节点模板

为避免作用域混乱，区分两类概念：

| 概念 | 保存位置 | 修改影响范围 |
| --- | --- | --- |
| 流程节点（P0 节点实例） | 工作流定义内部 | 只影响当前工作流及之后启动的新 Run |
| 可复用节点模板（P1） | 节点库，如 `.dsh-plugin-workflow/nodes/<id>.yaml` | 被多个工作流引用；需显式升级版本 |

P0 先把节点规则保存在工作流定义内部，保证简单并允许快速调整。P1 再从稳定节点中“提取为模板”并保存为带版本的 `节点模板`；工作流节点实例保存 `uses: <template>@<version>` 和必要的实例覆盖参数。修改模板会创建新版本并显示受影响工作流，不自动改写旧版本。

当前 Mermaid/Schema 中的 `stages[].gates` 是 P0 的落盘表示；编辑器中的独立门禁节点可以规范化为“前一阶段的门禁 + 后续连线”，未来若需要通用门禁节点，再扩展统一节点 Schema，不在 P0 同时引入多套语义。

## 14. 权限与安全

### 14.1 定义信任模型

- **未受信任草稿**：工作区内新出现或被修改的定义（手动编辑、Agent 编写、模板生成、外部导入）默认都是未受信任草稿。`definitions.validate` 可以展示校验结果和门禁命令，但不能据此启动 Run。
- **显式信任**：用户通过 `definitions.trust` 明确确认。Client 必须展示：定义 `id`/`version`、`definitionHash`、引用角色与角色哈希、工作区、每条 `command` 原文、`cwd`、超时、`writeScope`，以及“门禁命令将在本机执行且必须可重复执行”的提示。Host 只信任这一组精确哈希，不按文件路径或 `id` 信任。
- **哈希绑定**：信任记录为 `workspaceId + definitionId + definitionHash + roleHashes`。任一变化（命令、Prompt、门禁、重试/超时或角色文本）都使旧信任失效；启动 Run 返回 `definition/untrusted` 或 `definition/hash-mismatch`。只改 YAML 注释或排版会改变 `sourceHash`，不改变语义 `definitionHash`，因此无需重新确认，但界面需说明。
- **运行中修改**：不影响已启动 Run 的快照；只影响之后的新 Run，新 Run 需重新确认新哈希。
- **撤销**：`definitions.revokeTrust` 立即禁止该哈希的新 Run；活动 Run 继续使用其快照并保留取消入口，不静默中断。
- **导入与模板**：走同一套校验、展示、显式确认流程，不存在“导入即信任”。
- **Agent 编写**：Agent 可以生成或修改 YAML 草稿，但不能代替用户确认信任；Host 不会因为定义在工作区内或由 Agent 校验通过就信任它。

### 14.2 执行边界

- Host 仅执行已信任定义快照中声明的门禁命令，不接受 Client、Agent 结果文件或其他文件里的任意命令。
- `command` 与 `cwd` 不接受模板变量；`cwd` 必须是工作区内相对路径。门禁使用固定的受信任执行器与明确的 shell 类型，不加载交互式用户 shell 配置。
- 产物路径限制在工作区根目录内，拒绝绝对路径、`..` 和越界符号链接；路径模板渲染后再做归一化与根目录检查。
- 门禁命令必须有超时和最大输出上限；输出截断并脱敏后写入证据，不保存密钥或完整环境变量。
- Client API 使用 DSH 现有认证、权限和 Remote 校验；不实现第二套弱权限体系。
- 模型和工具权限沿用阶段会话的 Agent Preset 与 DSH 权限策略；工作流不得自行提升权限。
- 工作流输入、产物、日志和会话记录可能包含敏感数据；输入按敏感数据处理，不写入工作区产物，日志只记录摘要或哈希。

### 14.3 写入范围与共享工作区的残余风险

`writeScope` 是阶段级、工作区内相对 glob/前缀数组，用于声明“本阶段预期允许修改的范围”：省略表示未声明限制，空数组 `[]` 表示预期不写文件。Host 把它写入阶段 Prompt 供 Agent 遵守，并在可用时通过 DSH 的工作区变化摘要标记范围外变更。

必须明确 P0 的边界：

- `writeScope` **不是安全沙箱**。P0 不拦截阶段会话的文件写入；真正的工具/路径限制依赖 Agent Preset、DSH 权限策略或 P1 的工具守卫与独立工作树。
- 阶段共享同一工作区，Agent 可以修改测试、脚本、配置或业务代码。因此命令门禁退出码为 0 只证明“该命令在当时的工作区状态成功”，不构成对任务达标的完整证明，也不能阻止恶意或被误导的 Agent。
- P0 的缓解措施：把 `writeScope` 注入 Prompt；Host 在可用时把每阶段已跟踪文件的变更摘要与越界变更作为门禁证据和人工审批提示（不把越界当成自动失败）；对高风险流程要求终态前至少一个 `manual` 门禁；UI 显著展示实际执行的命令、证据来源与剩余风险。
- 工作流只约束本插件的 Run，不能阻止用户或其他 DSH 会话同时编辑同一工作区。P0 假设用户会避免在阶段运行期间并发编辑；界面应提示正在运行的工作区。
- 更严格的隔离（按阶段写入范围强制拦截、每阶段独立 worktree、合并阶段集成）列入 P1；P0 明确接受上述残余风险。

## 15. 异常与恢复

| 异常 | 用户可见状态 | 系统行为 |
| --- | --- | --- |
| 定义无效 | 启动失败并显示字段错误 | 不创建任何会话；不记录为已信任 |
| 定义未受信任或哈希已变化 | 启动被拒绝（`definition/untrusted` / `definition/hash-mismatch`） | 不创建任何会话；UI 引导查看并确认新哈希 |
| 同一工作区已有活动 Run | 启动被拒绝（`workspace/busy`） | 返回占用运行 ID；不创建任何会话 |
| 工作区不存在/无权限/被删除 | 启动失败或阶段 `failed` | 不创建下游会话，记录错误并等待人工处理 |
| 会话创建失败 | 阶段 `failed`（当前 Attempt 记为失败） | 保存错误；人工重试前以预分配 `sessionId` 对账，存在则接续，不存在则用同一策略重试创建；不创建下游会话 |
| prompt 发送失败或受理结果未知 | 确认未受理为 `failed`；确认已受理为 `running`；无法确认为 `waiting_attention` | 以持久化 `requestId` 和会话日志对账：已受理不重发；确认未受理再允许人工重试（新 Attempt、新 `requestId`） |
| 会话模型错误、中断、回合异常结束 | 阶段 `waiting_attention` | 不推进；允许人工重试或取消；改变配置应取消后启动新 Run |
| 阶段超时 | 阶段 `waiting_attention` | Host 调用 `SessionController.cancel`，记录 `timeout`；不自动重试、不创建下游会话 |
| 自动门禁失败 | 阶段 `retry_wait` 或 `failed` | 记录证据；预算内默认在同一会话追加修复任务，达到上限后失败 |
| 人工拒绝 | 阶段 `retry_wait` 或 `failed` | 拒绝计为一次失败 Attempt；将反馈交给同一阶段会话（或按 `freshSessionOnRetry` 新建会话）并重新验收 |
| 自动门禁执行中 Host 重启 | 阶段保持 `waiting_gate` 并对账 | 未完成的 `gateEvaluationId` 标为 stale；artifact 门禁重查、command 门禁重跑（定义要求可重复执行）；已持久化的人工决定不重复询问 |
| Host 重启时回合仍在运行 | 阶段保持 `running` 并对账 | 按会话日志与状态继续观察；已有提交的 `turn/end` 则补做验收；不重新发送同一提示 |
| Host 重启后处于退避等待 | 阶段保持 `retry_wait` | 按持久化 `retryAt` 计算剩余时间，不提前或重复派发 |
| DSH 关闭 | 无自动推进 | 恢复启动后对账；关闭期间不执行工作流 |
| Host 重启 | 按持久状态逐 Run 对账 | 从持久状态、幂等键与会话日志恢复，不盲目重复副作用 |

## 16. 重试与并发策略

### 16.1 重试

- 一次 Attempt 是从派发到门禁验收的完整周期，`attempt` 从 1 开始递增、编号不复用。`maxAttempts` 是含首次尝试在内的总次数（默认 3，范围 1–10），只约束**自动重试**；人工 `stages.retry` 可以超过它，但必须记录 operator 给出的原因。
- 自动重试的触发只有：自动门禁失败或人工拒绝，且 `attempts < maxAttempts`。`waiting_attention`（模型错误、中断、超时）从不自动重试，等待人工决定。
- 人工拒绝与自动门禁失败一样消耗一次 Attempt；反馈和门禁证据必须先持久化，再进入下一次派发。
- 默认在**同一阶段会话**内追加修复任务，以保留上下文；`freshSessionOnRetry: true` 时每个 Attempt 使用新的 `sessionId`，旧失败会话保留但不再推进。
- 验收失败必须把门禁证据、命令摘要或人工反馈作为下一个回合的输入，而不是只发一句“再试一次”。
- 退避由持久化 `retryAt = now + backoffMs` 控制（`backoffMs` 默认 0，范围 0–3,600,000）；Host 重启后从剩余等待时间继续，不提前派发。
- 超时在 prompt 受理后计时，到期由 Host 调用 `SessionController.cancel` 并转为 `waiting_attention`；取消不丢弃 DSH 待处理队列，因此 P0 每个阶段至多存在一个未决派发，迟到事件按 Attempt 边界忽略。

### 16.2 并行

- P0 仅支持单活动阶段，且同一工作区只允许一个活动 Run（见 §16.3），因此工作流内不会并发写同一工作区。
- P1 并行分支必须声明写入范围，并使用独立分支或 worktree；合并阶段负责集成和验证。
- P1 的并发度应可配置；若使用子代理驱动，还需遵守 DSH 子代理的并发上限。

### 16.3 同工作区并发策略（P0）

- 同一工作区同一时间最多存在一个未终结 Run。`queued`、`running`、`waiting_user`、`paused`、`failed` 都持有该工作区的运行锁；只有 `succeeded`、`cancelled` 释放锁。
- 已有 Run 持锁时，新的 `runs.start` 返回 `workspace/busy` 并附带占用 Run 的 ID；不排队、不创建任何会话。失败 Run 可被人工重试（仍持锁），或取消后释放锁再启动新 Run。
- 不同工作区互相独立；同一 Run 内同一时间只有一个活动阶段，阶段回合、门禁命令与下游派发不重叠执行。
- 用户或其他 DSH 会话不受此锁约束，仍可能同时修改同一工作区。P0 不承诺防止这类并发编辑，依赖用户配合与 §14.3 的证据提示；需要强隔离时使用 P1 的独立工作树。

## 17. 关键产品决策

| 决策 | 结论 | 理由 |
| --- | --- | --- |
| 谁推动工作流 | Host 插件 | 确定性、可恢复，不依赖模型持续记得下一步。 |
| 每个阶段是否独立会话 | 是 | 上下文隔离、可单独打开、便于审计。 |
| 下一会话是否预创建 | 否 | 节省空会话，跳过分支不产生会话，符合“阶段就绪才创建”。 |
| 使用普通会话还是子代理 | P0 普通会话 | 更贴近用户心智，可出现在工作区中；P1 可增加子代理驱动。 |
| 如何判定阶段成功 | Host 门禁 | 不能只相信 Agent 回复或自报测试结果。 |
| 阶段之间传递什么 | 产物、提交、结构化结果 | 避免无差别复制上下文。 |
| P0 是否支持并行 | 否 | 降低文件冲突、状态合并和恢复复杂度。 |
| 定义何时算受信任 | 用户显式确认精确哈希组合 | 防止 Agent 或外部编辑偷偷改写门禁命令。 |
| P0 同工作区并发 | 单活动 Run，其他启动直接拒绝 | 避免多个 Run 互相覆盖文件与证据。 |
| 阶段写入范围如何约束 | `writeScope` 仅作声明与审计提示，不是沙箱 | P0 保留共享工作区风险，并用人工门禁兜底；P1 再硬化。 |
| 模型错误/超时是否自动重试 | 否，进入 `waiting_attention` | 避免对未知状态和外部副作用盲目重试。 |

## 18. 验收标准

### 18.1 P0 功能验收

1. 启动 Run 后只创建第一阶段会话；后续阶段均无实际会话。
2. 第一阶段正常结束并通过门禁后，系统自动创建恰好一个下一阶段会话，并自动提交首个任务。
3. 门禁失败或人工未批准时，下一阶段会话保持未创建；人工拒绝消耗一次 Attempt 并受自动重试上限约束。
4. 重试不会重复创建下一阶段的会话；`freshSessionOnRetry: false` 复用同阶段会话，`true` 创建新尝试会话。
5. 人工取消后，迟到事件不会触发推进或创建会话。
6. Host 重启后，Run 状态、阶段会话 ID、`requestId`、Attempt 边界、门禁证据和当前阶段可恢复；不会重复发送已受理的任务。
7. Client 工作台能实时展示未创建/创建中/派发中/运行中/等待门禁/等待人工处理/等待重试/成功/失败/取消，以及 Run 的等待人工、暂停状态。
8. 可以从工作台打开已创建的阶段会话、批准门禁、重试和取消。
9. 自动门禁命令只来自已信任定义快照，路径不能越出工作区；`command` 与 `cwd` 不接受模板变量。
10. 未受信任或哈希变化的定义无法启动；用户显式确认信任后可启动；修改任一语义内容或角色文件后必须重新确认；撤销信任只阻止后续新 Run。
11. 同一工作区已有活动 Run 时，新 Run 启动被拒绝且不创建会话；Run 进入 `succeeded`/`cancelled` 后工作区锁释放。
12. 每次 prompt 派发持久化 `requestId` 与 Attempt 会话边界；重复请求、重复事件或崩溃恢复不产生重复受理、重复尝试推进或重复下游会话。
13. 每次状态转换带 `revision` CAS；重复的 `commandId` 返回首次结果；审批、重试和取消的并发冲突不会覆盖新状态。
14. 自动 `artifact` 门禁校验 `result.json` 的 Schema（附录 B）；缺失、非法、越界路径或越界符号链接导致门禁失败。
15. 审计日志存于 Host 存储，可按 Run 验证单调 `auditSeq` 与哈希链；工作区内的运行产物不参与可信审计。

### 18.2 必测场景

- 完整成功链：设计 → 实现 → 测试 → Review。
- 自动门禁失败 → 同会话修复 → 通过；`freshSessionOnRetry: true` 时新会话修复。
- 人工拒绝 → 反馈返工 → 批准；拒绝耗尽自动重试后进入 `failed`，人工重试可继续。
- 阶段超时、模型错误/中断 → `waiting_attention`，不自动重试；人工重试或取消。
- 暂停/恢复：运行中回合可自然结束但暂停期间不评估门禁、不接受审批、不派发下游；恢复后继续。
- 定义信任：未确认不能启动；只改注释不失效；改 Prompt/命令/门禁/角色后必须重新确认；撤销信任只影响新 Run。
- 同工作区并发启动被拒；失败 Run 持锁直至人工重试或取消；终态释放锁。
- 会话创建成功但 Host 在记录状态前退出。
- prompt 已发送但 Host 再次恢复；同一 `requestId` 重复调用不重复受理。
- 自动门禁执行中崩溃 → 重跑并留下新的 `gateEvaluationId`；人工决定不重复询问。
- 重复 `turn/end`、重复门禁结果、取消后的迟到事件、过期 `revision` 的并发请求。
- 工作区被删除、会话被归档、模型调用失败、门禁命令超时或输出超限。
- 定义 Schema 非法、模板变量未知或越界路径、角色文件缺失、`result.json` 非法、DSH 版本不兼容。
- 同一工作区中用户或其他会话仍在编辑时，Host 仍能记录变更摘要或明确降级为无变更证据。

### 18.3 崩溃注入与恢复测试方案

通过可替换适配层（Session 控制、门禁执行、时钟、持久存储）在进程内注入故障，不依赖真实断电或随机 sleep。每个用例在指定故障点使引擎失败，随后用同一持久存储重启引擎实例，并断言：

- 每个 Attempt 最多一次被受理的派发；会话日志中没有重复的任务消息。
- 每个上游阶段最多创建一个下游会话；门禁未通过或未获批准时下游会话数为 0。
- 恢复后的 Run/Stage/Attempt 状态、证据与审计链一致，无“状态推进但无意图记录”或“副作用发生但无审计”。
- 重复执行恢复过程保持幂等。

必须覆盖的故障点：

| 编号 | 故障注入点 | 预期恢复结果 |
| --- | --- | --- |
| C1 | 持久化 `creating` 意图后、调用 `create` 前 | 重启后用预分配 `sessionId` 创建或复用；只存在一个会话。 |
| C2 | `create` 返回后、持久化确认前 | 按 `sessionId` 对账接续；不再次创建。 |
| C3 | 持久化 `dispatching` 后、调用 `prompt` 前 | 用同一 `requestId` 至多发送一次；日志已有对应消息则不再发送。 |
| C4 | `prompt` 已受理、未写 `acceptedAt` 前 | 从日志/状态确认受理并转 `running`；不重发。 |
| C5 | 回合运行中 Host 退出 | 不重发；继续观察或补验收；DSH 报告异常则转 `waiting_attention`。 |
| C6 | 自动门禁执行中退出 | `gateEvaluationId` 意图保留；结果标 stale 后重跑 artifact/command 门禁，不把未知结果当通过。 |
| C7 | 人工决定持久化后、推进状态前 | 按已存决定继续一次推进；不重复询问；相反决定被拒绝。 |
| C8 | 门禁通过后、下一阶段意图写入前 | 从持久门禁证据恢复；只创建一个下游会话并只派发一次。 |
| C9 | 已写入下一阶段意图/已创建会话后、派发前 | 按 C1–C4 规则恢复；无需重新评估上一阶段，也不重复验收副作用。 |
| C10 | `retry_wait` 退避期间退出 | 按 `retryAt` 剩余时间继续；不提前或重复派发。 |
| C11 | 取消已持久化后、调用 `cancel` 前/后退出 | Run 保持 `cancelled`；恢复时取消活动回合或确认空闲；迟到事件忽略，不创建下游。 |
| C12 | 状态转换与审计写入之间退出 | 以最后连续 `auditSeq`/哈希链恢复；未完成的意图不得成为推进依据，修复后审计无缺口。 |

同一组故障点先在内存/临时存储替身上自动化运行；适配层稳定后，至少在真实 DSH `0.4.0-rc.1` 上用测试工作区执行一次 C1–C11（可自动化或半自动注入），记录版本、输入与结果。

## 19. 里程碑

### P0：可运行闭环

- Host 插件：真实会话创建与 prompt（持久化 `requestId`）、顺序工作流、Schema v1 校验、产物/命令/人工门禁、Attempt 级重试/超时、暂停/取消、Host 持久化、对账恢复、审计哈希链、定义信任绑定、同工作区运行锁。
- Client 插件：独立主面板、阶段时间线、运行控制、人工审批、会话打开、定义校验与信任确认、冲突与失败原因展示。
- 定义与质量：Schema v1 与 Stage Result 契约（附录 A/B）、内置起始模板、单工作区顺序阶段；YAML 可由人工或 Agent 编写；完成 §18.3 的崩溃注入测试与适配层契约测试。

### P1：可视化与表达力

- 分支、并行阶段、工作树/目录隔离、阶段写入范围硬约束。
- 同一 Workflow Definition 的 YAML/画布双视图、节点属性表单、拖拽连线、校验定位和试预览。
- 可视化保存写回 YAML；布局单独存储；外部修改冲突处理。
- 更丰富的交接产物浏览和门禁报告。
- 可选子代理执行驱动。

### P2：生态与自动化

- 可复用模板、导入导出。
- 插件注册自定义门禁与阶段类型。
- 可选通知集成和外部触发。
- 跨设备运行归档或同步（独立设计，不纳入 P0）。

## 20. 风险与待确认项

| 项 | 风险/未决问题 | 当前建议 |
| --- | --- | --- |
| DSH 版本变化 | 目标为 `0.4.0-rc.1`，内部 Host/Client API 可能随版本变化；本次已核对 `prompt.requestId` 等具体形态。 | 通过窄适配层封装；清单声明 `engines.dsh: "^0.4.0-rc.1"`；每次升级重跑契约测试与 §18.3 关键恢复用例。 |
| 门禁命令权限 | 自动命令可能执行破坏性操作。 | 只执行已信任定义快照中的命令；信任界面展示命令/`cwd`/超时并警示；P0 要求命令可重复执行；仅在工作区可信时启用。 |
| 共享工作区门禁完整性 | Agent 可修改测试、脚本或配置使命令门禁通过，但不代表任务达标；`writeScope` 不阻止写入。 | P0 明确接受残余风险；变更摘要与越界警告进入证据；高风险流程终态前必须有 `manual` 门禁；P1 强制范围隔离或独立 worktree。 |
| 同工作区并发 | 运行锁只约束本插件的 Run；用户或其他 DSH 会话仍可同时编辑同一工作区。 | P0 假设用户配合，界面提示运行中的工作区与变更证据；需要强隔离时使用 P1 工作树。 |
| 回合完成的语义 | Agent 可能结束回复但任务未完成，后台任务也可能未结束。 | 仅接受当前 Attempt 的 `turn/end(completed)` 且会话空闲；`turn/end` 只触发验收，成功仍须门禁；异常转 `waiting_attention`。 |
| 超时取消语义 | DSH `cancel` 不丢弃待处理队列，取消后仍可能有排队输入。 | P0 每阶段至多一个未决派发；取消后忽略迟到事件，不依赖 `cancel` 清空队列。 |
| 重试上下文 | 同会话重试可能受旧假设干扰；新会话会丢上下文。 | 默认同会话，定义可显式选择 `freshSessionOnRetry`；`maxAttempts` 只约束自动重试，人工重试记录原因。 |
| 阶段产物格式 | 单纯依赖文件契约可能被 Agent 忽略。 | Host 按附录 B Schema 校验；`result.json` 只作交接声明；缺失或非法时门禁失败。 |
| 审计追加语义 | Storage Domain 提供的是 KV 表，不具备通用追加日志原语。 | Host 专属存储 + 单调 `auditSeq` + 哈希链 + 周期校验点；恢复时按连续序列校验。 |
| 关闭 DSH 期间推进 | Host 离线时不能运行工作流。 | 明确约束；重启后对账，不承诺离线执行。 |

## 21. 已验证的 DSH 基础能力

本文档基于当前运行中的 DSH `0.4.0-rc.1`（`Runtime.getVersion`）与实时 Host/Client 服务、槽位目录核对：

- Client 主面板：`sidebar.panellist`、keyed 的 `main`、`sidebar.panellist.trailing` 均存在；`ctx.layout.selectPanel(id)` 可切换主面板。工作流应使用自有 id（如 `workflow`），不占用内置 key。
- 会话控制：`sessionController.create` 接受可选的 `sessionId`、`workspaceId`、`cwd`、`agentPreset`，语义包含“复用可复用的空白会话”；`sessionController.prompt` 的 `requestId` 必填、`mode` 为 `queue | steer`、`content` 为 `PromptContentPart[]`；另有 `cancel`、`observeEvent`、`observeState`、`state`、`wait`、`events` 等能力。
- 会话状态：`state` 返回 `active`、`running`、`queue`、`pendingInput`；`wait` 的停止原因包含 `idle | input-required | timeout`。这些字段可用于“稳定空闲”判定。
- `turn/end` 是持久化会话日志事件（不是 Host Cordis Event），其 `reason.kind` 取值为 `completed | aborted | blocked | error | max-tokens | interrupted | forked`。
- `ctx.agents.create/resume` 存在；P0 的会话驱动优先使用 `sessionController.prompt`，以保持阶段是工作区可见的普通会话并复用其受理与恢复语义。
- Host 的 `storageDomain.open(spec)` 存在，表是 KV API（`get`/`entries`/`put`/`delete`/`update`）加 `global`；同一域名只能打开一次，调用方负责关闭。追加式审计须按 §11.3 以应用层序号与哈希链实现。
- Host 的 `workspaceChanges.summary`/`diff` 提供按会话与序号的工作区变更摘要和差异，可作为 P0 可选的变更证据来源；不可用时降级为“无变更证据”，不影响主状态机。
- 不向 DSH 会话日志追加自定义事件类型，运行状态与审计存 Host 存储，符合 DSH 的持久化约束。
- 插件清单应声明 `engines.dsh: "^0.4.0-rc.1"`（与运行版本一致的下界）；DSH 升级时须重跑适配层契约测试与 §18.3 的崩溃测试。

以上是设计依据，不表示本插件的 Host、Client 或工作流引擎已经实现。

---

## 附录 A：Workflow Definition Schema v1（P0 规范）

本附录是 §7 的规范性定义。除标注“可选”的字段外均为必填；P0 采用严格模式，未列出的字段一律拒绝。

### A.1 类型定义

```ts
interface WorkflowDefinitionV1 {
  schemaVersion: 1
  id: string
  name: string
  description?: string
  version: number
  inputs?: Record<string, InputDef>
  stages: StageDef[]
}

interface InputDef {
  type: 'text'
  label: string
  required?: boolean          // 默认 false
  default?: string
  pattern?: string
}

interface StageDef {
  id: string
  name: string
  role?: string
  agentPreset?: string
  model?: ModelOverride
  prompt: string
  cwd?: string
  writeScope?: string[]
  timeoutMs?: number
  maxAttempts?: number
  backoffMs?: number
  freshSessionOnRetry?: boolean
  gates: GateDef[]
  onSuccess?: string
}

interface ModelOverride {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
}

type GateDef = ArtifactGate | CommandGate | ManualGate

interface ArtifactGate {
  type: 'artifact'
  path: string
  jsonSchema?: Record<string, unknown>
}

interface CommandGate {
  type: 'command'
  command: string
  cwd?: string
  timeoutMs?: number
}

interface ManualGate {
  type: 'manual'
  label: string
}
```

### A.2 字段语义、默认值与约束

定义文件位于 `.dsh-plugin-workflow/workflows/<id>.yaml`，文件名与 `id` 一致。顶层与 Stage id 使用 `^[a-z][a-z0-9-]{0,63}$`；Input key 使用 `^[a-z][a-z0-9-]{0,31}$`。

| 字段 | 约束 | 默认值/必填 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | 常量 `1` | 必填 | 其他版本拒绝。 |
| `id` | 模式见上 | 必填 | 工作区内定义标识，与文件名一致。 |
| `name` | 非空字符串 | 必填 | 界面显示名。 |
| `description` | 字符串 | 可选 | 仅展示。 |
| `version` | 整数 ≥ 1 | 必填 | 作者维护的语义版本；身份仍以 `definitionHash` 为准。 |
| `inputs` | Input key 映射，最多 32 项 | `{}` | P0 输入类型只支持 `text`（字符串）。 |
| `inputs.<key>.type` | 常量 `text` | 必填 | 其他类型留待后续版本。 |
| `inputs.<key>.label` | 非空字符串 | 必填 | 运行对话框标签。 |
| `inputs.<key>.required` | boolean | `false` | 为 `true` 时不得同时声明 `default`。 |
| `inputs.<key>.default` | 字符串 | 可选 | 必须满足 `pattern`（如声明）。 |
| `inputs.<key>.pattern` | ECMAScript 正则字符串，长度 ≤ 256 | 可选 | 非法正则导致定义无效；用于约束输入值。 |
| `stages` | 非空数组，1–32 项 | 必填 | `stages[0]` 为起始阶段，P0 只允许线性单链。 |
| `stages[].id` | Stage 内唯一，模式见上 | 必填 | 用于路径、状态与模板。 |
| `stages[].name` | 非空字符串 | 必填 | 界面显示名。 |
| `stages[].role` | Input 同款 id 模式 | 可选 | 引用 `.dsh-plugin-workflow/roles/<role>.md`；文件必须存在且为工作区内普通文件。 |
| `stages[].agentPreset` | 非空字符串 | 省略则用工作区/用户默认 Preset | 指定时须能在启动前解析；否则定义不可信任/启动。 |
| `stages[].model` | `{ provider, model, reasoningEffort?, maxTokens? }` | 省略则跟随 Preset | 适配层不支持该覆盖时定义校验失败，不得静默忽略。 |
| `stages[].prompt` | 非空字符串，可含模板变量 | 必填 | 渲染后的结果作为任务输入，不直接执行。 |
| `stages[].cwd` | 工作区内相对路径 | `"."` | 目录必须存在；越界或符号链接越界拒绝。 |
| `stages[].writeScope` | 工作区内相对 glob 数组，支持 `*` 与 `**` | 省略表示未声明；`[]` 表示预期不写 | 仅作 Prompt 声明、变更证据与人工提示，**不是安全沙箱**（§14.3）。 |
| `stages[].timeoutMs` | 整数 1,000–86,400,000 | `1800000` | 从 `prompt` 受理开始计时；到期转 `waiting_attention`。 |
| `stages[].maxAttempts` | 整数 1–10 | `3` | 含首次尝试的总次数；只约束自动重试。 |
| `stages[].backoffMs` | 整数 0–3,600,000 | `0` | 自动重试退避；持久化为 `retryAt`。 |
| `stages[].freshSessionOnRetry` | boolean | `false` | `true` 时每个 Attempt 新建会话，旧会话保留供审计。 |
| `stages[].gates` | 非空数组，按声明顺序评估 | 必填 | 逻辑与；最多一个 `manual` 门禁。 |
| `stages[].onSuccess` | 下一 Stage id | 最后一个 Stage 必须省略 | P0 必须等于数组中紧随其后的 Stage id；其他形态拒绝。 |
| `gates[].type` | `artifact` / `command` / `manual` | 必填 | 联合类型由 `type` 判定。 |
| `artifact.path` | 工作区内相对路径，允许模板变量 | 必填 | 渲染与归一化后必须仍在工作区内；拒绝绝对路径、`..` 和越界符号链接。 |
| `artifact.jsonSchema` | 内联 JSON Schema 对象 | 可选 | 被检查对象不存在时门禁失败；Schema 自身语法错误属定义校验错误。 |
| `command.command` | 非空字符串，不允许模板变量 | 必填 | 仅由 Host 在受信任执行器运行；退出码 0 才通过。 |
| `command.cwd` | 工作区内相对路径 | 继承 `stages[].cwd` | 不允许模板变量。 |
| `command.timeoutMs` | 整数 1,000–3,600,000 | `600000` | 超时即失败并记录证据。 |
| `manual.label` | 非空字符串 | 必填 | 审批界面展示的提示文案。 |

### A.3 结构不变量与校验错误

定义在加载、保存（P1 编辑器）、信任确认和 Run 启动时都必须校验。任何错误阻止信任与启动，且不创建任何会话。P0 校验规则：

1. 严格模式：每层出现未知字段、类型不符、枚举非法或必填缺失均报错。
2. `schemaVersion` 必须为 `1`；`stages` 非空且 id 唯一；`stages[0]` 是唯一起点；`stages` 长度不超过 32。
3. P0 图结构：最后一个阶段必须省略 `onSuccess`；其余每个阶段必须声明 `onSuccess`，且只能指向数组中紧随其后的阶段。自环、环、扇出、扇入、多个终止阶段、指向不存在阶段一律拒绝。
4. 每阶段至少一个门禁，最多一个 `manual` 门禁；`manual.label` 非空。
5. `role`、`agentPreset`、`model`、`cwd`、`writeScope`、`jsonSchema` 与角色文件必须可解析且合法；引用不存在即无效。
6. 模板必须使用 A.4 白名单；未知变量、未知语法、在不允许字段使用模板均为错误。
7. `command` 与 `cwd` 不得出现模板标记；`artifact.path` 渲染后及其静态部分必须位于工作区内。
8. 定义默认上限：单文件 512 KiB、Stage 32 个、Input 32 个；超限拒绝。
9. 校验错误包含稳定 `code`、定位路径（如 `/stages/2/gates/0/path`）与可读消息；界面同时显示 Stage id 与门禁序号。

典型错误码：`schema/unknown-field`、`schema/missing-field`、`schema/type-mismatch`、`graph/non-linear`、`ref/stage-not-found`、`ref/role-not-found`、`preset/unresolvable`、`gate/empty`、`gate/manual-multiple`、`template/unknown-variable`、`template/disallowed-field`、`path/outside-workspace`、`model/unsupported`。

哈希计算：`definitionHash = "sha256:" + hex(sha256(canonicalJson(解析后的定义)))`，规范化采用对象键字典序、UTF-8、无多余空白；`roleHashes` 对每个被引用角色 Markdown 的原始 UTF-8 字节求 SHA-256；`sourceHash` 对原始 YAML 字节求 SHA-256。只改注释或空白会改变 `sourceHash`，不改变 `definitionHash`。

### A.4 模板变量白名单

| 变量 | 值 | 允许出现的位置 |
| --- | --- | --- |
| `input.<key>` | 该 Run 中已声明输入经默认值/`required`/`pattern` 校验后的字符串 | `stages[].prompt`、`artifact.path` |
| `run.id` | 当前 Run 的 `runId` | `stages[].prompt`、`artifact.path` |
| `attempt` | 当前 Attempt 序号（十进制，从 1 开始） | `stages[].prompt`、`artifact.path` |

规则：

- 语法为 `{{ 变量名 }}`，变量名区分大小写，两侧允许空白；`{{...}}` 中出现任何白名单外内容都是 `template/unknown-variable`，不按普通文本处理。
- 不支持函数、过滤器、条件、循环、嵌套模板或递归展开；替换只做一次字面量插入。
- 只有 `stages[].prompt` 与 `artifact.path` 允许模板；其他字段出现 `{{` 即 `template/disallowed-field`。
- 模板渲染在派发/门禁评估时进行，并把渲染结果摘要写入 Attempt 证据；未声明输入、缺失必填输入、不匹配 `pattern` 的输入在启动 Run 前即被拒绝。
- 用于 `artifact.path` 的输入应在 InputDef 用 `pattern` 限制为路径安全字符；最终仍由 Host 归一化并检查根目录包含关系，越界视为门禁失败/路径非法，不执行后续检查。

## 附录 B：Stage Result 契约（P0 规范）

每个由 Agent 执行的阶段应在 `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json` 写入 UTF-8 JSON 对象，其中 `<n>` 为当前 Attempt 序号。文件最大 1 MiB。

```ts
interface StageResultV1 {
  schemaVersion: 1
  status: 'success' | 'partial' | 'blocked'
  summary: string
  artifacts: string[]
  commits?: string[]
  openIssues: string[]
  requestedReview?: string[]
}
```

约束：

1. 严格 Schema：`schemaVersion`、`status`、`summary`、`artifacts`、`openIssues` 必填；`commits`、`requestedReview` 可选；拒绝未知字段。数组元素均为字符串；`summary` 限制 16,000 字符，各数组最多 256 项，单条字符串最多 4,000 字符。
2. `artifacts` 每项是工作区内相对路径，拒绝绝对路径、`..` 与越界符号链接；允许空数组。`commits` 为 7–64 位小写十六进制 Git 提交哈希。
3. 当 `artifact` 门禁路径等于当前阶段的规范 Stage Result 路径时，Host 自动按本 Schema 校验（无需在定义里声明 `jsonSchema`），并把通过校验的 JSON 快照、SHA-256 与解析出的 `status`/`summary` 存入 Host 证据；后续阶段交接引用该 Host 快照，不重新信任 Agent 可写路径中的可变文件。
4. `result.json` 是交接声明，只解析、不执行，不从中读取命令、路径参数或工具调用；`status` 不是成功证明，阶段成功只由声明的门禁决定。如需把 `status` 作为通过条件，应在 `artifact.jsonSchema` 或人工门禁中显式约束。
5. `status` 为 `partial` 或 `blocked` 时，Client 必须在阶段详情与人工审批界面显著提示；Host 记录该值供审计。
6. 文件缺失、JSON 非法、Schema 不符或路径越界时，对应 `artifact` 门禁失败，进入 `retry_wait` 或 `failed`，不创建下游会话。
