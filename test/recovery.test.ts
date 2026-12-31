/**
 * 崩溃恢复（C1–C11）自动化测试。
 *
 * 验证框架：
 * - 不使用真实断电或随机 sleep，而是在指定故障窗口用钩子/门禁包装器/存储包装器捕获一份
 *   `structuredClone(store.value)` 的 StoreState 快照，然后让当前引擎抛错并 dispose；
 *   再用 `createEngine({ ..., initial: snapshot, recover: true })` 在同一临时工作区上重建引擎，
 *   模拟“宿主进程重启后从持久状态恢复”。
 * - 跨“重启”保留的外部件只有两类：同一个 FakeClock（假时间不重置）与同一个 FakeSessions
 *   （代表 DSH 侧持久存在的会话与事件日志）。新引擎拥有全新的 Store、内存状态、定时器与驱动；
 *   旧引擎在 dispose 后不再处理定时器。重建前把 adapter.onEvent 置 null 可避免旧引擎在 init
 *   期间仍收到事件，createEngine 会在新引擎 init 完成后重新接上桥接。
 * - 恢复入口是 WorkflowEngine.init({ initial, recover: true })：先把非终态 Run 当前 attempt 上
 *   仍为 pending 的自动门禁标为 stale（审计 gate/stale，原因 host-restart），再对 cancelled 的
 *   Run 尽力取消活动会话，随后重挂退避/超时定时器并 kick 所有 queued/running 的 Run。
 *
 * 贯穿各用例的不变量（断言重点）：
 * 1. 每个 Attempt 至多被受理一次：会话日志中带 promptMarker 的 user/message 至多一条，
 *    prompt 不会重复发送（C1–C5、C10）。
 * 2. 每个上游阶段至多创建一个下游会话，且只有门禁通过/人工批准后才创建（C7–C9）。
 * 3. 已持久化的自动门禁结果与人工决定在重启后不被丢弃、不重复评估/询问；未知结果的
 *    pending 自动门禁标 stale 并递增 generation 重评，不把未知当成通过（C6–C8）。
 * 4. 已持久化的退避时间 retryAt 在重启后继续生效，不提前、不重复派发（C10）。
 * 5. 已取消的运行保持 cancelled，恢复时尽力取消仍活动的 turn，迟到事件不推进、不创建下游（C11）。
 * 6. 恢复是幂等的：已成功的上游阶段不重新验收，已记录的决定不重复审计（C7–C9）。
 *
 * 用例在文件中的顺序为 C1、C2、C3、C4、C5、C6、C7、C8、C10、C11、C9；每个测试上方的注释
 * 给出该用例实际注入的崩溃窗口与预期恢复行为（以测试实际内容为准）。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { GateRunner } from '../src/gate-runner.js';
import { MemoryStore } from '../src/store.js';
import type { GateExecutor, StoreState, WorkflowDefinitionV1 } from '../src/types.js';
import {
  FakeClock,
  FakeSessions,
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
 * 在“状态即将保存”时注入一次崩溃的存储包装器。
 *
 * - 委托 inner 读/写；load 直接读取 inner 当前内容。
 * - save(state)：若尚未崩溃且 predicate(structuredClone(state)) 为真，则不写入 inner，而是把
 *   即将持久化的状态保存为 snapshot、置 crashed=true，然后抛出 code=injected/crash 的错误，
 *   模拟进程在状态转换完成、持久化尚未提交时退出。之后的 save 会跳过注入直接委托 inner。
 * - 测试把 snapshot 当作“崩溃瞬间已落盘的持久状态”，通过 initial 重启引擎；不读取 inner，
 *   因为崩溃后被引擎 catch 的清理动作可能继续向 inner 写入失败状态。
 * - predicate 由用例按具体门禁/阶段/审计条件定义，用来把崩溃点精确放在人工批准保存后（C7）
 *   或自动门禁通过保存后（C8）。
 */
class CrashOnSaveStore extends MemoryStore {
  /** 真正承载“磁盘”的底层内存存储。 */
  inner: MemoryStore;
  /** 判断某次 save 的状态是否命中注入条件；收到的是深拷贝，避免测试误触引擎内存。 */
  predicate: (state: StoreState) => boolean;
  /** 命中崩溃时“即将写入”的状态快照；未命中/未崩溃时为 null。 */
  snapshot: StoreState | null;
  /** 是否已经注入过崩溃（确保只注入一次，后续 save 正常放行）。 */
  crashed: boolean;

