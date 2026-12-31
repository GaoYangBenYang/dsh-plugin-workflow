/**
 * 工作区路径安全与文件读取工具。
 *
 * 本模块为定义校验（definition.ts）、Stage Result 校验（stage-result.ts）、
 * gate-runner 与 engine 提供统一的路径边界：工作流 YAML 与 Stage Result 中的路径
 * 都视为不可信输入，工作区根目录是唯一信任锚点。
 *
 * 安全模型分两层：
 * 1. 词法规范化（normalizeRelativePath，纯函数、不访问文件系统）：
 *    只接受 POSIX 风格的工作区相对路径；拒绝 NUL、反斜杠、盘符前缀、POSIX/Windows
 *    绝对路径、`..` 段，以及（默认情况下的）通配符；`.` 与空段会被折叠。
 * 2. 真实路径解析（resolveInsideWorkspace）：
 *    先 realpath 工作区根，再对目标最近的已存在前缀执行 lstat/realpath，确保词法路径
 *    与符号链接解析后的位置都仍在根内；不存在的后缀按词法拼接到已解析前缀。
 *    因此指向工作区外部的符号链接、悬空链接会被拒绝，而不存在的目标路径仍可被安全地
 *    表示（exists=false），供后续用途判断。
 * - glob 只用于 writeScope 模式匹配：`*` 匹配段内任意字符，独占整段的 `**` 可跨目录，
 *   其余元字符按字面量处理；具体语义见 globToRegExp（不支持字符类、花括号展开或否定）。
 *
 * 约束与假设：
 * - 路径检查是“解析时刻”的快照，返回值不是沙箱句柄；在检查与后续读取/写入之间文件系统
 *   仍可能变化（TOCTOU）。面对不可信的并发修改，调用方需要额外的原子性保证。
 * - writeScope 的 glob 匹配（matchesWriteScope / globToRegExp）设计为 advisory 匹配工具
 *   （当前仓库内没有调用方），不是写权限强制；engine 也明确把 writeScope 作为 advisory
 *   展示给执行者。
 * - 读取上限：readWorkspaceFile 默认 16 MiB（先 stat 再 read）；Stage Result 文件在
 *   stage-result.ts 中另有 1 MiB 上限；定义文件上限在 definition.ts 中为 512 KiB。
 * - 路径错误统一抛出 WorkflowError（errors.ts），错误码稳定，例如
 *   path/outside-workspace、path/not-found、path/unreadable、path/not-file、
 *   path/too-large、workspace/not-found。
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { WorkflowError } from './errors.js';
import type { GateSchemaIssue, JsonObject } from './types.js';
import { errorCode, errorMessage } from './util.js';

/**
 * `normalizeRelativePath` 的词法选项。
 *
 * @property allowDot - 当规范化后没有任何有效路径段（原值为空、`.`、`./` 等）时，是否允许
 *   返回 `'.'`（工作区根）。默认 `true`；Stage Result 的 artifacts、artifact gate 路径、
 *   writeScope 等要求具体目标的场景传 `false`。
 * @property allowGlob - 是否允许 `*` 通配符。默认 `false`；只有 writeScope 这类模式字符串
 *   应传 `true`，实际文件系统读取/解析不要开启。
 * @property code - 词法校验失败时抛出的 `WorkflowError.code`，默认
 *   `'path/outside-workspace'`。调用方目前都使用默认值；该选项允许上层把词法错误映射成
 *   自己的错误码（注意 `resolveInsideWorkspace` 会把非默认码再包装为越界错误）。
 */
export interface RelativePathOptions {
  allowDot?: boolean;
  allowGlob?: boolean;
  code?: string;
}

/**
 * `resolveInsideWorkspace` 的选项：沿用词法规范化选项，并额外允许任意附加键。
 *
 * 目前 `resolveInsideWorkspace` 只把该对象原样传给 `normalizeRelativePath`，后者只读取
 * `allowDot` / `allowGlob` / `code`，其余键会被忽略。索引签名只是为了兼容把更宽配置对象
 * 直接传入的调用方，不代表这些键会产生效果。
 */
