import type { WorkflowEngine } from './engine.js';
import { errorJSON, WorkflowError } from './errors.js';
import type {
  DecideGateParams,
  DefinitionDetailResult,
  DefinitionListResult,
  OpenSessionParams,
  OpenSessionResult,
  RetryStageParams,
  RevokeTrustParams,
  RunDetail,
  RunListQuery,
  RunListResult,
  RunRevisionParams,
  StartRunParams,
  TrustDefinitionParams,
  WorkflowLogger,
  WorkspaceInfo,
} from './types.js';
import { errorMessage, errorStack, isPlainObject } from './util.js';

const MAX_RPC_BODY = 1024 * 1024;

export type WorkflowRpcEngine = Pick<
  WorkflowEngine,
  | 'listWorkspaces'
  | 'listDefinitions'
  | 'getDefinition'
  | 'trustDefinition'
  | 'revokeTrust'
  | 'startRun'
  | 'listRuns'
  | 'getRun'
  | 'pauseRun'
  | 'resumeRun'
  | 'cancelRun'
  | 'retryStage'
  | 'approveGate'
  | 'rejectGate'
  | 'openSession'
  | 'verifyAudit'
>;

export interface WorkflowRpcHandlerOptions {
  logger?: WorkflowLogger;
  isReady?: () => boolean;
}

type RpcParams = Record<string, unknown>;

function readParams(value: unknown): RpcParams {
  if (!isPlainObject(value)) throw new WorkflowError('request/invalid', 'params must be an object');
  return value;
}

function readString(params: RpcParams, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') {
    throw new WorkflowError('request/invalid', `${key} must be a string`);
  }
  return value;
}

function readOptionalString(params: RpcParams, key: string): string | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new WorkflowError('request/invalid', `${key} must be a string`);
  }
  return value;
}

function readInteger(params: RpcParams, key: string): number {
  const value = params[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new WorkflowError('request/invalid', `${key} must be an integer`);
  }
  return value;
}

function readOptionalInteger(params: RpcParams, key: string): number | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new WorkflowError('request/invalid', `${key} must be an integer`);
  }
  return value;
}

function readOptionalStringMap(params: RpcParams, key: string): Record<string, string> | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    throw new WorkflowError('request/invalid', `${key} must be an object of strings`);
  }
  const result: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      throw new WorkflowError('request/invalid', `${key}.${name} must be a string`);
    }
    result[name] = item;
  }
  return result;
}

function readTrustParams(params: RpcParams): TrustDefinitionParams {
  const workspaceId = readString(params, 'workspaceId');
  const definitionId = readString(params, 'definitionId');
  const commandId = readString(params, 'commandId');
  const expectedDefinitionHash = readOptionalString(params, 'expectedDefinitionHash');
  return {
    workspaceId,
    definitionId,
    commandId,
    ...(expectedDefinitionHash === undefined ? {} : { expectedDefinitionHash }),
  };
}

function readRevokeTrustParams(params: RpcParams): RevokeTrustParams {
  const workspaceId = readString(params, 'workspaceId');
  const definitionId = readString(params, 'definitionId');
  const commandId = readString(params, 'commandId');
  const expectedDefinitionHash = readOptionalString(params, 'expectedDefinitionHash');
  return {
    workspaceId,
    definitionId,
    commandId,
    ...(expectedDefinitionHash === undefined ? {} : { expectedDefinitionHash }),
  };
}

function readStartRunParams(params: RpcParams): StartRunParams {
  const workspaceId = readString(params, 'workspaceId');
  const definitionId = readString(params, 'definitionId');
  const commandId = readString(params, 'commandId');
  const expectedDefinitionHash = readOptionalString(params, 'expectedDefinitionHash');
  const inputs = readOptionalStringMap(params, 'inputs');
  return {
    workspaceId,
    definitionId,
    commandId,
    ...(expectedDefinitionHash === undefined ? {} : { expectedDefinitionHash }),
    ...(inputs === undefined ? {} : { inputs }),
  };
}

function readRunRevisionParams(params: RpcParams): RunRevisionParams {
  const runId = readString(params, 'runId');
  const commandId = readString(params, 'commandId');
  const expectedRevision = readInteger(params, 'expectedRevision');
  const workspaceId = readOptionalString(params, 'workspaceId');
  return {
    runId,
    commandId,
    expectedRevision,
    ...(workspaceId === undefined ? {} : { workspaceId }),
  };
}

function readRetryStageParams(params: RpcParams): RetryStageParams {
  const base = readRunRevisionParams(params);
  const reason = readString(params, 'reason');
  const targetAttempt = readOptionalInteger(params, 'targetAttempt');
  return {
    ...base,
    reason,
    ...(targetAttempt === undefined ? {} : { targetAttempt }),
  };
}

function readDecideGateParams(params: RpcParams): DecideGateParams {
  const base = readRunRevisionParams(params);
  const gateIndex = readOptionalInteger(params, 'gateIndex');
  const gateEvaluationId = readOptionalString(params, 'gateEvaluationId');
  const feedback = readOptionalString(params, 'feedback');
  return {
    ...base,
    ...(gateIndex === undefined ? {} : { gateIndex }),
    ...(gateEvaluationId === undefined ? {} : { gateEvaluationId }),
    ...(feedback === undefined ? {} : { feedback }),
  };
}

function readOpenSessionParams(params: RpcParams): OpenSessionParams {
  const runId = readString(params, 'runId');
  const stageId = readString(params, 'stageId');
  const sessionId = readOptionalString(params, 'sessionId');
  return {
    runId,
    stageId,
    ...(sessionId === undefined ? {} : { sessionId }),
  };
}