  /**
   * @param inner 底层存储。
   * @param predicate 命中时要模拟崩溃的待保存状态判定。
   */
  constructor(inner: MemoryStore, predicate: (state: StoreState) => boolean) {
    super();
    this.inner = inner;
    this.predicate = predicate;
    this.snapshot = null;
    this.crashed = false;
  }

  /** 直接读取底层存储；恢复测试用 initial 快照启动，通常不会走到这里。 */
  override async load(): Promise<StoreState> {
    return this.inner.load();
  }

  /**
   * 命中 predicate 的第一次保存：记录待保存状态快照并抛错，不写入 inner；
   * 其余情况（包括已崩溃后的重试保存）委托给 inner.save。
   * @param state 引擎即将持久化的完整状态。
   */
  override async save(state: StoreState): Promise<void> {
    if (!this.crashed && this.predicate(structuredClone(state))) {
      this.crashed = true;
      this.snapshot = structuredClone(state);
      throw Object.assign(new Error('injected crash before persistence'), { code: 'injected/crash' });
    }
    await this.inner.save(state);
  }
}

/**
 * 恢复用例的公共文件系统夹具：临时工作区、写入定义（默认 basicDefinition）、
 * 预先写好 design 产物 docs/demo-design.md。与 engine.test.ts 的 setup 不同，这里不创建引擎：
 * 每个 Cx 用例自行构造 FakeClock/FakeSessions/MemoryStore/引擎，以便精确控制崩溃注入点和
 * “重启”时保留哪些依赖。测试结束后仍需自行 dispose 引擎；工作区由 t.after 清理。
 * @param t node:test 测试上下文。
 * @param definition 要写入的工作流定义，默认 basicDefinition()。
 * @returns 包含临时工作区（根目录与 ws_test id）的对象。
 */
async function setup(t: TestContext, definition: WorkflowDefinitionV1 = basicDefinition()) {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await writeWorkflow(workspace.root, definition);
  await writeArtifact(workspace, 'docs/demo-design.md', '# Design\n');
  return { workspace };
}

/**
 * 断言钩子/包装器确实捕获到了快照，并缩窄 StoreState|null 类型，供后续断言与 init 使用。
 * 若故障注入点没有触发，测试会在此立即失败，而不是在后续读取属性时抛出难懂的错误。
 * @param snapshot 钩子或存储包装器捕获的待持久化状态。
 * @returns 非空的 StoreState 快照。
 */
function requireSnapshot(snapshot: StoreState | null): StoreState {
  assert.ok(snapshot);
  return snapshot;
}

// C1 崩溃窗口：startRun 已持久化 queued 并进入 creating（预分配 sessionId/requestId 已落盘），
// 在 adapter.create 的 beforeCreate 钩子中快照并抛错——此时 create 尚未创建任何 DSH 会话。
// 预期恢复：init 重新 kick，creating intent 驱动 _createStageSession；hasSession 为 false 时用同一
// 预分配 sessionId 创建会话，再以同一 requestId 派发 prompt，最终只存在一个会话。
test('C1: crash after creating intent and before create reconciles with the preallocated sessionId', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  // 仅在第一次创建时触发：记录引擎当时已持久化的 store.value（stage=creating、intent 已生成），
  // 随后抛错让首次引擎停止。
  adapter.hooks.beforeCreate = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected create crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C1 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  // 快照中：design 阶段为 creating，attempt 已有预分配 sessionId；会话尚未在 FakeSessions 中创建。
  assert.equal(snapshot.runs[run.id].stages.design.status, 'creating');
  assert.equal(intent.sessionId.length > 0, true);

  adapter.hooks = {};
  // 清空钩子后以快照重启；新引擎 recover 重挂并 kick，creating intent 继续执行。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(snapshot),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === 1, { label: 'prompt after C1 recovery' });
  const recovered = second.engine.getRun(run.id);
  // 复用同一 sessionId 与 requestId，只创建一个会话；prompt 一次。
  assert.equal(recovered.run.stages.design.attemptRecords[0].sessionId, intent.sessionId);
  assert.equal(adapter.sessions.size, 1);
  assert.equal(adapter.sessions.has(intent.sessionId), true);
  assert.equal(adapter.promptRecords[0].requestId, intent.requestId);
});