export interface ResolveOptions extends RelativePathOptions {
  [key: string]: unknown;
}

/**
 * `resolveInsideWorkspace` 的结果，描述一个已通过词法 + 符号链接边界检查的工作区路径。
 *
 * @property workspaceRoot - 经 `realpath` 规范化后的工作区根绝对路径（信任锚点）。
 * @property relative - 规范化后的工作区相对 POSIX 路径；根目录时为 `'.'`。
 * @property path - 解析后的绝对路径。目标存在时是目标的 realpath；目标不存在时由最近已存在
 *   前缀的 realpath 与剩余后缀拼接而成。
 * @property exists - 解析时目标本身是否存在（`lstat` 命中完整路径）。不存在的路径仍会得到
 *   位于工作区内的 `path`；悬空符号链接会直接抛错，不会返回 `exists=false`。
 * @property rootExists - 成功返回时恒为 `true`，表示工作区根已被验证存在且为目录。
 */
export interface ResolvedPath {
  workspaceRoot: string;
  relative: string;
  path: string;
  exists: boolean;
  rootExists: true;
}

/**
 * `readWorkspaceFile` 的结果：在 `ResolvedPath` 之上附带本次读取的字节快照。
 *
 * @property bytes - 实际读取到的原始字节（Buffer）。不要假设它等于之前 `stat` 的大小：
 *   文件可能在 stat 与 readFile 之间被修改。
 * @property size - `bytes.byteLength`，即本次实际读取的字节数。
 * @property text - 用指定 encoding 解码 `bytes` 得到的文本；默认 UTF-8，非法序列按 Node
 *   规则替换为 U+FFFD，不做严格编码校验。
 * @property sha256 - 对本次读取字节计算的 `sha256:<64 位十六进制>`，用于内容绑定/审计。
 */
export interface ResolvedFile extends ResolvedPath {
  bytes: Buffer;
  size: number;
  text: string;
  sha256: string;
}

/**
 * `isDirectoryInside` 的结果：路径解析结果加上目标是否为目录。
 *
 * 目标不存在时 `exists=false` 且 `isDirectory=false`（不抛错）；存在时通过 `stat` 判断类型。
 */
export interface DirectoryInfo extends ResolvedPath {
  isDirectory: boolean;
}

/**
 * JSON Schema 校验结果（`validateJsonSchema` / `validateStageResultAgainstSchema`）。
 *
 * - `ok`：值是否通过校验；schema 自身编译失败时也为 `false`。
 * - `schemaError`：仅当 schema 编译失败时存在；此时不会执行数据校验，`errors` 为空。
 * - `errors`：数据校验失败时的 AJV 错误映射：`path` 取 `instancePath`（根路径回退为 `/`），
 *   `message` 缺失时回退 `'schema violation'`，`keyword` 为 AJV 关键字。AJV 开启
 *   `allErrors`，会收集全部错误；`required` 类错误的 `path` 指向缺失属性所在的父对象
 *   （未展开 `params.missingProperty`）。
 */
export interface JsonSchemaValidation {
  ok: boolean;
  schemaError?: string;
  errors: GateSchemaIssue[];
}

/**
 * 构造统一的工作区越界错误，供 `resolveInsideWorkspace` 抛出。
 *
 * @param message - 面向调用方的错误说明。
 * @param details - 附加上下文（通常包含原始 `path`），写入 `WorkflowError.details`。
 * @returns 错误码固定为 `'path/outside-workspace'` 的 `WorkflowError` 实例。
 * @remarks 只构造并返回错误，不抛出；由调用方按需 `throw`。
 */
function badPath(message: string, details: Record<string, unknown> = {}): WorkflowError {
  return new WorkflowError('path/outside-workspace', message, details);
}

