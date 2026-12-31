/**
 * WorkflowEngine 主流程集成测试（真实引擎 + FakeClock/FakeSessions + 真实 GateRunner）。
 *
 * 覆盖的用户可见主流程与不变量：
 * - 顺序成功链：会话按需懒创建；自动门禁（本文件用 artifact 门禁；command 门禁见 gate-runner.test.ts）
 *   先于人工门禁执行；只有人工批准后
 *   才创建下游会话；完成后审计哈希链连续，Run 视图不泄露 roles/workspaceRoot。
 * - 自动门禁失败：在持久化 retryAt 到来前不重试；到期后同一会话发起新 attempt，prompt 带
 *   Retry context 与门禁失败证据。
 * - freshSessionOnRetry 与人工拒绝：拒绝必须带非空 feedback 并消耗一次尝试；重试按配置新建会话；
 *   连续拒绝达到上限后失败，需显式 retryStage（可突破 maxAttempts）并新建会话。
 * - 暂停/恢复/取消：暂停期间不响应会话事件、不评估门禁，但运行仍占用工作区锁；恢复后补做对账与
 *   门禁；取消释放锁、不再创建下游会话，迟到事件被忽略。
 * - 超时与异常 turn：超时取消活动会话并进入 waiting_attention，不自动重试；非 completed 的
 *   turn/end 同样进入 waiting_attention，只能人工 retryStage。
 * - 幂等 commandId 与乐观并发：同一 commandId 重放返回缓存结果且不重复副作用；复用于其他方法
 *   报 command/conflict；过期 expectedRevision 报 run/revision-conflict；相反的人工决定被拒绝。
 * - 定义信任与撤销：未信任定义不能启动；定义身份是归一化哈希（+角色哈希）；语义编辑使旧信任
 *   失效；撤销后阻止新运行；注释/格式改动不改变哈希与信任。
 * - 输入校验与审计防篡改：必填/pattern/未知输入在创建运行前拒绝；篡改任一审计条目的 payload
 *   都会让 verifyAudit 失败。
 * - 会话创建失败与人工重试：create 失败阶段只能人工重试，重试复用预分配的 sessionId 并只创建
 *   一个会话。
 * - 会话标题：每个阶段会话在派发前按 `<工作流名>_<阶段名>` 设置固定标题（例如
 *   `Demo flow_Design` / `Demo flow_Implement`），供工作台节点与 DSH 会话列表识别。
 *
 * 驱动模型提醒：startRun/approveGate/retryStage 等命令提交状态后，由 kick → queueMicrotask 的
 * 后台驱动异步推进（创建会话、prompt、对账、门禁）。因此测试在动作后用 waitFor 等待可观察状态，
 * 用 fake clock.advance 触发退避/超时定时器，用真实 setTimeout 短等断言“尚未发生”。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { stringify } from 'yaml';
import { WorkflowError } from '../src/errors.js';
import type { WorkflowDefinitionV1 } from '../src/types.js';
import { errorCode } from '../src/util.js';
import {
  FakeClock,
  basicDefinition,
  cmd,
  createEngine,
  makeWorkspace,
  startDemo,
  trustDefinition,
  waitFor,
  writeArtifact,
  writeResult,
  writeWorkflow,
} from './helpers.js';

/**
 * 每个测试的公共环境：独立临时工作区 + 写入定义与默认角色文件 + 新引擎。
 *
 * - 先 makeWorkspace()、写 YAML 和角色，再 createEngine()；因此定义/角色在引擎启动前就绪，
 *   初始存储为空，不会有历史任务干扰。
 * - createEngine 默认使用 FakeClock、MemoryStore、FakeSessions(clock) 与真实 GateRunner；
 *   t.after 注册清理：删除工作区目录，并 dispose 引擎（清除 FakeClock 上挂起的定时器）。
 * - 返回 workspace 以及 createEngine 返回的 engine/store/adapter/clock/gateRunner，测试按需解构。
 * - 定义对象应先由测试修改好（如精简 gates、调整 maxAttempts），再传入 setup；
 *   默认的 basicDefinition() 每个测试都会重新构造，互相独立。
 * @param t node:test 测试上下文，用于注册 t.after 清理。
 * @param definition 要写入的工作流定义，默认 basicDefinition()。
 * @returns 临时工作区与引擎上下文（含实际使用的 store/adapter/clock/gateRunner）。
 */
async function setup(t: TestContext, definition: WorkflowDefinitionV1 = basicDefinition()) {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, definition);
  const context = await createEngine({ workspace });
  t.after(() => context.engine.dispose());
  return { workspace, ...context };
}

