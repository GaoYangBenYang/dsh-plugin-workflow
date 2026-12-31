/**
 * 工作流定义与 Stage Result 校验测试。
 *
 * 覆盖范围：
 * 1. 合法定义的归一化（默认值、字段裁剪）与双哈希语义：definitionHash 只由归一化后的定义
 *    经 canonicalJson 计算，注释/缩进/键顺序不影响；sourceHash 是原始字节的 SHA-256，任何文本
 *    改动都会变化。角色 markdown 的哈希通过 roleHashes 单独暴露，并参与信任绑定。
 * 2. 严格 schema 与模板/门禁/图规则：未知字段、未知模板变量、非模板字段中的 `{{...}}`、
 *    多个人工门禁、空门禁列表、非线性 onSuccess、必填输入默认值等，均返回稳定错误码与
 *    JSON Pointer 风格路径（如 /stages/0/prompt）。
 * 3. 角色引用、工作区路径边界与符号链接逃逸：产物路径、cwd 越界拒绝，角色文件缺失或
 *    链接指向工作区外时拒绝；Windows 上无法创建符号链接的宿主会跳过该段。
 * 4. Stage Result 的严格形状（未知字段、状态枚举、提交哈希、产物路径、summary 长度限制）与
 *    文件级校验（缺失文件、合法文件、缺少必填字段）。实现还会在文件级限制 1 MiB、要求合法 JSON
 *    并解析 artifacts 路径边界，本测试未逐一触发这些分支。
 *
 * 这些校验是运行创建前的安全闸门：任何一条错误都会让引擎拒绝信任/启动定义。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { basicDefinition, makeWorkspace, writeWorkflow, type TestWorkspace } from './helpers.js';
import { validateWorkflowSource } from '../src/definition.js';
import { validateStageResultFile, validateStageResultShape } from '../src/stage-result.js';
import type { GateDef, ValidationResult } from '../src/types.js';

/**
 * 直接调用 validateWorkflowSource 的测试辅助函数，不写文件、不启动引擎。
 *
 * - definition 为字符串时按原始 YAML 文本校验，否则先用 yaml.stringify 序列化；
 * - fileName 默认取定义 id（`<id>.yaml`）或 demo.yaml，用于满足“定义 id 必须与文件名一致”的
 *   校验规则（schema/id-filename-mismatch）；id 缺失或不是字符串时回退 demo.yaml；
 * - checkPreset 恒为 true、supportsModelOverride=true，因此 preset 可用性与模型支持不在本文件
 *   的覆盖范围内；
 * - 会把 workspace.root 作为 workspaceRoot 传入，因此角色文件、stage cwd、产物路径的文件系统
 *   检查会真实执行。未调用 writeWorkflow 的用例通常只断言 `.some(...)`，允许同时出现额外的
 *   ref/role-not-found 等错误。
 * @param workspace 测试工作区（提供 root）。
 * @param definition 定义对象或原始 YAML 文本。
 * @param options.fileName 覆盖文件名；默认 `<id>.yaml` 或 demo.yaml。
 * @returns validateWorkflowSource 的校验结果（ok=true 时带归一化定义、双哈希与角色哈希/内容/路径）。
 */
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

// 场景：合法定义的成功路径。验证归一化字段与哈希语义——
// definitionHash 对注释/布局不敏感，sourceHash 敏感，prompt 语义变化会改变 definitionHash。
test('a valid workflow normalizes defaults and hashes comments and layout independently', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, basicDefinition());
  const text = stringify(basicDefinition());
  const first = await validate(workspace, text);
  assert.ok(first.ok, JSON.stringify(first.errors));
  assert.match(first.definitionHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.sourceHash, /^sha256:[0-9a-f]{64}$/);
  // 归一化后的定义保留阶段执行参数，供引擎直接读取；roleHashes 是角色 markdown 的 sha256，
  // 与 definitionHash（仅覆盖归一化定义）相互独立，但共同组成信任键的一部分。
  assert.equal(first.definition.stages[0].timeoutMs, 1800000);
  assert.equal(first.definition.stages[0].maxAttempts, 3);
  assert.equal(first.definition.stages[0].backoffMs, 0);
  assert.equal(first.definition.stages[0].freshSessionOnRetry, false);
  assert.match(first.roleHashes.designer, /^sha256:[0-9a-f]{64}$/);

  // 仅添加 YAML 注释与尾部空行：sourceHash 变化，但归一化定义的哈希（信任所依据的身份）不变。
  const commented = `# a comment\n${text}\n# trailing comment\n`;
  const second = await validate(workspace, commented);
  assert.ok(second.ok);
  assert.equal(second.definitionHash, first.definitionHash);
  assert.notEqual(second.sourceHash, first.sourceHash);

  // 修改 prompt 属于语义变化，definitionHash 必须改变，否则旧信任会被错误复用。
  const changed = basicDefinition();
  changed.stages[0].prompt += ' Extra instruction.';
  const third = await validate(workspace, changed);
  assert.ok(third.ok);
  assert.notEqual(third.definitionHash, first.definitionHash);
});