/**
 * 词法校验并规范化工作流可控的相对路径，不访问文件系统。
 *
 * 工作流路径在所有平台上都使用 `/` 作为分隔符：
 * - 拒绝非字符串、含 NUL 的值；
 * - 拒绝反斜杠、以盘符开头的路径，以及 `path.posix` / `path.win32` 判定的绝对路径
 *   （因此 UNC 路径也会被拒绝）；
 * - 拒绝任何原始段恰好为 `..` 的路径（不做折叠，`a/../b` 同样失败）；
 * - 默认拒绝任何段中的 `*`；仅在 `allowGlob` 时放行，并且 `**` 必须独占整个路径段；
 * - 折叠空段与 `.` 段，返回以 `/` 连接的规范形式；
 * - 折叠后若没有任何有效段：`allowDot=true` 返回 `'.'`，否则拒绝。
 *
 * 注意：这里只做词法约束，不解析符号链接、不检查存在性，也不做 URL 解码或 Unicode
 * 归一化（`%2e%2e` 只是普通文件名）；仅拒绝开头的盘符前缀，其他位置出现的 `:` 不过滤。
 * 实际访问文件系统前必须再经过 `resolveInsideWorkspace`。
 *
 * @param value - 待校验的路径值；类型为 `unknown`，因为来自 YAML/JSON 的输入不可信。
 * @param options - 见 `RelativePathOptions`，默认 `allowDot: true`、`allowGlob: false`、
 *   `code: 'path/outside-workspace'`。
 * @returns 规范化后的工作区相对 POSIX 路径；根路径表示为 `'.'`（仅当允许）。
 * @throws {WorkflowError} 任何词法违规都会抛出，错误码为 `options.code`（默认
 *   `'path/outside-workspace'`），消息说明具体原因。
 */
export function normalizeRelativePath(
  value: unknown,
  { allowDot = true, allowGlob = false, code = 'path/outside-workspace' }: RelativePathOptions = {},
): string {
  // 1) 类型与 NUL：路径必须是字符串；NUL 是非法路径字符，必须拒绝。
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new WorkflowError(code, 'Path must be a string without NUL characters');
  }
  // 2) 分隔符与绝对路径：拒绝反斜杠、开头的盘符前缀，以及 POSIX/Windows 绝对路径。
  //    这样同一份工作流定义在 Windows 与 POSIX 上具有一致的路径语义。
  if (value.includes('\\') || /^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new WorkflowError(code, `Path must be a workspace-relative POSIX path: ${value}`);
  }
  const rawSegments = value.split('/');
  // 3) 段级检查：任何原始段恰好为 '..' 都直接拒绝，绝不通过折叠消除遍历。
  if (rawSegments.some((segment) => segment === '..')) {
    throw new WorkflowError(code, `Path may not contain '..': ${value}`);
  }
  //    非 glob 场景下，任何 '*' 都是非法通配符（'?'、'[' 等不算通配符，按字面量处理）。
  if (!allowGlob && rawSegments.some((segment) => segment.includes('*'))) {
    throw new WorkflowError(code, `Path may not contain wildcards: ${value}`);
  }
  // 4) 规范化：丢弃空段与 '.' 段；重复斜杠、首尾斜杠和 '.' 因此被折叠。
  const segments = rawSegments.filter((segment) => segment !== '' && segment !== '.');
  // 5) 空路径语义由 allowDot 决定：允许时表示工作区根，否则视为非法。
  if (segments.length === 0) {
    if (!allowDot) throw new WorkflowError(code, 'Path may not be empty');
    return '.';
  }
  // 6) glob 规则：'**' 必须独占一个路径段（如 '**' 或 'a/**' 中的整段），
  //    'a**'、'a/***/b' 这类混用形式一律拒绝，避免通配语义含糊。
  if (allowGlob) {
    for (const segment of segments) {
      if (segment.includes('**') && segment !== '**') {
        throw new WorkflowError(code, `Glob '**' must occupy a whole path segment: ${value}`);
      }
    }
  }
  return segments.join('/');
}

/**
 * 判断 `target` 是否位于 `root` 之内（或等于 `root`）。
 *
 * @param root - 已规范化的绝对根路径（通常是 `realpath` 结果）。
 * @param target - 待比较的绝对路径。
 * @returns 位于根内（含根自身）返回 `true`。
 * @remarks 只做路径字符串关系判断，不访问文件系统、不解析符号链接，调用方需保证两个参数
 *   都已规范化。Windows 上在 `path.relative` 之后将结果转小写比较，以容忍同一路径的大小写
 *   差异；不同盘符会让 `path.relative` 返回绝对路径，从而被判为不在根内。其他平台区分
 *   大小写。以 `..` 开头但不是 `..` 段的名字（如 `..foo`）不会被误判为越界。
 */
