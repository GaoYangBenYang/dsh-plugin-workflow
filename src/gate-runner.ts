import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { readWorkspaceFile, resolveInsideWorkspace, validateJsonSchema } from './files.js';
import { validateStageResultFile } from './stage-result.js';
import type { GateArtifactRequest, GateCommandRequest, GateEvidence, GateExecutor, GateOutcome } from './types.js';
import { errorCode, errorMessage, redactOutput, truncate } from './util.js';

export interface GateRunnerOptions {
  maxOutputBytes?: number;
  defaultTimeoutMs?: number;
}

async function hashRegularFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function killTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

export class GateRunner implements GateExecutor {
  readonly maxOutputBytes: number;
  readonly defaultTimeoutMs: number;

  constructor({ maxOutputBytes = 64 * 1024, defaultTimeoutMs = 600000 }: GateRunnerOptions = {}) {
    this.maxOutputBytes = maxOutputBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  async evaluateArtifact({
    workspaceRoot, gatePath, jsonSchema, canonicalResult = false,
  }: GateArtifactRequest): Promise<GateOutcome> {
    const started = Date.now();
    try {
      if (canonicalResult) {
        const checked = await validateStageResultFile(workspaceRoot, gatePath, { maxBytes: 1024 * 1024 });
        if (!checked.ok) {
          return {
            ok: false,
            evidence: {
              path: gatePath,
              error: { code: checked.errors[0]?.code ?? 'artifact/invalid', message: checked.errors[0]?.message ?? 'Stage Result is invalid' },
              errors: checked.errors,
              durationMs: Date.now() - started,
            },
          };
        }
        if (jsonSchema) {
          const extra = validateJsonSchema(checked.value, jsonSchema);
          if (!extra.ok) {
            return {
              ok: false,
              evidence: {
                path: gatePath,
                sha256: checked.sha256,
                bytes: checked.bytes,
                error: { code: 'artifact/schema-failed', message: 'Stage Result failed the declared jsonSchema' },
                schemaErrors: extra.errors,
                durationMs: Date.now() - started,
              },
            };
          }
        }
        const value = checked.value;
        return {
          ok: true,
          evidence: {
            path: gatePath,
            bytes: checked.bytes,
            sha256: checked.sha256,
            stageResult: {
              schemaVersion: value.schemaVersion,
              status: value.status,
              summary: value.summary,
              artifacts: value.artifacts,
              openIssues: value.openIssues,
              ...(value.commits !== undefined ? { commits: value.commits } : {}),
              ...(value.requestedReview !== undefined ? { requestedReview: value.requestedReview } : {}),
            },
            durationMs: Date.now() - started,
          },
        };
      }
      const resolved = await resolveInsideWorkspace(workspaceRoot, gatePath, { allowDot: false });
      if (!resolved.exists) {
        return {
          ok: false,
          evidence: {
            path: gatePath,
            error: { code: 'artifact/missing', message: 'Artifact does not exist' },
            durationMs: Date.now() - started,
          },
        };
      }
      const info = await stat(resolved.path);
      if (!info.isFile()) {
        return {
          ok: false,
          evidence: {
            path: gatePath,
            error: { code: 'artifact/not-file', message: 'Artifact is not a regular file' },
            durationMs: Date.now() - started,
          },
        };
      }
      const sha256 = `sha256:${await hashRegularFile(resolved.path)}`;
      if (jsonSchema) {
        const file = await readWorkspaceFile(workspaceRoot, gatePath, { maxBytes: 16 * 1024 * 1024 });
        let value: unknown;
        try {
          value = JSON.parse(file.text) as unknown;
        } catch (error) {
          return {
            ok: false,
            evidence: {
              path: gatePath,
              bytes: file.size,
              sha256,
              error: { code: 'artifact/invalid-json', message: errorMessage(error) },
              durationMs: Date.now() - started,
            },
          };
        }
        const checked = validateJsonSchema(value, jsonSchema);
        if (!checked.ok) {
          return {
            ok: false,
            evidence: {
              path: gatePath,
              bytes: file.size,
              sha256,
              error: { code: 'artifact/schema-failed', message: 'Artifact failed jsonSchema validation' },
              schemaErrors: checked.errors,
              durationMs: Date.now() - started,
            },
          };
        }
      }
      return {
        ok: true,
        evidence: { path: gatePath, bytes: info.size, sha256, durationMs: Date.now() - started },
      };
    } catch (error) {
      return {
        ok: false,
        evidence: {
          path: gatePath,
          error: {
            code: errorCode(error) ?? 'artifact/unreadable',
            message: errorMessage(error),
          },
          durationMs: Date.now() - started,
        },
      };
    }
  }

  async runCommand({ command, cwd, relativeCwd, timeoutMs }: GateCommandRequest): Promise<GateOutcome> {
    const started = Date.now();
    const maxOutputBytes = this.maxOutputBytes;
    const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';
    return new Promise<GateOutcome>((resolve) => {
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = spawn(command, [], {
          cwd,
          shell,
          env: { ...process.env },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        resolve({
          ok: false,
          evidence: {
            command,
            cwd: relativeCwd,
            timeoutMs,
            exitCode: null,
            timedOut: false,
            durationMs: Date.now() - started,
            outputTruncated: false,
            output: '',
            error: { code: 'command/spawn-failed', message: errorMessage(error) },
          },
        });
        return;
      }
      let stored = 0;
      let truncated = false;
      const chunks: Buffer[] = [];
      const append = (chunk: Buffer): void => {
        if (truncated) return;
        const remaining = maxOutputBytes - stored;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          stored += Math.max(remaining, 0);
          truncated = true;
          return;
        }
        chunks.push(chunk);
        stored += chunk.byteLength;
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      timer.unref?.();
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: false,
          evidence: {
            command,
            cwd: relativeCwd,
            timeoutMs,
            exitCode: null,
            timedOut,
            durationMs: Date.now() - started,
            outputTruncated: truncated,
            output: '',
            error: { code: 'command/spawn-failed', message: errorMessage(error) },
          },
        });
      });
      child.once('close', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const raw = Buffer.concat(chunks).toString('utf8');
        const output = truncate(redactOutput(raw), 8000);
        resolve({
          ok: exitCode === 0 && !timedOut,
          evidence: {
            command,
            cwd: relativeCwd,
            timeoutMs,
            exitCode,
            signal: signal ?? null,
            timedOut,
            durationMs: Date.now() - started,
            outputTruncated: truncated,
            output,
            ...(timedOut ? { error: { code: 'command/timeout', message: `Command timed out after ${timeoutMs} ms` } } : {}),
          },
        });
      });
    });
  }
}

export function gateEvidenceSummary(evidence: GateEvidence | null | undefined): Partial<GateEvidence> | null {
  if (!evidence) return null;
  return {
    path: evidence.path,
    sha256: evidence.sha256,
    bytes: evidence.bytes,
    exitCode: evidence.exitCode,
    timedOut: evidence.timedOut,
    durationMs: evidence.durationMs,
    outputTruncated: evidence.outputTruncated,
    error: evidence.error,
  };
}
