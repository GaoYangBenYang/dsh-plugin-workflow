import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { WorkflowError } from './errors.js';
import type { GateSchemaIssue, JsonObject } from './types.js';
import { errorCode, errorMessage } from './util.js';

export interface RelativePathOptions {
  allowDot?: boolean;
  allowGlob?: boolean;
  code?: string;
}

export interface ResolveOptions extends RelativePathOptions {
  [key: string]: unknown;
}

export interface ResolvedPath {
  workspaceRoot: string;
  relative: string;
  path: string;
  exists: boolean;
  rootExists: true;
}

export interface ResolvedFile extends ResolvedPath {
  bytes: Buffer;
  size: number;
  text: string;
  sha256: string;
}

export interface DirectoryInfo extends ResolvedPath {
  isDirectory: boolean;
}

export interface JsonSchemaValidation {
  ok: boolean;
  schemaError?: string;
  errors: GateSchemaIssue[];
}

function badPath(message: string, details: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError('path/outside-workspace', message, details);
}

/**
 * Validate a workflow-controlled relative path without touching the filesystem.
 * Workflow paths use `/` on every platform; backslashes and drive prefixes are rejected.
 */
export function normalizeRelativePath(
  value: unknown,
  { allowDot = true, allowGlob = false, code = 'path/outside-workspace' }: RelativePathOptions = {},
): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new WorkflowError(code, 'Path must be a string without NUL characters');
  }
  if (value.includes('\\') || /^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new WorkflowError(code, `Path must be a workspace-relative POSIX path: ${value}`);
  }
  const rawSegments = value.split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw new WorkflowError(code, `Path may not contain '..': ${value}`);
  }
  if (!allowGlob && rawSegments.some((segment) => segment.includes('*'))) {
    throw new WorkflowError(code, `Path may not contain wildcards: ${value}`);
  }
  const segments = rawSegments.filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) {
    if (!allowDot) throw new WorkflowError(code, 'Path may not be empty');
    return '.';
  }
  if (allowGlob) {
    for (const segment of segments) {
      if (segment.includes('**') && segment !== '**') {
        throw new WorkflowError(code, `Glob '**' must occupy a whole path segment: ${value}`);
      }
    }
  }
  return segments.join('/');
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  const comparable = process.platform === 'win32' ? relative.toLowerCase() : relative;
  return comparable === '' || (!comparable.startsWith(`..${path.sep}`) && comparable !== '..' && !path.isAbsolute(comparable));
}

/**
 * Resolve a relative path against the canonical workspace root and verifies that
 * both the lexical path and every existing symlink-resolved prefix stay inside.
 */
export async function resolveInsideWorkspace(
  workspaceRoot: string,
  relativePath: unknown,
  options: ResolveOptions = {},
): Promise<ResolvedPath> {
  let normalized: string;
  try {
    normalized = normalizeRelativePath(relativePath, options);
  } catch (error) {
    if (error instanceof WorkflowError && error.code === 'path/outside-workspace') throw error;
    throw badPath(errorMessage(error), { path: relativePath });
  }
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    throw badPath('Workspace root is unavailable');
  }
  let rootReal: string;
  try {
    rootReal = await realpath(workspaceRoot);
    const rootStat = await stat(rootReal);
    if (!rootStat.isDirectory()) throw new Error('workspace root is not a directory');
  } catch (error) {
    throw new WorkflowError('workspace/not-found', `Workspace directory is unavailable: ${errorMessage(error)}`);
  }
  const lexical = path.resolve(rootReal, ...normalized.split('/'));
  if (!isInside(rootReal, lexical)) throw badPath(`Path escapes the workspace: ${String(relativePath)}`, { path: relativePath });

  let existing = lexical;
  let found = false;
  for (;;) {
    try {
      await lstat(existing);
      found = true;
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw new WorkflowError('path/unreadable', `Could not inspect path: ${String(relativePath)}`, { path: relativePath });
      }
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  if (!found) throw new WorkflowError('path/unreadable', `Could not locate workspace root: ${workspaceRoot}`);
  let realPrefix: string;
  try {
    realPrefix = await realpath(existing);
  } catch {
    throw badPath(`Broken or escaping symlink at ${String(relativePath)}`, { path: relativePath });
  }
  if (!isInside(rootReal, realPrefix)) {
    throw badPath(`Path resolves outside the workspace: ${String(relativePath)}`, { path: relativePath });
  }
  const tail = path.relative(existing, lexical);
  const resolved = tail ? path.resolve(realPrefix, tail) : realPrefix;
  if (!isInside(rootReal, resolved)) throw badPath(`Path escapes the workspace: ${String(relativePath)}`, { path: relativePath });
  return {
    workspaceRoot: rootReal,
    relative: normalized,
    path: resolved,
    exists: found && existing === lexical,
    rootExists: true,
  };
}

