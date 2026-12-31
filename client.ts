// ===========================================================================
// DSH Workflow 工作台 —— 浏览器端插件 UI（单文件，人工维护说明）
// ===========================================================================
//
// 一、这个文件是什么
//   整个工作台（侧边栏入口图标、定义/运行列表、详情面板、启动与取消弹窗、
//   通知条、少量图标与全部样式）都在本文件内完成，不依赖其他前端模块、
//   CSS 文件或 JSX 编译步骤。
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
//      类名统一 `dsh-workflow-` 前缀；颜色/边框/背景一律使用宿主注入的
//      `--dsw-alias-*` CSS 变量（另有一个局部 `--dsw-workflow-radius`），不写死
//      颜色，因此可随宿主的浅色/深色主题自动切换；响应式断点见 CSS 末尾的
//      `@media (max-width: 860px)`。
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
// 四、页面结构（自上而下）
//   `.dsh-workflow-root`
//     ├─ <style>{CSS}
//     ├─ header.dsh-workflow-header：品牌区 + 工作区下拉框 + 刷新按钮
//     ├─ Notice 通知条（可选）：error 常驻 / success 5 秒自动消失
//     ├─ .dsh-workflow-layout（CSS grid：左侧 274px 侧栏 + 自适应主区）
//     │    ├─ aside.dsh-workflow-sidebar：定义列表（definitions）+ 运行列表（runs）
//     │    └─ main.dsh-workflow-content：内容区，由 content 条件渲染为
//     │        加载卡 / 错误卡 / Overview / DefinitionPanel / RunPanel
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
//
// 六、状态与竞态防护（维护时最需要小心的部分）
//   - 取消标记：三个数据加载 effect 都用局部 `cancelled` 布尔量；依赖变化或
//     卸载时 cleanup 把它置 true，晚到的 Promise 回调直接 return，不覆盖新状态。
//     RPC fetch 本身未传 AbortSignal（不会真正中止网络请求），只是丢弃结果；
//     只有 SSE 使用 AbortController，在 cleanup 中 abort 并清理定时器。
//   - `previousWorkspaceRef`：记录上一次真正加载的工作区 id。仅当 workspaceId
//     发生变化时才 `setLoading(true)` 进入全屏 loading 并清空错误；由 SSE/
//     轮询/命令成功触发的后台刷新（reload 变化而 workspaceId 不变）不会切换
//     loading，也不会先清空 definitions/runs，使列表保持挂载，不抢焦点、不跳滚动。
//   - `loadedRunIdRef`：记录当前详情已加载到哪个 run。首次切换到新 run 时才清
//     空旧详情/错误；同一 run 的后台刷新会保留现有详情直到新响应回来，避免闪白
//     与焦点丢失。响应还必须满足 `value.run.id === selectedRunId` 才写入，
//     防止旧请求/错误响应覆盖当前选择；渲染层再用
//     `runDetail.run.id === selectedRunId` 做最后一道校验。
//   - 选择切换：selectWorkspace 和列表点击会显式重置下游选择（定义/运行/阶段）、
//     旧详情、错误与反馈/重试文案；`[workspaceId, selectedDefinitionId,
//     selectedRunId]` 变化时把内容区 scrollTop 归零。
//   - 幂等与并发：每次写操作都用 `newCommandId()` 生成新的幂等 commandId；
//     运行相关命令带 `expectedRevision`（来自当前 runDetail），定义信任/启动带
//     `expectedDefinitionHash`。若服务端返回 `run/revision-conflict`，
//     handleError 显示“状态已变化，已加载最新状态”并触发 reload；这不是重试
//     写操作，而是让用户基于新 revision 再做决定。
//   - 通知：成功通知 5 秒后自动关闭（notice effect 只对 kind='success' 设时器，
//     notice 对象变化会重置计时）；错误通知常驻，需手动 Dismiss 或被新通知替换；
//     切换工作区时清空 notice。加载失败与运行操作失败分别显示在错误卡或通知条。
//
// 七、主要用户流程
//   - 信任：DefinitionPanel 展示定义/源文件哈希、门禁命令、阶段策略、写入范围与
//     角色哈希 → 用户勾选确认框 → 点击信任 → `definitions.trust`
//     （expectedDefinitionHash + commandId）→ 成功后清空勾选并 reload，列表中的
//     trusted 徽标随之刷新；撤销走 `definitions.revokeTrust`（同样带哈希与
//     commandId）。定义 id 或其 definitionHash 变化时自动取消勾选。
//   - 启动：只有定义 ok 且 trusted、且工作区没有 activeRun 时才可点击启动 →
//     StartModal 填 inputs → 前端校验 required（trim 后非空）→ `runs.start`
//     （inputs、expectedDefinitionHash、commandId）→ 成功后关闭弹窗、选中新 run
//     及其 currentStageId、写入返回详情、显示 started 通知并 reload；失败时由
//     StartModal 捕获并把 friendlyError 显示在弹窗内，弹窗不关闭。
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
//   - 暂停/恢复/取消：按 detail.actions.pause/resume/cancel 显示对应按钮；
//     pause/resume 直接走 runCommand；cancel 先打开 CancelModal，由用户确认后
//     才执行 `runs.cancel`，成功后关闭弹窗；三者成功都会 setRunDetail 覆盖为最新详情，
//     并触发 reload 校准列表。
//   - 打开会话：RunPanel 按本地推导的 `stageCanOpen`（最新 attempt 已创建 session、
//     未处于 create 失败相位、stage.sessionIds 包含该 session、stage 状态不是
//     pending/creating）显示“打开会话”；`sessions.open({ runId, stageId })`
//     成功后调用 `ctx.uiWorkspace.openSession(value.sessionId)` 让宿主切换会话。
//   - 错误：加载类错误在内容区渲染 loadErrorCard（带刷新按钮，role=alert）；
//     操作类错误被 runCommand/handleError 转成 Notice；弹窗内校验/启动错误在
//     弹窗内就地显示。`run/not-found` 在加载详情时被视为运行已不存在，静默清空
//     选择；`run/revision-conflict` 走专门文案。
//
// 八、i18n / 主题 / 无障碍
//   - 文案集中在 `MESSAGES.en` / `MESSAGES.zh`，key 多为 camelCase 语义名，状态类
//     key（pending、running、succeeded 等）直接作为 `t(status)` 的查询 key；
//     `translate` 先按 locale 前缀选语言，缺失时回退英文，再缺失回退 key 本身，
//     并替换 `{name}` 占位符。新增状态/错误码需同时补齐 en 与 zh。
//   - 主题：只用宿主 `--dsw-alias-*` 变量与 `color-mix` 派生状态色；徽标/横幅用
//     `data-tone`/`data-kind`/`data-trusted` 驱动颜色，字体与圆角沿用宿主。
//   - 无障碍：header/aside/main/section 语义化；工作区选择、侧栏、弹窗、阶段组
//     都有 aria-label；列表用 aria-current，阶段卡用 aria-pressed；错误用
//     role=alert、状态提示用 role=status；内容区 aria-busy；交互元素使用原生
//     button/textarea/input/select 并保留 focus-visible 轮廓；图标 aria-hidden；
//     反馈框与重试原因有 label（反馈 label 用 sr-only）；Modal 有 role=dialog、
//     aria-modal、aria-label，并实现初始焦点、Tab 焦点陷阱、Escape 关闭与关闭后
//     还原焦点。注意：Modal 未锁定 body 背景滚动（没有 overflow 锁），只通过
//     遮罩与焦点陷阱隔离交互；如需锁定须另行实现。
//
// 九、维护约定
//   - 本文件用注释分段组织：React 运行时边界 → DSH/RPC/数据模型 → 组件 props →
//     事件与工具函数 → 通用组件 → 样式 → 业务组件 → SSE Hook → Workbench →
//     插件注册。新增代码请沿用对应分区与中文 JSDoc。
//   - 修改数据流/竞态逻辑时，同步检查上方第六节与相关 effect 内联注释；改动
//     组件 props 时同步对应 interface 的 JSDoc；新增 RPC 字段/错误码时同步
//     `WorkflowRpcParams`、`friendlyError` 与 `MESSAGES`。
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
 * - `onClick`/`onMouseDown` 只声明了本文件用到的鼠标事件；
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

