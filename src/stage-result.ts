import { readFile } from 'node:fs/promises';
import { normalizeRelativePath, resolveInsideWorkspace, validateJsonSchema, type JsonSchemaValidation } from './files.js';
import type { JsonObject, StageResultV1, ValidationIssue } from './types.js';
import { errorMessage, isPlainObject, sha256 } from './util.js';

const KEYS = new Set(['schemaVersion', 'status', 'summary', 'artifacts', 'commits', 'openIssues', 'requestedReview']);
const REQUIRED = ['schemaVersion', 'status', 'summary', 'artifacts', 'openIssues'];

export type StageResultShapeResult =
  | { ok: true; value: StageResultV1 }
  | { ok: false; errors: ValidationIssue[] };

export type StageResultFileResult =
  | { ok: true; value: StageResultV1; bytes: number; sha256: string; workspaceRoot: string; path: string }
  | { ok: false; errors: ValidationIssue[] };

export function validateStageResultShape(value: unknown, _workspaceRoot?: string): StageResultShapeResult {
  const errors: ValidationIssue[] = [];
  const error = (code: string, at: string, message: string): void => {
    errors.push({ code, path: at, message });
  };
  if (!isPlainObject(value)) {
    error('schema/type-mismatch', '/', 'Stage Result must be a JSON object');
    return { ok: false, errors };
  }
  for (const key of Object.keys(value)) {
    if (!KEYS.has(key)) error('schema/unknown-field', `/${key}`, `Unknown field: ${key}`);
  }
  for (const key of REQUIRED) {
    if (!(key in value)) error('schema/missing-field', `/${key}`, `Missing required field: ${key}`);
  }
  if ('schemaVersion' in value && value.schemaVersion !== 1) {
    error('schema/type-mismatch', '/schemaVersion', 'schemaVersion must be 1');
  }
  if ('status' in value && !['success', 'partial', 'blocked'].includes(String(value.status))) {
    error('schema/type-mismatch', '/status', 'status must be success, partial, or blocked');
  }
  if ('summary' in value) {
    if (typeof value.summary !== 'string' || value.summary.length === 0) {
      error('schema/type-mismatch', '/summary', 'summary must be a non-empty string');
    } else if (value.summary.length > 16000) {
      error('schema/too-long', '/summary', 'summary must be at most 16,000 characters');
    }
  }
  const arrays = ['artifacts', 'commits', 'openIssues', 'requestedReview'];
  for (const key of arrays) {
    if (!(key in value)) continue;
    const list = value[key];
    if (!Array.isArray(list)) {
      error('schema/type-mismatch', `/${key}`, `${key} must be an array`);
      continue;
    }
    if (list.length > 256) {
      error('schema/too-long', `/${key}`, `${key} must have at most 256 entries`);
    }
    for (let index = 0; index < list.length; index += 1) {
      const item: unknown = list[index];
      const pointer = `/${key}/${index}`;
      if (typeof item !== 'string' || item.length === 0 || item.length > 4000) {
        error('schema/type-mismatch', pointer, 'Entries must be non-empty strings of at most 4,000 characters');
        continue;
      }
      if (key === 'artifacts') {
        try {
          normalizeRelativePath(item, { allowDot: false });
        } catch (cause) {
          error('path/outside-workspace', pointer, errorMessage(cause));
        }
      } else if (key === 'commits' && !/^[0-9a-f]{7,64}$/.test(item)) {
        error('schema/type-mismatch', pointer, 'Commit entries must be 7–64 lowercase hexadecimal characters');
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as StageResultV1 };
}

export async function validateStageResultFile(
  workspaceRoot: string,
  relativePath: string,
  { maxBytes = 1024 * 1024 }: { maxBytes?: number } = {},
): Promise<StageResultFileResult> {
  let resolved;
  try {
    resolved = await resolveInsideWorkspace(workspaceRoot, relativePath);
  } catch (error) {
    return { ok: false, errors: [{ code: 'path/outside-workspace', path: '/', message: errorMessage(error) }] };
  }
  if (!resolved.exists) {
    return { ok: false, errors: [{ code: 'artifact/missing', path: '/', message: 'Stage Result file does not exist' }] };
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(resolved.path);
  } catch (error) {
    return { ok: false, errors: [{ code: 'artifact/unreadable', path: '/', message: errorMessage(error) }] };
  }
  if (bytes.byteLength > maxBytes) {
    return { ok: false, errors: [{ code: 'artifact/too-large', path: '/', message: 'Stage Result exceeds 1 MiB' }] };
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    return { ok: false, errors: [{ code: 'artifact/invalid-json', path: '/', message: errorMessage(error) }] };
  }
  const shape = validateStageResultShape(value, workspaceRoot);
  if (!shape.ok) return { ok: false, errors: shape.errors };
  for (let index = 0; index < shape.value.artifacts.length; index += 1) {
    const item = shape.value.artifacts[index];
    if (item === undefined) continue;
    try {
      await resolveInsideWorkspace(workspaceRoot, item);
    } catch (error) {
      return {
        ok: false,
        errors: [{ code: 'path/outside-workspace', path: `/artifacts/${index}`, message: errorMessage(error) }],
      };
    }
  }
  return {
    ok: true,
    value: shape.value,
    bytes: bytes.byteLength,
    sha256: `sha256:${sha256(bytes)}`,
    workspaceRoot: resolved.workspaceRoot,
    path: resolved.relative,
  };
}

export function validateStageResultAgainstSchema(result: StageResultV1, schema: JsonObject): JsonSchemaValidation {
  return validateJsonSchema(result, schema);
}
