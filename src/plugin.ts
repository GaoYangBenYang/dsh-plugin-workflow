import os from 'node:os';
import path from 'node:path';
import type { DshPluginContext, DshWorkspace, DshWorkspaceRegistry } from './dsh.js';
import { WorkflowEngine } from './engine.js';
import { GateRunner } from './gate-runner.js';
import { DshSessionAdapter } from './session-adapter.js';
import { createWorkflowEventHub, createWorkflowRpcHandler } from './rpc.js';
import { FileStore } from './store.js';
import type { WorkflowConfig, WorkflowLogger, WorkspaceInfo } from './types.js';
import { errorStack } from './util.js';

/**
 * DSH Cordis 插件入口：把工作流引擎、RPC/SSE 路由与会话适配器装配进 DSH Host。
 *
 * 激活流程（`apply`）：
 * 1. 解析状态目录并创建 FileStore（`<stateDir>/state.json`）；
 * 2. 创建 `DshSessionAdapter`（真实 DSH 会话边界）、`GateRunner`（产物/命令门禁）与 workspace facade；
 * 3. 创建 `WorkflowEventHub` 与 `WorkflowEngine`，把引擎的 `onChange` 接到 SSE `changed` 广播；
 * 4. 通过 `ctx.connection.fetch.register` 注册两个需要 Host 鉴权的路由：
 *    `POST /api/workflow/rpc`（JSON RPC）与 `GET /api/workflow/events`（SSE）；
 * 5. 桥接 DSH `session/event` 到 `engine.handleSessionEvent`；
 * 6. 注册插件卸载清理（关闭 SSE、释放引擎定时器）；
 * 7. 启动 `engine.init()`；只有初始化成功后 `ready` 才为 true。
 *
 * 就绪语义：插件构造完成不代表引擎可用。`engine.init()` 完成（加载状态、恢复中断的 Run、重新调度）之前，
 * 以及初始化失败之后，RPC 处理器返回 HTTP 503（`workflow/not-ready`），SSE 路由返回 HTTP 503 文本
 * `workflow unavailable`。客户端应把 503 视为可重试的启动状态。
 *
 * 打包关系：仓库根目录的 `cordis.patch.yml` 通过 `insert` 声明了 `name: dsh-plugin-workflow` 条目
 * （id 为 `workflow-orchestrator`），`package.json` 的 `dsh.bundle.patch` 指向该文件；DSH 加载该 patch 时
 * 会实例化本插件并调用 `apply`。修改插件入口名/配置键时需与这份 patch 保持一致。
 *
 * 注意：本模块只做装配，不包含业务规则；业务校验、状态机与持久化都在 `WorkflowEngine` 中完成。
 */

/**
 * Cordis 依赖声明：这些服务必须在 `apply` 之前由 DSH 提供。
 * - `connection`：Host 的鉴权 fetch 路由注册服务（`ctx.connection.fetch.register`）；
 * - `sessionController`：真实 DSH Session 控制面；
 * - `workspaceRegistry`：Workspace/Environment 目录映射；
 * - `sessionData`：只读会话事件数据服务（适配器在非 live Session 时读取事件日志）。
 *
 * 适配器还会通过 `ctx.get` 可选探测 `sessions`、`sessionPersistence`、`agentPresets`、`workingDirectory`，
 * 这些不放入 `inject`，缺失时按兼容降级或显式报错处理（见 `session-adapter.ts`）。
 */
export const inject = ['connection', 'sessionController', 'workspaceRegistry', 'sessionData'];

/**
 * 引擎所需的 Workspace 查询视图：只暴露“按 id 解析”与“列出全部”两个能力，
 * 把引擎与 DSH 的 `workspaceRegistry` 具体形态隔离开。
 */
interface WorkspaceFacade {
  resolveWorkspace(id: string): WorkspaceInfo | undefined;
  listWorkspaces(): WorkspaceInfo[];
}

