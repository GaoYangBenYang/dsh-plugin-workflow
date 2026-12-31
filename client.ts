// ===========================================================================
// DSH Workflow 工作台 —— 浏览器端插件 UI（单文件，人工维护说明）
// ===========================================================================
//
// 一、这个文件是什么
//   整个工作台（侧边栏入口图标、按工作区隔离的 canvas 画布、猫 Agent 工位节点、
//   定义/阶段详情页、启动与取消弹窗、通知条、内联 SVG 图标与全部样式）都在本文件内
//   完成，不依赖其他前端模块、CSS 文件、外部图片/字体/图标库或 JSX 编译步骤。
//   外层主区域是一块可平移/缩放的无限画布：每个工作流阶段对应一个会话和一个
//   SessionPod（黑猫在工位前的原创内联 SVG 小场景），节点详情才显示参数与运行操作。
//
// 二、构建与运行时约束（改动前务必阅读）
//   1. 本文件由 tsc 以 `module: None` 单独编译：它不是 ESM/CJS 模块，顶层没有
//      import/export，也不应新增，否则会改变输出形态并破坏宿主加载方式。
//   2. 运行时唯一的 React 来源是末尾 `window.__ModuleLoader__.load(...)` 的
//      factory：factory 内只调用一次 `require('react')`，再解构
//      useState/useEffect/useRef/useMemo。模块 id 固定为
//      `dsh-plugin-workflow`，Host 按该 id 识别插件，不要改名或重复注册。
//   3. 没有 JSX：所有界面都通过 `h = React.createElement` 构造；组件是普通函数，
//      直接调用 React Hooks，并返回 ReactElement 或 null。
//   4. 样式全部位于下方 `const CSS` 模板字符串，经根节点内的 `<style>` 注入。
//      类名统一 `dsh-workflow-` 前缀；界面框架/文字/边框/背景优先使用宿主注入的
//      `--dsw-alias-*` CSS 变量（另有局部 `--dsw-workflow-radius`），随浅色/深色主题
//      自动切换。仅有两类有意写死的颜色：① 猫工位“mini office”插画与节点浅色卡面
//      （奶白/暖灰、黑猫、蓝色显示器、彩色项圈，保证在深色画布上仍清晰温馨）；
//      ② 少量插画状态色（成功绿、警告橙、失败红等）。这些固定色都保证与相邻文字
//      的对比度，界面控件和正文仍使用宿主 token；响应式规则见 CSS 末尾媒体查询。
//   5. 本文件只维护源码；编译产物（dist 等）由构建流程生成，不要直接修改。
//
// 三、DSH 注入的上下文（ctx: WorkflowClientContext）
//   - ctx.locale：`getSnapshot().active` 读取当前语言，`subscribe(listener)` 订阅
//     切换并返回取消订阅函数；Workbench 用本地 locale 状态驱动 `translate`。
//   - ctx.slots：`inject(name, cb)` 声明依赖并执行注册，`register` 把组件挂到
//     宿主 Slot。本文件注册两个 Slot：
//       * `sidebar.panellist`：侧边栏入口，组件 NavIcon，参数 id='workflow'、
//         order=20、label 为按当前语言动态取值的函数（点击/渲染时才会变化）；
//       * `main`：主工作区，key='workflow'，组件为 `makeWorkbench(ctx)` 返回的
//         Workbench 函数组件。
//   - ctx.uiWorkspace：`openSession(sessionId)` 让宿主切换到指定 Agent 会话；
//     仅在 `sessions.open` RPC 成功返回 sessionId 后调用（见 openSession）。
//
// 四、页面结构（自上而下；不再渲染旧式左侧定义/运行列表）
//   `.dsh-workflow-root`（撑满宿主主区域、纵向 flex、overflow hidden）
//     ├─ <style>{CSS}
//     ├─ header.dsh-workflow-header.dsh-workflow-topbar：品牌区 + 工作区/工作流/运行
//     │    三个下拉选择 + 校验/信任徽章 + 刷新 + 工作流详情 + 启动运行主按钮
//     ├─ main.dsh-workflow-main（flex 1、position relative、overflow hidden）
//     │    ├─ Notice：绝对定位在画布/详情上方的浮层通知（error 常驻 / success 5 秒消失）
//     │    ├─ CanvasStage（canvas 就绪时始终挂载；详情打开时 visibility 隐藏以保留视图）
//     │    │    ├─ CanvasBackdrop：主题渐变 + 点阵网格 + 柔和装饰光斑
//     │    │    ├─ viewport（原生 wheel 监听、空白拖拽平移）→ world（translate+scale）
//     │    │    │    ├─ SVG 曲线连接：锚点 → 阶段 1 → 阶段 2 …
//     │    │    │    ├─ DefinitionAnchor：工作流锚点节点（点击打开定义详情）
//     │    │    │    └─ SessionPod × N：每个阶段一张猫工位节点卡（点击打开阶段详情）
//     │    │    ├─ 缩放工具条（百分比 / + / − / 适应画布 / 重置布局）
//     │    │    └─ 底部操作提示（仅在画布宽度足够、不拥挤时出现）
//     │    ├─ RunDock：左下角运行控制条（状态、短 runId、revision、暂停/恢复/取消）
//     │    ├─ runError 浮层卡片（运行详情加载失败时，不遮挡阶段节点）
//     │    ├─ CanvasStateCard：加载/无工作区/无定义/定义无效/错误时的居中浮层卡片
//     │    └─ DetailView（detailView 非空时覆盖画布）：面包屑/返回按钮 + 节点标题 +
//     │         会话标题 + 徽章 + 当前 run + 打开会话；定义详情复用 DefinitionPanel，
//     │         阶段详情有运行时复用 RunPanel，无运行时使用只读阶段参数视图
//     ├─ StartModal（startTarget 非空时）：启动运行、填写 inputs
//     └─ CancelModal（askCancel 为真时）：取消运行二次确认
//
// 五、数据加载模型（RPC + SSE + 轮询兜底）
//   - 所有业务读写都走 `POST /api/workflow/rpc`，JSON 请求体为
//     `{ method, params }`，响应信封为 `{ ok: true, value }` 或
//     `{ ok: false, error: { code, message, details } }`。`rpc<T>` 负责校验信封、
//     把失败转成带 `code`/`details` 的 Error；`friendlyError` 把错误码映射为
//     本地化文案（未知错误回退到服务端 message 或 String(error)）。
//   - 事件流 `GET /api/workflow/events`（SSE）：只解析 `data:` 行中
//     `type === 'changed'` 的失效通知；收到后 90ms 防抖，再调用上层传入的
//     `onChanged`（即 `triggerReload`）。连接失败/结束 1800ms 后重连；另有一个
//     5 秒定时器直接触发同一个 notify，作为 SSE 断流或漏事件时的轮询兜底。
//   - SSE/轮询只做“失效通知”，自身不携带也不写入业务数据：`reload` 递增后，
//     由各 useEffect 重新拉取 `definitions.list` + `runs.list`（依赖
//     [workspaceId, reload]）与 `runs.get`（依赖 [selectedRunId, reload]）。
//     SSE 不会重复触发工作区列表刷新；工作区列表只在 `workspacesReload`
//     变化时拉取（初始挂载、手动刷新按钮或工作区加载失败后的重试）。
//   - 写操作成功（runCommand）和操作失败（handleError）也会 `triggerReload`，
//     保证列表/详情与服务端对齐；启动成功（submitStart）另外直接写入返回的
//     运行详情并选中新运行。
//   - 画布选择上下文：workspaceId → definitions + runs（均限定当前工作区）；
//     selectedDefinitionId → 画布节点（来自该定义 YAML）；selectedRunId → 运行详情与
//     RunDock。运行候选 `definitionRuns` 由 `runs` 过滤定义并按 updatedAt 倒序排序，
//     默认选最新 run（无运行则 null）；顶部运行下拉只列出这些候选。
//   - canvas 节点不必等待 runDetail：定义有效时即可渲染阶段（无运行时为“待运行”打盹
//     姿态）；runDetail 仅用于覆盖阶段状态/门禁进度/会话短 id 与运行操作。定义无效
//     （ok:false 或无 definition）时不渲染节点，改在画布上层显示错误摘要卡片。
//
// 六、状态与竞态防护（维护时最需要小心的部分）
//   - 取消标记：三个数据加载 effect 都用局部 `cancelled` 布尔量；依赖变化或
//     卸载时 cleanup 把它置 true，晚到的 Promise 回调直接 return，不覆盖新状态。
//     RPC fetch 本身未传 AbortSignal（不会真正中止网络请求），只是丢弃结果；
//     只有 SSE 使用 AbortController，在 cleanup 中 abort 并清理定时器。
//   - `previousWorkspaceRef`：记录上一次真正加载的工作区 id。仅当 workspaceId
//     发生变化时才 `setLoading(true)` 进入全屏 loading 并清空错误；由 SSE/
//     轮询/命令成功触发的后台刷新（reload 变化而 workspaceId 不变）不会切换
//     loading，也不会先清空 definitions/runs，使定义/运行数据与画布节点保持挂载。
//   - `loadedRunIdRef`：记录当前详情已加载到哪个 run。首次切换到新 run 时才清
//     空旧详情/错误；同一 run 的后台刷新会保留现有详情直到新响应回来，避免闪白
//     与焦点丢失。响应还必须满足 `value.run.id === selectedRunId` 才写入，
//     防止旧请求/错误响应覆盖当前选择；渲染层再用
//     `runDetail.run.id === selectedRunId` 做最后一道校验。
//   - 运行选择回退（两个 effect，顺序/依赖很关键）：
//       * 定义变化 effect（仅依赖 selectedDefinitionId）：关闭旧详情/阶段/受控输入，
//         并从当前 runs 中为新定义选最新 run（若当前 run 仍属于该定义则保留）；
//       * 列表刷新 effect（依赖 [runs, selectedDefinitionId]，不依赖 selectedRunId）：
//         读取 selectedRunIdRef，当前 run 仍在当前定义的 runs 中则保留，否则回退最新
//         或 null；运行被移除时关闭阶段详情并清空反馈/重试。故意不依赖 selectedRunId，
//         否则 submitStart 刚选中新 run、runs 列表尚未 reload 时会把新选择误判为失效。
//   - 选择切换：selectWorkspace / selectDefinition / selectRun / 节点点击会显式重置
//     下游选择、详情页 detailView、阶段、反馈/重试文案与旧错误；切工作区额外清空弹窗、
//     通知、细节状态，并关闭旧详情。详情页滚动容器在 detailView/工作区/定义/运行变化时
//     把 scrollTop 归零（不含 reload，后台刷新保留滚动位置）。
//   - 详情页视图：`detailView` 为 null/definition/stage；打开详情时 CanvasStage 不卸载，
//     只由 `isHidden` 设置 visibility:hidden，视图与节点位置保留在内存中；详情内切换
//     阶段（RunPanel 时间线）同步 detailView.stageId 与 selectedStageId；定义移除该阶段
//     时自动关闭阶段详情。Escape 关闭详情只注册在详情打开期间，弹窗打开时凭
//     dialogOpenRef 让位给 Modal 自己的 Escape 处理；从画布打开详情时焦点移到返回按钮。
//   - 画布状态：CanvasStage 以 `workspaceId|definitionId` 为 key 重新挂载；挂载时从
//     localStorage 读取该上下文的 view 与阶段位置，缺失时自动 fit。拖拽/平移用 window
//     pointermove/up，超过 5px 才算拖拽；拖拽后的 click 由 suppressClickUntilRef 时间窗抑制。滚轮用
//     原生 non-passive 监听并 preventDefault；视图写入防抖（滚轮 160ms）或结束时落盘。
//   - 幂等与并发：每次写操作都用 `newCommandId()` 生成新的幂等 commandId；
//     运行相关命令带 `expectedRevision`（来自当前 runDetail），定义信任/启动带
//     `expectedDefinitionHash`。若服务端返回 `run/revision-conflict`，
//     handleError 显示“状态已变化，已加载最新状态”并触发 reload；这不是重试
//     写操作，而是让用户基于新 revision 再做决定。
//   - 通知：成功通知 5 秒后自动关闭（notice effect 只对 kind='success' 设时器，
//     notice 对象变化会重置计时）；错误通知常驻，需手动 Dismiss 或被新通知替换；
//     切换工作区时清空 notice。工作区/列表错误显示在画布居中错误卡；运行详情错误显示
//     在画布上方小错误卡（不遮挡节点；详情内由参数视图 callout 展示）；操作失败走通知条。
//
// 七、主要用户流程
//   - 信任：DefinitionPanel 展示定义/源文件哈希、门禁命令、阶段策略、写入范围与
//     角色哈希 → 用户勾选确认框 → 点击信任 → `definitions.trust`
//     （expectedDefinitionHash + commandId）→ 成功后清空勾选并 reload，列表中的
//     trusted 徽标随之刷新；撤销走 `definitions.revokeTrust`（同样带哈希与
//     commandId）。定义 id 或其 definitionHash 变化时自动取消勾选。
//   - 画布操作：顶部栏选工作区/工作流/运行；“工作流详情”或锚点打开定义详情（信任/
//     审阅/校验错误）；点击阶段节点（或 Enter/Space）打开阶段详情（有运行状态时复用
//     RunPanel，否则只读参数视图）；返回按钮或 Escape 回到画布。空白拖拽平移、滚轮以
//     指针为中心缩放（0.35–2）、节点拖拽改位置（5px 阈值）、工具条 +/−/百分比/适应画布/
//     重置布局；运行控制条在左下（暂停/恢复/取消，取消仍走二次确认弹窗）。
//   - 启动：只有定义 ok 且 trusted、且工作区没有 activeRun 时才真正打开 StartModal →
//     填 inputs → 前端校验 required（trim 后非空）→ `runs.start`
//     （inputs、expectedDefinitionHash、commandId）→ 成功后关闭弹窗、回到画布、选中新
//     run 及其 currentStageId、写入返回详情、显示 started 通知并 reload；失败时由
//     StartModal 捕获并把 friendlyError 显示在弹窗内，弹窗不关闭。顶部“启动运行”在定义
//     无效/未信任时仍可点击：打开定义详情并显示明确通知（引导审阅/查看校验错误）；有
//     activeRun 时只提示 workspaceBusy（附短 runId）。阶段参数视图在已信任且无 activeRun
//     时也提供同一启动入口（仍走 requestStart → StartModal）。
//   - 人工门禁：RunPanel 仅在正在查看 currentStage、最新 attempt 的人工门禁
//     result 为 pending、且 detail.actions.approve 为真时显示反馈框与批准/拒绝
//     按钮。批准可留空反馈；拒绝必须填写（按钮禁用 + 前端校验 + 后端
//     `gate/feedback-required` 映射）。提交 `gates.approve` / `gates.reject`，
//     携带 gateEvaluationId、gateIndex、expectedRevision、feedback、commandId；
//     成功后清空 feedback 并用返回详情覆盖。
//   - 重试：detail.actions.retry 且查看 currentStage 时显示重试原因输入框，
//     原因 trim 后非空才能点击（按钮禁用）；`stages.retry` 携带 reason、
//     targetAttempt（当前阶段已累计的 attempts 数）、expectedRevision、commandId，
//     成功后清空 retryReason 并写入返回详情。
//   - 暂停/恢复/取消：RunDock 与 RunPanel 都按 detail.actions.pause/resume/cancel 显示
//     对应按钮（RunDock 仅在有已校验 runDetail 时显示操作；取消另外排除 succeeded/
//     cancelled 状态）；pause/resume 直接走 runCommand；cancel 先打开 CancelModal，由
//     用户确认后才执行 `runs.cancel`，成功后关闭弹窗；三者成功都会 setRunDetail 覆盖为
//     最新详情，并触发 reload 校准列表。
//   - 打开会话：RunPanel 按本地推导的 `stageCanOpen`（最新 attempt 已创建 session、
//     未处于 create 失败相位、stage.sessionIds 包含该 session、stage 状态不是
//     pending/creating）显示“打开会话”；`sessions.open({ runId, stageId })`
//     成功后调用 `ctx.uiWorkspace.openSession(value.sessionId)` 让宿主切换会话。
//   - 错误：工作区/列表加载错误在画布上层渲染 CanvasStateCard（带刷新按钮，role=alert）；
//     运行详情加载错误在画布上方显示小错误卡（详情内由参数视图 callout 带重试）；操作类
//     错误被 runCommand/handleError 转成 Notice；弹窗内校验/启动错误在弹窗内就地显示。
//     `run/not-found` 在加载详情时被视为运行已不存在，静默清空选择并关闭阶段详情；
//     `run/revision-conflict` 走专门文案。定义无效（ok:false）时画布中央卡片列出校验错误
//     摘要，并提供“查看校验错误”打开定义详情与刷新按钮。
//
// 八、i18n / 主题 / 无障碍
//   - 文案集中在 `MESSAGES.en` / `MESSAGES.zh`，key 多为 camelCase 语义名，状态类
//     key（pending、running、succeeded 等）直接作为 `t(status)` 的查询 key；
//     `translate` 先按 locale 前缀选语言，缺失时回退英文，再缺失回退 key 本身，
//     并替换 `{name}` 占位符。新增状态/错误码需同时补齐 en 与 zh。
//   - 主题：框架/文字/边框/背景使用宿主 `--dsw-alias-*` 变量与 `color-mix` 派生状态色；
//     徽标/横幅/节点用 `data-tone`/`data-kind`/`data-trusted`/`data-pose` 驱动颜色。猫工位
//     插画与节点浅色卡面使用固定暖色 mini office 调色板（与深色画布形成温馨对比）；状态
//     色、徽章文字均按对比度挑选，界面控件仍走主题 token。画布背景在浅色/深色主题下都
//     由 token 派生渐变/点阵/光斑。
//   - 无障碍：header/main/section 语义化；工作区/工作流/运行下拉、画布工具条、RunDock、
//     弹窗、阶段组都有 aria-label；锚点为原生 button + aria-label；阶段节点为 role=button、
//     tabIndex=0，Enter/Space 打开详情，aria-label 描述阶段/状态/会话名；SVG 插画
//     aria-hidden，状态语义完全由文字徽章/flag/aria-label 承担；加载/空态用 role=status，
//     错误/无效定义用 role=alert；main 在写操作/加载中 aria-busy；交互元素保留
//     focus-visible 轮廓；图标 aria-hidden；反馈框与重试原因有 label（反馈 label 用
//     sr-only）；Modal 有 role=dialog、aria-modal、aria-label，并实现初始焦点、Tab 焦点
//     陷阱、Escape 关闭与关闭后还原焦点；详情页返回按钮在打开详情时接收焦点，Escape 返回
//     画布（弹窗优先）。注意：Modal 未锁定 body 背景滚动；但工作台根节点撑满主区域并
//     overflow:hidden，画布用内部平移/缩放，详情页与弹窗各自内部滚动，不产生整页滚动条。
//   - 动效：猫工位动画只使用 CSS（paw 敲击、尾巴摆动、zzz 漂浮、扫描线、进度条、星光、
//     蒸汽、重试旋转、警示抖动等）；`prefers-reduced-motion: reduce` 下统一关闭动画与
//     过渡（并隐藏扫描线）。拖拽/缩放不使用动画，减少晕动并保持跟手。
//
// 九、维护约定
//   - 本文件用注释分段组织：React 运行时边界 → DSH/RPC/数据模型 → 组件 props →
//     事件与工具函数 → 通用组件 → 样式 → 业务组件 → 画布模型/持久化 → 原创猫 SVG →
//     节点组件 → CanvasStage → 详情页组件 → SSE Hook → Workbench → 插件注册。新增代码
//     请沿用对应分区与中文 JSDoc。
//   - 修改数据流/竞态逻辑时，同步检查上方第六节与相关 effect 内联注释；改动
//     组件 props 时同步对应 interface 的 JSDoc；新增 RPC 字段/错误码时同步
//     `WorkflowRpcParams`、`friendlyError` 与 `MESSAGES`。
//   - 修改节点尺寸/间距时同步 CSS 与 CANVAS_ANCHOR_*/CANVAS_POD_*/CANVAS_STAGE_STEP
//     常量（fit 与连线依赖这些常量）；新增猫姿态时同步 CatPose、CAT_PALETTES、
//     CatWorkstation 的屏幕/表情/前后爪/漂浮图形与 deriveStageNodeState 映射。
//   - 不要用忽略类型检查的指令或宽泛类型绕过严格检查，也不要通过 import/export
//     重构本文件（见第二节）。
// ===========================================================================
// ---------------------------------------------------------------------------
// DSH-injected React boundary. The host supplies React at runtime; this
// project intentionally carries no @types/react, so only the surface used by
// this browser script is declared here.
// ---------------------------------------------------------------------------

// 【React 运行时边界类型】
// 这些声明只是为了让本文件在“没有 @types/react、也没有 JSX”的条件下通过严格
// TypeScript 检查；真正的 React 实现由 Host 在运行时通过 require('react') 提供。
// 维护规则：
//   - 新增 React API（useCallback/useId/useContext 等）时，在下方 ReactRuntime
//     中补签名，并在 factory 开头从 React 解构；否则 tsc 会报错。
//   - 新增元素种类或需要特殊 props 的元素时，补充对应的 *Attributes 接口和
//     CreateElement 重载；普通 HTML 属性可依赖 CommonElementAttributes 的索引签名。
//   - 不要为了类型“完整”而引入宽泛类型或忽略检查的注释；这里的类型故意只覆盖实际使用面。
/** React 列表 key 的合法取值。 */
type Key = string | number;

/** React 元素的只读最小形状；本文件只把它当返回值/children 传递，不读取其字段。 */
interface ReactElement {
  readonly type: unknown;
  readonly props: unknown;
  readonly key: Key | null;
}

/** h() 允许的 children 类型：元素、文本、数字、布尔/空值以及嵌套数组。 */
type ReactNode = ReactElement | string | number | boolean | null | undefined | ReactNode[];

/** React.Fragment 的运行时标记（与 ReactRuntime.Fragment 对应），仅用于类型区分。 */
interface ReactFragment {
  readonly __reactFragment: true;
}

/** 函数组件签名：本文件有些组件可返回 null（Notice/GateEvidence/StartModal 等），故允许 null。 */
type ComponentType<P extends object> = (props: P) => ReactElement | null;

/**
 * 内联 style 对象的最小声明。
 * 数字/字符串均可；React 会把数字按属性语义处理（如 flex: '0 0 auto' 用字符串）。
 */
interface CSSProperties {
  [property: string]: string | number | undefined;
}

/** input/textarea/select 受控事件的最小形状，只读取 target/currentTarget（原生 DOM 元素）。 */
interface WorkflowChangeEvent<T extends Element> {
  readonly target: T;
  readonly currentTarget: T;
}

/** useRef 返回的可变引用（本文件在 effect 中直接读写 .current）。 */
interface MutableRefObject<T> {
  current: T;
}

/** 只读引用形状（用于函数参数类型 Ref<T> 的兼容）。 */
interface RefObject<T> {
  readonly current: T | null;
}

/** div/main 的 ref 允许传入的可变或只读引用。 */
type Ref<T> = MutableRefObject<T | null> | RefObject<T>;

/**
 * h() 调用的通用属性集合。
 * - 常见 HTML/ARIA/data-* 属性显式列出，方便检索；
 * - 末尾索引签名 `[attribute: string]: unknown` 允许传入尚未声明的普通属性
 *  （例如 'aria-controls'、'data-*'），这是避免为每个标签写完整 DOM 类型的关键；
 * - `onClick`/`onMouseDown` 只声明了本文件用到的鼠标事件；画布拖拽/节点键盘打开另加
 *   `onPointerDown`/`onKeyDown`（使用 DOM 原生事件类型的最小属性面，React 运行时传入的
 *   SyntheticEvent 同样满足这些属性）；
 * - 需要被 React 严格检查的事件请加专用 Attributes 重载（如 input/textarea/select/form）。
 */
interface CommonElementAttributes {
  key?: Key;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  id?: string;
  title?: string;
  role?: string;
  tabIndex?: number;
  disabled?: boolean;
  type?: string;
  htmlFor?: string;
  onClick?: (event: MouseEvent) => void;
  onMouseDown?: (event: MouseEvent) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPointerDown?: (event: PointerEvent) => void;
  'aria-label'?: string;
  'aria-hidden'?: string | boolean;
  'aria-pressed'?: string | boolean;
  'aria-modal'?: string | boolean;
  'aria-current'?: string | boolean | undefined;
  'aria-busy'?: string | boolean;
  'data-tone'?: string;
  'data-kind'?: string;
  'data-trusted'?: string;
  [attribute: string]: unknown;
}

/** 受控 checkbox/input 属性；事件 target 明确为 HTMLInputElement（读取 checked）。 */
interface InputAttributes extends CommonElementAttributes {
  checked?: boolean;
  onChange?: (event: WorkflowChangeEvent<HTMLInputElement>) => void;
}

/** 多行文本输入属性；用于 StartModal 的 inputs、RunPanel 的 feedback/retryReason。 */
interface TextareaAttributes extends CommonElementAttributes {
  value?: string;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  onChange?: (event: WorkflowChangeEvent<HTMLTextAreaElement>) => void;
}

/** 受控下拉框属性；目前仅工作区选择器使用（读取 value）。 */
interface SelectAttributes extends CommonElementAttributes {
  value?: string;
  disabled?: boolean;
  onChange?: (event: WorkflowChangeEvent<HTMLSelectElement>) => void;
}

/** 表单属性；StartModal 用 onSubmit 拦截默认提交（event 为原生 SubmitEvent）。 */
interface FormAttributes extends CommonElementAttributes {
  onSubmit?: (event: SubmitEvent) => void;
}

/** 带 ref 的 div：Modal 容器用 ref 计算焦点陷阱与初始焦点。 */
interface DivAttributes extends CommonElementAttributes {
  ref?: Ref<HTMLDivElement>;
}

/** 带 ref 的 main（保留最小类型声明；当前画布主区域不直接挂 ref，详情滚动由 div ref 承担）。 */
interface MainAttributes extends CommonElementAttributes {
  ref?: Ref<HTMLElement>;
}

/** 带 ref 的 button：详情页返回画布按钮在打开详情时接收初始焦点。 */
interface ButtonAttributes extends CommonElementAttributes {
  ref?: Ref<HTMLButtonElement>;
}

/**
 * React.createElement 的最小重载集合（本文件别名 h）。
 * 重载顺序决定类型推导：
 *   1. Fragment；
 *   2. 需要专用属性/事件类型的原生元素：input/textarea/select/form/div/main/button；
 *   3. 普通字符串标签（button/span/section/h1/pre/details 等）走通用属性；
 *   4. 函数组件走 ComponentType<P>，并允许附加 key。
 * 新增带 ref 或特殊事件的标签时，应像 div/main 一样补 *Attributes 与重载；
 * 仅需普通 HTML 属性时，通用字符串重载已足够（多余属性由索引签名放行）。
 */
interface CreateElement {
  (type: ReactFragment, props?: null, ...children: ReactNode[]): ReactElement;
  (type: 'input', props?: InputAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: 'textarea', props?: TextareaAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: 'select', props?: SelectAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: 'form', props?: FormAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: 'div', props?: DivAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: 'main', props?: MainAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: 'button', props?: ButtonAttributes | null, ...children: ReactNode[]): ReactElement;
  (type: string, props?: CommonElementAttributes | null, ...children: ReactNode[]): ReactElement;
  <P extends object>(type: ComponentType<P>, props?: (P & { key?: Key }) | null, ...children: ReactNode[]): ReactElement;
}

/** useState 的 setter 入参：直接值或基于旧值的函数。 */
type SetStateAction<S> = S | ((previousState: S) => S);
/** useState 返回的 setter。 */
type Dispatch<A> = (value: A) => void;
/** useEffect 回调：可返回清理函数（本文件所有 effect 都按此约定清理订阅/定时器）。 */
type EffectCallback = () => void | (() => void);

/**
 * 本文件实际使用的 React 运行时 API 集合。
 * 新增 Hook 时务必同时在此声明、在 factory 中解构，并确认 Host 提供的 React
 * 版本支持；当前 useState/useEffect/useRef/useMemo 足以覆盖全部交互与派生状态。
 */
interface ReactRuntime {
  createElement: CreateElement;
  Fragment: ReactFragment;
  useState<S>(initialState: S | (() => S)): [S, Dispatch<SetStateAction<S>>];
  useEffect(effect: EffectCallback, deps?: readonly unknown[]): void;
  useRef<T>(initialValue: T): MutableRefObject<T>;
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
}

// ---------------------------------------------------------------------------
// DSH browser module-loader, client context and RPC payload boundaries.
// ---------------------------------------------------------------------------

// 本区按三组组织：
//   1) i18n 与通用 UI 辅助类型（Translate、BadgeTone、NoticeKind/NoticeState）；
//   2) Host 数据模型（工作区、定义、阶段、门禁、运行、尝试、审计等）；
//   3) DSH 浏览器注入契约（locale/uiWorkspace/slots）、模块加载器与 RPC 参数。
// 字段只声明 UI 读取/传递所需的形状，注释会标明字段在界面中的用途；“当前 UI 未
// 直接消费”的字段仍保留，因为它们是 Host 数据契约的一部分（可能用于调试、后续
// 展示或审计），前端不对其语义做额外推断。字段权威语义以 Host 为准。
/** 翻译插值变量：值会被 String() 后替换文案中的 `{name}` 占位符。 */
type TranslateVars = Record<string, string | number>;
/** 翻译函数签名：`t(key, vars?)`；key 不存在时的回退规则见 translate。 */
type Translate = (key: string, vars?: TranslateVars) => string;
/** Badge 的语义色调，对应 CSS 中 `.dsh-workflow-badge[data-tone=...]`。 */
type BadgeTone = 'success' | 'brand' | 'warn' | 'danger' | 'idle';
/** 通知条种类：error 使用 role=alert 且常驻；success 使用 role=status 且自动关闭。 */
type NoticeKind = 'error' | 'success';

/** 顶部通知条的当前内容；null 表示不渲染 Notice。 */
interface NoticeState {
  kind: NoticeKind;
  text: string;
}

/**
 * 工作区选项（来自 `workspaces.list`）。
 * - id：作为 workspaceId 传给后续所有工作区相关 RPC，也是下拉框 value；
 * - title：下拉框显示名，缺失时回退显示 id；
 * - root：工作区根路径，当前 UI 不直接展示（保留给数据契约/调试）。
 */
interface WorkflowWorkspace {
  id: string;
  title?: string;
  root?: string;
}

/**
 * 启动运行时的输入项定义（WorkflowDefinition.inputs 的值）。
 * - type：当前 UI 不据此切换控件，所有输入统一渲染为 textarea；
 * - label：字段标签与必填错误前缀；
 * - required：StartModal 前端校验（trim 后非空）；
 * - default：输入初始值，同时作为 placeholder；
 * - pattern：只在字段下方展示为提示，不在前端做正则校验；约束由 Host 校验，
 *   失败时返回 input/invalid（details.path 指明字段）。
 */
interface WorkflowInputDefinition {
  type?: string;
  label: string;
  required?: boolean;
  default?: string;
  pattern?: string;
}

/**
 * 产物门禁（type='artifact'）：由 Host 校验工作区产物文件。
 * - path：待校验产物路径，DefinitionPanel/GateCard 直接展示；
 * - jsonSchema：存在时说明还会做 JSON Schema 校验（展示用文案，实际校验在 Host）；
 *   校验明细通过 gate evidence 的 schemaErrors 返回。
 */
interface ArtifactGateDefinition {
  type: 'artifact';
  path: string;
  jsonSchema?: Record<string, unknown>;
}

/**
 * 命令门禁（type='command'）：在指定目录执行命令并以退出结果判定。
 * command/cwd/timeoutMs 都会在信任审阅（DefinitionPanel）中展示；执行输出、
 * 退出码、耗时、超时标记等由 GateEvidence 呈现。
 */
interface CommandGateDefinition {
  type: 'command';
  command: string;
  cwd: string;
  timeoutMs: number;
}

/** 人工门禁（type='manual'）：等待用户在 RunPanel 中批准或拒绝。 */
interface ManualGateDefinition {
  type: 'manual';
  label: string;
}

/**
 * 门禁定义联合类型，以 `type` 判别。
 * 数组下标即 gateIndex：Host 返回的 gateResults[].gateIndex 按此下标与定义匹配
 * （RunPanel 用 `resultByIndex`、manualIndex 查找人工门禁结果），不要重排定义里的
 * gates 数组顺序。
 */
type WorkflowGateDefinition = ArtifactGateDefinition | CommandGateDefinition | ManualGateDefinition;

/**
 * 阶段级模型覆盖（Host 校验后随定义快照返回；画布阶段参数只读展示）。
 * provider/model 必填；reasoningEffort/maxTokens 可选并由 DSH 解释，工作流只透传。
 */
interface WorkflowModelOverride {
  provider: string;
  model: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

/**
 * 阶段定义。
 * - id：阶段唯一标识（运行状态 run.stages 的 key、StageFlow 的 key/选中值）；
 * - name：展示名，也是“工作流名_阶段名”会话标题定位的一部分；
 * - role：角色名，对应 definition item 的 roleHashes（信任绑定角色内容哈希）；
 * - agentPreset/model：可选 Agent Preset 与模型覆盖（画布阶段参数只读展示）；
 * - prompt：展示在定义详情与阶段参数详情中；
 * - cwd：阶段工作目录（工作区相对路径，默认 '.'），阶段参数详情展示；
 * - timeoutMs/maxAttempts/backoffMs：超时与重试策略，定义详情中展示；
 * - freshSessionOnRetry：为 true 时展示“每次重试使用新会话”；
 * - writeScope：声明的写入范围，仅提示、不是沙箱，定义详情中 JSON 序列化展示；
 * - gates：门禁定义数组，顺序决定 gateIndex；
 * - onSuccess：下一阶段 id（P0 仅线性链；画布按定义顺序渲染，不据此重新连线）。
 * 字段均为可选扩展或 Host 新契约字段，保持与旧定义/旧 Host 快照兼容。
 */
interface WorkflowStageDefinition {
  id: string;
  name: string;
  role?: string;
  agentPreset?: string;
  model?: WorkflowModelOverride;
  prompt: string;
  cwd?: string;
  timeoutMs: number;
  maxAttempts: number;
  backoffMs: number;
  freshSessionOnRetry?: boolean;
  writeScope?: string[];
  gates: WorkflowGateDefinition[];
  onSuccess?: string;
}

/** 工作流定义本体（来自 YAML 解析产物，随定义项和运行详情返回）。 */
interface WorkflowDefinition {
  schemaVersion?: number;
  id: string;
  name: string;
  description?: string;
  version: number;
  inputs?: Record<string, WorkflowInputDefinition>;
  stages: WorkflowStageDefinition[];
}

/** 定义校验错误（item.errors 的元素）；DefinitionPanel 在“校验错误”卡片逐条列出。 */
interface WorkflowValidationError {
  code: string;
  path?: string;
  message: string;
}

/**
 * 定义列表项（`definitions.list` / 信任命令返回）。
 * - id / fileName / relativePath：标识与来源（界面显示 id 与 fileName，relativePath 未展示）；
 * - ok / errors：校验结果；!ok 时 DefinitionPanel 只显示头部与校验错误，不显示阶段/信任区；
 * - sourceHash / definitionHash：源文件哈希与语义定义哈希；definitionHash 会作为信任、
 *   撤销信任、启动命令的 expectedDefinitionHash 提交，用于防止审阅后定义被替换（TOCTOU）；
 * - roleHashes：角色名 → 角色内容哈希，定义详情“角色内容哈希”卡片展示；
 * - trusted：是否已信任当前精确版本；只有 ok && trusted 才可启动；
 * - definition：解析后的定义；校验失败时可能缺失。
 */
interface WorkflowDefinitionItem {
  id: string;
  fileName: string;
  relativePath?: string;
  ok: boolean;
  errors?: WorkflowValidationError[];
  sourceHash?: string;
  definitionHash?: string | null;
  roleHashes?: Record<string, string>;
  trusted: boolean;
  definition?: WorkflowDefinition;
}

/**
 * 失败信息（run.failure / stage.failure / attempt.failure）。
 * UI 使用 code/message 生成友好文案并在“技术详情”折叠中展示原始 code+message；
 * phase 额外用于 RunPanel 判断“是否已进入创建会话之后的阶段”（create 失败时
 * 不认为 session 可用）。at/stageId/attempt 等字段当前未直接展示。
 */
interface WorkflowFailure {
  code?: string;
  message?: string;
  phase?: string;
  at?: string;
  stageId?: string;
  attempt?: number;
}

/**
 * 尝试的重试上下文。
 * reason 由 retryReasonLabel 映射为人工重试/自动门禁失败/人工审批拒绝/自动重试；
 * feedback 是用户在拒绝或重试时填写的说明，展示在尝试卡片的横幅中；
 * failedAttempt/previousFailure/at 当前仅随数据返回，未在界面直接渲染。
 */
interface WorkflowRetryContext {
  reason: string;
  feedback?: string;
  failedAttempt?: number;
  previousFailure?: WorkflowFailure | null;
  at?: string;
}

/** 门禁证据中的单条校验问题（JSON Schema 或产物校验错误）；UI 以 path/code + message 拼接展示。 */
interface WorkflowGateEvidenceIssue {
  code?: string;
  path?: string;
  message?: string;
}

/**
 * 阶段产物中声明的 Stage Result 交接内容（evidence.stageResult）。
 * - status：声明状态；不是 'success' 时 GateEvidence 展示 partialNote 警告；
 * - summary：摘要；openIssues：未解决问题（分号连接展示）；artifacts：产物（逗号连接展示）；
 * - commits / requestedReview / schemaVersion：随数据返回，当前 UI 未直接展示。
 */
interface WorkflowStageResult {
  schemaVersion?: number;
  status: string;
  summary?: string;
  artifacts?: string[];
  openIssues?: string[];
  commits?: string[];
  requestedReview?: string;
}

/**
 * 门禁评估证据。不同门禁类型填充不同字段，GateEvidence 按键存在与否条件渲染：
 * - error：评估层错误（code/message）；errors：产物/校验错误列表（有 stageResult 时
 *   优先展示 stageResult，原始 errors 不重复显示）；schemaErrors：JSON Schema 错误；
 * - stageResult：阶段结果声明（见 WorkflowStageResult）；
 * - path/bytes/sha256：产物文件信息；
 * - command/cwd/exitCode/durationMs/timedOut/outputTruncated/output：命令执行信息；
 * - actor/feedback：人工门禁的决定者（'user' 会本地化为“用户”）与反馈。
 */
interface WorkflowGateEvidence {
  path?: string;
  bytes?: number;
  sha256?: string;
  error?: { code?: string; message?: string };
  errors?: WorkflowGateEvidenceIssue[];
  schemaErrors?: WorkflowGateEvidenceIssue[];
  stageResult?: WorkflowStageResult;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  outputTruncated?: boolean;
  output?: string;
  actor?: string;
  feedback?: string;
}

/**
 * 一次门禁评估结果。
 * - gateIndex：对应阶段定义 gates 数组下标；
 * - gateEvaluationId：人工批准/拒绝时回传给 Host，确保对的是同一次评估；
 * - status：passed / failed / pending / stale（GateCard 映射为通过/未通过/等待评估/已过期，
 *   其它值原样显示）；pending 的人工门禁会触发 RunPanel 的决定区；
 * - staleAt / generation：过期时间与代次，GateCard 在 staleAt 存在时展示；
 * - ok / type / startedAt / finishedAt：随数据返回，当前 UI 未直接消费。
 */
interface WorkflowGateResult {
  gateIndex: number;
  type?: string;
  gateEvaluationId: string;
  generation?: number;
  status: string;
  ok?: boolean | null;
  startedAt?: string;
  finishedAt?: string;
  staleAt?: string | null;
  evidence?: WorkflowGateEvidence;
}

/**
 * 一次阶段尝试（attemptRecords 的元素，保存在 stage.attemptRecords；UI 约定最后一项为最新）。
 * - attemptId：React key；attempt：序号（界面显示 “Attempt N”）；
 * - sessionId：该尝试关联的 Agent 会话，用于“打开会话”判断与短 id 展示；
 * - requestId：派发请求 id，短 id 展示；status：尝试状态徽标；
 * - acceptedAt：受理时间；turn/endSeq：回合与结束序号（缺省显示 —）；
 * - gateResults：本尝试各门禁的评估结果（按 gateIndex 匹配阶段定义）；
 * - retryContext/failure：重试来源与失败信息。
 * UI 以数组最后一项为最新 attempt（用于人工决定区与 partial/blocked 警告推导）；
 * 所有尝试按数组倒序展示（最新在上），每次尝试各自的门禁卡按该次 gateResults 渲染。
 */
interface WorkflowAttempt {
  attemptId: string;
  attempt: number;
  stageId?: string;
  sessionId?: string | null;
  requestId: string;
  status: string;
  acceptedAt?: string | null;
  turn?: number | null;
  endSeq?: number | null;
  gateResults?: WorkflowGateResult[];
  retryContext?: WorkflowRetryContext;
  failure?: WorkflowFailure | null;
}

/**
 * 运行中的阶段状态（run.stages[id]）。
 * - status：阶段状态，驱动 StageFlow 徽标与色调；pending/creating 时不允许打开会话；
 * - sessionIds：该阶段创建过的会话 id 列表，用于确认最新 attempt 的 session 属于本阶段；
 * - attempts：当前阶段的累计尝试次数，也是点击重试时提交的 targetAttempt；
 * - attemptRecords：尝试记录（展示时倒序，最新一项用于人工决定区与 partial/blocked 警告）；
 * - failure：阶段级失败信息（按失败横幅展示）；
 * - artifacts：随数据返回，当前 UI 未直接展示。
 */
interface WorkflowRunStage {
  id: string;
  status: string;
  sessionIds: string[];
  attempts: number;
  attemptRecords: WorkflowAttempt[];
  artifacts?: string[];
  failure?: WorkflowFailure | null;
}

/**
 * 运行详情中的完整运行对象（`runs.get` / 写命令返回的 run）。
 * - id/workspaceId/workspaceTitle：运行标识与所属工作区（界面回退显示 workspaceId）；
 * - definitionId/definitionName/definitionVersion/definitionHash：运行时绑定的定义快照
 *   信息，头部与元信息区展示，definitionHash 可见于运行详情；
 * - definition：运行时使用的定义快照（阶段流程、门禁、输入等展示依据）；
 * - inputs：启动时解析并校验的输入键值表（阶段参数详情“运行输入”展示用）；
 * - status/currentStageId/revision/updatedAt/failure：状态徽标、当前阶段、乐观并发
 *   revision（所有运行命令的 expectedRevision 来源）、更新时间、失败横幅；
 * - stages：按阶段 id 索引的运行时状态；
 * - sourceHash/roleHashes：随数据返回，当前 UI 未直接使用。
 */
interface WorkflowRun {
  id: string;
  definitionId: string;
  definitionName: string;
  definitionVersion: number;
  definitionHash: string;
  sourceHash?: string;
  roleHashes?: Record<string, string>;
  workspaceId: string;
  workspaceTitle?: string;
  definition: WorkflowDefinition;
  inputs?: Record<string, string>;
  status: string;
  currentStageId: string;
  revision: number;
  updatedAt: string;
  failure?: WorkflowFailure | null;
  stages: Record<string, WorkflowRunStage>;
}

/** 运行列表项摘要（`runs.list`）；用于运行下拉、默认选择、RunDock 摘要与 activeRun（是否忙碌）。 */
interface WorkflowRunSummary {
  id: string;
  definitionId: string;
  definitionName: string;
  definitionVersion: number;
  workspaceId: string;
  status: string;
  currentStageId: string;
  revision: number;
  updatedAt: string;
}

/**
 * Host 计算出的可用操作（detail.actions）。
 * 按钮显隐完全依据这些布尔值，前端不自行推断运行状态机：
 * pause/resume/cancel/retry/approve 分别控制对应操作区；`openSession` 字段当前
 * UI 未消费——“打开会话”按钮由 RunPanel 本地 `stageCanOpen` 条件决定。
 */
interface WorkflowRunActions {
  pause: boolean;
  resume: boolean;
  cancel: boolean;
  retry: boolean;
  approve: boolean;
  openSession: boolean;
}

/**
 * 审计条目（detail.audits 的元素）；UI 固定倒序渲染（数组反转，最新在前）。
 * auditSeq 用作 key；type 经 auditTypeLabel 本地化；actor 为 'user'/'host' 时本地化，
 * 其它值原样显示；payload 以 JSON 字符串展示；revision/time 展示在条目头部；
 * runId/prevHash/entryHash 当前未在界面展示（哈希链字段保留供审计/排查）。
 */
interface WorkflowAuditEntry {
  auditSeq: number;
  time: string;
  runId?: string;
  revision: number;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  prevHash?: string;
  entryHash?: string;
}

/** 运行详情响应：runs.get 与运行命令（暂停/恢复/取消/审批/重试/启动）返回的完整结构。 */
interface WorkflowRunDetail {
  run: WorkflowRun;
  audits?: WorkflowAuditEntry[];
  actions: WorkflowRunActions;
}

/** `workspaces.list` 响应信封中的 value；items 缺省按空数组处理。 */
interface WorkflowWorkspaceList {
  items?: WorkflowWorkspace[];
}

/** `definitions.list` 响应包装。 */
interface WorkflowDefinitionList {
  items?: WorkflowDefinitionItem[];
}

/** `runs.list` 响应包装。 */
interface WorkflowRunList {
  items?: WorkflowRunSummary[];
}

/**
 * `definitions.trust` / `definitions.revokeTrust` 返回。
 * 当前 Workbench 只判断响应是否成功（truthy）并触发 reload，不直接使用 item/workspace
 * 字段；列表以 reload 后的 `definitions.list` 为准。
 */
interface WorkflowDefinitionCommandResult {
  item?: WorkflowDefinitionItem;
  workspace?: WorkflowWorkspace;
}

/** `sessions.open` 返回：把 sessionId 交给 ctx.uiWorkspace.openSession 切换宿主会话。 */
interface WorkflowSessionOpenResult {
  sessionId: string;
}

/**
 * 所有 RPC 方法共用的扁平参数类型（按方法只填需要的字段，Host 负责校验）。
 * 各方法实际传参见 rpc 调用点：
 * - workspaces.list：{}；
 * - definitions.list / runs.list：{ workspaceId }；
 * - runs.get：{ runId }；
 * - definitions.trust / definitions.revokeTrust：
 *     { workspaceId, definitionId, expectedDefinitionHash, commandId }；
 * - runs.start：{ workspaceId, definitionId, expectedDefinitionHash, inputs, commandId }；
 * - runs.pause / runs.resume / runs.cancel：
 *     { runId, workspaceId, expectedRevision, commandId }；
 * - gates.approve / gates.reject：
 *     { runId, workspaceId, expectedRevision, gateEvaluationId, gateIndex, feedback, commandId }；
 * - stages.retry：
 *     { runId, workspaceId, expectedRevision, reason, targetAttempt, commandId }；
 * - sessions.open：{ runId, stageId }。
 * `sessionId` 当前未被任何调用使用，保留为契约字段。
 */
interface WorkflowRpcParams {
  workspaceId?: string;
  definitionId?: string;
  expectedDefinitionHash?: string | null;
  commandId?: string;
  runId?: string | null;
  expectedRevision?: number | null;
  inputs?: Record<string, string>;
  gateEvaluationId?: string | null;
  gateIndex?: number;
  feedback?: string;
  reason?: string;
  targetAttempt?: number;
  stageId?: string;
  sessionId?: string;
}

/**
 * rpc() 抛出的业务错误形状：保留服务端 error.code 与 error.details，
 * 供 friendlyError/handleError 做分支（如 run/revision-conflict、run/not-found、
 * input/invalid 的 details.path、workspace/busy 的 details.runId）。
 */
interface WorkflowRpcFailure extends Error {
  code?: string;
  details?: Record<string, unknown>;
}

/** 语言快照：active 为宿主当前激活语言（如 'zh-CN'、'en-US'），由 translate 判断前缀。 */
interface WorkflowLocaleSnapshot {
  active: string;
}

/** 宿主语言服务：读取快照 + 订阅变化（返回取消订阅函数）。 */
interface WorkflowLocaleService {
  getSnapshot(): WorkflowLocaleSnapshot;
  subscribe(listener: () => void): () => void;
}

/** 宿主工作区 UI 服务：打开指定会话（用户点击“打开会话”且 RPC 成功后的副作用）。 */
interface WorkflowUiWorkspaceService {
  openSession(sessionId: string): void;
}

/** 侧边栏面板 Slot 注册参数：id='workflow'、order=20、label 按当前语言动态返回。 */
interface SidebarPanelSlotOptions {
  name: 'sidebar.panellist';
  id: string;
  order: number;
  label: () => string;
}

/** 主区域 Slot 注册参数：key='workflow'，与侧边栏入口共同构成工作台插件入口。 */
interface MainSlotOptions {
  name: 'main';
  key: string;
}

/**
 * 宿主 Slot 服务的最小声明。
 * inject(name, callback) 声明对 Slot 的依赖并在宿主就绪时执行注册回调；
 * register 有两个重载：sidebar.panellist（NavIcon）与 main（Workbench）。
 */
interface WorkflowSlotsService {
  inject(name: string, callback: () => void): void;
  register(options: SidebarPanelSlotOptions, component: (props: NavIconProps) => ReactElement | null): void;
  register(options: MainSlotOptions, component: () => ReactElement | null): void;
}

/** 客户端插件拿到的宿主上下文（DSH 注入）：locale、slots、uiWorkspace 三项。 */
interface WorkflowClientContext {
  locale: WorkflowLocaleService;
  slots: WorkflowSlotsService;
  uiWorkspace: WorkflowUiWorkspaceService;
}

/** 插件导出对象：inject 声明依赖；apply 在宿主应用插件时执行 Slot 注册。 */
interface WorkflowClientPlugin {
  inject: string[];
  apply(ctx: WorkflowClientContext): void;
}

/** 模块定义：id 固定为 dsh-plugin-workflow；factory 由加载器调用，require 仅允许 'react'。 */
interface WorkflowModuleDefinition {
  id: string;
  factory(require: (name: 'react') => ReactRuntime): WorkflowClientPlugin;
}

/** 宿主模块加载器：load 注册单个浏览器脚本插件。 */
interface WorkflowModuleLoader {
  load(definition: WorkflowModuleDefinition): void;
}

/** 扩展全局 Window：本脚本加载时依赖宿主预先注入 __ModuleLoader__。 */
interface Window {
  __ModuleLoader__: WorkflowModuleLoader;
}

// ---------------------------------------------------------------------------
// Component props.
// ---------------------------------------------------------------------------

// 每个组件的 props 都是纯数据 + 回调，由 Workbench 或上层业务组件注入；
// 除 StartModal 持有本地输入值/错误外，其余业务状态都上提到 Workbench 管理。
/** 带 children 的组件基类（Modal 使用）。 */
interface WorkflowChildren {
  children?: ReactNode;
}

/**
 * 状态徽标。
 * - status 与 tone 二选一或同时给：tone 优先，否则由 statusTone(status) 推导；
 * - label 优先于 statusLabel(t, status)，用于自定义文案（如“校验通过/已信任”）；
 * - t 用于状态/标签的本地化。
 */
interface BadgeProps {
  status?: string;
  label?: string;
  tone?: BadgeTone;
  t: Translate;
}

/** 内联 SVG 图标：name 查 Glyph 内的 path 表，size 缺省 16；纯装饰（aria-hidden）。 */
interface GlyphProps {
  name: string;
  size?: number;
}

/** 顶部通知条：notice 为空则不渲染；onDismiss 由点击“关闭提示”触发。 */
interface NoticeProps {
  notice: NoticeState | null;
  t: Translate;
  onDismiss: () => void;
}

/**
 * 通用弹窗外壳。
 * - title 同时用作可见标题与 dialog 的 aria-label；
 * - onClose 可通过 × 按钮、遮罩点击、Escape 键触发；
 * - closeLabel 为关闭按钮的 aria-label，缺省 'Close'（上层会传本地化文案）；
 * - children 渲染在 `.dsh-workflow-modal-body` 内。
 */
interface ModalProps extends WorkflowChildren {
  title: string;
  onClose: () => void;
  closeLabel?: string;
}

/**
 * 阶段流程/运行时间线。
 * - stages：定义中的阶段顺序（展示依据）；
 * - runStages：提供时进入“运行模式”，按阶段 id 取运行状态、尝试次数和徽标；
 * - definitionMode：定义视图模式，无运行状态时显示“校验通过”徽标（空态文案仍用 emptyStages）；
 * - label：阶段组 role=group 的 aria-label，缺省用“阶段”；
 * - selectedStageId：当前选中阶段，仅当 onSelect 存在时写入 aria-pressed；
 * - onSelect：提供时阶段卡渲染为 button 可点击，否则渲染为普通 div（定义视图）。
 */
interface StageFlowProps {
  stages: WorkflowStageDefinition[];
  runStages?: Record<string, WorkflowRunStage>;
  definitionMode?: boolean;
  label?: string;
  selectedStageId?: string | null;
  onSelect?: (stageId: string) => void;
  t: Translate;
}

/** 单个门禁证据展示：按 result.evidence 的字段存在性条件渲染；无证据时返回 null。 */
interface GateEvidenceProps {
  result: WorkflowGateResult;
  t: Translate;
}

/**
 * 门禁卡片：组合“门禁定义 + 对应评估结果 + 证据”。
 * - gateIndex 与 result.gateIndex 对应，用于标题编号与 RunPanel 的结果匹配；
 * - result 缺失表示尚未评估（显示“尚未评估”）；t 做本地化；locale 用于过期时间格式化。
 */
interface GateCardProps {
  gate: WorkflowGateDefinition;
  gateIndex: number;
  result?: WorkflowGateResult;
  t: Translate;
  locale: string;
}

/**
 * 定义详情面板（未信任/已信任两种视图共用）。
 * - item：定义列表项（含校验状态、哈希、trusted、解析后的 definition）；
 * - busy：全局操作中，禁用启动/信任/撤销按钮与复选框；
 * - trustChecked/setTrustChecked：受控的“已审阅”复选框状态，由 Workbench 持有并在
 *   切换定义或定义哈希变化时重置；
 * - onTrust/onRevoke：异步信任/撤销（Workbench 内走 runCommand）；
 * - onStart：打开 StartModal（接到 setStartTarget）；
 * - activeRun：工作区当前未终结的运行；存在时禁用启动并提示忙碌。
 */
interface DefinitionPanelProps {
  item: WorkflowDefinitionItem;
  t: Translate;
  locale: string;
  busy: boolean;
  trustChecked: boolean;
  setTrustChecked: (checked: boolean) => void;
  onTrust: (item: WorkflowDefinitionItem) => void | Promise<void>;
  onRevoke: (item: WorkflowDefinitionItem) => void | Promise<void>;
  onStart: (item: WorkflowDefinitionItem) => void;
  activeRun: WorkflowRunSummary | null;
}

/**
 * 启动运行弹窗。
 * - item：被启动的定义项（definition 为空时组件返回 null）；
 * - onSubmit：提交 values 的异步回调（Workbench.submitStart）；抛错时弹窗内显示
 *   friendlyError 并保持打开，成功后由父组件关闭；
 * - onClose：关闭弹窗（×、遮罩、Escape、关闭按钮）；busy 时禁用关闭/输入/提交；
 * - locale 当前实现未直接使用，保留以对齐弹窗 props/后续本地化扩展。
 */
interface StartModalProps {
  item: WorkflowDefinitionItem;
  t: Translate;
  locale: string;
  busy: boolean;
  onSubmit: (values: Record<string, string>) => Promise<unknown>;
  onClose: () => void;
}

/**
 * 取消运行确认弹窗。
 * 纯展示组件：onConfirm 由父组件接到 runAction('runs.cancel')，busy 时禁用两个按钮；
 * 成功后由 runAction 关闭弹窗，失败由 runCommand 的通知条反馈并保持弹窗打开。
 */
interface CancelModalProps {
  t: Translate;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

/** RunPanel 直接触发的三个运行级命令（审批/重试有独立回调，取消需先弹确认）。 */
type RunActionMethod = 'runs.pause' | 'runs.resume' | 'runs.cancel';

/**
 * 运行详情面板。
 * 状态说明：
 * - detail：runs.get/命令返回的完整详情（含 run、audits、actions）；
 * - selectedStageId：用户选中的阶段；若不在 run.stages 中则回退 currentStageId；
 * - feedback/retryReason：受控输入，由 Workbench 持有（成功后清空、切换时重置）；
 * - onApprove/onReject 接收反馈文本；前端在 RunPanel 中仅禁用空反馈的拒绝按钮，
 *   真正的必填校验与 RPC 在 Workbench.decideGate 中完成；
 * - onRetry 接收重试原因（按钮在 trim 为空时禁用，RPC 在 Workbench.retryStage）；
 * - onAction 执行 pause/resume/cancel；onAskCancel 仅打开确认弹窗，不直接取消；
 * - onOpenSession(stageId) 由 Workbench 走 sessions.open + uiWorkspace.openSession；
 * - busy 禁用所有写操作与“打开会话”；locale 用于时间格式化。
 */
interface RunPanelProps {
  detail: WorkflowRunDetail;
  t: Translate;
  locale: string;
  busy: boolean;
  selectedStageId: string | null;
  onSelectStage: (stageId: string) => void;
  onAction: (method: RunActionMethod) => Promise<void>;
  onApprove: (feedback: string) => void;
  onReject: (feedback: string) => void;
  onOpenSession: (stageId: string) => Promise<void>;
  feedback: string;
  setFeedback: (value: string) => void;
  retryReason: string;
  setRetryReason: (value: string) => void;
  onRetry: (reason: string) => void;
  onAskCancel: () => void;
}

/** 侧边栏入口图标 props：size 缺省 18；由宿主通过 sidebar.panellist Slot 传入。 */
interface NavIconProps {
  size?: number;
}

// ===========================================================================
// 插件模块注册入口
// ===========================================================================
// window.__ModuleLoader__.load 由宿主在页面加载时调用一次：
// - id 必须是固定的 'dsh-plugin-workflow'，宿主以此标识插件与缓存实例；
// - factory 只在加载时执行一次，require 只允许 'react'；返回值是带
//   inject/apply 的插件对象；
// - factory 内先取得 React 运行时并解构 Hooks，随后定义本文件所有组件与工具，
//   最后返回插件对象（此时尚未挂载任何 UI）；
// - 真正的 Slot 注册发生在宿主调用 apply(ctx) 时（见文件末尾）。
window.__ModuleLoader__.load({
  id: 'dsh-plugin-workflow',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useMemo } = React;

    // -------------------------------------------------------------------------
    // i18n 文案表
    // -------------------------------------------------------------------------
    // 结构：en / zh 两张同构的 key → 文案表，记录 locale → 文案。
    // 约定：
    //   - key 多为 camelCase 语义名；状态类 key（pending、running、succeeded、
    //     waiting_gate 等）与 Host 状态字符串同名，供 statusLabel 直接 t(status)；
    //   - 错误码不直接做 key，而是由 friendlyError 映射到 errXxx/reasonXxx 文案；
    //   - 插值占位符使用 `{name}`，由 translate 用 vars 替换（如 partialNote 的
    //     {status}、errInputInvalid 的 details.path 由调用方拼接）；
    //   - 新增文案必须同时补 en 与 zh；缺 key 时 translate 依次回退英文、key 本身，
    //     因此英文表是最终兜底，不要只加 zh。
    // en/zh 的顺序和 key 集合应保持一致，便于核对。
    const MESSAGES: Record<'en' | 'zh', Record<string, string>> = {
      en: {
        nav: 'Workflows',
        title: 'Workflow workspace',
        subtitle: 'Deterministic orchestration across independent Agent sessions',
        refresh: 'Refresh',
        workspace: 'Workspace',
        noWorkspaces: 'Add a workspace before creating workflows.',
        definitions: 'Definitions',
        runs: 'Runs',
        noDefinitions: 'No workflow definitions found.',
        noDefinitionsHint: 'Create .dsh-plugin-workflow/workflows/<id>.yaml in this workspace, then refresh.',
        noRuns: 'No runs yet.',
        selectDefinition: 'Select a workflow definition to inspect its gates and trust state.',
        selectRun: 'Select a run to inspect stages and evidence.',
        loading: 'Loading…',
        valid: 'Valid',
        invalid: 'Invalid',
        trusted: 'Trusted',
        untrusted: 'Untrusted',
        trust: 'Trust this exact definition',
        revokeTrust: 'Revoke trust',
        trustedHint: 'Gate commands may execute on this machine. Trust is bound to this exact semantic definition and role content.',
        start: 'Start run',
        startTitle: 'Start run',
        cancel: 'Cancel run',
        pause: 'Pause',
        resume: 'Resume',
        retry: 'Retry stage',
        openSession: 'Open session',
        approve: 'Approve',
        reject: 'Reject',
        feedback: 'Feedback',
        feedbackPlaceholder: 'Optional approval note, or the reason for rejection',
        retryReason: 'Reason for manual retry',
        submit: 'Submit',
        close: 'Close',
        required: 'Required',
        optional: 'Optional',
        semanticHash: 'Definition hash',
        sourceHash: 'Source hash',
        version: 'Version',
        roles: 'Roles',
        gateCommands: 'Gate commands',
        writeScope: 'Expected write scope (advisory, not a sandbox)',
        stages: 'Stages',
        gates: 'Gates',
        evidence: 'Evidence',
        audit: 'Audit trail',
        attempt: 'Attempt',
        noSession: 'No session created',
        currentStage: 'Current stage',
        stage: 'Stage',
        status: 'Status',
        updated: 'Updated',
        definition: 'Definition',
        inputs: 'Inputs',
        dangerNote: 'Review every command, working directory, timeout, and write scope before trusting. Write scope is advisory and shared-workspace edits remain possible.',
        riskNote: 'Workflows share the workspace with other sessions. Command gates prove only that the command succeeded at that moment.',
        validationErrors: 'Validation errors',
        revisionConflict: 'The run changed while you were viewing it. The latest state has been loaded.',
        actionFailed: 'Action failed',
        started: 'Workflow started',
        emptyStages: 'This run has no stages.',
        pending: 'Pending',
        creating: 'Creating session',
        dispatching: 'Sending task',
        running: 'Running',
        waiting_gate: 'Checking gates',
        retry_wait: 'Waiting to retry',
        waiting_attention: 'Needs attention',
        succeeded: 'Succeeded',
        failed: 'Failed',
        cancelled: 'Cancelled',
        queued: 'Queued',
        waiting_user: 'Waiting for approval',
        paused: 'Paused',
        runId: 'Run',
        timeout: 'Timeout',
        attempts: 'Attempts',
        command: 'Command',
        cwd: 'Working directory',
        artifact: 'Artifact',
        manual: 'Manual approval',
        type: 'Type',
        ok: 'Passed',
        notOk: 'Failed',
        stale: 'Stale',
        pendingResult: 'Not evaluated',
        waitingApproval: 'This run is waiting for a manual gate decision.',
        pausedBanner: 'The run is paused. No gates are evaluated and no new tasks are dispatched.',
        failedBanner: 'This run stopped. Inspect the failure evidence, then retry the stage or cancel.',
        trustCheckbox: 'I reviewed the commands, working directory, timeouts, roles, and write scope.',
        startInputs: 'Run inputs',
        startNoInputs: 'This workflow has no inputs.',
        definitionFlow: 'Stage flow',
        runTimeline: 'Run timeline',
        confirmCancel: 'Cancel this run?',
        confirmCancelHint: 'The active stage will be cancelled. No downstream session will be created.',
        dismiss: 'Dismiss',
        unknown: 'Unknown',
        policy: 'Retry and timeout',
        roleHashes: 'Role content hashes',
        plannedGates: 'Declared gates',
        current: 'current',
        selectStageHint: 'Select a stage to inspect its attempts and evidence.',
        session: 'Session',
        request: 'Request',
        noAudit: 'No audit records yet.',
        freshSession: 'Fresh session per retry',
        workspacesLoadFailed: 'Could not load workspaces',
        workspaceBusy: 'This workspace already has an active workflow run.',
        retryContext: 'Retry context',
        duration: 'Duration',
        exitCode: 'Exit',
        timedOut: 'Timed out',
        outputTruncated: 'Output truncated',
        openIssues: 'Open issues',
        artifacts: 'Artifacts',
        actor: 'Actor',
        staleAt: 'Stale',
        generation: 'generation',
        bytes: 'Bytes',
        turnSeq: 'Turn / Seq',
        pattern: 'Pattern',
        partialNote: 'Stage Result declares {status}. This handoff is not proof of success.',
        gatePending: 'Awaiting evaluation',
        jsonSchema: 'JSON Schema validation',
        summary: 'Summary',
        backoff: 'Backoff',
        maxAttempts: 'Max attempts',
        reasonManualRetry: 'Manual retry',
        reasonGateFailed: 'Automatic gate failed',
        reasonGateRejected: 'Manual gate rejected',
        reasonAutoRetry: 'Automatic retry',
        errUntrusted: 'Trust this exact workflow definition and role set before starting.',
        errHashMismatch: 'The definition or its roles changed. Reload and review the new hash before starting.',
        errDefinitionInvalid: 'The workflow definition is invalid. Fix the validation errors shown in the definition panel.',
        errRunPaused: 'The run is paused. Resume it before taking this action.',
        errRejectFeedback: 'Enter feedback explaining why you are rejecting this gate.',
        errGateDecided: 'This gate already has the opposite decision.',
        errSessionMissing: 'That stage session no longer exists.',
        errNotRetryable: 'This run or stage cannot be retried in its current state.',
        errInputInvalid: 'Run input is missing or does not satisfy its constraint.',
        errRunLoad: 'Could not load the run detail.',
        technicalDetails: 'Technical details',
        errCreateFailed: 'The stage session could not be created. Retry the stage after checking the session and workspace state.',
        errTimeout: 'The stage timed out and its active turn was cancelled. It will not retry automatically.',
        errTurnAbnormal: 'The Agent turn ended abnormally. Inspect the evidence and retry manually or cancel the run.',
        errSessionUnavailable: 'The stage session could not be read. Check whether it still exists, then retry or cancel.',
        revision: 'Revision',
        actorUser: 'User',
        actorHost: 'Host',
        // —— canvas 画布工作台 ——
        canvasTitle: 'Workflow canvas',
        canvasSubtitle: 'One session per stage, orchestrated by the Host',
        canvasLabel: 'Workflow stage canvas',
        canvasToolsAria: 'Canvas tools',
        canvasHintPan: 'Drag to pan',
        canvasHintZoom: 'Scroll to zoom',
        canvasHintDrag: 'Drag nodes',
        canvasHintClick: 'Click for details',
        zoomIn: 'Zoom in',
        zoomOut: 'Zoom out',
        fitView: 'Fit to canvas',
        resetLayout: 'Reset layout',
        resetLayoutTitle: 'Restore default node positions and fit the canvas',
        workflowSelect: 'Workflow',
        runSelect: 'Run',
        selectRunPlaceholder: 'No run selected',
        noRunForDefinition: 'No runs for this workflow yet.',
        notStarted: 'Not started',
        startInvalid: 'Fix the validation errors before starting this workflow.',
        definitionDetail: 'Workflow details',
        stageDetail: 'Stage details',
        backToCanvas: 'Back to canvas',
        openWorkflowDetails: 'Open workflow details',
        viewValidationErrors: 'Review validation errors',
        anchorEyebrow: 'Workflow definition',
        anchorCta: 'Review gates & trust',
        anchorTrustedCta: 'Inspect definition',
        nodeAria: '{name}, {status}, session {session}',
        nodeTitle: 'Drag to arrange · Click for details',
        roleLabel: 'Role',
        gateMix: '{auto} auto · {manual} manual',
        gateProgress: 'Gates {passed}/{total} passed',
        attemptsWithMax: '{attempts}/{max} attempts',
        runDockAria: 'Run controls',
        runDockLoading: 'Loading run…',
        canvasNoWorkspaceTitle: 'No workspace selected',
        canvasNoWorkspaceHint: 'Open a workspace in DSH, then come back here to draw its workflows.',
        canvasNoDefinitionTitle: 'Choose a workflow',
        canvasNoDefinitionHint: 'Pick a workflow definition above to draw its stage canvas.',
        canvasLoadErrorTitle: 'The canvas could not load',
        loadingCanvas: 'Loading canvas…',
        invalidDefinition: 'Workflow definition is invalid',
        invalidCardHint: 'Stages stay hidden until the definition passes validation. Review the errors, fix the YAML, then refresh.',
        validationSummary: '{count} validation issues',
        invalidNoDetails: 'The definition could not be parsed. Open the workflow details for more information.',
        stageParameters: 'Stage parameters',
        stageParametersSub: 'Read-only snapshot from the workflow definition',
        noRunYetTitle: 'This stage has not run yet',
        noRunYetHint: 'No session exists for this stage. Start a run to create it; the parameters below come from the workflow definition.',
        runLoadingTitle: 'Loading run details',
        runLoadingHint: 'Showing the workflow definition snapshot until the run state arrives.',
        runLoadFailedTitle: 'Run details failed to load',
        stagePrompt: 'Prompt template',
        agentPreset: 'Agent preset',
        modelOverride: 'Model override',
        modelNone: 'Host default',
        reuseSession: 'Reuse latest session',
        stageIdLabel: 'Stage ID',
        sessionTitle: 'Session title',
        workflowInputsTitle: 'Workflow input definitions',
        runInputsTitle: 'Run inputs',
        noInputsDeclared: 'This workflow declares no inputs.',
        noRunInputs: 'No run has started yet, so there are no run inputs.',
        runInputsEmpty: 'This run started with no inputs.',
        inputType: 'Type',
        defaultValue: 'Default',
        notProvided: 'Not provided',
        stageNotFound: 'This stage is no longer part of the workflow.',
        notTrustedCalloutTitle: 'Trust is required before starting',
      },
      zh: {
        nav: '工作流',
        title: '工作流工作台',
        subtitle: '用确定性的 Host 编排驱动相互独立的 Agent 会话',
        refresh: '刷新',
        workspace: '工作区',
        noWorkspaces: '请先添加一个工作区，再创建工作流。',
        definitions: '工作流定义',
        runs: '运行记录',
        noDefinitions: '还没有工作流定义。',
        noDefinitionsHint: '在此工作区创建 .dsh-plugin-workflow/workflows/<id>.yaml，然后刷新。',
        noRuns: '还没有运行记录。',
        selectDefinition: '选择一个工作流定义，查看门禁和信任状态。',
        selectRun: '选择一次运行，查看阶段和证据。',
        loading: '加载中…',
        valid: '校验通过',
        invalid: '校验失败',
        trusted: '已信任',
        untrusted: '未信任',
        trust: '信任这个精确版本',
        revokeTrust: '撤销信任',
        trustedHint: '门禁命令可能在本机执行。信任仅绑定当前语义定义和角色内容。',
        start: '启动运行',
        startTitle: '启动运行',
        cancel: '取消运行',
        pause: '暂停',
        resume: '恢复',
        retry: '重试阶段',
        openSession: '打开会话',
        approve: '批准',
        reject: '拒绝',
        feedback: '反馈',
        feedbackPlaceholder: '可填写批准备注，或拒绝原因',
        retryReason: '人工重试原因',
        submit: '提交',
        close: '关闭',
        required: '必填',
        optional: '可选',
        semanticHash: '定义哈希',
        sourceHash: '源文件哈希',
        version: '版本',
        roles: '角色',
        gateCommands: '门禁命令',
        writeScope: '声明的写入范围（仅提示，不是沙箱）',
        stages: '阶段',
        gates: '门禁',
        evidence: '证据',
        audit: '审计记录',
        attempt: '尝试',
        noSession: '尚未创建会话',
        currentStage: '当前阶段',
        stage: '阶段',
        status: '状态',
        updated: '更新时间',
        definition: '定义',
        inputs: '输入',
        dangerNote: '信任前请检查每条命令、工作目录、超时和写入范围。写入范围只是提示，共享工作区仍可能被其他会话修改。',
        riskNote: '工作流与其他会话共享工作区。命令门禁通过只证明命令在当时的工作区状态下成功。',
        validationErrors: '校验错误',
        revisionConflict: '查看期间运行状态已变化，已加载最新状态。',
        actionFailed: '操作失败',
        started: '工作流已启动',
        emptyStages: '这次运行没有阶段。',
        pending: '未创建',
        creating: '创建会话中',
        dispatching: '派发任务中',
        running: '运行中',
        waiting_gate: '等待门禁',
        retry_wait: '等待重试',
        waiting_attention: '等待人工处理',
        succeeded: '成功',
        failed: '失败',
        cancelled: '已取消',
        queued: '排队中',
        waiting_user: '等待人工审批',
        paused: '已暂停',
        runId: '运行',
        timeout: '超时',
        attempts: '尝试次数',
        command: '命令',
        cwd: '工作目录',
        artifact: '产物',
        manual: '人工审批',
        type: '类型',
        ok: '通过',
        notOk: '未通过',
        stale: '已过期',
        pendingResult: '尚未评估',
        waitingApproval: '本次运行正在等待人工门禁决定。',
        pausedBanner: '运行已暂停。期间不会评估门禁，也不会派发新任务。',
        failedBanner: '运行已停止。请查看失败证据，然后重试阶段或取消运行。',
        trustCheckbox: '我已检查命令、工作目录、超时、角色和写入范围。',
        startInputs: '运行输入',
        startNoInputs: '此工作流没有输入。',
        definitionFlow: '阶段流程',
        runTimeline: '运行时间线',
        confirmCancel: '取消本次运行？',
        confirmCancelHint: '活动阶段会被取消，不会创建后续阶段会话。',
        dismiss: '关闭提示',
        unknown: '未知',
        policy: '重试与超时',
        roleHashes: '角色内容哈希',
        plannedGates: '声明的门禁',
        current: '当前',
        selectStageHint: '选择一个阶段查看尝试次数和证据。',
        session: '会话',
        request: '请求',
        noAudit: '还没有审计记录。',
        freshSession: '每次重试使用新会话',
        workspacesLoadFailed: '无法加载工作区',
        workspaceBusy: '当前工作区已有未终结的工作流运行。',
        retryContext: '重试上下文',
        duration: '耗时',
        exitCode: '退出码',
        timedOut: '已超时',
        outputTruncated: '输出已截断',
        openIssues: '未解决问题',
        artifacts: '产物',
        actor: '操作者',
        staleAt: '已过期',
        generation: '代次',
        bytes: '字节数',
        turnSeq: '回合 / 序号',
        pattern: '匹配模式',
        partialNote: 'Stage Result 声明的状态为 {status}。这只是交接声明，不是成功证明。',
        gatePending: '等待评估',
        jsonSchema: 'JSON Schema 校验',
        summary: '摘要',
        backoff: '退避',
        maxAttempts: '最多尝试',
        reasonManualRetry: '人工重试',
        reasonGateFailed: '自动门禁失败',
        reasonGateRejected: '人工审批拒绝',
        reasonAutoRetry: '自动重试',
        errUntrusted: '启动前请显式信任当前精确的工作流定义和角色集合。',
        errHashMismatch: '定义或引用角色已变化，请刷新并检查新的哈希后再启动。',
        errDefinitionInvalid: '工作流定义校验失败，请查看定义详情中的校验错误。',
        errRunPaused: '运行已暂停，请先恢复后再执行此操作。',
        errRejectFeedback: '拒绝人工门禁时必须填写原因，反馈会交给下一回合返工。',
        errGateDecided: '该人工门禁已经作出相反决定。',
        errSessionMissing: '对应的阶段会话已不存在。',
        errNotRetryable: '当前运行或阶段状态不允许重试。',
        errInputInvalid: '运行输入缺失或未满足约束条件。',
        errRunLoad: '无法加载运行详情。',
        technicalDetails: '技术详情',
        errCreateFailed: '阶段会话创建失败。请检查会话与工作区状态后人工重试。',
        errTimeout: '阶段已超时，活动回合已被取消；不会自动重试。',
        errTurnAbnormal: 'Agent 回合异常结束。请查看证据后人工重试或取消运行。',
        errSessionUnavailable: '无法读取阶段会话。请确认会话是否仍存在，再人工重试或取消。',
        revision: '修订',
        actorUser: '用户',
        actorHost: 'Host 编排器',
        // —— canvas 画布工作台 ——
        canvasTitle: '工作流画布',
        canvasSubtitle: '每个阶段一个会话，由 Host 确定性编排',
        canvasLabel: '工作流阶段画布',
        canvasToolsAria: '画布工具',
        canvasHintPan: '拖动画布平移',
        canvasHintZoom: '滚轮缩放',
        canvasHintDrag: '拖拽节点调整位置',
        canvasHintClick: '点击节点查看详情',
        zoomIn: '放大',
        zoomOut: '缩小',
        fitView: '适应画布',
        resetLayout: '重置布局',
        resetLayoutTitle: '恢复默认节点位置并适应画布',
        workflowSelect: '工作流',
        runSelect: '运行',
        selectRunPlaceholder: '未选择运行',
        noRunForDefinition: '此工作流还没有运行记录。',
        notStarted: '待运行',
        startInvalid: '请先修正校验错误再启动工作流。',
        definitionDetail: '工作流详情',
        stageDetail: '阶段详情',
        backToCanvas: '返回画布',
        openWorkflowDetails: '打开工作流详情',
        viewValidationErrors: '查看校验错误',
        anchorEyebrow: '工作流定义',
        anchorCta: '审阅门禁并信任',
        anchorTrustedCta: '查看定义详情',
        nodeAria: '{name}，{status}，会话 {session}',
        nodeTitle: '拖动调整位置 · 点击查看详情',
        roleLabel: '角色',
        gateMix: '自动 {auto} · 人工 {manual}',
        gateProgress: '门禁 {passed}/{total} 通过',
        attemptsWithMax: '尝试 {attempts}/{max}',
        runDockAria: '运行控制',
        runDockLoading: '运行加载中…',
        canvasNoWorkspaceTitle: '尚未选择工作区',
        canvasNoWorkspaceHint: '请先在 DSH 中打开一个工作区，再回到这里绘制工作流画布。',
        canvasNoDefinitionTitle: '选择一个工作流',
        canvasNoDefinitionHint: '请在上方选择一个工作流定义，绘制它的阶段画布。',
        canvasLoadErrorTitle: '画布加载失败',
        loadingCanvas: '正在加载画布…',
        invalidDefinition: '工作流定义无效',
        invalidCardHint: '定义校验通过前不会绘制阶段节点。请查看校验错误，修正 YAML 后刷新。',
        validationSummary: '{count} 项校验错误',
        invalidNoDetails: '无法解析该定义，请打开工作流详情查看。',
        stageParameters: '阶段参数',
        stageParametersSub: '来自工作流定义的只读快照',
        noRunYetTitle: '该阶段尚未运行',
        noRunYetHint: '该阶段尚未创建会话。启动运行后会创建；下方参数来自工作流定义。',
        runLoadingTitle: '正在加载运行详情',
        runLoadingHint: '运行状态到达前，当前展示定义快照。',
        runLoadFailedTitle: '运行详情加载失败',
        stagePrompt: '提示词模板',
        agentPreset: 'Agent Preset',
        modelOverride: '模型覆盖',
        modelNone: '宿主默认',
        reuseSession: '复用最近会话',
        stageIdLabel: '阶段 ID',
        sessionTitle: '会话标题',
        workflowInputsTitle: '工作流输入定义',
        runInputsTitle: '运行输入',
        noInputsDeclared: '此工作流未声明输入。',
        noRunInputs: '尚未启动运行，暂无运行输入。',
        runInputsEmpty: '本次运行没有输入。',
        inputType: '类型',
        defaultValue: '默认值',
        notProvided: '未填写',
        stageNotFound: '该阶段已不在当前工作流定义中。',
        notTrustedCalloutTitle: '启动前需要先信任定义',
      },
    };

    // -------------------------------------------------------------------------
    // i18n 与通用工具函数
    // -------------------------------------------------------------------------
    /**
     * 按当前语言翻译 key。
     * - 语言选择：locale 小写后以 'zh' 开头 → zh，否则一律 en（zh-CN/zh-TW 均命中 zh）；
     * - 回退链：当前语言表 → 英文表 en → key 本身（因此缺 key 时界面至少显示英文或 key，
     *   不会抛错；也正因如此，新增文案不能只补 zh）；
     * - 插值：vars 的每个键值替换文案中所有 `{name}`；值会 String()，未提供的占位符原样保留。
     * 函数不订阅 locale——Workbench 负责把 locale 放进 React 状态并重新渲染。
     */
    function translate(locale: string, key: string, vars?: TranslateVars): string {
      const lang: 'en' | 'zh' = String(locale || 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en';
      let text = (MESSAGES[lang] && MESSAGES[lang][key]) || MESSAGES.en[key] || key;
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          text = text.replaceAll(`{${name}}`, String(value));
        }
      }
      return text;
    }

    /**
     * 审计事件类型 → [英文, 中文] 展示名。
     * 这些 type 由 Host 审计日志产出（run/*、stage/*、attempt/*、session/*、dispatch/*、
     * prompt/*、turn/*、gate/*、engine/error 等）；auditTypeLabel 按 locale 取对应列，
     * 未知类型直接显示原始 type。新增 Host 审计类型时在此补充即可获得本地化文案。
     */
    const AUDIT_LABELS: Record<string, readonly [string, string]> = {
      'run/started': ['Run started', '运行已启动'],
      'run/paused': ['Run paused', '运行已暂停'],
      'run/resumed': ['Run resumed', '运行已恢复'],
      'run/cancelled': ['Run cancelled', '运行已取消'],
      'run/succeeded': ['Run succeeded', '运行成功'],
      'run/failed': ['Run failed', '运行失败'],
      'stage/started': ['Stage started', '阶段已启动'],
      'stage/ready': ['Next stage ready', '下一阶段已就绪'],
      'stage/retry-scheduled': ['Retry scheduled', '已安排重试'],
      'stage/failed': ['Stage failed', '阶段失败'],
      'stage/succeeded': ['Stage succeeded', '阶段成功'],
      'stage/timed-out': ['Stage timed out', '阶段已超时'],
      'attempt/started': ['Attempt started', '尝试已启动'],
      'session/created': ['Session created', '会话已创建'],
      'session/confirmed': ['Session confirmed', '会话已确认'],
      'session/create-failed': ['Session creation failed', '会话创建失败'],
      'session/unavailable': ['Session unavailable', '会话不可用'],
      'dispatch/prepared': ['Dispatch intent persisted', '派发意图已保存'],
      'dispatch/failed': ['Task dispatch failed', '任务派发失败'],
      'dispatch/unknown': ['Dispatch result unknown', '派发结果未知'],
      'prompt/accepted': ['Task accepted by Agent', '任务已被 Agent 受理'],
      'prompt/reconciled': ['Task acceptance reconciled', '任务受理已对账'],
      'turn/completed': ['Turn completed normally', '回合正常结束'],
      'turn/abnormal': ['Turn ended abnormally', '回合异常结束'],
      'gate/intent': ['Gate evaluation started', '门禁评估已开始'],
      'gate/passed': ['Gate passed', '门禁通过'],
      'gate/failed': ['Gate failed', '门禁失败'],
      'gate/stale': ['Gate evaluation became stale', '门禁评估已过期'],
      'gate/waiting-manual': ['Waiting for manual approval', '等待人工审批'],
      'gate/approved': ['Manual gate approved', '人工门禁已批准'],
      'gate/rejected': ['Manual gate rejected', '人工门禁已拒绝'],
      'engine/error': ['Orchestrator error', '编排器错误'],
    };

    /** 按语言取审计类型展示名；未知 type 回退原始字符串。locale 判断与 translate 一致（zh 前缀）。 */
    function auditTypeLabel(locale: string, type: string): string {
      const row = AUDIT_LABELS[type];
      if (!row) return type;
      return String(locale || 'en').toLowerCase().startsWith('zh') ? row[1] : row[0];
    }

    /**
     * 重试原因码 → 文案。已知：manual-retry（人工重试）、gate-failed（自动门禁失败）、
     * gate-rejected（人工审批拒绝）；其余（含自动重试等）统一回退 reasonAutoRetry。
     */
    function retryReasonLabel(t: Translate, reason: string): string {
      if (reason === 'manual-retry') return t('reasonManualRetry');
      if (reason === 'gate-failed') return t('reasonGateFailed');
      if (reason === 'gate-rejected') return t('reasonGateRejected');
      return t('reasonAutoRetry');
    }

    /**
     * 宽松的对象类型守卫：排除了 null 与原始值（数组/Error 等对象也会通过）。
     * 只用于安全读取 RPC/事件/错误等未知 JSON 的属性，不用于严格“纯对象”判断。
     */
    function isRecord(value: unknown): value is Record<string, unknown> {
      return typeof value === 'object' && value !== null;
    }

    /**
     * 从未知错误中提取 code / message / details。
     * 仅接受字符串 code/message 与对象 details，其它形态一律忽略并回退空值，
     * 避免把 fetch 异常、DOMException 或任意 throw 值直接暴露给界面逻辑。
     */
    function errorInfo(error: unknown): { code?: string; message?: string; details: Record<string, unknown> } {
      if (!isRecord(error)) return { details: {} };
      return {
        code: typeof error.code === 'string' ? error.code : undefined,
        message: typeof error.message === 'string' ? error.message : undefined,
        details: isRecord(error.details) ? error.details : {},
      };
    }

    /** 判断是否为 AbortError（DOMException/Error 的 name）；SSE 收到主动 abort 时静默退出，不重连。 */
    function isAbortError(error: unknown): boolean {
      return isRecord(error) && error.name === 'AbortError';
    }

    /** 焦点能力守卫：Modal 关闭时只有仍具备 focus() 的元素才还原焦点（元素可能已从 DOM 移除）。 */
    function hasFocus(value: object): value is { focus(): void } {
      return typeof (value as { focus?: unknown }).focus === 'function';
    }

    /**
     * 把错误码映射为面向用户的本地化文案（未知错误回退服务端 message 或 String(error)）。
     * 与 Host 错误码约定一一对应，修改 Host 错误码时需同步维护：
     * - definition/untrusted、definition/hash-mismatch、definition/invalid → 定义/信任类提示；
     * - workspace/busy → 工作区忙碌提示，若 details.runId 存在则追加短 runId（11 位）；
     * - run/revision-conflict → 状态已变化提示（handleError 会单独识别，不加“操作失败”前缀）；
     * - run/paused、gate/feedback-required、gate/already-decided、session/not-found、
     *   run/not-retryable、input/invalid（追加 details.path）、session/create-failed、
     *   stage/timeout、session/unavailable 各有专门文案；
     * - gate-failed / gate-rejected → 复用重试原因文案；
     * - turn/error、turn/aborted、turn/blocked、turn/max-tokens、turn/interrupted →
     *   统一为“Agent 回合异常结束”；
     * - 其它（包括无 code 的 fetch 网络错误、HTTP 解析错误）→ info.message || String(error)。
     */
    function friendlyError(t: Translate, error: unknown): string {
      const info = errorInfo(error);
      const code = info.code;
      const details = info.details;
      switch (code) {
        case 'definition/untrusted': return t('errUntrusted');
        case 'definition/hash-mismatch': return t('errHashMismatch');
        case 'definition/invalid': return t('errDefinitionInvalid');
        case 'workspace/busy': return `${t('workspaceBusy')}${details.runId ? ` (${shortId(details.runId, 11)})` : ''}`;
        case 'run/revision-conflict': return t('revisionConflict');
        case 'run/paused': return t('errRunPaused');
        case 'gate/feedback-required': return t('errRejectFeedback');
        case 'gate/already-decided': return t('errGateDecided');
        case 'session/not-found': return t('errSessionMissing');
        case 'run/not-retryable': return t('errNotRetryable');
        case 'input/invalid': return `${t('errInputInvalid')}${details.path ? ` (${String(details.path)})` : ''}`;
        case 'session/create-failed': return t('errCreateFailed');
        case 'stage/timeout': return t('errTimeout');
        case 'session/unavailable': return t('errSessionUnavailable');
        case 'gate-failed': return t('reasonGateFailed');
        case 'gate-rejected': return t('reasonGateRejected');
        case 'turn/error':
        case 'turn/aborted':
        case 'turn/blocked':
        case 'turn/max-tokens':
        case 'turn/interrupted':
          return t('errTurnAbnormal');
        default: return info.message || String(error);
      }
    }

    /** 读取宿主当前语言快照（不订阅）；需要响应切换的地方用 ctx.locale.subscribe。 */
    function currentLocale(ctx: WorkflowClientContext): string {
      return ctx.locale.getSnapshot().active;
    }

    /**
     * 生成一次写操作的幂等 commandId。
     * 优先使用 crypto.randomUUID；不可用时退回时间戳 + 随机数（仅作唯一标识，非安全用途）。
     * 每次用户意图（信任、启动、暂停/恢复/取消、批准/拒绝、重试、退出等）各自生成新 id；
     * 前端不自动重放同一命令，commandId 用于让 Host 识别重复提交并在重试时保持幂等。
     */
    function newCommandId(): string {
      if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
      }
      return `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
    }

    /**
     * 统一 RPC 调用：POST /api/workflow/rpc，请求体 `{ method, params }`。
     * 处理流程与错误约定：
     * 1. fetch 网络失败（无响应）→ 抛出普通 Error(message)，不带 code；friendlyError 回退 message；
     * 2. 响应体不是合法 JSON → 抛出 `Workflow RPC failed (HTTP <status>)`；
     * 3. 非 2xx 且 body 为空（假值）→ 抛出 HTTP 状态错误；
     * 4. 信封校验：body 必须是对象且 `ok === true`，否则读取 `body.error.{code,message,details}`
     *    构造带 code（缺省 'request/failed'）与 details（缺省 {}）的 WorkflowRpcFailure 抛出；
     * 5. 成功时返回 `body.value as T`——具体契约由 Host 保证，各调用点用泛型 T 收窄。
     * 注意：判定成功以“信封 ok===true”为准；请求不携带 AbortSignal，过期响应由调用方的
     * cancelled 标记/loadedRunIdRef 丢弃（见各 effect）。cache: 'no-store' 避免缓存旧数据，
     * credentials: 'same-origin' 让同源 Cookie 随请求发送。
     */
    async function rpc<T>(method: string, params: WorkflowRpcParams): Promise<T> {
      let response: Response;
      try {
        response = await fetch('/api/workflow/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, params: params || {} }),
          cache: 'no-store',
          credentials: 'same-origin',
        });
      } catch (error) {
        const info = errorInfo(error);
        throw new Error(info.message || 'Network request failed');
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new Error(`Workflow RPC failed (HTTP ${response.status})`);
      }
      if (!response.ok && !body) throw new Error(`Workflow RPC failed (HTTP ${response.status})`);
      if (!isRecord(body) || body.ok !== true) {
        const rawError = isRecord(body) && isRecord(body.error) ? body.error : {};
        const message = typeof rawError.message === 'string' ? rawError.message : '';
        const error: WorkflowRpcFailure = new Error(message || `Workflow RPC failed (HTTP ${response.status})`);
        error.code = typeof rawError.code === 'string' ? rawError.code : 'request/failed';
        error.details = isRecord(rawError.details) ? rawError.details : {};
        throw error;
      }
      // The RPC envelope was validated above; the concrete value contract is
      // supplied by the Host and narrowed by the generic at each call site.
      return body.value as T;
    }

    /**
     * 截断展示用 id：默认保留前 9 个字符；长度不超过 limit 时原样返回。
     * 仅做字符串截断（不追加省略号）；用于运行、session、request 等长 id 的紧凑显示，
     * 完整值仍保留在 title 属性或数据中。
     */
    function shortId(id: unknown, size?: number): string {
      const value = String(id || '');
      const limit = size || 9;
      if (value.length <= limit) return value;
      return value.slice(0, limit);
    }

    /**
     * 按配置 locale 格式化时间（月、日、时、分、秒）。
     * - 空值 → 空字符串；无法解析的日期 → 原样返回输入字符串；
     * - zh 前缀使用 zh-CN，其它使用 en-US；Intl 不可用/抛错时回退 ISO 字符串；
     * - 输入来自 Host 的 ISO 时间（run.updatedAt、acceptedAt、audit.time、staleAt 等）。
     */
    function formatTime(value: string | null | undefined, locale: string): string {
      if (!value) return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      try {
        return new Intl.DateTimeFormat(String(locale || 'en').startsWith('zh') ? 'zh-CN' : 'en-US', {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).format(date);
      } catch {
        return date.toISOString();
      }
    }

    /**
     * 运行/阶段/尝试状态 → Badge 色调。
     * 成功 → success；运行/创建/派发中 → brand；等待（门禁/人工/重试/排队）→ warn；
     * 需关注/失败 → danger；其余（pending、paused、cancelled 以及未知状态）→ idle。
     */
    function statusTone(status?: string | null): BadgeTone {
      const value = status || '';
      if (['succeeded'].includes(value)) return 'success';
      if (['running', 'creating', 'dispatching'].includes(value)) return 'brand';
      if (['waiting_gate', 'waiting_user', 'retry_wait', 'queued'].includes(value)) return 'warn';
      if (['waiting_attention', 'failed'].includes(value)) return 'danger';
      return 'idle';
    }

    /**
     * 状态文案：以状态字符串本身为翻译 key（状态 key 已放入 MESSAGES）；
     * 空状态按 pending 处理；未知状态在 translate 中回退为原始状态字符串。
     */
    function statusLabel(t: Translate, status?: string | null): string {
      return t(status || 'pending');
    }

    /**
     * 通用状态徽标：data-tone 驱动 CSS 配色。
     * 优先级：显式 tone > statusTone(status)；显式 label > statusLabel(t, status)。
     */
    function Badge(props: BadgeProps): ReactElement {
      const { status, label, tone, t } = props;
      return h('span', {
        className: 'dsh-workflow-badge',
        'data-tone': tone || statusTone(status),
      }, label || statusLabel(t, status));
    }

    /**
     * 内联 SVG 图标表（viewBox 0 0 24 24，默认 16px）。
     * name 与图形对应关系：
     *   workflow  带三个节点与勾选标记的工作流品牌图标（勾选描边用宿主背景色反白）；
     *   refresh   刷新/重试加载用的环形箭头；
     *   play      启动/恢复的三角形；
     *   pause     暂停的两条竖条；
     *   stop      取消/拒绝的方框；
     *   retry     阶段重试的环形箭头；
     *   open      打开会话的外链箭头；
     *   check     信任/批准的勾号；
     *   zoom-in   放大镜内的加号（画布放大）；
     *   zoom-out  放大镜内的减号（画布缩小）；
     *   fit       四角框线（适应画布）；
     *   layout    两列节点 + 复位箭头（重置节点布局）；
     *   back      向左箭头（详情页返回画布）；
     *   session   会话气泡（会话标题/短 id 前缀）；
     *   doc       文档/详情页图标（工作流详情入口与卡片）；
     *   paw       猫爪印（空态装饰与品牌辅助图形）；
     *   其它任何未知 name → 默认圆圈占位（不抛错）。
     * 图标颜色走 currentColor，随按钮/文字颜色变化；aria-hidden='true' 表示纯装饰，
     * 按钮的可读名称由同级文案或 aria-label 提供。新增图标需在下方补分支，并同步使用处。
     */
    function Glyph(props: GlyphProps): ReactElement {
      const name = props.name;
      const size = props.size || 16;
      let paths: ReactNode;
      if (name === 'workflow') {
        paths = [
          h('path', { key: 'a', d: 'M4 5.5h5.2c2.7 0 4 1.9 4 4.3v3c0 2.6 1.5 4.7 4.6 4.7H20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
          h('circle', { key: 'b', cx: 4.5, cy: 5.5, r: 2.2, fill: 'currentColor' }),
          h('circle', { key: 'c', cx: 4.5, cy: 17.5, r: 2.2, fill: 'currentColor', opacity: 0.45 }),
          h('circle', { key: 'd', cx: 19.5, cy: 17.5, r: 2.6, fill: 'currentColor', opacity: 0.65 }),
          h('path', { key: 'e', d: 'm18.5 17.5 1 1 1.7-1.8', fill: 'none', stroke: 'var(--dsw-alias-bg-base)', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        ];
      } else if (name === 'refresh') {
        paths = h('path', { d: 'M19 8.5A7.5 7.5 0 1 0 19.5 15M19 4v5h-5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' });
      } else if (name === 'play') {
        paths = h('path', { d: 'm8.5 5.5 9.5 6.5-9.5 6.5z', fill: 'currentColor' });
      } else if (name === 'pause') {
        paths = [h('rect', { key: 'a', x: 7, y: 5.5, width: 3.2, height: 13, rx: 1, fill: 'currentColor' }), h('rect', { key: 'b', x: 13.8, y: 5.5, width: 3.2, height: 13, rx: 1, fill: 'currentColor' })];
      } else if (name === 'stop') {
        paths = h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 });
      } else if (name === 'retry') {
        paths = h('path', { d: 'M6 9a7 7 0 1 1 .5 7M6 5v4.5h4.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' });
      } else if (name === 'open') {
        paths = h('path', { d: 'M13 5h6v6M19 5l-8 8M9 7H5v12h12v-4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' });
      } else if (name === 'check') {
        paths = h('path', { d: 'm5 12.5 4.2 4.2L19 6.8', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' });
      } else if (name === 'zoom-in' || name === 'zoom-out') {
        paths = [
          h('circle', { key: 'lens', cx: 10.5, cy: 10.5, r: 6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
          h('path', { key: 'handle', d: 'm15 15 4.6 4.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
          h('path', { key: 'plus', d: 'M7.8 10.5h5.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
          name === 'zoom-in'
            ? h('path', { key: 'v', d: 'M10.5 7.8v5.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' })
            : null,
        ];
      } else if (name === 'fit') {
        paths = h('path', { d: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' });
      } else if (name === 'layout') {
        paths = [
          h('rect', { key: 'a', x: 4, y: 6, width: 6, height: 12, rx: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7 }),
          h('rect', { key: 'b', x: 14, y: 6, width: 6, height: 8, rx: 1.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7 }),
          h('path', { key: 'c', d: 'M17 17.5a3.4 3.4 0 1 1-3-1.8M14 13v2.8h2.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        ];
      } else if (name === 'back') {
        paths = h('path', { d: 'M14.5 5.8 8 12l6.5 6.2M8.4 12H20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' });
      } else if (name === 'session') {
        paths = [
          h('path', { key: 'a', d: 'M4.5 6.5h15v9.2h-8.2l-4.6 3.3v-3.3H4.5z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round' }),
          h('path', { key: 'b', d: 'M8.2 10.2h.01M12 10.2h.01M15.8 10.2h.01', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
        ];
      } else if (name === 'doc') {
        paths = [
          h('path', { key: 'a', d: 'M7 3.8h6.4L18 8.4v11.8H7z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round' }),
          h('path', { key: 'b', d: 'M13.2 3.8v4.8H18M9.8 12.4h5.4M9.8 15.8h5.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        ];
      } else if (name === 'paw') {
        paths = [
          h('ellipse', { key: 'pad', cx: 12, cy: 15.2, rx: 4.6, ry: 3.7, fill: 'currentColor' }),
          h('circle', { key: 't1', cx: 6.4, cy: 10.4, r: 2, fill: 'currentColor' }),
          h('circle', { key: 't2', cx: 9.9, cy: 6.9, r: 2.1, fill: 'currentColor' }),
          h('circle', { key: 't3', cx: 14.1, cy: 6.9, r: 2.1, fill: 'currentColor' }),
          h('circle', { key: 't4', cx: 17.6, cy: 10.4, r: 2, fill: 'currentColor' }),
        ];
      } else {
        paths = h('circle', { cx: 12, cy: 12, r: 7, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 });
      }
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true',
        style: { display: 'block', flex: '0 0 auto' },
      }, paths);
    }

    /**
     * 通用弹窗（StartModal / CancelModal 的外壳）。
     * 焦点与键盘行为（在挂载期间生效，只运行一次，依赖 []）：
     * - 初始焦点：先找弹窗正文内第一个可用控件（textarea/input/button 合并选择器，按文档
     *   顺序）；否则第一个可用 button；再否则聚焦弹窗容器本身（tabIndex=-1）；
     * - Tab 焦点陷阱：动态收集可见、未禁用的可聚焦元素（button/textarea/input/select/
     *   a[href]/[tabindex]），过滤 hidden 与无布局（getClientRects 长度为 0）的元素；
     *   Tab 在末尾或焦点跑到弹窗外时回到第一个，Shift+Tab 在开头或弹窗外时跳到最后一个；
     *   若没有任何可聚焦元素，阻止 Tab 并把焦点留在容器；
     * - Escape：调用最新的 onClose（通过 closeRef 读取，避免因 onClose 变化重装监听）；
     *   使用 stopPropagation，避免同时触发宿主页面的快捷键；
     * - 关闭还原：卸载时移除监听，并把焦点还给打开前的 document.activeElement
     *   （仅当它仍具备 focus()）。
     * 背景关闭：遮罩 onMouseDown 时只有 event.target === event.currentTarget（按在遮罩本身
     * 而不是弹窗内容）才关闭；因此在弹窗内按下、拖到遮罩上松开不会误关。
     * 无障碍：role='dialog'、aria-modal='true'、aria-label=title；标题为 h2；关闭按钮 ×
     * 带本地化 aria-label（closeLabel 缺省 'Close'）。
     * 注意：未实现 body 滚动锁，也未使用 Portal；弹窗作为 Workbench 根节点内的 fixed 元素
     * 渲染，同一时刻 UI 只会打开 StartModal 或 CancelModal 之一（由不同视图触发）。
     */
    function Modal(props: ModalProps): ReactElement {
      const title = props.title;
      const onClose = props.onClose;
      // closeRef 始终指向最新的 onClose；effect 只挂载一次注册键盘监听，通过 ref 取最新回调。
      const closeRef = useRef<() => void>(onClose);
      closeRef.current = onClose;
      const ref = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        // 记录打开前的焦点元素，卸载时还原；root 为空时回退到 document。
        const previous = document.activeElement;
        const root = ref.current;
        const owner = (root && root.ownerDocument) || document;
        // 动态收集当前可见且可聚焦的元素：禁用/隐藏/无布局（例如折叠内容）都不参与 Tab 循环。
        const focusable = (): HTMLElement[] => {
          if (!root) return [];
          return [...root.querySelectorAll<HTMLElement>(
            'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          )].filter((element) => !element.hasAttribute('hidden') && element.getClientRects().length > 0);
        };
        // 初始焦点：正文内第一个可用控件（textarea/input/button 按文档顺序）；否则任一按钮；最后容器。
        const initial: HTMLElement | null = root
          ? (root.querySelector<HTMLElement>('.dsh-workflow-modal-body textarea:not([disabled]), .dsh-workflow-modal-body input:not([disabled]), .dsh-workflow-modal-body button:not([disabled])')
            || root.querySelector<HTMLElement>('button:not([disabled])') || root)
          : null;
        if (initial) initial.focus();
        // 监听挂在 ownerDocument 上：即使焦点意外落到弹窗外，Escape/Tab 仍能被捕获并拉回。
        const onKey = (event: KeyboardEvent): void => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            closeRef.current();
            return;
          }
          if (event.key !== 'Tab' || !root) return;
          const items = focusable();
          if (items.length === 0) {
            event.preventDefault();
            root.focus();
            return;
          }
          const first = items[0];
          const last = items[items.length - 1];
          const active = owner.activeElement;
          if (event.shiftKey && (active === first || !root.contains(active))) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && (active === last || !root.contains(active))) {
            event.preventDefault();
            first.focus();
          }
        };
        owner.addEventListener('keydown', onKey);
        return () => {
          owner.removeEventListener('keydown', onKey);
          // 仅当原焦点元素仍可用时还原，避免对已卸载/不可聚焦节点调用 focus。
          if (previous && hasFocus(previous)) previous.focus();
        };
      }, []);
      return h('div', {
        className: 'dsh-workflow-modal-backdrop',
        onMouseDown: (event) => {
          // 只有直接按在遮罩上才关闭；按在弹窗内部（冒泡到遮罩）不关闭。
          if (event.target === event.currentTarget) closeRef.current();
        },
      }, h('div', {
        className: 'dsh-workflow-modal',
        ref,
        tabIndex: -1,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
      },
      h('div', { className: 'dsh-workflow-modal-head' },
        h('h2', { className: 'dsh-workflow-modal-title' }, title),
        h('button', { type: 'button', className: 'dsh-workflow-icon-btn', 'aria-label': props.closeLabel || 'Close', onClick: () => closeRef.current() }, '×'),
      ),
      h('div', { className: 'dsh-workflow-modal-body' }, props.children)));
    }

    // =========================================================================
    // 样式区（CSS 模板字符串，经根节点 `<style>` 注入，仅在组件树中出现一次）
    // =========================================================================
    // 约定：
    // - 所有类名以 `dsh-workflow-` 为前缀，避免污染宿主页面；样式不使用外部 CSS 文件、
    //   CSS Modules 或构建步骤，模板字符串即运行时输出，因此不要在字符串内改动/压缩格式。
    // - 设计 token：界面框架/文字/边框/背景来自宿主主题变量 `--dsw-alias-*`：
    //     --dsw-alias-bg-base（页面/输入/卡片底色）、--dsw-alias-bg-layer-1/2（分层底色，
    //     卡片/悬停底色）、--dsw-alias-bg-overlay（弹窗/浮层底色）、
    //     --dsw-alias-label-primary/secondary（主/次文字）、
    //     --dsw-alias-border-l1/l2（弱/强边框）、--dsw-alias-brand-primary（品牌色/焦点环）、
    //     --dsw-alias-state-success/warn/error/idle-primary（语义状态色）。
    //   局部自定义变量只有根节点上的 `--dsw-workflow-radius: 12px`。
    //   透明/浅色底/悬停色由 `color-mix(in srgb, var(...) N%, ...)` 从 token 派生，
    //   所以浅色/深色主题会随宿主变量自动切换；新增界面颜色请沿用该做法。
    //   例外：猫工位插画（CAT_PALETTES）/节点奶白 mini office 卡面/状态徽章使用固定色，
    //   它们是插画的一部分并已保证与相邻文字的对比度（见文件头第二节）；控件仍走 token。
    // - 布局结构（按下方出现顺序）：
    //   1) `.dsh-workflow-root`：flex 纵向、撑满宿主主区域、overflow hidden、13px 基准字号；
    //      根节点内所有元素 box-sizing: border-box。
    //   2) `.dsh-workflow-header`：旧顶部栏基础样式；文件末尾的 `.dsh-workflow-topbar` 区块
    //      把它覆盖为浮动顶部栏（品牌 + 工作区/工作流/运行选择 + 徽章 + 刷新/详情/启动）。
    //   3) 表单控件/按钮基础样式：`.dsh-workflow-select/input/textarea` 统一边框圆角与
    //      focus-visible 品牌色轮廓；`.dsh-workflow-btn`（含 --primary/--danger/--ghost/
    //      --small 修饰符）与 `.dsh-workflow-icon-btn`（28px，关闭 × 等）；禁用态 opacity .48。
    //   4) `.dsh-workflow-notice`：通知条基础样式，[data-kind=error/success] 用状态色混合
    //      边框与底色；文件末尾的 canvas 区块覆盖为 main 内的绝对定位浮层（不占画布高度）。
    //   5) `.dsh-workflow-layout` / `.dsh-workflow-sidebar` / `.dsh-workflow-content`：旧版两栏
    //      侧栏布局样式，**当前 JSX 已不再渲染这些容器**（仅保留旧样式以兼容引用，切勿恢复
    //      旧侧栏列表）；`.dsh-workflow-stack` 仍是定义详情/RunPanel/参数视图的纵向堆叠容器
    //      （gap 16、max-width 1120 居中）。
    //   6) 卡片与排版：`.dsh-workflow-card`（含 --card-head/--card-sub；--flush/--card-pad/
    //      --card-section 当前 JSX 未使用，属预留修饰类）、标题、muted、meta-grid
    //      （auto-fit minmax(190px,1fr)）、code/mono/code-block、badge 色调。
    //   7) 阶段流程：`.dsh-workflow-flow` 横向换行排列 `.dsh-workflow-stage-card`，
    //      可选 button 可点击态（hover/focus-visible）、`[aria-pressed=true]` 选中品牌色描边，
    //      `[data-tone]` 成功/失败/警告状态边框；箭头 `.dsh-workflow-flow-arrow`。
    //   8) 提示横幅 `.dsh-workflow-banner[data-tone=warn/danger/brand]`、按钮行、表单字段、
    //      信任框 `.dsh-workflow-trust-box[data-trusted=true]`、复选框、错误列表、门禁卡、
    //      证据区、尝试卡、分割线、原生 `<details>`、审计列表/条目/载荷（审计列表与载荷
    //      各自 max-height 滚动，避免长日志撑爆页面）。
    //   9) 弹窗：`.dsh-workflow-modal-backdrop` fixed 全屏、z-index 1000、半透明遮罩；
    //      `.dsh-workflow-modal` 宽 min(590px,100%)、高 max-height min(86vh,820px) 可滚动、
    //      圆角 14px、bg-overlay、focus outline none（焦点在内容控件上）；标题区/正文。
    //   10) 预留/辅助样式：`.dsh-workflow-split`（双栏布局，窄屏改单列）与 `.dsh-workflow-side-card`
    //       当前 JSX 未使用（预留扩展）；role/command 行、pre、行内警告、sr-only（视觉隐藏但
    //       保留给读屏的标签，如反馈框）由组件实际使用。
    //   11) 文件末尾追加的 canvas 画布工作台区块（覆盖旧 header/notice 并实现新外层）：
    //       - `.dsh-workflow-topbar*`：浮动顶部栏（品牌、三个字段、徽章与操作按钮）；
    //       - `.dsh-workflow-main`：撑满剩余高度的相对定位主区域；Notice、CanvasStage、
    //         详情页（z-index 20）、RunDock、runError、状态卡都绝对定位在它内部；
    //       - `.dsh-workflow-canvas-backdrop`：主题渐变 + 点阵（::before）+ 暗角（::after）
    //         + 柔光光斑/环线；空态/错误/加载时也渲染；
    //       - `.dsh-workflow-canvas` / `.dsh-workflow-viewport` / `.dsh-workflow-world`：
    //         世界层由内联 transform translate+scale 驱动；`.dsh-workflow-canvas[data-hidden]`
    //         用 visibility 隐藏（不用 display:none，保证打开详情时仍可测量尺寸并保留状态）；
    //       - `.dsh-workflow-edges` / `.dsh-workflow-edge*`：SVG 曲线 + 箭头（data-tone 着色）；
    //       - `.dsh-workflow-anchor*`：工作流锚点（主题 token 玻璃卡）；
    //       - `.dsh-workflow-pod*` / `.dsh-workflow-plate*`：猫工位节点卡（奶白 mini office +
    //         口字铭牌：索引/阶段名/状态/会话标题/角色/门禁/尝试/会话短 id）；
    //       - `.dsh-workflow-canvas-tools` / `.dsh-workflow-tool-btn` / `.dsh-workflow-zoom-label`
    //         / `.dsh-workflow-canvas-hint`：缩放工具条与底部提示；
    //       - `.dsh-workflow-rundock*` / `.dsh-workflow-runerror`：左下运行控制条与运行错误小卡；
    //       - `.dsh-workflow-canvas-overlay` / `.dsh-workflow-statecard*`：加载/空态/错误/无效
    //         定义居中卡片；
    //       - `.dsh-workflow-detail*` / `.dsh-workflow-stagesummary*` / `.dsh-workflow-params*`
    //         / `.dsh-workflow-input-*`：覆盖式详情页、阶段摘要卡、只读参数视图与输入列表；
    //       - `.dsh-workflow-cat-*` 与 @keyframes：猫工位轻量 CSS 动效；
    //       - 响应式与 `prefers-reduced-motion: reduce` 媒体查询（见 CSS 末尾）。
    // - 状态色约定：Badge 的 `data-tone=success/brand/warn/danger/idle`、Banner 的
    //   `data-tone=warn/danger/brand`、Notice 的 `data-kind=error/success`、TrustBox 的
    //   `data-trusted=true`，都基于语义 token 作 7%–11% 底色 + 24%–42% 边框混合；
    //   画布节点用 `data-tone`（描边/徽章）、`data-pose`（等待审批光晕）、SVG 连线用
    //   `data-tone`、状态卡用 `data-kind`；固定插画状态色与奶白卡面对比度见组件注释。
    // - 交互可达性：按钮、输入框、下拉框、阶段卡、锚点、节点卡片、工具按钮与 details summary
    //   定义了 `:focus-visible` 品牌色 outline（复选框使用宿主/浏览器默认焦点样式）；禁用态
    //   降透明度并设 cursor: not-allowed；hover 效果带 `:not(:disabled)` 防误反馈。画布区域
    //   用 user-select:none + touch-action:none 支持拖拽；节点在拖拽超过阈值后才加高亮
    //   `[data-dragging=true]`；focus-visible 节点有 3px 外轮廓。
    // - 动效降级：`prefers-reduced-motion: reduce` 下关闭 canvas/detail/statecard 内所有动画与
    //   过渡，并隐藏扫描线（`.dsh-workflow-cat-scan`）；拖拽/缩放本身无动画。
    // - 响应式：`@media (max-width: 980px)` 与 `(max-width: 560px)`：顶部栏换行、提示隐藏、
    //   RunDock 可换行、详情头/滚动内边距收窄、输入行单列；根节点始终保持宿主主区域高度且
    //   overflow hidden（不产生整页滚动条），小屏通过画布平移/缩放浏览节点。
    // - 修改提醒：本字符串不包含注释（保持运行时输出稳定）；调样式时请保持既有类名和
    //   data-* 钩子与 TSX 结构一致，避免只改 CSS 不改组件或反之。
    const CSS = `
.dsh-workflow-root {
  --dsw-workflow-radius: 12px;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}
.dsh-workflow-root * { box-sizing: border-box; }
.dsh-workflow-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 18px;
  padding: 18px 24px 15px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.dsh-workflow-brand { display: flex; align-items: center; gap: 11px; min-width: 220px; flex: 1 1 280px; }
.dsh-workflow-brandmark {
  width: 36px; height: 36px; padding: 7px;
  display: flex; align-items: center; justify-content: center;
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-border-l1));
  border-radius: 10px;
}
.dsh-workflow-title { margin: 0; font-size: 19px; line-height: 1.25; font-weight: 650; letter-spacing: -.01em; }
.dsh-workflow-subtitle { margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-workflow-header-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dsh-workflow-field-label { display: flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
.dsh-workflow-select, .dsh-workflow-input, .dsh-workflow-textarea {
  min-width: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  outline: none;
}
.dsh-workflow-select { height: 32px; padding: 0 26px 0 10px; max-width: 260px; cursor: pointer; }
.dsh-workflow-input { width: 100%; height: 34px; padding: 6px 10px; }
.dsh-workflow-textarea { width: 100%; min-height: 74px; padding: 8px 10px; resize: vertical; }
.dsh-workflow-select:focus-visible, .dsh-workflow-input:focus-visible, .dsh-workflow-textarea:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px;
}
.dsh-workflow-btn, .dsh-workflow-icon-btn {
  appearance: none;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit; font-weight: 550; line-height: 1;
  cursor: pointer;
  transition: background-color .14s ease, border-color .14s ease, opacity .14s ease;
  white-space: nowrap;
}
.dsh-workflow-btn { height: 32px; padding: 0 12px; }
.dsh-workflow-icon-btn { width: 28px; height: 28px; padding: 0; font-size: 19px; }
.dsh-workflow-btn:hover:not(:disabled), .dsh-workflow-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l2);
}
.dsh-workflow-btn:focus-visible, .dsh-workflow-icon-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-workflow-btn:disabled, .dsh-workflow-icon-btn:disabled { opacity: .48; cursor: not-allowed; }
.dsh-workflow-btn--primary {
  color: var(--dsw-alias-bg-base);
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.dsh-workflow-btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 88%, var(--dsw-alias-label-primary));
  border-color: var(--dsw-alias-brand-primary);
}
.dsh-workflow-btn--danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l1)); background: transparent; }
.dsh-workflow-btn--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); border-color: var(--dsw-alias-state-error-primary); }
.dsh-workflow-btn--ghost { background: transparent; border-color: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-workflow-btn--ghost:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
.dsh-workflow-btn--small { height: 28px; padding: 0 9px; font-size: 12px; }
.dsh-workflow-notice {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  margin: 12px 24px 0; padding: 9px 12px;
  border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
}
.dsh-workflow-notice[data-kind="error"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-base));
}
.dsh-workflow-notice[data-kind="success"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 7%, var(--dsw-alias-bg-base));
}
.dsh-workflow-layout { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: 274px minmax(0, 1fr); }
.dsh-workflow-sidebar {
  min-height: 0; overflow: auto; padding: 16px 12px 24px;
  border-right: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-workflow-side-section + .dsh-workflow-side-section { margin-top: 20px; }
.dsh-workflow-side-title { margin: 0 6px 8px; color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase; }
.dsh-workflow-list { display: flex; flex-direction: column; gap: 3px; }
.dsh-workflow-list-item {
  appearance: none; width: 100%; text-align: left; cursor: pointer;
  border: 1px solid transparent; border-radius: 9px; padding: 9px 10px;
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit;
}
.dsh-workflow-list-item:hover { background: var(--dsw-alias-bg-layer-2); }
.dsh-workflow-list-item:disabled { opacity: .55; cursor: not-allowed; }
.dsh-workflow-list-item:disabled:hover { background: transparent; }
.dsh-workflow-list-item:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.dsh-workflow-list-item[aria-current="true"] {
  background: var(--dsw-alias-bg-base);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 36%, var(--dsw-alias-border-l1));
}
.dsh-workflow-list-name { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-workflow-list-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 7px; margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dsh-workflow-empty { padding: 10px 7px; color: var(--dsw-alias-label-secondary); }
.dsh-workflow-empty-hint { margin-top: 5px; font-size: 12px; line-height: 1.55; opacity: .88; }
.dsh-workflow-content { min-width: 0; min-height: 0; overflow: auto; padding: 20px 24px 36px; }
.dsh-workflow-stack { display: flex; flex-direction: column; gap: 16px; max-width: 1120px; margin: 0 auto; }
.dsh-workflow-card {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-workflow-radius);
  background: var(--dsw-alias-bg-layer-1);
  padding: 16px;
  min-width: 0;
}
.dsh-workflow-card--flush { padding: 0; overflow: hidden; }
.dsh-workflow-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dsh-workflow-card-title { margin: 0; font-size: 15px; font-weight: 650; line-height: 1.35; }
.dsh-workflow-card-sub { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-workflow-card-pad { padding: 14px 16px; }
.dsh-workflow-card-section + .dsh-workflow-card-section { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-workflow-section-title { margin: 0 0 8px; font-size: 13px; font-weight: 650; }
.dsh-workflow-small-title { margin: 0 0 6px; color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; }
.dsh-workflow-muted { color: var(--dsw-alias-label-secondary); }
.dsh-workflow-badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; line-height: 1.45;
  white-space: nowrap; border: 1px solid transparent;
}
.dsh-workflow-badge[data-tone="success"] { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 28%, transparent); }
.dsh-workflow-badge[data-tone="brand"] { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent); }
.dsh-workflow-badge[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent); }
.dsh-workflow-badge[data-tone="danger"] { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent); }
.dsh-workflow-badge[data-tone="idle"] { color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-state-idle-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-idle-primary) 24%, transparent); }
.dsh-workflow-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 16px; }
.dsh-workflow-meta-label { color: var(--dsw-alias-label-secondary); font-size: 11px; margin-bottom: 2px; }
.dsh-workflow-meta-value { overflow-wrap: anywhere; font-size: 12px; }
.dsh-workflow-code, .dsh-workflow-mono { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 11.5px; overflow-wrap: anywhere; }
.dsh-workflow-code { padding: 2px 5px; border-radius: 5px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.dsh-workflow-code-block {
  margin: 6px 0 0; padding: 9px 10px; border-radius: 8px;
  background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
  font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere;
}
.dsh-workflow-flow { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
.dsh-workflow-stage-card {
  appearance: none; text-align: left; font: inherit; color: var(--dsw-alias-label-primary);
  display: flex; flex-direction: column; gap: 5px; min-width: 142px; max-width: 220px; flex: 1 1 150px;
  padding: 10px 11px; border-radius: 10px;
  background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1);
  cursor: default;
}
button.dsh-workflow-stage-card { cursor: pointer; }
button.dsh-workflow-stage-card:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
button.dsh-workflow-stage-card:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-workflow-stage-card[aria-pressed="true"] { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary); }
.dsh-workflow-stage-card[data-tone="success"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 42%, var(--dsw-alias-border-l1)); }
.dsh-workflow-stage-card[data-tone="danger"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l1)); }
.dsh-workflow-stage-card[data-tone="warn"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, var(--dsw-alias-border-l1)); }
.dsh-workflow-stage-top { display: flex; align-items: center; justify-content: space-between; gap: 5px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsh-workflow-stage-index { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.dsh-workflow-stage-name { font-weight: 650; font-size: 13px; line-height: 1.35; }
.dsh-workflow-stage-meta { display: flex; flex-wrap: wrap; gap: 4px 8px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dsh-workflow-flow-arrow { display: flex; align-items: center; color: var(--dsw-alias-label-secondary); font-size: 15px; user-select: none; }
.dsh-workflow-banner {
  display: flex; gap: 9px; align-items: flex-start; padding: 10px 12px; border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base);
  font-size: 12.5px;
}
.dsh-workflow-banner[data-tone="warn"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-base)); }
.dsh-workflow-banner[data-tone="danger"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-base)); }
.dsh-workflow-banner[data-tone="brand"] { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-base)); }
.dsh-workflow-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dsh-workflow-button-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.dsh-workflow-textarea-row { margin-top: 10px; }
.dsh-workflow-form-field + .dsh-workflow-form-field { margin-top: 14px; }
.dsh-workflow-form-label { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 5px; font-weight: 600; font-size: 12.5px; }
.dsh-workflow-form-hint { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }
.dsh-workflow-trust-box { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-base); padding: 12px; }
.dsh-workflow-trust-box[data-trusted="true"] { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 36%, var(--dsw-alias-border-l1)); }
.dsh-workflow-check { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; cursor: pointer; }
.dsh-workflow-check input { margin-top: 2px; accent-color: var(--dsw-alias-brand-primary); }
.dsh-workflow-error-list { margin: 0; padding-left: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.dsh-workflow-error-list li { padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-base)); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, var(--dsw-alias-border-l1)); overflow-wrap: anywhere; }
.dsh-workflow-gate-list { display: flex; flex-direction: column; gap: 8px; }
.dsh-workflow-gate-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 10px 11px; background: var(--dsw-alias-bg-base); min-width: 0; }
.dsh-workflow-gate-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dsh-workflow-gate-title { font-weight: 600; font-size: 12.5px; overflow-wrap: anywhere; }
.dsh-workflow-gate-sub { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; overflow-wrap: anywhere; }
.dsh-workflow-gate-evidence { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l1); font-size: 11.5px; }
.dsh-workflow-kv { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 4px; color: var(--dsw-alias-label-secondary); }
.dsh-workflow-kv strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.dsh-workflow-attempt { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); padding: 12px; }
.dsh-workflow-attempt + .dsh-workflow-attempt { margin-top: 10px; }
.dsh-workflow-attempt-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
.dsh-workflow-attempt-title { font-weight: 650; }
.dsh-workflow-attempt-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 6px 14px; margin-bottom: 10px; font-size: 11.5px; }
.dsh-workflow-divider { height: 1px; background: var(--dsw-alias-border-l1); margin: 12px 0; }
.dsh-workflow-details { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 12px; }
.dsh-workflow-details > summary { cursor: pointer; font-weight: 650; font-size: 12.5px; }
.dsh-workflow-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 4px; }
.dsh-workflow-audit-list { margin: 10px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 5px; max-height: 310px; overflow: auto; }
.dsh-workflow-audit-item { border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; padding: 7px 9px; background: var(--dsw-alias-bg-base); font-size: 11.5px; }
.dsh-workflow-audit-head { display: flex; flex-wrap: wrap; gap: 5px 9px; align-items: baseline; }
.dsh-workflow-audit-seq { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; color: var(--dsw-alias-label-secondary); }
.dsh-workflow-audit-type { font-weight: 600; }
.dsh-workflow-audit-payload { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; overflow-wrap: anywhere; white-space: pre-wrap; max-height: 128px; overflow: auto; }
.dsh-workflow-modal-backdrop {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center; padding: 18px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 26%, transparent);
}
.dsh-workflow-modal {
  width: min(590px, 100%); max-height: min(86vh, 820px); overflow: auto;
  padding: 18px; border-radius: 14px;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 22px 64px color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent);
  outline: none;
}
.dsh-workflow-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.dsh-workflow-modal-title { margin: 0; font-size: 17px; line-height: 1.3; font-weight: 650; }
.dsh-workflow-split { display: grid; grid-template-columns: minmax(0, 1.12fr) minmax(0, .88fr); gap: 16px; }
.dsh-workflow-side-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 10px 11px; background: var(--dsw-alias-bg-base); }
.dsh-workflow-side-card + .dsh-workflow-side-card { margin-top: 8px; }
.dsh-workflow-role-row, .dsh-workflow-command-row { display: flex; flex-direction: column; gap: 3px; padding: 8px 0; border-bottom: 1px dashed var(--dsw-alias-border-l1); }
.dsh-workflow-role-row:last-child, .dsh-workflow-command-row:last-child { border-bottom: 0; padding-bottom: 0; }
.dsh-workflow-role-row:first-child, .dsh-workflow-command-row:first-child { padding-top: 0; }
.dsh-workflow-pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-workflow-inline-warning { margin-top: 7px; padding: 7px 8px; border-radius: 7px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 36%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-base)); font-size: 11.5px; }
.dsh-workflow-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
/* —— canvas 画布工作台：顶部栏 / 主区域 / 浮层通知 —— */
.dsh-workflow-root { position: relative; }
.dsh-workflow-topbar {
  flex: 0 0 auto;
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 9px 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-bg-base) 94%, var(--dsw-alias-brand-primary) 6%), var(--dsw-alias-bg-base));
}
.dsh-workflow-topbar .dsh-workflow-brand { flex: 0 1 auto; min-width: 0; max-width: 280px; gap: 10px; }
.dsh-workflow-topbar .dsh-workflow-brandmark {
  width: 34px; height: 34px; padding: 7px; border-radius: 11px;
  color: var(--dsw-alias-bg-base);
  background: linear-gradient(140deg, color-mix(in srgb, var(--dsw-alias-brand-primary) 82%, var(--dsw-alias-state-success-primary)), var(--dsw-alias-brand-primary));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 60%, transparent);
  box-shadow: 0 6px 16px -8px color-mix(in srgb, var(--dsw-alias-brand-primary) 65%, transparent);
}
.dsh-workflow-topbar .dsh-workflow-title { font-size: 16px; line-height: 1.25; letter-spacing: -.01em; }
.dsh-workflow-topbar .dsh-workflow-subtitle {
  margin-top: 2px; font-size: 11px; line-height: 1.35;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 230px;
}
.dsh-workflow-topbar-fields { display: flex; flex: 1 1 400px; min-width: 0; align-items: flex-end; gap: 7px; flex-wrap: wrap; }
.dsh-workflow-topfield { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 120px; }
.dsh-workflow-topfield--workspace { flex: 0.9 1 124px; }
.dsh-workflow-topfield--workflow { flex: 1.25 1 160px; }
.dsh-workflow-topfield--run { flex: 1.05 1 140px; }
.dsh-workflow-topfield-label {
  padding-left: 2px; color: var(--dsw-alias-label-secondary);
  font-size: 10px; font-weight: 600; letter-spacing: .055em; line-height: 1.2;
  text-transform: uppercase;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dsh-workflow-topbar .dsh-workflow-select {
  width: 100%; max-width: none; height: 30px; padding: 0 24px 0 9px;
  border-radius: 9px; font-size: 12px;
  background-color: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 78%, var(--dsw-alias-bg-base));
}
.dsh-workflow-topbar-actions { display: flex; align-items: center; justify-content: flex-end; gap: 7px; flex-wrap: wrap; margin-left: auto; }
.dsh-workflow-topbadges { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.dsh-workflow-topbar .dsh-workflow-btn { height: 30px; padding: 0 10px; font-size: 12px; }
.dsh-workflow-topbar .dsh-workflow-icon-btn { width: 30px; height: 30px; border-radius: 9px; }
.dsh-workflow-topbar .dsh-workflow-btn--primary { box-shadow: 0 8px 18px -12px color-mix(in srgb, var(--dsw-alias-brand-primary) 85%, transparent); }
.dsh-workflow-main { position: relative; flex: 1 1 auto; min-height: 0; min-width: 0; overflow: hidden; background: var(--dsw-alias-bg-base); }
.dsh-workflow-notice {
  position: absolute; top: 12px; left: 50%; transform: translateX(-50%);
  z-index: 60; width: min(640px, calc(100% - 32px)); margin: 0;
  padding: 9px 12px; border-radius: 12px;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 92%, transparent);
  box-shadow: 0 14px 36px -20px color-mix(in srgb, var(--dsw-alias-label-primary) 55%, transparent), 0 2px 8px -4px color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent);
  backdrop-filter: blur(14px) saturate(1.1);
}
/* —— 画布背景与舞台 —— */
.dsh-workflow-canvas-backdrop {
  position: absolute; inset: 0; overflow: hidden; pointer-events: none;
  background:
    radial-gradient(1100px 600px at 12% -10%, color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent), transparent 62%),
    radial-gradient(900px 540px at 102% 4%, color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent), transparent 64%),
    radial-gradient(820px 520px at 52% 112%, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent), transparent 62%),
    linear-gradient(180deg, var(--dsw-alias-bg-base), color-mix(in srgb, var(--dsw-alias-bg-layer-1) 82%, var(--dsw-alias-bg-base)));
}
.dsh-workflow-canvas-backdrop::before {
  content: ''; position: absolute; inset: 0;
  background-image: radial-gradient(circle, color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent) 1px, transparent 1.2px);
  background-size: 26px 26px; background-position: -8px -8px;
  opacity: .42;
  -webkit-mask-image: radial-gradient(ellipse 88% 84% at 50% 44%, #000 28%, transparent 100%);
  mask-image: radial-gradient(ellipse 88% 84% at 50% 44%, #000 28%, transparent 100%);
}
.dsh-workflow-canvas-backdrop::after {
  content: ''; position: absolute; inset: 0;
  background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-bg-base) 18%, transparent), transparent 22%, transparent 76%, color-mix(in srgb, var(--dsw-alias-bg-base) 46%, transparent));
}
.dsh-workflow-backdrop-blob { position: absolute; border-radius: 999px; filter: blur(64px); opacity: .5; }
.dsh-workflow-backdrop-blob[data-glow="brand"] {
  width: 320px; height: 320px; left: -90px; top: 8%;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, transparent);
}
.dsh-workflow-backdrop-blob[data-glow="mint"] {
  width: 260px; height: 260px; right: -70px; bottom: 6%;
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 24%, transparent);
}
.dsh-workflow-backdrop-blob[data-glow="amber"] {
  width: 210px; height: 210px; left: 44%; top: -80px;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent);
}
.dsh-workflow-backdrop-ring {
  position: absolute; border-radius: 50%;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);
}
.dsh-workflow-backdrop-ring[data-ring="a"] { width: 420px; height: 420px; right: -140px; top: -190px; }
.dsh-workflow-backdrop-ring[data-ring="b"] { width: 280px; height: 280px; right: -80px; top: -120px; border-style: dashed; opacity: .7; }
.dsh-workflow-canvas { position: absolute; inset: 0; overflow: hidden; z-index: 1; outline: none; }
.dsh-workflow-canvas[data-hidden="true"] { visibility: hidden; pointer-events: none; }
.dsh-workflow-canvas[data-hidden="true"] * { animation-play-state: paused !important; }
.dsh-workflow-viewport {
  position: absolute; inset: 0; overflow: hidden; cursor: grab;
  touch-action: none; user-select: none; -webkit-user-select: none;
}
.dsh-workflow-viewport[data-panning="true"] { cursor: grabbing; }
.dsh-workflow-canvas[data-dragging="node"] .dsh-workflow-viewport { cursor: grabbing; }
.dsh-workflow-world { position: absolute; left: 0; top: 0; width: 0; height: 0; transform-origin: 0 0; will-change: transform; }
.dsh-workflow-edges { position: absolute; overflow: visible; pointer-events: none; }
.dsh-workflow-edge { fill: none; stroke-width: 2.4; stroke-linecap: round; opacity: .88; }
.dsh-workflow-edge[data-tone="idle"] { stroke: color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent); stroke-dasharray: 7 8; opacity: .7; }
.dsh-workflow-edge[data-tone="brand"] { stroke: var(--dsw-alias-brand-primary); }
.dsh-workflow-edge[data-tone="warn"] { stroke: var(--dsw-alias-state-warn-primary); stroke-dasharray: 9 6; }
.dsh-workflow-edge[data-tone="success"] { stroke: var(--dsw-alias-state-success-primary); }
.dsh-workflow-edge[data-tone="danger"] { stroke: var(--dsw-alias-state-error-primary); }
.dsh-workflow-edge-arrow[data-tone="idle"] { fill: color-mix(in srgb, var(--dsw-alias-label-primary) 38%, transparent); opacity: .72; }
.dsh-workflow-edge-arrow[data-tone="brand"] { fill: var(--dsw-alias-brand-primary); }
.dsh-workflow-edge-arrow[data-tone="warn"] { fill: var(--dsw-alias-state-warn-primary); }
.dsh-workflow-edge-arrow[data-tone="success"] { fill: var(--dsw-alias-state-success-primary); }
.dsh-workflow-edge-arrow[data-tone="danger"] { fill: var(--dsw-alias-state-error-primary); }
.dsh-workflow-canvas-node { position: absolute; left: 0; top: 0; will-change: transform; }
.dsh-workflow-node-anchor { position: absolute; left: 0; top: 0; z-index: 2; }
.dsh-workflow-canvas-node { z-index: 3; }
.dsh-workflow-canvas-node[data-dragging="true"] { z-index: 6; }
/* —— 工作流锚点节点（主题 token 玻璃卡） —— */
.dsh-workflow-anchor {
  position: relative; width: 276px; min-height: 268px; overflow: hidden;
  display: flex; flex-direction: column; gap: 9px;
  padding: 17px 18px 15px; border-radius: 22px;
  color: var(--dsw-alias-label-primary);
  background:
    radial-gradient(240px 150px at 100% 0%, color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent), transparent 72%),
    linear-gradient(155deg, color-mix(in srgb, var(--dsw-alias-bg-layer-2) 92%, var(--dsw-alias-brand-primary) 8%), var(--dsw-alias-bg-layer-1));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, var(--dsw-alias-border-l1));
  box-shadow: 0 22px 44px -24px color-mix(in srgb, var(--dsw-alias-label-primary) 65%, transparent), 0 2px 0 color-mix(in srgb, var(--dsw-alias-bg-base) 40%, transparent) inset;
  cursor: pointer; user-select: none; -webkit-user-select: none; touch-action: none;
  transition: transform .16s ease, box-shadow .2s ease, border-color .2s ease;
  appearance: none; font: inherit; text-align: left;
}
.dsh-workflow-anchor:hover { transform: translateY(-2px); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 58%, var(--dsw-alias-border-l1)); box-shadow: 0 28px 52px -26px color-mix(in srgb, var(--dsw-alias-label-primary) 70%, transparent); }
.dsh-workflow-anchor:active { transform: translateY(0); }
.dsh-workflow-anchor:focus-visible { outline: 3px solid var(--dsw-alias-brand-primary); outline-offset: 3px; }
.dsh-workflow-anchor-motif { position: absolute; right: -6px; top: -8px; width: 132px; height: 112px; color: var(--dsw-alias-brand-primary); opacity: .28; pointer-events: none; }
.dsh-workflow-anchor-eyebrow { display: flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; }
.dsh-workflow-anchor-eyebrow-icon { display: inline-flex; width: 23px; height: 23px; align-items: center; justify-content: center; border-radius: 8px; color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); }
.dsh-workflow-anchor-title { position: relative; margin: 0; font-size: 20px; line-height: 1.28; font-weight: 700; letter-spacing: -.015em; overflow-wrap: anywhere; }
.dsh-workflow-anchor-sub { position: relative; color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }
.dsh-workflow-anchor-badges { display: flex; flex-wrap: wrap; gap: 5px; }
.dsh-workflow-anchor-desc { position: relative; margin: 1px 0 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dsh-workflow-anchor-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin-top: 2px; }
.dsh-workflow-anchor-stat { display: flex; flex-direction: column; gap: 1px; padding: 7px 9px; border-radius: 11px; background: color-mix(in srgb, var(--dsw-alias-bg-base) 42%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 75%, transparent); }
.dsh-workflow-anchor-stat strong { font-size: 13px; font-weight: 650; line-height: 1.25; }
.dsh-workflow-anchor-stat span { color: var(--dsw-alias-label-secondary); font-size: 10.5px; line-height: 1.3; }
.dsh-workflow-anchor-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 1px; padding-top: 9px; border-top: 1px dashed color-mix(in srgb, var(--dsw-alias-border-l2) 70%, transparent); color: var(--dsw-alias-brand-primary); font-size: 11.5px; font-weight: 600; }
.dsh-workflow-anchor-foot span:last-child { transition: transform .16s ease; }
.dsh-workflow-anchor:hover .dsh-workflow-anchor-foot span:last-child { transform: translateX(3px); }
/* —— SessionPod：猫工位节点卡（固定奶白 mini office，保证深色画布上的对比） —— */
.dsh-workflow-pod {
  position: relative; width: 286px; overflow: hidden;
  display: flex; flex-direction: column;
  border-radius: 22px;
  background: linear-gradient(180deg, #fffdf8 0%, #fbf4e8 100%);
  border: 2px solid #efe2cf;
  box-shadow: 0 22px 46px -24px rgba(13, 19, 34, .62), 0 6px 16px -12px rgba(13, 19, 34, .35), 0 1px 0 rgba(255, 255, 255, .9) inset;
  color: #2b2733;
  cursor: grab; user-select: none; -webkit-user-select: none; touch-action: none;
  transition: transform .16s ease, box-shadow .2s ease, border-color .2s ease;
  appearance: none; font: inherit; text-align: left;
}
.dsh-workflow-pod:hover { transform: translateY(-2px); box-shadow: 0 30px 54px -26px rgba(13, 19, 34, .68), 0 8px 18px -12px rgba(13, 19, 34, .38); }
.dsh-workflow-pod:focus-visible { outline: 3px solid var(--dsw-alias-brand-primary); outline-offset: 4px; }
.dsh-workflow-pod[data-tone="brand"] { border-color: #c9d8f5; }
.dsh-workflow-pod[data-tone="success"] { border-color: #b7e4ce; }
.dsh-workflow-pod[data-tone="warn"] { border-color: #f2d29e; }
.dsh-workflow-pod[data-tone="danger"] { border-color: #f1b5b0; box-shadow: 0 22px 46px -24px rgba(13, 19, 34, .62), 0 0 0 4px rgba(239, 68, 68, .16), 0 6px 16px -12px rgba(13, 19, 34, .35); }
.dsh-workflow-pod[data-pose="approval"] { box-shadow: 0 22px 46px -24px rgba(13, 19, 34, .62), 0 0 0 4px rgba(245, 158, 11, .18), 0 6px 16px -12px rgba(13, 19, 34, .35); }
.dsh-workflow-pod[data-dragging="true"] { cursor: grabbing; transition: none; transform: translateY(-3px) rotate(-.5deg) scale(1.012); box-shadow: 0 34px 60px -24px rgba(9, 14, 28, .72), 0 0 0 4px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent); }
.dsh-workflow-pod-scene { position: relative; height: 212px; flex: 0 0 auto; overflow: hidden; background: linear-gradient(180deg, #fff7ea 0%, #f3e4ce 100%); }
.dsh-workflow-pod-scene::after { content: ''; position: absolute; inset: 0; pointer-events: none; box-shadow: inset 0 -18px 22px -20px rgba(120, 90, 52, .25), inset 0 1px 0 rgba(255, 255, 255, .75); }
.dsh-workflow-pod-scene svg { display: block; width: 100%; height: 100%; }
.dsh-workflow-pod-flag {
  position: absolute; top: 10px; left: 10px; z-index: 3;
  display: inline-flex; align-items: center; gap: 5px;
  max-width: calc(100% - 86px);
  padding: 3px 8px; border-radius: 999px;
  font-size: 10px; font-weight: 700; line-height: 1.45; letter-spacing: .01em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  border: 1px solid; backdrop-filter: blur(6px);
}
.dsh-workflow-pod-flag[data-tone="warn"] { color: #9a4a05; background: rgba(255, 246, 230, .94); border-color: #f3c88e; }
.dsh-workflow-pod-flag[data-tone="danger"] { color: #a51d1d; background: rgba(255, 241, 240, .95); border-color: #f0aaa5; }
.dsh-workflow-pod-flag-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: 0 0 auto; }
.dsh-workflow-pod-current {
  position: absolute; top: 10px; right: 10px; z-index: 3;
  display: inline-flex; align-items: center; gap: 4px;
  padding: 3px 8px; border-radius: 999px;
  font-size: 10px; font-weight: 700; line-height: 1.45;
  color: #334155; background: rgba(255, 253, 248, .9); border: 1px solid #e5d9c5;
  backdrop-filter: blur(6px);
}
.dsh-workflow-pod-current::before { content: ''; width: 5px; height: 5px; border-radius: 50%; background: #3b82f6; box-shadow: 0 0 0 3px rgba(59, 130, 246, .16); }
.dsh-workflow-pod-plate { display: flex; flex-direction: column; gap: 5px; padding: 10px 14px 12px; border-top: 1px solid #efe3d1; background: linear-gradient(180deg, rgba(255, 255, 255, .6), rgba(255, 250, 242, .92)); }
.dsh-workflow-plate-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-workflow-plate-index { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; min-width: 27px; height: 22px; padding: 0 5px; border-radius: 7px; font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 10.5px; font-weight: 700; color: #6b6252; background: #f3eadb; border: 1px solid #e8dcc8; }
.dsh-workflow-plate-name { flex: 1 1 auto; min-width: 0; font-size: 14px; font-weight: 700; line-height: 1.3; letter-spacing: -.01em; color: #2b2733; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-workflow-pod-badge {
  flex: 0 0 auto; display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; line-height: 1.5;
  white-space: nowrap; border: 1px solid transparent;
}
.dsh-workflow-pod-badge[data-tone="success"] { color: #087a57; background: #e2f7ee; border-color: #b5e7d2; }
.dsh-workflow-pod-badge[data-tone="brand"] { color: #1d4ed8; background: #e8efff; border-color: #c4d6fb; }
.dsh-workflow-pod-badge[data-tone="warn"] { color: #9a4a05; background: #fff1db; border-color: #f3ce9c; }
.dsh-workflow-pod-badge[data-tone="danger"] { color: #b3261e; background: #ffe7e5; border-color: #f2b6b1; }
.dsh-workflow-pod-badge[data-tone="idle"] { color: #5f6375; background: #eef0f4; border-color: #dde1e8; }
.dsh-workflow-plate-session { display: flex; align-items: center; gap: 5px; min-width: 0; height: 18px; color: #4c4659; font-size: 11.5px; }
.dsh-workflow-plate-session-icon { display: inline-flex; color: #8a7f6f; flex: 0 0 auto; }
.dsh-workflow-plate-session-label { flex: 0 0 auto; color: #8b8172; font-size: 10px; }
.dsh-workflow-plate-session-title { flex: 1 1 auto; min-width: 0; font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 10.5px; font-weight: 600; color: #474157; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsh-workflow-plate-tags { display: flex; align-items: center; gap: 5px; height: 21px; min-width: 0; overflow: hidden; }
.dsh-workflow-plate-tag {
  flex: 0 1 auto; display: inline-flex; align-items: center; gap: 4px; min-width: 0;
  padding: 2px 6px; border-radius: 6px;
  font-size: 10px; font-weight: 600; line-height: 1.55; color: #655b4d;
  background: #f4ecdf; border: 1px solid #eadfcd;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dsh-workflow-plate-tag[data-kind="gate"] { color: #2f5b8f; background: #eaf2fc; border-color: #d4e3f5; }
.dsh-workflow-plate-tag[data-kind="gate-passed"] { color: #087a57; background: #e4f7ef; border-color: #c1e8d6; }
.dsh-workflow-plate-tag[data-kind="gate-failed"] { color: #b3261e; background: #ffe9e7; border-color: #f2c0bc; }
.dsh-workflow-plate-tag[data-kind="role"] { color: #6f4ca8; background: #f1eafb; border-color: #e2d5f5; }
.dsh-workflow-plate-foot { display: flex; align-items: center; gap: 5px; min-width: 0; height: 16px; color: #8b8172; font-size: 10px; }
.dsh-workflow-plate-foot-icon { display: inline-flex; color: #a29581; flex: 0 0 auto; }
.dsh-workflow-plate-foot-mono { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; color: #655c70; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-workflow-plate-foot span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* —— 缩放工具条 / 操作提示 / 运行控制条 —— */
.dsh-workflow-canvas-tools {
  position: absolute; top: 14px; right: 16px; z-index: 12;
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 7px; border-radius: 16px;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 86%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: 0 16px 36px -22px color-mix(in srgb, var(--dsw-alias-label-primary) 58%, transparent);
  backdrop-filter: blur(16px) saturate(1.1);
}
.dsh-workflow-tool-btn {
  appearance: none; width: 34px; height: 34px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: 10px;
  background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer;
  transition: background-color .14s ease, color .14s ease, border-color .14s ease;
}
.dsh-workflow-tool-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l1); }
.dsh-workflow-tool-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-workflow-tool-btn:disabled { opacity: .42; cursor: not-allowed; }
.dsh-workflow-zoom-label { min-width: 40px; padding: 2px 0; text-align: center; color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 10.5px; font-weight: 650; line-height: 1.4; user-select: none; }
.dsh-workflow-tool-divider { width: 20px; height: 1px; background: var(--dsw-alias-border-l1); margin: 1px 0; }
.dsh-workflow-canvas-hint {
  position: absolute; left: 50%; bottom: 15px; transform: translateX(-50%); z-index: 10;
  display: inline-flex; align-items: center; gap: 7px;
  max-width: calc(100% - 32px); padding: 6px 12px; border-radius: 999px;
  color: var(--dsw-alias-label-secondary); font-size: 10.5px; line-height: 1.5;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 68%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 78%, transparent);
  backdrop-filter: blur(10px); pointer-events: none; white-space: nowrap;
}
.dsh-workflow-canvas-hint-dot { width: 3px; height: 3px; border-radius: 50%; background: var(--dsw-alias-label-secondary); opacity: .55; flex: 0 0 auto; }
.dsh-workflow-rundock {
  position: absolute; left: 16px; bottom: 15px; z-index: 14;
  display: inline-flex; align-items: center; gap: 9px;
  max-width: calc(100% - 32px);
  padding: 8px 10px 8px 12px; border-radius: 16px;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 88%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: 0 18px 40px -22px color-mix(in srgb, var(--dsw-alias-label-primary) 60%, transparent);
  backdrop-filter: blur(16px) saturate(1.1);
  color: var(--dsw-alias-label-primary);
}
.dsh-workflow-rundock-tone {
  width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto;
  background: var(--dsw-alias-state-idle-primary);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-idle-primary) 16%, transparent);
}
.dsh-workflow-rundock-tone[data-tone="brand"] { background: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent); }
.dsh-workflow-rundock-tone[data-tone="success"] { background: var(--dsw-alias-state-success-primary); box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); }
.dsh-workflow-rundock-tone[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary); box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent); }
.dsh-workflow-rundock-tone[data-tone="danger"] { background: var(--dsw-alias-state-error-primary); box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent); }
.dsh-workflow-rundock-meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dsh-workflow-rundock-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dsh-workflow-rundock-id { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 11px; font-weight: 650; color: var(--dsw-alias-label-primary); white-space: nowrap; }
.dsh-workflow-rundock-rev { color: var(--dsw-alias-label-secondary); font-size: 10.5px; white-space: nowrap; }
.dsh-workflow-rundock-loading { color: var(--dsw-alias-label-secondary); font-size: 10px; white-space: nowrap; }
.dsh-workflow-rundock-actions { display: inline-flex; align-items: center; gap: 5px; margin-left: 4px; }
.dsh-workflow-rundock-actions .dsh-workflow-btn { height: 28px; padding: 0 8px; font-size: 11px; border-radius: 9px; }
.dsh-workflow-runerror {
  position: absolute; left: 50%; transform: translateX(-50%); z-index: 30;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  width: min(620px, calc(100% - 32px)); padding: 10px 12px; border-radius: 13px;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 94%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l1));
  box-shadow: 0 18px 42px -24px color-mix(in srgb, var(--dsw-alias-label-primary) 62%, transparent);
  backdrop-filter: blur(14px); color: var(--dsw-alias-label-primary);
}
.dsh-workflow-runerror-text { flex: 1 1 auto; min-width: 0; font-size: 12px; overflow-wrap: anywhere; color: var(--dsw-alias-state-error-primary); }
.dsh-workflow-runerror .dsh-workflow-btn { height: 28px; padding: 0 9px; font-size: 11.5px; }
/* —— 加载 / 空态 / 错误 / 无效定义 浮层卡片 —— */
.dsh-workflow-canvas-overlay { position: absolute; inset: 0; z-index: 18; display: flex; align-items: center; justify-content: center; padding: 26px; pointer-events: none; }
.dsh-workflow-statecard {
  pointer-events: auto; width: min(520px, 100%); max-height: 100%; overflow: auto;
  padding: 26px 26px 22px; border-radius: 24px; text-align: center;
  background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 92%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: 0 28px 70px -34px color-mix(in srgb, var(--dsw-alias-label-primary) 65%, transparent), 0 1px 0 color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent) inset;
  backdrop-filter: blur(18px) saturate(1.08);
  color: var(--dsw-alias-label-primary);
}
.dsh-workflow-statecard[data-kind="invalid"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, var(--dsw-alias-border-l1)); text-align: left; }
.dsh-workflow-statecard-art { width: 178px; margin: 0 auto 8px; border-radius: 18px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); background: #fff7ea; box-shadow: 0 16px 30px -20px rgba(13, 19, 34, .55); }
.dsh-workflow-statecard-art .dsh-workflow-cat-scene-svg { display: block; width: 100%; height: auto; }
.dsh-workflow-statecard-icon { width: 46px; height: 46px; margin: 0 auto 12px; display: flex; align-items: center; justify-content: center; border-radius: 15px; color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, var(--dsw-alias-border-l1)); }
.dsh-workflow-statecard[data-kind="invalid"] .dsh-workflow-statecard-icon,
.dsh-workflow-statecard[data-kind="error"] .dsh-workflow-statecard-icon { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, var(--dsw-alias-border-l1)); }
.dsh-workflow-statecard-title { margin: 0; font-size: 20px; line-height: 1.3; font-weight: 700; letter-spacing: -.015em; overflow-wrap: anywhere; }
.dsh-workflow-statecard-text { margin: 8px auto 0; max-width: 420px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.65; overflow-wrap: anywhere; }
.dsh-workflow-statecard[data-kind="invalid"] .dsh-workflow-statecard-title { text-align: left; }
.dsh-workflow-statecard[data-kind="invalid"] .dsh-workflow-statecard-text { margin-left: 0; text-align: left; }
.dsh-workflow-statecard-errors { margin: 13px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; text-align: left; }
.dsh-workflow-statecard-errors li { padding: 8px 10px; border-radius: 9px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-base)); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 24%, var(--dsw-alias-border-l1)); font-size: 11.5px; overflow-wrap: anywhere; }
.dsh-workflow-statecard-errors .dsh-workflow-mono { color: var(--dsw-alias-state-error-primary); font-size: 10.5px; }
.dsh-workflow-statecard-actions { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.dsh-workflow-statecard-actions .dsh-workflow-btn { height: 34px; padding: 0 13px; }
.dsh-workflow-statecard-spinner { width: 20px; height: 20px; border-radius: 50%; border: 2.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent); border-top-color: var(--dsw-alias-brand-primary); animation: dsh-workflow-spin .9s linear infinite; }
@keyframes dsh-workflow-spin { to { transform: rotate(360deg); } }
/* —— 详情页（覆盖画布，保留面包屑/返回与滚动） —— */
.dsh-workflow-detail {
  position: absolute; inset: 0; z-index: 20; overflow: hidden;
  display: flex; flex-direction: column;
  background:
    radial-gradient(900px 420px at 8% -10%, color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent), transparent 62%),
    var(--dsw-alias-bg-base);
}
.dsh-workflow-detail-head {
  flex: 0 0 auto; display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap;
  gap: 10px 18px; padding: 13px 22px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 88%, transparent);
  backdrop-filter: blur(12px);
}
.dsh-workflow-detail-headmain { display: flex; align-items: flex-start; gap: 12px; min-width: 0; flex: 1 1 420px; }
.dsh-workflow-detail-back { flex: 0 0 auto; height: 32px; padding: 0 10px; margin-top: 1px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 80%, transparent); }
.dsh-workflow-detail-titles { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dsh-workflow-detail-eyebrow { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 8px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; font-weight: 650; letter-spacing: .055em; text-transform: uppercase; }
.dsh-workflow-detail-titleline { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 9px; }
.dsh-workflow-detail-title { margin: 0; font-size: 21px; line-height: 1.25; font-weight: 700; letter-spacing: -.02em; overflow-wrap: anywhere; }
.dsh-workflow-detail-session { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 7px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; min-width: 0; }
.dsh-workflow-detail-session-title { color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }
.dsh-workflow-detail-role { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent); color: var(--dsw-alias-brand-primary); font-size: 10.5px; font-weight: 600; }
.dsh-workflow-detail-right { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 7px; margin-left: auto; padding-top: 2px; }
.dsh-workflow-detail-runchip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px 4px 9px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 80%, transparent); border: 1px solid var(--dsw-alias-border-l1); }
.dsh-workflow-detail-runchip-id { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 10.5px; font-weight: 650; color: var(--dsw-alias-label-primary); }
.dsh-workflow-detail-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 18px 22px 42px; }
.dsh-workflow-detail-body { display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 1120px; margin: 0 auto; }
.dsh-workflow-detail-body > .dsh-workflow-stack { width: 100%; }
.dsh-workflow-detail-back .dsh-workflow-btn { height: 32px; }
/* —— 阶段详情摘要卡与只读参数视图 —— */
.dsh-workflow-stagesummary { overflow: hidden; }
.dsh-workflow-stagesummary-head { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.dsh-workflow-stagesummary-art { flex: 0 0 auto; width: 170px; border-radius: 15px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); background: #fff7ea; box-shadow: 0 14px 28px -20px rgba(13, 19, 34, .55); }
.dsh-workflow-stagesummary-art svg { display: block; width: 100%; height: auto; }
.dsh-workflow-stagesummary-info { flex: 1 1 320px; min-width: 0; }
.dsh-workflow-stagesummary-kicker { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-bottom: 4px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase; }
.dsh-workflow-stagesummary-title { margin: 0; font-size: 19px; line-height: 1.3; font-weight: 650; letter-spacing: -.015em; overflow-wrap: anywhere; }
.dsh-workflow-stagesummary-session { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 7px; margin-top: 5px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
.dsh-workflow-stagesummary-session strong { color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }
.dsh-workflow-stagesummary-badges { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
.dsh-workflow-stagesummary-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 9px 16px; margin-top: 14px; padding-top: 13px; border-top: 1px dashed var(--dsw-alias-border-l1); }
.dsh-workflow-params-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 18px; }
.dsh-workflow-params-item { min-width: 0; }
.dsh-workflow-params-value { overflow-wrap: anywhere; font-size: 12.5px; line-height: 1.55; }
.dsh-workflow-params-prompt { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-workflow-params-callout { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)); }
.dsh-workflow-params-callout[data-tone="warn"] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.dsh-workflow-params-callout[data-tone="danger"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 34%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.dsh-workflow-params-callout-icon { flex: 0 0 auto; width: 38px; height: 38px; display: flex; align-items: center; justify-content: center; border-radius: 12px; color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-border-l1)); }
.dsh-workflow-params-callout[data-tone="warn"] .dsh-workflow-params-callout-icon { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, var(--dsw-alias-border-l1)); }
.dsh-workflow-params-callout[data-tone="danger"] .dsh-workflow-params-callout-icon { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 11%, transparent); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, var(--dsw-alias-border-l1)); }
.dsh-workflow-params-callout-body { flex: 1 1 280px; min-width: 0; }
.dsh-workflow-params-callout-title { font-size: 14px; font-weight: 650; line-height: 1.4; }
.dsh-workflow-params-callout-text { margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.dsh-workflow-params-callout-actions { flex: 0 0 auto; display: flex; align-items: center; flex-wrap: wrap; gap: 7px; align-self: center; }
.dsh-workflow-params-section-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
.dsh-workflow-params-section-sub { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.5; }
.dsh-workflow-input-list { display: flex; flex-direction: column; gap: 8px; }
.dsh-workflow-input-row { display: grid; grid-template-columns: minmax(140px, 1.1fr) minmax(0, 1fr); gap: 6px 16px; padding: 10px 11px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); min-width: 0; }
.dsh-workflow-input-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 7px; min-width: 0; }
.dsh-workflow-input-row-label { font-weight: 650; font-size: 12.5px; overflow-wrap: anywhere; }
.dsh-workflow-input-row-key { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 10.5px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-workflow-input-row-body { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 11.5px; }
.dsh-workflow-input-row-line { display: flex; flex-wrap: wrap; gap: 3px 8px; align-items: baseline; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-workflow-input-row-line strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.dsh-workflow-input-value { margin: 0; padding: 6px 8px; border-radius: 7px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: 11px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 150px; overflow: auto; }
/* —— 猫工位 SVG 动效（prefers-reduced-motion 下统一关闭） —— */
.dsh-workflow-cat-tail { transform-box: view-box; transform-origin: 146px 198px; animation: dsh-workflow-cat-tail 3.8s ease-in-out infinite; }
@keyframes dsh-workflow-cat-tail { 0%, 100% { transform: rotate(0deg); } 50% { transform: rotate(-7deg); } }
.dsh-workflow-cat-tail--happy { animation-duration: 1.8s; }
.dsh-workflow-cat-paw-a { animation: dsh-workflow-cat-type-a .62s ease-in-out infinite; }
.dsh-workflow-cat-paw-b { animation: dsh-workflow-cat-type-b .62s ease-in-out infinite; }
@keyframes dsh-workflow-cat-type-a { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2.6px); } }
@keyframes dsh-workflow-cat-type-b { 0%, 100% { transform: translateY(-2.4px); } 50% { transform: translateY(0); } }
.dsh-workflow-cat-zzz { animation: dsh-workflow-cat-zzz 2.8s ease-in-out infinite; }
.dsh-workflow-cat-zzz--2 { animation-delay: .45s; }
.dsh-workflow-cat-zzz--3 { animation-delay: .9s; }
@keyframes dsh-workflow-cat-zzz { 0%, 100% { transform: translateY(0); opacity: .25; } 45% { opacity: .95; } 70% { transform: translateY(-5px); opacity: 0; } }
.dsh-workflow-cat-pulse-ring { transform-box: fill-box; transform-origin: center; animation: dsh-workflow-cat-pulse-ring 2.1s ease-out infinite; }
@keyframes dsh-workflow-cat-pulse-ring { 0% { transform: scale(.72); opacity: .7; } 100% { transform: scale(1.3); opacity: 0; } }
.dsh-workflow-cat-pulse-soft { animation: dsh-workflow-cat-pulse-soft 2.4s ease-in-out infinite; }
@keyframes dsh-workflow-cat-pulse-soft { 0%, 100% { opacity: .55; } 50% { opacity: 1; } }
.dsh-workflow-cat-scan { animation: dsh-workflow-cat-scan 2.3s linear infinite; }
@keyframes dsh-workflow-cat-scan { 0% { transform: translateY(0); opacity: .15; } 12% { opacity: .8; } 88% { opacity: .8; } 100% { transform: translateY(74px); opacity: .15; } }
.dsh-workflow-cat-progress { transform-box: fill-box; transform-origin: left center; animation: dsh-workflow-cat-progress 1.8s ease-in-out infinite alternate; }
@keyframes dsh-workflow-cat-progress { from { transform: scaleX(.25); } to { transform: scaleX(.95); } }
.dsh-workflow-cat-spark { transform-box: fill-box; transform-origin: center; animation: dsh-workflow-cat-spark 1.9s ease-in-out infinite; }
.dsh-workflow-cat-spark--2 { animation-delay: .4s; }
.dsh-workflow-cat-spark--3 { animation-delay: .85s; }
.dsh-workflow-cat-spark--4 { animation-delay: 1.25s; }
@keyframes dsh-workflow-cat-spark { 0%, 100% { transform: scale(.7) rotate(0deg); opacity: .35; } 50% { transform: scale(1.12) rotate(18deg); opacity: 1; } }
.dsh-workflow-cat-steam { animation: dsh-workflow-cat-steam 2.8s ease-out infinite; }
.dsh-workflow-cat-steam--2 { animation-delay: .9s; }
@keyframes dsh-workflow-cat-steam { 0% { transform: translateY(0); opacity: 0; } 25% { opacity: .75; } 100% { transform: translateY(-9px); opacity: 0; } }
.dsh-workflow-cat-retry { transform-box: view-box; transform-origin: 297px 141px; animation: dsh-workflow-cat-spin 3.4s linear infinite; }
.dsh-workflow-cat-retry--bubble { transform-origin: 226px 70px; }
@keyframes dsh-workflow-cat-spin { to { transform: rotate(360deg); } }
.dsh-workflow-cat-alert { animation: dsh-workflow-cat-alert 1.5s ease-in-out infinite; }
@keyframes dsh-workflow-cat-alert { 0%, 100% { transform: translate(0, 0); } 35% { transform: translate(-1.4px, .6px); } 70% { transform: translate(1.3px, -.5px); } }
.dsh-workflow-cat-flicker { animation: dsh-workflow-cat-flicker 1.6s steps(2, end) infinite; }
@keyframes dsh-workflow-cat-flicker { 0%, 100% { opacity: 1; } 50% { opacity: .72; } }
.dsh-workflow-cat-cursor { animation: dsh-workflow-cat-cursor 1.1s steps(2, end) infinite; }
@keyframes dsh-workflow-cat-cursor { 0%, 49% { opacity: 1; } 50%, 100% { opacity: .12; } }
.dsh-workflow-cat-bob { animation: dsh-workflow-cat-bob 2.6s ease-in-out infinite; }
@keyframes dsh-workflow-cat-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2.4px); } }
/* —— 详情页/窄屏响应式：不改变根节点固定高度，不产生整页滚动条 —— */
@media (max-width: 980px) {
  .dsh-workflow-topbar { padding: 9px 12px; gap: 8px 10px; }
  .dsh-workflow-topbar .dsh-workflow-subtitle { display: none; }
  .dsh-workflow-topbar-fields { flex: 1 1 100%; order: 3; }
  .dsh-workflow-topbar-actions { margin-left: auto; }
  .dsh-workflow-canvas-tools { top: 10px; right: 10px; padding: 5px; }
  .dsh-workflow-tool-btn { width: 32px; height: 32px; }
  .dsh-workflow-canvas-hint { display: none; }
  .dsh-workflow-rundock { left: 10px; bottom: 10px; max-width: calc(100% - 20px); flex-wrap: wrap; row-gap: 6px; }
  .dsh-workflow-detail-head { padding: 11px 14px 10px; }
  .dsh-workflow-detail-scroll { padding: 14px 14px 34px; }
  .dsh-workflow-detail-back { height: 30px; padding: 0 8px; }
  .dsh-workflow-detail-title { font-size: 18px; }
  .dsh-workflow-input-row { grid-template-columns: 1fr; }
  .dsh-workflow-statecard { padding: 20px 18px 18px; border-radius: 20px; }
  .dsh-workflow-split { grid-template-columns: 1fr; }
}
@media (max-width: 560px) {
  .dsh-workflow-topbar .dsh-workflow-brand { max-width: 100%; }
  .dsh-workflow-topbar-actions { width: 100%; justify-content: flex-start; margin-left: 0; }
  .dsh-workflow-canvas-overlay { padding: 14px; }
  .dsh-workflow-canvas-hint { display: none; }
  .dsh-workflow-stagesummary-art { width: 132px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-workflow-root * {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
  .dsh-workflow-cat-scan { display: none; }
}
`;

    // -------------------------------------------------------------------------
    // 通用展示组件
    // -------------------------------------------------------------------------
    /**
     * 顶部通知条：notice 为 null 时返回 null。
     * - error 用 role='alert'（读屏立即播报），success 用 role='status'（礼貌播报）；
     * - 文案支持自动换行（overflowWrap: anywhere），右侧为“关闭提示”按钮；
     * - 组件自身不设定时器：成功通知 5 秒自动关闭由 Workbench 的 notice effect 统一管理，
     *   错误通知保持到用户手动关闭或被新通知替换（详见 Workbench 通知策略注释）。
     */
    function Notice(props: NoticeProps): ReactElement | null {
      const notice = props.notice;
      if (!notice) return null;
      const t = props.t;
      return h('div', { className: 'dsh-workflow-notice', 'data-kind': notice.kind, role: notice.kind === 'error' ? 'alert' : 'status' },
        h('span', { style: { flex: '1 1 auto', overflowWrap: 'anywhere' } }, notice.text),
        h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--ghost dsh-workflow-btn--small', onClick: props.onDismiss }, t('dismiss')));
    }

    /** 门禁类型展示名：artifact→“产物”、command→“命令”、manual→“人工审批”。 */
    function gateTypeLabel(t: Translate, gate: WorkflowGateDefinition): string {
      if (gate.type === 'artifact') return t('artifact');
      if (gate.type === 'command') return t('command');
      return t('manual');
    }

    /** 门禁主描述：产物门禁展示 path，命令门禁展示 command，人工门禁展示 label。 */
    function gateDescription(t: Translate, gate: WorkflowGateDefinition): string {
      if (gate.type === 'artifact') return gate.path;
      if (gate.type === 'command') return gate.command;
      return gate.label;
    }

    /**
     * 门禁附加说明行：产物门禁提示是否带 JSON Schema 校验；命令门禁显示 cwd 与 timeoutMs；
     * 人工门禁只显示“人工审批”。定义审阅与运行门禁卡共用，保证信任前看到的信息一致。
     */
    function gateDetailLine(t: Translate, gate: WorkflowGateDefinition): string {
      if (gate.type === 'artifact') return gate.jsonSchema ? t('jsonSchema') : t('artifact');
      if (gate.type === 'command') return `${t('cwd')}: ${gate.cwd} · ${t('timeout')}: ${gate.timeoutMs} ms`;
      return t('manual');
    }

    /**
     * 阶段流程/运行时间线（纯展示 + 可选选择回调，不发请求）。
     * 两种使用方式：
     * - 定义视图（DefinitionPanel）：只传 stages + definitionMode=true，无 onSelect；
     *   卡片渲染为 div，右上角显示“校验通过”徽标（占位，表示阶段已通过定义校验）；
     * - 运行视图（RunPanel）：传 stages + runStages + selectedStageId + onSelect；
     *   卡片渲染为 button，显示运行状态徽标与 attempts 次数，可点击切换查看阶段。
     * 每个阶段卡还会展示序号（两位补零）、名称、角色（如有）、gates 数量；
     * 阶段之间插入不可聚焦、aria-hidden 的箭头，仅作视觉流程提示。
     * 选中态通过 aria-pressed 表达（仅 button 模式），组容器 role=group 且有本地化 label。
     * 运行阶段若在 runStages 中找不到对应 id，则不显示状态徽标（不会崩溃）。
     */
    function StageFlow(props: StageFlowProps): ReactElement {
      const stages = props.stages || [];
      const runStages = props.runStages;
      const t = props.t;
      if (stages.length === 0) return h('div', { className: 'dsh-workflow-muted' }, t('emptyStages'));
      const nodes: ReactElement[] = [];
      stages.forEach((stageDef, index) => {
        // 运行模式下按阶段 id 取运行状态；定义模式下 runStage 为 null。
        const runStage = runStages ? runStages[stageDef.id] : null;
        const status = runStage ? runStage.status : null;
        const tone = status ? statusTone(status) : 'idle';
        // 仅当上层提供 onSelect 时才可点击（定义视图不传，渲染为静态 div）。
        const onSelect = typeof props.onSelect === 'function' ? props.onSelect : null;
        const clickable = onSelect !== null;
        const selected = props.selectedStageId === stageDef.id;
        const attributes: CommonElementAttributes = {
          key: stageDef.id,
          className: 'dsh-workflow-stage-card',
          'data-tone': tone,
        };
        if (onSelect) {
          attributes.type = 'button';
          attributes.onClick = () => onSelect(stageDef.id);
          attributes['aria-pressed'] = selected ? 'true' : 'false';
          attributes['aria-label'] = `${stageDef.name} — ${status ? statusLabel(t, status) : t('valid')}`;
        }
        nodes.push(h(clickable ? 'button' : 'div', attributes,
          // 卡片首行：两位序号 + 状态徽标；定义视图无运行状态时用“校验通过”占位。
          h('div', { className: 'dsh-workflow-stage-top' },
            h('span', { className: 'dsh-workflow-stage-index' }, String(index + 1).padStart(2, '0')),
            status ? h(Badge, { status, t }) : (props.definitionMode ? h(Badge, { tone: 'success', label: t('valid'), t }) : null)),
          h('div', { className: 'dsh-workflow-stage-name' }, stageDef.name),
          // 卡片元信息：角色、门禁数量；运行中显示已尝试次数，否则显示最大尝试次数。
          h('div', { className: 'dsh-workflow-stage-meta' },
            stageDef.role ? h('span', null, `${t('roles')}: ${stageDef.role}`) : null,
            h('span', null, `${t('gates')}: ${stageDef.gates.length}`),
            runStage ? h('span', null, `${t('attempts')}: ${runStage.attempts}`) : h('span', null, `${t('maxAttempts')}: ${stageDef.maxAttempts}`)),
        ));
        // 相邻阶段间插入视觉箭头；key 基于阶段 id，不影响可访问性（aria-hidden）。
        if (index < stages.length - 1) {
          nodes.push(h('span', { key: `${stageDef.id}-arrow`, className: 'dsh-workflow-flow-arrow', 'aria-hidden': 'true' }, '→'));
        }
      });
      return h('div', { className: 'dsh-workflow-flow', role: 'group', 'aria-label': props.label || t('stages') }, nodes);
    }

    /**
     * 门禁证据渲染器：根据 result.evidence 中存在的字段逐块展示，全部字段都可选。
     * 展示顺序与内容：
     * - error：评估层错误（`code: message`，缺省 'error'/''）显示为行内警告；
     * - path/bytes：产物路径与字节数（bytes 为 0 也会显示）；sha256：哈希；
     * - stageResult：Stage Result 的 status 与 summary（空摘要显示 —）；status 非 'success'
     *   时显示 partialNote 警告；openIssues 用分号拼接、artifacts 用逗号拼接；
     *   未直接展示 commits/requestedReview；
     * - command：命令、cwd（缺省 '.'）、exitCode（数值，0 也显示）、durationMs、
     *   timedOut 危险徽标、outputTruncated 警告徽标，以及非空 output 的代码块；
     * - schemaErrors：每行 `path: message` 的代码块；errors：仅在无 stageResult 时展示
     *   （每行 `code || path: message`），避免与 stageResult 重复；
     * - actor/feedback：人工决定者（'user' 本地化为“用户”，其它原样）与反馈文本。
     * 没有任何可展示字段时返回 null。本组件只读展示，不发送任何写操作；当前门禁的
     * 人工决定区在 RunPanel 中，而不是这里。
     */
    function GateEvidence(props: GateEvidenceProps): ReactElement | null {
      const { result, t } = props;
      const evidence = result && result.evidence;
      if (!evidence) return null;
      // bits 按固定顺序累积各块内容；全部为空则整体不渲染，避免出现空证据框。
      const bits: ReactElement[] = [];
      if (evidence.error) {
        bits.push(h('div', { key: 'error', className: 'dsh-workflow-inline-warning' },
          `${evidence.error.code || 'error'}: ${evidence.error.message || ''}`));
      }
      if (evidence.path) {
        bits.push(h('div', { key: 'path', className: 'dsh-workflow-kv' },
          h('span', null, h('strong', null, t('artifact') + ': '), h('span', { className: 'dsh-workflow-mono' }, evidence.path)),
          evidence.bytes !== undefined ? h('span', null, h('strong', null, `${t('bytes')}: `), String(evidence.bytes)) : null));
      }
      if (evidence.sha256) {
        bits.push(h('div', { key: 'sha', className: 'dsh-workflow-kv' }, h('span', null, h('strong', null, 'SHA-256: '), h('span', { className: 'dsh-workflow-mono' }, evidence.sha256))));
      }
      if (evidence.stageResult) {
        const stageResult = evidence.stageResult;
        bits.push(h('div', { key: 'result', className: 'dsh-workflow-gate-evidence' },
          // Stage Result 只是阶段自己的交接声明：非 success 一律给出“不等于成功证明”的警告。
          h('div', { className: 'dsh-workflow-kv' },
            h('span', null, h('strong', null, 'Stage Result: '), String(stageResult.status)),
            h('span', null, h('strong', null, `${t('summary')}: `), stageResult.summary || '—')),
          stageResult.status !== 'success' ? h('div', { className: 'dsh-workflow-inline-warning' },
            t('partialNote', { status: stageResult.status })) : null,
          stageResult.openIssues && stageResult.openIssues.length > 0 ? h('div', { className: 'dsh-workflow-gate-sub' },
            `${t('openIssues')}: ${stageResult.openIssues.join('; ')}`) : null,
          stageResult.artifacts && stageResult.artifacts.length > 0 ? h('div', { className: 'dsh-workflow-gate-sub' },
            `${t('artifacts')}: ${stageResult.artifacts.join(', ')}`) : null));
      }
      if (evidence.command) {
        bits.push(h('div', { key: 'command', className: 'dsh-workflow-gate-evidence' },
          h('div', { className: 'dsh-workflow-kv' },
            h('span', null, h('strong', null, t('command') + ': '), h('span', { className: 'dsh-workflow-mono' }, evidence.command)),
            h('span', null, h('strong', null, t('cwd') + ': '), h('span', { className: 'dsh-workflow-mono' }, evidence.cwd || '.')),
            // exitCode 需排除 undefined 与 null（0 是有效退出码，必须显示）。
            evidence.exitCode !== undefined && evidence.exitCode !== null ? h('span', null, h('strong', null, `${t('exitCode')}: `), String(evidence.exitCode)) : null,
            evidence.durationMs !== undefined ? h('span', null, h('strong', null, `${t('duration')}: `), `${evidence.durationMs} ms`) : null,
            evidence.timedOut ? h(Badge, { tone: 'danger', label: t('timedOut'), t }) : null,
            evidence.outputTruncated ? h(Badge, { tone: 'warn', label: t('outputTruncated'), t }) : null),
          evidence.output ? h('pre', { className: 'dsh-workflow-code-block' }, evidence.output) : null));
      }
      if (evidence.schemaErrors && evidence.schemaErrors.length > 0) {
        bits.push(h('pre', { key: 'schema', className: 'dsh-workflow-code-block' }, evidence.schemaErrors.map((issue) => `${issue.path}: ${issue.message}`).join('\n')));
      }
      // 有 stageResult 时优先展示结构化的 Stage Result（其中可能已包含错误信息），
      // 不再重复输出原始 errors 列表。
      if (evidence.errors && evidence.errors.length > 0 && !evidence.stageResult) {
        bits.push(h('pre', { key: 'errors', className: 'dsh-workflow-code-block' }, evidence.errors.map((issue) => `${issue.code || issue.path}: ${issue.message}`).join('\n')));
      }
      if (evidence.actor || evidence.feedback) {
        bits.push(h('div', { key: 'manual', className: 'dsh-workflow-gate-evidence' },
          h('div', { className: 'dsh-workflow-kv' },
            evidence.actor ? h('span', null, h('strong', null, `${t('actor')}: `), evidence.actor === 'user' ? t('actorUser') : evidence.actor) : null,
            evidence.feedback ? h('span', null, h('strong', null, t('feedback') + ': '), evidence.feedback) : null)));
      }
      if (bits.length === 0) return null;
      return h('div', { className: 'dsh-workflow-gate-evidence' }, bits);
    }

    /**
     * 门禁卡片：把“门禁定义（做什么）”与“评估结果（做得怎样）”合并展示。
     * 状态映射（result 缺失视为尚未评估）：
     * - 无 result：pendingResult / idle；
     * - passed：ok / success；failed：notOk / danger；
     * - pending：gatePending / idle；stale：stale / warn；
     * - 其它状态字符串：原样展示 / idle。
     * 头部左侧是 `序号. 类型 · 描述`，右侧是状态徽标 + gateEvaluationId（title 提供完整值）；
     * 副标题为 gateDetailLine；若结果带 staleAt，则显示过期时间与 generation；
     * 最后按 result 渲染 GateEvidence（无 result 不渲染证据）。
     */
    function GateCard(props: GateCardProps): ReactElement {
      const { gate, gateIndex, result, t } = props;
      const status = result ? result.status : 'pending';
      const tone = result ? (status === 'passed' ? 'success' : status === 'failed' ? 'danger' : status === 'stale' ? 'warn' : 'idle') : 'idle';
      const badgeLabel = !result
        ? t('pendingResult')
        : status === 'passed'
          ? t('ok')
          : status === 'failed'
            ? t('notOk')
            : status === 'pending'
              ? t('gatePending')
              : status === 'stale'
                ? t('stale')
                : status;
      return h('div', { className: 'dsh-workflow-gate-card' },
        h('div', { className: 'dsh-workflow-gate-head' },
          h('div', { className: 'dsh-workflow-gate-title' },
            `${gateIndex + 1}. ${gateTypeLabel(t, gate)} · ${gateDescription(t, gate)}`),
          h('div', { className: 'dsh-workflow-actions' },
            h(Badge, { tone, label: badgeLabel, t }),
            result ? h('span', { className: 'dsh-workflow-mono dsh-workflow-muted', title: result.gateEvaluationId }, result.gateEvaluationId) : null)),
        h('div', { className: 'dsh-workflow-gate-sub' }, gateDetailLine(t, gate)),
        result && result.staleAt ? h('div', { className: 'dsh-workflow-gate-sub' }, `${t('staleAt')}: ${formatTime(result.staleAt, props.locale)} · ${t('generation')} ${result.generation || ''}`) : null,
        result ? h(GateEvidence, { result, t }) : null);
    }

    /**
     * 定义详情面板：审阅单个工作流定义并执行信任/撤销/启动。
     * 数据来源与回调：item 由 Workbench 按 selectedDefinitionId 从 definitions 列表选出；
     * 本组件不直接发 RPC——信任/撤销/启动分别通过 onTrust/onRevoke/onStart 上抛
     * （Workbench 中对应 trust/revokeTrust 与 setStartTarget）。
     * sections 渲染顺序：
     * 1. header：名称、id · fileName · version、校验与信任徽标；ok && trusted 时显示启动按钮；
     *    元信息区展示版本、定义哈希（definitionHash）、源文件哈希（sourceHash），可选 description。
     * 2. !ok：追加校验错误列表（code + path + message）；若 Host 仍返回了 definition，第 3 步的
     *    各区块仍会渲染（启动按钮因未信任/无哈希而禁用），否则只显示头部与错误。
     * 3. def 存在时依次追加：
     *    - 阶段流程（StageFlow，definitionMode 只读占位）；
     *    - 门禁命令：仅收集 type='command' 的 gate，按所属阶段展示 command/cwd/timeout；
     *    - 阶段详情：prompt、策略（timeout/maxAttempts/backoff/freshSessionOnRetry）、
     *      writeScope（未声明显示 —，否则 JSON 字符串）、声明门禁（计划门禁只读列表）；
     *    - 角色内容哈希：roleHashes 的键值，空对象显示 —；
     *    - 信任区：已信任显示撤销按钮；未信任显示审阅复选框 + 信任按钮（未勾选禁用）。
     *      同时展示 dangerNote（命令会在本机执行、写入范围非沙箱）与 riskNote（共享工作区风险）；
     *      底部按钮行包含启动按钮，以及 activeRun 存在时的忙碌提示（含短 runId）。
     * 禁用约束：
     * - 启动按钮 startDisabled = busy || !trusted || activeRun 存在；title 在有 activeRun 时为
     *   workspaceBusy；头部仅在 ok && trusted 时显示启动按钮，信任区底部在解析出 def 时总会
     *   渲染该按钮（未满足条件时处于禁用态）；
     * - 信任按钮 disabled = busy || !trustChecked；撤销按钮 disabled = busy；
     * - 复选框受控于 Workbench 的 trustChecked，切换定义或定义哈希变化时由 Workbench 重置。
     */
    function DefinitionPanel(props: DefinitionPanelProps): ReactElement {
      const { item, t, busy, trustChecked, setTrustChecked, onTrust, onRevoke, onStart, activeRun } = props;
      const def = item.definition;
      const errors = item.errors || [];
      // 收集所有命令门禁用于信任前审阅；产物/人工门禁只在阶段详情中展示。
      const commands: Array<{ stage: string; gate: CommandGateDefinition }> = [];
      if (def) {
        for (const stage of def.stages) {
          for (const gate of stage.gates) {
            if (gate.type === 'command') commands.push({ stage: stage.name, gate });
          }
        }
      }
      // 启动的完整禁用条件；同一 startButton 会在头部（ok && trusted）和信任区底部复用。
      const startDisabled = busy || !item.trusted || Boolean(activeRun);
      const startButton = h('button', {
        type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: startDisabled,
        title: activeRun ? t('workspaceBusy') : undefined,
        onClick: () => onStart(item),
      }, h(Glyph, { name: 'play' }), t('start'));
      const header = h('section', { className: 'dsh-workflow-card', key: 'header' },
        h('div', { className: 'dsh-workflow-card-head' },
          h('div', null,
            h('h1', { className: 'dsh-workflow-card-title' }, def ? def.name : item.id),
            h('div', { className: 'dsh-workflow-card-sub' },
              `${item.id} · ${item.fileName}${def ? ` · ${t('version')} ${def.version}` : ''}`)),
          h('div', { className: 'dsh-workflow-actions' },
            h(Badge, { tone: item.ok ? 'success' : 'danger', label: item.ok ? t('valid') : t('invalid'), t }),
            item.ok ? h(Badge, { tone: item.trusted ? 'success' : 'warn', label: item.trusted ? t('trusted') : t('untrusted'), t }) : null,
            item.ok && item.trusted ? startButton : null)),
        h('div', { className: 'dsh-workflow-meta-grid', style: { marginTop: '12px' } },
          h('div', null,
            h('div', { className: 'dsh-workflow-meta-label' }, t('version')),
            h('div', { className: 'dsh-workflow-meta-value' }, def ? `${def.version} · ${def.id}` : item.id)),
          h('div', null,
            h('div', { className: 'dsh-workflow-meta-label' }, t('semanticHash')),
            h('div', { className: 'dsh-workflow-meta-value dsh-workflow-mono' }, item.definitionHash || '—')),
          h('div', null,
            h('div', { className: 'dsh-workflow-meta-label' }, t('sourceHash')),
            h('div', { className: 'dsh-workflow-meta-value dsh-workflow-mono' }, item.sourceHash || '—'))),
        def && def.description ? h('p', { className: 'dsh-workflow-muted', style: { margin: '12px 0 0' } }, def.description) : null);
      const sections = [header];
      // 校验失败的详情页只追加错误卡：不展示不可信/未解析的阶段、命令和信任操作。
      if (!item.ok) {
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'errors' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('validationErrors')),
          h('ul', { className: 'dsh-workflow-error-list' }, errors.map((error, index) => h('li', { key: `${error.code}-${index}` },
            h('div', { className: 'dsh-workflow-mono' }, `${error.code} ${error.path || '/'}`),
            h('div', { style: { marginTop: '2px' } }, error.message))))));
      }
      // 只有解析出 definition 才展示流程、命令、阶段、角色哈希与信任区。
      if (def) {
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'flow' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('definitionFlow')),
          h(StageFlow, { stages: def.stages, definitionMode: true, label: t('definitionFlow'), t })));
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'commands' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('gateCommands')),
          commands.length === 0
            ? h('div', { className: 'dsh-workflow-muted' }, '—')
            : h('div', null, commands.map((entry, index) => h('div', { className: 'dsh-workflow-command-row', key: `${entry.stage}-${index}` },
              h('div', { className: 'dsh-workflow-small-title', style: { margin: 0 } }, entry.stage),
              h('pre', { className: 'dsh-workflow-code-block' }, entry.gate.command),
              h('div', { className: 'dsh-workflow-gate-sub' }, `${t('cwd')}: ${entry.gate.cwd} · ${t('timeout')}: ${entry.gate.timeoutMs} ms`))))));
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'stages' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('stages')),
          h('div', { className: 'dsh-workflow-stack' }, def.stages.map((stage, index) => h('div', { key: stage.id },
            h('div', { className: 'dsh-workflow-gate-head' },
              h('h3', { className: 'dsh-workflow-card-title' }, `${index + 1}. ${stage.name}`),
              h('div', { className: 'dsh-workflow-actions' },
                h('span', { className: 'dsh-workflow-mono dsh-workflow-muted' }, stage.id),
                stage.role ? h(Badge, { tone: 'idle', label: `${t('roles')}: ${stage.role}`, t }) : null)),
            h('div', { className: 'dsh-workflow-gate-sub' }, h('span', { className: 'dsh-workflow-pre' }, stage.prompt)),
            h('div', { className: 'dsh-workflow-meta-grid', style: { marginTop: '9px' } },
              h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('policy')),
                h('div', { className: 'dsh-workflow-meta-value' },
                  `${t('timeout')}: ${stage.timeoutMs} ms · ${t('maxAttempts')}: ${stage.maxAttempts} · ${t('backoff')}: ${stage.backoffMs} ms${stage.freshSessionOnRetry ? ` · ${t('freshSession')}` : ''}`)),
              h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('writeScope')),
                h('div', { className: 'dsh-workflow-meta-value dsh-workflow-mono' }, stage.writeScope === undefined ? '—' : JSON.stringify(stage.writeScope)))),
            h('div', { className: 'dsh-workflow-divider' }),
            h('div', { className: 'dsh-workflow-small-title' }, t('plannedGates')),
            h('div', { className: 'dsh-workflow-gate-list' }, stage.gates.map((gate, gateIndex) => h('div', { className: 'dsh-workflow-gate-card', key: gateIndex },
              h('div', { className: 'dsh-workflow-gate-head' },
                h('div', { className: 'dsh-workflow-gate-title' }, `${gateIndex + 1}. ${gateTypeLabel(t, gate)}`)),
              h('div', { className: 'dsh-workflow-gate-sub dsh-workflow-pre' }, gateDescription(t, gate)),
              h('div', { className: 'dsh-workflow-gate-sub' }, gateDetailLine(t, gate))))))))));
        // 角色内容哈希：信任同时绑定定义与角色内容；空对象（无角色）显示占位 —。
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'roles' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('roleHashes')),
          Object.keys(item.roleHashes || {}).length === 0
            ? h('div', { className: 'dsh-workflow-muted' }, '—')
            : h('div', null, Object.entries(item.roleHashes || {}).map(([role, hash]) => h('div', { className: 'dsh-workflow-role-row', key: role },
              h('div', { className: 'dsh-workflow-gate-title' }, role),
              h('div', { className: 'dsh-workflow-mono dsh-workflow-muted' }, hash))))));
        // 信任区：已信任 → 仅可撤销；未信任 → 必须先勾选“已审阅”复选框才能点击信任。
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'trust' },
          h('div', { className: 'dsh-workflow-trust-box', 'data-trusted': item.trusted ? 'true' : 'false' },
            h('div', { className: 'dsh-workflow-card-head' },
              h('div', null,
                h('h2', { className: 'dsh-workflow-section-title', style: { marginBottom: '4px' } }, item.trusted ? t('trusted') : t('untrusted')),
                h('div', { className: 'dsh-workflow-muted' }, t('trustedHint'))),
              item.trusted
                ? h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--danger', disabled: busy, onClick: () => onRevoke(item) }, t('revokeTrust'))
                : h('button', {
                  type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: busy || !trustChecked,
                  onClick: () => onTrust(item),
                }, h(Glyph, { name: 'check' }), t('trust'))),
            !item.trusted ? h('label', { className: 'dsh-workflow-check', style: { marginTop: '11px' } },
              h('input', { type: 'checkbox', checked: trustChecked, onChange: (event) => setTrustChecked(event.target.checked) }),
              h('span', null, t('trustCheckbox'))) : null,
            h('p', { className: 'dsh-workflow-form-hint', style: { marginTop: '10px' } }, t('dangerNote')),
            h('p', { className: 'dsh-workflow-form-hint' }, t('riskNote')),
            h('div', { className: 'dsh-workflow-button-row' },
              startButton,
              activeRun ? h('div', { className: 'dsh-workflow-form-hint', style: { alignSelf: 'center' } },
                `${t('workspaceBusy')} ${shortId(activeRun.id, 11)}`) : null))));
      }
      return h('div', { className: 'dsh-workflow-stack' }, sections);
    }

    /**
     * 启动运行弹窗（表单）。
     * - item.definition 缺失时直接返回 null（不渲染弹窗）；
     * - values：本地 state，初始值取各 input 的 default（缺省空串）；当前所有输入统一渲染为
     *   textarea，按 key 局部合并更新；busy 时输入、关闭按钮与提交按钮禁用；
     * - error：本地校验/提交错误；submit 时先 preventDefault，再逐字段检查 required
     *   （trim 后非空），首个缺失字段显示 `${label}: Required` 并中止，不调用 onSubmit；
     *   pattern 仅作为提示展示，前端不做正则校验，服务端 input/invalid 会经 friendlyError
     *   映射（含 details.path）；
     * - 提交成功：父组件 submitStart 关闭弹窗、选中新运行并显示成功通知；本组件无需额外处理；
     *   提交失败：onSubmit 抛错在此捕获并用 friendlyError 就地显示，弹窗保持打开；
     * - 幂等：每次提交由父组件 submitStart 生成新的 commandId，因此用户修正后重新提交是
     *   新的命令；前端不会自动重放失败的提交；
     * - Modal 标题 startTitle、关闭按钮 aria-label=close；注意只有显式“关闭/提交”按钮受
     *   busy 禁用，Modal 的 ×、遮罩点击与 Escape 始终调用 onClose（未在 busy 时拦截）；
     * - locale 目前仅解构未使用，保留为弹窗 props 约定/后续本地化扩展。
     */
    function StartModal(props: StartModalProps): ReactElement | null {
      const { item, t, onClose, onSubmit, busy, locale } = props;
      const definition = item.definition;
      // 初始值只在首次渲染时从 inputs.default 构建；之后完全由受控 textarea 更新。
      const [values, setValues] = useState<Record<string, string>>(() => {
        const initial: Record<string, string> = {};
        for (const [key, def] of Object.entries(definition?.inputs || {})) initial[key] = def.default || '';
        return initial;
      });
      // 本地错误状态：必填校验失败或 onSubmit 抛错时设置，重新提交前清空。
      const [error, setError] = useState<string | null>(null);
      const fields = Object.entries(definition?.inputs || {});
      // 提交流程：阻止原生提交 → 必填校验 → 清错 → 等待父组件 RPC → 失败就地显示。
      const submit = async (event: SubmitEvent): Promise<void> => {
        event.preventDefault();
        for (const [key, def] of fields) {
          if (def.required && !String(values[key] || '').trim()) {
            setError(`${def.label}: ${t('required')}`);
            return;
          }
        }
        setError(null);
        try {
          await onSubmit(values);
        } catch (cause) {
          setError(friendlyError(t, cause));
        }
      };
      // 没有解析出的定义时不渲染弹窗（正常情况下上层只会在有效定义上打开）。
      if (!definition) return null;
      return h(Modal, { title: t('startTitle'), onClose, closeLabel: t('close') },
        h('form', { onSubmit: submit },
          // 顶部回显定义名、版本与定义哈希，帮助用户确认启动的是刚审阅的精确版本。
          h('div', { className: 'dsh-workflow-card-sub', style: { marginBottom: '12px' } },
            `${definition.name} · ${t('version')} ${definition.version} · ${item.definitionHash}`),
          h('h3', { className: 'dsh-workflow-section-title' }, t('startInputs')),
          fields.length === 0 ? h('div', { className: 'dsh-workflow-muted' }, t('startNoInputs')) : fields.map(([key, def]) => h('div', { className: 'dsh-workflow-form-field', key },
            h('label', { className: 'dsh-workflow-form-label', htmlFor: `wf-input-${key}` },
              h('span', null, def.label),
              h('span', { className: 'dsh-workflow-muted', style: { fontWeight: 400, fontSize: '11px' } }, def.required ? t('required') : t('optional'))),
            h('textarea', {
              id: `wf-input-${key}`, className: 'dsh-workflow-textarea', rows: 3, value: values[key],
              placeholder: def.default || '',
              onChange: (event) => setValues((previous) => ({ ...previous, [key]: event.target.value })),
              disabled: busy,
            }),
            def.pattern ? h('div', { className: 'dsh-workflow-form-hint' }, h('span', { className: 'dsh-workflow-muted' }, `${t('pattern')}: `), h('code', { className: 'dsh-workflow-code' }, def.pattern)) : null)),
          // 错误使用 role=alert 立即播报；显示在表单与按钮之间。
          error ? h('div', { className: 'dsh-workflow-inline-warning', role: 'alert', style: { marginTop: '12px' } }, error) : null,
          h('div', { className: 'dsh-workflow-button-row', style: { justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: onClose, disabled: busy }, t('close')),
            h('button', { type: 'submit', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: busy }, h(Glyph, { name: 'play' }), busy ? t('loading') : t('start')))));
    }

    /**
     * 取消运行确认弹窗（纯展示）。
     * - 标题“取消本次运行？”+ 提示“活动阶段会被取消，不会创建后续阶段会话”；
     * - 关闭与确认按钮在 busy 时禁用，确认按钮 busy 时显示 loading；
     * - onConfirm 由 Workbench 接到 runAction('runs.cancel')：成功后父组件关闭弹窗，
     *   失败由 runCommand 的通知条反馈并保持弹窗打开；本组件不处理错误；
     * - 按钮为危险样式（--danger）；关闭走 Modal 的 ×/遮罩/Escape 或“关闭”按钮。
     */
    function CancelModal(props: CancelModalProps): ReactElement {
      const { t, busy, onClose, onConfirm } = props;
      // 说明文案与两个按钮；取消是破坏性操作，因此先确认再调用 onConfirm。
      return h(Modal, { title: t('confirmCancel'), onClose, closeLabel: t('close') },
        h('p', { className: 'dsh-workflow-muted', style: { marginTop: 0 } }, t('confirmCancelHint')),
        h('div', { className: 'dsh-workflow-button-row', style: { justifyContent: 'flex-end' } },
          h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: onClose, disabled: busy }, t('close')),
          h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--danger', onClick: onConfirm, disabled: busy }, busy ? t('loading') : t('cancel'))));
    }

    /**
     * 运行详情面板：只读展示运行状态、阶段时间线、尝试记录、门禁证据与审计，并把
     * 用户操作通过回调上抛给 Workbench（组件内不发 RPC、不设定时器）。
     * 阶段选择与派生：
     * - inspectStageId：selectedStageId 仍存在于 run.stages 时用它，否则回退 currentStageId
     *   （运行切换/阶段消失时不会指向不存在的阶段）；
     * - stage = run.stages[inspectStageId]；stageDef 按 id 在 definition.stages 中查找，
     *   找不到时回退 definition.stages[0] 仅作渲染兜底；
     * - attempts = stage.attemptRecords（原始顺序，最新在末尾）；latestAttempt 取末尾一项；
     *   gateResults 取 latestAttempt.gateResults；
     * - manualIndex：当前阶段定义中第一个 manual 门禁的下标；manualResult 在最新 attempt 的
     *   gateResults 中按 gateIndex 匹配它（只支持首个 manual 门禁），manualLabel 取其 label；
     * - latestSessionId 为最新 attempt 的 sessionId；sessionLooksCreated 要求存在 sessionId 且
     *   失败相位不是 'create'；stageCanOpen 还要求 stage.sessionIds 包含该 session、且
     *   stage.status 不是 pending/creating。注意：按钮显隐依据此本地推导，未使用
     *   `detail.actions.openSession`；
     * - partialWarnings：遍历最新 attempt 的门禁证据，仅当 evidence.stageResult.status 为
     *   'partial' 或 'blocked' 时收集（其它非 success 状态由证据区的 partialNote 展示）。
     * 交互区：
     * - 人工决定区：仅当 detail.actions.approve、正在查看 currentStage、首个 manual 门禁结果
     *   为 pending 三条件同时满足时显示。feedback 受控于 Workbench；批准允许空反馈，拒绝按钮
     *   在 feedback.trim() 为空时禁用。点击分别调用 onApprove(feedback)/onReject(feedback)，
     *   由 Workbench.decideGate 再做必填校验、字段组装与 RPC；下方常显拒绝反馈提示；
     *   反馈 textarea 带 sr-only label，id 为 wf-feedback；
     * - 重试区：仅当 detail.actions.retry 且查看 currentStage 时显示；retryReason 受控于
     *   Workbench，trim 为空时重试按钮禁用；点击 onRetry(retryReason) → retryStage RPC；
     * - 查看历史阶段时会隐藏上述决定/重试区（它们只作用于当前阶段），但可打开该阶段会话、
     *   查看其尝试与门禁证据。
     * 主要区块（自上而下）：
     * 1) 运行头部：run id、definitionName、definition id · v版本 · rev · 更新时间；状态徽标；
     *    按 actions 显示暂停/恢复/取消按钮（暂停/恢复直接 onAction；取消只调用 onAskCancel
     *    打开确认弹窗）；paused/waiting_user/failed 横幅（failed 附 friendlyError 与可折叠
     *    “技术详情”）；元信息：currentStage 标签下显示的当前查看阶段名（stageDef）、
     *    definitionHash、workspaceTitle || workspaceId。
     * 2) 运行时间线：StageFlow（runStages、selectedStageId=inspectStageId、onSelect=onSelectStage）。
     * 3) 选中阶段详情（stage && stageDef 时）：标题、状态、当前标记、attempts 数；“打开会话”
     *    按钮（stageCanOpen）；阶段失败横幅+技术详情；partialWarnings 行内警告；
     *    无尝试显示“尚未创建会话”，有尝试则倒序（最新在上）逐条展示：
     *      - Attempt 标题、受理时间、状态徽标；
     *      - 元信息：session 短 id（title 保存完整值，缺省 —）、request 短 id、turn / endSeq；
     *      - retryContext 横幅（retryReasonLabel + 可选 feedback）；
     *      - 尝试失败提示 + 技术详情；
     *      - 按 stageDef.gates 顺序渲染 GateCard，result 由本 attempt 的 gateResults 按
     *        gateIndex 建 Map 后匹配（未评估则为 undefined）。
     * 4) manualDecisionBlock、retryBlock（可能为 null）。
     * 5) 审计折叠区：默认收起，标题带条目数；无记录显示 noAudit；有记录倒序渲染
     *    （最新在前），展示 #auditSeq、本地化类型、revision、actor（user/host 本地化，其它
     *    原样）、时间以及 payload 的 JSON 字符串。
     */
    function RunPanel(props: RunPanelProps): ReactElement {
      const { detail, t, locale, busy, selectedStageId, onSelectStage, onAction, onApprove, onReject, onOpenSession, feedback, setFeedback, retryReason, setRetryReason, onRetry } = props;
      const run = detail.run;
      const definition = run.definition;
      const currentStageId = run.currentStageId;
      // 查看阶段：优先用户选中的阶段（必须仍在运行状态里），否则回到当前阶段。
      const inspectStageId = (selectedStageId && run.stages[selectedStageId]) ? selectedStageId : currentStageId;
      const stage = run.stages[inspectStageId];
      // 定义兜底取第一个阶段，避免定义与运行快照不同步时渲染崩溃；正常路径总能按 id 找到。
      const stageDef = definition.stages.find((item) => item.id === inspectStageId) || definition.stages[0];
      const attempts = stage ? stage.attemptRecords || [] : [];
      // 最新尝试（数组最后一项）驱动 partialWarnings 与人工门禁结果推导；每次尝试的门禁卡各自渲染。
      const latestAttempt: WorkflowAttempt | undefined = attempts[attempts.length - 1];
      const gateResults = latestAttempt ? latestAttempt.gateResults || [] : [];
      // 人工门禁约定：只认当前阶段定义中的第一个 manual 门禁（gateIndex 与其下标对应）。
      const manualIndex = stageDef.gates.findIndex((gate) => gate.type === 'manual');
      const manualResult = manualIndex >= 0 && latestAttempt ? (latestAttempt.gateResults || []).find((result) => result.gateIndex === manualIndex) : null;
      const latestSessionId = latestAttempt ? latestAttempt.sessionId : null;
      // “打开会话”的本地可用性推导：见上方 JSDoc；不读取 actions.openSession。
      const sessionLooksCreated = Boolean(latestAttempt && latestSessionId && latestAttempt.failure?.phase !== 'create');
      const stageCanOpen = Boolean(
        sessionLooksCreated && latestAttempt && latestSessionId
        && stage.sessionIds.includes(latestSessionId)
        && !['pending', 'creating'].includes(stage.status),
      );
      const manualGate = manualIndex >= 0 ? stageDef.gates[manualIndex] : undefined;
      const manualLabel = manualGate && manualGate.type === 'manual' ? manualGate.label : '';
      // 收集最新尝试中声明为 partial/blocked 的 Stage Result 警告，展示在阶段卡片顶部。
      const partialWarnings: Array<{ gateIndex: number; status: string; summary?: string }> = [];
      for (const result of gateResults) {
        const declared = result.evidence && result.evidence.stageResult;
        if (declared && (declared.status === 'partial' || declared.status === 'blocked')) {
          partialWarnings.push({ gateIndex: result.gateIndex, status: declared.status, summary: declared.summary });
        }
      }
      // 人工决定区：actions.approve 允许 + 正在查看当前阶段 + 最新尝试的首个人工门禁仍 pending。
      // feedback 受控于 Workbench（成功/切换/选择运行后清空）；拒绝按钮按非空反馈禁用。
      const manualDecisionBlock = detail.actions.approve && inspectStageId === currentStageId && manualResult && manualResult.status === 'pending'
        ? h('div', { className: 'dsh-workflow-trust-box', style: { marginTop: '12px' } },
          h('div', { className: 'dsh-workflow-small-title' }, `${t('manual')}: ${manualLabel}`),
          h('label', { className: 'dsh-workflow-sr-only', htmlFor: 'wf-feedback' }, t('feedback')),
          h('textarea', {
            id: 'wf-feedback', className: 'dsh-workflow-textarea', value: feedback,
            placeholder: t('feedbackPlaceholder'), disabled: busy,
            onChange: (event) => setFeedback(event.target.value),
          }),
          h('div', { className: 'dsh-workflow-form-hint' }, t('errRejectFeedback')),
          h('div', { className: 'dsh-workflow-button-row' },
            h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: busy, onClick: () => onApprove(feedback) }, h(Glyph, { name: 'check' }), busy ? t('loading') : t('approve')),
            h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--danger', disabled: busy || !feedback.trim(), onClick: () => onReject(feedback) }, h(Glyph, { name: 'stop' }), t('reject'))))
        : null;
      // 人工重试区：actions.retry 允许 + 正在查看当前阶段；原因为空时禁用提交。
      const retryBlock = detail.actions.retry && inspectStageId === currentStageId
        ? h('div', { className: 'dsh-workflow-trust-box', style: { marginTop: '12px' } },
          h('label', { className: 'dsh-workflow-form-label', htmlFor: 'wf-retry-reason' }, t('retryReason')),
          h('textarea', {
            id: 'wf-retry-reason', className: 'dsh-workflow-textarea', value: retryReason,
            placeholder: t('retryReason'), disabled: busy,
            onChange: (event) => setRetryReason(event.target.value),
          }),
          h('div', { className: 'dsh-workflow-button-row' },
            h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: busy || !retryReason.trim(), onClick: () => onRetry(retryReason) }, h(Glyph, { name: 'retry' }), t('retry'))))
        : null;
      // 运行头部：标识/状态/操作按钮 + 状态横幅 + 阶段/定义哈希/工作区元信息。
      return h('div', { className: 'dsh-workflow-stack' },
        h('section', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-card-head' },
            h('div', null,
              h('div', { className: 'dsh-workflow-muted dsh-workflow-mono', style: { fontSize: '11px', marginBottom: '3px' } }, `${t('runId')} ${run.id}`),
              h('h1', { className: 'dsh-workflow-card-title' }, run.definitionName),
              h('div', { className: 'dsh-workflow-card-sub' },
                `${definition.id} · v${run.definitionVersion} · rev ${run.revision} · ${formatTime(run.updatedAt, locale)}`)),
            h('div', { className: 'dsh-workflow-actions' },
              h(Badge, { status: run.status, t }),
              detail.actions.pause ? h('button', { type: 'button', className: 'dsh-workflow-btn', disabled: busy, onClick: () => onAction('runs.pause') }, h(Glyph, { name: 'pause' }), t('pause')) : null,
              detail.actions.resume ? h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: busy, onClick: () => onAction('runs.resume') }, h(Glyph, { name: 'play' }), t('resume')) : null,
              detail.actions.cancel ? h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--danger', disabled: busy, onClick: props.onAskCancel }, h(Glyph, { name: 'stop' }), t('cancel')) : null)),
          // 状态横幅：暂停/等待人工审批用 role=status；失败用 role=alert 并展示友好错误与可折叠技术详情。
          run.status === 'paused' ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'warn', style: { marginTop: '12px' }, role: 'status' }, t('pausedBanner')) : null,
          run.status === 'waiting_user' ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'brand', style: { marginTop: '12px' }, role: 'status' }, t('waitingApproval')) : null,
          run.status === 'failed' ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'danger', style: { marginTop: '12px' }, role: 'alert' },
            h('div', null, h('div', null, t('failedBanner')),
              run.failure ? h('div', { style: { marginTop: '4px' } }, friendlyError(t, { code: run.failure.code, message: run.failure.message })) : null,
              run.failure ? h('details', { className: 'dsh-workflow-details', style: { marginTop: '4px' } },
                h('summary', null, t('technicalDetails')),
                h('pre', { className: 'dsh-workflow-code-block' }, `${run.failure.code || 'failure'}: ${run.failure.message || ''}`)) : null)) : null,
          // 元信息：当前阶段展示名、运行绑定的定义哈希、工作区标题（缺失回退 id）。
          h('div', { className: 'dsh-workflow-meta-grid', style: { marginTop: '12px' } },
            h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('currentStage')),
              h('div', { className: 'dsh-workflow-meta-value' }, stageDef ? stageDef.name : '—')),
            h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('definition')),
              h('div', { className: 'dsh-workflow-meta-value dsh-workflow-mono' }, run.definitionHash)),
            h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('workspace')),
              h('div', { className: 'dsh-workflow-meta-value' }, run.workspaceTitle || run.workspaceId)))),
        // 运行时间线：阶段卡可点击，选中后切换下方查看的阶段（只影响查看，不改变运行状态）。
        h('section', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-card-head', style: { marginBottom: '10px' } },
            h('h2', { className: 'dsh-workflow-section-title', style: { margin: 0 } }, t('runTimeline')),
            h('div', { className: 'dsh-workflow-muted', style: { fontSize: '11.5px' } }, t('selectStageHint'))),
          h(StageFlow, { stages: definition.stages, runStages: run.stages, selectedStageId: inspectStageId, onSelect: onSelectStage, label: t('runTimeline'), t })),
        // 选中阶段详情：仅当运行状态与定义都找到该阶段时渲染；否则只展示时间线（异常数据兜底）。
        stage && stageDef ? h('section', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-card-head' },
            h('div', null,
              h('h2', { className: 'dsh-workflow-card-title' }, stageDef.name),
              h('div', { className: 'dsh-workflow-card-sub' }, `${t('stage')}: ${stageDef.id}${inspectStageId === currentStageId ? ` · ${t('current')}` : ''} · ${t('attempts')}: ${stage.attempts}`)),
            h('div', { className: 'dsh-workflow-actions' },
              h(Badge, { status: stage.status, t }),
              stageCanOpen ? h('button', { type: 'button', className: 'dsh-workflow-btn', disabled: busy, onClick: () => onOpenSession(inspectStageId) }, h(Glyph, { name: 'open' }), t('openSession')) : null)),
          // 阶段级失败：友好文案 + 原生 details 折叠的原始 code/message。
          stage.failure ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'danger', style: { marginTop: '10px' }, role: 'alert' },
            h('div', null,
              h('div', null, friendlyError(t, { code: stage.failure.code, message: stage.failure.message })),
              h('details', { className: 'dsh-workflow-details', style: { marginTop: '4px' } },
                h('summary', null, t('technicalDetails')),
                h('pre', { className: 'dsh-workflow-code-block' }, `${stage.failure.code || 'failure'}: ${stage.failure.message || ''}`)))) : null,
          // partial/blocked 的阶段结果声明警告（来自最新尝试的门禁证据）。
          partialWarnings.map((warning) => h('div', { key: warning.gateIndex, className: 'dsh-workflow-inline-warning', role: 'status' },
            `${t('partialNote', { status: warning.status })} ${warning.summary || ''}`)),
          h('div', { className: 'dsh-workflow-divider' }),
          // 尝试记录：没有记录时提示尚未创建会话；有记录时倒序展示（最新尝试在最上方）。
          attempts.length === 0 ? h('div', { className: 'dsh-workflow-muted' }, t('noSession')) : h('div', null,
            [...attempts].reverse().map((attempt) => {
              const attemptGates = attempt.gateResults || [];
              // 本尝试的门禁结果按 gateIndex 建索引；门禁卡按阶段定义顺序渲染，未评估的传 undefined。
              const resultByIndex = new Map<number, WorkflowGateResult>(attemptGates.map((result): [number, WorkflowGateResult] => [result.gateIndex, result]));
              // 一次尝试卡片：头部（Attempt N/受理时间/状态）、会话与请求元信息、重试上下文、
              // 失败提示，以及本次尝试的全部门禁卡。
              return h('div', { className: 'dsh-workflow-attempt', key: attempt.attemptId },
                h('div', { className: 'dsh-workflow-attempt-head' },
                  h('div', { className: 'dsh-workflow-attempt-title' }, `${t('attempt')} ${attempt.attempt}`),
                  h('div', { className: 'dsh-workflow-actions' },
                    attempt.acceptedAt ? h('span', { className: 'dsh-workflow-muted', style: { fontSize: '11px' } }, formatTime(attempt.acceptedAt, locale)) : null,
                    h(Badge, { status: attempt.status, t }))),
                h('div', { className: 'dsh-workflow-attempt-meta' },
                  h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('session')),
                    h('div', { className: 'dsh-workflow-mono' },
                      attempt.sessionId ? h('span', { title: attempt.sessionId }, shortId(attempt.sessionId, 14)) : '—')),
                  h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('request')),
                    h('div', { className: 'dsh-workflow-mono' }, h('span', { title: attempt.requestId }, shortId(attempt.requestId, 14)))),
                  h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('turnSeq')),
                    h('div', { className: 'dsh-workflow-mono' }, `${attempt.turn === null || attempt.turn === undefined ? '—' : attempt.turn} / ${attempt.endSeq === null || attempt.endSeq === undefined ? '—' : attempt.endSeq}`))),
                // 重试上下文：说明本次尝试是人工重试/自动门禁失败/人工拒绝/自动重试，以及携带的反馈。
                attempt.retryContext ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'warn', style: { marginBottom: '10px' } },
                  h('div', null, h('div', { className: 'dsh-workflow-small-title', style: { margin: 0 } }, t('retryContext')),
                    h('div', null, retryReasonLabel(t, attempt.retryContext.reason)),
                    attempt.retryContext.feedback ? h('div', { className: 'dsh-workflow-pre' }, attempt.retryContext.feedback) : null)) : null,
                attempt.failure ? h('div', { className: 'dsh-workflow-inline-warning', role: 'alert' },
                  h('div', null, friendlyError(t, { code: attempt.failure.code, message: attempt.failure.message })),
                  h('details', { className: 'dsh-workflow-details', style: { marginTop: '4px' } },
                    h('summary', null, t('technicalDetails')),
                    h('pre', { className: 'dsh-workflow-code-block' }, `${attempt.failure.code || 'failure'}: ${attempt.failure.message || ''}`))) : null,
                h('div', { className: 'dsh-workflow-gate-list', style: { marginTop: '10px' } },
                  stageDef.gates.map((gate, gateIndex) => h(GateCard, {
                    key: gateIndex, gate, gateIndex, result: resultByIndex.get(gateIndex), t, locale,
                  }))));
            })),
          // 人工决定与人工重试区放在尝试列表之后、审计之前；均为 null 时不占位。
          manualDecisionBlock,
          retryBlock,
          h('div', { className: 'dsh-workflow-divider' }),
          // 审计折叠区：默认收起；条目按最新在前倒序渲染，payload 以 JSON 字符串只读展示。
          h('details', { className: 'dsh-workflow-details' },
            h('summary', null, `${t('audit')} (${(detail.audits || []).length})`),
            (detail.audits || []).length === 0 ? h('div', { className: 'dsh-workflow-muted', style: { marginTop: '8px' } }, t('noAudit'))
              : h('ol', { className: 'dsh-workflow-audit-list' }, [...(detail.audits || [])].reverse().map((entry) => h('li', { key: entry.auditSeq, className: 'dsh-workflow-audit-item' },
                h('div', { className: 'dsh-workflow-audit-head' },
                  h('span', { className: 'dsh-workflow-audit-seq' }, `#${entry.auditSeq}`),
                  h('span', { className: 'dsh-workflow-audit-type' }, auditTypeLabel(locale, entry.type)),
                  h('span', { className: 'dsh-workflow-muted' }, `${t('revision')} ${entry.revision} · ${entry.actor === 'user' ? t('actorUser') : entry.actor === 'host' ? t('actorHost') : entry.actor} · ${formatTime(entry.time, locale)}`)),
                h('div', { className: 'dsh-workflow-audit-payload' }, JSON.stringify(entry.payload))))))) : null);
    }

    // -------------------------------------------------------------------------
    // 画布模型、布局/视图持久化与节点状态映射
    // -------------------------------------------------------------------------
    // 设计要点（维护时优先看这里）：
    // - 世界坐标：锚点固定在世界原点右侧 (0, CANVAS_ANCHOR_Y)，阶段 i 默认位于
    //   (CANVAS_START_X + i * CANVAS_STAGE_STEP, 0)，水平排布；拖拽只改阶段位置。
    // - 视图：{ x, y, scale } 对应 world 的 `translate(x,y) scale(scale)`；缩放范围
    //   CANVAS_MIN_SCALE(0.35)–CANVAS_MAX_SCALE(2)，适应画布额外上限 CANVAS_FIT_MAX_SCALE(1.25)，
    //   单阶段时保持饱满、32 阶段时允许缩到 0.35 再平移浏览。
    // - 持久化：localStorage 键前缀 `dsh-workflow.canvas.v1`，视图键与节点位置键都包含
    //   workspaceId + definitionId（位置键再含 stageId），因此不同工作区的画布互不串扰；
    //   JSON 解析/数值一律容错，localStorage 不可用（隐私模式/配额）时静默降级为内存布局。
    // - 节点状态映射（deriveStageNodeState）：把 run.status / runStage.status / 人工门禁
    //   pending 映射到猫的姿态（pose）+ 徽章文案（statusKey）+ 色调（tone）+ 醒目标签。
    //   未启动（无 run）与 pending/queued 都使用 idle 打盹姿态；retry_wait 用带闹钟的
    //   retry；paused 用后仰暂停；cancelled 用灰屏收起；waiting_gate 且自动门禁用 review；
    //   waiting_user 或人工门禁 pending 用 approval；succeeded → success；failed /
    //   waiting_attention → alert。节点状态仅从 Host 数据推导，前端不自行推进状态机。
    /** 画布上的阶段节点对应会话标题：`<工作流名>_<阶段名>`（与 Host 设置的 DSH 会话标题一致）。 */
    function sessionTitleFor(definitionName: string, stageName: string): string {
      return `${definitionName || 'workflow'}_${stageName}`;
    }

    /**
     * 取某工作流定义对应的运行列表并按更新时间倒序排列（最新在前）：
     * - 运行下拉只展示当前定义的 runs，默认选择最新 run；列表刷新后若当前 run 仍存在则保留；
     * - updatedAt 解析失败（NaN）的运行排到最后；时间相同按 id 稳定排序，保证选择确定。
     */
    function runsForDefinition(runs: WorkflowRunSummary[], definitionId: string | null): WorkflowRunSummary[] {
      if (!definitionId) return [];
      return runs.filter((run) => run.definitionId === definitionId).slice().sort((left, right) => {
        const leftTime = Date.parse(left.updatedAt);
        const rightTime = Date.parse(right.updatedAt);
        const a = Number.isNaN(leftTime) ? -Infinity : leftTime;
        const b = Number.isNaN(rightTime) ? -Infinity : rightTime;
        if (b !== a) return b - a;
        // 更新时间相同（或都无效）时优先活动运行（非 succeeded/cancelled），再按 id 稳定排序。
        const leftActive = ['succeeded', 'cancelled'].includes(left.status) ? 1 : 0;
        const rightActive = ['succeeded', 'cancelled'].includes(right.status) ? 1 : 0;
        if (leftActive !== rightActive) return leftActive - rightActive;
        return left.id.localeCompare(right.id);
      });
    }

    /** 阶段在定义中的两位序号（超出 99 时保持原数字宽度，不截断）。 */
    function stageOrdinal(index: number): string {
      return String(index + 1).padStart(2, '0');
    }

    /** 数字夹取：用于缩放比例与容错存储值。 */
    function clampNumber(value: number, min: number, max: number): number {
      return Math.min(max, Math.max(min, value));
    }

    /** 画布世界坐标点（单位与节点尺寸一致，均为 CSS px 的世界单位）。 */
    interface CanvasPoint {
      x: number;
      y: number;
    }

    /** 画布视图：平移 + 缩放；`translate(x,y) scale(scale)` 的世界变换参数。 */
    interface CanvasView {
      x: number;
      y: number;
      scale: number;
    }

    /** 阶段 id → 世界坐标；缺失的阶段在渲染/同步时补默认位置。 */
    type CanvasPositions = Record<string, CanvasPoint>;

    /** 详情页视图：null 表示画布；definition 表示定义详情；stage 表示某阶段详情（含只读参数或运行面板）。 */
    type DetailView = { kind: 'definition' } | { kind: 'stage'; stageId: string };

    /** CanvasStage 挂载时从 localStorage 恢复的初始状态；view 为 null 表示需要首次 fit。 */
    interface CanvasInitialState {
      positions: CanvasPositions;
      view: CanvasView | null;
    }

    /** 猫姿态：驱动猫工位 SVG 的动作、表情、项圈颜色与显示器内容。 */
    type CatPose = 'idle' | 'work' | 'review' | 'approval' | 'paused' | 'retry' | 'cancelled' | 'success' | 'alert';

    /** 节点状态派生结果：pose 驱动视觉，statusKey 驱动徽章文案，tone 驱动色彩与描边。 */
    interface StageNodeState {
      pose: CatPose;
      statusKey: string;
      tone: BadgeTone;
      /** 需要在画布节点上醒目标出的状态 key（人工审批/失败/等待关注）；null 表示不额外标旗。 */
      flagKey: string | null;
      /** 当前阶段（仅活动 run 的 currentStageId）显示“当前”小标记。 */
      current: boolean;
    }

    /** 节点门禁进度：有评估结果时显示 passed/total，否则显示自动/人工门禁数量。 */
    interface StageGateProgress {
      passed: number;
      total: number;
      hasResults: boolean;
      failed: boolean;
      auto: number;
      manual: number;
    }

    // 画布几何常量：节点尺寸必须与 CSS 中 .dsh-workflow-anchor（276px）与
    // .dsh-workflow-pod（286px）保持一致；修改样式尺寸时同步更新这里，否则 fit 会偏移。
    const CANVAS_ANCHOR_WIDTH = 276;
    const CANVAS_ANCHOR_HEIGHT = 268;
    const CANVAS_POD_WIDTH = 286;
    const CANVAS_POD_HEIGHT = 332;
    const CANVAS_ANCHOR_Y = Math.round((CANVAS_POD_HEIGHT - CANVAS_ANCHOR_HEIGHT) / 2);
    const CANVAS_START_X = CANVAS_ANCHOR_WIDTH + 104;
    const CANVAS_STAGE_STEP = CANVAS_POD_WIDTH + 76;
    const CANVAS_MIN_SCALE = 0.35;
    const CANVAS_MAX_SCALE = 2;
    const CANVAS_FIT_MAX_SCALE = 1.25;
    const CANVAS_SAFE_X = 80;
    const CANVAS_SAFE_TOP = 74;
    const CANVAS_SAFE_BOTTOM = 90;
    const CANVAS_DRAG_THRESHOLD = 5;
    const CANVAS_STORAGE_PREFIX = 'dsh-workflow.canvas.v1';
    const CANVAS_ANCHOR_POINT: CanvasPoint = { x: 0, y: CANVAS_ANCHOR_Y };

    /** 工作流视图存储键：含 workspaceId + definitionId，保证工作区之间互相隔离。 */
    function canvasViewStorageKey(workspaceId: string, definitionId: string): string {
      return `${CANVAS_STORAGE_PREFIX}:view:${encodeURIComponent(workspaceId)}:${encodeURIComponent(definitionId)}`;
    }

    /** 阶段位置存储键：含 workspaceId + definitionId + stageId，按阶段原子写入。 */
    function canvasPositionStorageKey(workspaceId: string, definitionId: string, stageId: string): string {
      return `${CANVAS_STORAGE_PREFIX}:pos:${encodeURIComponent(workspaceId)}:${encodeURIComponent(definitionId)}:${encodeURIComponent(stageId)}`;
    }

    /** 读取 localStorage；任何异常（禁用/配额/非浏览器环境）都静默返回 null。 */
    function safeStorageGet(key: string): string | null {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return null;
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    }

    /** 写入 localStorage；失败时静默降级（本会话仍保留内存状态）。 */
    function safeStorageSet(key: string, value: string): void {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return;
        window.localStorage.setItem(key, value);
      } catch { /* storage unavailable: layout still works in memory */ }
    }

    /** 删除 localStorage 键；失败时静默忽略。 */
    function safeStorageRemove(key: string): void {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return;
        window.localStorage.removeItem(key);
      } catch { /* ignore */ }
    }

    /** 从 JSON 值里取有限数字，否则 null；用于容错解析 localStorage。 */
    function finiteNumber(value: unknown): number | null {
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }

    /** 读取并校验已保存的视图；缺失/损坏/NaN 时返回 null（调用方将自动 fit）。 */
    function loadCanvasView(workspaceId: string, definitionId: string): CanvasView | null {
      const raw = safeStorageGet(canvasViewStorageKey(workspaceId, definitionId));
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) return null;
        const x = finiteNumber(parsed.x);
        const y = finiteNumber(parsed.y);
        const scale = finiteNumber(parsed.scale);
        if (x === null || y === null || scale === null) return null;
        return { x, y, scale: clampNumber(scale, CANVAS_MIN_SCALE, CANVAS_MAX_SCALE) };
      } catch {
        return null;
      }
    }

    /** 阶段默认位置（水平自动布局）：锚点左侧，阶段从 CANVAS_START_X 起等距排布。 */
    function defaultCanvasPositions(stages: WorkflowStageDefinition[]): CanvasPositions {
      const positions: CanvasPositions = {};
      stages.forEach((stage, index) => {
        positions[stage.id] = { x: CANVAS_START_X + index * CANVAS_STAGE_STEP, y: 0 };
      });
      return positions;
    }

    /**
     * 读取阶段位置并与当前定义的默认位置合并：已保存且合法的坐标优先，新阶段补默认位置。
     * 只读取当前定义中存在的 stageId，避免旧定义残留节点位置。
     */
    function loadCanvasPositions(workspaceId: string, definitionId: string, stages: WorkflowStageDefinition[]): CanvasPositions {
      const positions = defaultCanvasPositions(stages);
      for (const stage of stages) {
        const raw = safeStorageGet(canvasPositionStorageKey(workspaceId, definitionId, stage.id));
        if (!raw) continue;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!isRecord(parsed)) continue;
          const x = finiteNumber(parsed.x);
          const y = finiteNumber(parsed.y);
          if (x === null || y === null) continue;
          positions[stage.id] = { x, y };
        } catch { /* ignore malformed position entries */ }
      }
      return positions;
    }

    /** 组件挂载时的初始状态：同时恢复当前 workspace+definition 的节点位置与视图。 */
    function loadCanvasInitial(workspaceId: string, definitionId: string, stages: WorkflowStageDefinition[]): CanvasInitialState {
      return {
        positions: loadCanvasPositions(workspaceId, definitionId, stages),
        view: loadCanvasView(workspaceId, definitionId),
      };
    }

    /** 持久化视图（pan/zoom/fit/reset 后调用）；失败静默。 */
    function saveCanvasView(workspaceId: string, definitionId: string, view: CanvasView): void {
      safeStorageSet(canvasViewStorageKey(workspaceId, definitionId), JSON.stringify({ x: view.x, y: view.y, scale: view.scale }));
    }

    /** 持久化单个阶段位置（拖拽结束时调用）。 */
    function saveCanvasPosition(workspaceId: string, definitionId: string, stageId: string, point: CanvasPoint): void {
      safeStorageSet(canvasPositionStorageKey(workspaceId, definitionId, stageId), JSON.stringify({ x: point.x, y: point.y }));
    }

    /**
     * 清除当前定义所有阶段的位置（重置布局）：先按当前阶段逐项删除，再扫描 localStorage
     * 前缀清理该 workspace+definition 下已不存在阶段的历史位置键（容错存储不可用）。
     * 新阶段出现时会自动补默认位置。
     */
    function clearCanvasPositions(workspaceId: string, definitionId: string, stages: WorkflowStageDefinition[]): void {
      for (const stage of stages) {
        safeStorageRemove(canvasPositionStorageKey(workspaceId, definitionId, stage.id));
      }
      try {
        if (typeof window === 'undefined' || !window.localStorage) return;
        const prefix = `${CANVAS_STORAGE_PREFIX}:pos:${encodeURIComponent(workspaceId)}:${encodeURIComponent(definitionId)}:`;
        const keys: string[] = [];
        for (let index = 0; index < window.localStorage.length; index += 1) {
          const key = window.localStorage.key(index);
          if (key && key.startsWith(prefix)) keys.push(key);
        }
        for (const key of keys) window.localStorage.removeItem(key);
      } catch { /* ignore storage failures */ }
    }

    /**
     * 计算“适应画布”的视图：
     * - 包围盒包含锚点与所有阶段节点（使用世界坐标与几何常量）；
     * - 安全区预留左右 80px（右侧避开缩放工具条）、顶部 74px、底部 90px（避开运行控制条/提示）；
     * - scale 夹在 [CANVAS_MIN_SCALE, CANVAS_FIT_MAX_SCALE]：单阶段居中饱满，多阶段整体缩放；
     * - 返回的 x/y 使内容包围盒在安全区内居中；若受最小 scale 限制导致内容仍大于安全区
     *   （如 32 阶段），则改为左/上对齐安全区，保证锚点与起始阶段可见、可向右平移浏览。
     *   调用方需保证 viewport 尺寸有效。
     */
    function computeCanvasFit(viewportWidth: number, viewportHeight: number, stages: WorkflowStageDefinition[], positions: CanvasPositions): CanvasView {
      let minX = CANVAS_ANCHOR_POINT.x;
      let minY = CANVAS_ANCHOR_POINT.y;
      let maxX = CANVAS_ANCHOR_POINT.x + CANVAS_ANCHOR_WIDTH;
      let maxY = CANVAS_ANCHOR_POINT.y + CANVAS_ANCHOR_HEIGHT;
      for (const stage of stages) {
        const point = positions[stage.id] || { x: CANVAS_START_X, y: 0 };
        minX = Math.min(minX, point.x);
        minY = Math.min(minY, point.y);
        maxX = Math.max(maxX, point.x + CANVAS_POD_WIDTH);
        maxY = Math.max(maxY, point.y + CANVAS_POD_HEIGHT);
      }
      const contentWidth = Math.max(1, maxX - minX);
      const contentHeight = Math.max(1, maxY - minY);
      const availableWidth = Math.max(160, viewportWidth - CANVAS_SAFE_X * 2);
      const availableHeight = Math.max(160, viewportHeight - CANVAS_SAFE_TOP - CANVAS_SAFE_BOTTOM);
      const scale = clampNumber(
        Math.min(availableWidth / contentWidth, availableHeight / contentHeight),
        CANVAS_MIN_SCALE,
        CANVAS_FIT_MAX_SCALE,
      );
      const scaledWidth = contentWidth * scale;
      const scaledHeight = contentHeight * scale;
      // 能完整放下时居中；被最小 scale 夹住而放不下时靠左/上对齐，避免把起点（锚点/阶段 1）甩到屏幕外。
      const offsetX = scaledWidth <= availableWidth ? (availableWidth - scaledWidth) / 2 : 0;
      const offsetY = scaledHeight <= availableHeight ? (availableHeight - scaledHeight) / 2 : 0;
      return {
        x: CANVAS_SAFE_X + offsetX - minX * scale,
        y: CANVAS_SAFE_TOP + offsetY - minY * scale,
        scale,
      };
    }

    /** 阶段最新一次尝试（数组末项约定为最新；RunPanel 同样按此约定）。 */
    function latestStageAttempt(runStage: WorkflowRunStage | null): WorkflowAttempt | null {
      if (!runStage) return null;
      const attempts = runStage.attemptRecords || [];
      return attempts.length > 0 ? attempts[attempts.length - 1] : null;
    }

    /** 阶段当前会话 id：优先最新尝试的 sessionId，否则回退 stage.sessionIds 最后一项。 */
    function stageSessionId(runStage: WorkflowRunStage | null): string | null {
      if (!runStage) return null;
      const attempt = latestStageAttempt(runStage);
      if (attempt && attempt.sessionId) return attempt.sessionId;
      const ids = runStage.sessionIds || [];
      return ids.length > 0 ? ids[ids.length - 1] : null;
    }

    /** 阶段首个 manual 门禁在最新 attempt 中是否仍为 pending（决定是否等待人工审批姿态）。 */
    function stageManualPending(stage: WorkflowStageDefinition, runStage: WorkflowRunStage | null): boolean {
      const attempt = latestStageAttempt(runStage);
      if (!attempt) return false;
      const manualIndex = stage.gates.findIndex((gate) => gate.type === 'manual');
      if (manualIndex < 0) return false;
      return (attempt.gateResults || []).some((result) => result.gateIndex === manualIndex && result.status === 'pending');
    }

    /**
     * 阶段节点状态映射（纯函数，无副作用）：
     * - 无 run / 无 runStage → idle（未启动/待创建），徽章 notStarted / pending；
     * - succeeded → success；failed / waiting_attention → alert（failure 红屏警觉）；
     * - 当前阶段：run.status=waiting_user，或 waiting_gate 且人工门禁 pending → approval（等待审批）；
     * - 当前阶段：run.status=paused（非终结）→ paused（优先于 waiting_gate/人工 pending，避免暂停时暗示可审批）；
     * - waiting_gate 且非人工等待 → review（自动门禁审查）；
     * - retry_wait → retry；cancelled → cancelled；
     * - creating/dispatching/running → work（敲键盘）；queued / pending → idle（打盹）；
     *   run 级 waiting_user/paused 只作用于当前阶段，下游未开始的 pending 阶段保持 idle。
     * 状态优先级刻意让 succeeded 高于 run 级 paused/cancelled，避免已成功阶段被后续状态覆盖。
     */
    function deriveStageNodeState(stage: WorkflowStageDefinition, run: WorkflowRun | null, runStage: WorkflowRunStage | null): StageNodeState {
      const current = Boolean(
        run
        && run.currentStageId === stage.id
        && !['succeeded', 'cancelled'].includes(run.status),
      );
      if (!run || !runStage) {
        return {
          pose: 'idle',
          statusKey: run ? 'pending' : 'notStarted',
          tone: 'idle',
          flagKey: null,
          current: false,
        };
      }
      const status = runStage.status;
      if (status === 'succeeded') {
        return { pose: 'success', statusKey: 'succeeded', tone: 'success', flagKey: null, current: false };
      }
      if (status === 'failed') {
        return { pose: 'alert', statusKey: 'failed', tone: 'danger', flagKey: 'failed', current };
      }
      if (status === 'waiting_attention') {
        return { pose: 'alert', statusKey: 'waiting_attention', tone: 'danger', flagKey: 'waiting_attention', current };
      }
      // run 级等待/暂停只影响当前阶段：下游尚未开始的阶段仍保持 idle（未创建/打盹），
      // 避免一个阶段等待审批时后续所有节点都显示“等待人工审批/已暂停”。
      if (run.status === 'waiting_user' && (current || status === 'waiting_gate')) {
        return { pose: 'approval', statusKey: 'waiting_user', tone: 'warn', flagKey: 'waiting_user', current };
      }
      // 暂停是 run 级状态：优先于 waiting_gate / 人工门禁 pending 展示暂停姿态，
      // 避免暂停期间仍暗示可以审批（Host 暂停时不会评估门禁/接受决定）。
      if (run.status === 'paused' && current) {
        return { pose: 'paused', statusKey: 'paused', tone: 'warn', flagKey: null, current };
      }
      if (status === 'waiting_gate') {
        if (stageManualPending(stage, runStage)) {
          return { pose: 'approval', statusKey: 'waiting_user', tone: 'warn', flagKey: 'waiting_user', current };
        }
        return { pose: 'review', statusKey: 'waiting_gate', tone: 'warn', flagKey: null, current };
      }
      if (status === 'retry_wait') {
        return { pose: 'retry', statusKey: 'retry_wait', tone: 'warn', flagKey: null, current };
      }
      if (status === 'cancelled' || (run.status === 'cancelled' && run.currentStageId === stage.id)) {
        return { pose: 'cancelled', statusKey: 'cancelled', tone: 'idle', flagKey: null, current: false };
      }
      if (status === 'creating' || status === 'dispatching' || status === 'running') {
        return { pose: 'work', statusKey: status, tone: 'brand', flagKey: null, current };
      }
      if (status === 'queued') {
        return { pose: 'idle', statusKey: 'queued', tone: 'warn', flagKey: null, current };
      }
      return {
        pose: 'idle',
        statusKey: status || 'pending',
        tone: statusTone(status),
        flagKey: null,
        current,
      };
    }

    /**
     * 计算节点的门禁进度：从最新 attempt 的 gateResults 统计通过数（只认定义内合法下标），
     * 无评估结果时返回自动/人工门禁数量。失败结果仅用于给门禁 chip 上红色，不影响 passed 计数。
     */
    function stageGateProgress(stage: WorkflowStageDefinition, runStage: WorkflowRunStage | null): StageGateProgress {
      const auto = stage.gates.filter((gate) => gate.type !== 'manual').length;
      const manual = stage.gates.length - auto;
      const attempt = latestStageAttempt(runStage);
      const results = attempt ? attempt.gateResults || [] : [];
      let passed = 0;
      let failed = false;
      for (const result of results) {
        if (result.gateIndex < 0 || result.gateIndex >= stage.gates.length) continue;
        if (result.status === 'passed') passed += 1;
        if (result.status === 'failed') failed = true;
      }
      return { passed, total: stage.gates.length, hasResults: results.length > 0, failed, auto, manual };
    }

    /** 节点铭牌上的门禁文案：有评估结果显示 passed/total，否则显示自动/人工数量。 */
    function stageGateLabel(t: Translate, progress: StageGateProgress): string {
      if (progress.hasResults) return t('gateProgress', { passed: progress.passed, total: progress.total });
      return t('gateMix', { auto: progress.auto, manual: progress.manual });
    }

    /** 模型覆盖的只读展示文本：provider/model + 可选 reasoningEffort/maxTokens；缺省为宿主默认。 */
    function modelOverrideLabel(t: Translate, model?: WorkflowModelOverride): string {
      if (!model) return t('modelNone');
      const parts: string[] = [];
      if (model.reasoningEffort) parts.push(`effort ${model.reasoningEffort}`);
      if (model.maxTokens !== undefined) parts.push(`max ${model.maxTokens}`);
      return parts.length > 0 ? `${model.provider}/${model.model} (${parts.join(' · ')})` : `${model.provider}/${model.model}`;
    }

    /**
     * 判断阶段会话能否打开（详情页顶栏按钮显隐），与 RunPanel 的 stageCanOpen 推导保持一致：
     * 最新 attempt 已有 session、未处于 create 失败相位、stage.sessionIds 包含该 session、
     * stage 状态不是 pending/creating。仍使用本地推导而不读取 actions.openSession。
     */
    function stageCanOpenSession(detail: WorkflowRunDetail | null, stageId: string): boolean {
      if (!detail) return false;
      const stage = detail.run.stages[stageId];
      if (!stage) return false;
      const attempts = stage.attemptRecords || [];
      const attempt = attempts.length > 0 ? attempts[attempts.length - 1] : null;
      if (!attempt || !attempt.sessionId || attempt.failure?.phase === 'create') return false;
      return (stage.sessionIds || []).includes(attempt.sessionId) && !['pending', 'creating'].includes(stage.status);
    }

    // -------------------------------------------------------------------------
    // 原创猫工位内联 SVG（CatWorkstation）
    // -------------------------------------------------------------------------
    // 视觉说明：黑猫坐在白色办公椅上，面前是白色办公桌、键盘与蓝色显示器，脖子上有
    // 随状态变色的项圈和金色铃铛；旁边有绿植与冒热气的咖啡杯。全部图形由本文件用
    // SVG 图元原创绘制（不引用外部图片/字体/图标库），颜色为固定的暖色 mini office
    // 调色板，保证在浅色与深色画布上都清晰。姿态由 CatPose 驱动（至少 9 种）：
    //   idle（待运行/排队/打盹 zzz）、work（敲键盘 + 终端进度）、review（抱纸审查 +
    //   浏览器扫描线）、approval（抬头等待 + 审批时钟气泡）、paused（后仰暂停符号）、
    //   retry（打盹 + 重试闹钟）、cancelled（收工 + 停止符）、success（庆祝 + 绿勾星光）、
    //   alert（警觉 + 红屏警告）。
    // 无障碍：整个 SVG 使用 aria-hidden，状态语义完全由节点文字徽章/flag 与 aria-label
    // 承担。动效只使用轻量 CSS 动画类（见 CSS 的 .dsh-workflow-cat-*），在
    // prefers-reduced-motion: reduce 下被统一关闭；SVG gradient/clipPath 的 id 通过
    // uid 参数按节点隔离，避免多个节点同时渲染时 id 冲突。

    /** 每种姿态的固定插画调色板（项圈、显示器渐变、暖光、强调色）。 */
    const CAT_PALETTES: Record<CatPose, { collar: string; screenA: string; screenB: string; glow: string; accent: string }> = {
      idle: { collar: '#7cc4f8', screenA: '#35588f', screenB: '#1f3558', glow: '#ffd9a8', accent: '#8fb7ef' },
      work: { collar: '#fbbf24', screenA: '#3b82f6', screenB: '#1d4ed8', glow: '#ffd7a8', accent: '#60a5fa' },
      review: { collar: '#c084fc', screenA: '#6366f1', screenB: '#312e81', glow: '#e3d5ff', accent: '#a78bfa' },
      approval: { collar: '#fb923c', screenA: '#8b5cf6', screenB: '#4c1d95', glow: '#ffe0b8', accent: '#fbbf24' },
      paused: { collar: '#a5b4fc', screenA: '#475569', screenB: '#1e293b', glow: '#fde6c4', accent: '#94a3b8' },
      retry: { collar: '#fcd34d', screenA: '#d97706', screenB: '#78350f', glow: '#ffe3b0', accent: '#f59e0b' },
      cancelled: { collar: '#cbd5e1', screenA: '#475569', screenB: '#1f2937', glow: '#f5e3c8', accent: '#94a3b8' },
      success: { collar: '#4ade80', screenA: '#10b981', screenB: '#047857', glow: '#ffe8b5', accent: '#34d399' },
      alert: { collar: '#f87171', screenA: '#ef4444', screenB: '#7f1d1d', glow: '#ffd6c9', accent: '#f87171' },
    };

    /** CatWorkstation 的 props：pose 决定姿态/屏幕内容，uid 用于隔离 SVG defs 的 id。 */
    interface CatWorkstationProps {
      pose: CatPose;
      uid: string;
    }

    /**
     * 原创黑猫工位场景（viewBox 0 0 400 300）。绘制顺序：墙面/挂钟/地毯 → 白椅靠背 →
     * 猫尾/身体/头（含耳朵、眼睛、项圈、铃铛） → 办公桌/桌腿 → 椅脚 → 显示器（屏幕内容
     * 按姿态绘制并裁剪在屏幕圆角内） → 键盘/绿植/咖啡 → 前爪与持物（手臂在桌面上方） →
     * 漂浮状态图形（zzz、审批/暂停/重试/停止/警告气泡、庆祝星光）。
     * 这是纯展示组件：无状态、无事件、无网络请求，所有动画由 CSS 类驱动。
     */
    function CatWorkstation(props: CatWorkstationProps): ReactElement {
      const pose = props.pose;
      const palette = CAT_PALETTES[pose];
      const uid = String(props.uid || 'scene').replace(/[^a-zA-Z0-9_-]/g, '-');
      const wallId = `wf-cat-wall-${uid}`;
      const glowId = `wf-cat-glow-${uid}`;
      const screenId = `wf-cat-screen-${uid}`;
      const deskId = `wf-cat-desk-${uid}`;
      const screenClipId = `wf-cat-screenclip-${uid}`;

      // —— 头部姿态与眼睛/嘴型 ——
      const headTransform: Record<CatPose, string> = {
        idle: 'translate(3 19) rotate(8 166 150)',
        work: 'translate(0 0)',
        review: 'translate(2 4) rotate(4 166 145)',
        approval: 'translate(-1 -5) rotate(-5 166 140)',
        paused: 'translate(2 2) rotate(6 166 145)',
        retry: 'translate(3 18) rotate(8 166 150)',
        cancelled: 'translate(3 16) rotate(8 166 150)',
        success: 'translate(0 -4) rotate(-2 166 140)',
        alert: 'translate(-1 -3) rotate(-2 166 140)',
      };
      const tailPaths: Record<CatPose, string> = {
        idle: 'M146 198 C116 207 101 188 114 170',
        work: 'M146 198 C114 209 98 190 108 170',
        review: 'M146 198 C118 206 104 190 114 174',
        approval: 'M146 198 C117 204 103 187 114 172',
        paused: 'M146 199 C120 213 100 199 108 183',
        retry: 'M146 198 C116 207 101 189 114 172',
        cancelled: 'M146 200 C119 212 103 200 110 186',
        success: 'M147 197 C118 200 105 176 122 157',
        alert: 'M146 198 C115 211 99 199 106 182',
      };

      /** 睁开的猫眼：黄绿色虹膜 + 竖瞳 + 高光；lookX/lookY 控制视线，rx/ry 控制大小。 */
      const openEye = (key: string, cx: number, cy: number, lookX: number, lookY: number, rx: number, ry: number): ReactElement => h('g', { key },
        h('ellipse', { cx, cy, rx, ry, fill: '#d9f28c' }),
        h('ellipse', { cx: cx + lookX, cy: cy + lookY, rx: Math.max(1.8, rx * 0.38), ry: Math.max(2.8, ry * 0.72), fill: '#15141a' }),
        h('circle', { cx: cx - rx * 0.32, cy: cy - ry * 0.42, r: 1.25, fill: '#fffdf5', opacity: 0.95 }),
      );
      const eyes: ReactElement[] = [];
      if (pose === 'success') {
        eyes.push(
          h('path', { key: 'eye-l', d: 'M148 139 Q154.5 131 161 139', fill: 'none', stroke: '#f3eadf', strokeWidth: 2.3, strokeLinecap: 'round' }),
          h('path', { key: 'eye-r', d: 'M170 139 Q176.5 131 183 139', fill: 'none', stroke: '#f3eadf', strokeWidth: 2.3, strokeLinecap: 'round' }),
        );
      } else if (pose === 'idle' || pose === 'retry' || pose === 'cancelled') {
        eyes.push(
          h('path', { key: 'eye-l', d: 'M148.5 138 Q154.5 143 160.5 138', fill: 'none', stroke: '#f3eadf', strokeWidth: 2.1, strokeLinecap: 'round' }),
          h('path', { key: 'eye-r', d: 'M170.5 138 Q176.5 143 182.5 138', fill: 'none', stroke: '#f3eadf', strokeWidth: 2.1, strokeLinecap: 'round' }),
        );
      } else if (pose === 'paused') {
        eyes.push(
          h('path', { key: 'eye-l', d: 'M148 137 Q154.5 142 161 137', fill: 'none', stroke: '#f3eadf', strokeWidth: 2.1, strokeLinecap: 'round' }),
          h('path', { key: 'eye-r', d: 'M170 137 Q176.5 142 183 137', fill: 'none', stroke: '#f3eadf', strokeWidth: 2.1, strokeLinecap: 'round' }),
          h('circle', { key: 'eye-l-dot', cx: 155.5, cy: 140, r: 1.5, fill: '#f3eadf', opacity: 0.8 }),
          h('circle', { key: 'eye-r-dot', cx: 176, cy: 140, r: 1.5, fill: '#f3eadf', opacity: 0.8 }),
        );
      } else if (pose === 'alert') {
        eyes.push(
          openEye('eye-l', 154.5, 137, 0, 0, 7, 8.4),
          openEye('eye-r', 176.5, 137, 0, 0, 7, 8.4),
          h('path', { key: 'brow-l', d: 'M146.5 125 L161 128.5', fill: 'none', stroke: '#f3eadf', strokeWidth: 2, strokeLinecap: 'round' }),
          h('path', { key: 'brow-r', d: 'M170 128.5 L184.5 125', fill: 'none', stroke: '#f3eadf', strokeWidth: 2, strokeLinecap: 'round' }),
        );
      } else if (pose === 'approval') {
        eyes.push(
          openEye('eye-l', 154.5, 136, 0, -2.2, 6.4, 7.6),
          openEye('eye-r', 176.5, 136, 0, -2.2, 6.4, 7.6),
          h('path', { key: 'brow-l', d: 'M147 125 Q154 120 161 123.5', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.8, strokeLinecap: 'round' }),
          h('path', { key: 'brow-r', d: 'M170 123.5 Q177 120 184 125', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.8, strokeLinecap: 'round' }),
        );
      } else if (pose === 'review') {
        eyes.push(
          openEye('eye-l', 154.5, 137.5, 1.2, 2.2, 5.8, 6.6),
          openEye('eye-r', 176.5, 137.5, 1.2, 2.2, 5.8, 6.6),
          h('path', { key: 'brow-l', d: 'M148 126 Q154.5 123.5 160 126', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.7, strokeLinecap: 'round' }),
          h('path', { key: 'brow-r', d: 'M171 126 Q176.5 123.5 183 126', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.7, strokeLinecap: 'round' }),
        );
      } else {
        // work：专注看向右侧显示器。
        eyes.push(
          openEye('eye-l', 154.5, 137, 2.4, 0.6, 5.8, 6.8),
          openEye('eye-r', 176.5, 137, 2.4, 0.6, 5.8, 6.8),
          h('path', { key: 'brow-l', d: 'M148 125.5 Q154.5 123 160 125.5', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.7, strokeLinecap: 'round' }),
          h('path', { key: 'brow-r', d: 'M171 125.5 Q176.5 123 183 125.5', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.7, strokeLinecap: 'round' }),
        );
      }
      const mouth: ReactElement[] = [];
      if (pose === 'success') {
        mouth.push(
          h('path', { key: 'smile', d: 'M156 154 Q165 165 174 154', fill: 'none', stroke: '#f3eadf', strokeWidth: 2, strokeLinecap: 'round' }),
          h('path', { key: 'tongue', d: 'M161 158 Q165 164 169 158 Z', fill: '#f38f8f', opacity: 0.95 }),
        );
      } else if (pose === 'alert') {
        mouth.push(
          h('ellipse', { key: 'mouth', cx: 165, cy: 156.5, rx: 3.2, ry: 3.8, fill: '#2a1f25', stroke: '#f3eadf', strokeWidth: 1.3, opacity: 0.9 }),
        );
      } else if (pose === 'idle' || pose === 'retry' || pose === 'cancelled') {
        mouth.push(
          h('path', { key: 'mouth', d: 'M160 154 Q165 158 170 154', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.7, strokeLinecap: 'round' }),
        );
      } else {
        mouth.push(
          h('path', { key: 'mouth-l', d: 'M165 152 Q161 157 157 154', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.6, strokeLinecap: 'round' }),
          h('path', { key: 'mouth-r', d: 'M165 152 Q169 157 173 154', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.6, strokeLinecap: 'round' }),
        );
      }

      // —— 耳朵：alert 时压平，其余保持竖立；内耳用暖粉 ——
      const ears: ReactElement[] = pose === 'alert'
        ? [
          h('path', { key: 'ear-l', d: 'M136 130 C126 121 126 109 133 101 C145 103 154 109 160 117 Z', fill: '#23222b' }),
          h('path', { key: 'ear-l-in', d: 'M140 123 C135 116 135 109 139 105 C145 108 149 112 152 117 Z', fill: '#e99a94' }),
          h('path', { key: 'ear-r', d: 'M172 117 C180 107 190 101 199 103 C202 115 197 127 190 132 Z', fill: '#23222b' }),
          h('path', { key: 'ear-r-in', d: 'M178 117 C183 111 188 107 193 106 C194 113 191 120 187 125 Z', fill: '#e99a94' }),
        ]
        : [
          h('path', { key: 'ear-l', d: 'M137 124 C132 108 137 93 147 86 C155 94 159 105 160 114 Z', fill: '#23222b' }),
          h('path', { key: 'ear-l-in', d: 'M143 116 C141 105 144 97 148 93 C152 99 154 106 155 113 Z', fill: '#f0a6a0' }),
          h('path', { key: 'ear-r', d: 'M170 113 C174 100 182 90 190 86 C197 96 197 112 192 126 Z', fill: '#23222b' }),
          h('path', { key: 'ear-r-in', d: 'M176 113 C179 103 184 97 188 94 C190 101 189 110 187 118 Z', fill: '#f0a6a0' }),
        ];

      // —— 头部组：项圈在头下方（会被下巴部分遮挡），铃铛最后绘制保证可见 ——
      const headGroup = h('g', { key: 'head', transform: headTransform[pose] },
        h('path', { key: 'collar', d: 'M137 158 C148 177 182 177 193 158', fill: 'none', stroke: palette.collar, strokeWidth: 8.5, strokeLinecap: 'round' }),
        h('path', { key: 'collar-shine', d: 'M144 163 C153 172 176 172 186 163', fill: 'none', stroke: '#ffffff', strokeWidth: 1.5, strokeLinecap: 'round', opacity: 0.36 }),
        ears,
        h('ellipse', { key: 'skull', cx: 165, cy: 138, rx: 34, ry: 30.5, fill: '#22212a' }),
        h('path', { key: 'skull-shine', d: 'M143 122 C149 111 161 106 173 107', fill: 'none', stroke: '#3b3948', strokeWidth: 2.2, strokeLinecap: 'round', opacity: 0.55 }),
        // 脸颊绒毛
        h('path', { key: 'cheek-l', d: 'M132 143 L125 147 L132 149 Z', fill: '#22212a' }),
        h('path', { key: 'cheek-r', d: 'M198 143 L205 147 L198 149 Z', fill: '#22212a' }),
        eyes,
        h('path', { key: 'nose', d: 'M160.5 147 Q165 144.2 169.5 147 Q168 152.2 165 152.4 Q162 152.2 160.5 147 Z', fill: '#f08e8e' }),
        mouth,
        h('g', { key: 'whiskers', fill: 'none', stroke: '#f3eadf', strokeWidth: 1.15, strokeLinecap: 'round', opacity: 0.66 },
          h('path', { d: 'M137 146 L118 142' }),
          h('path', { d: 'M137 151 L116 153' }),
          h('path', { d: 'M193 146 L212 142' }),
          h('path', { d: 'M193 151 L214 153' }),
        ),
        h('circle', { key: 'bell', cx: 165, cy: 174.5, r: 5.6, fill: '#ffd166', stroke: '#b57e1a', strokeWidth: 1.4 }),
        h('path', { key: 'bell-slit', d: 'M162.4 174.2 H167.6', fill: 'none', stroke: '#a56d13', strokeWidth: 1.2, strokeLinecap: 'round' }),
        h('circle', { key: 'bell-clapper', cx: 165, cy: 177.2, r: 1.25, fill: '#a56d13' }),
      );

      // —— 显示器屏幕内容（坐标位于 256..338 × 100..184，被圆角 clipPath 裁剪） ——
      const screen: ReactElement[] = [];
      const codeLine = (key: string, x: number, y: number, width: number, fill: string, opacity = 1): ReactElement =>
        h('rect', { key, x, y, width, height: 4, rx: 2, fill, opacity });
      if (pose === 'idle') {
        screen.push(
          h('circle', { key: 'standby-ring', cx: 297, cy: 140, r: 25, fill: '#ffffff', opacity: 0.07 }),
          h('path', { key: 'moon', d: 'M302 122 A15 15 0 1 0 310 144 A11.5 11.5 0 1 1 302 122 Z', fill: '#dbeafe', opacity: 0.92 }),
          h('circle', { key: 'sd1', cx: 277, cy: 162, r: 2.6, fill: '#c7dcff', className: 'dsh-workflow-cat-pulse-soft' }),
          h('circle', { key: 'sd2', cx: 297, cy: 162, r: 2.6, fill: '#c7dcff', opacity: 0.7 }),
          h('circle', { key: 'sd3', cx: 317, cy: 162, r: 2.6, fill: '#c7dcff', opacity: 0.45 }),
        );
      } else if (pose === 'work') {
        screen.push(
          h('rect', { key: 'top', x: 256, y: 100, width: 82, height: 14, fill: '#0b1b36', opacity: 0.55 }),
          h('circle', { key: 'd1', cx: 263, cy: 107, r: 1.7, fill: '#f87171' }),
          h('circle', { key: 'd2', cx: 269, cy: 107, r: 1.7, fill: '#fbbf24' }),
          h('circle', { key: 'd3', cx: 275, cy: 107, r: 1.7, fill: '#34d399' }),
          h('rect', { key: 'prompt-cursor', x: 264, y: 122, width: 7, height: 4, rx: 2, fill: '#a7f3d0', className: 'dsh-workflow-cat-cursor' }),
          codeLine('l1', 264, 130, 42, '#93c5fd'),
          codeLine('l2', 270, 139, 36, '#fde68a'),
          codeLine('l3', 264, 148, 48, '#bfdbfe'),
          codeLine('l4', 264, 157, 28, '#86efac'),
          h('rect', { key: 'track', x: 264, y: 169, width: 66, height: 6, rx: 3, fill: '#ffffff', opacity: 0.16 }),
          h('rect', { key: 'bar', x: 264, y: 169, width: 66, height: 6, rx: 3, fill: '#bfdbfe', className: 'dsh-workflow-cat-progress' }),
          h('rect', { key: 'scan', x: 256, y: 102, width: 82, height: 10, fill: '#ffffff', opacity: 0.1, className: 'dsh-workflow-cat-scan' }),
        );
      } else if (pose === 'review') {
        screen.push(
          h('rect', { key: 'chrome', x: 256, y: 100, width: 82, height: 15, fill: '#141438', opacity: 0.55 }),
          h('circle', { key: 'd1', cx: 263, cy: 107.5, r: 1.7, fill: '#f87171' }),
          h('circle', { key: 'd2', cx: 269, cy: 107.5, r: 1.7, fill: '#fbbf24' }),
          h('circle', { key: 'd3', cx: 275, cy: 107.5, r: 1.7, fill: '#34d399' }),
          h('rect', { key: 'url', x: 282, y: 104, width: 49, height: 7, rx: 3.5, fill: '#ffffff', opacity: 0.18 }),
          codeLine('l1', 264, 124, 24, '#c4b5fd'),
          codeLine('l2', 270, 133, 40, '#e0e7ff'),
          codeLine('l3', 264, 142, 34, '#93c5fd'),
          codeLine('l4', 270, 151, 44, '#e0e7ff'),
          codeLine('l5', 264, 160, 24, '#86efac'),
          codeLine('l6', 264, 169, 36, '#c4b5fd', 0.8),
          h('rect', { key: 'scan', x: 256, y: 102, width: 82, height: 11, fill: '#c4b5fd', opacity: 0.34, className: 'dsh-workflow-cat-scan' }),
          h('circle', { key: 'magnifier', cx: 315, cy: 160, r: 9, fill: '#172554', fillOpacity: 0.35, stroke: '#ffffff', strokeWidth: 2, opacity: 0.94 }),
          h('path', { key: 'magnifier-handle', d: 'M322 167 L329 174', fill: 'none', stroke: '#ffffff', strokeWidth: 2.2, strokeLinecap: 'round', opacity: 0.94 }),
        );
      } else if (pose === 'approval') {
        screen.push(
          h('rect', { key: 'glow', x: 258, y: 108, width: 78, height: 68, rx: 10, fill: 'none', stroke: '#fbbf24', strokeWidth: 2, opacity: 0.55, className: 'dsh-workflow-cat-pulse-soft' }),
          h('rect', { key: 'card', x: 263, y: 114, width: 68, height: 56, rx: 7, fill: '#fffdf7', opacity: 0.96 }),
          h('circle', { key: 'clock', cx: 281, cy: 137, r: 10, fill: 'none', stroke: '#f59e0b', strokeWidth: 2.4 }),
          h('path', { key: 'clock-hands', d: 'M281 131 V137 L286 140', fill: 'none', stroke: '#d97706', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('rect', { key: 'tl1', x: 296, y: 128, width: 26, height: 4, rx: 2, fill: '#c4b5fd' }),
          h('rect', { key: 'tl2', x: 296, y: 137, width: 20, height: 4, rx: 2, fill: '#ddd6fe' }),
          h('rect', { key: 'tl3', x: 296, y: 146, width: 24, height: 4, rx: 2, fill: '#ddd6fe' }),
          h('rect', { key: 'btn-ok', x: 280, y: 156, width: 22, height: 9, rx: 4.5, fill: '#34d399' }),
          h('rect', { key: 'btn-no', x: 306, y: 156, width: 20, height: 9, rx: 4.5, fill: '#f87171', opacity: 0.92 }),
        );
      } else if (pose === 'paused') {
        screen.push(
          h('rect', { key: 'dim', x: 256, y: 100, width: 82, height: 84, fill: '#0f172a', opacity: 0.32 }),
          h('rect', { key: 'pause-l', x: 284, y: 124, width: 11, height: 34, rx: 4, fill: '#e2e8f0' }),
          h('rect', { key: 'pause-r', x: 303, y: 124, width: 11, height: 34, rx: 4, fill: '#e2e8f0' }),
          h('path', { key: 'line', d: 'M278 170 H316', fill: 'none', stroke: '#94a3b8', strokeWidth: 2.4, strokeLinecap: 'round', opacity: 0.65 }),
        );
      } else if (pose === 'retry') {
        screen.push(
          h('rect', { key: 'chrome', x: 256, y: 100, width: 82, height: 14, fill: '#3a1d05', opacity: 0.45 }),
          h('circle', { key: 'd1', cx: 264, cy: 107, r: 1.7, fill: '#fde68a' }),
          h('rect', { key: 'tl1', x: 272, y: 105, width: 32, height: 4, rx: 2, fill: '#fde68a', opacity: 0.8 }),
          h('g', { key: 'retry-arc', className: 'dsh-workflow-cat-retry' },
            h('circle', { cx: 297, cy: 141, r: 17, fill: 'none', stroke: '#fde68a', strokeWidth: 3, strokeLinecap: 'round', strokeDasharray: '80 27' }),
            h('path', { d: 'M309 122 L317 131 L306 134 Z', fill: '#fde68a' }),
          ),
          codeLine('l1', 272, 168, 34, '#fde68a', 0.8),
          codeLine('l2', 272, 176, 22, '#fcd34d', 0.55),
        );
      } else if (pose === 'cancelled') {
        screen.push(
          h('rect', { key: 'dim', x: 256, y: 100, width: 82, height: 84, fill: '#0f172a', opacity: 0.35 }),
          h('rect', { key: 'stop', x: 287, y: 129, width: 20, height: 20, rx: 5, fill: 'none', stroke: '#e2e8f0', strokeWidth: 3.4 }),
          h('path', { key: 'line', d: 'M280 172 H314', fill: 'none', stroke: '#94a3b8', strokeWidth: 2.4, strokeLinecap: 'round', opacity: 0.65 }),
        );
      } else if (pose === 'success') {
        screen.push(
          h('circle', { key: 'glow', cx: 298, cy: 141, r: 27, fill: '#ffffff', opacity: 0.14 }),
          h('path', { key: 'check', d: 'M278 142 L292 156 L320 126', fill: 'none', stroke: '#ffffff', strokeWidth: 6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('circle', { key: 'p1', cx: 269, cy: 118, r: 2.2, fill: '#ffffff', opacity: 0.8 }),
          h('circle', { key: 'p2', cx: 324, cy: 150, r: 1.8, fill: '#fef3c7', opacity: 0.9 }),
          h('circle', { key: 'p3', cx: 317, cy: 110, r: 1.6, fill: '#ffffff', opacity: 0.7 }),
        );
      } else if (pose === 'alert') {
        screen.push(
          h('g', { key: 'alert-group', className: 'dsh-workflow-cat-flicker' },
            h('path', { d: 'M297 120 L317 157 H277 Z', fill: '#fef3c7', stroke: '#fde68a', strokeWidth: 2, strokeLinejoin: 'round' }),
            h('rect', { x: 295.2, y: 132, width: 3.6, height: 12, rx: 1.8, fill: '#dc2626' }),
            h('circle', { cx: 297, cy: 150.2, r: 2.3, fill: '#dc2626' }),
          ),
          h('rect', { key: 'hazard1', x: 260, y: 106, width: 14, height: 3, rx: 1.5, fill: '#fecaca', opacity: 0.8 }),
          h('rect', { key: 'hazard2', x: 278, y: 106, width: 8, height: 3, rx: 1.5, fill: '#fecaca', opacity: 0.55 }),
        );
      }

      // —— 前爪/手臂与持物（绘制在桌面之上，保证爪子搭在键盘/桌沿） ——
      const fore: ReactElement[] = [];
      const arm = (key: string, d: string): ReactElement => h('path', { key, d, fill: 'none', stroke: '#22212a', strokeWidth: 11, strokeLinecap: 'round' });
      const paw = (key: string, cx: number, cy: number, rx = 9, ry = 7.2, rotate?: number, className?: string): ReactElement =>
        h('ellipse', { key, cx, cy, rx, ry, fill: '#22212a', transform: rotate === undefined ? undefined : `rotate(${rotate} ${cx} ${cy})`, className });
      if (pose === 'work') {
        fore.push(
          arm('arm-l', 'M183 185 C187 195 193 201 200 202'),
          arm('arm-r', 'M190 183 C199 192 207 198 217 200'),
          paw('paw-l', 200, 202, 9, 7.2, undefined, 'dsh-workflow-cat-paw-a'),
          paw('paw-r', 218, 200, 9, 7.2, undefined, 'dsh-workflow-cat-paw-b'),
          h('g', { key: 'tap-marks', fill: 'none', stroke: '#d7b06b', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.6 },
            h('path', { d: 'M181 186 L175 181' }),
            h('path', { d: 'M187 176 L182 171' }),
          ),
        );
      } else if (pose === 'review') {
        fore.push(
          h('g', { key: 'paper', transform: 'rotate(-7 226 165)' },
            h('rect', { x: 200, y: 136, width: 56, height: 64, rx: 5, fill: '#fffdf8', stroke: '#d9cfbf', strokeWidth: 1.6 }),
            h('rect', { x: 208, y: 144, width: 26, height: 4, rx: 2, fill: '#c4b5fd' }),
            h('rect', { x: 207, y: 153, width: 36, height: 3, rx: 1.5, fill: '#d8d0c3' }),
            h('rect', { x: 207, y: 160, width: 28, height: 3, rx: 1.5, fill: '#d8d0c3' }),
            h('rect', { x: 207, y: 167, width: 34, height: 3, rx: 1.5, fill: '#d8d0c3' }),
            h('path', { d: 'M230 184 L236 190 L247 178', fill: 'none', stroke: '#10b981', strokeWidth: 3.2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          ),
          arm('arm-l', 'M183 184 C190 189 197 188 204 180'),
          arm('arm-r', 'M192 180 C202 175 212 168 220 164'),
          paw('paw-l', 205, 180, 9, 7, -22),
          paw('paw-r', 221, 163, 9, 7, -22),
        );
      } else if (pose === 'approval') {
        fore.push(
          arm('arm-l', 'M184 186 C187 196 192 200 198 201'),
          arm('arm-r', 'M191 184 C196 194 201 199 207 201'),
          paw('paw-l', 197, 202, 8.6, 6.8),
          paw('paw-r', 208, 202, 8.6, 6.8),
        );
      } else if (pose === 'paused') {
        fore.push(
          arm('arm-l', 'M184 186 C187 196 191 201 196 202'),
          arm('arm-r', 'M191 185 C196 195 201 200 207 202'),
          paw('paw-l', 195, 203, 8.8, 6.8),
          paw('paw-r', 207, 203, 8.8, 6.8),
        );
      } else if (pose === 'success') {
        fore.push(
          arm('arm-l', 'M184 188 C187 197 192 201 198 203'),
          arm('arm-r', 'M188 182 C197 172 206 160 214 149'),
          paw('paw-l', 198, 203, 8.8, 7),
          paw('paw-r', 217, 146, 9, 7.4, -28),
        );
      } else if (pose === 'alert') {
        fore.push(
          arm('arm-l', 'M183 185 C187 195 193 200 199 202'),
          arm('arm-r', 'M190 183 C198 192 206 198 215 201'),
          paw('paw-l', 199, 202, 9, 7.2),
          paw('paw-r', 216, 201, 9, 7.2),
        );
      } else {
        // idle / retry / cancelled：前爪收在桌沿，呈趴睡/休息姿态。
        fore.push(
          paw('paw-l', 187, 203, 8.4, 5.6),
          paw('paw-r', 201, 203, 8.4, 5.6),
        );
      }

      // —— 漂浮状态图形：不同状态一眼可辨，纯装饰（aria-hidden 已在 svg 上） ——
      const fx: ReactElement[] = [];
      const zzz = (key: string, x: number, y: number, scale: number, className: string): ReactElement =>
        h('g', { key, transform: `translate(${x} ${y}) scale(${scale})` },
          h('path', { d: 'M0 0 H10 L0 10 H10', fill: 'none', stroke: '#8ea2c4', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', className }));
      if (pose === 'idle') {
        fx.push(
          zzz('z1', 214, 96, 0.7, 'dsh-workflow-cat-zzz'),
          zzz('z2', 226, 82, 0.95, 'dsh-workflow-cat-zzz dsh-workflow-cat-zzz--2'),
          zzz('z3', 240, 66, 1.2, 'dsh-workflow-cat-zzz dsh-workflow-cat-zzz--3'),
        );
      } else if (pose === 'retry') {
        fx.push(
          zzz('z1', 214, 96, 0.62, 'dsh-workflow-cat-zzz'),
          zzz('z2', 226, 84, 0.86, 'dsh-workflow-cat-zzz dsh-workflow-cat-zzz--2'),
          h('g', { key: 'retry-bubble' },
            h('circle', { cx: 226, cy: 70, r: 17, fill: '#fffdf8', stroke: '#d97706', strokeWidth: 2.2 }),
            h('g', { className: 'dsh-workflow-cat-retry dsh-workflow-cat-retry--bubble' },
              h('circle', { cx: 226, cy: 70, r: 9, fill: 'none', stroke: '#d97706', strokeWidth: 2.2, strokeLinecap: 'round', strokeDasharray: '42 15' }),
              h('path', { d: 'M232 60 L237 66 L230 68 Z', fill: '#d97706' }),
            ),
          ),
        );
      } else if (pose === 'approval') {
        fx.push(
          h('g', { key: 'approval-bubble' },
            h('circle', { cx: 225, cy: 70, r: 22, fill: '#fbbf24', opacity: 0.22, className: 'dsh-workflow-cat-pulse-ring' }),
            h('circle', { cx: 225, cy: 70, r: 17, fill: '#fffdf8', stroke: '#f59e0b', strokeWidth: 2.2 }),
            h('circle', { cx: 225, cy: 70, r: 9, fill: 'none', stroke: '#f59e0b', strokeWidth: 2 }),
            h('path', { d: 'M225 64 V70 L229.5 72.6', fill: 'none', stroke: '#d97706', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          ),
          h('circle', { key: 'trail1', cx: 202, cy: 102, r: 2.2, fill: '#fbbf24' }),
          h('circle', { key: 'trail2', cx: 209, cy: 94, r: 3, fill: '#fbbf24' }),
        );
      } else if (pose === 'paused') {
        fx.push(
          h('g', { key: 'pause-bubble' },
            h('circle', { cx: 226, cy: 72, r: 17, fill: '#f8fafc', stroke: '#94a3b8', strokeWidth: 2.2 }),
            h('rect', { x: 219.5, y: 65, width: 4.5, height: 14, rx: 2, fill: '#64748b' }),
            h('rect', { x: 228, y: 65, width: 4.5, height: 14, rx: 2, fill: '#64748b' }),
          ),
        );
      } else if (pose === 'cancelled') {
        fx.push(
          h('g', { key: 'cancelled-bubble' },
            h('circle', { cx: 226, cy: 72, r: 17, fill: '#f1f5f9', stroke: '#94a3b8', strokeWidth: 2.2 }),
            h('rect', { x: 219.5, y: 65.5, width: 13, height: 13, rx: 3, fill: 'none', stroke: '#64748b', strokeWidth: 2.4 }),
          ),
        );
      } else if (pose === 'success') {
        const star = (key: string, x: number, y: number, scale: number, color: string, className: string): ReactElement =>
          h('g', { key, transform: `translate(${x} ${y}) scale(${scale})` },
            h('path', { d: 'M0 -7 L2 -2 L7 0 L2 2 L0 7 L-2 2 L-7 0 L-2 -2 Z', fill: color, className }));
        fx.push(
          star('sp1', 226, 70, 1.15, '#fbbf24', 'dsh-workflow-cat-spark'),
          star('sp2', 112, 80, 0.82, '#34d399', 'dsh-workflow-cat-spark dsh-workflow-cat-spark--2'),
          star('sp3', 244, 116, 0.7, '#f472b6', 'dsh-workflow-cat-spark dsh-workflow-cat-spark--3'),
          star('sp4', 126, 148, 0.62, '#fbbf24', 'dsh-workflow-cat-spark dsh-workflow-cat-spark--4'),
          h('circle', { key: 'cf1', cx: 206, cy: 92, r: 2.4, fill: '#34d399', opacity: 0.8 }),
          h('circle', { key: 'cf2', cx: 238, cy: 96, r: 2, fill: '#f472b6', opacity: 0.75 }),
        );
      } else if (pose === 'alert') {
        fx.push(
          h('g', { key: 'alert-bubble', className: 'dsh-workflow-cat-alert' },
            h('circle', { cx: 226, cy: 70, r: 18, fill: '#fee2e2', stroke: '#ef4444', strokeWidth: 2.2 }),
            h('rect', { x: 223.7, y: 59, width: 4.6, height: 14.5, rx: 2.3, fill: '#ef4444' }),
            h('circle', { cx: 226, cy: 79.2, r: 2.7, fill: '#ef4444' }),
          ),
          h('g', { key: 'alert-lines', fill: 'none', stroke: '#ef4444', strokeWidth: 2.2, strokeLinecap: 'round', opacity: 0.7 },
            h('path', { d: 'M127 118 L117 112' }),
            h('path', { d: 'M131 108 L124 100' }),
            h('path', { d: 'M204 114 L212 107' }),
          ),
        );
      }

      return h('svg', {
        className: 'dsh-workflow-cat-scene-svg', viewBox: '0 0 400 300', 'aria-hidden': 'true',
        focusable: 'false', preserveAspectRatio: 'xMidYMid slice',
      },
        h('defs', null,
          h('linearGradient', { id: wallId, x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0%', stopColor: '#fff8ea' }), h('stop', { offset: '100%', stopColor: '#f3e5cf' })),
          h('linearGradient', { id: screenId, x1: '0', y1: '0', x2: '1', y2: '1' },
            h('stop', { offset: '0%', stopColor: palette.screenA }), h('stop', { offset: '100%', stopColor: palette.screenB })),
          h('linearGradient', { id: deskId, x1: '0', y1: '0', x2: '0', y2: '1' },
            h('stop', { offset: '0%', stopColor: '#fffefb' }), h('stop', { offset: '100%', stopColor: '#f1e9dc' })),
          h('radialGradient', { id: glowId, cx: '50%', cy: '55%', r: '55%' },
            h('stop', { offset: '0%', stopColor: palette.glow, stopOpacity: 0.95 }),
            h('stop', { offset: '100%', stopColor: palette.glow, stopOpacity: 0 })),
          h('clipPath', { id: screenClipId }, h('rect', { x: 256, y: 100, width: 82, height: 84, rx: 7 })),
        ),
        // 墙面、暖光、挂钟与地毯
        h('g', { key: 'room' },
          h('rect', { x: 0, y: 0, width: 400, height: 300, fill: `url(#${wallId})` }),
          h('circle', { cx: 160, cy: 150, r: 124, fill: `url(#${glowId})` }),
          h('circle', { cx: 36, cy: 142, r: 2.2, fill: '#d7c4a6', opacity: 0.5 }),
          h('circle', { cx: 362, cy: 154, r: 2, fill: '#d7c4a6', opacity: 0.45 }),
          h('circle', { cx: 346, cy: 62, r: 1.8, fill: '#d7c4a6', opacity: 0.45 }),
          h('circle', { cx: 78, cy: 72, r: 1.7, fill: '#d7c4a6', opacity: 0.4 }),
          h('rect', { x: 0, y: 254, width: 400, height: 46, fill: '#ecdcc4' }),
          h('ellipse', { cx: 178, cy: 273, rx: 128, ry: 23, fill: '#f5e8d4', stroke: '#e8d7bd', strokeWidth: 1.4 }),
          h('ellipse', { cx: 178, cy: 273, rx: 100, ry: 16, fill: 'none', stroke: '#e3d1b4', strokeWidth: 1.2, strokeDasharray: '4 5' }),
          h('circle', { cx: 52, cy: 47, r: 17, fill: '#fffaf1', stroke: '#d9c9b0', strokeWidth: 2 }),
          h('circle', { cx: 52, cy: 47, r: 13.5, fill: 'none', stroke: '#efe3d0', strokeWidth: 1 }),
          h('path', { d: 'M52 38 V47 L58 50.6', fill: 'none', stroke: '#7d6c55', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('circle', { cx: 52, cy: 47, r: 2, fill: '#7d6c55' }),
        ),
        // 白椅靠背（在猫身后）
        h('g', { key: 'chair' },
          h('rect', { x: 108, y: 92, width: 110, height: 124, rx: 32, fill: '#fffefb', stroke: '#dfd5c5', strokeWidth: 2 }),
          h('rect', { x: 118, y: 103, width: 90, height: 102, rx: 24, fill: '#f7f4ee', stroke: '#ebe3d6', strokeWidth: 1.3 }),
          h('path', { d: 'M132 118 C144 110 188 110 200 118', fill: 'none', stroke: '#ffffff', strokeWidth: 4, strokeLinecap: 'round', opacity: 0.8 }),
          h('rect', { x: 104, y: 192, width: 118, height: 20, rx: 10, fill: '#fffefb', stroke: '#dfd5c5', strokeWidth: 2 }),
        ),
        // 猫尾、身体与头
        h('g', { key: 'tail', className: pose === 'success' ? 'dsh-workflow-cat-tail dsh-workflow-cat-tail--happy' : 'dsh-workflow-cat-tail' },
          h('path', { d: tailPaths[pose], fill: 'none', stroke: '#22212a', strokeWidth: 11, strokeLinecap: 'round' }),
        ),
        h('g', { key: 'body' },
          h('path', { d: 'M143 207 C136 184 142 160 165 160 C188 160 196 183 190 207 Z', fill: '#22212a' }),
          h('path', { d: 'M158 170 C152 181 154 193 163 198 C173 193 177 180 171 170 Z', fill: '#2e2d38', opacity: 0.65 }),
        ),
        headGroup,
        // 办公桌
        h('g', { key: 'desk' },
          h('rect', { x: 94, y: 218, width: 10, height: 64, rx: 4, fill: '#f3eee5', stroke: '#dcd3c4', strokeWidth: 1.5 }),
          h('rect', { x: 322, y: 218, width: 10, height: 64, rx: 4, fill: '#f3eee5', stroke: '#dcd3c4', strokeWidth: 1.5 }),
          h('rect', { x: 74, y: 204, width: 272, height: 20, rx: 8, fill: `url(#${deskId})`, stroke: '#ded4c4', strokeWidth: 1.8 }),
          h('path', { d: 'M84 208 H336', fill: 'none', stroke: '#ffffff', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.8 }),
          h('rect', { x: 82, y: 222, width: 256, height: 6, rx: 3, fill: '#d7c9b4', opacity: 0.42 }),
        ),
        // 椅柱与脚轮（在桌面下方，保持可见）
        h('g', { key: 'chair-base' },
          h('rect', { x: 154, y: 218, width: 10, height: 38, fill: '#e9e3d9' }),
          h('rect', { x: 126, y: 253, width: 68, height: 9, rx: 4.5, fill: '#f8f5ef', stroke: '#d9d1c4', strokeWidth: 1.5 }),
          h('circle', { cx: 132, cy: 266, r: 4.5, fill: '#615b68' }),
          h('circle', { cx: 160, cy: 268, r: 4.5, fill: '#615b68' }),
          h('circle', { cx: 188, cy: 266, r: 4.5, fill: '#615b68' }),
        ),
        // 显示器
        h('g', { key: 'monitor' },
          h('ellipse', { cx: 297, cy: 207, rx: 58, ry: 7, fill: palette.accent, opacity: 0.16 }),
          h('rect', { x: 288, y: 184, width: 18, height: 16, fill: '#e6ebf3' }),
          h('rect', { x: 270, y: 197, width: 54, height: 7, rx: 3.5, fill: '#f2f5fa', stroke: '#d4dbe6', strokeWidth: 1 }),
          h('rect', { x: 250, y: 94, width: 94, height: 98, rx: 11, fill: '#233048', stroke: '#182136', strokeWidth: 2 }),
          h('rect', { x: 256, y: 100, width: 82, height: 84, rx: 7, fill: `url(#${screenId})` }),
          h('g', { key: 'screen-content', clipPath: `url(#${screenClipId})` }, screen),
          h('path', { key: 'glare', d: 'M258 101 L282 101 L266 183 L256 183 Z', fill: '#ffffff', opacity: 0.06 }),
          h('circle', { key: 'led', cx: 333, cy: 187, r: 1.7, fill: '#9fe3b6' }),
        ),
        // 键盘（白色，猫爪搭在上方）
        h('g', { key: 'keyboard' },
          h('rect', { x: 184, y: 204, width: 82, height: 14, rx: 4, fill: '#fffdf9', stroke: '#d9d0c0', strokeWidth: 1.3 }),
          ...Array.from({ length: 9 }, (_, index) => h('rect', { key: `k1-${index}`, x: 188 + index * 8.4, y: 207, width: 5.4, height: 3, rx: 1.2, fill: '#e9e2d7' })),
          ...Array.from({ length: 8 }, (_, index) => h('rect', { key: `k2-${index}`, x: 192 + index * 8.4, y: 212, width: 5.4, height: 2.8, rx: 1.2, fill: '#e9e2d7' })),
        ),
        // 绿植与咖啡杯
        h('g', { key: 'plant' },
          h('ellipse', { cx: 100, cy: 204, rx: 17, ry: 4, fill: '#7a5b3a', opacity: 0.14 }),
          h('path', { d: 'M92 184 C86 174 84 164 90 156 C97 162 100 172 100 184 Z', fill: '#6aa97c' }),
          h('path', { d: 'M101 184 C100 170 104 158 113 152 C116 162 113 176 107 185 Z', fill: '#4f9370' }),
          h('path', { d: 'M98 185 C90 180 80 177 74 180 C80 188 90 190 98 188 Z', fill: '#7fbb8f' }),
          h('path', { d: 'M94 185 H112 L108 204 H98 Z', fill: '#e6a07d', stroke: '#c98563', strokeWidth: 1.3 }),
          h('rect', { x: 91, y: 181, width: 24, height: 6, rx: 3, fill: '#f0b38f', stroke: '#c98563', strokeWidth: 1.2 }),
        ),
        h('g', { key: 'mug' },
          h('path', { d: 'M139 191 C146 191 146 201 139 201', fill: 'none', stroke: '#cfc3b0', strokeWidth: 2.4 }),
          h('rect', { x: 119, y: 188, width: 21, height: 16, rx: 4, fill: '#fffdf9', stroke: '#d4c9b8', strokeWidth: 1.5 }),
          h('ellipse', { cx: 129.5, cy: 189, rx: 9, ry: 3, fill: '#8a5a3e' }),
          h('path', { d: 'M126 184 C122 179 130 176 126 170', fill: 'none', stroke: '#cbbba7', strokeWidth: 1.7, strokeLinecap: 'round', className: 'dsh-workflow-cat-steam' }),
          h('path', { d: 'M133 184 C129 179 137 176 133 170', fill: 'none', stroke: '#cbbba7', strokeWidth: 1.7, strokeLinecap: 'round', className: 'dsh-workflow-cat-steam dsh-workflow-cat-steam--2' }),
        ),
        // 前爪/持物与漂浮状态图形
        h('g', { key: 'foreground' }, fore),
        h('g', { key: 'fx' }, fx),
      );
    }

    // -------------------------------------------------------------------------
    // 画布节点组件：锚点、猫工位节点、运行控制条与背景
    // -------------------------------------------------------------------------
    /** 工作流锚点节点（DefinitionAnchor）props：不承载会话，点击打开定义详情页。 */
    interface DefinitionAnchorProps {
      item: WorkflowDefinitionItem;
      definition: WorkflowDefinition;
      t: Translate;
      onOpen: () => void;
    }

    /**
     * 工作流锚点节点：位于阶段节点左侧/起点，展示工作流名称、id/version、校验/信任徽章、
     * 输入数量、阶段数量与说明；点击（或 Enter/Space）打开定义详情页。
     * 视觉使用宿主主题 token（玻璃质感 + 品牌渐变），与浅色猫工位卡形成层次对比。
     * 锚点为固定节点（不参与拖拽），位置由 CanvasStage 按 CANVAS_ANCHOR_POINT 固定。
     * 内部装饰 SVG（节点连线图案）aria-hidden；按钮可读名称由 aria-label 提供。
     */
    function DefinitionAnchor(props: DefinitionAnchorProps): ReactElement {
      const { item, definition, t, onOpen } = props;
      const inputCount = Object.keys(definition.inputs || {}).length;
      const stageCount = definition.stages.length;
      const name = definition.name || item.id;
      const aria = `${t('anchorEyebrow')}: ${name} — ${t('openWorkflowDetails')}`;
      return h('div', {
        className: 'dsh-workflow-anchor', role: 'button', tabIndex: 0,
        onClick: onOpen,
        onPointerDown: (event) => event.stopPropagation(),
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
            event.preventDefault();
            onOpen();
          }
        },
        'aria-label': aria,
        'data-anchor': item.id,
      },
        h('svg', { className: 'dsh-workflow-anchor-motif', viewBox: '0 0 140 120', 'aria-hidden': 'true' },
          h('path', { d: 'M26 88 C48 88 52 46 76 40 C98 35 104 68 124 68', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeDasharray: '5 6', strokeLinecap: 'round' }),
          h('rect', { x: 10, y: 74, width: 28, height: 22, rx: 8, fill: 'currentColor', opacity: 0.32 }),
          h('circle', { cx: 24, cy: 85, r: 4, fill: 'currentColor', opacity: 0.85 }),
          h('rect', { x: 63, y: 27, width: 28, height: 24, rx: 9, fill: 'currentColor', opacity: 0.5 }),
          h('circle', { cx: 77, cy: 39, r: 4.5, fill: 'currentColor', opacity: 0.95 }),
          h('rect', { x: 112, y: 56, width: 22, height: 22, rx: 8, fill: 'currentColor', opacity: 0.34 }),
          h('circle', { cx: 123, cy: 67, r: 3.6, fill: 'currentColor', opacity: 0.85 }),
        ),
        h('div', { className: 'dsh-workflow-anchor-eyebrow' },
          h('span', { className: 'dsh-workflow-anchor-eyebrow-icon' }, h(Glyph, { name: 'workflow', size: 14 })),
          h('span', null, t('anchorEyebrow')),
        ),
        h('h2', { className: 'dsh-workflow-anchor-title' }, name),
        h('div', { className: 'dsh-workflow-anchor-sub' }, `${item.id} · ${t('version')} ${definition.version}`),
        h('div', { className: 'dsh-workflow-anchor-badges' },
          h(Badge, { tone: item.ok ? 'success' : 'danger', label: item.ok ? t('valid') : t('invalid'), t }),
          item.ok ? h(Badge, { tone: item.trusted ? 'success' : 'warn', label: item.trusted ? t('trusted') : t('untrusted'), t }) : null,
        ),
        definition.description
          ? h('p', { className: 'dsh-workflow-anchor-desc' }, definition.description)
          : null,
        h('div', { className: 'dsh-workflow-anchor-stats' },
          h('div', { className: 'dsh-workflow-anchor-stat' },
            h('strong', null, String(stageCount)),
            h('span', null, t('stages')),
          ),
          h('div', { className: 'dsh-workflow-anchor-stat' },
            h('strong', null, String(inputCount)),
            h('span', null, t('inputs')),
          ),
        ),
        h('div', { className: 'dsh-workflow-anchor-foot' },
          h('span', null, item.trusted ? t('anchorTrustedCta') : t('anchorCta')),
          h('span', { 'aria-hidden': 'true' }, '→'),
        ),
      );
    }

    /**
     * 画布氛围背景：主题渐变 + 点阵（::before）+ 暗角（::after）+ 少量柔光光斑/环线。
     * 纯装饰、pointer-events: none，空态/错误态和加载态下同样渲染，保证画布始终有氛围。
     */
    function CanvasBackdrop(): ReactElement {
      return h('div', { className: 'dsh-workflow-canvas-backdrop', 'aria-hidden': 'true' },
        h('div', { className: 'dsh-workflow-backdrop-blob', 'data-glow': 'brand' }),
        h('div', { className: 'dsh-workflow-backdrop-blob', 'data-glow': 'mint' }),
        h('div', { className: 'dsh-workflow-backdrop-blob', 'data-glow': 'amber' }),
        h('div', { className: 'dsh-workflow-backdrop-ring', 'data-ring': 'a' }),
        h('div', { className: 'dsh-workflow-backdrop-ring', 'data-ring': 'b' }),
      );
    }

    /** SessionPod（阶段节点卡）props：视觉状态全部由上层派生后传入，组件本身无状态。 */
    interface SessionPodProps {
      stage: WorkflowStageDefinition;
      stageIndex: number;
      state: StageNodeState;
      sessionTitle: string;
      sessionId: string | null;
      gateLabel: string;
      gateKind: 'gate' | 'gate-passed' | 'gate-failed';
      attempts: number;
      definitionId: string;
      t: Translate;
      dragging: boolean;
      onOpen: () => void;
      onPointerDown: (event: PointerEvent) => void;
    }

    /**
     * 阶段节点卡（SessionPod）：上半部是猫工位场景（CatWorkstation），下半部是铭牌。
     * 铭牌依次展示：两位索引 + 阶段名 + 状态徽章；会话标题 `<工作流名>_<阶段名>`；
     * 角色（如有）、门禁进度（通过/总数或自动/人工数量）、尝试次数；会话短 id（title 提供
     * 完整 id）或无会话提示（待运行/尚未创建会话）。失败/等待人工状态由上层用 flag 标签
     * 与描边强调（flagKey → 本地化文案）。
     * 交互语义：根元素 role="button" + tabIndex=0；Enter/Space 打开详情；点击由 onClick
     * 触发（拖拽后的 click 由 CanvasStage 的 suppressClickUntilRef 时间窗抑制）；指针按下交给上层
     * 开始节点拖拽（超过阈值才移动，未超过则仍视为点击）。文本不可选中以避免拖拽误选。
     */
    function SessionPod(props: SessionPodProps): ReactElement {
      const { stage, stageIndex, state, sessionTitle, sessionId, gateLabel, gateKind, attempts, definitionId, t, dragging, onOpen, onPointerDown } = props;
      const flagText = state.flagKey ? t(state.flagKey) : null;
      const aria = t('nodeAria', { name: stage.name, status: t(state.statusKey), session: sessionTitle });
      const attemptsLabel = t('attemptsWithMax', { attempts, max: stage.maxAttempts });
      const uid = `${definitionId}-${stage.id}`;
      return h('div', {
        className: 'dsh-workflow-pod', role: 'button', tabIndex: 0,
        'data-tone': state.tone, 'data-pose': state.pose,
        'data-dragging': dragging ? 'true' : 'false',
        'data-stage-id': stage.id,
        'aria-label': aria,
        title: t('nodeTitle'),
        onClick: onOpen,
        onPointerDown,
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
            event.preventDefault();
            onOpen();
          }
        },
      },
        h('div', { className: 'dsh-workflow-pod-scene' },
          h(CatWorkstation, { pose: state.pose, uid }),
          flagText ? h('span', { className: 'dsh-workflow-pod-flag', 'data-tone': state.tone === 'danger' ? 'danger' : 'warn' },
            h('span', { className: 'dsh-workflow-pod-flag-dot', 'aria-hidden': 'true' }),
            flagText,
          ) : null,
          state.current ? h('span', { className: 'dsh-workflow-pod-current' }, t('current')) : null,
        ),
        h('div', { className: 'dsh-workflow-pod-plate' },
          h('div', { className: 'dsh-workflow-plate-top' },
            h('span', { className: 'dsh-workflow-plate-index', 'aria-hidden': 'true' }, stageOrdinal(stageIndex)),
            h('span', { className: 'dsh-workflow-plate-name', title: stage.name }, stage.name),
            h('span', { className: 'dsh-workflow-pod-badge', 'data-tone': state.tone }, t(state.statusKey)),
          ),
          h('div', { className: 'dsh-workflow-plate-session' },
            h('span', { className: 'dsh-workflow-plate-session-icon' }, h(Glyph, { name: 'session', size: 12 })),
            h('span', { className: 'dsh-workflow-plate-session-label' }, t('session')),
            h('span', { className: 'dsh-workflow-plate-session-title', title: sessionTitle }, sessionTitle),
          ),
          h('div', { className: 'dsh-workflow-plate-tags' },
            stage.role ? h('span', { className: 'dsh-workflow-plate-tag', 'data-kind': 'role', title: `${t('roleLabel')}: ${stage.role}` }, `${t('roleLabel')} ${stage.role}`) : null,
            h('span', { className: 'dsh-workflow-plate-tag', 'data-kind': gateKind, title: gateLabel }, gateLabel),
            h('span', { className: 'dsh-workflow-plate-tag', title: attemptsLabel }, attemptsLabel),
          ),
          h('div', { className: 'dsh-workflow-plate-foot' },
            h('span', { className: 'dsh-workflow-plate-foot-icon' }, h(Glyph, { name: sessionId ? 'session' : 'paw', size: 12 })),
            sessionId
              ? h('span', { className: 'dsh-workflow-plate-foot-mono', title: sessionId }, `${t('session')} ${shortId(sessionId, 10)}`)
              : h('span', { title: t('noSession') }, t('noSession')),
          ),
        ),
      );
    }

    /** RunDock 左下运行控制条 props：状态/短 runId/revision 来自详情或摘要，操作按 actions。 */
    interface RunDockProps {
      runId: string;
      status: string;
      revision: number | null;
      actions: WorkflowRunActions | null;
      loading: boolean;
      busy: boolean;
      t: Translate;
      onAction: (method: RunActionMethod) => void | Promise<void>;
      onAskCancel: () => void;
    }

    /**
     * 画布左下角运行控制条（RunDock）：
     * - 显示状态点 + 状态徽章、短 runId（title 完整 id）、当前 revision（有则显示）；
     * - 暂停/恢复/取消按钮严格依据 activeRunDetail.actions 显隐；取消额外要求运行状态
     *   不是 succeeded/cancelled（避免终结状态误显示），点击只打开 CancelModal（二次确认）；
     * - 详情尚未到达时仍可展示摘要状态与加载提示，但操作按钮隐藏（无 actions 不猜状态）；
     * - 所有按钮 busy 时禁用；运行命令仍由 Workbench.runAction 统一携带 expectedRevision
     *   与新的 commandId 并处理冲突。组件内不发 RPC。
     */
    function RunDock(props: RunDockProps): ReactElement {
      const { runId, status, revision, actions, loading, busy, t, onAction, onAskCancel } = props;
      const canCancel = Boolean(actions && actions.cancel && !['succeeded', 'cancelled'].includes(status));
      const actionButton = (method: RunActionMethod, icon: string, label: string, primary: boolean, danger: boolean): ReactElement =>
        h('button', {
          type: 'button',
          className: `dsh-workflow-btn dsh-workflow-btn--small${primary ? ' dsh-workflow-btn--primary' : ''}${danger ? ' dsh-workflow-btn--danger' : ''}`,
          disabled: busy,
          onClick: () => onAction(method),
        }, h(Glyph, { name: icon, size: 14 }), label);
      return h('div', { className: 'dsh-workflow-rundock', role: 'group', 'aria-label': t('runDockAria') },
        h('span', { className: 'dsh-workflow-rundock-tone', 'data-tone': statusTone(status), 'aria-hidden': 'true' }),
        h('div', { className: 'dsh-workflow-rundock-meta' },
          h('div', { className: 'dsh-workflow-rundock-line' },
            h(Badge, { status, t }),
            h('span', { className: 'dsh-workflow-rundock-id', title: runId }, `#${shortId(runId, 11)}`),
            revision !== null ? h('span', { className: 'dsh-workflow-rundock-rev' }, `${t('revision')} ${revision}`) : null,
          ),
          loading ? h('div', { className: 'dsh-workflow-rundock-loading' }, t('runDockLoading')) : null,
        ),
        actions ? h('div', { className: 'dsh-workflow-rundock-actions' },
          actions.pause ? actionButton('runs.pause', 'pause', t('pause'), false, false) : null,
          actions.resume ? actionButton('runs.resume', 'play', t('resume'), true, false) : null,
          canCancel ? h('button', {
            type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--small dsh-workflow-btn--danger',
            disabled: busy, onClick: onAskCancel,
          }, h(Glyph, { name: 'stop', size: 14 }), t('cancel')) : null,
        ) : null,
      );
    }

    // -------------------------------------------------------------------------
    // CanvasStage：无限画布舞台（平移/缩放/节点拖拽/fit/持久化）
    // -------------------------------------------------------------------------
    /** 一次拖拽会话的状态（只存 ref，不触发渲染）；pan 与 node 共用。 */
    interface CanvasDragState {
      kind: 'pan' | 'node';
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startViewX: number;
      startViewY: number;
      startScale: number;
      moved: boolean;
      stageId?: string;
      startNodeX?: number;
      startNodeY?: number;
      lastX?: number;
      lastY?: number;
    }

    /** CanvasStage props：由 Workbench 用 key={workspaceId|definitionId} 挂载以隔离画布状态。 */
    interface CanvasStageProps {
      workspaceId: string;
      definitionId: string;
      definition: WorkflowDefinition;
      item: WorkflowDefinitionItem;
      run: WorkflowRun | null;
      isHidden: boolean;
      showRunDock: boolean;
      t: Translate;
      onOpenDefinition: () => void;
      onOpenStage: (stageId: string) => void;
    }

    /**
     * 无限画布舞台。
     * 挂载与生命周期：
     * - 上层用 `key={`${workspaceId}|${definitionId}`}` 挂载，切工作区/定义时整个组件重建，
     *   初始 state 同步读取当前 workspace+definition 的 localStorage 视图与节点位置；首次进入
     *   或没有保存视图时在 effect 中测量 viewport 并自动 fit；有保存视图时直接恢复。
     * - 打开详情页时 CanvasStage 不卸载，仅由上层设置 isHidden（visibility: hidden），
     *   因此返回画布时 view/positions 原样保留；隐藏期间仍可测量尺寸，避免重挂载后 fit 尺寸为 0。
     * - 卸载时清理 ResizeObserver、窗口监听、滚轮定时器并落盘最终视图；位置在拖拽结束时落盘。
     * 交互：
     * - 画布空白处 pointerdown（按钮 0）开始平移；移动超过 CANVAS_DRAG_THRESHOLD 才算拖拽，
     *   未超过则视为普通点击（不影响任何状态）；平移/节点拖拽都通过 window pointermove/up 处理。
     * - 节点 pointerdown 由 SessionPod 回调交给 beginNodeDrag（stopPropagation 防止同时平移）；
     *   超过阈值后才高亮节点并更新位置，拖拽结束保存位置；拖拽后的 click 通过 suppressClickUntilRef
     *   抑制（suppressClickUntilRef 时间窗），避免误打开详情；未移动的点击/Enter/Space 仍打开阶段详情。
     * - 滚轮使用原生 addEventListener('wheel', ..., { passive: false }) 并 preventDefault，
     *   以指针位置为中心缩放，scale 限制在 [0.35, 2]；Ctrl/Cmd+滚轮（触控板捏合）同样生效。
     * - +/− 按钮以画布中心缩放；fit 按钮/首次进入/重置后自动 fit；窗口或画布尺寸变化时，
     *   若当前处于 auto-fit 模式则重新 fit，否则保留用户视图（仅更新提示显隐所需的宽度）。
     * 持久化与容错：positions/view 通过上方工具函数按 workspace+definition（位置再加 stageId）
     * 存储；localStorage 不可用时静默降级为内存状态。新阶段出现时由 stageSignature effect 补
     * 默认位置，auto-fit 模式下同步重新 fit。重置布局会清除位置键并恢复默认水平布局。
     */
    function CanvasStage(props: CanvasStageProps): ReactElement {
      const { workspaceId: ws, definitionId: defId, t } = props;
      const stages = props.definition.stages;
      const [initial] = useState<CanvasInitialState>(() => loadCanvasInitial(ws, defId, stages));
      const [positions, setPositionsState] = useState<CanvasPositions>(initial.positions);
      const [view, setViewState] = useState<CanvasView>(initial.view || { x: 0, y: 0, scale: 1 });
      const [ready, setReady] = useState<boolean>(initial.view !== null);
      const [dragKind, setDragKind] = useState<'pan' | 'node' | null>(null);
      const [draggingStageId, setDraggingStageId] = useState<string | null>(null);
      const [viewportWidth, setViewportWidth] = useState<number>(0);
      const viewportRef = useRef<HTMLDivElement | null>(null);
      const viewRef = useRef<CanvasView>(view);
      const positionsRef = useRef<CanvasPositions>(positions);
      const stagesRef = useRef<WorkflowStageDefinition[]>(stages);
      const readyRef = useRef<boolean>(ready);
      const autoFitRef = useRef<boolean>(initial.view === null);
      const saveViewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
      const dragRef = useRef<CanvasDragState | null>(null);
      const suppressClickUntilRef = useRef<number>(0);
      const suppressClickStageRef = useRef<string | null>(null);
      viewRef.current = view;
      positionsRef.current = positions;
      stagesRef.current = stages;
      readyRef.current = ready;

      /** 立即写入视图并取消任何待写入的滚轮定时器（按钮 fit/reset/zoom 与 pan 结束时用）。 */
      const persistViewNow = (next: CanvasView): void => {
        if (saveViewTimerRef.current) {
          clearTimeout(saveViewTimerRef.current);
          saveViewTimerRef.current = null;
        }
        saveCanvasView(ws, defId, next);
      };

      /** 计算并应用 fit 视图；persist 为 false 时仅在内存中应用（resize/初始化用）。 */
      const fitToContent = (persist: boolean): boolean => {
        const el = viewportRef.current;
        if (!el) return false;
        const width = el.clientWidth;
        const height = el.clientHeight;
        if (width < 20 || height < 20) return false;
        const fitted = computeCanvasFit(width, height, stagesRef.current, positionsRef.current);
        autoFitRef.current = true;
        viewRef.current = fitted;
        setViewState(fitted);
        if (persist) persistViewNow(fitted);
        return true;
      };

      /** 以视口中心为锚点缩放（工具条 +/− 按钮）。 */
      const zoomBy = (factor: number): void => {
        const el = viewportRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        const current = viewRef.current;
        const nextScale = clampNumber(current.scale * factor, CANVAS_MIN_SCALE, CANVAS_MAX_SCALE);
        if (Math.abs(nextScale - current.scale) < 0.0001) return;
        const next: CanvasView = {
          scale: nextScale,
          x: cx - ((cx - current.x) / current.scale) * nextScale,
          y: cy - ((cy - current.y) / current.scale) * nextScale,
        };
        autoFitRef.current = false;
        viewRef.current = next;
        setViewState(next);
        persistViewNow(next);
      };

      /** 重置布局：恢复阶段默认位置、清除当前定义的位置存储、重新 fit 并落盘视图。 */
      const resetLayout = (): void => {
        const defaults = defaultCanvasPositions(stagesRef.current);
        positionsRef.current = defaults;
        setPositionsState(defaults);
        clearCanvasPositions(ws, defId, stagesRef.current);
        autoFitRef.current = true;
        fitToContent(true);
      };

      // —— 挂载/尺寸变化：首次 fit、恢复保存视图、ResizeObserver、卸载落盘 ——
      useEffect(() => {
        const el = viewportRef.current;
        if (!el) return undefined;
        const measure = (): void => {
          const rect = el.getBoundingClientRect();
          setViewportWidth(rect.width);
          if (rect.width < 20 || rect.height < 20) return;
          if (!readyRef.current) {
            const fitted = computeCanvasFit(rect.width, rect.height, stagesRef.current, positionsRef.current);
            autoFitRef.current = true;
            viewRef.current = fitted;
            setViewState(fitted);
            readyRef.current = true;
            setReady(true);
            saveCanvasView(ws, defId, fitted);
            return;
          }
          if (autoFitRef.current) {
            const fitted = computeCanvasFit(rect.width, rect.height, stagesRef.current, positionsRef.current);
            viewRef.current = fitted;
            setViewState(fitted);
          }
        };
        measure();
        window.addEventListener('resize', measure);
        let observer: ResizeObserver | null = null;
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(measure);
          observer.observe(el);
        }
        return () => {
          window.removeEventListener('resize', measure);
          if (observer) observer.disconnect();
          if (saveViewTimerRef.current) {
            clearTimeout(saveViewTimerRef.current);
            saveViewTimerRef.current = null;
          }
          if (readyRef.current) saveCanvasView(ws, defId, viewRef.current);
        };
      }, []);

      // —— 原生 wheel：passive: false 才能 preventDefault；以指针位置为中心缩放并防抖落盘 ——
      useEffect(() => {
        const el = viewportRef.current;
        if (!el) return undefined;
        const onWheel = (event: WheelEvent): void => {
          const delta = event.deltaY !== 0 ? event.deltaY : event.deltaX;
          if (!delta) return;
          event.preventDefault();
          const rect = el.getBoundingClientRect();
          const px = event.clientX - rect.left;
          const py = event.clientY - rect.top;
          const current = viewRef.current;
          const unit = event.deltaMode === 1 ? 0.06 : event.deltaMode === 2 ? 0.6 : 0.0015;
          const nextScale = clampNumber(current.scale * Math.exp(-delta * unit), CANVAS_MIN_SCALE, CANVAS_MAX_SCALE);
          if (Math.abs(nextScale - current.scale) < 0.0001) return;
          const next: CanvasView = {
            scale: nextScale,
            x: px - ((px - current.x) / current.scale) * nextScale,
            y: py - ((py - current.y) / current.scale) * nextScale,
          };
          autoFitRef.current = false;
          viewRef.current = next;
          setViewState(next);
          if (saveViewTimerRef.current) clearTimeout(saveViewTimerRef.current);
          saveViewTimerRef.current = setTimeout(() => {
            saveViewTimerRef.current = null;
            saveCanvasView(ws, defId, next);
          }, 160);
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        return () => {
          el.removeEventListener('wheel', onWheel);
          if (saveViewTimerRef.current) {
            clearTimeout(saveViewTimerRef.current);
            saveViewTimerRef.current = null;
            saveCanvasView(ws, defId, viewRef.current);
          }
        };
      }, []);

      // —— 新阶段出现补默认位置；auto-fit 模式下重新适配画布 ——
      const stageSignature = stages.map((stage) => stage.id).join('|');
      useEffect(() => {
        const missing = stagesRef.current.filter((stage) => !positionsRef.current[stage.id]);
        if (missing.length > 0) {
          const next = { ...positionsRef.current };
          stagesRef.current.forEach((stage, index) => {
            if (!next[stage.id]) next[stage.id] = { x: CANVAS_START_X + index * CANVAS_STAGE_STEP, y: 0 };
          });
          positionsRef.current = next;
          setPositionsState(next);
        }
        if (autoFitRef.current && readyRef.current) fitToContent(false);
      }, [stageSignature]);

      // —— 指针拖拽（平移/节点）：window 级 move/up/cancel，阈值 5px，拖拽后抑制 click ——
      useEffect(() => {
        const onMove = (event: PointerEvent): void => {
          const drag = dragRef.current;
          if (!drag || event.pointerId !== drag.pointerId) return;
          const dx = event.clientX - drag.startClientX;
          const dy = event.clientY - drag.startClientY;
          if (!drag.moved) {
            if (Math.hypot(dx, dy) < CANVAS_DRAG_THRESHOLD) return;
            drag.moved = true;
            if (drag.kind === 'pan') autoFitRef.current = false;
            if (drag.kind === 'node' && drag.stageId) setDraggingStageId(drag.stageId);
          }
          event.preventDefault();
          if (drag.kind === 'pan') {
            const next: CanvasView = { x: drag.startViewX + dx, y: drag.startViewY + dy, scale: drag.startScale };
            viewRef.current = next;
            setViewState(next);
          } else if (drag.stageId) {
            const next: CanvasPoint = {
              x: (drag.startNodeX || 0) + dx / drag.startScale,
              y: (drag.startNodeY || 0) + dy / drag.startScale,
            };
            drag.lastX = next.x;
            drag.lastY = next.y;
            const nextPositions = { ...positionsRef.current, [drag.stageId]: next };
            positionsRef.current = nextPositions;
            setPositionsState(nextPositions);
          }
        };
        const finish = (event: PointerEvent): void => {
          const drag = dragRef.current;
          if (!drag || event.pointerId !== drag.pointerId) return;
          dragRef.current = null;
          setDragKind(null);
          setDraggingStageId(null);
          if (drag.kind === 'pan') {
            if (drag.moved) {
              autoFitRef.current = false;
              saveCanvasView(ws, defId, viewRef.current);
            }
            return;
          }
          if (drag.stageId && drag.moved) {
            const point: CanvasPoint = {
              x: drag.lastX !== undefined ? drag.lastX : (drag.startNodeX || 0),
              y: drag.lastY !== undefined ? drag.lastY : (drag.startNodeY || 0),
            };
            saveCanvasPosition(ws, defId, drag.stageId, point);
            autoFitRef.current = false;
            // 浏览器会在 pointerup 后同步派发 click；用短时间窗抑制紧随拖拽的误点击（时间窗
            // 比单次 tick 更稳，不依赖浏览器派发时序），之后正常点击/键盘仍可打开详情。
            suppressClickStageRef.current = drag.stageId;
            suppressClickUntilRef.current = Date.now() + 250;
          }
        };
        const cancel = (): void => {
          const drag = dragRef.current;
          if (!drag) return;
          if (drag.kind === 'pan' && drag.moved) {
            saveCanvasView(ws, defId, viewRef.current);
          }
          if (drag.kind === 'node' && drag.stageId && drag.moved) {
            const point: CanvasPoint = {
              x: drag.lastX !== undefined ? drag.lastX : (drag.startNodeX || 0),
              y: drag.lastY !== undefined ? drag.lastY : (drag.startNodeY || 0),
            };
            saveCanvasPosition(ws, defId, drag.stageId, point);
          }
          dragRef.current = null;
          setDragKind(null);
          setDraggingStageId(null);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
        window.addEventListener('blur', cancel);
        return () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          window.removeEventListener('blur', cancel);
        };
      }, []);

      /** 画布空白处按下：左键/主指针开始平移（节点会 stopPropagation，不会到这里）。 */
      const beginPan = (event: PointerEvent): void => {
        if (event.button !== 0) return;
        const current = viewRef.current;
        dragRef.current = {
          kind: 'pan', pointerId: event.pointerId,
          startClientX: event.clientX, startClientY: event.clientY,
          startViewX: current.x, startViewY: current.y, startScale: current.scale,
          moved: false,
        };
        setDragKind('pan');
      };

      /** 节点按下：阻止冒泡（避免平移），左键/主指针开始节点拖拽；阈值内仍视为点击。 */
      const beginNodeDrag = (stageId: string, event: PointerEvent): void => {
        event.stopPropagation();
        if (event.button !== 0) return;
        const point = positionsRef.current[stageId] || { x: CANVAS_START_X, y: 0 };
        const current = viewRef.current;
        dragRef.current = {
          kind: 'node', pointerId: event.pointerId,
          startClientX: event.clientX, startClientY: event.clientY,
          startViewX: current.x, startViewY: current.y, startScale: current.scale,
          stageId, startNodeX: point.x, startNodeY: point.y, moved: false,
        };
        setDragKind('node');
      };

      /** 打开阶段详情；若刚刚完成节点拖拽则忽略紧随其后的 click。 */
      const openStage = (stageId: string): void => {
        if (suppressClickStageRef.current === stageId && Date.now() < suppressClickUntilRef.current) return;
        props.onOpenStage(stageId);
      };

      // —— 渲染派生：节点状态、门禁进度、默认位置回退与 SVG 连线规划 ——
      const run = props.run;
      const runStages = run ? run.stages : null;
      const definitionName = (run && run.definitionName) || props.definition.name || props.definition.id;
      const nodeStates: Record<string, StageNodeState> = {};
      for (const stage of stages) {
        nodeStates[stage.id] = deriveStageNodeState(stage, run, runStages ? runStages[stage.id] || null : null);
      }
      const renderPositions: CanvasPositions = {};
      stages.forEach((stage, index) => {
        renderPositions[stage.id] = positions[stage.id] || { x: CANVAS_START_X + index * CANVAS_STAGE_STEP, y: 0 };
      });

      interface CanvasEdgePlan {
        key: string;
        x1: number;
        y1: number;
        x2: number;
        y2: number;
        bend: number;
        sign: number;
        tone: BadgeTone;
      }
      const edgePlans: CanvasEdgePlan[] = [];
      let prevRightX = CANVAS_ANCHOR_POINT.x + CANVAS_ANCHOR_WIDTH + 8;
      let prevY = CANVAS_ANCHOR_POINT.y + CANVAS_ANCHOR_HEIGHT * 0.5;
      stages.forEach((stage) => {
        const point = renderPositions[stage.id];
        const x2 = point.x - 10;
        const y2 = point.y + CANVAS_POD_HEIGHT * 0.46;
        const dx = x2 - prevRightX;
        const sign = dx >= 0 ? 1 : -1;
        const bend = Math.max(34, Math.abs(dx) * 0.42);
        edgePlans.push({ key: stage.id, x1: prevRightX, y1: prevY, x2, y2, bend, sign, tone: nodeStates[stage.id].tone });
        prevRightX = point.x + CANVAS_POD_WIDTH + 8;
        prevY = y2;
      });
      let edgeMinX = CANVAS_ANCHOR_POINT.x;
      let edgeMinY = CANVAS_ANCHOR_POINT.y;
      let edgeMaxX = CANVAS_ANCHOR_POINT.x + CANVAS_ANCHOR_WIDTH;
      let edgeMaxY = CANVAS_ANCHOR_POINT.y + CANVAS_ANCHOR_HEIGHT;
      stages.forEach((stage) => {
        const point = renderPositions[stage.id];
        edgeMinX = Math.min(edgeMinX, point.x);
        edgeMinY = Math.min(edgeMinY, point.y);
        edgeMaxX = Math.max(edgeMaxX, point.x + CANVAS_POD_WIDTH);
        edgeMaxY = Math.max(edgeMaxY, point.y + CANVAS_POD_HEIGHT);
      });
      for (const plan of edgePlans) {
        const control1X = plan.x1 + plan.bend * plan.sign;
        const control2X = plan.x2 - plan.bend * plan.sign;
        edgeMinX = Math.min(edgeMinX, plan.x1, plan.x2 - 12, control1X, control2X);
        edgeMinY = Math.min(edgeMinY, plan.y1, plan.y2 - 12);
        edgeMaxX = Math.max(edgeMaxX, plan.x1, plan.x2 + 12, control1X, control2X);
        edgeMaxY = Math.max(edgeMaxY, plan.y2 + 12);
      }
      edgeMinX -= 24;
      edgeMinY -= 24;
      edgeMaxX += 24;
      edgeMaxY += 24;
      const edgeOffsetX = edgeMinX;
      const edgeOffsetY = edgeMinY;
      const edgeWidth = Math.max(1, edgeMaxX - edgeMinX);
      const edgeHeight = Math.max(1, edgeMaxY - edgeMinY);
      const edgeChildren: ReactElement[] = [];
      for (const plan of edgePlans) {
        const x1 = plan.x1 - edgeOffsetX;
        const y1 = plan.y1 - edgeOffsetY;
        const x2 = plan.x2 - edgeOffsetX;
        const y2 = plan.y2 - edgeOffsetY;
        const c1x = x1 + plan.bend * plan.sign;
        const c2x = x2 - plan.bend * plan.sign;
        edgeChildren.push(
          h('path', {
            key: `edge-${plan.key}`, className: 'dsh-workflow-edge', 'data-tone': plan.tone,
            d: `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`,
          }),
          h('path', {
            key: `arrow-${plan.key}`, className: 'dsh-workflow-edge-arrow', 'data-tone': plan.tone,
            d: plan.sign > 0
              ? `M ${x2} ${y2} L ${x2 - 9} ${y2 - 5.5} L ${x2 - 9} ${y2 + 5.5} Z`
              : `M ${x2} ${y2} L ${x2 + 9} ${y2 - 5.5} L ${x2 + 9} ${y2 + 5.5} Z`,
          }),
        );
      }
      const edgeSvg = h('svg', {
        className: 'dsh-workflow-edges', 'aria-hidden': 'true',
        width: edgeWidth, height: edgeHeight,
        style: { left: edgeMinX, top: edgeMinY, width: edgeWidth, height: edgeHeight },
      }, edgeChildren);

      const podNodes: ReactElement[] = stages.map((stage, index) => {
        const state = nodeStates[stage.id];
        const runStage = runStages ? runStages[stage.id] || null : null;
        const progress = stageGateProgress(stage, runStage);
        const gateKind: 'gate' | 'gate-passed' | 'gate-failed' = progress.failed
          ? 'gate-failed'
          : (progress.hasResults && progress.total > 0 && progress.passed === progress.total)
            ? 'gate-passed'
            : 'gate';
        const sessionId = stageSessionId(runStage);
        const sessionTitle = sessionTitleFor(definitionName, stage.name);
        const point = renderPositions[stage.id];
        const dragging = draggingStageId === stage.id;
        return h('div', {
          key: stage.id, className: 'dsh-workflow-canvas-node',
          'data-dragging': dragging ? 'true' : 'false',
          style: { transform: `translate(${point.x}px, ${point.y}px)` },
        },
          h(SessionPod, {
            stage, stageIndex: index, state, sessionTitle, sessionId,
            gateLabel: stageGateLabel(t, progress), gateKind,
            attempts: runStage ? runStage.attempts : 0,
            definitionId: defId, t, dragging,
            onOpen: () => openStage(stage.id),
            onPointerDown: (event: PointerEvent) => beginNodeDrag(stage.id, event),
          }),
        );
      });

      const hintVisible = ready && viewportWidth >= (props.showRunDock ? 1260 : 620);
      return h('section', {
        className: 'dsh-workflow-canvas', 'aria-label': t('canvasLabel'),
        'aria-hidden': props.isHidden ? 'true' : undefined,
        'data-hidden': props.isHidden ? 'true' : 'false',
        'data-dragging': dragKind || 'none',
      },
        h(CanvasBackdrop, null),
        h('div', {
          className: 'dsh-workflow-viewport', ref: viewportRef,
          onPointerDown: beginPan,
          'data-panning': dragKind === 'pan' ? 'true' : 'false',
        },
          h('div', {
            className: 'dsh-workflow-world',
            style: { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, opacity: ready ? 1 : 0 },
          },
            edgeSvg,
            h('div', {
              className: 'dsh-workflow-node-anchor',
              style: { transform: `translate(${CANVAS_ANCHOR_POINT.x}px, ${CANVAS_ANCHOR_POINT.y}px)` },
            }, h(DefinitionAnchor, { item: props.item, definition: props.definition, t, onOpen: props.onOpenDefinition })),
            podNodes,
          ),
        ),
        h('div', { className: 'dsh-workflow-canvas-tools', role: 'group', 'aria-label': t('canvasToolsAria') },
          h('span', { className: 'dsh-workflow-zoom-label', title: `${t('zoomIn')} / ${t('zoomOut')}` }, `${Math.round(view.scale * 100)}%`),
          h('button', {
            type: 'button', className: 'dsh-workflow-tool-btn', title: t('zoomIn'), 'aria-label': t('zoomIn'),
            disabled: !ready, onClick: () => zoomBy(1.18),
          }, h(Glyph, { name: 'zoom-in', size: 17 })),
          h('button', {
            type: 'button', className: 'dsh-workflow-tool-btn', title: t('zoomOut'), 'aria-label': t('zoomOut'),
            disabled: !ready, onClick: () => zoomBy(1 / 1.18),
          }, h(Glyph, { name: 'zoom-out', size: 17 })),
          h('span', { className: 'dsh-workflow-tool-divider', 'aria-hidden': 'true' }),
          h('button', {
            type: 'button', className: 'dsh-workflow-tool-btn', title: t('fitView'), 'aria-label': t('fitView'),
            disabled: !ready, onClick: () => fitToContent(true),
          }, h(Glyph, { name: 'fit', size: 17 })),
          h('button', {
            type: 'button', className: 'dsh-workflow-tool-btn', title: t('resetLayoutTitle'), 'aria-label': t('resetLayout'),
            disabled: !ready, onClick: resetLayout,
          }, h(Glyph, { name: 'layout', size: 17 })),
        ),
        hintVisible ? h('div', { className: 'dsh-workflow-canvas-hint', 'aria-hidden': 'true' },
          t('canvasHintPan'), h('span', { className: 'dsh-workflow-canvas-hint-dot' }),
          t('canvasHintZoom'), h('span', { className: 'dsh-workflow-canvas-hint-dot' }),
          t('canvasHintDrag'), h('span', { className: 'dsh-workflow-canvas-hint-dot' }),
          t('canvasHintClick'),
        ) : null,
      );
    }

    // -------------------------------------------------------------------------
    // 详情页组件：阶段摘要卡、只读阶段参数视图、画布状态卡片
    // -------------------------------------------------------------------------
    /** 阶段详情摘要卡 props（有运行时在 RunPanel 上方展示会话与阶段参数快照）。 */
    interface StageSummaryCardProps {
      stage: WorkflowStageDefinition;
      stageIndex: number;
      state: StageNodeState;
      sessionTitle: string;
      sessionId: string | null;
      runId: string;
      t: Translate;
    }

    /**
     * 阶段详情摘要卡：复用 CatWorkstation 的当前姿态作为缩略插画，展示阶段名、会话标题、
     * 状态/角色/当前徽章，以及阶段 id / 角色 / Agent Preset / 模型覆盖 / cwd / 会话 id。
     * 位于 RunPanel 上方，不改变 RunPanel 任何既有操作区；uid 使用 detail-run-stage 前缀
     * 避免与画布中同一阶段的 SVG defs id 冲突。
     */
    function StageSummaryCard(props: StageSummaryCardProps): ReactElement {
      const { stage, stageIndex, state, sessionTitle, sessionId, runId, t } = props;
      const metaItem = (key: string, label: string, value: string, mono?: boolean): ReactElement => h('div', { key },
        h('div', { className: 'dsh-workflow-meta-label' }, label),
        h('div', { className: `dsh-workflow-meta-value${mono ? ' dsh-workflow-mono' : ''}` }, value),
      );
      return h('section', { className: 'dsh-workflow-card dsh-workflow-stagesummary' },
        h('div', { className: 'dsh-workflow-stagesummary-head' },
          h('div', { className: 'dsh-workflow-stagesummary-art' },
            h(CatWorkstation, { pose: state.pose, uid: `detail-${runId}-${stage.id}` }),
          ),
          h('div', { className: 'dsh-workflow-stagesummary-info' },
            h('div', { className: 'dsh-workflow-stagesummary-kicker' },
              h('span', null, `${t('stageDetail')} · ${t('stage')} ${stageOrdinal(stageIndex)}`),
            ),
            h('h2', { className: 'dsh-workflow-stagesummary-title' }, stage.name),
            h('div', { className: 'dsh-workflow-stagesummary-session' },
              h('span', null, t('sessionTitle')),
              h('strong', null, sessionTitle),
            ),
            h('div', { className: 'dsh-workflow-stagesummary-badges' },
              h(Badge, { tone: state.tone, label: t(state.statusKey), t }),
              stage.role ? h(Badge, { tone: 'idle', label: `${t('roleLabel')}: ${stage.role}`, t }) : null,
              state.current ? h(Badge, { tone: 'brand', label: t('current'), t }) : null,
            ),
          ),
        ),
        h('div', { className: 'dsh-workflow-stagesummary-meta' },
          metaItem('stage-id', t('stageIdLabel'), stage.id, true),
          metaItem('role', t('roleLabel'), stage.role || '—'),
          metaItem('preset', t('agentPreset'), stage.agentPreset || '—'),
          metaItem('model', t('modelOverride'), modelOverrideLabel(t, stage.model)),
          metaItem('cwd', t('cwd'), stage.cwd || '.', true),
          metaItem('session', t('session'), sessionId ? shortId(sessionId, 16) : t('noSession'), true),
        ),
      );
    }

    /** 只读阶段参数视图 props：用于尚未启动/暂无 runDetail/该阶段尚无运行状态时的阶段详情。 */
    interface StageParamsViewProps {
      stage: WorkflowStageDefinition;
      stageIndex: number;
      state: StageNodeState;
      sessionTitle: string;
      definition: WorkflowDefinition;
      item: WorkflowDefinitionItem;
      run: WorkflowRun | null;
      selectedRunId: string | null;
      runError: string | null;
      runLoading: boolean;
      activeRun: WorkflowRunSummary | null;
      busy: boolean;
      t: Translate;
      locale: string;
      onStart: () => void;
      onOpenDefinition: () => void;
      onRetryRun: () => void;
    }

    /**
     * 只读阶段参数视图（无选中运行或该阶段尚无运行状态时使用）：
     * 1) 顶部说明/操作卡（callout）：按优先级展示运行加载失败（可重试）、运行详情加载中、
     *    定义无效/未信任（跳转定义详情审阅/查看校验错误）、无运行且已信任且无 activeRun
     *    （启动按钮 → StartModal）、已有 activeRun（禁用启动并提示 workspaceBusy）；
     * 2) 阶段参数卡：阶段 id / 角色 / agentPreset / 模型覆盖 / cwd / writeScope / timeoutMs /
     *    maxAttempts / backoffMs / freshSessionOnRetry 与 prompt（pre 保留换行）；
     * 3) 声明门禁列表（复用 GateCard 静态展示，无结果时显示“尚未评估”）；
     * 4) 工作流输入定义（label/key/required/default/pattern）；
     * 5) 运行输入（run.inputs，若已有运行详情则展示，否则给出未启动说明）。
     * 纯只读展示；启动与跳转通过回调上抛，不直接发 RPC。
     */
    function StageParamsView(props: StageParamsViewProps): ReactElement {
      const { stage, stageIndex, state, sessionTitle, definition, item, run, selectedRunId, runError, runLoading, activeRun, busy, t, locale, onStart, onOpenDefinition, onRetryRun } = props;
      const runHasStage = Boolean(run && run.stages[stage.id]);
      // —— callout 决策 ——
      let tone: 'brand' | 'warn' | 'danger' = 'brand';
      let icon = 'doc';
      let title = t('noRunYetTitle');
      let text = t('noRunYetHint');
      const calloutActions: ReactElement[] = [];
      const startButton = (disabled: boolean, titleText?: string): ReactElement => h('button', {
        type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled,
        title: titleText, onClick: onStart,
      }, h(Glyph, { name: 'play' }), t('start'));
      if (runError) {
        tone = 'danger';
        icon = 'stop';
        title = t('runLoadFailedTitle');
        text = `${t('actionFailed')}: ${runError}`;
        calloutActions.push(h('button', { key: 'retry', type: 'button', className: 'dsh-workflow-btn', disabled: busy, onClick: onRetryRun }, h(Glyph, { name: 'refresh' }), t('refresh')));
      } else if (selectedRunId && !run) {
        // 选中了 run 但详情尚未到达（runError 已在上方处理）；runLoading 为 false 时也按加载中展示，等待轮询/effect。
        icon = 'refresh';
        title = t('runLoadingTitle');
        text = t('runLoadingHint');
      } else if (!run) {
        if (!item.ok || !item.definition) {
          tone = 'danger';
          icon = 'doc';
          title = t('invalidDefinition');
          text = t('startInvalid');
          calloutActions.push(h('button', { key: 'details', type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', onClick: onOpenDefinition }, h(Glyph, { name: 'doc' }), t('viewValidationErrors')));
        } else if (!item.trusted) {
          tone = 'warn';
          icon = 'doc';
          title = t('notTrustedCalloutTitle');
          text = t('errUntrusted');
          calloutActions.push(h('button', { key: 'details', type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', onClick: onOpenDefinition }, h(Glyph, { name: 'doc' }), t('openWorkflowDetails')));
        } else if (activeRun) {
          tone = 'warn';
          text = `${t('noRunYetHint')} ${t('workspaceBusy')} (${shortId(activeRun.id, 11)})`;
          calloutActions.push(h('span', { key: 'start', title: t('workspaceBusy') }, startButton(true, t('workspaceBusy'))));
        } else {
          calloutActions.push(h('span', { key: 'start' }, startButton(false)));
        }
      } else if (!runHasStage) {
        tone = 'warn';
        icon = 'doc';
        title = t('noRunYetTitle');
        text = activeRun ? `${t('noRunYetHint')} ${t('workspaceBusy')} (${shortId(activeRun.id, 11)})` : t('noRunYetHint');
      } else if (runLoading) {
        // 理论兜底：有 runStage 时上层会渲染 RunPanel；此分支仅保证异常数据下不空白。
        icon = 'refresh';
        title = t('runLoadingTitle');
        text = t('runLoadingHint');
      }

      const paramItem = (key: string, label: string, value: string, mono?: boolean): ReactElement => h('div', { key, className: 'dsh-workflow-params-item' },
        h('div', { className: 'dsh-workflow-meta-label' }, label),
        h('div', { className: `dsh-workflow-params-value${mono ? ' dsh-workflow-mono' : ''}` }, value),
      );
      const paramCard = h('section', { key: 'params', className: 'dsh-workflow-card' },
        h('div', { className: 'dsh-workflow-params-section-head' },
          h('div', null,
            h('h2', { className: 'dsh-workflow-section-title', style: { marginBottom: '2px' } }, t('stageParameters')),
            h('div', { className: 'dsh-workflow-params-section-sub' }, t('stageParametersSub')),
          ),
          h('div', { className: 'dsh-workflow-actions' },
            h(Badge, { tone: state.tone, label: t(state.statusKey), t }),
            stage.role ? h(Badge, { tone: 'idle', label: `${t('roleLabel')}: ${stage.role}`, t }) : null,
          ),
        ),
        h('div', { className: 'dsh-workflow-params-grid' },
          paramItem('stage-id', t('stageIdLabel'), `${stageOrdinal(stageIndex)} · ${stage.id}`, true),
          paramItem('session', t('sessionTitle'), sessionTitle, true),
          paramItem('role', t('roleLabel'), stage.role || '—'),
          paramItem('preset', t('agentPreset'), stage.agentPreset || '—'),
          paramItem('model', t('modelOverride'), modelOverrideLabel(t, stage.model)),
          paramItem('cwd', t('cwd'), stage.cwd || '.', true),
          paramItem('write-scope', t('writeScope'), stage.writeScope === undefined ? '—' : JSON.stringify(stage.writeScope), true),
          paramItem('timeout', t('timeout'), `${stage.timeoutMs} ms`),
          paramItem('max-attempts', t('maxAttempts'), String(stage.maxAttempts)),
          paramItem('backoff', t('backoff'), `${stage.backoffMs} ms`),
          paramItem('retry-session', t('freshSession'), stage.freshSessionOnRetry ? t('freshSession') : t('reuseSession')),
        ),
        h('div', { className: 'dsh-workflow-divider' }),
        h('div', { className: 'dsh-workflow-small-title' }, t('stagePrompt')),
        h('pre', { className: 'dsh-workflow-code-block dsh-workflow-params-prompt' }, stage.prompt),
      );

      const gatesCard = h('section', { key: 'gates', className: 'dsh-workflow-card' },
        h('div', { className: 'dsh-workflow-params-section-head' },
          h('div', null,
            h('h2', { className: 'dsh-workflow-section-title', style: { marginBottom: '2px' } }, t('plannedGates')),
            h('div', { className: 'dsh-workflow-params-section-sub' }, t('gateMix', { auto: stage.gates.filter((gate) => gate.type !== 'manual').length, manual: stage.gates.filter((gate) => gate.type === 'manual').length })),
          ),
        ),
        stage.gates.length === 0
          ? h('div', { className: 'dsh-workflow-muted' }, '—')
          : h('div', { className: 'dsh-workflow-gate-list' }, stage.gates.map((gate, gateIndex) => h(GateCard, {
            key: gateIndex, gate, gateIndex, t, locale,
          }))),
      );

      const inputEntries = Object.entries(definition.inputs || {});
      const inputsCard = h('section', { key: 'inputs', className: 'dsh-workflow-card' },
        h('h2', { className: 'dsh-workflow-section-title' }, t('workflowInputsTitle')),
        inputEntries.length === 0
          ? h('div', { className: 'dsh-workflow-muted' }, t('noInputsDeclared'))
          : h('div', { className: 'dsh-workflow-input-list' }, inputEntries.map(([key, def]) => h('div', { key, className: 'dsh-workflow-input-row' },
            h('div', { className: 'dsh-workflow-input-row-head' },
              h('span', { className: 'dsh-workflow-input-row-label' }, def.label),
              h('span', { className: 'dsh-workflow-input-row-key' }, key),
              h(Badge, { tone: def.required ? 'warn' : 'idle', label: def.required ? t('required') : t('optional'), t }),
            ),
            h('div', { className: 'dsh-workflow-input-row-body' },
              h('div', { className: 'dsh-workflow-input-row-line' },
                h('span', null, h('strong', null, `${t('inputType')}: `), def.type || '—'),
                h('span', null, h('strong', null, `${t('defaultValue')}: `), def.default ? def.default : '—'),
              ),
              def.pattern ? h('div', { className: 'dsh-workflow-input-row-line' },
                h('span', null, h('strong', null, `${t('pattern')}: `), h('code', { className: 'dsh-workflow-code' }, def.pattern))) : null,
            ),
          ))),
      );

      const runInputs = run && run.inputs ? run.inputs : null;
      const runInputEntries = runInputs ? Object.entries(runInputs) : [];
      const runInputsCard = h('section', { key: 'run-inputs', className: 'dsh-workflow-card' },
        h('h2', { className: 'dsh-workflow-section-title' }, t('runInputsTitle')),
        !run
          ? h('div', { className: 'dsh-workflow-muted' }, selectedRunId ? (runError ? t('runLoadFailedTitle') : t('runLoadingTitle')) : t('noRunInputs'))
          : runInputEntries.length === 0
            ? h('div', { className: 'dsh-workflow-muted' }, t('runInputsEmpty'))
            : h('div', { className: 'dsh-workflow-input-list' }, runInputEntries.map(([key, value]) => {
              const declared = (definition.inputs || {})[key];
              return h('div', { key, className: 'dsh-workflow-input-row' },
                h('div', { className: 'dsh-workflow-input-row-head' },
                  h('span', { className: 'dsh-workflow-input-row-label' }, declared ? declared.label : key),
                  h('span', { className: 'dsh-workflow-input-row-key' }, key),
                ),
                h('div', { className: 'dsh-workflow-input-row-body' },
                  h('pre', { className: 'dsh-workflow-input-value' }, value ? value : t('notProvided')),
                ),
              );
            })),
      );

      const callout = h('section', {
        key: 'callout', className: 'dsh-workflow-card dsh-workflow-params-callout', 'data-tone': tone,
        role: tone === 'danger' ? 'alert' : 'status',
      },
        h('div', { className: 'dsh-workflow-params-callout-icon' }, h(Glyph, { name: icon, size: 19 })),
        h('div', { className: 'dsh-workflow-params-callout-body' },
          h('div', { className: 'dsh-workflow-params-callout-title' }, title),
          h('div', { className: 'dsh-workflow-params-callout-text' }, text),
        ),
        calloutActions.length > 0 ? h('div', { className: 'dsh-workflow-params-callout-actions' }, calloutActions) : null,
      );

      return h('div', { className: 'dsh-workflow-stack' }, callout, paramCard, gatesCard, inputsCard, runInputsCard);
    }

    /** 画布居中状态卡片的种类：加载 / 工作区或列表错误 / 空态 / 定义无效。 */
    type CanvasStateKind = 'loading' | 'workspaceError' | 'noWorkspace' | 'definitionsError' | 'noDefinitions' | 'noDefinition' | 'invalid';

    /** CanvasStateCard props：覆盖在画布背景上的居中空态/错误卡（含重试与打开定义详情）。 */
    interface CanvasStateCardProps {
      kind: CanvasStateKind;
      t: Translate;
      message?: string | null;
      errors?: WorkflowValidationError[];
      onRetry: () => void;
      onOpenDefinition: () => void;
    }

    /**
     * 画布状态卡片：加载/无工作区/无定义/定义无效/加载错误时，在氛围背景上方居中展示。
     * - loading/noWorkspace/noDefinitions/noDefinition 使用打盹猫插画（复用 CatWorkstation）；
     * - 错误与无效定义使用警示图标 + role=alert；无效定义列出校验错误摘要（code/path/message）
     *   并提供“查看校验错误”主按钮打开定义详情；空态/错误提供刷新按钮（重试当前加载）；
     * - 所有文案来自 MESSAGES；`.dsh-plugin-workflow/workflows` 创建提示由 noDefinitionsHint 提供。
     */
    function CanvasStateCard(props: CanvasStateCardProps): ReactElement {
      const { kind, t, errors, onRetry, onOpenDefinition } = props;
      const showArt = kind === 'loading' || kind === 'noWorkspace' || kind === 'noDefinitions' || kind === 'noDefinition';
      let title = '';
      let text = '';
      let icon = 'doc';
      if (kind === 'loading') {
        title = t('loadingCanvas');
        text = t('canvasSubtitle');
      } else if (kind === 'workspaceError' || kind === 'definitionsError') {
        title = t('canvasLoadErrorTitle');
        text = props.message ? `${t('actionFailed')}: ${props.message}` : t('actionFailed');
        icon = 'stop';
      } else if (kind === 'noWorkspace') {
        title = t('canvasNoWorkspaceTitle');
        text = t('canvasNoWorkspaceHint');
      } else if (kind === 'noDefinitions') {
        title = t('noDefinitions');
        text = t('noDefinitionsHint');
      } else if (kind === 'noDefinition') {
        title = t('canvasNoDefinitionTitle');
        text = t('canvasNoDefinitionHint');
      } else {
        title = t('invalidDefinition');
        text = t('invalidCardHint');
        icon = 'stop';
      }
      const isAlert = kind === 'workspaceError' || kind === 'definitionsError' || kind === 'invalid';
      const actions: ReactElement[] = [];
      if (kind === 'invalid') {
        actions.push(
          h('button', { key: 'detail', type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary', onClick: onOpenDefinition },
            h(Glyph, { name: 'doc' }), t('viewValidationErrors')),
          h('button', { key: 'refresh', type: 'button', className: 'dsh-workflow-btn', onClick: onRetry },
            h(Glyph, { name: 'refresh' }), t('refresh')),
        );
      } else if (kind !== 'loading') {
        actions.push(h('button', { key: 'refresh', type: 'button', className: 'dsh-workflow-btn', onClick: onRetry },
          h(Glyph, { name: 'refresh' }), t('refresh')));
      }
      const errorList = kind === 'invalid' ? (errors || []) : [];
      return h('div', { className: 'dsh-workflow-canvas-overlay' },
        h('section', {
          className: 'dsh-workflow-statecard', 'data-kind': kind,
          role: isAlert ? 'alert' : 'status',
          'aria-live': kind === 'loading' ? 'polite' : undefined,
        },
          showArt
            ? h('div', { className: 'dsh-workflow-statecard-art' }, h(CatWorkstation, { pose: 'idle', uid: `state-${kind}` }))
            : h('div', { className: 'dsh-workflow-statecard-icon' }, h(Glyph, { name: icon, size: 22 })),
          h('h2', { className: 'dsh-workflow-statecard-title' }, title),
          h('p', { className: 'dsh-workflow-statecard-text' }, text),
          kind === 'invalid'
            ? (errorList.length > 0
              ? h('div', null,
                h('div', { className: 'dsh-workflow-form-hint', style: { marginTop: '11px', textAlign: 'left' } }, t('validationSummary', { count: errorList.length })),
                h('ul', { className: 'dsh-workflow-statecard-errors' }, errorList.map((error, index) => h('li', { key: `${error.code}-${index}` },
                  h('div', { className: 'dsh-workflow-mono' }, `${error.code}${error.path ? ` · ${error.path}` : ''}`),
                  h('div', { style: { marginTop: '2px' } }, error.message),
                ))),
              )
              : h('div', { className: 'dsh-workflow-form-hint', style: { marginTop: '10px', textAlign: 'left' } }, t('invalidNoDetails')))
            : null,
          actions.length > 0 ? h('div', { className: 'dsh-workflow-statecard-actions' }, actions) : null,
        ),
      );
    }

    /**
     * 侧边栏入口图标（注册到 `sidebar.panellist` Slot 的组件）。
     * size 缺省 18（宿主可传其它尺寸）；用固定尺寸的 inline-flex span 包裹 Glyph 的
     * workflow 品牌图标，保证在侧栏中垂直/水平居中。图标本身 aria-hidden，入口的可读名称
     * 由 Slot 的 label() 提供；组件不读取 locale，也不包含点击逻辑（由宿主 Slot 容器处理）。
     */
    function NavIcon(props: NavIconProps): ReactElement {
      const size = props.size || 18;
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size } },
        h(Glyph, { name: 'workflow', size }));
    }

    // -------------------------------------------------------------------------
    // SSE 失效通知 + 5 秒轮询兜底 Hook
    // -------------------------------------------------------------------------
    /**
     * 订阅工作流事件流并驱动上层刷新（在 Workbench 中只调用一次：useWorkflowEvents(ctx, triggerReload)）。
     * 设计要点：
     * - 只做“失效通知”：服务端 SSE 帧中只消费 `type === 'changed'`，不读取任何业务负载；
     *   收到后经 90ms 防抖调用 onChanged（= triggerReload），由上层各 effect 重新拉取数据；
     * - 5 秒轮询：无论 SSE 是否连接，每 5 秒调用同一个 notify 作为兜底（也走 90ms 防抖），
     *   因此界面最多约 5 秒会后台校准一次；后台刷新不会清空已有列表/详情（见 Workbench 注释）；
     * - 重连：事件流正常结束（done）或 fetch/读取异常后，若组件仍挂载，则 1800ms 后用新的
     *   AbortController 重新连接（固定间隔，无指数退避）；主动 abort 或已卸载时不重连；
     * - SSE 解析：按 `\n\n` 切分帧，逐行找 `data:` 前缀并 JSON.parse；格式错误/不完整帧直接
     *   忽略（不影响后续帧）；只支持该单行 data JSON 约定；不处理 event/id/retry 字段；
     * - 生命周期：effect 依赖 []，仅在挂载时建立连接与定时器，卸载时统一清理：
     *   disposed=true、清除 interval/reconnectTimer/debounce、abort.abort()，之后任何迟到回调
     *   都不会调用 onChanged。
     * 维护提示：由于依赖为 []，onChanged 与 ctx 都是首次渲染时捕获的闭包。Workbench 传入的
     * triggerReload 只调用函数式 setReload（不依赖旧状态），因此可安全保持稳定；若未来把
     * onChanged 改成依赖状态的函数，需要改用 ref 保存最新回调或调整依赖。ctx 参数目前未使用，
     * 保留用于后续按上下文扩展（如鉴权/端点）。轮询定时器是保底信息来源，删除它需确保 SSE
     * 足够可靠，否则断流期间界面将不会刷新。
     */
    function useWorkflowEvents(ctx: WorkflowClientContext, onChanged: () => void): void {
      useEffect(() => {
        // 生命周期与重连状态：disposed 防止卸载后重连/通知；reconnectTimer 管理重连；
        // abort 在每次重连时替换，供 fetch 使用；debounce 合并短时间内的多次通知。
        let disposed = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let abort = new AbortController();
        let debounce: ReturnType<typeof setTimeout> | null = null;
        // 防抖后调用上层刷新；重复触发时重置 90ms 计时器，避免一次状态变更引发多次拉取。
        const notify = (): void => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => {
            debounce = null;
            if (!disposed) onChanged();
          }, 90);
        };
        // 建立一次 SSE 连接并持续读取；正常结束或异常后由下方统一安排重连。
        const listen = async (): Promise<void> => {
          try {
            const response = await fetch('/api/workflow/events', {
              method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: abort.signal,
            });
            if (!response.ok || !response.body) throw new Error(`events HTTP ${response.status}`);
            // 流式读取并按双换行切帧；TextDecoder 的 stream:true 处理跨 chunk 的多字节字符。
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let split: number;
              // 一个 chunk 可能包含多帧或半帧：只消费完整帧，剩余部分留在 buffer 等下次拼接。
              while ((split = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, split);
                buffer = buffer.slice(split + 2);
                for (const line of frame.split('\n')) {
                  if (!line.startsWith('data:')) continue;
                  try {
                    const event: unknown = JSON.parse(line.slice(5).trim());
                    // 只识别失效通知类型；其它事件与解析失败都静默忽略，不触发刷新。
                    if (isRecord(event) && event.type === 'changed') notify();
                  } catch { /* ignore malformed or partial SSE frames */ }
                }
              }
            }
          } catch (error) {
            // 卸载触发的 abort 不再重连；其它网络/HTTP/读取错误落到下面的重连逻辑。
            if (disposed || isAbortError(error)) return;
          }
          // 流结束或出错后，固定 1800ms 延迟重连；每次重连换新的 AbortController。
          if (!disposed) reconnectTimer = setTimeout(() => {
            if (disposed) return;
            abort = new AbortController();
            listen();
          }, 1800);
        };
        // 5 秒轮询兜底：与 SSE 共用 notify（同样节流/防抖），SSE 正常时也保持周期校准。
        const interval = setInterval(notify, 5000);
        listen();
        return () => {
          // 卸载清理：标记 disposed 以阻止延迟回调，清空所有定时器，并中止正在进行的 SSE 读取。
          disposed = true;
          clearInterval(interval);
          if (reconnectTimer) clearTimeout(reconnectTimer);
          if (debounce) clearTimeout(debounce);
          abort.abort();
        };
      }, []);
    }

    // -------------------------------------------------------------------------
    // Workbench：状态容器、数据加载、写操作与整体布局
    // -------------------------------------------------------------------------
    /**
     * 工厂：接收宿主上下文 ctx，返回 Workbench 函数组件（供 `main` Slot 注册）。
     * 之所以用工厂而不是直接导出组件：Slot 注册要求组件接收宿主传入的 props（这里不需要），
     * 而组件又需要访问 ctx（locale/slots/uiWorkspace）；makeWorkbench 在 apply 时调用一次，
     * 把 ctx 闭包进 Workbench。
     * Workbench 集中管理：
     * - 全部状态：locale、工作区/定义/运行列表、当前选择、运行详情、加载/错误/忙碌、通知、
     *   刷新信号、弹窗开关、受控表单（信任勾选、反馈、重试原因）、详情页视图 detailView；
     * - 三个数据加载 effect：工作区列表、定义+运行列表、运行详情，以及取消竞态标记；
     * - 画布上下文派生：当前定义、该定义的 runs（按更新时间倒序）、最新/活动 run 默认选择与
     *   列表刷新回退（两个专用 effect）、当前 run 详情校验（activeRunDetail）；
     * - SSE/轮询失效通知到 reload、成功通知 5 秒自动关闭；
     * - 写操作：信任/撤销、启动、暂停/恢复/取消、人工批准/拒绝、重试、打开会话；
     * - 画布/浮层渲染：顶部浮动栏、CanvasStage（含节点与背景）、RunDock、runError 小卡、
     *   居中状态卡（加载/空/错误/定义无效）、覆盖式详情页（DefinitionPanel / RunPanel /
     *   StageParamsView）、弹窗挂载、详情滚动复位与焦点/Escape 处理。
     * - 选择切换处理器（selectWorkspace/selectDefinition/selectRun）、节点/锚点打开详情
     *   （openStageDetail/openDefinitionDetail）、顶部主按钮启动校验（requestStart）。
     * 子组件（DefinitionPanel/RunPanel/StartModal 等）不直接发写请求，只通过回调把用户意图
     * 交回这里，因此核对数据流和竞态时先看本函数。
     * 并发模型：RPC 均为异步且不中止；每个 effect 用局部 cancelled 忽略迟到响应；写操作通过
     * busy 禁用 UI，命令携带 commandId（幂等）与 expectedRevision/expectedDefinitionHash
     * （乐观并发/防 TOCTOU），冲突时由 handleError 统一提示并刷新。
     */
    function makeWorkbench(ctx: WorkflowClientContext): () => ReactElement {
      return function Workbench(): ReactElement {
        // —— 语言与翻译 ——
        // locale 存在 React 状态中，初始值取宿主快照；宿主语言变化时通过 subscribe 回调更新，
        // 触发整棵工作台重新渲染。effect 返回 subscribe 的取消订阅函数，卸载时清理。
        const [locale, setLocale] = useState<string>(() => currentLocale(ctx));
        useEffect(() => ctx.locale.subscribe(() => setLocale(currentLocale(ctx))), []);
        // 每次渲染按当前 locale 生成 t；子组件拿到的 t 会随语言切换而更新。
        const t: Translate = (key, vars) => translate(locale, key, vars);
        // —— 数据列表与画布选择上下文 ——
        // workspaces/workspaceId：工作区下拉选项与当前工作区；workspaceId 变化触发定义+运行重载。
        // definitions/runs：当前工作区的定义列表与运行列表（仅当前工作区，延续 workspace 隔离）。
        // selectedDefinitionId：顶部“工作流”下拉的选择；决定画布节点、运行候选与详情上下文。
        // selectedRunId：当前定义的运行选择；runsForDefinition 排序后默认最新 run，可为 null。
        // runDetail：当前选中运行的完整详情（仅当 run.id === selectedRunId 且选择未变时消费）。
        // selectedStageId：详情页 RunPanel 的时间线选中阶段；打开阶段详情时同步。
        // detailView：null 显示画布；definition 打开定义详情；stage 打开阶段详情（覆盖画布，
        // CanvasStage 仍挂载并用 isHidden 隐藏，返回时保留 view/positions；切换上下文时关闭）。
        const [workspaces, setWorkspaces] = useState<WorkflowWorkspace[]>([]);
        const [workspaceId, setWorkspaceId] = useState<string>('');
        const [definitions, setDefinitions] = useState<WorkflowDefinitionItem[]>([]);
        const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
        const [selectedDefinitionId, setSelectedDefinitionId] = useState<string | null>(null);
        const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
        const [runDetail, setRunDetail] = useState<WorkflowRunDetail | null>(null);
        const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
        const [detailView, setDetailView] = useState<DetailView | null>(null);
        // —— 加载态、错误与全局忙碌 ——
        // loading：工作区上下文（定义+运行列表）是否处于“真实切换/首次加载”中；仅
        // previousWorkspaceRef 判定为切换时置 true，后台刷新不置，避免画布闪 loading。
        // definitionsError / runError：列表加载或运行详情加载失败的本地化文案；列表错误覆盖
        // 画布显示错误卡，运行详情错误以画布上方的小错误卡展示（不遮挡阶段节点，可重试）。
        // busy：写操作（runCommand/submitStart/openSession）进行中；禁用按钮/输入、设置
        // aria-busy。它只是渲染态标记，不是互斥锁（防止并发主要靠按钮 disabled）。
        // workspacesLoading：工作区列表加载中（初始为 true，也是 refresh 时禁用控件的条件）。
        const [loading, setLoading] = useState<boolean>(true);
        const [definitionsError, setDefinitionsError] = useState<string | null>(null);
        const [runError, setRunError] = useState<string | null>(null);
        const [busy, setBusy] = useState<boolean>(false);
        // —— 通知与刷新信号 ——
        // notice：主区域顶部浮层通知；success 由下方 effect 5 秒后自动清除，error 常驻到手动
        // 关闭/被替换。浮层绝对定位，不占据画布布局高度。
        // reload：递增即触发 definitions/runs 与 run detail 两个 effect 重新拉取（SSE/轮询、
        // 写命令成功、handleError、手动刷新都会递增）。
        // workspacesReload：只递增以重新拉取工作区列表（仅手动刷新/工作区加载失败重试）；
        // 普通 reload 不会连带刷新工作区，避免每次事件都重查工作区。
        const [notice, setNotice] = useState<NoticeState | null>(null);
        const [reload, setReload] = useState<number>(0);
        const [workspacesReload, setWorkspacesReload] = useState<number>(0);
        const [workspacesLoading, setWorkspacesLoading] = useState<boolean>(true);
        const [workspacesError, setWorkspacesError] = useState<string | null>(null);
        // —— 弹窗与受控表单 ——
        // startTarget：非空即打开 StartModal（顶部主按钮/DefinitionPanel/参数视图设为当前定义项）；
        // 成功/关闭时清空。trustChecked：信任前的“已审阅”复选框；切换定义或定义哈希变化时重置。
        // feedback：人工门禁反馈（批准备注/拒绝原因），由 RunPanel 受控读写；拒绝必填。
        // retryReason：人工重试原因；由 RunPanel 受控读写，重试按钮按非空启用。
        // askCancel：为真时打开 CancelModal；仅由取消成功回调或关闭操作复位。
        const [startTarget, setStartTarget] = useState<WorkflowDefinitionItem | null>(null);
        const [trustChecked, setTrustChecked] = useState<boolean>(false);
        const [feedback, setFeedback] = useState<string>('');
        const [retryReason, setRetryReason] = useState<string>('');
        const [askCancel, setAskCancel] = useState<boolean>(false);
        // —— 跨渲染 ref ——
        // detailScrollRef：详情页滚动容器；切换详情/阶段/工作区/定义/运行时把 scrollTop 归零。
        // backBtnRef：从画布打开详情页时把焦点移到“返回画布”按钮；详情内切换阶段不抢焦点。
        // previousWorkspaceRef：上一次真正加载的工作区 id，用来区分“真实切换”和“后台刷新”。
        // loadedRunIdRef：当前详情已成功加载到的 run id，用来区分“切换运行”和“同 run 刷新”。
        // selectedRunIdRef：列表刷新 effect 读取最新选中 run，避免把该 effect 依赖到
        //   selectedRunId 而在 submitStart 后旧 runs 列表尚未刷新时误判、回退掉新运行的选中。
        // dialogOpenRef：详情页 Escape 监听读取；弹窗打开时让弹窗优先关闭（不返回画布）。
        // detailWasOpenRef：区分“打开详情”与“详情内切换阶段”，仅在打开时移动焦点。
        const detailScrollRef = useRef<HTMLDivElement | null>(null);
        const backBtnRef = useRef<HTMLButtonElement | null>(null);
        const previousWorkspaceRef = useRef<string>('');
        const loadedRunIdRef = useRef<string | null>(null);
        const selectedRunIdRef = useRef<string | null>(null);
        selectedRunIdRef.current = selectedRunId;
        const dialogOpenRef = useRef<boolean>(false);
        dialogOpenRef.current = Boolean(startTarget || askCancel);
        const detailWasOpenRef = useRef<boolean>(false);

        // 递增 reload：触发定义/运行列表与运行详情重新拉取，不刷新工作区列表。
        const triggerReload = (): void => setReload((value) => value + 1);
        // 递增两个信号：刷新工作区列表，并同时刷新当前工作区的定义/运行与详情（手动刷新按钮）。
        const triggerRefresh = (): void => {
          setReload((value) => value + 1);
          setWorkspacesReload((value) => value + 1);
        };
        // 订阅 SSE + 5 秒轮询兜底：事件只作为失效通知，去抖后调用 triggerReload；
        // 注意依赖为 []，triggerReload 使用函数式更新所以在闭包里保持有效（详见 Hook 注释）。
        useWorkflowEvents(ctx, triggerReload);
        // 通知超时策略：仅 success 通知在 5 秒后自动清空；error 通知不设定时器，常驻直到用户
        // 点击“关闭提示”、被新通知替换或切换工作区清空。notice 变化时旧计时器在 cleanup 中
        // 取消；卸载时同样清理，避免对已卸载组件 setState。
        useEffect(() => {
          if (!notice || notice.kind !== 'success') return undefined;
          const timer = setTimeout(() => setNotice(null), 5000);
          return () => clearTimeout(timer);
        }, [notice]);

        /**
         * 加载工作区列表：挂载时与 workspacesReload 变化（手动刷新/错误重试）时触发。
         * - 不依赖 reload：SSE/轮询/写命令触发的 reload 不会重查工作区列表；
         * - 进入时先置 workspacesLoading=true 并清错误；期间工作区下拉与刷新按钮禁用，
         *   画布在 workspacesLoading 期间统一显示居中 loading 卡（每次拉取工作区都如此，
         *   CanvasStage 仍在浮层下保留挂载，避免手动刷新丢失视图/节点位置）；
         * - cancelled 防竞态：连续刷新或卸载后，旧请求的迟到响应直接忽略；
         * - 成功：items 缺省 []；当前 workspaceId 仍存在则保留，否则回退第一个工作区/空字符串
         *   （避免刷新把用户选中的工作区冲掉）。只要发生实际切换（含当前工作区被移除后的回退），
         *   立即清空定义/运行/选择/详情/阶段/受控输入/弹窗/通知，保证旧工作区上下文绝不串到新
         *   工作区；workspaceId 在 effect 触发时从当次渲染闭包捕获（workspacesReload 变化会重建
         *   effect），这样可以在同一个成功回调里同步完成清理；
         * - 失败：记录 workspacesError，并清空 workspaces/workspaceId 以及定义/运行列表、选择、
         *   运行详情与相关错误；画布改为显示错误态卡片（重试按钮调用 triggerRefresh）；
         * - cleanup 把 cancelled 置 true。
         */
        useEffect(() => {
          let cancelled = false;
          setWorkspacesLoading(true);
          setWorkspacesError(null);
          // 拉取工作区列表；成功后决定是否保留当前选择，并在实际切换工作区时清理下游上下文。
          rpc<WorkflowWorkspaceList>('workspaces.list', {}).then((value) => {
            if (cancelled) return;
            const items = (value && value.items) || [];
            setWorkspaces(items);
            setWorkspacesLoading(false);
            // 只有当前 workspaceId 仍在新列表中才保留，否则选第一项或清空。
            const currentWorkspace = workspaceId;
            const nextWorkspaceId = currentWorkspace && items.some((item) => item.id === currentWorkspace)
              ? currentWorkspace
              : ((items[0] && items[0].id) || '');
            if (nextWorkspaceId !== currentWorkspace) {
              setWorkspaceId(nextWorkspaceId);
              setDefinitions([]);
              setRuns([]);
              setDefinitionsError(null);
              setRunError(null);
              setSelectedDefinitionId(null);
              setSelectedRunId(null);
              setRunDetail(null);
              setSelectedStageId(null);
              setDetailView(null);
              setFeedback('');
              setRetryReason('');
              setTrustChecked(false);
              setStartTarget(null);
              setAskCancel(false);
              setNotice(null);
            }
          }).catch((error: unknown) => {
            if (cancelled) return;
            setWorkspacesLoading(false);
            // 加载失败时彻底回到“无工作区”状态，避免残留旧工作区的列表/详情误导用户。
            setWorkspacesError(friendlyError(t, error));
            setWorkspaces([]);
            setWorkspaceId('');
            setDefinitions([]);
            setRuns([]);
            setSelectedDefinitionId(null);
            setSelectedRunId(null);
            setRunDetail(null);
            setRunError(null);
            setDefinitionsError(null);
            setSelectedStageId(null);
            setDetailView(null);
            setFeedback('');
            setRetryReason('');
            setTrustChecked(false);
            setStartTarget(null);
            setAskCancel(false);
            setNotice(null);
          });
          return () => { cancelled = true; };
        }, [workspacesReload]);

        /**
         * 加载当前工作区的定义列表与运行列表：依赖 [workspaceId, reload]。
         * 触发来源：切换工作区、reload 递增（SSE/轮询失效通知、写命令成功、handleError、
         * 手动刷新按钮会同时递增 reload 与 workspacesReload）。
         * - workspaceId 为空：重置 previousWorkspaceRef、清空列表与 definitionsError、关闭
         *   loading，直接返回（不请求、不设 cancelled 清理）；
         * - 竞态：局部 cancelled 在依赖变化/卸载时置 true，迟到响应被丢弃；
         * - previousWorkspaceRef 判定“真实切换”：只有 workspaceId 与上次加载值不同才置
         *   loading=true 并清 definitionsError；后台刷新（同一工作区、仅 reload 变化）不置
         *   loading，也不先清空 definitions/runs，因此画布节点保持挂载、不闪白；
         * - 请求：definitions.list 与 runs.list 用 Promise.all 并行；任一失败整体进入 catch；
         * - 成功：原位更新 definitions/runs，清 definitionsError；selectedDefinitionId 若仍存在
         *   则保留，否则选第一个定义或 null；运行选择不在此 effect 里直接改，而由上方
         *   “定义变化 effect”和“列表刷新回退 effect”按最新 runs/当前定义校准（保留仍有效的
         *   selectedRunId，否则回退最新或 null；运行被移除时关闭阶段详情、清空受控输入）；
         *   最后关闭 loading；
         * - 失败：记录 definitionsError，清空 definitions/runs/定义选择/运行选择/详情/运行错误；
         *   画布显示错误态卡片（重试调用 triggerReload）。
         * 注意：错误文案在失败时已本地化为字符串存入 state，之后切换语言不会重译旧错误；
         * 下次成功刷新或触发新错误时会更新。
         */
        useEffect(() => {
          if (!workspaceId) {
            previousWorkspaceRef.current = '';
            setDefinitions([]);
            setRuns([]);
            setDefinitionsError(null);
            setLoading(false);
            return undefined;
          }
          let cancelled = false;
          // Background refresh (SSE/periodic) updates lists in place. Only a
          // real workspace switch shows the full loading state; keeping the
          // current lists mounted avoids stealing focus and scroll position.
          if (previousWorkspaceRef.current !== workspaceId) {
            previousWorkspaceRef.current = workspaceId;
            setLoading(true);
            setDefinitionsError(null);
          }
          // 两个列表请求并行；任一失败都会进入 catch（不会出现只更新一半列表的情况）。
          Promise.all([
            rpc<WorkflowDefinitionList>('definitions.list', { workspaceId }),
            rpc<WorkflowRunList>('runs.list', { workspaceId }),
          ]).then(([definitionValue, runValue]) => {
            if (cancelled) return;
            const items = (definitionValue && definitionValue.items) || [];
            setDefinitionsError(null);
            setDefinitions(items);
            setRuns((runValue && runValue.items) || []);
            // 保留仍然存在的定义选择；否则回退到第一个定义（或 null 让画布显示选择引导）。
            setSelectedDefinitionId((current) => {
              if (current && items.some((item) => item.id === current)) return current;
              return items[0] ? items[0].id : null;
            });
            setLoading(false);
          }).catch((error: unknown) => {
            if (cancelled) return;
            setLoading(false);
            // 列表加载失败：展示错误卡并清空依赖这些列表的选择/详情，避免展示过期数据。
            setDefinitionsError(friendlyError(t, error));
            setDefinitions([]);
            setRuns([]);
            setSelectedDefinitionId(null);
            setSelectedRunId(null);
            setRunDetail(null);
            setRunError(null);
            setSelectedStageId(null);
            setDetailView(null);
            setFeedback('');
            setRetryReason('');
          });
          return () => { cancelled = true; };
        }, [workspaceId, reload]);

        /**
         * 加载当前选中运行的详情：依赖 [selectedRunId, reload]。
         * 触发来源：切换运行下拉（selectedRunId 变化）、启动成功（submitStart 选中新 run 并
         * 触发 reload）、后台刷新（reload 递增）。
         * - 无 selectedRunId：清 loadedRunIdRef/runDetail/runError 并返回；
         * - 竞态与防闪白：
         *   * 局部 cancelled 丢弃依赖变化/卸载后的迟到响应；
         *   * 仅当 loadedRunIdRef.current !== selectedRunId（真正切换到新 run）才先清空旧详情与
         *     错误；同一 run 的后台刷新保留旧详情，待新响应到达后原位替换，避免闪 loading 与
         *     焦点/滚动跳动；
         *   * 响应必须满足 value.run.id === selectedRunId 才写入，否则当作加载失败（errRunLoad），
         *     防止旧请求或错误响应覆盖当前选择；渲染层还会再次核对 runDetail.run.id。
         * - 成功：记录 loadedRunIdRef=selectedRunId，写入详情并清除 runError；
         * - 失败：清 loadedRunIdRef；若错误码为 run/not-found，视为运行已不存在，静默清空
         *   selectedRunId 与详情并关闭阶段详情（画布节点回退为待运行）；其它错误清空详情并
         *   设置 runError（画布上方小错误卡/参数视图 callout 展示，重试触发 reload）。
         * - 不依赖 workspaceId：运行 id 全局唯一，切换工作区时由 selectWorkspace 先清空选择。
         */
        useEffect(() => {
          if (!selectedRunId) {
            loadedRunIdRef.current = null;
            setRunDetail(null);
            setRunError(null);
            return undefined;
          }
          let cancelled = false;
          // 真实切换运行才清空；同 run 刷新保留旧详情直到新数据回来（后台原位更新）。
          if (loadedRunIdRef.current !== selectedRunId) {
            setRunDetail(null);
            setRunError(null);
          }
          rpc<WorkflowRunDetail>('runs.get', { runId: selectedRunId }).then((value) => {
            if (cancelled) return;
            // 响应必须对应当前选中的 run；否则按加载失败处理，避免写入错位详情。
            if (!value || !value.run || value.run.id !== selectedRunId) {
              setRunError(t('errRunLoad'));
              return;
            }
            loadedRunIdRef.current = selectedRunId;
            setRunDetail(value);
            setRunError(null);
          }).catch((error: unknown) => {
            if (cancelled) return;
            loadedRunIdRef.current = null;
            // 运行已不存在：静默退出查看；其它错误：保留选择并展示错误卡。
            if (errorInfo(error).code === 'run/not-found') {
              setSelectedRunId(null);
              setRunDetail(null);
              setSelectedStageId(null);
              // 运行已不存在：关闭阶段详情（定义详情仍可保留），画布回退到待运行节点。
              setDetailView((view) => (view && view.kind === 'stage' ? null : view));
            } else {
              setRunDetail(null);
              setRunError(friendlyError(t, error));
            }
          });
          return () => { cancelled = true; };
        }, [selectedRunId, reload]);

        // 详情页滚动复位：切换详情/阶段/工作区/定义/运行后把滚动容器归零。
        // detailView 对象在阶段切换时会更新，因此也覆盖 RunPanel 时间线换阶段；不含 reload，
        // 后台刷新保持用户滚动位置。
        useEffect(() => {
          if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
        }, [detailView, workspaceId, selectedDefinitionId, selectedRunId]);

        // 打开详情时把焦点移到“返回画布”按钮（仅画布→详情；详情内切换阶段不抢焦点）。
        const detailOpen = detailView !== null;
        useEffect(() => {
          if (detailOpen && !detailWasOpenRef.current && backBtnRef.current) backBtnRef.current.focus();
          detailWasOpenRef.current = detailOpen;
        }, [detailOpen]);

        // 详情页 Escape 返回画布：只在详情打开时注册 document keydown；弹窗打开时
        // dialogOpenRef 为真，让 Modal 自己的 Escape 优先关闭弹窗。注意 Modal 与这里都挂在
        // document 上，Modal 关闭弹窗时本次事件仍会到达这里，所以必须靠 ref 跳过，避免
        // 同一次 Escape 既关弹窗又返回画布。
        useEffect(() => {
          if (!detailView) return undefined;
          const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== 'Escape' || dialogOpenRef.current) return;
            setDetailView(null);
          };
          document.addEventListener('keydown', onKeyDown);
          return () => document.removeEventListener('keydown', onKeyDown);
        }, [detailView]);

        // 定义切换（含列表刷新导致的回退）：关闭旧详情/阶段与受控输入，并为新定义选择最新 run。
        // 依赖只有 selectedDefinitionId：只在定义改变时触发；不依赖 runs 变化，避免在
        // submitStart 刚选中新 run、runs 列表尚未刷新时误清选择。
        useEffect(() => {
          setDetailView(null);
          setSelectedStageId(null);
          setFeedback('');
          setRetryReason('');
          const candidates = runsForDefinition(runs, selectedDefinitionId);
          setSelectedRunId((current) => {
            if (current && candidates.some((run) => run.id === current)) return current;
            return candidates.length > 0 ? candidates[0].id : null;
          });
        }, [selectedDefinitionId]);

        // 列表刷新后的运行回退：当前 run 仍在当前定义的 runs 中则保留，否则回退最新 run 或 null。
        // 依赖 [runs, selectedDefinitionId] 而不是 selectedRunId：用户切换运行或 submitStart 设置
        // 新 run 时不需要校验；只有服务端 runs 列表刷新后才按最新列表校准（读取 selectedRunIdRef）。
        useEffect(() => {
          if (!selectedDefinitionId) {
            if (selectedRunIdRef.current !== null) setSelectedRunId(null);
            return;
          }
          const candidates = runsForDefinition(runs, selectedDefinitionId);
          const current = selectedRunIdRef.current;
          if (current && candidates.some((run) => run.id === current)) return;
          const next = candidates.length > 0 ? candidates[0].id : null;
          if (current !== next) {
            setSelectedRunId(next);
            // 运行被移除/切换时关闭旧阶段详情并清空受控输入；已打开的定义详情不受影响。
            setDetailView((view) => (view && view.kind === 'stage' ? null : view));
            setSelectedStageId(null);
            setFeedback('');
            setRetryReason('');
          }
        }, [runs, selectedDefinitionId]);

        // 当前选中的定义对象：从列表按 selectedDefinitionId 查找；找不到时为 null
        // （例如列表刷新后定义被移除，此时画布显示空态/错误卡，不渲染旧定义节点）。
        const selectedDefinition = useMemo<WorkflowDefinitionItem | null>(
          () => definitions.find((item) => item.id === selectedDefinitionId) || null,
          [definitions, selectedDefinitionId],
        );
        // 工作区“忙碌中的运行”：列表中第一个状态不是 succeeded/cancelled 的运行。
        // 注意 failed 也视为 active（等待人工重试或取消），因此会禁用“启动运行”并提示忙碌；
        // 仅 succeeded 与 cancelled 被视为终结。由 runs 列表推导，SSE/轮询刷新会更新它。
        const activeRun = useMemo<WorkflowRunSummary | null>(
          () => runs.find((item) => !['succeeded', 'cancelled'].includes(item.status)) || null,
          [runs],
        );
        // 当前定义对应的运行（按更新时间倒序）：运行下拉、默认选择、RunDock 摘要都基于它。
        const definitionRuns = useMemo<WorkflowRunSummary[]>(
          () => runsForDefinition(runs, selectedDefinitionId),
          [runs, selectedDefinitionId],
        );
        // 当前选中运行的列表摘要（详情尚未加载时用于 RunDock / 详情头部）；可能为 null。
        const selectedRunSummary = useMemo<WorkflowRunSummary | null>(
          () => definitionRuns.find((run) => run.id === selectedRunId) || null,
          [definitionRuns, selectedRunId],
        );
        // 校验后的运行详情：只有 runDetail.run.id === selectedRunId 时才消费，防止旧响应错位。
        const activeRunDetail = runDetail && selectedRunId && runDetail.run.id === selectedRunId ? runDetail : null;
        const selectedDefinitionName = selectedDefinition ? (selectedDefinition.definition?.name || selectedDefinition.id) : '';
        const selectedDefinitionValid = Boolean(selectedDefinition && selectedDefinition.ok && selectedDefinition.definition);

        // 详情内阶段校验：当前定义移除该阶段（如刷新后 YAML 改动）时关闭阶段详情并回到画布。
        useEffect(() => {
          if (!detailView || detailView.kind !== 'stage') return;
          const definition = selectedDefinition && selectedDefinition.definition;
          if (!definition || !definition.stages.some((stage) => stage.id === detailView.stageId)) {
            setDetailView(null);
            setSelectedStageId(null);
          }
        }, [detailView, selectedDefinition]);

        // 信任勾选复位：切换定义（id 变化）或定义哈希变化（重载后内容/角色版本变化）时取消勾选，
        // 强制用户针对当前审查的版本重新确认。成功信任时 trust 处理函数也会主动清空。
        const selectedHash = selectedDefinition ? selectedDefinition.definitionHash : null;
        useEffect(() => { setTrustChecked(false); }, [selectedDefinitionId, selectedHash]);

        /** 写入新通知（直接替换旧通知）；通知自动关闭/常驻策略见上方 notice effect。 */
        const showNotice = (kind: NoticeKind, text: string): void => setNotice({ kind, text });
        /**
         * 统一错误处理（runCommand 的 catch 与 openSession 的 catch 调用）。
         * - run/revision-conflict 是乐观并发下的预期结果：只提示“状态已变化，已加载最新状态”，
         *   不加“操作失败”前缀；
         * - 其它错误显示 `${actionFailed}: ${friendlyError(error)}`；
         * - 无论哪种错误都 triggerReload，让界面尽快回到服务端最新状态（失败也可能伴随状态变化）；
         * - 不负责复位 busy（由调用方 finally 处理），也不会抛出。
         * 前端校验错误（如 decideGate 的拒绝反馈必填）直接用 showNotice，不经过此函数也不 reload。
         */
        const handleError = (error: unknown): void => {
          if (errorInfo(error).code === 'run/revision-conflict') {
            showNotice('error', t('revisionConflict'));
          } else {
            showNotice('error', `${t('actionFailed')}: ${friendlyError(t, error)}`);
          }
          triggerReload();
        };

        /**
         * 写命令通用包装（信任/撤销、运行暂停恢复取消、人工批准拒绝、阶段重试）。
         * 行为：进入时置 busy=true（禁用全部写操作）→ 调用 rpc → 成功时可选显示 successKey
         * 对应成功通知 → triggerReload 让列表/详情重新校准 → 返回 value；失败时交给 handleError
         * 提示并刷新，返回 null 让调用方跳过成功后的本地状态更新；finally 复位 busy。
         * - 返回 null 表示“本次命令未成功”，调用方据此决定是否清空反馈/更新详情/关闭弹窗；
         * - successKey 参数目前没有调用方传入（成功通知仅 submitStart 显示 started），保留为
         *   通用能力；若新增操作需要成功提示可直接使用；
         * - 命令的幂等 commandId 与 expectedRevision/expectedDefinitionHash 由调用方构造并传入；
         * - 无内部互斥锁：并发保护依赖 busy 禁用按钮与 commandId/revision；不要从代码路径绕过
         *   按钮禁用而重复调用。
         */
        const runCommand = async <T>(method: string, params: WorkflowRpcParams, successKey?: string): Promise<T | null> => {
          setBusy(true);
          try {
            const value = await rpc<T>(method, params);
            if (successKey) showNotice('success', t(successKey));
            // 成功后统一触发 reload：列表/详情以服务端返回和重新拉取为准。
            triggerReload();
            return value;
          } catch (error) {
            // 错误已转为通知并触发刷新；返回 null 供调用方判断失败。
            handleError(error);
            return null;
          } finally {
            setBusy(false);
          }
        };

        /**
         * 切换工作区（工作区下拉 onChange）。
         * 立即进入 loading（真实切换，列表尚未回来时画布显示居中加载卡），并清空所有下游状态：
         * 定义/运行列表、错误、定义/运行选择、运行详情、阶段选择、详情页、受控输入、弹窗与
         * 当前通知。CanvasStage 以 workspaceId|definitionId 为 key，切工作区会自动重建并只
         * 读取新工作区自己的 localStorage 视图/位置，旧工作区的选择不会串入新画布。
         * 实际加载由 [workspaceId, reload] effect 完成（此时 previousWorkspaceRef 仍是旧值，
         * 也会触发 loading=true 与清 definitionsError）。
         */
        const selectWorkspace = (nextId: string): void => {
          setLoading(true);
          setWorkspaceId(nextId);
          setDefinitions([]);
          setRuns([]);
          setDefinitionsError(null);
          setRunError(null);
          setSelectedDefinitionId(null);
          setSelectedRunId(null);
          setRunDetail(null);
          setSelectedStageId(null);
          setDetailView(null);
          setFeedback('');
          setRetryReason('');
          setTrustChecked(false);
          setStartTarget(null);
          setAskCancel(false);
          setNotice(null);
        };

        /**
         * 切换工作流定义（顶部“工作流”下拉 onChange）：立即清理旧运行/详情/阶段/详情页与
         * 受控输入；实际最新 run 的选择由 selectedDefinitionId 变化 effect 负责（从当前 runs
         * 中按更新时间挑最新；无运行则为 null）。busy/loading 时下拉被禁用，避免并发切换。
         */
        const selectDefinition = (nextId: string): void => {
          if (!nextId) return;
          setSelectedDefinitionId(nextId);
          setSelectedRunId(null);
          setRunDetail(null);
          setRunError(null);
          setSelectedStageId(null);
          setDetailView(null);
          setFeedback('');
          setRetryReason('');
        };

        /**
         * 切换运行（顶部“运行”下拉 onChange；选项仅当前定义的 runs，按更新时间倒序）。
         * 空值表示无运行（选中 null，画布节点回退为待运行）。切换后关闭阶段详情回画布，
         * 清空旧详情/错误/阶段/受控输入；详情由 run-detail effect 加载，随后画布状态与
         * RunDock 随轮询自动更新。
         */
        const selectRun = (nextId: string): void => {
          const normalized = nextId || null;
          if (normalized === selectedRunId) return;
          setSelectedRunId(normalized);
          setRunDetail(null);
          setRunError(null);
          setSelectedStageId(null);
          setDetailView(null);
          setFeedback('');
          setRetryReason('');
        };

        /**
         * 信任当前精确版本：`definitions.trust`。
         * 提交 workspaceId、definitionId、expectedDefinitionHash（来自当前列表项）与新的 commandId；
         * 服务端据此确认“用户审阅的版本 == 即将信任的版本”（防 TOCTOU）。成功后清空审阅复选框，
         * 由 runCommand 触发 reload 更新 trusted 徽标与启动按钮；失败由 handleError 提示。
         */
        const trust = async (item: WorkflowDefinitionItem): Promise<void> => {
          const value = await runCommand<WorkflowDefinitionCommandResult>('definitions.trust', {
            workspaceId,
            definitionId: item.id,
            expectedDefinitionHash: item.definitionHash,
            commandId: newCommandId(),
          });
          if (value) setTrustChecked(false);
        };
        /**
         * 撤销信任：`definitions.revokeTrust`，同样携带 expectedDefinitionHash 与新的 commandId，
         * 保证撤销的是当前审阅的版本；成功后依赖 runCommand 的 reload 刷新列表。
         */
        const revokeTrust = async (item: WorkflowDefinitionItem): Promise<void> => {
          await runCommand<WorkflowDefinitionCommandResult>('definitions.revokeTrust', {
            workspaceId, definitionId: item.id,
            expectedDefinitionHash: item.definitionHash, commandId: newCommandId(),
          });
        };
        /**
         * 提交启动运行（StartModal.onSubmit）：`runs.start`。
         * 参数：workspaceId、当前 startTarget.id、expectedDefinitionHash（防审阅后定义/角色变化）、
         * 用户输入 inputs、新的 commandId（每次提交新的幂等键，失败后用户修改再提交是新命令）。
         * 流程：busy=true → rpc → 成功后关闭 StartModal、选中新 run 及其 currentStageId、先把
         * 返回详情写入 runDetail、显示 started 成功通知、triggerReload；返回 value。
         * 错误处理：本函数不 catch，异常向外抛给 StartModal 的 submit 捕获并用 friendlyError
         * 显示在弹窗内（弹窗保持打开）；finally 复位 busy。
         * 说明：设置 selectedRunId 后，run-detail effect 仍会按 runs.get 再拉一次权威详情；
         * 此时 loadedRunIdRef 尚未指向新 run，所以 effect 会先清空本地详情再加载（可能短暂显示
         * loading），最终以 runs.get 结果为准；reload 也同时触发该次校准。
         * 若 startTarget 为空（防御分支）直接返回 undefined，不请求也不关闭弹窗。
         */
        const submitStart = async (inputs: Record<string, string>): Promise<WorkflowRunDetail | undefined> => {
          setBusy(true);
          try {
            if (!startTarget) return undefined;
            const value = await rpc<WorkflowRunDetail>('runs.start', {
              workspaceId,
              definitionId: startTarget.id,
              expectedDefinitionHash: startTarget.definitionHash,
              inputs,
              commandId: newCommandId(),
            });
            setStartTarget(null);
            const run = value.run;
            // 选中新运行与它的当前阶段，并立即写入返回详情；关闭定义详情回到画布，随后
            // run-detail effect 与 reload 会再校准一次。先同步 loadedRunIdRef 让 effect 把返回
            // 详情视为“同一 run 的已有详情”，避免刚启动时清空详情造成节点短暂闪回待运行；
            // runs 列表刷新 effect 不会误回退新 run：它依赖 runs 而不是 selectedRunId，且用
            // selectedRunIdRef 读取最新选择。
            loadedRunIdRef.current = run.id;
            setSelectedRunId(run.id);
            setSelectedStageId(run.currentStageId);
            setDetailView(null);
            setFeedback('');
            setRetryReason('');
            setRunDetail(value);
            showNotice('success', t('started'));
            triggerReload();
            return value;
          } finally {
            setBusy(false);
          }
        };
        // 以下两个值在每次渲染时从当前详情取得，供异步处理函数在点击时形成闭包快照：
        // currentRevision 是运行命令的乐观并发版本号；currentRunId 用于校验处理期间选择未变。
        // 若后台刷新带来新 revision，旧点击会携带旧值并收到 run/revision-conflict → 提示+reload。
        const currentRevision = runDetail ? runDetail.run.revision : null;
        const currentRunId = selectedRunId;
        /**
         * 运行级命令：暂停/恢复/取消。
         * 前置校验：已选中 run 且 runDetail 存在且详情 id 与当前选择一致（防止对旧详情操作）；
         * 提交 runId、workspaceId、expectedRevision（当前详情 revision）与新的 commandId；
         * 成功后用返回的 WorkflowRunDetail 直接覆盖 runDetail（立即反映新状态），取消成功时
         * 关闭确认弹窗；reload（runCommand 内）再从服务端校准。失败时弹窗保持打开、由通知条
         * 显示错误。注意：取消按钮只调用 onAskCancel 打开弹窗，真正执行在 CancelModal.onConfirm。
         */
        const runAction = async (method: RunActionMethod): Promise<void> => {
          if (!currentRunId || !runDetail || runDetail.run.id !== currentRunId) return;
          const value = await runCommand<WorkflowRunDetail>(method, {
            runId: currentRunId, workspaceId, expectedRevision: currentRevision, commandId: newCommandId(),
          });
          if (value) {
            setRunDetail(value);
            if (method === 'runs.cancel') setAskCancel(false);
          }
        };
        /**
         * 人工门禁决定：批准（approve=true）或拒绝（approve=false）。
         * 前置校验：当前运行/详情存在且 id 一致；拒绝时 feedback.trim() 必须非空，否则只显示
         * “操作失败：必须填写拒绝原因”的通知并中止（不发 RPC、不 reload）。批准允许空反馈。
         * 定位目标门禁：取当前阶段的定义与最新 attempt，按第一个 manual 门禁的下标 gateIndex
         * 找对应 gateResult（与 RunPanel 的展示条件一致）；若找不到（例如状态已被刷新）则静默返回。
         * 提交 `gates.approve` / `gates.reject`：runId、workspaceId、expectedRevision、gateEvaluationId
         * （锁定同一次评估）、gateIndex、feedback（trim 后）、commandId。成功后清空 feedback 并用
         * 返回详情覆盖 runDetail；失败由 runCommand 通知并刷新（后端 gate/feedback-required、
         * gate/already-decided 等错误码由 friendlyError 映射）。
         */
        const decideGate = async (approve: boolean): Promise<void> => {
          if (!currentRunId || !runDetail || runDetail.run.id !== currentRunId) return;
          // 拒绝必填的前端兜底校验（按钮也已禁用空反馈，这里防止其它调用路径绕过）。
          if (!approve && !feedback.trim()) {
            showNotice('error', `${t('actionFailed')}: ${t('errRejectFeedback')}`);
            return;
          }
          const stage = runDetail.run.stages[runDetail.run.currentStageId];
          const defStage = runDetail.run.definition.stages.find((item) => item.id === stage.id);
          if (!defStage) return;
          const manualIndex = defStage.gates.findIndex((gate) => gate.type === 'manual');
          const attempt = stage.attemptRecords[stage.attemptRecords.length - 1];
          // 只对最新 attempt 上的该人工门禁结果提交决定；拿不到结果说明界面已过期，直接返回。
          const result = attempt && (attempt.gateResults || []).find((item) => item.gateIndex === manualIndex);
          if (!result) return;
          const method = approve ? 'gates.approve' : 'gates.reject';
          const value = await runCommand<WorkflowRunDetail>(method, {
            runId: currentRunId, workspaceId, expectedRevision: runDetail.run.revision,
            gateEvaluationId: result.gateEvaluationId, gateIndex: manualIndex,
            feedback: feedback.trim(), commandId: newCommandId(),
          });
          if (value) {
            setFeedback('');
            setRunDetail(value);
          }
        };
        /**
         * 人工重试当前阶段：`stages.retry`。
         * 前置校验：运行/详情存在且 id 一致、当前阶段存在；取 targetAttempt = 当前阶段累计的
         * attempts 次数（标识要重试的阶段尝试），提交 reason（trim 后）、expectedRevision、
         * commandId。成功后清空 retryReason 并用返回详情覆盖 runDetail；失败由 runCommand 通知。
         * 空原因是否合法由 Host 约束：UI 按钮在 trim 为空时禁用，但本函数未再做空值校验。
         */
        const retryStage = async (reason: string): Promise<void> => {
          if (!currentRunId || !runDetail || runDetail.run.id !== currentRunId) return;
          const stage = runDetail.run.stages[runDetail.run.currentStageId];
          if (!stage) return;
          const targetAttempt = stage.attempts;
          const value = await runCommand<WorkflowRunDetail>('stages.retry', {
            runId: currentRunId, workspaceId, expectedRevision: runDetail.run.revision,
            reason: reason.trim(), targetAttempt, commandId: newCommandId(),
          });
          if (value) {
            setRetryReason('');
            setRunDetail(value);
          }
        };
        /**
         * 打开阶段会话：`sessions.open` → 宿主 ctx.uiWorkspace.openSession(sessionId)。
         * - 传入 runId（currentRunId）与 stageId（RunPanel 当前查看的阶段）；
         * - 成功后把返回的 sessionId 交给宿主切换到该 Agent 会话，不触发 reload、不显示通知
         *   （打开会话不改变运行数据）；失败走 handleError（错误码 session/not-found 等映射为
         *   友好文案并触发 reload）。
         * - 独立管理 busy（与 runCommand 相同），因为成功后的动作是宿主导航而非更新详情。
         * - 按钮显隐由 RunPanel 的 stageCanOpen 判断，未使用 detail.actions.openSession。
         */
        const openSession = async (stageId: string): Promise<void> => {
          setBusy(true);
          try {
            const value = await rpc<WorkflowSessionOpenResult>('sessions.open', { runId: currentRunId, stageId });
            ctx.uiWorkspace.openSession(value.sessionId);
          } catch (error) {
            handleError(error);
          } finally {
            setBusy(false);
          }
        };

        // —— 画布/详情导航与顶部主按钮 ——
        /** 打开定义详情（锚点/顶部按钮/错误卡/信任引导入口）；CanvasStage 保持挂载并隐藏。 */
        const openDefinitionDetail = (): void => setDetailView({ kind: 'definition' });
        /** 打开阶段详情（节点点击/Enter/Space）；同步 selectedStageId 与 detailView，清空受控输入。 */
        const openStageDetail = (stageId: string): void => {
          const definition = selectedDefinition && selectedDefinition.definition;
          if (!definition || !definition.stages.some((stage) => stage.id === stageId)) return;
          setSelectedStageId(stageId);
          setDetailView({ kind: 'stage', stageId });
          setFeedback('');
          setRetryReason('');
        };
        /** RunPanel 时间线换阶段：同步 detailView 与 selectedStageId（不关闭详情、不抢焦点）。 */
        const selectStageInDetail = (stageId: string): void => {
          setSelectedStageId(stageId);
          setDetailView({ kind: 'stage', stageId });
          setFeedback('');
          setRetryReason('');
        };
        /** 返回画布（返回按钮 / Escape）；保留工作流/运行选择与画布状态，轮询继续。 */
        const backToCanvas = (): void => setDetailView(null);

        /**
         * 顶部“启动运行”主按钮：
         * - 无选中定义 / 加载中时按钮 disabled；
         * - 定义无效 → 打开定义详情并提示 errDefinitionInvalid（引导查看校验错误）；
         * - 未信任 → 打开定义详情并提示 errUntrusted（引导审阅并信任精确版本）；
         * - 工作区已有 activeRun → 提示 workspaceBusy（附短 runId），不打开 StartModal；
         * - 已信任、定义有效且无 activeRun → 打开现有 StartModal（setStartTarget）。
         * 不满足条件时主按钮仍可点击，以便给出明确提示并引导到定义详情。
         */
        const requestStart = (): void => {
          if (busy || !selectedDefinition) return;
          if (!selectedDefinition.ok || !selectedDefinition.definition) {
            setDetailView({ kind: 'definition' });
            showNotice('error', t('errDefinitionInvalid'));
            return;
          }
          if (!selectedDefinition.trusted) {
            setDetailView({ kind: 'definition' });
            showNotice('error', t('errUntrusted'));
            return;
          }
          if (activeRun) {
            showNotice('error', `${t('workspaceBusy')}${activeRun.id ? ` (${shortId(activeRun.id, 11)})` : ''}`);
            return;
          }
          setStartTarget(selectedDefinition);
        };

        // —— 顶部浮动栏：品牌 + 工作区/工作流/运行选择 + 校验/信任徽章 + 刷新/详情/启动 ——
        // 选择模型：workspaceId 决定 definitions/runs；selectedDefinitionId 决定画布与运行候选；
        // selectedRunId 仅从当前定义的 runs（按更新时间倒序）中选择，默认最新（none → null）。
        // 三个下拉在 busy/loading/workspacesLoading 时禁用，避免在写操作或切换加载中产生竞态；
        // 启动主按钮在未信任/无效时仍可点击，由 requestStart 打开定义详情并给出明确通知；
        // 有 activeRun 时提示 workspaceBusy（不打开 StartModal）。
        const controlsDisabled = busy || loading || workspacesLoading;
        // 刚启动的新 run 可能还没出现在 runs 列表里（reload 尚未返回）；此时用已校验的
        // activeRunDetail 补一个仅用于展示的当前运行选项，避免运行下拉短暂错显旧运行。
        const extraRunOption = selectedRunId && activeRunDetail && activeRunDetail.run.definitionId === selectedDefinitionId
          && !definitionRuns.some((run) => run.id === selectedRunId)
          ? { id: activeRunDetail.run.id, status: activeRunDetail.run.status }
          : null;
        const startTitle = !selectedDefinition
          ? t('start')
          : (!selectedDefinition.ok || !selectedDefinition.definition)
            ? t('errDefinitionInvalid')
            : !selectedDefinition.trusted
              ? t('errUntrusted')
              : activeRun
                ? t('workspaceBusy')
                : t('start');
        const header = h('header', { className: 'dsh-workflow-header dsh-workflow-topbar' },
          h('div', { className: 'dsh-workflow-brand' },
            h('div', { className: 'dsh-workflow-brandmark' }, h(Glyph, { name: 'workflow', size: 21 })),
            h('div', { style: { minWidth: 0 } },
              h('h1', { className: 'dsh-workflow-title' }, t('canvasTitle')),
              h('div', { className: 'dsh-workflow-subtitle' }, t('canvasSubtitle')),
            ),
          ),
          h('div', { className: 'dsh-workflow-topbar-fields' },
            h('label', { className: 'dsh-workflow-topfield dsh-workflow-topfield--workspace' },
              h('span', { className: 'dsh-workflow-topfield-label' }, t('workspace')),
              h('select', {
                className: 'dsh-workflow-select', value: workspaceId, 'aria-label': t('workspace'),
                disabled: busy || workspacesLoading || workspaces.length === 0,
                onChange: (event) => selectWorkspace(event.target.value),
              },
                workspaces.length === 0
                  ? h('option', { value: '' }, t('noWorkspaces'))
                  : workspaces.map((workspace) => h('option', { key: workspace.id, value: workspace.id }, workspace.title || workspace.id)),
              ),
            ),
            h('label', { className: 'dsh-workflow-topfield dsh-workflow-topfield--workflow' },
              h('span', { className: 'dsh-workflow-topfield-label' }, t('workflowSelect')),
              h('select', {
                className: 'dsh-workflow-select', value: selectedDefinitionId || '', 'aria-label': t('workflowSelect'),
                disabled: controlsDisabled || definitions.length === 0,
                onChange: (event) => selectDefinition(event.target.value),
              },
                definitions.length === 0
                  ? h('option', { value: '' }, t('noDefinitions'))
                  : definitions.map((item) => h('option', { key: item.id, value: item.id },
                    item.definition ? `${item.definition.name} · ${item.id}` : `${item.id} · ${t('invalid')}`)),
              ),
            ),
            h('label', { className: 'dsh-workflow-topfield dsh-workflow-topfield--run' },
              h('span', { className: 'dsh-workflow-topfield-label' }, t('runSelect')),
              h('select', {
                className: 'dsh-workflow-select', value: selectedRunId || '', 'aria-label': t('runSelect'),
                disabled: controlsDisabled || (definitionRuns.length === 0 && !extraRunOption),
                onChange: (event) => selectRun(event.target.value),
              },
                definitionRuns.length === 0 && !extraRunOption
                  ? h('option', { value: '' }, t('noRunForDefinition'))
                  : [
                    selectedRunId ? null : h('option', { key: '__none', value: '' }, t('selectRunPlaceholder')),
                    extraRunOption ? h('option', { key: extraRunOption.id, value: extraRunOption.id },
                      `${statusLabel(t, extraRunOption.status)} · ${shortId(extraRunOption.id, 9)}`) : null,
                    ...definitionRuns.map((run) => h('option', { key: run.id, value: run.id },
                      `${statusLabel(t, run.status)} · ${shortId(run.id, 9)}`)),
                  ],
              ),
            ),
          ),
          h('div', { className: 'dsh-workflow-topbar-actions' },
            selectedDefinition ? h('div', { className: 'dsh-workflow-topbadges' },
              h(Badge, { tone: selectedDefinition.ok ? 'success' : 'danger', label: selectedDefinition.ok ? t('valid') : t('invalid'), t }),
              selectedDefinition.ok ? h(Badge, { tone: selectedDefinition.trusted ? 'success' : 'warn', label: selectedDefinition.trusted ? t('trusted') : t('untrusted'), t }) : null,
            ) : null,
            h('button', {
              type: 'button', className: 'dsh-workflow-icon-btn', title: t('refresh'), 'aria-label': t('refresh'),
              disabled: busy || workspacesLoading, onClick: triggerRefresh,
            }, h(Glyph, { name: 'refresh', size: 16 })),
            h('button', {
              type: 'button', className: 'dsh-workflow-btn', disabled: !selectedDefinition,
              onClick: openDefinitionDetail, title: t('openWorkflowDetails'),
            }, h(Glyph, { name: 'doc', size: 15 }), t('definitionDetail')),
            h('button', {
              type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--primary',
              disabled: busy || loading || workspacesLoading || !selectedDefinition,
              title: startTitle, onClick: requestStart,
            }, h(Glyph, { name: 'play' }), t('start')),
          ),
        );

        // 运行详情加载失败：画布上方的小错误卡（不遮挡节点；notice 显示时下移避让）。
        const runErrorCard = runError && selectedRunId
          ? h('div', { className: 'dsh-workflow-runerror', role: 'alert', style: { top: notice ? 62 : 14 } },
            h('span', { className: 'dsh-workflow-runerror-text' }, `${t('actionFailed')}: ${runError}`),
            h('button', { type: 'button', className: 'dsh-workflow-btn', disabled: busy, onClick: triggerReload },
              h(Glyph, { name: 'refresh', size: 14 }), t('refresh')),
          )
          : null;

        // 左下运行控制条数据：优先使用已校验的运行详情；详情未到/出错时回退列表摘要，
        // 此时 actions 为 null（不猜测操作），并显示加载提示。
        const dockRun = activeRunDetail ? activeRunDetail.run : null;
        const dockRunId = dockRun ? dockRun.id : (selectedRunSummary ? selectedRunSummary.id : (selectedRunId || ''));
        const dockStatus = dockRun ? dockRun.status : (selectedRunSummary ? selectedRunSummary.status : 'pending');
        const dockRevision = dockRun ? dockRun.revision : (selectedRunSummary ? selectedRunSummary.revision : null);
        const runDockNode = selectedRunId
          ? h(RunDock, {
            runId: dockRunId, status: dockStatus, revision: dockRevision,
            actions: activeRunDetail ? activeRunDetail.actions : null,
            loading: !activeRunDetail && !runError,
            busy, t, onAction: runAction, onAskCancel: () => setAskCancel(true),
          })
          : null;

        // —— 画布上下文与浮层状态判定 ——
        // 画布就绪：当前工作区、无列表错误/真实切换 loading、当前定义有效且已解析。
        // 注意：手动刷新时 workspacesLoading 为 true 但旧列表仍在；hasCanvasContent 故意不含
        // workspacesLoading，让 CanvasStage 在加载浮层下保持挂载（关闭/返回详情后画布状态不丢）。
        const canvasItem = selectedDefinition && selectedDefinition.ok && selectedDefinition.definition ? selectedDefinition : null;
        const canvasDefinition = canvasItem && canvasItem.definition ? canvasItem.definition : null;
        const hasCanvasContent = Boolean(workspaceId && !loading && !definitionsError && !workspacesError && selectedDefinitionValid && canvasItem && canvasDefinition);

        // 居中浮层状态优先级（从高到低）：
        // workspacesLoading → workspacesError → 无工作区 → definitionsError → loading →
        // 无定义 → 无选中定义 → 定义无效（!ok 或无 definition，不能渲染阶段节点）。
        let overlayKind: CanvasStateKind | null = null;
        if (workspacesLoading) overlayKind = 'loading';
        else if (workspacesError) overlayKind = 'workspaceError';
        else if (!workspaceId) overlayKind = 'noWorkspace';
        else if (definitionsError) overlayKind = 'definitionsError';
        else if (loading) overlayKind = 'loading';
        else if (definitions.length === 0) overlayKind = 'noDefinitions';
        else if (!selectedDefinition) overlayKind = 'noDefinition';
        else if (!selectedDefinition.ok || !selectedDefinition.definition) overlayKind = 'invalid';

        const showDetail = detailView !== null;
        // —— 详情页节点（覆盖画布；CanvasStage 留在下方隐藏） ——
        let detailNode: ReactElement | null = null;
        if (detailView && detailView.kind === 'definition' && selectedDefinition) {
          const definition = selectedDefinition.definition;
          const headerRun = activeRunDetail ? activeRunDetail.run : selectedRunSummary;
          const detailHeader = h('div', { className: 'dsh-workflow-detail-head' },
            h('div', { className: 'dsh-workflow-detail-headmain' },
              h('button', {
                type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--ghost dsh-workflow-detail-back',
                ref: backBtnRef, onClick: backToCanvas, title: t('backToCanvas'), 'aria-label': t('backToCanvas'),
              }, h(Glyph, { name: 'back', size: 16 }), t('backToCanvas')),
              h('div', { className: 'dsh-workflow-detail-titles' },
                h('div', { className: 'dsh-workflow-detail-eyebrow' },
                  h('span', null, t('definitionDetail')),
                  h('span', { 'aria-hidden': 'true' }, '·'),
                  h('span', { className: 'dsh-workflow-mono' }, selectedDefinition.id),
                ),
                h('div', { className: 'dsh-workflow-detail-titleline' },
                  h('h1', { className: 'dsh-workflow-detail-title' }, definition ? definition.name : selectedDefinition.id),
                  h(Badge, { tone: selectedDefinition.ok ? 'success' : 'danger', label: selectedDefinition.ok ? t('valid') : t('invalid'), t }),
                  selectedDefinition.ok ? h(Badge, { tone: selectedDefinition.trusted ? 'success' : 'warn', label: selectedDefinition.trusted ? t('trusted') : t('untrusted'), t }) : null,
                ),
                h('div', { className: 'dsh-workflow-detail-session' },
                  h('span', null, `${selectedDefinition.id} · ${selectedDefinition.fileName}${definition ? ` · ${t('version')} ${definition.version}` : ''}`),
                ),
              ),
            ),
            h('div', { className: 'dsh-workflow-detail-right' },
              headerRun ? h('span', { className: 'dsh-workflow-detail-runchip' },
                h('span', { className: 'dsh-workflow-detail-runchip-id', title: headerRun.id }, `#${shortId(headerRun.id, 11)}`),
                h(Badge, { status: headerRun.status, t }),
              ) : null,
            ),
          );
          detailNode = h('div', { className: 'dsh-workflow-detail' },
            detailHeader,
            h('div', { className: 'dsh-workflow-detail-scroll', ref: detailScrollRef },
              h('div', { className: 'dsh-workflow-detail-body' },
                h(DefinitionPanel, {
                  item: selectedDefinition, t, locale, busy, trustChecked, setTrustChecked,
                  onTrust: trust, onRevoke: revokeTrust, onStart: setStartTarget, activeRun,
                }),
              ),
            ),
          );
        } else if (detailView && detailView.kind === 'stage' && selectedDefinition) {
          const stageId = detailView.stageId;
          const runDefinition = activeRunDetail ? activeRunDetail.run.definition : null;
          const currentDefinition = selectedDefinition.definition || null;
          const stageSource = runDefinition || currentDefinition;
          const stageDef = stageSource ? stageSource.stages.find((stage) => stage.id === stageId) || null : null;
          const indexSource = currentDefinition || runDefinition;
          const stageIndex = stageDef && indexSource ? indexSource.stages.findIndex((stage) => stage.id === stageId) : -1;
          if (stageDef && stageSource) {
            const runStage = activeRunDetail ? activeRunDetail.run.stages[stageId] || null : null;
            const detailRun = activeRunDetail ? activeRunDetail.run : null;
            const nodeState = deriveStageNodeState(stageDef, detailRun, runStage);
            const contextName = (detailRun && detailRun.definitionName) || selectedDefinitionName;
            const sessionTitle = sessionTitleFor(contextName, stageDef.name);
            const sessionId = stageSessionId(runStage);
            const canOpen = stageCanOpenSession(activeRunDetail, stageId);
            const runForHeader = detailRun || selectedRunSummary;
            const detailHeader = h('div', { className: 'dsh-workflow-detail-head' },
              h('div', { className: 'dsh-workflow-detail-headmain' },
                h('button', {
                  type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--ghost dsh-workflow-detail-back',
                  ref: backBtnRef, onClick: backToCanvas, title: t('backToCanvas'), 'aria-label': t('backToCanvas'),
                }, h(Glyph, { name: 'back', size: 16 }), t('backToCanvas')),
                h('div', { className: 'dsh-workflow-detail-titles' },
                  h('div', { className: 'dsh-workflow-detail-eyebrow' },
                    h('span', null, t('stageDetail')),
                    h('span', { 'aria-hidden': 'true' }, '·'),
                    h('span', null, `${t('stage')} ${stageOrdinal(Math.max(0, stageIndex))}`),
                    selectedDefinitionName ? h('span', { className: 'dsh-workflow-muted' }, `· ${selectedDefinitionName}`) : null,
                  ),
                  h('div', { className: 'dsh-workflow-detail-titleline' },
                    h('h1', { className: 'dsh-workflow-detail-title' }, stageDef.name),
                    h(Badge, { tone: nodeState.tone, label: t(nodeState.statusKey), t }),
                    nodeState.current ? h(Badge, { tone: 'brand', label: t('current'), t }) : null,
                  ),
                  h('div', { className: 'dsh-workflow-detail-session' },
                    h('span', null, `${t('sessionTitle')}:`),
                    h('span', { className: 'dsh-workflow-detail-session-title' }, sessionTitle),
                    stageDef.role ? h('span', { className: 'dsh-workflow-detail-role' }, `${t('roleLabel')} · ${stageDef.role}`) : null,
                    sessionId ? h('span', { className: 'dsh-workflow-detail-session-title', title: sessionId }, `#${shortId(sessionId, 12)}`) : null,
                  ),
                ),
              ),
              h('div', { className: 'dsh-workflow-detail-right' },
                runForHeader
                  ? h('span', { className: 'dsh-workflow-detail-runchip' },
                    h('span', { className: 'dsh-workflow-detail-runchip-id', title: runForHeader.id }, `#${shortId(runForHeader.id, 11)}`),
                    h(Badge, { status: runForHeader.status, t }),
                  )
                  : h(Badge, { tone: 'idle', label: t('notStarted'), t }),
                canOpen ? h('button', {
                  type: 'button', className: 'dsh-workflow-btn', disabled: busy,
                  onClick: () => openSession(stageId),
                }, h(Glyph, { name: 'open' }), t('openSession')) : null,
              ),
            );
            // 有 runDetail 且包含该阶段 → 复用 RunPanel（完整审批/重试/门禁/审计/失败技术详情），
            // 上方附加阶段摘要卡；否则 → 只读阶段参数视图（参数/门禁/输入/启动引导）。
            const bodyNode = activeRunDetail && runStage
              ? h(React.Fragment, null,
                h(StageSummaryCard, {
                  stage: stageDef, stageIndex: Math.max(0, stageIndex), state: nodeState,
                  sessionTitle, sessionId, runId: activeRunDetail.run.id, t,
                }),
                h(RunPanel, {
                  detail: activeRunDetail, t, locale, busy,
                  selectedStageId: stageId,
                  onSelectStage: selectStageInDetail,
                  onAction: runAction, onApprove: () => decideGate(true), onReject: () => decideGate(false),
                  onOpenSession: openSession, feedback, setFeedback, retryReason, setRetryReason,
                  onRetry: retryStage, onAskCancel: () => setAskCancel(true),
                }),
              )
              : h(StageParamsView, {
                stage: stageDef, stageIndex: Math.max(0, stageIndex), state: nodeState, sessionTitle,
                definition: currentDefinition || stageSource,
                item: selectedDefinition, run: detailRun, selectedRunId, runError,
                runLoading: Boolean(selectedRunId && !activeRunDetail),
                activeRun, busy, t, locale,
                onStart: requestStart, onOpenDefinition: openDefinitionDetail, onRetryRun: triggerReload,
              });
            detailNode = h('div', { className: 'dsh-workflow-detail' },
              detailHeader,
              h('div', { className: 'dsh-workflow-detail-scroll', ref: detailScrollRef },
                h('div', { className: 'dsh-workflow-detail-body' }, bodyNode),
              ),
            );
          } else {
            // 异常兜底：阶段已不在定义/运行快照中（详情校验 effect 会随即关闭详情）。
            detailNode = h('div', { className: 'dsh-workflow-detail' },
              h('div', { className: 'dsh-workflow-detail-head' },
                h('div', { className: 'dsh-workflow-detail-headmain' },
                  h('button', {
                    type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--ghost dsh-workflow-detail-back',
                    ref: backBtnRef, onClick: backToCanvas, title: t('backToCanvas'), 'aria-label': t('backToCanvas'),
                  }, h(Glyph, { name: 'back', size: 16 }), t('backToCanvas')),
                  h('div', { className: 'dsh-workflow-detail-titles' },
                    h('h1', { className: 'dsh-workflow-detail-title' }, t('stageDetail')),
                  ),
                ),
              ),
              h('div', { className: 'dsh-workflow-detail-scroll', ref: detailScrollRef },
                h('div', { className: 'dsh-workflow-detail-body' },
                  h('section', { className: 'dsh-workflow-card' },
                    h('div', { className: 'dsh-workflow-inline-warning', role: 'alert' }, t('stageNotFound')),
                    h('div', { className: 'dsh-workflow-button-row' },
                      h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: backToCanvas }, h(Glyph, { name: 'back' }), t('backToCanvas')),
                    ),
                  ),
                ),
              ),
            );
          }
        }

        // 居中状态卡（仅画布视图；详情页覆盖时不显示）。重试按钮：工作区级错误/无工作区刷新
        // 工作区列表；其余刷新当前定义/运行列表。定义无效时“查看校验错误”打开定义详情。
        const overlayCard = overlayKind && !showDetail
          ? h(CanvasStateCard, {
            kind: overlayKind, t,
            message: overlayKind === 'workspaceError' ? workspacesError : overlayKind === 'definitionsError' ? definitionsError : null,
            errors: overlayKind === 'invalid' && selectedDefinition ? selectedDefinition.errors : undefined,
            onRetry: overlayKind === 'workspaceError' || overlayKind === 'noWorkspace' ? triggerRefresh : triggerReload,
            onOpenDefinition: openDefinitionDetail,
          })
          : null;

        // 根节点：style → 顶部浮动栏 → main（Notice 浮层 + CanvasStage/画布背景 + 覆盖式详情页
        // + RunDock/runError + 状态卡）→ StartModal/CancelModal。
        // - CanvasStage 仅在定义有效时挂载，并用 key=workspace|definition 保证切换时重建；打开详情/
        //   显示全屏状态卡时用 isHidden 隐藏而不卸载，返回/关闭浮层后恢复视图与位置；
        // - Notice 绝对定位在 main 顶部（error 常驻 / success 5 秒自动消失），不破坏画布布局；
        // - 详情页覆盖画布（z-index 20），保留面包屑返回按钮/标题/会话标题/徽章/run 与打开会话；
        // - RunDock 仅画布可见且无全屏状态卡时显示（selectedRunId 存在）；runError 小卡不遮挡节点；
        // - 两个弹窗都渲染在根属性末尾（fixed 遮罩，不依赖 Portal）；正常交互路径下互斥；
        //   Modal 内部负责焦点陷阱、Escape 与焦点还原（详情页 Escape 监听会通过 dialogOpenRef 让路）。
        return h('div', { className: 'dsh-workflow-root' },
          h('style', null, CSS),
          header,
          h('main', { className: 'dsh-workflow-main', 'aria-busy': busy || loading || workspacesLoading },
            h(Notice, { notice, t, onDismiss: () => setNotice(null) }),
            hasCanvasContent && canvasItem && canvasDefinition
              ? h(CanvasStage, {
                key: `${workspaceId}|${canvasItem.id}`,
                workspaceId, definitionId: canvasItem.id, definition: canvasDefinition, item: canvasItem,
                run: activeRunDetail ? activeRunDetail.run : null,
                isHidden: showDetail || overlayKind !== null,
                showRunDock: Boolean(selectedRunId),
                t, onOpenDefinition: openDefinitionDetail, onOpenStage: openStageDetail,
              })
              : null,
            !showDetail && (overlayKind !== null || !hasCanvasContent)
              ? h(React.Fragment, null,
                h(CanvasBackdrop, null),
                overlayCard || h(CanvasStateCard, {
                  kind: 'noDefinition', t, onRetry: triggerReload, onOpenDefinition: openDefinitionDetail,
                }),
              )
              : null,
            showDetail
              ? (detailNode || h(React.Fragment, null,
                h(CanvasBackdrop, null),
                h(CanvasStateCard, { kind: 'noDefinition', t, onRetry: triggerReload, onOpenDefinition: openDefinitionDetail }),
              ))
              : null,
            !showDetail && overlayKind === null && hasCanvasContent ? runErrorCard : null,
            !showDetail && overlayKind === null && hasCanvasContent && selectedRunId ? runDockNode : null,
          ),
          startTarget ? h(StartModal, {
            item: startTarget, t, locale, busy, onSubmit: submitStart, onClose: () => setStartTarget(null),
          }) : null,
          askCancel ? h(CancelModal, {
            t, busy, onClose: () => setAskCancel(false), onConfirm: () => runAction('runs.cancel'),
          }) : null);
      };
    }

    // =========================================================================
    // 插件导出与 Slot 注册（apply 在宿主应用插件时调用）
    // =========================================================================
    // inject：声明依赖的宿主服务——slots（Slot 注册）、locale（语言快照/订阅）、
    // uiWorkspace（打开 Agent 会话）；宿主据此注入 ctx 后再调用 apply。
    // apply(ctx)：
    // - label 是动态函数：宿主渲染侧栏入口时按当前语言取 nav（“工作流/Workflows”），
    //   语言切换无需重新注册；
    // - sidebar.panellist：id='workflow' 是侧栏入口的唯一标识，order=20 决定在侧栏中的排序，
    //   label 提供可读名称，NavIcon 只负责图标（size 由宿主传入，缺省 18）；
    // - main：key='workflow' 与侧栏入口对应，组件为 makeWorkbench(ctx) 返回的 Workbench；
    // - 两个注册都包在 ctx.slots.inject 回调里，由宿主在 Slot 就绪时执行；
    // - 生命周期：apply → 登记 Slot → 宿主挂载 NavIcon（轻量、无状态）与 Workbench（挂载后启动
    //   工作区/列表/详情加载与 SSE/轮询，卸载时清理订阅、定时器与连接）；
    // - 返回对象保持 { inject, apply } 形态；模块 id 在文件顶部 load 调用处固定，不要改动。
    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx: WorkflowClientContext): void {
        // 侧栏显示名：按宿主当前语言动态翻译 nav key。
        const label = (): string => translate(currentLocale(ctx), 'nav');
        // 注册侧边栏入口（图标）。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'workflow', order: 20, label,
        }, NavIcon));
        // 工厂只调用一次：生成绑定 ctx 的 Workbench 组件后再注册到 main Slot。
        const Workbench = makeWorkbench(ctx);
        // 注册主工作台区域。
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'workflow',
        }, Workbench));
      },
    };
  },
});
