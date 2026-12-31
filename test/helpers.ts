import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { WorkflowEngine } from '../src/engine.js';
import { GateRunner } from '../src/gate-runner.js';
import { MemoryStore } from '../src/store.js';
import type {
  Clock,
  CreateSessionRequest,
  GateExecutor,
  ModelOverride,
  PromptSessionRequest,
  SessionAdapter,
  SessionEvent,
  SessionStateLike,
  StageDef,
  StoreState,
  WorkflowDefinitionV1,
} from '../src/types.js';
import { errorMessage } from '../src/util.js';

export function cmd(): string {
  return `cmd_${randomUUID()}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeout = 3000, interval = 10, label = 'condition' }: { timeout?: number; interval?: number; label?: string } = {},
): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeout) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${errorMessage(lastError)}` : ''}`);
}

export async function flush(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

export class FakeClock implements Clock {
  time: number;
  nextId: number;
  timers: Map<number, FakeTimer>;

  constructor(start = Date.UTC(2026, 0, 1, 0, 0, 0)) {
    this.time = start;
    this.nextId = 1;
    this.timers = new Map();
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, delay: number): number {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.time + Math.max(0, delay), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      const next = [...this.timers.values()]
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!next) break;
      this.timers.delete(next.id);
      this.time = next.at;
      next.fn();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

export interface FakeSessionState {
  cursor: number;
  active: boolean;
  running: boolean;
  queue: unknown[];
  pendingInput: string[];
}

export interface FakeSessionRecord {
  id: string;
  nextSeq: number;
  events: SessionEvent[];
  state: FakeSessionState;
  turn: number;
}

export interface FakeSessionHooks {
  beforeCreate?: (options: CreateSessionRequest) => unknown;
  afterCreate?: (options: CreateSessionRequest) => unknown;
  beforePrompt?: (request: PromptSessionRequest) => unknown;
  afterPrompt?: (request: PromptSessionRequest) => unknown;
}

export interface CompleteTurnOptions {
  reason?: { kind?: string; [key: string]: unknown };
  idle?: boolean;
  turnNumber?: number;
}

export class FakeSessions implements SessionAdapter {
  clock: FakeClock;
  sessions: Map<string, FakeSessionRecord>;
  createCalls: number;
  promptCalls: number;
  cancelCalls: string[];
  createRecords: CreateSessionRequest[];
  promptRecords: PromptSessionRequest[];
  hooks: FakeSessionHooks;
  supportsModelOverride: boolean;
  onEvent: ((sessionId: string, event: SessionEvent) => void) | null;

  constructor(clock: FakeClock) {
    this.clock = clock;
    this.sessions = new Map();
    this.createCalls = 0;
    this.promptCalls = 0;
    this.cancelCalls = [];
    this.createRecords = [];
    this.promptRecords = [];
    this.hooks = {};
    this.supportsModelOverride = true;
    this.onEvent = null;
  }

  newSession(id: string): FakeSessionRecord {
    return {
      id,
      nextSeq: 0,
      events: [],
      state: { cursor: -1, active: false, running: false, queue: [], pendingInput: [] },
      turn: 0,
    };
  }

  seedBlank(id: string): void {
    this.sessions.set(id, this.newSession(id));
  }

  require(id: string): FakeSessionRecord {
    const session = this.sessions.get(id);
    if (!session) {
      const error = new Error(`Session ${id} not found`);
      throw Object.assign(error, { code: 'session/not-found' });
    }
    return session;
  }

  async checkPreset(_id: string): Promise<boolean> {
    return true;
  }

  async hasSession(id: string): Promise<boolean> {
    return this.sessions.has(id);
  }

  async create(options: CreateSessionRequest): Promise<{ sessionId: string }> {
    this.createCalls += 1;
    this.createRecords.push(options);
    if (this.hooks.beforeCreate) await this.hooks.beforeCreate(options);
    if (!this.sessions.has(options.sessionId)) {
      this.sessions.set(options.sessionId, this.newSession(options.sessionId));
    }
    if (this.hooks.afterCreate) await this.hooks.afterCreate(options);
    return { sessionId: options.sessionId };
  }

  async ensureModel(_sessionId: string, _model: ModelOverride | undefined): Promise<void> {
    // Model overrides are not simulated by the fake adapter.
  }

  async prompt({ sessionId, requestId, text }: PromptSessionRequest): Promise<{ accepted: true }> {
    this.promptCalls += 1;
    this.promptRecords.push({ sessionId, requestId, text });
    if (this.hooks.beforePrompt) await this.hooks.beforePrompt({ sessionId, requestId, text });
    const session = this.require(sessionId);
    session.events.push({
      type: 'user/message',
      seq: session.nextSeq++,
      time: this.clock.now(),
      data: { role: 'user', content: [{ type: 'text', text }] },
    });
    session.state.active = true;
    session.state.running = true;
    if (this.hooks.afterPrompt) await this.hooks.afterPrompt({ sessionId, requestId, text });
    return { accepted: true };
  }

  async getState(sessionId: string): Promise<FakeSessionState> {
    return structuredClone(this.require(sessionId).state);
  }

  async readEvents(sessionId: string): Promise<SessionEvent[]> {
    return structuredClone(this.require(sessionId).events);
  }

  async cancel(sessionId: string): Promise<{ accepted: true }> {
    this.cancelCalls.push(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) {
      session.state.active = false;
      session.state.running = false;
    }
    return { accepted: true };
  }

  completeTurn(sessionId: string, { reason = { kind: 'completed' }, idle = true, turnNumber }: CompleteTurnOptions = {}): void {
    const session = this.require(sessionId);
    const turn = turnNumber ?? session.turn + 1;
    session.turn = Math.max(session.turn, turn);
    const startEvent: SessionEvent = {
      type: 'turn/start',
      seq: session.nextSeq++,
      time: this.clock.now(),
      data: { turn },
    };
    session.events.push(startEvent);
    this.onEvent?.(sessionId, startEvent);
    const endEvent: SessionEvent = {
      type: 'turn/end',
      seq: session.nextSeq++,
      time: this.clock.now(),
      data: { turn, reason },
    };
    session.events.push(endEvent);
    if (idle) {
      // A live DSH Agent remains `active` while idle; only `running` and the
      // inbox emptiness describe driver quiescence.
      session.state.active = true;
      session.state.running = false;
      session.state.queue = [];
      session.state.pendingInput = [];
    }
    this.onEvent?.(sessionId, endEvent);
  }

  completeLatest(sessionId: string, options: CompleteTurnOptions = {}): void {
    this.completeTurn(sessionId, options);
  }
}

export interface TestWorkspace {
  id: string;
  title: string;
  root: string;
}

export async function makeWorkspace(): Promise<TestWorkspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-workflow-test-'));
  await mkdir(path.join(root, '.dsh-plugin-workflow', 'workflows'), { recursive: true });
  await mkdir(path.join(root, '.dsh-plugin-workflow', 'roles'), { recursive: true });
  return {
    id: 'ws_test',
    title: 'Test workspace',
    root,
  };
}

export function basicDefinition(
  overrides: Partial<WorkflowDefinitionV1> & Record<string, unknown> = {},
): WorkflowDefinitionV1 {
  const stages: StageDef[] = [
    {
      id: 'design',
      name: 'Design',
      role: 'designer',
      prompt: 'Design {{input.slug}} for {{input.requirement}}. Run {{run.id}} attempt {{attempt}}.',
      cwd: '.',
      timeoutMs: 1800000,
      maxAttempts: 3,
      backoffMs: 0,
      freshSessionOnRetry: false,
      gates: [
        {
          type: 'artifact',
          path: 'docs/{{input.slug}}-design.md',
        },
        {
          type: 'artifact',
          path: '.dsh-plugin-workflow/runs/{{run.id}}/design/attempt-{{attempt}}/result.json',
        },
        { type: 'manual', label: 'Approve the design' },
      ],
      onSuccess: 'implement',
    },
    {
      id: 'implement',
      name: 'Implement',
      role: 'implementer',
      prompt: 'Implement {{input.slug}} using the design.',
      cwd: '.',
      timeoutMs: 1800000,
      maxAttempts: 3,
      backoffMs: 0,
      freshSessionOnRetry: false,
      gates: [
        {
          type: 'artifact',
          path: '.dsh-plugin-workflow/runs/{{run.id}}/implement/attempt-{{attempt}}/result.json',
        },
        { type: 'manual', label: 'Approve implementation' },
      ],
    },
  ];
  return {
    schemaVersion: 1,
    id: 'demo',
    name: 'Demo flow',
    version: 1,
    inputs: {
      requirement: { type: 'text', label: 'Requirement', required: true },
      slug: { type: 'text', label: 'Slug', required: true, pattern: '^[a-z0-9][a-z0-9-]{0,63}$' },
    },
    stages,
    ...overrides,
  };
}

export async function writeWorkflow(
  root: string,
  definition: unknown,
  { fileName, roles = {} }: { fileName?: string; roles?: Record<string, string> } = {},
): Promise<void> {
  const definitionId = definition && typeof definition === 'object'
    ? (definition as { id?: unknown }).id
    : undefined;
  const name = fileName ?? `${typeof definitionId === 'string' ? definitionId : 'workflow'}.yaml`;
  await writeFile(
    path.join(root, '.dsh-plugin-workflow', 'workflows', name),
    typeof definition === 'string' ? definition : stringify(definition),
    'utf8',
  );
  const defaultRoles: Record<string, string> = {
    designer: 'You are the designer. Produce a concise, reviewable design document.',
    implementer: 'You are the implementer. Follow the approved design and report verification.',
    ...roles,
  };
  for (const [role, content] of Object.entries(defaultRoles)) {
    await writeFile(path.join(root, '.dsh-plugin-workflow', 'roles', `${role}.md`), content, 'utf8');
  }
}

export async function writeResult(
  workspace: TestWorkspace,
  runId: string,
  stageId: string,
  attempt: number,
  value: Record<string, unknown> = {},
): Promise<string> {
  const relative = `.dsh-plugin-workflow/runs/${runId}/${stageId}/attempt-${attempt}/result.json`;
  const absolute = path.join(workspace.root, ...relative.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, JSON.stringify({
    schemaVersion: 1,
    status: 'success',
    summary: 'Stage completed in test.',
    artifacts: [],
    openIssues: [],
    ...value,
  }, null, 2), 'utf8');
  return relative;
}

export async function writeArtifact(workspace: TestWorkspace, relative: string, content = 'artifact\n'): Promise<string> {
  const absolute = path.join(workspace.root, ...relative.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, 'utf8');
  return relative;
}

export interface CreateEngineOptions {
  workspace: TestWorkspace;
  clock?: FakeClock;
  store?: MemoryStore;
  adapter?: FakeSessions;
  gateRunner?: GateExecutor;
  initial?: StoreState;
  recover?: boolean;
}

export async function createEngine({
  workspace,
  clock = new FakeClock(),
  store = new MemoryStore(),
  adapter = new FakeSessions(clock),
  gateRunner = new GateRunner(),
  initial,
  recover = true,
}: CreateEngineOptions): Promise<{
  engine: WorkflowEngine;
  store: MemoryStore;
  adapter: FakeSessions;
  clock: FakeClock;
  gateRunner: GateExecutor;
}> {
  const engine = new WorkflowEngine({
    store,
    adapter,
    gateRunner,
    clock,
    resolveWorkspace: async (id) => (id === workspace.id ? workspace : undefined),
    listWorkspaces: async () => [workspace],
    logger: { info() {}, warn() {}, error() {} },
  });
  await engine.init({ initial, recover });
  adapter.onEvent = (sessionId, event) => engine.handleSessionEvent({ id: sessionId }, event);
  return { engine, store, adapter, clock, gateRunner };
}

export async function trustDefinition(engine: WorkflowEngine, definitionId = 'demo') {
  const listed = await engine.listDefinitions('ws_test');
  const item = listed.items.find((entry) => entry.id === definitionId);
  if (!item) throw new Error(`Definition ${definitionId} was not listed`);
  if (!item.ok) throw new Error(`Definition ${definitionId} is invalid: ${JSON.stringify(item.errors)}`);
  await engine.trustDefinition({
    workspaceId: 'ws_test',
    definitionId,
    expectedDefinitionHash: item.definitionHash,
    commandId: cmd(),
  });
  return item;
}

export async function startDemo(
  engine: WorkflowEngine,
  inputs: Record<string, string> = { requirement: 'Build it', slug: 'demo' },
) {
  const item = await trustDefinition(engine, 'demo');
  const started = await engine.startRun({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: item.definitionHash,
    inputs,
    commandId: cmd(),
  });
  return started.run;
}

// Keep the structural contract visible to test authors.
export type { SessionStateLike };