/** 带 ref 的 main：内容区用 ref 在切换选择时重置滚动位置。 */
interface MainAttributes extends CommonElementAttributes {
  ref?: Ref<HTMLElement>;
}

/**
 * React.createElement 的最小重载集合（本文件别名 h）。
 * 重载顺序决定类型推导：
 *   1. Fragment；
 *   2. 需要专用属性/事件类型的原生元素：input/textarea/select/form/div/main；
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
 * 阶段定义。
 * - id：阶段唯一标识（运行状态 run.stages 的 key、StageFlow 的 key/选中值）；
 * - name：展示名；
 * - role：角色名，对应 definition item 的 roleHashes（信任绑定角色内容哈希）；
 * - prompt：展示在定义详情的阶段卡片中；
 * - timeoutMs/maxAttempts/backoffMs：超时与重试策略，定义详情中展示；
 * - freshSessionOnRetry：为 true 时展示“每次重试使用新会话”；
 * - writeScope：声明的写入范围，仅提示、不是沙箱，定义详情中 JSON 序列化展示；
 * - gates：门禁定义数组，顺序决定 gateIndex。
 */
interface WorkflowStageDefinition {
  id: string;
  name: string;
  role?: string;
  prompt: string;
  timeoutMs: number;
  maxAttempts: number;
  backoffMs: number;
  freshSessionOnRetry?: boolean;
  writeScope?: string[];
  gates: WorkflowGateDefinition[];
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
  status: string;
  currentStageId: string;
  revision: number;
  updatedAt: string;
  failure?: WorkflowFailure | null;
  stages: Record<string, WorkflowRunStage>;
}