// C2 崩溃窗口：adapter.create 已将会话写入 FakeSessions，但引擎尚未把 creating 确认/推进为
// dispatching（afterCreate 钩子快照并抛错）。
// 预期恢复：creating intent 恢复时 hasSession 返回 true，只做 ensureModel/ensureCwd 确认并转为
// dispatching，然后 prompt；不得再次调用 create，会话数保持 1。
test('C2: crash after create and before confirmation does not create a second session', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  // afterCreate 在会话入表之后触发：store 中仍是 creating，但 DSH 侧会话已存在。
  adapter.hooks.afterCreate = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected post-create crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C2 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  // 快照状态仍为 creating；会话表中已有预分配 id 的会话，createCalls 已计 1。
  assert.equal(snapshot.runs[run.id].stages.design.status, 'creating');
  assert.equal(adapter.sessions.has(intent.sessionId), true);
  // 记录重启前的 create 次数，恢复后断言它不再增长。
  const createCallsBeforeRecovery = adapter.createCalls;

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === 1, { label: 'prompt after C2 recovery' });
  // 恢复路径复用既有会话：create 未再调用，使用同一 requestId/sessionId 派发一次 prompt，随后进入 running。
  assert.equal(adapter.createCalls, createCallsBeforeRecovery);
  assert.equal(adapter.promptRecords[0].requestId, intent.requestId);
  assert.equal(adapter.promptRecords[0].sessionId, intent.sessionId);
  assert.equal(adapter.sessions.size, 1);
  await waitFor(() => second.engine.getRun(run.id).run.stages.design.status === 'running', { label: 'C2 running' });
  assert.equal(second.engine.getRun(run.id).run.stages.design.status, 'running');
});

// C3 崩溃窗口：dispatching 意图已持久化（baselineSeq=-1、promptDigest、promptMarker、requestId 已落盘），
// 但 prompt 尚未生效——beforePrompt 钩子在追加 user/message 之前快照并抛错。
// 预期恢复：dispatching intent 重新派发，沿用同一 requestId；会话日志中带 promptMarker 的
// user/message 恰好一条，attempt 仍为第 1 次，不重复创建会话。
test('C3: crash after dispatch intent and before prompt reuses the same requestId exactly once', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  // prompt 已计数但 beforePrompt 尚未写入 user/message：store 仍停在 dispatching。
  adapter.hooks.beforePrompt = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected pre-prompt crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C3 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  // 快照确认：阶段 dispatching、baselineSeq 已固定为 -1（初始无事件）、promptDigest 已持久化；
  // 此时会话日志里还没有任务消息，因此恢复必须真正发送 prompt。
  assert.equal(snapshot.runs[run.id].stages.design.status, 'dispatching');
  assert.equal(intent.baselineSeq, -1);
  const promptDigest = intent.promptDigest;
  assert.ok(promptDigest);
  assert.match(promptDigest, /^sha256:[0-9a-f]{64}$/);

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptRecords.some((record) => record.requestId === intent.requestId), { label: 'C3 prompt' });
  // 注意：第一次（崩溃）调用已在 promptRecords 中留下计数与记录，但 beforePrompt 抛错使事件未入日志；
  // 恢复后再次派发同一 requestId，日志中带 promptMarker 的 user/message 仍恰好一条。
  await waitFor(() => {
    const session = adapter.sessions.get(intent.sessionId);
    return session !== undefined && session.events.some((event) => event.type === 'user/message'
      && JSON.stringify(event.data).includes(String(intent.promptMarker)));
  }, { label: 'C3 durable task message' });
  const session = adapter.sessions.get(intent.sessionId);
  assert.ok(session);
  const taskMessages = session.events.filter((event) => event.type === 'user/message'
    && JSON.stringify(event.data).includes(String(intent.promptMarker)));
  // 通过会话日志中带 promptMarker 的 user/message 数量验证“至多一次持久任务消息”，
  // 并确认恢复没有额外增加 attempt 次数。
  assert.equal(taskMessages.length, 1);
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
});

