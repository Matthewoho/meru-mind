import {
  findEffectiveArchivedRealm,
  getAncestorIds,
  isRealmEffectivelyArchived,
} from "../policy.js";
import {
  compileAliasMatcher,
  isAliasRowMentionEligible,
  matchesCompiledAlias,
} from "../format/inactive-badges.js";
import { extractReadableText } from "../format/snippet.js";
import type { DbPort } from "../ports.js";
import {
  MindError,
  type AccessScope,
  type Actor,
  type LedgerRecord,
  type MindObject,
  type ObjectAlias,
  type OrgPolicy,
  type Realm,
  type RealmMount,
  type RecordKind,
  type Sensitivity,
  type TokenWriteScope,
  type WriteRouteSource,
} from "../types.js";
import {
  buildWriteRecordPayload,
  computePayloadHash,
  REDACTED_CONTENT_BLOCKED_MSG,
  REDACTED_CONTENT_TRY_HINT,
} from "./content-hash.js";
import type { LedgerEngine } from "./ledger.js";
import {
  resolveRealmByPath,
  resolveVisibleRealm,
} from "./objects.js";
import {
  collectObjectScopedRules,
  collectWallRules,
  computeGoverningRealmIds,
  tryNormalizeResourceTag,
} from "./object-rules.js";
import {
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
  formatShellSafeArg,
  formatShellSafeObjectRef,
  parseRefSyntax,
  resolveAboutRefsForWrite,
} from "./refs.js";
import type { SeaEngine } from "./sea.js";
import { assertNoAccidentalSecret } from "./secret-guard.js";
import {
  buildLiteralKindNameRegex,
  buildVisibleObjectLookup,
  isRecordUnfiledRelativeToVisibleObjects,
  MENTIONS_BODY_SCAN_MAX_CHARS,
} from "./unfiled.js";
import { createVisibilityHelpers } from "./visibility.js";
import {
  isValidDefaultAboutRef,
  MAX_DEFAULT_ABOUT_REFS,
  type DefaultAboutHint,
  type DefaultAboutSource,
} from "./workspace-marker.js";

export interface RelatedActiveEcho {
  id: string;
  kind: RecordKind;
  realmPath: string;
  title: string;
  occurredAt: string | null;
}

export interface BoundRuleEcho {
  id: string;
  title: string;
  realmPath: string;
  scopeSource: "realm" | "object";
  sourceRef: string;
}

export type WriteAboutSource = "explicit" | "env" | "workspace_marker" | "none";

export interface IgnoredDefaultAboutEntry {
  source: DefaultAboutSource;
  reason: "unresolved" | "ambiguous";
}

export interface SuggestedObjectEcho {
  ref: string;
  id: string;
  kind: string;
  name: string;
  matchedBy: "literal" | "title" | "alias";
  linkCommand: string;
}

export interface WriteEchoResult {
  relatedActive?: RelatedActiveEcho[];
  boundRules?: BoundRuleEcho[];
  unfiled?: boolean;
  suggestedObjects?: SuggestedObjectEcho[];
  suggestionsSkipped?: boolean;
  createObjectHint?: string;
}

export const MAX_WRITE_ECHO_VISIBLE_ALIASES = 5000;
export const MAX_WRITE_ECHO_SUGGESTIONS = 3;

export interface ResolveWriteTargetParams {
  db: DbPort;
  ledger: LedgerEngine;
  realms: Realm[];
  mounts: RealmMount[];
  scope: AccessScope;
  orgId: string;
  orgPolicy: OrgPolicy;
  actor: Actor;
  viewerRealmId: string;
  /** True when viewerRealmId came from an explicit binding (MERU_MIND_VIEWER_REALM_ID or explicit option), NOT implicit open-default:/ */
  isExplicitlyBound: boolean;
  /** Explicit --in / MCP `in` parameter, if supplied */
  explicitIn?: string | null;
  /** Optional validated workspace marker ref (open mode only, discovered strictly at process entry) */
  workspaceMarkerRef?: string | null;
  /** Optional --about references used for Tier-3 unanimous non-root object-owner voting */
  about?: string[];
}

export interface ResolvedWriteTarget {
  realm: Realm;
  routedBy: WriteRouteSource;
  /** Refreshed realm list (updated if Tier-4 lazily created /inbox) */
  realms: Realm[];
}

/**
 * Deterministic 4-tier write target routing shared by CLI `write`, CLI `raw add`, and MCP `mind_write`:
 * 1. Explicit `--in` / MCP `in` (strict resolution; never silently falls back).
 * 2. Explicitly bound realm (`MERU_MIND_VIEWER_REALM_ID` / explicit option), OR in `open` mode a validated
 *    workspace marker (`.meru-mind-realm`). Implicit `open-default:/` is NEVER treated as a write binding.
 * 3. Unanimous `--about` existing-object owner vote (ignoring objects owned by `/` or archived realms).
 * 4. Lazy `/inbox` fallback in `open` mode via `ledger.ensureInboxRealm()`.
 */
