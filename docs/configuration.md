# 配置与维护说明

本文档说明仓库内各配置文件、构建输出、DSH 激活配置与 Host 运行时状态。源码、测试、TypeScript 配置、`cordis.patch.yml` 和冒烟工作流 YAML 的维护注释已经直接写在对应文件中；本文主要补充**无法内嵌注释的严格 JSON 文件**，并给出配置之间的整体关系。

> **为什么有些配置没有行内注释？**
> `package.json`、`package-lock.json`、`locale/*.json` 会被 npm、Node 或 DSH 直接按严格 JSON 解析，不能包含 `//`、`/* */` 或额外的 `_comment` 字段（会导致解析失败）。因此这些文件的字段含义记录在本文档中，不要向它们写入注释。TypeScript 的 `tsconfig*.json` 属于 JSONC，`tsc` 允许注释，已在文件内逐项说明。

## 1. package.json

| 字段 | 当前值 | 说明 |
|---|---|---|
| `name` | `dsh-plugin-workflow` | 包名，同时也是 DSH 插件行引用的 Host 包名和工作台 Client 模块注册 id；必须与 `cordis.patch.yml` 中的 `name` 一致。 |
| `version` | `0.1.0` | 本插件自身版本，与 DSH 版本无关；语义变更或发布时递增。 |
| `private` | `true` | 防止误发布到 npm registry；仓库可以公开，但安装使用本地目录 link 或 `plugin_manager`。 |
| `type` | `module` | 包内 `.js` 按 ESM 解释；配合 Host 的 `module: NodeNext`，相对导入需写 `.js` 后缀。 |
| `description` | 英文一句话简介 | 包元数据描述。GitHub 仓库 About 区的描述是单独通过 GitHub API 维护的，不会自动与此字段同步。 |
| `main` | `./dist/index.js` | DSH 解析 Host 入口时使用；`index.ts` 经 `tsc` 输出到此，重新导出 `apply` 和 `inject`。 |
| `exports["."]` | `./dist/index.js` | 包根导入入口，与 `main` 一致。 |
| `exports["./client"]` | `./dist/client.js` | DSH 客户端加载器读取的工作台浏览器脚本；必须是 `window.__ModuleLoader__.load(...)` 形态。 |
| `exports["./package.json"]` | `./package.json` | DSH 读取插件清单/回退元信息时需要访问包清单。 |
| `exports["./locale/*.json"]` | `./locale/*.json` | 插件元信息与界面本地化资源。 |
| `exports["./icon"]` | `./icon.svg` | DSH 插件列表与详情页使用的图标。 |
| `files` | `dist`、`cordis.patch.yml`、`locale`、`icon.svg`、`README.md` | `npm pack` 的打包白名单；本地 link 安装直接使用工作区文件，不经过该白名单。仓库文档 `docs/` 用于源码维护与 GitHub 阅读。 |
| `engines.dsh` | `^0.4.0-rc.1` | 声明的 DSH 兼容范围；当前已在 DSH `0.4.0-rc.1` 上安装与真实运行验证。升级 DSH 前先检查兼容性。 |
| `dependencies.ajv` | `^8.21.0` | Host 运行时依赖；产物门禁用于 JSON Schema 校验（含 2020-12 方言）。 |
| `dependencies.yaml` | `^2.9.1` | Host 运行时依赖；用于严格解析工作流 YAML（重复键拒绝、别名上限）。 |
| `devDependencies.typescript` | `^5.9.3` | 构建与类型检查工具，运行期不需要。 |
| `devDependencies.@types/node` | `^24.10.0` | Host 与测试使用的 Node 类型声明，运行期不需要。 |

### 1.1 npm scripts

所有脚本直接调用工作区内的 `node_modules/typescript/bin/tsc`，不依赖全局 `tsc` 或 `npx` 下载：

