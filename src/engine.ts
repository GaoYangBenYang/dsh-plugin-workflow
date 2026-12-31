import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { appendAudit, safeAuditSummary, verifyAuditChain, type AuditVerification } from './audit.js';
import { renderTemplate, validateWorkflowSource } from './definition.js';
import { WorkflowError, fail } from './errors.js';
import {
  isDirectoryInside,
  normalizeRelativePath,
  readWorkspaceFile,
  resolveInsideWorkspace,
  type ResolvedFile,
  type ResolvedPath,
} from './files.js';
import { GateRunner, gateEvidenceSummary } from './gate-runner.js';
import {
  DshSessionAdapter,
  analyzeAttemptEvents,
  findAttemptPrompt,
  isSessionStableIdle,
} from './session-adapter.js';
import { AsyncMutex, SystemClock, emptyState } from './store.js';
import type {
  AttemptRecord,
  Clock,
  CommandParams,
  DecideGateParams,
  DefinitionDetailResult,
  DefinitionItem,
  DefinitionListResult,
  GateDef,
  GateExecutor,
  GateOutcome,
  GateResult,
  ManualGate,
  MaybePromise,
  OpenSessionParams,
  OpenSessionResult,
  RetryContext,
  RetryStageParams,
  RevokeTrustParams,
  RoleContents,
  RoleHashes,
  RoleSnapshot,
  RunActions,
  RunDetail,
  RunListQuery,
  RunListResult,
  RunRecord,
  RunRevisionParams,
  RunStatus,
  RunViewRecord,
  SessionAdapter,
  SessionEvent,
  SessionReference,
  SessionStateLike,
  StageDef,
  StageRunRecord,
  StageStatus,
  StartRunParams,
  StoreState,
  TrustDefinitionParams,
  WorkflowConfig,
  WorkflowDefinitionV1,
  WorkflowLogger,
  WorkflowStore,
  WorkspaceInfo,
} from './types.js';
import {
  canonicalJson,
  clone,
  digest,
  errorCode,
  errorMessage,
  errorStack,
  isPlainObject,
  newId,
  nowIso,
  truncate,
} from './util.js';

const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const ACTIVE_RUN: ReadonlySet<RunStatus> = new Set<RunStatus>(['queued', 'running', 'waiting_user', 'paused', 'failed']);
const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set<RunStatus>(['succeeded', 'cancelled']);
const STAGE_CANCELLED: StageStatus = 'cancelled';
const NON_RUNNING_STAGE: ReadonlySet<StageStatus> = new Set<StageStatus>([
  'waiting_attention', 'failed', 'succeeded', 'cancelled',
]);

export interface WorkflowEngineOptions {
  store: WorkflowStore;
  adapter: SessionAdapter;
  gateRunner?: GateExecutor;
  clock?: Clock;
  resolveWorkspace: (workspaceId: string) => MaybePromise<WorkspaceInfo | undefined>;
  listWorkspaces?: () => MaybePromise<WorkspaceInfo[]>;
  logger?: WorkflowLogger;
  config?: WorkflowConfig;
  onChange?: () => void;
}

type GateLoopAction =
  | { kind: 'stop' }
  | { kind: 'again' }
  | { kind: 'evaluate'; evaluate: GateEvaluationContext };

interface GateEvaluationContext {
  runId: string;
  stageId: string;
  stageCwd: string;
  attemptId: string;
  attemptNo: number;
  gate: GateDef;
  gateIndex: number;
  gateEvaluationId: string;
  workspaceRoot: string;
  vars: Record<string, string>;
}

function attemptVars(run: RunRecord, attempt: AttemptRecord): Record<string, string> {
  const values: Record<string, string> = { 'run.id': run.id, attempt: String(attempt.attempt) };
  for (const [key, value] of Object.entries(run.inputs)) values[`input.${key}`] = String(value);
  return values;
}

export function canonicalResultPath(runId: string, stageId: string, attempt: number): string {
  return `.dsh-plugin-workflow/runs/${runId}/${stageId}/attempt-${attempt}/result.json`;
}

function promptMarker(runId: string, stageId: string, attempt: AttemptRecord): string {
  return `[workflow-task ${runId}/${stageId}/${attempt.attemptId}/${attempt.requestId}]`;
}

export function describeGate(gate: GateDef): string {
  if (gate.type === 'artifact') return `artifact: ${gate.path}${gate.jsonSchema ? ' (JSON Schema)' : ''}`;
  if (gate.type === 'command') return `command: ${gate.command} (cwd: ${gate.cwd}, timeout: ${gate.timeoutMs}ms)`;
  return `manual approval: ${gate.label}`;
}

export class WorkflowEngine {
  readonly store: WorkflowStore;
  readonly adapter: SessionAdapter;
  readonly gateRunner: GateExecutor;
  readonly clock: Clock;
  readonly resolveWorkspace: (workspaceId: string) => MaybePromise<WorkspaceInfo | undefined>;
  readonly listWorkspacesImpl: (() => MaybePromise<WorkspaceInfo[]>) | undefined;
  readonly logger: WorkflowLogger;
  readonly config: WorkflowConfig;
  readonly onChange: () => void;
  readonly lock: AsyncMutex;
  state: StoreState;
  readonly timers: Map<string, unknown>;
  readonly driving: Set<string>;
  readonly driveAgain: Set<string>;
  disposed: boolean;
  private readonly roleContentsByItem = new WeakMap<DefinitionItem, RoleContents>();

  constructor({
    store,
    adapter,
    gateRunner,
    clock = new SystemClock(),
    resolveWorkspace,
    listWorkspaces,
    logger = console,
    config = {},
    onChange = () => {},
  }: WorkflowEngineOptions) {
    if (!store) throw new Error('WorkflowEngine requires a store');
    if (!adapter) throw new Error('WorkflowEngine requires a session adapter');
    if (typeof resolveWorkspace !== 'function') throw new Error('WorkflowEngine requires resolveWorkspace');
    this.store = store;
    this.adapter = adapter;
    this.gateRunner = gateRunner ?? new GateRunner();
    this.clock = clock;
    this.resolveWorkspace = resolveWorkspace;
    this.listWorkspacesImpl = listWorkspaces;
    this.logger = logger;
    this.config = config;
    this.onChange = onChange;
    this.lock = new AsyncMutex();
    this.state = emptyState();
    this.timers = new Map();
    this.driving = new Set();
    this.driveAgain = new Set();
    this.disposed = false;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async init({ recover = true, initial }: { recover?: boolean; initial?: StoreState } = {}): Promise<this> {
    this.state = initial ? clone(initial) : await this.store.load();
    this.state.runs ??= {};
    this.state.audits ??= {};
    this.state.commands ??= {};
    this.state.trusts ??= {};
    this.state.workspaceAudits ??= {};
    if (recover) {
      await this.lock.run(async () => {
        let changed = false;
        for (const run of Object.values(this.state.runs)) {
          if (TERMINAL_RUN.has(run.status)) continue;
          const stage = run.stages?.[run.currentStageId];
          const attempt = stage?.attemptRecords?.at(-1);
          if (!attempt) continue;
          for (const result of attempt.gateResults ?? []) {
            if (result.status === 'pending' && result.type !== 'manual') {
              result.status = 'stale';
              result.staleAt = nowIso(this.clock);
              this._touch(run, 'gate/stale', 'host', {
                stageId: stage.id,
                attempt: attempt.attempt,
                gateIndex: result.gateIndex,
                gateEvaluationId: result.gateEvaluationId,
                reason: 'host-restart',
              });
              changed = true;
            }
          }
        }
        if (changed) await this.store.save(this.state);
      });
      for (const run of Object.values(this.state.runs)) {
        if (run.status === 'cancelled') await this._cancelRunSessionBestEffort(run);
      }
    }
    this._rescheduleAlarms();
    this._kickActiveRuns();
    return this;
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer);
    this.timers.clear();
  }

