import crypto from "node:crypto";
import { assertSafeIdentifier } from "../adapters/local-drive.js";
import {
  assertValidObjectRefParts,
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
  formatCreateObjectHint,
  formatImmutableObjectIdRef,
  formatRealmQualifiedObjectRef,
  formatShellSafeObjectRef,
  isStandardObjectIdRef,
} from "./refs.js";
import { normalizePreservingFullwidthDelimiters } from "../query/fts-query.js";
import {
  compileAliasMatcher,
  findValidAliasSpansInText,
  isAliasRowMentionEligible,
  isPathAliasInput,
  MAX_EXPLICIT_ALIASES_PER_OBJECT,
  matchesCompiledAlias,
  normalizeAlias,
  OBJECT_STATE_LABEL_RE,
  validateExplicitAliasInput,
  validateStrictIsoDate,
} from "../format/inactive-badges.js";
import { extractReadableText } from "../format/snippet.js";
import {
  assertContentOrOrgAdminWrite,
  assertWriteAccess,
  getAncestorIds,
  intersectAccessScopes,
  listVisibleActiveNonInboxChildRealms,
  normalizeWriteScope,
  resolveAccess,
  resolveAccessScope,
} from "../policy.js";
import type { DbPort } from "../ports.js";
import {
  isRuleAsset,
  MindError,
  type AccessScope,
  type Actor,
  type CreateObjectInput,
  type CreateObjectResult,
  type EntryObjectLink,
  type LinkObjectResult,
  type MindObject,
  type ObjectAlias,
  type ObjectAliasUpdateResult,
  type ObjectCreateDrift,
  type ObjectScopeSetResult,
  type ObjectState,
  type ObjectStateSetResult,
  type OrgPolicy,
  type Realm,
  type ResourceTag,
  type ResourceTagSummary,
  type SearchAliasHint,
  type TokenWriteScope,
} from "../types.js";
import { normalizeScopeText } from "./scope-text.js";
import {
  buildAliasFtsExpr,
  buildVisibleObjectLookup,
  normalizeObjectTagKey,
  UNFILED_RECORD_KINDS_SET,
} from "./unfiled.js";
import {
  createVisibilityHelpers,
  sanitizeRealmsForScope,
  type VisibilityHelpers,
} from "./visibility.js";
import { hasActiveRulesOnObjectHierarchy } from "./object-rules.js";

export const OPAQUE_REALM_NOT_FOUND = "Realm not found in visible scope";
export const OPAQUE_OBJECT_NOT_FOUND = "Object not found in visible scope";
export const OPAQUE_ENTRY_NOT_FOUND = "Entry not found in visible scope";

const RESOURCE_TAG_RE = /^([a-z][a-z0-9_-]*):([^\s]+)$/i;

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/**
 * Validates and normalizes a `<type>:<name>` resource tag (e.g. `repo:api`, `svc:billing`).
 */
