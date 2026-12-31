// ---------------------------------------------------------------------------
// DSH-injected React boundary. The host supplies React at runtime; this
// project intentionally carries no @types/react, so only the surface used by
// this browser script is declared here.
// ---------------------------------------------------------------------------

type Key = string | number;

interface ReactElement {
  readonly type: unknown;
  readonly props: unknown;
  readonly key: Key | null;
}

type ReactNode = ReactElement | string | number | boolean | null | undefined | ReactNode[];

interface ReactFragment {
  readonly __reactFragment: true;
}

type ComponentType<P extends object> = (props: P) => ReactElement | null;

interface CSSProperties {
  [property: string]: string | number | undefined;
}

interface WorkflowChangeEvent<T extends Element> {
  readonly target: T;
  readonly currentTarget: T;
}

interface MutableRefObject<T> {
  current: T;
}

interface RefObject<T> {
  readonly current: T | null;
}

type Ref<T> = MutableRefObject<T | null> | RefObject<T>;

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

interface InputAttributes extends CommonElementAttributes {
  checked?: boolean;
  onChange?: (event: WorkflowChangeEvent<HTMLInputElement>) => void;
}

interface TextareaAttributes extends CommonElementAttributes {
  value?: string;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  onChange?: (event: WorkflowChangeEvent<HTMLTextAreaElement>) => void;
}

interface SelectAttributes extends CommonElementAttributes {
  value?: string;
  disabled?: boolean;
  onChange?: (event: WorkflowChangeEvent<HTMLSelectElement>) => void;
}

interface FormAttributes extends CommonElementAttributes {
  onSubmit?: (event: SubmitEvent) => void;
}

interface DivAttributes extends CommonElementAttributes {
  ref?: Ref<HTMLDivElement>;
}

interface MainAttributes extends CommonElementAttributes {
  ref?: Ref<HTMLElement>;
}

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

type SetStateAction<S> = S | ((previousState: S) => S);
type Dispatch<A> = (value: A) => void;
type EffectCallback = () => void | (() => void);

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

type TranslateVars = Record<string, string | number>;
type Translate = (key: string, vars?: TranslateVars) => string;
type BadgeTone = 'success' | 'brand' | 'warn' | 'danger' | 'idle';
type NoticeKind = 'error' | 'success';

interface NoticeState {
  kind: NoticeKind;
  text: string;
}

interface WorkflowWorkspace {
  id: string;
  title?: string;
  root?: string;
}

interface WorkflowInputDefinition {
  type?: string;
  label: string;
  required?: boolean;
  default?: string;
  pattern?: string;
}

interface ArtifactGateDefinition {
  type: 'artifact';
  path: string;
  jsonSchema?: Record<string, unknown>;
}

interface CommandGateDefinition {
  type: 'command';
  command: string;
  cwd: string;
  timeoutMs: number;
}

interface ManualGateDefinition {
  type: 'manual';
  label: string;
}

type WorkflowGateDefinition = ArtifactGateDefinition | CommandGateDefinition | ManualGateDefinition;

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

interface WorkflowDefinition {
  schemaVersion?: number;
  id: string;
  name: string;
  description?: string;
  version: number;
  inputs?: Record<string, WorkflowInputDefinition>;
  stages: WorkflowStageDefinition[];
}

interface WorkflowValidationError {
  code: string;
  path?: string;
  message: string;
}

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

interface WorkflowFailure {
  code?: string;
  message?: string;
  phase?: string;
  at?: string;
  stageId?: string;
  attempt?: number;
}

interface WorkflowRetryContext {
  reason: string;
  feedback?: string;
  failedAttempt?: number;
  previousFailure?: WorkflowFailure | null;
  at?: string;
}

interface WorkflowGateEvidenceIssue {
  code?: string;
  path?: string;
  message?: string;
}

interface WorkflowStageResult {
  schemaVersion?: number;
  status: string;
  summary?: string;
  artifacts?: string[];
  openIssues?: string[];
  commits?: string[];
  requestedReview?: string;
}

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

interface WorkflowRunStage {
  id: string;
  status: string;
  sessionIds: string[];
  attempts: number;
  attemptRecords: WorkflowAttempt[];
  artifacts?: string[];
  failure?: WorkflowFailure | null;
}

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

interface WorkflowRunActions {
  pause: boolean;
  resume: boolean;
  cancel: boolean;
  retry: boolean;
  approve: boolean;
  openSession: boolean;
}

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

