import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { stringify } from 'yaml';
import { WorkflowError } from '../src/errors.js';
import type { WorkflowDefinitionV1 } from '../src/types.js';
import { errorCode } from '../src/util.js';
import {
  FakeClock,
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

async function setup(t: TestContext, definition: WorkflowDefinitionV1 = basicDefinition()) {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, definition);
  const context = await createEngine({ workspace });
  t.after(() => context.engine.dispose());
  return { workspace, ...context };
}

test('full chain creates sessions lazily and advances only after host gates and approval', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const started = await startDemo(engine);
  const runId = started.id;

  await waitFor(() => adapter.promptCalls === 1, { label: 'first prompt' });
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.sessions.size, 1);
  let detail = engine.getRun(runId);
  assert.equal(detail.run.currentStageId, 'design');
  assert.equal(detail.run.stages.implement.status, 'pending');
  assert.deepEqual(detail.run.stages.implement.sessionIds, []);
  const designSession = Object.keys(Object.fromEntries(adapter.sessions))[0];
  assert.equal(adapter.promptRecords[0].sessionId, designSession);
  assert.match(adapter.promptRecords[0].text, /^\[workflow-task /);
  assert.match(adapter.promptRecords[0].text, /Approve the design/);
  assert.match(adapter.promptRecords[0].text, /## Host-verified gates/);

  await writeResult(workspace, runId, 'design', 1, {
    artifacts: ['docs/demo-design.md'],
    requestedReview: ['security'],
  });
  adapter.completeLatest(designSession);
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'manual gate' });
  detail = engine.getRun(runId);
  const design = detail.run.stages.design;
  assert.equal(design.status, 'waiting_gate');
  assert.equal(design.attemptRecords.length, 1);
  assert.equal(design.attemptRecords[0].status, 'waiting_gate');
  assert.equal(design.attemptRecords[0].gateResults.length, 3);
  assert.equal(design.attemptRecords[0].gateResults[0].ok, true);
  assert.equal(design.attemptRecords[0].gateResults[1].ok, true);
  const stageResult = design.attemptRecords[0].gateResults[1].evidence?.stageResult;
  assert.ok(stageResult);
  assert.equal(stageResult.status, 'success');
  assert.equal(design.attemptRecords[0].gateResults[2].status, 'pending');
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.promptCalls, 1);
  assert.deepEqual(detail.actions, {
    pause: true,
    resume: false,
    cancel: true,
    retry: false,
    approve: true,
    openSession: true,
  });
  const runView = detail.run as unknown as { roles?: unknown; workspaceRoot?: unknown };
  assert.equal(runView.roles, undefined);
  assert.equal(runView.workspaceRoot, undefined);

  const manual = design.attemptRecords[0].gateResults[2];
  const staleRevision = detail.run.revision;
  await engine.pauseRun({ runId, workspaceId: 'ws_test', expectedRevision: staleRevision, commandId: cmd() });
  await assert.rejects(
    engine.approveGate({
      runId,
      workspaceId: 'ws_test',
      expectedRevision: staleRevision,
      gateEvaluationId: manual.gateEvaluationId,
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'run/revision-conflict',
  );
  detail = engine.getRun(runId);
  await engine.resumeRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });

  detail = engine.getRun(runId);
  const approval = await engine.approveGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    feedback: 'Looks good',
    commandId: cmd(),
  });
  assert.equal(approval.run.stages.design.attemptRecords[0].gateResults[2].actor, 'user');
  await waitFor(() => adapter.createCalls === 2 && adapter.promptCalls === 2, { label: 'second stage prompt' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.currentStageId, 'implement');
  assert.equal(detail.run.stages.design.status, 'succeeded');
  assert.equal(detail.run.stages.implement.status, 'running');
  assert.equal(detail.run.stages.implement.sessionIds.length, 1);
  const implementSession = detail.run.stages.implement.sessionIds[0];
  assert.notEqual(implementSession, designSession);
  assert.match(adapter.promptRecords[1].text, /Host-captured result\.json snapshot/);
  assert.notEqual(adapter.promptRecords[1].requestId, adapter.promptRecords[0].requestId);

  await writeResult(workspace, runId, 'implement', 1);
  adapter.completeLatest(implementSession);
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'second approval' });
  detail = engine.getRun(runId);
  const secondManual = detail.run.stages.implement.attemptRecords[0].gateResults[1];
  await engine.approveGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: secondManual.gateEvaluationId,
    feedback: 'Ship it',
    commandId: cmd(),
  });
  await waitFor(() => engine.getRun(runId).run.status === 'succeeded', { label: 'run success' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.implement.status, 'succeeded');
  assert.equal(adapter.createCalls, 2);
  assert.equal(adapter.sessions.size, 2);
  assert.equal(detail.actions.cancel, false);
  assert.equal(engine.verifyAudit(runId).ok, true);
  assert.ok(detail.audits.some((entry) => entry.type === 'gate/approved'));
  assert.ok(detail.audits.every((entry, index) => entry.auditSeq === index + 1));
  assert.equal(adapter.cancelCalls.length, 0);
});