export function resolveWriteTargetRealm(
  params: ResolveWriteTargetParams,
): ResolvedWriteTarget {
  const orgRealms = params.realms.filter((r) => r.orgId === params.orgId);

  // Tier 1: Explicit --in / MCP in
  const explicitIn = params.explicitIn?.trim();
  if (explicitIn) {
    const realm = resolveVisibleRealm({
      realms: params.realms,
      orgId: params.orgId,
      ref: explicitIn,
      scope: params.scope,
    });
    return { realm, routedBy: "explicit", realms: params.realms };
  }

  // Tier 2a: Explicitly bound realm (always set in tree mode; opt-in in open mode)
  if (params.isExplicitlyBound) {
    const bound = orgRealms.find((r) => r.id === params.viewerRealmId);
    if (!bound) {
      throw new MindError("NOT_FOUND", "Bound realm not found in visible scope");
    }
    return { realm: bound, routedBy: "bound", realms: params.realms };
  }

  // Tier 2b: Hardened workspace marker (.meru-mind-realm), open mode ONLY
  const markerRef = params.workspaceMarkerRef?.trim();
  if (params.orgPolicy === "open" && markerRef) {
    const markerRealm = markerRef.startsWith("/")
      ? resolveRealmByPath(orgRealms, markerRef)
      : (orgRealms.find((r) => r.id === markerRef) ?? null);
    if (!markerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `Workspace marker realm "${markerRef}" not found in organization "${params.orgId}"`,
        { try: "meru-mind tree /" },
      );
    }
    const archivedBy = findEffectiveArchivedRealm(orgRealms, markerRealm.id);
    if (archivedBy) {
      throw new MindError(
        "CONFLICT",
        `Workspace marker realm "${markerRealm.path}" is archived (via "${archivedBy.path}") and frozen for writes.`,
        {
          reason: "realm_archived",
          targetRealmId: markerRealm.id,
          archivedRealmId: archivedBy.id,
          try: `meru-mind realm unarchive ${archivedBy.path} --as-human`,
        },
      );
    }
    return {
      realm: markerRealm,
      routedBy: "workspace_marker",
      realms: params.realms,
    };
  }

  // Tier 3: Unanimous --about object-owner vote (ignoring "/" and effectively archived realms)
  if (params.about && params.about.length > 0) {
    const vis = createVisibilityHelpers({
      db: params.db,
      realms: params.realms,
      mounts: params.mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      scope: params.scope,
    });
    const resolvedAbout = resolveAboutRefsForWrite({
      db: params.db,
      realms: params.realms,
      orgId: params.orgId,
      about: params.about,
      scope: params.scope,
      vis,
    });
    if (resolvedAbout.objectIds.length > 0) {
      const objs = params.db.getObjectsByIds(resolvedAbout.objectIds);
      const candidateRealms = new Map<string, Realm>();
      for (const obj of objs) {
        const owner = orgRealms.find((r) => r.id === obj.realmId);
        if (!owner) continue;
        if (owner.path === "/") continue;
        if (isRealmEffectivelyArchived(orgRealms, owner.id)) continue;
        candidateRealms.set(owner.id, owner);
      }
      if (candidateRealms.size === 1) {
        const [onlyRealm] = candidateRealms.values();
        return { realm: onlyRealm!, routedBy: "about", realms: params.realms };
      }
    }
  }

  // Tier 4: Lazy /inbox fallback in open mode
  if (params.orgPolicy === "open") {
    const inbox = params.ledger.ensureInboxRealm(params.orgId);
    const refreshedRealms = params.db.listRealms();
    return { realm: inbox, routedBy: "inbox", realms: refreshedRealms };
  }

  throw new MindError(
    "NOT_BOUND",
    "Target realm could not be determined; pass --in <realm> or bind MERU_MIND_VIEWER_REALM_ID.",
    { try: "MERU_MIND_VIEWER_REALM_ID=/team/project meru-mind whoami" },
  );
}

export const EVERYDAY_WRITE_KINDS = new Set<string>([
  "decision",
  "finding",
  "claim",
  "proposal",
  "verdict",
]);

const VALID_SENSITIVITIES = new Set<string>([
  "public",
  "internal",
  "confidential",
  "secret",
]);

export interface SurfaceWriteParams {
  db: DbPort;
  ledger: LedgerEngine;
  realms: Realm[];
  mounts: RealmMount[];
  scope: AccessScope;
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  title: string;
  body: string;
  kind?: string;
  extKind?: string | null;
  about?: string[];
  supersedes?: string[];
  because?: string[];
  occurredAt?: string | null;
  sensitivity?: Sensitivity;
  explicitIdempotencyKey?: string;
  writeScope?: TokenWriteScope;
  /** Human-only CLI override; NEVER exposed in MCP */
  allowRedactedReingest?: boolean;
  /** Optional clock override for deterministic bucket tests */
  now?: Date;
}

/**
 * Shared everyday conclusion write path for CLI `write` and MCP `mind_write`.
 * Enforces:
 * - Rejects `kind: "rule"` with `RULE_REQUIRES_HUMAN` (wire `forbidden`)
 * - Single canonical payload shape via `buildWriteRecordPayload()`
 * - Unified `--about` resolution (`objects` / `thing` / `resourceTags` / `AMBIGUOUS_REF`)
 * - Full-field auto-idempotency with 1-minute UTC bucket when `occurredAt` is omitted
 * - `superseded` hit derives `:after:<headOrId>` for clean `A -> B -> A` rollback
 * - `retracted` hit immediately throws `ACCESS_DENIED` (wire `forbidden`), NEVER derives `:after:`
 */
