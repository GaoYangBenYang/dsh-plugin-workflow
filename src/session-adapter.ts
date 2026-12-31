import path from 'node:path';
import type {
  DshAgentRef, DshPresetRegistry, DshSessionAdapterContext, DshSessionController, DshSessionData,
  DshSessionPersistence, DshSessions, DshWorkingDirectory,
} from './dsh.js';
import type {
  CreateSessionRequest, ModelOverride, PromptSessionRequest, SessionAdapter, SessionEvent,
  SessionStateLike, WorkflowLogger,
} from './types.js';
import { errorCode, errorMessage } from './util.js';

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const block = part as { type?: unknown; text?: unknown };
        if (block.type === 'text' && typeof block.text === 'string') return block.text;
      }
      return '';
    })
    .join('\n');
}

export function extractUserMessageText(event: SessionEvent | null | undefined): string {
  if (!event || event.type !== 'user/message') return '';
  const data = event.data ?? {};
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  return blockText(message.content ?? data.content);
}

export function findAttemptPrompt(
  events: readonly SessionEvent[],
  baselineSeq: number,
  marker: string,
): SessionEvent | null {
  return events.find((event) => event.seq > baselineSeq && extractUserMessageText(event).includes(marker)) ?? null;
}

export interface AttemptEventAnalysis {
  taskEvent: SessionEvent | null;
  turnStart: SessionEvent | null;
  turnEnd: SessionEvent | null;
  reason: { kind?: string; [key: string]: unknown } | null;
}

/**
 * Correlate a prompt marker with the next turn that actually started after the
 * dispatch baseline. `turn/end` never counts unless it belongs to that turn and
 * arrives after the task message.
 */
export function analyzeAttemptEvents(
  events: readonly SessionEvent[],
  baselineSeq: number,
  marker: string,
): AttemptEventAnalysis {
  const taskEvent = findAttemptPrompt(events, baselineSeq, marker);
  const result: AttemptEventAnalysis = {
    taskEvent,
    turnStart: null,
    turnEnd: null,
    reason: null,
  };
  if (!taskEvent) return result;
  const turnStart = events.find((event) => event.type === 'turn/start' && event.seq > baselineSeq);
  if (!turnStart) return result;
  result.turnStart = turnStart;
  const turn = turnStart.data?.turn;
  const turnEnd = events.find(
    (event) => event.type === 'turn/end'
      && event.seq > Math.max(baselineSeq, taskEvent.seq)
      && event.data?.turn === turn,
  );
  if (!turnEnd) return result;
  result.turnEnd = turnEnd;
  result.reason = turnEnd.data?.reason ?? null;
  return result;
}

export function isSessionStableIdle(state: SessionStateLike | null | undefined): boolean {
  if (!state) return false;
  const queueEmpty = state.queue === null || state.queue === undefined || state.queue.length === 0;
  const pendingEmpty = !state.pendingInput || state.pendingInput.length === 0;
  // DSH reports `active: true` for every live Agent, including an idle one.
  // The stable-idle condition is driver quiescence plus an empty inbox;
  // a cold Session reports active=false and satisfies it as well.
  return state.running === false && queueEmpty && pendingEmpty;
}

export interface DshSessionAdapterOptions {
  logger?: WorkflowLogger;
}

export class DshSessionAdapter implements SessionAdapter {
  readonly ctx: DshSessionAdapterContext;
  readonly logger: WorkflowLogger;
  readonly controller: DshSessionController;
  readonly supportsModelOverride: boolean;

  constructor(ctx: DshSessionAdapterContext, { logger }: DshSessionAdapterOptions = {}) {
    this.ctx = ctx;
    this.logger = logger ?? ctx.logger ?? console;
    this.controller = ctx.sessionController;
    this.supportsModelOverride = typeof this.controller.selectModel === 'function';
  }

  async checkPreset(id: string): Promise<boolean> {
    const registry = this.ctx.get<DshPresetRegistry>('agentPresets');
    if (!registry || typeof registry.list !== 'function') return false;
    const presets = await registry.list();
    const found = presets.find((preset) => preset.id === id);
    return Boolean(found && !found.broken);
  }