test('automatic gate failure retries in the same session after persisted backoff', async (t) => {
  const definition = basicDefinition();
  definition.stages[0].gates = definition.stages[0].gates.slice(1);
  definition.stages[0].backoffMs = 5000;
  definition.stages[0].maxAttempts = 2;
  const { workspace, engine, adapter, clock } = await setup(t, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => adapter.promptCalls === 1);
  const firstSession = Object.keys(Object.fromEntries(adapter.sessions))[0];
  const firstRequest = adapter.promptRecords[0].requestId;
  adapter.completeLatest(firstSession);
  await waitFor(() => engine.getRun(runId).run.stages.design.status === 'retry_wait', { label: 'retry wait' });
  let detail = engine.getRun(runId);
  assert.equal(detail.run.status, 'running');
  assert.equal(detail.run.stages.design.attempts, 1);
  assert.equal(detail.run.stages.design.attemptRecords[0].status, 'failed');
  assert.equal(detail.run.stages.design.attemptRecords[0].gateResults[0].status, 'failed');
  const retryAt = detail.run.retryAt;
  assert.ok(retryAt);
  assert.equal(adapter.promptCalls, 1);
  assert.equal(adapter.createCalls, 1);

  await clock.advance(4000);
  await waitFor(() => adapter.promptCalls === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(adapter.promptCalls, 1, 'must not retry before retryAt');
  await clock.advance(1000);
  await waitFor(() => adapter.promptCalls === 2, { label: 'retried prompt' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.equal(detail.run.stages.design.attemptRecords[1].sessionId, firstSession);
  assert.equal(adapter.createCalls, 1);
  assert.notEqual(adapter.promptRecords[1].requestId, firstRequest);
  assert.match(adapter.promptRecords[1].text, /## Retry context/);
  assert.match(adapter.promptRecords[1].text, /Gate 1 \(artifact\) failed/);

  await writeResult(workspace, runId, 'design', 2);
  adapter.completeLatest(firstSession);
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'approval after retry' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attemptRecords.length, 2);
  assert.equal(detail.run.stages.design.attemptRecords[0].gateResults.length, 1);
  assert.equal(detail.run.stages.implement.status, 'pending');
  assert.equal(engine.verifyAudit(runId).ok, true);
});

test('freshSessionOnRetry creates a new attempt session and manual rejection consumes the retry budget', async (t) => {
  const definition = basicDefinition();
  definition.stages = [definition.stages[0]];
  delete definition.stages[0].onSuccess;
  definition.stages[0].gates = [
    { type: 'artifact', path: 'docs/{{input.slug}}-design.md' },
    { type: 'manual', label: 'Accept' },
  ];
  definition.stages[0].freshSessionOnRetry = true;
  definition.stages[0].maxAttempts = 2;
  definition.stages[0].backoffMs = 0;
  const { workspace, engine, adapter } = await setup(t, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => adapter.promptCalls === 1);
  const firstSession = Object.keys(Object.fromEntries(adapter.sessions))[0];
  adapter.completeLatest(firstSession);
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user');
  let detail = engine.getRun(runId);
  const firstManual = detail.run.stages.design.attemptRecords[0].gateResults[1];
  await assert.rejects(
    engine.rejectGate({
      runId,
      workspaceId: 'ws_test',
      expectedRevision: detail.run.revision,
      gateEvaluationId: firstManual.gateEvaluationId,
      feedback: '   ',
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'gate/feedback-required',
  );
  assert.equal(engine.getRun(runId).run.status, 'waiting_user');
  detail = engine.getRun(runId);
  const rejection = await engine.rejectGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: firstManual.gateEvaluationId,
    feedback: 'Please revise',
    commandId: cmd(),
  });
  assert.equal(rejection.run.status, 'running');
  await waitFor(() => adapter.promptCalls === 2, { label: 'fresh retry prompt' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.notEqual(detail.run.stages.design.attemptRecords[1].sessionId, firstSession);
  assert.equal(adapter.createCalls, 2);
  assert.match(adapter.promptRecords[1].text, /Please revise/);
  const secondSession = detail.run.stages.design.attemptRecords[1].sessionId;
  adapter.completeLatest(secondSession);
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user');
  detail = engine.getRun(runId);
  const secondManual = detail.run.stages.design.attemptRecords[1].gateResults[1];
  await engine.rejectGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: secondManual.gateEvaluationId,
    feedback: 'Still not acceptable',
    commandId: cmd(),
  });
  await waitFor(() => engine.getRun(runId).run.status === 'failed');
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.status, 'failed');
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.equal(adapter.promptCalls, 2);

  await engine.retryStage({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    reason: 'Requirements changed, try again',
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 3, { label: 'manual retry beyond maxAttempts' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.status, 'running');
  assert.equal(detail.run.stages.design.attempts, 3);
  assert.equal(adapter.createCalls, 3);
  assert.match(adapter.promptRecords[2].text, /Requirements changed, try again/);
});

test('pause defers gate evaluation, resume continues, and cancel releases the workspace lock without downstream sessions', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => adapter.promptCalls === 1);
  const sessionId = Object.keys(Object.fromEntries(adapter.sessions))[0];
  await writeResult(workspace, runId, 'design', 1);
  let detail = engine.getRun(runId);
  await engine.pauseRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  assert.equal(engine.getRun(runId).run.status, 'paused');
  adapter.completeLatest(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 40));
  detail = engine.getRun(runId);
  assert.equal(detail.run.status, 'paused');
  assert.equal(detail.run.stages.design.status, 'running');
  assert.equal(detail.run.stages.design.attemptRecords[0].gateResults.length, 0);

  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: detail.run.definitionHash,
      inputs: { requirement: 'Second', slug: 'second' },
      commandId: cmd(),
    }),
    (error) => error instanceof WorkflowError
      && error.code === 'workspace/busy'
      && error.details.runId === runId,
  );

  await engine.resumeRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'gates after resume' });
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.promptCalls, 1);
  detail = engine.getRun(runId);
  await engine.cancelRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  assert.equal(engine.getRun(runId).run.status, 'cancelled');
  const cancelled = engine.getRun(runId);
  assert.equal(cancelled.run.stages.design.status, 'cancelled');
  assert.equal(adapter.createCalls, 1);
  adapter.completeLatest(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(engine.getRun(runId).run.stages.implement.status, 'pending');

  const second = await engine.startRun({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: detail.run.definitionHash,
    inputs: { requirement: 'Second', slug: 'second' },
    commandId: cmd(),
  });
  assert.equal(second.run.id === runId, false);
  await waitFor(() => adapter.promptCalls === 2, { label: 'second run prompt' });
  assert.equal(engine.verifyAudit(runId).ok, true);
});