| 脚本 | 作用 |
|---|---|
| `build` | 编译 Host 到 `dist/`（`index.ts` + `src/**`），再编译 `client.ts` 到 `dist/client.js`。包根目录不生成 JS 文件。 |
| `typecheck` | 用 `--noEmit` 依次检查 Host、Client、测试三套 tsconfig；无输出即成功。 |
| `test` | 将 Host 与测试编译到 `build/`，再运行 `node --test build/test/*.test.js`；当前 33 项中 Windows 符号链接权限用例会自动跳过。 |
| `check` | 依次执行 `typecheck` → `test` → `build`；提交或重载插件前的完整验证入口。Windows PowerShell 下用 `npm.cmd run check`。 |

`package-lock.json` 是 npm 生成的锁文件（lockfileVersion 3），用于固定依赖树；不要手工编辑，也不要为避免 diff 而删除，应通过 `npm install` 更新。

### 1.2 dsh 配置块

```json
"dsh": {
  "bundle": { "patch": "./cordis.patch.yml" },
  "client": {
    "platform": "web",
    "immediately": true,
    "inject": [
      "@deepseek-ai/dsh-client-connection",
      "@deepseek-ai/dsh-client-locale",
      "@deepseek-ai/dsh-client-ui-layout",
      "@deepseek-ai/dsh-client-ui-sidebar",
      "@deepseek-ai/dsh-client-ui-workspace"
    ]
  }
}
```

- `dsh.bundle.patch`：告诉 DSH 这个包是 bundle，并指向要应用的插件行补丁文件 `cordis.patch.yml`。
- `dsh.client.platform`：工作台运行在 Web GUI（桌面端与 `dsh web` 的浏览器页面）。
- `dsh.client.immediately`：页面启动时即加载并注册工作台，而不是等到某个面板首次打开才惰性加载；侧边栏入口需要它。
- `dsh.client.inject`：Client 工厂运行前需要就绪的 DSH 客户端模块：连接、语言环境、布局、侧边栏、工作区。工作台通过 `ctx.slots`、`ctx.locale`、`ctx.uiWorkspace` 与这些模块交互。
- 当前没有配置 `dsh.client.external`：工作台只通过宿主模块表使用基线模块 `react`（`require('react')`）；如果以后新增非基线运行时 import，应在 `external` 中声明，避免重复打包宿主模块或破坏模块表。
- 不要在 Client 中打包第二份 React：`client.ts` 顶部只声明最小 React 边界类型，运行时由 DSH 的浏览器模块表提供。

## 2. TypeScript 配置（tsconfig*.json）

| 文件 | 范围 | 模块与输出 | 关键约束 |
|---|---|---|---|
| `tsconfig.base.json` | 公共基线 | 无输出 | `strict` 全套、`noImplicitOverride`、`noFallthroughCasesInSwitch`、`noImplicitReturns`、`useUnknownInCatchVariables`、`skipLibCheck` 等；所有子配置继承。 |
| `tsconfig.json` | `index.ts`、`src/**/*.ts` | `NodeNext` → `dist/` | Host 入口与实现；输出 `dist/index.js`、`dist/src/*.js`，并生成 `.d.ts` 与 source map。排除 `client.ts` 与 `test`。 |
| `tsconfig.client.json` | `client.ts` | `module: None` / `Classic` → `dist/client.js` | 使用 `DOM`、`DOM.Iterable` 类型；`types: []` 防止 Node 类型泄漏；不生成声明/source map；要求源码保持无 `import`/`export` 的浏览器脚本形态。 |
| `tsconfig.test.json` | `src/**/*.ts`、`test/**/*.ts` | `NodeNext` → `build/` | 输出测试用编译产物，不进入 `dist/`；排除 `client.ts` 与入口 `index.ts`。 |

各选项的逐项说明已写在对应 tsconfig 文件内（JSONC 注释）。维护提醒：

- 主机与测试的相对导入必须写 `.js` 后缀（例如 `./src/plugin.js`），这是 Node ESM + NodeNext 的要求；源文件实际是 `.ts`。
- 修改 `tsconfig.client.json` 的 `module`/输出形态前先确认 DSH 客户端加载器仍能接收普通脚本；不能简单改成 ESNext 输出。
- `typecheck` 必须同时通过三套配置；不要只在 IDE 里看 Host 报错。
- `dist/`、`build/`、`*.tsbuildinfo` 都是构建产物，已被 `.gitignore` 忽略。