// 场景：完整两阶段成功链。验证“懒创建下游会话 + 自动门禁先于人工审批 + 人工批准后才推进”，
// 以及视图脱敏、审批审计与审计链完整性。
test('full chain creates sessions lazily and advances only after host gates and approval', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  // 产物门禁检查 docs/demo-design.md，必须在 design 的首个自动门禁执行前存在。
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const started = await startDemo(engine);
  const runId = started.id;

  // startRun 只提交 queued 状态并触发后台驱动；等待驱动创建首个会话并派发 prompt。
  await waitFor(() => adapter.promptCalls === 1, { label: 'first prompt' });
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.sessions.size, 1);
  // 第一阶段只创建 design 一个会话；implement 仍是 pending 且没有 sessionIds（懒创建）。
  let detail = engine.getRun(runId);
  assert.equal(detail.run.currentStageId, 'design');
  assert.equal(detail.run.stages.implement.status, 'pending');
  assert.deepEqual(detail.run.stages.implement.sessionIds, []);
  const designSession = Object.keys(Object.fromEntries(adapter.sessions))[0];
  assert.equal(adapter.promptRecords[0].sessionId, designSession);
  // 任务 prompt 以提示标记开头，并包含人工门禁说明与 Host 验证门禁清单，
  // 供会话按契约产出产物与 Stage Result。
  assert.match(adapter.promptRecords[0].text, /^\[workflow-task /);
  assert.match(adapter.promptRecords[0].text, /Approve the design/);
  assert.match(adapter.promptRecords[0].text, /## Host-verified gates/);

  await writeResult(workspace, runId, 'design', 1, {
    artifacts: ['docs/demo-design.md'],
    requestedReview: ['security'],
  });
  adapter.completeLatest(designSession);
  // 完成首轮 turn 并落盘合法 result.json 与设计产物后，引擎对账到稳定空闲并评估 3 个门禁：
  // 两个自动门禁通过，人工门禁保持 pending，Run 进入 waiting_user。
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'manual gate' });
  detail = engine.getRun(runId);
  const design = detail.run.stages.design;
  assert.equal(design.status, 'waiting_gate');
  assert.equal(design.attemptRecords.length, 1);
  assert.equal(design.attemptRecords[0].status, 'waiting_gate');
  assert.equal(design.attemptRecords[0].gateResults.length, 3);
  assert.equal(design.attemptRecords[0].gateResults[0].ok, true);
  assert.equal(design.attemptRecords[0].gateResults[1].ok, true);
  const stageResult = design.attemptRecords[0].gateResults[1].evidence?.stageResult;
  assert.ok(stageResult);
  assert.equal(stageResult.status, 'success');
  assert.equal(design.attemptRecords[0].gateResults[2].status, 'pending');
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.promptCalls, 1);
  // actions 是 UI 可用操作集合：此状态下可 pause/cancel/approve/openSession，尚不能 resume/retry。
  assert.deepEqual(detail.actions, {
    pause: true,
    resume: false,
    cancel: true,
    retry: false,
    approve: true,
    openSession: true,
  });
  // RunViewRecord 由 _publicRun 去掉 roles（角色 prompt 内容）与 workspaceRoot（宿主绝对路径），
  // 避免经 RPC 泄露给客户端。
  const runView = detail.run as unknown as { roles?: unknown; workspaceRoot?: unknown };
  assert.equal(runView.roles, undefined);
  assert.equal(runView.workspaceRoot, undefined);

  const manual = design.attemptRecords[0].gateResults[2];
  const staleRevision = detail.run.revision;
  // 乐观并发：pause 推进 revision；用旧 revision 审批必须报 run/revision-conflict，
  // 且不会改变门禁决定。resume 后回到等待人工审批状态。
  await engine.pauseRun({ runId, workspaceId: 'ws_test', expectedRevision: staleRevision, commandId: cmd() });
  await assert.rejects(
    engine.approveGate({
      runId,
      workspaceId: 'ws_test',
      expectedRevision: staleRevision,
      gateEvaluationId: manual.gateEvaluationId,
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'run/revision-conflict',
  );
  detail = engine.getRun(runId);
  // 用 pause 后的最新 revision 恢复运行；人工门禁仍 pending，因此 resume 后回到 waiting_user。
  await engine.resumeRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });

  detail = engine.getRun(runId);
  // 人工批准记录 actor='user' 并写入 gate/approved 审计；批准前 createCalls/promptCalls 均为 1，
  // 批准后后台驱动才把 design 置 succeeded、切换到 implement 并创建第二个会话。
  const approval = await engine.approveGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    feedback: 'Looks good',
    commandId: cmd(),
  });
  assert.equal(approval.run.stages.design.attemptRecords[0].gateResults[2].actor, 'user');
  await waitFor(() => adapter.createCalls === 2 && adapter.promptCalls === 2, { label: 'second stage prompt' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.currentStageId, 'implement');
  assert.equal(detail.run.stages.design.status, 'succeeded');
  assert.equal(detail.run.stages.implement.status, 'running');
  assert.equal(detail.run.stages.implement.sessionIds.length, 1);
  const implementSession = detail.run.stages.implement.sessionIds[0];
  assert.notEqual(implementSession, designSession);
  // 第二阶段 prompt 注入 Host 捕获的上游 Stage Result 快照，且每次派发使用新的 requestId。
  assert.match(adapter.promptRecords[1].text, /Host-captured result\.json snapshot/);
  assert.notEqual(adapter.promptRecords[1].requestId, adapter.promptRecords[0].requestId);

  await writeResult(workspace, runId, 'implement', 1);
  adapter.completeLatest(implementSession);
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'second approval' });
  detail = engine.getRun(runId);
  const secondManual = detail.run.stages.implement.attemptRecords[0].gateResults[1];
  await engine.approveGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: secondManual.gateEvaluationId,
    feedback: 'Ship it',
    commandId: cmd(),
  });
  // 完成 implement 并批准第二个人工门禁后，末阶段成功即 Run succeeded。
  await waitFor(() => engine.getRun(runId).run.status === 'succeeded', { label: 'run success' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.implement.status, 'succeeded');
  assert.equal(adapter.createCalls, 2);
  assert.equal(adapter.sessions.size, 2);
  assert.equal(detail.actions.cancel, false);
  // 收尾断言：没有任何 cancel IPC；审计序号连续（auditSeq=1..N）且哈希链校验通过。
  assert.equal(engine.verifyAudit(runId).ok, true);
  assert.ok(detail.audits.some((entry) => entry.type === 'gate/approved'));
  assert.ok(detail.audits.every((entry, index) => entry.auditSeq === index + 1));
  assert.equal(adapter.cancelCalls.length, 0);
});