test('stage timeout enters waiting_attention without auto-retry; abnormal turn end does the same', async (t) => {
  const definition = basicDefinition();
  definition.stages = [definition.stages[0]];
  delete definition.stages[0].onSuccess;
  definition.stages[0].timeoutMs = 1000;
  definition.stages[0].maxAttempts = 3;
  definition.stages[0].gates = [{ type: 'artifact', path: 'docs/{{input.slug}}-design.md' }];
  const { workspace, engine, adapter, clock } = await setup(t, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  await waitFor(() => adapter.promptCalls === 1);
  await clock.advance(1000);
  await waitFor(() => engine.getRun(run.id).run.status === 'failed', { label: 'timeout failure' });
  let detail = engine.getRun(run.id);
  assert.equal(detail.run.stages.design.status, 'waiting_attention');
  assert.equal(detail.run.stages.design.attempts, 1);
  assert.equal(adapter.cancelCalls.length, 1);
  assert.equal(adapter.promptCalls, 1);
  assert.equal(detail.actions.retry, true);
  await engine.retryStage({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    reason: 'Try again',
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 2);
  detail = engine.getRun(run.id);
  const session = detail.run.stages.design.attemptRecords[1].sessionId;
  adapter.completeLatest(session, { reason: { kind: 'error', error: { code: 'provider', message: 'boom' } } });
  await waitFor(() => engine.getRun(run.id).run.status === 'failed', { label: 'abnormal turn' });
  detail = engine.getRun(run.id);
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.equal(detail.run.stages.design.status, 'waiting_attention');
  assert.equal(adapter.promptCalls, 2);
  assert.equal(engine.verifyAudit(run.id).ok, true);
});

test('commandId replay and opposite gate decisions are rejected without duplicate effects', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  await waitFor(() => adapter.promptCalls === 1);
  const sessionId = Object.keys(Object.fromEntries(adapter.sessions))[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(sessionId);
  await waitFor(() => engine.getRun(run.id).run.status === 'waiting_user');
  let detail = engine.getRun(run.id);
  const pauseCommand = cmd();
  const paused = await engine.pauseRun({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    commandId: pauseCommand,
  });
  const replay = await engine.pauseRun({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    commandId: pauseCommand,
  });
  assert.equal(replay.run.revision, paused.run.revision);
  assert.equal(engine.getRun(run.id).run.revision, paused.run.revision);
  await assert.rejects(
    engine.resumeRun({ runId: run.id, workspaceId: 'ws_test', expectedRevision: paused.run.revision, commandId: pauseCommand }),
    (error) => errorCode(error) === 'command/conflict',
  );
  detail = engine.getRun(run.id);
  await engine.resumeRun({ runId: run.id, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  detail = engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  await engine.approveGate({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    commandId: cmd(),
  });
  await waitFor(() => adapter.createCalls === 2, { label: 'downstream creation after approval' });
  detail = engine.getRun(run.id);
  await assert.rejects(
    engine.rejectGate({
      runId: run.id,
      workspaceId: 'ws_test',
      expectedRevision: detail.run.revision,
      gateEvaluationId: manual.gateEvaluationId,
      commandId: cmd(),
    }),
    (error) => {
      const code = errorCode(error);
      return code !== undefined
        && ['gate/already-decided', 'gate/not-waiting', 'run/revision-conflict'].includes(code);
    },
  );
  assert.equal(adapter.createCalls, 2);
});

test('definitions are untrusted until explicitly trusted; source-only edits preserve trust and revocation blocks new runs', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  const definition = basicDefinition();
  const listed = await engine.listDefinitions('ws_test');
  const listedItem = listed.items[0];
  assert.ok(listedItem.ok);
  const hash = listedItem.definitionHash;
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: hash,
      inputs: { requirement: 'x', slug: 'x' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'definition/untrusted',
  );
  assert.equal(adapter.createCalls, 0);
  await trustDefinition(engine);
  await writeWorkflow(workspace.root, `# comment only\n${stringify(definition)}`);
  const stillTrusted = await engine.listDefinitions('ws_test');
  assert.equal(stillTrusted.items[0].trusted, true);
  assert.equal(stillTrusted.items[0].definitionHash, hash);

  const changed = basicDefinition();
  changed.stages[0].prompt += ' Changed.';
  await writeWorkflow(workspace.root, changed);
  const untrusted = await engine.listDefinitions('ws_test');
  assert.equal(untrusted.items[0].trusted, false);
  assert.notEqual(untrusted.items[0].definitionHash, hash);
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: hash,
      inputs: { requirement: 'x', slug: 'x' },
      commandId: cmd(),
    }),
    (error) => {
      const code = errorCode(error);
      return code !== undefined
        && ['definition/hash-mismatch', 'definition/untrusted'].includes(code);
    },
  );
  assert.equal(adapter.createCalls, 0);

  await trustDefinition(engine);
  const current = await engine.listDefinitions('ws_test');
  const currentItem = current.items[0];
  assert.ok(currentItem.ok);
  await engine.revokeTrust({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: currentItem.definitionHash,
    commandId: cmd(),
  });
  assert.equal((await engine.listDefinitions('ws_test')).items[0].trusted, false);
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: currentItem.definitionHash,
      inputs: { requirement: 'x', slug: 'x' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'definition/untrusted',
  );
});