export function normalizeResourceTag(raw: string): string {
  const trimmed = raw.trim();
  const m = RESOURCE_TAG_RE.exec(trimmed);
  if (!m) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid resource tag "${raw}": expected "<type>:<name>" format with no whitespace`,
    );
  }
  const typePart = m[1]!.toLowerCase();
  if (typePart === "file") {
    throw new MindError(
      "INVALID_INPUT",
      'Tag prefix "file:" is reserved for file:<path> references and cannot be used as an object or tag kind',
    );
  }
  const namePart = m[2]!;
  return `${typePart}:${namePart}`;
}

export function normalizeRealmPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/")) {
    throw new MindError(
      "INVALID_INPUT",
      `Realm path must start with "/": "${rawPath}"`,
    );
  }
  const collapsed = trimmed.replace(/\/+/g, "/");
  if (collapsed === "/") return "/";
  return collapsed.replace(/\/+$/, "");
}

/**
 * Resolves a realm by walking the organization's realm tree layer-by-layer by slug.
 */
export function resolveRealmByPath(
  orgRealms: Realm[],
  rawPath: string,
): Realm | null {
  const normalized = normalizeRealmPath(rawPath);
  const root = orgRealms.find((r) => r.parentId === null && r.path === "/");
  if (!root) return null;
  if (normalized === "/") return root;

  const segments = normalized.slice(1).split("/").filter(Boolean);
  let current: Realm = root;
  for (const seg of segments) {
    const slug = seg.toLowerCase();
    const next = orgRealms.find(
      (r) => r.parentId === current.id && r.slug.toLowerCase() === slug,
    );
    if (!next) return null;
    current = next;
  }
  return current;
}

/**
 * Resolves a realm reference (stable realm ID, slash path like `/ops/cicd`, or `@mounted/<alias>`)
 * within `scope`. In `tree` mode, hidden realms, hidden-ancestor paths, and nonexistent realms
 * throw the EXACT same opaque `NOT_FOUND` error with zero existence disclosure.
 * Always returns the P0-1 sanitized Realm.
 */
export function resolveVisibleRealm(params: {
  realms: Realm[];
  orgId: string;
  ref: string;
  scope: AccessScope;
}): Realm {
  const ref = params.ref.trim();
  if (!ref) {
    throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
  }
  const orgRealms = params.realms.filter((r) => r.orgId === params.orgId);
  const sanitizedMap = sanitizeRealmsForScope(orgRealms, params.scope);

  if (ref.toLowerCase().startsWith("@mounted/")) {
    const targetLower = ref.toLowerCase();
    for (const clean of sanitizedMap.values()) {
      if (clean.path.toLowerCase() === targetLower) {
        return { ...clean };
      }
    }
    throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
  }

  if (ref.startsWith("/")) {
    const normalized = normalizeRealmPath(ref);
    const candidate = resolveRealmByPath(orgRealms, normalized);
    if (!candidate) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const clean = sanitizedMap.get(candidate.id);
    // Reject real path when ANY ancestor is hidden (clean.path was rewritten to @mounted/<alias>)
    if (!clean || clean.path.toLowerCase() !== normalized.toLowerCase()) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    return { ...clean };
  }

  const clean = sanitizedMap.get(ref);
  if (!clean) {
    throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
  }
  return { ...clean };
}

export function assertNoObjectCycle(
  objectsById: Map<string, MindObject>,
  objectId: string,
  candidateParentId: string | null,
): void {
  let curId = candidateParentId;
  const visited = new Set<string>([objectId]);
  while (curId !== null) {
    if (visited.has(curId)) {
      throw new MindError(
        "INVALID_INPUT",
        `Cycle detected in object tree at "${curId}"`,
      );
    }
    visited.add(curId);
    const parent = objectsById.get(curId);
    if (!parent) break;
    curId = parent.parentObjectId;
  }
}

export function getDescendantObjectIds(
  objects: MindObject[],
  rootObjectId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const obj of objects) {
    if (obj.parentObjectId === null) continue;
    const list = childrenByParent.get(obj.parentObjectId) ?? [];
    list.push(obj.id);
    childrenByParent.set(obj.parentObjectId, list);
  }
  const result: string[] = [];
  const queue = [...(childrenByParent.get(rootObjectId) ?? [])];
  const visited = new Set<string>([rootObjectId]);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    result.push(id);
    const kids = childrenByParent.get(id);
    if (kids) queue.push(...kids);
  }
  return result;
}

export function validateObjectCreateBaseInputs(params: {
  kind: string;
  name: string;
  targetRealmRef?: string;
  ifNotExists?: boolean;
  aliases?: string[];
}): { kind: string; name: string; explicitRealmRef: string | undefined } {
  const kind = params.kind.trim().toLowerCase();
  if (!kind) {
    throw new MindError("INVALID_INPUT", "Object kind cannot be empty");
  }
  if (kind === "file") {
    throw new MindError(
      "INVALID_INPUT",
      'Object kind "file" is reserved for file:<path> references',
    );
  }
  const name = params.name.trim().normalize("NFC");
  if (!name) {
    throw new MindError("INVALID_INPUT", "Object name cannot be empty");
  }
  assertValidObjectRefParts(kind, name);

  let explicitRealmRef: string | undefined;
  if (params.targetRealmRef !== undefined) {
    const trimmedRef = params.targetRealmRef.trim();
    if (!trimmedRef) {
      throw new MindError(
        "INVALID_INPUT",
        "Explicit --in <realm> cannot be empty.",
        {
          reason: "empty_realm_ref",
          try: formatCreateObjectHint(kind, name, {
            ifNotExists: params.ifNotExists,
            aliases: params.aliases,
          }),
        },
      );
    }
    explicitRealmRef = trimmedRef;
  }
  return { kind, name, explicitRealmRef };
}

export const MAX_QUERY_ALIAS_EXPANSIONS = 3;

export interface MatchedVisibleAliasResolution {
  alias: string;
  matchedSpanText: string;
  start: number;
  end: number;
  objectId: string;
  objectRef: string;
  canonicalName: string;
  canonicalNameUnique: boolean;
  kind: string;
  realmPath: string;
  otherAliases: string[];
  expandableOtherAliases: string[];
}

export interface MatchedVisibleAliasAmbiguity {
  alias: string;
  matchedSpanText: string;
  candidates: Array<{ objectRef: string; realmPath: string }>;
}

export interface VisibleAliasMatchResult {
  resolved: MatchedVisibleAliasResolution[];
  ambiguous: MatchedVisibleAliasAmbiguity[];
  hints: SearchAliasHint[];
}

interface VisibleAliasIndex {
  visibleObjectsById: Map<string, MindObject>;
  objectRefById: Map<string, string>;
  realmPathByObjId: Map<string, string>;
  explicitAliasesByObjId: Map<string, string[]>;
  ownersByNameOrAliasNorm: Map<string, Set<string>>;
  patterns: Array<{
    aliasDisplay: string;
    aliasNorm: string;
    normalizedDisplay: string;
  }>;
}

function buildVisibleAliasIndex(params: {
  db: DbPort;
  orgId: string;
  readableLedgerIds: string[];
  vis: VisibilityHelpers;
  preloadedVisibleObjects?: MindObject[];
}): VisibleAliasIndex | null {
  if (params.readableLedgerIds.length === 0) return null;
  const allAliases = params.db.listVisibleObjectAliases(
    params.orgId,
    params.readableLedgerIds,
  );
  if (allAliases.length === 0) return null;

  const visibleObjects =
    params.preloadedVisibleObjects ??
    params.vis.sanitizeObjects(
      params.db.listObjects({
        orgId: params.orgId,
        realmIds: params.readableLedgerIds,
      }),
    );
  if (visibleObjects.length === 0) return null;

  const visibleObjectsById = new Map<string, MindObject>();
  const realmPathByObjId = new Map<string, string>();
  const dupKeys = computeDuplicateObjectKeys(visibleObjects);
  const objectRefById = new Map<string, string>();
  for (const obj of visibleObjects) {
    visibleObjectsById.set(obj.id, obj);
    const rPath = params.vis.getSanitizedRealmPath(obj.realmId);
    realmPathByObjId.set(obj.id, rPath);
    objectRefById.set(obj.id, formatCanonicalObjectRef(obj, rPath, dupKeys));
  }

  const explicitAliasesByObjId = new Map<string, string[]>();
  const ownersByNameOrAliasNorm = new Map<string, Set<string>>();
  const addNameOrAliasOwner = (norm: string, oid: string): void => {
    if (!norm) return;
    let set = ownersByNameOrAliasNorm.get(norm);
    if (!set) {
      set = new Set<string>();
      ownersByNameOrAliasNorm.set(norm, set);
    }
    set.add(oid);
  };
  for (const obj of visibleObjects) {
    addNameOrAliasOwner(normalizeAlias(obj.name), obj.id);
  }
  const surfaceFormsByKey = new Map<
    string,
    { aliasDisplay: string; aliasNorm: string }
  >();

  for (const row of allAliases) {
    if (!visibleObjectsById.has(row.objectId)) continue;
    const trimmed = row.alias.trim();
    if (!trimmed || trimmed.startsWith("/") || row.aliasNorm.startsWith("/")) {
      continue;
    }

    if (row.isExplicit) {
      if (Array.from(trimmed).length < 2) continue;

      let objList = explicitAliasesByObjId.get(row.objectId);
      if (!objList) {
        objList = [];
        explicitAliasesByObjId.set(row.objectId, objList);
      }
      if (
        !objList.some(
          (existing) => existing.toLowerCase() === trimmed.toLowerCase(),
        )
      ) {
        objList.push(trimmed);
      }

      const normKey = row.aliasNorm || normalizeAlias(trimmed);
      if (!normKey) continue;
      addNameOrAliasOwner(normKey, row.objectId);

      const surfaceKey = `${normKey}\0${trimmed.toLowerCase()}`;
      if (!surfaceFormsByKey.has(surfaceKey)) {
        surfaceFormsByKey.set(surfaceKey, {
          aliasDisplay: trimmed,
          aliasNorm: normKey,
        });
      }
    } else if (row.isName && isAliasRowMentionEligible(row)) {
      // Eligible multi-token / hyphenated canonical names (`is_name = 1`, e.g. `billing-center`,
      // `user-and-organization`, `model-manager-server`) participate in unique-owner bridging
      // while generic single-word canonical names (`console`, `tv`, `Max`) stay excluded.
      const normKey = row.aliasNorm || normalizeAlias(trimmed);
      if (!normKey) continue;
      addNameOrAliasOwner(normKey, row.objectId);

      const surfaceKey = `${normKey}\0${trimmed.toLowerCase()}`;
      if (!surfaceFormsByKey.has(surfaceKey)) {
        surfaceFormsByKey.set(surfaceKey, {
          aliasDisplay: trimmed,
          aliasNorm: normKey,
        });
      }
    }
  }

  if (surfaceFormsByKey.size === 0) return null;

  const patterns: VisibleAliasIndex["patterns"] = [];
  for (const { aliasDisplay, aliasNorm } of surfaceFormsByKey.values()) {
    const normalizedDisplay = normalizePreservingFullwidthDelimiters(
      aliasDisplay,
    ).trim();
    if (!normalizedDisplay) continue;
    patterns.push({ aliasDisplay, aliasNorm, normalizedDisplay });
  }
  if (patterns.length === 0) return null;

  return {
    visibleObjectsById,
    objectRefById,
    realmPathByObjId,
    explicitAliasesByObjId,
    ownersByNameOrAliasNorm,
    patterns,
  };
}

function matchVisibleAliasesAgainstNormalizedText(
  normalizedText: string,
  index: VisibleAliasIndex,
  maxResolved = MAX_QUERY_ALIAS_EXPANSIONS,
): VisibleAliasMatchResult {
  interface RawSpan {
    start: number;
    end: number;
    matchedSpanText: string;
    aliasDisplay: string;
    aliasNorm: string;
  }

  const rawHits: RawSpan[] = [];
  for (const p of index.patterns) {
    const spans = findValidAliasSpansInText(
      normalizedText,
      p.normalizedDisplay,
    );
    for (const span of spans) {
      rawHits.push({
        start: span.start,
        end: span.end,
        matchedSpanText: span.matchedText,
        aliasDisplay: p.aliasDisplay,
        aliasNorm: p.aliasNorm,
      });
    }
  }
  if (rawHits.length === 0) {
    return { resolved: [], ambiguous: [], hints: [] };
  }

  // Prefer longest match on overlapping spans, then earliest offset, then aliasNorm.
  rawHits.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      a.start - b.start ||
      a.aliasNorm.localeCompare(b.aliasNorm),
  );
  const selected: RawSpan[] = [];
  for (const hit of rawHits) {
    const overlaps = selected.some(
      (s) => hit.start < s.end && hit.end > s.start,
    );
    if (!overlaps) {
      selected.push(hit);
    }
  }
  selected.sort((a, b) => a.start - b.start);

  const resolved: MatchedVisibleAliasResolution[] = [];
  const ambiguous: MatchedVisibleAliasAmbiguity[] = [];
  const hints: SearchAliasHint[] = [];
  const seenResolvedObjIds = new Set<string>();
  const seenAmbiguousNorms = new Set<string>();

  for (const hit of selected) {
    const ownerIds = Array.from(
      index.ownersByNameOrAliasNorm.get(hit.aliasNorm) ?? [],
    );
    if (ownerIds.length === 0) continue;

    if (ownerIds.length === 1) {
      const objId = ownerIds[0]!;
      if (seenResolvedObjIds.has(objId)) continue;
      if (resolved.length >= maxResolved) continue;
      const obj = index.visibleObjectsById.get(objId);
      if (!obj) continue;
      seenResolvedObjIds.add(objId);

      const objectRef = index.objectRefById.get(objId)!;
      const realmPath = index.realmPathByObjId.get(objId)!;
      const otherAliases = (index.explicitAliasesByObjId.get(objId) ?? [])
        .filter((a) => a.toLowerCase() !== hit.aliasDisplay.toLowerCase())
        .sort((a, b) => a.localeCompare(b));
      const canonicalNameNorm = normalizeAlias(obj.name);
      const canonicalOwners = canonicalNameNorm
        ? index.ownersByNameOrAliasNorm.get(canonicalNameNorm)
        : undefined;
      const canonicalNameUnique =
        !canonicalOwners ||
        (canonicalOwners.size === 1 && canonicalOwners.has(objId));
      const expandableOtherAliases = otherAliases.filter((a) => {
        const aNorm = normalizeAlias(a);
        if (!aNorm) return false;
        const aOwners = index.ownersByNameOrAliasNorm.get(aNorm);
        return aOwners !== undefined && aOwners.size === 1 && aOwners.has(objId);
      });

      resolved.push({
        alias: hit.aliasDisplay,
        matchedSpanText: hit.matchedSpanText,
        start: hit.start,
        end: hit.end,
        objectId: obj.id,
        objectRef,
        canonicalName: obj.name,
        canonicalNameUnique,
        kind: obj.kind,
        realmPath,
        otherAliases,
        expandableOtherAliases,
      });
      hints.push({
        alias: hit.aliasDisplay,
        ambiguous: false,
        objectId: obj.id,
        objectRef,
        canonicalName: obj.name,
        kind: obj.kind,
        realmPath,
        otherAliases,
      });
    } else {
      if (seenAmbiguousNorms.has(hit.aliasNorm)) continue;
      seenAmbiguousNorms.add(hit.aliasNorm);
      const candidates = ownerIds
        .map((oid) => ({
          objectRef: index.objectRefById.get(oid)!,
          realmPath: index.realmPathByObjId.get(oid)!,
        }))
        .sort(
          (a, b) =>
            a.objectRef.localeCompare(b.objectRef) ||
            a.realmPath.localeCompare(b.realmPath),
        );
      ambiguous.push({
        alias: hit.aliasDisplay,
        matchedSpanText: hit.matchedSpanText,
        candidates,
      });
      hints.push({
        alias: hit.aliasDisplay,
        ambiguous: true,
        candidates,
      });
    }
  }

  return { resolved, ambiguous, hints };
}

/**
 * Shared query-time visible `object_aliases` matcher used by `search` (expansion + hints)
 * and `grep` (non-expanding hints only).
 * Strictly operates over caller-visible objects in `readableLedgerIds` (zero sibling/hidden oracle).
 */
export function matchVisibleObjectAliasesInText(params: {
  db: DbPort;
  orgId: string;
  readableLedgerIds: string[];
  vis: VisibilityHelpers;
  rawText: string;
  preloadedVisibleObjects?: MindObject[];
  maxResolved?: number;
}): VisibleAliasMatchResult {
  const normalizedText = normalizePreservingFullwidthDelimiters(
    params.rawText ?? "",
  );
  if (!normalizedText.trim()) {
    return { resolved: [], ambiguous: [], hints: [] };
  }
  const index = buildVisibleAliasIndex({
    db: params.db,
    orgId: params.orgId,
    readableLedgerIds: params.readableLedgerIds,
    vis: params.vis,
    preloadedVisibleObjects: params.preloadedVisibleObjects,
  });
  if (!index) {
    return { resolved: [], ambiguous: [], hints: [] };
  }
  return matchVisibleAliasesAgainstNormalizedText(
    normalizedText,
    index,
    params.maxResolved ?? MAX_QUERY_ALIAS_EXPANSIONS,
  );
}

/**
 * Non-expanding visible alias tip matcher for `grep` literal pattern branches.
 * Builds the visible alias index once across all branches and deduplicates hints.
 */
export function matchVisibleObjectAliasesInPatterns(params: {
  db: DbPort;
  orgId: string;
  readableLedgerIds: string[];
  vis: VisibilityHelpers;
  patterns: readonly string[];
  preloadedVisibleObjects?: MindObject[];
  maxResolved?: number;
}): SearchAliasHint[] {
  if (params.patterns.length === 0) return [];
  const index = buildVisibleAliasIndex({
    db: params.db,
    orgId: params.orgId,
    readableLedgerIds: params.readableLedgerIds,
    vis: params.vis,
    preloadedVisibleObjects: params.preloadedVisibleObjects,
  });
  if (!index) return [];

  const maxResolved = params.maxResolved ?? MAX_QUERY_ALIAS_EXPANSIONS;
  const hints: SearchAliasHint[] = [];
  const seenResolvedIds = new Set<string>();
  const seenAmbiguousKeys = new Set<string>();
  let resolvedCount = 0;

  for (const branch of params.patterns) {
    const normalized = normalizePreservingFullwidthDelimiters(branch ?? "");
    if (!normalized.trim()) continue;
    const match = matchVisibleAliasesAgainstNormalizedText(
      normalized,
      index,
      maxResolved,
    );
    for (const hint of match.hints) {
      if (!hint.ambiguous) {
        if (seenResolvedIds.has(hint.objectId) || resolvedCount >= maxResolved) {
          continue;
        }
        seenResolvedIds.add(hint.objectId);
        resolvedCount += 1;
        hints.push(hint);
      } else {
        const key = normalizeAlias(hint.alias);
        if (seenAmbiguousKeys.has(key)) continue;
        seenAmbiguousKeys.add(key);
        hints.push(hint);
      }
    }
  }
  return hints;
}

export class ObjectEngine {
  constructor(private readonly db: DbPort) {}

  private getOrgPolicy(orgId: string | undefined): OrgPolicy {
    if (!orgId) return "tree";
    return this.db.getOrg(orgId)?.policy ?? "tree";
  }

  private resolveScope(params: {
    viewerRealmId: string;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
  }): {
    viewerRealm: Realm;
    orgPolicy: OrgPolicy;
    realms: Realm[];
    scope: AccessScope;
  } {
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed: params.includeDescendantSeabed ?? false,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;
    return { viewerRealm, orgPolicy, realms, scope };
  }

  /**
   * Resolves a realm by stable ID or slash path (`/ops/cicd`) within caller visibility.
   * Hidden realms in `tree` mode throw the exact same opaque `NOT_FOUND` as nonexistent paths.
   */
  resolveRealmRef(params: {
    viewerRealmId: string;
    ref: string;
    scopeCeiling?: AccessScope;
  }): Realm {
    const { viewerRealm, realms, scope } = this.resolveScope({
      viewerRealmId: params.viewerRealmId,
      scopeCeiling: params.scopeCeiling,
    });
    return resolveVisibleRealm({
      realms,
      orgId: viewerRealm.orgId,
      ref: params.ref,
      scope,
    });
  }

  createObjectWithStatus(params: CreateObjectInput): CreateObjectResult {
    const { kind, name, explicitRealmRef } = validateObjectCreateBaseInputs({
      kind: params.kind,
      name: params.name,
      targetRealmRef: params.targetRealmRef,
      ifNotExists: params.ifNotExists,
      aliases: params.aliases,
    });
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    const dedupedAliases: Array<{ alias: string; aliasNorm: string }> = [];
    if (params.aliases && params.aliases.length > 0) {
      const seenAliasNorm = new Set<string>();
      for (const rawAlias of params.aliases) {
        const validated = validateExplicitAliasInput(rawAlias);
        if (validated.isPathAlias) {
          throw new MindError(
            "INVALID_INPUT",
            `Path alias "${validated.alias}" cannot be set on object create; add /-prefixed path aliases with "meru-mind object alias <objRef> --add ${validated.alias} --as-human"`,
            {
              try: `meru-mind object alias <objRef> --add ${validated.alias} --as-human`,
            },
          );
        }
        if (seenAliasNorm.has(validated.aliasNorm)) continue;
        seenAliasNorm.add(validated.aliasNorm);
        dedupedAliases.push({
          alias: validated.alias,
          aliasNorm: validated.aliasNorm,
        });
      }
      if (dedupedAliases.length > MAX_EXPLICIT_ALIASES_PER_OBJECT) {
        throw new MindError(
          "INVALID_INPUT",
          `Too many aliases on object create (${dedupedAliases.length} > max ${MAX_EXPLICIT_ALIASES_PER_OBJECT})`,
        );
      }
    }
    const hasExplicitIn = explicitRealmRef !== undefined;

    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const targetRealm = explicitRealmRef
        ? resolveVisibleRealm({
            realms,
            orgId: viewerRealm.orgId,
            ref: explicitRealmRef,
            scope,
          })
        : viewerRealm;

      if (!scope.readableLedgerIds.includes(targetRealm.id)) {
        throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
      }

      assertWriteAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: targetRealm.id,
        assetKind: "ledger",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "content",
        scope,
      });

      const parentObjectId =
        params.parentObjectId !== undefined && params.parentObjectId !== null
          ? params.parentObjectId
          : null;
      let resolvedParentObj: MindObject | null = null;
      if (parentObjectId !== null) {
        const parent = this.db.getObject(parentObjectId);
        if (
          !parent ||
          parent.orgId !== viewerRealm.orgId ||
          !scope.readableLedgerIds.includes(parent.realmId)
        ) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }
        resolvedParentObj = parent;
      }

      let id: string;
      if (params.id !== undefined) {
        if (!isStandardObjectIdRef(params.id)) {
          throw new MindError(
            "INVALID_INPUT",
            `Invalid objectId "${params.id}". Object IDs must start with "obj_" and contain only letters, digits, "_", or "-".`,
          );
        }
        assertSafeIdentifier(params.id, "objectId");
        id = params.id;
      } else {
        id = makeId("obj");
      }

      if (parentObjectId !== null) {
        const orgObjects = this.db.listObjects({ orgId: viewerRealm.orgId });
        const objectsById = new Map(orgObjects.map((o) => [o.id, o]));
        assertNoObjectCycle(objectsById, id, parentObjectId);
      }

      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope,
      });

      // Check existing (org_id, lower(kind), lower(name)) strictly within targetRealm + readable realms
      // (matches in hidden realms are completely ignored -> zero existence oracle).
      const matchingByKindName = this.db.findObjectsByKindName(
        viewerRealm.orgId,
        kind,
        name,
      );
      const sameRealmMatch = matchingByKindName.find(
        (o) => o.realmId === targetRealm.id,
      );
      const otherVisibleMatches = matchingByKindName
        .filter(
          (o) =>
            o.realmId !== targetRealm.id &&
            scope.readableLedgerIds.includes(o.realmId),
        )
        .map((o) => {
          const otherRealmRaw = realms.find((r) => r.id === o.realmId);
          const otherRealmPath = otherRealmRaw
            ? vis.sanitizeRealm(otherRealmRaw).path
            : o.realmId;
          return {
            obj: o,
            realmPath: otherRealmPath,
            ref: formatRealmQualifiedObjectRef(otherRealmPath, o.kind, o.name),
          };
        })
        .sort(
          (a, b) =>
            a.realmPath.localeCompare(b.realmPath) ||
            a.obj.id.localeCompare(b.obj.id),
        );

      if (sameRealmMatch) {
        if (params.ifNotExists) {
          const sanitizedExisting = vis.sanitizeObject(sameRealmMatch);
          let drift: ObjectCreateDrift | undefined;
          if (
            params.parentObjectId !== undefined &&
            parentObjectId !== sanitizedExisting.parentObjectId
          ) {
            drift = {
              parentObjectId: {
                existing: sanitizedExisting.parentObjectId,
                requested: parentObjectId,
              },
            };
          }
          if (dedupedAliases.length > 0) {
            const existingExplicitNorms = new Set<string>();
            for (const row of this.db.listObjectAliases([sameRealmMatch.id])) {
              if (!row.isExplicit) continue;
              const norm = row.aliasNorm || normalizeAlias(row.alias);
              if (norm) existingExplicitNorms.add(norm);
            }
            const missing = dedupedAliases
              .filter((a) => !existingExplicitNorms.has(a.aliasNorm))
              .map((a) => a.alias);
            if (missing.length > 0) {
              drift = {
                ...(drift ?? {}),
                aliases: { missing },
              };
            }
          }
          return {
            object: sanitizedExisting,
            created: false,
            ...(drift ? { drift } : {}),
          };
        }
        const safeTargetPath = vis.sanitizeRealm(targetRealm).path;
        throw new MindError(
          "CONFLICT",
          `Object "${kind}:${name}" already exists in realm "${safeTargetPath}".`,
          {
            reason: "object_already_exists",
            existingObjectId: sameRealmMatch.id,
          },
        );
      }

      const isHuman = params.actor.kind === "human";
      if (
        otherVisibleMatches.length > 0 &&
        (!isHuman || params.ifNotExists || !hasExplicitIn)
      ) {
        const firstOther = otherVisibleMatches[0]!;
        const candidates = otherVisibleMatches.map((m) => m.ref);
        const firstSafe = formatShellSafeObjectRef(
          firstOther.ref,
          firstOther.obj.id,
        );
        const message = !isHuman
          ? `Object "${kind}:${name}" already exists in visible realm "${firstOther.realmPath}" (${firstOther.ref}). Reuse the existing object instead of creating a cross-realm duplicate.`
          : params.ifNotExists
            ? `Object "${kind}:${name}" already exists in visible realm "${firstOther.realmPath}".`
            : `Object "${kind}:${name}" already exists in visible realm "${firstOther.realmPath}". Pass --in <realm> explicitly if you intend to create a separate realm-local object.`;
        throw new MindError("CONFLICT", message, {
          reason: "object_exists_in_other_realm",
          existingObjectId: firstOther.obj.id,
          existingRealmPath: firstOther.realmPath,
          candidates,
          try: `meru-mind show ${firstSafe}`,
        });
      }

      if (!hasExplicitIn) {
        const visibleChildren = listVisibleActiveNonInboxChildRealms({
          realms,
          targetRealm,
          scope,
          orgPolicy,
        });
        if (visibleChildren.length > 0) {
          const boundRealmPath = vis.sanitizeRealm(targetRealm).path;
          const sortedChildPaths = visibleChildren
            .map((r) => vis.sanitizeRealm(r).path)
            .sort((a, b) => a.localeCompare(b));
          const MAX_CHILD_REALMS = 20;
          const childRealms = sortedChildPaths.slice(0, MAX_CHILD_REALMS);
          const totalChildRealms = sortedChildPaths.length;
          const PREVIEW_LIMIT = 5;
          const shown = childRealms.slice(0, PREVIEW_LIMIT).join(", ");
          const remaining = totalChildRealms - Math.min(totalChildRealms, PREVIEW_LIMIT);
          const more = remaining > 0 ? `, +${remaining} more` : "";
          const parentRefForHint = resolvedParentObj
            ? (formatImmutableObjectIdRef(resolvedParentObj.id) ?? "<parentObjRef>")
            : null;
          throw new MindError(
            "INVALID_INPUT",
            `object create needs an explicit --in <realm>: "${boundRealmPath}" has child realms (${shown}${more}). Choose the owning realm; use --in ${boundRealmPath} only for objects that belong to the whole scope.`,
            {
              reason: "explicit_realm_required",
              boundRealmPath,
              childRealms,
              totalChildRealms,
              try: formatCreateObjectHint(kind, name, {
                parentObjectId: parentRefForHint,
                ifNotExists: params.ifNotExists,
                aliases:
                  dedupedAliases.length > 0
                    ? dedupedAliases.map((a) => a.alias)
                    : params.aliases,
              }),
            },
          );
        }
      }

      const now = new Date().toISOString();
      const obj: MindObject = {
        id,
        orgId: viewerRealm.orgId,
        parentObjectId,
        realmId: targetRealm.id,
        kind,
        name,
        createdAt: now,
      };
      this.db.insertObject(obj);
      if (dedupedAliases.length > 0) {
        const ownNameNorm = normalizeAlias(obj.name);
        for (const item of dedupedAliases) {
          this.db.upsertObjectAlias({
            orgId: obj.orgId,
            objectId: obj.id,
            alias: item.alias,
            aliasNorm: item.aliasNorm,
            isName: item.aliasNorm === ownNameNorm,
            isExplicit: true,
          });
        }
      }
      this.db.appendChangeLog({
        orgId: obj.orgId,
        realmId: obj.realmId,
        entityType: "object",
        entityId: obj.id,
        op: "create",
        actorId: params.actor.id,
        createdAt: now,
      });
      const sanitizedObj = vis.sanitizeObject(obj);
      if (dedupedAliases.length > 0) {
        sanitizedObj.aliases = dedupedAliases.map((a) => a.alias).sort();
      }
      return {
        object: sanitizedObj,
        created: true,
      };
    });
  }

  createObject(params: CreateObjectInput): MindObject {
    return this.createObjectWithStatus(params).object;
  }

  moveObject(params: {
    actor: Actor;
    viewerRealmId: string;
    objectId: string;
    parentObjectId: string | null;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgAdmin?: boolean;
  }): MindObject {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    if (params.actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can move objects (actor "${params.actor.id}" is "${params.actor.kind}").`,
        {
          try: "meru-mind object move <objRef> --parent <parentRef|none> --as-human",
        },
      );
    }
    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const obj = this.db.getObject(params.objectId);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      assertWriteAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: obj.realmId,
        assetKind: "ledger",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "admin",
        orgAdmin: params.orgAdmin,
      });

      const nextParentId =
        params.parentObjectId !== undefined && params.parentObjectId !== null
          ? params.parentObjectId
          : null;
      if (nextParentId) {
        const parent = this.db.getObject(nextParentId);
        if (
          !parent ||
          parent.orgId !== viewerRealm.orgId ||
          !scope.readableLedgerIds.includes(parent.realmId)
        ) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }
        const orgObjects = this.db.listObjects({ orgId: viewerRealm.orgId });
        const objectsById = new Map(orgObjects.map((o) => [o.id, o]));
        assertNoObjectCycle(objectsById, obj.id, nextParentId);
      }

      this.db.updateObjectParent(obj.id, nextParentId);
      const now = new Date().toISOString();
      this.db.appendChangeLog({
        orgId: obj.orgId,
        realmId: obj.realmId,
        entityType: "object",
        entityId: obj.id,
        op: "move",
        actorId: params.actor.id,
        createdAt: now,
      });
      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope,
      });
      return vis.sanitizeObject({
        ...obj,
        parentObjectId: nextParentId,
      });
    });
  }

  setObjectScope(params: {
    actor: Actor;
    viewerRealmId: string;
    objectId: string;
    scope: string | null;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgAdmin?: boolean;
  }): ObjectScopeSetResult {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    if (params.actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can set object scope (actor "${params.actor.id}" is "${params.actor.kind}").`,
        {
          try: 'meru-mind object set <objRef> --scope "<scope>" --as-human',
        },
      );
    }
    const nextScope =
      params.scope === null
        ? null
        : normalizeScopeText(params.scope, {
            label: "Object scope",
            allowEmpty: true,
            surfaceHint: "Remove any plaintext credential from --scope",
          });

    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const obj = this.db.getObject(params.objectId);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      assertWriteAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: obj.realmId,
        assetKind: "ledger",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "admin",
        orgAdmin: params.orgAdmin,
      });

      const previousScope = obj.scope ?? null;
      this.db.updateObjectScope(obj.id, nextScope);
      const now = new Date().toISOString();
      this.db.appendChangeLog({
        orgId: obj.orgId,
        realmId: obj.realmId,
        entityType: "object",
        entityId: obj.id,
        op: "scope",
        actorId: params.actor.id,
        createdAt: now,
      });

      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope,
      });
      const updated = this.db.getObject(obj.id)!;
      return {
        object: vis.sanitizeObject(updated),
        previousScope,
      };
    });
  }

  setObjectState(params: {
    actor: Actor;
    viewerRealmId: string;
    objectId: string;
    state: ObjectState;
    label?: string;
    since?: string;
    because?: string;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgAdmin?: boolean;
    /** Optional surface-level guard invoked strictly AFTER content write access passes and active rules are detected (e.g. Cookie session rejection without leaking rule existence to non-writers). */
    onActiveRulesGuard?: () => void;
  }): ObjectStateSetResult {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    if (params.state !== "active" && params.state !== "inactive") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid object state "${String(params.state)}": expected "active" or "inactive"`,
      );
    }

    let stateLabel: string | null = null;
    let stateSince: string | null = null;
    let stateEvidenceId: string | null = null;

    if (params.state === "active") {
      if (
        params.label !== undefined ||
        params.since !== undefined ||
        params.because !== undefined
      ) {
        throw new MindError(
          "INVALID_INPUT",
          "--state active cannot be combined with --label, --since, or --because",
        );
      }
    } else {
      const rawLabel = params.label?.trim() ?? "";
      if (!rawLabel || !OBJECT_STATE_LABEL_RE.test(rawLabel)) {
        throw new MindError(
          "INVALID_INPUT",
          `--state inactive requires a valid --label matching /^[a-z0-9][a-z0-9_-]{0,31}$/, got "${params.label ?? ""}"`,
        );
      }
      stateLabel = rawLabel;

      if (params.since !== undefined) {
        stateSince = validateStrictIsoDate(params.since, "--since");
      }

      const rawBecause = params.because?.trim();
      if (params.actor.kind !== "human" && !rawBecause) {
        throw new MindError(
          "INVALID_INPUT",
          `Non-human actors must supply --because <rec_id> when marking an object inactive`,
        );
      }
      if (rawBecause) {
        stateEvidenceId = rawBecause;
      }
    }

    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const obj = this.db.getObject(params.objectId);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      // Enforce basic write permission BEFORE rule inspection so non-writers (e.g. read-only mounts)
      // cannot probe whether active rules exist on objects they are not allowed to mutate.
      // Human actors whose `content` write is denied fall back to `admin` (enabling verified root
      // human org-admins while keeping agents strictly on `content` and preserving archive freeze).
      assertContentOrOrgAdminWrite({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: obj.realmId,
        assetKind: "ledger",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgAdmin: params.orgAdmin,
      });

      const requiresAdminForActiveRules =
        params.state !== "active" &&
        hasActiveRulesOnObjectHierarchy({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          objectId: obj.id,
          includeAncestors: true,
        });
      if (requiresAdminForActiveRules) {
        params.onActiveRulesGuard?.();
      }
      if (requiresAdminForActiveRules && params.actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Only human actors can mark object "${obj.id}" inactive while active rules apply to it or its hierarchy.`,
          {
            try: "meru-mind object set <objRef> --state inactive --label <label> --as-human",
          },
        );
      }

      if (requiresAdminForActiveRules) {
        assertWriteAccess({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: obj.realmId,
          assetKind: "ledger",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "admin",
          orgAdmin: params.orgAdmin,
        });
      }

      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
      });

      if (stateEvidenceId) {
        const rec = this.db.getRecord(stateEvidenceId);
        if (
          !rec ||
          rec.orgId !== viewerRealm.orgId ||
          !vis.canSeeRecord(rec) ||
          rec.sensitivity === "secret" ||
          rec.redactedAt !== null
        ) {
          throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
        }
        if (rec.status !== "active") {
          throw new MindError(
            "INVALID_INPUT",
            `Evidence record "${stateEvidenceId}" has status "${rec.status}" and must be active`,
          );
        }
      }

      this.db.updateObjectState({
        id: obj.id,
        state: params.state,
        stateLabel,
        stateSince,
        stateEvidenceId,
      });

      const now = new Date().toISOString();
      // Store ONLY object.id in change_log.entity_id (never composite obj:rec)
      this.db.appendChangeLog({
        orgId: obj.orgId,
        realmId: obj.realmId,
        entityType: "object",
        entityId: obj.id,
        op: "object_state_changed",
        actorId: params.actor.id,
        createdAt: now,
      });

      const updatedRaw = this.db.getObject(obj.id)!;
      const sanitizedUpdated = vis.sanitizeObject(updatedRaw);

      // Visibility-scoped impact receipt (strictly within readableLedgerIds + readableSeabedIds, excluding stateEvidenceId)
      const linked = this.db.countVisibleLinkedEntriesForObject({
        orgId: viewerRealm.orgId,
        objectId: obj.id,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        excludeEntryId: stateEvidenceId,
      });

      const aliases = this.db
        .listObjectAliases([obj.id])
        .filter(isAliasRowMentionEligible);
      const uniqueNorms = Array.from(new Set(aliases.map((a) => a.aliasNorm)));
      const ownerCounts =
        uniqueNorms.length > 0
          ? this.db.countVisibleAliasOwners({
              orgId: viewerRealm.orgId,
              realmIds: scope.readableLedgerIds,
              aliasNorms: uniqueNorms,
            })
          : new Map<string, number>();

      const allMatchedMentionIds = new Set<string>();
      const aliasHits: Record<string, number> = {};
      let mentionsApproximate = false;

      const MAX_FTS_CANDIDATES = 500;
      for (const alias of aliases) {
        if ((ownerCounts.get(alias.aliasNorm) ?? 0) >= 2) {
          continue;
        }
        const ftsExpr = buildAliasFtsExpr(alias.aliasNorm);
        if (!ftsExpr) {
          aliasHits[alias.alias] = 0;
          continue;
        }
        const ftsRes = this.db.searchFtsUnified({
          ftsExpression: ftsExpr,
          ledgerRealmIds: scope.readableLedgerIds,
          seabedRealmIds: scope.readableSeabedIds,
          includeSuperseded: false,
          perBucketLimit: MAX_FTS_CANDIDATES + 1,
        });
        if (ftsRes.total > MAX_FTS_CANDIDATES) {
          mentionsApproximate = true;
        }

        const candidateRecIds: string[] = [];
        const candidateSeaIds: string[] = [];
        for (const row of ftsRes.rows.slice(0, MAX_FTS_CANDIDATES)) {
          if (stateEvidenceId && row.itemId === stateEvidenceId) continue;
          if (row.sourceType === "record") candidateRecIds.push(row.itemId);
          else if (row.sourceType === "seabed") candidateSeaIds.push(row.itemId);
        }

        const matcher = compileAliasMatcher(alias.aliasNorm);
        const matchedForAlias = new Set<string>();

        if (candidateRecIds.length > 0) {
          const recs = this.db.getRecordsByIds(candidateRecIds);
          for (const rec of recs) {
            if (
              rec.orgId !== viewerRealm.orgId ||
              rec.status !== "active" ||
              rec.redactedAt !== null ||
              rec.sensitivity === "secret" ||
              !vis.canSeeRecord(rec)
            ) {
              continue;
            }
            const text = `${rec.title}\n${extractReadableText(rec.payload)}`;
            const nfkc = text.normalize("NFKC");
            if (matchesCompiledAlias(nfkc, nfkc.toLowerCase(), matcher)) {
              matchedForAlias.add(rec.id);
              allMatchedMentionIds.add(rec.id);
            }
          }
        }

        if (candidateSeaIds.length > 0) {
          const seas = this.db.getSeabedEntriesByIds(candidateSeaIds);
          for (const sea of seas) {
            if (
              sea.orgId !== viewerRealm.orgId ||
              sea.redactedAt !== null ||
              sea.sensitivity === "secret" ||
              !vis.canSeeSeabed(sea)
            ) {
              continue;
            }
            const title = `${sea.kind}${sea.topicId ? ` (${sea.topicId})` : ""}`;
            const text = `${title}\n${sea.text}`;
            const nfkc = text.normalize("NFKC");
            if (matchesCompiledAlias(nfkc, nfkc.toLowerCase(), matcher)) {
              matchedForAlias.add(sea.id);
              allMatchedMentionIds.add(sea.id);
            }
          }
        }

        aliasHits[alias.alias] = matchedForAlias.size;
      }

      return {
        object: sanitizedUpdated,
        affected: {
          linked,
          mentions: allMatchedMentionIds.size,
          ...(mentionsApproximate ? { mentionsApproximate: true } : {}),
        },
        aliasHits,
      };
    });
  }

  updateObjectAliases(params: {
    actor: Actor;
    viewerRealmId: string;
    objectId: string;
    add?: string[];
    remove?: string[];
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgAdmin?: boolean;
  }): ObjectAliasUpdateResult {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    const rawAdds = params.add ?? [];
    const rawRemoves = params.remove ?? [];
    if (rawAdds.length === 0 && rawRemoves.length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        "object alias requires at least one --add or --remove value",
      );
    }

    const validatedAdds = rawAdds.map((r) => validateExplicitAliasInput(r));
    const validatedRemoves = rawRemoves.map((r) => {
      if (/[\r\n]/.test(r)) {
        throw new MindError(
          "INVALID_INPUT",
          "Alias must be a single line with no newline characters",
        );
      }
      const trimmed = r.trim();
      const norm = isPathAliasInput(trimmed)
        ? trimmed.toLowerCase()
        : normalizeAlias(trimmed);
      if (!trimmed || !norm) {
        throw new MindError("INVALID_INPUT", "Alias to remove cannot be empty");
      }
      return { alias: trimmed, aliasNorm: norm };
    });

    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const obj = this.db.getObject(params.objectId);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      const hasAliasRemoval = validatedRemoves.length > 0;
      const hasPathAliasAdd = validatedAdds.some((a) => a.isPathAlias);
      if (hasAliasRemoval && params.actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Only human actors can remove object aliases (actor "${params.actor.id}" is "${params.actor.kind}").`,
          {
            try: "meru-mind object alias <objRef> --remove <alias> --as-human",
          },
        );
      }
      if (hasPathAliasAdd && params.actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Only human actors can add /-prefixed path aliases (actor "${params.actor.id}" is "${params.actor.kind}").`,
          {
            try: 'meru-mind object alias <objRef> --add "/legacy/path" --as-human',
          },
        );
      }

      const requiresAdmin = hasAliasRemoval || hasPathAliasAdd;
      if (requiresAdmin) {
        assertWriteAccess({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: obj.realmId,
          assetKind: "ledger",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "admin",
          orgAdmin: params.orgAdmin,
        });
      } else {
        // Normal alias add: agents strictly require `content` write; human actors fall back to
        // `admin` when `content` is denied (preventing an inverted cliff for verified root admins
        // while keeping archive freeze enforced).
        assertContentOrOrgAdminWrite({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: obj.realmId,
          assetKind: "ledger",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          orgAdmin: params.orgAdmin,
        });
      }

      // V8 anti-squatting: reject path alias ONLY when it collides with an existing VISIBLE realm path
      // (strictly over sanitized visible realms — NEVER inspects hidden realms or hidden ancestors!).
      if (hasPathAliasAdd) {
        const sanitizedVisibleRealms = sanitizeRealmsForScope(realms, scope);
        const visiblePathMap = new Map<string, string>();
        for (const r of sanitizedVisibleRealms.values()) {
          if (r.path.startsWith("/")) {
            visiblePathMap.set(r.path.toLowerCase(), r.path);
          }
        }
        for (const addItem of validatedAdds) {
          if (!addItem.isPathAlias) continue;
          const conflictPath = visiblePathMap.get(addItem.aliasNorm);
          if (conflictPath) {
            throw new MindError(
              "CONFLICT",
              `Path alias "${addItem.alias}" conflicts with existing visible realm "${conflictPath}"`,
            );
          }
        }
      }

      const existingMap = new Map<string, ObjectAlias>(
        this.db
          .listObjectAliases([obj.id])
          .map((row) => [row.aliasNorm, row]),
      );

      const removed: string[] = [];
      for (const rem of validatedRemoves) {
        const existing = existingMap.get(rem.aliasNorm);
        if (!existing) continue;
        if (existing.isName && !existing.isExplicit) {
          throw new MindError(
            "INVALID_INPUT",
            `Cannot remove object's own name alias "${existing.alias}"`,
          );
        }
        if (existing.isName && existing.isExplicit) {
          const reverted: ObjectAlias = {
            ...existing,
            isExplicit: false,
          };
          this.db.upsertObjectAlias(reverted);
          existingMap.set(rem.aliasNorm, reverted);
          removed.push(existing.alias);
        } else {
          this.db.deleteObjectAlias(obj.id, rem.aliasNorm);
          existingMap.delete(rem.aliasNorm);
          removed.push(existing.alias);
        }
      }

      const added: string[] = [];
      for (const addItem of validatedAdds) {
        const existing = existingMap.get(addItem.aliasNorm);
        if (existing && existing.isExplicit) {
          continue;
        }
        const currentExplicitCount = Array.from(existingMap.values()).filter(
          (a) => a.isExplicit,
        ).length;
        if (currentExplicitCount >= MAX_EXPLICIT_ALIASES_PER_OBJECT) {
          throw new MindError(
            "INVALID_INPUT",
            `Object "${obj.id}" reached the maximum of ${MAX_EXPLICIT_ALIASES_PER_OBJECT} explicit aliases`,
          );
        }
        const nextRow: ObjectAlias = {
          orgId: obj.orgId,
          objectId: obj.id,
          alias: addItem.alias,
          aliasNorm: addItem.aliasNorm,
          isName: existing ? existing.isName : false,
          isExplicit: true,
        };
        this.db.upsertObjectAlias(nextRow);
        existingMap.set(addItem.aliasNorm, nextRow);
        added.push(addItem.alias);
      }

      this.db.appendChangeLog({
        orgId: obj.orgId,
        realmId: obj.realmId,
        entityType: "object",
        entityId: obj.id,
        op: "object_alias_updated",
        actorId: params.actor.id,
        createdAt: new Date().toISOString(),
      });

      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope,
      });

      const aliases = Array.from(existingMap.values())
        .filter((a) => a.isExplicit)
        .map((a) => a.alias)
        .sort();

      return {
        object: vis.sanitizeObject(obj),
        aliases,
        added,
        removed,
      };
    });
  }

  getObject(params: {
    viewerRealmId: string;
    objectId: string;
    scopeCeiling?: AccessScope;
  }): MindObject {
    const { viewerRealm, realms, scope } = this.resolveScope({
      viewerRealmId: params.viewerRealmId,
      scopeCeiling: params.scopeCeiling,
    });
    const obj = this.db.getObject(params.objectId);
    if (
      !obj ||
      obj.orgId !== viewerRealm.orgId ||
      !scope.readableLedgerIds.includes(obj.realmId)
    ) {
      throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
    }
    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts: this.db.listMounts(),
      actor: { id: "reader", kind: "agent" },
      viewerRealmId: viewerRealm.id,
      scope,
    });
    return vis.sanitizeObject(obj);
  }

  listObjects(params: {
    viewerRealmId: string;
    realmRef?: string;
    parentObjectId?: string | null;
    kind?: string;
    scopeCeiling?: AccessScope;
  }): MindObject[] {
    const { viewerRealm, realms, scope } = this.resolveScope({
      viewerRealmId: params.viewerRealmId,
      scopeCeiling: params.scopeCeiling,
    });

    let realmIds = scope.readableLedgerIds;
    if (params.realmRef) {
      const target = resolveVisibleRealm({
        realms,
        orgId: viewerRealm.orgId,
        ref: params.realmRef,
        scope,
      });
      realmIds = scope.readableLedgerIds.includes(target.id) ? [target.id] : [];
    }

    if (params.parentObjectId) {
      const parent = this.db.getObject(params.parentObjectId);
      if (
        !parent ||
        parent.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(parent.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }
    }

    const rawObjects = this.db.listObjects({
      orgId: viewerRealm.orgId,
      realmIds,
      parentObjectId: params.parentObjectId,
      kind: params.kind?.trim() || undefined,
    });
    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts: this.db.listMounts(),
      actor: { id: "reader", kind: "agent" },
      viewerRealmId: viewerRealm.id,
      scope,
    });
    return vis.sanitizeObjects(rawObjects);
  }

  deleteObject(params: {
    actor: Actor;
    viewerRealmId: string;
    objectId: string;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgAdmin?: boolean;
  }): boolean {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    if (params.actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can delete objects (actor "${params.actor.id}" is "${params.actor.kind}").`,
        {
          try: "meru-mind object delete <objRef> --as-human",
        },
      );
    }
    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const obj = this.db.getObject(params.objectId);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      assertWriteAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: obj.realmId,
        assetKind: "ledger",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "admin",
        orgAdmin: params.orgAdmin,
      });

      if (this.db.countChildObjects(obj.id) > 0) {
        throw new MindError(
          "CONFLICT",
          `Cannot delete object "${obj.id}" while child objects still exist`,
        );
      }

      if (
        hasActiveRulesOnObjectHierarchy({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          objectId: obj.id,
          includeAncestors: false,
        })
      ) {
        throw new MindError(
          "CONFLICT",
          `Cannot delete object "${obj.id}" while active rule(s) are bound to it`,
        );
      }

      const deleted = this.db.deleteObject(obj.id);
      if (deleted) {
        this.db.appendChangeLog({
          orgId: obj.orgId,
          realmId: obj.realmId,
          entityType: "object",
          entityId: obj.id,
          op: "delete",
          actorId: params.actor.id,
          createdAt: new Date().toISOString(),
        });
      }
      return deleted;
    });
  }

  linkEntryObject(params: {
    actor: Actor;
    viewerRealmId: string;
    entryId: string;
    objectId: string | null;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    /** Verified org-root human admin flag (`role === "admin"`, non-Cookie); strictly ignored for `rule` entries. */
    orgAdmin?: boolean;
  }): LinkObjectResult {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    const isExplicitNone =
      params.objectId === null ||
      params.objectId.trim().toLowerCase() === "none";
    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const rec = this.db.getRecord(params.entryId);
      const sea = rec ? null : this.db.getSeabedEntry(params.entryId);
      if (!rec && !sea) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const entryOrgId = rec ? rec.orgId : sea!.orgId;
      const entryRealmId = rec ? rec.realmId : sea!.realmId;
      const assetKind = rec ? (isRuleAsset(rec) ? "rule" : "ledger") : "seabed";

      if (entryOrgId !== viewerRealm.orgId) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const realmsById = new Map(realms.map((r) => [r.id, r]));
      const allowDescendantSeabedDive =
        assetKind === "seabed" &&
        orgPolicy === "tree" &&
        normalizeWriteScope(params.writeScope) === "subtree" &&
        viewerRealm.parentId !== null &&
        getAncestorIds(realmsById, entryRealmId).includes(viewerRealm.id);
      const readLevel = resolveAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: entryRealmId,
        assetKind,
        explicitDescendantDive: allowDescendantSeabedDive,
        orgPolicy,
      });
      if (readLevel === "none") {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      if (assetKind === "rule") {
        assertWriteAccess({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: entryRealmId,
          assetKind: "rule",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "admin",
        });
      } else {
        assertContentOrOrgAdminWrite({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: entryRealmId,
          assetKind,
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          orgAdmin: params.orgAdmin,
        });
      }

      if (isExplicitNone) {
        if (!rec) {
          throw new MindError(
            "INVALID_INPUT",
            "Only active everyday ledger records (decision, finding, claim, proposal, verdict) can be marked as no-object (--to none); raw seabed entries are not eligible",
          );
        }
        if (!UNFILED_RECORD_KINDS_SET.has(rec.kind) || rec.thingId !== null) {
          throw new MindError(
            "INVALID_INPUT",
            `Record kind "${rec.kind}"${rec.thingId !== null ? " (attached to thing)" : ""} cannot be marked as no-object (--to none)`,
          );
        }
        if (
          rec.status !== "active" ||
          rec.redactedAt !== null ||
          rec.sensitivity === "secret"
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `Only active, non-redacted, non-secret everyday records can be marked as no-object (--to none) (status="${rec.status}", sensitivity="${rec.sensitivity}")`,
          );
        }

        const visibleObjects = this.db.listObjects({
          orgId: viewerRealm.orgId,
          realmIds: scope.readableLedgerIds,
        });
        const { visibleObjectIdSet, visibleObjectKeySet } =
          buildVisibleObjectLookup(visibleObjects);
        const linkedObjectIds = this.db.listObjectIdsForEntry(
          rec.id,
          viewerRealm.orgId,
        );
        const hasVisibleLink = linkedObjectIds.some((oid) =>
          visibleObjectIdSet.has(oid),
        );
        const resourceTags = this.db.listResourceTagsForEntry(
          rec.id,
          viewerRealm.orgId,
        );
        const hasVisibleTag = resourceTags.some((t) =>
          visibleObjectKeySet.has(normalizeObjectTagKey(t)),
        );
        if (hasVisibleLink || hasVisibleTag) {
          throw new MindError(
            "CONFLICT",
            "Cannot mark entry as no-object while linked to visible object(s); unlink objects first",
          );
        }

        this.db.setRecordAboutExplicitNone(rec.id, true);
        if (!rec.aboutExplicitNone) {
          this.db.appendChangeLog({
            orgId: viewerRealm.orgId,
            realmId: rec.realmId,
            entityType: "record",
            entityId: rec.id,
            op: "update",
            actorId: params.actor.id,
            createdAt: new Date().toISOString(),
          });
        }
        return {
          entryId: rec.id,
          orgId: viewerRealm.orgId,
          objectId: null,
          explicitNone: true,
        };
      }

      const obj = this.db.getObject(params.objectId!);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      const link: EntryObjectLink = {
        entryId: params.entryId,
        orgId: viewerRealm.orgId,
        objectId: obj.id,
      };
      this.db.insertEntryObject(link);
      this.db.appendChangeLog({
        orgId: viewerRealm.orgId,
        realmId: entryRealmId,
        entityType: "entry_object",
        entityId: `${params.entryId}:${obj.id}`,
        op: "link",
        actorId: params.actor.id,
        createdAt: new Date().toISOString(),
      });
      return link;
    });
  }

  unlinkEntryObject(params: {
    actor: Actor;
    viewerRealmId: string;
    entryId: string;
    objectId: string;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    /** Verified org-root human admin flag (`role === "admin"`, non-Cookie); strictly ignored for `rule` entries. */
    orgAdmin?: boolean;
  }): boolean {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms, scope } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const rec = this.db.getRecord(params.entryId);
      const sea = rec ? null : this.db.getSeabedEntry(params.entryId);
      if (!rec && !sea) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const entryOrgId = rec ? rec.orgId : sea!.orgId;
      const entryRealmId = rec ? rec.realmId : sea!.realmId;
      const assetKind = rec ? (isRuleAsset(rec) ? "rule" : "ledger") : "seabed";

      if (entryOrgId !== viewerRealm.orgId) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const realmsById = new Map(realms.map((r) => [r.id, r]));
      const allowDescendantSeabedDive =
        assetKind === "seabed" &&
        orgPolicy === "tree" &&
        normalizeWriteScope(params.writeScope) === "subtree" &&
        viewerRealm.parentId !== null &&
        getAncestorIds(realmsById, entryRealmId).includes(viewerRealm.id);
      const readLevel = resolveAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: entryRealmId,
        assetKind,
        explicitDescendantDive: allowDescendantSeabedDive,
        orgPolicy,
      });
      if (readLevel === "none") {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      if (assetKind === "rule") {
        assertWriteAccess({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: entryRealmId,
          assetKind: "rule",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "admin",
        });
      } else {
        assertContentOrOrgAdminWrite({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          targetRealmId: entryRealmId,
          assetKind,
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          orgAdmin: params.orgAdmin,
        });
      }

      const obj = this.db.getObject(params.objectId);
      if (
        !obj ||
        obj.orgId !== viewerRealm.orgId ||
        !scope.readableLedgerIds.includes(obj.realmId)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }

      const removed = this.db.deleteEntryObject(params.entryId, obj.id);
      if (removed) {
        this.db.appendChangeLog({
          orgId: viewerRealm.orgId,
          realmId: entryRealmId,
          entityType: "entry_object",
          entityId: `${params.entryId}:${obj.id}`,
          op: "unlink",
          actorId: params.actor.id,
          createdAt: new Date().toISOString(),
        });
      }
      return removed;
    });
  }

  tagEntryResource(params: {
    actor: Actor;
    viewerRealmId: string;
    entryId: string;
    tag: string;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
  }): ResourceTag {
    if (!params.actor?.id?.trim()) {
      throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
    }
    const normalizedTag = normalizeResourceTag(params.tag);
    return this.db.transaction(() => {
      const { viewerRealm, orgPolicy, realms } = this.resolveScope({
        viewerRealmId: params.viewerRealmId,
        scopeCeiling: params.scopeCeiling,
      });
      const mounts = this.db.listMounts();

      const rec = this.db.getRecord(params.entryId);
      const sea = rec ? null : this.db.getSeabedEntry(params.entryId);
      if (!rec && !sea) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const entryOrgId = rec ? rec.orgId : sea!.orgId;
      const entryRealmId = rec ? rec.realmId : sea!.realmId;
      const assetKind = rec ? (isRuleAsset(rec) ? "rule" : "ledger") : "seabed";

      if (entryOrgId !== viewerRealm.orgId) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const realmsById = new Map(realms.map((r) => [r.id, r]));
      const allowDescendantSeabedDive =
        assetKind === "seabed" &&
        orgPolicy === "tree" &&
        normalizeWriteScope(params.writeScope) === "subtree" &&
        viewerRealm.parentId !== null &&
        getAncestorIds(realmsById, entryRealmId).includes(viewerRealm.id);
      const readLevel = resolveAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: entryRealmId,
        assetKind,
        explicitDescendantDive: allowDescendantSeabedDive,
        orgPolicy,
      });
      if (readLevel === "none") {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      assertWriteAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        targetRealmId: entryRealmId,
        assetKind,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: assetKind === "rule" ? "admin" : "content",
      });

      const resTag: ResourceTag = {
        entryId: params.entryId,
        orgId: viewerRealm.orgId,
        tag: normalizedTag,
      };
      this.db.insertResourceTag(resTag);
      // Store ONLY entryId in change_log.entity_id (zero tag text or unkeyed hash leakage)
      this.db.appendChangeLog({
        orgId: viewerRealm.orgId,
        realmId: entryRealmId,
        entityType: "resource_tag",
        entityId: params.entryId,
        op: "tag",
        actorId: params.actor.id,
        createdAt: new Date().toISOString(),
      });
      return resTag;
    });
  }

  listResourceTags(params: {
    viewerRealmId: string;
    prefix?: string;
    realmRef?: string;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
  }): ResourceTagSummary[] {
    const { viewerRealm, realms, scope } = this.resolveScope({
      viewerRealmId: params.viewerRealmId,
      includeDescendantSeabed: params.includeDescendantSeabed ?? false,
      scopeCeiling: params.scopeCeiling,
    });

    let ledgerRealmIds = scope.readableLedgerIds;
    let seabedRealmIds = scope.readableSeabedIds;

    if (params.realmRef) {
      const target = resolveVisibleRealm({
        realms,
        orgId: viewerRealm.orgId,
        ref: params.realmRef,
        scope,
      });
      ledgerRealmIds = scope.readableLedgerIds.includes(target.id)
        ? [target.id]
        : [];
      seabedRealmIds = scope.readableSeabedIds.includes(target.id)
        ? [target.id]
        : [];
    }

    return this.db.listVisibleResourceTags({
      orgId: viewerRealm.orgId,
      ledgerRealmIds,
      seabedRealmIds,
      prefix: params.prefix,
    });
  }
}