  handleSessionEvent(session: SessionReference | null | undefined, event: SessionEvent | null | undefined): void {
    if (!session || !event) return;
    if (!['turn/start', 'turn/end', 'user/message'].includes(event.type)) return;
    const sessionId = session.id ?? session.header?.id;
    for (const run of Object.values(this.state.runs)) {
      if (!['running', 'queued'].includes(run.status)) continue;
      const stage = run.stages?.[run.currentStageId];
      const attempt = stage?.attemptRecords?.at(-1);
      if (attempt?.sessionId === sessionId) {
        this.kick(run.id);
        break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Read APIs
  // ---------------------------------------------------------------------------

  async listWorkspaces(): Promise<WorkspaceInfo[]> {
    if (typeof this.listWorkspacesImpl === 'function') return this.listWorkspacesImpl();
    return [];
  }

  async listDefinitions(workspaceId: string): Promise<DefinitionListResult> {
    const workspace = await this._workspace(workspaceId);
    const items = await this._listDefinitionFiles(workspace);
    return {
      workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root },
      items,
    };
  }

  async getDefinition(workspaceId: string, definitionId: string): Promise<DefinitionDetailResult> {
    const workspace = await this._workspace(workspaceId);
    if (typeof definitionId !== 'string' || !ID_PATTERN.test(definitionId)) {
      fail('definition/not-found', `Invalid definition id: ${definitionId}`);
    }
    const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
    return { workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root }, item };
  }

  listRuns(query: RunListQuery = {}): RunListResult {
    let runs = Object.values(this.state.runs);
    if (query.workspaceId) runs = runs.filter((run) => run.workspaceId === query.workspaceId);
    runs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return {
      items: runs.map((run) => ({
        id: run.id,
        definitionId: run.definitionId,
        definitionName: run.definitionName,
        definitionVersion: run.definitionVersion,
        workspaceId: run.workspaceId,
        status: run.status,
        currentStageId: run.currentStageId,
        revision: run.revision,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      })),
    };
  }

  getRun(runId: string): RunDetail {
    const run = this._requireRun(runId);
    return this._runDetail(run);
  }

  verifyAudit(runId: string): AuditVerification & { runId: string; auditSeq: number; revision: number } {
    const run = this._requireRun(runId);
    const audits = this.state.audits[runId] ?? [];
    const check = verifyAuditChain(audits);
    return { runId, ...check, auditSeq: audits.at(-1)?.auditSeq ?? 0, revision: run.revision };
  }

  async openSession({ runId, stageId, sessionId }: OpenSessionParams): Promise<OpenSessionResult> {
    const run = this._requireRun(runId);
    const stage = run.stages[stageId];
    if (!stage) fail('stage/not-found', `Unknown stage: ${stageId}`);
    let chosen: string | null = null;
    if (sessionId) {
      if (stage.sessionIds.includes(sessionId)) chosen = sessionId;
    } else {
      chosen = stage.attemptRecords.at(-1)?.sessionId ?? stage.sessionIds.at(-1) ?? null;
    }
    if (!chosen) fail('session/not-created', 'This stage has no created session');
    const exists = await this.adapter.hasSession(chosen).catch(() => false);
    if (!exists) fail('session/not-found', 'The stage session no longer exists');
    return { runId, stageId, sessionId: chosen, workspaceId: run.workspaceId };
  }

  // ---------------------------------------------------------------------------
  // Definition trust
  // ---------------------------------------------------------------------------

  async trustDefinition(params: TrustDefinitionParams): Promise<DefinitionDetailResult> {
    return this._runCommand({
      ...params,
      method: 'definitions.trust',
      workspaceId: params.workspaceId,
      fn: async () => {
        const workspace = await this._workspace(params.workspaceId);
        const definitionId = params.definitionId;
        if (!ID_PATTERN.test(definitionId ?? '')) fail('definition/not-found', 'Invalid definition id');
        const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
        if (!item.ok) fail('definition/invalid', 'Workflow definition is invalid', { errors: item.errors });
        if (params.expectedDefinitionHash !== item.definitionHash) {
          fail('definition/hash-mismatch', 'Definition hash changed before trust was recorded', {
            expected: params.expectedDefinitionHash,
            actual: item.definitionHash,
          });
        }
        const key = this._trustKey(workspace.id, item.definition.id, item.definitionHash, item.roleHashes);
        if (!this.state.trusts[key]) {
          this.state.trusts[key] = {
            workspaceId: workspace.id,
            definitionId: item.definition.id,
            definitionHash: item.definitionHash,
            roleHashes: item.roleHashes,
            trustedAt: nowIso(this.clock),
          };
          this._appendWorkspaceAudit(workspace.id, 'definition/trusted', 'user', {
            definitionId: item.definition.id,
            definitionHash: item.definitionHash,
            roleHashes: item.roleHashes,
          });
        }
        return {
          workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root },
          item: await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true }),
        };
      },
    });
  }

  async revokeTrust(params: RevokeTrustParams): Promise<DefinitionDetailResult> {
    return this._runCommand({
      ...params,
      method: 'definitions.revokeTrust',
      workspaceId: params.workspaceId,
      fn: async () => {
        const workspace = await this._workspace(params.workspaceId);
        const definitionId = params.definitionId;
        if (!ID_PATTERN.test(definitionId ?? '')) fail('definition/not-found', 'Invalid definition id');
        const matching = Object.entries(this.state.trusts)
          .filter(([, record]) => record.workspaceId === workspace.id
            && record.definitionId === definitionId
            && (!params.expectedDefinitionHash || record.definitionHash === params.expectedDefinitionHash));
        for (const [key, record] of matching) {
          delete this.state.trusts[key];
          this._appendWorkspaceAudit(workspace.id, 'definition/trust-revoked', 'user', {
            definitionId,
            definitionHash: record.definitionHash,
          });
        }
        const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
        return {
          workspace: { id: workspace.id, title: workspace.title ?? workspace.id, root: workspace.root },
          item,
        };
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Run commands
  // ---------------------------------------------------------------------------

  async startRun(params: StartRunParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'runs.start',
      workspaceId: params.workspaceId,
      fn: async () => {
        const workspace = await this._workspace(params.workspaceId);
        const busy = Object.values(this.state.runs).find(
          (run) => run.workspaceId === workspace.id && ACTIVE_RUN.has(run.status),
        );
        if (busy) fail('workspace/busy', 'This workspace already has an active workflow run', { runId: busy.id, status: busy.status });
        const definitionId = params.definitionId;
        if (!ID_PATTERN.test(definitionId ?? '')) fail('definition/invalid', 'Invalid definition id');
        const item = await this._readDefinitionFile(workspace, `${definitionId}.yaml`, { mustExist: true });
        if (!item.ok) fail('definition/invalid', 'Workflow definition is invalid', { errors: item.errors });
        if (params.expectedDefinitionHash && params.expectedDefinitionHash !== item.definitionHash) {
          fail('definition/hash-mismatch', 'The workflow definition has changed', {
            expected: params.expectedDefinitionHash,
            actual: item.definitionHash,
          });
        }
        if (!item.trusted) fail('definition/untrusted', 'Trust this exact workflow definition and role set before starting');
        const inputs = this._validateRunInputs(item.definition, params.inputs);
        const runId = newId('wf');
        const createdAt = nowIso(this.clock);
        const stages: Record<string, StageRunRecord> = {};
        for (const stageDef of item.definition.stages) {
          stages[stageDef.id] = {
            id: stageDef.id,
            status: 'pending',
            sessionIds: [],
            attempts: 0,
            attemptRecords: [],
            artifacts: [],
            failure: null,
          };
        }
        const roleContents = this.roleContentsByItem.get(item) ?? {};
        const roles: Record<string, RoleSnapshot> = {};
        for (const role of Object.keys(item.roleHashes)) {
          roles[role] = { hash: item.roleHashes[role], content: roleContents[role] ?? '' };
        }
        const run: RunRecord = {
          id: runId,
          definitionId: item.definition.id,
          definitionName: item.definition.name,
          definitionVersion: item.definition.version,
          definitionHash: item.definitionHash,
          sourceHash: item.sourceHash,
          roleHashes: item.roleHashes,
          workspaceId: workspace.id,
          workspaceTitle: workspace.title ?? workspace.id,
          workspaceRoot: workspace.root,
          definition: item.definition,
          roles,
          status: 'queued',
          currentStageId: item.definition.stages[0].id,
          inputs,
          revision: 0,
          createdAt,
          updatedAt: createdAt,
          failure: null,
          retryAt: null,
          pausedFrom: null,
          stages,
        };
        this.state.runs[runId] = run;
        this.state.audits[runId] = [];
        this._touch(run, 'run/started', 'user', {
          definitionId: run.definitionId,
          definitionVersion: run.definitionVersion,
          definitionHash: run.definitionHash,
          sourceHash: run.sourceHash,
          workspaceId: workspace.id,
          inputKeys: Object.keys(inputs),
        });
        return this._runDetail(run);
      },
    });
  }

  async pauseRun(params: RunRevisionParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'runs.pause',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (!['running', 'waiting_user'].includes(run.status)) {
          fail('run/not-pausable', `Run cannot be paused from ${run.status}`, { status: run.status });
        }
        run.pausedFrom = run.status;
        run.status = 'paused';
        this._touch(run, 'run/paused', 'user', { stageId: run.currentStageId, from: run.pausedFrom });
        return this._runDetail(run);
      },
    });
  }

  async resumeRun(params: RunRevisionParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'runs.resume',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (run.status !== 'paused') fail('run/not-paused', 'Only a paused run can be resumed', { status: run.status });
        const stage = run.stages[run.currentStageId];
        let target: RunStatus = run.pausedFrom === 'waiting_user' ? 'waiting_user' : 'running';
        if (stage && (stage.status === 'waiting_attention' || stage.status === 'failed')) {
          target = 'failed';
          run.failure = { ...(stage.failure ?? { code: 'stage/needs-attention', message: 'Stage needs attention after pause' }), stageId: stage.id };
        } else if (stage && ['retry_wait', 'running', 'creating', 'dispatching', 'pending'].includes(stage.status)) {
          target = 'running';
        } else if (stage?.status === 'waiting_gate') {
          const attempt = stage.attemptRecords.at(-1);
          const manualIndex = this._stageDef(run, stage.id).gates.findIndex((gate) => gate.type === 'manual');
          const manualResult = manualIndex >= 0 ? attempt?.gateResults.find((result) => result.gateIndex === manualIndex) : null;
          target = manualResult && manualResult.status === 'pending' ? 'waiting_user' : 'running';
        }
        run.status = target;
        run.pausedFrom = null;
        this._touch(run, 'run/resumed', 'user', { stageId: stage?.id, status: target });
        return this._runDetail(run);
      },
    });
  }

  async cancelRun(params: RunRevisionParams): Promise<RunDetail> {
    const detail = await this._runCommand({
      ...params,
      method: 'runs.cancel',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (TERMINAL_RUN.has(run.status)) {
          fail('run/not-cancellable', `Run is already ${run.status}`, { status: run.status });
        }
        run.status = 'cancelled';
        run.pausedFrom = null;
        run.retryAt = null;
        const stage = run.stages[run.currentStageId];
        if (stage && stage.status !== 'succeeded' && stage.status !== STAGE_CANCELLED) {
          stage.status = STAGE_CANCELLED;
          stage.pendingRetry = null;
          stage.failure = { code: 'run/cancelled', message: 'Run was cancelled by the user', at: nowIso(this.clock) };
          const attempt = stage.attemptRecords.at(-1);
          if (attempt && !['succeeded', 'failed', 'cancelled'].includes(attempt.status)) {
            attempt.status = 'cancelled';
            attempt.finishedAt = nowIso(this.clock);
          }
        }
        this._touch(run, 'run/cancelled', 'user', { stageId: stage?.id ?? null });
        return this._runDetail(run);
      },
    });
    await this._cancelRunSessionBestEffort(this.state.runs[params.runId]);
    return detail;
  }

  async retryStage(params: RetryStageParams): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: 'stages.retry',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (run.status === 'paused') fail('run/paused', 'Resume the run before manually retrying its stage');
        if (run.status !== 'failed') fail('run/not-retryable', `Run is ${run.status}; only a failed run can retry its stage`);
        if (typeof params.reason !== 'string' || params.reason.trim().length === 0) {
          fail('stage/reason-required', 'A non-empty reason is required for a manual retry');
        }
        const stage = run.stages[run.currentStageId];
        if (!stage || !['waiting_attention', 'failed'].includes(stage.status)) {
          fail('run/not-retryable', 'The current stage does not need or allow a manual retry');
        }
        if (params.targetAttempt !== undefined && params.targetAttempt !== stage.attempts) {
          fail('attempt/not-current', 'The requested attempt is no longer current', { currentAttempt: stage.attempts });
        }
        const previous = stage.attemptRecords.at(-1);
        const retryContext = {
          reason: 'manual-retry',
          feedback: params.reason.trim(),
          failedAttempt: previous?.attempt ?? stage.attempts,
          previousFailure: previous?.failure ?? stage.failure ?? null,
          at: nowIso(this.clock),
        };
        this._prepareNextAttemptLocked(run, stage, retryContext, 'user');
        return this._runDetail(run);
      },
    });
  }

  async approveGate(params: DecideGateParams): Promise<RunDetail> {
    return this._decideGate({ ...params, approve: true });
  }

  async rejectGate(params: DecideGateParams): Promise<RunDetail> {
    return this._decideGate({ ...params, approve: false });
  }

  async _decideGate(params: DecideGateParams & { approve: boolean }): Promise<RunDetail> {
    return this._runCommand({
      ...params,
      method: params.approve ? 'gates.approve' : 'gates.reject',
      fn: async () => {
        const run = this._requireRun(params.runId);
        this._checkWorkspace(run, params.workspaceId);
        this._checkRevision(run, params.expectedRevision);
        if (run.status === 'paused') fail('run/paused', 'Approve or reject only after resuming the run');
        if (run.status !== 'waiting_user') fail('gate/not-waiting', `Run is not waiting for a manual gate (${run.status})`);
        const stage = run.stages[run.currentStageId];
        const stageDef = this._stageDef(run, stage.id);
        if (stage.status !== 'waiting_gate') fail('gate/not-waiting', 'The current stage is not waiting at a gate');
        const gateIndex = stageDef.gates.findIndex((gate) => gate.type === 'manual');
        if (gateIndex < 0) fail('gate/not-waiting', 'The current stage has no manual gate');
        const manualGate = stageDef.gates[gateIndex];
        if (!manualGate || manualGate.type !== 'manual') fail('gate/not-waiting', 'The current stage has no manual gate');
        if (params.gateIndex !== undefined && params.gateIndex !== gateIndex) {
          fail('gate/not-current', 'The requested gate index is not the current manual gate', { gateIndex });
        }
        const attempt = stage.attemptRecords.at(-1);
        if (!attempt) fail('gate/not-current', 'There is no pending manual gate evaluation');
        const result = attempt.gateResults.find((item) => item.gateIndex === gateIndex);
        if (!result) fail('gate/not-current', 'There is no pending manual gate evaluation');
        if (params.gateEvaluationId && params.gateEvaluationId !== result.gateEvaluationId) {
          fail('gate/not-current', 'The requested gate evaluation is not current', { gateEvaluationId: result.gateEvaluationId });
        }
        const feedback = typeof params.feedback === 'string' ? truncate(params.feedback.trim(), 4000) : '';
        if (!params.approve && feedback.length === 0) {
          fail('gate/feedback-required', 'Rejecting a manual gate requires written feedback for the next attempt');
        }
        if (result.status === 'passed' || result.status === 'failed') {
          const same = (result.status === 'passed') === Boolean(params.approve);
          if (!same) fail('gate/already-decided', 'This gate already has the opposite decision', { decision: result.status === 'passed' ? 'approved' : 'rejected' });
          return this._runDetail(run);
        }
        const time = nowIso(this.clock);
        result.actor = 'user';
        result.feedback = feedback;
        result.decidedAt = time;
        result.finishedAt = time;
        if (params.approve) {
          result.status = 'passed';
          result.ok = true;
          result.evidence = { ...(result.evidence ?? {}), label: manualGate.label, actor: 'user', feedback };
          run.status = 'running';
          this._touch(run, 'gate/approved', 'user', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex,
            gateEvaluationId: result.gateEvaluationId,
            feedback: safeAuditSummary(feedback, 1000),
          });
        } else {
          result.status = 'failed';
          result.ok = false;
          result.failure = { code: 'gate/rejected', message: feedback || 'Rejected by user' };
          result.evidence = { ...(result.evidence ?? {}), label: manualGate.label, actor: 'user', feedback };
          run.status = 'running';
          this._touch(run, 'gate/rejected', 'user', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex,
            gateEvaluationId: result.gateEvaluationId,
            feedback: safeAuditSummary(feedback, 1000),
          });
          this._scheduleRetryOrFailLocked(run, stage, attempt, {
            reason: 'gate-rejected',
            message: feedback || 'Manual gate rejected',
            feedback: feedback || 'The manual gate was rejected. Revise the work and request a new review.',
          });
        }
        return this._runDetail(run);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Definition loading
  // ---------------------------------------------------------------------------

  async _workspace(workspaceId: string): Promise<WorkspaceInfo> {
    const workspace = await this.resolveWorkspace(workspaceId);
    if (!workspace) fail('workspace/not-found', `Unknown workspace: ${workspaceId}`);
    return workspace;
  }

  async _workflowFiles(workspace: WorkspaceInfo): Promise<string[]> {
    let resolved: ResolvedPath;
    try {
      resolved = await resolveInsideWorkspace(workspace.root, '.dsh-plugin-workflow/workflows', { allowDot: true });
    } catch (error) {
      fail('definition/directory-invalid', `Workflow directory is outside the workspace or unreadable: ${errorMessage(error)}`);
    }
    if (!resolved.exists) return [];
    const info = await stat(resolved.path);
    if (!info.isDirectory()) fail('definition/directory-invalid', '.dsh-plugin-workflow/workflows must be a directory');
    const entries = await readdir(resolved.path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.name.endsWith('.yaml'))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => entry.name);
  }

  async _listDefinitionFiles(workspace: WorkspaceInfo): Promise<DefinitionItem[]> {
    const files = await this._workflowFiles(workspace);
    const items: DefinitionItem[] = [];
    for (const file of files) {
      const item = await this._readDefinitionFile(workspace, file, { mustExist: true });
      items.push(item);
    }
    return items;
  }

  async _readDefinitionFile(
    workspace: WorkspaceInfo,
    fileName: string,
    { mustExist = false }: { mustExist?: boolean } = {},
  ): Promise<DefinitionItem> {
    const relative = `.dsh-plugin-workflow/workflows/${fileName}`;
    const fallbackId = fileName.replace(/\.yaml$/, '');
    let file: ResolvedFile;
    try {
      file = await readWorkspaceFile(workspace.root, relative, { maxBytes: 512 * 1024 + 1 });
    } catch (error) {
      const code = errorCode(error);
      const message = errorMessage(error);
      if (code !== undefined && ['path/not-found', 'path/not-file'].includes(code)) {
        if (mustExist) fail('definition/not-found', `Workflow definition not found: ${fallbackId}`);
        return {
          id: fallbackId,
          fileName,
          relativePath: relative,
          ok: false,
          errors: [{ code: 'definition/not-found', path: '/', message }],
          definitionHash: null,
          roleHashes: {},
          trusted: false,
          trustInfo: null,
        };
      }
      return {
        id: fallbackId,
        fileName,
        relativePath: relative,
        ok: false,
        errors: [{
          code: code === 'path/too-large' ? 'schema/too-large' : 'definition/unreadable',
          path: '/',
          message,
        }],
        definitionHash: null,
        roleHashes: {},
        trusted: false,
        trustInfo: null,
      };
    }
    const validation = await validateWorkflowSource({
      workspaceRoot: workspace.root,
      rawText: file.bytes,
      fileName,
      checkPreset: (id) => this.adapter.checkPreset(id),
      supportsModelOverride: this.adapter.supportsModelOverride !== false,
    });
    let item: DefinitionItem;
    if (validation.ok) {
      const key = this._trustKey(workspace.id, validation.definition.id, validation.definitionHash, validation.roleHashes);
      const trust = this.state.trusts[key];
      item = {
        id: validation.definition.id,
        fileName,
        relativePath: relative,
        ok: true,
        errors: [],
        sourceHash: validation.sourceHash,
        definitionHash: validation.definitionHash,
        roleHashes: validation.roleHashes,
        definition: validation.definition,
        trusted: Boolean(trust),
        trustInfo: trust ?? null,
      };
      this.roleContentsByItem.set(item, validation.roleContents);
    } else {
      item = {
        id: fallbackId,
        fileName,
        relativePath: relative,
        ok: false,
        errors: validation.errors,
        sourceHash: validation.sourceHash,
        definitionHash: null,
        roleHashes: {},
        trusted: false,
        trustInfo: null,
      };
    }
    return item;
  }

  _trustKey(workspaceId: string, definitionId: string, definitionHash: string, roleHashes: RoleHashes): string {
    return digest(canonicalJson({ workspaceId, definitionId, definitionHash, roleHashes }));
  }

  _validateRunInputs(definition: WorkflowDefinitionV1, rawInputs: unknown): Record<string, string> {
    if (rawInputs !== undefined && !isPlainObject(rawInputs)) {
      fail('input/invalid', 'Run inputs must be an object', { path: '/inputs' });
    }
    const input = rawInputs ?? {};
    for (const key of Object.keys(input)) {
      if (!(key in definition.inputs)) {
        fail('input/invalid', `Unknown input: ${key}`, { path: `/inputs/${key}` });
      }
    }
    const result: Record<string, string> = {};
    for (const [key, def] of Object.entries(definition.inputs)) {
      let value = input[key];
      if (value === undefined) value = def.default;
      if (value === undefined) {
        if (def.required) fail('input/invalid', `Missing required input: ${key}`, { path: `/inputs/${key}` });
        value = '';
      }
      if (typeof value !== 'string') {
        fail('input/invalid', `Input ${key} must be a string`, { path: `/inputs/${key}` });
      }
      if (value.length > 100000) fail('input/invalid', `Input ${key} is too long`, { path: `/inputs/${key}` });
      if (def.pattern) {
        let pattern;
        try {
          pattern = new RegExp(def.pattern);
        } catch {
          fail('definition/invalid', `Invalid input pattern for ${key}`);
        }
        if (!pattern.test(value)) fail('input/invalid', `Input ${key} does not match its pattern`, { path: `/inputs/${key}` });
      }
      result[key] = value;
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Command idempotency and persistence
  // ---------------------------------------------------------------------------

  async _runCommand<T>({
    commandId,
    method,
    workspaceId,
    fn,
  }: {
    commandId: string;
    method: string;
    workspaceId?: string;
    fn: () => Promise<T>;
  }): Promise<T> {
    if (typeof commandId !== 'string' || commandId.length === 0 || commandId.length > 200) {
      fail('command/invalid', 'A non-empty commandId is required');
    }
    const result = await this.lock.run(async (): Promise<{ value: T }> => {
      const existing = this.state.commands[commandId];
      if (existing) {
        if (existing.method !== method || existing.workspaceId !== workspaceId) {
          fail('command/conflict', 'This commandId was already used for a different operation', {
            method: existing.method,
            workspaceId: existing.workspaceId,
          });
        }
        if (existing.ok) return { value: clone(existing.value) as T };
        throw new WorkflowError(existing.error.code, existing.error.message, existing.error.details);
      }
      const backup = clone(this.state);
      try {
        const value = await fn();
        this.state.commands[commandId] = {
          method,
          workspaceId,
          ok: true,
          value: clone(value),
          createdAt: nowIso(this.clock),
        };
        await this._save();
        this._afterCommandCommit();
        return { value };
      } catch (error) {
        this.state = backup;
        if (error instanceof WorkflowError) {
          this.state.commands[commandId] = {
            method,
            workspaceId,
            ok: false,
            error: error.toJSON(),
            createdAt: nowIso(this.clock),
          };
          await this._save().catch(() => {});
        }
        throw error;
      }
    });
    return result.value;
  }

  async _save(): Promise<void> {
    await this.store.save(this.state);
  }

  _afterCommandCommit(): void {
    this._rescheduleAlarms();
    this._kickActiveRuns();
    this.onChange();
  }

  _afterDriveCommit(): void {
    this._rescheduleAlarms();
    this.onChange();
  }

  _appendWorkspaceAudit(workspaceId: string, type: string, actor: string, payload: Record<string, unknown>): void {
    const list = (this.state.workspaceAudits[workspaceId] ??= []);
    const revision = (list.at(-1)?.revision ?? 0) + 1;
    appendAudit(list, {
      time: nowIso(this.clock),
      runId: `workspace:${workspaceId}`,
      revision,
      type,
      actor,
      payload,
    });
  }

  _touch(run: RunRecord, type: string, actor: string, payload: Record<string, unknown>): void {
    run.revision += 1;
    run.updatedAt = nowIso(this.clock);
    const audits = (this.state.audits[run.id] ??= []);
    appendAudit(audits, {
      time: run.updatedAt,
      runId: run.id,
      revision: run.revision,
      type,
      actor,
      payload,
    });
  }

  _requireRun(runId: string): RunRecord {
    const run = typeof runId === 'string' ? this.state.runs[runId] : undefined;
    if (!run) fail('run/not-found', `Unknown run: ${runId}`);
    return run;
  }

  _checkWorkspace(run: RunRecord, workspaceId: string | undefined): void {
    if (workspaceId !== undefined && run.workspaceId !== workspaceId) {
      fail('workspace/mismatch', 'Run does not belong to this workspace', { workspaceId: run.workspaceId });
    }
  }

  _checkRevision(run: RunRecord, expectedRevision: number): void {
    if (!Number.isInteger(expectedRevision) || expectedRevision !== run.revision) {
      fail('run/revision-conflict', 'The run changed since it was last read', {
        revision: run.revision,
        status: run.status,
      });
    }
  }

  _publicRun(run: RunRecord): RunViewRecord {
    const { workspaceRoot: _workspaceRoot, roles: _roles, ...view } = clone(run);
    return view;
  }

  _computeActions(run: RunRecord): RunActions {
    const stage = run.stages?.[run.currentStageId];
    const attempt = stage?.attemptRecords?.at(-1);
    const hasUsableSession = Boolean(
      attempt?.sessionId
        && attempt.failure?.phase !== 'create'
        && stage !== undefined
        && !['pending', 'creating'].includes(stage.status),
    );
    return {
      pause: ['running', 'waiting_user'].includes(run.status),
      resume: run.status === 'paused',
      cancel: !TERMINAL_RUN.has(run.status),
      retry: run.status === 'failed' && stage !== undefined && ['waiting_attention', 'failed'].includes(stage.status),
      approve: run.status === 'waiting_user' && stage?.status === 'waiting_gate',
      openSession: hasUsableSession,
    };
  }

  _runDetail(run: RunRecord): RunDetail {
    return {
      run: this._publicRun(run),
      audits: clone(this.state.audits[run.id] ?? []),
      actions: this._computeActions(run),
    };
  }

  // ---------------------------------------------------------------------------
  // Background driver
  // ---------------------------------------------------------------------------

  _kickActiveRuns(): void {
    for (const run of Object.values(this.state.runs)) {
      if (['queued', 'running'].includes(run.status)) this.kick(run.id);
    }
  }

  kick(runId: string): void {
    if (this.disposed) return;
    if (this.driving.has(runId)) {
      this.driveAgain.add(runId);
      return;
    }
    this.driving.add(runId);
    queueMicrotask(async () => {
      try {
        for (;;) {
          this.driveAgain.delete(runId);
          const more = await this._driveOnce(runId);
          if (this.disposed) break;
          if (!more) {
            if (this.driveAgain.has(runId)) continue;
            break;
          }
        }
      } catch (error) {
        this.logger.error?.(`workflow: driver failed for ${runId}: ${errorStack(error)}`);
        await this._recordDriveFailure(runId, error).catch(() => {});
      } finally {
        this.driving.delete(runId);
        if (this.driveAgain.has(runId) && !this.disposed) this.kick(runId);
      }
    });
  }

  async _driveOnce(runId: string): Promise<boolean> {
    const snapshot = await this.lock.run(() => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return null;
      const stage = run.stages[run.currentStageId];
      const attempt = stage?.attemptRecords?.at(-1);
      return {
        runStatus: run.status,
        stageId: stage?.id,
        stageStatus: stage?.status,
        attemptId: attempt?.attemptId,
      };
    });
    if (!snapshot || !snapshot.stageId) return false;
    switch (snapshot.stageStatus) {
      case 'pending':
        return this._beginAttempt(runId, snapshot.stageId);
      case 'creating':
        return this._createStageSession(runId, snapshot.stageId, snapshot.attemptId);
      case 'dispatching':
        return this._dispatchAttempt(runId, snapshot.stageId, snapshot.attemptId);
      case 'running':
        return this._reconcileRunning(runId, snapshot.stageId, snapshot.attemptId);
      case 'waiting_gate':
        return this._advanceGates(runId);
      case 'retry_wait':
        return this._beginRetryIfDue(runId, snapshot.stageId);
      default:
        return false;
    }
  }

  async _recordDriveFailure(runId: string, error: unknown): Promise<void> {
    await this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return;
      const stage = run.stages[run.currentStageId];
      const attempt = stage?.attemptRecords?.at(-1);
      if (!stage || !attempt) return;
      const message = truncate(errorMessage(error), 1000);
      attempt.status = 'failed';
      attempt.failure = { phase: stage.status, code: errorCode(error) ?? 'engine/error', message, at: nowIso(this.clock) };
      attempt.finishedAt = nowIso(this.clock);
      stage.status = 'waiting_attention';
      stage.failure = attempt.failure;
      run.status = run.status === 'paused' ? 'paused' : 'failed';
      run.failure = { stageId: stage.id, attempt: attempt.attempt, code: 'engine/error', message };
      this._touch(run, 'engine/error', 'host', { stageId: stage.id, attempt: attempt.attempt, message: safeAuditSummary(message) });
      await this._save();
      this._afterDriveCommit();
    });
  }

  async _beginAttempt(runId: string, stageId: string): Promise<boolean> {
    const progress = await this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      if (!stage || stage.status !== 'pending' || run.currentStageId !== stageId) return false;
      this._prepareNextAttemptLocked(run, stage, null, 'host');
      await this._save();
      this._afterDriveCommit();
      return true;
    });
    return progress;
  }

  async _beginRetryIfDue(runId: string, stageId: string): Promise<boolean> {
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      if (!stage || stage.status !== 'retry_wait' || run.currentStageId !== stageId) return false;
      if (run.retryAt && Date.parse(run.retryAt) > this.clock.now()) {
        this._rescheduleAlarms();
        return false;
      }
      const fallbackRetry: RetryContext = {
        reason: 'retry',
        feedback: 'The previous attempt failed. Continue from the current workspace state and satisfy every gate.',
        failedAttempt: stage.attempts,
        at: nowIso(this.clock),
      };
      this._prepareNextAttemptLocked(run, stage, stage.pendingRetry ?? fallbackRetry, 'host');
      await this._save();
      this._afterDriveCommit();
      return true;
    });
  }

  _prepareNextAttemptLocked(
    run: RunRecord,
    stage: StageRunRecord,
    retryContext: RetryContext | null,
    actor: string,
  ): void {
    const stageDef = run.definition.stages.find((item) => item.id === stage.id);
    if (!stageDef) fail('definition/invalid', `Stage definition missing: ${stage.id}`);
    const previousAttempt = stage.attemptRecords.at(-1);
    const fresh = stage.attempts === 0 || stage.sessionIds.length === 0 || stageDef.freshSessionOnRetry === true;
    const previousSessionId = stage.sessionIds.at(-1);
    const sessionId = fresh ? newId('ses_wf') : (previousSessionId ?? newId('ses_wf'));
    if (fresh) stage.sessionIds.push(sessionId);
    // A failed create did not leave a usable session. Reusing its preallocated
    // id must first reconcile existence (or create it) again before dispatch.
    const needsCreate = fresh || previousAttempt?.failure?.phase === 'create';
    const attemptNo = stage.attempts + 1;
    const time = nowIso(this.clock);
    const attempt: AttemptRecord = {
      attemptId: newId('att'),
      attempt: attemptNo,
      stageId: stage.id,
      sessionId,
      requestId: newId('req'),
      status: needsCreate ? 'creating' : 'dispatching',
      baselineSeq: null,
      promptDigest: null,
      acceptedAt: null,
      endSeq: null,
      turn: null,
      createdAt: time,
      updatedAt: time,
      gateResults: [],
      ...(retryContext ? { retryContext } : {}),
    };
    stage.attempts = attemptNo;
    stage.attemptRecords.push(attempt);
    stage.status = attempt.status;
    stage.failure = null;
    stage.pendingRetry = null;
    run.status = 'running';
    run.currentStageId = stage.id;
    run.retryAt = null;
    run.pausedFrom = null;
    run.failure = null;
    this._touch(run, attemptNo === 1 ? 'stage/started' : 'attempt/started', actor, {
      stageId: stage.id,
      attempt: attemptNo,
      attemptId: attempt.attemptId,
      sessionId,
      requestId: attempt.requestId,
      freshSession: fresh,
      reason: retryContext?.reason ?? null,
    });
  }

  _stageDef(run: RunRecord, stageId: string): StageDef {
    const definition = run.definition.stages.find((item) => item.id === stageId);
    if (!definition) fail('definition/invalid', `Stage definition missing: ${stageId}`);
    return definition;
  }

  _currentAttempt(run: RunRecord, stage: StageRunRecord, attemptId: string | undefined): AttemptRecord | null {
    const attempt = stage.attemptRecords.at(-1);
    if (!attempt || attempt.attemptId !== attemptId) return null;
    return attempt;
  }

  _buildPrompt(run: RunRecord, stage: StageRunRecord, attempt: AttemptRecord): { text: string; marker: string } {
    const stageDef = this._stageDef(run, stage.id);
    const values = attemptVars(run, attempt);
    const renderedTask = renderTemplate(stageDef.prompt, values);
    const marker = promptMarker(run.id, stage.id, attempt);
    const resultRelative = canonicalResultPath(run.id, stage.id, attempt.attempt);
    const upstream = run.definition.stages;
    const stageIndex = upstream.findIndex((item) => item.id === stage.id);
    const previousDef = stageIndex > 0 ? upstream[stageIndex - 1] : null;
    const previous = previousDef ? run.stages[previousDef.id] : null;
    const previousAttempt = previous?.attemptRecords.at(-1);
    const resultGate = previousAttempt?.gateResults.find((result) => result.type === 'artifact' && result.evidence?.stageResult);
    const upstreamResult = resultGate?.evidence?.stageResult;
    const role = stageDef.role ? run.roles[stageDef.role] ?? null : null;
    const gateLines = stageDef.gates.map((gate, index) => {
      if (gate.type === 'artifact') {
        return `${index + 1}. artifact ${renderTemplate(gate.path, values)}${gate.jsonSchema ? ' (must satisfy the declared JSON Schema)' : ''}`;
      }
      if (gate.type === 'command') {
        return `${index + 1}. command \`${gate.command}\` in ${gate.cwd} (timeout ${gate.timeoutMs} ms)`;
      }
      return `${index + 1}. manual approval: ${gate.label}`;
    });
    const lines: string[] = [];
    lines.push(marker);
    lines.push('You are executing one stage of a deterministic DSH workflow.');
    lines.push(`Workflow: ${run.definitionName} (run ${run.id}, stage ${stage.id}, attempt ${attempt.attempt})`);
    lines.push('Complete the task below, then stop. Do not decide, announce, or start the next workflow stage; the Host will verify gates and create downstream sessions.');
    lines.push('');
    if (role) {
      lines.push('## Role');
      lines.push(role.content.trim());
      lines.push('');
    }
    lines.push('## Task');
    lines.push(renderedTask.trim());
    lines.push('');
    lines.push('## Run inputs');
    if (Object.keys(run.inputs).length === 0) {
      lines.push('(none)');
    } else {
      for (const [key, value] of Object.entries(run.inputs)) {
        lines.push(`- ${key}:`);
        lines.push(value);
      }
    }
    lines.push('');
    lines.push('## Upstream handoff');
    if (!previous) {
      lines.push('This is the first stage. There is no upstream result.');
    } else if (upstreamResult) {
      lines.push(`Stage ${previous.id} completed. Host-captured result.json snapshot:`);
      lines.push('```json');
      lines.push(JSON.stringify(upstreamResult, null, 2));
      lines.push('```');
      if (resultGate?.evidence?.sha256) lines.push(`Result SHA-256: ${resultGate.evidence.sha256}`);
    } else {
      lines.push(`Upstream stage ${previous.id} completed. No Stage Result snapshot was captured; inspect its declared artifacts in the shared workspace if needed.`);
    }
    lines.push('');
    lines.push('## Workspace and write boundary');
    lines.push(`Workspace root: ${run.workspaceRoot}`);
    lines.push(`Stage working directory: ${stageDef.cwd}`);
    if (stageDef.writeScope === undefined) {
      lines.push('Write scope: not declared by this workflow. Follow the project rules and stay within the task.');
    } else if (stageDef.writeScope.length === 0) {
      lines.push('Write scope: [] — you are expected not to modify files in the workspace.');
    } else {
      lines.push(`Expected write scope (advisory, not a sandbox): ${stageDef.writeScope.join(', ')}`);
    }
    lines.push('This workflow shares the workspace with other sessions. Do not discard unrelated changes. The Host does not enforce write scope.');
    lines.push('');
    lines.push('## Required completion contract');
    lines.push(`Write a UTF-8 JSON Stage Result (schemaVersion 1) to ${resultRelative}.`);
    lines.push('Required fields: schemaVersion, status (success|partial|blocked), summary, artifacts (workspace-relative POSIX paths), openIssues. Optional: commits (7-64 lowercase hex), requestedReview. Do not add unknown fields.');
    lines.push('The Stage Result is a handoff declaration, not proof of success. Host gates decide success.');
    if (stageDef.role) lines.push(`Referenced role snapshot hash: ${run.roleHashes[stageDef.role] ?? 'unknown'}`);
    lines.push('');
    lines.push('## Host-verified gates after your turn');
    for (const line of gateLines) lines.push(line);
    if (attempt.retryContext) {
      lines.push('');
      lines.push('## Retry context');
      lines.push(`Reason: ${attempt.retryContext.reason}`);
      if (attempt.retryContext.previousFailure) {
        lines.push(`Previous failure: ${JSON.stringify(attempt.retryContext.previousFailure)}`);
      }
      if (attempt.retryContext.feedback) lines.push(attempt.retryContext.feedback);
      lines.push('Address the failure evidence above and re-run the required checks. Do not claim that a gate passed without satisfying it.');
    }
    return { text: `${lines.join('\n')}\n`, marker };
  }

  async _createStageSession(runId: string, stageId: string, attemptId: string | undefined): Promise<boolean> {
    const snapshot = await this.lock.run(() => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return null;
      const stage = run.stages[stageId];
      const attempt = stage ? this._currentAttempt(run, stage, attemptId) : null;
      if (!stage || !attempt || stage.status !== 'creating' || run.currentStageId !== stageId) return null;
      const stageDef = this._stageDef(run, stage.id);
      return {
        workspaceId: run.workspaceId,
        workspaceRoot: run.workspaceRoot,
        stageId,
        stageCwd: stageDef.cwd,
        sessionId: attempt.sessionId,
        agentPreset: stageDef.agentPreset,
        model: stageDef.model,
        attempt: clone(attempt),
      };
    });
    if (!snapshot) return false;
    let existed = false;
    let failure: unknown = null;
    let ready = false;
    const stageCwd = snapshot.stageCwd === '.' ? null : path.resolve(snapshot.workspaceRoot, ...snapshot.stageCwd.split('/'));
    try {
      existed = await this.adapter.hasSession(snapshot.sessionId);
      if (!existed) {
        await this.adapter.create({
          sessionId: snapshot.sessionId,
          workspaceId: snapshot.workspaceId,
          cwd: stageCwd ?? undefined,
          agentPreset: snapshot.agentPreset,
          model: snapshot.model,
        });
        ready = true;
      } else {
        await this.adapter.ensureModel?.(snapshot.sessionId, snapshot.model);
        ready = true;
      }
      if (ready) await this.adapter.ensureCwd?.(snapshot.sessionId, stageCwd);
    } catch (error) {
      failure = error;
      let nowExists = false;
      try {
        nowExists = await this.adapter.hasSession(snapshot.sessionId);
      } catch {
        nowExists = false;
      }
      if (nowExists) {
        try {
          await this.adapter.ensureModel?.(snapshot.sessionId, snapshot.model);
          await this.adapter.ensureCwd?.(snapshot.sessionId, stageCwd);
          ready = true;
          existed = true;
          failure = null;
        } catch (modelError) {
          failure = modelError;
        }
      }
    }
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run) return false;
      const stage = run.stages[stageId];
      const attempt = stage && this._currentAttempt(run, stage, attemptId);
      if (!attempt || stage.status !== 'creating' || run.currentStageId !== stageId) return false;
      if (TERMINAL_RUN.has(run.status)) return false;
      if (!ready) {
        const time = nowIso(this.clock);
        const message = failure instanceof Error ? failure.message : String(failure ?? 'Session creation failed');
        attempt.status = 'failed';
        attempt.failedAt = time;
        attempt.finishedAt = time;
        attempt.failure = {
          phase: 'create',
          code: errorCode(failure) ?? 'session/create-failed',
          message: truncate(message, 2000),
          at: time,
        };
        stage.status = 'failed';
        stage.failure = attempt.failure;
        run.status = 'failed';
        run.failure = { stageId, attempt: attempt.attempt, code: 'session/create-failed', message: attempt.failure.message };
        this._touch(run, 'session/create-failed', 'host', {
          stageId,
          attempt: attempt.attempt,
          sessionId: snapshot.sessionId,
          message: safeAuditSummary(message),
        });
        await this._save();
        this._afterDriveCommit();
        return false;
      }
      attempt.status = 'dispatching';
      stage.status = 'dispatching';
      if (run.status === 'queued') run.status = 'running';
      this._touch(run, existed ? 'session/confirmed' : 'session/created', 'host', {
        stageId,
        attempt: attempt.attempt,
        sessionId: attempt.sessionId,
      });
      await this._save();
      this._afterDriveCommit();
      return true;
    });
  }

  async _dispatchAttempt(runId: string, stageId: string, attemptId: string | undefined): Promise<boolean> {
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      const attempt = stage ? this._currentAttempt(run, stage, attemptId) : null;
      if (!stage || !attempt || stage.status !== 'dispatching' || run.currentStageId !== stageId) return false;
      const prompt = this._buildPrompt(run, stage, attempt);
      const promptDigest = digest(prompt.text);
      let events: SessionEvent[];
      try {
        events = await this.adapter.readEvents(attempt.sessionId);
      } catch (error) {
        await this._failInDispatchLocked(run, stage, attempt, error, true);
        await this._save();
        this._afterDriveCommit();
        return false;
      }
      if (attempt.baselineSeq === null) {
        attempt.baselineSeq = events.reduce((max, event) => Math.max(max, event.seq ?? -1), -1);
        attempt.promptDigest = promptDigest;
        attempt.promptMarker = prompt.marker;
        attempt.updatedAt = nowIso(this.clock);
        this._touch(run, 'dispatch/prepared', 'host', {
          stageId,
          attempt: attempt.attempt,
          requestId: attempt.requestId,
          baselineSeq: attempt.baselineSeq,
          promptDigest,
        });
        await this._save();
      } else {
        events = await this.adapter.readEvents(attempt.sessionId).catch(() => events);
      }
      const already = findAttemptPrompt(events, attempt.baselineSeq ?? -1, prompt.marker);
      if (already) {
        const time = nowIso(this.clock);
        attempt.acceptedAt = attempt.acceptedAt ?? time;
        attempt.status = 'running';
        stage.status = 'running';
        run.status = run.status === 'paused' ? 'paused' : 'running';
        this._touch(run, 'prompt/reconciled', 'host', {
          stageId,
          attempt: attempt.attempt,
          requestId: attempt.requestId,
          userMessageSeq: already.seq,
        });
        await this._save();
        this._afterDriveCommit();
        return true;
      }
      if (run.status === 'cancelled') return false;
      let promptError: unknown = null;
      try {
        await this.adapter.prompt({ sessionId: attempt.sessionId, requestId: attempt.requestId, text: prompt.text });
      } catch (error) {
        promptError = error;
      }
      if (!promptError) {
        const time = nowIso(this.clock);
        attempt.acceptedAt = time;
        attempt.status = 'running';
        attempt.updatedAt = time;
        stage.status = 'running';
        run.status = 'running';
        this._touch(run, 'prompt/accepted', 'host', {
          stageId,
          attempt: attempt.attempt,
          requestId: attempt.requestId,
          sessionId: attempt.sessionId,
          promptDigest,
        });
        await this._save();
        this._afterDriveCommit();
        return true;
      }
      let after: SessionEvent[] = [];
      let readable = true;
      try {
        after = await this.adapter.readEvents(attempt.sessionId);
      } catch {
        readable = false;
      }
      if (readable) {
        const found = findAttemptPrompt(after, attempt.baselineSeq ?? -1, prompt.marker);
        if (found) {
          attempt.acceptedAt = nowIso(this.clock);
          attempt.status = 'running';
          stage.status = 'running';
          run.status = 'running';
          this._touch(run, 'prompt/reconciled', 'host', {
            stageId,
            attempt: attempt.attempt,
            requestId: attempt.requestId,
            userMessageSeq: found.seq,
            afterError: safeAuditSummary(errorMessage(promptError)),
          });
          await this._save();
          this._afterDriveCommit();
          return true;
        }
      }
      await this._failInDispatchLocked(run, stage, attempt, promptError, !readable);
      await this._save();
      this._afterDriveCommit();
      return false;
    });
  }

  async _failInDispatchLocked(
    run: RunRecord,
    stage: StageRunRecord,
    attempt: AttemptRecord,
    error: unknown,
    unknown: boolean,
  ): Promise<void> {
    const time = nowIso(this.clock);
    const message = truncate(errorMessage(error), 2000);
    attempt.status = 'failed';
    attempt.failedAt = time;
    attempt.finishedAt = time;
    attempt.failure = {
      phase: 'dispatch',
      code: errorCode(error) ?? (unknown ? 'session/unknown' : 'session/prompt-failed'),
      message,
      at: time,
    };
    stage.status = unknown ? 'waiting_attention' : 'failed';
    stage.failure = attempt.failure;
    run.status = 'failed';
    run.failure = { stageId: stage.id, attempt: attempt.attempt, code: attempt.failure.code, message };
    this._touch(run, unknown ? 'dispatch/unknown' : 'dispatch/failed', 'host', {
      stageId: stage.id,
      attempt: attempt.attempt,
      requestId: attempt.requestId,
      code: attempt.failure.code,
      message: safeAuditSummary(message),
    });
    this._rescheduleAlarms();
  }

  async _reconcileRunning(runId: string, stageId: string, attemptId: string | undefined): Promise<boolean> {
    return this.lock.run(async () => {
      const run = this.state.runs[runId];
      if (!run || !['queued', 'running', 'paused'].includes(run.status)) return false;
      const stage = run.stages[stageId];
      const attempt = stage ? this._currentAttempt(run, stage, attemptId) : null;
      if (!stage || !attempt || stage.status !== 'running' || run.currentStageId !== stageId) return false;
      const marker = attempt.promptMarker ?? promptMarker(run.id, stage.id, attempt);
      let events: SessionEvent[];
      let sessionState: SessionStateLike;
      try {
        [events, sessionState] = await Promise.all([
          this.adapter.readEvents(attempt.sessionId),
          this.adapter.getState(attempt.sessionId),
        ]);
      } catch (error) {
        const time = nowIso(this.clock);
        const message = truncate(errorMessage(error), 2000);
        attempt.status = 'failed';
        attempt.finishedAt = time;
        attempt.failure = { phase: 'reconcile', code: errorCode(error) ?? 'session/unavailable', message, at: time };
        stage.status = 'waiting_attention';
        stage.failure = attempt.failure;
        run.failure = { stageId, attempt: attempt.attempt, code: attempt.failure.code, message };
        if (run.status !== 'paused') run.status = 'failed';
        this._touch(run, 'session/unavailable', 'host', {
          stageId,
          attempt: attempt.attempt,
          sessionId: attempt.sessionId,
          message: safeAuditSummary(message),
        });
        await this._save();
        this._afterDriveCommit();
        return false;
      }
      const analysis = analyzeAttemptEvents(events, attempt.baselineSeq ?? -1, marker);
      if (!analysis.taskEvent) {
        // Prompt acceptance may not be durable yet. The watchdog will reconcile again.
        return false;
      }
      if (analysis.turnEnd) {
        const kind = analysis.reason?.kind;
        attempt.endSeq = analysis.turnEnd.seq;
        attempt.turn = analysis.turnStart?.data?.turn ?? analysis.turnEnd.data?.turn ?? null;
        attempt.updatedAt = nowIso(this.clock);
        if (kind !== 'completed') {
          const time = nowIso(this.clock);
          const message = `Turn ended with reason ${kind ?? 'unknown'}`;
          attempt.status = 'failed';
          attempt.finishedAt = time;
          attempt.failure = { phase: 'turn', code: `turn/${kind ?? 'unknown'}`, message, reason: analysis.reason, at: time };
          stage.status = 'waiting_attention';
          stage.failure = attempt.failure;
          run.failure = { stageId, attempt: attempt.attempt, code: attempt.failure.code, message };
          if (run.status !== 'paused') run.status = 'failed';
          this._touch(run, 'turn/abnormal', 'host', {
            stageId,
            attempt: attempt.attempt,
            turn: attempt.turn,
            endSeq: attempt.endSeq,
            reason: analysis.reason ?? null,
          });
          await this._save();
          this._afterDriveCommit();
          return false;
        }
        if (!isSessionStableIdle(sessionState)) {
          return false;
        }
        attempt.status = 'waiting_gate';
        stage.status = 'waiting_gate';
        this._touch(run, 'turn/completed', 'host', {
          stageId,
          attempt: attempt.attempt,
          turn: attempt.turn,
          endSeq: attempt.endSeq,
        });
        await this._save();
        this._afterDriveCommit();
        return true;
      }
      if (run.status !== 'paused' && attempt.acceptedAt) {
        const stageDef = this._stageDef(run, stage.id);
        const deadline = Date.parse(attempt.acceptedAt) + stageDef.timeoutMs;
        if (this.clock.now() >= deadline) {
          try {
            await this.adapter.cancel(attempt.sessionId);
          } catch (error) {
            this.logger.warn?.(`workflow: timeout cancel failed for ${attempt.sessionId}: ${errorMessage(error)}`);
          }
          const time = nowIso(this.clock);
          const message = `Stage exceeded its ${stageDef.timeoutMs} ms timeout`;
          attempt.status = 'failed';
          attempt.finishedAt = time;
          attempt.failure = { phase: 'timeout', code: 'stage/timeout', message, at: time };
          stage.status = 'waiting_attention';
          stage.failure = attempt.failure;
          run.status = 'failed';
          run.failure = { stageId, attempt: attempt.attempt, code: 'stage/timeout', message };
          this._touch(run, 'stage/timed-out', 'host', {
            stageId,
            attempt: attempt.attempt,
            timeoutMs: stageDef.timeoutMs,
          });
          await this._save();
          this._afterDriveCommit();
          return false;
        }
      }
      return false;
    });
  }

  async _advanceGates(runId: string): Promise<boolean> {
    for (;;) {
      const action = await this.lock.run(async (): Promise<GateLoopAction> => {
        const run = this.state.runs[runId];
        if (!run || run.status !== 'running') return { kind: 'stop' };
        const stage = run.stages[run.currentStageId];
        if (!stage) return { kind: 'stop' };
        const stageDef = this._stageDef(run, stage.id);
        const attempt = stage.attemptRecords.at(-1);
        if (!attempt || stage.status !== 'waiting_gate' || attempt.status !== 'waiting_gate') return { kind: 'stop' };
        const now = nowIso(this.clock);
        const gates = stageDef.gates;
        // Automatic gates always finish before a manual approval is requested.
        const automatic = gates
          .map((gate, gateIndex) => ({ gate, gateIndex }))
          .filter(({ gate }) => gate.type !== 'manual');
        for (const { gate, gateIndex } of automatic) {
          let result = attempt.gateResults.find((item) => item.gateIndex === gateIndex);
          if (result?.ok === true && result.status === 'passed') continue;
          if (result?.status === 'failed' || result?.ok === false) {
            return { kind: 'stop' };
          }
          if (result?.status === 'pending') {
            result.status = 'stale';
            result.staleAt = now;
            this._touch(run, 'gate/stale', 'host', {
              stageId: stage.id,
              attempt: attempt.attempt,
              gateIndex,
              gateEvaluationId: result.gateEvaluationId,
              reason: 'retry-after-stale',
            });
          }
          const generation = (result?.generation ?? 0) + 1;
          const gateEvaluationId = `${run.id}:${stage.id}:${attempt.attempt}:${gateIndex}:${generation}`;
          const next: GateResult = {
            gateIndex,
            type: gate.type,
            gateEvaluationId,
            generation,
            status: 'pending',
            ok: null,
            startedAt: now,
          };
          if (result) Object.assign(result, next);
          else attempt.gateResults.push(next);
          attempt.gateResults.sort((left, right) => left.gateIndex - right.gateIndex);
          this._touch(run, 'gate/intent', 'host', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex,
            type: gate.type,
            gateEvaluationId,
          });
          await this._save();
          this.onChange();
          return {
            kind: 'evaluate',
            evaluate: {
              runId: run.id,
              stageId: stage.id,
              stageCwd: stageDef.cwd,
              attemptId: attempt.attemptId,
              attemptNo: attempt.attempt,
              gate,
              gateIndex,
              gateEvaluationId,
              workspaceRoot: run.workspaceRoot,
              vars: attemptVars(run, attempt),
            },
          };
        }
        const manualIndex = gates.findIndex((gate) => gate.type === 'manual');
        if (manualIndex >= 0) {
          const manualGate = gates[manualIndex];
          if (!manualGate || manualGate.type !== 'manual') return { kind: 'stop' };
          let result = attempt.gateResults.find((item) => item.gateIndex === manualIndex);
          if (result?.status === 'passed') {
            // Continue to finalize the stage below.
          } else if (result?.status === 'failed') {
            return { kind: 'stop' };
          } else {
            if (!result || result.status === 'stale') {
              const generation = (result?.generation ?? 0) + 1;
              const gateEvaluationId = `${run.id}:${stage.id}:${attempt.attempt}:${manualIndex}:${generation}`;
              if (result) {
                Object.assign(result, { generation, gateEvaluationId, status: 'pending', ok: null, startedAt: now });
              } else {
                attempt.gateResults.push({
                  gateIndex: manualIndex,
                  type: 'manual',
                  gateEvaluationId,
                  generation,
                  status: 'pending',
                  ok: null,
                  startedAt: now,
                });
                attempt.gateResults.sort((left, right) => left.gateIndex - right.gateIndex);
              }
              result = attempt.gateResults.find((item) => item.gateIndex === manualIndex);
            }
            if (!result) return { kind: 'stop' };
            if ((run.status as RunStatus) !== 'waiting_user') {
              run.status = 'waiting_user';
              this._touch(run, 'gate/waiting-manual', 'host', {
                stageId: stage.id,
                attempt: attempt.attempt,
                gateIndex: manualIndex,
                gateEvaluationId: result.gateEvaluationId,
                label: manualGate.label,
              });
              await this._save();
              this._afterDriveCommit();
            }
            return { kind: 'stop' };
          }
        }
        const artifacts = new Set<string>();
        for (const result of attempt.gateResults) {
          if (result.ok && result.type === 'artifact' && result.evidence?.path) artifacts.add(result.evidence.path);
          for (const artifact of result.evidence?.stageResult?.artifacts ?? []) artifacts.add(artifact);
        }
        stage.artifacts = [...artifacts];
        attempt.status = 'succeeded';
        attempt.updatedAt = now;
        attempt.finishedAt = now;
        stage.status = 'succeeded';
        stage.failure = null;
        this._touch(run, 'stage/succeeded', 'host', {
          stageId: stage.id,
          attempt: attempt.attempt,
          artifacts: stage.artifacts,
        });
        if (!stageDef.onSuccess) {
          run.status = 'succeeded';
          run.failure = null;
          run.retryAt = null;
          this._touch(run, 'run/succeeded', 'host', { stageId: stage.id });
          await this._save();
          this._afterDriveCommit();
          return { kind: 'stop' };
        }
        run.currentStageId = stageDef.onSuccess;
        run.status = 'running';
        this._touch(run, 'stage/ready', 'host', { fromStageId: stage.id, toStageId: stageDef.onSuccess });
        await this._save();
        this._afterDriveCommit();
        return { kind: 'again' };
      });
      if (action.kind === 'stop') return false;
      if (action.kind === 'again') return true;
      const context = action.evaluate;
      let outcome: GateOutcome;
      if (context.gate.type === 'artifact') {
        let gatePath = context.gate.path;
        try {
          gatePath = renderTemplate(context.gate.path, context.vars);
          normalizeRelativePath(gatePath, { allowDot: false });
          const canonical = gatePath === canonicalResultPath(context.runId, context.stageId, context.attemptNo);
          outcome = await this.gateRunner.evaluateArtifact({
            workspaceRoot: context.workspaceRoot,
            gatePath,
            jsonSchema: context.gate.jsonSchema,
            canonicalResult: canonical,
          });
        } catch (error) {
          outcome = {
            ok: false,
            evidence: {
              path: gatePath,
              error: {
                code: errorCode(error) ?? 'path/outside-workspace',
                message: errorMessage(error),
              },
            },
          };
        }
      } else if (context.gate.type === 'command') {
        const relativeCwd = context.gate.cwd ?? context.stageCwd;
        try {
          const cwdInfo = await isDirectoryInside(context.workspaceRoot, relativeCwd);
          if (!cwdInfo.isDirectory) {
            outcome = {
              ok: false,
              evidence: {
                command: context.gate.command,
                cwd: relativeCwd,
                error: { code: 'command/cwd-missing', message: `Gate cwd is not an existing directory: ${relativeCwd}` },
              },
            };
          } else {
            outcome = await this.gateRunner.runCommand({
              command: context.gate.command,
              cwd: cwdInfo.path,
              relativeCwd,
              timeoutMs: context.gate.timeoutMs,
            });
          }
        } catch (error) {
          outcome = {
            ok: false,
            evidence: {
              command: context.gate.command,
              cwd: relativeCwd,
              error: {
                code: errorCode(error) ?? 'command/cwd-invalid',
                message: errorMessage(error),
              },
            },
          };
        }
      } else {
        outcome = { ok: false, evidence: { error: { code: 'gate/unknown', message: 'Unknown gate type' } } };
      }
      await this.lock.run(async () => {
        const run = this.state.runs[runId];
        if (!run || TERMINAL_RUN.has(run.status)) return;
        const stage = run.stages[context.stageId];
        if (!stage || run.currentStageId !== context.stageId) return;
        const attempt = this._currentAttempt(run, stage, context.attemptId);
        if (!attempt) return;
        const result = attempt.gateResults.find((item) => item.gateEvaluationId === context.gateEvaluationId);
        if (!result || result.status !== 'pending') return;
        const time = nowIso(this.clock);
        result.status = outcome.ok ? 'passed' : 'failed';
        result.ok = outcome.ok;
        result.finishedAt = time;
        result.evidence = outcome.evidence;
        if (outcome.ok) {
          this._touch(run, 'gate/passed', 'host', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex: context.gateIndex,
            type: context.gate.type,
            gateEvaluationId: context.gateEvaluationId,
            evidence: gateEvidenceSummary(outcome.evidence),
          });
        } else {
          this._touch(run, 'gate/failed', 'host', {
            stageId: stage.id,
            attempt: attempt.attempt,
            gateIndex: context.gateIndex,
            type: context.gate.type,
            gateEvaluationId: context.gateEvaluationId,
            evidence: gateEvidenceSummary(outcome.evidence),
          });
          this._scheduleRetryOrFailLocked(run, stage, attempt, {
            reason: 'gate-failed',
            message: `Gate ${context.gateIndex + 1} (${context.gate.type}) failed`,
            feedback: `Gate ${context.gateIndex + 1} (${context.gate.type}) failed. Inspect the gate evidence, fix the cause, and produce updated artifacts.`,
          });
        }
        await this._save();
        this._afterDriveCommit();
      });
      if (!outcome.ok) return false;
    }
  }

  _scheduleRetryOrFailLocked(
    run: RunRecord,
    stage: StageRunRecord,
    attempt: AttemptRecord,
    { reason, message, feedback }: { reason: string; message: string; feedback: string },
  ): void {
    const stageDef = this._stageDef(run, stage.id);
    const time = nowIso(this.clock);
    attempt.status = 'failed';
    attempt.finishedAt = time;
    attempt.failure = { code: reason, message, at: time };
    stage.failure = attempt.failure;
    if (stage.attempts < stageDef.maxAttempts) {
      const retryAt = new Date(this.clock.now() + stageDef.backoffMs).toISOString();
      stage.status = 'retry_wait';
      stage.pendingRetry = {
        reason,
        feedback,
        failedAttempt: attempt.attempt,
        previousFailure: attempt.failure,
        at: time,
      };
      run.retryAt = retryAt;
      if (run.status !== 'paused') run.status = 'running';
      run.failure = null;
      this._touch(run, 'stage/retry-scheduled', 'host', {
        stageId: stage.id,
        attempt: attempt.attempt,
        reason,
        retryAt,
        maxAttempts: stageDef.maxAttempts,
        backoffMs: stageDef.backoffMs,
        feedback: safeAuditSummary(feedback, 1200),
      });
    } else {
      stage.status = 'failed';
      stage.pendingRetry = null;
      run.retryAt = null;
      if (run.status !== 'paused') run.status = 'failed';
      run.failure = { stageId: stage.id, attempt: attempt.attempt, code: reason, message };
      this._touch(run, 'stage/failed', 'host', {
        stageId: stage.id,
        attempt: attempt.attempt,
        reason,
        maxAttempts: stageDef.maxAttempts,
        feedback: safeAuditSummary(feedback, 1200),
      });
      if (run.status !== 'paused') {
        this._touch(run, 'run/failed', 'host', { stageId: stage.id, reason });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Alarms and cancellation
  // ---------------------------------------------------------------------------

  _rescheduleAlarms(): void {
    if (this.disposed) return;
    const wanted = new Map<string, number>();
    for (const run of Object.values(this.state.runs)) {
      if (!['queued', 'running'].includes(run.status)) continue;
      const stage = run.stages[run.currentStageId];
      if (!stage) continue;
      if (stage.status === 'retry_wait' && run.retryAt) {
        wanted.set(run.id, Math.max(0, Date.parse(run.retryAt) - this.clock.now()));
      } else if (stage.status === 'running') {
        const attempt = stage.attemptRecords.at(-1);
        if (attempt?.acceptedAt) {
          const stageDef = this._stageDef(run, stage.id);
          const timeoutAt = Date.parse(attempt.acceptedAt) + stageDef.timeoutMs;
          wanted.set(run.id, Math.min(1000, Math.max(0, timeoutAt - this.clock.now())));
        }
      }
    }
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer);
    this.timers.clear();
    for (const [runId, delay] of wanted) {
      const timer = this.clock.setTimeout(() => {
        this.timers.delete(runId);
        this.kick(runId);
      }, delay);
      this.timers.set(runId, timer);
    }
  }

  async _cancelRunSessionBestEffort(run: RunRecord | undefined): Promise<void> {
    if (!run) return;
    const stage = run.stages[run.currentStageId];
    const attempt = stage?.attemptRecords.at(-1);
    if (!stage || !attempt?.sessionId) return;
    if (!['cancelled', 'waiting_attention', 'running', 'creating', 'dispatching', 'waiting_gate'].includes(stage.status)
      && stage.status !== 'failed') {
      return;
    }
    try {
      const state = await this.adapter.getState(attempt.sessionId);
      if (state && (state.active || state.running)) {
        await this.adapter.cancel(attempt.sessionId);
      }
    } catch (error) {
      this.logger.warn?.(`workflow: best-effort cancel failed for ${attempt.sessionId}: ${errorMessage(error)}`);
    }
  }
}

export { DshSessionAdapter, GateRunner };
