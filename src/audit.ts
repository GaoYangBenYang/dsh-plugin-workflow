/**
 * 追加式审计哈希链。
 *
 * 目的与边界：
 * - 每次 Run 状态变更（`engine._touch`）都会向该 Run 专属的审计列表追加一条记录；定义信任/撤销等不属于单个 Run 的事件
 *   写入 `workspaceAudits[workspaceId]` 的独立链。两条链互不混用，按 runId/workspaceId 隔离，便于单独校验与展示时间线。
 * - 每条记录通过 `prevHash` 指向上一条记录的 `entryHash`，并用 `digest(canonicalJson(条目体))`（SHA-256）自校验，
 *   使顺序、内容或前序哈希的任何不一致都能在 `verifyAuditChain` 时被发现。
 * - 这是“可检测篡改”（tamper-evident）的链，不是签名/MAC：没有外部锚点或密钥，能重写整个状态文件并重算全链的人仍可伪造。
 *   它主要用于发现存储损坏、局部编辑、乱序/缺号以及跨进程恢复后的链断裂；完整信任仍需保护 Host 状态目录。
 * - 哈希输入使用 `canonicalJson`（对象键排序）保证同一逻辑条目在不同写入顺序下哈希稳定；条目字段须为 JSON 安全值。
 * - 追加是纯内存操作（`appendAudit` 修改传入数组并返回新条目），持久化由引擎随后 `save` 完成；审计与状态变更在同一次保存中落盘。
 * - `auditSeq` 在同一列表内从 1 连续递增，`prevHash` 首条固定为 `AUDIT_GENESIS`；`verifyAuditChain` 同时检查序号、前序哈希与自身哈希。
 */
import type { AuditEntry, AuditEntryInput } from './types.js';
import { canonicalJson, digest, redactOutput, truncate } from './util.js';

/** 空链起点：`sha256:` 后跟 64 个 `0`，作为第一条记录的 `prevHash`（不是任何真实内容的哈希）。 */
export const AUDIT_GENESIS = `sha256:${'0'.repeat(64)}`;

/**
 * 计算审计条目的 `entryHash`。
 * 输入可以是完整 `AuditEntry` 或尚未填 `entryHash` 的条目体；实现总是剔除 `entryHash` 字段，只对
 * `auditSeq/time/runId/revision/type/actor/payload/prevHash` 的规范化 JSON 做 SHA-256，返回 `sha256:<hex>`。
 * 因此对同一条目重复计算结果稳定，且自校验不会循环依赖。哈希不覆盖 `entryHash` 自身。
 * @param entry 完整审计条目或去掉 `entryHash` 的条目体
 * @returns 条目的 `sha256:<64 hex>` 哈希
 */
export function hashAuditEntry(entry: Omit<AuditEntry, 'entryHash'> | AuditEntry): string {
  const { entryHash: _entryHash, ...body } = entry as AuditEntry;
  return digest(canonicalJson(body));
}

/**
 * 向审计列表末尾追加一条记录（原地 `push` 并返回新条目）。
 * 自动推导：`auditSeq = (上一条的 auditSeq ?? 0) + 1`；`prevHash = 上一条的 entryHash ?? AUDIT_GENESIS`；
 * 再对未签名条目计算 `entryHash`。调用方负责提供 `time`（通常 `nowIso(clock)`）、归属 `runId`、对应 `revision`、
 * 事件 `type`/`actor` 及已脱敏的 JSON 安全 `payload`。
 * 注意：本函数不验证既有链是否完整，也不复制/持久化列表；若传入列表已损坏，新条目会基于最后一条继续链接，
 * 之后 `verifyAuditChain` 会报告不一致。并发写入应由引擎的锁串行化，且在新条目落盘前不要对外宣告成功。
 * @param list 目标列表（会被原地修改）
 * @param input 调用方提供的时间、归属、revision、类型、actor 与 payload
 * @returns 新追加的完整审计条目（含 auditSeq、prevHash、entryHash）
 */
