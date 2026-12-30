import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveVisibleRealm } from "../engine/objects.js";
import {
  parseRefSyntax,
  resolveFileRef,
  type ParsedRef,
} from "../engine/refs.js";
import {
  createVisibilityHelpers,
  isDriveSourceRefExisting,
  sanitizeRealmsForScope,
  type VisibilityHelpers,
} from "../engine/visibility.js";
import { normalizeAlias } from "../format/inactive-badges.js";
import {
  effectiveWriteScope,
  getAncestorIds,
  resolveAccessScope,
  resolveWriteAccess,
} from "../policy.js";
import type { DbPort } from "../ports.js";
import {
  MindError,
  type AccessScope,
  type ActivePeerSummary,
  type Actor,
  type Principal,
  type PulseActionDetail,
  type PulseActionKind,
  type PulseAssetClass,
  type PulseCursor,
  type PulseEventKind,
  type PulseMode,
  type PulseSessionState,
  type PulseSource,
  type PulseTrailItem,
  type PulseVisibility,
  type Realm,
  type RealmMount,
} from "../types.js";
import {
  cleanSingleLineText,
  containsPrivateAssetRef,
  getPulseActionMeta,
  isCredentialLikeText,
  isKnownPulseActionOp,
  MAX_ACTIVITY_CHARS,
  MAX_TARGET_REF_CHARS,
  mergePulseAssetClass,
  sanitizeObservedActivity,
  settlePulseAction,
  stripLoneSurrogates,
  truncateSurrogateSafe,
  UNICODE_CTRL_AND_BIDI_RE,
} from "./pulse-action.js";
import {
  describeTargetKey,
  extractDeterministicKeysFromText,
  MAX_TARGET_KEYS,
  normalizeTargetKeys,
  type PulseTargetKind,
} from "./pulse-keys.js";

export {
  containsPrivateAssetRef,
  MAX_ACTIVITY_CHARS,
  mergePulseAssetClass,
  sanitizeObservedActivity,
};
export type { PulseAssetClass, PulseCursor, PulseVisibility };

export interface PulseEntry {
  sessionId: string;
  /** Optional sanitized explicit session tag for host routing (e.g. orchestrator peer routing); omitted when default */
  sessionTag: string | null;
  /** Same-principal parent external sessionId, when spawned as a sub-session */
  parentSessionId: string | null;
  /** Root session ID of the collaborator tree (same root = collaborator, distinct root = potential collision) */
  rootSessionId: string;
  orgId: string;
  realmId: string;
  realmPath: string;
  actorId: string;
  actorDisplayName: string | null;
  actorKind: "human" | "agent" | "system";
  /** Self-reported client label (e.g. "claude-code", "codex"); never trusted for auth or actorKind */
  clientHint: string | null;
  focus: string[];
  /** Deterministic normalized work/target keys (`work:linear:ENG-42`, `service:auth`, `branch:repo@fix/x`, `file:a.ts`) */
  keys: string[];
  note: string | null;
  /** Server-observed latest safe action visible to the viewer (never populated from confidential/secret entries or unreadable realms) */
  activity: string | null;
  /** Timestamp of newest visible substantive action or home declaration (never bumped by navigation) */
  lastActionAt: string | null;
  /** Up to 5 most recent visible substantive actions (newest first, strictly filtered per viewer) */
  trail: PulseTrailItem[];
  /** Pinned latest visible write/mutation action (never evicted by reads or navigation, filtered per viewer) */
  lastWrite: PulseTrailItem | null;
  /** Current focus/reading cursor visible to the viewer (null when hidden or unset) */
  cursor: PulseCursor | null;
  mode: PulseMode;
  state: PulseSessionState;
  source: PulseSource;
  turnEndedAt: string | null;
  lastSeenAt: string;
  /** Seconds elapsed since lastSeenAt relative to server clock `now` */
  ageSeconds: number;
  /** True when registered/refreshed via explicit heartbeat (`POST /v1/pulse`), false for passive observation */
  heartbeat: boolean;
  /** Computed dynamically on read: true when heartbeat-backed and within 90s online window */
  online: boolean;
  /** Computed dynamically on read: true when seen within the 15-minute active-peer window */
  active: boolean;
}

export interface PulseOverlap {
  sessionId: string;
  sessionTag: string | null;
  parentSessionId: string | null;
  rootSessionId: string;
  actorId: string;
  actorDisplayName: string | null;
  actorKind: "human" | "agent" | "system";
  clientHint: string | null;
  realmPath: string;
  keys: string[];
  matchedKeys: string[];
  matchKind: "key" | "realm";
  mode: PulseMode;
  state: PulseSessionState;
  source: PulseSource;
  activity: string | null;
  note: string | null;
  lastActionAt: string | null;
  lastSeenAt: string;
  ageSeconds: number;
  online: boolean;
}

export interface PulseDeclareResult extends PulseEntry {
  /** Overlapping visible peers (excluding self and same-root collaborators), exact key matches ranked first */
  overlaps: PulseOverlap[];
  /** Number of visible active/working peers in the same scope carrying zero deterministic keys (blind-spot indicator) */
  unkeyedPeers: number;
}

export interface InFlightWorkGroup {
  key: string;
  kind: PulseTargetKind;
  label: string;
  realms: string[];
  participants: PulseEntry[];
  /** Distinct rootSessionId count currently in working/active/turn_ended state */
  rootCount: number;
  /** Distinct rootSessionId count actively working (`mode === "working"` and not quiet) */
  workingRoots: number;
  /** True when >= 2 distinct root session trees are concurrently working on the same deterministic key */
  hasCollision: boolean;
  latestSeenAt: string;
}

export interface PulseListResult {
  now: string;
  pulses: PulseEntry[];
  /** Work-first reverse index grouped by deterministic target key (disappears when no session holds it) */
  inFlight: InFlightWorkGroup[];
  /** Visible sessions with zero deterministic keys (powers WebUI "Unkeyed" bucket & blind-spot gauge) */
  unkeyedCount: number;
  /** Populated when `?match=` or `?realm=` pre-dispatch filter is supplied */
  overlaps?: PulseOverlap[];
  unkeyedPeers?: number;
}

export const MAX_FOCUS_REFS = 3;
export const MAX_FOCUS_ITEM_CHARS = 120;
export const MAX_NOTE_CHARS = 140;
export const MAX_TRAIL_ITEMS = 5;
export const MAX_TRAIL_ITEMS_PER_NAMESPACE = 1024;
export const PULSE_SNAPSHOT_VERSION = 5;
export const MAX_SESSION_TAG_CHARS = 64;
export const MAX_CLIENT_HINT_CHARS = 32;
export const MAX_ACTOR_DISPLAY_NAME_CHARS = 80;
export const MAX_TOTAL_SESSIONS = 4_096;
export const MAX_COOKIE_SESSIONS_PER_PRINCIPAL = 16;
export const ONLINE_WINDOW_MS = 90_000;
export const SILENT_WINDOW_MS = 5 * 60_000;
export const ACTIVE_PEER_WINDOW_MS = 15 * 60_000;
export const STALE_EVICT_MS = 45 * 60_000;
export const TURN_ENDED_EVICT_MS = 24 * 60 * 60_000;

export function pulseVisibilityMetaKey(orgId: string, actorId: string): string {
  return `pulse_visibility:${orgId}:${actorId.trim().toLowerCase()}`;
}

export function getActorPulseVisibility(
  db: DbPort,
  orgId: string,
  actorId: string,
): PulseVisibility {
  const normalizedActor = actorId.trim().toLowerCase();
  if (!orgId || !normalizedActor) return "scoped";
  const raw = db.getMeta(pulseVisibilityMetaKey(orgId, normalizedActor));
  return raw === "private" ? "private" : "scoped";
}

export function setActorPulseVisibility(
  db: DbPort,
  orgId: string,
  actorId: string,
  visibility: PulseVisibility,
): PulseVisibility {
  const normalizedActor = actorId.trim().toLowerCase();
  if (!orgId || !normalizedActor) {
    throw new MindError("INVALID_INPUT", "orgId and actorId must not be empty");
  }
  if (visibility !== "scoped" && visibility !== "private") {
    throw new MindError(
      "INVALID_INPUT",
      `pulseVisibility must be "scoped" or "private" (got "${String(visibility)}")`,
    );
  }
  db.setMeta(pulseVisibilityMetaKey(orgId, normalizedActor), visibility);
  return visibility;
}

const MAX_ENCODED_PULSE_NOTE_HEADER_CHARS = 8_192;
const MAX_SAFE_EPOCH_MS = 8_640_000_000_000_000;
const CLIENT_HINT_RE = /^[a-zA-Z0-9._-]{1,32}$/;
const SAFE_EXPOSED_TAG_RE = /^[a-zA-Z0-9._:@/-]{1,64}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const VALID_FUTURE_OP_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

function isValidEpochMs(v: unknown): v is number {
  return (
    typeof v === "number" &&
    Number.isFinite(v) &&
    v >= 0 &&
    v <= MAX_SAFE_EPOCH_MS
  );
}

const VALID_ACTION_KINDS = new Set<PulseActionKind>([
  "read",
  "search",
  "write",
  "raw",
  "settle",
  "move",
  "object",
]);

function isWriteActionKind(kind: PulseActionKind): boolean {
  return (
    kind === "write" ||
    kind === "raw" ||
    kind === "settle" ||
    kind === "move" ||
    kind === "object"
  );
}

export interface PulseKeyInput {
  key: string;
  ownerRealmId?: string | null;
}

interface StoredPulseKey {
  key: string;
  ownerRealmId: string | null;
}

type TurnPhase = "none" | "in_turn" | "turn_ended";
type PulseAuthKind = "bearer" | "cookie";

interface StoredPulseCursor {
  realmId: string;
  assetClass: PulseAssetClass;
  /** When the cursor target/realm last changed (keepalive does NOT advance atMs) */
  atMs: number;
  /** When the cursor was last explicitly confirmed/kept-alive (Cookie POST) or updated (Bearer show) */
  seenMs: number;
  targetRef?: string;
  inWriteScope: boolean;
}

interface StoredTrailItem {
  realmId: string;
  assetClass: PulseAssetClass;
  atMs: number;
  kind: PulseActionKind;
  summary: string;
  detail?: PulseActionDetail;
  keys: StoredPulseKey[];
  targetRef?: string;
  /**
   * Process-local keyed HMAC of a confidential/redacted entry ID (NEVER serialized to
   * shutdown snapshots and NEVER exposed to any projection/viewer). Allows server-verified
   * Cookie background revalidation and redact() purging to match ONLY the exact same
   * confidential target without ever leaking its ID or conflating two distinct entries.
   */
  internalTargetHmac?: string;
  inWriteScope: boolean;
}

interface StoredPulse {
  compositeKey: string;
  principalNamespace: string;
  sessionTag: string;
  parentSessionTag: string | null;
  externalSessionId: string;
  orgId: string;
  /** Immutable principal bound realm (ALWAYS principal.boundRealmId, never drifts) */
  boundRealmId: string;
  /** Auth channel kind ("cookie" for browser sessions, "bearer" for CLI/MCP/local sessions) */
  authKind: PulseAuthKind;
  /** Anchored home realm (set by declare or initial writable observe; never moved by subsequent observe) */
  homeRealmId: string;
  /** Current focus/reading cursor with its own liveness timestamp (`seenMs`) */
  cursor: StoredPulseCursor | null;
  /** Monotonic sequence counter for Cookie cursor updates (rejects out-of-order delayed POSTs) */
  lastCursorSeq: number;
  actorId: string;
  actorDisplayName: string | null;
  actorKind: "human" | "agent" | "system";
  clientHint: string | null;
  /** Anchored to homeRealmId */
  focus: string[];
  /** Deterministic keys declared on homeRealmId */
  declaredKeys: StoredPulseKey[];
  /** Anchored to homeRealmId */
  note: string | null;
  /** Timestamp of last substantive declaration on homeRealmId (null if never declared) */
  declaredMs: number | null;
  /** Liveness timestamp of homeRealmId intent layer (Bearer declare / changed header note; ALWAYS null for Cookie) */
  intentSeenMs: number | null;
  /** Mode declared on homeRealmId */
  declaredMode: PulseMode;
  /** Internal provenance: true only when `declaredMode === "working"` came from explicit intent (never exposed on wire JSON) */
  declaredModeExplicit?: boolean;
  /** Per-equivalence-class trail buckets keyed by `${realmId}\0${assetClass}\0${w|r}`, each <= MAX_TRAIL_ITEMS newest-first */
  trailBuckets: Record<string, StoredTrailItem[]>;
  /** Per-equivalence-class pinned latest write keyed by `${realmId}\0${assetClass}` */
  lastWriteBuckets: Record<string, StoredTrailItem>;
  /**
   * RAM-only server-confirmed active Cookie reader target (NEVER projected, NEVER serialized
   * to shutdown snapshots). Restricts `X-Meru-Pulse-Revalidate: 1` strictly to the single
   * currently active foreground reader target so reading C1 -> C2 -> spoofed revalidation of C1
   * can never swallow C1's fresh read.
   */
  activeReadTarget?: {
    realmId: string;
    assetClass: PulseAssetClass;
    targetRef?: string;
    internalTargetHmac?: string;
  } | null;
  /** RAM-only server-confirmed active Cookie search target (NEVER projected, NEVER serialized) */
  activeSearchTarget?: {
    realmId: string;
    summary: string;
  } | null;
  source: PulseSource;
  /** Set ONLY by Bearer declare(); observe() NEVER mutates turnPhase or turnEndedMs */
  turnPhase: TurnPhase;
  turnEndedMs: number | null;
  heartbeat: boolean;
  /** Strictly a RAM GC / capacity-eviction watermark — projectForViewer() MUST NEVER read this */
  lastSeenMs: number;
}

type SnapshotStoredPulse = Omit<
  StoredPulse,
  | "externalSessionId"
  | "actorDisplayName"
  | "activeReadTarget"
  | "activeSearchTarget"
> & {
  actorDisplayName?: string | null;
};

interface SnapshotPayload {
  version: typeof PULSE_SNAPSHOT_VERSION;
  /** Present and true on v0.9.7+ snapshots where seabed assetClass and explicit working provenance are isolated */
  seabedIsolated?: boolean;
  savedAt: string;
  entries: SnapshotStoredPulse[];
}

export function sanitizeActorDisplayName(raw?: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (isCredentialLikeText(raw) || isCredentialLikeText(cleaned)) return null;
  return (
    truncateSurrogateSafe(cleaned, MAX_ACTOR_DISPLAY_NAME_CHARS, false) || null
  );
}

export function sanitizeClientHint(raw?: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CLIENT_HINT_CHARS) return null;
  return CLIENT_HINT_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/**
 * Sanitizes decoded pulse note text (from `X-Meru-Pulse-Note` or direct calls):
 * - Strips pre-existing lone UTF-16 surrogates, converts `\r`, `\n`, `\t` to spaces, strips C0/C1/Bidi controls, collapses whitespace
 * - Drops credential/secret-looking notes silently (checked BEFORE truncation, including newline/tab/zero-width splits)
 * - Truncates safely to `MAX_NOTE_CHARS` without splitting UTF-16 surrogate pairs
 */
export function sanitizePulseNoteText(raw?: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (isCredentialLikeText(raw) || isCredentialLikeText(cleaned)) return null;
  return truncateSurrogateSafe(cleaned, MAX_NOTE_CHARS, true);
}

/**
 * Decodes and sanitizes an incoming `X-Meru-Pulse-Note` percent-encoded UTF-8 HTTP header.
 * Never throws: malformed percent-encoding, oversized headers, control-only strings,
 * and credential-like notes are all silently dropped (`null`).
 */
export function sanitizePulseHeaderNote(raw?: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ENCODED_PULSE_NOTE_HEADER_CHARS) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  return sanitizePulseNoteText(decoded);
}

function sanitizeFocusItem(raw?: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (isCredentialLikeText(raw) || isCredentialLikeText(cleaned)) return null;
  return truncateSurrogateSafe(cleaned, MAX_FOCUS_ITEM_CHARS, false) || null;
}

function normalizeProvenancedKeys(
  rawKeys: ReadonlyArray<string | PulseKeyInput>,
): StoredPulseKey[] {
  const byKey = new Map<string, StoredPulseKey>();
  for (const item of rawKeys) {
    const rawKey = typeof item === "string" ? item : item?.key;
    const rawOwner =
      typeof item === "string"
        ? null
        : typeof item?.ownerRealmId === "string" && item.ownerRealmId.trim()
          ? item.ownerRealmId.trim()
          : null;
    if (typeof rawKey !== "string") continue;
    const stripped = stripLoneSurrogates(rawKey)
      .replace(UNICODE_CTRL_AND_BIDI_RE, "")
      .trim();
    if (!stripped || isCredentialLikeText(rawKey) || isCredentialLikeText(stripped)) {
      continue;
    }
    const normalizedList = normalizeTargetKeys([stripped]);
    for (let i = 0; i < normalizedList.length; i += 1) {
      const norm = normalizedList[i]!;
      // Only the primary normalized key inherits explicit object ownerRealmId;
      // embedded ticket keys extracted from branch tokens follow the containing item's realm.
      const ownerRealmId = i === 0 ? rawOwner : null;
      const existing = byKey.get(norm);
      if (existing) {
        if (existing.ownerRealmId === null && ownerRealmId !== null) {
          existing.ownerRealmId = ownerRealmId;
        }
        continue;
      }
      if (byKey.size >= MAX_TARGET_KEYS) break;
      byKey.set(norm, { key: norm, ownerRealmId });
    }
  }
  return Array.from(byKey.values());
}

function sanitizeStoredKeysFromSnapshot(raw: unknown): StoredPulseKey[] {
  if (!Array.isArray(raw)) return [];
  const inputs: PulseKeyInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.key !== "string") continue;
    const ownerRealmId =
      typeof rec.ownerRealmId === "string" && rec.ownerRealmId.trim()
        ? rec.ownerRealmId.trim()
        : null;
    inputs.push({ key: rec.key, ownerRealmId });
  }
  return normalizeProvenancedKeys(inputs);
}

function sanitizeTargetRef(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > MAX_TARGET_REF_CHARS) return undefined;
  if (isCredentialLikeText(raw) || isCredentialLikeText(cleaned)) {
    return undefined;
  }
  return cleaned;
}

const KNOWN_TITLE_FREETEXT_KEYS = new Set(["title"]);
const KNOWN_QUERY_FREETEXT_KEYS = new Set(["query"]);

function parseStoredAssetClass(raw: unknown): PulseAssetClass | null {
  if (raw === undefined) return "ledger";
  if (raw === "ledger" || raw === "drive" || raw === "seabed") return raw;
  return null;
}

function mergePulseAssetClasses(
  ...classes: ReadonlyArray<PulseAssetClass | undefined>
): PulseAssetClass | "DROP" {
  let acc: PulseAssetClass = "ledger";
  for (const next of classes) {
    if (!next) continue;
    const merged = mergePulseAssetClass(acc, next);
    if (merged === "DROP") return "DROP";
    acc = merged;
  }
  return acc;
}

function hasRawDetailDriveMarker(
  val: unknown,
  depth = 0,
  skipTopLevelFreeTextKeys?: ReadonlySet<string>,
): boolean {
  if (val === null || val === undefined) return false;
  if (depth > 8) return true; // fail-closed on abnormally deep snapshot detail payloads
  if (typeof val === "string") {
    const cleaned = stripLoneSurrogates(val)
      .replace(UNICODE_CTRL_AND_BIDI_RE, "")
      .replace(/\uFFFD/g, "");
    return /\bfile:/i.test(val) || /\bfile:/i.test(cleaned);
  }
  if (Array.isArray(val)) {
    return val.some((el) => hasRawDetailDriveMarker(el, depth + 1));
  }
  if (typeof val === "object") {
    return Object.entries(val as Record<string, unknown>).some(([k, el]) => {
      if (depth === 0 && skipTopLevelFreeTextKeys?.has(k)) {
        return false;
      }
      return (
        hasRawDetailDriveMarker(k, depth + 1) ||
        hasRawDetailDriveMarker(el, depth + 1)
      );
    });
  }
  return false;
}

function hasRawDetailSeabedMarker(
  val: unknown,
  depth = 0,
  skipTopLevelFreeTextKeys?: ReadonlySet<string>,
): boolean {
  if (val === null || val === undefined) return false;
  if (depth > 8) return false; // deep-depth fail-closed is owned by drive marker check
  if (typeof val === "string") {
    const cleaned = stripLoneSurrogates(val)
      .replace(UNICODE_CTRL_AND_BIDI_RE, "")
      .replace(/\uFFFD/g, "");
    return (
      /(?<![A-Za-z0-9_:])sea_[A-Za-z0-9_-]+/i.test(val) ||
      /(?<![A-Za-z0-9_:])sea_[A-Za-z0-9_-]+/i.test(cleaned)
    );
  }
  if (Array.isArray(val)) {
    return val.some((el) => hasRawDetailSeabedMarker(el, depth + 1));
  }
  if (typeof val === "object") {
    return Object.entries(val as Record<string, unknown>).some(([k, el]) => {
      if (depth === 0 && skipTopLevelFreeTextKeys?.has(k)) {
        return false;
      }
      return (
        hasRawDetailSeabedMarker(k, depth + 1) ||
        hasRawDetailSeabedMarker(el, depth + 1)
      );
    });
  }
  return false;
}

