import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { GateRunner } from '../src/gate-runner.js';
import { MemoryStore } from '../src/store.js';
import type { GateExecutor, StoreState, WorkflowDefinitionV1 } from '../src/types.js';
import {
  FakeClock,
  FakeSessions,
  basicDefinition,
  cmd,
  createEngine,
  makeWorkspace,
  startDemo,
  trustDefinition,
  waitFor,
  writeArtifact,
  writeResult,
  writeWorkflow,
} from './helpers.js';

class CrashOnSaveStore extends MemoryStore {
  inner: MemoryStore;
  predicate: (state: StoreState) => boolean;
  snapshot: StoreState | null;
  crashed: boolean;

  constructor(inner: MemoryStore, predicate: (state: StoreState) => boolean) {
    super();
    this.inner = inner;
    this.predicate = predicate;
    this.snapshot = null;
    this.crashed = false;
  }

  override async load(): Promise<StoreState> {
    return this.inner.load();
  }

  override async save(state: StoreState): Promise<void> {
    if (!this.crashed && this.predicate(structuredClone(state))) {
      this.crashed = true;
      this.snapshot = structuredClone(state);
      throw Object.assign(new Error('injected crash before persistence'), { code: 'injected/crash' });
    }
    await this.inner.save(state);
  }
}

async function setup(t: TestContext, definition: WorkflowDefinitionV1 = basicDefinition()) {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  return { workspace };
}

function requireSnapshot(snapshot: StoreState | null): StoreState {
  assert.ok(snapshot);
  return snapshot;
}

test('C1: crash after creating intent and before create reconciles with the preallocated sessionId', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  adapter.hooks.beforeCreate = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected create crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C1 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  assert.equal(snapshot.runs[run.id].stages.design.status, 'creating');
  assert.equal(intent.sessionId.length > 0, true);

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(snapshot),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === 1, { label: 'prompt after C1 recovery' });
  const recovered = second.engine.getRun(run.id);
  assert.equal(recovered.run.stages.design.attemptRecords[0].sessionId, intent.sessionId);
  assert.equal(adapter.sessions.size, 1);
  assert.equal(adapter.sessions.has(intent.sessionId), true);
  assert.equal(adapter.promptRecords[0].requestId, intent.requestId);
});

test('C2: crash after create and before confirmation does not create a second session', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  adapter.hooks.afterCreate = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected post-create crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C2 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  assert.equal(snapshot.runs[run.id].stages.design.status, 'creating');
  assert.equal(adapter.sessions.has(intent.sessionId), true);
  const createCallsBeforeRecovery = adapter.createCalls;

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === 1, { label: 'prompt after C2 recovery' });
  assert.equal(adapter.createCalls, createCallsBeforeRecovery);
  assert.equal(adapter.promptRecords[0].requestId, intent.requestId);
  assert.equal(adapter.promptRecords[0].sessionId, intent.sessionId);
  assert.equal(adapter.sessions.size, 1);
  await waitFor(() => second.engine.getRun(run.id).run.stages.design.status === 'running', { label: 'C2 running' });
  assert.equal(second.engine.getRun(run.id).run.stages.design.status, 'running');
});

test('C3: crash after dispatch intent and before prompt reuses the same requestId exactly once', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  adapter.hooks.beforePrompt = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected pre-prompt crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C3 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  assert.equal(snapshot.runs[run.id].stages.design.status, 'dispatching');
  assert.equal(intent.baselineSeq, -1);
  const promptDigest = intent.promptDigest;
  assert.ok(promptDigest);
  assert.match(promptDigest, /^sha256:[0-9a-f]{64}$/);

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptRecords.some((record) => record.requestId === intent.requestId), { label: 'C3 prompt' });
  await waitFor(() => {
    const session = adapter.sessions.get(intent.sessionId);
    return session !== undefined && session.events.some((event) => event.type === 'user/message'
      && JSON.stringify(event.data).includes(String(intent.promptMarker)));
  }, { label: 'C3 durable task message' });
  const session = adapter.sessions.get(intent.sessionId);
  assert.ok(session);
  const taskMessages = session.events.filter((event) => event.type === 'user/message'
    && JSON.stringify(event.data).includes(String(intent.promptMarker)));
  assert.equal(taskMessages.length, 1);
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
});