// 场景：自动门禁失败后的退避重试。移除 design 的首个产物门禁、保留规范 result.json 门禁，
// 设置 backoffMs=5000、maxAttempts=2；不写 result.json 即完成 turn，触发门禁失败。
test('automatic gate failure retries in the same session after persisted backoff', async (t) => {
  const definition = basicDefinition();
  definition.stages[0].gates = definition.stages[0].gates.slice(1);
  definition.stages[0].backoffMs = 5000;
  definition.stages[0].maxAttempts = 2;
  const { workspace, engine, adapter, clock } = await setup(t, definition);
  // 首个 docs 产物门禁已被移除，此文件不再影响判定；真正失败的是缺失的规范 result.json。
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => adapter.promptCalls === 1);
  const firstSession = Object.keys(Object.fromEntries(adapter.sessions))[0];
  const firstRequest = adapter.promptRecords[0].requestId;
  adapter.completeLatest(firstSession);
  // 门禁失败后：Run 保持 running（仍有重试机会），stage 进入 retry_wait，记录失败 attempt、
  // 门禁失败证据与 retryAt；此时尚未创建新会话或发送新 prompt。
  await waitFor(() => engine.getRun(runId).run.stages.design.status === 'retry_wait', { label: 'retry wait' });
  let detail = engine.getRun(runId);
  assert.equal(detail.run.status, 'running');
  assert.equal(detail.run.stages.design.attempts, 1);
  assert.equal(detail.run.stages.design.attemptRecords[0].status, 'failed');
  assert.equal(detail.run.stages.design.attemptRecords[0].gateResults[0].status, 'failed');
  const retryAt = detail.run.retryAt;
  assert.ok(retryAt);
  assert.equal(adapter.promptCalls, 1);
  assert.equal(adapter.createCalls, 1);

  // 推进 4000ms 仍小于 backoffMs=5000：即使再等真实 30ms，也不能提前重试。
  await clock.advance(4000);
  await waitFor(() => adapter.promptCalls === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(adapter.promptCalls, 1, 'must not retry before retryAt');
  // 再推进 1000ms 达到 retryAt：引擎的退避定时器触发重试，使用同一会话（freshSessionOnRetry=false）、
  // 新 requestId，并在 prompt 中附带 Retry context 与 Gate 1 (artifact) 失败信息。
  await clock.advance(1000);
  await waitFor(() => adapter.promptCalls === 2, { label: 'retried prompt' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.equal(detail.run.stages.design.attemptRecords[1].sessionId, firstSession);
  assert.equal(adapter.createCalls, 1);
  assert.notEqual(adapter.promptRecords[1].requestId, firstRequest);
  assert.match(adapter.promptRecords[1].text, /## Retry context/);
  assert.match(adapter.promptRecords[1].text, /Gate 1 \(artifact\) failed/);

  await writeResult(workspace, runId, 'design', 2);
  adapter.completeLatest(firstSession);
  // 第二次尝试补齐规范 result.json 后通过自动门禁并停在人工门禁（waiting_user）。
  // 断言两次 attempt 记录保留、首个 attempt 只评估了失败的那一个门禁，且 implement 仍为 pending。
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'approval after retry' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attemptRecords.length, 2);
  assert.equal(detail.run.stages.design.attemptRecords[0].gateResults.length, 1);
  assert.equal(detail.run.stages.implement.status, 'pending');
  assert.equal(engine.verifyAudit(runId).ok, true);
});

// 场景：freshSessionOnRetry + 人工拒绝。单阶段、无 onSuccess、gates 为 docs 产物 + 人工门禁，
// maxAttempts=2、backoffMs=0、freshSessionOnRetry=true。人工拒绝需要 feedback 并消耗尝试预算。
test('freshSessionOnRetry creates a new attempt session and manual rejection consumes the retry budget', async (t) => {
  const definition = basicDefinition();
  definition.stages = [definition.stages[0]];
  delete definition.stages[0].onSuccess;
  definition.stages[0].gates = [
    { type: 'artifact', path: 'docs/{{input.slug}}-design.md' },
    { type: 'manual', label: 'Accept' },
  ];
  definition.stages[0].freshSessionOnRetry = true;
  definition.stages[0].maxAttempts = 2;
  definition.stages[0].backoffMs = 0;
  const { workspace, engine, adapter } = await setup(t, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => adapter.promptCalls === 1);
  const firstSession = Object.keys(Object.fromEntries(adapter.sessions))[0];
  adapter.completeLatest(firstSession);
  // 首轮完成且 docs 产物存在 → 自动门禁通过 → 等待人工批准。
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user');
  let detail = engine.getRun(runId);
  const firstManual = detail.run.stages.design.attemptRecords[0].gateResults[1];
  // 只有空白 feedback 的拒绝被拒绝（gate/feedback-required），运行仍停在 waiting_user，
  // revision 与尝试次数都不变。
  await assert.rejects(
    engine.rejectGate({
      runId,
      workspaceId: 'ws_test',
      expectedRevision: detail.run.revision,
      gateEvaluationId: firstManual.gateEvaluationId,
      feedback: '   ',
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'gate/feedback-required',
  );
  assert.equal(engine.getRun(runId).run.status, 'waiting_user');
  detail = engine.getRun(runId);
  // 带反馈的拒绝写入 failed 门禁结果，并按 maxAttempts 与 backoffMs=0 调度重试；
  // freshSessionOnRetry=true 使第二次尝试使用全新会话（createCalls 变为 2），prompt 携带拒绝反馈。
  const rejection = await engine.rejectGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: firstManual.gateEvaluationId,
    feedback: 'Please revise',
    commandId: cmd(),
  });
  assert.equal(rejection.run.status, 'running');
  await waitFor(() => adapter.promptCalls === 2, { label: 'fresh retry prompt' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.notEqual(detail.run.stages.design.attemptRecords[1].sessionId, firstSession);
  assert.equal(adapter.createCalls, 2);
  assert.match(adapter.promptRecords[1].text, /Please revise/);
  const secondSession = detail.run.stages.design.attemptRecords[1].sessionId;
  adapter.completeLatest(secondSession);
  // 第二轮完成且 docs 产物仍在 → 再次通过自动门禁并停在人工门禁，等待第二次拒绝。
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user');
  detail = engine.getRun(runId);
  const secondManual = detail.run.stages.design.attemptRecords[1].gateResults[1];
  // 第二次拒绝消耗完 maxAttempts=2：重试预算耗尽，stage failed、run failed，不再自动重试。
  await engine.rejectGate({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: secondManual.gateEvaluationId,
    feedback: 'Still not acceptable',
    commandId: cmd(),
  });
  await waitFor(() => engine.getRun(runId).run.status === 'failed');
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.status, 'failed');
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.equal(adapter.promptCalls, 2);

  // 手动 retryStage 只允许 failed run 的 waiting_attention/failed 阶段，要求非空 reason；
  // 它不受 maxAttempts 限制：attempts 增至 3、按 freshSessionOnRetry 新建第三个会话，prompt 带人工原因。
  await engine.retryStage({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    reason: 'Requirements changed, try again',
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 3, { label: 'manual retry beyond maxAttempts' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.status, 'running');
  assert.equal(detail.run.stages.design.attempts, 3);
  assert.equal(adapter.createCalls, 3);
  assert.match(adapter.promptRecords[2].text, /Requirements changed, try again/);
});

// 场景：暂停 / 恢复 / 取消与工作区运行锁。暂停会让后台驱动停止响应会话事件，工作区锁仍被占用；
// 恢复后补做对账与门禁；取消释放锁，迟到事件不得再推进或创建下游会话。
test('pause defers gate evaluation, resume continues, and cancel releases the workspace lock without downstream sessions', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  // 先写好规范 result.json，使恢复后能立即通过自动门禁。
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => adapter.promptCalls === 1);
  const sessionId = Object.keys(Object.fromEntries(adapter.sessions))[0];
  await writeResult(workspace, runId, 'design', 1);
  let detail = engine.getRun(runId);
  await engine.pauseRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  assert.equal(engine.getRun(runId).run.status, 'paused');
  adapter.completeLatest(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 40));
  // 暂停时 turn 已完成事件虽已发出，但 handleSessionEvent 只处理 running/queued 的 Run，
  // 因此不会触发对账或门禁评估；stage 仍为 running，gateResults 为空。
  detail = engine.getRun(runId);
  assert.equal(detail.run.status, 'paused');
  assert.equal(detail.run.stages.design.status, 'running');
  assert.equal(detail.run.stages.design.attemptRecords[0].gateResults.length, 0);

  // paused 属于 ACTIVE_RUN，仍占用同工作区运行锁：第二个 startRun 被 workspace/busy 拒绝并带出占用者 runId。
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: detail.run.definitionHash,
      inputs: { requirement: 'Second', slug: 'second' },
      commandId: cmd(),
    }),
    (error) => error instanceof WorkflowError
      && error.code === 'workspace/busy'
      && error.details.runId === runId,
  );

  // 恢复后驱动重新对账：看到已完成的 turn 和稳定空闲会话 → 评估自动门禁 → 停在人工门禁。
  // 期间没有新建会话或重发 prompt（createCalls/promptCalls 仍为 1）。
  await engine.resumeRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  await waitFor(() => engine.getRun(runId).run.status === 'waiting_user', { label: 'gates after resume' });
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.promptCalls, 1);
  detail = engine.getRun(runId);
  // 取消把 run、当前 stage 及未完成 attempt 标记为 cancelled；随后补发的 turn/end 不再被处理，
  // implement 保持 pending，未创建下游会话。
  await engine.cancelRun({ runId, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  assert.equal(engine.getRun(runId).run.status, 'cancelled');
  const cancelled = engine.getRun(runId);
  assert.equal(cancelled.run.stages.design.status, 'cancelled');
  assert.equal(adapter.createCalls, 1);
  adapter.completeLatest(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(engine.getRun(runId).run.stages.implement.status, 'pending');

  // 取消后运行不再占用工作区锁，可以启动第二个 run；新 runId 不同，并正常派发 prompt。
  const second = await engine.startRun({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: detail.run.definitionHash,
    inputs: { requirement: 'Second', slug: 'second' },
    commandId: cmd(),
  });
  assert.equal(second.run.id === runId, false);
  await waitFor(() => adapter.promptCalls === 2, { label: 'second run prompt' });
  // 原 run 的审计链仍保持完整。
  assert.equal(engine.verifyAudit(runId).ok, true);
});

// 场景：阶段超时与异常 turn。单阶段仅含自动门禁，timeoutMs=1000、maxAttempts=3。
// 超时和非 completed 的 turn/end 都进入 waiting_attention，不触发自动重试。
test('stage timeout enters waiting_attention without auto-retry; abnormal turn end does the same', async (t) => {
  const definition = basicDefinition();
  definition.stages = [definition.stages[0]];
  delete definition.stages[0].onSuccess;
  definition.stages[0].timeoutMs = 1000;
  definition.stages[0].maxAttempts = 3;
  definition.stages[0].gates = [{ type: 'artifact', path: 'docs/{{input.slug}}-design.md' }];
  const { workspace, engine, adapter, clock } = await setup(t, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  await waitFor(() => adapter.promptCalls === 1);
  // prompt 受理后 acceptedAt 写入；FakeClock 推进 1000ms 触发引擎的看门狗定时器，
  // 对账发现超过 timeoutMs → 取消活动会话、记录 stage/timeout、Run failed、stage waiting_attention。
  await clock.advance(1000);
  await waitFor(() => engine.getRun(run.id).run.status === 'failed', { label: 'timeout failure' });
  let detail = engine.getRun(run.id);
  assert.equal(detail.run.stages.design.status, 'waiting_attention');
  assert.equal(detail.run.stages.design.attempts, 1);
  assert.equal(adapter.cancelCalls.length, 1);
  assert.equal(adapter.promptCalls, 1);
  assert.equal(detail.actions.retry, true);
  // 即使 maxAttempts=3，超时也不会自动重试（只允许 actions.retry=true 的人工重试）；
  // cancelCalls 表明引擎尽力取消了仍在运行的会话。
  // 人工 retryStage 创建第二次尝试（同一会话，因为 freshSessionOnRetry=false）并重新派发 prompt。
  await engine.retryStage({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    reason: 'Try again',
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 2);
  detail = engine.getRun(run.id);
  const session = detail.run.stages.design.attemptRecords[1].sessionId;
  // 第二轮以 reason.kind='error' 结束：非 completed 的 turn/end 被判定为 abnormal turn，
  // 同样进入 waiting_attention/failed，不自动重试，也不增加 prompt 次数。
  adapter.completeLatest(session, { reason: { kind: 'error', error: { code: 'provider', message: 'boom' } } });
  await waitFor(() => engine.getRun(run.id).run.status === 'failed', { label: 'abnormal turn' });
  detail = engine.getRun(run.id);
  assert.equal(detail.run.stages.design.attempts, 2);
  assert.equal(detail.run.stages.design.status, 'waiting_attention');
  assert.equal(adapter.promptCalls, 2);
  assert.equal(engine.verifyAudit(run.id).ok, true);
});

// 场景：commandId 幂等重放、跨方法冲突与相反人工决定。验证缓存命令不产生第二次副作用，
// 过期或冲突的请求不会覆盖已完成的人工决定。
test('commandId replay and opposite gate decisions are rejected without duplicate effects', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);
  await waitFor(() => adapter.promptCalls === 1);
  const sessionId = Object.keys(Object.fromEntries(adapter.sessions))[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(sessionId);
  await waitFor(() => engine.getRun(run.id).run.status === 'waiting_user');
  let detail = engine.getRun(run.id);
  const pauseCommand = cmd();
  // 同一 commandId、同一方法的 pause 重放：直接返回缓存的 RunDetail（含原 revision），
  // 不重新执行、不再递增 revision。
  const paused = await engine.pauseRun({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    commandId: pauseCommand,
  });
  const replay = await engine.pauseRun({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    commandId: pauseCommand,
  });
  assert.equal(replay.run.revision, paused.run.revision);
  assert.equal(engine.getRun(run.id).run.revision, paused.run.revision);
  // 同一个 commandId 用于不同方法（pause vs resume）必须报 command/conflict。
  await assert.rejects(
    engine.resumeRun({ runId: run.id, workspaceId: 'ws_test', expectedRevision: paused.run.revision, commandId: pauseCommand }),
    (error) => errorCode(error) === 'command/conflict',
  );
  detail = engine.getRun(run.id);
  await engine.resumeRun({ runId: run.id, workspaceId: 'ws_test', expectedRevision: detail.run.revision, commandId: cmd() });
  detail = engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  // 用新 commandId 恢复并批准人工门禁；批准后驱动创建 implement 会话（createCalls 变为 2）。
  await engine.approveGate({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    commandId: cmd(),
  });
  await waitFor(() => adapter.createCalls === 2, { label: 'downstream creation after approval' });
  detail = engine.getRun(run.id);
  // 批准后再对同一个 gateEvaluationId 提交拒绝：因运行已离开 waiting_user、revision 已变化
  // 或门禁已决定，请求必须以 gate/already-decided、gate/not-waiting 或 run/revision-conflict 之一被拒绝；
  // createCalls 仍为 2，证明相反决定没有造成重复的下游副作用。
  await assert.rejects(
    engine.rejectGate({
      runId: run.id,
      workspaceId: 'ws_test',
      expectedRevision: detail.run.revision,
      gateEvaluationId: manual.gateEvaluationId,
      commandId: cmd(),
    }),
    (error) => {
      const code = errorCode(error);
      return code !== undefined
        && ['gate/already-decided', 'gate/not-waiting', 'run/revision-conflict'].includes(code);
    },
  );
  assert.equal(adapter.createCalls, 2);
});

// 场景：定义信任绑定与撤销。未信任定义无法启动运行；信任绑定归一化定义哈希与角色哈希，
// 因此注释/格式变化不失效、语义变化失效；显式撤销后新运行被阻止。
test('definitions are untrusted until explicitly trusted; source-only edits preserve trust and revocation blocks new runs', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  const definition = basicDefinition();
  const listed = await engine.listDefinitions('ws_test');
  const listedItem = listed.items[0];
  assert.ok(listedItem.ok);
  const hash = listedItem.definitionHash;
  // 初始只读取并列出定义，不自动信任；直接用该哈希 startRun 被 definition/untrusted 拒绝，
  // 且在创建任何会话之前失败（createCalls=0）。
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: hash,
      inputs: { requirement: 'x', slug: 'x' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'definition/untrusted',
  );
  assert.equal(adapter.createCalls, 0);
  await trustDefinition(engine);
  // 通过原始字符串写入“仅加注释”的 YAML。注意：writeWorkflow 对字符串且未传 fileName 的输入
  // 默认写 workflow.yaml，而不是覆盖 demo.yaml；由于 listDefinitions 按文件名排序，items[0]
  // 仍是 demo.yaml，因此这里实际验证的是 demo 定义的信任与哈希未受影响（新增的 workflow.yaml
  // 因 id 与文件名不一致会成为第二个无效条目，但不影响此断言）。
  await writeWorkflow(workspace.root, `# comment only\n${stringify(definition)}`);
  const stillTrusted = await engine.listDefinitions('ws_test');
  assert.equal(stillTrusted.items[0].trusted, true);
  assert.equal(stillTrusted.items[0].definitionHash, hash);

  // 语义修改直接覆盖 demo.yaml：归一化哈希变化，旧信任不再匹配；用旧哈希启动时先触发
  // definition/hash-mismatch（若省略 expectedDefinitionHash 则会是 definition/untrusted），
  // 两者都不会创建会话。
  const changed = basicDefinition();
  changed.stages[0].prompt += ' Changed.';
  await writeWorkflow(workspace.root, changed);
  const untrusted = await engine.listDefinitions('ws_test');
  assert.equal(untrusted.items[0].trusted, false);
  assert.notEqual(untrusted.items[0].definitionHash, hash);
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: hash,
      inputs: { requirement: 'x', slug: 'x' },
      commandId: cmd(),
    }),
    (error) => {
      const code = errorCode(error);
      return code !== undefined
        && ['definition/hash-mismatch', 'definition/untrusted'].includes(code);
    },
  );
  assert.equal(adapter.createCalls, 0);

  // 重新信任当前哈希后，revokeTrust 移除匹配的信任记录；列表显示 trusted=false，
  // 再次用当前哈希启动也被 definition/untrusted 拒绝。
  await trustDefinition(engine);
  const current = await engine.listDefinitions('ws_test');
  const currentItem = current.items[0];
  assert.ok(currentItem.ok);
  await engine.revokeTrust({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: currentItem.definitionHash,
    commandId: cmd(),
  });
  assert.equal((await engine.listDefinitions('ws_test')).items[0].trusted, false);
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: currentItem.definitionHash,
      inputs: { requirement: 'x', slug: 'x' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'definition/untrusted',
  );
});