## 3. cordis.patch.yml 与 Host 运行时配置

`cordis.patch.yml` 是 YAML（支持 `#` 注释），内容为向 DSH profile 插件树插入一行：

| 字段 | 当前值 | 说明 |
|---|---|---|
| `insert` | 单元素列表 | DSH bundle patch 的插入操作；插件管理器会把这行加入组合后的插件树。 |
| `id` | `workflow-orchestrator` | 稳定条目 id；在 profile 中通过 `plugin_manager` 操作时对应 `include:workflow-orchestrator`。 |
| `name` | `dsh-plugin-workflow` | 必须等于 `package.json` 的 `name`；决定 Host 模块解析、插件管理器和 Client 模块 id。 |
| `config` | `{}` | 传给 Host `apply(ctx, config)` 的对象。当前全部使用默认值。 |

### 3.1 Host 插件运行时配置项

字段类型定义在 `src/types.ts` 的 `WorkflowConfig`，实际读取位置在 `src/plugin.ts`：

| 字段 | 类型 | 默认值/行为 | 维护说明 |
|---|---|---|---|
| `stateDir` | `string`（可选） | 未设置时使用 `path.join(DSH_HOME ?? ~/.dsh, 'dsh-plugin-workflow')`；设置时经 `path.resolve` 解析，Workspace 状态文件为 `<stateDir>/state.json`。 | 修改前先停止/重载插件，避免新旧进程并发写同一状态文件；该目录不在工作区内，也不应提交到 Git。 |
| `gateOutputBytes` | `number`（可选） | 默认 `64 * 1024`（65536 字节），作为 `GateRunner` 的 `maxOutputBytes`。仅当值为 number 且 `Number.isSafeInteger` 时才采用，否则回退默认值。 | 命令门禁输出超过上限会被截断并标记 `outputTruncated=true`；证据中输出还会经过脱敏与长度截断。当前实现没有额外正数范围校验，部署时应配置为正的安全整数。 |
| 其他键 | `unknown` | 类型允许扩展并传给 `WorkflowEngine` 的 `config`，但当前 Host 插件与引擎没有读取其他键；未知字段目前不会生效。 | 插件未导出 `Config` schema，DSH 不一定提前校验字段；不要依赖拼写错误或未实现字段。 |

`cordis.patch.yml` 里所有可选字段说明与默认值以上表为准；修改补丁行后需要在插件管理器中重新组合 profile（例如对 `include:workflow-orchestrator` 执行 `set_plugin enabled: true`），或在下次启动 DSH 时生效。

### 3.2 Host 状态文件

- 默认路径：`%DSH_HOME%\dsh-plugin-workflow\state.json`（Windows）或 `$DSH_HOME/dsh-plugin-workflow/state.json`（Linux/macOS）；`DSH_HOME` 未设置时回退 `~/.dsh`。
- 结构（`schemaVersion: 1`）：`runs`、`audits`、`commands`、`trusts`、`workspaceAudits`。
- 写入方式：`FileStore` 先写同目录临时文件、`fsync` 后原子重命名替换；读取到损坏 JSON 或未知 schemaVersion 时，会把原文件改名为 `state.json.corrupt-<时间戳>` 并回退为空状态，同时由日志 warn 提示。
- 内容可能包含运行快照、人工反馈、门禁证据与命令输出摘要，属于 Host 私有数据；不要手工编辑，不要提交到 Git，也不要把 `stateDir` 指向共享工作区目录。
- Host 负责恢复：启动时会把未完成运行的自动门禁 `pending` 结果标为 `stale` 并重评，按 preallocated `sessionId`/`requestId`/Attempt 边界和持久证据对账；状态文件缺失/损坏时无法恢复旧运行，但不会阻止新运行。

### 3.3 会话标题与画布布局存储