test('C4: crash after prompt admission and before acceptedAt reconciles from the durable task marker', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  adapter.hooks.afterPrompt = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected post-prompt crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C4 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  assert.equal(snapshot.runs[run.id].stages.design.status, 'dispatching');
  const promptsBeforeRecovery = adapter.promptCalls;
  const session = adapter.sessions.get(intent.sessionId);
  assert.ok(session);
  assert.equal(session.events.some((event) => event.type === 'user/message'), true);

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => second.engine.getRun(run.id).run.stages.design.status === 'running', { label: 'C4 reconciled running' });
  assert.equal(adapter.promptCalls, promptsBeforeRecovery);
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(intent.sessionId);
  await waitFor(() => second.engine.getRun(run.id).run.status === 'waiting_user', { label: 'C4 forward progress' });
});

test('C5: restart while a turn is running observes it without resending the prompt', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const snapshot = structuredClone(store.value);
  first.engine.dispose();
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  assert.equal(snapshot.runs[run.id].stages.design.status, 'running');
  const promptsBeforeRecovery = adapter.promptCalls;

  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(adapter.promptCalls, promptsBeforeRecovery);
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(intent.sessionId);
  await waitFor(() => second.engine.getRun(run.id).run.status === 'waiting_user', { label: 'C5 observed completion' });
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
});

test('C6: a pending automatic gate becomes stale and is re-evaluated with a new generation after restart', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  const realRunner = new GateRunner();
  let capturedSnapshot: StoreState | null = null;
  let crashed = false;
  const crashingRunner: GateExecutor = {
    evaluateArtifact: async (args) => {
      const outcome = await realRunner.evaluateArtifact(args);
      if (!crashed) {
        crashed = true;
        capturedSnapshot = structuredClone(store.value);
        throw new Error('injected post-evaluation crash');
      }
      return outcome;
    },
    runCommand: (args) => realRunner.runCommand(args),
  };
  const first = await createEngine({ workspace, clock, store, adapter, gateRunner: crashingRunner });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const intent = (await first.engine.getRun(run.id)).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(intent.sessionId);
  await waitFor(() => capturedSnapshot !== null, { label: 'C6 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const pending = snapshot.runs[run.id].stages.design.attemptRecords[0].gateResults[0];
  assert.equal(pending.status, 'pending');
  assert.match(pending.gateEvaluationId, /:1$/);

  adapter.onEvent = null;
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    gateRunner: realRunner,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => second.engine.getRun(run.id).run.status === 'waiting_user', { label: 'C6 rerun to approval' });
  const detail = second.engine.getRun(run.id);
  const results = detail.run.stages.design.attemptRecords[0].gateResults;
  assert.equal(results[0].status, 'passed');
  assert.match(results[0].gateEvaluationId, /:2$/);
  const stageResult = results[1].evidence?.stageResult;
  assert.ok(stageResult);
  assert.equal(stageResult.status, 'success');
  assert.ok(detail.audits.some((entry) => entry.type === 'gate/stale'), 'stale gate intent is audited');
  assert.equal(adapter.promptCalls, 1);
  assert.equal(adapter.createCalls, 1);
});

