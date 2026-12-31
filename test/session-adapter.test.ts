/**
 * 真实 DshSessionAdapter 的契约测试：用窄化的 DshSessionAdapterContext 模拟对象验证与真实 DSH
 * 0.4.0-rc.1 交互时的关键边界。prompt/cancel 等其余方法在本文件不直接调用真实 DSH；
 * 引擎集成测试通过 FakeSessions 覆盖对应的状态机边界。
 *
 * 1. 会话位置参数二选一：DSH 0.4.0-rc.1 的 sessionController.create 只接受 workspaceId 或 cwd 中
 *    恰好一个。挂在 Workspace 下创建时，create 请求不能同时携带 cwd；会话先落在 Workspace 根目录，
 *    阶段子目录（stage cwd）随后通过 Working Directory 服务的 workingDirectory.set(agent, path, signal)
 *    单独应用。没有 Workspace 时仍支持只传 cwd 的路径。ensureCwd 对相同目录是 no-op（幂等），
 *    且已有 user/message 的会话不能再被改目录（真实实现会抛错或保持原样）。
 * 2. 稳定空闲判定：真实 DSH 对存活的 Agent 即使空闲也报告 active=true；驱动“是否空闲”只看
 *    running=false、queue 为空（null 或 []）且 pendingInput 为空。冷会话 active=false 同样满足；
 *    running=true、排队项、待处理输入或 null 状态都不算稳定空闲。引擎在 turn/end 之后用该判定
 *    决定是否可以进入门禁评估，避免会话仍有排队/待处理输入时提前推进。
 * 3. 会话标题：ensureTitle 通过 sessionController.rename 写入用户标题；若最近一条
 *    session/title 已来自用户（本插件先前写入或用户手动改名）则跳过（幂等、不覆盖用户改名），
 *    自动标题（fallback/模型）则可被显式标题取代；读取事件失败时仍尝试 rename。
 *
 * 测试不启动真实 DSH 或文件系统：makeContext() 记录 create/selectModel/setCwd/rename 调用并模拟服务注册表。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  DshAgentRef,
  DshLiveSession,
  DshModelSelection,
  DshSessionAdapterContext,
  DshSessionController,
  DshSessionCreateRequest,
} from '../src/dsh.js';
import { DshSessionAdapter, isSessionStableIdle } from '../src/session-adapter.js';

/** 记录适配器向 DSH 控制器发出的调用，供断言参数形状与幂等行为。 */
interface RecordedCalls {
  /** 传给 sessionController.create 的请求（断言不出现 cwd/workspaceId 同时存在）。 */
  create: DshSessionCreateRequest[];
  /** 传给 sessionController.selectModel 的请求（含 sessionId）。 */
  selectModel: Array<DshModelSelection & { sessionId: string }>;
  /** 传给 workingDirectory.set 的目标路径列表。 */
  setCwd: string[];
  /** 传给 sessionController.rename 的会话标题请求（断言 ensureTitle 的命名与跳过规则）。 */
  rename: Array<{ sessionId: string; title: string }>;
}

/**
 * 构造 DshSessionAdapter 需要的窄上下文与可控替身：
 * - sessionController：
 *   - create：记录请求，并把新会话（仅有 id 与空的 snapshotEvents）写入 sessions 表；
 *   - selectModel：记录请求并回显；
 *   - rename：记录请求并回显接受标题/序号，用于验证 ensureTitle；
 *   - resolveAgent：仅识别 ses_test，其他 id 返回带 code=session/not-found 的错误；
 *   - prompt/cancel：固定返回 { accepted: true }；state：返回冷会话状态
 *     { active:false, running:false, queue:null, pendingInput:[] }。
 * - ctx.get('sessions')：返回按 id 查询 DshLiveSession 的 { get }，供适配器 readEvents 使用；
 * - ctx.get('workingDirectory')：维护 currentCwd 闭包，get 返回当前目录，set 记录并在 calls.setCwd
 *   中追加目标路径、同时更新 currentCwd，用于断言 ensureCwd 的移动与幂等；
 * - 其他服务名返回 undefined。
 * @returns ctx（供 DshSessionAdapter 构造）、calls（调用记录）与 sessions（会话表）。
 */
