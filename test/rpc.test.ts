/**
 * RPC 层测试：方法分发完整性、HTTP 信封/状态码、以及事件中心（SSE）生命周期。
 *
 * 1. dispatchWorkflowRpc 用 switch 将公开 RPC 方法映射到 WorkflowRpcEngine 的方法并做参数校验。
 *    测试用 Proxy 生成“任何属性都是记录调用的异步函数”的引擎替身，逐一调用全部公开方法，
 *    断言每个方法都被分发（而不是落到 unknown-method），并检查 definitions.get 与
 *    definitions.validate 都属于 getDefinition 的两种入口。未知方法、非对象 params 分别以
 *    WorkflowError('request/unknown-method') 与 WorkflowError('request/invalid') 拒绝。
 * 2. createWorkflowRpcHandler 负责 HTTP 协议层：仅接受 POST + application/json；请求体上限
 *    1 MiB；JSON/JSON 形状错误返回 400；isReady()=false 返回 503；应用层 WorkflowError（如
 *    run/not-found）仍返回 HTTP 200，但信封为 { ok:false, error }；非 WorkflowError 才会 500。
 * 3. createWorkflowEventHub 管理 SSE 客户端：连接时立即发送 connected 帧，broadcast() 发送
 *    changed 帧，客户端中止（AbortSignal）或取消流时清理，close() 关闭所有连接。
 *
 * 测试不启动 HTTP 服务器：handler 直接接收标准 Request 并返回 Response，便于断言状态码与 JSON 信封。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkflowEventHub,
  createWorkflowRpcHandler,
  dispatchWorkflowRpc,
  type WorkflowRpcEngine,
} from '../src/rpc.js';
import { WorkflowError } from '../src/errors.js';

/** 错误响应的信封形状；用于断言 HTTP 200 下的应用错误仍带 ok=false 与 error.code。 */
interface RpcErrorEnvelope {
  ok: boolean;
  error: { code: string; message: string; details: Record<string, unknown> };
}

/**
 * 构造发往 RPC handler 的标准 Request：
 * - 默认 POST + application/json；可传其他 method/contentType 验证 405/415；
 * - body 为字符串时原样发送（用于构造畸形 JSON 文本），否则 JSON.stringify；
 * - body 为 undefined 时不带请求体。
 * @param method HTTP 方法。
 * @param body 请求体对象或原始字符串。
 * @param contentType Content-Type 头。
 * @returns 指向本地 RPC 路径的 Request。
 */