test('C7: a persisted manual approval advances once after restart without asking again', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const baseStore = new MemoryStore();
  const first = await createEngine({ workspace, clock, store: baseStore, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const attempt = first.engine.getRun(run.id).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(attempt.sessionId);
  await waitFor(() => first.engine.getRun(run.id).run.status === 'waiting_user');
  const detail = first.engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  const crashStore = new CrashOnSaveStore(baseStore, (state) => {
    const gate = state.runs[run.id]?.stages?.design?.attemptRecords?.[0]?.gateResults?.[2];
    return gate?.actor === 'user' && gate?.status === 'passed';
  });
  // Replace the store through a fresh engine so the approved-decision save is the crash point.
  first.engine.dispose();
  const beforeApproval = structuredClone(crashStore.inner.value);
  const approvedRun = beforeApproval.runs[run.id];
  const approveEngine = (await createEngine({
    workspace,
    clock,
    adapter,
    store: crashStore,
    initial: beforeApproval,
  })).engine;
  await assert.rejects(
    approveEngine.approveGate({
      runId: run.id,
      workspaceId: 'ws_test',
      expectedRevision: approvedRun.revision,
      gateEvaluationId: manual.gateEvaluationId,
      feedback: 'Approved before crash',
      commandId: cmd(),
    }),
    /injected crash/,
  );
  approveEngine.dispose();
  const snapshot = crashStore.snapshot;
  assert.ok(snapshot);
  assert.equal(snapshot.runs[run.id].status, 'running');
  assert.equal(snapshot.runs[run.id].stages.design.attemptRecords[0].gateResults[2].status, 'passed');
  const promptsBefore = adapter.promptCalls;
  adapter.onEvent = null;
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === promptsBefore + 1, { label: 'C7 downstream prompt' });
  const recovered = second.engine.getRun(run.id);
  assert.equal(recovered.run.currentStageId, 'implement');
  assert.equal(recovered.run.status, 'running');
  assert.equal(adapter.createCalls, 2);
  const designAudit = recovered.audits.filter((entry) => entry.type === 'gate/approved');
  assert.equal(designAudit.length, 1);
});