/**
 * 把 DSH 的 workspace registry / environments 映射为引擎使用的 `WorkspaceInfo` 视图。
 *
 * - Workspace 根目录取 `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`；
 *   Workspace 记录通过 `defaultEnvironmentId` 指向默认环境，这里只取该环境的 main directory，不访问其他 Environment。
 * - 每次调用都实时读取 registry，不做缓存；Workspace 的新增/删除对后续请求立即可见。
 * - 这里只做字段映射，不校验目录是否存在、可读或位于某个边界内；这些检查由 `files.ts` 与引擎在真正访问文件时完成。
 * - `resolveWorkspace` 不返回 `sessionCount`；`listWorkspaces` 返回 `sessionIds?.length ?? 0`。
 * - `registry.get` 只按 id 精确匹配；不存在时返回 undefined，由引擎转换为 `workspace/not-found`。
 */
function workspaceFacade(registry: DshWorkspaceRegistry): WorkspaceFacade {
  return {
    resolveWorkspace(id: string): WorkspaceInfo | undefined {
      const workspace = registry.get(id);
      if (!workspace) return undefined;
      const root = registry.environments.mainDirectory(workspace.defaultEnvironmentId);
      return { id: workspace.id, title: workspace.title, root };
    },
    listWorkspaces(): WorkspaceInfo[] {
      return registry.list().map((workspace: DshWorkspace) => ({
        id: workspace.id,
        title: workspace.title,
        root: registry.environments.mainDirectory(workspace.defaultEnvironmentId),
        sessionCount: workspace.sessionIds?.length ?? 0,
      }));
    },
  };
}

/**
 * Cordis 插件激活入口。
 *
 * 该函数同步完成装配并异步启动引擎；它不等待 `engine.init()`。
 * 失败语义：
 * - 装配阶段的同步异常会直接抛给 Cordis，导致插件激活失败；
 * - `engine.init()` 的异步失败不会抛出未处理拒绝，而是记录 `initError` 并写 error 日志，随后 RPC/SSE 持续返回 503；
 * - 运行时业务错误由引擎抛 `WorkflowError`，经 RPC 层转换为 HTTP 200 + `{ ok: false, error }`。
 *
 * @param ctx DSH/Cordis 插件上下文，提供会话控制、workspace registry、鉴权 fetch 路由与事件订阅。
 * @param config 插件配置；本文件只读取 `stateDir` 与 `gateOutputBytes`，其余键忽略（整个对象会原样传给引擎保存）。
 * @throws 装配阶段由底层（FileStore、引擎构造、路由注册等）抛出的同步异常会向上传播，由 Cordis 处理。
 */