  async hasSession(sessionId: string): Promise<boolean> {
    const live = this.ctx.get<DshSessions>('sessions')?.get(sessionId);
    if (live) return true;
    const persistence = this.ctx.get<DshSessionPersistence>('sessionPersistence');
    if (persistence && typeof persistence.stat === 'function') {
      try {
        return Boolean(await persistence.stat(sessionId));
      } catch (error) {
        if (/not.?found/i.test(`${errorCode(error) ?? ''} ${errorMessage(error)}`)) return false;
        throw error;
      }
    }
    try {
      await this.controller.state({ sessionId }, new AbortController().signal);
      return true;
    } catch {
      return false;
    }
  }

  async readEvents(sessionId: string): Promise<SessionEvent[]> {
    const live = this.ctx.get<DshSessions>('sessions')?.get(sessionId);
    if (live) return live.snapshotEvents();
    const dataService = this.ctx.get<DshSessionData>('sessionData');
    if (dataService && typeof dataService.open === 'function') {
      const data = await dataService.open(sessionId, { mode: 'read' });
      return data.snapshotEvents();
    }
    throw new Error('Neither live Session data nor the Session Data service is available');
  }

  async getState(sessionId: string): Promise<SessionStateLike> {
    return this.controller.state({ sessionId }, new AbortController().signal);
  }

  async create({ sessionId, workspaceId, cwd, agentPreset, model }: CreateSessionRequest): Promise<{ sessionId?: string; agentPreset?: string }> {
    const request: { sessionId: string; workspaceId?: string; cwd?: string; agentPreset?: string } = { sessionId };
    // DSH 0.4.0-rc.1 accepts exactly one of workspaceId or cwd. When attached
    // to a Workspace the session starts at its root; a stage subdirectory is
    // applied below through the dedicated Working Directory service.
    if (workspaceId !== undefined) request.workspaceId = workspaceId;
    else if (cwd !== undefined) request.cwd = cwd;
    if (agentPreset !== undefined) request.agentPreset = agentPreset;
    const created = await this.controller.create(request);
    if (model && this.supportsModelOverride && this.controller.selectModel) {
      await this.controller.selectModel({ sessionId, ...model });
    }
    return created;
  }

  /**
   * Ensure a stage session works in its declared directory. A session created
   * through workspaceId starts at the workspace root; moving a still-blank
   * session through the Working Directory service keeps it attached there.
   */
  async ensureCwd(sessionId: string, cwd: string | null | undefined): Promise<void> {
    if (!cwd) return;
    const workingDirectory = this.ctx.get<DshWorkingDirectory>('workingDirectory');
    if (!workingDirectory || typeof workingDirectory.set !== 'function') {
      throw new Error('The Working Directory service is unavailable; cannot apply the stage cwd');
    }
    if (typeof this.controller.resolveAgent !== 'function') {
      throw new Error('SessionController.resolveAgent is unavailable; cannot apply the stage cwd');
    }
    const resolved = await this.controller.resolveAgent(sessionId);
    if (resolved.error !== undefined || !resolved.agent) throw resolved.error ?? new Error('Stage session is unavailable');
    const agent: DshAgentRef = resolved.agent;
    const current = typeof workingDirectory.get === 'function' ? workingDirectory.get(agent.session) : undefined;
    if (current && path.resolve(current) === path.resolve(cwd)) return;
    const events = await this.readEvents(sessionId);
    if (events.some((event) => event.type === 'user/message')) {
      if (current && path.resolve(current) !== path.resolve(cwd)) {
        throw new Error(`Stage session ${sessionId} already started in ${current}, not ${cwd}`);
      }
      return;
    }
    await workingDirectory.set(agent, cwd, new AbortController().signal);
  }

  /**
   * Re-apply a configured model only while a session is still blank. This closes
   * the crash window between session creation and model selection.
   */
  async ensureModel(sessionId: string, model: ModelOverride | undefined): Promise<void> {
    if (!model || !this.supportsModelOverride || !this.controller.selectModel) return;
    const events = await this.readEvents(sessionId);
    if (events.some((event) => event.type === 'user/message')) return;
    await this.controller.selectModel({ sessionId, ...model });
  }

  async prompt({ sessionId, requestId, text }: PromptSessionRequest): Promise<{ accepted: true }> {
    return this.controller.prompt(
      {
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
      new AbortController().signal,
    );
  }

  async cancel(sessionId: string): Promise<{ accepted: true }> {
    return this.controller.cancel({ sessionId });
  }
}
