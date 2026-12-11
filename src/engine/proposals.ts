import type { DbPort } from "../ports.js";
import type { LedgerRecord } from "../types.js";

/**
 * Shared recency window for unresolved `proposal` records across Object Card and Realm Brief.
 * Older unresolved proposals are folded into `olderCount` rather than crowding out current context.
 */
export const RECENT_PROPOSAL_WINDOW_DAYS = 30;
export const RECENT_PROPOSAL_WINDOW_MS =
  RECENT_PROPOSAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;

const STRICT_SQL_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:[ \t\n\r\v\f]*([Zz]|[+-](\d{2}):(\d{2})))?)?$/;

/**
 * Strict ISO-8601 UTC/offset timestamp parser matching guarded SQLite `unixepoch(..., 'subsec')`
 * semantics down to the exact millisecond:
 * - Accepts `YYYY-MM-DD`, `YYYY-MM-DD[T ]HH:MM[:SS[.fff...]][<ascii-ws>*(Z|z|±HH:MM)]`
 *   (after trimming ASCII whitespace `[ \t\n\r\v\f]`).
 * - Rejects non-ISO dates (`Sep 1 2026`, `2026/09/01`), bare numbers (`2099`), colon-less offsets
 *   (`+0800`), invalid calendar dates (`2026-02-31`, `2026-02-29`), hour `24`, and offsets `> ±14:59`.
 * - Treats timezone-less timestamps strictly as UTC (never local timezone), matching SQLite.
 * - Matches SQLite `parseHhMmSs` + `computeJD` millisecond rounding (`min(sec*1000+999, floor((sec+frac)*1000+0.5))`).
 */
export function parseStrictSqlCompatibleIsoMs(
  raw: string | null | undefined,
): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, "");
  if (!trimmed) return null;
  const m = STRICT_SQL_ISO_RE.exec(trimmed);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  let hour = 0;
  let minute = 0;
  let second = 0;
  let ms = 0;
  let tzOffsetMin = 0;

  if (m[4] !== undefined) {
    hour = Number(m[4]);
    minute = Number(m[5]);
    second = m[6] !== undefined ? Number(m[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;
    if (m[7] !== undefined) {
      // Match SQLite parseHhMmSs + computeJD bit-for-bit (cap frac digits to avoid Infinity)
      const fracStr = m[7].slice(0, 15);
      let r = 0;
      let rScale = 1;
      for (let i = 0; i < fracStr.length; i += 1) {
        r = r * 10 + (fracStr.charCodeAt(i) - 48);
        rScale *= 10;
      }
      const secMs = Math.min(
        second * 1000 + 999,
        Math.floor((second + r / rScale) * 1000 + 0.5),
      );
      ms = secMs - second * 1000;
    }
    if (m[8] && m[8] !== "Z" && m[8] !== "z") {
      const sign = m[8][0] === "-" ? -1 : 1;
      const tzHour = Number(m[9]);
      const tzMin = Number(m[10]);
      if (tzHour > 14 || tzMin > 59) return null;
      tzOffsetMin = sign * (tzHour * 60 + tzMin);
    }
  }

  // Use setUTCFullYear so years 0000..0099 do not map to 1900..1999, and reject calendar rollovers (e.g. 2026-02-31).
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  dt.setUTCHours(hour, minute, second, ms);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  const epochMs = dt.getTime() - tzOffsetMin * 60_000;
  return Number.isFinite(epochMs) ? epochMs : null;
}

/**
 * Resolves the authoritative epoch timestamp (ms) of a proposal for recency windowing.
 * Uses monotonic `min(occurredAt, createdAt)` parsed with `parseStrictSqlCompatibleIsoMs`
 * so `occurredAt` may backdate imported historical documents while future `occurredAt`
 * values, `"now"`, or non-ISO strings can never diverge from SQLite, extend expiry,
 * or resurrect a proposal after the recency window.
 * Returns `null` when `createdAt` is missing or unparseable (matching SQL `MIN(x, NULL)`).
 */
export function resolveProposalTimestampMs(
  record: Pick<LedgerRecord, "occurredAt" | "createdAt">,
): number | null {
  const createdMs = parseStrictSqlCompatibleIsoMs(record.createdAt);
  if (createdMs === null) {
    return null;
  }
  const occurredMs = parseStrictSqlCompatibleIsoMs(record.occurredAt);
  if (occurredMs !== null) {
    return Math.min(occurredMs, createdMs);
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

/**
 * Unified legacy-settlement predicate (mirrors SQLite `LEGACY_HUMAN_VERDICT_SETTLED_EXISTS_SQL` 1-for-1):
 * ONLY an active, non-redacted, non-secret same-realm HUMAN verdict with `payload.proposalId === proposal.id`
 * settles a legacy proposal without `supersededById`.
 * Agent verdicts and `refs`-only citations NEVER settle a proposal.
 */
export function isLegacyHumanSettlingVerdictForProposal(
  verdict: LedgerRecord,
  proposal: Pick<LedgerRecord, "id" | "realmId">,
): boolean {
  return (
    verdict.realmId === proposal.realmId &&
    verdict.kind === "verdict" &&
    verdict.authorKind === "human" &&
    verdict.status === "active" &&
    verdict.redactedAt === null &&
    verdict.sensitivity !== "secret" &&
    typeof verdict.payload.proposalId === "string" &&
    verdict.payload.proposalId === proposal.id
  );
}

/**
 * Returns `proposalId -> settling legacy human verdict` for all supplied proposals settled by a
 * pre-v0.9.5 active, non-redacted, non-secret same-realm human verdict carrying `payload.proposalId`.
 * Uses direct indexed SQLite filtering (zero JS pagination over unrelated verdicts).
 */
export function findLegacyHumanSettlingVerdicts(
  db: DbPort,
  proposals: ReadonlyArray<Pick<LedgerRecord, "id" | "realmId">>,
): Map<string, LedgerRecord> {
  const out = new Map<string, LedgerRecord>();
  if (proposals.length === 0) return out;

  if (proposals.length === 1) {
    const p = proposals[0]!;
    const hit = db.findLegacySettlingHumanVerdictForProposal(p.realmId, p.id);
    if (hit) {
      out.set(p.id, hit);
    }
    return out;
  }

  const targetsByRealm = new Map<string, string[]>();
  for (const p of proposals) {
    let arr = targetsByRealm.get(p.realmId);
    if (!arr) {
      arr = [];
      targetsByRealm.set(p.realmId, arr);
    }
    arr.push(p.id);
  }

  for (const [realmId, proposalIds] of targetsByRealm.entries()) {
    const realmHits = db.findLegacySettlingHumanVerdictsByRealm(
      realmId,
      proposalIds,
    );
    for (const [pid, verdict] of realmHits.entries()) {
      if (!out.has(pid)) {
        out.set(pid, verdict);
      }
    }
  }
  return out;
}
