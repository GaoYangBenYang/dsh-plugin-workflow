/**
 * GateRunner 测试：真实文件系统与真实子进程下的门禁执行证据。
 *
 * 覆盖两类门禁：
 * 1. 产物门禁 evaluateArtifact：
 *    - 缺失文件 → error.code='artifact/missing'，ok=false；
 *    - 普通产物：计算原始字节的 sha256（前缀 sha256:）、记录 bytes/path/durationMs；声明 jsonSchema
 *      时用 AJV 校验 JSON，通过则 ok=true，失败（或 JSON 非法）返回 error.code='artifact/schema-failed'
 *      （或 artifact/invalid-json）与 schemaErrors；
 *    - 路径越界（../outside.json）返回 path/outside-workspace；
 *    - canonicalResult=true 表示路径就是本 attempt 的规范 result.json：改用严格的 Stage Result v1
 *      校验（字段白名单、必填、状态枚举、路径边界、1 MiB 上限），成功时把解析后的 Stage Result 快照
 *      写入 evidence.stageResult（供 prompt 上游交接和审计摘要使用），失败时不产生 stageResult 证据。
 * 2. 命令门禁 runCommand：真实通过非交互 shell 执行（stdin 为 ignore，Windows 用 ComSpec/cmd.exe，
 *    其余用 /bin/sh，环境继承），记录 exitCode/signal/timedOut/durationMs；stdout+stderr 合并受
 *    maxOutputBytes（本测试设为 160 字节）限制并标记 outputTruncated；返回前先脱敏敏感 token 再截断到
 *    8000 字符；退出码非 0 或超时都使 ok=false；超时会杀掉进程树（Windows 用 taskkill /T /F）。
 *
 * 这些证据字段是审计、重试反馈与人工审批的依据，因此测试既断言 ok 也断言具体证据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GateRunner } from '../src/gate-runner.js';
import { makeWorkspace, writeResult } from './helpers.js';

// 场景：真实临时目录中的产物门禁。验证缺失/证据字段/JSON Schema/路径越界/规范 Stage Result。
test('artifact gates record hashes, enforce JSON Schema, and apply the canonical Stage Result schema', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const runner = new GateRunner();
  // 不存在的产物：失败证据带 artifact/missing，而不是抛出异常。
  const missing = await runner.evaluateArtifact({ workspaceRoot: workspace.root, gatePath: 'docs/missing.md' });
  assert.equal(missing.ok, false);
  assert.equal(missing.evidence.error?.code, 'artifact/missing');
  await mkdir(path.join(workspace.root, 'docs'), { recursive: true });
  await writeFile(path.join(workspace.root, 'docs', 'file.json'), JSON.stringify({ answer: 42 }), 'utf8');
  // 合法 JSON 且满足声明的 schema：返回原始字节 sha256（sha256: 前缀）、bytes 等证据。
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
  // 同一文件换成不兼容 schema → artifact/schema-failed。
  const schemaFailed = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: 'docs/file.json',
    jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  });
  assert.equal(schemaFailed.ok, false);
  assert.equal(schemaFailed.evidence.error?.code, 'artifact/schema-failed');
  // 词法越界路径在触碰文件系统前即被拒绝（path/outside-workspace）。
  const outside = await runner.evaluateArtifact({ workspaceRoot: workspace.root, gatePath: '../outside.json' });
  assert.equal(outside.ok, false);
  assert.equal(outside.evidence.error?.code, 'path/outside-workspace');

  // 规范结果路径常量必须与引擎 canonicalResultPath 一致；writeResult 写入 status=partial 的合法 Stage Result。
  const canonicalPath = '.dsh-plugin-workflow/runs/r/s/attempt-1/result.json';
  await writeResult(workspace, 'r', 's', 1, { status: 'partial', openIssues: ['needs review'] });
  const canonical = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: canonicalPath,
    canonicalResult: true,
  });
  assert.equal(canonical.ok, true);
  // canonicalResult=true：证据携带解析后的 Stage Result 快照（status/openIssues 保留）。
  const stageResult = canonical.evidence.stageResult;
  assert.ok(stageResult);
  assert.equal(stageResult.status, 'partial');
  assert.deepEqual(stageResult.openIssues, ['needs review']);

  await writeFile(path.join(workspace.root, ...canonicalPath.split('/')), JSON.stringify({ schemaVersion: 1 }), 'utf8');
  // 覆写为缺少必填字段的非法 Stage Result：门禁失败，且 evidence.stageResult 必须为 undefined
  // （不会把半成品当作上游交接依据）。
  const invalid = await runner.evaluateArtifact({
    workspaceRoot: workspace.root,
    gatePath: canonicalPath,
    canonicalResult: true,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.evidence.stageResult, undefined);
});

// 场景：真实子进程的命令门禁。验证退出码、超时、输出上限与脱敏；子进程命令用当前 Node 可执行文件运行，
// 因此每个用例都有真实启动开销，timeoutMs 设为 10000ms 以避免 CI 上的偶发超时。
test('command gates use a non-interactive shell, enforce timeout, bound output, and redact secrets', async (t) => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  // maxOutputBytes=160：把合并的 stdout+stderr 原始输出限制在 160 字节，默认值是 64 KiB。
  const runner = new GateRunner({ maxOutputBytes: 160 });
  // exitCode=0 且未超时 → ok=true；输出包含标记文本且未被截断。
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

  // 非 0 退出码（3）→ ok=false，证据保留 exitCode。
  const failure = await runner.runCommand({
    command: 'node -e "process.exit(3)"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(failure.ok, false);
  assert.equal(failure.evidence.exitCode, 3);

  // 输出远超 160 字节：只保留前 160 字节并标记 outputTruncated；尾部 token 已被截断丢弃，
  // 因此 output 中不得出现 supersecret（即使未截断，redactOutput 也会处理 token=...）。
  const limited = await runner.runCommand({
    command: 'node -e "console.log(\'x\'.repeat(2000) + \' token=supersecret\')"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(limited.ok, true);
  assert.equal(limited.evidence.outputTruncated, true);
  assert.equal(limited.evidence.output?.includes('supersecret'), false);

  // 未截断时，token=... 仍会被 redactOutput 替换为 [REDACTED]。
  const redacted = await runner.runCommand({
    command: 'node -e "console.log(\'token=supersecret\')"',
    cwd: workspace.root,
    relativeCwd: '.',
    timeoutMs: 10000,
  });
  assert.equal(redacted.ok, true);
  assert.match(redacted.evidence.output ?? '', /\[REDACTED\]/);
  assert.equal(redacted.evidence.output?.includes('supersecret'), false);

  // 子进程计划运行 5000ms，门禁 timeoutMs=150ms：超时后杀进程树，ok=false、timedOut=true；
  // durationMs < 3000ms 用于确认确实被超时终止而不是等到子进程自然结束（同时给 CI 进程启动留余量）。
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