function makeContext(): {
  ctx: DshSessionAdapterContext;
  calls: RecordedCalls;
  sessions: Map<string, DshLiveSession>;
} {
  const calls: RecordedCalls = { create: [], selectModel: [], setCwd: [], rename: [] };
  const sessions = new Map<string, DshLiveSession>();
  const agent: DshAgentRef = { id: 'ses_test', session: { id: 'ses_test' } };
  let currentCwd = '/workspace';
  const sessionController: DshSessionController = {
    async create(request) {
      calls.create.push(request);
      sessions.set(request.sessionId, { id: request.sessionId, snapshotEvents: () => [] });
      return { sessionId: request.sessionId };
    },
    async selectModel(request) {
      calls.selectModel.push(request);
      return { selected: request };
    },
    async rename(request) {
      calls.rename.push(request);
      return { title: request.title, seq: calls.rename.length };
    },
    async resolveAgent(sessionId) {
      if (sessionId !== 'ses_test') return { error: Object.assign(new Error('not found'), { code: 'session/not-found' }) };
      return { agent };
    },
    async prompt() {
      return { accepted: true };
    },
    async state() {
      return { active: false, running: false, queue: null, pendingInput: [] };
    },
    cancel() {
      return { accepted: true };
    },
  };
  const ctx: DshSessionAdapterContext = {
    sessionController,
    get<T = unknown>(name: string): T | undefined {
      if (name === 'sessions') {
        return { get: (id: string) => sessions.get(id) } as unknown as T;
      }
      if (name === 'workingDirectory') {
        return {
          get: () => currentCwd,
          async set(_agent: DshAgentRef, target: string): Promise<void> {
            calls.setCwd.push(target);
            currentCwd = target;
          },
        } as unknown as T;
      }
      return undefined;
    },
  };
  return { ctx, calls, sessions };
}

// 场景：带 Workspace 创建会话时只传 workspaceId，阶段子目录由 ensureCwd 单独应用；
// 模型覆盖走独立的 selectModel 调用；相同目录的 ensureCwd 是 no-op；无 Workspace 时保留 cwd 创建路径。
test('session adapter passes exactly one location argument and applies a stage subdirectory separately', async () => {
  const { ctx, calls, sessions } = makeContext();
  // DshSessionAdapter 构造时读取 ctx.sessionController，并根据是否存在 selectModel 判定 supportsModelOverride=true。
  const adapter = new DshSessionAdapter(ctx, { logger: { warn() {} } });
  await adapter.create({
    sessionId: 'ses_test',
    workspaceId: 'ws_test',
    cwd: '/workspace/sub',
    agentPreset: 'standard',
    model: { provider: 'p', model: 'm' },
  });
  // 传入 workspaceId 时，create 请求必须且只能带 workspaceId：cwd 不得出现在 controller.create 的参数中。
  assert.deepEqual(calls.create, [{
    sessionId: 'ses_test', workspaceId: 'ws_test', agentPreset: 'standard',
  }]);
  assert.equal('cwd' in calls.create[0], false);
  // 模型覆盖不在 create 请求里，而是 create 成功后单独调用 selectModel。
  assert.deepEqual(calls.selectModel, [{
    sessionId: 'ses_test', provider: 'p', model: 'm',
  }]);
  // ensureCwd 解析 agent、读取当前 cwd，与目标不同且会话尚无 user/message，因此调用
  // workingDirectory.set 移动空白会话。
  await adapter.ensureCwd('ses_test', '/workspace/sub');
  assert.deepEqual(calls.setCwd, ['/workspace/sub']);
  // 第二次相同目录：path.resolve 后相等，直接返回，不再调用 set。
  await adapter.ensureCwd('ses_test', '/workspace/sub');
  assert.equal(calls.setCwd.length, 1, 'same directory is a no-op');
  // controller.create 已登记 live session，因此适配器的 readEvents/hasSession 能观察到它。
  assert.equal(sessions.has('ses_test'), true);

  // 无 Workspace 的 cwd-only 创建路径：没有 workspaceId 时才把 cwd 传给 controller.create，保证二者不会同时出现。
  // A cwd-only creation path remains supported when no Workspace is supplied.
  await adapter.create({ sessionId: 'ses_other', cwd: '/workspace/sub' });
  assert.deepEqual(calls.create.at(-1), { sessionId: 'ses_other', cwd: '/workspace/sub' });
});