function sanitizeTrailItemFromSnapshot(raw: unknown): StoredTrailItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.realmId !== "string" ||
    !rec.realmId ||
    !isValidEpochMs(rec.atMs) ||
    typeof rec.kind !== "string" ||
    !VALID_ACTION_KINDS.has(rec.kind as PulseActionKind)
  ) {
    return null;
  }

  const storedAssetClass = parseStoredAssetClass(rec.assetClass);
  if (!storedAssetClass) return null;
  const storedKind = rec.kind as PulseActionKind;

  let kind: PulseActionKind = storedKind;
  let assetClass: PulseAssetClass = storedAssetClass;
  let summary: string | null = null;
  let detail: PulseActionDetail | undefined;
  let rawDetailHasDriveMarker = false;
  let rawDetailHasSeabedMarker = false;

  const mergeClass = (evidence: PulseAssetClass): boolean => {
    const merged = mergePulseAssetClass(assetClass, evidence);
    if (merged === "DROP") return false;
    assetClass = merged;
    return true;
  };

  if (storedKind === "raw" && !mergeClass("seabed")) {
    return null;
  }

  if (rec.detail !== undefined && rec.detail !== null) {
    if (
      typeof rec.detail !== "object" ||
      Array.isArray(rec.detail) ||
      typeof (rec.detail as Record<string, unknown>).op !== "string" ||
      !VALID_FUTURE_OP_NAME_RE.test(
        (rec.detail as Record<string, unknown>).op as string,
      )
    ) {
      // Malformed / tampered detail payload: drop the entire item rather than trusting summary
      return null;
    }
    if (isKnownPulseActionOp(rec.detail)) {
      const settled = settlePulseAction(rec.detail);
      if (!settled) return null;
      // Invariant P-1 contradiction checks:
      // - Non-ledger stored assetClass (e.g. "seabed" or "drive") MUST NOT be downgraded
      //   or rewritten by a conflicting known op.
      // - Stored `kind === "raw"` MUST settle to a seabed op.
      if (
        storedAssetClass !== "ledger" &&
        settled.assetClass !== storedAssetClass
      ) {
        return null;
      }
      if (storedKind === "raw" && settled.assetClass !== "seabed") {
        return null;
      }
      if (!mergeClass(settled.assetClass)) return null;
      const freeTextKeys =
        settled.detail.op === "read_entry" ||
        settled.detail.op === "write_entry" ||
        settled.detail.op === "add_rule"
          ? KNOWN_TITLE_FREETEXT_KEYS
          : settled.detail.op === "search"
            ? KNOWN_QUERY_FREETEXT_KEYS
            : undefined;
      rawDetailHasDriveMarker = hasRawDetailDriveMarker(
        rec.detail as Record<string, unknown>,
        0,
        freeTextKeys,
      );
      rawDetailHasSeabedMarker = hasRawDetailSeabedMarker(
        rec.detail as Record<string, unknown>,
        0,
        freeTextKeys,
      );
      detail = settled.detail;
      summary = settled.summary;
      kind = settled.actionKind;
    } else {
      // Valid future snake_case op (forward-compat): preserve structured provenance before stripping detail
      rawDetailHasDriveMarker = hasRawDetailDriveMarker(
        rec.detail as Record<string, unknown>,
      );
      rawDetailHasSeabedMarker = hasRawDetailSeabedMarker(
        rec.detail as Record<string, unknown>,
      );
      summary = sanitizeObservedActivity(
        typeof rec.summary === "string" ? rec.summary : null,
      );
    }
  } else {
    summary = sanitizeObservedActivity(
      typeof rec.summary === "string" ? rec.summary : null,
    );
  }

  if (!summary) return null;
  const searchQueryStripped =
    detail?.op === "search" && detail.query === undefined;
  const keys = searchQueryStripped
    ? []
    : sanitizeStoredKeysFromSnapshot(rec.keys);
  const targetRef = sanitizeTargetRef(
    typeof rec.targetRef === "string" ? rec.targetRef : null,
  );
  const detailTarget =
    detail && "target" in detail && typeof detail.target === "string"
      ? detail.target
      : null;

  // Structured provenance only for known ops (ordinary free-text ledger titles never misclassify);
  // legacy detail-less rows also check summary for `file:` compatibility.
  const hasDriveProvenance =
    rawDetailHasDriveMarker ||
    (targetRef !== undefined && /^file:/i.test(targetRef)) ||
    keys.some((k) => /^file:/i.test(k.key)) ||
    (detailTarget !== null && /^file:/i.test(detailTarget)) ||
    (detail === undefined && /\bfile:/i.test(summary));
  const hasSeabedProvenance =
    rawDetailHasSeabedMarker ||
    kind === "raw" ||
    (targetRef !== undefined && /^sea_/i.test(targetRef)) ||
    (detail === undefined && /(?<![A-Za-z0-9_:])sea_[A-Za-z0-9_-]+/i.test(summary));

  if (hasDriveProvenance && !mergeClass("drive")) return null;
  if (hasSeabedProvenance && !mergeClass("seabed")) return null;

  if (targetRef !== undefined) {
    if (assetClass === "seabed" && !/^sea_/i.test(targetRef)) {
      return null;
    }
    if (assetClass === "drive" && !/^file:/i.test(targetRef)) {
      return null;
    }
  }

  return {
    realmId: rec.realmId,
    assetClass,
    atMs: rec.atMs,
    kind,
    summary,
    ...(detail ? { detail } : {}),
    keys,
    ...(targetRef ? { targetRef } : {}),
    inWriteScope: rec.inWriteScope === true,
  };
}

function sanitizeCursorFromSnapshot(raw: unknown): StoredPulseCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.realmId !== "string" ||
    !rec.realmId ||
    !isValidEpochMs(rec.atMs) ||
    !isValidEpochMs(rec.seenMs)
  ) {
    return null;
  }
  const storedAssetClass = parseStoredAssetClass(rec.assetClass);
  if (!storedAssetClass) return null;

  const hasRawTargetRef = rec.targetRef !== undefined && rec.targetRef !== null;
  const targetRef = sanitizeTargetRef(
    typeof rec.targetRef === "string" ? rec.targetRef : null,
  );
  if (hasRawTargetRef && targetRef === undefined) {
    if (typeof rec.targetRef !== "string" || rec.targetRef.trim().length > 0) {
      return null;
    }
  }

  let assetClass: PulseAssetClass = storedAssetClass;
  if (targetRef !== undefined) {
    const refAssetClass: PulseAssetClass = /^file:/i.test(targetRef)
      ? "drive"
      : /^sea_/i.test(targetRef)
        ? "seabed"
        : "ledger";
    if (storedAssetClass === "seabed" && refAssetClass !== "seabed") {
      return null;
    }
    if (storedAssetClass === "drive" && refAssetClass !== "drive") {
      return null;
    }
    const merged = mergePulseAssetClass(storedAssetClass, refAssetClass);
    if (merged === "DROP") return null;
    assetClass = merged;
  }
  return {
    realmId: rec.realmId,
    assetClass,
    atMs: rec.atMs,
    seenMs: rec.seenMs,
    ...(targetRef ? { targetRef } : {}),
    inWriteScope: rec.inWriteScope === true,
  };
}

function arraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameStoredKeySet(
  a: ReadonlyArray<StoredPulseKey>,
  b: ReadonlyArray<StoredPulseKey>,
): boolean {
  if (a.length !== b.length) return false;
  const sig = (k: StoredPulseKey) => `${k.key}\0${k.ownerRealmId ?? ""}`;
  const setA = new Set(a.map(sig));
  if (setA.size !== b.length) return false;
  return b.every((k) => setA.has(sig(k)));
}

function sanitizeExposedSessionTag(tag: string): string | null {
  if (!tag || tag === "default" || tag.startsWith("~derived:")) return null;
  if (isCredentialLikeText(tag)) return null;
  if (!SAFE_EXPOSED_TAG_RE.test(tag)) return null;
  return tag;
}

function normalizeSessionTagStrict(raw?: unknown): string {
  if (raw === undefined || raw === null) return "default";
  if (typeof raw !== "string") {
    throw new MindError("INVALID_INPUT", "Pulse sessionId must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return "default";
  if (trimmed.length > MAX_SESSION_TAG_CHARS) {
    throw new MindError(
      "INVALID_INPUT",
      `Pulse sessionId must be <= ${MAX_SESSION_TAG_CHARS} characters (got ${trimmed.length})`,
    );
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new MindError(
      "INVALID_INPUT",
      "Pulse sessionId must not contain control characters",
    );
  }
  if (trimmed.startsWith("~")) {
    throw new MindError(
      "INVALID_INPUT",
      'Pulse sessionId must not start with reserved prefix "~"',
    );
  }
  return trimmed;
}

function normalizeSessionTagSafe(raw?: unknown): string {
  if (typeof raw !== "string") return "default";
  const cleaned = raw
    .trim()
    .replace(/[\x00-\x1f\x7f]+/g, "")
    .slice(0, MAX_SESSION_TAG_CHARS);
  return cleaned || "default";
}

function normalizeOptionalParentTag(raw?: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      "Pulse parentSessionId must be a string",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_SESSION_TAG_CHARS || CONTROL_CHARS_RE.test(trimmed)) {
    throw new MindError(
      "INVALID_INPUT",
      `Pulse parentSessionId must be <= ${MAX_SESSION_TAG_CHARS} printable characters`,
    );
  }
  if (trimmed.startsWith("~")) {
    throw new MindError(
      "INVALID_INPUT",
      'Pulse parentSessionId must not start with reserved prefix "~"',
    );
  }
  return trimmed;
}

function normalizePulseMode(raw?: unknown): PulseMode | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "observing" || raw === "working") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid pulse mode "${String(raw)}" (expected "observing" or "working")`,
  );
}

function normalizePulseSource(raw?: unknown): PulseSource | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "observed" || raw === "hook" || raw === "host" || raw === "declared") {
    return raw;
  }
  throw new MindError(
    "INVALID_INPUT",
    `Invalid pulse source "${String(raw)}" (expected "observed", "hook", "host", or "declared")`,
  );
}

function normalizePulseEvent(raw?: unknown): PulseEventKind | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (
    raw === "turn_start" ||
    raw === "heartbeat" ||
    raw === "turn_end" ||
    raw === "session_end"
  ) {
    return raw;
  }
  throw new MindError(
    "INVALID_INPUT",
    `Invalid pulse event "${String(raw)}" (expected "turn_start", "heartbeat", "turn_end", or "session_end")`,
  );
}

function buildPrincipalNamespace(principal: Principal): string {
  // Include BOTH tokenId AND authKind because browser Cookie sessions reuse the minting Bearer tokenId
  return `${principal.orgId}\0${principal.actor.id}\0${principal.tokenId ?? "none"}\0${principal.authKind}`;
}

function trailBucketKey(
  realmId: string,
  assetClass: PulseAssetClass,
  isWrite: boolean,
): string {
  return `${realmId}\0${assetClass}\0${isWrite ? "w" : "r"}`;
}

function writeBucketKey(realmId: string, assetClass: PulseAssetClass): string {
  return `${realmId}\0${assetClass}`;
}

function countTrailItemsInBuckets(
  buckets: Readonly<Record<string, ReadonlyArray<StoredTrailItem>>>,
): number {
  let total = 0;
  for (const list of Object.values(buckets)) {
    total += list.length;
  }
  return total;
}

function cloneTrailBuckets(
  buckets: Readonly<Record<string, ReadonlyArray<StoredTrailItem>>>,
): Record<string, StoredTrailItem[]> {
  const out: Record<string, StoredTrailItem[]> = Object.create(null);
  for (const [k, list] of Object.entries(buckets)) {
    if (list.length > 0) {
      out[k] = list.map((item) => ({
        ...item,
        keys: item.keys.map((kk) => ({ ...kk })),
      }));
    }
  }
  return out;
}

function cloneWriteBuckets(
  buckets: Readonly<Record<string, StoredTrailItem>>,
): Record<string, StoredTrailItem> {
  const out: Record<string, StoredTrailItem> = Object.create(null);
  for (const [k, item] of Object.entries(buckets)) {
    out[k] = {
      ...item,
      keys: item.keys.map((kk) => ({ ...kk })),
    };
  }
  return out;
}

function mergeProvenancedKeys(
  base: ReadonlyArray<StoredPulseKey>,
  incoming: ReadonlyArray<StoredPulseKey>,
): StoredPulseKey[] {
  const byKey = new Map<string, StoredPulseKey>();
  const add = (k: StoredPulseKey) => {
    const existing = byKey.get(k.key);
    if (existing) {
      if (existing.ownerRealmId === null && k.ownerRealmId !== null) {
        existing.ownerRealmId = k.ownerRealmId;
      }
      return;
    }
    if (byKey.size >= MAX_TARGET_KEYS) return;
    byKey.set(k.key, { key: k.key, ownerRealmId: k.ownerRealmId });
  };
  for (const k of incoming) add(k);
  for (const k of base) add(k);
  return Array.from(byKey.values());
}

/**
 * Server-side Cookie cursor target guard (v0.8.17):
 * For browser Cookie sessions (`authKind === "cookie"`), an optional `cursorRef` (or
 * legacy `focus[0]` from cached v0.8.16 Studio shells) must provably resolve to a
 * non-confidential, non-secret, unredacted entity owned by `targetRealmId` (within the
 * caller's read scope). Returns a canonical normalized ref + assetClass, or `null` to
 * silently downgrade to a realm-only cursor (never 400/403 and never leaking cross-realm
 * or confidential refs).
 */
function resolveCookieCursorRefForRealm(params: {
  db: DbPort;
  orgId: string;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  targetRealmId: string;
  rawRef: string | null | undefined;
  driveFrozen?: boolean;
}): { targetRef: string; assetClass: PulseAssetClass } | null {
  const { db, orgId, realms, mounts, actor, viewerRealmId, scope, targetRealmId, rawRef } = params;
  const sanitized = sanitizeTargetRef(rawRef);
  if (!sanitized) return null;

  let parsed: ParsedRef;
  try {
    parsed = parseRefSyntax(sanitized);
  } catch {
    return null;
  }

  // Realm refs (including legacy v0.8.16 `focus: [pulseRealm]` or cross-realm paths)
  // downgrade cleanly to realm-only cursor (cursor.realmId already identifies the realm).
  if (parsed.kind === "realm") {
    return null;
  }

  if (parsed.kind === "entry") {
    const id = parsed.entryId;
    if (id.startsWith("rec_")) {
      const rec = db.getRecord(id);
      if (
        rec &&
        rec.orgId === orgId &&
        rec.realmId === targetRealmId &&
        rec.sensitivity !== "secret" &&
        rec.sensitivity !== "confidential" &&
        rec.redactedAt === null
      ) {
        return { targetRef: rec.id, assetClass: "ledger" };
      }
      return null;
    }
    if (id.startsWith("sea_")) {
      if (
        !scope.readableLedgerIds.includes(targetRealmId) ||
        !scope.readableSeabedIds.includes(targetRealmId)
      ) {
        return null;
      }
      const sea = db.getSeabedEntry(id);
      if (
        sea &&
        sea.orgId === orgId &&
        sea.realmId === targetRealmId &&
        sea.sensitivity !== "secret" &&
        sea.sensitivity !== "confidential" &&
        sea.redactedAt === null
      ) {
        return { targetRef: sea.id, assetClass: "seabed" };
      }
      return null;
    }
    if (id.startsWith("dist_")) {
      const dist = db.getDistillation(id);
      if (!dist || dist.realmId !== targetRealmId || dist.status === "retracted") {
        return null;
      }
      const distVis = createVisibilityHelpers({
        db,
        realms,
        mounts,
        actor,
        viewerRealmId,
        scope,
        excludeSensitivities: ["secret", "confidential"],
      });
      if (distVis.canSeeDistillation(dist)) {
        return { targetRef: dist.id, assetClass: "ledger" };
      }
      return null;
    }
    return null;
  }

  if (parsed.kind === "object") {
    if (parsed.objectId) {
      const obj = db.getObject(parsed.objectId);
      if (obj && obj.orgId === orgId && obj.realmId === targetRealmId) {
        const canonical = sanitizeTargetRef(`${obj.kind}:${obj.name}`);
        if (canonical) {
          return { targetRef: canonical, assetClass: "ledger" };
        }
      }
      return null;
    }
    if (parsed.realmRef) {
      try {
        const objRealm = resolveVisibleRealm({
          realms,
          orgId,
          ref: parsed.realmRef,
          scope,
        });
        if (objRealm.id !== targetRealmId) {
          return null;
        }
      } catch {
        return null;
      }
    }
    if (!parsed.objectKind || !parsed.objectName) {
      return null;
    }
    const kindLower = parsed.objectKind.toLowerCase();
    const nameLower = parsed.objectName.toLowerCase();
    const nameNorm = normalizeAlias(parsed.objectName);
    const objects = db.listObjects({ orgId, realmIds: [targetRealmId] });
    const aliasesByObjectId = new Map<string, Set<string>>();
    if (objects.length > 0) {
      const aliases = db.listObjectAliases(objects.map((o) => o.id));
      for (const a of aliases) {
        if (a.aliasNorm.startsWith("/")) continue;
        let set = aliasesByObjectId.get(a.objectId);
        if (!set) {
          set = new Set();
          aliasesByObjectId.set(a.objectId, set);
        }
        set.add(a.aliasNorm);
      }
    }
    const matched = objects.find((o) => {
      if (o.kind.toLowerCase() !== kindLower) return false;
      if (o.name.toLowerCase() === nameLower) return true;
      if (nameNorm && normalizeAlias(o.name) === nameNorm) return true;
      const aliasSet = aliasesByObjectId.get(o.id);
      return Boolean(nameNorm && aliasSet?.has(nameNorm));
    });
    if (matched) {
      const canonical = sanitizeTargetRef(`${matched.kind}:${matched.name}`);
      if (canonical) {
        return { targetRef: canonical, assetClass: "ledger" };
      }
    }
    return null;
  }

  if (parsed.kind === "file") {
    if (params.driveFrozen) {
      return null;
    }
    try {
      const resolved = resolveFileRef({
        realms,
        orgId,
        ref: sanitized,
        scope,
        db,
      });
      const fileMeta =
        resolved.realm.id === targetRealmId
          ? db.getDriveFileMeta(targetRealmId, resolved.relPath)
          : null;
      const versionOk =
        fileMeta !== null &&
        (parsed.legacyDrive
          ? isDriveSourceRefExisting(db, parsed.legacyDrive, orgId)
          : resolved.version === undefined ||
            (resolved.version >= 1 && resolved.version <= fileMeta.version));
      if (versionOk) {
        const baseName = resolved.relPath.split("/").pop() || "file";
        const canonical = sanitizeTargetRef(`file:${baseName}`);
        if (canonical) {
          return { targetRef: canonical, assetClass: "drive" };
        }
      }
    } catch {
      // Drop unverified file cursor
    }
  }

  return null;
}

const PULSE_DIST_ID_TOKEN_RE = /(?<![A-Za-z0-9_])dist_[A-Za-z0-9_-]+/gi;

/**
 * Lazy, per-projection distillation visibility checker matching Pulse's non-confidential
 * public telemetry policy (`excludeSensitivities: ["secret", "confidential"]`).
 * Re-evaluates live `canSeeDistillation` for the CURRENT reader so narrow readers or
 * mount revocations never receive hidden `dist_*` refs via cursor, trail, lastWrite,
 * `detail` (e.g. `periodKey`, `ref`, `target`, `title`, `query`), or `summary`.
 */
function createPulseDistillationRefChecker(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
}): {
  canSeeDistRef: (distId: string, expectedRealmId?: string) => boolean;
  isDeletedObjectCardRef: (distId: string, expectedRealmId: string) => boolean;
} {
  let distVis: VisibilityHelpers | null = null;
  const cache = new Map<string, boolean>();
  const canSeeDistRef = (
    distId: string,
    expectedRealmId?: string,
  ): boolean => {
    const cacheKey = `${expectedRealmId ?? "*"}\0${distId}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const dist = params.db.getDistillation(distId);
    if (
      !dist ||
      (expectedRealmId !== undefined && dist.realmId !== expectedRealmId) ||
      dist.status === "retracted"
    ) {
      cache.set(cacheKey, false);
      return false;
    }
    if (!distVis) {
      distVis = createVisibilityHelpers({
        db: params.db,
        realms: params.realms,
        mounts: params.mounts,
        actor: params.actor,
        viewerRealmId: params.viewerRealmId,
        scope: params.scope,
        excludeSensitivities: ["secret", "confidential"],
      });
    }
    const ok = distVis.canSeeDistillation(dist);
    cache.set(cacheKey, ok);
    return ok;
  };
  const isDeletedObjectCardRef = (
    distId: string,
    expectedRealmId: string,
  ): boolean => {
    const dist = params.db.getDistillation(distId);
    if (
      !dist ||
      dist.realmId !== expectedRealmId ||
      dist.layer !== "card_object" ||
      dist.status === "retracted"
    ) {
      return false;
    }
    if (params.db.getObject(dist.periodKey) !== null) {
      return false;
    }
    return params.scope.readableLedgerIds.includes(dist.realmId);
  };
  return { canSeeDistRef, isDeletedObjectCardRef };
}