export function createWorkflowRpcHandler(
  engine: WorkflowRpcEngine,
  { logger = console, isReady = () => true }: WorkflowRpcHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') return new Response('content type must be application/json', { status: 415 });
    let text: string;
    try {
      text = await request.text();
    } catch (error) {
      return Response.json(
        { ok: false, error: { code: 'request/read-failed', message: errorMessage(error), details: {} } },
        { status: 400 },
      );
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_RPC_BODY) {
      return Response.json(
        { ok: false, error: { code: 'request/too-large', message: 'Request body exceeds 1 MiB', details: {} } },
        { status: 413 },
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch (error) {
      return Response.json(
        { ok: false, error: { code: 'request/invalid-json', message: errorMessage(error), details: {} } },
        { status: 400 },
      );
    }
    if (!isPlainObject(body) || typeof body.method !== 'string' || (body.params !== undefined && !isPlainObject(body.params))) {
      return Response.json(
        { ok: false, error: { code: 'request/invalid', message: 'Expected { method, params }', details: {} } },
        { status: 400 },
      );
    }
    if (!isReady()) {
      return Response.json(
        { ok: false, error: { code: 'workflow/not-ready', message: 'Workflow engine is not ready', details: {} } },
        { status: 503 },
      );
    }
    const method = body.method;
    try {
      const value = await dispatchWorkflowRpc(engine, method, body.params ?? {});
      return Response.json({ ok: true, value });
    } catch (error) {
      if (!(error instanceof WorkflowError)) {
        logger.error?.(`workflow: RPC ${method} failed: ${errorStack(error)}`);
      }
      const status = error instanceof WorkflowError ? 200 : 500;
      return Response.json({ ok: false, error: errorJSON(error) }, { status });
    }
  };
}

export async function dispatchWorkflowRpc(
  engine: WorkflowRpcEngine,
  method: string,
  rawParams: unknown,
): Promise<unknown> {
  const params = readParams(rawParams);
  switch (method) {
    case 'workspaces.list':
      return { items: await engine.listWorkspaces() } satisfies { items: WorkspaceInfo[] };
    case 'definitions.list': {
      const workspaceId = readString(params, 'workspaceId');
      return engine.listDefinitions(workspaceId) satisfies Promise<DefinitionListResult>;
    }
    case 'definitions.get':
    case 'definitions.validate': {
      const workspaceId = readString(params, 'workspaceId');
      const definitionId = readString(params, 'definitionId');
      return engine.getDefinition(workspaceId, definitionId) satisfies Promise<DefinitionDetailResult>;
    }
    case 'definitions.trust':
      return engine.trustDefinition(readTrustParams(params)) satisfies Promise<DefinitionDetailResult>;
    case 'definitions.revokeTrust':
      return engine.revokeTrust(readRevokeTrustParams(params)) satisfies Promise<DefinitionDetailResult>;
    case 'runs.start':
      return engine.startRun(readStartRunParams(params)) satisfies Promise<RunDetail>;
    case 'runs.list': {
      const workspaceId = readOptionalString(params, 'workspaceId');
      const query: RunListQuery = workspaceId === undefined ? {} : { workspaceId };
      return engine.listRuns(query) satisfies RunListResult;
    }
    case 'runs.get':
      return engine.getRun(readString(params, 'runId')) satisfies RunDetail;
    case 'runs.pause':
      return engine.pauseRun(readRunRevisionParams(params)) satisfies Promise<RunDetail>;
    case 'runs.resume':
      return engine.resumeRun(readRunRevisionParams(params)) satisfies Promise<RunDetail>;
    case 'runs.cancel':
      return engine.cancelRun(readRunRevisionParams(params)) satisfies Promise<RunDetail>;
    case 'stages.retry':
      return engine.retryStage(readRetryStageParams(params)) satisfies Promise<RunDetail>;
    case 'gates.approve':
      return engine.approveGate(readDecideGateParams(params)) satisfies Promise<RunDetail>;
    case 'gates.reject':
      return engine.rejectGate(readDecideGateParams(params)) satisfies Promise<RunDetail>;
    case 'sessions.open':
      return engine.openSession(readOpenSessionParams(params)) satisfies Promise<OpenSessionResult>;
    case 'audit.verify':
      return engine.verifyAudit(readString(params, 'runId'));
    default:
      throw new WorkflowError('request/unknown-method', `Unknown workflow method: ${method}`);
  }
}

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>;
}

export interface WorkflowEventHub {
  broadcast(): void;
  subscribe(request: Request): Response;
  close(): void;
  clientCount(): number;
}

export function createWorkflowEventHub(): WorkflowEventHub {
  const clients = new Set<SseClient>();
  const encoder = new TextEncoder();
  let closed = false;

  function broadcast(): void {
    if (closed) return;
    const frame = encoder.encode(`data: ${JSON.stringify({ type: 'changed' })}\n\n`);
    for (const client of clients) {
      try {
        client.controller.enqueue(frame);
      } catch {
        clients.delete(client);
      }
    }
  }

  function subscribe(request: Request): Response {
    let heartbeat: NodeJS.Timeout | null = null;
    let client: SseClient | undefined;
    const cleanup = (): void => {
      if (!client) return;
      clients.delete(client);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        client = { controller };
        clients.add(client);
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'connected' })}\n\n`));
        } catch { /* client vanished before opening */ }
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: heartbeat ${Date.now()}\n\n`));
          } catch {
            cleanup();
          }
        }, 15000);
        heartbeat.unref?.();
        request.signal.addEventListener('abort', () => {
          cleanup();
          try { controller.close(); } catch { /* already closed */ }
        }, { once: true });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  }

  function close(): void {
    closed = true;
    for (const client of clients) {
      try { client.controller.close(); } catch { /* already closed */ }
    }
    clients.clear();
  }

  return { broadcast, subscribe, close, clientCount: () => clients.size };
}