// 场景：阶段会话标题规则。ensureTitle 以 sessionController.rename 写入显式用户标题；
// 已有用户标题（包括本插件写入或用户手动改名）时跳过以保持幂等/尊重改名；仅有自动标题
// 时可以覆盖；事件读取失败时仍尝试 rename（真实空白会话通常还没有事件日志）。
test('session adapter writes explicit titles and preserves existing user titles', async () => {
  const { ctx, calls, sessions } = makeContext();
  const adapter = new DshSessionAdapter(ctx, { logger: { warn() {} } });
  // 空白会话（无 session/title）：写入工作流约定标题。
  sessions.set('ses_test', { id: 'ses_test', snapshotEvents: () => [] });
  await adapter.ensureTitle('ses_test', 'Demo flow_Design');
  assert.deepEqual(calls.rename, [{ sessionId: 'ses_test', title: 'Demo flow_Design' }]);

  // 已有用户标题（本插件先前写入或用户手动改名）：跳过 rename，不覆盖、不重复写事件。
  sessions.set('ses_titled', {
    id: 'ses_titled',
    snapshotEvents: () => [{
      type: 'session/title', seq: 0, data: { title: 'Manual name', source: { kind: 'user' } },
    }],
  });
  await adapter.ensureTitle('ses_titled', 'Demo flow_Design');
  assert.equal(calls.rename.length, 1);

  // 仅有自动标题（fallback/模型生成，source.kind !== 'user'）：显式工作流标题应覆盖它。
  sessions.set('ses_auto', {
    id: 'ses_auto',
    snapshotEvents: () => [{
      type: 'session/title', seq: 0, data: { title: 'Auto title', source: { kind: 'fallback' } },
    }],
  });
  await adapter.ensureTitle('ses_auto', 'Demo flow_Implement');
  assert.deepEqual(calls.rename.at(-1), { sessionId: 'ses_auto', title: 'Demo flow_Implement' });
  assert.equal(calls.rename.length, 2);
});

// 场景：isSessionStableIdle 是纯函数判定，用于引擎在 turn/end 后决定是否可进入门禁评估。
// 关键：active 不参与判定（存活 DSH Agent 空闲时仍为 active=true）；只看 running、queue、pendingInput。
test('stable idle accepts a live idle Agent and rejects queued, pending, or running sessions', () => {
  // 存活但空闲的 Agent：active=true、running=false、queue=[]、pendingInput=[] → 稳定空闲。
  assert.equal(isSessionStableIdle({ active: true, running: false, queue: [], pendingInput: [] }), true);
  // 冷会话（active=false、queue=null）同样稳定空闲；queue=null 视作空队列。
  assert.equal(isSessionStableIdle({ active: false, running: false, queue: null, pendingInput: [] }), true);
  // running=true 表示驱动仍在处理 turn → 不空闲。
  assert.equal(isSessionStableIdle({ active: true, running: true, queue: [], pendingInput: [] }), false);
  // queue 非空 → 仍有排队工作，不空闲。
  assert.equal(isSessionStableIdle({ active: true, running: false, queue: [{}], pendingInput: [] }), false);
  // pendingInput 非空 → 有尚未处理的输入（如待审批/追加输入），不空闲。
  assert.equal(isSessionStableIdle({ active: true, running: false, queue: [], pendingInput: ['approval'] }), false);
  // 状态缺失（会话不可读）→ 不能判定为空闲。
  assert.equal(isSessionStableIdle(null), false);
});