function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  // Windows 文件系统大小写不敏感，统一转小写比较；POSIX 保持大小写敏感。
  const comparable = process.platform === 'win32' ? relative.toLowerCase() : relative;
  // 相等（''）、不以 '..' 段 / '..<分隔符>' 开头、且不是绝对路径 => 位于根内。
  return comparable === '' || (!comparable.startsWith(`..${path.sep}`) && comparable !== '..' && !path.isAbsolute(comparable));
}

/**
 * 将工作区相对路径解析为位于工作区内的绝对路径，并验证词法与符号链接两层边界。
 *
 * 解析流程：
 * 1. 先用 `normalizeRelativePath` 做词法校验（默认 `path/outside-workspace` 错误原样透传；
 *    自定义 `code` 等其他错误会被包装为 `path/outside-workspace` 并附带 `path` 详情）；
 * 2. 校验 `workspaceRoot` 非空，`realpath` 后确认是目录（失败抛 `workspace/not-found`）；
 * 3. 在规范根下做词法 `path.resolve`，再次确认仍在根内（纵深防御）；
 * 4. 从目标位置向上查找最近的已存在条目（`lstat`，不跟随链接），只把 `ENOENT` 当不存在；
 * 5. 对已存在前缀做 `realpath`，拒绝悬空/越界链接，并确认真实前缀仍在根内；
 * 6. 把不存在的剩余后缀接到真实前缀后，再做一次包含性检查。
 *
 * `exists` 仅在完整目标路径本身存在时为 `true`；目标不存在时仍返回位于工作区内的
 * `path`（真实前缀 + 后缀），便于调用方表示待创建路径。悬空符号链接、指向工作区外的
 * 符号链接（即使目标不存在）都会抛出 `path/outside-workspace`。`lstat` 遇到
 * `ENOTDIR`、权限错误等非 `ENOENT` 错误时会抛 `path/unreadable`。
 *
 * @param workspaceRoot - 工作区根路径；必须存在且为目录，否则抛 `workspace/not-found`。
 * @param relativePath - 待解析的工作区相对路径（不可信输入，通常来自 YAML/Stage Result）。
 * @param options - 传给 `normalizeRelativePath` 的词法选项，默认 `allowDot: true`。
 * @returns 解析结果快照（`ResolvedPath`）。
 * @throws {WorkflowError} `path/outside-workspace`：词法越界、工作区根为空、符号链接逃逸或
 *   悬空、解析后越界；`path/unreadable`：无法检查路径或找不到工作区根；
 *   `workspace/not-found`：工作区根 realpath/stat 失败或不是目录。
 * @remarks 检查结果不是文件系统锁；返回后链接/目录结构仍可能变化（TOCTOU）。调用方应尽快
 *   使用返回的 `path`，且不要把它本身当作沙箱边界。
 */