/** 运行列表项摘要（`runs.list`）；侧栏运行列表展示，并用于计算 activeRun（是否忙碌）。 */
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

/** 空态/引导卡：没有工作区时提示先添加工作区，否则提示从左侧选择定义或运行。 */
interface OverviewProps {
  t: Translate;
  hasWorkspace: boolean;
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
    // - 设计 token：颜色/背景/边框全部来自宿主主题变量 `--dsw-alias-*`：
    //     --dsw-alias-bg-base（页面/输入/卡片底色）、--dsw-alias-bg-layer-1/2（分层底色，
    //     侧栏/卡片/悬停）、--dsw-alias-bg-overlay（弹窗底色）、
    //     --dsw-alias-label-primary/secondary（主/次文字）、
    //     --dsw-alias-border-l1/l2（弱/强边框）、--dsw-alias-brand-primary（品牌色/焦点环）、
    //     --dsw-alias-state-success/warn/error/idle-primary（语义状态色）。
    //   局部自定义变量只有根节点上的 `--dsw-workflow-radius: 12px`。
    //   透明/浅色底/悬停色由 `color-mix(in srgb, var(...) N%, ...)` 从 token 派生，
    //   不写死十六进制颜色，所以浅色/深色主题会随宿主变量自动切换；新增颜色请沿用该做法。
    // - 布局结构（按下方出现顺序）：
    //   1) `.dsh-workflow-root`：flex 纵向、撑满宿主主区域、overflow hidden、13px 基准字号；
    //      根节点内所有元素 box-sizing: border-box。
    //   2) `.dsh-workflow-header`：品牌（brandmark/title/subtitle）+ 右侧工具（工作区下拉、
    //      刷新按钮）；窄屏可换行；底部 border-l1。
    //   3) 表单控件/按钮基础样式：`.dsh-workflow-select/input/textarea` 统一边框圆角与
    //      focus-visible 品牌色轮廓；`.dsh-workflow-btn`（含 --primary/--danger/--ghost/
    //      --small 修饰符）与 `.dsh-workflow-icon-btn`（28px，关闭 × 等）；禁用态 opacity .48。
    //   4) `.dsh-workflow-notice`：通知条，[data-kind=error/success] 用状态色混合边框与底色。
    //   5) `.dsh-workflow-layout`：两栏 grid（274px + minmax(0,1fr)）；`.dsh-workflow-sidebar`
    //      独立滚动（bg-layer-1、右边框）；`.dsh-workflow-content` 独立滚动（padding 20/24/36）；
    //      `.dsh-workflow-stack` 作为内容纵向堆叠容器（gap 16、max-width 1120 居中）。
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
    // - 状态色约定：Badge 的 `data-tone=success/brand/warn/danger/idle`、Banner 的
    //   `data-tone=warn/danger/brand`、Notice 的 `data-kind=error/success`、TrustBox 的
    //   `data-trusted=true`，都基于语义 token 作 7%–11% 底色 + 24%–42% 边框混合，
    //   文字使用对应状态主色；`[aria-current=true]` 的列表项用品牌色弱边框标识当前项。
    // - 交互可达性：按钮、输入框、下拉框、列表项、阶段卡与 details summary 定义了
    //   `:focus-visible` 品牌色 outline（复选框未单独定义，使用宿主/浏览器默认焦点样式）；
    //   禁用态降透明度并设 cursor: not-allowed；hover 效果带 `:not(:disabled)` 防禁用态误反馈。
    //   未实现 `prefers-reduced-motion` 降级（仅按钮有 0.14s 背景/边框/透明度过渡），如宿主
    //   有强需求需补充媒体查询；深色主题无需额外规则，随宿主 token 自动适配。
    // - 响应式：唯一断点 `@media (max-width: 860px)`：根节点恢复自然高度并整体滚动；
    //   两栏布局改为单列（block），侧栏改为上下排列、限高 310px；内容区取消内部滚动；
    //   通知边距收窄；`.dsh-workflow-split` 单列。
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
@media (max-width: 860px) {
  .dsh-workflow-root { overflow: auto; height: auto; min-height: 100%; }
  .dsh-workflow-header { padding: 14px 16px 12px; }
  .dsh-workflow-layout { display: block; min-height: 0; }
  .dsh-workflow-sidebar { border-right: 0; border-bottom: 1px solid var(--dsw-alias-border-l1); max-height: 310px; padding: 12px; }
  .dsh-workflow-content { overflow: visible; padding: 14px 16px 28px; }
  .dsh-workflow-notice { margin: 10px 16px 0; }
  .dsh-workflow-split { grid-template-columns: 1fr; }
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

    /**
     * 空态/引导卡。
     * - hasWorkspace=false：提示先添加/选择工作区；
     * - hasWorkspace=true：提示从左侧选择工作流定义或运行（此时尚无选中项，或列表为空）。
     * 纯展示，不发起加载也不包含重试按钮（加载错误由 loadErrorCard 负责）。
     */
    function Overview(props: OverviewProps): ReactElement {
      const { t, hasWorkspace } = props;
      return h('div', { className: 'dsh-workflow-stack' },
        h('section', { className: 'dsh-workflow-card' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('title')),
          hasWorkspace ? h(React.Fragment, null,
            h('p', { className: 'dsh-workflow-muted', style: { marginTop: 0 } }, t('selectDefinition')),
            h('p', { className: 'dsh-workflow-muted' }, t('selectRun')))
            : h('p', { className: 'dsh-workflow-muted', style: { margin: 0 } }, t('noWorkspaces'))));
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
     *   刷新信号、弹窗开关、受控表单（信任勾选、反馈、重试原因）；
     * - 三个数据加载 effect：工作区列表、定义+运行列表、运行详情，以及取消竞态标记；
     * - SSE/轮询失效通知到 reload、成功通知 5 秒自动关闭；
     * - 写操作：信任/撤销、启动、暂停/恢复/取消、人工批准/拒绝、重试、打开会话；
     * - 渲染优先级（content 条件链）、侧栏列表、弹窗挂载、滚动复位。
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
        // —— 数据列表与选择上下文 ——
        // workspaces/workspaceId：工作区下拉选项与当前工作区；workspaceId 变化触发定义+运行重载。
        // definitions/runs：当前工作区的定义列表与运行列表；selectedDefinitionId/selectedRunId
        // 决定侧栏高亮与主内容区视图（selectedRunId 优先，详情在 runDetail）。
        // runDetail：当前选中运行的完整详情（仅当 run.id === selectedRunId 时用于渲染）。
        // selectedStageId：RunPanel 中用户选中的阶段；切换运行/工作区时重置。
        const [workspaces, setWorkspaces] = useState<WorkflowWorkspace[]>([]);
        const [workspaceId, setWorkspaceId] = useState<string>('');
        const [definitions, setDefinitions] = useState<WorkflowDefinitionItem[]>([]);
        const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
        const [selectedDefinitionId, setSelectedDefinitionId] = useState<string | null>(null);
        const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
        const [runDetail, setRunDetail] = useState<WorkflowRunDetail | null>(null);
        const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
        // —— 加载态、错误与全局忙碌 ——
        // loading：工作区上下文（定义+运行列表）是否处于“真实切换/首次加载”中；仅
        // previousWorkspaceRef 判定为切换时置 true，后台刷新不置，避免内容区闪 loading。
        // definitionsError / runError：列表加载或运行详情加载失败的本地化文案，分别在内容区
        // 显示错误卡（重试按钮触发 reload）；workspacesError 单独控制工作区加载错误。
        // busy：写操作（runCommand/submitStart/openSession）进行中；禁用按钮/输入、设置
        // aria-busy。它只是渲染态标记，不是互斥锁（防止并发主要靠按钮 disabled）。
        // workspacesLoading：工作区列表加载中（初始为 true，也是 refresh 时禁用控件的条件）。
        const [loading, setLoading] = useState<boolean>(true);
        const [definitionsError, setDefinitionsError] = useState<string | null>(null);
        const [runError, setRunError] = useState<string | null>(null);
        const [busy, setBusy] = useState<boolean>(false);
        // —— 通知与刷新信号 ——
        // notice：顶部通知；success 由下方 effect 5 秒后自动清除，error 常驻到手动关闭/被替换。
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
        // startTarget：非空即打开 StartModal（点击“启动运行”设为当前定义项）；成功/关闭时清空。
        // trustChecked：信任前的“已审阅”复选框；切换定义或定义哈希变化时在下方 effect 重置。
        // feedback：人工门禁反馈（批准备注/拒绝原因），由 RunPanel 受控读写；拒绝必填。
        // retryReason：人工重试原因；由 RunPanel 受控读写，重试按钮按非空启用。
        // askCancel：为真时打开 CancelModal；仅由取消成功回调或关闭操作复位。
        const [startTarget, setStartTarget] = useState<WorkflowDefinitionItem | null>(null);
        const [trustChecked, setTrustChecked] = useState<boolean>(false);
        const [feedback, setFeedback] = useState<string>('');
        const [retryReason, setRetryReason] = useState<string>('');
        const [askCancel, setAskCancel] = useState<boolean>(false);
        // —— 跨渲染 ref ——
        // contentRef：主内容滚动容器；切换工作区/定义/运行时把 scrollTop 归零。
        // previousWorkspaceRef：上一次真正加载的工作区 id，用来区分“真实切换”和“后台刷新”。
        // loadedRunIdRef：当前详情已成功加载到的 run id，用来区分“切换运行”和“同 run 刷新”。
        const contentRef = useRef<HTMLElement | null>(null);
        const previousWorkspaceRef = useRef<string>('');
        const loadedRunIdRef = useRef<string | null>(null);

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
         *   内容区在 workspacesLoading 期间统一显示 loading 卡（每次拉取工作区都如此）；
         * - cancelled 防竞态：连续刷新或卸载后，旧请求的迟到响应直接忽略；
         * - 成功：items 缺省 []；用函数式 setWorkspaceId——当前选择仍存在则保留，否则回退到
         *   第一个工作区，列表为空则置 ''（避免刷新把用户选中的工作区冲掉）；
         * - 失败：记录 workspacesError，并清空 workspaces/workspaceId 以及定义/运行列表、选择、
         *   运行详情与相关错误；内容区改为显示错误卡（重试按钮调用 triggerRefresh）；
         * - cleanup 把 cancelled 置 true。
         */
        useEffect(() => {
          let cancelled = false;
          setWorkspacesLoading(true);
          setWorkspacesError(null);
          // 拉取工作区列表；成功后决定是否保留当前选择（见下方 setWorkspaceId 函数式更新）。
          rpc<WorkflowWorkspaceList>('workspaces.list', {}).then((value) => {
            if (cancelled) return;
            const items = (value && value.items) || [];
            setWorkspaces(items);
            setWorkspacesLoading(false);
            // 只有当前 workspaceId 仍在新列表中才保留，否则选第一项或清空。
            setWorkspaceId((current) => (current && items.some((item) => item.id === current)) ? current : ((items[0] && items[0].id) || ''));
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
         *   loading，也不先清空 definitions/runs，因此列表保持挂载、不抢焦点、不跳滚动；
         * - 请求：definitions.list 与 runs.list 用 Promise.all 并行；任一失败整体进入 catch；
         * - 成功：原位更新 definitions/runs，清 definitionsError；selectedDefinitionId 若仍存在
         *   则保留，否则选第一个定义或 null；不自动选择运行、不改 selectedRunId/runDetail；
         *   最后关闭 loading；
         * - 失败：记录 definitionsError，清空 definitions/runs/定义选择/运行选择/详情/运行错误；
         *   内容区显示错误卡（重试调用 triggerReload）。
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
            // 保留仍然存在的定义选择；否则回退到第一个定义（或 null 让内容区显示引导）。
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
          });
          return () => { cancelled = true; };
        }, [workspaceId, reload]);

        /**
         * 加载当前选中运行的详情：依赖 [selectedRunId, reload]。
         * 触发来源：点击运行列表（selectedRunId 变化）、启动成功（submitStart 选中新 run 并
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
         *   selectedRunId 与详情（内容区回退到定义/概览）；其它错误清空详情并设置 runError
         *   （内容区显示错误卡，重试触发 reload）。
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
            } else {
              setRunDetail(null);
              setRunError(friendlyError(t, error));
            }
          });
          return () => { cancelled = true; };
        }, [selectedRunId, reload]);

        // 内容区滚动复位：切换工作区、定义或运行后把主内容滚动到顶部。
        // 依赖不含 reload 与 selectedStageId：后台刷新、阶段切换时保留用户当前滚动位置。
        useEffect(() => {
          if (contentRef.current) contentRef.current.scrollTop = 0;
        }, [workspaceId, selectedDefinitionId, selectedRunId]);

        // 当前选中的定义对象：从列表按 selectedDefinitionId 查找；找不到时为 null
        // （例如列表刷新后定义被移除，此时内容区回退到 Overview）。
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
         * 立即进入 loading（真实切换，列表尚未回来时内容区显示 loading），并清空所有下游状态：
         * 定义/运行列表、错误、定义/运行选择、运行详情、阶段选择与当前通知。
         * 未直接清空 trustChecked/feedback/retryReason：RunPanel/DefinitionPanel 已卸载，且
         * 点击列表项、信任成功、审批/重试成功与定义哈希变化 effect 会分别重置它们。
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
          setNotice(null);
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
            // 选中新运行与它的当前阶段，并立即写入返回详情；随后 effect 会再校准一次。
            setSelectedRunId(run.id);
            setSelectedStageId(run.currentStageId);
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

        // 顶部 Header：品牌图标/标题/副标题 + 工作区下拉框 + 刷新按钮。
        // - 工作区下拉受控于 workspaceId，onChange 走 selectWorkspace（清空下游并加载）；
        //   在写操作中、工作区加载中或没有工作区时禁用；aria-label 提供可访问名称；
        // - 选项显示 workspace.title，缺失回退 workspace.id；
        // - 刷新按钮调用 triggerRefresh（同时递增 reload 与 workspacesReload），不直接发请求。
        const header = h('header', { className: 'dsh-workflow-header' },
          h('div', { className: 'dsh-workflow-brand' },
            h('div', { className: 'dsh-workflow-brandmark' }, h(Glyph, { name: 'workflow', size: 22 })),
            h('div', null,
              h('h1', { className: 'dsh-workflow-title' }, t('title')),
              h('div', { className: 'dsh-workflow-subtitle' }, t('subtitle')))),
          h('div', { className: 'dsh-workflow-header-tools' },
            h('label', { className: 'dsh-workflow-field-label' }, t('workspace'),
              h('select', {
                className: 'dsh-workflow-select', value: workspaceId,
                onChange: (event) => selectWorkspace(event.target.value),
                disabled: busy || workspacesLoading || workspaces.length === 0,
                'aria-label': t('workspace'),
              }, workspaces.map((workspace) => h('option', { key: workspace.id, value: workspace.id }, workspace.title || workspace.id)))),
            h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: triggerRefresh, disabled: busy || workspacesLoading }, h(Glyph, { name: 'refresh' }), t('refresh'))));

        // 侧栏——定义列表：loading 时显示加载文案；空列表显示空态 + 创建 YAML 的提示；
        // 否则为每个定义渲染可点击按钮（busy/loading 时禁用）。
        // - aria-current 仅在“选中该定义且未选中运行”时为 true（查看定义视图时高亮）；
        // - 点击：选中定义、清空运行选择/详情/错误/阶段选择/反馈与重试原因，内容区切到定义详情；
        // - 列表项展示定义名（缺失回退 id）、id、版本（有 definition 时）、校验徽标，ok 时再显示
        //   信任/未信任徽标；trustChecked 的重置由定义 id/哈希变化 effect 负责。
        const definitionList = h('div', { className: 'dsh-workflow-side-section' },
          h('h2', { className: 'dsh-workflow-side-title' }, t('definitions')),
          loading
            ? h('div', { className: 'dsh-workflow-empty' }, t('loading'))
            : definitions.length === 0
            ? h('div', { className: 'dsh-workflow-empty' },
              h('div', null, t('noDefinitions')),
              h('div', { className: 'dsh-workflow-empty-hint' }, t('noDefinitionsHint')))
            : h('div', { className: 'dsh-workflow-list' }, definitions.map((item) => h('button', {
              key: item.id, type: 'button', className: 'dsh-workflow-list-item',
              disabled: busy || loading,
              'aria-current': selectedDefinitionId === item.id && !selectedRunId ? 'true' : undefined,
              onClick: () => {
                setSelectedDefinitionId(item.id);
                setSelectedRunId(null);
                setRunDetail(null);
                setRunError(null);
                setSelectedStageId(null);
                setFeedback('');
                setRetryReason('');
              },
            },
            h('span', { className: 'dsh-workflow-list-name' }, item.definition ? item.definition.name : item.id),
            h('span', { className: 'dsh-workflow-list-meta' },
              h('span', null, item.id),
              item.definition ? h('span', null, `v${item.definition.version}`) : null,
              h(Badge, { tone: item.ok ? 'success' : 'danger', label: item.ok ? t('valid') : t('invalid'), t }),
              item.ok ? h(Badge, { tone: item.trusted ? 'success' : 'warn', label: item.trusted ? t('trusted') : t('untrusted'), t }) : null)))));

        // 侧栏——运行列表：loading 时显示加载文案；空列表显示“还没有运行记录”；
        // 否则为每个运行渲染可点击按钮（busy/loading 时禁用）。
        // - aria-current 高亮 selectedRunId；
        // - 点击：选中运行、清空旧详情/错误、把阶段选择初始化为 run.currentStageId、清空反馈与
        //   重试原因；详情由 run-detail effect 加载（加载期间内容区显示 loading 卡）；
        // - 不修改 selectedDefinitionId（保留上次定义选择，仅 selectedRunId 为空时才在定义视图生效）；
        // - 列表项展示 definitionName（缺失回退 definitionId）、短 runId（11 位）、状态徽标与更新时间。
        const runList = h('div', { className: 'dsh-workflow-side-section' },
          h('h2', { className: 'dsh-workflow-side-title' }, t('runs')),
          loading
            ? h('div', { className: 'dsh-workflow-empty' }, t('loading'))
            : runs.length === 0
            ? h('div', { className: 'dsh-workflow-empty' }, t('noRuns'))
            : h('div', { className: 'dsh-workflow-list' }, runs.map((run) => h('button', {
              key: run.id, type: 'button', className: 'dsh-workflow-list-item',
              disabled: busy || loading,
              'aria-current': selectedRunId === run.id ? 'true' : undefined,
              onClick: () => {
                setSelectedRunId(run.id);
                setRunDetail(null);
                setRunError(null);
                setSelectedStageId(run.currentStageId);
                setFeedback('');
                setRetryReason('');
              },
            },
            h('span', { className: 'dsh-workflow-list-name' }, run.definitionName || run.definitionId),
            h('span', { className: 'dsh-workflow-list-meta' },
              h('span', { className: 'dsh-workflow-mono' }, shortId(run.id, 11)),
              h(Badge, { status: run.status, t }),
              h('span', null, formatTime(run.updatedAt, locale)))))));

        // 内容区加载错误卡：显示 `${actionFailed}: message`（role=alert）+ 刷新按钮（busy 时禁用）。
        // 工作区加载失败的重试传 triggerRefresh（同时刷新工作区与列表）；列表/详情加载失败传
        // triggerReload（只刷新列表与详情）。
        const loadErrorCard = (message: string, retry: () => void): ReactElement => h('div', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-inline-warning', role: 'alert' }, `${t('actionFailed')}: ${message}`),
          h('div', { className: 'dsh-workflow-button-row' },
            h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: retry, disabled: busy }, h(Glyph, { name: 'refresh' }), t('refresh'))));
        // 内容区渲染优先级（自上而下，顺序不可随意调换）：
        // 1) workspacesLoading：工作区列表尚未就绪 → loading 卡；
        // 2) workspacesError：工作区加载失败 → 错误卡（重试 triggerRefresh）；
        // 3) !workspaceId：没有可用工作区 → Overview(false) 提示先添加工作区；
        // 4) definitionsError：定义/运行列表加载失败 → 错误卡（重试 triggerReload）；
        // 5) selectedRunId：运行视图——
        //      a. runError → 错误卡（重试 triggerReload）；
        //      b. !loading && runDetail && runDetail.run.id === selectedRunId → RunPanel；
        //      c. 其它（详情尚未到/正在切换/工作区切换中）→ loading 卡；
        // 6) loading：工作区真实切换或首次加载 → loading 卡；
        // 7) selectedDefinition：定义视图 → DefinitionPanel；
        // 8) 其它 → Overview(true) 引导用户选择定义或运行。
        // 补充：后台刷新同一运行且 runDetail 已存在时，loading 保持 false、detail 保留，直接走
        // 5b 不闪 loading；runDetail.run.id 再次核对选择，防止旧详情短暂配上新选择；
        // 运行加载失败时 5a 先于 5b，显示错误卡而非旧详情。
        let content: ReactElement;
        if (workspacesLoading) {
          content = h('div', { className: 'dsh-workflow-card' }, t('loading'));
        } else if (workspacesError) {
          content = loadErrorCard(workspacesError, triggerRefresh);
        } else if (!workspaceId) {
          content = h(Overview, { t, hasWorkspace: false });
        } else if (definitionsError) {
          content = loadErrorCard(definitionsError, triggerReload);
        } else if (selectedRunId) {
          if (runError) {
            content = loadErrorCard(runError, triggerReload);
          } else if (!loading && runDetail && runDetail.run.id === selectedRunId) {
            // RunPanel 回调映射：审批/拒绝分别固定为 decideGate(true/false)（RunPanel 只回传反馈）；
            // 取消按钮只把 askCancel 置 true 以打开确认弹窗；其余操作/重试/打开会话直接绑定处理函数；
            // 阶段选择直接使用 setSelectedStageId（只影响查看阶段，不触发请求）。
            content = h(RunPanel, {
              detail: runDetail, t, locale, busy, selectedStageId, onSelectStage: setSelectedStageId,
              onAction: runAction, onApprove: () => decideGate(true), onReject: () => decideGate(false),
              onOpenSession: openSession, feedback, setFeedback, retryReason, setRetryReason,
              onRetry: retryStage, onAskCancel: () => setAskCancel(true),
            });
          } else {
            content = h('div', { className: 'dsh-workflow-card' }, t('loading'));
          }
        } else if (loading) {
          content = h('div', { className: 'dsh-workflow-card' }, t('loading'));
        } else if (selectedDefinition) {
          content = h(DefinitionPanel, {
            item: selectedDefinition, t, locale, busy, trustChecked, setTrustChecked,
            onTrust: trust, onRevoke: revokeTrust, onStart: setStartTarget, activeRun,
          });
        } else {
          content = h(Overview, { t, hasWorkspace: Boolean(workspaceId) });
        }

        // 根节点：注入样式 → 顶部 header → 通知条 → 两栏布局（侧栏 aside + 内容区 main）→ 弹窗。
        // - 侧栏 aria-label 使用 nav 文案；内容区 ref 用于滚动复位，aria-busy 在写操作/列表加载中为真；
        // - Notice 的 onDismiss 只清空 notice；成功通知的定时关闭由上方 effect 处理；
        // - StartModal 仅在 startTarget 非空时挂载，onSubmit=submitStart，成功/关闭时清空 startTarget；
        // - CancelModal 仅在 askCancel 为真时挂载，onConfirm 执行 runAction('runs.cancel')；
        // - 两个弹窗都渲染在根属性末尾（fixed 遮罩，不依赖 Portal）；正常交互路径下互斥
        //   （启动从定义视图打开，取消从运行视图打开）；Modal 内部负责焦点陷阱、Escape 与焦点还原。
        return h('div', { className: 'dsh-workflow-root' },
          h('style', null, CSS),
          header,
          h(Notice, { notice, t, onDismiss: () => setNotice(null) }),
          h('div', { className: 'dsh-workflow-layout' },
            h('aside', { className: 'dsh-workflow-sidebar', 'aria-label': t('nav') },
              definitionList, runList),
            h('main', { className: 'dsh-workflow-content', ref: contentRef, 'aria-busy': busy || loading || workspacesLoading }, content)),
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
