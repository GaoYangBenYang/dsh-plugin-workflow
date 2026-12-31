import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  DshAgentRef,
  DshLiveSession,
  DshModelSelection,
  DshSessionAdapterContext,
  DshSessionController,
  DshSessionCreateRequest,
} from '../src/dsh.js';
import { DshSessionAdapter, isSessionStableIdle } from '../src/session-adapter.js';

interface RecordedCalls {
  create: DshSessionCreateRequest[];
  selectModel: Array<DshModelSelection & { sessionId: string }>;
  setCwd: string[];
}

function makeContext(): {
  ctx: DshSessionAdapterContext;
  calls: RecordedCalls;
  sessions: Map<string, DshLiveSession>;
} {
  const calls: RecordedCalls = { create: [], selectModel: [], setCwd: [] };
  const sessions = new Map<string, DshLiveSession>();
  const agent: DshAgentRef = { id: 'ses_test', session: { id: 'ses_test' } };
  let currentCwd = '/workspace';
  const sessionController: DshSessionController = {
    async create(request) {
      calls.create.push(request);
      sessions.set(request.sessionId, { id: request.sessionId, snapshotEvents: () => [] });
      return { sessionId: request.sessionId };
    },
    async selectModel(request) {
      calls.selectModel.push(request);
      return { selected: request };
    },
    async resolveAgent(sessionId) {
      if (sessionId !== 'ses_test') return { error: Object.assign(new Error('not found'), { code: 'session/not-found' }) };
      return { agent };
    },
    async prompt() {
      return { accepted: true };
    },
    async state() {
      return { active: false, running: false, queue: null, pendingInput: [] };
    },
    cancel() {
      return { accepted: true };
    },
  };
  const ctx: DshSessionAdapterContext = {
    sessionController,
    get<T = unknown>(name: string): T | undefined {
      if (name === 'sessions') {
        return { get: (id: string) => sessions.get(id) } as unknown as T;
      }
      if (name === 'workingDirectory') {
        return {
          get: () => currentCwd,
          async set(_agent: DshAgentRef, target: string): Promise<void> {
            calls.setCwd.push(target);
            currentCwd = target;
          },
        } as unknown as T;
      }
      return undefined;
    },
  };
  return { ctx, calls, sessions };
}

test('session adapter passes exactly one location argument and applies a stage subdirectory separately', async () => {
  const { ctx, calls, sessions } = makeContext();
  const adapter = new DshSessionAdapter(ctx, { logger: { warn() {} } });
  await adapter.create({
    sessionId: 'ses_test',
    workspaceId: 'ws_test',
    cwd: '/workspace/sub',
    agentPreset: 'standard',
    model: { provider: 'p', model: 'm' },
  });
  assert.deepEqual(calls.create, [{
    sessionId: 'ses_test', workspaceId: 'ws_test', agentPreset: 'standard',
  }]);
  assert.equal('cwd' in calls.create[0], false);
  assert.deepEqual(calls.selectModel, [{
    sessionId: 'ses_test', provider: 'p', model: 'm',
  }]);
  await adapter.ensureCwd('ses_test', '/workspace/sub');
  assert.deepEqual(calls.setCwd, ['/workspace/sub']);
  await adapter.ensureCwd('ses_test', '/workspace/sub');
  assert.equal(calls.setCwd.length, 1, 'same directory is a no-op');
  assert.equal(sessions.has('ses_test'), true);

  // A cwd-only creation path remains supported when no Workspace is supplied.
  await adapter.create({ sessionId: 'ses_other', cwd: '/workspace/sub' });
  assert.deepEqual(calls.create.at(-1), { sessionId: 'ses_other', cwd: '/workspace/sub' });
});

test('stable idle accepts a live idle Agent and rejects queued, pending, or running sessions', () => {
  assert.equal(isSessionStableIdle({ active: true, running: false, queue: [], pendingInput: [] }), true);
  assert.equal(isSessionStableIdle({ active: false, running: false, queue: null, pendingInput: [] }), true);
  assert.equal(isSessionStableIdle({ active: true, running: true, queue: [], pendingInput: [] }), false);
  assert.equal(isSessionStableIdle({ active: true, running: false, queue: [{}], pendingInput: [] }), false);
  assert.equal(isSessionStableIdle({ active: true, running: false, queue: [], pendingInput: ['approval'] }), false);
  assert.equal(isSessionStableIdle(null), false);
});
