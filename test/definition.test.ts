import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { basicDefinition, makeWorkspace, writeWorkflow, type TestWorkspace } from './helpers.js';
import { validateWorkflowSource } from '../src/definition.js';
import { validateStageResultFile, validateStageResultShape } from '../src/stage-result.js';
import type { GateDef, ValidationResult } from '../src/types.js';

async function validate(
  workspace: TestWorkspace,
  definition: unknown,
  options: { fileName?: string } = {},
): Promise<ValidationResult> {
  const text = typeof definition === 'string' ? definition : stringify(definition);
  const definitionId = definition && typeof definition === 'object'
    ? (definition as { id?: unknown }).id
    : undefined;
  return validateWorkflowSource({
    workspaceRoot: workspace.root,
    rawText: text,
    fileName: options.fileName ?? `${typeof definitionId === 'string' ? definitionId : 'demo'}.yaml`,
    checkPreset: async () => true,
    supportsModelOverride: true,
  });
}

test('a valid workflow normalizes defaults and hashes comments and layout independently', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, basicDefinition());
  const text = stringify(basicDefinition());
  const first = await validate(workspace, text);
  assert.ok(first.ok, JSON.stringify(first.errors));
  assert.match(first.definitionHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.sourceHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.definition.stages[0].timeoutMs, 1800000);
  assert.equal(first.definition.stages[0].maxAttempts, 3);
  assert.equal(first.definition.stages[0].backoffMs, 0);
  assert.equal(first.definition.stages[0].freshSessionOnRetry, false);
  assert.match(first.roleHashes.designer, /^sha256:[0-9a-f]{64}$/);

  const commented = `# a comment\n${text}\n# trailing comment\n`;
  const second = await validate(workspace, commented);
  assert.ok(second.ok);
  assert.equal(second.definitionHash, first.definitionHash);
  assert.notEqual(second.sourceHash, first.sourceHash);

  const changed = basicDefinition();
  changed.stages[0].prompt += ' Extra instruction.';
  const third = await validate(workspace, changed);
  assert.ok(third.ok);
  assert.notEqual(third.definitionHash, first.definitionHash);
});

test('strict schema reports stable codes and paths', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));

  const extra = basicDefinition({ unexpected: true });
  const extraResult = await validate(workspace, extra);
  assert.equal(extraResult.ok, false);
  assert.ok(extraResult.errors.some((error) => error.code === 'schema/unknown-field' && error.path === '/unexpected'));

  const template = basicDefinition();
  template.stages[0].prompt = 'Hello {{input.missing}}';
  const templateResult = await validate(workspace, template);
  assert.ok(templateResult.errors.some((error) => error.code === 'template/unknown-variable' && error.path === '/stages/0/prompt'));

  const commandTemplate = basicDefinition();
  commandTemplate.stages[0].gates.push({ type: 'command', command: 'echo {{input.slug}}' } as unknown as GateDef);
  const commandResult = await validate(workspace, commandTemplate);
  assert.ok(commandResult.errors.some((error) => error.code === 'template/disallowed-field'));

  const multipleManual = basicDefinition();
  multipleManual.stages[0].gates.push({ type: 'manual', label: 'Again' });
  const manualResult = await validate(workspace, multipleManual);
  assert.ok(manualResult.errors.some((error) => error.code === 'gate/manual-multiple'));

  const noGates = basicDefinition();
  noGates.stages[0].gates = [];
  const noGateResult = await validate(workspace, noGates);
  assert.ok(noGateResult.errors.some((error) => error.code === 'gate/empty'));

  const nonlinear = basicDefinition();
  nonlinear.stages[0].onSuccess = 'design';
  const graphResult = await validate(workspace, nonlinear);
  assert.ok(graphResult.errors.some((error) => error.code === 'graph/non-linear'));

  const requiredDefault = basicDefinition();
  requiredDefault.inputs.slug = { type: 'text', label: 'Slug', required: true, default: 'x' };
  const inputResult = await validate(workspace, requiredDefault);
  assert.ok(inputResult.errors.some((error) => error.code === 'schema/type-mismatch' && error.path === '/inputs/slug/default'));
});

test('role references, workspace paths, and symlink escapes are rejected', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, basicDefinition());

  const missingRole = basicDefinition();
  missingRole.stages[0].role = 'missing-role';
  const missingResult = await validate(workspace, missingRole);
  assert.ok(missingResult.errors.some((error) => error.code === 'ref/role-not-found'));

  const escape = basicDefinition();
  const escapeGate = escape.stages[0].gates[0];
  assert.equal(escapeGate.type, 'artifact');
  if (escapeGate.type !== 'artifact') return;
  escapeGate.path = '../outside.md';
  const escapeResult = await validate(workspace, escape);
  assert.ok(escapeResult.errors.some((error) => error.code === 'path/outside-workspace'));

  const cwdEscape = basicDefinition();
  cwdEscape.stages[0].cwd = '../';
  const cwdResult = await validate(workspace, cwdEscape);
  assert.ok(cwdResult.errors.some((error) => error.code === 'path/outside-workspace'));

  const outside = await makeWorkspace();
  t.after(() => rm(outside.root, { recursive: true, force: true }));
  await mkdir(path.join(workspace.root, '.dsh-plugin-workflow', 'roles'), { recursive: true });
  await writeFile(path.join(workspace.root, '.dsh-plugin-workflow', 'roles', 'linked.md'), 'role', 'utf8');
  const linkPath = path.join(workspace.root, '.dsh-plugin-workflow', 'roles', 'escape.md');
  const { symlink } = await import('node:fs/promises');
  try {
    await symlink(path.join(outside.root, '.dsh-plugin-workflow', 'roles', 'designer.md'), linkPath, 'file');
  } catch {
    t.skip('symlink creation is unavailable on this host');
    return;
  }
  const linkedRole = basicDefinition();
  linkedRole.stages[0].role = 'escape';
  const linkResult = await validate(workspace, linkedRole);
  assert.ok(linkResult.errors.some((error) => error.code === 'ref/role-not-found' || error.code === 'path/outside-workspace'));
});

test('Stage Result validation is strict and checks artifact paths and sizes', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const valid = {
    schemaVersion: 1,
    status: 'success',
    summary: 'Done',
    artifacts: ['docs/a.md'],
    commits: ['abcdef0'],
    openIssues: [],
    requestedReview: ['security'],
  };
  assert.equal(validateStageResultShape(valid).ok, true);
  assert.equal(validateStageResultShape({ ...valid, extra: true }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, status: 'unknown' }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, commits: ['XYZ'] }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, artifacts: ['../bad'] }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, summary: 'x'.repeat(16001) }).ok, false);

  const empty = await validateStageResultFile(workspace.root, '.dsh-plugin-workflow/runs/r/s/attempt-1/result.json');
  assert.equal(empty.ok, false);
  assert.equal(empty.errors[0].code, 'artifact/missing');

  const resultPath = '.dsh-plugin-workflow/runs/r/s/attempt-1/result.json';
  const absolute = path.join(workspace.root, ...resultPath.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, JSON.stringify(valid), 'utf8');
  assert.equal((await validateStageResultFile(workspace.root, resultPath)).ok, true);

  await writeFile(absolute, JSON.stringify({ ...valid, openIssues: undefined }), 'utf8');
  assert.equal((await validateStageResultFile(workspace.root, resultPath)).ok, false);
});
