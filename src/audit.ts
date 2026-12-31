import type { AuditEntry, AuditEntryInput } from './types.js';
import { canonicalJson, digest, redactOutput, truncate } from './util.js';

export const AUDIT_GENESIS = `sha256:${'0'.repeat(64)}`;

export function hashAuditEntry(entry: Omit<AuditEntry, 'entryHash'> | AuditEntry): string {
  const { entryHash: _entryHash, ...body } = entry as AuditEntry;
  return digest(canonicalJson(body));
}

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

export type AuditVerification =
  | { ok: true; count: number; head: string }
  | { ok: false; count: number; issue: string };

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

export function safeAuditSummary(text: unknown, max = 800): string {
  return truncate(redactOutput(text), max);
}
