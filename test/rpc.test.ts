import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkflowEventHub,
  createWorkflowRpcHandler,
  dispatchWorkflowRpc,
  type WorkflowRpcEngine,
} from '../src/rpc.js';
import { WorkflowError } from '../src/errors.js';

interface RpcErrorEnvelope {
  ok: boolean;
  error: { code: string; message: string; details: Record<string, unknown> };
}

function request(method: string, body?: unknown, contentType = 'application/json'): Request {
  return new Request('http://localhost/api/workflow/rpc', {
    method,
    headers: { 'content-type': contentType },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

test('workflow RPC dispatches every public method and returns stable error envelopes', async () => {
  const calls: Array<[PropertyKey, ...unknown[]]> = [];
  const engine = new Proxy({}, {
    get(_target, property) {
      return async (...args: unknown[]) => {
        calls.push([property, ...args]);
        return { called: String(property), args };
      };
    },
  }) as unknown as WorkflowRpcEngine;
  const methods: Array<[string, Record<string, unknown>]> = [
    ['workspaces.list', {}],
    ['definitions.list', { workspaceId: 'w' }],
    ['definitions.get', { workspaceId: 'w', definitionId: 'd' }],
    ['definitions.validate', { workspaceId: 'w', definitionId: 'd' }],
    ['definitions.trust', { workspaceId: 'w', definitionId: 'd', expectedDefinitionHash: 'h', commandId: 'c' }],
    ['definitions.revokeTrust', { workspaceId: 'w', definitionId: 'd', commandId: 'c' }],
    ['runs.start', { workspaceId: 'w', definitionId: 'd', inputs: {}, commandId: 'c' }],
    ['runs.list', { workspaceId: 'w' }],
    ['runs.get', { runId: 'r' }],
    ['runs.pause', { runId: 'r', expectedRevision: 1, commandId: 'c' }],
    ['runs.resume', { runId: 'r', expectedRevision: 1, commandId: 'c' }],
    ['runs.cancel', { runId: 'r', expectedRevision: 1, commandId: 'c' }],
    ['stages.retry', { runId: 'r', expectedRevision: 1, reason: 'x', commandId: 'c' }],
    ['gates.approve', { runId: 'r', expectedRevision: 1, commandId: 'c' }],
    ['gates.reject', { runId: 'r', expectedRevision: 1, commandId: 'c' }],
    ['sessions.open', { runId: 'r', stageId: 's' }],
    ['audit.verify', { runId: 'r' }],
  ];
  for (const [method, params] of methods) {
    const before = calls.length;
    await dispatchWorkflowRpc(engine, method, params);
    assert.ok(calls.length > before, `${method} should dispatch to the engine`);
  }
  assert.equal(calls.filter(([name]) => name === 'getDefinition').length, 2);
  await assert.rejects(
    dispatchWorkflowRpc(engine, 'no.such.method', {}),
    (error: unknown) => error instanceof WorkflowError && error.code === 'request/unknown-method',
  );
  await assert.rejects(
    dispatchWorkflowRpc(engine, 'runs.get', []),
    (error: unknown) => error instanceof WorkflowError && error.code === 'request/invalid',
  );
});

test('the RPC handler enforces method, content type, size, JSON shape, and application errors', async () => {
  const engine = {
    async listWorkspaces() {
      return { items: [] };
    },
    async getRun(): Promise<never> {
      throw new WorkflowError('run/not-found', 'Unknown run', { runId: 'r' });
    },
  } as unknown as WorkflowRpcEngine;
  const handler = createWorkflowRpcHandler(engine, { logger: { error() {} } });
  assert.equal((await handler(request('GET'))).status, 405);
  assert.equal((await handler(request('POST', {}, 'text/plain'))).status, 415);
  assert.equal((await handler(request('POST', '{bad'))).status, 400);
  assert.equal((await handler(request('POST', { method: 'runs.get', params: [] }))).status, 400);
  const ok = await handler(request('POST', { method: 'runs.get', params: { runId: 'r' } }));
  assert.equal(ok.status, 200);
  const bad = await ok.json() as RpcErrorEnvelope;
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'run/not-found');
  const huge = await handler(request('POST', { method: 'runs.get', params: { space: 'x'.repeat(1024 * 1024 + 10) } }));
  assert.equal(huge.status, 413);
  const unavailable = await createWorkflowRpcHandler(engine, { isReady: () => false })(
    request('POST', { method: 'workspaces.list', params: {} }),
  );
  assert.equal(unavailable.status, 503);
});

test('the event hub broadcasts change notifications and cleans up disconnected SSE clients', async () => {
  const hub = createWorkflowEventHub();
  const controller = new AbortController();
  const req = new Request('http://localhost/api/workflow/events', { signal: controller.signal });
  const response = hub.subscribe(req);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const body = response.body;
  assert.ok(body);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const readFrame = async (): Promise<string> => {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    assert.ok(value);
    return decoder.decode(value);
  };
  let text = await readFrame();
  assert.match(text, /connected/);
  assert.equal(hub.clientCount(), 1);
  hub.broadcast();
  text = await readFrame();
  assert.match(text, /changed/);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(hub.clientCount(), 0);
  hub.close();
  await reader.cancel();
});
