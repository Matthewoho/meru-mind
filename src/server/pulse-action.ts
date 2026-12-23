import { detectPlaintextSecret } from "../engine/secret-guard.js";
import {
  ALL_RECORD_KINDS_SET,
  type DistillationLayer,
  type ObjectState,
  type PulseActionDetail,
  type PulseActionKind,
  type PulseActionOp,
  type PulseAssetClass,
  type PulseMode,
  type RecordKind,
  type SeabedKind,
} from "../types.js";

export const MAX_ACTIVITY_CHARS = 96;
export const MAX_TARGET_REF_CHARS = 120;

export const UNICODE_CTRL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\p{Default_Ignorable_Code_Point}]/gu;

export const CREDENTIAL_LIKE_RE =
  /(?:mm_live_|tok_[a-z0-9]{8,}|sk-[a-z0-9_-]{10,}|gh[pousr]_[a-z0-9_]{10,}|github_pat_[a-z0-9_]{10,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|xox[baprs]-[a-z0-9-]+|lin_api_[a-z0-9]{10,}|Bearer\s+[a-z0-9._+/=-]{8,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\b[sr]k_live_[A-Za-z0-9]{12,}|\bglpat-[A-Za-z0-9_-]{12,}|\bAIza[0-9A-Za-z_-]{20,}|\bpassword\s*[:=]|\bapi[_-]?key\s*[:=]|https?:\/\/[^/\s:@]+:[^/\s@]+@|(?:MERU_MIND_TOKEN|AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GITHUB_TOKEN|LINEAR_API_KEY)\s*=\s*\S+|-----BEGIN\s+[A-Z ]+KEY-----)/i;

export const PRIVATE_ASSET_REF_RE =
  /(?:(?<![A-Za-z0-9_])sea_[A-Za-z0-9_-]+|(?<![A-Za-z0-9_])file:[^\s]+)/i;

const PRIVATE_ASSET_REF_GLOBAL_RE =
  /(?:(?<![A-Za-z0-9_])sea_[A-Za-z0-9_-]+|(?<![A-Za-z0-9_])file:[^\s]+)/gi;

export type PulseAssetClassMergeResult = PulseAssetClass | "DROP";

/**
 * Explicit 4-value monotonic asset-class merge lattice (`ledger`, `seabed`, `drive`, `DROP`):
 * - `ledger + X -> X`
 * - `seabed + seabed -> seabed`
 * - `drive + drive -> drive`
 * - `seabed + drive -> "DROP"` (contradictory provenance, fail-closed internal drop)
 */
export function mergePulseAssetClass(
  a: PulseAssetClass,
  b: PulseAssetClass,
): PulseAssetClassMergeResult {
  if (a === b) return a;
  if (a === "ledger") return b;
  if (b === "ledger") return a;
  return "DROP";
}

export function stripLoneSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );
}

export function containsPrivateAssetRef(text: string): boolean {
  if (PRIVATE_ASSET_REF_RE.test(text)) {
    return true;
  }
  const stripped = stripLoneSurrogates(text)
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\uFFFD/g, "");
  if (stripped !== text) {
    return PRIVATE_ASSET_REF_RE.test(stripped);
  }
  return false;
}

export function stripPrivateAssetRefs(text: string): string {
  const cleaned = stripLoneSurrogates(text)
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\uFFFD/g, "");
  return cleaned.replace(PRIVATE_ASSET_REF_GLOBAL_RE, " ");
}

export function isCredentialLikeText(text: string): boolean {
  if (CREDENTIAL_LIKE_RE.test(text) || detectPlaintextSecret(text) !== null) {
    return true;
  }
  // Also scan after stripping lone surrogates, control/bidi/default-ignorable chars
  // (including \r, \n, \t), and U+FFFD replacement characters (produced when lone surrogates
  // arrive over UTF-8 HTTP/JSON/URLSearchParams) so split secrets cannot bypass.
  const stripped = stripLoneSurrogates(text)
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\uFFFD/g, "");
  if (stripped !== text) {
    return (
      CREDENTIAL_LIKE_RE.test(stripped) ||
      detectPlaintextSecret(stripped) !== null
    );
  }
  return false;
}