- **阶段会话标题**：Host 在阶段会话创建/确认后、派发 prompt 前调用 `DshSessionAdapter.ensureTitle`（DSH 0.4.0-rc.1 对应 `sessionController.rename`），写入 `<definitionName>_<stageName>`（即 `<工作流名>_<阶段名>`，例如 `实际运行冒烟测试_准备完成`）的显式用户标题（`session/title`，`source.kind='user'`）。若最近一条标题已是用户标题（本插件先前写入或用户手动改名）则跳过，保证恢复/重试幂等且不覆盖改名；自动标题（fallback/模型生成）会被替换。DSH 会清洗控制字符、折叠空白并按 `maxTitleBytes` 截断，因此超长标题以宿主实际接受的文本为准；该步骤 best-effort，失败只记录 warning，不阻断会话创建或派发。
- **画布布局**：工作台在 DSH Web GUI 的浏览器 localStorage 中保存画布视图与节点位置，键前缀 `dsh-workflow.canvas.v1`：
  - `dsh-workflow.canvas.v1:view:<workspaceId>:<definitionId>` → `{"x":number,"y":number,"scale":number}`；
  - `dsh-workflow.canvas.v1:pos:<workspaceId>:<definitionId>:<stageId>` → `{"x":number,"y":number}`。
  键中的 id 经 `encodeURIComponent`；视图与位置按工作区+工作流定义隔离，不写入 Host `state.json`，也不纳入 Git。JSON 损坏或数值为 `NaN` 时忽略该条并回退默认位置/自动 fit；localStorage 不可用（隐私模式、配额）时静默降级为内存布局。“重置布局”会清除当前定义的全部阶段位置键并重新适应画布；需要人工重置时可在 WebView 中清除这些 localStorage 键或点击该按钮。

## 4. 工作区数据目录 `.dsh-plugin-workflow/`

该目录是**每个被工作流操作的目标工作区**的约定目录，不是 Host 状态存储：

| 路径 | 用途 | 是否入库 |
|---|---|---|
| `.dsh-plugin-workflow/workflows/<id>.yaml` | 工作流定义；文件 `id` 必须与文件名 `<id>` 一致。 | 本仓库保留 `live-smoke.yaml` 冒烟夹具；业务工作区按需创建。 |
| `.dsh-plugin-workflow/roles/<role>.md` | 阶段引用的角色提示词；角色内容快照与哈希参与信任绑定和 Run 记录。 | 本仓库保留 `roles/smoke.md`；它是交给 Agent 的 Prompt 内容，**不要**在里面加 HTML/注释式“注释”，否则会改变角色文本和哈希。 |
| `.dsh-plugin-workflow/runs/<runId>/<stageId>/attempt-<n>/...` | Agent 写入的产物、Stage Result `result.json`、命令输出快照、生成文件等运行产物。 | 已被 `.gitignore` 忽略，不入库。 |

信任与哈希要点：

- `definitionHash` 来自规范化后的语义定义，YAML 注释与排版不改变它，因此仅加注释不会使已有信任失效。
- `sourceHash` 来自原始文件字节，注释/排版变动会改变它；它用于显示和来源记录，不单独决定信任。
- 角色内容哈希进入信任键，修改 `roles/*.md` 或引用关系会要求重新信任。
- `live-smoke.yaml` 是真实 DSH 端到端验证夹具（README 中有说明），不是自动化测试依赖；它在当前工作区被信任的记录保存在 Host 状态文件中，不会随仓库迁移到其他机器。

## 5. 构建产物与 DSH 入口解析

构建数据流：

```text
index.ts + src/*.ts  --tsc tsconfig.json-->          dist/index.js + dist/src/*.js
client.ts            --tsc tsconfig.client.json-->   dist/client.js
test/*.ts + src/*.ts --tsc tsconfig.test.json-->     build/**
```

