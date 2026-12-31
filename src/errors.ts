import type { SerializedWorkflowError } from './types.js';

export class WorkflowError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    this.details = details;
  }

  toJSON(): SerializedWorkflowError {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function errorJSON(error: unknown): SerializedWorkflowError {
  if (error instanceof WorkflowError) return error.toJSON();
  return {
    code: 'internal/error',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  };
}

export function fail(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new WorkflowError(code, message, details);
}
