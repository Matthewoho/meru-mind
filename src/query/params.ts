import { parseStrictSqlCompatibleIsoMs } from "../engine/proposals.js";
import { formatShellSafeArg } from "../engine/refs.js";
import { MindError, type UnlinkedBodyMentions } from "../types.js";

export const MAX_IF_RULES_CHANGED_DIGESTS = 8;
export const GUIDANCE_DIGEST_RE = /^g1:(?:[0-9a-f]{12}|[0-9a-f]{64})$/;
export const MAX_UNLINKED_BODY_MENTIONS = 5;

const STRICT_INT_RE = /^-?\d+$/;
const BODY_CANONICAL_ID_RE =
  /(?<![A-Za-z0-9_-])(?:rec|sea)_[0-9a-f]{16}(?![A-Za-z0-9_-])/g;
const UNSAFE_HINT_CONTROL_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
const UNSAFE_MSG_CONTROL_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

export function compareByteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizeRawForMessage(raw: string): string {
  const cleaned = raw.replace(UNSAFE_MSG_CONTROL_RE, " ");
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
}

function formatSafeScopeHintArg(
  raw: string | undefined,
  placeholder: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (UNSAFE_HINT_CONTROL_RE.test(trimmed) || trimmed.startsWith("-")) {
    return placeholder;
  }
  return formatShellSafeArg(trimmed);
}

/**
 * Strict integer string parser shared across CLI, HTTP, and cursor decoders.
 * Rejects empty/whitespace, `+1`, `1.2`, `1e3`, `0x10`, `42abc`, and unsafe integers.
 */
export function parseStrictInt(
  name: string,
  raw: string,
  opts?: { min?: number; max?: number; trim?: boolean },
): number {
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be an integer, got ${typeof raw}`,
    );
  }
  const text = opts?.trim === true ? raw.trim() : raw;
  if (!STRICT_INT_RE.test(text)) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be an integer, got "${sanitizeRawForMessage(raw)}"`,
    );
  }
  if (opts?.min !== undefined && opts.min >= 0 && text.startsWith("-")) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be >= ${opts.min}, got "${sanitizeRawForMessage(raw)}"`,
    );
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be a finite safe integer, got "${sanitizeRawForMessage(raw)}"`,
    );
  }
  if (opts?.min !== undefined && parsed < opts.min) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be >= ${opts.min}, got ${parsed}`,
    );
  }
  if (opts?.max !== undefined && parsed > opts.max) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be <= ${opts.max}, got ${parsed}`,
    );
  }
  return parsed === 0 ? 0 : parsed;
}

/**
 * Runtime guard for numeric SDK / Engine / Pump sequence & generation arguments.
 * Rejects NaN, non-integers (e.g. 1.8), negatives, and unsafe integers (> MAX_SAFE_INTEGER).
 */
export function parseNonNegativeSafeInt(name: string, value: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be a non-negative safe integer in 0..${Number.MAX_SAFE_INTEGER}, got ${String(value)}`,
    );
  }
  return value === 0 ? 0 : value;
}

/**
 * Validates and normalizes an ISO-8601 date/timestamp boundary (`since` / `until`)
 * using strict SQL-compatible millisecond parsing (`parseStrictSqlCompatibleIsoMs`).
 * Date-only `YYYY-MM-DD` stays UTC midnight (`00:00:00.000Z`).
 */
export function normalizeIsoBound(
  name: string,
  raw: string,
): { normalizedIso: string; epochMs: number } {
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be an ISO-8601 date or timestamp string, got ${typeof raw}`,
    );
  }
  const epochMs = parseStrictSqlCompatibleIsoMs(raw);
  if (epochMs === null) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be a valid ISO-8601 date or timestamp (e.g. 2026-12-17 or 2026-12-17T00:00:00Z), got "${sanitizeRawForMessage(raw)}"`,
      {
        try: `Pass an ISO-8601 date or timestamp for --${name} (e.g. 2026-12-17 or 2026-12-17T00:00:00+08:00)`,
      },
    );
  }
  return {
    normalizedIso: new Date(epochMs).toISOString(),
    epochMs,
  };
}

/**
 * Validates optional `since` / `until` ISO bounds and rejects reversed ranges (`since > until`).
 */
export function validateIsoRange(
  sinceRaw?: string,
  untilRaw?: string,
): {
  sinceMs?: number;
  untilMs?: number;
  sinceIso?: string;
  untilIso?: string;
} {
  const since =
    sinceRaw !== undefined ? normalizeIsoBound("since", sinceRaw) : undefined;
  const until =
    untilRaw !== undefined ? normalizeIsoBound("until", untilRaw) : undefined;
  if (since && until && since.epochMs > until.epochMs) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid time range: since (${since.normalizedIso}) must be <= until (${until.normalizedIso})`,
      {
        try: `Swap or widen --since ${until.normalizedIso} --until ${since.normalizedIso}`,
      },
    );
  }
  return {
    ...(since ? { sinceMs: since.epochMs, sinceIso: since.normalizedIso } : {}),
    ...(until ? { untilMs: until.epochMs, untilIso: until.normalizedIso } : {}),
  };
}