export async function writeEverydayConclusion(
  params: SurfaceWriteParams,
): Promise<LedgerRecord> {
  const rawKind = (params.kind ?? "finding").trim().toLowerCase();
  if (rawKind === "rule") {
    throw new MindError(
      "RULE_REQUIRES_HUMAN",
      'Rules cannot be written via everyday write; rules are human-only.',
      {
        try: 'meru-mind rule add --in / --title "<title>" --body "<body>" --as-human',
      },
    );
  }
  if (!EVERYDAY_WRITE_KINDS.has(rawKind)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid write kind "${params.kind}". Allowed kinds: decision, finding, claim, proposal, verdict`,
      {
        try: 'meru-mind write --in /ops --kind finding --title "<title>" --body "<body>"',
      },
    );
  }
  const kind = rawKind as RecordKind;

  const sensitivity: Sensitivity = params.sensitivity ?? "internal";
  if (!VALID_SENSITIVITIES.has(sensitivity)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid sensitivity "${String(sensitivity)}". Allowed: public, internal, confidential, secret`,
    );
  }

  const title = params.title.trim();
  if (!title) {
    throw new MindError("INVALID_INPUT", "Record title cannot be empty");
  }
  const body = params.body.trim();
  if (!body) {
    throw new MindError("INVALID_INPUT", "Record body cannot be empty");
  }

  assertNoAccidentalSecret({
    texts: [title, body],
    sensitivity,
    surfaceHint:
      'Remove the credential value or re-run with --sensitivity secret',
  });

  const targetRealm = params.realms.find((r) => r.id === params.targetRealmId);
  if (!targetRealm) {
    throw new MindError("NOT_FOUND", "Realm not found in visible scope");
  }

  const vis = createVisibilityHelpers({
    db: params.db,
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    scope: params.scope,
    includeDescendantSeabed: false,
  });

  const resolvedAbout = resolveAboutRefsForWrite({
    db: params.db,
    realms: params.realms,
    orgId: targetRealm.orgId,
    about: params.about ?? [],
    scope: params.scope,
    vis,
  });

  const supersedesIds = Array.from(
    new Set((params.supersedes ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();
  const becauseRefs = Array.from(
    new Set((params.because ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();

  // Single canonical payload construction (Rule 2)
  const payload = buildWriteRecordPayload(body);

  const allowHumanOverride =
    params.allowRedactedReingest === true && params.actor.kind === "human";

  let idempotencyKey = params.explicitIdempotencyKey?.trim() || undefined;
  if (!idempotencyKey) {
    const nowIso = (params.now ?? new Date()).toISOString();
    const timeSlot =
      params.occurredAt === undefined
        ? `bucket:${nowIso.slice(0, 16)}`
        : params.occurredAt === null
          ? "null"
          : params.occurredAt.trim();

    const baseHash = computePayloadHash({
      orgId: targetRealm.orgId,
      targetRealmId: params.targetRealmId,
      kind,
      extKind: params.extKind?.trim() || null,
      title,
      payload,
      objectIds: resolvedAbout.objectIds,
      resourceTags: resolvedAbout.resourceTags,
      thingId: resolvedAbout.thingId ?? null,
      supersedesIds,
      refs: becauseRefs,
      sensitivity,
      timeSlot,
    });

    let candidateKey = `auto:v1:${baseHash}`;
    const visitedKeys = new Set<string>();

    while (!visitedKeys.has(candidateKey)) {
      visitedKeys.add(candidateKey);
      const existing = params.db.getIdempotencyKey(
        targetRealm.orgId,
        candidateKey,
      );
      if (!existing) {
        break;
      }
      if (existing.targetTable !== "records") {
        break;
      }
      const existingRec = params.db.getRecord(existing.targetId);
      if (!existingRec) {
        break;
      }
      if (existingRec.status === "retracted" || existingRec.redactedAt !== null) {
        if (allowHumanOverride) {
          candidateKey = `auto:v1:${baseHash}:human-override:${existingRec.id}`;
          continue;
        }
        throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
          reason: "redacted_blocklist",
          try: REDACTED_CONTENT_TRY_HINT,
        });
      }
      if (existingRec.status === "superseded") {
        // Walk forward along superseded_by_id to find the current chain head (or existingRec.id)
        let cur = existingRec;
        const visitedIds = new Set<string>([cur.id]);
        while (cur.supersededById && !visitedIds.has(cur.supersededById)) {
          visitedIds.add(cur.supersededById);
          const next = params.db.getRecord(cur.supersededById);
          if (!next) break;
          cur = next;
        }
        candidateKey = `auto:v1:${baseHash}:after:${cur.id}`;
        continue;
      }
      // Active record: reuse candidateKey so appendRecord returns it idempotently
      break;
    }

    idempotencyKey = candidateKey;
  }

  return params.ledger.appendRecord({
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    thingId: resolvedAbout.thingId,
    kind,
    extKind: params.extKind,
    title,
    payload,
    refs: becauseRefs,
    objectIds: resolvedAbout.objectIds,
    resourceTags: resolvedAbout.resourceTags,
    supersedesIds: supersedesIds.length > 0 ? supersedesIds : undefined,
    occurredAt: params.occurredAt,
    sensitivity,
    idempotencyKey,
    writeScope: params.writeScope,
    allowRedactedReingest: allowHumanOverride,
  });
}

/**
 * Neutral write-time echo: after an interactive write without explicit `--supersedes`,
 * runs a fast lexical recall on the new record's title and returns up to 3 potentially
 * related active entries for context (zero LLM, non-blocking, never fires on secrets).
 */
export async function findRelatedActiveForEcho(params: {
  sea: SeaEngine;
  actor: Actor;
  viewerRealmId: string;
  newRecord: LedgerRecord;
  scopeCeiling?: AccessScope;
  limit?: number;
}): Promise<RelatedActiveEcho[]> {
  if (
    params.newRecord.supersedesIds.length > 0 ||
    params.newRecord.sensitivity === "secret" ||
    !params.newRecord.title.trim()
  ) {
    return [];
  }
  const maxItems = Math.max(1, Math.min(params.limit ?? 3, 5));
  try {
    const res = await params.sea.recall({
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      query: params.newRecord.title,
      scopeCeiling: params.scopeCeiling,
      includeSuperseded: false,
      limit: maxItems + 3,
    });
    const out: RelatedActiveEcho[] = [];
    for (const item of res.items) {
      if (item.sourceType !== "record") continue;
      if (item.id === params.newRecord.id) continue;
      if (item.status !== "active") continue;
      if (item.kind === "rule" && params.newRecord.kind !== "rule") continue;
      out.push({
        id: item.id,
        kind: item.kind as RecordKind,
        realmPath: item.realmPath ?? "/",
        title: item.title,
        occurredAt: item.occurredAt,
      });
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    // Non-blocking best-effort echo: never fail a committed write
    return [];
  }
}

/**
 * I3 write-time bound-rules echo (non-blocking, never runs on `secret` writes):
 * Collects visible active rules binding the new record via:
 * 1. Target realm & its visible realm ancestors (wall rules), PLUS
 * 2. Union of `object ∪ tag ∪ thing` and same-`kind:name` visible objects (L8/L9),
 *    walking `within` ancestors upward, strictly filtered to rules whose realm is
 *    the target realm or its visible ancestors (NEVER leaks sibling rules, ZERO hidden counts).
 */
export function findBoundRulesForEcho(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  newRecord: LedgerRecord;
  about?: string[];
}): BoundRuleEcho[] {
  if (params.newRecord.sensitivity === "secret") {
    return [];
  }
  try {
    const { db, realms, mounts, actor, viewerRealmId, scope, newRecord } = params;
    const orgId = newRecord.orgId;
    const governing = computeGoverningRealmIds({
      realms,
      orgId,
      targetRealmId: newRecord.realmId,
      scope,
    });
    if (governing.size === 0) return [];

    const vis = createVisibilityHelpers({
      db,
      realms,
      mounts,
      actor,
      viewerRealmId,
      scope,
    });
    const allVisibleObjects = vis.sanitizeObjects(
      db.listObjects({
        orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    const visibleObjectsById = new Map(allVisibleObjects.map((o) => [o.id, o]));

    const wallRules = collectWallRules({
      db,
      realms,
      orgId,
      targetRealmId: newRecord.realmId,
      scope,
      vis,
      sanitizedVisibleObjects: allVisibleObjects,
      allowedRealmIds: governing,
    });

    // Gather all object / tag / thing targets attached to the new record (L8/L9 union)
    const linkedObjIds = db.listObjectIdsForEntry(newRecord.id, orgId);
    const linkedTags = db.listResourceTagsForEntry(newRecord.id, orgId);

    const targetObjects = new Map<string, (typeof allVisibleObjects)[number]>();
    const targetTagPairs = new Set<string>();

    const addKindNameMatches = (kind: string, name: string) => {
      const kLower = kind.toLowerCase();
      const nLower = name.toLowerCase();
      const norm = tryNormalizeResourceTag(`${kLower}:${nLower}`);
      if (norm) targetTagPairs.add(norm);
      for (const o of allVisibleObjects) {
        if (
          o.kind.toLowerCase() === kLower &&
          o.name.toLowerCase() === nLower
        ) {
          targetObjects.set(o.id, o);
        }
      }
    };

    for (const oid of linkedObjIds) {
      const obj = visibleObjectsById.get(oid);
      if (obj) {
        targetObjects.set(obj.id, obj);
        addKindNameMatches(obj.kind, obj.name);
      }
    }

    for (const tag of linkedTags) {
      const colonIdx = tag.indexOf(":");
      if (colonIdx > 0 && colonIdx < tag.length - 1) {
        addKindNameMatches(tag.slice(0, colonIdx), tag.slice(colonIdx + 1));
      } else {
        const norm = tryNormalizeResourceTag(tag);
        if (norm) targetTagPairs.add(norm);
      }
    }

    if (newRecord.thingId) {
      const thingRec = db.getRecord(newRecord.thingId);
      if (
        thingRec &&
        thingRec.orgId === orgId &&
        thingRec.sensitivity !== "secret" &&
        thingRec.redactedAt === null &&
        vis.canSeeRecord(thingRec) &&
        thingRec.externalRef
      ) {
        const ext = thingRec.externalRef.trim();
        const colonIdx = ext.indexOf(":");
        if (colonIdx > 0 && colonIdx < ext.length - 1) {
          addKindNameMatches(ext.slice(0, colonIdx), ext.slice(colonIdx + 1));
        } else if (ext) {
          addKindNameMatches("thing", ext);
        }
      }
    }

    for (const rawAbout of params.about ?? []) {
      const trimmed = rawAbout.trim();
      if (!trimmed) continue;
      try {
        const parsed = parseRefSyntax(trimmed);
        if (parsed.kind !== "object") continue;
        if (parsed.objectId) {
          const obj = visibleObjectsById.get(parsed.objectId);
          if (obj) {
            targetObjects.set(obj.id, obj);
            addKindNameMatches(obj.kind, obj.name);
          }
        } else if (parsed.objectKind && parsed.objectName) {
          addKindNameMatches(parsed.objectKind, parsed.objectName);
        }
      } catch {
        // Ignore unparseable hints during non-blocking echo
      }
    }

    const objectScopedRules: Array<{
      id: string;
      title: string;
      realmPath: string;
      scopeSource: "realm" | "object";
      sourceRef: string;
    }> = [];

    for (const obj of targetObjects.values()) {
      const rules = collectObjectScopedRules({
        db,
        realms,
        orgId,
        object: obj,
        objectKind: obj.kind,
        objectName: obj.name,
        scopedRealmId: newRecord.realmId,
        scope,
        vis,
        sanitizedVisibleObjects: allVisibleObjects,
        scopeSource: "object",
        allowedRealmIds: governing,
        governingRealmOverride: governing,
      });
      for (const r of rules) {
        objectScopedRules.push({
          id: r.id,
          title: r.title,
          realmPath: r.realmPath,
          scopeSource: "object",
          sourceRef: r.sourceRef,
        });
      }
    }

    for (const normTag of targetTagPairs) {
      const colonIdx = normTag.indexOf(":");
      if (colonIdx <= 0 || colonIdx >= normTag.length - 1) continue;
      const rules = collectObjectScopedRules({
        db,
        realms,
        orgId,
        object: null,
        objectKind: normTag.slice(0, colonIdx),
        objectName: normTag.slice(colonIdx + 1),
        scopedRealmId: newRecord.realmId,
        scope,
        vis,
        sanitizedVisibleObjects: allVisibleObjects,
        scopeSource: "object",
        allowedRealmIds: governing,
        governingRealmOverride: governing,
      });
      for (const r of rules) {
        objectScopedRules.push({
          id: r.id,
          title: r.title,
          realmPath: r.realmPath,
          scopeSource: "object",
          sourceRef: r.sourceRef,
        });
      }
    }

    // Merge & deduplicate by rule ID (wall rules first, then object-scoped rules)
    const seen = new Set<string>();
    const out: BoundRuleEcho[] = [];
    for (const r of wallRules) {
      if (r.id === newRecord.id || seen.has(r.id)) continue;
      seen.add(r.id);
      out.push({
        id: r.id,
        title: r.title,
        realmPath: r.realmPath,
        scopeSource: "realm",
        sourceRef: r.sourceRef,
      });
    }
    for (const r of objectScopedRules) {
      if (r.id === newRecord.id || seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Validates the shape of `defaultAboutHint` received over HTTP `/v1/write` or `SurfaceWriteInput` (`S18`).
 */
export function validateDefaultAboutHint(
  raw: unknown,
): DefaultAboutHint | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      'Field "defaultAboutHint" must be an object with { source, refs }',
    );
  }
  const obj = raw as Record<string, unknown>;
  const source = obj.source;
  if (source !== "env" && source !== "workspace_marker") {
    throw new MindError(
      "INVALID_INPUT",
      'Field "defaultAboutHint.source" must be "env" or "workspace_marker"',
    );
  }
  const refs = obj.refs;
  if (
    !Array.isArray(refs) ||
    refs.length === 0 ||
    refs.length > MAX_DEFAULT_ABOUT_REFS ||
    !refs.every((r) => typeof r === "string" && isValidDefaultAboutRef(r))
  ) {
    throw new MindError(
      "INVALID_INPUT",
      `Field "defaultAboutHint.refs" must be 1..${MAX_DEFAULT_ABOUT_REFS} valid <kind>:<name> or /<realm>/<kind>:<name> strings (obj_ IDs are not allowed)`,
    );
  }
  return {
    source,
    refs: Array.from(new Set(refs)),
  };
}

/**
 * Resolves a single default-about ref strictly against EXISTING visible `MindObject` rows
 * in `scope.readableLedgerIds`. Never creates tags; hidden and nonexistent objects both
 * yield `"unresolved"` (zero hidden-object oracle, T1 #13).
 */
function resolveSingleExistingVisibleObjectForDefaultAbout(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  ref: string;
  scope: AccessScope;
}):
  | { status: "ok"; object: MindObject }
  | { status: "unresolved" }
  | { status: "ambiguous" } {
  const { db, realms, orgId, ref, scope } = params;
  if (!isValidDefaultAboutRef(ref)) {
    return { status: "unresolved" };
  }
  const parsed = parseRefSyntax(ref);
  if (
    parsed.kind !== "object" ||
    parsed.objectId ||
    !parsed.objectKind ||
    !parsed.objectName
  ) {
    return { status: "unresolved" };
  }
  let targetRealmIds = scope.readableLedgerIds;
  if (parsed.realmRef) {
    try {
      const realm = resolveVisibleRealm({
        realms,
        orgId,
        ref: parsed.realmRef,
        scope,
      });
      // Strictly intersect with ledger-readable realms (drive-only / seabed-only mounts
      // MUST NOT leak existence of hidden objects in non-ledger-readable realms).
      targetRealmIds = scope.readableLedgerIds.includes(realm.id)
        ? [realm.id]
        : [];
    } catch {
      return { status: "unresolved" };
    }
  }
  if (targetRealmIds.length === 0) {
    return { status: "unresolved" };
  }
  const matches = db.findObjectsByKindName(
    orgId,
    parsed.objectKind,
    parsed.objectName,
    targetRealmIds,
  );
  if (matches.length === 0) {
    return { status: "unresolved" };
  }
  if (matches.length >= 2) {
    return { status: "ambiguous" };
  }
  return { status: "ok", object: matches[0]! };
}

export interface EffectiveWriteAboutResolution {
  effectiveAbout: string[];
  aboutSource: WriteAboutSource;
  ignoredDefaultAbout: IgnoredDefaultAboutEntry[];
}

/**
 * Applies strict precedence for everyday `write` ONLY (`S3`, `S4`, `T1 #12-#16`):
 * 1. Explicit `about: []` or `--about none` -> `aboutSource: "none"`, ignore defaults.
 * 2. Non-empty explicit `about` -> `aboutSource: "explicit"`, NEVER merge defaults.
 * 3. `MERU_MIND_DEFAULT_ABOUT` (`source: "env"`) -> every ref must resolve to 1 existing visible
 *    object row; failure throws naming `MERU_MIND_DEFAULT_ABOUT`.
 * 4. `.meru-mind-about` (`source: "workspace_marker"`) -> each ref must resolve to 1 existing
 *    visible object row; unresolved/ambiguous refs are ignored (zero tags!) and recorded in
 *    `ignoredDefaultAbout` with identical `"unresolved"` for hidden and nonexistent objects.
 */
export function resolveEffectiveWriteAbout(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  scope: AccessScope;
  explicitAbout?: string[];
  defaultAboutHint?: DefaultAboutHint | null;
  defaultAboutEnvError?: unknown;
}): EffectiveWriteAboutResolution {
  if (params.explicitAbout !== undefined) {
    const cleaned = params.explicitAbout.map((s) => s.trim()).filter(Boolean);
    const hasNone = cleaned.some((s) => s.toLowerCase() === "none");
    if (hasNone) {
      if (cleaned.length > 1) {
        throw new MindError(
          "INVALID_INPUT",
          'Cannot combine "--about none" with other --about references',
          { try: 'Use either "--about none" or "--about <kind>:<name>"' },
        );
      }
      return {
        effectiveAbout: [],
        aboutSource: "none",
        ignoredDefaultAbout: [],
      };
    }
    if (cleaned.length === 0) {
      return {
        effectiveAbout: [],
        aboutSource: "none",
        ignoredDefaultAbout: [],
      };
    }
    return {
      effectiveAbout: cleaned,
      aboutSource: "explicit",
      ignoredDefaultAbout: [],
    };
  }

  if (params.defaultAboutEnvError) {
    throw params.defaultAboutEnvError;
  }

  const hint = params.defaultAboutHint;
  if (!hint || hint.refs.length === 0) {
    return {
      effectiveAbout: [],
      aboutSource: "none",
      ignoredDefaultAbout: [],
    };
  }

  if (hint.source === "env") {
    const accepted: string[] = [];
    const seenObjIds = new Set<string>();
    for (const ref of hint.refs) {
      const res = resolveSingleExistingVisibleObjectForDefaultAbout({
        db: params.db,
        realms: params.realms,
        orgId: params.orgId,
        ref,
        scope: params.scope,
      });
      if (res.status === "unresolved") {
        throw new MindError(
          "NOT_FOUND",
          "Object reference in MERU_MIND_DEFAULT_ABOUT was not found in visible scope",
          {
            try: "Update or unset MERU_MIND_DEFAULT_ABOUT, or pass --about <kind>:<name> / --about none",
          },
        );
      }
      if (res.status === "ambiguous") {
        throw new MindError(
          "AMBIGUOUS_REF",
          "Object reference in MERU_MIND_DEFAULT_ABOUT matched multiple visible objects; qualify with /<realm>/<kind>:<name>",
          {
            try: "Qualify the reference in MERU_MIND_DEFAULT_ABOUT as /<realm>/<kind>:<name>",
          },
        );
      }
      if (!seenObjIds.has(res.object.id)) {
        seenObjIds.add(res.object.id);
        // Single-pass resolution: forward the resolved obj_... ID directly so downstream
        // resolveAboutRefsForWrite never re-parses the raw ref or falls through to resource tags.
        accepted.push(res.object.id);
      }
    }
    return {
      effectiveAbout: accepted,
      aboutSource: "env",
      ignoredDefaultAbout: [],
    };
  }

  // source === "workspace_marker": best-effort against existing visible objects ONLY (zero tags!)
  const accepted: string[] = [];
  const seenObjIds = new Set<string>();
  const ignoredDefaultAbout: IgnoredDefaultAboutEntry[] = [];
  for (const ref of hint.refs) {
    const res = resolveSingleExistingVisibleObjectForDefaultAbout({
      db: params.db,
      realms: params.realms,
      orgId: params.orgId,
      ref,
      scope: params.scope,
    });
    if (res.status !== "ok") {
      ignoredDefaultAbout.push({
        source: "workspace_marker",
        reason: res.status,
      });
      continue;
    }
    if (!seenObjIds.has(res.object.id)) {
      seenObjIds.add(res.object.id);
      // Single-pass resolution: forward the resolved obj_... ID directly (zero resource tag fallthrough).
      accepted.push(res.object.id);
    }
  }
  return {
    effectiveAbout: accepted,
    aboutSource: accepted.length > 0 ? "workspace_marker" : "none",
    ignoredDefaultAbout,
  };
}

interface CandidateSuggestionRank {
  suggestion: SuggestedObjectEcho;
  isLiteral: boolean;
  inTitle: boolean;
  isExplicitAlias: boolean;
  aliasLen: number;
  inTargetOrAncestor: boolean;
}

function compareSuggestionRanks(
  a: CandidateSuggestionRank,
  b: CandidateSuggestionRank,
): number {
  if (a.isLiteral !== b.isLiteral) return a.isLiteral ? -1 : 1;
  if (a.inTitle !== b.inTitle) return a.inTitle ? -1 : 1;
  if (a.isExplicitAlias !== b.isExplicitAlias) {
    return a.isExplicitAlias ? -1 : 1;
  }
  if (a.aliasLen !== b.aliasLen) return b.aliasLen - a.aliasLen;
  if (a.inTargetOrAncestor !== b.inTargetOrAncestor) {
    return a.inTargetOrAncestor ? -1 : 1;
  }
  return a.suggestion.ref.localeCompare(b.suggestion.ref);
}

/**
 * Unified post-write echo shared identically by ALL 3 write surfaces (`cli.ts`, `mcp.ts`,
 * `surface-local.ts` — R2 / T1 #17):
 * - `relatedActive` (neutral lexical recall when no `--supersedes`)
 * - `boundRules` (I3 governing wall & object-scoped rules)
 * - `unfiled` + `suggestedObjects` (top 3 active visible objects ranked deterministically)
 *   + `createObjectHint` (when tag-only `--about` had no visible object row)
 *   + `suggestionsSkipped` (when visible alias rows > 5,000)
 * - Strictly omits `unfiled`, `suggestedObjects`, `suggestionsSkipped`, `createObjectHint`
 *   on `sensitivity === "secret"` writes!
 * - Strictly non-blocking: suggestion failures never fail a committed write.
 */
export async function buildWriteEcho(params: {
  db: DbPort;
  sea: SeaEngine;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  newRecord: LedgerRecord;
  about?: string[];
}): Promise<WriteEchoResult> {
  const { db, sea, realms, mounts, actor, viewerRealmId, scope, newRecord } =
    params;

  const relatedActive = await findRelatedActiveForEcho({
    sea,
    actor,
    viewerRealmId,
    newRecord,
    scopeCeiling: scope,
  });

  const boundRules = findBoundRulesForEcho({
    db,
    realms,
    mounts,
    actor,
    viewerRealmId,
    scope,
    newRecord,
    about: params.about,
  });

  if (newRecord.sensitivity === "secret") {
    return {
      ...(relatedActive.length > 0 ? { relatedActive } : {}),
      ...(boundRules.length > 0 ? { boundRules } : {}),
    };
  }

  let unfiled = false;
  let suggestedObjects: SuggestedObjectEcho[] | undefined;
  let suggestionsSkipped = false;
  let createObjectHint: string | undefined;

  try {
    const vis = createVisibilityHelpers({
      db,
      realms,
      mounts,
      actor,
      viewerRealmId,
      scope,
    });
    const allVisibleObjects = vis.sanitizeObjects(
      db.listObjects({
        orgId: newRecord.orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    const { visibleObjectIdSet, visibleObjectKeySet } =
      buildVisibleObjectLookup(allVisibleObjects);
    const linkedObjectIds = db.listObjectIdsForEntry(
      newRecord.id,
      newRecord.orgId,
    );
    const resourceTags = db.listResourceTagsForEntry(
      newRecord.id,
      newRecord.orgId,
    );

    unfiled = isRecordUnfiledRelativeToVisibleObjects({
      record: newRecord,
      linkedObjectIds,
      resourceTags,
      visibleObjectIdSet,
      visibleObjectKeySet,
    });

    if (unfiled) {
      // Tag-only `--about` that matched no visible object -> suggest creating the object
      if (resourceTags.length > 0) {
        const firstTag = resourceTags[0]!;
        const colonIdx = firstTag.indexOf(":");
        if (colonIdx > 0 && colonIdx < firstTag.length - 1) {
          const tagKind = firstTag.slice(0, colonIdx);
          const tagName = firstTag.slice(colonIdx + 1);
          createObjectHint = `meru-mind object create --kind ${formatShellSafeArg(tagKind)} --name ${formatShellSafeArg(tagName)}`;
        }
      }

      if (allVisibleObjects.length > 0) {
        const allAliases = db.listObjectAliases(
          allVisibleObjects.map((o) => o.id),
        );
        if (allAliases.length > MAX_WRITE_ECHO_VISIBLE_ALIASES) {
          suggestionsSkipped = true;
        } else {
          // Multi-owner alias check strictly across visible objects (including inactive)
          const ownerIdsByNorm = new Map<string, Set<string>>();
          const aliasesByObject = new Map<string, ObjectAlias[]>();
          for (const a of allAliases) {
            let owners = ownerIdsByNorm.get(a.aliasNorm);
            if (!owners) {
              owners = new Set<string>();
              ownerIdsByNorm.set(a.aliasNorm, owners);
            }
            owners.add(a.objectId);
            const list = aliasesByObject.get(a.objectId);
            if (list) list.push(a);
            else aliasesByObject.set(a.objectId, [a]);
          }

          const titleNfkc = newRecord.title.normalize("NFKC");
          const titleLower = titleNfkc.toLowerCase();
          const rawBody = extractReadableText(newRecord.payload);
          const boundedBody =
            rawBody.length > MENTIONS_BODY_SCAN_MAX_CHARS
              ? rawBody.slice(0, MENTIONS_BODY_SCAN_MAX_CHARS)
              : rawBody;
          const fullNfkc = `${newRecord.title}\n${boundedBody}`.normalize("NFKC");
          const fullLower = fullNfkc.toLowerCase();

          const orgRealmsById = new Map(
            realms
              .filter((r) => r.orgId === newRecord.orgId)
              .map((r) => [r.id, r]),
          );
          const targetAndAncestors = new Set<string>([
            newRecord.realmId,
            ...getAncestorIds(orgRealmsById, newRecord.realmId),
          ]);
          const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);

          const ranked: CandidateSuggestionRank[] = [];
          for (const obj of allVisibleObjects) {
            // Skip inactive objects
            if (obj.state && obj.state !== "active") continue;

            const canonicalRef = formatCanonicalObjectRef(
              obj,
              vis.getSanitizedRealmPath(obj.realmId),
              dupKeys,
            );
            const safeLinkTarget = formatShellSafeObjectRef(canonicalRef, obj.id);
            const inTargetOrAncestor = targetAndAncestors.has(obj.realmId);

            let best: CandidateSuggestionRank | null = null;
            const consider = (cand: CandidateSuggestionRank) => {
              if (!best || compareSuggestionRanks(cand, best) < 0) {
                best = cand;
              }
            };

            // Signal 1: literal `kind:name`
            const literalRe = buildLiteralKindNameRegex(obj.kind, obj.name);
            const literalTitleHit = literalRe.test(titleNfkc);
            const literalFullHit = literalTitleHit || literalRe.test(fullNfkc);
            if (literalFullHit) {
              consider({
                suggestion: {
                  ref: canonicalRef,
                  id: obj.id,
                  kind: obj.kind,
                  name: obj.name,
                  matchedBy: "literal",
                  linkCommand: `meru-mind object link ${newRecord.id} ${safeLinkTarget}`,
                },
                isLiteral: true,
                inTitle: literalTitleHit,
                isExplicitAlias: false,
                aliasLen: `${obj.kind}:${obj.name}`.length,
                inTargetOrAncestor,
              });
            }

            // Signal 2: eligible unique aliases
            const objAliases = aliasesByObject.get(obj.id) ?? [];
            for (const a of objAliases) {
              if (!isAliasRowMentionEligible(a)) continue;
              if ((ownerIdsByNorm.get(a.aliasNorm)?.size ?? 0) >= 2) continue;
              const matcher = compileAliasMatcher(a.aliasNorm);
              const aliasTitleHit = matchesCompiledAlias(
                titleNfkc,
                titleLower,
                matcher,
              );
              const aliasFullHit =
                aliasTitleHit ||
                matchesCompiledAlias(fullNfkc, fullLower, matcher);
              if (aliasFullHit) {
                consider({
                  suggestion: {
                    ref: canonicalRef,
                    id: obj.id,
                    kind: obj.kind,
                    name: obj.name,
                    matchedBy: aliasTitleHit ? "title" : "alias",
                    linkCommand: `meru-mind object link ${newRecord.id} ${safeLinkTarget}`,
                  },
                  isLiteral: false,
                  inTitle: aliasTitleHit,
                  isExplicitAlias: a.isExplicit || !a.isName,
                  aliasLen: a.aliasNorm.length,
                  inTargetOrAncestor,
                });
              }
            }

            if (best) {
              ranked.push(best);
            }
          }

          if (ranked.length > 0) {
            ranked.sort(compareSuggestionRanks);
            suggestedObjects = ranked
              .slice(0, MAX_WRITE_ECHO_SUGGESTIONS)
              .map((r) => r.suggestion);
          }
        }
      }
    }
  } catch {
    // Non-blocking best-effort echo: never fail a committed write
  }

  return {
    ...(relatedActive.length > 0 ? { relatedActive } : {}),
    ...(boundRules.length > 0 ? { boundRules } : {}),
    ...(unfiled ? { unfiled: true } : {}),
    ...(suggestedObjects && suggestedObjects.length > 0
      ? { suggestedObjects }
      : {}),
    ...(suggestionsSkipped ? { suggestionsSkipped: true } : {}),
    ...(createObjectHint ? { createObjectHint } : {}),
  };
}
