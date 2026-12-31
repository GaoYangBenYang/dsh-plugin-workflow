import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { WorkflowError } from './errors.js';
import type { Clock, StoreState, WorkflowStore } from './types.js';
import { errorCode, errorMessage, isPlainObject } from './util.js';

export function emptyState(): StoreState {
  return {
    schemaVersion: 1,
    runs: {},
    audits: {},
    commands: {},
    trusts: {},
    workspaceAudits: {},
  };
}

function parseStoredState(value: unknown): StoreState {
  if (!isPlainObject(value) || value.schemaVersion !== 1) {
    throw new Error('unsupported workflow store schemaVersion');
  }
  const initial = emptyState();
  const readObject = <T>(key: keyof StoreState): Record<string, T> => {
    const candidate = value[key];
    return isPlainObject(candidate) ? (candidate as Record<string, T>) : (initial[key] as Record<string, T>);
  };
  return {
    schemaVersion: 1,
    runs: readObject('runs'),
    audits: readObject('audits'),
    commands: readObject('commands'),
    trusts: readObject('trusts'),
    workspaceAudits: readObject('workspaceAudits'),
  };
}

export class MemoryStore implements WorkflowStore {
  value: StoreState;
  saves = 0;

  constructor(initial: StoreState = emptyState()) {
    this.value = structuredClone(initial);
  }

  async load(): Promise<StoreState> {
    return structuredClone(this.value);
  }

  async save(state: StoreState): Promise<void> {
    this.value = structuredClone(state);
    this.saves += 1;
  }
}

export class FileStore implements WorkflowStore {
  readonly file: string;
  private readonly warn: (message: string) => void;

  constructor(file: string, options: { warn?: (message: string) => void } = {}) {
    this.file = file;
    this.warn = options.warn ?? (() => {});
  }

  async load(): Promise<StoreState> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return emptyState();
      throw error;
    }
    try {
      return parseStoredState(JSON.parse(text) as unknown);
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      await rename(this.file, backup).catch(() => {});
      this.warn(`workflow store was unreadable and moved to ${backup}: ${errorMessage(error)}`);
      return emptyState();
    }
  }

  async save(state: StoreState): Promise<void> {
    const dir = path.dirname(this.file);
    await mkdir(dir, { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(temp, 'w');
    try {
      await handle.writeFile(JSON.stringify(state, null, 2), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true });
      throw new WorkflowError('store/write-failed', `Could not commit workflow store: ${errorMessage(error)}`);
    }
  }
}

export class AsyncMutex {
  #tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimeout(callback: () => void, ms: number): NodeJS.Timeout {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  }

  clearTimeout(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout);
  }
}