// 场景：严格 schema 与语义规则。每类非法输入都必须产生稳定错误码与定位路径；
// 断言使用 `.some`（而非唯一错误），因此即使同时存在角色缺失等其他错误也不影响定位检查。
test('strict schema reports stable codes and paths', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));

  // 顶层未知字段被严格拒绝（TOP_KEYS 白名单）。
  const extra = basicDefinition({ unexpected: true });
  const extraResult = await validate(workspace, extra);
  assert.equal(extraResult.ok, false);
  assert.ok(extraResult.errors.some((error) => error.code === 'schema/unknown-field' && error.path === '/unexpected'));

  // prompt 中的模板变量必须来自 run.id / attempt / input.<name> 白名单。
  const template = basicDefinition();
  template.stages[0].prompt = 'Hello {{input.missing}}';
  const templateResult = await validate(workspace, template);
  assert.ok(templateResult.errors.some((error) => error.code === 'template/unknown-variable' && error.path === '/stages/0/prompt'));

  // 用类型断言故意构造缺少 cwd/timeoutMs 的 command gate：校验器会补默认值，但命令文本中
  // 出现 `{{...}}` 属于 template/disallowed-field——模板只允许出现在 stage prompt 与 artifact path。
  const commandTemplate = basicDefinition();
  commandTemplate.stages[0].gates.push({ type: 'command', command: 'echo {{input.slug}}' } as unknown as GateDef);
  const commandResult = await validate(workspace, commandTemplate);
  assert.ok(commandResult.errors.some((error) => error.code === 'template/disallowed-field'));

  // 每个阶段最多一个人工门禁，否则审批语义不明确。
  const multipleManual = basicDefinition();
  multipleManual.stages[0].gates.push({ type: 'manual', label: 'Again' });
  const manualResult = await validate(workspace, multipleManual);
  assert.ok(manualResult.errors.some((error) => error.code === 'gate/manual-multiple'));

  // 阶段必须至少有一个门禁；空列表报 gate/empty（缺失 gates 字段则是 schema/missing-field）。
  const noGates = basicDefinition();
  noGates.stages[0].gates = [];
  const noGateResult = await validate(workspace, noGates);
  assert.ok(noGateResult.errors.some((error) => error.code === 'gate/empty'));

  // P0 阶段图必须是线性链：非末阶段 onSuccess 必须指向紧随其后的阶段；
  // 指向自身属于已知 id 但非线性，故报 graph/non-linear 而不是 ref/stage-not-found。
  const nonlinear = basicDefinition();
  nonlinear.stages[0].onSuccess = 'design';
  const graphResult = await validate(workspace, nonlinear);
  assert.ok(graphResult.errors.some((error) => error.code === 'graph/non-linear'));

  // 必填输入不允许声明默认值；错误路径定位到 /inputs/slug/default。
  const requiredDefault = basicDefinition();
  requiredDefault.inputs.slug = { type: 'text', label: 'Slug', required: true, default: 'x' };
  const inputResult = await validate(workspace, requiredDefault);
  assert.ok(inputResult.errors.some((error) => error.code === 'schema/type-mismatch' && error.path === '/inputs/slug/default'));
});