// C4 崩溃窗口：prompt 已被受理（user/message 已入日志、会话已置 active/running），但引擎尚未来得及
// 写 acceptedAt/转为 running——afterPrompt 钩子快照并抛错。
// 预期恢复：dispatching intent 先读取会话日志，通过 baselineSeq+promptMarker 找到已持久化的任务消息，
// 走 prompt/reconciled 分支直接转 running；不再次调用 prompt，随后可正常完成并进入门禁。
test('C4: crash after prompt admission and before acceptedAt reconciles from the durable task marker', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  let capturedSnapshot: StoreState | null = null;
  // afterPrompt 在 user/message 入日志且 active/running 置位后触发：store 仍是 dispatching，未写 acceptedAt。
  adapter.hooks.afterPrompt = () => {
    capturedSnapshot = structuredClone(store.value);
    throw new Error('injected post-prompt crash');
  };
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => capturedSnapshot !== null, { label: 'C4 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  // 断言这个窗口：store 仍为 dispatching；DSH 侧已有一条 user/message，且 promptCalls 已计数。
  assert.equal(snapshot.runs[run.id].stages.design.status, 'dispatching');
  const promptsBeforeRecovery = adapter.promptCalls;
  const session = adapter.sessions.get(intent.sessionId);
  assert.ok(session);
  assert.equal(session.events.some((event) => event.type === 'user/message'), true);

  adapter.hooks = {};
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => second.engine.getRun(run.id).run.stages.design.status === 'running', { label: 'C4 reconciled running' });
  // 恢复时从日志识别已受理事实：promptCalls 不增加、attempts 仍为 1，阶段进入 running。
  assert.equal(adapter.promptCalls, promptsBeforeRecovery);
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(intent.sessionId);
  // 再写入规范 result.json 并完成 turn，验证恢复后的状态机能继续走到人工门禁（waiting_user）。
  await waitFor(() => second.engine.getRun(run.id).run.status === 'waiting_user', { label: 'C4 forward progress' });
});

// C5 崩溃窗口：prompt 已被受理且引擎已持久化 running（acceptedAt 已写），turn 仍在运行中时宿主退出。
// 预期恢复：restart 不重发 prompt（只观察日志/状态），等待同一会话的 turn/end；
// 随后补齐 result.json 并完成最新 turn，引擎观察完成并正常进入门禁，attempt 次数仍为 1。
test('C5: restart while a turn is running observes it without resending the prompt', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  // promptCalls=1 表示 acceptedAt/running 已落盘；直接快照运行中状态。
  const snapshot = structuredClone(store.value);
  first.engine.dispose();
  const intent = snapshot.runs[run.id].stages.design.attemptRecords[0];
  // 快照显示 design 处于 running；记录恢复前 prompt 次数。
  assert.equal(snapshot.runs[run.id].stages.design.status, 'running');
  const promptsBeforeRecovery = adapter.promptCalls;

  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await new Promise((resolve) => setTimeout(resolve, 40));
  // 恢复后等待 40ms：running 阶段只做对账观察，不会重新创建会话或重发 prompt。
  assert.equal(adapter.promptCalls, promptsBeforeRecovery);
  // 同一会话完成后，新引擎通过重挂的 onEvent 收到 turn/end，对账进入门禁并等待人工批准。
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(intent.sessionId);
  await waitFor(() => second.engine.getRun(run.id).run.status === 'waiting_user', { label: 'C5 observed completion' });
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
});