export async function readWorkspaceFile(
  workspaceRoot: string,
  relativePath: unknown,
  { maxBytes = 16 * 1024 * 1024, encoding = 'utf8' as BufferEncoding } = {},
): Promise<ResolvedFile> {
  const resolved = await resolveInsideWorkspace(workspaceRoot, relativePath);
  if (!resolved.exists) {
    throw new WorkflowError('path/not-found', `File does not exist: ${String(relativePath)}`, { path: relativePath });
  }
  let info;
  try {
    info = await stat(resolved.path);
  } catch (error) {
    throw new WorkflowError('path/unreadable', `Could not read file: ${errorMessage(error)}`, { path: relativePath });
  }
  if (!info.isFile()) {
    throw new WorkflowError('path/not-file', `Path is not a regular file: ${String(relativePath)}`, { path: relativePath });
  }
  if (info.size > maxBytes) {
    throw new WorkflowError('path/too-large', `File exceeds ${maxBytes} bytes: ${String(relativePath)}`, {
      path: relativePath,
      bytes: info.size,
      maxBytes,
    });
  }
  const bytes = await readFile(resolved.path);
  return {
    ...resolved,
    bytes,
    size: bytes.byteLength,
    text: bytes.toString(encoding),
    sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

export function makeAjv(schema: unknown): Ajv {
  const declared = schema && typeof schema === 'object' ? (schema as { $schema?: unknown }).$schema : undefined;
  const use2020 = typeof declared === 'string' && declared.includes('2020-12');
  const AjvClass = use2020 ? Ajv2020 : Ajv;
  return new AjvClass({ allErrors: true, strict: false, allowUnionTypes: true }) as unknown as Ajv;
}

export function compileJsonSchema(schema: JsonObject | object): ValidateFunction {
  const ajv = makeAjv(schema);
  return ajv.compile(schema);
}

export function validateJsonSchema(value: unknown, schema: JsonObject | object): JsonSchemaValidation {
  let validate: ValidateFunction;
  try {
    validate = compileJsonSchema(schema);
  } catch (error) {
    return { ok: false, schemaError: errorMessage(error), errors: [] };
  }
  const ok = Boolean(validate(value));
  return {
    ok,
    errors: (validate.errors ?? []).map((issue) => ({
      path: issue.instancePath || '/',
      message: issue.message ?? 'schema violation',
      keyword: issue.keyword,
    })),
  };
}

export async function isDirectoryInside(workspaceRoot: string, relativePath: unknown): Promise<DirectoryInfo> {
  const resolved = await resolveInsideWorkspace(workspaceRoot, relativePath);
  if (!resolved.exists) return { ...resolved, isDirectory: false };
  const info = await stat(resolved.path);
  return { ...resolved, isDirectory: info.isDirectory() };
}

export function matchesWriteScope(filePath: string, patterns: readonly string[] | undefined): boolean {
  if (!Array.isArray(patterns)) return true;
  if (patterns.length === 0) return false;
  const normalized = String(filePath).replaceAll('\\', '/');
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

export function globToRegExp(pattern: string): RegExp {
  const source = normalizeRelativePath(pattern, { allowDot: false, allowGlob: true });
  let expression = '^';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? '';
    if (char === '*') {
      if (source[index + 1] === '*') {
        index += 1;
        if (source[index + 1] === '/') {
          index += 1;
          expression += '(?:.*/)?';
        } else {
          expression += '.*';
        }
      } else {
        expression += '[^/]*';
      }
    } else {
      expression += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${expression}$`);
}