/**
 * Work-indexed MindPulse v3 engine (RAM-first + disposable shutdown snapshot):
 * - Stores session liveness in memory (zero runtime SQLite writes, zero background timers, DO hibernation safe)
 * - Projects "in-flight work" as a reverse index over deterministic normalized target keys (never a task table!)
 * - Single-threaded handshake (`declare`) writes then computes `overlaps` + `unkeyedPeers` strictly over `listVisible`
 * - Enforces same-principal parent-child collaborator grouping (zero cross-principal parent spoofing)
 * - Presence & keys strictly obey write-permission invariant (zero `tree`-mode cross-branch covert channel / oracle)
 * - Write paths NEVER read MindPulse (Invariant #2: zero lock/deadlock semantics)
 */
export class MindPulseStore {
  private readonly entries = new Map<string, StoredPulse>();
  private readonly idSalt = crypto.randomBytes(16);
  private readonly maxTotalSessions: number;
  private readonly driveFrozen: boolean;

  constructor(options?: { maxTotalSessions?: number; driveFrozen?: boolean }) {
    this.maxTotalSessions = Math.max(
      1,
      Math.floor(options?.maxTotalSessions ?? MAX_TOTAL_SESSIONS),
    );
    this.driveFrozen = options?.driveFrozen === true;
  }

  private toExternalSessionId(compositeKey: string): string {
    const hash = crypto
      .createHmac("sha256", this.idSalt)
      .update(compositeKey, "utf8")
      .digest("hex")
      .slice(0, 16);
    return `ps_${hash}`;
  }

  private toOpaqueTargetHmac(rawTargetId: string): string {
    return crypto
      .createHmac("sha256", this.idSalt)
      .update(`opaque-target\0${rawTargetId}`, "utf8")
      .digest("hex")
      .slice(0, 24);
  }

  private buildKey(principal: Principal, normalizedTag: string): {
    principalNamespace: string;
    compositeKey: string;
    externalSessionId: string;
  } {
    const principalNamespace = buildPrincipalNamespace(principal);
    const compositeKey = `${principalNamespace}\0${normalizedTag}`;
    return {
      principalNamespace,
      compositeKey,
      externalSessionId: this.toExternalSessionId(compositeKey),
    };
  }

  private retentionTtl(entry: StoredPulse): number {
    return entry.turnPhase === "turn_ended"
      ? TURN_ENDED_EVICT_MS
      : STALE_EVICT_MS;
  }