export async function resolveInsideWorkspace(
  workspaceRoot: string,
  relativePath: unknown,
  options: ResolveOptions = {},
): Promise<ResolvedPath> {
  let normalized: string;
  try {
    normalized = normalizeRelativePath(relativePath, options);
  } catch (error) {
    // 默认越界错误保留原对象；其他错误码（如调用方自定义 code）或未知异常统一归为越界。
    if (error instanceof WorkflowError && error.code === 'path/outside-workspace') throw error;
    throw badPath(errorMessage(error), { path: relativePath });
  }
  // 工作区根是唯一信任锚点：必须是非空字符串，随后还要 realpath 成真实目录。
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    throw badPath('Workspace root is unavailable');
  }
  let rootReal: string;
  try {
    // 解析根自身的符号链接，并确认它是目录；根级别的失败使用独立的 workspace/not-found。
    rootReal = await realpath(workspaceRoot);
    const rootStat = await stat(rootReal);
    if (!rootStat.isDirectory()) throw new Error('workspace root is not a directory');
  } catch (error) {
    throw new WorkflowError('workspace/not-found', `Workspace directory is unavailable: ${errorMessage(error)}`);
  }
  // 在规范根下构造词法目标；normalizeRelativePath 已拒绝 '..'，这里再做一次包含性检查。
  const lexical = path.resolve(rootReal, ...normalized.split('/'));
  if (!isInside(rootReal, lexical)) throw badPath(`Path escapes the workspace: ${String(relativePath)}`, { path: relativePath });

  // 自目标向上寻找最近的已存在条目：用 lstat 而不是 stat，避免把“悬空链接”当成不存在；
  // 只有 ENOENT 表示这一级（或中间目录）不存在，其他错误（ENOTDIR、EACCES 等）不可安全放行。
  let existing = lexical;
  let found = false;
  for (;;) {
    try {
      await lstat(existing);
      found = true;
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw new WorkflowError('path/unreadable', `Could not inspect path: ${String(relativePath)}`, { path: relativePath });
      }
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  // 理论上从目标向上必然能命中已存在祖先（至少文件系统根）；!found 是异常环境下的
  // 防御性分支，按不可读处理。
  if (!found) throw new WorkflowError('path/unreadable', `Could not locate workspace root: ${workspaceRoot}`);
  let realPrefix: string;
  try {
    // 已存在前缀必须能 realpath；悬空链接或解析失败一律拒绝，不猜测其指向。
    realPrefix = await realpath(existing);
  } catch {
    throw badPath(`Broken or escaping symlink at ${String(relativePath)}`, { path: relativePath });
  }
  // 真实前缀（含符号链接解析结果）必须仍在规范根内，这是防止链接逃逸的关键检查。
  if (!isInside(rootReal, realPrefix)) {
    throw badPath(`Path resolves outside the workspace: ${String(relativePath)}`, { path: relativePath });
  }
  // 目标不存在时，把剩余（不存在的）后缀接到真实前缀上；目标存在时 tail 为空。
  const tail = path.relative(existing, lexical);
  const resolved = tail ? path.resolve(realPrefix, tail) : realPrefix;
  // 拼接后再次确认包含关系（纵深防御）。
  if (!isInside(rootReal, resolved)) throw badPath(`Path escapes the workspace: ${String(relativePath)}`, { path: relativePath });
  // exists 只在完整目标本身存在时为 true；rootExists 在成功返回时恒为 true。
  return {
    workspaceRoot: rootReal,
    relative: normalized,
    path: resolved,
    exists: found && existing === lexical,
    rootExists: true,
  };
}

/**
 * 读取工作区内的常规文件并返回字节/文本/哈希快照。
 *
 * 读取前先经 `resolveInsideWorkspace` 检查路径与符号链接边界，并要求目标存在、是常规文件
 * （`stat.isFile()`，跟随已解析的内部符号链接）且大小不超过 `maxBytes`。随后用 `readFile`
 * 读取全部内容；返回的 `bytes`/`size`/`sha256` 均基于本次实际读到的字节，`text` 按
 * `encoding` 解码。
 *
 * @param workspaceRoot - 工作区根（必须是已存在目录）。
 * @param relativePath - 工作区相对路径（不可信输入）。
 * @param options - 读取选项，默认 `maxBytes = 16 MiB`、`encoding = 'utf8'`；`encoding`
 *   只影响 `text` 解码，不影响 `bytes`/`sha256`。
 * @returns `ResolvedFile`：解析结果 + 本次读取的字节快照。
 * @throws {WorkflowError} 路径解析错误（`path/outside-workspace`、`workspace/not-found` 等）；
 *   `path/not-found`：目标不存在；`path/unreadable`：`stat` 失败；`path/not-file`：
 *   不是常规文件；`path/too-large`：`stat` 大小超过 `maxBytes`（details 含
 *   `bytes`/`maxBytes`）。`readFile` 阶段自身的 I/O 错误不会被包装，会原样抛出。
 * @remarks 大小检查基于读取前的 `stat`，随后 `readFile` 会完整读取文件，没有再按
 *   `maxBytes` 校验实际字节数；文件在两次调用之间变大或被替换时存在 TOCTOU 窗口。
 *   `text` 的解码可能以替换字符掩盖非法 UTF-8，需要严格编码校验的调用方应直接检查
 *   `bytes`。
 */