// 场景：角色引用与工作区路径边界。角色文件必须存在且可安全读取；产物路径与 stage cwd
// 不得逃出工作区（这里覆盖词法 `..` 与角色文件的符号链接前缀两种逃逸方式）。
test('role references, workspace paths, and symlink escapes are rejected', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, basicDefinition());

  // 角色文件缺失：readWorkspaceFile 失败被包装为 ref/role-not-found。
  const missingRole = basicDefinition();
  missingRole.stages[0].role = 'missing-role';
  const missingResult = await validate(workspace, missingRole);
  assert.ok(missingResult.errors.some((error) => error.code === 'ref/role-not-found'));

  // 产物门禁路径含 `..`，normalizeRelativePath 在词法阶段即拒绝；
  // 先缩窄联合类型以便安全改写 artifact gate 的 path。
  const escape = basicDefinition();
  const escapeGate = escape.stages[0].gates[0];
  assert.equal(escapeGate.type, 'artifact');
  if (escapeGate.type !== 'artifact') return;
  escapeGate.path = '../outside.md';
  const escapeResult = await validate(workspace, escape);
  assert.ok(escapeResult.errors.some((error) => error.code === 'path/outside-workspace'));

  // stage cwd 同样不得逃出工作区；cwd 还需是已存在目录（不存在时报 path/not-found）。
  const cwdEscape = basicDefinition();
  cwdEscape.stages[0].cwd = '../';
  const cwdResult = await validate(workspace, cwdEscape);
  assert.ok(cwdResult.errors.some((error) => error.code === 'path/outside-workspace'));

  // 符号链接场景：在 workspace/roles 下创建 escape.md 链接，指向另一个工作区（outside）的
  // 角色文件路径。outside 中并未创建 designer.md，因此这是一个悬空链接；resolveInsideWorkspace
  // 对已存在前缀做 realpath 时失败并报 path/outside-workspace，随后角色读取逻辑将其包装为
  // ref/role-not-found。断言接受两种错误码，关键要求是必须拒绝 escape 角色引用。
  // 同目录的 linked.md 只是普通角色文件，不参与本断言。
  // 无法创建符号链接的宿主（常见于权限受限的 Windows）会 t.skip 跳过本段。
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

// 场景：Stage Result 契约。形状校验不触碰文件系统（只做词法路径检查）；文件级校验实现上还会
// 叠加存在性、1 MiB 上限、JSON 解析、产物路径解析等检查，本用例触发缺失文件、合法文件与
// 缺必填字段分支，并同时覆盖形状校验与文件校验两类入口。
test('Stage Result validation is strict and checks artifact paths and sizes', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  // 覆盖全部可选字段的合法形状。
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
  // 严格 schema：未知字段、非法 status、非小写十六进制的 commits、越界的 artifacts 路径、
  // 超过 16000 字符的 summary 都必须拒绝（错误码对应 unknown-field/type-mismatch/path/too-long）。
  assert.equal(validateStageResultShape({ ...valid, extra: true }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, status: 'unknown' }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, commits: ['XYZ'] }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, artifacts: ['../bad'] }).ok, false);
  assert.equal(validateStageResultShape({ ...valid, summary: 'x'.repeat(16001) }).ok, false);

  // 文件不存在时文件级校验返回 artifact/missing（通过返回值而非抛出异常）。
  const empty = await validateStageResultFile(workspace.root, '.dsh-plugin-workflow/runs/r/s/attempt-1/result.json');
  assert.equal(empty.ok, false);
  assert.equal(empty.errors[0].code, 'artifact/missing');

  const resultPath = '.dsh-plugin-workflow/runs/r/s/attempt-1/result.json';
  const absolute = path.join(workspace.root, ...resultPath.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, JSON.stringify(valid), 'utf8');
  // 写入合法 Stage Result 后文件级校验通过。
  assert.equal((await validateStageResultFile(workspace.root, resultPath)).ok, true);

  // JSON.stringify 会丢弃值为 undefined 的 openIssues，使必填字段缺失 → 文件级校验必须失败。
  await writeFile(absolute, JSON.stringify({ ...valid, openIssues: undefined }), 'utf8');
  assert.equal((await validateStageResultFile(workspace.root, resultPath)).ok, false);
});