export function apply(ctx: DshPluginContext, config: WorkflowConfig = {}): void {
  // 注入服务不可用时回退到 console；日志只用于诊断，不参与业务流程。
  const logger: WorkflowLogger = ctx.logger ?? console;
  // 状态目录解析顺序：
  //   1. 显式 config.stateDir：直接作为插件状态根目录使用（相对路径按进程 cwd 解析），不再追加子目录；
  //   2. 环境变量 DSH_HOME：`DSH_HOME/dsh-plugin-workflow`；
  //   3. 以上都未提供：`~/.dsh/dsh-plugin-workflow`。
  // 注意这里使用 `??`：只有 config.stateDir 为假值、DSH_HOME 为 null/undefined 时才回退；
  // DSH_HOME 为空字符串时不会回退到 home 目录（仍按空字符串参与 path.join）。
  const stateDir = config.stateDir
    ? path.resolve(config.stateDir)
    : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'dsh-plugin-workflow');
  // FileStore 负责任务状态文件的加载与落盘（临时文件 + fsync + rename，损坏时备份并告警，细节见 store.ts）。
  // 持久化告警统一加上 `workflow:` 前缀，便于在 Host 日志中区分来源。
  const store = new FileStore(path.join(stateDir, 'state.json'), {
    warn: (message: string) => logger.warn?.(`workflow: ${message}`),
  });
  // 真实 DSH 会话适配器：构造时快照 ctx.sessionController；其余可选服务每次调用时经 ctx.get 探测。
  const adapter = new DshSessionAdapter(ctx, { logger });
  // 命令门禁输出上限：仅接受 number 且为安全整数，否则回退 64 KiB。
  // 这里不校验正负或范围；0/负数也会原样传给 GateRunner（可能导致不保留任何输出并过早标记 outputTruncated），
  // 配置合法性校验应在调用方/定义层完成。
  const gateOutputBytes = typeof config.gateOutputBytes === 'number' && Number.isSafeInteger(config.gateOutputBytes)
    ? config.gateOutputBytes
    : 64 * 1024;
  // 引擎总是为命令门禁传入定义中的 timeoutMs，因此这里只配置输出上限；
  // GateRunner.defaultTimeoutMs（默认 10 分钟）当前只是被保存的配置字段，runCommand 不会用它回退。
  const gateRunner = new GateRunner({ maxOutputBytes: gateOutputBytes });
  // workspace facade 每次调用实时查询 registry；eventHub 在引擎之前创建，供 onChange 广播。
  const workspaces = workspaceFacade(ctx.workspaceRegistry);
  const eventHub = createWorkflowEventHub();
  // 就绪门闩：`ready` 仅在 init 成功后置 true；`initError` 一旦写入就保持非 null（当前没有重试）。
  // 二者共同决定 RPC 的 isReady 与 SSE 的 503 分支。
  let ready = false;
  let initError: unknown = null;
  // 引擎通过依赖注入获得所有外部边界（store/adapter/gateRunner/workspace 查询/logger/config）。
  // onChange 不携带数据，只作为“状态已变化”的 SSE 提示；客户端收到后需自行重新拉取。
  const engine = new WorkflowEngine({
    store,
    adapter,
    gateRunner,
    resolveWorkspace: workspaces.resolveWorkspace,
    listWorkspaces: workspaces.listWorkspaces,
    logger,
    config,
    onChange: () => eventHub.broadcast(),
  });

  // RPC 处理器在就绪判断上同时检查 `ready` 与 `initError === null`：
  // 初始化中或初始化失败时，通过传输层校验的 RPC 请求返回 503 workflow/not-ready；
  // 业务错误仍由处理器转换为 HTTP 200 + ok:false。
  const rpcHandler = createWorkflowRpcHandler(engine, {
    logger,
    isReady: () => ready && initError === null,
  });
  // 两个路由都注册在 DSH 的鉴权 fetch 服务上：鉴权由 Host 路由层完成，处理器自身不再做身份校验。
  // requestBody: 'buffered' 让 Host 先缓冲请求体；RPC 处理器按文本读取并执行 1 MiB 上限检查。
  // ctx.effect 会保存 register 返回的注销函数，插件卸载时调用它移除路由。
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/workflow/rpc',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: rpcHandler,
  }), 'workflow: authenticated RPC route');
  // SSE 路由在未就绪时直接返回 503 文本，不建立事件流；就绪后由 eventHub.subscribe 接管响应，
  // 连接生命周期随 request.signal / ReadableStream cancel 清理（见 rpc.ts）。
  // 该路由是 GET，不读取请求体；requestBody 沿用与注册接口一致的 buffered 配置。
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/workflow/events',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      if (!ready || initError !== null) return new Response('workflow unavailable', { status: 503 });
      return eventHub.subscribe(request);
    },
  }), 'workflow: authenticated event stream');
  // 把 DSH 会话事件桥接到引擎：引擎只关心 run 当前 attempt 所属 Session 的 turn/start、turn/end、
  // user/message（其余事件和 Session 在 engine.handleSessionEvent 内被忽略）。
  // 这里只负责“唤醒”引擎重新对账，不直接推进状态，也不在此处做异步等待；订阅随 Cordis 插件作用域清理。
  ctx.on('session/event', (session, event) => {
    engine.handleSessionEvent(session, event);
  });
  // 卸载清理顺序：先关闭所有 SSE 客户端并停止广播，再释放引擎定时器。
  // 注意：这不会取消 DSH 中已创建的 Session，也不会删除状态文件；进行中的 Run 依赖下次启动时
  // engine.init() 的状态恢复逻辑（见 engine.ts）。engine.dispose() 之后引擎不再推进。
  ctx.effect(() => () => {
    eventHub.close();
    engine.dispose();
  }, 'workflow: engine lifetime');

  // 启动初始化但不阻塞 apply：成功后再开放 RPC/SSE；失败则记录错误并保持 503。
  // 这里使用 then(onFulfilled, onRejected) 吞掉异步拒绝，避免未处理 Promise 拒绝导致 Host 进程报错；
  // 当前实现不自动重试 init，需要 Cordis 重新加载插件（或宿主重启）才会再次尝试。
  engine.init().then(
    () => {
      ready = true;
    },
    (error: unknown) => {
      initError = error;
      logger.error?.(`workflow: failed to initialize: ${errorStack(error)}`);
    },
  );
}