function request(method: string, body?: unknown, contentType = 'application/json'): Request {
  return new Request('http://localhost/api/workflow/rpc', {
    method,
    headers: { 'content-type': contentType },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

// 场景：所有公开 RPC 方法都能被 dispatch 到引擎对应方法；Proxy 替身记录每次调用的属性名与参数，
// 不需要真实引擎/持久化；随后验证未知方法与非法 params 的错误码。
test('workflow RPC dispatches every public method and returns stable error envelopes', async () => {
  const calls: Array<[PropertyKey, ...unknown[]]> = [];
  // Proxy 替身：读取任意属性都返回一个记录 [属性名, ...args] 的异步函数，
  // 从而只需调用 dispatch 即可知道映射到了哪个引擎方法。
  const engine = new Proxy({}, {
    get(_target, property) {
      return async (...args: unknown[]) => {
        calls.push([property, ...args]);
        return { called: String(property), args };
      };
    },
  }) as unknown as WorkflowRpcEngine;
  // 公开方法清单必须与 dispatchWorkflowRpc 的 switch 完整对应；
  // definitions.get 与 definitions.validate 都映射到 getDefinition。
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
    // 每次分发都必须真正触达引擎（calls 增加），否则说明映射遗漏或参数校验误拒。
    assert.ok(calls.length > before, `${method} should dispatch to the engine`);
  }
  // definitions.get 与 definitions.validate 共用 getDefinition，因此应记录 2 次调用。
  assert.equal(calls.filter(([name]) => name === 'getDefinition').length, 2);
  // 未知方法抛 WorkflowError request/unknown-method；params 不是对象（数组）抛 request/invalid。
  await assert.rejects(
    dispatchWorkflowRpc(engine, 'no.such.method', {}),
    (error: unknown) => error instanceof WorkflowError && error.code === 'request/unknown-method',
  );
  await assert.rejects(
    dispatchWorkflowRpc(engine, 'runs.get', []),
    (error: unknown) => error instanceof WorkflowError && error.code === 'request/invalid',
  );
});

// 场景：HTTP handler 的协议校验与应用错误映射。engine 替身只实现 listWorkspaces 与 getRun
// （后者抛 WorkflowError），其他方法不在本测试关心范围；logger.error 设为空操作以避免日志噪声。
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
  // 方法检查最先执行：GET 直接 405，不解析请求体。
  assert.equal((await handler(request('GET'))).status, 405);
  // Content-Type 必须是 application/json（允许带 charset 等参数，会先 split(';')）；否则 415。
  assert.equal((await handler(request('POST', {}, 'text/plain'))).status, 415);
  // 畸形 JSON → 400 request/invalid-json。
  assert.equal((await handler(request('POST', '{bad'))).status, 400);
  // {method, params} 形状校验：params 必须是对象，数组 → 400 request/invalid。
  assert.equal((await handler(request('POST', { method: 'runs.get', params: [] }))).status, 400);
  const ok = await handler(request('POST', { method: 'runs.get', params: { runId: 'r' } }));
  assert.equal(ok.status, 200);
  // 应用层 WorkflowError（run/not-found）是预期业务错误：HTTP 状态仍是 200，信封 ok=false 且带 error.code；
  // 客户端依赖信封而不是 HTTP 状态来区分业务错误。
  const bad = await ok.json() as RpcErrorEnvelope;
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'run/not-found');
  // 请求体超过 1 MiB（MAX_RPC_BODY）→ 413 request/too-large。
  const huge = await handler(request('POST', { method: 'runs.get', params: { space: 'x'.repeat(1024 * 1024 + 10) } }));
  assert.equal(huge.status, 413);
  // isReady() 返回 false 时在分发前返回 503 workflow/not-ready。
  const unavailable = await createWorkflowRpcHandler(engine, { isReady: () => false })(
    request('POST', { method: 'workspaces.list', params: {} }),
  );
  assert.equal(unavailable.status, 503);
});

// 场景：SSE 事件中心生命周期。用 AbortController 驱动 Request.signal，读取 ReadableStream 的原始帧文本，
// 断言：订阅即收到 connected 帧；broadcast 推送 changed 帧；abort 后客户端从计数中移除；close 关闭 hub。
test('the event hub broadcasts change notifications and cleans up disconnected SSE clients', async () => {
  const hub = createWorkflowEventHub();
  const controller = new AbortController();
  const req = new Request('http://localhost/api/workflow/events', { signal: controller.signal });
  const response = hub.subscribe(req);
  // 订阅响应必须是 text/event-stream 且带 UTF-8 charset。
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const body = response.body;
  assert.ok(body);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // readFrame 读取一个 enqueue 的完整 UTF-8 帧并断言流尚未结束。
  const readFrame = async (): Promise<string> => {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    assert.ok(value);
    return decoder.decode(value);
  };
  let text = await readFrame();
  // 连接建立时立即 enqueue connected 帧（标准 SSE data: ... 加空行分隔）。
  assert.match(text, /connected/);
  assert.equal(hub.clientCount(), 1);
  // broadcast 向所有客户端推送 changed 帧。
  hub.broadcast();
  text = await readFrame();
  assert.match(text, /changed/);
  // abort 事件异步通知监听器，稍等 5ms 后客户端计数应归零。
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(hub.clientCount(), 0);
  // 关闭 hub 并取消读取器，释放流资源。
  hub.close();
  await reader.cancel();
});
