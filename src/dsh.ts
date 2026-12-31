import type { SessionEvent, SessionStateLike, WorkflowLogger } from './types.js';

export interface DshAgentRef {
  readonly id: string;
  readonly session: { readonly id: string };
}

export interface DshSessionCreateRequest {
  sessionId: string;
  workspaceId?: string;
  cwd?: string;
  agentPreset?: string;
}

export interface DshModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

export interface DshSessionController {
  create(request: DshSessionCreateRequest): Promise<{ sessionId: string; agentPreset?: string }>;
  selectModel?(request: DshModelSelection & { sessionId: string }): Promise<{ selected: DshModelSelection }>;
  resolveAgent?(sessionId: string): Promise<{ agent?: DshAgentRef; error?: unknown }>;
  state(request: { sessionId: string }, signal: AbortSignal): Promise<SessionStateLike>;
  prompt(
    request: {
      requestId: string;
      sessionId: string;
      mode: 'queue' | 'steer';
      content: readonly { type: 'text'; text: string }[];
    },
    signal: AbortSignal,
  ): Promise<{ accepted: true }>;
  cancel(request: { sessionId: string }): { accepted: true };
}

export interface DshPresetRegistry {
  list(): Promise<{ id: string; broken?: string }[]>;
}

export interface DshSessionPersistence {
  stat(sessionId: string): Promise<unknown>;
}

export interface DshLiveSession {
  id?: string;
  header?: { id?: string };
  snapshotEvents(): SessionEvent[];
}

export interface DshSessions {
  get(sessionId: string): DshLiveSession | undefined;
}

export interface DshReadonlySessionData {
  snapshotEvents(): SessionEvent[];
}

export interface DshSessionData {
  open(sessionId: string, options: { mode: 'read' }): Promise<DshReadonlySessionData>;
}

export interface DshWorkingDirectory {
  get(session: { readonly id: string }): string | undefined;
  set(agent: DshAgentRef, path: string, signal: AbortSignal): Promise<unknown>;
}

export interface DshWorkspace {
  readonly id: string;
  readonly title: string;
  readonly defaultEnvironmentId: string;
  readonly sessionIds?: readonly string[];
}

export interface DshWorkspaceRegistry {
  readonly environments: { mainDirectory(environmentId: string): string };
  get(id: string): DshWorkspace | undefined;
  list(): DshWorkspace[];
}

export interface DshFetchRoute {
  path: string;
  methods: readonly ('GET' | 'HEAD' | 'POST')[];
  requestBody: 'buffered' | 'streaming';
  fetch(request: Request): Promise<Response>;
}

export interface DshConnection {
  fetch: { register(route: DshFetchRoute): () => Promise<void> };
}

export interface DshPluginContext {
  readonly sessionController: DshSessionController;
  readonly workspaceRegistry: DshWorkspaceRegistry;
  readonly connection: DshConnection;
  readonly logger?: WorkflowLogger;
  get<T = unknown>(name: string): T | undefined;
  effect(setup: () => void | (() => unknown), label?: string): void;
  on(
    event: 'session/event',
    listener: (session: DshLiveSession, event: SessionEvent) => void,
  ): () => void;
}

/** Services used by the session adapter; kept narrow so it can be tested in isolation. */
export type DshSessionAdapterContext = Pick<DshPluginContext, 'sessionController' | 'get' | 'logger'>;