export async function readWorkspaceFile(
  workspaceRoot: string,
  relativePath: unknown,
  { maxBytes = 16 * 1024 * 1024, encoding = 'utf8' as BufferEncoding } = {},
): Promise<ResolvedFile> {
  // 先完成路径边界与存在性解析（包含符号链接逃逸检查）。
  const resolved = await resolveInsideWorkspace(workspaceRoot, relativePath);
  // 目标必须已存在；不存在与不可读使用不同错误码，便于上层区分用户输入错误与宿主问题。
  if (!resolved.exists) {
    throw new WorkflowError('path/not-found', `File does not exist: ${String(relativePath)}`, { path: relativePath });
  }
  let info;
  try {
    // stat 跟随已解析的内部符号链接，用于确认目标类型与大小。
    info = await stat(resolved.path);
  } catch (error) {
    throw new WorkflowError('path/unreadable', `Could not read file: ${errorMessage(error)}`, { path: relativePath });
  }
  if (!info.isFile()) {
    throw new WorkflowError('path/not-file', `Path is not a regular file: ${String(relativePath)}`, { path: relativePath });
  }
  // 先用 stat 大小做上限检查，避免把明显过大的文件读入内存（但不是并发安全的硬上限）。
  if (info.size > maxBytes) {
    throw new WorkflowError('path/too-large', `File exceeds ${maxBytes} bytes: ${String(relativePath)}`, {
      path: relativePath,
      bytes: info.size,
      maxBytes,
    });
  }
  const bytes = await readFile(resolved.path);
  // 以下快照字段全部来自本次读取到的实际字节；sha256 固定带 sha256: 前缀。
  return {
    ...resolved,
    bytes,
    size: bytes.byteLength,
    text: bytes.toString(encoding),
    sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

/**
 * 根据 schema 的 `$schema` 声明创建 AJV 实例。
 *
 * 仅当 `$schema` 是字符串且包含 `'2020-12'` 时使用 `Ajv2020`（JSON Schema 2020-12）；
 * 其余情况使用默认 `Ajv`（draft-07 语义）。统一开启 `allErrors`（收集全部错误）、
 * `strict: false`（放宽严格模式）与 `allowUnionTypes: true`（允许 type 数组写法）。
 * 本模块不注册自定义 format 或关键字，也没有远程 `$ref` 加载器配置。
 *
 * @param schema - 待编译的 JSON Schema；这里只用来读取 `$schema`，实际编译由调用方完成。
 * @returns 配置好的 AJV 实例；`Ajv` 与 `Ajv2020` 的类型定义不同，这里通过类型断言统一为
 *   `Ajv`，仅影响静态类型，不改变运行时行为。
 * @remarks 方言选择是简单的子串判断，不是完整方言解析；其他 `$schema`（如 2019-09）
 *   不会被路由到对应实现，可能在编译时报错，由调用方决定如何处理。本函数导出以便复用；
 *   当前仓库内只有本文件的 `compileJsonSchema` 调用它。
 */
export function makeAjv(schema: unknown): Ajv {
  // 通过 $schema 子串判断是否为 2020-12 方言；缺省或其他值走默认 AJV（draft-07）。
  const declared = schema && typeof schema === 'object' ? (schema as { $schema?: unknown }).$schema : undefined;
  const use2020 = typeof declared === 'string' && declared.includes('2020-12');
  const AjvClass = use2020 ? Ajv2020 : Ajv;
  return new AjvClass({ allErrors: true, strict: false, allowUnionTypes: true }) as unknown as Ajv;
}

/**
 * 编译 JSON Schema 并返回 AJV 校验函数。
 *
 * @param schema - JSON Schema 对象。
 * @returns AJV 的 `ValidateFunction`；调用后可通过其 `errors` 读取最近一次校验错误。
 * @throws AJV 在 schema 非合法 JSON Schema、引用无法解析或方言不受支持时会抛出异常；本函数
 *   不捕获，由调用方映射（definition.ts 映射为 `schema/invalid-jsonschema`，
 *   `validateJsonSchema` 映射为 `schemaError`）。
 * @remarks 每次调用都会新建 AJV 实例并编译；需要反复校验同一 schema 的调用方可缓存返回的
 *   校验函数。定义校验只需确认 schema 可编译，会调用后丢弃返回值。
 */
export function compileJsonSchema(schema: JsonObject | object): ValidateFunction {
  const ajv = makeAjv(schema);
  return ajv.compile(schema);
}

/**
 * 编译并执行一次 JSON Schema 校验，把 AJV 错误映射为可序列化的结构。
 *
 * @param value - 已解析的 JSON 值（例如 Stage Result 或 artifact JSON）。
 * @param schema - JSON Schema 对象。
 * @returns `{ ok, schemaError?, errors }`：
 *   - schema 编译失败时返回 `{ ok: false, schemaError, errors: [] }`，不执行数据校验；
 *   - 否则 `ok` 为校验结果，失败时 `errors` 按 AJV `allErrors` 收集并映射为
 *     `{ path, message, keyword? }`。
 * @remarks schema 编译错误不抛出，而是通过 `schemaError` 表达；这与“值不符合 schema”的
 *   `errors` 是两类失败。`required` 缺失的具体属性名位于 AJV `params.missingProperty`，
 *   当前映射未展开，`path` 是父对象位置。每次调用都会重新编译 schema，不复用缓存；若校验
 *   函数自身在运行时抛出异常，本函数不会捕获。
 */
export function validateJsonSchema(value: unknown, schema: JsonObject | object): JsonSchemaValidation {
  let validate: ValidateFunction;
  try {
    // schema 自身错误与“值不符合 schema”分开表达：编译失败不产生数据级错误。
    validate = compileJsonSchema(schema);
  } catch (error) {
    return { ok: false, schemaError: errorMessage(error), errors: [] };
  }
  const ok = Boolean(validate(value));
  // 仅保留稳定字段；AJV 的 params/schemaPath 等细节不向上暴露。
  return {
    ok,
    errors: (validate.errors ?? []).map((issue) => ({
      path: issue.instancePath || '/',
      message: issue.message ?? 'schema violation',
      keyword: issue.keyword,
    })),
  };
}

/**
 * 解析工作区相对路径并判断其是否为已存在的目录。
 *
 * @param workspaceRoot - 工作区根。
 * @param relativePath - 工作区相对路径（默认允许 `.` 表示工作区根）。
 * @returns `DirectoryInfo`；路径不存在时返回 `{ ...resolved, isDirectory: false }`，不抛
 *   `path/not-found`；路径存在但不是目录时为 `false`。
 * @throws {WorkflowError} 路径越界、符号链接逃逸、根不可用等来自
 *   `resolveInsideWorkspace` 的错误；存在后额外的 `stat` 失败会原样抛出（未包装）。
 * @remarks 存在性来自 `resolveInsideWorkspace` 的 `exists`；存在时再用 `stat` 判断类型
 *   （`resolved.path` 已是真实路径）。`resolveInsideWorkspace` 默认 `allowDot: true`，所以
 *   `.` 可用来检查工作区根本身。
 */
export async function isDirectoryInside(workspaceRoot: string, relativePath: unknown): Promise<DirectoryInfo> {
  const resolved = await resolveInsideWorkspace(workspaceRoot, relativePath);
  if (!resolved.exists) return { ...resolved, isDirectory: false };
  const info = await stat(resolved.path);
  return { ...resolved, isDirectory: info.isDirectory() };
}

/**
 * 判断一个工作区相对文件路径是否命中任一声明的 writeScope glob。
 *
 * 语义：
 * - `patterns === undefined`（未声明 writeScope）→ 返回 `true`，表示不限制；
 * - `patterns` 为空数组（显式声明不写入）→ 返回 `false`；
 * - 否则只要任一 pattern 命中即返回 `true`。
 *
 * 入参 `filePath` 只把反斜杠替换为 `/` 后直接匹配，不做词法校验、`..` 折叠或大小写转换；
 * 调用方应传入已规范化的工作区相对 POSIX 路径。匹配区分大小写（Windows 上同样如此）。
 *
 * @param filePath - 待判断的文件路径（通常为工作区相对 POSIX 路径）。
 * @param patterns - `StageDef.writeScope` 中已归一化的 glob 列表，或 `undefined`。
 * @returns 是否在允许写入范围内。
 * @throws {WorkflowError} 若 `pattern` 非法（例如包含 `..`、为绝对路径或含非整段 `**`），
 *   `globToRegExp` 会抛出；正常来自定义校验的 patterns 已通过同一规则，不会触发。
 * @remarks 这只是 advisory 匹配工具：没有执行层调用它来强制写入边界，engine 也明确提示
 *   writeScope 不是沙箱。类型签名之外的 `null` 等非数组值同样按“未声明”返回 `true`。
 */
export function matchesWriteScope(filePath: string, patterns: readonly string[] | undefined): boolean {
  // 未声明（undefined 等非数组）不限制；显式空数组则不允许任何写入。
  if (!Array.isArray(patterns)) return true;
  if (patterns.length === 0) return false;
  // 只统一分隔符，不做其余规范化；调用方需保证传入的是工作区相对路径。
  const normalized = String(filePath).replaceAll('\\', '/');
  // 任一 pattern 命中即允许；globToRegExp 返回锚定完整路径的正则。
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

/**
 * 把已校验的 writeScope glob 编译成锚定正则（匹配完整的工作区相对 POSIX 路径）。
 *
 * 语法（由本函数实现，不是通用 glob 库）：
 * - `*`：匹配单个路径段内任意字符（不含 `/`），编译为 `[^/]*`；
 * - `**`：必须独占一个路径段（由 `normalizeRelativePath` 保证）；
 *   - 当 `**` 后紧跟一个 `/` 时，该斜杠会被吞掉并编译为“可选的任意目录前缀”分组
 *     （`.*` 后接一个斜杠），表示零个或多个中间目录；例如 `a/` + `**` + `/b` 同时匹配
 *     `a/b` 与 `a/x/y/b`；
 *   - 当 `**` 位于模式末尾（后面没有 `/`）时编译为 `.*`，可以跨 `/`；例如 `src/` + `**`
 *     匹配 `src/` 下任意路径（不匹配 `src` 本身）；
 * - 其余字符按字面量转义（包括 `?`、`[`、`]`、`{`、`}`、`+`、`.` 等），没有特殊 glob
 *   含义；不支持字符类、花括号展开、否定或目录尾斜杠语义；
 * - 结果以 `^...$` 锚定，区分大小写。
 *
 * @param pattern - 工作区相对 glob 字符串；会先经
 *   `normalizeRelativePath(pattern, { allowDot: false, allowGlob: true })` 校验/归一化。
 * @returns 匹配完整相对路径的正则表达式。
 * @throws {WorkflowError} pattern 词法非法时抛出（默认 `path/outside-workspace`）。
 * @remarks 每次调用都会重新编译正则，`matchesWriteScope` 未做缓存。该函数只做字符串匹配，
 *   不访问文件系统，也不构成写入权限边界。
 */
export function globToRegExp(pattern: string): RegExp {
  // 先按 writeScope 规则规范化：不允许根路径与 '..'，允许 glob，'**' 必须整段。
  const source = normalizeRelativePath(pattern, { allowDot: false, allowGlob: true });
  let expression = '^';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? '';
    if (char === '*') {
      // 连续两个 '*' 视为 '**'：后跟 '/' 时吞掉该斜杠并匹配零或多级目录，
      // 否则匹配任意字符（可跨 '/'）。
      if (source[index + 1] === '*') {
        index += 1;
        if (source[index + 1] === '/') {
          index += 1;
          expression += '(?:.*/)?';
        } else {
          expression += '.*';
        }
      } else {
        // 单个 '*' 只匹配当前段内任意非 '/' 字符。
        expression += '[^/]*';
      }
    } else {
      // 其余字符全部按字面量转义（含 '?'、'['、'{' 等）；glob 只支持 '*' 与整段 '**'。
      expression += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  // 锚定完整路径，避免前缀或子串误命中。
  return new RegExp(`${expression}$`);
}