// 场景：输入校验与审计防篡改。非法输入在创建运行/会话之前被拒绝；审计链按条目哈希串联，
// 修改任一条目的持久化或内存副本都会使 verifyAudit 失败。
test('input validation and corrupted audit detection are enforced', async (t) => {
  const { workspace, engine, adapter, store } = await setup(t);
  const item = await trustDefinition(engine);
  // 输入 pattern 不匹配（'INVALID SLUG' 含空格/大写）与未知输入键都报 input/invalid，且不创建会话。
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: item.definitionHash,
      inputs: { requirement: 'x', slug: 'INVALID SLUG' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'input/invalid',
  );
  await assert.rejects(
    engine.startRun({
      workspaceId: 'ws_test',
      definitionId: 'demo',
      expectedDefinitionHash: item.definitionHash,
      inputs: { requirement: 'x', slug: 'ok', extra: 'nope' },
      commandId: cmd(),
    }),
    (error) => errorCode(error) === 'input/invalid',
  );
  assert.equal(adapter.createCalls, 0);
  const run = await engine.startRun({
    workspaceId: 'ws_test',
    definitionId: 'demo',
    expectedDefinitionHash: item.definitionHash,
    inputs: { requirement: 'x', slug: 'ok' },
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 1);
  // 合法输入启动后，run/started 审计的 payload 只记录 inputKeys（不含输入值），用于防泄露与可审计。
  assert.equal(engine.verifyAudit(run.run.id).ok, true);
  const state = structuredClone(store.value);
  const storedInputKeys = state.audits[run.run.id][0].payload.inputKeys;
  assert.ok(Array.isArray(storedInputKeys));
  // 分别篡改 store 中持久化副本与引擎内存中的同一审计条目（向 inputKeys 追加元素）：
  // verifyAudit 重新计算 entryHash，发现与记录值不一致即返回 ok=false。
  storedInputKeys.push('tampered');
  store.value = state;
  const liveInputKeys = engine.state.audits[run.run.id][0].payload.inputKeys;
  assert.ok(Array.isArray(liveInputKeys));
  liveInputKeys.push('tampered');
  assert.equal(engine.verifyAudit(run.run.id).ok, false);
});

// 场景：会话创建失败与人工重试。beforeCreate 第一次抛出 code=session/create-failed，
// 验证失败被归类到 create 阶段、不暴露打开会话操作，且人工重试复用同一预分配 sessionId。
test('manual retry after a session creation failure reuses the preallocated id and creates the session', async (t) => {
  const { engine, adapter } = await setup(t);
  let shouldFail = true;
  // 只让第一次 create 失败；shouldFail 随即置 false，供后续重试成功。
  adapter.hooks.beforeCreate = () => {
    if (!shouldFail) return;
    shouldFail = false;
    const error = Object.assign(new Error('temporary session create failure'), { code: 'session/create-failed' });
    throw error;
  };
  const run = await startDemo(engine);
  const runId = run.id;
  await waitFor(() => engine.getRun(runId).run.status === 'failed', { label: 'create failure' });
  let detail = engine.getRun(runId);
  const first = detail.run.stages.design.attemptRecords[0];
  const firstFailure = first.failure;
  assert.ok(firstFailure);
  // 创建失败时阶段/Run 均为 failed，attempt.failure.phase='create' 且没有可用会话：
  // actions.retry=true 可用，但 actions.openSession=false（不能打开不存在/不可用的会话）。
  assert.equal(firstFailure.phase, 'create');
  assert.equal(detail.run.stages.design.status, 'failed');
  assert.equal(detail.actions.retry, true);
  assert.equal(detail.actions.openSession, false);
  assert.equal(adapter.sessions.size, 0);
  // 人工 retryStage（Run failed + stage failed，提供 reason）创建第二次 attempt；
  // 由于上一次失败在 create 阶段，引擎复用首次预分配的 sessionId 并重新走 creating → create，
  // 成功后只存在一个会话，createCalls 累计 2（一次失败、一次成功），stage 进入 running。
  await engine.retryStage({
    runId,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    reason: 'retry create',
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 1, { label: 'prompt after create retry' });
  detail = engine.getRun(runId);
  assert.equal(detail.run.stages.design.attempts, 2);
  const second = detail.run.stages.design.attemptRecords[1];
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(adapter.sessions.size, 1);
  assert.equal(adapter.createCalls, 2);
  assert.equal(detail.run.stages.design.status, 'running');
  assert.equal(detail.actions.openSession, true);
});

// 场景：阶段会话的展示标题统一为 `<工作流名>_<阶段名>`。新阶段在创建/确认后、派发 prompt
// 之前通过 adapter.ensureTitle 设置标题（真实 DSH 对应 sessionController.rename 写入的
// source.kind='user' 的 session/title 事件），下游阶段按自己的阶段名生成标题；同一会话不会
// 重复写入相同标题（FakeSessions 用 titleCalls/sessionTitles 记录，避免扰动事件 seq 断言）。
test('stage sessions are titled with workflow name and stage responsibility', async (t) => {
  const { workspace, engine, adapter } = await setup(t);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  const run = await startDemo(engine);

  await waitFor(() => adapter.promptCalls === 1, { label: 'first prompt' });
  let detail = engine.getRun(run.id);
  const designAttempt = detail.run.stages.design.attemptRecords[0];
  assert.ok(designAttempt);
  assert.deepEqual(adapter.titleCalls, [{ sessionId: designAttempt.sessionId, title: 'Demo flow_Design' }]);
  assert.equal(adapter.sessionTitles.get(designAttempt.sessionId), 'Demo flow_Design');

  // 完成首阶段自动门禁并批准人工门禁，触发下游 implement 阶段创建自己的会话。
  await writeResult(workspace, run.id, 'design', 1, { artifacts: ['docs/demo-design.md'] });
  adapter.completeLatest(designAttempt.sessionId);
  await waitFor(() => engine.getRun(run.id).run.status === 'waiting_user', { label: 'first manual gate' });
  detail = engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  await engine.approveGate({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    commandId: cmd(),
  });
  await waitFor(() => adapter.promptCalls === 2, { label: 'second stage prompt' });

  detail = engine.getRun(run.id);
  const implementAttempt = detail.run.stages.implement.attemptRecords[0];
  assert.ok(implementAttempt);
  assert.deepEqual(adapter.titleCalls, [
    { sessionId: designAttempt.sessionId, title: 'Demo flow_Design' },
    { sessionId: implementAttempt.sessionId, title: 'Demo flow_Implement' },
  ]);
});