// C6 崩溃窗口：自动门禁（docs 产物）已持久化 pending intent（generation=1，gateEvaluationId 以 :1 结尾），
// 真实 GateRunner 已算出结果，但在引擎写回结果前，包装器快照并抛错——结果对宿主未知。
// 预期恢复：init 把 pending 自动门禁标为 stale（审计 gate/stale, host-restart）；驱动重新评估时
// 递增 generation（新 id 以 :2 结尾）重跑该门禁，不把未知结果当通过；后续规范 result.json 门禁
// 照常评估，最终停在人工门禁。上游会话/prompt 不重建。
test('C6: a pending automatic gate becomes stale and is re-evaluated with a new generation after restart', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const store = new MemoryStore();
  const adapter = new FakeSessions(clock);
  const realRunner = new GateRunner();
  let capturedSnapshot: StoreState | null = null;
  let crashed = false;
  // crashingRunner 先执行真实门禁（产生真实证据），随后在第一次评估时抓取 store.value 快照并抛错，
  // 模拟“门禁已执行但结果未持久化”。store 中已有 pending intent，因此不能假定失败或成功。
  const crashingRunner: GateExecutor = {
    evaluateArtifact: async (args) => {
      const outcome = await realRunner.evaluateArtifact(args);
      if (!crashed) {
        crashed = true;
        capturedSnapshot = structuredClone(store.value);
        throw new Error('injected post-evaluation crash');
      }
      return outcome;
    },
    runCommand: (args) => realRunner.runCommand(args),
  };
  const first = await createEngine({ workspace, clock, store, adapter, gateRunner: crashingRunner });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const intent = (await first.engine.getRun(run.id)).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(intent.sessionId);
  await waitFor(() => capturedSnapshot !== null, { label: 'C6 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  const pending = snapshot.runs[run.id].stages.design.attemptRecords[0].gateResults[0];
  // 快照中：自动门禁 0 仍是 pending、generation=1（gateEvaluationId 以 :1 结尾）；恢复必须重评。
  assert.equal(pending.status, 'pending');
  assert.match(pending.gateEvaluationId, /:1$/);

  adapter.onEvent = null;
  // 断开旧桥接后改用真实 GateRunner 重启；init 会先把 pending 自动门禁标 stale，再 kick 驱动。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    gateRunner: realRunner,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => second.engine.getRun(run.id).run.status === 'waiting_user', { label: 'C6 rerun to approval' });
  const detail = second.engine.getRun(run.id);
  const results = detail.run.stages.design.attemptRecords[0].gateResults;
  // 重评后门禁 0 以 generation=2 通过（id 以 :2 结尾）；门禁 1 的规范 result.json 证据携带
  // 已解析的 Stage Result；审计中存在 gate/stale，且没有新建会话/重发 prompt。
  assert.equal(results[0].status, 'passed');
  assert.match(results[0].gateEvaluationId, /:2$/);
  const stageResult = results[1].evidence?.stageResult;
  assert.ok(stageResult);
  assert.equal(stageResult.status, 'success');
  assert.ok(detail.audits.some((entry) => entry.type === 'gate/stale'), 'stale gate intent is audited');
  assert.equal(adapter.promptCalls, 1);
  assert.equal(adapter.createCalls, 1);
});

// C7 崩溃窗口：人工批准已写入状态（门禁 status=passed、actor=user，run=running）并记录 gate/approved 审计，
// 但在该次保存真正落到 inner 前，CrashOnSaveStore 快照并抛错。
// 预期恢复：从快照重启后，已通过的人工门禁不再询问、也不再写第二条 gate/approved 审计；
// 引擎只做一次阶段完成与下游创建，implement 会话仅创建一次。
test('C7: a persisted manual approval advances once after restart without asking again', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const baseStore = new MemoryStore();
  const first = await createEngine({ workspace, clock, store: baseStore, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const attempt = first.engine.getRun(run.id).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(attempt.sessionId);
  await waitFor(() => first.engine.getRun(run.id).run.status === 'waiting_user');
  const detail = first.engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  // 精确匹配“人工门禁 2 已由 user 通过”的保存：此时批准结果已在内存状态里，但尚未提交到 inner。
  const crashStore = new CrashOnSaveStore(baseStore, (state) => {
    const gate = state.runs[run.id]?.stages?.design?.attemptRecords?.[0]?.gateResults?.[2];
    return gate?.actor === 'user' && gate?.status === 'passed';
  });
  // Replace the store through a fresh engine so the approved-decision save is the crash point.
  first.engine.dispose();
  const beforeApproval = structuredClone(crashStore.inner.value);
  const approvedRun = beforeApproval.runs[run.id];
  // 替换为新引擎（store 换成 CrashOnSaveStore）并从批准前快照启动，使 approveGate 的保存命中崩溃注入。
  const approveEngine = (await createEngine({
    workspace,
    clock,
    adapter,
    store: crashStore,
    initial: beforeApproval,
  })).engine;
  // approveGate 内部已修改状态并写审计，但保存被注入崩溃；命令抛错，引擎回滚内存状态（快照仍保留批准结果）。
  await assert.rejects(
    approveEngine.approveGate({
      runId: run.id,
      workspaceId: 'ws_test',
      expectedRevision: approvedRun.revision,
      gateEvaluationId: manual.gateEvaluationId,
      feedback: 'Approved before crash',
      commandId: cmd(),
    }),
    /injected crash/,
  );
  approveEngine.dispose();
  const snapshot = crashStore.snapshot;
  assert.ok(snapshot);
  // 快照即“已批准但尚未推进到下游”的窗口：run=running、人工门禁 passed、actor=user。
  assert.equal(snapshot.runs[run.id].status, 'running');
  assert.equal(snapshot.runs[run.id].stages.design.attemptRecords[0].gateResults[2].status, 'passed');
  const promptsBefore = adapter.promptCalls;
  adapter.onEvent = null;
  // 重启后恢复流程看到人工门禁已 passed，直接完成 design 并切换到 implement；不会再次询问或追加批准审计。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === promptsBefore + 1, { label: 'C7 downstream prompt' });
  const recovered = second.engine.getRun(run.id);
  // 只增加一次下游 prompt，createCalls=2（design + implement）；gate/approved 审计恰好一条（不重复记录）。
  assert.equal(recovered.run.currentStageId, 'implement');
  assert.equal(recovered.run.status, 'running');
  assert.equal(adapter.createCalls, 2);
  const designAudit = recovered.audits.filter((entry) => entry.type === 'gate/approved');
  assert.equal(designAudit.length, 1);
});

// C8 崩溃窗口：自动门禁全部通过且结果/证据已写入状态（阶段仍为 waiting_gate），但在该次保存提交前
// 捕获快照并抛错——尚未执行 stage/succeeded、stage/ready 与下游创建。
// 预期恢复：重启后直接看到两个自动门禁均 passed，跳过重评，完成 design 并只创建一个 implement 会话；
// 门禁结果仍为 2 条（不重复评估），design 正常 succeeded。
test('C8: persisted automatic gate success finalizes and creates exactly one downstream session after restart', async (t) => {
  const definition = basicDefinition();
  // 两阶段都去掉人工门禁：design 保留 docs 产物 + 规范 result.json 两个自动门禁，implement 仅保留
  // 规范 result.json 门禁，便于验证全自动通过后的恢复。
  definition.stages[0].gates = definition.stages[0].gates.slice(0, 2);
  definition.stages[1].gates = definition.stages[1].gates.slice(0, 1);
  const { workspace } = await setup(t, definition);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const baseStore = new MemoryStore();
  const first = await createEngine({ workspace, clock, store: baseStore, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const attempt = first.engine.getRun(run.id).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  // 崩溃点：门禁 1（规范 result.json）为 passed、阶段仍 waiting_gate、且最后一条审计正好是 gate/passed。
  // The save immediately after the second automatic gate passes is the crash point.
  const crashedSave = new CrashOnSaveStore(baseStore, (state) => {
    const gate = state.runs[run.id]?.stages?.design?.attemptRecords?.[0]?.gateResults?.[1];
    return gate?.status === 'passed' && state.runs[run.id].stages.design.status === 'waiting_gate'
      && state.audits[run.id]?.at(-1)?.type === 'gate/passed';
  });
  first.engine.dispose();
  const beforeGate = structuredClone(crashedSave.inner.value);
  // 用崩溃前的快照重放该轮 turn：completeLatest 重新发出 turn/start、turn/end，让新引擎对账到
  // waiting_gate 并评估门禁；保存 gate/passed 时触发崩溃注入。
  const replay = (await createEngine({
    workspace,
    clock,
    adapter,
    store: crashedSave,
    initial: beforeGate,
  })).engine;
  adapter.onEvent = (sessionId, event) => replay.handleSessionEvent({ id: sessionId }, event);
  adapter.completeLatest(attempt.sessionId);
  await waitFor(() => crashedSave.snapshot !== null, { label: 'C8 snapshot' });
  replay.dispose();
  const snapshot = crashedSave.snapshot;
  assert.ok(snapshot);
  // 快照中：design 仍为 waiting_gate，两个门禁均已 passed（结果与证据已持久化），下游未创建。
  assert.equal(snapshot.runs[run.id].stages.design.status, 'waiting_gate');
  assert.equal(snapshot.runs[run.id].stages.design.attemptRecords[0].gateResults[1].status, 'passed');
  const createsBefore = adapter.createCalls;
  adapter.onEvent = null;
  // 重启恢复：已通过的自动门禁不再重评，直接收尾 design 并创建 implement 会话。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.createCalls === createsBefore + 1, { label: 'C8 downstream creation' });
  const recovered = second.engine.getRun(run.id);
  // createCalls 仅增加 1 次（下游 implement）；design succeeded、当前阶段为 implement；
  // design attempt 的门禁结果仍为 2 条，证明恢复没有重复评估门禁。
  assert.equal(recovered.run.currentStageId, 'implement');
  assert.equal(recovered.run.stages.design.status, 'succeeded');
  assert.equal(recovered.run.stages.design.attemptRecords[0].gateResults.length, 2);
});

// C10 崩溃窗口：自动门禁失败后阶段进入 retry_wait 且已持久化 retryAt（由 backoffMs=10000 计算），
// 在退避期间宿主退出（直接快照 store.value，不注入其他故障）。
// 预期恢复：假时间已过去 7000ms，重启后按 retryAt - now = 3000ms 剩余时间重挂定时器；
// 再推进 2000ms 仍不派发，补足到 10000ms 后才用同一会话重试，attempts 变为 2 且 prompt 只增一次。
test('C10: retry_wait honors the persisted retryAt after restart and never dispatches early', async (t) => {
  const definition = basicDefinition();
  definition.stages[0].gates = definition.stages[0].gates.slice(1);
  definition.stages[0].maxAttempts = 2;
  definition.stages[0].backoffMs = 10000;
  const { workspace } = await setup(t, definition);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const store = new MemoryStore();
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const session = Object.keys(Object.fromEntries(adapter.sessions))[0];
  // 不写规范 result.json 就完成 turn：化简后列表的第一个自动门禁（规范 result.json）失败，
  // 引擎按 backoffMs=10000 调度退避重试。
  adapter.completeLatest(session);
  await waitFor(() => first.engine.getRun(run.id).run.stages.design.status === 'retry_wait');
  // 快照记录 retry_wait 状态与绝对 retryAt；随后推进假时间 7000ms（引擎已 dispose，无定时器）。
  const snapshot = structuredClone(store.value);
  first.engine.dispose();
  const promptsBefore = adapter.promptCalls;
  await clock.advance(7000);
  // 重启时距离 retryAt 还剩约 3000ms：恢复只重挂剩余退避，不立即重试。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  // 再推进 2000ms（累计 9000ms）并等真实 30ms：仍早于 retryAt，prompt 次数与 attempts 不变。
  await clock.advance(2000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(adapter.promptCalls, promptsBefore, 'still waiting before the persisted retryAt');
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 1);
  // 补足 1000ms 到达 retryAt：定时器触发重试，同一会话新增 attempt 2 并派发一次新 prompt。
  await clock.advance(1000);
  await waitFor(() => adapter.promptCalls === promptsBefore + 1, { label: 'retry after remaining backoff' });
  assert.equal(second.engine.getRun(run.id).run.stages.design.attempts, 2);
  assert.equal(second.engine.getRun(run.id).run.stages.design.attemptRecords[1].sessionId, session);
});

// C11 崩溃窗口：cancelRun 已持久化 run/stage/attempt=cancelled（并清理 retryAt/pausedFrom），但在
// 取消 IPC 真正作用于仍活动的会话前“重启”：测试手动把会话状态恢复为 active/running 并清空
// cancelCalls，再以取消后的 store 快照重启。
// 预期恢复：init 对 cancelled 的 Run 尽力取消仍 active 的会话；随后补发的迟到 turn 事件不会改变
// cancelled 状态、不会创建下游会话或重发 prompt。
test('C11: a cancelled run stays cancelled after restart, cancels an active turn, and ignores late events', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const store = new MemoryStore();
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const sessionId = Object.keys(Object.fromEntries(adapter.sessions))[0];
  let detail = first.engine.getRun(run.id);
  await first.engine.cancelRun({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    commandId: cmd(),
  });
  // cancelRun 之后手动还原会话为 active/running 并清空 cancelCalls，构造“取消已落盘、取消 IPC 未生效”的窗口。
  // Simulate the crash window after cancel persisted but before the cancel IPC.
  adapter.require(sessionId).state.active = true;
  adapter.require(sessionId).state.running = true;
  adapter.cancelCalls.length = 0;
  const snapshot = structuredClone(store.value);
  first.engine.dispose();
  adapter.onEvent = null;
  // 重启时 init 会对 cancelled 的 Run 调用 _cancelRunSessionBestEffort：getState 看到活动会话后发送 cancel。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.cancelCalls.includes(sessionId), { label: 'recovered cancel IPC' });
  // 迟到完成事件不会让已取消运行推进：Run/Stage 保持 cancelled，会话数与 prompt 次数不增加。
  adapter.completeLatest(sessionId);
  await new Promise((resolve) => setTimeout(resolve, 30));
  detail = second.engine.getRun(run.id);
  assert.equal(detail.run.status, 'cancelled');
  assert.equal(detail.run.stages.design.status, 'cancelled');
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.promptCalls, 1);
});

// C9 崩溃窗口：上游 design 已成功、run 已切换到 implement 并持久化其 creating intent（预分配 sessionId），
// 但在下游 create 完成前崩溃——beforeCreate 钩子在 createCalls===2（首次为 design 会话）时快照并抛错。
// 预期恢复：恢复只续做 implement 的创建与派发，不重新评估/验收 design；上游 succeeded 审计恰好一条，
// 下游复用预分配 sessionId 并成功 prompt。
test('C9: a downstream stage with a persisted creating intent resumes without re-checking the upstream again', async (t) => {
  const { workspace } = await setup(t);
  const clock = new FakeClock();
  const adapter = new FakeSessions(clock);
  const store = new MemoryStore();
  let capturedSnapshot: StoreState | null = null;
  const first = await createEngine({ workspace, clock, store, adapter });
  const run = await startDemo(first.engine);
  await waitFor(() => adapter.promptCalls === 1);
  const designAttempt = first.engine.getRun(run.id).run.stages.design.attemptRecords[0];
  await writeResult(workspace, run.id, 'design', 1);
  adapter.completeLatest(designAttempt.sessionId);
  await waitFor(() => first.engine.getRun(run.id).run.status === 'waiting_user');
  const detail = first.engine.getRun(run.id);
  const manual = detail.run.stages.design.attemptRecords[0].gateResults[2];
  // 只拦截第二次 create（下游 implement）：计数在调用钩子前已加 1，因此条件为 createCalls===2。
  // 快照时 design 已 succeeded、currentStageId=implement、implement 处于 creating。
  adapter.hooks.beforeCreate = (options) => {
    if (adapter.createCalls === 2) {
      capturedSnapshot = structuredClone(store.value);
      throw new Error('injected downstream create crash');
    }
  };
  // 批准后命令保存（manual passed）并 kick 驱动；驱动完成 design 收尾、切换到 implement、写入
  // creating intent，然后调用 adapter.create，在钩子中捕获快照并抛错。
  await first.engine.approveGate({
    runId: run.id,
    workspaceId: 'ws_test',
    expectedRevision: detail.run.revision,
    gateEvaluationId: manual.gateEvaluationId,
    commandId: cmd(),
  });
  await waitFor(() => capturedSnapshot !== null, { label: 'C9 snapshot' });
  first.engine.dispose();
  const snapshot = requireSnapshot(capturedSnapshot);
  // 快照确认：上游已成功且当前阶段为 implement，下游处于 creating，意图中已有预分配 sessionId。
  assert.equal(snapshot.runs[run.id].currentStageId, 'implement');
  assert.equal(snapshot.runs[run.id].stages.design.status, 'succeeded');
  assert.equal(snapshot.runs[run.id].stages.implement.status, 'creating');
  const implementIntent = snapshot.runs[run.id].stages.implement.attemptRecords[0];
  adapter.hooks = {};
  // 清空钩子后重启：init 从 implement 的 creating intent 续建下游会话并派发 prompt，不回头重评 design。
  const second = await createEngine({
    workspace,
    clock,
    adapter,
    store: new MemoryStore(),
    initial: snapshot,
  });
  t.after(() => second.engine.dispose());
  await waitFor(() => adapter.promptCalls === 2, { label: 'C9 downstream prompt' });
  const recovered = second.engine.getRun(run.id);
  // 下游会话复用快照中的 sessionId 且确实存在于 FakeSessions；design 的 stage/succeeded 审计只有一条，
  // 证明恢复没有重复验收上游。
  assert.equal(recovered.run.currentStageId, 'implement');
  assert.equal(recovered.run.stages.design.status, 'succeeded');
  assert.equal(recovered.run.stages.implement.attemptRecords[0].sessionId, implementIntent.sessionId);
  assert.equal(adapter.sessions.has(implementIntent.sessionId), true);
  assert.equal(recovered.audits.filter((entry) => entry.type === 'stage/succeeded' && entry.payload.stageId === 'design').length, 1);
});