- `dist/` 是正式运行产物，`package.json` 的 `main`、`exports` 指向它；`dist/` 与 `build/` 均被 Git 忽略。从源码检出后必须执行 `npm.cmd run build`。
- 包根目录只保留 TypeScript 源码与配置文件，不再生成同名 `index.js`/`client.js`。DSH 按 `package.json` 的 `main` / `exports` 从 `dist/` 解析 Host 入口和工作台脚本。
- 历史兼容说明：TypeScript 迁移早期曾在包根目录生成兼容入口，以兼容已缓存旧路径的运行中 DSH；该方案现已移除。如果某个 DSH 进程在移除前启动并仍缓存旧入口，需要重启 DSH 一次，让它重新解析到 `dist/`；新启动的 DSH 不受影响。
- 每次修改 `src/`、`client.ts` 或 `index.ts` 后：先 `npm.cmd run check`，再在 DSH 中重新加载插件并刷新页面；仅修改注释/文档时也建议跑一次完整检查确认无格式或配置破坏。

## 6. 严格 JSON 资源与 `.gitignore`

- `locale/en.json`、`locale/zh.json`：严格 JSON 本地化资源，供 DSH 插件清单/元信息与界面文案使用。`meta.title`、`meta.description` 出现在插件展示中；`name`、`nav` 以及其余 key 供本地化界面使用。新增/修改 key 时保持中英文文件 key 对齐；工作台 `client.ts` 内另有内置 `MESSAGES` 回退字典，二者不要混为一谈。JSON 文件不能写注释。
- `locale` 的键值属于用户可见文本，修改时注意中英文一致性，不要为了注释改变值。
- `.gitignore` 分组说明见文件内注释：忽略依赖、构建输出、工作流运行产物与日志；源码、测试、配置、文档、`package-lock.json` 与冒烟夹具（除 `runs/`）纳入版本控制。

## 7. 修改配置后的检查清单

1. 运行 `npm.cmd run check`（或 Linux/macOS 下 `npm run check`）：三套 tsconfig 类型检查、33 项测试（Windows 上 1 项符号链接用例跳过）、构建全部通过。
2. 若改了 `cordis.patch.yml`、`package.json` 或 Host 运行时配置：在 DSH 插件管理器中对 `include:workflow-orchestrator` 执行 `set_plugin`（`enabled: true`）触发 profile 重组，确认返回 `application: applied`；必要时重启 DSH 让入口解析重新读取 `package.json`。
3. 如果当前 DSH 进程在早期版本（包根目录曾生成 `index.js`/`client.js`）启动并缓存了旧入口，需重启 DSH 一次，使其按 `package.json` 解析到 `dist/index.js` / `dist/client.js`；之后正常构建与重载即可。
4. 打开工作台确认侧边栏入口、画布节点、工作区/工作流/运行选择器与缩放/平移/节点拖拽可用；点击节点应进入阶段参数/运行详情并能返回画布。若修改了工作区 YAML/角色，重新审阅校验结果并按需信任新哈希。
5. 若修改了工作流语义或会话命名，用真实冒烟运行（`.dsh-plugin-workflow/workflows/live-smoke.yaml`）验证真实会话、命令门禁和人工审批成功，并确认 DSH 会话列表中的阶段会话标题为 `实际运行冒烟测试_准备完成`；不要只依赖单元测试。

## 8. 注释维护约定

- 新增或修改模块时，先更新文件头模块注释：职责、输入/输出、关键状态与不变量、外部边界与失败语义。
- 公开导出（类型、函数、类、接口、RPC 方法）使用 JSDoc，注明参数、返回值、抛出的稳定错误码或副作用；私有复杂方法解释“为什么”和恢复/幂等假设，不给显然赋值逐行加注。
- 注释以中文为主、保留英文标识符与错误码；注释必须与实现同步，行为变化时同一提交更新对应注释。
- `dist/`、`build/` 是生成物，不在生成物中手写注释；修改 `.ts` 后重新构建即可。

相关文档：项目使用说明见 [README.md](../README.md)；完整设计约束与状态机说明见 [dsh-workflow-orchestrator-design.md](dsh-workflow-orchestrator-design.md)。
