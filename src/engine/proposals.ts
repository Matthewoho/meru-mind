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
 * Uses monotonic `min(occurredAt, createdAt)` so `occurredAt` may backdate imported
 * historical documents while future `occurredAt` values (or `"now"`) can never extend
 * expiry or resurrect a proposal after the recency window.
 * Returns `null` when `createdAt` is missing or unparseable (matching SQL `MIN(x, NULL)`).
 */
export function resolveProposalTimestampMs(
  record: Pick<LedgerRecord, "occurredAt" | "createdAt">,
): number | null {
  if (typeof record.createdAt !== "string" || !record.createdAt.trim()) {
    return null;
  }
  const createdMs = Date.parse(record.createdAt);
  if (!Number.isFinite(createdMs)) {
    return null;
  }
  if (typeof record.occurredAt === "string" && record.occurredAt.trim()) {
    const occurredMs = Date.parse(record.occurredAt);
    if (Number.isFinite(occurredMs)) {
      return Math.min(occurredMs, createdMs);
    }
  }
  return createdMs;
}

/**
 * Returns true iff the proposal's authoritative monotonic timestamp
 * (`min(occurredAt, createdAt)`) falls within the recent proposal window (`nowMs - windowMs`, inclusive).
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