test('input validation and corrupted audit detection are enforced', async (t) => {
  const { workspace, engine, adapter, store } = await setup(t);
  const item = await trustDefinition(engine);
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: item.definitionHash,
      inputs: { requirement: 'x', slug: 'INVALID SLUG' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'input/invalid',
  );
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: item.definitionHash,
      inputs: { requirement: 'x', slug: 'ok', extra: 'nope' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'input/invalid',
  );
  assert.equal(adapter.createCalls, 0);
  const run = await engine.startRun({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: item.definitionHash,
    inputs: { requirement: 'x', slug: 'ok' },
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 1);
  assert.equal(engine.verifyAudit(run.run.id).ok, true);
  const state = structuredClone(store.value);
  const storedInputKeys = state.audits[run.run.id][0].payload.inputKeys;
  assert.ok(Array.isArray(storedInputKeys));
  storedInputKeys.push('tampered');
  store.value = state;
  const liveInputKeys = engine.state.audits[run.run.id][0].payload.inputKeys;
  assert.ok(Array.isArray(liveInputKeys));
  liveInputKeys.push('tampered');
  assert.equal(engine.verifyAudit(run.run.id).ok, false);
});

test('manual retry after a session creation failure reuses the preallocated id and creates the session', async (t) => {
  const { engine, adapter } = await setup(t);
  let shouldFail = true;
  adapter.hooks.beforeCreate = () => {
    if (!shouldFail) return;
    shouldFail = false;
    const error = Object.assign(new Error('temporary session create failure'), { code: 'session/create-failed' });
    throw error;
  };
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => engine.getRun(runId).run.status === 'failed', { label: 'create failure' });
  let detail = engine.getRun(runId);
  const first = detail.run.stages.design.attemptRecords[0];
  const firstFailure = first.failure;
  assert.ok(firstFailure);
  assert.equal(firstFailure.phase, 'create');
  assert.equal(detail.run.stages.design.status, 'failed');
  assert.equal(detail.actions.retry, true);
  assert.equal(detail.actions.openSession, false);
  assert.equal(adapter.sessions.size, 0);
  await engine.retryStage({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    reason: 'retry create',
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 1, { label: 'prompt after create retry' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attempts, 2);
  const second = detail.run.stages.design.attemptRecords[1];
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(adapter.sessions.size, 1);
  assert.equal(adapter.createCalls, 2);
  assert.equal(detail.run.stages.design.status, 'running');
  assert.equal(detail.actions.openSession, true);
});
