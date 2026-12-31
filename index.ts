/**
 * DSH Host 插件入口（源码）。`package.json` 的 `main` 与 `exports["."]` 指向编译产物 `dist/index.js`；
 * 本文件经 `tsc -p tsconfig.json` 编译后输出 `dist/index.js`，Node 按 ESM 解析其相对导入（源码中的 `./src/plugin.js` 对应编译后的同路径模块）。
 *
 * DSH 加载插件时读取 `apply` 与 `inject` 两个导出（实现位于 `src/plugin.ts`）：
 * - `inject` 声明依赖的宿主服务：`connection`、`sessionController`、`workspaceRegistry`、`sessionData`；
 * - `apply(ctx, config)` 构造文件存储、会话适配器、门禁执行器与工作流引擎，注册 `POST /api/workflow/rpc` 与
 *   `GET /api/workflow/events` 两个已鉴权路由、订阅 `session/event`，并启动引擎初始化/恢复。
 * 包根目录只保留 TypeScript 源码与配置，不生成同名 JS；DSH 按 `package.json` 的 `main`/`exports`
 * 直接加载 `dist/` 中的构建产物。修改本文件或 `src/plugin.ts` 后需重新执行 `npm run build`，
 * DSH 才会加载新产物。
 */
export { apply, inject } from './src/plugin.js';
