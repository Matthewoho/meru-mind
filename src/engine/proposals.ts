import type { LedgerRecord } from "../types.js";

/**
 * Shared recency window for unresolved `proposal` records across Object Card and Realm Brief.
 * Older unresolved proposals are folded into `olderCount` rather than crowding out current context.
 */
export const RECENT_PROPOSAL_WINDOW_DAYS = 30;
export const RECENT_PROPOSAL_WINDOW_MS =
  RECENT_PROPOSAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/**
 * Resolves the authoritative epoch timestamp (ms) of a proposal for recency windowing.
 * Prefers `occurredAt` so imported historical documents age by original occurrence date,
 * falling back to `createdAt` when `occurredAt` is null or unparseable.
 */
export function resolveProposalTimestampMs(
  record: Pick<LedgerRecord, "occurredAt" | "createdAt">,
): number | null {
  if (typeof record.occurredAt === "string" && record.occurredAt.trim()) {
    const ms = Date.parse(record.occurredAt);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof record.createdAt === "string" && record.createdAt.trim()) {
    const ms = Date.parse(record.createdAt);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * Returns true iff the proposal's authoritative timestamp (`occurredAt ?? createdAt`)
 * falls within the recent proposal window (`nowMs - windowMs`, inclusive).
 */
export function isProposalWithinRecentWindow(
  record: Pick<LedgerRecord, "occurredAt" | "createdAt">,
  nowMs = Date.now(),
  windowMs = RECENT_PROPOSAL_WINDOW_MS,
): boolean {
  const tsMs = resolveProposalTimestampMs(record);
  if (tsMs === null) return false;
  return tsMs >= nowMs - windowMs;
}