test('C8: persisted automatic gate success finalizes and creates exactly one downstream session after restart', async (t) => {
  const definition = basicDefinition();
  definition.stages[0].gates = definition.stages[0].gates.slice(0, 2);
  definition.stages[1].gates = definition.stages[1].gates.slice(0, 1);
  const { workspace } = await setup(t, definition);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const baseStore = new MemoryStore();
  const first = await createEngine({ workspace, clock, store: baseStore, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const attempt = first.engine.getRun(run.id).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  // The save immediately after the second automatic gate passes is the crash point.
  const crashedSave = new CrashOnSaveStore(baseStore, (state) => {
    const gate = state.runs[run.id]?.stages?.design?.attemptRecords?.[0]?.gateResults?.[1];
    return gate?.status === 'passed' && state.runs[run.id].stages.design.status === 'waiting_gate'
      && state.audits[run.id]?.at(-1)?.type === 'gate/passed';
  });
  first.engine.dispose();
  const beforeGate = structuredClone(crashedSave.inner.value);
  const replay = (await createEngine({
    workspace,
    clock,
    adapter,
    store: crashedSave,
    initial: beforeGate,
  })).engine;
  adapter.onEvent = (sessionId, event) => replay.handleSessionEvent({ id: sessionId }, event);
  adapter.completeLatest(attempt.sessionId);
  await waitFor(() => crashedSave.snapshot !== null, { label: 'C8 snapshot' });
  replay.dispose();
  const snapshot = crashedSave.snapshot;
  assert.ok(snapshot);
  assert.equal(snapshot.runs[run.id].stages.design.status, 'waiting_gate');
  assert.equal(snapshot.runs[run.id].stages.design.attemptRecords[0].gateResults[1].status, 'passed');
  const createsBefore = adapter.createCalls;
  adapter.onEvent = null;
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.createCalls === createsBefore + 1, { label: 'C8 downstream creation' });
  const recovered = second.engine.getRun(run.id);
  assert.equal(recovered.run.currentStageId, 'implement');
  assert.equal(recovered.run.stages.design.status, 'succeeded');
  assert.equal(recovered.run.stages.design.attemptRecords[0].gateResults.length, 2);
});

test('C10: retry_wait honors the persisted retryAt after restart and never dispatches early', async (t) => {
  const definition = basicDefinition();
  definition.stages[0].gates = definition.stages[0].gates.slice(1);
  definition.stages[0].maxAttempts = 2;
  definition.stages[0].backoffMs = 10000;
  const { workspace } = await setup(t, definition);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const store = new MemoryStore();
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const session = Object.keys(Object.fromEntries(adapter.sessions))[0];
  adapter.completeLatest(session);
  await waitFor(() => first.engine.getRun(run.id).run.stages.design.status === 'retry_wait');
  const snapshot = structuredClone(store.value);
  first.engine.dispose();
  const promptsBefore = adapter.promptCalls;
  await clock.advance(7000);
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await clock.advance(2000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(adapter.promptCalls, promptsBefore, 'still waiting before the persisted retryAt');
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
  await clock.advance(1000);
  await waitFor(() => adapter.promptCalls === promptsBefore + 1, { label: 'retry after remaining backoff' });
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 2);
  assert.equal(second.engine.getRun(run.id).run.stages.design.attemptRecords[1].sessionId, session);
});

test('C11: a cancelled run stays cancelled after restart, cancels an active turn, and ignores late events', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const store = new MemoryStore();
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const sessionId = Object.keys(Object.fromEntries(adapter.sessions))[0];
  let detail = first.engine.getRun(run.id);
  await first.engine.cancelRun({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    commandId: cmd(),
  });
  // Simulate the crash window after cancel persisted but before the cancel IPC.
  adapter.require(sessionId).state.active = true;
  adapter.require(sessionId).state.running = true;
  adapter.cancelCalls.length = 0;
  const snapshot = structuredClone(store.value);
  first.engine.dispose();
  adapter.onEvent = null;
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.cancelCalls.includes(sessionId), { label: 'recovered cancel IPC' });
  adapter.completeLatest(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 30));
  detail = second.engine.getRun(run.id);
  assert.equal(detail.run.status, 'cancelled');
  assert.equal(detail.run.stages.design.status, 'cancelled');
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.promptCalls, 1);
});

test('C9: a downstream stage with a persisted creating intent resumes without re-checking the upstream again', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const store = new MemoryStore();
  let capturedSnapshot: StoreState | null = null;
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const designAttempt = first.engine.getRun(run.id).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(designAttempt.sessionId);
  await waitFor(() => first.engine.getRun(run.id).run.status === 'waiting_user');
  const detail = first.engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  adapter.hooks.beforeCreate = (options) => {
    if (adapter.createCalls === 2) {
      capturedSnapshot = structuredClone(store.value);
      throw new Error('injected downstream create crash');
    }
  };
  await first.engine.approveGate({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    commandId: cmd(),
  });
  await waitFor(() => capturedSnapshot !== null, { label: 'C9 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  assert.equal(snapshot.runs[run.id].currentStageId, 'implement');
  assert.equal(snapshot.runs[run.id].stages.design.status, 'succeeded');
  assert.equal(snapshot.runs[run.id].stages.implement.status, 'creating');
  const implementIntent = snapshot.runs[run.id].stages.implement.attemptRecords[0];
  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === 2, { label: 'C9 downstream prompt' });
  const recovered = second.engine.getRun(run.id);
  assert.equal(recovered.run.currentStageId, 'implement');
  assert.equal(recovered.run.stages.design.status, 'succeeded');
  assert.equal(recovered.run.stages.implement.attemptRecords[0].sessionId, implementIntent.sessionId);
  assert.equal(adapter.sessions.has(implementIntent.sessionId), true);
  assert.equal(recovered.audits.filter((entry) => entry.type === 'stage/succeeded' && entry.payload.stageId === 'design').length, 1);
});