interface WorkflowRunDetail {
  run: WorkflowRun;
  audits?: WorkflowAuditEntry[];
  actions: WorkflowRunActions;
}

interface WorkflowWorkspaceList {
  items?: WorkflowWorkspace[];
}

interface WorkflowDefinitionList {
  items?: WorkflowDefinitionItem[];
}

interface WorkflowRunList {
  items?: WorkflowRunSummary[];
}

interface WorkflowDefinitionCommandResult {
  item?: WorkflowDefinitionItem;
  workspace?: WorkflowWorkspace;
}

interface WorkflowSessionOpenResult {
  sessionId: string;
}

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

interface WorkflowRpcFailure extends Error {
  code?: string;
  details?: Record<string, unknown>;
}

interface WorkflowLocaleSnapshot {
  active: string;
}

interface WorkflowLocaleService {
  getSnapshot(): WorkflowLocaleSnapshot;
  subscribe(listener: () => void): () => void;
}

interface WorkflowUiWorkspaceService {
  openSession(sessionId: string): void;
}

interface SidebarPanelSlotOptions {
  name: 'sidebar.panellist';
  id: string;
  order: number;
  label: () => string;
}

interface MainSlotOptions {
  name: 'main';
  key: string;
}

interface WorkflowSlotsService {
  inject(name: string, callback: () => void): void;
  register(options: SidebarPanelSlotOptions, component: (props: NavIconProps) => ReactElement | null): void;
  register(options: MainSlotOptions, component: () => ReactElement | null): void;
}

interface WorkflowClientContext {
  locale: WorkflowLocaleService;
  slots: WorkflowSlotsService;
  uiWorkspace: WorkflowUiWorkspaceService;
}

interface WorkflowClientPlugin {
  inject: string[];
  apply(ctx: WorkflowClientContext): void;
}

interface WorkflowModuleDefinition {
  id: string;
  factory(require: (name: 'react') => ReactRuntime): WorkflowClientPlugin;
}

interface WorkflowModuleLoader {
  load(definition: WorkflowModuleDefinition): void;
}

interface Window {
  __ModuleLoader__: WorkflowModuleLoader;
}

// ---------------------------------------------------------------------------
// Component props.
// ---------------------------------------------------------------------------

interface WorkflowChildren {
  children?: ReactNode;
}

interface BadgeProps {
  status?: string;
  label?: string;
  tone?: BadgeTone;
  t: Translate;
}

interface GlyphProps {
  name: string;
  size?: number;
}

interface NoticeProps {
  notice: NoticeState | null;
  t: Translate;
  onDismiss: () => void;
}

interface ModalProps extends WorkflowChildren {
  title: string;
  onClose: () => void;
  closeLabel?: string;
}

interface StageFlowProps {
  stages: WorkflowStageDefinition[];
  runStages?: Record<string, WorkflowRunStage>;
  definitionMode?: boolean;
  label?: string;
  selectedStageId?: string | null;
  onSelect?: (stageId: string) => void;
  t: Translate;
}

interface GateEvidenceProps {
  result: WorkflowGateResult;
  t: Translate;
}

interface GateCardProps {
  gate: WorkflowGateDefinition;
  gateIndex: number;
  result?: WorkflowGateResult;
  t: Translate;
  locale: string;
}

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

interface StartModalProps {
  item: WorkflowDefinitionItem;
  t: Translate;
  locale: string;
  busy: boolean;
  onSubmit: (values: Record<string, string>) => Promise<unknown>;
  onClose: () => void;
}