/**
 * Validates explicit `occurredAt` values for writes while preserving the caller's valid
 * trimmed raw string (never rewriting `+08:00` to `Z` so idempotency hashes stay unchanged).
 */
export function validateStrictOccurredAt(
  raw: unknown,
): string | null | undefined {
  if (raw === undefined || raw === null) {
    return raw;
  }
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      `occurredAt must be a valid ISO-8601 date or timestamp string, null, or undefined (got ${typeof raw})`,
      {
        try: "Use --occurred-at 2026-12-17T00:00:00Z (or --occurred-at none for undated)",
      },
    );
  }
  const trimmed = raw.trim();
  if (!trimmed || parseStrictSqlCompatibleIsoMs(trimmed) === null) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid occurredAt "${sanitizeRawForMessage(raw)}": expected strict ISO-8601 date or timestamp (e.g. 2026-12-17 or 2026-12-17T00:00:00+08:00)`,
      {
        try: "Use --occurred-at 2026-12-17T00:00:00Z (or --occurred-at none for undated)",
      },
    );
  }
  return trimmed;
}

/**
 * Builds an actionable `INVALID_INPUT` error for non-integer `changes --since` values.
 * Uses strict ISO parsing (zero heuristics, zero DB calls) to distinguish timestamps
 * from malformed input and suggests both `ls` (positional realm) and `search`.
 */
export function formatChangesSinceError(
  raw: string,
  opts?: { inRef?: string; aboutRef?: string; surface?: "cli" | "http" },
): MindError {
  const epochMs = parseStrictSqlCompatibleIsoMs(raw);
  if (epochMs !== null) {
    const normalizedIso = new Date(epochMs).toISOString();
    const safeIn = formatSafeScopeHintArg(opts?.inRef, "<realm>");
    const safeAbout = formatSafeScopeHintArg(opts?.aboutRef, "<kind>:<name>");

    const lsParts = ["meru-mind ls"];
    if (safeIn) {
      lsParts.push(safeIn);
    }
    lsParts.push("--only entries");
    if (safeAbout) {
      lsParts.push(`--about ${safeAbout}`);
    }
    lsParts.push(`--since ${normalizedIso}`);

    const searchParts = ['meru-mind search "<query>"'];
    if (safeIn) {
      searchParts.push(`--in ${safeIn}`);
    }
    if (safeAbout) {
      searchParts.push(`--about ${safeAbout}`);
    }
    searchParts.push(`--since ${normalizedIso}`);

    return new MindError(
      "INVALID_INPUT",
      `changes --since takes a non-negative integer change-log seq (0..${Number.MAX_SAFE_INTEGER}), not a timestamp (got "${sanitizeRawForMessage(raw)}"). Time filters live on ls and search over declared occurred_at (undated entries excluded).`,
      {
        try: `${lsParts.join(" ")}\n     ${searchParts.join(" ")}`,
      },
    );
  }

  return new MindError(
    "INVALID_INPUT",
    `changes --since expects an integer sequence in 0..${Number.MAX_SAFE_INTEGER}, got "${sanitizeRawForMessage(raw)}"`,
    {
      try: 'meru-mind changes --since 0\n     For timestamps use ls --since <iso> or search "<query>" --since <iso>.',
    },
  );
}

/**
 * Validates repeatable `--if-rules-changed <digest>` values (0..8 digests).
 * Accepts strictly `g1:<12-hex>` or `g1:<64-hex>` (case-insensitive, normalized to lowercase),
 * deduplicated in input order.
 */
export function validateIfRulesChangedDigests(raws: string[]): string[] {
  if (raws.length > MAX_IF_RULES_CHANGED_DIGESTS) {
    throw new MindError(
      "INVALID_INPUT",
      `Flag --if-rules-changed accepts at most ${MAX_IF_RULES_CHANGED_DIGESTS} digests (got ${raws.length})`,
      {
        try: "Pass up to 8 repeatable --if-rules-changed g1:<12-or-64-hex> values",
      },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of raws) {
    if (typeof raw !== "string") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid --if-rules-changed value: expected string g1:<12-or-64-hex>`,
        { try: "Use --if-rules-changed g1:<12-or-64-hex> from a previous guidance footer" },
      );
    }
    const normalized = raw.trim().toLowerCase();
    if (!GUIDANCE_DIGEST_RE.test(normalized)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid --if-rules-changed digest "${sanitizeRawForMessage(raw)}": expected g1:<12-hex> or g1:<64-hex>`,
        {
          try: "Copy the g1:<12-hex> digest from a guidance footer or the g1:<64-hex> guidanceDigest from write output",
        },
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Checks whether any validated requested digest (`g1:<12-hex>` prefix or `g1:<64-hex>` full)
 * matches `actualDigest`.
 */
export function matchesGuidanceDigest(
  requestedDigests: readonly string[],
  actualDigest: string | null | undefined,
): boolean {
  if (!actualDigest || requestedDigests.length === 0) {
    return false;
  }
  const actual = actualDigest.trim().toLowerCase();
  if (!actual) {
    return false;
  }
  for (const rawReq of requestedDigests) {
    const req = rawReq.trim().toLowerCase();
    if (!GUIDANCE_DIGEST_RE.test(req)) {
      continue;
    }
    if (req.length === 15) {
      if (actual.startsWith(req)) return true;
    } else if (req.length === 67) {
      if (actual === req) return true;
    }
  }
  return false;
}

/**
 * Pure lexical extractor for canonical `rec_*` / `sea_*` IDs mentioned in submitted record body
 * text that are NOT already linked via `--because` (`refs`), `--supersedes`, or `selfId`.
 *
 * Structurally takes ZERO DB / engine / visibility arguments so it can never probe existence.
 */
export function extractUnlinkedBodyMentions(
  body: string,
  linked: {
    refs?: readonly string[];
    supersedesIds?: readonly string[];
    supersedesId?: string | null;
    selfId?: string;
  },
): UnlinkedBodyMentions | null {
  if (typeof body !== "string" || body.length === 0) {
    return null;
  }
  const excluded = new Set<string>();
  if (linked.selfId) excluded.add(linked.selfId);
  if (linked.supersedesId) excluded.add(linked.supersedesId);
  if (linked.refs) {
    for (const r of linked.refs) {
      if (r) excluded.add(r);
    }
  }
  if (linked.supersedesIds) {
    for (const s of linked.supersedesIds) {
      if (s) excluded.add(s);
    }
  }

  const seen = new Set<string>();
  const topIds: string[] = [];
  BODY_CANONICAL_ID_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BODY_CANONICAL_ID_RE.exec(body)) !== null) {
    const id = match[0]!;
    if (excluded.has(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    if (topIds.length < MAX_UNLINKED_BODY_MENTIONS) {
      topIds.push(id);
    }
  }

  if (seen.size === 0) {
    return null;
  }
  return {
    ids: topIds,
    total: seen.size,
    verified: false,
    ...(seen.size > MAX_UNLINKED_BODY_MENTIONS ? { truncated: true as const } : {}),
  };
}

export const MAX_APPLIES_WHEN_CHARS = 160;

export function normalizeExactTitle(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function buildDecisionAppliesWhenTryHint(opts?: {
  becauseRef?: string;
}): string {
  const becauseArg = opts?.becauseRef?.trim()
    ? formatShellSafeArg(opts.becauseRef.trim())
    : "<plan_id>";
  return (
    `Execution result/release/check -> meru-mind write --kind receipt --because ${becauseArg} --title "<title>" --body "<body>" | ` +
    `Standing choice -> meru-mind write --kind decision --when "<when future work should follow this>" --title "<title>" --body "<body>"`
  );
}

/**
 * Validates `appliesWhen` (`--when` / `--from-now-on` / MCP `applies_when`) for `kind = "decision"`:
 * - Trimmed non-empty single-line string (no CR/LF or NUL)
 * - Length in 1..160 Unicode code points
 * - Must not simply copy `title` (`normalizeExactTitle(trimmed) !== normalizeExactTitle(title)`)
 */
export function validateAppliesWhen(
  raw: string | null | undefined,
  title: string,
  opts?: { becauseRef?: string },
): string {
  const tryHint = buildDecisionAppliesWhenTryHint(opts);
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      'kind=decision requires --when / appliesWhen stating when future work should follow this choice (1..160 chars, single-line, distinct from title).',
      {
        reason: "applies_when_required",
        try: tryHint,
      },
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MindError(
      "INVALID_INPUT",
      'appliesWhen (--when) cannot be empty; state when future work should follow this decision (1..160 chars).',
      {
        reason: "applies_when_required",
        try: tryHint,
      },
    );
  }
  if (/[\r\n\u2028\u2029\0]/.test(trimmed)) {
    throw new MindError(
      "INVALID_INPUT",
      "appliesWhen (--when) must be a single line (no newlines or NUL bytes).",
      {
        reason: "invalid_applies_when",
        try: tryHint,
      },
    );
  }
  const cpLen = Array.from(trimmed).length;
  if (cpLen > MAX_APPLIES_WHEN_CHARS) {
    throw new MindError(
      "INVALID_INPUT",
      `appliesWhen (--when) must be at most ${MAX_APPLIES_WHEN_CHARS} characters (got ${cpLen}).`,
      {
        reason: "invalid_applies_when",
        try: tryHint,
      },
    );
  }
  if (normalizeExactTitle(trimmed) === normalizeExactTitle(title)) {
    throw new MindError(
      "INVALID_INPUT",
      "appliesWhen (--when) cannot just copy the decision title; state when future work should follow this choice.",
      {
        reason: "invalid_applies_when",
        try: tryHint,
      },
    );
  }
  return trimmed;
}
