# dsh-plugin-workflow

`dsh-plugin-workflow` 把多个独立的 DSH 会话组织成可恢复的顺序工作流。Host 插件负责确定性状态机、门禁、重试和持久化；Client 插件在左侧“工作流”入口提供**按工作区隔离的 canvas 画布工作台**：每个阶段对应一个真实 DSH 会话和一张黑猫 Agent 工位节点，点击节点才进入该阶段的参数与运行详情。项目源码全部使用严格模式 TypeScript，由 `tsc` 编译到 `dist/` 后交给 DSH 加载。

## 快速开始

从源码检出后，先安装依赖并构建：`npm.cmd install --ignore-scripts`，然后 `npm.cmd run build`（Linux/macOS 使用 `npm`）。`dist/` 等构建产物不纳入 Git 版本控制。

1. 安装并启用本插件，然后刷新 DSH 页面。
2. 在侧边栏打开 **工作流**。在顶部栏选择目标工作区与工作流定义，画布会显示该工作区的定义锚点与阶段节点。
3. 在该工作区创建 `.dsh-plugin-workflow/workflows/<id>.yaml`，文件 `id` 与 `<id>` 必须一致；引用的角色放在 `.dsh-plugin-workflow/roles/<role>.md`。
4. 回到工作台点击 **刷新**；点击画布左侧的**工作流锚点**（或顶部“工作流详情”）打开定义详情，检查校验结果、门禁命令、工作目录、超时、角色哈希和写入范围，勾选确认后点击 **信任这个精确版本**，再返回画布。
5. 点击顶部 **启动运行** 填写输入。只有第一阶段会创建会话；后续阶段在上一阶段通过全部门禁（包括人工审批）后才惰性创建。点击阶段节点进入详情，可审批/拒绝人工门禁、查看门禁证据与审计、暂停/恢复/取消、人工重试或打开会话。

最小示例：

```yaml
schemaVersion: 1
id: minimal
name: 最小流程
version: 1
inputs:
  requirement:
    type: text
    label: 需求
    required: true
stages:
  - id: design
    name: 设计
    prompt: |
      根据需求完成设计：{{input.requirement}}
      将 Stage Result 写入 .dsh-plugin-workflow/runs/{{run.id}}/design/attempt-{{attempt}}/result.json
    gates:
      - type: artifact
        path: .dsh-plugin-workflow/runs/{{run.id}}/design/attempt-{{attempt}}/result.json
      - type: manual
        label: 确认设计
```

## 画布工作台

- **按工作区隔离**：顶部选择工作区后，画布只显示该工作区的定义与运行；画布视图（平移/缩放）与节点位置按 `工作区 + 工作流定义` 存入浏览器 localStorage（键前缀 `dsh-workflow.canvas.v1`），切换工作区、工作流互不影响。
- **一个会话一个节点**：画布左侧是工作流定义锚点，右侧按阶段顺序排列工位节点。每个节点对应一个真实 DSH 会话与一张原创内联 SVG“黑猫 Agent 工位”卡（黑猫、彩色项圈、白色桌椅、蓝色显示器）。待运行打盹、运行中敲键盘、等待人工审批、暂停、重试、取消、成功、异常等状态有不同姿态、显示器内容与项圈配色；`prefers-reduced-motion` 下关闭动画。节点铭牌展示阶段名、`<工作流名>_<阶段名>` 会话标题、状态、角色、门禁进度、尝试次数与会话短 id。
- **画布操作**：拖动空白平移、滚轮以指针为中心缩放（0.35–2×）、拖动节点调整位置；工具条提供 `+` / `−` / 百分比 / 适应画布 / 重置布局。顶部栏保留工作区、工作流、运行选择，校验/信任徽章，刷新、工作流详情与启动运行；左下运行控制条显示状态、短 runId、revision 并提供暂停/恢复/取消（取消仍走二次确认）。
- **点击节点才显示参数与运行详情**：有运行快照时显示阶段摘要 + 运行面板（时间线、尝试次数、请求、门禁证据、审批/拒绝、人工重试、审计、打开会话）；尚未运行时显示只读阶段参数（角色、模型覆盖、cwd、writeScope、超时、重试、Prompt、门禁、输入定义等）。返回按钮或 `Esc` 回到画布，画布视图与节点位置保留。点击工作流锚点或顶部“工作流详情”打开定义详情（校验、信任/撤销、门禁命令、角色哈希、启动入口）。弹窗继续使用焦点陷阱与 `Escape` 关闭。
- **显式信任与运行控制**：查看定义校验错误、语义/源文件哈希、角色哈希、所有门禁命令和写入范围声明；显式信任或撤销信任一个精确的定义哈希组合，只改注释或排版不会使信任失效；填写输入并启动运行；批准/拒绝人工门禁、暂停/恢复、取消运行、人工重试阶段、打开已创建的阶段会话。
- **Host 重启恢复**：Host 重启后按预分配的 `sessionId`、`requestId`、`attempt` 边界和持久门禁证据对账，不重复派发已受理的任务。
- **会话标题约定**：阶段会话创建/确认后、派发 prompt 前，Host 通过 DSH `sessionController.rename` 写入固定用户标题 `<工作流名>_<阶段名>`（例如 `实际运行冒烟测试_准备完成`）。若会话已有用户标题（包括本插件之前写入或用户手动改名）则保持原样，只有自动标题会被替换；超长标题由 DSH 按 `maxTitleBytes` 规范化/截断，会话列表以宿主实际接受的标题为准。该步骤 best-effort，失败只记 warning，不影响会话创建与派发。
- **范围说明**：工作流定义与角色仍由 `.dsh-plugin-workflow/workflows/*.yaml`、`.dsh-plugin-workflow/roles/*.md` 维护；本版画布提供可视化与运行操作，不提供在画布上编辑 YAML、拖线改流程或写回定义。