interface CancelModalProps {
  t: Translate;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

type RunActionMethod = 'runs.pause' | 'runs.resume' | 'runs.cancel';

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

interface OverviewProps {
  t: Translate;
  hasWorkspace: boolean;
}

interface NavIconProps {
  size?: number;
}

window.__ModuleLoader__.load({
  id: 'dsh-plugin-workflow',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useMemo } = React;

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

    function auditTypeLabel(locale: string, type: string): string {
      const row = AUDIT_LABELS[type];
      if (!row) return type;
      return String(locale || 'en').toLowerCase().startsWith('zh') ? row[1] : row[0];
    }

    function retryReasonLabel(t: Translate, reason: string): string {
      if (reason === 'manual-retry') return t('reasonManualRetry');
      if (reason === 'gate-failed') return t('reasonGateFailed');
      if (reason === 'gate-rejected') return t('reasonGateRejected');
      return t('reasonAutoRetry');
    }

    function isRecord(value: unknown): value is Record<string, unknown> {
      return typeof value === 'object' && value !== null;
    }

    function errorInfo(error: unknown): { code?: string; message?: string; details: Record<string, unknown> } {
      if (!isRecord(error)) return { details: {} };
      return {
        code: typeof error.code === 'string' ? error.code : undefined,
        message: typeof error.message === 'string' ? error.message : undefined,
        details: isRecord(error.details) ? error.details : {},
      };
    }

    function isAbortError(error: unknown): boolean {
      return isRecord(error) && error.name === 'AbortError';
    }

    function hasFocus(value: object): value is { focus(): void } {
      return typeof (value as { focus?: unknown }).focus === 'function';
    }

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

    function currentLocale(ctx: WorkflowClientContext): string {
      return ctx.locale.getSnapshot().active;
    }

    function newCommandId(): string {
      if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
      }
      return `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
    }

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

    function shortId(id: unknown, size?: number): string {
      const value = String(id || '');
      const limit = size || 9;
      if (value.length <= limit) return value;
      return value.slice(0, limit);
    }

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

    function statusTone(status?: string | null): BadgeTone {
      const value = status || '';
      if (['succeeded'].includes(value)) return 'success';
      if (['running', 'creating', 'dispatching'].includes(value)) return 'brand';
      if (['waiting_gate', 'waiting_user', 'retry_wait', 'queued'].includes(value)) return 'warn';
      if (['waiting_attention', 'failed'].includes(value)) return 'danger';
      return 'idle';
    }

    function statusLabel(t: Translate, status?: string | null): string {
      return t(status || 'pending');
    }

    function Badge(props: BadgeProps): ReactElement {
      const { status, label, tone, t } = props;
      return h('span', {
        className: 'dsh-workflow-badge',
        'data-tone': tone || statusTone(status),
      }, label || statusLabel(t, status));
    }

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

    function Modal(props: ModalProps): ReactElement {
      const title = props.title;
      const onClose = props.onClose;
      const closeRef = useRef<() => void>(onClose);
      closeRef.current = onClose;
      const ref = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        const previous = document.activeElement;
        const root = ref.current;
        const owner = (root && root.ownerDocument) || document;
        const focusable = (): HTMLElement[] => {
          if (!root) return [];
          return [...root.querySelectorAll<HTMLElement>(
            'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          )].filter((element) => !element.hasAttribute('hidden') && element.getClientRects().length > 0);
        };
        const initial: HTMLElement | null = root
          ? (root.querySelector<HTMLElement>('.dsh-workflow-modal-body textarea:not([disabled]), .dsh-workflow-modal-body input:not([disabled]), .dsh-workflow-modal-body button:not([disabled])')
            || root.querySelector<HTMLElement>('button:not([disabled])') || root)
          : null;
        if (initial) initial.focus();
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
          if (previous && hasFocus(previous)) previous.focus();
        };
      }, []);
      return h('div', {
        className: 'dsh-workflow-modal-backdrop',
        onMouseDown: (event) => {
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

    function Notice(props: NoticeProps): ReactElement | null {
      const notice = props.notice;
      if (!notice) return null;
      const t = props.t;
      return h('div', { className: 'dsh-workflow-notice', 'data-kind': notice.kind, role: notice.kind === 'error' ? 'alert' : 'status' },
        h('span', { style: { flex: '1 1 auto', overflowWrap: 'anywhere' } }, notice.text),
        h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--ghost dsh-workflow-btn--small', onClick: props.onDismiss }, t('dismiss')));
    }

    function gateTypeLabel(t: Translate, gate: WorkflowGateDefinition): string {
      if (gate.type === 'artifact') return t('artifact');
      if (gate.type === 'command') return t('command');
      return t('manual');
    }

    function gateDescription(t: Translate, gate: WorkflowGateDefinition): string {
      if (gate.type === 'artifact') return gate.path;
      if (gate.type === 'command') return gate.command;
      return gate.label;
    }

    function gateDetailLine(t: Translate, gate: WorkflowGateDefinition): string {
      if (gate.type === 'artifact') return gate.jsonSchema ? t('jsonSchema') : t('artifact');
      if (gate.type === 'command') return `${t('cwd')}: ${gate.cwd} · ${t('timeout')}: ${gate.timeoutMs} ms`;
      return t('manual');
    }

    function StageFlow(props: StageFlowProps): ReactElement {
      const stages = props.stages || [];
      const runStages = props.runStages;
      const t = props.t;
      if (stages.length === 0) return h('div', { className: 'dsh-workflow-muted' }, t('emptyStages'));
      const nodes: ReactElement[] = [];
      stages.forEach((stageDef, index) => {
        const runStage = runStages ? runStages[stageDef.id] : null;
        const status = runStage ? runStage.status : null;
        const tone = status ? statusTone(status) : 'idle';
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
          h('div', { className: 'dsh-workflow-stage-top' },
            h('span', { className: 'dsh-workflow-stage-index' }, String(index + 1).padStart(2, '0')),
            status ? h(Badge, { status, t }) : (props.definitionMode ? h(Badge, { tone: 'success', label: t('valid'), t }) : null)),
          h('div', { className: 'dsh-workflow-stage-name' }, stageDef.name),
          h('div', { className: 'dsh-workflow-stage-meta' },
            stageDef.role ? h('span', null, `${t('roles')}: ${stageDef.role}`) : null,
            h('span', null, `${t('gates')}: ${stageDef.gates.length}`),
            runStage ? h('span', null, `${t('attempts')}: ${runStage.attempts}`) : h('span', null, `${t('maxAttempts')}: ${stageDef.maxAttempts}`)),
        ));
        if (index < stages.length - 1) {
          nodes.push(h('span', { key: `${stageDef.id}-arrow`, className: 'dsh-workflow-flow-arrow', 'aria-hidden': 'true' }, '→'));
        }
      });
      return h('div', { className: 'dsh-workflow-flow', role: 'group', 'aria-label': props.label || t('stages') }, nodes);
    }

    function GateEvidence(props: GateEvidenceProps): ReactElement | null {
      const { result, t } = props;
      const evidence = result && result.evidence;
      if (!evidence) return null;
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
            evidence.exitCode !== undefined && evidence.exitCode !== null ? h('span', null, h('strong', null, `${t('exitCode')}: `), String(evidence.exitCode)) : null,
            evidence.durationMs !== undefined ? h('span', null, h('strong', null, `${t('duration')}: `), `${evidence.durationMs} ms`) : null,
            evidence.timedOut ? h(Badge, { tone: 'danger', label: t('timedOut'), t }) : null,
            evidence.outputTruncated ? h(Badge, { tone: 'warn', label: t('outputTruncated'), t }) : null),
          evidence.output ? h('pre', { className: 'dsh-workflow-code-block' }, evidence.output) : null));
      }
      if (evidence.schemaErrors && evidence.schemaErrors.length > 0) {
        bits.push(h('pre', { key: 'schema', className: 'dsh-workflow-code-block' }, evidence.schemaErrors.map((issue) => `${issue.path}: ${issue.message}`).join('\n')));
      }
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

    function DefinitionPanel(props: DefinitionPanelProps): ReactElement {
      const { item, t, busy, trustChecked, setTrustChecked, onTrust, onRevoke, onStart, activeRun } = props;
      const def = item.definition;
      const errors = item.errors || [];
      const commands: Array<{ stage: string; gate: CommandGateDefinition }> = [];
      if (def) {
        for (const stage of def.stages) {
          for (const gate of stage.gates) {
            if (gate.type === 'command') commands.push({ stage: stage.name, gate });
          }
        }
      }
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
      if (!item.ok) {
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'errors' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('validationErrors')),
          h('ul', { className: 'dsh-workflow-error-list' }, errors.map((error, index) => h('li', { key: `${error.code}-${index}` },
            h('div', { className: 'dsh-workflow-mono' }, `${error.code} ${error.path || '/'}`),
            h('div', { style: { marginTop: '2px' } }, error.message))))));
      }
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
        sections.push(h('section', { className: 'dsh-workflow-card', key: 'roles' },
          h('h2', { className: 'dsh-workflow-section-title' }, t('roleHashes')),
          Object.keys(item.roleHashes || {}).length === 0
            ? h('div', { className: 'dsh-workflow-muted' }, '—')
            : h('div', null, Object.entries(item.roleHashes || {}).map(([role, hash]) => h('div', { className: 'dsh-workflow-role-row', key: role },
              h('div', { className: 'dsh-workflow-gate-title' }, role),
              h('div', { className: 'dsh-workflow-mono dsh-workflow-muted' }, hash))))));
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

    function StartModal(props: StartModalProps): ReactElement | null {
      const { item, t, onClose, onSubmit, busy, locale } = props;
      const definition = item.definition;
      const [values, setValues] = useState<Record<string, string>>(() => {
        const initial: Record<string, string> = {};
        for (const [key, def] of Object.entries(definition?.inputs || {})) initial[key] = def.default || '';
        return initial;
      });
      const [error, setError] = useState<string | null>(null);
      const fields = Object.entries(definition?.inputs || {});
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
      if (!definition) return null;
      return h(Modal, { title: t('startTitle'), onClose, closeLabel: t('close') },
        h('form', { onSubmit: submit },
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
          error ? h('div', { className: 'dsh-workflow-inline-warning', role: 'alert', style: { marginTop: '12px' } }, error) : null,
          h('div', { className: 'dsh-workflow-button-row', style: { justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: onClose, disabled: busy }, t('close')),
            h('button', { type: 'submit', className: 'dsh-workflow-btn dsh-workflow-btn--primary', disabled: busy }, h(Glyph, { name: 'play' }), busy ? t('loading') : t('start')))));
    }

    function CancelModal(props: CancelModalProps): ReactElement {
      const { t, busy, onClose, onConfirm } = props;
      return h(Modal, { title: t('confirmCancel'), onClose, closeLabel: t('close') },
        h('p', { className: 'dsh-workflow-muted', style: { marginTop: 0 } }, t('confirmCancelHint')),
        h('div', { className: 'dsh-workflow-button-row', style: { justifyContent: 'flex-end' } },
          h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: onClose, disabled: busy }, t('close')),
          h('button', { type: 'button', className: 'dsh-workflow-btn dsh-workflow-btn--danger', onClick: onConfirm, disabled: busy }, busy ? t('loading') : t('cancel'))));
    }

    function RunPanel(props: RunPanelProps): ReactElement {
      const { detail, t, locale, busy, selectedStageId, onSelectStage, onAction, onApprove, onReject, onOpenSession, feedback, setFeedback, retryReason, setRetryReason, onRetry } = props;
      const run = detail.run;
      const definition = run.definition;
      const currentStageId = run.currentStageId;
      const inspectStageId = (selectedStageId && run.stages[selectedStageId]) ? selectedStageId : currentStageId;
      const stage = run.stages[inspectStageId];
      const stageDef = definition.stages.find((item) => item.id === inspectStageId) || definition.stages[0];
      const attempts = stage ? stage.attemptRecords || [] : [];
      const latestAttempt: WorkflowAttempt | undefined = attempts[attempts.length - 1];
      const gateResults = latestAttempt ? latestAttempt.gateResults || [] : [];
      const manualIndex = stageDef.gates.findIndex((gate) => gate.type === 'manual');
      const manualResult = manualIndex >= 0 && latestAttempt ? (latestAttempt.gateResults || []).find((result) => result.gateIndex === manualIndex) : null;
      const latestSessionId = latestAttempt ? latestAttempt.sessionId : null;
      const sessionLooksCreated = Boolean(latestAttempt && latestSessionId && latestAttempt.failure?.phase !== 'create');
      const stageCanOpen = Boolean(
        sessionLooksCreated && latestAttempt && latestSessionId
        && stage.sessionIds.includes(latestSessionId)
        && !['pending', 'creating'].includes(stage.status),
      );
      const manualGate = manualIndex >= 0 ? stageDef.gates[manualIndex] : undefined;
      const manualLabel = manualGate && manualGate.type === 'manual' ? manualGate.label : '';
      const partialWarnings: Array<{ gateIndex: number; status: string; summary?: string }> = [];
      for (const result of gateResults) {
        const declared = result.evidence && result.evidence.stageResult;
        if (declared && (declared.status === 'partial' || declared.status === 'blocked')) {
          partialWarnings.push({ gateIndex: result.gateIndex, status: declared.status, summary: declared.summary });
        }
      }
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
          run.status === 'paused' ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'warn', style: { marginTop: '12px' }, role: 'status' }, t('pausedBanner')) : null,
          run.status === 'waiting_user' ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'brand', style: { marginTop: '12px' }, role: 'status' }, t('waitingApproval')) : null,
          run.status === 'failed' ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'danger', style: { marginTop: '12px' }, role: 'alert' },
            h('div', null, h('div', null, t('failedBanner')),
              run.failure ? h('div', { style: { marginTop: '4px' } }, friendlyError(t, { code: run.failure.code, message: run.failure.message })) : null,
              run.failure ? h('details', { className: 'dsh-workflow-details', style: { marginTop: '4px' } },
                h('summary', null, t('technicalDetails')),
                h('pre', { className: 'dsh-workflow-code-block' }, `${run.failure.code || 'failure'}: ${run.failure.message || ''}`)) : null)) : null,
          h('div', { className: 'dsh-workflow-meta-grid', style: { marginTop: '12px' } },
            h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('currentStage')),
              h('div', { className: 'dsh-workflow-meta-value' }, stageDef ? stageDef.name : '—')),
            h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('definition')),
              h('div', { className: 'dsh-workflow-meta-value dsh-workflow-mono' }, run.definitionHash)),
            h('div', null, h('div', { className: 'dsh-workflow-meta-label' }, t('workspace')),
              h('div', { className: 'dsh-workflow-meta-value' }, run.workspaceTitle || run.workspaceId)))),
        h('section', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-card-head', style: { marginBottom: '10px' } },
            h('h2', { className: 'dsh-workflow-section-title', style: { margin: 0 } }, t('runTimeline')),
            h('div', { className: 'dsh-workflow-muted', style: { fontSize: '11.5px' } }, t('selectStageHint'))),
          h(StageFlow, { stages: definition.stages, runStages: run.stages, selectedStageId: inspectStageId, onSelect: onSelectStage, label: t('runTimeline'), t })),
        stage && stageDef ? h('section', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-card-head' },
            h('div', null,
              h('h2', { className: 'dsh-workflow-card-title' }, stageDef.name),
              h('div', { className: 'dsh-workflow-card-sub' }, `${t('stage')}: ${stageDef.id}${inspectStageId === currentStageId ? ` · ${t('current')}` : ''} · ${t('attempts')}: ${stage.attempts}`)),
            h('div', { className: 'dsh-workflow-actions' },
              h(Badge, { status: stage.status, t }),
              stageCanOpen ? h('button', { type: 'button', className: 'dsh-workflow-btn', disabled: busy, onClick: () => onOpenSession(inspectStageId) }, h(Glyph, { name: 'open' }), t('openSession')) : null)),
          stage.failure ? h('div', { className: 'dsh-workflow-banner', 'data-tone': 'danger', style: { marginTop: '10px' }, role: 'alert' },
            h('div', null,
              h('div', null, friendlyError(t, { code: stage.failure.code, message: stage.failure.message })),
              h('details', { className: 'dsh-workflow-details', style: { marginTop: '4px' } },
                h('summary', null, t('technicalDetails')),
                h('pre', { className: 'dsh-workflow-code-block' }, `${stage.failure.code || 'failure'}: ${stage.failure.message || ''}`)))) : null,
          partialWarnings.map((warning) => h('div', { key: warning.gateIndex, className: 'dsh-workflow-inline-warning', role: 'status' },
            `${t('partialNote', { status: warning.status })} ${warning.summary || ''}`)),
          h('div', { className: 'dsh-workflow-divider' }),
          attempts.length === 0 ? h('div', { className: 'dsh-workflow-muted' }, t('noSession')) : h('div', null,
            [...attempts].reverse().map((attempt) => {
              const attemptGates = attempt.gateResults || [];
              const resultByIndex = new Map<number, WorkflowGateResult>(attemptGates.map((result): [number, WorkflowGateResult] => [result.gateIndex, result]));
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
          manualDecisionBlock,
          retryBlock,
          h('div', { className: 'dsh-workflow-divider' }),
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

    function NavIcon(props: NavIconProps): ReactElement {
      const size = props.size || 18;
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size } },
        h(Glyph, { name: 'workflow', size }));
    }

    function useWorkflowEvents(ctx: WorkflowClientContext, onChanged: () => void): void {
      useEffect(() => {
        let disposed = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let abort = new AbortController();
        let debounce: ReturnType<typeof setTimeout> | null = null;
        const notify = (): void => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => {
            debounce = null;
            if (!disposed) onChanged();
          }, 90);
        };
        const listen = async (): Promise<void> => {
          try {
            const response = await fetch('/api/workflow/events', {
              method: 'GET', cache: 'no-store', credentials: 'same-origin', signal: abort.signal,
            });
            if (!response.ok || !response.body) throw new Error(`events HTTP ${response.status}`);
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let split: number;
              while ((split = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, split);
                buffer = buffer.slice(split + 2);
                for (const line of frame.split('\n')) {
                  if (!line.startsWith('data:')) continue;
                  try {
                    const event: unknown = JSON.parse(line.slice(5).trim());
                    if (isRecord(event) && event.type === 'changed') notify();
                  } catch { /* ignore malformed or partial SSE frames */ }
                }
              }
            }
          } catch (error) {
            if (disposed || isAbortError(error)) return;
          }
          if (!disposed) reconnectTimer = setTimeout(() => {
            if (disposed) return;
            abort = new AbortController();
            listen();
          }, 1800);
        };
        const interval = setInterval(notify, 5000);
        listen();
        return () => {
          disposed = true;
          clearInterval(interval);
          if (reconnectTimer) clearTimeout(reconnectTimer);
          if (debounce) clearTimeout(debounce);
          abort.abort();
        };
      }, []);
    }

    function makeWorkbench(ctx: WorkflowClientContext): () => ReactElement {
      return function Workbench(): ReactElement {
        const [locale, setLocale] = useState<string>(() => currentLocale(ctx));
        useEffect(() => ctx.locale.subscribe(() => setLocale(currentLocale(ctx))), []);
        const t: Translate = (key, vars) => translate(locale, key, vars);
        const [workspaces, setWorkspaces] = useState<WorkflowWorkspace[]>([]);
        const [workspaceId, setWorkspaceId] = useState<string>('');
        const [definitions, setDefinitions] = useState<WorkflowDefinitionItem[]>([]);
        const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
        const [selectedDefinitionId, setSelectedDefinitionId] = useState<string | null>(null);
        const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
        const [runDetail, setRunDetail] = useState<WorkflowRunDetail | null>(null);
        const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
        const [loading, setLoading] = useState<boolean>(true);
        const [definitionsError, setDefinitionsError] = useState<string | null>(null);
        const [runError, setRunError] = useState<string | null>(null);
        const [busy, setBusy] = useState<boolean>(false);
        const [notice, setNotice] = useState<NoticeState | null>(null);
        const [reload, setReload] = useState<number>(0);
        const [workspacesReload, setWorkspacesReload] = useState<number>(0);
        const [workspacesLoading, setWorkspacesLoading] = useState<boolean>(true);
        const [workspacesError, setWorkspacesError] = useState<string | null>(null);
        const [startTarget, setStartTarget] = useState<WorkflowDefinitionItem | null>(null);
        const [trustChecked, setTrustChecked] = useState<boolean>(false);
        const [feedback, setFeedback] = useState<string>('');
        const [retryReason, setRetryReason] = useState<string>('');
        const [askCancel, setAskCancel] = useState<boolean>(false);
        const contentRef = useRef<HTMLElement | null>(null);
        const previousWorkspaceRef = useRef<string>('');
        const loadedRunIdRef = useRef<string | null>(null);

        const triggerReload = (): void => setReload((value) => value + 1);
        const triggerRefresh = (): void => {
          setReload((value) => value + 1);
          setWorkspacesReload((value) => value + 1);
        };
        useWorkflowEvents(ctx, triggerReload);
        useEffect(() => {
          if (!notice || notice.kind !== 'success') return undefined;
          const timer = setTimeout(() => setNotice(null), 5000);
          return () => clearTimeout(timer);
        }, [notice]);

        useEffect(() => {
          let cancelled = false;
          setWorkspacesLoading(true);
          setWorkspacesError(null);
          rpc<WorkflowWorkspaceList>('workspaces.list', {}).then((value) => {
            if (cancelled) return;
            const items = (value && value.items) || [];
            setWorkspaces(items);
            setWorkspacesLoading(false);
            setWorkspaceId((current) => (current && items.some((item) => item.id === current)) ? current : ((items[0] && items[0].id) || ''));
          }).catch((error: unknown) => {
            if (cancelled) return;
            setWorkspacesLoading(false);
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
          Promise.all([
            rpc<WorkflowDefinitionList>('definitions.list', { workspaceId }),
            rpc<WorkflowRunList>('runs.list', { workspaceId }),
          ]).then(([definitionValue, runValue]) => {
            if (cancelled) return;
            const items = (definitionValue && definitionValue.items) || [];
            setDefinitionsError(null);
            setDefinitions(items);
            setRuns((runValue && runValue.items) || []);
            setSelectedDefinitionId((current) => {
              if (current && items.some((item) => item.id === current)) return current;
              return items[0] ? items[0].id : null;
            });
            setLoading(false);
          }).catch((error: unknown) => {
            if (cancelled) return;
            setLoading(false);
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

        useEffect(() => {
          if (!selectedRunId) {
            loadedRunIdRef.current = null;
            setRunDetail(null);
            setRunError(null);
            return undefined;
          }
          let cancelled = false;
          if (loadedRunIdRef.current !== selectedRunId) {
            setRunDetail(null);
            setRunError(null);
          }
          rpc<WorkflowRunDetail>('runs.get', { runId: selectedRunId }).then((value) => {
            if (cancelled) return;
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

        useEffect(() => {
          if (contentRef.current) contentRef.current.scrollTop = 0;
        }, [workspaceId, selectedDefinitionId, selectedRunId]);

        const selectedDefinition = useMemo<WorkflowDefinitionItem | null>(
          () => definitions.find((item) => item.id === selectedDefinitionId) || null,
          [definitions, selectedDefinitionId],
        );
        const activeRun = useMemo<WorkflowRunSummary | null>(
          () => runs.find((item) => !['succeeded', 'cancelled'].includes(item.status)) || null,
          [runs],
        );
        const selectedHash = selectedDefinition ? selectedDefinition.definitionHash : null;
        useEffect(() => { setTrustChecked(false); }, [selectedDefinitionId, selectedHash]);

        const showNotice = (kind: NoticeKind, text: string): void => setNotice({ kind, text });
        const handleError = (error: unknown): void => {
          if (errorInfo(error).code === 'run/revision-conflict') {
            showNotice('error', t('revisionConflict'));
          } else {
            showNotice('error', `${t('actionFailed')}: ${friendlyError(t, error)}`);
          }
          triggerReload();
        };

        const runCommand = async <T>(method: string, params: WorkflowRpcParams, successKey?: string): Promise<T | null> => {
          setBusy(true);
          try {
            const value = await rpc<T>(method, params);
            if (successKey) showNotice('success', t(successKey));
            triggerReload();
            return value;
          } catch (error) {
            handleError(error);
            return null;
          } finally {
            setBusy(false);
          }
        };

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

        const trust = async (item: WorkflowDefinitionItem): Promise<void> => {
          const value = await runCommand<WorkflowDefinitionCommandResult>('definitions.trust', {
            workspaceId,
            definitionId: item.id,
            expectedDefinitionHash: item.definitionHash,
            commandId: newCommandId(),
          });
          if (value) setTrustChecked(false);
        };
        const revokeTrust = async (item: WorkflowDefinitionItem): Promise<void> => {
          await runCommand<WorkflowDefinitionCommandResult>('definitions.revokeTrust', {
            workspaceId, definitionId: item.id,
            expectedDefinitionHash: item.definitionHash, commandId: newCommandId(),
          });
        };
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
        const currentRevision = runDetail ? runDetail.run.revision : null;
        const currentRunId = selectedRunId;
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
        const decideGate = async (approve: boolean): Promise<void> => {
          if (!currentRunId || !runDetail || runDetail.run.id !== currentRunId) return;
          if (!approve && !feedback.trim()) {
            showNotice('error', `${t('actionFailed')}: ${t('errRejectFeedback')}`);
            return;
          }
          const stage = runDetail.run.stages[runDetail.run.currentStageId];
          const defStage = runDetail.run.definition.stages.find((item) => item.id === stage.id);
          if (!defStage) return;
          const manualIndex = defStage.gates.findIndex((gate) => gate.type === 'manual');
          const attempt = stage.attemptRecords[stage.attemptRecords.length - 1];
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

        const loadErrorCard = (message: string, retry: () => void): ReactElement => h('div', { className: 'dsh-workflow-card' },
          h('div', { className: 'dsh-workflow-inline-warning', role: 'alert' }, `${t('actionFailed')}: ${message}`),
          h('div', { className: 'dsh-workflow-button-row' },
            h('button', { type: 'button', className: 'dsh-workflow-btn', onClick: retry, disabled: busy }, h(Glyph, { name: 'refresh' }), t('refresh'))));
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

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx: WorkflowClientContext): void {
        const label = (): string => translate(currentLocale(ctx), 'nav');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'workflow', order: 20, label,
        }, NavIcon));
        const Workbench = makeWorkbench(ctx);
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'workflow',
        }, Workbench));
      },
    };
  },
});
