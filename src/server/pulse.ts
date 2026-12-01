import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveVisibleRealm } from "../engine/objects.js";
import {
  parseRefSyntax,
  resolveFileRef,
  type ParsedRef,
} from "../engine/refs.js";
import { sanitizeRealmsForScope } from "../engine/visibility.js";
import { normalizeAlias } from "../format/inactive-badges.js";
import {
  effectiveWriteScope,
  resolveAccessScope,
  resolveWriteAccess,
} from "../policy.js";
import type { DbPort } from "../ports.js";
import {
  MindError,
  type AccessScope,
  type ActivePeerSummary,
  type MindObject,
  type Principal,
  type PulseActionDetail,
  type PulseActionKind,
  type PulseAssetClass,
  type PulseEventKind,
  type PulseMode,
  type PulseSessionState,
  type PulseSource,
  type PulseTrailItem,
  type Realm,
} from "../types.js";
import {
  cleanSingleLineText,
  getPulseActionMeta,
  isCredentialLikeText,
  isKnownPulseActionOp,
  MAX_ACTIVITY_CHARS,
  MAX_TARGET_REF_CHARS,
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

export { MAX_ACTIVITY_CHARS, sanitizeObservedActivity };
export type { PulseAssetClass };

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
export const PULSE_SNAPSHOT_VERSION = 3;
export const MAX_SESSION_TAG_CHARS = 64;
export const MAX_CLIENT_HINT_CHARS = 32;
export const MAX_ACTOR_DISPLAY_NAME_CHARS = 80;
export const MAX_TOTAL_SESSIONS = 4_096;
export const ONLINE_WINDOW_MS = 90_000;
export const SILENT_WINDOW_MS = 5 * 60_000;
export const ACTIVE_PEER_WINDOW_MS = 15 * 60_000;
export const STALE_EVICT_MS = 45 * 60_000;
export const TURN_ENDED_EVICT_MS = 24 * 60 * 60_000;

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

interface StoredTrailItem {
  realmId: string;
  assetClass: PulseAssetClass;
  atMs: number;
  kind: PulseActionKind;
  summary: string;
  detail?: PulseActionDetail;
  keys: StoredPulseKey[];
  targetRef?: string;
}

interface StoredPulse {
  compositeKey: string;
  principalNamespace: string;
  sessionTag: string;
  parentSessionTag: string | null;
  externalSessionId: string;
  orgId: string;
  /** Anchored home realm (set by declare or initial writable observe; never moved by subsequent observe) */
  homeRealmId: string;
  /** Most recent writable navigation realm (e.g. show <realm>), used only when no trail/declared action exists */
  lastNavRealmId: string | null;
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
  /** Mode declared on homeRealmId */
  declaredMode: PulseMode;
  /** Up to MAX_TRAIL_ITEMS most recent substantive actions, newest first, each tagged with its writable realmId */
  trail: StoredTrailItem[];
  /** Pinned latest substantive write/mutation action (never evicted by reads or navigation) */
  lastWrite: StoredTrailItem | null;
  source: PulseSource;
  turnPhase: TurnPhase;
  turnEndedMs: number | null;
  heartbeat: boolean;
  lastSeenMs: number;
}

type SnapshotStoredPulse = Omit<
  StoredPulse,
  "externalSessionId" | "actorDisplayName"
> & {
  actorDisplayName?: string | null;
};

interface SnapshotPayload {
  version: typeof PULSE_SNAPSHOT_VERSION;
  savedAt: string;
  entries: SnapshotStoredPulse[];
}

export function sanitizeActorDisplayName(raw?: string | null): string | null {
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

export function sanitizeClientHint(raw?: string | null): string | null {
  if (!raw) return null;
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
export function sanitizePulseNoteText(raw?: string | null): string | null {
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
export function sanitizePulseHeaderNote(raw?: string | null): string | null {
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

function sanitizeFocusItem(raw?: string | null): string | null {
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

function sanitizeTargetRef(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const rawStr = String(raw);
  const cleaned = stripLoneSurrogates(rawStr)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(UNICODE_CTRL_AND_BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > MAX_TARGET_REF_CHARS) return undefined;
  if (isCredentialLikeText(rawStr) || isCredentialLikeText(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function hasRawDetailDriveMarker(val: unknown, depth = 0): boolean {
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
    return Object.entries(val as Record<string, unknown>).some(
      ([k, el]) =>
        hasRawDetailDriveMarker(k, depth + 1) ||
        hasRawDetailDriveMarker(el, depth + 1),
    );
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

  let kind = rec.kind as PulseActionKind;
  let assetClass: PulseAssetClass =
    rec.assetClass === "drive" ? "drive" : "ledger";
  let summary: string | null = null;
  let detail: PulseActionDetail | undefined;
  let rawDetailHasDriveMarker = false;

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
    rawDetailHasDriveMarker = hasRawDetailDriveMarker(
      rec.detail as Record<string, unknown>,
    );
    if (isKnownPulseActionOp(rec.detail)) {
      const settled = settlePulseAction(rec.detail);
      if (!settled) return null;
      detail = settled.detail;
      summary = settled.summary;
      kind = settled.actionKind;
      assetClass = settled.assetClass;
    } else {
      // Valid future snake_case op (forward-compat): preserve drive provenance before stripping detail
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
  const keys = sanitizeStoredKeysFromSnapshot(rec.keys);
  const targetRef = sanitizeTargetRef(
    typeof rec.targetRef === "string" ? rec.targetRef : null,
  );
  const detailTarget =
    detail && "target" in detail && typeof detail.target === "string"
      ? detail.target
      : null;
  if (
    rawDetailHasDriveMarker ||
    (targetRef !== undefined && /^file:/i.test(targetRef)) ||
    keys.some((k) => /^file:/i.test(k.key)) ||
    (detailTarget !== null && /^file:/i.test(detailTarget)) ||
    /\bfile:/i.test(summary)
  ) {
    // Unconditional fail-closed clamp: any snapshot row carrying `file:` provenance
    // (known op, unknown future op raw detail, or legacy) MUST require drive readability.
    assetClass = "drive";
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

function normalizeSessionTagStrict(raw?: string | null): string {
  if (raw === undefined || raw === null) return "default";
  const trimmed = String(raw).trim();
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

function normalizeSessionTagSafe(raw?: string | null): string {
  if (!raw) return "default";
  const cleaned = String(raw)
    .trim()
    .replace(/[\x00-\x1f\x7f]+/g, "")
    .slice(0, MAX_SESSION_TAG_CHARS);
  return cleaned || "default";
}

function normalizeOptionalParentTag(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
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

function normalizePulseMode(raw?: string | null): PulseMode | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "observing" || raw === "working") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid pulse mode "${raw}" (expected "observing" or "working")`,
  );
}

function normalizePulseSource(raw?: string | null): PulseSource | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "observed" || raw === "hook" || raw === "host" || raw === "declared") {
    return raw;
  }
  throw new MindError(
    "INVALID_INPUT",
    `Invalid pulse source "${raw}" (expected "observed", "hook", "host", or "declared")`,
  );
}

function normalizePulseEvent(raw?: string | null): PulseEventKind | undefined {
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
    `Invalid pulse event "${raw}" (expected "turn_start", "heartbeat", "turn_end", or "session_end")`,
  );
}

function buildPrincipalNamespace(principal: Principal): string {
  // Include BOTH tokenId AND authKind because browser Cookie sessions reuse the minting Bearer tokenId
  return `${principal.orgId}\0${principal.actor.id}\0${principal.tokenId ?? "none"}\0${principal.authKind}`;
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
 * Server-side Cookie focus guard (v0.8.2 C5):
 * For browser Cookie sessions (`authKind === "cookie"`), every `focus` item must provably
 * resolve to an entity owned by `targetRealmId` (the pulse's writable landing realm).
 * Items that resolve to another realm (e.g. a descendant realm `/personal` or descendant
 * object/entry while landing on `/`) or cannot be verified as owned by `targetRealmId`
 * are silently dropped — never 403 and never persisted/broadcast.
 */
function filterCookieFocusForRealm(params: {
  db: DbPort;
  orgId: string;
  realms: Realm[];
  scope: AccessScope;
  targetRealmId: string;
  focus: ReadonlyArray<string>;
}): string[] {
  const { db, orgId, realms, scope, targetRealmId, focus } = params;
  if (focus.length === 0) return [];

  let targetRealmObjects: MindObject[] | null = null;
  let targetRealmAliases: Map<string, Set<string>> | null = null;
  const loadTargetObjects = (): {
    objects: MindObject[];
    aliasesByObjectId: Map<string, Set<string>>;
  } => {
    if (targetRealmObjects === null) {
      targetRealmObjects = db.listObjects({
        orgId,
        realmIds: [targetRealmId],
      });
      targetRealmAliases = new Map();
      if (targetRealmObjects.length > 0) {
        const aliases = db.listObjectAliases(
          targetRealmObjects.map((o) => o.id),
        );
        for (const a of aliases) {
          if (a.aliasNorm.startsWith("/")) continue;
          let set = targetRealmAliases.get(a.objectId);
          if (!set) {
            set = new Set();
            targetRealmAliases.set(a.objectId, set);
          }
          set.add(a.aliasNorm);
        }
      }
    }
    return {
      objects: targetRealmObjects,
      aliasesByObjectId: targetRealmAliases!,
    };
  };

  const kept: string[] = [];
  for (const rawItem of focus) {
    let parsed: ParsedRef;
    try {
      parsed = parseRefSyntax(rawItem);
    } catch {
      continue;
    }

    if (parsed.kind === "realm") {
      try {
        const resolved = resolveVisibleRealm({
          realms,
          orgId,
          ref: parsed.realmRef,
          scope,
        });
        if (resolved.id === targetRealmId) {
          kept.push(rawItem);
        }
      } catch {
        // Unresolvable or invisible realm (including path aliases): drop silently
      }
      continue;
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
          rec.redactedAt === null
        ) {
          kept.push(rawItem);
        }
      } else if (id.startsWith("sea_")) {
        const sea = db.getSeabedEntry(id);
        if (
          sea &&
          sea.orgId === orgId &&
          sea.realmId === targetRealmId &&
          sea.sensitivity !== "secret" &&
          sea.redactedAt === null
        ) {
          kept.push(rawItem);
        }
      } else if (id.startsWith("dist_")) {
        const dist = db.getDistillation(id);
        if (dist && dist.realmId === targetRealmId) {
          kept.push(rawItem);
        }
      }
      continue;
    }

    if (parsed.kind === "object") {
      if (parsed.objectId) {
        const obj = db.getObject(parsed.objectId);
        if (obj && obj.orgId === orgId && obj.realmId === targetRealmId) {
          kept.push(rawItem);
        }
        continue;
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
            continue;
          }
        } catch {
          continue;
        }
      }
      if (!parsed.objectKind || !parsed.objectName) {
        continue;
      }
      const kindLower = parsed.objectKind.toLowerCase();
      const nameLower = parsed.objectName.toLowerCase();
      const nameNorm = normalizeAlias(parsed.objectName);
      const { objects, aliasesByObjectId } = loadTargetObjects();
      const matchedInTarget = objects.some((o) => {
        if (o.kind.toLowerCase() !== kindLower) return false;
        if (o.name.toLowerCase() === nameLower) return true;
        if (nameNorm && normalizeAlias(o.name) === nameNorm) return true;
        const aliasSet = aliasesByObjectId.get(o.id);
        return Boolean(nameNorm && aliasSet?.has(nameNorm));
      });
      if (matchedInTarget) {
        kept.push(rawItem);
      }
      continue;
    }

    if (parsed.kind === "file") {
      try {
        const resolved = resolveFileRef({
          realms,
          orgId,
          ref: rawItem,
          scope,
        });
        if (resolved.realm.id === targetRealmId) {
          kept.push(rawItem);
        }
      } catch {
        // Drop unverified file focus
      }
    }
  }

  return kept;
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

  constructor(options?: { maxTotalSessions?: number }) {
    this.maxTotalSessions = Math.max(
      1,
      Math.floor(options?.maxTotalSessions ?? MAX_TOTAL_SESSIONS),
    );
  }

  private toExternalSessionId(compositeKey: string): string {
    const hash = crypto
      .createHmac("sha256", this.idSalt)
      .update(compositeKey, "utf8")
      .digest("hex")
      .slice(0, 16);
    return `ps_${hash}`;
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

  private isExpired(entry: StoredPulse, nowMs: number): boolean {
    const ttl =
      entry.turnPhase === "turn_ended" ? TURN_ENDED_EVICT_MS : STALE_EVICT_MS;
    return nowMs - entry.lastSeenMs > ttl;
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (this.isExpired(entry, nowMs)) {
        this.entries.delete(key);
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
    stored: StoredPulse,
    mode: PulseMode,
    ageMs: number,
  ): PulseSessionState {
    if (stored.turnPhase === "turn_ended") {
      return "turn_ended";
    }
    if (stored.turnPhase === "in_turn") {
      return ageMs <= SILENT_WINDOW_MS ? "working" : "silent";
    }
    if (stored.heartbeat && mode === "working" && ageMs <= SILENT_WINDOW_MS) {
      return "working";
    }
    return ageMs <= ACTIVE_PEER_WINDOW_MS ? "active" : "quiet";
  }

  private entryLastActionMs(entry: StoredPulse): number | null {
    let latest: number | null = null;
    for (const ts of [
      entry.trail[0]?.atMs ?? null,
      entry.lastWrite?.atMs ?? null,
      entry.declaredMs,
    ]) {
      if (ts !== null && (latest === null || ts > latest)) {
        latest = ts;
      }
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
    const hasRecentWrite =
      entry.lastWrite !== null &&
      (entry.declaredMs === null || entry.lastWrite.atMs >= entry.declaredMs);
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
  ): void {
    if (this.entries.has(incomingKey)) return;

    this.prune(nowMs);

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
   * Projects a stored pulse strictly through the viewer's ledger & drive readability
   * (`ledgerSet`, `driveSet`), using `sanitizedMap` ONLY for sanitized display realm paths
   * (e.g. `@mounted/<alias>`).
   * - Home fields (`note`, `focus`, `declaredKeys`, `declaredMs`) and navigation realm are
   *   gated strictly on `ledgerSet.has(realmId)`.
   * - Every trail item and `lastWrite` is gated on `driveSet.has(item.realmId)` when
   *   `assetClass === "drive"`, and on `ledgerSet.has(item.realmId)` otherwise.
   * - Every provenanced object key with non-null `ownerRealmId` is additionally gated on
   *   `ledgerSet.has(k.ownerRealmId)` so cross-tree ledger mounts NEVER leak ancestor objects.
   */
  private projectForViewer(
    stored: StoredPulse,
    sanitizedMap: Map<string, Realm>,
    ledgerSet: ReadonlySet<string>,
    driveSet: ReadonlySet<string>,
    nowMs: number,
  ): PulseEntry | null {
    const filterVisibleKeys = (
      storedKeys: ReadonlyArray<StoredPulseKey>,
    ): string[] => {
      const out: string[] = [];
      for (const k of storedKeys) {
        if (k.ownerRealmId !== null && !ledgerSet.has(k.ownerRealmId)) {
          continue;
        }
        out.push(k.key);
      }
      return out;
    };

    const isTrailItemReadable = (item: StoredTrailItem): boolean =>
      item.assetClass === "drive"
        ? driveSet.has(item.realmId)
        : ledgerSet.has(item.realmId);

    const homeRealm = ledgerSet.has(stored.homeRealmId)
      ? (sanitizedMap.get(stored.homeRealmId) ?? null)
      : null;
    const homeReadable = homeRealm !== null;

    const visibleTrail: PulseTrailItem[] = [];
    let newestTrailMs: number | null = null;
    for (const item of stored.trail) {
      if (!isTrailItemReadable(item)) continue;
      const itemRealm = sanitizedMap.get(item.realmId);
      if (!itemRealm) continue;
      if (newestTrailMs === null) {
        newestTrailMs = item.atMs;
      }
      visibleTrail.push({
        realmId: item.realmId,
        realmPath: itemRealm.path,
        at: new Date(item.atMs).toISOString(),
        kind: item.kind,
        summary: item.summary,
        ...(item.detail ? { detail: item.detail } : {}),
        keys: filterVisibleKeys(item.keys),
        ...(item.targetRef ? { targetRef: item.targetRef } : {}),
      });
    }

    let visibleLastWrite: PulseTrailItem | null = null;
    let visibleLastWriteMs: number | null = null;
    if (stored.lastWrite && isTrailItemReadable(stored.lastWrite)) {
      const lwRealm = sanitizedMap.get(stored.lastWrite.realmId);
      if (lwRealm) {
        visibleLastWriteMs = stored.lastWrite.atMs;
        visibleLastWrite = {
          realmId: stored.lastWrite.realmId,
          realmPath: lwRealm.path,
          at: new Date(stored.lastWrite.atMs).toISOString(),
          kind: stored.lastWrite.kind,
          summary: stored.lastWrite.summary,
          ...(stored.lastWrite.detail ? { detail: stored.lastWrite.detail } : {}),
          keys: filterVisibleKeys(stored.lastWrite.keys),
          ...(stored.lastWrite.targetRef
            ? { targetRef: stored.lastWrite.targetRef }
            : {}),
        };
      }
    }

    // Visibility gate: viewer must be able to read homeRealmId OR >= 1 trail item OR lastWrite
    if (!homeReadable && visibleTrail.length === 0 && !visibleLastWrite) {
      return null;
    }

    const visibleFocus = homeReadable ? [...stored.focus] : [];
    const visibleNote = homeReadable ? stored.note : null;
    const visibleDeclaredKeys = homeReadable
      ? filterVisibleKeys(stored.declaredKeys)
      : [];
    const visibleDeclaredMs = homeReadable ? stored.declaredMs : null;

    // Aggregate keys strictly from viewer-visible provenanced sources (feeds inFlight index!)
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

    const visibleNavRealm =
      stored.lastNavRealmId && ledgerSet.has(stored.lastNavRealmId)
        ? (sanitizedMap.get(stored.lastNavRealmId) ?? null)
        : null;

    let displayRealmId: string;
    let displayRealmPath: string;
    if (homeReadable) {
      if (
        visibleTrail.length > 0 &&
        (visibleDeclaredMs === null ||
          (newestTrailMs !== null && newestTrailMs >= visibleDeclaredMs))
      ) {
        displayRealmId = visibleTrail[0]!.realmId;
        displayRealmPath = visibleTrail[0]!.realmPath;
      } else if (visibleDeclaredMs !== null) {
        displayRealmId = stored.homeRealmId;
        displayRealmPath = homeRealm!.path;
      } else if (visibleLastWrite) {
        displayRealmId = visibleLastWrite.realmId;
        displayRealmPath = visibleLastWrite.realmPath;
      } else if (visibleNavRealm) {
        displayRealmId = visibleNavRealm.id;
        displayRealmPath = visibleNavRealm.path;
      } else {
        displayRealmId = stored.homeRealmId;
        displayRealmPath = homeRealm!.path;
      }
    } else if (visibleTrail.length > 0) {
      displayRealmId = visibleTrail[0]!.realmId;
      displayRealmPath = visibleTrail[0]!.realmPath;
    } else {
      displayRealmId = visibleLastWrite!.realmId;
      displayRealmPath = visibleLastWrite!.realmPath;
    }

    const hasRecentVisibleWrite =
      visibleLastWriteMs !== null &&
      (visibleDeclaredMs === null || visibleLastWriteMs >= visibleDeclaredMs);
    const mode: PulseMode =
      (homeReadable && stored.declaredMode === "working") ||
      hasRecentVisibleWrite
        ? "working"
        : "observing";

    const ageMs = Math.max(0, nowMs - stored.lastSeenMs);
    const { parentSessionId, rootSessionId } = this.resolveTreeLinks(stored);
    const state = this.computeSessionState(stored, mode, ageMs);
    const online =
      stored.heartbeat &&
      stored.turnPhase !== "turn_ended" &&
      ageMs <= ONLINE_WINDOW_MS;
    const active =
      state === "working" ||
      state === "active" ||
      state === "silent" ||
      (state === "turn_ended" && ageMs <= TURN_ENDED_EVICT_MS);

    return {
      sessionId: stored.externalSessionId,
      sessionTag: sanitizeExposedSessionTag(stored.sessionTag),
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
      mode,
      state,
      source: stored.source,
      turnEndedAt:
        stored.turnEndedMs !== null
          ? new Date(stored.turnEndedMs).toISOString()
          : null,
      lastSeenAt: new Date(stored.lastSeenMs).toISOString(),
      ageSeconds: Math.floor(ageMs / 1000),
      heartbeat: stored.heartbeat,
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
  declare(params: {
    db: DbPort;
    principal: Principal;
    sessionId?: string;
    parentSessionId?: string | null;
    realmRef?: string;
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
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.principal.boundRealmId,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });

    const targetRealm = params.realmRef?.trim()
      ? resolveVisibleRealm({
          realms,
          orgId: org.id,
          ref: params.realmRef.trim(),
          scope,
        })
      : realms.find((r) => r.id === params.principal.boundRealmId);
    if (!targetRealm) {
      throw new MindError("NOT_FOUND", "Bound realm not found");
    }

    // Hard security invariant: Presence follows WRITE permission (prevents tree-mode cross-branch covert channel)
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
    const sameHomeRealm = existing?.homeRealmId === targetRealm.id;

    // Server-side Cookie focus & keys guard (v0.8.2 C5 + R1 hardening): silently drop
    // cross-realm or unverified focus/keys refs for Cookie sessions (never 403, never broadcast)
    const isCookie = params.principal.authKind === "cookie";
    const safeFocus = isCookie
      ? filterCookieFocusForRealm({
          db: params.db,
          orgId: org.id,
          realms,
          scope,
          targetRealmId: targetRealm.id,
          focus,
        })
      : focus;
    const safeKeysRaw = isCookie
      ? filterCookieFocusForRealm({
          db: params.db,
          orgId: org.id,
          realms,
          scope,
          targetRealmId: targetRealm.id,
          focus: keysRaw.map((k) => String(k ?? "").trim()).filter(Boolean),
        })
      : keysRaw.map((k) => String(k ?? ""));

    // Extract deterministic keys from explicit keys, focus, and sanitized note (e.g. `meru-mind@fix/eng-42`)
    const extractedFromNote = sanitizedNote
      ? extractDeterministicKeysFromText(sanitizedNote)
      : [];
    const candidateKeys = [
      ...safeKeysRaw,
      ...safeFocus,
      ...(sanitizedNote ? [sanitizedNote.split(" · ")[0] ?? ""] : []),
      ...extractedFromNote,
    ];
    const incomingKeys = normalizeProvenancedKeys(candidateKeys);
    const replaceCookieFocusKeys =
      isCookie &&
      (params.focus !== undefined || params.keys !== undefined) &&
      safeKeysRaw.length === 0;
    const nextDeclaredKeys =
      reqEvent === "turn_start" || replaceCookieFocusKeys
        ? incomingKeys
        : sameHomeRealm && existing
          ? mergeProvenancedKeys(existing.declaredKeys, incomingKeys)
          : incomingKeys;

    // Derive monotonic turn state & mode anchored to homeRealmId
    let nextTurnPhase: TurnPhase = existing?.turnPhase ?? "none";
    let nextTurnEndedMs: number | null = existing?.turnEndedMs ?? null;
    if (reqEvent === "turn_start") {
      nextTurnPhase = "in_turn";
      nextTurnEndedMs = null;
    } else if (reqEvent === "turn_end") {
      nextTurnPhase = "turn_ended";
      nextTurnEndedMs = nowMs;
    } else if (reqEvent === "heartbeat") {
      if (nextTurnPhase !== "in_turn") {
        nextTurnPhase = "in_turn";
      }
      nextTurnEndedMs = null;
    }

    const existingWasWorking =
      existing !== undefined &&
      sameHomeRealm &&
      (existing.declaredMode === "working" ||
        (existing.lastWrite !== null &&
          existing.lastWrite.realmId === targetRealm.id));

    let nextDeclaredMode: PulseMode;
    if (reqEvent === "turn_start") {
      nextDeclaredMode = reqMode ?? "observing";
    } else if (reqEvent === "turn_end") {
      nextDeclaredMode = reqMode ?? (existingWasWorking ? "working" : (existing?.declaredMode ?? "working"));
    } else if (reqMode === "working") {
      nextDeclaredMode = "working";
    } else if (existingWasWorking && reqMode !== "observing") {
      // Monotonic during an active turn: heartbeats never downgrade `working` back to `observing`
      nextDeclaredMode = "working";
    } else {
      nextDeclaredMode = reqMode ?? (existing && sameHomeRealm ? existing.declaredMode : "observing");
    }

    const nextSource: PulseSource =
      reqSource ??
      (reqEvent ? "hook" : existing?.source && existing.source !== "observed" ? existing.source : "declared");

    this.enforceCapacity(compositeKey, principalNamespace, nowMs);

    const clientHint =
      params.clientHint !== undefined
        ? sanitizeClientHint(params.clientHint)
        : (existing?.clientHint ?? null);

    const retainedExistingFocus =
      sameHomeRealm && existing
        ? isCookie
          ? filterCookieFocusForRealm({
              db: params.db,
              orgId: org.id,
              realms,
              scope,
              targetRealmId: targetRealm.id,
              focus: existing.focus,
            })
          : [...existing.focus]
        : [];
    const nextFocus =
      params.focus !== undefined ? safeFocus : retainedExistingFocus;
    const nextNote =
      params.note !== undefined
        ? sanitizedNote
        : sameHomeRealm
          ? (existing?.note ?? null)
          : null;

    const isLifecycleEvent = reqEvent === "turn_start" || reqEvent === "turn_end";
    const fieldsChanged =
      !existing ||
      !sameHomeRealm ||
      existing.note !== nextNote ||
      !arraysEqual(existing.focus, nextFocus) ||
      !sameStoredKeySet(existing.declaredKeys, nextDeclaredKeys) ||
      existing.declaredMode !== nextDeclaredMode;
    const hasSubstantiveDeclaration =
      nextNote !== null ||
      nextFocus.length > 0 ||
      nextDeclaredKeys.length > 0 ||
      isLifecycleEvent ||
      nextDeclaredMode === "working";
    // Keepalive heartbeats with unchanged note/focus/keys/mode refresh `lastSeenMs` ONLY
    // without advancing `declaredMs` (preserving `lastActionAt` ranking and cross-realm `workingRoots`).
    const declarationChanged =
      fieldsChanged ||
      isLifecycleEvent ||
      (reqEvent !== "heartbeat" && existing.declaredMs === null);
    const nextDeclaredMs = hasSubstantiveDeclaration
      ? declarationChanged
        ? nowMs
        : (existing?.declaredMs ?? null)
      : sameHomeRealm
        ? (existing?.declaredMs ?? null)
        : null;

    const stored: StoredPulse = {
      compositeKey,
      principalNamespace,
      sessionTag: normalizedTag,
      parentSessionTag:
        params.parentSessionId !== undefined
          ? parentSessionTag
          : (existing?.parentSessionTag ?? null),
      externalSessionId,
      orgId: org.id,
      homeRealmId: targetRealm.id,
      lastNavRealmId: sameHomeRealm ? (existing?.lastNavRealmId ?? null) : null,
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
      declaredMode: nextDeclaredMode,
      trail: existing ? [...existing.trail] : [],
      lastWrite: existing?.lastWrite ?? null,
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
    const selfEntry = this.projectForViewer(
      stored,
      sanitizedMap,
      ledgerSet,
      driveSet,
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
   * Never throws into caller flows; enforces write-permission invariant so reading a shared ancestor
   * or @mounted realm in `tree` mode NEVER publishes presence, keys, or activity to siblings.
   *
   * Home realm fields (`note`, `focus`, `declaredKeys`, `declaredMs`) stay permanently anchored
   * to `homeRealmId` and NEVER drift on passive observation in another realm.
   * Navigation calls (omitting `actionKind` and `activity`) refresh liveness (`lastSeenMs`) ONLY
   * and NEVER push into `trail` or evict pinned `lastWrite`.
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
    mode?: PulseMode;
    /** Optional decoded intent note from `X-Meru-Pulse-Note` (anchored strictly to Home Realm) */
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

    const normalizedTag = normalizeSessionTagSafe(params.sessionTag);
    const { principalNamespace, compositeKey, externalSessionId } = this.buildKey(
      params.principal,
      normalizedTag,
    );
    const existing = this.entries.get(compositeKey);
    const safeHeaderNote = sanitizePulseNoteText(params.pulseNote);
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
      (params.activity
        ? params.mode === "working"
          ? "write"
          : "read"
        : null);

    // Navigation / liveness-only observations (tree, ls, show <realm>) without an explicit
    // pulseNote refresh existing sessions ONLY and NEVER create brand-new empty shell rows.
    if (inferredActionKind === null && !safeHeaderNote && !existing) {
      return;
    }

    let resolvedTargetRealmId: string | null = params.realmId ?? null;
    if (!resolvedTargetRealmId && params.realmRef?.trim()) {
      try {
        const scope = resolveAccessScope({
          realms,
          mounts,
          viewerRealmId: params.principal.boundRealmId,
          orgPolicy: org.policy,
          includeDescendantSeabed: false,
        });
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

    const writeScope = effectiveWriteScope(params.principal);
    const itemAssetClass: PulseAssetClass =
      settledAction?.assetClass ??
      rawActionMeta?.assetClass ??
      (params.assetClass === "drive" ? "drive" : "ledger");
    const effectiveMode: PulseMode | undefined =
      settledAction?.mode ?? params.mode;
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

    const writableTargetRealmId = isWritable(resolvedTargetRealmId, itemAssetClass)
      ? resolvedTargetRealmId
      : null;

    // Home realm is anchored: never move an existing session's homeRealmId on passive observation.
    // When a brand-new session carries X-Meru-Pulse-Note, anchor homeRealmId to the principal's
    // bound realm so dispatcher-injected task intent consistently lives at the principal's home.
    let homeRealmId: string | null = null;
    if (existing && realmById.has(existing.homeRealmId)) {
      homeRealmId = existing.homeRealmId;
    } else if (safeHeaderNote && isWritable(params.principal.boundRealmId)) {
      homeRealmId = params.principal.boundRealmId;
    } else if (writableTargetRealmId) {
      homeRealmId = writableTargetRealmId;
    } else if (isWritable(params.principal.boundRealmId)) {
      homeRealmId = params.principal.boundRealmId;
    }
    if (!homeRealmId) return;

    let nextTrail = existing ? [...existing.trail] : [];
    let nextLastWrite = existing?.lastWrite ?? null;
    let nextLastNavRealmId = existing?.lastNavRealmId ?? null;

    if (inferredActionKind === null) {
      // Navigation / liveness-only observation (tree, ls, show <realm>)
      if (writableTargetRealmId) {
        nextLastNavRealmId = writableTargetRealmId;
      }
    } else if (writableTargetRealmId) {
      // Substantive action in a writable realm: record with explicit realm & assetClass provenance
      const safeSummary = hasStructuredAction
        ? (settledAction?.summary ?? null)
        : (sanitizeObservedActivity(params.activity) ??
          sanitizeObservedActivity(params.fallbackActivity));
      if (safeSummary) {
        const itemKeys = params.keys?.length
          ? normalizeProvenancedKeys(params.keys)
          : [];
        const targetRef = sanitizeTargetRef(params.targetRef);
        const trailItem: StoredTrailItem = {
          realmId: writableTargetRealmId,
          assetClass: itemAssetClass,
          atMs: nowMs,
          kind: inferredActionKind,
          summary: safeSummary,
          ...(settledAction ? { detail: settledAction.detail } : {}),
          keys: itemKeys,
          ...(targetRef ? { targetRef } : {}),
        };
        nextTrail = [trailItem, ...nextTrail].slice(0, MAX_TRAIL_ITEMS);
        if (isWriteActionKind(inferredActionKind) || effectiveMode === "working") {
          nextLastWrite = trailItem;
        }
      }
    }

    let nextNote = existing ? existing.note : null;
    let nextDeclaredKeys = existing ? [...existing.declaredKeys] : [];
    let nextDeclaredMs = existing ? existing.declaredMs : null;

    if (safeHeaderNote && isWritable(homeRealmId)) {
      const extracted = extractDeterministicKeysFromText(safeHeaderNote);
      const headerKeys = normalizeProvenancedKeys([
        safeHeaderNote.split(" · ")[0] ?? "",
        ...extracted,
      ]);
      const noteChanged = existing?.note !== safeHeaderNote;
      nextNote = safeHeaderNote;
      nextDeclaredKeys = mergeProvenancedKeys(nextDeclaredKeys, headerKeys);
      if (noteChanged || nextDeclaredMs === null) {
        nextDeclaredMs = nowMs;
      }
    }

    const nextParentTag =
      params.parentSessionTag?.trim()
        ? normalizeSessionTagSafe(params.parentSessionTag)
        : (existing?.parentSessionTag ?? null);

    this.enforceCapacity(compositeKey, principalNamespace, nowMs);

    const sanitizedHint = sanitizeClientHint(params.clientHint);
    const stored: StoredPulse = {
      compositeKey,
      principalNamespace,
      sessionTag: normalizedTag,
      parentSessionTag: nextParentTag,
      externalSessionId,
      orgId: org.id,
      homeRealmId,
      lastNavRealmId: nextLastNavRealmId,
      actorId: params.principal.actor.id,
      actorDisplayName: sanitizeActorDisplayName(
        params.principal.actor.displayName ?? null,
      ),
      actorKind: params.principal.actor.kind,
      clientHint: sanitizedHint ?? existing?.clientHint ?? null,
      focus: existing ? [...existing.focus] : [],
      declaredKeys: nextDeclaredKeys,
      note: nextNote,
      declaredMs: nextDeclaredMs,
      declaredMode: existing ? existing.declaredMode : "observing",
      trail: nextTrail,
      lastWrite: nextLastWrite,
      source: existing?.source ?? "observed",
      turnPhase:
        existing?.turnPhase === "turn_ended" ? "in_turn" : (existing?.turnPhase ?? "none"),
      turnEndedMs: null,
      heartbeat: existing?.heartbeat ?? false,
      lastSeenMs: nowMs,
    };
    this.entries.set(compositeKey, stored);
  }

  /**
   * Lists visible pulses strictly filtered per viewer via `sanitizeRealmsForScope`
   * so hidden ancestor paths under `@mounted/<alias>` and unreadable child realms
   * NEVER leak titles, notes, focus, keys, or trail items.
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

    const out: PulseEntry[] = [];
    for (const stored of this.entries.values()) {
      if (stored.orgId !== org.id) continue;
      const projected = this.projectForViewer(
        stored,
        sanitizedMap,
        ledgerSet,
        driveSet,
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

      const nextTrail = entry.trail.filter((item) => !matchesTrail(item));
      if (nextTrail.length !== entry.trail.length) {
        purgedCount += entry.trail.length - nextTrail.length;
        changed = true;
      }

      let nextLastWrite = entry.lastWrite;
      if (nextLastWrite && matchesTrail(nextLastWrite)) {
        nextLastWrite = null;
        purgedCount += 1;
        changed = true;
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

      if (changed) {
        this.entries.set(compositeKey, {
          ...entry,
          trail: nextTrail,
          lastWrite: nextLastWrite,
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
    const entries = Array.from(this.entries.values())
      .filter((entry) => !entry.sessionTag.startsWith("~derived:"))
      .map(({ externalSessionId: _omit, ...rest }) => rest);
    const payload: SnapshotPayload = {
      version: PULSE_SNAPSHOT_VERSION,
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
   * Reloads non-expired sessions from a previous clean shutdown snapshot (v3 only).
   * Silently discards missing, corrupt, or older-version snapshots (disposable telemetry only).
   */
  loadSnapshot(filePath: string, nowMs = Date.now()): number {
    try {
      if (!fs.existsSync(filePath)) return 0;
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SnapshotPayload>;
      if (parsed.version !== PULSE_SNAPSHOT_VERSION || !Array.isArray(parsed.entries)) {
        return 0;
      }
      let loaded = 0;
      for (const item of parsed.entries) {
        if (
          !item ||
          typeof item.compositeKey !== "string" ||
          typeof item.principalNamespace !== "string" ||
          typeof item.orgId !== "string" ||
          typeof item.homeRealmId !== "string" ||
          !item.homeRealmId ||
          !isValidEpochMs(item.lastSeenMs)
        ) {
          continue;
        }
        const restoredSessionTag =
          typeof item.sessionTag === "string" ? item.sessionTag : "default";
        if (restoredSessionTag.startsWith("~derived:")) {
          continue;
        }
        const trail: StoredTrailItem[] = [];
        if (Array.isArray(item.trail)) {
          for (const rawItem of item.trail) {
            if (trail.length >= MAX_TRAIL_ITEMS) break;
            const parsedItem = sanitizeTrailItemFromSnapshot(rawItem);
            if (parsedItem) trail.push(parsedItem);
          }
        }
        const rawLastWrite = sanitizeTrailItemFromSnapshot(item.lastWrite);
        const lastWrite =
          rawLastWrite && isWriteActionKind(rawLastWrite.kind)
            ? rawLastWrite
            : null;
        const safeNote =
          typeof item.note === "string"
            ? sanitizePulseNoteText(item.note)
            : null;
        const restored: StoredPulse = {
          compositeKey: item.compositeKey,
          principalNamespace: item.principalNamespace,
          sessionTag: restoredSessionTag,
          parentSessionTag:
            typeof item.parentSessionTag === "string" ? item.parentSessionTag : null,
          externalSessionId: this.toExternalSessionId(item.compositeKey),
          orgId: item.orgId,
          homeRealmId: item.homeRealmId,
          lastNavRealmId:
            typeof item.lastNavRealmId === "string" && item.lastNavRealmId
              ? item.lastNavRealmId
              : null,
          actorId: typeof item.actorId === "string" ? item.actorId : "unknown",
          actorDisplayName: sanitizeActorDisplayName(
            typeof item.actorDisplayName === "string"
              ? item.actorDisplayName
              : null,
          ),
          actorKind:
            item.actorKind === "human" ||
            item.actorKind === "agent" ||
            item.actorKind === "system"
              ? item.actorKind
              : "agent",
          clientHint: sanitizeClientHint(item.clientHint),
          focus: Array.isArray(item.focus)
            ? item.focus
                .filter((x): x is string => typeof x === "string")
                .map((x) => sanitizeFocusItem(x))
                .filter((x): x is string => x !== null)
                .slice(0, MAX_FOCUS_REFS)
            : [],
          declaredKeys: sanitizeStoredKeysFromSnapshot(item.declaredKeys),
          note: safeNote,
          declaredMs: isValidEpochMs(item.declaredMs) ? item.declaredMs : null,
          declaredMode: item.declaredMode === "working" ? "working" : "observing",
          trail,
          lastWrite,
          source:
            item.source === "observed" ||
            item.source === "hook" ||
            item.source === "host" ||
            item.source === "declared"
              ? item.source
              : "declared",
          turnPhase:
            item.turnPhase === "in_turn" || item.turnPhase === "turn_ended"
              ? item.turnPhase
              : "none",
          turnEndedMs: isValidEpochMs(item.turnEndedMs) ? item.turnEndedMs : null,
          heartbeat: Boolean(item.heartbeat),
          lastSeenMs: item.lastSeenMs,
        };
        if (this.isExpired(restored, nowMs)) continue;
        this.enforceCapacity(
          restored.compositeKey,
          restored.principalNamespace,
          nowMs,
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
