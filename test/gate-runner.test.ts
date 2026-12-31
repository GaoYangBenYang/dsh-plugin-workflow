import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GateRunner } from '../src/gate-runner.js';
import { makeWorkspace, writeResult } from './helpers.js';

test('artifact gates record hashes, enforce JSON Schema, and apply the canonical Stage Result schema', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const runner = new GateRunner();
  const missing = await runner.evaluateArtifact({ workspaceRoot: workspace.root, gatePath: 'docs/missing.md' });
  assert.equal(missing.ok, false);
  assert.equal(missing.evidence.error?.code, 'artifact/missing');
  await mkdir(path.join(workspace.root, 'docs'), { recursive: true });
  await writeFile(path.join(workspace.root, 'docs', 'file.json'), JSON.stringify({ answer: 42 }), 'utf8');
  const passed = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: 'docs/file.json',
    jsonSchema: {
      type: 'object',
      required: ['answer'],
      properties: { answer: { type: 'integer', minimum: 40 } },
      additionalProperties: false,
    },
  });
  assert.equal(passed.ok, true);
  assert.match(passed.evidence.sha256 ?? '', /^sha256:[0-9a-f]{64}$/);
  const schemaFailed = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: 'docs/file.json',
    jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  });
  assert.equal(schemaFailed.ok, false);
  assert.equal(schemaFailed.evidence.error?.code, 'artifact/schema-failed');
  const outside = await runner.evaluateArtifact({ workspaceRoot: workspace.root, gatePath: '../outside.json' });
  assert.equal(outside.ok, false);
  assert.equal(outside.evidence.error?.code, 'path/outside-workspace');

  const canonicalPath = '.dsh-plugin-workflow/runs/r/s/attempt-1/result.json';
  await writeResult(workspace, 'r', 's', 1, { status: 'partial', openIssues: ['needs review'] });
  const canonical = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: canonicalPath,
    canonicalResult: true,
  });
  assert.equal(canonical.ok, true);
  const stageResult = canonical.evidence.stageResult;
  assert.ok(stageResult);
  assert.equal(stageResult.status, 'partial');
  assert.deepEqual(stageResult.openIssues, ['needs review']);

  await writeFile(path.join(workspace.root, ...canonicalPath.split('/')), JSON.stringify({ schemaVersion: 1 }), 'utf8');
  const invalid = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: canonicalPath,
    canonicalResult: true,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.evidence.stageResult, undefined);
});

test('command gates use a non-interactive shell, enforce timeout, bound output, and redact secrets', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const runner = new GateRunner({ maxOutputBytes: 160 });
  const success = await runner.runCommand({
    command: 'node -e "console.log(\'gate-ok\')"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(success.ok, true, JSON.stringify(success.evidence));
  assert.equal(success.evidence.exitCode, 0);
  assert.match(success.evidence.output ?? '', /gate-ok/);
  assert.equal(success.evidence.outputTruncated, false);

  const failure = await runner.runCommand({
    command: 'node -e "process.exit(3)"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(failure.ok, false);
  assert.equal(failure.evidence.exitCode, 3);

  const limited = await runner.runCommand({
    command: 'node -e "console.log(\'x\'.repeat(2000) + \' token=supersecret\')"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(limited.ok, true);
  assert.equal(limited.evidence.outputTruncated, true);
  assert.equal(limited.evidence.output?.includes('supersecret'), false);

  const redacted = await runner.runCommand({
    command: 'node -e "console.log(\'token=supersecret\')"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(redacted.ok, true);
  assert.match(redacted.evidence.output ?? '', /\[REDACTED\]/);
  assert.equal(redacted.evidence.output?.includes('supersecret'), false);

  const timedOut = await runner.runCommand({
    command: 'node -e "setTimeout(() => {}, 5000)"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 150,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.evidence.timedOut, true);
  assert.ok((timedOut.evidence.durationMs ?? Number.POSITIVE_INFINITY) < 3000);
});