export function appendAudit(list: AuditEntry[], input: AuditEntryInput): AuditEntry {
  const { time, runId, revision, type, actor, payload } = input;
  const previous = list.at(-1);
  const unsigned = {
    auditSeq: (previous?.auditSeq ?? 0) + 1,
    time,
    runId,
    revision,
    type,
    actor,
    payload,
    prevHash: previous?.entryHash ?? AUDIT_GENESIS,
  };
  const entry: AuditEntry = { ...unsigned, entryHash: hashAuditEntry(unsigned) };
  list.push(entry);
  return entry;
}

/**
 * 审计链校验结果（判别联合，以 `ok` 区分）：
 * - 成功：`count` 为链长度，`head` 为最后一条的 `entryHash`（空链时为 `AUDIT_GENESIS`）。
 * - 失败：`count` 仍为输入数组长度，`issue` 给出首个发现的问题（英文，含索引或 auditSeq）；
 *   校验在首个失败处停止，不保证列出后续问题。调用方不可把 `ok: false` 当作可忽略提示。
 */
export type AuditVerification =
  | { ok: true; count: number; head: string }
  | { ok: false; count: number; issue: string };

/**
 * 校验一条完整审计链的自洽性，按顺序检查每个位置 index 的条目：
 * 1. 条目存在（防止稀疏数组）；2. `auditSeq === index + 1`（连续、从 1 开始、无缺号/重号）；
 * 3. `prevHash` 等于前一条的 `entryHash`（首条应为 `AUDIT_GENESIS`）；4. 重新计算的 `entryHash` 与存储值一致。
 * 全部通过返回 `{ ok: true, count, head }`；否则立即返回首个问题。空数组视为合法空链（count 0，head 为 genesis）。
 * 局限：不校验 `time`/`revision` 是否单调、`runId` 是否一致、`payload` 语义或跨列表关系；这些需由写入方与上层校验保证。
 * 输入只读，不修改条目；哈希计算依赖 `canonicalJson` 与 SHA-256，要求条目字段可被 JSON 规范化。
 * @param entries 按顺序排列的审计条目（只读）
 * @returns 链完整性结论；失败时带总数与首个 issue 描述
 * @remarks 只验证链自洽性（序号/前序哈希/自身哈希），不验证时间、revision 单调性或业务语义，也不提供签名与外部锚点。
 */
export function verifyAuditChain(entries: readonly AuditEntry[]): AuditVerification {
  let prevHash = AUDIT_GENESIS;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) {
      return { ok: false, count: entries.length, issue: `missing audit entry at index ${index}` };
    }
    if (entry.auditSeq !== index + 1) {
      return { ok: false, count: entries.length, issue: `auditSeq ${entry.auditSeq} at index ${index}` };
    }
    if (entry.prevHash !== prevHash) {
      return { ok: false, count: entries.length, issue: `broken prevHash at auditSeq ${entry.auditSeq}` };
    }
    if (entry.entryHash !== hashAuditEntry(entry)) {
      return { ok: false, count: entries.length, issue: `broken entryHash at auditSeq ${entry.auditSeq}` };
    }
    prevHash = entry.entryHash;
  }
  return { ok: true, count: entries.length, head: prevHash };
}

/**
 * 为审计/日志生成安全的自由文本摘要：先用 `redactOutput` 脱敏 Bearer token 与常见 `token/password/secret/...` 键值，
 * 再用 `truncate` 截断到通常不超过 `max` 个 UTF-16 码元（超长时保留开头并追加 `\n…[truncated]`）。
 * 先脱敏后截断，避免截断把敏感值切碎后绕过脱敏；但脱敏只是基于正则的兜底，不保证覆盖所有敏感格式，
 * 调用方仍不应把密钥、完整环境变量或不受控输出原文放进审计 payload。`null`/`undefined` 归一为空字符串。
 * @param text 待处理的自由文本（unknown，会转为字符串）
 * @param max 最大字符数，默认 800
 * @returns 脱敏并截断后的文本
 */
export function safeAuditSummary(text: unknown, max = 800): string {
  return truncate(redactOutput(text), max);
}