  private isExpired(entry: StoredPulse, nowMs: number): boolean {
    return nowMs - entry.lastSeenMs > this.retentionTtl(entry);
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (this.isExpired(entry, nowMs)) {
        this.entries.delete(key);
        continue;
      }
      const ttl = this.retentionTtl(entry);
      for (const [bKey, list] of Object.entries(entry.trailBuckets)) {
        if (list.some((it) => nowMs - it.atMs > ttl)) {
          const kept = list.filter((it) => nowMs - it.atMs <= ttl);
          if (kept.length > 0) {
            entry.trailBuckets[bKey] = kept;
          } else {
            delete entry.trailBuckets[bKey];
          }
        }
      }
      for (const [lwKey, lw] of Object.entries(entry.lastWriteBuckets)) {
        if (nowMs - lw.atMs > ttl) {
          delete entry.lastWriteBuckets[lwKey];
        }
      }
    }
  }

  private findSamePrincipalParent(stored: StoredPulse): StoredPulse | null {
    if (!stored.parentSessionTag) return null;
    for (const candidate of this.entries.values()) {
      if (candidate.principalNamespace !== stored.principalNamespace) continue;
      if (candidate.compositeKey === stored.compositeKey) continue;
      if (
        candidate.sessionTag === stored.parentSessionTag ||
        candidate.externalSessionId === stored.parentSessionTag
      ) {
        return candidate;
      }
    }
    return null;
  }

  private resolveTreeLinks(stored: StoredPulse): {
    parentSessionId: string | null;
    rootSessionId: string;
  } {
    const directParent = this.findSamePrincipalParent(stored);
    if (!directParent) {
      return {
        parentSessionId: null,
        rootSessionId: stored.externalSessionId,
      };
    }
    const visited = new Set<string>([stored.compositeKey]);
    let cur: StoredPulse = directParent;
    let depth = 0;
    while (depth < 8) {
      visited.add(cur.compositeKey);
      const next = this.findSamePrincipalParent(cur);
      if (!next || visited.has(next.compositeKey)) {
        break;
      }
      cur = next;
      depth += 1;
    }
    return {
      parentSessionId: directParent.externalSessionId,
      rootSessionId: cur.externalSessionId,
    };
  }

  private computeSessionState(
    turnPhase: TurnPhase,
    heartbeat: boolean,
    mode: PulseMode,
    ageMs: number,
  ): PulseSessionState {
    if (turnPhase === "turn_ended") {
      return "turn_ended";
    }
    if (turnPhase === "in_turn") {
      return ageMs <= SILENT_WINDOW_MS ? "working" : "silent";
    }
    if (heartbeat && mode === "working" && ageMs <= SILENT_WINDOW_MS) {
      return "working";
    }
    return ageMs <= ACTIVE_PEER_WINDOW_MS ? "active" : "quiet";
  }

  private entryLastActionMs(entry: StoredPulse): number | null {
    let latest: number | null = null;
    const consider = (ts: number | null | undefined) => {
      if (ts !== null && ts !== undefined && (latest === null || ts > latest)) {
        latest = ts;
      }
    };
    consider(entry.declaredMs);
    consider(entry.intentSeenMs);
    for (const list of Object.values(entry.trailBuckets)) {
      consider(list[0]?.atMs);
    }
    for (const lw of Object.values(entry.lastWriteBuckets)) {
      consider(lw.atMs);
    }
    return latest;
  }

  private evictionRank(entry: StoredPulse): {
    tier: 0 | 1 | 2;
    primaryMs: number;
    secondaryMs: number;
  } {
    if (entry.turnPhase === "turn_ended") {
      return { tier: 0, primaryMs: entry.lastSeenMs, secondaryMs: entry.lastSeenMs };
    }
    let hasRecentWrite = false;
    for (const lw of Object.values(entry.lastWriteBuckets)) {
      if (entry.declaredMs === null || lw.atMs >= entry.declaredMs) {
        hasRecentWrite = true;
        break;
      }
    }
    const isWorking = entry.declaredMode === "working" || hasRecentWrite;
    if (!isWorking) {
      const actionMs = this.entryLastActionMs(entry);
      return {
        tier: 1,
        primaryMs: actionMs ?? entry.lastSeenMs,
        secondaryMs: entry.lastSeenMs,
      };
    }
    return { tier: 2, primaryMs: entry.lastSeenMs, secondaryMs: entry.lastSeenMs };
  }

  private enforceCapacity(
    incomingKey: string,
    incomingNamespace: string,
    nowMs: number,
    isCookie = false,
    incomingTrailItems?: number,
  ): void {
    this.prune(nowMs);

    // Per-principal-namespace stored-trail-items budget (explicit capacity-eviction
    // declassification boundary: evicts oldest whole session in incomingNamespace,
    // NEVER evicting cross-bucket inside a surviving session).
    const existingItemCount = this.entries.has(incomingKey)
      ? countTrailItemsInBuckets(this.entries.get(incomingKey)!.trailBuckets)
      : 0;
    const projectedIncomingCount = incomingTrailItems ?? existingItemCount;
    while (true) {
      let nsTrailTotal = projectedIncomingCount;
      let victimKey: string | null = null;
      let victimRank: { tier: 0 | 1 | 2; primaryMs: number; secondaryMs: number } | null =
        null;
      for (const [k, entry] of this.entries.entries()) {
        if (entry.principalNamespace !== incomingNamespace) continue;
        if (k === incomingKey) continue;
        nsTrailTotal += countTrailItemsInBuckets(entry.trailBuckets);
        const rank = this.evictionRank(entry);
        if (
          victimRank === null ||
          rank.tier < victimRank.tier ||
          (rank.tier === victimRank.tier &&
            (rank.primaryMs < victimRank.primaryMs ||
              (rank.primaryMs === victimRank.primaryMs &&
                rank.secondaryMs < victimRank.secondaryMs)))
        ) {
          victimRank = rank;
          victimKey = k;
        }
      }
      if (nsTrailTotal <= MAX_TRAIL_ITEMS_PER_NAMESPACE || !victimKey) {
        break;
      }
      this.entries.delete(victimKey);
    }

    if (this.entries.has(incomingKey)) return;

    if (isCookie) {
      while (true) {
        let cookieCount = 0;
        let oldestKey: string | null = null;
        let oldestSeenMs = Infinity;
        for (const [k, entry] of this.entries.entries()) {
          if (
            entry.principalNamespace === incomingNamespace &&
            entry.authKind === "cookie"
          ) {
            cookieCount += 1;
            if (k !== incomingKey && entry.lastSeenMs < oldestSeenMs) {
              oldestSeenMs = entry.lastSeenMs;
              oldestKey = k;
            }
          }
        }
        if (cookieCount < MAX_COOKIE_SESSIONS_PER_PRINCIPAL || !oldestKey) {
          break;
        }
        this.entries.delete(oldestKey);
      }
    }

    while (this.entries.size >= this.maxTotalSessions) {
      // Cross-principal noisy-neighbor fair eviction: restrict the candidate pool
      // strictly to the principal namespace(s) holding the highest projected session
      // count so one spamming token can never flush other principals' sessions.
      const nsCounts = new Map<string, number>();
      for (const entry of this.entries.values()) {
        nsCounts.set(
          entry.principalNamespace,
          (nsCounts.get(entry.principalNamespace) ?? 0) + 1,
        );
      }
      let maxEffectiveCount = 0;
      for (const [ns, count] of nsCounts.entries()) {
        const eff = count + (ns === incomingNamespace ? 1 : 0);
        if (eff > maxEffectiveCount) {
          maxEffectiveCount = eff;
        }
      }

      let victimKey: string | null = null;
      let victimRank: { tier: 0 | 1 | 2; primaryMs: number; secondaryMs: number } | null =
        null;
      for (const [k, entry] of this.entries.entries()) {
        const eff =
          (nsCounts.get(entry.principalNamespace) ?? 0) +
          (entry.principalNamespace === incomingNamespace ? 1 : 0);
        if (eff < maxEffectiveCount) continue;
        const rank = this.evictionRank(entry);
        if (
          victimRank === null ||
          rank.tier < victimRank.tier ||
          (rank.tier === victimRank.tier &&
            (rank.primaryMs < victimRank.primaryMs ||
              (rank.primaryMs === victimRank.primaryMs &&
                rank.secondaryMs < victimRank.secondaryMs)))
        ) {
          victimRank = rank;
          victimKey = k;
        }
      }
      if (!victimKey) break;
      this.entries.delete(victimKey);
    }
  }

  /**
   * Pure viewer-scoped projection satisfying Non-Interference:
   * - NEVER reads global `stored.lastSeenMs` (strictly a RAM GC / eviction watermark).
   * - Projects exclusively from per-equivalence-class buckets (`trailBuckets`, `lastWriteBuckets`,
   *   `cursor.seenMs`, and home-anchored Bearer `intentSeenMs` / `declaredMs` / `turnPhase`).
   * - Enforces intersection audience `Readers(R) ∩ Legal(S)`, live human stealth
   *   (`pulseVisibility: "private"`), viewer-scoped `turn_ended` resume & TTL, and provenanced keys.
   */
  private projectForViewer(
    stored: StoredPulse,
    sanitizedMap: Map<string, Realm>,
    ledgerSet: ReadonlySet<string>,
    driveSet: ReadonlySet<string>,
    seabedSet: ReadonlySet<string>,
    realmById: Map<string, Realm>,
    viewerPrincipal: Principal,
    isActorPrivate: (actorId: string) => boolean,
    distChecker: {
      canSeeDistRef: (distId: string, expectedRealmId?: string) => boolean;
      isDeletedObjectCardRef: (
        distId: string,
        expectedRealmId: string,
      ) => boolean;
    },
    nowMs: number,
  ): PulseEntry | null {
    const { canSeeDistRef, isDeletedObjectCardRef } = distChecker;
    const textContainsHiddenDistId = (
      text: string | null | undefined,
    ): boolean => {
      if (!text || !/dist_/i.test(text)) return false;
      PULSE_DIST_ID_TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PULSE_DIST_ID_TOKEN_RE.exec(text)) !== null) {
        if (!canSeeDistRef(match[0]!)) {
          return true;
        }
      }
      return false;
    };

    const detailContainsHiddenDistId = (
      detail: PulseActionDetail | undefined,
    ): boolean => {
      if (!detail || typeof detail !== "object") return false;
      for (const value of Object.values(detail as Record<string, unknown>)) {
        if (typeof value === "string" && textContainsHiddenDistId(value)) {
          return true;
        }
      }
      return false;
    };

    const filterVisibleKeys = (
      storedKeys: ReadonlyArray<StoredPulseKey>,
    ): string[] => {
      const out: string[] = [];
      for (const k of storedKeys) {
        if (k.ownerRealmId !== null && !ledgerSet.has(k.ownerRealmId)) {
          continue;
        }
        if (textContainsHiddenDistId(k.key)) {
          continue;
        }
        out.push(k.key);
      }
      return out;
    };

    const legal = ledgerSet.has(stored.boundRealmId);
    const passesStealth =
      viewerPrincipal.actor.id.toLowerCase() === stored.actorId.toLowerCase() ||
      getAncestorIds(realmById, stored.boundRealmId).includes(
        viewerPrincipal.boundRealmId,
      );
    const stealth =
      stored.actorKind === "human" &&
      isActorPrivate(stored.actorId) &&
      !passesStealth;
    const behaviorVisible = legal && !stealth;

    const realmOk = (id: string, cls: PulseAssetClass): boolean =>
      cls === "drive"
        ? !this.driveFrozen && driveSet.has(id)
        : cls === "seabed"
          ? ledgerSet.has(id) && seabedSet.has(id)
          : ledgerSet.has(id);

    const isDistTargetRefVisible = (
      ref: string | undefined,
      expectedRealmId: string,
    ): boolean => {
      if (!ref) return true;
      if (/^dist_/i.test(ref)) {
        return canSeeDistRef(ref, expectedRealmId);
      }
      return !textContainsHiddenDistId(ref);
    };

    const itemHasHiddenDistRef = (item: StoredTrailItem): boolean => {
      if (
        detailContainsHiddenDistId(item.detail) ||
        textContainsHiddenDistId(item.summary) ||
        item.keys.some((k) => textContainsHiddenDistId(k.key))
      ) {
        return true;
      }
      if (!isDistTargetRefVisible(item.targetRef, item.realmId)) {
        // Historical read of a card_object whose object was later deleted in a visible realm
        // strips targetRef cleanly while preserving the non-dist_ summary/detail for viewers.
        if (
          item.targetRef &&
          /^dist_/i.test(item.targetRef) &&
          isDeletedObjectCardRef(item.targetRef, item.realmId)
        ) {
          return false;
        }
        return true;
      }
      return false;
    };

    const isTrailItemReadable = (item: StoredTrailItem): boolean =>
      realmOk(item.realmId, item.assetClass) &&
      (isWriteActionKind(item.kind) || behaviorVisible) &&
      !itemHasHiddenDistRef(item);

    const homeRealm = ledgerSet.has(stored.homeRealmId)
      ? (sanitizedMap.get(stored.homeRealmId) ?? null)
      : null;
    const homeReadable = homeRealm !== null;
    const homeCounts =
      stored.authKind !== "cookie" &&
      homeReadable &&
      (!stealth || stored.declaredMs !== null);
    const turnStateVisible = homeCounts && stored.authKind !== "cookie";

    // Determine viewer's effective turn_ended status & TTL strictly from viewer-visible candidates
    const maxTtl =
      turnStateVisible &&
      stored.turnPhase === "turn_ended" &&
      stored.turnEndedMs !== null
        ? TURN_ENDED_EVICT_MS
        : STALE_EVICT_MS;

    const rawCursorVisible =
      stored.cursor !== null &&
      behaviorVisible &&
      realmOk(stored.cursor.realmId, stored.cursor.assetClass) &&
      sanitizedMap.has(stored.cursor.realmId) &&
      nowMs - stored.cursor.seenMs <= maxTtl;

    let newestRawTrailMs: number | null = null;
    for (const list of Object.values(stored.trailBuckets)) {
      for (const item of list) {
        if (nowMs - item.atMs > maxTtl) continue;
        if (!isTrailItemReadable(item)) continue;
        if (!sanitizedMap.has(item.realmId)) continue;
        if (newestRawTrailMs === null || item.atMs > newestRawTrailMs) {
          newestRawTrailMs = item.atMs;
        }
      }
    }

    let newestRawLastWriteMs: number | null = null;
    for (const lw of Object.values(stored.lastWriteBuckets)) {
      if (nowMs - lw.atMs > maxTtl) continue;
      if (!isTrailItemReadable(lw)) continue;
      if (!sanitizedMap.has(lw.realmId)) continue;
      if (newestRawLastWriteMs === null || lw.atMs > newestRawLastWriteMs) {
        newestRawLastWriteMs = lw.atMs;
      }
    }

    let effectiveTurnPhase: TurnPhase = "none";
    let effectiveTurnEndedMs: number | null = null;
    let viewerTtlMs = STALE_EVICT_MS;

    if (turnStateVisible) {
      if (stored.turnPhase === "turn_ended" && stored.turnEndedMs !== null) {
        const turnEndedMs = stored.turnEndedMs;
        const resumedForViewer =
          (rawCursorVisible && stored.cursor!.seenMs > turnEndedMs) ||
          (stored.intentSeenMs !== null && stored.intentSeenMs > turnEndedMs) ||
          (stored.declaredMs !== null && stored.declaredMs > turnEndedMs) ||
          (newestRawTrailMs !== null && newestRawTrailMs > turnEndedMs) ||
          (newestRawLastWriteMs !== null && newestRawLastWriteMs > turnEndedMs);
        if (resumedForViewer) {
          effectiveTurnPhase = "in_turn";
          effectiveTurnEndedMs = null;
          viewerTtlMs = STALE_EVICT_MS;
        } else {
          effectiveTurnPhase = "turn_ended";
          effectiveTurnEndedMs = turnEndedMs;
          viewerTtlMs = TURN_ENDED_EVICT_MS;
        }
      } else {
        effectiveTurnPhase = stored.turnPhase;
        effectiveTurnEndedMs = null;
        viewerTtlMs = STALE_EVICT_MS;
      }
    }

    let rawHomeIntentLastMs: number | null = null;
    if (homeCounts) {
      for (const ts of [
        turnStateVisible ? stored.intentSeenMs : null,
        stored.declaredMs,
        effectiveTurnPhase === "turn_ended" ? effectiveTurnEndedMs : null,
      ]) {
        if (
          ts !== null &&
          (rawHomeIntentLastMs === null || ts > rawHomeIntentLastMs)
        ) {
          rawHomeIntentLastMs = ts;
        }
      }
    }
    const homeIntentLive =
      homeCounts &&
      rawHomeIntentLastMs !== null &&
      nowMs - rawHomeIntentLastMs <= viewerTtlMs;

    if (!homeIntentLive) {
      effectiveTurnPhase = "none";
      effectiveTurnEndedMs = null;
    }

    // Filter cursor strictly by viewer visibility & viewerTtlMs
    const visibleCursor: PulseCursor | null = (() => {
      if (!stored.cursor) return null;
      if (
        !behaviorVisible ||
        !realmOk(stored.cursor.realmId, stored.cursor.assetClass)
      ) {
        return null;
      }
      if (nowMs - stored.cursor.seenMs > viewerTtlMs) {
        return null;
      }
      const cRealm = sanitizedMap.get(stored.cursor.realmId);
      if (!cRealm) return null;
      const safeCursorTargetRef =
        stored.cursor.targetRef &&
        !(this.driveFrozen && /^file:/i.test(stored.cursor.targetRef)) &&
        !(
          /^sea_/i.test(stored.cursor.targetRef) &&
          !realmOk(stored.cursor.realmId, "seabed")
        ) &&
        isDistTargetRefVisible(stored.cursor.targetRef, stored.cursor.realmId)
          ? stored.cursor.targetRef
          : undefined;
      return {
        realmId: stored.cursor.realmId,
        realmPath: cRealm.path,
        at: new Date(stored.cursor.atMs).toISOString(),
        ...(safeCursorTargetRef ? { targetRef: safeCursorTargetRef } : {}),
      };
    })();

    // Flatten readable non-expired trailBuckets, sort desc, and slice to MAX_TRAIL_ITEMS
    const trailCandidates: Array<{
      bucketKey: string;
      idx: number;
      item: StoredTrailItem;
      realmPath: string;
    }> = [];
    for (const [bKey, list] of Object.entries(stored.trailBuckets)) {
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i]!;
        if (nowMs - item.atMs > viewerTtlMs) continue;
        if (!isTrailItemReadable(item)) continue;
        const itemRealm = sanitizedMap.get(item.realmId);
        if (!itemRealm) continue;
        trailCandidates.push({
          bucketKey: bKey,
          idx: i,
          item,
          realmPath: itemRealm.path,
        });
      }
    }
    trailCandidates.sort((a, b) => {
      if (a.item.atMs !== b.item.atMs) return b.item.atMs - a.item.atMs;
      if (a.bucketKey !== b.bucketKey) {
        return a.bucketKey.localeCompare(b.bucketKey);
      }
      return a.idx - b.idx;
    });

    const visibleTrail: PulseTrailItem[] = [];
    let newestTrailMs: number | null = null;
    let newestWriteScopeTrail: {
      realmId: string;
      realmPath: string;
      atMs: number;
    } | null = null;
    for (const cand of trailCandidates.slice(0, MAX_TRAIL_ITEMS)) {
      const { item, realmPath } = cand;
      if (newestTrailMs === null) {
        newestTrailMs = item.atMs;
      }
      if (newestWriteScopeTrail === null && item.inWriteScope) {
        newestWriteScopeTrail = {
          realmId: item.realmId,
          realmPath,
          atMs: item.atMs,
        };
      }
      const safeTrailTargetRef =
        item.targetRef && isDistTargetRefVisible(item.targetRef, item.realmId)
          ? item.targetRef
          : undefined;
      visibleTrail.push({
        realmId: item.realmId,
        realmPath,
        at: new Date(item.atMs).toISOString(),
        kind: item.kind,
        summary: item.summary,
        ...(item.detail ? { detail: item.detail } : {}),
        keys: filterVisibleKeys(item.keys),
        ...(safeTrailTargetRef ? { targetRef: safeTrailTargetRef } : {}),
      });
    }

    // Pick newest readable non-expired lastWrite across lastWriteBuckets
    let visibleLastWrite: PulseTrailItem | null = null;
    let visibleLastWriteMs: number | null = null;
    let visibleLastWriteBucketKey = "";
    for (const [bKey, lw] of Object.entries(stored.lastWriteBuckets)) {
      if (nowMs - lw.atMs > viewerTtlMs) continue;
      if (!isTrailItemReadable(lw)) continue;
      const lwRealm = sanitizedMap.get(lw.realmId);
      if (!lwRealm) continue;
      if (
        visibleLastWriteMs === null ||
        lw.atMs > visibleLastWriteMs ||
        (lw.atMs === visibleLastWriteMs &&
          bKey.localeCompare(visibleLastWriteBucketKey) < 0)
      ) {
        visibleLastWriteMs = lw.atMs;
        visibleLastWriteBucketKey = bKey;
        const safeLwTargetRef =
          lw.targetRef && isDistTargetRefVisible(lw.targetRef, lw.realmId)
            ? lw.targetRef
            : undefined;
        visibleLastWrite = {
          realmId: lw.realmId,
          realmPath: lwRealm.path,
          at: new Date(lw.atMs).toISOString(),
          kind: lw.kind,
          summary: lw.summary,
          ...(lw.detail ? { detail: lw.detail } : {}),
          keys: filterVisibleKeys(lw.keys),
          ...(safeLwTargetRef ? { targetRef: safeLwTargetRef } : {}),
        };
      }
    }

    const visibleIntentSeenMs =
      homeIntentLive && turnStateVisible ? stored.intentSeenMs : null;
    const visibleDeclaredMs = homeIntentLive ? stored.declaredMs : null;
    const visibleTurnEndedMs =
      homeIntentLive && effectiveTurnPhase === "turn_ended"
        ? effectiveTurnEndedMs
        : null;

    let effectiveLastSeenMs: number | null = null;
    for (const ts of [
      visibleCursor ? stored.cursor!.seenMs : null,
      visibleIntentSeenMs,
      visibleDeclaredMs,
      visibleTurnEndedMs,
      newestTrailMs,
      visibleLastWriteMs,
    ]) {
      if (
        ts !== null &&
        (effectiveLastSeenMs === null || ts > effectiveLastSeenMs)
      ) {
        effectiveLastSeenMs = ts;
      }
    }

    if (effectiveLastSeenMs === null) {
      return null;
    }
    if (
      !homeIntentLive &&
      !visibleCursor &&
      visibleTrail.length === 0 &&
      !visibleLastWrite
    ) {
      return null;
    }

    const ageMs = Math.max(0, nowMs - effectiveLastSeenMs);
    if (ageMs > viewerTtlMs) {
      return null;
    }

    const visibleFocus = homeIntentLive
      ? stored.focus.filter((f) => !textContainsHiddenDistId(f))
      : [];
    const visibleNote =
      homeIntentLive && !textContainsHiddenDistId(stored.note)
        ? stored.note
        : null;
    const visibleDeclaredKeys = homeIntentLive
      ? filterVisibleKeys(stored.declaredKeys)
      : [];

    // Aggregate keys strictly from viewer-visible provenanced sources (cursor never contributes keys)
    const keySet = new Set<string>();
    const appendKeys = (list: ReadonlyArray<string>) => {
      for (const k of list) {
        if (keySet.size >= MAX_TARGET_KEYS) return;
        keySet.add(k);
      }
    };
    appendKeys(visibleDeclaredKeys);
    if (visibleLastWrite) {
      appendKeys(visibleLastWrite.keys);
    }
    for (const item of visibleTrail) {
      appendKeys(item.keys);
    }
    const visibleKeys = Array.from(keySet);

    const activity =
      visibleTrail[0]?.summary ?? visibleLastWrite?.summary ?? null;
    let lastActionMs: number | null = null;
    for (const ts of [newestTrailMs, visibleLastWriteMs, visibleDeclaredMs]) {
      if (ts !== null && (lastActionMs === null || ts > lastActionMs)) {
        lastActionMs = ts;
      }
    }
    const lastActionAt =
      lastActionMs !== null ? new Date(lastActionMs).toISOString() : null;

    let displayRealmId: string;
    let displayRealmPath: string;
    if (stored.authKind === "cookie" && visibleCursor) {
      displayRealmId = visibleCursor.realmId;
      displayRealmPath = visibleCursor.realmPath;
    } else if (stored.authKind === "cookie") {
      if (visibleTrail.length > 0) {
        displayRealmId = visibleTrail[0]!.realmId;
        displayRealmPath = visibleTrail[0]!.realmPath;
      } else {
        displayRealmId = visibleLastWrite!.realmId;
        displayRealmPath = visibleLastWrite!.realmPath;
      }
    } else if (homeCounts) {
      if (
        newestWriteScopeTrail !== null &&
        (visibleDeclaredMs === null ||
          newestWriteScopeTrail.atMs >= visibleDeclaredMs)
      ) {
        displayRealmId = newestWriteScopeTrail.realmId;
        displayRealmPath = newestWriteScopeTrail.realmPath;
      } else if (visibleDeclaredMs !== null) {
        displayRealmId = stored.homeRealmId;
        displayRealmPath = homeRealm!.path;
      } else if (visibleLastWrite) {
        displayRealmId = visibleLastWrite.realmId;
        displayRealmPath = visibleLastWrite.realmPath;
      } else if (visibleCursor && stored.cursor?.inWriteScope) {
        displayRealmId = visibleCursor.realmId;
        displayRealmPath = visibleCursor.realmPath;
      } else {
        displayRealmId = stored.homeRealmId;
        displayRealmPath = homeRealm!.path;
      }
    } else if (newestWriteScopeTrail !== null) {
      displayRealmId = newestWriteScopeTrail.realmId;
      displayRealmPath = newestWriteScopeTrail.realmPath;
    } else if (visibleLastWrite) {
      displayRealmId = visibleLastWrite.realmId;
      displayRealmPath = visibleLastWrite.realmPath;
    } else if (visibleTrail.length > 0) {
      displayRealmId = visibleTrail[0]!.realmId;
      displayRealmPath = visibleTrail[0]!.realmPath;
    } else {
      displayRealmId = visibleCursor!.realmId;
      displayRealmPath = visibleCursor!.realmPath;
    }

    const hasRecentVisibleWrite =
      visibleLastWriteMs !== null &&
      (visibleDeclaredMs === null || visibleLastWriteMs >= visibleDeclaredMs);
    const mode: PulseMode =
      (homeIntentLive && stored.declaredMode === "working") ||
      hasRecentVisibleWrite
        ? "working"
        : "observing";

    const projectedHeartbeat =
      stored.authKind === "cookie"
        ? visibleCursor !== null && stored.heartbeat
        : homeIntentLive && turnStateVisible && stored.heartbeat;

    const online =
      stored.authKind === "cookie"
        ? visibleCursor !== null &&
          stored.heartbeat &&
          nowMs - stored.cursor!.seenMs <= ONLINE_WINDOW_MS
        : homeIntentLive &&
          turnStateVisible &&
          stored.heartbeat &&
          effectiveTurnPhase !== "turn_ended" &&
          ((visibleIntentSeenMs !== null &&
            nowMs - visibleIntentSeenMs <= ONLINE_WINDOW_MS) ||
            (visibleCursor !== null &&
              nowMs - stored.cursor!.seenMs <= ONLINE_WINDOW_MS));

    const { parentSessionId, rootSessionId } = this.resolveTreeLinks(stored);
    const state = this.computeSessionState(
      effectiveTurnPhase,
      projectedHeartbeat,
      mode,
      ageMs,
    );
    const active =
      state === "working" ||
      state === "active" ||
      state === "silent" ||
      (state === "turn_ended" && ageMs <= TURN_ENDED_EVICT_MS);

    return {
      sessionId: stored.externalSessionId,
      sessionTag:
        stored.authKind === "cookie"
          ? null
          : sanitizeExposedSessionTag(stored.sessionTag),
      parentSessionId,
      rootSessionId,
      orgId: stored.orgId,
      realmId: displayRealmId,
      realmPath: displayRealmPath,
      actorId: stored.actorId,
      actorDisplayName: stored.actorDisplayName,
      actorKind: stored.actorKind,
      clientHint: stored.clientHint,
      focus: visibleFocus,
      keys: visibleKeys,
      note: visibleNote,
      activity,
      lastActionAt,
      trail: visibleTrail,
      lastWrite: visibleLastWrite,
      cursor: visibleCursor,
      mode,
      state,
      source:
        stored.authKind === "cookie"
          ? visibleCursor !== null
            ? stored.source
            : "observed"
          : homeIntentLive
            ? stored.source
            : "observed",
      turnEndedAt:
        visibleTurnEndedMs !== null
          ? new Date(visibleTurnEndedMs).toISOString()
          : null,
      lastSeenAt: new Date(effectiveLastSeenMs).toISOString(),
      ageSeconds: Math.floor(ageMs / 1000),
      heartbeat: projectedHeartbeat,
      online,
      active,
    };
  }

  private buildInFlightIndex(pulses: ReadonlyArray<PulseEntry>): {
    inFlight: InFlightWorkGroup[];
    unkeyedCount: number;
  } {
    const byKey = new Map<string, PulseEntry[]>();
    let unkeyedCount = 0;

    for (const p of pulses) {
      if (!p.keys || p.keys.length === 0) {
        unkeyedCount += 1;
        continue;
      }
      for (const key of p.keys) {
        let arr = byKey.get(key);
        if (!arr) {
          arr = [];
          byKey.set(key, arr);
        }
        arr.push(p);
      }
    }

    const groups: InFlightWorkGroup[] = [];
    for (const [key, participants] of byKey.entries()) {
      const { kind, label } = describeTargetKey(key);
      const realms = Array.from(new Set(participants.map((p) => p.realmPath)));
      const roots = new Set<string>();
      const workingRoots = new Set<string>();
      let latestSeenAt = "";
      for (const p of participants) {
        roots.add(p.rootSessionId);
        if (p.mode === "working" && p.state !== "quiet") {
          workingRoots.add(p.rootSessionId);
        }
        if (p.lastSeenAt > latestSeenAt) {
          latestSeenAt = p.lastSeenAt;
        }
      }
      groups.push({
        key,
        kind,
        label,
        realms,
        participants,
        rootCount: roots.size,
        workingRoots: workingRoots.size,
        hasCollision: workingRoots.size >= 2,
        latestSeenAt,
      });
    }

    groups.sort((a, b) => {
      if (a.hasCollision !== b.hasCollision) return a.hasCollision ? -1 : 1;
      if (a.workingRoots !== b.workingRoots) return b.workingRoots - a.workingRoots;
      return b.latestSeenAt.localeCompare(a.latestSeenAt);
    });

    return { inFlight: groups, unkeyedCount };
  }

  private computeOverlaps(params: {
    visible: ReadonlyArray<PulseEntry>;
    matchKeys: ReadonlyArray<string>;
    realmId?: string | null;
    excludeRootSessionId?: string | null;
    excludeSessionId?: string | null;
    modeFilter?: PulseMode;
    limit?: number;
  }): { overlaps: PulseOverlap[]; unkeyedPeers: number } {
    const keySet = new Set(params.matchKeys);
    const limit = Math.max(1, Math.min(params.limit ?? 8, 25));
    const matched: PulseOverlap[] = [];
    let unkeyedPeers = 0;

    for (const entry of params.visible) {
      if (params.excludeSessionId && entry.sessionId === params.excludeSessionId) {
        continue;
      }
      if (
        params.excludeRootSessionId &&
        entry.rootSessionId === params.excludeRootSessionId
      ) {
        continue;
      }
      if (!entry.active) continue;
      if (params.modeFilter && entry.mode !== params.modeFilter) continue;

      const sameRealm = Boolean(params.realmId && entry.realmId === params.realmId);
      if (entry.keys.length === 0) {
        if (!params.realmId || sameRealm) {
          unkeyedPeers += 1;
        }
      }

      const matchedKeys =
        keySet.size > 0 ? entry.keys.filter((k) => keySet.has(k)) : [];

      let matchKind: "key" | "realm" | null = null;
      if (matchedKeys.length > 0) {
        matchKind = "key";
      } else if (
        sameRealm &&
        (entry.mode === "working" || entry.state === "working" || entry.state === "turn_ended")
      ) {
        matchKind = "realm";
      }

      if (!matchKind) continue;
      matched.push({
        sessionId: entry.sessionId,
        sessionTag: entry.sessionTag,
        parentSessionId: entry.parentSessionId,
        rootSessionId: entry.rootSessionId,
        actorId: entry.actorId,
        actorDisplayName: entry.actorDisplayName,
        actorKind: entry.actorKind,
        clientHint: entry.clientHint,
        realmPath: entry.realmPath,
        keys: entry.keys,
        matchedKeys,
        matchKind,
        mode: entry.mode,
        state: entry.state,
        source: entry.source,
        activity: entry.activity,
        note: entry.note,
        lastActionAt: entry.lastActionAt,
        lastSeenAt: entry.lastSeenAt,
        ageSeconds: entry.ageSeconds,
        online: entry.online,
      });
    }

    matched.sort((a, b) => {
      if (a.matchKind !== b.matchKind) return a.matchKind === "key" ? -1 : 1;
      if (a.matchedKeys.length !== b.matchedKeys.length) {
        return b.matchedKeys.length - a.matchedKeys.length;
      }
      const aWorking = a.mode === "working" ? 1 : 0;
      const bWorking = b.mode === "working" ? 1 : 0;
      if (aWorking !== bWorking) return bWorking - aWorking;
      const aRank = a.lastActionAt ?? a.lastSeenAt;
      const bRank = b.lastActionAt ?? b.lastSeenAt;
      const cmp = bRank.localeCompare(aRank);
      if (cmp !== 0) return cmp;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });

    return { overlaps: matched.slice(0, limit), unkeyedPeers };
  }

  /**
   * Explicit handshake / heartbeat (`POST /v1/pulse`).
   * Writes caller session first, then immediately computes visible `overlaps` + `unkeyedPeers`
   * in the same single-threaded handler (guaranteeing linearizable overlap detection with zero locks).
   */
  /**
   * Cookie-only cursor declaration (`POST /v1/pulse` when `principal.authKind === "cookie"`).
   * Enforces strict zero-intent-layer isolation for browser sessions:
   * - Validates `realmRef` strictly against caller's READ scope (never requires write access).
   * - Validates optional `cursorRef` (or legacy v0.8.16 `focus[0]`) against `targetRealm.id`,
   *   silently downgrading cross-realm / confidential / secret / redacted / invalid refs to realm-only.
   * - Silently strips `note`, `keys`, remaining `focus`, `mode`, `source`, `parentSessionId`, `event`.
   * - Enforces `MAX_COOKIE_SESSIONS_PER_PRINCIPAL = 16` per principal namespace.
   * - Returns `sessionTag: null`, `overlaps: []`, `unkeyedPeers: 0` (zero cross-branch oracle).
   */
  private declareCursorOnly(params: {
    db: DbPort;
    principal: Principal;
    sessionId?: unknown;
    realmRef?: unknown;
    cursorRef?: unknown;
    cursorSeq?: unknown;
    focus?: unknown;
    clientHint?: unknown;
    nowMs?: number;
  }): PulseDeclareResult {
    const nowMs = params.nowMs ?? Date.now();
    this.prune(nowMs);

    const normalizedTag =
      typeof params.sessionId === "string"
        ? normalizeSessionTagStrict(params.sessionId)
        : "default";
    const org = params.db.getOrg(params.principal.orgId);
    if (!org) {
      throw new MindError(
        "NOT_FOUND",
        `Organization not found: ${params.principal.orgId}`,
      );
    }
    const realms = params.db.listRealms();
    const mounts = params.db.listMounts();
    const realmById = new Map(realms.map((r) => [r.id, r]));
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.principal.boundRealmId,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });
    const ledgerSet = new Set(scope.readableLedgerIds);
    const driveSet = new Set(scope.readableDriveIds);
    const seabedSet = new Set(scope.readableSeabedIds);

    const trimmedRealmRef =
      typeof params.realmRef === "string" ? params.realmRef.trim() : "";
    const targetRealm = trimmedRealmRef
      ? resolveVisibleRealm({
          realms,
          orgId: org.id,
          ref: trimmedRealmRef,
          scope,
        })
      : realms.find((r) => r.id === params.principal.boundRealmId);
    if (!targetRealm || !ledgerSet.has(targetRealm.id)) {
      throw new MindError("NOT_FOUND", "Realm not found");
    }

    const rawCursorRef =
      typeof params.cursorRef === "string"
        ? params.cursorRef
        : params.cursorRef === undefined &&
            Array.isArray(params.focus) &&
            typeof params.focus[0] === "string"
          ? params.focus[0]
          : null;
    const validatedCursor = resolveCookieCursorRefForRealm({
      db: params.db,
      orgId: org.id,
      realms,
      mounts,
      actor: params.principal.actor,
      viewerRealmId: params.principal.boundRealmId,
      scope,
      targetRealmId: targetRealm.id,
      rawRef: rawCursorRef,
      driveFrozen: this.driveFrozen,
    });

    const validSeq =
      typeof params.cursorSeq === "number" &&
      Number.isSafeInteger(params.cursorSeq) &&
      params.cursorSeq > 0
        ? params.cursorSeq
        : null;

    const { principalNamespace, compositeKey, externalSessionId } = this.buildKey(
      params.principal,
      normalizedTag,
    );
    const existing = this.entries.get(compositeKey);
    const sanitizedMap = sanitizeRealmsForScope(realms, scope);
    const canSeeDistRef = createPulseDistillationRefChecker({
      db: params.db,
      realms,
      mounts,
      actor: params.principal.actor,
      viewerRealmId: params.principal.boundRealmId,
      scope,
    });

    // Monotonic cursorSeq gate: reject out-of-order delayed POSTs strictly BEFORE
    // enforceCapacity or any mutation, returning the current projected session untouched (200).
    if (validSeq !== null && existing && validSeq < existing.lastCursorSeq) {
      const currentEntry = this.projectForViewer(
        existing,
        sanitizedMap,
        ledgerSet,
        driveSet,
        seabedSet,
        realmById,
        params.principal,
        () => false,
        canSeeDistRef,
        nowMs,
      );
      if (currentEntry) {
        return {
          ...currentEntry,
          sessionTag: null,
          overlaps: [],
          unkeyedPeers: 0,
        };
      }
    }

    const nextCursorTargetRef = validatedCursor?.targetRef;
    const nextCursorAssetClass: PulseAssetClass =
      validatedCursor?.assetClass ?? "ledger";
    const existingCursorLive =
      existing?.cursor !== null &&
      existing?.cursor !== undefined &&
      nowMs - existing.cursor.seenMs <= STALE_EVICT_MS;
    const sameCursor =
      existingCursorLive &&
      existing!.cursor!.realmId === targetRealm.id &&
      existing!.cursor!.assetClass === nextCursorAssetClass &&
      (existing!.cursor!.targetRef ?? "") === (nextCursorTargetRef ?? "");
    const nextCursor: StoredPulseCursor = {
      realmId: targetRealm.id,
      assetClass: nextCursorAssetClass,
      atMs: sameCursor ? existing!.cursor!.atMs : nowMs,
      seenMs: nowMs,
      ...(nextCursorTargetRef ? { targetRef: nextCursorTargetRef } : {}),
      inWriteScope: false,
    };

    const nextTrailBuckets = existing
      ? cloneTrailBuckets(existing.trailBuckets)
      : (Object.create(null) as Record<string, StoredTrailItem[]>);
    const nextLastWriteBuckets = existing
      ? cloneWriteBuckets(existing.lastWriteBuckets)
      : (Object.create(null) as Record<string, StoredTrailItem>);

    this.enforceCapacity(
      compositeKey,
      principalNamespace,
      nowMs,
      true,
      countTrailItemsInBuckets(nextTrailBuckets),
    );

    // Cookie browser sessions are always pinned to clientHint = "browser"
    const clientHint = "browser";
    // If the cursor explicitly moved to a verified public target, bind activeReadTarget to it
    // (clearing any prior confidential/public reader target). If realm-only (e.g., modal search
    // or confidential cursor downgrade), keep the server-tracked foreground activeReadTarget.
    const nextActiveReadTarget = nextCursorTargetRef
      ? {
          realmId: targetRealm.id,
          assetClass: nextCursorAssetClass,
          targetRef: nextCursorTargetRef,
        }
      : (existing?.activeReadTarget ?? null);
    const nextActiveSearchTarget = nextCursorTargetRef
      ? null
      : (existing?.activeSearchTarget ?? null);

    const stored: StoredPulse = {
      compositeKey,
      principalNamespace,
      sessionTag: normalizedTag,
      parentSessionTag: null,
      externalSessionId,
      orgId: org.id,
      boundRealmId: params.principal.boundRealmId,
      authKind: "cookie",
      homeRealmId: params.principal.boundRealmId,
      cursor: nextCursor,
      lastCursorSeq:
        validSeq !== null
          ? Math.max(existing?.lastCursorSeq ?? 0, validSeq)
          : (existing?.lastCursorSeq ?? 0),
      actorId: params.principal.actor.id,
      actorDisplayName: sanitizeActorDisplayName(
        params.principal.actor.displayName ?? null,
      ),
      actorKind: params.principal.actor.kind,
      clientHint,
      focus: [],
      declaredKeys: [],
      note: null,
      declaredMs: null,
      intentSeenMs: null,
      declaredMode: "observing",
      trailBuckets: nextTrailBuckets,
      lastWriteBuckets: nextLastWriteBuckets,
      activeReadTarget: nextActiveReadTarget,
      activeSearchTarget: nextActiveSearchTarget,
      source: "declared",
      turnPhase: "none",
      turnEndedMs: null,
      heartbeat: true,
      lastSeenMs: nowMs,
    };
    this.entries.set(compositeKey, stored);

    const selfEntry = this.projectForViewer(
      stored,
      sanitizedMap,
      ledgerSet,
      driveSet,
      seabedSet,
      realmById,
      params.principal,
      () => false,
      canSeeDistRef,
      nowMs,
    );
    if (!selfEntry) {
      throw new MindError("NOT_FOUND", "Bound realm not found");
    }

    return {
      ...selfEntry,
      sessionTag: null,
      overlaps: [],
      unkeyedPeers: 0,
    };
  }

  /**
   * Explicit handshake / heartbeat (`POST /v1/pulse`).
   * Cookie sessions branch strictly into `declareCursorOnly` (cursor-only, zero intent layer).
   * Bearer sessions write caller session first, then immediately compute visible `overlaps` +
   * `unkeyedPeers` in the same single-threaded handler (linearizable overlap detection with zero locks).
   */
  declare(params: {
    db: DbPort;
    principal: Principal;
    sessionId?: string;
    parentSessionId?: string | null;
    realmRef?: string;
    cursorRef?: string | null;
    cursorSeq?: unknown;
    focus?: string[];
    keys?: string[];
    note?: string | null;
    clientHint?: string | null;
    mode?: PulseMode | string;
    source?: PulseSource | string;
    event?: PulseEventKind | string;
    nowMs?: number;
  }): PulseDeclareResult {
    if (params.principal.noPulse === true) {
      throw new MindError(
        "ACCESS_DENIED",
        "Tokens minted with --no-pulse cannot declare MindPulse presence.",
      );
    }
    if (params.principal.authKind === "cookie") {
      return this.declareCursorOnly(params);
    }
    const nowMs = params.nowMs ?? Date.now();
    this.prune(nowMs);

    const normalizedTag = normalizeSessionTagStrict(params.sessionId);
    const parentSessionTag = normalizeOptionalParentTag(params.parentSessionId);
    const reqMode = normalizePulseMode(params.mode);
    const reqSource = normalizePulseSource(params.source);
    const reqEvent = normalizePulseEvent(params.event);

    const focusRaw = params.focus ?? [];
    if (!Array.isArray(focusRaw) || focusRaw.length > MAX_FOCUS_REFS) {
      throw new MindError(
        "INVALID_INPUT",
        `Pulse focus accepts at most ${MAX_FOCUS_REFS} references`,
      );
    }
    const focus: string[] = [];
    for (const rawItem of focusRaw) {
      const item = String(rawItem ?? "").trim();
      if (!item) continue;
      if (item.length > MAX_FOCUS_ITEM_CHARS) {
        throw new MindError(
          "INVALID_INPUT",
          `Each pulse focus item must be <= ${MAX_FOCUS_ITEM_CHARS} characters (got ${item.length})`,
        );
      }
      const sanitized = sanitizeFocusItem(item);
      if (!sanitized) continue;
      focus.push(sanitized);
    }

    const keysRaw = params.keys ?? [];
    if (!Array.isArray(keysRaw) || keysRaw.length > MAX_TARGET_KEYS * 2) {
      throw new MindError(
        "INVALID_INPUT",
        `Pulse keys accepts at most ${MAX_TARGET_KEYS * 2} candidate items`,
      );
    }

    const noteRaw =
      params.note !== undefined && params.note !== null
        ? String(params.note).trim()
        : null;
    if (noteRaw && noteRaw.length > MAX_NOTE_CHARS) {
      throw new MindError(
        "INVALID_INPUT",
        `Pulse note must be <= ${MAX_NOTE_CHARS} characters (got ${noteRaw.length})`,
      );
    }
    const sanitizedNote = noteRaw ? sanitizePulseNoteText(noteRaw) : null;

    const org = params.db.getOrg(params.principal.orgId);
    if (!org) {
      throw new MindError(
        "NOT_FOUND",
        `Organization not found: ${params.principal.orgId}`,
      );
    }
    const realms = params.db.listRealms();
    const mounts = params.db.listMounts();
    const realmById = new Map(realms.map((r) => [r.id, r]));
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.principal.boundRealmId,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });

    if (
      params.realmRef !== undefined &&
      params.realmRef !== null &&
      typeof params.realmRef !== "string"
    ) {
      throw new MindError("INVALID_INPUT", "Pulse realmRef must be a string");
    }
    const trimmedBearerRealmRef =
      typeof params.realmRef === "string" ? params.realmRef.trim() : "";
    const targetRealm = trimmedBearerRealmRef
      ? resolveVisibleRealm({
          realms,
          orgId: org.id,
          ref: trimmedBearerRealmRef,
          scope,
        })
      : realms.find((r) => r.id === params.principal.boundRealmId);
    if (!targetRealm) {
      throw new MindError("NOT_FOUND", "Bound realm not found");
    }

    // Hard security invariant: Bearer intent declaration follows WRITE permission
    const access = resolveWriteAccess({
      realms,
      mounts,
      actor: params.principal.actor,
      viewerRealmId: params.principal.boundRealmId,
      targetRealmId: targetRealm.id,
      assetKind: "ledger",
      orgPolicy: org.policy,
      writeScope: effectiveWriteScope(params.principal),
      category: "content",
    });
    if (access !== "write") {
      throw new MindError(
        "ACCESS_DENIED",
        `Cannot declare pulse in read-only realm "${targetRealm.path}" under "${org.policy}" policy.`,
      );
    }

    const { principalNamespace, compositeKey, externalSessionId } = this.buildKey(
      params.principal,
      normalizedTag,
    );
    const existing = this.entries.get(compositeKey);
    const existingHomeTtl =
      existing?.turnPhase === "turn_ended"
        ? TURN_ENDED_EVICT_MS
        : STALE_EVICT_MS;
    const existingHomeLastMs = existing
      ? Math.max(
          existing.intentSeenMs ?? -1,
          existing.declaredMs ?? -1,
          existing.turnPhase === "turn_ended"
            ? (existing.turnEndedMs ?? -1)
            : -1,
        )
      : -1;
    const existingHomeLive =
      existing !== undefined &&
      existingHomeLastMs >= 0 &&
      nowMs - existingHomeLastMs <= existingHomeTtl;
    const sameHomeRealm =
      existingHomeLive && existing!.homeRealmId === targetRealm.id;

    // Extract deterministic keys from explicit keys, focus, and sanitized note (e.g. `meru-mind@fix/eng-42`)
    const extractedFromNote = sanitizedNote
      ? extractDeterministicKeysFromText(sanitizedNote)
      : [];
    const candidateKeys = [
      ...keysRaw.map((k) => String(k ?? "")),
      ...focus,
      ...(sanitizedNote ? [sanitizedNote.split(" · ")[0] ?? ""] : []),
      ...extractedFromNote,
    ];
    const incomingKeys = normalizeProvenancedKeys(candidateKeys);
    const nextDeclaredKeys =
      reqEvent === "turn_start"
        ? incomingKeys
        : sameHomeRealm && existing
          ? mergeProvenancedKeys(existing.declaredKeys, incomingKeys)
          : incomingKeys;

    const retainedExistingFocus =
      sameHomeRealm && existing ? [...existing.focus] : [];
    const nextFocus =
      params.focus !== undefined ? focus : retainedExistingFocus;
    const nextNote =
      params.note !== undefined
        ? sanitizedNote
        : sameHomeRealm
          ? (existing?.note ?? null)
          : null;

    const hasLiveHomeWrite =
      existing !== undefined &&
      Object.values(existing.lastWriteBuckets).some(
        (lw) =>
          lw.assetClass === "ledger" &&
          lw.realmId === targetRealm.id &&
          nowMs - lw.atMs <= existingHomeTtl,
      );
    const existingWasWorking =
      sameHomeRealm &&
      (existing!.declaredMode === "working" || hasLiveHomeWrite);

    let nextDeclaredMode: PulseMode;
    if (reqEvent === "turn_start") {
      nextDeclaredMode = reqMode ?? "observing";
    } else if (reqEvent === "turn_end") {
      nextDeclaredMode =
        reqMode ??
        (existingWasWorking
          ? "working"
          : sameHomeRealm
            ? existing!.declaredMode
            : "working");
    } else if (reqMode === "working") {
      nextDeclaredMode = "working";
    } else if (existingWasWorking && reqMode !== "observing") {
      // Monotonic during an active turn: heartbeats never downgrade `working` back to `observing`
      nextDeclaredMode = "working";
    } else {
      nextDeclaredMode =
        reqMode ?? (sameHomeRealm ? existing!.declaredMode : "observing");
    }

    const existingWasExplicitWorking =
      sameHomeRealm && existing!.declaredModeExplicit === true;
    const nextDeclaredModeExplicit =
      nextDeclaredMode === "working" &&
      (reqMode === "working" ||
        (reqEvent === "turn_end" &&
          (!sameHomeRealm || existingWasExplicitWorking)) ||
        (reqEvent !== "turn_start" && existingWasExplicitWorking));

    const isLifecycleEvent = reqEvent === "turn_start" || reqEvent === "turn_end";
    const hasSubstantiveDeclaration =
      nextNote !== null ||
      nextFocus.length > 0 ||
      nextDeclaredKeys.length > 0 ||
      isLifecycleEvent ||
      nextDeclaredMode === "working";
    const priorSubstantiveHome =
      sameHomeRealm && existing!.declaredMs !== null;

    // Derive monotonic turn state anchored to homeRealmId.
    // A bare `heartbeat` without any substantive declaration (or live prior substantive
    // declaration) stays in `turnPhase: "none"` so hidden bare presence under human stealth
    // can never latch `in_turn` state into a subsequent substantive declaration.
    let nextTurnPhase: TurnPhase = existingHomeLive
      ? existing!.turnPhase
      : "none";
    let nextTurnEndedMs: number | null = existingHomeLive
      ? existing!.turnEndedMs
      : null;
    if (reqEvent === "turn_start") {
      nextTurnPhase = "in_turn";
      nextTurnEndedMs = null;
    } else if (reqEvent === "turn_end") {
      nextTurnPhase = "turn_ended";
      nextTurnEndedMs = nowMs;
    } else if (reqEvent === "heartbeat") {
      if (hasSubstantiveDeclaration || priorSubstantiveHome) {
        if (nextTurnPhase !== "in_turn") {
          nextTurnPhase = "in_turn";
        }
        nextTurnEndedMs = null;
      }
    }

    const nextSource: PulseSource =
      reqSource ??
      (reqEvent
        ? "hook"
        : existing?.source && existing.source !== "observed"
          ? existing.source
          : "declared");

    const nextTrailBuckets = existing
      ? cloneTrailBuckets(existing.trailBuckets)
      : (Object.create(null) as Record<string, StoredTrailItem[]>);
    const nextLastWriteBuckets = existing
      ? cloneWriteBuckets(existing.lastWriteBuckets)
      : (Object.create(null) as Record<string, StoredTrailItem>);

    this.enforceCapacity(
      compositeKey,
      principalNamespace,
      nowMs,
      false,
      countTrailItemsInBuckets(nextTrailBuckets),
    );

    // Session client identity and parent link stay immutable across cross-realm declarations
    // so hidden-realm declares cannot mutate fields already visible to unrelated viewers.
    const clientHint = existing
      ? sameHomeRealm && params.clientHint !== undefined
        ? sanitizeClientHint(params.clientHint)
        : existing.clientHint
      : params.clientHint !== undefined
        ? sanitizeClientHint(params.clientHint)
        : null;

    const fieldsChanged =
      !existingHomeLive ||
      !sameHomeRealm ||
      existing!.note !== nextNote ||
      !arraysEqual(existing!.focus, nextFocus) ||
      !sameStoredKeySet(existing!.declaredKeys, nextDeclaredKeys) ||
      existing!.declaredMode !== nextDeclaredMode;
    // Keepalive heartbeats with unchanged note/focus/keys/mode refresh `intentSeenMs` ONLY
    // without advancing `declaredMs` (preserving `lastActionAt` ranking and cross-realm `workingRoots`).
    const declarationChanged =
      fieldsChanged ||
      isLifecycleEvent ||
      (reqEvent !== "heartbeat" && (!existingHomeLive || existing!.declaredMs === null));
    const nextDeclaredMs = hasSubstantiveDeclaration
      ? declarationChanged
        ? nowMs
        : (existing!.declaredMs ?? null)
      : sameHomeRealm
        ? (existing!.declaredMs ?? null)
        : null;

    const stored: StoredPulse = {
      compositeKey,
      principalNamespace,
      sessionTag: normalizedTag,
      parentSessionTag: existing
        ? sameHomeRealm && params.parentSessionId !== undefined
          ? parentSessionTag
          : existing.parentSessionTag
        : params.parentSessionId !== undefined
          ? parentSessionTag
          : null,
      externalSessionId,
      orgId: org.id,
      boundRealmId: params.principal.boundRealmId,
      authKind: "bearer",
      homeRealmId: targetRealm.id,
      cursor: existing?.cursor ?? null,
      lastCursorSeq: existing?.lastCursorSeq ?? 0,
      actorId: params.principal.actor.id,
      actorDisplayName: sanitizeActorDisplayName(
        params.principal.actor.displayName ?? null,
      ),
      actorKind: params.principal.actor.kind,
      clientHint,
      focus: nextFocus,
      declaredKeys: nextDeclaredKeys,
      note: nextNote,
      declaredMs: nextDeclaredMs,
      intentSeenMs: nowMs,
      declaredMode: nextDeclaredMode,
      declaredModeExplicit: nextDeclaredModeExplicit,
      trailBuckets: nextTrailBuckets,
      lastWriteBuckets: nextLastWriteBuckets,
      source: nextSource,
      turnPhase: nextTurnPhase,
      turnEndedMs: nextTurnEndedMs,
      heartbeat: true,
      lastSeenMs: nowMs,
    };
    this.entries.set(compositeKey, stored);

    const sanitizedMap = sanitizeRealmsForScope(realms, scope);
    const ledgerSet = new Set(scope.readableLedgerIds);
    const driveSet = new Set(scope.readableDriveIds);
    const seabedSet = new Set(scope.readableSeabedIds);
    const canSeeDistRef = createPulseDistillationRefChecker({
      db: params.db,
      realms,
      mounts,
      actor: params.principal.actor,
      viewerRealmId: params.principal.boundRealmId,
      scope,
    });
    const selfEntry = this.projectForViewer(
      stored,
      sanitizedMap,
      ledgerSet,
      driveSet,
      seabedSet,
      realmById,
      params.principal,
      () => false,
      canSeeDistRef,
      nowMs,
    );
    if (!selfEntry) {
      throw new MindError("NOT_FOUND", "Bound realm not found");
    }

    // Compute visible overlaps strictly inside `listVisible` (zero tree-mode cross-branch oracle)
    const visible = this.listVisible({
      db: params.db,
      principal: params.principal,
      nowMs,
    });
    const { overlaps, unkeyedPeers } = this.computeOverlaps({
      visible,
      matchKeys: selfEntry.keys,
      realmId: stored.homeRealmId,
      excludeSessionId: selfEntry.sessionId,
      excludeRootSessionId: selfEntry.rootSessionId,
    });

    return {
      ...selfEntry,
      overlaps,
      unkeyedPeers,
    };
  }

  /**
   * Passive server-side activity observation invoked STRICTLY AFTER successful MindSurface calls.
   * Never throws into caller flows. Stores every observed action strictly in its own
   * per-equivalence-class bucket (`trailBuckets` / `lastWriteBuckets`), NEVER mutates
   * `turnPhase` / `turnEndedMs`, NEVER moves or refreshes Cookie `cursor.seenMs`, and
   * recognizes Cookie open-cursor background WS revalidation in place without bumping `atMs`.
   */
  observe(params: {
    db: DbPort;
    principal: Principal;
    sessionTag?: string | null;
    parentSessionTag?: string | null;
    clientHint?: string | null;
    realmId?: string | null;
    realmRef?: string | null;
    /** Structured observed action (preferred single chokepoint via `settlePulseAction`) */
    action?: PulseActionDetail | null;
    actionKind?: PulseActionKind;
    assetClass?: PulseAssetClass;
    activity?: string | null;
    /** Safe generic fallback summary if `activity` is dropped by credential sanitization (N9) */
    fallbackActivity?: string | null;
    keys?: ReadonlyArray<string | PulseKeyInput>;
    targetRef?: string | null;
    /** Optional non-projected confidential/redacted entity ID hashed in RAM only */
    opaqueTargetId?: string | null;
    mode?: PulseMode;
    /** When true on a non-Cookie session, advances `stored.cursor` to `resolvedTargetRealmId` (+ optional `targetRef`) */
    updateCursor?: boolean;
    /** Set strictly by server-authorized seabed reads (e.g. `show sea_*` explicit descendant dive) */
    authorizedDescendantSeabed?: boolean;
    /** Cookie-only background WS revalidation hint (server-verified against existing non-expired bucket item; ignored for Bearer) */
    revalidating?: boolean;
    /** Optional decoded intent note from `X-Meru-Pulse-Note` (anchored strictly to Home Realm; ignored on Cookie) */
    pulseNote?: string | null;
    nowMs?: number;
  }): void {
    if (params.principal.noPulse === true) return;
    const nowMs = params.nowMs ?? Date.now();
    this.prune(nowMs);

    const org = params.db.getOrg(params.principal.orgId);
    if (!org) return;

    const realms = params.db.listRealms();
    const mounts = params.db.listMounts();
    const realmById = new Map(realms.map((r) => [r.id, r]));
    const isCookie = params.principal.authKind === "cookie";

    const normalizedTag = normalizeSessionTagSafe(params.sessionTag);
    const { principalNamespace, compositeKey, externalSessionId } = this.buildKey(
      params.principal,
      normalizedTag,
    );
    const existing = this.entries.get(compositeKey);
    const safeHeaderNote = isCookie
      ? null
      : sanitizePulseNoteText(params.pulseNote);
    const hasStructuredAction =
      params.action !== undefined && params.action !== null;
    const settledAction = hasStructuredAction
      ? settlePulseAction(params.action)
      : null;
    const rawActionMeta = hasStructuredAction
      ? getPulseActionMeta(params.action)
      : null;

    const inferredActionKind: PulseActionKind | null =
      settledAction?.actionKind ??
      rawActionMeta?.actionKind ??
      params.actionKind ??
      (params.activity ? "read" : null);
    const isWriteOperation =
      inferredActionKind !== null && isWriteActionKind(inferredActionKind);

    // Navigation / liveness-only observations (tree, ls, show <realm>) without an explicit
    // pulseNote refresh existing sessions ONLY and NEVER create brand-new empty shell rows.
    if (inferredActionKind === null && !safeHeaderNote && !existing) {
      return;
    }

    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.principal.boundRealmId,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });
    const ledgerSet = new Set(scope.readableLedgerIds);
    const driveSet = new Set(scope.readableDriveIds);
    const seabedSet = new Set(scope.readableSeabedIds);

    const writeScope = effectiveWriteScope(params.principal);
    const sanitizedTargetRef = sanitizeTargetRef(params.targetRef);

    // Resolve itemAssetClass monotonically through the 4-value lattice (Invariant P-1).
    let explicitClass: PulseAssetClass | undefined;
    if (params.assetClass !== undefined) {
      const parsed = parseStoredAssetClass(params.assetClass);
      if (!parsed) return;
      if (
        parsed !== "ledger" &&
        settledAction &&
        settledAction.assetClass !== parsed
      ) {
        return;
      }
      explicitClass = parsed;
    }
    const actionAssetClass =
      settledAction?.assetClass ?? rawActionMeta?.assetClass;
    const targetRefAssetClass: PulseAssetClass | undefined =
      sanitizedTargetRef !== undefined
        ? /^file:/i.test(sanitizedTargetRef)
          ? "drive"
          : /^sea_/i.test(sanitizedTargetRef)
            ? "seabed"
            : undefined
        : undefined;
    const mergedItemClass = mergePulseAssetClasses(
      explicitClass,
      actionAssetClass,
      inferredActionKind === "raw" ? "seabed" : undefined,
      targetRefAssetClass,
    );
    if (mergedItemClass === "DROP") return;
    const itemAssetClass: PulseAssetClass = mergedItemClass;

    const diveSeabedSet =
      itemAssetClass === "seabed"
        ? new Set(
            resolveAccessScope({
              realms,
              mounts,
              viewerRealmId: params.principal.boundRealmId,
              orgPolicy: org.policy,
              includeDescendantSeabed: true,
            }).readableSeabedIds,
          )
        : seabedSet;

    const isWritable = (
      candidateId: string | null | undefined,
      assetKind: PulseAssetClass = "ledger",
    ): candidateId is string => {
      if (!candidateId || !realmById.has(candidateId)) return false;
      const access = resolveWriteAccess({
        realms,
        mounts,
        actor: params.principal.actor,
        viewerRealmId: params.principal.boundRealmId,
        targetRealmId: candidateId,
        assetKind,
        orgPolicy: org.policy,
        writeScope,
        category: "content",
      });
      return access === "write";
    };

    // Invariant P-2: operation-authorized ingest (writes check write authorization; explicit-dive
    // seabed reads check authorized dive scope; viewer projection still enforces non-diving scope).
    const canObserveTarget = (
      candidateId: string | null | undefined,
      assetKind: PulseAssetClass = "ledger",
    ): candidateId is string => {
      if (!candidateId || !realmById.has(candidateId)) return false;
      if (assetKind === "drive") {
        return !this.driveFrozen && driveSet.has(candidateId);
      }
      if (assetKind === "seabed") {
        if (!ledgerSet.has(candidateId)) return false;
        if (isWriteOperation) {
          return isWritable(candidateId, "seabed");
        }
        return (
          seabedSet.has(candidateId) ||
          (params.authorizedDescendantSeabed === true &&
            diveSeabedSet.has(candidateId))
        );
      }
      return ledgerSet.has(candidateId);
    };

    let resolvedTargetRealmId: string | null = params.realmId ?? null;
    if (
      !resolvedTargetRealmId &&
      typeof params.realmRef === "string" &&
      params.realmRef.trim()
    ) {
      try {
        const targetRealm = resolveVisibleRealm({
          realms,
          orgId: org.id,
          ref: params.realmRef.trim(),
          scope,
        });
        resolvedTargetRealmId = targetRealm.id;
      } catch {
        resolvedTargetRealmId = null;
      }
    }
    if (!canObserveTarget(resolvedTargetRealmId, itemAssetClass)) {
      resolvedTargetRealmId = null;
    }

    const writableTargetRealmId = isWritable(resolvedTargetRealmId, itemAssetClass)
      ? resolvedTargetRealmId
      : null;

    // Home realm is anchored: Cookie always anchors to boundRealmId; Bearer keeps existing
    // homeRealmId and otherwise anchors to boundRealmId first (so hidden child writes never
    // hijack homeRealmId away from boundRealmId).
    let homeRealmId: string | null = null;
    if (isCookie) {
      homeRealmId = realmById.has(params.principal.boundRealmId)
        ? params.principal.boundRealmId
        : null;
    } else if (existing && realmById.has(existing.homeRealmId)) {
      homeRealmId = existing.homeRealmId;
    } else if (isWritable(params.principal.boundRealmId)) {
      homeRealmId = params.principal.boundRealmId;
    } else if (writableTargetRealmId) {
      homeRealmId = writableTargetRealmId;
    }
    if (!homeRealmId) return;

    const nextTrailBuckets = existing
      ? cloneTrailBuckets(existing.trailBuckets)
      : (Object.create(null) as Record<string, StoredTrailItem[]>);
    const nextLastWriteBuckets = existing
      ? cloneWriteBuckets(existing.lastWriteBuckets)
      : (Object.create(null) as Record<string, StoredTrailItem>);
    let nextCursor = existing?.cursor ?? null;

    const internalTargetHmac =
      !sanitizedTargetRef &&
      typeof params.opaqueTargetId === "string" &&
      params.opaqueTargetId.trim()
        ? this.toOpaqueTargetHmac(params.opaqueTargetId.trim())
        : undefined;

    // Bearer-only cursor update on explicit `show` observations (Cookie cursor moves ONLY via POST /v1/pulse)
    if (!isCookie && params.updateCursor === true && resolvedTargetRealmId !== null) {
      const cursorAssetClass: PulseAssetClass = itemAssetClass;
      if (
        (!this.driveFrozen || cursorAssetClass !== "drive") &&
        canObserveTarget(resolvedTargetRealmId, cursorAssetClass)
      ) {
        const existingCursorLive =
          existing?.cursor !== null &&
          existing?.cursor !== undefined &&
          nowMs - existing.cursor.seenMs <= STALE_EVICT_MS;
        const sameCursor =
          existingCursorLive &&
          existing!.cursor!.realmId === resolvedTargetRealmId &&
          existing!.cursor!.assetClass === cursorAssetClass &&
          (existing!.cursor!.targetRef ?? "") === (sanitizedTargetRef ?? "");
        nextCursor = {
          realmId: resolvedTargetRealmId,
          assetClass: cursorAssetClass,
          atMs: sameCursor ? existing!.cursor!.atMs : nowMs,
          seenMs: nowMs,
          ...(sanitizedTargetRef ? { targetRef: sanitizedTargetRef } : {}),
          inWriteScope: writableTargetRealmId !== null,
        };
      }
    }

    const bucketTtl =
      existing?.turnPhase === "turn_ended" ? TURN_ENDED_EVICT_MS : STALE_EVICT_MS;
    let nextActiveReadTarget = existing?.activeReadTarget ?? null;
    let nextActiveSearchTarget = existing?.activeSearchTarget ?? null;

    if (
      inferredActionKind !== null &&
      resolvedTargetRealmId !== null &&
      !(this.driveFrozen && itemAssetClass === "drive")
    ) {
      const safeSummary = hasStructuredAction
        ? (settledAction?.summary ?? null)
        : (sanitizeObservedActivity(params.activity) ??
          sanitizeObservedActivity(params.fallbackActivity));
      if (safeSummary) {
        const searchQueryStripped =
          settledAction?.detail.op === "search" &&
          settledAction.detail.query === undefined;
        const rawItemKeys =
          searchQueryStripped || !params.keys?.length
            ? []
            : normalizeProvenancedKeys(params.keys);
        const itemKeys =
          itemAssetClass === "ledger"
            ? rawItemKeys.filter((k) => !/^file:/i.test(k.key))
            : rawItemKeys;
        const trailItem: StoredTrailItem = {
          realmId: resolvedTargetRealmId,
          assetClass: itemAssetClass,
          atMs: nowMs,
          kind: inferredActionKind,
          summary: safeSummary,
          ...(settledAction ? { detail: settledAction.detail } : {}),
          keys: itemKeys,
          ...(sanitizedTargetRef ? { targetRef: sanitizedTargetRef } : {}),
          ...(internalTargetHmac ? { internalTargetHmac } : {}),
          inWriteScope: writableTargetRealmId !== null,
        };

        const isWrite = isWriteOperation;
        const bKey = trailBucketKey(resolvedTargetRealmId, itemAssetClass, isWrite);
        const bucket = (nextTrailBuckets[bKey] ?? []).filter(
          (it) => nowMs - it.atMs <= bucketTtl,
        );

        const matchesSameTrailTarget = (
          existingItem: StoredTrailItem,
          incomingItem: StoredTrailItem,
        ): boolean => {
          if (existingItem.kind !== incomingItem.kind) return false;
          if (incomingItem.targetRef) {
            return existingItem.targetRef === incomingItem.targetRef;
          }
          if (incomingItem.internalTargetHmac) {
            return (
              !existingItem.targetRef &&
              existingItem.internalTargetHmac === incomingItem.internalTargetHmac
            );
          }
          return (
            !existingItem.targetRef &&
            !existingItem.internalTargetHmac &&
            existingItem.summary === incomingItem.summary
          );
        };

        if (!isWrite) {
          if (isCookie) {
            if (params.revalidating === true) {
              // Server-verified Cookie background revalidation ONLY:
              // Must match BOTH the single server-confirmed active reader/search target AND an
              // existing non-expired item in this bucket. Switching to another entry (e.g. C1 -> C2)
              // invalidates C1's activeReadTarget so a spoofed revalidation of C1 ALWAYS records fresh!
              const matchesActiveTarget =
                inferredActionKind === "read"
                  ? nextActiveReadTarget !== null &&
                    nextActiveReadTarget.realmId === resolvedTargetRealmId &&
                    nextActiveReadTarget.assetClass === itemAssetClass &&
                    (sanitizedTargetRef
                      ? nextActiveReadTarget.targetRef === sanitizedTargetRef
                      : internalTargetHmac
                        ? !nextActiveReadTarget.targetRef &&
                          nextActiveReadTarget.internalTargetHmac ===
                            internalTargetHmac
                        : !nextActiveReadTarget.targetRef &&
                          !nextActiveReadTarget.internalTargetHmac)
                  : inferredActionKind === "search"
                    ? nextActiveSearchTarget !== null &&
                      nextActiveSearchTarget.realmId ===
                        resolvedTargetRealmId &&
                      nextActiveSearchTarget.summary === trailItem.summary
                    : false;

              const matchIdx = matchesActiveTarget
                ? bucket.findIndex((it) =>
                    matchesSameTrailTarget(it, trailItem),
                  )
                : -1;
              if (matchIdx >= 0) {
                const prev = bucket[matchIdx]!;
                bucket[matchIdx] = {
                  ...prev,
                  summary: trailItem.summary,
                  ...(trailItem.detail ? { detail: trailItem.detail } : {}),
                  keys: trailItem.keys,
                  inWriteScope: trailItem.inWriteScope,
                };
                nextTrailBuckets[bKey] = bucket.slice(0, MAX_TRAIL_ITEMS);
              } else {
                // Unrecorded, expired, or non-active target: NEVER suppress! Record fresh and
                // bind active target to this newly read item.
                const deduped = bucket.filter(
                  (it) => !matchesSameTrailTarget(it, trailItem),
                );
                nextTrailBuckets[bKey] = [trailItem, ...deduped].slice(
                  0,
                  MAX_TRAIL_ITEMS,
                );
                if (inferredActionKind === "read") {
                  nextActiveReadTarget = {
                    realmId: resolvedTargetRealmId,
                    assetClass: itemAssetClass,
                    ...(sanitizedTargetRef ? { targetRef: sanitizedTargetRef } : {}),
                    ...(internalTargetHmac ? { internalTargetHmac } : {}),
                  };
                  nextActiveSearchTarget = null;
                } else if (inferredActionKind === "search") {
                  nextActiveSearchTarget = {
                    realmId: resolvedTargetRealmId,
                    summary: trailItem.summary,
                  };
                }
              }
            } else {
              // Foreground Cookie user read/search (click, search, Back/Forward):
              // Always record with fresh `atMs = nowMs` at the head of its bucket, deduplicating
              // any older entry for the exact same target inside that bucket so manual reopens
              // cleanly promote above intervening searches/reads in ANY realm without spam.
              const deduped = bucket.filter(
                (it) => !matchesSameTrailTarget(it, trailItem),
              );
              nextTrailBuckets[bKey] = [trailItem, ...deduped].slice(
                0,
                MAX_TRAIL_ITEMS,
              );
              if (inferredActionKind === "read") {
                nextActiveReadTarget = {
                  realmId: resolvedTargetRealmId,
                  assetClass: itemAssetClass,
                  ...(sanitizedTargetRef ? { targetRef: sanitizedTargetRef } : {}),
                  ...(internalTargetHmac ? { internalTargetHmac } : {}),
                };
                nextActiveSearchTarget = null;
              } else if (inferredActionKind === "search") {
                nextActiveSearchTarget = {
                  realmId: resolvedTargetRealmId,
                  summary: trailItem.summary,
                };
              }
            }
          } else {
            // Bearer / CLI / MCP non-write: preserve consecutive bucket-head dedup.
            const head = bucket[0];
            const isDuplicateHead =
              head !== undefined &&
              head.kind === trailItem.kind &&
              (head.targetRef ?? "") === (trailItem.targetRef ?? "") &&
              head.summary === trailItem.summary &&
              (head.internalTargetHmac ?? "") ===
                (trailItem.internalTargetHmac ?? "");

            if (isDuplicateHead) {
              nextTrailBuckets[bKey] = bucket.slice(0, MAX_TRAIL_ITEMS);
            } else {
              nextTrailBuckets[bKey] = [trailItem, ...bucket].slice(
                0,
                MAX_TRAIL_ITEMS,
              );
            }
          }
        } else {
          nextTrailBuckets[bKey] = [trailItem, ...bucket].slice(
            0,
            MAX_TRAIL_ITEMS,
          );
        }

        if (writableTargetRealmId !== null && isWriteOperation) {
          const lwKey = writeBucketKey(resolvedTargetRealmId, itemAssetClass);
          nextLastWriteBuckets[lwKey] = trailItem;
        }
      }
    }

    const existingHomeTtl =
      existing?.turnPhase === "turn_ended"
        ? TURN_ENDED_EVICT_MS
        : STALE_EVICT_MS;
    const existingHomeLastMs = existing
      ? Math.max(
          existing.intentSeenMs ?? -1,
          existing.declaredMs ?? -1,
          existing.turnPhase === "turn_ended"
            ? (existing.turnEndedMs ?? -1)
            : -1,
        )
      : -1;
    const existingHomeLive =
      !isCookie &&
      existing !== undefined &&
      existingHomeLastMs >= 0 &&
      nowMs - existingHomeLastMs <= existingHomeTtl;

    let nextNote = isCookie ? null : existingHomeLive ? existing!.note : null;
    const nextFocus = isCookie
      ? []
      : existingHomeLive
        ? [...existing!.focus]
        : [];
    let nextDeclaredKeys = isCookie
      ? []
      : existingHomeLive
        ? [...existing!.declaredKeys]
        : [];
    let nextDeclaredMs = isCookie
      ? null
      : existingHomeLive
        ? existing!.declaredMs
        : null;
    let nextIntentSeenMs = isCookie
      ? null
      : existingHomeLive
        ? existing!.intentSeenMs
        : null;
    const nextDeclaredMode: PulseMode = isCookie
      ? "observing"
      : existingHomeLive
        ? existing!.declaredMode
        : "observing";
    const nextDeclaredModeExplicit =
      !isCookie &&
      existingHomeLive &&
      nextDeclaredMode === "working" &&
      existing!.declaredModeExplicit === true;
    // observe() NEVER mutates turnPhase or turnEndedMs (only Bearer declare() sets them)
    const nextTurnPhase: TurnPhase = isCookie
      ? "none"
      : existingHomeLive
        ? existing!.turnPhase
        : "none";
    const nextTurnEndedMs: number | null = isCookie
      ? null
      : existingHomeLive
        ? existing!.turnEndedMs
        : null;
    const nextHeartbeat = isCookie
      ? (existing?.heartbeat ?? false)
      : existingHomeLive
        ? existing!.heartbeat
        : false;

    if (safeHeaderNote && !isCookie && isWritable(homeRealmId)) {
      const extracted = extractDeterministicKeysFromText(safeHeaderNote);
      const headerKeys = normalizeProvenancedKeys([
        safeHeaderNote.split(" · ")[0] ?? "",
        ...extracted,
      ]);
      const noteChanged = nextNote !== safeHeaderNote;
      nextNote = safeHeaderNote;
      nextDeclaredKeys = mergeProvenancedKeys(nextDeclaredKeys, headerKeys);
      if (noteChanged || nextDeclaredMs === null) {
        nextDeclaredMs = nowMs;
        nextIntentSeenMs = nowMs;
      }
    }

    // Non-Interference: once a session exists, passive observations (which may occur in hidden
    // realms invisible to existing viewers) MUST NOT mutate session-level `parentSessionTag` or
    // `clientHint`.
    const nextParentTag = isCookie
      ? null
      : existing
        ? existing.parentSessionTag
        : typeof params.parentSessionTag === "string" &&
            params.parentSessionTag.trim()
          ? normalizeSessionTagSafe(params.parentSessionTag)
          : null;

    this.enforceCapacity(
      compositeKey,
      principalNamespace,
      nowMs,
      isCookie,
      countTrailItemsInBuckets(nextTrailBuckets),
    );

    const sanitizedHint = sanitizeClientHint(params.clientHint);
    const stored: StoredPulse = {
      compositeKey,
      principalNamespace,
      sessionTag: normalizedTag,
      parentSessionTag: nextParentTag,
      externalSessionId,
      orgId: org.id,
      boundRealmId: params.principal.boundRealmId,
      authKind: isCookie ? "cookie" : "bearer",
      homeRealmId,
      cursor: nextCursor,
      lastCursorSeq: existing?.lastCursorSeq ?? 0,
      actorId: params.principal.actor.id,
      actorDisplayName: sanitizeActorDisplayName(
        params.principal.actor.displayName ?? null,
      ),
      actorKind: params.principal.actor.kind,
      clientHint: isCookie
        ? "browser"
        : existing
          ? existing.clientHint
          : (sanitizedHint ?? null),
      focus: nextFocus,
      declaredKeys: nextDeclaredKeys,
      note: nextNote,
      declaredMs: nextDeclaredMs,
      intentSeenMs: nextIntentSeenMs,
      declaredMode: nextDeclaredMode,
      declaredModeExplicit: nextDeclaredModeExplicit,
      trailBuckets: nextTrailBuckets,
      lastWriteBuckets: nextLastWriteBuckets,
      activeReadTarget: isCookie ? nextActiveReadTarget : null,
      activeSearchTarget: isCookie ? nextActiveSearchTarget : null,
      source: existing?.source ?? "observed",
      turnPhase: nextTurnPhase,
      turnEndedMs: nextTurnEndedMs,
      heartbeat: nextHeartbeat,
      lastSeenMs: nowMs,
    };
    this.entries.set(compositeKey, stored);
  }

  /**
   * Lists visible pulses strictly filtered per viewer via `sanitizeRealmsForScope`,
   * intersection audience `Readers(R) ∩ Legal(S)`, and live human `pulseVisibility`.
   * Sessions are ranked by action recency (`lastActionAt` desc, falling back to `lastSeenAt` desc).
   */
  listVisibleWithNow(params: {
    db: DbPort;
    principal: Principal;
    matchKeys?: string[];
    realmRef?: string;
    modeFilter?: PulseMode;
    excludeSessionTag?: string | null;
    nowMs?: number;
  }): PulseListResult {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.prune(nowMs);

    const org = params.db.getOrg(params.principal.orgId);
    if (!org) {
      return { now: nowIso, pulses: [], inFlight: [], unkeyedCount: 0 };
    }
    const realms = params.db.listRealms();
    const mounts = params.db.listMounts();
    const realmById = new Map(realms.map((r) => [r.id, r]));
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.principal.boundRealmId,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });
    const sanitizedMap = sanitizeRealmsForScope(realms, scope);
    const ledgerSet = new Set(scope.readableLedgerIds);
    const driveSet = new Set(scope.readableDriveIds);
    const seabedSet = new Set(scope.readableSeabedIds);

    const privateCache = new Map<string, boolean>();
    const isActorPrivate = (actorId: string): boolean => {
      const key = actorId.trim().toLowerCase();
      const cached = privateCache.get(key);
      if (cached !== undefined) return cached;
      const isPrivate =
        getActorPulseVisibility(params.db, org.id, key) === "private";
      privateCache.set(key, isPrivate);
      return isPrivate;
    };

    const canSeeDistRef = createPulseDistillationRefChecker({
      db: params.db,
      realms,
      mounts,
      actor: params.principal.actor,
      viewerRealmId: params.principal.boundRealmId,
      scope,
    });

    const out: PulseEntry[] = [];
    for (const stored of this.entries.values()) {
      if (stored.orgId !== org.id) continue;
      const projected = this.projectForViewer(
        stored,
        sanitizedMap,
        ledgerSet,
        driveSet,
        seabedSet,
        realmById,
        params.principal,
        isActorPrivate,
        canSeeDistRef,
        nowMs,
      );
      if (!projected) continue;
      out.push(projected);
    }
    out.sort((a, b) => {
      const aRank = a.lastActionAt ?? a.lastSeenAt;
      const bRank = b.lastActionAt ?? b.lastSeenAt;
      const cmp = bRank.localeCompare(aRank);
      if (cmp !== 0) return cmp;
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });

    const { inFlight, unkeyedCount } = this.buildInFlightIndex(out);

    const hasFilter = Boolean(
      (params.matchKeys && params.matchKeys.length > 0) ||
        params.realmRef?.trim() ||
        params.modeFilter,
    );
    if (!hasFilter) {
      return { now: nowIso, pulses: out, inFlight, unkeyedCount };
    }

    let filterRealmId: string | null = null;
    if (params.realmRef?.trim()) {
      try {
        const resolved = resolveVisibleRealm({
          realms,
          orgId: org.id,
          ref: params.realmRef.trim(),
          scope,
        });
        if (!ledgerSet.has(resolved.id)) {
          return {
            now: nowIso,
            pulses: out,
            inFlight,
            unkeyedCount,
            overlaps: [],
            unkeyedPeers: 0,
          };
        }
        filterRealmId = resolved.id;
      } catch {
        // Unresolvable or invisible realm returns empty overlaps (zero existence oracle)
        return {
          now: nowIso,
          pulses: out,
          inFlight,
          unkeyedCount,
          overlaps: [],
          unkeyedPeers: 0,
        };
      }
    }

    let excludeSessionId: string | null = null;
    let excludeRootSessionId: string | null = null;
    if (params.excludeSessionTag) {
      const selfTag = normalizeSessionTagSafe(params.excludeSessionTag);
      const { compositeKey, externalSessionId } = this.buildKey(
        params.principal,
        selfTag,
      );
      excludeSessionId = externalSessionId;
      const selfStored = this.entries.get(compositeKey);
      excludeRootSessionId = selfStored
        ? this.resolveTreeLinks(selfStored).rootSessionId
        : externalSessionId;
    }

    const normalizedMatchKeys = params.matchKeys?.length
      ? normalizeTargetKeys(params.matchKeys)
      : [];
    const { overlaps, unkeyedPeers } = this.computeOverlaps({
      visible: out,
      matchKeys: normalizedMatchKeys,
      realmId: filterRealmId,
      excludeSessionId,
      excludeRootSessionId,
      modeFilter: params.modeFilter,
    });

    return {
      now: nowIso,
      pulses: out,
      inFlight,
      unkeyedCount,
      overlaps,
      unkeyedPeers,
    };
  }

  listVisible(params: {
    db: DbPort;
    principal: Principal;
    nowMs?: number;
  }): PulseEntry[] {
    return this.listVisibleWithNow(params).pulses;
  }

  private toActivePeerSummary(
    entry: PulseEntry,
    matchedKeys?: string[],
  ): ActivePeerSummary {
    return {
      sessionId: entry.sessionId,
      sessionTag: entry.sessionTag,
      parentSessionId: entry.parentSessionId,
      rootSessionId: entry.rootSessionId,
      actorId: entry.actorId,
      actorDisplayName: entry.actorDisplayName,
      actorKind: entry.actorKind,
      clientHint: entry.clientHint,
      realmPath: entry.realmPath,
      focus: entry.focus,
      keys: entry.keys,
      ...(matchedKeys && matchedKeys.length > 0 ? { matchedKeys } : {}),
      note: entry.note,
      activity: entry.activity,
      lastActionAt: entry.lastActionAt,
      trail: entry.trail,
      lastWrite: entry.lastWrite,
      cursor: entry.cursor,
      mode: entry.mode,
      state: entry.state,
      source: entry.source,
      lastSeenAt: entry.lastSeenAt,
      ageSeconds: entry.ageSeconds,
      heartbeat: entry.heartbeat,
      online: entry.online,
    };
  }

  /**
   * Lists up to `limit` other active peers in the same realm,
   * strictly scoped via `listVisible` and excluding self & same-root collaborators.
   */
  listActivePeersForRealm(params: {
    db: DbPort;
    principal: Principal;
    realmId: string;
    excludeSessionTag?: string | null;
    nowMs?: number;
    limit?: number;
  }): ActivePeerSummary[] {
    const nowMs = params.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(params.limit ?? 5, 20));
    const selfTag = normalizeSessionTagSafe(params.excludeSessionTag);
    const { compositeKey, externalSessionId: selfExternalId } = this.buildKey(
      params.principal,
      selfTag,
    );
    const selfStored = this.entries.get(compositeKey);
    const selfRootId = selfStored
      ? this.resolveTreeLinks(selfStored).rootSessionId
      : selfExternalId;

    const visible = this.listVisible({
      db: params.db,
      principal: params.principal,
      nowMs,
    });

    const peers: ActivePeerSummary[] = [];
    for (const entry of visible) {
      if (entry.realmId !== params.realmId) continue;
      if (entry.sessionId === selfExternalId) continue;
      if (entry.rootSessionId === selfRootId) continue;
      if (!entry.active) continue;
      peers.push(this.toActivePeerSummary(entry));
      if (peers.length >= limit) break;
    }
    return peers;
  }

  /**
   * Lists active peers matching a specific deterministic target key (e.g. `show service:auth`),
   * strictly filtered inside `listVisible` so `tree`-mode siblings NEVER leak.
   */
  listActivePeersForTarget(params: {
    db: DbPort;
    principal: Principal;
    targetKey: string;
    excludeSessionTag?: string | null;
    nowMs?: number;
    limit?: number;
  }): ActivePeerSummary[] {
    const normalizedKeys = normalizeTargetKeys([params.targetKey]);
    if (normalizedKeys.length === 0) return [];
    const keySet = new Set(normalizedKeys);
    const nowMs = params.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(params.limit ?? 5, 20));
    const selfTag = normalizeSessionTagSafe(params.excludeSessionTag);
    const { compositeKey, externalSessionId: selfExternalId } = this.buildKey(
      params.principal,
      selfTag,
    );
    const selfStored = this.entries.get(compositeKey);
    const selfRootId = selfStored
      ? this.resolveTreeLinks(selfStored).rootSessionId
      : selfExternalId;

    const visible = this.listVisible({
      db: params.db,
      principal: params.principal,
      nowMs,
    });

    const peers: ActivePeerSummary[] = [];
    for (const entry of visible) {
      if (entry.sessionId === selfExternalId) continue;
      if (entry.rootSessionId === selfRootId) continue;
      if (!entry.active) continue;
      const matched = entry.keys.filter((k) => keySet.has(k));
      if (matched.length === 0) continue;
      peers.push(this.toActivePeerSummary(entry, matched));
      if (peers.length >= limit) break;
    }
    return peers;
  }

  /**
   * Idempotently removes ONLY the caller's own session entry (`DELETE /v1/pulse`).
   * Returns identical result whether the session existed or not (zero existence oracle).
   */
  removeForPrincipal(params: {
    principal: Principal;
    sessionId?: string | null;
  }): { ok: true } {
    const normalizedTag = normalizeSessionTagStrict(params.sessionId);
    const { compositeKey } = this.buildKey(params.principal, normalizedTag);
    this.entries.delete(compositeKey);
    return { ok: true };
  }

  /**
   * Immediately removes all active pulse sessions belonging to a disabled actor in `orgId`.
   */
  removeAllForActor(orgId: string, actorId: string): number {
    const targetLower = actorId.trim().toLowerCase();
    let removed = 0;
    for (const [k, entry] of this.entries.entries()) {
      if (
        entry.orgId === orgId &&
        entry.actorId.toLowerCase() === targetLower
      ) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Immediately purges a redacted entry or retracted distillation reference (and any associated
   * redacted titles) across all active sessions in `orgId` — removing matching trail items,
   * `lastWrite`, `note`, `focus`, and `declaredKeys`. When `purgeSearchTrails` is set (used by
   * `redact`), also clears ephemeral `search` trail items in `orgId` so no truncated fragment of
   * a redacted title can survive in free-text query history, while preserving unrelated non-search
   * work trails (`write`, `read`, `object`, `lastWrite`, etc.).
   */
  purgeTargetRef(
    orgId: string,
    ref: string,
    opts?: {
      redactedTitles?: ReadonlyArray<string>;
      purgeSearchTrails?: boolean;
      knownStructuredRefs?: ReadonlySet<string>;
    },
  ): number {
    const target = ref.trim();
    if (!target) return 0;
    const targetLower = target.toLowerCase();
    const targetOpaqueHmac = this.toOpaqueTargetHmac(target);

    const titleNeedleSet = new Set<string>();
    if (opts?.redactedTitles) {
      for (const rawTitle of opts.redactedTitles) {
        if (typeof rawTitle !== "string") continue;
        const cleaned = cleanSingleLineText(rawTitle);
        if (!cleaned) continue;
        titleNeedleSet.add(cleaned.toLowerCase());
        const truncated = truncateSurrogateSafe(cleaned, MAX_ACTIVITY_CHARS, true);
        if (truncated) {
          titleNeedleSet.add(truncated.toLowerCase());
        }
      }
    }
    const titleNeedles = Array.from(titleNeedleSet);
    const purgeSearch = opts?.purgeSearchTrails === true;

    const matchesRef = (candidate?: string | null): boolean =>
      typeof candidate === "string" &&
      (candidate === target || candidate.toLowerCase() === targetLower);
    const containsTargetId = (text?: string | null): boolean =>
      typeof text === "string" &&
      text.length > 0 &&
      text.toLowerCase().includes(targetLower);
    const containsRedactedTitle = (text?: string | null): boolean => {
      if (typeof text !== "string" || !text || titleNeedles.length === 0) {
        return false;
      }
      const lower = text.toLowerCase();
      return titleNeedles.some((n) => lower.includes(n));
    };
    const detailMatches = (
      detail: PulseActionDetail | undefined,
      pred: (s?: string | null) => boolean,
    ): boolean => {
      if (!detail) return false;
      if ("title" in detail && pred(detail.title)) return true;
      if ("query" in detail && pred(detail.query)) return true;
      if ("target" in detail && pred(detail.target)) return true;
      if ("periodKey" in detail && pred(detail.periodKey)) return true;
      return false;
    };
    const matchesTrail = (item: StoredTrailItem): boolean => {
      if (purgeSearch && item.kind === "search") return true;
      if (
        item.internalTargetHmac !== undefined &&
        item.internalTargetHmac === targetOpaqueHmac
      ) {
        return true;
      }
      if (
        matchesRef(item.targetRef) ||
        item.keys.some((k) => matchesRef(k.key))
      ) {
        return true;
      }
      if (
        containsTargetId(item.summary) ||
        detailMatches(item.detail, containsTargetId)
      ) {
        return true;
      }
      // Only fall back to title substring matching when the item has no targetRef identifying another entity
      if (
        !item.targetRef &&
        (containsRedactedTitle(item.summary) ||
          detailMatches(item.detail, containsRedactedTitle))
      ) {
        return true;
      }
      return false;
    };

    let purgedCount = 0;
    const knownRefs = opts?.knownStructuredRefs;
    const isPreservedDeclaredRef = (val: string): boolean => {
      if (!purgeSearch) return true;
      if (knownRefs) {
        return knownRefs.has(val.trim().toLowerCase());
      }
      return false;
    };
    for (const [compositeKey, entry] of this.entries.entries()) {
      if (entry.orgId !== orgId) continue;
      let changed = false;

      const nextTrailBuckets: Record<string, StoredTrailItem[]> =
        Object.create(null);
      for (const [bKey, list] of Object.entries(entry.trailBuckets)) {
        const kept = list.filter((item) => !matchesTrail(item));
        if (kept.length !== list.length) {
          purgedCount += list.length - kept.length;
          changed = true;
        }
        if (kept.length > 0) {
          nextTrailBuckets[bKey] = kept;
        }
      }

      const nextLastWriteBuckets: Record<string, StoredTrailItem> =
        Object.create(null);
      for (const [lwKey, lw] of Object.entries(entry.lastWriteBuckets)) {
        if (matchesTrail(lw)) {
          purgedCount += 1;
          changed = true;
        } else {
          nextLastWriteBuckets[lwKey] = lw;
        }
      }

      let nextNote = entry.note;
      if (
        nextNote &&
        (purgeSearch ||
          containsTargetId(nextNote) ||
          containsRedactedTitle(nextNote))
      ) {
        nextNote = null;
        purgedCount += 1;
        changed = true;
      }

      const nextFocus = entry.focus.filter(
        (f) =>
          !matchesRef(f) &&
          !containsTargetId(f) &&
          isPreservedDeclaredRef(f) &&
          (knownRefs ? true : !containsRedactedTitle(f)),
      );
      if (nextFocus.length !== entry.focus.length) {
        purgedCount += entry.focus.length - nextFocus.length;
        changed = true;
      }

      const nextDeclaredKeys = entry.declaredKeys.filter(
        (k) =>
          !matchesRef(k.key) &&
          !containsTargetId(k.key) &&
          isPreservedDeclaredRef(k.key) &&
          (knownRefs ? true : !containsRedactedTitle(k.key)),
      );
      if (nextDeclaredKeys.length !== entry.declaredKeys.length) {
        purgedCount += entry.declaredKeys.length - nextDeclaredKeys.length;
        changed = true;
      }

      let nextCursor = entry.cursor;
      if (
        nextCursor?.targetRef &&
        (matchesRef(nextCursor.targetRef) ||
          containsTargetId(nextCursor.targetRef))
      ) {
        const cursorAssetClass: PulseAssetClass =
          nextCursor.assetClass === "seabed" || /^sea_/i.test(nextCursor.targetRef)
            ? "seabed"
            : nextCursor.assetClass === "drive" || /^file:/i.test(nextCursor.targetRef)
              ? "drive"
              : "ledger";
        if (cursorAssetClass === "seabed" || cursorAssetClass === "drive") {
          // Clear scrubbed seabed/drive cursor rather than downgrading to "ledger",
          // so redaction never exposes private seabed/drive realm or timestamp metadata.
          nextCursor = null;
        } else {
          const { targetRef: _omit, ...restCursor } = nextCursor;
          nextCursor = {
            ...restCursor,
            assetClass: "ledger",
          };
        }
        purgedCount += 1;
        changed = true;
      }

      let nextActiveReadTarget = entry.activeReadTarget ?? null;
      if (
        nextActiveReadTarget &&
        ((nextActiveReadTarget.targetRef &&
          (matchesRef(nextActiveReadTarget.targetRef) ||
            containsTargetId(nextActiveReadTarget.targetRef))) ||
          (nextActiveReadTarget.internalTargetHmac !== undefined &&
            nextActiveReadTarget.internalTargetHmac === targetOpaqueHmac))
      ) {
        nextActiveReadTarget = null;
        changed = true;
      }
      let nextActiveSearchTarget = entry.activeSearchTarget ?? null;
      if (purgeSearch && nextActiveSearchTarget) {
        nextActiveSearchTarget = null;
        changed = true;
      }

      if (changed) {
        this.entries.set(compositeKey, {
          ...entry,
          cursor: nextCursor,
          trailBuckets: nextTrailBuckets,
          lastWriteBuckets: nextLastWriteBuckets,
          activeReadTarget: nextActiveReadTarget,
          activeSearchTarget: nextActiveSearchTarget,
          note: nextNote,
          focus: nextFocus,
          declaredKeys: nextDeclaredKeys,
        });
      }
    }
    return purgedCount;
  }

  /**
   * Writes a disposable shutdown snapshot so `turn_ended` sessions survive clean server restarts
   * without adding SQLite tables or runtime DB writes. Deleting this file loses zero durable records.
   * Skips per-process HMAC-derived (`~derived:*`) entries whose keys rotate on restart.
   */
  saveSnapshot(filePath: string, nowMs = Date.now()): void {
    this.prune(nowMs);
    const stripRamOnlyItem = (item: StoredTrailItem): StoredTrailItem => {
      if (item.internalTargetHmac === undefined) return item;
      const { internalTargetHmac: _omitHmac, ...clean } = item;
      return clean;
    };
    const entries = Array.from(this.entries.values())
      .filter((entry) => !entry.sessionTag.startsWith("~derived:"))
      .map(
        ({
          externalSessionId: _omit,
          activeReadTarget: _omitActiveRead,
          activeSearchTarget: _omitActiveSearch,
          trailBuckets,
          lastWriteBuckets,
          ...rest
        }) => {
        const cleanTrailBuckets: Record<string, StoredTrailItem[]> =
          Object.create(null);
        for (const [bKey, list] of Object.entries(trailBuckets)) {
          cleanTrailBuckets[bKey] = list.map(stripRamOnlyItem);
        }
        const cleanLastWriteBuckets: Record<string, StoredTrailItem> =
          Object.create(null);
        for (const [lwKey, lw] of Object.entries(lastWriteBuckets)) {
          cleanLastWriteBuckets[lwKey] = stripRamOnlyItem(lw);
        }
        return {
          ...rest,
          trailBuckets: cleanTrailBuckets,
          lastWriteBuckets: cleanLastWriteBuckets,
        };
      });
    const payload: SnapshotPayload = {
      version: PULSE_SNAPSHOT_VERSION,
      seabedIsolated: true,
      savedAt: new Date(nowMs).toISOString(),
      entries,
    };
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  }

  /**
   * Reloads non-expired sessions from a previous clean shutdown snapshot (v5 only).
   * Validates identity namespace consistency (`orgId\0actorId\0tokenId\0authKind`),
   * `compositeKey`, and (when `db` is provided) authoritative token/OIDC identity
   * ownership (`orgId`, `actorId`, `actorKind`, `boundRealmId`, active/non-disabled/non-noPulse),
   * org/realm existence, cursor target validity & `seenMs` & non-secret/non-confidential/non-redacted
   * invariants, and per-equivalence-class `trailBuckets` / `lastWriteBuckets` (re-keyed canonically).
   * Silently discards missing, corrupt, or older-version (v4 and earlier) snapshots.
   */
  loadSnapshot(
    filePath: string,
    nowOrOpts?: number | { db?: DbPort; nowMs?: number },
  ): number {
    const nowMs =
      typeof nowOrOpts === "number"
        ? nowOrOpts
        : (nowOrOpts?.nowMs ?? Date.now());
    const db =
      typeof nowOrOpts === "object" && nowOrOpts !== null
        ? nowOrOpts.db
        : undefined;
    try {
      if (!fs.existsSync(filePath)) return 0;
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SnapshotPayload>;
      if (parsed.version !== PULSE_SNAPSHOT_VERSION || !Array.isArray(parsed.entries)) {
        return 0;
      }
      const isSeabedIsolatedSnapshot = parsed.seabedIsolated === true;

      const allRealms = db ? db.listRealms() : [];
      const allMounts = db ? db.listMounts() : [];
      const realmById = new Map(allRealms.map((r) => [r.id, r]));
      const rootRealmIdByOrg = new Map<string, string>();
      for (const r of allRealms) {
        if (r.path === "/") {
          rootRealmIdByOrg.set(r.orgId, r.id);
        }
      }
      const orgCache = new Map<string, ReturnType<DbPort["getOrg"]>>();
      const scopeCache = new Map<
        string,
        {
          scope: AccessScope;
          diveScope: AccessScope;
          ledgerSet: Set<string>;
          driveSet: Set<string>;
          seabedSet: Set<string>;
          diveSeabedSet: Set<string>;
        }
      >();
      const driveBaseNamesByRealm = new Map<string, Map<string, string>>();

      const getCachedOrg = (orgId: string) => {
        if (!db) return null;
        if (orgCache.has(orgId)) return orgCache.get(orgId) ?? null;
        const found = db.getOrg(orgId);
        orgCache.set(orgId, found);
        return found;
      };
      const getCachedScope = (orgId: string, boundRealmId: string, policy: "open" | "tree") => {
        const key = `${orgId}\0${boundRealmId}`;
        const existing = scopeCache.get(key);
        if (existing) return existing;
        const scope = resolveAccessScope({
          realms: allRealms,
          mounts: allMounts,
          viewerRealmId: boundRealmId,
          orgPolicy: policy,
          includeDescendantSeabed: false,
        });
        const diveScope = resolveAccessScope({
          realms: allRealms,
          mounts: allMounts,
          viewerRealmId: boundRealmId,
          orgPolicy: policy,
          includeDescendantSeabed: true,
        });
        const built = {
          scope,
          diveScope,
          ledgerSet: new Set(scope.readableLedgerIds),
          driveSet: new Set(scope.readableDriveIds),
          seabedSet: new Set(scope.readableSeabedIds),
          diveSeabedSet: new Set(diveScope.readableSeabedIds),
        };
        scopeCache.set(key, built);
        return built;
      };
      const getRealmDriveBaseNames = (realmId: string): Map<string, string> => {
        const existing = driveBaseNamesByRealm.get(realmId);
        if (existing) return existing;
        const map = new Map<string, string>();
        if (db) {
          for (const meta of db.listDriveFilesMeta([realmId])) {
            const base = meta.relPath.split("/").pop();
            if (base) {
              map.set(base.toLowerCase(), base);
            }
            map.set(meta.relPath.toLowerCase(), base ?? meta.relPath);
          }
        }
        driveBaseNamesByRealm.set(realmId, map);
        return map;
      };

      let loaded = 0;
      for (const item of parsed.entries) {
        if (
          !item ||
          typeof item.compositeKey !== "string" ||
          typeof item.principalNamespace !== "string" ||
          typeof item.orgId !== "string" ||
          !item.orgId ||
          typeof item.actorId !== "string" ||
          !item.actorId.trim() ||
          typeof item.boundRealmId !== "string" ||
          !item.boundRealmId ||
          typeof item.homeRealmId !== "string" ||
          !item.homeRealmId ||
          !isValidEpochMs(item.lastSeenMs)
        ) {
          continue;
        }
        if (
          item.authKind !== undefined &&
          item.authKind !== "cookie" &&
          item.authKind !== "bearer"
        ) {
          continue;
        }
        const restoredAuthKind: PulseAuthKind =
          item.authKind === "cookie" ? "cookie" : "bearer";
        const isCookie = restoredAuthKind === "cookie";
        const restoredSessionTag =
          typeof item.sessionTag === "string" && item.sessionTag.length > 0
            ? item.sessionTag
            : "default";
        if (restoredSessionTag.startsWith("~derived:")) {
          continue;
        }

        // Strict structural identity verification: principalNamespace MUST match
        // `buildPrincipalNamespace`: `${orgId}\0${actorId}\0${tokenId}\0${authKind}`
        // and compositeKey MUST match `${principalNamespace}\0${sessionTag}`.
        const nsParts = item.principalNamespace.split("\0");
        const nsTokenId = nsParts[2] ?? "";
        if (
          nsParts.length !== 4 ||
          nsParts[0] !== item.orgId ||
          nsParts[1] !== item.actorId ||
          !nsTokenId ||
          nsParts[3] !== restoredAuthKind ||
          item.compositeKey !== `${item.principalNamespace}\0${restoredSessionTag}`
        ) {
          continue;
        }
        if (
          item.actorKind !== "human" &&
          item.actorKind !== "agent" &&
          item.actorKind !== "system"
        ) {
          continue;
        }
        const restoredActorKind = item.actorKind;

        const effectiveHomeRealmId = isCookie
          ? item.boundRealmId
          : item.homeRealmId;

        let dbScope: {
          scope: AccessScope;
          diveScope: AccessScope;
          ledgerSet: Set<string>;
          driveSet: Set<string>;
          seabedSet: Set<string>;
          diveSeabedSet: Set<string>;
        } | null = null;
        let verifiedOrg: ReturnType<DbPort["getOrg"]> = null;
        let verifiedWriteScope: "self" | "subtree" = "self";
        let verifiedActorRole: "admin" | "member" = "member";
        if (db) {
          const org = getCachedOrg(item.orgId);
          if (!org) continue;
          verifiedOrg = org;
          const boundRealm = realmById.get(item.boundRealmId);
          const homeRealm = realmById.get(effectiveHomeRealmId);
          if (
            !boundRealm ||
            boundRealm.orgId !== item.orgId ||
            !homeRealm ||
            homeRealm.orgId !== item.orgId
          ) {
            continue;
          }
          if (db.isActorDisabled(item.orgId, item.actorId)) {
            continue;
          }
          const actorIdentities = db.listIdentitiesByActor(item.orgId, item.actorId);
          if (
            actorIdentities.length > 0 &&
            actorIdentities.every((id) => id.disabledAt !== null)
          ) {
            continue;
          }
          const orgRootRealmId = rootRealmIdByOrg.get(item.orgId) ?? null;
          verifiedActorRole =
            db.getActor(item.orgId, item.actorId)?.role ?? "member";
          if (nsTokenId !== "none") {
            const tok = db.getToken(nsTokenId);
            if (!tok) continue;
            if (
              tok.orgId !== item.orgId ||
              tok.actorId.toLowerCase() !== item.actorId.toLowerCase() ||
              tok.actorKind !== restoredActorKind ||
              tok.revokedAt !== null ||
              tok.noPulse === true
            ) {
              continue;
            }
            if (tok.expiresAt !== null) {
              const expMs = Date.parse(tok.expiresAt);
              if (!Number.isFinite(expMs) || expMs <= nowMs) {
                continue;
              }
            }
            const expectedBoundRealmId = tok.boundRealmId ?? orgRootRealmId;
            if (
              !expectedBoundRealmId ||
              expectedBoundRealmId !== item.boundRealmId
            ) {
              continue;
            }
            verifiedWriteScope = isCookie
              ? "self"
              : tok.writeScope === "subtree"
                ? "subtree"
                : "self";
          } else {
            // No-token sessions in server mode are exclusively OIDC Cookie sessions
            if (!isCookie) continue;
            const matchedIdentity = actorIdentities.find((id) => {
              if (id.disabledAt !== null) return false;
              if (id.orgId !== item.orgId) return false;
              if (id.actorId.toLowerCase() !== item.actorId.toLowerCase()) {
                return false;
              }
              if (id.actorKind !== restoredActorKind) return false;
              const expectedBoundRealmId = id.boundRealmId ?? orgRootRealmId;
              return Boolean(
                expectedBoundRealmId &&
                  expectedBoundRealmId === item.boundRealmId,
              );
            });
            if (!matchedIdentity) continue;
          }

          if (!isCookie) {
            const homeWriteAccess = resolveWriteAccess({
              realms: allRealms,
              mounts: allMounts,
              actor: {
                id: item.actorId,
                kind: restoredActorKind,
                role: verifiedActorRole,
              },
              viewerRealmId: item.boundRealmId,
              targetRealmId: effectiveHomeRealmId,
              assetKind: "ledger",
              orgPolicy: org.policy,
              writeScope: verifiedWriteScope,
              category: "content",
            });
            if (homeWriteAccess !== "write") {
              continue;
            }
          }

          dbScope = getCachedScope(item.orgId, item.boundRealmId, org.policy);
        }

        const restoredTurnPhase: TurnPhase =
          !isCookie &&
          (item.turnPhase === "in_turn" || item.turnPhase === "turn_ended")
            ? item.turnPhase
            : "none";
        const restoredTrailTtlMs =
          restoredTurnPhase === "turn_ended"
            ? TURN_ENDED_EVICT_MS
            : STALE_EVICT_MS;

        // Re-key trailBuckets strictly by canonical `${realmId}\0${assetClass}\0${w|r}` (never trusting raw JSON keys)
        const trailBuckets: Record<string, StoredTrailItem[]> =
          Object.create(null);
        const seabedActivityRealmIds = new Set<string>();
        const rawTrailBuckets = item.trailBuckets;
        if (
          rawTrailBuckets &&
          typeof rawTrailBuckets === "object" &&
          !Array.isArray(rawTrailBuckets)
        ) {
          for (const rawList of Object.values(rawTrailBuckets)) {
            if (!Array.isArray(rawList)) continue;
            for (const rawItem of rawList) {
              const parsedItem = sanitizeTrailItemFromSnapshot(rawItem);
              if (!parsedItem) continue;
              if (parsedItem.assetClass === "seabed") {
                seabedActivityRealmIds.add(parsedItem.realmId);
              }
              if (this.driveFrozen && parsedItem.assetClass === "drive") continue;
              if (nowMs - parsedItem.atMs > restoredTrailTtlMs) continue;
              if (db && dbScope && verifiedOrg) {
                const tiRealm = realmById.get(parsedItem.realmId);
                if (!tiRealm || tiRealm.orgId !== item.orgId) continue;
                const tiWritable =
                  resolveWriteAccess({
                    realms: allRealms,
                    mounts: allMounts,
                    actor: {
                      id: item.actorId,
                      kind: restoredActorKind,
                      role: verifiedActorRole,
                    },
                    viewerRealmId: item.boundRealmId,
                    targetRealmId: parsedItem.realmId,
                    assetKind: parsedItem.assetClass,
                    orgPolicy: verifiedOrg.policy,
                    writeScope: verifiedWriteScope,
                    category: "content",
                  }) === "write";
                const isWriteItem = isWriteActionKind(parsedItem.kind);
                const authorized =
                  parsedItem.assetClass === "drive"
                    ? !this.driveFrozen && dbScope.driveSet.has(parsedItem.realmId)
                    : parsedItem.assetClass === "seabed"
                      ? dbScope.ledgerSet.has(parsedItem.realmId) &&
                        (isWriteItem
                          ? tiWritable
                          : dbScope.diveSeabedSet.has(parsedItem.realmId))
                      : dbScope.ledgerSet.has(parsedItem.realmId);
                if (!authorized) continue;
                parsedItem.inWriteScope = tiWritable;
              }
              const canonicalKey = trailBucketKey(
                parsedItem.realmId,
                parsedItem.assetClass,
                isWriteActionKind(parsedItem.kind),
              );
              const list = trailBuckets[canonicalKey] ?? [];
              list.push(parsedItem);
              trailBuckets[canonicalKey] = list;
            }
          }
          for (const [bKey, list] of Object.entries(trailBuckets)) {
            list.sort((a, b) => b.atMs - a.atMs);
            trailBuckets[bKey] = list.slice(0, MAX_TRAIL_ITEMS);
          }
        }

        // Re-key lastWriteBuckets strictly by canonical `${realmId}\0${assetClass}`
        const lastWriteBuckets: Record<string, StoredTrailItem> =
          Object.create(null);
        const rawLastWriteBuckets = item.lastWriteBuckets;
        if (
          rawLastWriteBuckets &&
          typeof rawLastWriteBuckets === "object" &&
          !Array.isArray(rawLastWriteBuckets)
        ) {
          for (const rawLw of Object.values(rawLastWriteBuckets)) {
            const parsedLw = sanitizeTrailItemFromSnapshot(rawLw);
            if (!parsedLw || !isWriteActionKind(parsedLw.kind)) continue;
            if (parsedLw.assetClass === "seabed") {
              seabedActivityRealmIds.add(parsedLw.realmId);
            }
            if (this.driveFrozen && parsedLw.assetClass === "drive") continue;
            if (nowMs - parsedLw.atMs > restoredTrailTtlMs) continue;
            if (db && dbScope && verifiedOrg) {
              const lwRealm = realmById.get(parsedLw.realmId);
              const realmAuthorized =
                lwRealm !== undefined &&
                lwRealm.orgId === item.orgId &&
                (parsedLw.assetClass === "drive"
                  ? !this.driveFrozen && dbScope.driveSet.has(parsedLw.realmId)
                  : dbScope.ledgerSet.has(parsedLw.realmId));
              const writable =
                realmAuthorized &&
                resolveWriteAccess({
                  realms: allRealms,
                  mounts: allMounts,
                  actor: {
                    id: item.actorId,
                    kind: restoredActorKind,
                    role: verifiedActorRole,
                  },
                  viewerRealmId: item.boundRealmId,
                  targetRealmId: parsedLw.realmId,
                  assetKind: parsedLw.assetClass,
                  orgPolicy: verifiedOrg.policy,
                  writeScope: verifiedWriteScope,
                  category: "content",
                }) === "write";
              if (!writable) continue;
              parsedLw.inWriteScope = true;
            }
            const canonicalLwKey = writeBucketKey(
              parsedLw.realmId,
              parsedLw.assetClass,
            );
            const prev = lastWriteBuckets[canonicalLwKey];
            if (!prev || parsedLw.atMs > prev.atMs) {
              lastWriteBuckets[canonicalLwKey] = parsedLw;
            }
          }
        }

        const safeNote =
          !isCookie && typeof item.note === "string"
            ? sanitizePulseNoteText(item.note)
            : null;
        let restoredCursor = sanitizeCursorFromSnapshot(item.cursor);
        if (
          restoredCursor &&
          !isSeabedIsolatedSnapshot &&
          restoredCursor.assetClass === "ledger" &&
          !restoredCursor.targetRef &&
          (!isCookie || seabedActivityRealmIds.has(restoredCursor.realmId))
        ) {
          // Pre-v0.9.7 snapshots tagged confidential raw reads as ledger cursors without targetRef;
          // discard ambiguous legacy targetless cursors fail-closed so seabed realm/timestamps never leak.
          restoredCursor = null;
        }
        if (restoredCursor && this.driveFrozen) {
          if (
            restoredCursor.assetClass === "drive" ||
            (restoredCursor.targetRef && /^file:/i.test(restoredCursor.targetRef))
          ) {
            restoredCursor = null;
          }
        }
        if (restoredCursor && db && dbScope && verifiedOrg) {
          const cursorRealm = realmById.get(restoredCursor.realmId);
          if (!cursorRealm || cursorRealm.orgId !== item.orgId) {
            restoredCursor = null;
          } else {
            const cursorSeabedSet = !isCookie
              ? dbScope.diveSeabedSet
              : dbScope.seabedSet;
            const cursorScope =
              !isCookie && restoredCursor.assetClass === "seabed"
                ? dbScope.diveScope
                : dbScope.scope;
            const cursorReadable =
              restoredCursor.assetClass === "drive"
                ? !this.driveFrozen && dbScope.driveSet.has(restoredCursor.realmId)
                : restoredCursor.assetClass === "seabed"
                  ? dbScope.ledgerSet.has(restoredCursor.realmId) &&
                    cursorSeabedSet.has(restoredCursor.realmId)
                  : dbScope.ledgerSet.has(restoredCursor.realmId);
            if (!cursorReadable) {
              restoredCursor = null;
            } else {
              restoredCursor.inWriteScope =
                !isCookie &&
                resolveWriteAccess({
                  realms: allRealms,
                  mounts: allMounts,
                  actor: {
                    id: item.actorId,
                    kind: restoredActorKind,
                    role: verifiedActorRole,
                  },
                  viewerRealmId: item.boundRealmId,
                  targetRealmId: restoredCursor.realmId,
                  assetKind: restoredCursor.assetClass,
                  orgPolicy: verifiedOrg.policy,
                  writeScope: verifiedWriteScope,
                  category: "content",
                }) === "write";
              if (restoredCursor.targetRef) {
                let validated: {
                  targetRef: string;
                  assetClass: PulseAssetClass;
                } | null = null;
                const filePrefixMatch = /^file:(.+)$/i.exec(
                  restoredCursor.targetRef,
                );
                if (filePrefixMatch) {
                  if (!this.driveFrozen) {
                    if (dbScope.driveSet.has(restoredCursor.realmId)) {
                      const candidate = filePrefixMatch[1]!.trim().toLowerCase();
                      const baseMap = getRealmDriveBaseNames(restoredCursor.realmId);
                      const matchedBase = baseMap.get(candidate);
                      if (matchedBase) {
                        const canonical = sanitizeTargetRef(`file:${matchedBase}`);
                        if (canonical) {
                          validated = { targetRef: canonical, assetClass: "drive" };
                        }
                      }
                    }
                    if (!validated) {
                      validated = resolveCookieCursorRefForRealm({
                        db,
                        orgId: item.orgId,
                        realms: allRealms,
                        mounts: allMounts,
                        actor: {
                          id: item.actorId,
                          kind: restoredActorKind,
                          role: verifiedActorRole,
                        },
                        viewerRealmId: item.boundRealmId,
                        scope: cursorScope,
                        targetRealmId: restoredCursor.realmId,
                        rawRef: restoredCursor.targetRef,
                        driveFrozen: this.driveFrozen,
                      });
                    }
                  }
                } else {
                  validated = resolveCookieCursorRefForRealm({
                    db,
                    orgId: item.orgId,
                    realms: allRealms,
                    mounts: allMounts,
                    actor: {
                      id: item.actorId,
                      kind: restoredActorKind,
                      role: verifiedActorRole,
                    },
                    viewerRealmId: item.boundRealmId,
                    scope: cursorScope,
                    targetRealmId: restoredCursor.realmId,
                    rawRef: restoredCursor.targetRef,
                    driveFrozen: this.driveFrozen,
                  });
                }

                if (validated) {
                  const mergedClass = mergePulseAssetClass(
                    restoredCursor.assetClass,
                    validated.assetClass,
                  );
                  if (
                    mergedClass === "DROP" ||
                    (restoredCursor.assetClass !== "ledger" &&
                      validated.assetClass !== restoredCursor.assetClass)
                  ) {
                    restoredCursor = null;
                  } else {
                    restoredCursor = {
                      ...restoredCursor,
                      targetRef: validated.targetRef,
                      assetClass: mergedClass,
                    };
                  }
                } else if (restoredCursor.assetClass === "seabed") {
                  // Preserve seabed assetClass on failed target validation (e.g. offline redaction);
                  // NEVER downgrade seabed cursors to ledger.
                  if (
                    dbScope.ledgerSet.has(restoredCursor.realmId) &&
                    cursorSeabedSet.has(restoredCursor.realmId)
                  ) {
                    const { targetRef: _omit, ...restCursor } = restoredCursor;
                    restoredCursor = {
                      ...restCursor,
                      assetClass: "seabed",
                    };
                  } else {
                    restoredCursor = null;
                  }
                } else if (restoredCursor.assetClass === "drive") {
                  if (!this.driveFrozen && dbScope.driveSet.has(restoredCursor.realmId)) {
                    const { targetRef: _omit, ...restCursor } = restoredCursor;
                    restoredCursor = {
                      ...restCursor,
                      assetClass: "drive",
                    };
                  } else {
                    restoredCursor = null;
                  }
                } else if (dbScope.ledgerSet.has(restoredCursor.realmId)) {
                  const { targetRef: _omit, ...restCursor } = restoredCursor;
                  restoredCursor = {
                    ...restCursor,
                    assetClass: "ledger",
                  };
                } else {
                  restoredCursor = null;
                }
              }
            }
          }
        }
        const restoredLastCursorSeq =
          typeof item.lastCursorSeq === "number" &&
          Number.isSafeInteger(item.lastCursorSeq) &&
          item.lastCursorSeq >= 0
            ? item.lastCursorSeq
            : 0;
        const restoredFocus =
          !isCookie && Array.isArray(item.focus)
            ? item.focus
                .filter((x): x is string => typeof x === "string")
                .map((x) => sanitizeFocusItem(x))
                .filter((x): x is string => x !== null)
                .slice(0, MAX_FOCUS_REFS)
            : [];
        const restoredDeclaredKeys = isCookie
          ? []
          : sanitizeStoredKeysFromSnapshot(item.declaredKeys);
        const hasRestoredLedgerHomeWrite = Object.values(lastWriteBuckets).some(
          (lw) =>
            lw.assetClass === "ledger" &&
            lw.realmId === effectiveHomeRealmId &&
            nowMs - lw.atMs <= restoredTrailTtlMs,
        );
        const hasExplicitWorkingProvenance =
          !isCookie &&
          item.declaredMode === "working" &&
          isSeabedIsolatedSnapshot &&
          item.declaredModeExplicit === true;
        const restoredDeclaredMode: PulseMode =
          !isCookie &&
          item.declaredMode === "working" &&
          (hasExplicitWorkingProvenance || hasRestoredLedgerHomeWrite)
            ? "working"
            : "observing";
        const downgradedTaintedWorking =
          !isCookie &&
          item.declaredMode === "working" &&
          restoredDeclaredMode === "observing";
        const hasOtherSubstantiveIntent =
          safeNote !== null ||
          restoredFocus.length > 0 ||
          restoredDeclaredKeys.length > 0 ||
          restoredTurnPhase === "turn_ended";
        const effectiveRestoredTurnPhase: TurnPhase =
          downgradedTaintedWorking && !hasOtherSubstantiveIntent
            ? "none"
            : restoredTurnPhase;
        const effectiveRestoredDeclaredMs =
          !isCookie &&
          isValidEpochMs(item.declaredMs) &&
          !(downgradedTaintedWorking && !hasOtherSubstantiveIntent)
            ? item.declaredMs
            : null;
        const restored: StoredPulse = {
          compositeKey: item.compositeKey,
          principalNamespace: item.principalNamespace,
          sessionTag: restoredSessionTag,
          parentSessionTag:
            !isCookie && typeof item.parentSessionTag === "string"
              ? item.parentSessionTag
              : null,
          externalSessionId: this.toExternalSessionId(item.compositeKey),
          orgId: item.orgId,
          boundRealmId: item.boundRealmId,
          authKind: restoredAuthKind,
          homeRealmId: effectiveHomeRealmId,
          cursor: restoredCursor,
          lastCursorSeq: restoredLastCursorSeq,
          actorId: item.actorId,
          actorDisplayName: sanitizeActorDisplayName(
            typeof item.actorDisplayName === "string"
              ? item.actorDisplayName
              : null,
          ),
          actorKind: restoredActorKind,
          clientHint: isCookie ? "browser" : sanitizeClientHint(item.clientHint),
          focus: restoredFocus,
          declaredKeys: restoredDeclaredKeys,
          note: safeNote,
          declaredMs: effectiveRestoredDeclaredMs,
          intentSeenMs:
            !isCookie && isValidEpochMs(item.intentSeenMs)
              ? item.intentSeenMs
              : null,
          declaredMode: restoredDeclaredMode,
          declaredModeExplicit: hasExplicitWorkingProvenance,
          trailBuckets,
          lastWriteBuckets,
          source:
            item.source === "observed" ||
            item.source === "hook" ||
            item.source === "host" ||
            item.source === "declared"
              ? item.source
              : "declared",
          turnPhase: effectiveRestoredTurnPhase,
          turnEndedMs:
            !isCookie && isValidEpochMs(item.turnEndedMs)
              ? item.turnEndedMs
              : null,
          heartbeat: Boolean(item.heartbeat),
          lastSeenMs: item.lastSeenMs,
        };
        if (this.isExpired(restored, nowMs)) continue;
        this.enforceCapacity(
          restored.compositeKey,
          restored.principalNamespace,
          nowMs,
          isCookie,
          countTrailItemsInBuckets(restored.trailBuckets),
        );
        this.entries.set(restored.compositeKey, restored);
        loaded += 1;
      }
      return loaded;
    } catch {
      return 0;
    }
  }

  /** Test helper / diagnostics */
  size(): number {
    return this.entries.size;
  }
}
