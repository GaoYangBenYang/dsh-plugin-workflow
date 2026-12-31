export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface InputDef {
  type: 'text';
  label: string;
  required: boolean;
  default?: string;
  pattern?: string;
}

export interface ModelOverride {
  provider: string;
  model: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

export interface ArtifactGate {
  type: 'artifact';
  path: string;
  jsonSchema?: JsonObject;
}

export interface CommandGate {
  type: 'command';
  command: string;
  cwd: string;
  timeoutMs: number;
}

export interface ManualGate {
  type: 'manual';
  label: string;
}

export type GateDef = ArtifactGate | CommandGate | ManualGate;
export type GateType = GateDef['type'];

export interface StageDef {
  id: string;
  name: string;
  role?: string;
  agentPreset?: string;
  model?: ModelOverride;
  prompt: string;
  cwd: string;
  writeScope?: string[];
  timeoutMs: number;
  maxAttempts: number;
  backoffMs: number;
  freshSessionOnRetry: boolean;
  gates: GateDef[];
  onSuccess?: string;
}

export interface WorkflowDefinitionV1 {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  version: number;
  inputs: Record<string, InputDef>;
  stages: StageDef[];
}

export type ValidationResult =
  | {
      ok: true;
      errors: [];
      definition: WorkflowDefinitionV1;
      definitionHash: string;
      sourceHash: string;
      roleHashes: RoleHashes;
      roleContents: RoleContents;
      rolePaths: RolePaths;
    }
  | {
      ok: false;
      errors: ValidationIssue[];
      sourceHash: string;
    };

export type RoleHashes = Record<string, string>;
export type RoleContents = Record<string, string>;
export type RolePaths = Record<string, string>;

export type StageResultStatus = 'success' | 'partial' | 'blocked';

export interface StageResultV1 {
  schemaVersion: 1;
  status: StageResultStatus;
  summary: string;
  artifacts: string[];
  commits?: string[];
  openIssues: string[];
  requestedReview?: string[];
}

export interface GateErrorInfo {
  code: string;
  message: string;
}

export interface GateSchemaIssue {
  path: string;
  message: string;
  keyword?: string;
}

export interface GateEvidence {
  path?: string;
  bytes?: number;
  sha256?: string;
  error?: GateErrorInfo;
  errors?: ValidationIssue[];
  schemaErrors?: GateSchemaIssue[];
  stageResult?: StageResultV1;
  durationMs?: number;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  timeoutMs?: number;
  outputTruncated?: boolean;
  output?: string;
  actor?: string;
  feedback?: string;
  label?: string;
  generation?: number;
}

export interface GateOutcome {
  ok: boolean;
  evidence: GateEvidence;
}

export interface GateArtifactRequest {
  workspaceRoot: string;
  gatePath: string;
  jsonSchema?: JsonObject;
  canonicalResult?: boolean;
}

export interface GateCommandRequest {
  command: string;
  cwd: string;
  relativeCwd: string;
  timeoutMs: number;
}

export interface GateExecutor {
  evaluateArtifact(request: GateArtifactRequest): Promise<GateOutcome>;
  runCommand(request: GateCommandRequest): Promise<GateOutcome>;
}

export type RunStatus = 'queued' | 'running' | 'waiting_user' | 'paused' | 'failed' | 'succeeded' | 'cancelled';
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
export type GateResultStatus = 'pending' | 'stale' | 'passed' | 'failed';

export interface AttemptFailure {
  phase?: string;
  code: string;
  message: string;
  at: string;
  reason?: unknown;
}

export interface RetryContext {
  reason: string;
  feedback: string;
  failedAttempt: number;
  previousFailure?: AttemptFailure | null;
  at: string;
}

export interface GateResult {
  gateIndex: number;
  type: GateType;
  gateEvaluationId: string;
  generation: number;
  status: GateResultStatus;
  ok: boolean | null;
  startedAt?: string;
  finishedAt?: string;
  staleAt?: string;
  actor?: string;
  feedback?: string;
  decidedAt?: string;
  failure?: GateErrorInfo;
  evidence?: GateEvidence;
}

export interface AttemptRecord {
  attemptId: string;
  attempt: number;
  stageId: string;
  sessionId: string;
  requestId: string;
  status: StageStatus;
  baselineSeq: number | null;
  promptDigest: string | null;
  promptMarker?: string;
  acceptedAt: string | null;
  endSeq: number | null;
  turn: number | null;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  failedAt?: string;
  failure?: AttemptFailure;
  gateResults: GateResult[];
  retryContext?: RetryContext;
}

export interface StageRunRecord {
  id: string;
  status: StageStatus;
  sessionIds: string[];
  attempts: number;
  attemptRecords: AttemptRecord[];
  artifacts: string[];
  failure: AttemptFailure | null;
  pendingRetry?: RetryContext | null;
}

export interface RoleSnapshot {
  hash: string;
  content: string;
}

export interface RunRecord {
  id: string;
  definitionId: string;
  definitionName: string;
  definitionVersion: number;
  definitionHash: string;
  sourceHash: string;
  roleHashes: RoleHashes;
  workspaceId: string;
  workspaceTitle: string;
  workspaceRoot: string;
  definition: WorkflowDefinitionV1;
  roles: Record<string, RoleSnapshot>;
  status: RunStatus;
  currentStageId: string;
  inputs: Record<string, string>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  failure: { stageId?: string; attempt?: number; code: string; message: string } | null;
  retryAt: string | null;
  pausedFrom: RunStatus | null;
  stages: Record<string, StageRunRecord>;
}

export type RunViewRecord = Omit<RunRecord, 'workspaceRoot' | 'roles'>;

export interface RunActions {
  pause: boolean;
  resume: boolean;
  cancel: boolean;
  retry: boolean;
  approve: boolean;
  openSession: boolean;
}

export interface AuditEntry {
  auditSeq: number;
  time: string;
  runId: string;
  revision: number;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export interface AuditEntryInput {
  time: string;
  runId: string;
  revision: number;
  type: string;
  actor: string;
  payload: Record<string, unknown>;
}

export interface RunDetail {
  run: RunViewRecord;
  audits: AuditEntry[];
  actions: RunActions;
}

export interface SerializedWorkflowError {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

export interface TrustRecord {
  workspaceId: string;
  definitionId: string;
  definitionHash: string;
  roleHashes: RoleHashes;
  trustedAt: string;
}

export interface CommandRecordSuccess {
  method: string;
  workspaceId?: string;
  ok: true;
  value: unknown;
  createdAt: string;
}

export interface CommandRecordFailure {
  method: string;
  workspaceId?: string;
  ok: false;
  error: SerializedWorkflowError;
  createdAt: string;
}

export type CommandRecord = CommandRecordSuccess | CommandRecordFailure;

export interface StoreState {
  schemaVersion: 1;
  runs: Record<string, RunRecord>;
  audits: Record<string, AuditEntry[]>;
  commands: Record<string, CommandRecord>;
  trusts: Record<string, TrustRecord>;
  workspaceAudits: Record<string, AuditEntry[]>;
}

export interface WorkspaceInfo {
  id: string;
  title: string;
  root: string;
  sessionCount?: number;
}

export interface WorkflowLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WorkflowStore {
  load(): Promise<StoreState>;
  save(state: StoreState): Promise<void>;
}

export interface SessionEvent {
  type: string;
  seq: number;
  time?: number;
  data?: {
    turn?: number;
    reason?: { kind?: string; [key: string]: unknown };
    role?: string;
    content?: unknown;
    message?: { content?: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SessionStateLike {
  cursor?: number;
  active: boolean;
  running: boolean;
  queue: readonly unknown[] | null;
  pendingInput: readonly string[];
}

export interface CreateSessionRequest {
  sessionId: string;
  workspaceId?: string;
  cwd?: string;
  agentPreset?: string;
  model?: ModelOverride;
}

export interface PromptSessionRequest {
  sessionId: string;
  requestId: string;
  text: string;
}

export interface SessionAdapter {
  supportsModelOverride: boolean;
  checkPreset(id: string): Promise<boolean>;
  hasSession(sessionId: string): Promise<boolean>;
  readEvents(sessionId: string): Promise<SessionEvent[]>;
  getState(sessionId: string): Promise<SessionStateLike>;
  create(request: CreateSessionRequest): Promise<unknown>;
  ensureModel?(sessionId: string, model: ModelOverride | undefined): Promise<void>;
  ensureCwd?(sessionId: string, cwd: string | null | undefined): Promise<void>;
  prompt(request: PromptSessionRequest): Promise<unknown>;
  cancel(sessionId: string): Promise<unknown>;
}

export interface WorkflowConfig {
  stateDir?: string;
  gateOutputBytes?: number;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Engine read-model and command request types
// ---------------------------------------------------------------------------

export interface WorkspaceSummary {
  id: string;
  title: string;
  root: string;
}

export interface DefinitionErrorItem {
  id: string;
  fileName: string;
  relativePath: string;
  ok: false;
  errors: ValidationIssue[];
  sourceHash?: string;
  definitionHash: null;
  roleHashes: RoleHashes;
  trusted: false;
  trustInfo: null;
}

export interface DefinitionValidItem {
  id: string;
  fileName: string;
  relativePath: string;
  ok: true;
  errors: [];
  sourceHash: string;
  definitionHash: string;
  roleHashes: RoleHashes;
  definition: WorkflowDefinitionV1;
  trusted: boolean;
  trustInfo: TrustRecord | null;
}

export type DefinitionItem = DefinitionErrorItem | DefinitionValidItem;

export interface DefinitionListResult {
  workspace: WorkspaceSummary;
  items: DefinitionItem[];
}

export interface DefinitionDetailResult {
  workspace: WorkspaceSummary;
  item: DefinitionItem;
}

export interface RunListQuery {
  workspaceId?: string;
}

export interface RunListItem {
  id: string;
  definitionId: string;
  definitionName: string;
  definitionVersion: number;
  workspaceId: string;
  status: RunStatus;
  currentStageId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface RunListResult {
  items: RunListItem[];
}

export interface OpenSessionParams {
  runId: string;
  stageId: string;
  sessionId?: string;
}

export interface OpenSessionResult {
  runId: string;
  stageId: string;
  sessionId: string;
  workspaceId: string;
}

export interface CommandParams {
  commandId: string;
}

export interface TrustDefinitionParams extends CommandParams {
  workspaceId: string;
  definitionId: string;
  expectedDefinitionHash?: string;
}

export interface RevokeTrustParams extends CommandParams {
  workspaceId: string;
  definitionId: string;
  expectedDefinitionHash?: string;
}

export interface StartRunParams extends CommandParams {
  workspaceId: string;
  definitionId: string;
  expectedDefinitionHash?: string;
  inputs?: Record<string, string>;
}

export interface RunRevisionParams extends CommandParams {
  runId: string;
  workspaceId?: string;
  expectedRevision: number;
}

export interface RetryStageParams extends RunRevisionParams {
  reason: string;
  targetAttempt?: number;
}

export interface DecideGateParams extends RunRevisionParams {
  gateIndex?: number;
  gateEvaluationId?: string;
  feedback?: string;
}

export interface SessionReference {
  id?: string;
  header?: { id?: string };
}

export type MaybePromise<T> = T | Promise<T>;