/**
 * Truncates cleaned text to `maxChars` UTF-16 code units without ever emitting lone surrogates.
 */
export function truncateSurrogateSafe(
  cleaned: string,
  maxChars: number,
  withEllipsis = true,
): string {
  const wellFormed = stripLoneSurrogates(cleaned);
  if (wellFormed.length <= maxChars) return wellFormed;
  const budget = withEllipsis ? Math.max(1, maxChars - 1) : maxChars;
  let cut = wellFormed.slice(0, budget);
  if (cut.length > 0) {
    const lastCode = cut.charCodeAt(cut.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  const trimmed = cut.trimEnd();
  if (!withEllipsis) return trimmed;
  return trimmed ? `${trimmed}…` : "…";
}

export function cleanSingleLineText(raw: string): string {
  return stripLoneSurrogates(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitizes observed activity text:
 * - Converts `\r`, `\n`, `\t` to spaces, strips C0/C1/Bidi/Default_Ignorable controls, collapses whitespace
 * - Drops credential/secret-looking text silently (checked BEFORE truncation)
 * - Truncates safely to `MAX_ACTIVITY_CHARS` without splitting UTF-16 surrogate pairs
 */
export function sanitizeObservedActivity(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const rawStr = String(raw);
  const cleaned = cleanSingleLineText(rawStr);
  if (!cleaned) return null;
  if (isCredentialLikeText(rawStr) || isCredentialLikeText(cleaned)) {
    return null;
  }
  return truncateSurrogateSafe(cleaned, MAX_ACTIVITY_CHARS, true);
}

export interface PulseActionOpMeta {
  actionKind: PulseActionKind;
  mode?: PulseMode;
  assetClass: PulseAssetClass;
}

export const PULSE_ACTION_OP_META: Record<PulseActionOp, PulseActionOpMeta> = {
  inspect_object: { actionKind: "read", assetClass: "ledger" },
  read_entry: { actionKind: "read", assetClass: "ledger" },
  read_raw: { actionKind: "read", assetClass: "seabed" },
  read_distillation: { actionKind: "read", assetClass: "ledger" },
  read_file: { actionKind: "read", assetClass: "drive" },
  search: { actionKind: "search", assetClass: "ledger" },
  write_entry: { actionKind: "write", mode: "working", assetClass: "ledger" },
  add_raw: { actionKind: "raw", mode: "working", assetClass: "seabed" },
  settle: { actionKind: "settle", mode: "working", assetClass: "ledger" },
  move_entries: { actionKind: "move", mode: "working", assetClass: "ledger" },
  add_rule: { actionKind: "write", mode: "working", assetClass: "ledger" },
  create_object: { actionKind: "object", mode: "working", assetClass: "ledger" },
  ensure_object: { actionKind: "object", mode: "working", assetClass: "ledger" },
  move_object: { actionKind: "object", mode: "working", assetClass: "ledger" },
  delete_object: { actionKind: "object", mode: "working", assetClass: "ledger" },
  link_object: { actionKind: "object", mode: "working", assetClass: "ledger" },
  unlink_object: { actionKind: "object", mode: "working", assetClass: "ledger" },
  set_object_state: { actionKind: "object", mode: "working", assetClass: "ledger" },
  update_object_scope: { actionKind: "object", mode: "working", assetClass: "ledger" },
  update_object_aliases: { actionKind: "object", mode: "working", assetClass: "ledger" },
};

export const VALID_PULSE_ACTION_OPS: ReadonlySet<PulseActionOp> = new Set(
  Object.keys(PULSE_ACTION_OP_META) as PulseActionOp[],
);

const VALID_RECORD_KINDS = ALL_RECORD_KINDS_SET as ReadonlySet<RecordKind>;

const VALID_SEABED_KINDS = new Set<SeabedKind>([
  "message",
  "artifact",
  "evidence",
  "signal",
]);

const VALID_DISTILLATION_LAYERS = new Set<DistillationLayer>([
  "slice_shift",
  "slice_day",
  "slice_week",
  "slice_month",
  "card_realm",
  "card_person",
  "card_progress",
  "card_object",
]);

const VALID_OBJECT_STATES = new Set<ObjectState>(["active", "inactive"]);

export function isKnownPulseActionOp(input: unknown): input is { op: PulseActionOp } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const op = (input as Record<string, unknown>).op;
  return typeof op === "string" && VALID_PULSE_ACTION_OPS.has(op as PulseActionOp);
}

export function getPulseActionMeta(input: unknown): PulseActionOpMeta | null {
  if (!isKnownPulseActionOp(input)) return null;
  return PULSE_ACTION_OP_META[input.op];
}

/**
 * Formats a sanitized `PulseActionDetail` into its canonical English summary string.
 * Matches v0.8.6 `live-pulse.ts` English summaries byte-for-byte.
 */
export function formatPulseActionSummaryEn(detail: PulseActionDetail): string {
  switch (detail.op) {
    case "inspect_object":
      return `inspecting ${detail.target}`;
    case "read_entry":
      return detail.title ? `reading "${detail.title}"` : "reading entry";
    case "read_raw":
      return detail.rawKind ? `reading raw (${detail.rawKind})` : "reading raw entry";
    case "read_distillation":
      return `reading distillation (${detail.periodKey})`;
    case "read_file":
      return `reading file:${detail.target}`;
    case "search":
      return detail.query ? `searching "${detail.query}"` : "searching";
    case "write_entry":
      if (detail.recordKind && detail.title) {
        return `wrote ${detail.recordKind}: "${detail.title}"`;
      }
      if (detail.recordKind) {
        return `wrote ${detail.recordKind}`;
      }
      return "wrote entry";
    case "add_raw":
      return detail.rawKind ? `added raw (${detail.rawKind})` : "added raw entry";
    case "settle":
      return detail.target
        ? `settled ${detail.layer} for ${detail.target}`
        : `settled ${detail.layer} (${detail.periodKey})`;
    case "move_entries":
      return `moved ${detail.count} ${detail.count === 1 ? "entry" : "entries"}`;
    case "add_rule":
      return detail.title ? `added rule: "${detail.title}"` : "added rule";
    case "create_object":
      return `created ${detail.target}`;
    case "ensure_object":
      return `ensured ${detail.target}`;
    case "move_object":
      return `moved ${detail.target}`;
    case "delete_object":
      return `deleted ${detail.target}`;
    case "link_object":
      return detail.target ? `linked ${detail.target}` : "linked object";
    case "unlink_object":
      return detail.target ? `unlinked ${detail.target}` : "unlinked object";
    case "set_object_state":
      return `set ${detail.target} state=${detail.state}`;
    case "update_object_scope":
      return `updated scope for ${detail.target}`;
    case "update_object_aliases":
      return `updated aliases for ${detail.target}`;
  }
}

export interface SettledPulseAction {
  detail: PulseActionDetail;
  summary: string;
  actionKind: PulseActionKind;
  mode?: PulseMode;
  assetClass: PulseAssetClass;
}

function sanitizeIdentifierField(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = cleanSingleLineText(raw);
  if (!cleaned) return null;
  if (isCredentialLikeText(raw) || isCredentialLikeText(cleaned)) return null;
  return truncateSurrogateSafe(cleaned, MAX_TARGET_REF_CHARS, true);
}

function sanitizeFreeTextField(
  raw: unknown,
): { status: "absent" | "ok" | "empty" | "secret" | "invalid"; value?: string } {
  if (raw === undefined) return { status: "absent" };
  if (typeof raw !== "string") return { status: "invalid" };
  const cleaned = cleanSingleLineText(raw);
  if (isCredentialLikeText(raw) || isCredentialLikeText(cleaned)) {
    return { status: "secret" };
  }
  if (!cleaned) return { status: "empty" };
  return {
    status: "ok",
    value: truncateSurrogateSafe(cleaned, MAX_ACTIVITY_CHARS, true),
  };
}

function finalizeCandidates(
  meta: PulseActionOpMeta,
  primary: PulseActionDetail,
  degraded?: PulseActionDetail,
): SettledPulseAction | null {
  const candidates = degraded ? [primary, degraded] : [primary];
  for (const candidate of candidates) {
    const rawSummary = formatPulseActionSummaryEn(candidate);
    const safeSummary = sanitizeObservedActivity(rawSummary);
    if (safeSummary) {
      return {
        detail: candidate,
        summary: safeSummary,
        actionKind: meta.actionKind,
        ...(meta.mode ? { mode: meta.mode } : {}),
        assetClass: meta.assetClass,
      };
    }
  }
  return null;
}

/**
 * Single atomic chokepoint for validating, sanitizing, and deriving English summaries
 * from structured `PulseActionDetail` inputs (both live observation and v3 snapshot reload).
 *
 * Guarantees:
 * - Closed `op` allowlist (`VALID_PULSE_ACTION_OPS`)
 * - Every string field is stripped of C0/C1/bidi/Default_Ignorable chars and checked for
 *   credentials BEFORE truncation
 * - Surrogate-pair-safe truncation on every bounded string
 * - Identifier failures (`target`, `periodKey`) drop the entire action (`null`)
 * - `search` with a credential-like `query` drops the entire action (`null`, never degrades)
 * - `read_entry` / `write_entry` / `add_rule` degrade by omitting `title` while keeping safe fields
 * - Defense-in-depth: `sanitizeObservedActivity(formatPulseActionSummaryEn(detail)) === summary`
 */
export function settlePulseAction(input: unknown): SettledPulseAction | null {
  if (!isKnownPulseActionOp(input)) return null;
  const rec = input as Record<string, unknown>;
  const op = input.op;
  const meta = PULSE_ACTION_OP_META[op];

  switch (op) {
    case "read_file": {
      const target = sanitizeIdentifierField(rec.target);
      if (!target) return null;
      return finalizeCandidates(meta, { op, target });
    }

    case "inspect_object":
    case "create_object":
    case "ensure_object":
    case "move_object":
    case "delete_object":
    case "update_object_scope":
    case "update_object_aliases": {
      const target = sanitizeIdentifierField(rec.target);
      if (!target || /^file:/i.test(target)) return null;
      return finalizeCandidates(meta, { op, target });
    }

    case "link_object":
    case "unlink_object": {
      if (rec.target === undefined) {
        return finalizeCandidates(meta, { op });
      }
      const target = sanitizeIdentifierField(rec.target);
      if (!target || /^file:/i.test(target)) return null;
      return finalizeCandidates(meta, { op, target });
    }

    case "set_object_state": {
      const target = sanitizeIdentifierField(rec.target);
      if (!target || /^file:/i.test(target)) return null;
      if (
        typeof rec.state !== "string" ||
        !VALID_OBJECT_STATES.has(rec.state as ObjectState)
      ) {
        return null;
      }
      return finalizeCandidates(meta, {
        op,
        target,
        state: rec.state as ObjectState,
      });
    }

    case "read_entry":
    case "add_rule": {
      const titleRes = sanitizeFreeTextField(rec.title);
      if (titleRes.status === "invalid") return null;
      if (titleRes.status === "ok" && titleRes.value) {
        return finalizeCandidates(
          meta,
          { op, title: titleRes.value },
          { op },
        );
      }
      return finalizeCandidates(meta, { op });
    }

    case "write_entry": {
      if (rec.recordKind === undefined) {
        if (rec.title !== undefined) {
          // Enforce confidential/bare write_entry never carries an unrendered title field
          const titleCheck = sanitizeFreeTextField(rec.title);
          if (titleCheck.status === "invalid" || titleCheck.status === "secret") {
            return null;
          }
          return null;
        }
        return finalizeCandidates(meta, { op });
      }
      if (
        typeof rec.recordKind !== "string" ||
        !VALID_RECORD_KINDS.has(rec.recordKind as RecordKind)
      ) {
        return null;
      }
      const recordKind = rec.recordKind as RecordKind;
      const titleRes = sanitizeFreeTextField(rec.title);
      if (titleRes.status === "invalid") return null;
      if (titleRes.status === "ok" && titleRes.value) {
        return finalizeCandidates(
          meta,
          { op, recordKind, title: titleRes.value },
          { op, recordKind },
        );
      }
      return finalizeCandidates(meta, { op, recordKind });
    }

    case "read_raw":
    case "add_raw": {
      if (rec.rawKind === undefined) {
        return finalizeCandidates(meta, { op });
      }
      if (
        typeof rec.rawKind !== "string" ||
        !VALID_SEABED_KINDS.has(rec.rawKind as SeabedKind)
      ) {
        return null;
      }
      return finalizeCandidates(meta, {
        op,
        rawKind: rec.rawKind as SeabedKind,
      });
    }

    case "read_distillation": {
      const periodKey = sanitizeIdentifierField(rec.periodKey);
      if (!periodKey) return null;
      return finalizeCandidates(meta, { op, periodKey });
    }

    case "settle": {
      if (
        typeof rec.layer !== "string" ||
        !VALID_DISTILLATION_LAYERS.has(rec.layer as DistillationLayer)
      ) {
        return null;
      }
      const layer = rec.layer as DistillationLayer;
      let target: string | undefined;
      let periodKey: string | undefined;
      if (rec.target !== undefined) {
        const cleanTarget = sanitizeIdentifierField(rec.target);
        if (!cleanTarget || /^file:/i.test(cleanTarget)) return null;
        target = cleanTarget;
      }
      if (rec.periodKey !== undefined) {
        const cleanPeriod = sanitizeIdentifierField(rec.periodKey);
        if (!cleanPeriod) return null;
        periodKey = cleanPeriod;
      }
      if (!target && !periodKey) return null;
      const detail: PulseActionDetail = target
        ? { op, layer, target }
        : { op, layer, periodKey: periodKey! };
      return finalizeCandidates(meta, detail);
    }

    case "search": {
      if (rec.query === undefined) {
        return finalizeCandidates(meta, { op });
      }
      const queryRes = sanitizeFreeTextField(rec.query);
      if (queryRes.status === "invalid" || queryRes.status === "secret") {
        // Never degrade a credential-bearing search into bare "searching"
        return null;
      }
      if (queryRes.status === "ok" && queryRes.value) {
        // Invariant P-3: suppress private seabed (`sea_*`) and drive (`file:*`) refs from
        // ledger-visible search detail/summary while retaining the generic `{ op: "search" }` event.
        if (
          containsPrivateAssetRef(rec.query as string) ||
          containsPrivateAssetRef(queryRes.value)
        ) {
          return finalizeCandidates(meta, { op });
        }
        // No degraded fallback for search: if defense-in-depth rejects the assembled string, drop!
        return finalizeCandidates(meta, { op, query: queryRes.value });
      }
      return finalizeCandidates(meta, { op });
    }

    case "move_entries": {
      if (
        typeof rec.count !== "number" ||
        !Number.isSafeInteger(rec.count) ||
        rec.count < 0
      ) {
        return null;
      }
      return finalizeCandidates(meta, { op, count: rec.count });
    }
  }
}
