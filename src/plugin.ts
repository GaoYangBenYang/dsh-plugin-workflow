import os from 'node:os';
import path from 'node:path';
import type { DshPluginContext, DshWorkspace, DshWorkspaceRegistry } from './dsh.js';
import { WorkflowEngine } from './engine.js';
import { GateRunner } from './gate-runner.js';
import { DshSessionAdapter } from './session-adapter.js';
import { createWorkflowEventHub, createWorkflowRpcHandler } from './rpc.js';
import { FileStore } from './store.js';
import type { WorkflowConfig, WorkflowLogger, WorkspaceInfo } from './types.js';
import { errorStack } from './util.js';

export const inject = ['connection', 'sessionController', 'workspaceRegistry', 'sessionData'];

interface WorkspaceFacade {
  resolveWorkspace(id: string): WorkspaceInfo | undefined;
  listWorkspaces(): WorkspaceInfo[];
}

function workspaceFacade(registry: DshWorkspaceRegistry): WorkspaceFacade {
  return {
    resolveWorkspace(id: string): WorkspaceInfo | undefined {
      const workspace = registry.get(id);
      if (!workspace) return undefined;
      const root = registry.environments.mainDirectory(workspace.defaultEnvironmentId);
      return { id: workspace.id, title: workspace.title, root };
    },
    listWorkspaces(): WorkspaceInfo[] {
      return registry.list().map((workspace: DshWorkspace) => ({
        id: workspace.id,
        title: workspace.title,
        root: registry.environments.mainDirectory(workspace.defaultEnvironmentId),
        sessionCount: workspace.sessionIds?.length ?? 0,
      }));
    },
  };
}

export function apply(ctx: DshPluginContext, config: WorkflowConfig = {}): void {
  const logger: WorkflowLogger = ctx.logger ?? console;
  const stateDir = config.stateDir
    ? path.resolve(config.stateDir)
    : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'dsh-plugin-workflow');
  const store = new FileStore(path.join(stateDir, 'state.json'), {
    warn: (message: string) => logger.warn?.(`workflow: ${message}`),
  });
  const adapter = new DshSessionAdapter(ctx, { logger });
  const gateOutputBytes = typeof config.gateOutputBytes === 'number' && Number.isSafeInteger(config.gateOutputBytes)
    ? config.gateOutputBytes
    : 64 * 1024;
  const gateRunner = new GateRunner({ maxOutputBytes: gateOutputBytes });
  const workspaces = workspaceFacade(ctx.workspaceRegistry);
  const eventHub = createWorkflowEventHub();
  let ready = false;
  let initError: unknown = null;
  const engine = new WorkflowEngine({
    store,
    adapter,
    gateRunner,
    resolveWorkspace: workspaces.resolveWorkspace,
    listWorkspaces: workspaces.listWorkspaces,
    logger,
    config,
    onChange: () => eventHub.broadcast(),
  });

  const rpcHandler = createWorkflowRpcHandler(engine, {
    logger,
    isReady: () => ready && initError === null,
  });
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/workflow/rpc',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: rpcHandler,
  }), 'workflow: authenticated RPC route');
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/workflow/events',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      if (!ready || initError !== null) return new Response('workflow unavailable', { status: 503 });
      return eventHub.subscribe(request);
    },
  }), 'workflow: authenticated event stream');
  ctx.on('session/event', (session, event) => {
    engine.handleSessionEvent(session, event);
  });
  ctx.effect(() => () => {
    eventHub.close();
    engine.dispose();
  }, 'workflow: engine lifetime');

  engine.init().then(
    () => {
      ready = true;
    },
    (error: unknown) => {
      initError = error;
      logger.error?.(`workflow: failed to initialize: ${errorStack(error)}`);
    },
  );
}