## 阶段完成契约

每个 Agent 阶段应写入：

```text
.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/result.json
```

```json
{
  "schemaVersion": 1,
  "status": "success",
  "summary": "完成了什么",
  "artifacts": ["docs/design.md"],
  "openIssues": []
}
```

Host 自动对这个规范路径执行严格 Stage Result v1 校验，并把通过校验的 JSON 快照、SHA-256 与摘要存入 Host 存储，供下游阶段交接引用。`partial` / `blocked` 只是声明，工作台会显著提示，但阶段是否成功仍只由门禁决定。

## 安全边界

- 信任后，门禁命令会在本机通过非交互式 shell 执行；信任前请检查所有命令、工作目录、超时和 `writeScope`。
- `writeScope` 仅用于 Prompt 提示和人工审阅，**不是沙箱**。阶段会话共享工作区，可能修改测试、脚本或配置；命令门禁通过只证明该命令在当时的工作区状态下成功。需要强隔离请为阶段配置限制工具的 Agent Preset，或等待后续版本的工作树隔离。
- 同一工作区同时只允许一个未终结 Run；`failed` 与 `paused` 仍持有工作区锁，取消或成功后释放。用户和其他 DSH 会话不受此锁约束。
- 工件与 `result.json` 位于 Agent 可写的运行目录中，一律按不可信输入处理。Host 证据副本和审计哈希链保存在 Host 专属存储 `%DSH_HOME%/dsh-plugin-workflow/state.json`（或 `$DSH_HOME/dsh-plugin-workflow/state.json`），不写入工作区运行产物目录。
- P0 只支持线性单链阶段、单 Windows/Linux 本地 Host、人工/产物/命令三类门禁；不支持并行、条件分支、在画布上可视化编辑/连线写回工作流定义（定义仍以 YAML 文件维护）和跨设备同步。

## 配置说明

- TypeScript 配置（`tsconfig*.json`）、DSH bundle patch（`cordis.patch.yml`）和冒烟工作流 YAML 都已在文件内带有维护注释；源码、测试和构建脚本也带有模块与关键流程注释。
- `package.json`、`package-lock.json` 与 `locale/*.json` 是严格 JSON，不能写注释；其字段含义、运行时配置（`stateDir`、`gateOutputBytes`）、Host 状态存储、构建产物与入口解析的关系见 [docs/configuration.md](docs/configuration.md)。
- 画布节点位置与缩放视图保存在 DSH Web GUI 的浏览器 localStorage（键前缀 `dsh-workflow.canvas.v1`，包含工作区与工作流 `id`，按阶段分别保存位置）；它们不属于 Host `state.json`，也不入库。点击画布工具条的“重置布局”可清除当前定义的位置并重新适应画布。

## 开发与测试

```powershell
npm.cmd install --ignore-scripts
npm.cmd run typecheck
npm.cmd run test
npm.cmd run build
npm.cmd run check
```

工程结构：

- `src/*.ts`：Host 编排引擎、定义校验、门禁、持久化、审计、RPC/SSE、真实 DSH 会话适配。
- `client.ts`：画布工作台浏览器脚本源码（画布舞台、猫工位 SVG、节点详情、弹窗与全部样式）。为避免宿主加载器限制，它不使用 ESM `import`/`export`，只通过 `window.__ModuleLoader__.load` 注册插件；React/DSH 注入边界在文件内声明了最小类型。
- `test/*.ts`：使用 `node:test` 的自动化测试。`tsconfig.test.json` 将其编译到 `build/` 后执行。
- `dist/`：`npm run build` 的产物，也是 `package.json` 的 `main`/`exports` 指向的运行时入口（`dist/index.js`、`dist/src/*.js`、`dist/client.js`）。修改源码后需要重新构建，再重载或重装插件。
- 包根目录只保留 TypeScript 源码与配置文件，不生成同名 JS。DSH 运行时入口和工作台脚本都由 `tsc` 输出到 `dist/`；如果当前 DSH 进程是在入口迁到 `dist/` 之前启动的，需要重启一次 DSH，让它按 `package.json` 重新解析入口。
- `docs/configuration.md`：配置字段、构建产物、DSH 激活配置和 Host 运行时状态说明（README 的“配置说明”入口）。

`tsconfig.base.json` 开启 `strict`、`noImplicitOverride`、`noFallthroughCasesInSwitch`、`noImplicitReturns`、`useUnknownInCatchVariables` 等严格选项；Host、Client 与测试分别使用 `tsconfig.json`、`tsconfig.client.json`、`tsconfig.test.json`。`npm run typecheck` 会同时检查三套配置，`npm run check` 依次执行类型检查、测试和构建。当前 33 项测试在 Windows 上 1 项符号链接用例跳过，其余通过。

测试使用可注入的时钟、会话适配器和门禁执行器，覆盖完整顺序成功链、自动重试、人工拒绝、超时、暂停/取消、幂等命令、运行锁、信任变化，以及设计文档 C1–C11 的崩溃注入与重启恢复。真实 DSH 依赖通过窄适配层访问：`sessionController`、`sessionData`、`workspaceRegistry`、`connection.fetch` 和 `session/event`。

本仓库还保留了一份用于真实安装验证的冒烟定义 `.dsh-plugin-workflow/workflows/live-smoke.yaml` 及角色 `.dsh-plugin-workflow/roles/smoke.md`。它在同一阶段执行一次无破坏性的命令门禁和一次人工确认，不会创建下游阶段；验证时会话标题应为 `实际运行冒烟测试_准备完成`。生成到 `.dsh-plugin-workflow/runs/` 的测试产物已加入 `.gitignore`。
