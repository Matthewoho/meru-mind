import { getAncestorIds, getDescendantIds } from "../policy.js";
import type { DbPort } from "../ports.js";
import {
  countUnicodeCodePoints,
  isBindingRule,
  isMethodologyRule,
  MAX_GUIDANCE_BINDING_RULES,
  normalizeRuleText,
  ROOT_UNBOUND_RULE_ADVISORY_LIMIT,
  RULE_EFFECTIVE_BUDGET_LIMIT,
  RULE_REALM_OWN_LIMIT,
  RULE_TITLE_CODE_POINTS_LIMIT,
} from "../rule-semantics.js";
import {
  type AccessScope,
  type ApplicableGuidance,
  type ApplicableGuidanceMethodology,
  type ApplicableGuidanceOmittedScope,
  type ApplicableGuidanceRule,
  CardStaleReason,
  Distillation,
  type GovernanceInventorySummary,
  LedgerRecord,
  MindObject,
  ObjectBriefRule,
  ObjectCardFreshness,
  Realm,
  RuleBudgetSummary,
  ScopedRuleSource,
  type Sensitivity,
} from "../types.js";
import { buildSnippet } from "../format/snippet.js";
import { computePayloadHash, sha256Bytes } from "./content-hash.js";
import { getDescendantObjectIds, normalizeResourceTag } from "./objects.js";
import { RECENT_PROPOSAL_WINDOW_DAYS } from "./proposals.js";
import {
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
  formatRealmQualifiedObjectRef,
  formatShellSafeArg,
  isRoundTrippableObjectRef,
  parseRefSyntax,
} from "./refs.js";
import type { VisibilityHelpers } from "./visibility.js";

/**
 * Safely normalizes a `<kind>:<name>` string into a resource tag, returning `null`
 * for legacy object names containing whitespace or characters invalid in `resource_tags`.
 */
export function tryNormalizeResourceTag(raw: string): string | null {
  try {
    return normalizeResourceTag(raw);
  } catch {
    return null;
  }
}

/**
 * Resolves a visible `thing` record ID for a rule's `thingId` binding.
 * Returns `null` if the thing is missing, secret, redacted, retracted, or outside viewer scope
 * so hidden things never leak while preserving the rule's non-wall thing scope boundary.
 */
function resolveVisibleThingRef(params: {
  db: DbPort;
  orgId: string;
  thingId: string | null | undefined;
  vis: VisibilityHelpers;
  cache?: Map<string, string | null>;
  excludeSensitivities?: Sensitivity[];
}): string | null {
  const { db, orgId, thingId, vis, cache } = params;
  if (!thingId) return null;
  if (cache?.has(thingId)) return cache.get(thingId) ?? null;
  const excluded = new Set(params.excludeSensitivities ?? ["secret"]);
  const thingRec = db.getRecord(thingId);
  const resolved =
    thingRec &&
    thingRec.orgId === orgId &&
    !excluded.has(thingRec.sensitivity) &&
    thingRec.redactedAt === null &&
    thingRec.status !== "retracted" &&
    vis.canSeeRecord(thingRec)
      ? thingRec.id
      : null;
  cache?.set(thingId, resolved);
  return resolved;
}

/**
 * Formats an expandable ref for a tag-sourced rule (`<kind>:<name>`) qualified by the rule's
 * owning realm path (`/<realm>/<kind>:<name>`, `/<kind>:<name>`, or `@mounted/<alias>/<kind>:<name>`)
 * so `meru-mind show <ref>` never hits `AMBIGUOUS_REF` when multiple realms share `<kind>:<name>`
 * and never resolves to an unrelated realm's object of the same name.
 */
function formatTagRuleSourceRef(params: {
  tag: string;
  ruleRealmId: string;
  vis: VisibilityHelpers;
}): string {
  const colonIdx = params.tag.indexOf(":");
  if (colonIdx > 0 && colonIdx < params.tag.length - 1) {
    const kind = params.tag.slice(0, colonIdx).toLowerCase();
    const name = params.tag.slice(colonIdx + 1);
    if (isRoundTrippableObjectRef(kind, name)) {
      const ruleRealmPath = params.vis.getSanitizedRealmPath(params.ruleRealmId);
      return formatRealmQualifiedObjectRef(ruleRealmPath, kind, name);
    }
  }
  return params.tag;
}

/**
 * Walks `parentObjectId` upward starting from `startObj` strictly over visibility-sanitized objects
 * (`vis.sanitizeObjects(...)`, which already nulls out any parent outside `scope.readableLedgerIds`).
 * Stops immediately if a parent is hidden/missing, guarded by a `visited` cycle set.
 */
export function walkVisibleWithinAncestors(
  sanitizedVisibleObjects: MindObject[],
  startObj: MindObject,
): MindObject[] {
  const byId = new Map(sanitizedVisibleObjects.map((o) => [o.id, o]));
  const chain: MindObject[] = [];
  const visited = new Set<string>();
  let cur: MindObject | undefined = byId.get(startObj.id) ?? startObj;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.push(cur);
    if (!cur.parentObjectId) break;
    const parent = byId.get(cur.parentObjectId);
    if (!parent) break;
    cur = parent;
  }
  return chain;
}

/**
 * Extracts clean readable text body from a rule record for display in object briefs.
 */
export function extractRuleBodyText(rec: LedgerRecord): string {
  if (typeof rec.payload.body === "string" && rec.payload.body.trim()) {
    return rec.payload.body.trim();
  }
  if (typeof rec.payload.summary === "string" && rec.payload.summary.trim()) {
    return rec.payload.summary.trim();
  }
  return buildSnippet({ text: JSON.stringify(rec.payload), maxLen: 240 });
}

function compareRuleOrder(a: LedgerRecord, b: LedgerRecord): number {
  const tA = a.occurredAt ?? a.createdAt;
  const tB = b.occurredAt ?? b.createdAt;
  if (tA !== tB) return tB.localeCompare(tA);
  if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
  return a.id.localeCompare(b.id);
}

export function compareEntriesDesc(a: LedgerRecord, b: LedgerRecord): number {
  const tA = a.occurredAt ?? a.createdAt;
  const tB = b.occurredAt ?? b.createdAt;
  if (tA !== tB) return tB.localeCompare(tA);
  if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
  return b.id.localeCompare(a.id);
}

/**
 * Returns the set of visible governing realm IDs (targetRealm + visible realm ancestors)
 * intersected with `allowedRealmIds` (or `scope.readableLedgerIds`).
 */
export function computeGoverningRealmIds(params: {
  realms: Realm[];
  orgId: string;
  targetRealmId: string;
  scope: AccessScope;
  allowedRealmIds?: Set<string>;
}): Set<string> {
  const orgRealmsById = new Map(
    params.realms
      .filter((r) => r.orgId === params.orgId)
      .map((r) => [r.id, r]),
  );
  const readableSet =
    params.allowedRealmIds ?? new Set(params.scope.readableLedgerIds);
  const out = new Set<string>();
  if (readableSet.has(params.targetRealmId)) {
    out.add(params.targetRealmId);
  }
  for (const aid of getAncestorIds(orgRealmsById, params.targetRealmId)) {
    if (readableSet.has(aid)) {
      out.add(aid);
    }
  }
  return out;
}

/**
 * Classifies a list of active visible rules into Wall rules (no bound objects/tags, OR all bound
 * objects are invisible to the reader so rules never vanish) vs Scoped Object/Tag rules.
 */
export function classifyRulesForViewer(params: {
  db: DbPort;
  orgId: string;
  rules: LedgerRecord[];
  visibleObjectsById: Map<string, MindObject>;
  duplicateObjectKeys: Set<string>;
  vis: VisibilityHelpers;
  excludeSensitivities?: Sensitivity[];
}): {
  wallRules: LedgerRecord[];
  scopedRules: Array<{ rule: LedgerRecord; objectRefs: string[] }>;
} {
  const excludeSensitivities = params.excludeSensitivities ?? ["secret"];
  const excluded = new Set(excludeSensitivities);
  const bindingRules = params.rules.filter(
    (r) => isBindingRule(r) && !excluded.has(r.sensitivity),
  );
  if (bindingRules.length === 0) {
    return { wallRules: [], scopedRules: [] };
  }
  const ruleIds = bindingRules.map((r) => r.id);
  const objIdsByEntry = params.db.listObjectIdsByEntryIds(params.orgId, ruleIds);
  const tagsByEntry = params.db.listResourceTagsByEntryIds(params.orgId, ruleIds);

  const wallRules: LedgerRecord[] = [];
  const scopedRules: Array<{ rule: LedgerRecord; objectRefs: string[] }> = [];
  const thingRefCache = new Map<string, string | null>();

  for (const rule of bindingRules) {
    const rawObjIds = objIdsByEntry.get(rule.id) ?? [];
    const rawTags = tagsByEntry.get(rule.id) ?? [];

    const visibleRefs: string[] = [];
    for (const oid of rawObjIds) {
      const obj = params.visibleObjectsById.get(oid);
      if (obj) {
        const rPath = params.vis.getSanitizedRealmPath(obj.realmId);
        visibleRefs.push(
          formatCanonicalObjectRef(obj, rPath, params.duplicateObjectKeys),
        );
      }
    }
    for (const tag of rawTags) {
      visibleRefs.push(tag);
    }
    if (rule.thingId) {
      const thingRef = resolveVisibleThingRef({
        db: params.db,
        orgId: params.orgId,
        thingId: rule.thingId,
        vis: params.vis,
        cache: thingRefCache,
        excludeSensitivities,
      });
      if (thingRef) {
        visibleRefs.push(thingRef);
      }
    }
    const dedupRefs = Array.from(new Set(visibleRefs)).sort();

    if (dedupRefs.length > 0) {
      scopedRules.push({ rule, objectRefs: dedupRefs });
    } else if (!rule.thingId) {
      // Truly unbound rules (and object-bound rules whose bound objects are all invisible)
      // surface under wallRules so active rules never silently vanish.
      // Rules bound via `thingId` are NEVER promoted to the realm wall; when their thing is
      // unresolvable/invisible they preserve their original thing scope boundary.
      wallRules.push(rule);
    }
  }

  return { wallRules, scopedRules };
}

/**
 * Single centralized fetch for active, non-redacted, non-secret, viewer-visible rule assets
 * (both binding rules and methodologies) across a list of governing realm IDs.
 * Callers MUST immediately partition via `isBindingRule` / `isMethodologyRule`.
 */
export function fetchActiveRuleAssetsInRealms(params: {
  db: DbPort;
  orgId: string;
  realmIds: string[];
  vis: VisibilityHelpers;
  excludeSensitivities?: Sensitivity[];
}): LedgerRecord[] {
  const uniqueRealmIds = Array.from(new Set(params.realmIds));
  if (uniqueRealmIds.length === 0) return [];
  const excludeSensitivities = params.excludeSensitivities ?? ["secret"];
  const excluded = new Set(excludeSensitivities);
  const allowed = new Set(uniqueRealmIds);
  const rawRules = params.db.listRecords({
    realmIds: uniqueRealmIds,
    kinds: ["rule"],
    includeSuperseded: false,
    excludeSensitivities,
    limit: null,
  }).items;
  return rawRules.filter(
    (r) =>
      r.orgId === params.orgId &&
      r.status === "active" &&
      r.redactedAt === null &&
      !excluded.has(r.sensitivity) &&
      allowed.has(r.realmId) &&
      params.vis.canSeeRecord(r),
  );
}

/**
 * Collects Wall rules (realm-level rules without visible object/tag bindings) governing `targetRealmId`.
 */
export function collectWallRules(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  targetRealmId: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects: MindObject[];
  allowedRealmIds?: Set<string>;
  excludeSensitivities?: Sensitivity[];
}): ObjectBriefRule[] {
  const excludeSensitivities = params.excludeSensitivities ?? ["secret"];
  const governing = computeGoverningRealmIds({
    realms: params.realms,
    orgId: params.orgId,
    targetRealmId: params.targetRealmId,
    scope: params.scope,
    allowedRealmIds: params.allowedRealmIds,
  });
  if (governing.size === 0) return [];

  const allRules = fetchActiveRuleAssetsInRealms({
    db: params.db,
    orgId: params.orgId,
    realmIds: Array.from(governing),
    vis: params.vis,
    excludeSensitivities,
  }).filter((r) => isBindingRule(r));

  const visibleObjectsById = new Map(
    params.sanitizedVisibleObjects.map((o) => [o.id, o]),
  );
  const dupKeys = computeDuplicateObjectKeys(params.sanitizedVisibleObjects);
  const { wallRules } = classifyRulesForViewer({
    db: params.db,
    orgId: params.orgId,
    rules: allRules,
    visibleObjectsById,
    duplicateObjectKeys: dupKeys,
    vis: params.vis,
    excludeSensitivities,
  });

  wallRules.sort(compareRuleOrder);
  return wallRules.map((r) => {
    const realmPath = params.vis.getSanitizedRealmPath(r.realmId);
    return {
      id: r.id,
      realmId: r.realmId,
      realmPath,
      title: r.title,
      body: extractRuleBodyText(r),
      scopeSource: "realm",
      sourceRef: realmPath,
      occurredAt: r.occurredAt,
      createdAt: r.createdAt,
    };
  });
}

/**
 * Single authoritative collector for object-scoped rules (object + upward `within` ancestors ONLY;
 * NO Wall rules, NO `--with`).
 *
 * Shared identically by:
 * - `show <object>` (primary object & each `--with` object)
 * - `settle --layer card_object` (`hardFacts.activeRuleIds`)
 * - Deterministic per-reader `V3` freshness computation
 *
 * Enforces L8 (object ∪ tag union) and L9 (same-`kind:name` visible objects within governing realms),
 * strictly bounded to each object's governing realms (object's realm + visible realm ancestors)
 * intersected with `allowedRealmIds` when supplied.
 */
export function collectObjectScopedRules(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  object: MindObject | null;
  objectKind: string;
  objectName: string;
  scopedRealmId?: string | null;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects: MindObject[];
  scopeSource?: ScopedRuleSource;
  allowedRealmIds?: Set<string>;
  /** Optional explicit governing realm set override (e.g. target record's realm + ancestors for I3 write echo) */
  governingRealmOverride?: Set<string>;
  excludeSensitivities?: Sensitivity[];
}): ObjectBriefRule[] {
  const { db, realms, orgId, scope, vis, sanitizedVisibleObjects } = params;
  const excluded = new Set(params.excludeSensitivities ?? ["secret"]);
  const scopeSource: ScopedRuleSource = params.scopeSource ?? "object";
  const dupKeys = computeDuplicateObjectKeys(sanitizedVisibleObjects);
  const effectiveReadableSet =
    params.allowedRealmIds ?? new Set(scope.readableLedgerIds);

  const ruleMap = new Map<string, { rec: LedgerRecord; sourceRef: string }>();

  const considerCandidateIds = (
    candidateIds: string[],
    governing: Set<string>,
    resolveSourceRef: string | ((rec: LedgerRecord) => string),
  ): void => {
    const unique = Array.from(new Set(candidateIds));
    if (unique.length === 0 || governing.size === 0) return;
    const recs = db.getRecordsByIds(unique);
    for (const r of recs) {
      if (
        r.orgId !== orgId ||
        !isBindingRule(r) ||
        r.status !== "active" ||
        r.redactedAt !== null ||
        excluded.has(r.sensitivity) ||
        !governing.has(r.realmId) ||
        !vis.canSeeRecord(r)
      ) {
        continue;
      }
      if (!ruleMap.has(r.id)) {
        const sRef =
          typeof resolveSourceRef === "function"
            ? resolveSourceRef(r)
            : resolveSourceRef;
        ruleMap.set(r.id, { rec: r, sourceRef: sRef });
      }
    }
  };

  if (params.object) {
    const ancestorChain = walkVisibleWithinAncestors(
      sanitizedVisibleObjects,
      params.object,
    );
    for (const node of ancestorChain) {
      const governing =
        params.governingRealmOverride ??
        computeGoverningRealmIds({
          realms,
          orgId,
          targetRealmId: node.realmId,
          scope,
          allowedRealmIds: effectiveReadableSet,
        });
      if (governing.size === 0) continue;

      const nodeRealmPath = vis.getSanitizedRealmPath(node.realmId);
      const sourceRef = formatCanonicalObjectRef(node, nodeRealmPath, dupKeys);
      const normTag = tryNormalizeResourceTag(`${node.kind}:${node.name}`);

      // L9: Include this object AND any visible same-kind:name objects inside its governing realms
      const sameNameObjIds = sanitizedVisibleObjects
        .filter(
          (o) =>
            o.id === node.id ||
            (governing.has(o.realmId) &&
              o.kind.toLowerCase() === node.kind.toLowerCase() &&
              o.name.toLowerCase() === node.name.toLowerCase()),
        )
        .map((o) => o.id);

      const viaObjIds = db.listEntryIdsForObjects(orgId, sameNameObjIds);
      // L8: Include rules bound via resource_tags matching kind:name (skip when legacy name has spaces)
      const viaTagIds = normTag
        ? db.listEntryIdsByResourceTag(orgId, normTag)
        : [];
      considerCandidateIds([...viaObjIds, ...viaTagIds], governing, sourceRef);
    }
  } else {
    // Tag-only object ref (no real MindObject row)
    const normTag = tryNormalizeResourceTag(
      `${params.objectKind}:${params.objectName}`,
    );
    if (normTag) {
      const governing =
        params.governingRealmOverride ??
        (params.scopedRealmId
          ? computeGoverningRealmIds({
              realms,
              orgId,
              targetRealmId: params.scopedRealmId,
              scope,
              allowedRealmIds: effectiveReadableSet,
            })
          : effectiveReadableSet);
      const viaTagIds = db.listEntryIdsByResourceTag(orgId, normTag);
      considerCandidateIds(viaTagIds, governing, (rec) =>
        formatTagRuleSourceRef({ tag: normTag, ruleRealmId: rec.realmId, vis }),
      );
    }
  }

  return Array.from(ruleMap.values())
    .sort((a, b) => compareRuleOrder(a.rec, b.rec))
    .map(({ rec, sourceRef }) => ({
      id: rec.id,
      realmId: rec.realmId,
      realmPath: vis.getSanitizedRealmPath(rec.realmId),
      title: rec.title,
      body: extractRuleBodyText(rec),
      scopeSource,
      sourceRef,
      occurredAt: rec.occurredAt,
      createdAt: rec.createdAt,
    }));
}

/**
 * Single authoritative collector for visible active decision chain heads on an object.
 * Shared identically by `show <object>`, `settle card_object`, and `V3` freshness.
 */
export function collectActiveDecisionHeads(params: {
  db: DbPort;
  orgId: string;
  entryIds: string[];
  vis: VisibilityHelpers;
  allowedRealmIds: Set<string>;
}): LedgerRecord[] {
  const unique = Array.from(new Set(params.entryIds));
  if (unique.length === 0 || params.allowedRealmIds.size === 0) return [];
  return params.db
    .getRecordsByIds(unique)
    .filter(
      (r) =>
        r.orgId === params.orgId &&
        r.kind === "decision" &&
        r.status === "active" &&
        r.supersededById === null &&
        r.redactedAt === null &&
        r.sensitivity !== "secret" &&
        params.allowedRealmIds.has(r.realmId) &&
        params.vis.canSeeRecord(r),
    )
    .sort(compareEntriesDesc);
}

/**
 * Checks whether an object (or any of its `within` descendants, and optionally `within` ancestors)
 * is governed by ANY active non-redacted non-secret rule, using the exact same governance
 * definition as read-side `collectObjectScopedRules` (L8 object ∪ tag + L9 same-`kind:name`
 * objects inside each target object's governing realms `ancestors(o.realmId) ∪ {o.realmId}`).
 *
 * Used strictly by I4 subtractive write guards (`setObjectState` to inactive, `deleteObject`).
 * - Strictly excludes sibling realms and `secret` rules (zero cross-wall probe or sibling DoS).
 * - Strictly requires governing rules of object `o` to reside in `ancestors(o.realmId) ∪ {o.realmId}`
 *   (prevents child realms from linking a descendant rule directly onto a parent object to DoS-lock it).
 * - Includes L9 same-`kind:name` ancestor objects so `/service:api` rules protect `/b1/service:api`.
 */
export function hasActiveRulesOnObjectHierarchy(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  objectId: string;
  includeAncestors?: boolean;
}): boolean {
  const root = params.db.getObject(params.objectId);
  if (!root || root.orgId !== params.orgId) return false;

  const orgRealms = params.realms.filter((r) => r.orgId === params.orgId);
  const orgRealmsById = new Map(orgRealms.map((r) => [r.id, r]));
  const lineageRealms = new Set<string>([
    root.realmId,
    ...getAncestorIds(orgRealmsById, root.realmId),
    ...getDescendantIds(orgRealms, root.realmId),
  ]);

  const lineageObjects = params.db.listObjects({
    orgId: params.orgId,
    realmIds: Array.from(lineageRealms),
  });
  const byId = new Map(lineageObjects.map((o) => [o.id, o]));
  if (!byId.has(root.id)) {
    byId.set(root.id, root);
  }

  const targetObjIds = new Set<string>([
    root.id,
    ...getDescendantObjectIds(lineageObjects, root.id),
  ]);

  if (params.includeAncestors) {
    const visited = new Set<string>([root.id]);
    let cur: MindObject | undefined = root;
    while (cur?.parentObjectId && !visited.has(cur.parentObjectId)) {
      visited.add(cur.parentObjectId);
      const parent = byId.get(cur.parentObjectId);
      if (!parent) break;
      targetObjIds.add(parent.id);
      cur = parent;
    }
  }

  // Group lineage objects by case-folded `(kind, name)` for L9 same-name governance lookup
  // (matches read-side `collectObjectScopedRules` case-insensitive comparison 1-for-1).
  const objectsByKindName = new Map<string, MindObject[]>();
  for (const o of lineageObjects) {
    const key = `${o.kind.toLowerCase()}\0${o.name.toLowerCase()}`;
    let list = objectsByKindName.get(key);
    if (!list) {
      list = [];
      objectsByKindName.set(key, list);
    }
    list.push(o);
  }

  // Map each candidate entryId -> union of governing realms in which a rule would govern at least one target object `o`.
  const allowedRealmsByEntryId = new Map<string, Set<string>>();
  const addCandidates = (entryIds: string[], govRealms: Set<string>): void => {
    for (const eid of entryIds) {
      let allowed = allowedRealmsByEntryId.get(eid);
      if (!allowed) {
        allowed = new Set<string>();
        allowedRealmsByEntryId.set(eid, allowed);
      }
      for (const rid of govRealms) {
        allowed.add(rid);
      }
    }
  };

  for (const oid of targetObjIds) {
    const o = byId.get(oid);
    if (!o) continue;
    const objGovRealms = new Set<string>([
      o.realmId,
      ...getAncestorIds(orgRealmsById, o.realmId),
    ]);

    // L8 + L9 direct object links: `o` itself plus any same-(kind,name) object in `objGovRealms` (case-insensitive)
    const sameNameObjs =
      objectsByKindName.get(`${o.kind.toLowerCase()}\0${o.name.toLowerCase()}`) ??
      [];
    const governingObjIds = new Set<string>([o.id]);
    for (const peer of sameNameObjs) {
      if (objGovRealms.has(peer.realmId)) {
        governingObjIds.add(peer.id);
      }
    }
    addCandidates(
      params.db.listEntryIdsForObjects(params.orgId, Array.from(governingObjIds)),
      objGovRealms,
    );

    // L8 resource-tag matches in `objGovRealms`
    const normTag = tryNormalizeResourceTag(`${o.kind}:${o.name}`);
    if (normTag) {
      addCandidates(
        params.db.listEntryIdsByResourceTag(params.orgId, normTag),
        objGovRealms,
      );
    }
  }

  if (allowedRealmsByEntryId.size === 0) return false;
  const recs = params.db.getRecordsByIds(Array.from(allowedRealmsByEntryId.keys()));
  return recs.some(
    (r) =>
      r.orgId === params.orgId &&
      isBindingRule(r) &&
      r.status === "active" &&
      r.redactedAt === null &&
      r.sensitivity !== "secret" &&
      Boolean(allowedRealmsByEntryId.get(r.id)?.has(r.realmId)),
  );
}

/**
 * Single authoritative entry-ID collector for a real `MindObject` used identically by
 * `settle --layer card_object` and deterministic per-reader `V3` freshness evaluation.
 * Collects entries linked to the object + its visible `within` descendants inside `allowedRealmIds`,
 * unioned with `resource_tags` matching `<kind>:<name>`.
 */
export function collectObjectCardEntryIds(params: {
  db: DbPort;
  orgId: string;
  object: MindObject;
  sanitizedVisibleObjects: MindObject[];
  allowedRealmIds: Set<string>;
}): string[] {
  const objectsInAllowed = params.sanitizedVisibleObjects.filter((o) =>
    params.allowedRealmIds.has(o.realmId),
  );
  const subtreeObjIds = [
    params.object.id,
    ...getDescendantObjectIds(objectsInAllowed, params.object.id),
  ];
  const viaObj = params.db.listEntryIdsForObjects(params.orgId, subtreeObjIds);
  const normTag = tryNormalizeResourceTag(
    `${params.object.kind}:${params.object.name}`,
  );
  const viaTag = normTag
    ? params.db.listEntryIdsByResourceTag(params.orgId, normTag)
    : [];
  return Array.from(new Set([...viaObj, ...viaTag]));
}

/**
 * Matches the EXACT full ECMA-262 horizontal `\s` whitespace set (all non-line-terminator
 * code points matched by JS `/\s/`): ASCII space/tab, NBSP, Ogham space, U+2000..U+200A,
 * narrow NBSP, medium mathematical space, CJK full-width space, and BOM/ZWNBSP.
 * (All line-breaking `\s` characters are normalized to `\n` before per-line classification.)
 */
function isMarkdownSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Linear-time O(n) classifier for a single trimmed line body after iteratively peeling arbitrary
 * leading whitespace, blockquote `>`, and CommonMark list markers (`- `, `* `, `+ `, `1. `, `1) `).
 * Zero backtracking regexes — safe against 32 KB adversarial inputs.
 */
function classifyMarkdownHeadingLine(line: string): {
  listMarkers: string[];
  headingKind: "atx" | "setext" | null;
  atxText: string;
} {
  let end = line.length;
  while (end > 0 && isMarkdownSpace(line.charCodeAt(end - 1))) {
    end--;
  }
  let pos = 0;
  const listMarkers: string[] = [];

  while (pos < end) {
    while (pos < end && isMarkdownSpace(line.charCodeAt(pos))) {
      pos++;
    }
    if (pos >= end) break;

    const ch = line.charCodeAt(pos);
    // Blockquote marker `>`
    if (ch === 0x3e /* '>' */) {
      pos++;
      if (pos < end && isMarkdownSpace(line.charCodeAt(pos))) {
        pos++;
      }
      continue;
    }

    // Unordered list marker `-`, `*`, `+` followed by space/tab AND non-empty rest
    if (
      (ch === 0x2d /* '-' */ || ch === 0x2a /* '*' */ || ch === 0x2b /* '+' */) &&
      pos + 1 < end &&
      isMarkdownSpace(line.charCodeAt(pos + 1))
    ) {
      const marker = line[pos]!;
      let next = pos + 1;
      while (next < end && isMarkdownSpace(line.charCodeAt(next))) {
        next++;
      }
      if (next < end) {
        listMarkers.push(marker);
        pos = next;
        continue;
      }
    }

    // Ordered list marker: 1..9 ASCII digits + `.` or `)` followed by space/tab AND non-empty rest
    if (ch >= 0x30 && ch <= 0x39) {
      let d = pos;
      while (d < end && d - pos < 9 && line.charCodeAt(d) >= 0x30 && line.charCodeAt(d) <= 0x39) {
        d++;
      }
      if (
        d > pos &&
        d < end &&
        (line.charCodeAt(d) === 0x2e /* '.' */ || line.charCodeAt(d) === 0x29 /* ')' */) &&
        d + 1 < end &&
        isMarkdownSpace(line.charCodeAt(d + 1))
      ) {
        const marker = line.slice(pos, d + 1);
        let next = d + 1;
        while (next < end && isMarkdownSpace(line.charCodeAt(next))) {
          next++;
        }
        if (next < end) {
          listMarkers.push(marker);
          pos = next;
          continue;
        }
      }
    }

    break;
  }

  if (pos >= end) {
    return { listMarkers, headingKind: null, atxText: "" };
  }

  // Check CommonMark ATX heading: 1..6 `#` followed by end-of-line or space/tab
  if (line.charCodeAt(pos) === 0x23 /* '#' */) {
    let h = pos;
    while (h < end && h - pos < 6 && line.charCodeAt(h) === 0x23) {
      h++;
    }
    if (h === end || isMarkdownSpace(line.charCodeAt(h))) {
      let textStart = h;
      while (textStart < end && isMarkdownSpace(line.charCodeAt(textStart))) {
        textStart++;
      }
      // CommonMark optional closing `#` sequence (must be preceded by space/tab or be entire text)
      let textEnd = end;
      let hashEnd = textEnd;
      while (hashEnd > textStart && line.charCodeAt(hashEnd - 1) === 0x23) {
        hashEnd--;
      }
      if (hashEnd < textEnd && (hashEnd === textStart || isMarkdownSpace(line.charCodeAt(hashEnd - 1)))) {
        textEnd = hashEnd;
        while (textEnd > textStart && isMarkdownSpace(line.charCodeAt(textEnd - 1))) {
          textEnd--;
        }
      }
      return {
        listMarkers,
        headingKind: "atx",
        atxText: line.slice(textStart, textEnd),
      };
    }
  }

  // Check CommonMark Setext underline: non-empty sequence of all `=` OR all `-`
  const firstCode = line.charCodeAt(pos);
  if (firstCode === 0x3d /* '=' */ || firstCode === 0x2d /* '-' */) {
    let allSame = true;
    for (let k = pos + 1; k < end; k++) {
      if (line.charCodeAt(k) !== firstCode) {
        allSame = false;
        break;
      }
    }
    if (allSame) {
      return { listMarkers, headingKind: "setext", atxText: "" };
    }
  }

  return { listMarkers, headingKind: null, atxText: "" };
}

/**
 * Strips leading blockquote markers (`>`) and trailing spaces in O(n) linear time.
 */
function stripLeadingBlockquotesLinear(line: string): string {
  let end = line.length;
  while (end > 0 && isMarkdownSpace(line.charCodeAt(end - 1))) {
    end--;
  }
  let pos = 0;
  while (pos < end) {
    let scan = pos;
    while (scan < end && isMarkdownSpace(line.charCodeAt(scan))) {
      scan++;
    }
    if (scan < end && line.charCodeAt(scan) === 0x3e /* '>' */) {
      pos = scan + 1;
      if (pos < end && isMarkdownSpace(line.charCodeAt(pos))) {
        pos++;
      }
      continue;
    }
    break;
  }
  return line.slice(pos, end);
}

/**
 * Prompt-injection guard for L3 narrative cards (`#7`):
 * - Normalizes ALL ASCII and Unicode line breaks (`\r\n`, lone `\r`, `\u2028`, `\u2029`, `\u0085`, `\v`, `\f`)
 *   and strips NUL bytes before line splitting.
 * - Uses O(n) linear-time container peeling (`classifyMarkdownHeadingLine`, zero regex backtracking)
 *   to demote ATX headings and neutralize Setext underlines at arbitrary container nesting depth.
 * - Enforces an explicit output-invariant post-check on EVERY emitted line body (`classifyMarkdownHeadingLine(outBody)`)
 *   so reconstructed lines (e.g. `- #` -> empty ATX) can NEVER turn back into a Setext underline (`-`) or ATX heading.
 * - Prefixes every line as a flat blockquote (`> ...`) so narrative text produces ZERO CommonMark headings.
 */
export function sanitizeNarrativeForAgent(md: string): string {
  const normalized = md
    .replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, "\n")
    .replace(/\u0000/g, "")
    .trim();
  if (!normalized) return "> _(empty)_";
  const lines = normalized.split("\n");
  return lines
    .map((rawLine) => {
      const parsed = classifyMarkdownHeadingLine(rawLine);
      const listPrefix =
        parsed.listMarkers.length > 0 ? `${parsed.listMarkers.join(" ")} ` : "";

      let outBody: string;
      if (parsed.headingKind === "atx") {
        // Empty ATX (e.g. `#`, `- #`, `> - ##`) discards listPrefix so it can NEVER become `> -` (Setext H2)!
        outBody = parsed.atxText ? `${listPrefix}**${parsed.atxText}**` : "";
      } else if (parsed.headingKind === "setext") {
        outBody = `${listPrefix}—`;
      } else {
        outBody = stripLeadingBlockquotesLinear(rawLine);
      }

      // Output-invariant post-check: guarantee the emitted line body itself can NEVER parse as ATX or Setext
      if (outBody && classifyMarkdownHeadingLine(outBody).headingKind !== null) {
        outBody = "—";
      }

      return outBody ? `> ${outBody}` : ">";
    })
    .join("\n");
}

/**
 * Computes a deterministic per-realm SHA-256 fingerprint of sorted active finding IDs.
 * Persisted internally inside `card_object.hardFacts.activeFindingDigestByRealm` (and stripped
 * by `sanitizeDistillation`) so full-50 capped cards detect any finding-set mutation — even
 * a same-millisecond retire + backdated-write swap that leaves count and top-50 unchanged.
 */
export function computeActiveFindingDigestByRealm(
  findings: ReadonlyArray<Pick<LedgerRecord, "id" | "realmId">>,
): Record<string, string> {
  const byRealm = new Map<string, Set<string>>();
  for (const f of findings) {
    let set = byRealm.get(f.realmId);
    if (!set) {
      set = new Set<string>();
      byRealm.set(f.realmId, set);
    }
    set.add(f.id);
  }
  const out: Record<string, string> = {};
  for (const [realmId, idSet] of byRealm.entries()) {
    const sorted = Array.from(idSet).sort();
    out[realmId] = sha256Bytes(Buffer.from(sorted.join("\n"), "utf8"));
  }
  return out;
}

/**
 * Deterministic per-reader V3 freshness evaluation for `card_object` distillations.
 *
 * - Computed strictly on-the-fly per reader; NEVER persisted, cached, or emitted in live-pulse/ETag.
 * - Evaluates strictly within `readerVisibleLedgerRealms ∩ dist.hardFacts.basisRealmIds`
 *   so hidden sibling entries never flip a card stale AND wider readers never see false staleness.
 * - Missing or malformed `basisRealmIds` fails safe to `hard_stale`.
 * - Uses the exact same `collectObjectCardEntryIds`, `collectActiveDecisionHeads`, and
 *   `collectObjectScopedRules` (object + upward `within` ancestors ONLY; NO Wall rules; NO `--with`)
 *   that `settle card_object` used at write time.
 */
export function evaluateCardObjectFreshness(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  dist: Distillation;
  object: MindObject;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects: MindObject[];
}): ObjectCardFreshness {
  const { db, realms, orgId, dist, object, scope, vis, sanitizedVisibleObjects } =
    params;

  const rawBasis = dist.hardFacts?.basisRealmIds;
  if (
    !Array.isArray(rawBasis) ||
    !rawBasis.every((x) => typeof x === "string")
  ) {
    const msg = "已过时：卡片缺少基线范围信息（需重新 settle）";
    return {
      status: "hard_stale",
      reasons: [
        {
          kind: "missing_basis",
          message: msg,
        },
      ],
      summaryLine: msg,
      addedDecisionIds: [],
      removedDecisionIds: [],
      addedRuleIds: [],
      removedRuleIds: [],
      addedFindingIds: [],
      removedFindingIds: [],
    };
  }

  const readerLedgerSet = new Set(scope.readableLedgerIds);
  const effectiveRealms = new Set(
    rawBasis.filter((rid) => readerLedgerSet.has(rid)),
  );

  const cardEntryIds = collectObjectCardEntryIds({
    db,
    orgId,
    object,
    sanitizedVisibleObjects,
    allowedRealmIds: effectiveRealms,
  });
  const cardEntryRecords =
    cardEntryIds.length > 0 ? db.getRecordsByIds(cardEntryIds) : [];
  const currentDecisions = collectActiveDecisionHeads({
    db,
    orgId,
    entryIds: cardEntryIds,
    vis,
    allowedRealmIds: effectiveRealms,
  });
  const currentRules = collectObjectScopedRules({
    db,
    realms,
    orgId,
    object,
    objectKind: object.kind,
    objectName: object.name,
    scopedRealmId: object.realmId,
    scope,
    vis,
    sanitizedVisibleObjects,
    scopeSource: "object",
    allowedRealmIds: effectiveRealms,
  });
  const currentFindings = cardEntryRecords
    .filter(
      (r) =>
        r.orgId === orgId &&
        r.kind === "finding" &&
        r.status === "active" &&
        r.supersededById === null &&
        r.redactedAt === null &&
        r.sensitivity !== "secret" &&
        effectiveRealms.has(r.realmId) &&
        vis.canSeeRecord(r),
    )
    .sort(compareEntriesDesc);

  const baseDecisionIds = Array.isArray(dist.hardFacts?.activeDecisionIds)
    ? dist.hardFacts.activeDecisionIds.filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  const rawBaseRuleIds = Array.isArray(dist.hardFacts?.activeRuleIds)
    ? dist.hardFacts.activeRuleIds.filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  const CARD_OBJECT_FINDING_SNAPSHOT_CAP = 50;
  let baseFindingIds: string[];
  if (Array.isArray(dist.hardFacts?.recentFindingIds)) {
    baseFindingIds = dist.hardFacts.recentFindingIds.filter(
      (x): x is string => typeof x === "string",
    );
  } else {
    // Legacy pre-v0.10.3 card_object snapshots did not store `hardFacts.recentFindingIds`;
    // reconstruct the cited finding set directly from `dist.sourceIds` inside `effectiveRealms`.
    const uniqueSourceIds = Array.from(new Set(dist.sourceIds));
    const sourceRecs =
      uniqueSourceIds.length > 0 ? db.getRecordsByIds(uniqueSourceIds) : [];
    const sourceRecById = new Map(sourceRecs.map((r) => [r.id, r]));
    baseFindingIds = [];
    for (const sid of uniqueSourceIds) {
      const rec = sourceRecById.get(sid);
      if (
        rec &&
        rec.orgId === orgId &&
        rec.kind === "finding" &&
        rec.sensitivity !== "secret" &&
        effectiveRealms.has(rec.realmId) &&
        vis.canSeeRecord(rec)
      ) {
        baseFindingIds.push(rec.id);
      }
    }
  }

  const curDecisionIds = currentDecisions.map((d) => d.id);
  const curRuleIds = currentRules.map((r) => r.id);
  const curFindingIds = currentFindings.map((f) => f.id);
  const curDecisionSet = new Set(curDecisionIds);
  const curRuleSet = new Set(curRuleIds);
  const curFindingSet = new Set(curFindingIds);

  // Legacy pre-v0.9.5 card_object snapshots could store methodology IDs in activeRuleIds.
  // Exclude known visible methodologies from the expected-binding snapshot set so upgrades
  // never falsely flip cards to hard_stale / rule_removed while real binding rule removals
  // still trigger hard_stale immediately.
  const baseRuleIds = rawBaseRuleIds.filter((id) => {
    if (curRuleSet.has(id)) return true;
    const rec = db.getRecord(id);
    if (
      rec &&
      rec.orgId === orgId &&
      rec.sensitivity !== "secret" &&
      vis.canSeeRecord(rec) &&
      isMethodologyRule(rec)
    ) {
      return false;
    }
    return true;
  });

  const baseDecisionSet = new Set(baseDecisionIds);
  const baseRuleSet = new Set(baseRuleIds);
  const baseFindingSet = new Set(baseFindingIds);

  const removedDecisionIds = baseDecisionIds.filter(
    (id) => !curDecisionSet.has(id),
  );
  const addedDecisionIds = curDecisionIds.filter(
    (id) => !baseDecisionSet.has(id),
  );
  const removedRuleIds = baseRuleIds.filter((id) => !curRuleSet.has(id));
  const addedRuleIds = curRuleIds.filter((id) => !baseRuleSet.has(id));
  const removedFindingIds = baseFindingIds.filter(
    (id) => !curFindingSet.has(id),
  );

  // Finding additions: when snapshot had < 50 findings, every active finding at settle time
  // was captured so exact delta is provable. When snapshot hit the 50-item cap, detect new
  // findings honestly without fabricating a `+N` count from two 50-item windows.
  const snapshotWasCapped =
    baseFindingIds.length >= CARD_OBJECT_FINDING_SNAPSHOT_CAP;
  const snapshotCreatedAt =
    typeof dist.hardFacts?.computedAt === "string"
      ? dist.hardFacts.computedAt
      : dist.createdAt;
  let addedFindingIds: string[];
  let hasNewFindings = false;
  let hasUncitedFindingsRemoved = false;
  let hasExactFindingDelta = false;
  if (!snapshotWasCapped) {
    addedFindingIds = curFindingIds.filter((id) => !baseFindingSet.has(id));
    hasNewFindings = addedFindingIds.length > 0;
    hasExactFindingDelta = true;
  } else {
    const top50NewIds =
      removedFindingIds.length === 0
        ? currentFindings
            .slice(0, CARD_OBJECT_FINDING_SNAPSHOT_CAP)
            .filter((f) => !baseFindingSet.has(f.id))
            .map((f) => f.id)
        : [];
    const createdAfterIds = currentFindings
      .filter((f) => !baseFindingSet.has(f.id) && f.createdAt > snapshotCreatedAt)
      .map((f) => f.id);
    const curCountByRealm = new Map<string, number>();
    for (const f of currentFindings) {
      curCountByRealm.set(f.realmId, (curCountByRealm.get(f.realmId) ?? 0) + 1);
    }
    const rawCountByRealm = dist.hardFacts?.activeFindingCountByRealm;
    const hasCountByRealm =
      rawCountByRealm !== null &&
      typeof rawCountByRealm === "object" &&
      !Array.isArray(rawCountByRealm);
    const baseCountByRealm = (
      hasCountByRealm ? rawCountByRealm : null
    ) as Record<string, unknown> | null;

    let countIncreased = false;
    let sameOrMoreDigestChanged = false;
    let removedOnlyDigestChanged = false;
    if (baseCountByRealm) {
      let baseTotal = 0;
      for (const rid of effectiveRealms) {
        const v = baseCountByRealm[rid];
        const baseCnt =
          typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
        baseTotal += baseCnt;
        const curCnt = curCountByRealm.get(rid) ?? 0;
        if (curCnt > baseCnt) {
          countIncreased = true;
        }
      }
      if (currentFindings.length > baseTotal) {
        countIncreased = true;
      }
    }
    const rawDigestByRealm = dist.hardFacts?.activeFindingDigestByRealm;
    if (
      rawDigestByRealm &&
      typeof rawDigestByRealm === "object" &&
      !Array.isArray(rawDigestByRealm)
    ) {
      const currentDigestByRealm =
        computeActiveFindingDigestByRealm(currentFindings);
      for (const rid of effectiveRealms) {
        const rawBase = (rawDigestByRealm as Record<string, unknown>)[rid];
        const baseDigest = typeof rawBase === "string" ? rawBase : null;
        const curDigest = currentDigestByRealm[rid] ?? null;
        if (baseDigest !== curDigest) {
          if (baseCountByRealm) {
            const rawCnt = baseCountByRealm[rid];
            const baseCnt =
              typeof rawCnt === "number" &&
              Number.isFinite(rawCnt) &&
              rawCnt >= 0
                ? rawCnt
                : 0;
            const curCnt = curCountByRealm.get(rid) ?? 0;
            // Pigeonhole: changed digest with curCnt >= baseCnt proves at least one finding
            // was newly added (e.g. same-millisecond swap 51 -> 51); curCnt < baseCnt with no
            // top-50 / post-settle additions indicates historical uncited removal/retirement.
            if (curCnt >= baseCnt) {
              sameOrMoreDigestChanged = true;
            } else {
              removedOnlyDigestChanged = true;
            }
          } else {
            sameOrMoreDigestChanged = true;
          }
        }
      }
    }
    addedFindingIds = Array.from(new Set([...top50NewIds, ...createdAfterIds]));
    hasNewFindings =
      addedFindingIds.length > 0 || countIncreased || sameOrMoreDigestChanged;
    hasUncitedFindingsRemoved = !hasNewFindings && removedOnlyDigestChanged;
    hasExactFindingDelta = false;
  }

  const reasons: CardStaleReason[] = [];
  const hardReasonMsgs: string[] = [];

  for (const id of removedDecisionIds) {
    const rec = db.getRecord(id);
    const headId =
      rec && vis.canSeeRecord(rec) ? vis.resolveCurrentHeadId(rec) : null;
    if (headId) {
      const message = `${id} 已被 ${headId} 取代`;
      reasons.push({
        kind: "decision_superseded",
        entryId: id,
        replacedById: headId,
        message,
      });
      hardReasonMsgs.push(message);
    } else if (rec && vis.canSeeRecord(rec) && rec.status === "retired") {
      const visibleRetiredBy =
        rec.retiredById && vis.isRefVisible(rec.retiredById)
          ? rec.retiredById
          : null;
      const message = visibleRetiredBy
        ? `决定 ${id} 已被 ${visibleRetiredBy} 退役`
        : `决定 ${id} 已退役`;
      reasons.push({
        kind: "decision_retired",
        entryId: id,
        replacedById: visibleRetiredBy,
        message,
      });
      hardReasonMsgs.push(message);
    } else {
      const message = `决定 ${id} 已失效`;
      reasons.push({
        kind: "decision_removed",
        entryId: id,
        replacedById: null,
        message,
      });
      hardReasonMsgs.push(message);
    }
  }

  for (const id of removedRuleIds) {
    const rec = db.getRecord(id);
    const headId =
      rec && vis.canSeeRecord(rec) ? vis.resolveCurrentHeadId(rec) : null;
    const message = headId
      ? `规矩 ${id} 已被 ${headId} 取代`
      : `规矩 ${id} 已失效`;
    reasons.push({
      kind: "rule_removed",
      entryId: id,
      replacedById: headId,
      message,
    });
    hardReasonMsgs.push(message);
  }

  for (const id of addedRuleIds) {
    const message = `新增规矩 ${id}`;
    reasons.push({
      kind: "rule_added",
      entryId: id,
      message,
    });
    hardReasonMsgs.push(message);
  }

  for (const id of removedFindingIds) {
    const rec = db.getRecord(id);
    const headId =
      rec && vis.canSeeRecord(rec) ? vis.resolveCurrentHeadId(rec) : null;
    if (headId) {
      const message = `发现 ${id} 已被 ${headId} 取代`;
      reasons.push({
        kind: "finding_superseded",
        entryId: id,
        replacedById: headId,
        message,
      });
      hardReasonMsgs.push(message);
    } else if (rec && vis.canSeeRecord(rec) && rec.status === "retired") {
      const visibleRetiredBy =
        rec.retiredById && vis.isRefVisible(rec.retiredById)
          ? rec.retiredById
          : null;
      const message = visibleRetiredBy
        ? `发现 ${id} 已被 ${visibleRetiredBy} 退役`
        : `发现 ${id} 已退役`;
      reasons.push({
        kind: "finding_retired",
        entryId: id,
        replacedById: visibleRetiredBy,
        message,
      });
      hardReasonMsgs.push(message);
    } else {
      const message = `发现 ${id} 已失效`;
      reasons.push({
        kind: "finding_removed",
        entryId: id,
        replacedById: null,
        message,
      });
      hardReasonMsgs.push(message);
    }
  }

  if (addedDecisionIds.length > 0) {
    reasons.push({
      kind: "decision_added",
      count: addedDecisionIds.length,
      message: `其后新增：决定 +${addedDecisionIds.length}`,
    });
  }

  if (hasNewFindings) {
    reasons.push({
      kind: "finding_added",
      ...(hasExactFindingDelta ? { count: addedFindingIds.length } : {}),
      message: hasExactFindingDelta
        ? `其后新增：发现 +${addedFindingIds.length}`
        : "其后新增：有新发现",
    });
  } else if (hasUncitedFindingsRemoved) {
    reasons.push({
      kind: "finding_removed",
      message: "其后变动：有历史发现移除/退役",
    });
  }

  if (
    removedDecisionIds.length > 0 ||
    removedRuleIds.length > 0 ||
    addedRuleIds.length > 0 ||
    removedFindingIds.length > 0
  ) {
    const preview = hardReasonMsgs.slice(0, 2).join("；");
    const extra =
      hardReasonMsgs.length > 2
        ? ` 等 ${hardReasonMsgs.length} 项变更`
        : "";
    return {
      status: "hard_stale",
      reasons,
      summaryLine: `已过时：${preview}${extra}（需重新 settle）`,
      addedDecisionIds,
      removedDecisionIds,
      addedRuleIds,
      removedRuleIds,
      addedFindingIds,
      removedFindingIds,
    };
  }

  if (
    addedDecisionIds.length > 0 ||
    hasNewFindings ||
    hasUncitedFindingsRemoved
  ) {
    const softParts: string[] = [];
    if (addedDecisionIds.length > 0) {
      softParts.push(`决定 +${addedDecisionIds.length}`);
    }
    if (hasNewFindings) {
      softParts.push(
        hasExactFindingDelta ? `发现 +${addedFindingIds.length}` : "有新发现",
      );
    } else if (hasUncitedFindingsRemoved) {
      softParts.push("有历史发现移除/退役");
    }
    return {
      status: "soft_stale",
      reasons,
      summaryLine: `${hasUncitedFindingsRemoved ? "其后变动：" : "其后新增："}${softParts.join("、")}`,
      addedDecisionIds,
      removedDecisionIds,
      addedRuleIds,
      removedRuleIds,
      addedFindingIds,
      removedFindingIds,
    };
  }

  return {
    status: "fresh",
    reasons: [],
    summaryLine: null,
    addedDecisionIds: [],
    removedDecisionIds: [],
    addedRuleIds: [],
    removedRuleIds: [],
    addedFindingIds: [],
    removedFindingIds: [],
  };
}

/**
 * Projects a strictly body-free `hard_stale / rule_removed` freshness status when an object's
 * latest `card_object` was cascade-retracted due to a visible binding rule being redacted.
 *
 * Security / L5 non-oracle invariants:
 * - Only runs when `dist.status === "retracted"` and NO newer active `card_object` exists.
 * - Never exposes `dist.narrativeMd` (already wiped to `[REDACTED]` in SQLite).
 * - Enforces fail-closed L5 source closure across ALL `dist.sourceIds`.
 * - Only reports redacted binding rules (`isBindingRule(rec)`) inside
 *   `readerVisibleLedgerRealms ∩ dist.hardFacts.basisRealmIds`.
 */
export function evaluateRetractedCardObjectRuleFreshness(params: {
  db: DbPort;
  orgId: string;
  dist: Distillation;
  scope: AccessScope;
  vis: VisibilityHelpers;
}): ObjectCardFreshness | undefined {
  const { db, orgId, dist, scope, vis } = params;
  if (dist.layer !== "card_object" || (dist.status as string) !== "retracted") {
    return undefined;
  }
  const readerLedgerSet = new Set(scope.readableLedgerIds);
  if (!readerLedgerSet.has(dist.realmId)) {
    return undefined;
  }
  const rawBasis = dist.hardFacts?.basisRealmIds;
  if (
    !Array.isArray(rawBasis) ||
    !rawBasis.every((x) => typeof x === "string")
  ) {
    return undefined;
  }
  const effectiveRealms = new Set(
    rawBasis.filter((rid) => readerLedgerSet.has(rid)),
  );
  if (dist.sourceIds.length === 0) {
    return undefined;
  }

  const uniqueSources = Array.from(new Set(dist.sourceIds));
  const recs = db.getRecordsByIds(uniqueSources);
  const recById = new Map(recs.map((r) => [r.id, r]));
  const remaining = uniqueSources.filter((id) => !recById.has(id));
  const seas = remaining.length > 0 ? db.getSeabedEntriesByIds(remaining) : [];
  const seaById = new Map(seas.map((s) => [s.id, s]));

  const redactedBindingRuleIds: string[] = [];
  const redactedDecisionIds: string[] = [];
  const redactedFindingIds: string[] = [];
  for (const sid of uniqueSources) {
    const rec = recById.get(sid);
    if (rec) {
      if (
        rec.orgId !== orgId ||
        rec.sensitivity === "secret" ||
        !vis.canSeeRecord(rec)
      ) {
        return undefined;
      }
      if (
        (rec.redactedAt !== null || rec.status === "retracted") &&
        effectiveRealms.has(rec.realmId)
      ) {
        if (isBindingRule(rec)) {
          redactedBindingRuleIds.push(rec.id);
        } else if (rec.kind === "decision") {
          redactedDecisionIds.push(rec.id);
        } else if (rec.kind === "finding") {
          redactedFindingIds.push(rec.id);
        }
      }
      continue;
    }
    const sea = seaById.get(sid);
    if (sea) {
      if (
        sea.orgId !== orgId ||
        sea.sensitivity === "secret" ||
        !vis.canSeeSeabed(sea)
      ) {
        return undefined;
      }
      continue;
    }
    // Fail closed on missing/dangling sources (L5)
    return undefined;
  }

  if (
    redactedBindingRuleIds.length === 0 &&
    redactedDecisionIds.length === 0 &&
    redactedFindingIds.length === 0
  ) {
    return undefined;
  }

  const reasons: CardStaleReason[] = [
    ...redactedBindingRuleIds.map(
      (id): CardStaleReason => ({
        kind: "rule_removed",
        entryId: id,
        replacedById: null,
        message: `规矩 ${id} 已失效`,
      }),
    ),
    ...redactedDecisionIds.map(
      (id): CardStaleReason => ({
        kind: "decision_removed",
        entryId: id,
        replacedById: null,
        message: `决定 ${id} 已失效`,
      }),
    ),
    ...redactedFindingIds.map(
      (id): CardStaleReason => ({
        kind: "finding_removed",
        entryId: id,
        replacedById: null,
        message: `发现 ${id} 已失效`,
      }),
    ),
  ];
  const preview = reasons
    .slice(0, 2)
    .map((r) => r.message)
    .join("；");
  const extra = reasons.length > 2 ? ` 等 ${reasons.length} 项变更` : "";
  return {
    status: "hard_stale",
    reasons,
    summaryLine: `已过时：${preview}${extra}（需重新 settle）`,
    addedDecisionIds: [],
    removedDecisionIds: redactedDecisionIds,
    addedRuleIds: [],
    removedRuleIds: redactedBindingRuleIds,
    addedFindingIds: [],
    removedFindingIds: redactedFindingIds,
  };
}

/**
 * Computes warn-only binding-rule budget metrics for `targetRealmId` (never hard-blocks).
 * Methodologies are excluded via `isBindingRule` and `countActiveRecordsByRealm().rules`.
 * Supports optional `projectedDelta` for read-only approval preview.
 */
export function computeRuleBudgetForRealm(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  targetRealmId: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects: MindObject[];
  projectedDelta?: {
    ownDelta: number;
    rootUnboundOwnDelta: number;
  };
}): {
  ruleBudget: RuleBudgetSummary;
  warnings: string[];
} {
  const targetRealm = params.realms.find(
    (r) => r.id === params.targetRealmId && r.orgId === params.orgId,
  );
  const isRoot = targetRealm?.parentId === null;
  const countsMap = params.db.countActiveRecordsByRealm({
    realmIds: [params.targetRealmId],
    excludeSensitivities: ["secret"],
  });
  const ownDelta = params.projectedDelta?.ownDelta ?? 0;
  const rootUnboundDelta = params.projectedDelta?.rootUnboundOwnDelta ?? 0;
  const own = Math.max(
    0,
    (countsMap.get(params.targetRealmId)?.rules ?? 0) + ownDelta,
  );

  const wallRules = collectWallRules({
    db: params.db,
    realms: params.realms,
    orgId: params.orgId,
    targetRealmId: params.targetRealmId,
    scope: params.scope,
    vis: params.vis,
    sanitizedVisibleObjects: params.sanitizedVisibleObjects,
  });

  const ancestorWallCount = wallRules.filter(
    (r) => r.realmId !== params.targetRealmId,
  ).length;
  const effective = ancestorWallCount + own;

  let rootUnboundOwn: number | undefined;
  if (isRoot) {
    const rootWallIds = wallRules
      .filter((r) => r.realmId === params.targetRealmId)
      .map((r) => r.id);
    let unboundCount = 0;
    if (rootWallIds.length > 0) {
      const objMap = params.db.listObjectIdsByEntryIds(
        params.orgId,
        rootWallIds,
      );
      const tagMap = params.db.listResourceTagsByEntryIds(
        params.orgId,
        rootWallIds,
      );
      for (const rid of rootWallIds) {
        const hasObjs = (objMap.get(rid)?.length ?? 0) > 0;
        const hasTags = (tagMap.get(rid)?.length ?? 0) > 0;
        if (!hasObjs && !hasTags) {
          unboundCount += 1;
        }
      }
    }
    rootUnboundOwn = Math.max(0, unboundCount + rootUnboundDelta);
  }

  const ruleBudget: RuleBudgetSummary = {
    own,
    ownLimit: RULE_REALM_OWN_LIMIT,
    effective,
    ...(rootUnboundOwn !== undefined ? { rootUnboundOwn } : {}),
  };

  const warnings: string[] = [];
  const realmPath = targetRealm
    ? params.vis.getSanitizedRealmPath(targetRealm.id)
    : params.targetRealmId;

  if (rootUnboundOwn !== undefined) {
    if (rootUnboundOwn > RULE_REALM_OWN_LIMIT) {
      warnings.push(
        `Root realm "/" has ${rootUnboundOwn} unbound active binding rules (over budget > ${RULE_REALM_OWN_LIMIT}); consider scoping with --about or demoting procedural guidance to --methodology.`,
      );
    } else if (rootUnboundOwn > ROOT_UNBOUND_RULE_ADVISORY_LIMIT) {
      warnings.push(
        `Root realm "/" has ${rootUnboundOwn} unbound active binding rules (advisory > ${ROOT_UNBOUND_RULE_ADVISORY_LIMIT}); consider scoping with --about or using --methodology for procedures.`,
      );
    }
  }
  if (
    own > RULE_REALM_OWN_LIMIT &&
    (rootUnboundOwn === undefined || rootUnboundOwn <= RULE_REALM_OWN_LIMIT)
  ) {
    warnings.push(
      `Realm "${realmPath}" has ${own} own active binding rules (over budget > ${RULE_REALM_OWN_LIMIT}); consider scoping with --about or moving procedures to --methodology.`,
    );
  }

  return { ruleBudget, warnings };
}

function compareByteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface GuidanceDigestRuleInput {
  id: string;
  realmId: string;
  title: string;
  visibleBody: string;
  visibleObjectIds: string[];
  resourceTags: string[];
}

/**
 * Formats a full `"g1:<64hex>"` guidance digest into the compact `"g1:<12hex>"`
 * form used in Markdown headings and footers.
 */
export function formatShortGuidanceDigest(
  digest: string | null | undefined,
): string | null {
  if (!digest) return null;
  return digest.slice(0, 15);
}

/**
 * JSON attachment gate across all 6 entry points (`show <realm>`, `show <object>`,
 * `show <rec>`, `ls`, `search`, `write`). Always attaches any non-null `ApplicableGuidance`
 * — including empty complete sets (`bindingCount === 0`, `methodologyCount === 0`) — so
 * digest-pinning hosts receive a stable non-null empty-set `digest` when the last rule is
 * retracted or an org has zero rules.
 */
export function shouldAttachApplicableGuidance(
  guidance: ApplicableGuidance | null | undefined,
): boolean {
  return Boolean(guidance);
}

/**
 * Markdown presentation gate: omits empty complete guidance blocks so empty-rule Markdown
 * output remains clean while JSON responses still carry `applicableGuidance.digest`.
 */
export function shouldRenderApplicableGuidanceFooter(
  guidance: ApplicableGuidance | null | undefined,
): boolean {
  if (!guidance) return false;
  if (
    guidance.status === "complete" &&
    guidance.bindingCount === 0 &&
    guidance.methodologyCount === 0 &&
    (!guidance.omittedScopes || guidance.omittedScopes.length === 0)
  ) {
    return false;
  }
  return true;
}

/**
 * Computes a deterministic SHA-256 fingerprint (`"g1:<64hex>"`) over the viewer-visible
 * binding rule set.
 *
 * - Byte-order sorted by rule `id` (independent of search ranking, timestamps, query text, or hit order).
 * - Excludes methodologies completely.
 * - Includes ONLY viewer-visible object IDs so changes to hidden bindings never create an oracle.
 * - Changes whenever content changes (new head id), a rule is superseded/redacted, visible bindings change,
 *   or a rule moves realms.
 */
export function computeGuidanceDigest(
  visibleBindingInputs: ReadonlyArray<GuidanceDigestRuleInput>,
): string {
  const byId = new Map<string, GuidanceDigestRuleInput>();
  for (const item of visibleBindingInputs) {
    if (!byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  const sortedTuples = Array.from(byId.values())
    .sort((a, b) => compareByteOrder(a.id, b.id))
    .map((item) => {
      const normalizedTitle = normalizeRuleText(item.title);
      const normalizedBody = normalizeRuleText(item.visibleBody);
      const bodyHash = sha256Bytes(Buffer.from(normalizedBody, "utf8"));
      const objectIds = Array.from(new Set(item.visibleObjectIds)).sort(
        compareByteOrder,
      );
      const resourceTags = Array.from(new Set(item.resourceTags)).sort(
        compareByteOrder,
      );
      return {
        id: item.id,
        realmId: item.realmId,
        title: normalizedTitle,
        bodyHash,
        objectIds,
        resourceTags,
      };
    });
  return `g1:${computePayloadHash({ v: 1, binding: sortedTuples })}`;
}

export interface GuidanceObjectRefTarget {
  object: MindObject | null;
  objectKind: string;
  objectName: string;
  scopedRealmId?: string | null;
}

export interface GuidanceTargetScope {
  realmId: string;
  realmPath?: string;
  objectIds?: string[];
  resourceTags?: string[];
  thingId?: string | null;
  aboutRefs?: string[];
  primaryObject?: GuidanceObjectRefTarget;
  withObjects?: GuidanceObjectRefTarget[];
}

export interface PreloadedRuleAssetContext {
  sanitizedVisibleObjects: MindObject[];
  visibleObjectsById: Map<string, MindObject>;
  duplicateObjectKeys: Set<string>;
  orgRealmsById: Map<string, Realm>;
  bindingByRealmId: Map<string, LedgerRecord[]>;
  methodologyByRealmId: Map<string, LedgerRecord[]>;
  rawObjIdsByEntry: Map<string, string[]>;
  rawTagsByEntry: Map<string, string[]>;
}

function resolveGoverningSetMemo(
  memo: Map<string, Set<string>>,
  orgRealmsById: Map<string, Realm>,
  readableSet: Set<string>,
  targetRealmId: string,
): Set<string> {
  const cached = memo.get(targetRealmId);
  if (cached) return cached;
  const out = new Set<string>();
  if (readableSet.has(targetRealmId)) {
    out.add(targetRealmId);
  }
  for (const aid of getAncestorIds(orgRealmsById, targetRealmId)) {
    if (readableSet.has(aid)) {
      out.add(aid);
    }
  }
  memo.set(targetRealmId, out);
  return out;
}

interface ExpandedScopeTargets {
  targetRealmId: string;
  primaryObjects: MindObject[];
  primaryTagOnly: Array<{ tag: string; scopedRealmId: string | null }>;
  primaryThingIds: Array<{
    thingId: string;
    scopedRealmId: string;
    sourceRef: string;
  }>;
  withObjects: MindObject[];
  withTagOnly: Array<{ tag: string; scopedRealmId: string | null }>;
}

export interface RecordGovernanceScopeInput {
  sourceType: "record" | "seabed" | "distillation" | "drive";
  id: string;
  realmId?: string;
  realmPath?: string;
  record?: LedgerRecord;
  distillation?: Distillation;
  objectIds?: string[];
  resourceTags?: string[];
  thingId?: string | null;
}

/**
 * Canonical persistent record/entry scope resolver shared identically by `write`,
 * `show <rec>`, `ls`, and `search`. Resolves persisted realm, visible bound objects
 * (including cross-realm visible objects), resource tags, `thingId`, and `card_object`
 * distillation target objects in one batched pass.
 */
export function resolveRecordGovernanceScopes(params: {
  db: DbPort;
  orgId: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  entries: ReadonlyArray<RecordGovernanceScopeInput>;
  preloadedObjIdsByEntry?: ReadonlyMap<string, string[]>;
  preloadedTagsByEntry?: ReadonlyMap<string, string[]>;
}): {
  scopes: GuidanceTargetScope[];
  preloadedObjIdsByEntry: Map<string, string[]>;
  preloadedTagsByEntry: Map<string, string[]>;
} {
  const { db, orgId, scope, vis, entries } = params;
  const readableLedgerSet = new Set(scope.readableLedgerIds);

  const preloadedObjIdsByEntry = new Map<string, string[]>(
    params.preloadedObjIdsByEntry ? Array.from(params.preloadedObjIdsByEntry.entries()) : [],
  );
  const preloadedTagsByEntry = new Map<string, string[]>(
    params.preloadedTagsByEntry ? Array.from(params.preloadedTagsByEntry.entries()) : [],
  );

  const missingRecIds: string[] = [];
  const missingObjEntryIds: string[] = [];
  const missingTagEntryIds: string[] = [];

  for (const entry of entries) {
    if (
      entry.sourceType === "record" &&
      !entry.record &&
      (entry.thingId === undefined || !entry.realmId)
    ) {
      missingRecIds.push(entry.id);
    }
    if (entry.sourceType === "record" || entry.sourceType === "seabed") {
      if (entry.objectIds === undefined && !preloadedObjIdsByEntry.has(entry.id)) {
        missingObjEntryIds.push(entry.id);
      }
      if (entry.resourceTags === undefined && !preloadedTagsByEntry.has(entry.id)) {
        missingTagEntryIds.push(entry.id);
      }
    }
  }

  const fetchedRecsById = new Map<string, LedgerRecord>();
  if (missingRecIds.length > 0) {
    for (const rec of db.getRecordsByIds(Array.from(new Set(missingRecIds)))) {
      if (rec.orgId === orgId && rec.sensitivity !== "secret" && vis.canSeeRecord(rec)) {
        fetchedRecsById.set(rec.id, rec);
      }
    }
  }

  if (missingObjEntryIds.length > 0) {
    const uniq = Array.from(new Set(missingObjEntryIds));
    if (uniq.length === 1) {
      preloadedObjIdsByEntry.set(
        uniq[0]!,
        db.listObjectIdsForEntry(uniq[0]!, orgId),
      );
    } else {
      const fetched = db.listObjectIdsByEntryIds(orgId, uniq);
      for (const eid of uniq) {
        preloadedObjIdsByEntry.set(eid, fetched.get(eid) ?? []);
      }
    }
  }
  if (missingTagEntryIds.length > 0) {
    const uniq = Array.from(new Set(missingTagEntryIds));
    if (uniq.length === 1) {
      preloadedTagsByEntry.set(
        uniq[0]!,
        db.listResourceTagsForEntry(uniq[0]!, orgId),
      );
    } else {
      const fetched = db.listResourceTagsByEntryIds(orgId, uniq);
      for (const eid of uniq) {
        preloadedTagsByEntry.set(eid, fetched.get(eid) ?? []);
      }
    }
  }

  const scopes: GuidanceTargetScope[] = [];
  for (const entry of entries) {
    if (entry.sourceType === "record") {
      const rec = entry.record ?? fetchedRecsById.get(entry.id);
      const realmId = entry.realmId ?? rec?.realmId;
      if (!realmId) continue;
      const objectIds =
        entry.objectIds ?? preloadedObjIdsByEntry.get(entry.id) ?? [];
      const resourceTags =
        entry.resourceTags ?? preloadedTagsByEntry.get(entry.id) ?? [];
      const thingId =
        entry.thingId !== undefined && entry.thingId !== null
          ? entry.thingId
          : rec
            ? (rec.thingId ?? (rec.kind === "thing" ? rec.id : null))
            : null;
      scopes.push({
        realmId,
        realmPath: entry.realmPath ?? vis.getSanitizedRealmPath(realmId),
        objectIds,
        resourceTags,
        thingId,
      });
    } else if (entry.sourceType === "seabed") {
      if (!entry.realmId) continue;
      const objectIds =
        entry.objectIds ?? preloadedObjIdsByEntry.get(entry.id) ?? [];
      const resourceTags =
        entry.resourceTags ?? preloadedTagsByEntry.get(entry.id) ?? [];
      scopes.push({
        realmId: entry.realmId,
        realmPath: entry.realmPath ?? vis.getSanitizedRealmPath(entry.realmId),
        objectIds,
        resourceTags,
      });
    } else if (entry.sourceType === "distillation") {
      const dist = entry.distillation ?? db.getDistillation(entry.id);
      const realmId = entry.realmId ?? dist?.realmId;
      if (!realmId) continue;
      const cardTargetObj =
        dist && dist.layer === "card_object"
          ? db.getObject(dist.periodKey)
          : null;
      const visibleCardTargetObj =
        cardTargetObj &&
        cardTargetObj.orgId === orgId &&
        readableLedgerSet.has(cardTargetObj.realmId)
          ? cardTargetObj
          : null;
      scopes.push({
        realmId,
        realmPath: entry.realmPath ?? vis.getSanitizedRealmPath(realmId),
        ...(visibleCardTargetObj
          ? {
              primaryObject: {
                object: visibleCardTargetObj,
                objectKind: visibleCardTargetObj.kind,
                objectName: visibleCardTargetObj.name,
                scopedRealmId: visibleCardTargetObj.realmId,
              },
            }
          : {}),
      });
    } else {
      if (!entry.realmId) continue;
      scopes.push({
        realmId: entry.realmId,
        realmPath: entry.realmPath ?? vis.getSanitizedRealmPath(entry.realmId),
      });
    }
  }

  return {
    scopes,
    preloadedObjIdsByEntry,
    preloadedTagsByEntry,
  };
}

function expandTargetScopeObjects(params: {
  db: DbPort;
  orgId: string;
  vis: VisibilityHelpers;
  target: GuidanceTargetScope;
  targetGov: Set<string>;
  orgRealmsById: Map<string, Realm>;
  readableSet: Set<string>;
  govMemo: Map<string, Set<string>>;
  sanitizedVisibleObjects: MindObject[];
  visibleObjectsById: Map<string, MindObject>;
  excludeSensitivities?: Sensitivity[];
}): ExpandedScopeTargets {
  const {
    db,
    orgId,
    vis,
    target,
    targetGov,
    orgRealmsById,
    readableSet,
    govMemo,
    sanitizedVisibleObjects,
    visibleObjectsById,
  } = params;
  const excluded = new Set(params.excludeSensitivities ?? ["secret"]);

  const primaryObjMap = new Map<string, MindObject>();
  const primaryTagMap = new Map<string, { tag: string; scopedRealmId: string | null }>();
  const primaryThingMap = new Map<
    string,
    { thingId: string; scopedRealmId: string; sourceRef: string }
  >();
  const withObjMap = new Map<string, MindObject>();
  const withTagMap = new Map<string, { tag: string; scopedRealmId: string | null }>();

  const addPrimaryTagEntry = (norm: string, scopedRealmId: string | null) => {
    const key = `${norm}\0${scopedRealmId ?? "*"}`;
    if (!primaryTagMap.has(key)) {
      primaryTagMap.set(key, { tag: norm, scopedRealmId });
    }
  };

  const addKindNameToPrimary = (
    kind: string,
    name: string,
    scopedRealmId: string | null,
  ) => {
    const kLower = kind.toLowerCase();
    const nLower = name.toLowerCase();
    const norm = tryNormalizeResourceTag(`${kLower}:${nLower}`);
    if (norm) {
      addPrimaryTagEntry(norm, scopedRealmId);
    }
    const matchingGov = scopedRealmId
      ? resolveGoverningSetMemo(govMemo, orgRealmsById, readableSet, scopedRealmId)
      : targetGov;
    for (const o of sanitizedVisibleObjects) {
      if (
        (targetGov.has(o.realmId) || matchingGov.has(o.realmId)) &&
        o.kind.toLowerCase() === kLower &&
        o.name.toLowerCase() === nLower
      ) {
        primaryObjMap.set(o.id, o);
      }
    }
  };

  const addRawTagToPrimary = (rawTag: string, scopedRealmId: string | null) => {
    const colonIdx = rawTag.indexOf(":");
    if (colonIdx > 0 && colonIdx < rawTag.length - 1) {
      addKindNameToPrimary(
        rawTag.slice(0, colonIdx),
        rawTag.slice(colonIdx + 1),
        scopedRealmId,
      );
    } else {
      const norm = tryNormalizeResourceTag(rawTag);
      if (norm) {
        addPrimaryTagEntry(norm, scopedRealmId);
      }
    }
  };

  if (target.primaryObject) {
    if (target.primaryObject.object) {
      primaryObjMap.set(
        target.primaryObject.object.id,
        target.primaryObject.object,
      );
    } else {
      const norm = tryNormalizeResourceTag(
        `${target.primaryObject.objectKind}:${target.primaryObject.objectName}`,
      );
      if (norm) {
        addPrimaryTagEntry(
          norm,
          target.primaryObject.scopedRealmId ?? target.realmId,
        );
      }
    }
  }

  for (const oid of target.objectIds ?? []) {
    const obj = visibleObjectsById.get(oid);
    if (obj) {
      primaryObjMap.set(obj.id, obj);
    }
  }

  for (const rawTag of target.resourceTags ?? []) {
    addRawTagToPrimary(rawTag, target.realmId);
  }

  if (target.thingId) {
    const thingRec = db.getRecordVisibilityMetaByIds([target.thingId])[0] ?? null;
    if (
      thingRec &&
      thingRec.orgId === orgId &&
      !excluded.has(thingRec.sensitivity) &&
      thingRec.redactedAt === null &&
      thingRec.status !== "retracted" &&
      vis.canSeeRecord(thingRec)
    ) {
      primaryThingMap.set(thingRec.id, {
        thingId: thingRec.id,
        scopedRealmId: thingRec.realmId,
        sourceRef: thingRec.id,
      });
      if (thingRec.thingId && thingRec.thingId !== thingRec.id) {
        const anchorRec =
          db.getRecordVisibilityMetaByIds([thingRec.thingId])[0] ?? null;
        if (
          anchorRec &&
          anchorRec.orgId === orgId &&
          !excluded.has(anchorRec.sensitivity) &&
          anchorRec.redactedAt === null &&
          anchorRec.status !== "retracted" &&
          vis.canSeeRecord(anchorRec)
        ) {
          primaryThingMap.set(anchorRec.id, {
            thingId: anchorRec.id,
            scopedRealmId: anchorRec.realmId,
            sourceRef: anchorRec.id,
          });
        }
      }
      for (const oid of db.listObjectIdsForEntry(thingRec.id, orgId)) {
        const obj = visibleObjectsById.get(oid);
        if (obj) {
          primaryObjMap.set(obj.id, obj);
        }
      }
      for (const rawTag of db.listResourceTagsForEntry(thingRec.id, orgId)) {
        addRawTagToPrimary(rawTag, target.realmId);
        if (thingRec.realmId !== target.realmId) {
          addRawTagToPrimary(rawTag, thingRec.realmId);
        }
      }
      if (thingRec.externalRef) {
        const ext = thingRec.externalRef.trim();
        const colonIdx = ext.indexOf(":");
        if (colonIdx > 0 && colonIdx < ext.length - 1) {
          addKindNameToPrimary(
            ext.slice(0, colonIdx),
            ext.slice(colonIdx + 1),
            target.realmId,
          );
          if (thingRec.realmId !== target.realmId) {
            addKindNameToPrimary(
              ext.slice(0, colonIdx),
              ext.slice(colonIdx + 1),
              thingRec.realmId,
            );
          }
        } else if (ext) {
          addKindNameToPrimary("thing", ext, target.realmId);
          if (thingRec.realmId !== target.realmId) {
            addKindNameToPrimary("thing", ext, thingRec.realmId);
          }
        }
      }
    }
  }

  for (const rawAbout of target.aboutRefs ?? []) {
    const trimmed = rawAbout.trim();
    if (!trimmed) continue;
    try {
      const parsed = parseRefSyntax(trimmed);
      if (parsed.kind !== "object") continue;
      if (parsed.objectId) {
        const obj = visibleObjectsById.get(parsed.objectId);
        if (obj) {
          primaryObjMap.set(obj.id, obj);
          addKindNameToPrimary(obj.kind, obj.name, target.realmId);
        }
      } else if (parsed.objectKind && parsed.objectName) {
        addKindNameToPrimary(
          parsed.objectKind,
          parsed.objectName,
          target.realmId,
        );
      }
    } catch {
      // Ignore unparseable hints
    }
  }

  for (const w of target.withObjects ?? []) {
    if (w.object) {
      if (!primaryObjMap.has(w.object.id)) {
        withObjMap.set(w.object.id, w.object);
      }
    } else {
      const norm = tryNormalizeResourceTag(`${w.objectKind}:${w.objectName}`);
      const scopedRealmId = w.scopedRealmId ?? target.realmId;
      const key = norm ? `${norm}\0${scopedRealmId ?? "*"}` : "";
      if (norm && !primaryTagMap.has(key) && !withTagMap.has(key)) {
        withTagMap.set(key, { tag: norm, scopedRealmId });
      }
    }
  }

  return {
    targetRealmId: target.realmId,
    primaryObjects: Array.from(primaryObjMap.values()),
    primaryTagOnly: Array.from(primaryTagMap.values()),
    primaryThingIds: Array.from(primaryThingMap.values()),
    withObjects: Array.from(withObjMap.values()),
    withTagOnly: Array.from(withTagMap.values()),
  };
}

function buildPreloadedRuleAssetContext(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects: MindObject[];
  governingRealmIds: string[];
  preloadedObjIdsByEntry?: ReadonlyMap<string, string[]>;
  preloadedTagsByEntry?: ReadonlyMap<string, string[]>;
  excludeSensitivities?: Sensitivity[];
}): PreloadedRuleAssetContext {
  const orgRealmsById = new Map(
    params.realms
      .filter((r) => r.orgId === params.orgId)
      .map((r) => [r.id, r]),
  );
  const visibleObjectsById = new Map(
    params.sanitizedVisibleObjects.map((o) => [o.id, o]),
  );
  const duplicateObjectKeys = computeDuplicateObjectKeys(
    params.sanitizedVisibleObjects,
  );
  const assets = fetchActiveRuleAssetsInRealms({
    db: params.db,
    orgId: params.orgId,
    realmIds: params.governingRealmIds,
    vis: params.vis,
    excludeSensitivities: params.excludeSensitivities,
  });
  const assetIds = assets.map((r) => r.id);
  const rawObjIdsByEntry = new Map<string, string[]>();
  const missingObjEntryIds: string[] = [];
  for (const id of assetIds) {
    if (params.preloadedObjIdsByEntry?.has(id)) {
      rawObjIdsByEntry.set(id, params.preloadedObjIdsByEntry.get(id)!);
    } else {
      missingObjEntryIds.push(id);
    }
  }
  if (missingObjEntryIds.length > 0) {
    const fetched = params.db.listObjectIdsByEntryIds(
      params.orgId,
      missingObjEntryIds,
    );
    for (const [k, v] of fetched.entries()) {
      rawObjIdsByEntry.set(k, v);
    }
  }

  const rawTagsByEntry = new Map<string, string[]>();
  const missingTagEntryIds: string[] = [];
  for (const id of assetIds) {
    if (params.preloadedTagsByEntry?.has(id)) {
      rawTagsByEntry.set(id, params.preloadedTagsByEntry.get(id)!);
    } else {
      missingTagEntryIds.push(id);
    }
  }
  if (missingTagEntryIds.length > 0) {
    const fetched = params.db.listResourceTagsByEntryIds(
      params.orgId,
      missingTagEntryIds,
    );
    for (const [k, v] of fetched.entries()) {
      rawTagsByEntry.set(k, v);
    }
  }

  const bindingByRealmId = new Map<string, LedgerRecord[]>();
  const methodologyByRealmId = new Map<string, LedgerRecord[]>();
  for (const r of assets) {
    if (isBindingRule(r)) {
      let bucket = bindingByRealmId.get(r.realmId);
      if (!bucket) {
        bucket = [];
        bindingByRealmId.set(r.realmId, bucket);
      }
      bucket.push(r);
    } else if (isMethodologyRule(r)) {
      let bucket = methodologyByRealmId.get(r.realmId);
      if (!bucket) {
        bucket = [];
        methodologyByRealmId.set(r.realmId, bucket);
      }
      bucket.push(r);
    }
  }

  return {
    sanitizedVisibleObjects: params.sanitizedVisibleObjects,
    visibleObjectsById,
    duplicateObjectKeys,
    orgRealmsById,
    bindingByRealmId,
    methodologyByRealmId,
    rawObjIdsByEntry,
    rawTagsByEntry,
  };
}

interface ResolvedScopeGuidanceItem {
  rec: LedgerRecord;
  source: ScopedRuleSource;
  sourceRef: string;
  /** Visible MindObject that matched this rule (when matched via an entity object). */
  matchedObject?: MindObject;
  /** Exact normalized resource tag that matched this rule (when matched via a tag). */
  matchedTag?: string;
}

interface ResolvedScopeGuidance {
  binding: ResolvedScopeGuidanceItem[];
  methodologies: ResolvedScopeGuidanceItem[];
}

function resolveGuidanceForExpandedScope(params: {
  expanded: ExpandedScopeTargets;
  ctx: PreloadedRuleAssetContext;
  govMemo: Map<string, Set<string>>;
  readableSet: Set<string>;
  vis: VisibilityHelpers;
  restrictObjectRulesToTargetGoverning: boolean;
  excludeRecordId?: string;
}): ResolvedScopeGuidance {
  const {
    expanded,
    ctx,
    govMemo,
    readableSet,
    vis,
    restrictObjectRulesToTargetGoverning,
    excludeRecordId,
  } = params;

  const targetGov = resolveGoverningSetMemo(
    govMemo,
    ctx.orgRealmsById,
    readableSet,
    expanded.targetRealmId,
  );

  const bindingSeen = new Set<string>();
  const bindingOut: ResolvedScopeGuidance["binding"] = [];
  const methSeen = new Set<string>();
  const methOut: ResolvedScopeGuidance["methodologies"] = [];

  // 1. Realm wall binding rules + unbound realm methodologies in `targetGov`
  const wallBindingCandidates: LedgerRecord[] = [];
  const wallMethCandidates: LedgerRecord[] = [];
  for (const rid of targetGov) {
    const bList = ctx.bindingByRealmId.get(rid);
    if (bList) {
      for (const r of bList) {
        if (r.id === excludeRecordId) continue;
        const rawObjIds = ctx.rawObjIdsByEntry.get(r.id) ?? [];
        const rawTags = ctx.rawTagsByEntry.get(r.id) ?? [];
        const hasVisibleObj = rawObjIds.some((oid) =>
          ctx.visibleObjectsById.has(oid),
        );
        // Binding rules with 0 visible objects, 0 tags, and no thingId surface on wall.
        // thingId-bound rules are NEVER promoted to realm wall (preserve thing scope boundary).
        if (!hasVisibleObj && rawTags.length === 0 && !r.thingId) {
          wallBindingCandidates.push(r);
        }
      }
    }
    const mList = ctx.methodologyByRealmId.get(rid);
    if (mList) {
      for (const r of mList) {
        if (r.id === excludeRecordId) continue;
        const rawObjIds = ctx.rawObjIdsByEntry.get(r.id) ?? [];
        const rawTags = ctx.rawTagsByEntry.get(r.id) ?? [];
        // STRICT ANTI-PROMOTION: methodologies with ANY object/tag/thingId binding (even invisible!)
        // MUST NEVER be promoted to the realm wall!
        if (rawObjIds.length === 0 && rawTags.length === 0 && !r.thingId) {
          wallMethCandidates.push(r);
        }
      }
    }
  }
  wallBindingCandidates.sort(compareRuleOrder);
  for (const r of wallBindingCandidates) {
    if (bindingSeen.has(r.id)) continue;
    bindingSeen.add(r.id);
    bindingOut.push({
      rec: r,
      source: "realm",
      sourceRef: vis.getSanitizedRealmPath(r.realmId),
    });
  }
  wallMethCandidates.sort(compareRuleOrder);
  for (const r of wallMethCandidates) {
    if (methSeen.has(r.id)) continue;
    methSeen.add(r.id);
    methOut.push({
      rec: r,
      source: "realm",
      sourceRef: vis.getSanitizedRealmPath(r.realmId),
    });
  }

  // Helper to collect object/tag/thing-scoped binding rules & methodologies in memory
  const collectForObjectsAndTags = (
    objects: MindObject[],
    tagOnly: Array<{ tag: string; scopedRealmId: string | null }>,
    thingOnly: Array<{
      thingId: string;
      scopedRealmId: string;
      sourceRef: string;
    }>,
    source: "object" | "with",
  ) => {
    const matchedBinding = new Map<
      string,
      {
        rec: LedgerRecord;
        sourceRef: string;
        matchedObject?: MindObject;
        matchedTag?: string;
      }
    >();
    const matchedMeth = new Map<
      string,
      {
        rec: LedgerRecord;
        sourceRef: string;
        matchedObject?: MindObject;
        matchedTag?: string;
      }
    >();

    const scanInRealms = (
      gov: Set<string>,
      matchObjIds: Set<string>,
      normTag: string | null,
      matchThingId: string | null,
      resolveSourceRef: string | ((rec: LedgerRecord) => string),
      matchedObject?: MindObject,
      matchedTag?: string,
    ) => {
      for (const rid of gov) {
        const bList = ctx.bindingByRealmId.get(rid);
        if (bList) {
          for (const r of bList) {
            if (r.id === excludeRecordId || matchedBinding.has(r.id)) continue;
            const rawObjIds = ctx.rawObjIdsByEntry.get(r.id) ?? [];
            const rawTags = ctx.rawTagsByEntry.get(r.id) ?? [];
            const hitObj =
              matchObjIds.size > 0 &&
              rawObjIds.some((oid) => matchObjIds.has(oid));
            const hitTag = normTag !== null && rawTags.includes(normTag);
            const hitThing =
              matchThingId !== null && r.thingId === matchThingId;
            if (hitObj || hitTag || hitThing) {
              const sRef =
                typeof resolveSourceRef === "function"
                  ? resolveSourceRef(r)
                  : resolveSourceRef;
              matchedBinding.set(r.id, {
                rec: r,
                sourceRef: sRef,
                ...(matchedObject ? { matchedObject } : {}),
                ...(matchedTag ? { matchedTag } : {}),
              });
            }
          }
        }
        const mList = ctx.methodologyByRealmId.get(rid);
        if (mList) {
          for (const r of mList) {
            if (r.id === excludeRecordId || matchedMeth.has(r.id)) continue;
            const rawObjIds = ctx.rawObjIdsByEntry.get(r.id) ?? [];
            const rawTags = ctx.rawTagsByEntry.get(r.id) ?? [];
            const hitObj =
              matchObjIds.size > 0 &&
              rawObjIds.some((oid) => matchObjIds.has(oid));
            const hitTag = normTag !== null && rawTags.includes(normTag);
            const hitThing =
              matchThingId !== null && r.thingId === matchThingId;
            if (hitObj || hitTag || hitThing) {
              const sRef =
                typeof resolveSourceRef === "function"
                  ? resolveSourceRef(r)
                  : resolveSourceRef;
              matchedMeth.set(r.id, {
                rec: r,
                sourceRef: sRef,
                ...(matchedObject ? { matchedObject } : {}),
                ...(matchedTag ? { matchedTag } : {}),
              });
            }
          }
        }
      }
    };

    for (const obj of objects) {
      const chain = walkVisibleWithinAncestors(
        ctx.sanitizedVisibleObjects,
        obj,
      );
      for (const node of chain) {
        const gov = restrictObjectRulesToTargetGoverning
          ? targetGov
          : resolveGoverningSetMemo(
              govMemo,
              ctx.orgRealmsById,
              readableSet,
              node.realmId,
            );
        if (gov.size === 0) continue;
        const nodeRealmPath = vis.getSanitizedRealmPath(node.realmId);
        const sourceRef = formatCanonicalObjectRef(
          node,
          nodeRealmPath,
          ctx.duplicateObjectKeys,
        );
        const normTag = tryNormalizeResourceTag(`${node.kind}:${node.name}`);
        const sameNameObjIds = new Set<string>();
        const kLower = node.kind.toLowerCase();
        const nLower = node.name.toLowerCase();
        for (const o of ctx.sanitizedVisibleObjects) {
          if (
            o.id === node.id ||
            (gov.has(o.realmId) &&
              o.kind.toLowerCase() === kLower &&
              o.name.toLowerCase() === nLower)
          ) {
            sameNameObjIds.add(o.id);
          }
        }
        scanInRealms(gov, sameNameObjIds, normTag, null, sourceRef, node);
      }
    }

    for (const item of tagOnly) {
      const gov = restrictObjectRulesToTargetGoverning
        ? targetGov
        : item.scopedRealmId
          ? resolveGoverningSetMemo(
              govMemo,
              ctx.orgRealmsById,
              readableSet,
              item.scopedRealmId,
            )
          : readableSet;
      if (gov.size === 0) continue;
      scanInRealms(
        gov,
        new Set(),
        item.tag,
        null,
        (rec) =>
          formatTagRuleSourceRef({ tag: item.tag, ruleRealmId: rec.realmId, vis }),
        undefined,
        item.tag,
      );
    }

    for (const item of thingOnly) {
      const gov = new Set<string>(targetGov);
      if (!restrictObjectRulesToTargetGoverning) {
        for (const rid of resolveGoverningSetMemo(
          govMemo,
          ctx.orgRealmsById,
          readableSet,
          item.scopedRealmId,
        )) {
          gov.add(rid);
        }
      }
      if (gov.size === 0) continue;
      scanInRealms(gov, new Set(), null, item.thingId, item.sourceRef);
    }

    for (const entry of Array.from(matchedBinding.values()).sort((a, b) =>
      compareRuleOrder(a.rec, b.rec),
    )) {
      if (bindingSeen.has(entry.rec.id)) continue;
      bindingSeen.add(entry.rec.id);
      bindingOut.push({
        rec: entry.rec,
        source,
        sourceRef: entry.sourceRef,
        ...(entry.matchedObject ? { matchedObject: entry.matchedObject } : {}),
        ...(entry.matchedTag ? { matchedTag: entry.matchedTag } : {}),
      });
    }
    for (const entry of Array.from(matchedMeth.values()).sort((a, b) =>
      compareRuleOrder(a.rec, b.rec),
    )) {
      if (methSeen.has(entry.rec.id)) continue;
      methSeen.add(entry.rec.id);
      methOut.push({
        rec: entry.rec,
        source,
        sourceRef: entry.sourceRef,
        ...(entry.matchedObject ? { matchedObject: entry.matchedObject } : {}),
        ...(entry.matchedTag ? { matchedTag: entry.matchedTag } : {}),
      });
    }
  };

  collectForObjectsAndTags(
    expanded.primaryObjects,
    expanded.primaryTagOnly,
    expanded.primaryThingIds,
    "object",
  );
  collectForObjectsAndTags(
    expanded.withObjects,
    expanded.withTagOnly,
    [],
    "with",
  );

  return { binding: bindingOut, methodologies: methOut };
}

/**
 * Collects active, visible, non-redacted, non-secret methodologies applicable to a target
 * realm/object/tags: unbound governing realm methodologies + methodologies explicitly bound
 * to visible target objects/tags.
 *
 * NEVER promotes methodologies with invisible object bindings to the realm wall!
 * NEVER returns methodology body text — trigger titles & source pointers only.
 */
export function collectApplicableMethodologies(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  targetRealmId: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects?: MindObject[];
  objectIds?: string[];
  resourceTags?: string[];
  thingId?: string | null;
  primaryObject?: GuidanceObjectRefTarget;
  withObjects?: GuidanceObjectRefTarget[];
  allowedRealmIds?: Set<string>;
  restrictObjectRulesToTargetGoverning?: boolean;
  excludeSensitivities?: Sensitivity[];
}): ApplicableGuidanceMethodology[] {
  const guidance = collectApplicableGuidance({
    db: params.db,
    realms: params.realms,
    orgId: params.orgId,
    scope: params.scope,
    vis: params.vis,
    sanitizedVisibleObjects: params.sanitizedVisibleObjects,
    allowedRealmIds: params.allowedRealmIds,
    primaryScope: {
      realmId: params.targetRealmId,
      objectIds: params.objectIds,
      resourceTags: params.resourceTags,
      thingId: params.thingId,
      primaryObject: params.primaryObject,
      withObjects: params.withObjects,
    },
    scopeLabel: params.vis.getSanitizedRealmPath(params.targetRealmId),
    restrictObjectRulesToTargetGoverning:
      params.restrictObjectRulesToTargetGoverning,
    excludeSensitivities: params.excludeSensitivities,
  });
  return guidance.methodologies;
}

/**
 * Collects the Realm Brief directory view of visible active methodologies for `targetRealmId`
 * (unbound methodologies in `targetRealmId` + visible ancestors AND methodologies in
 * `targetRealmId` + visible ancestors bound to at least one visible object or resource tag).
 *
 * STRICT ANTI-PROMOTION: Any methodology with object bindings where ALL bound objects are
 * invisible (and no resource tags) is EXCLUDED completely!
 */
export function collectBriefMethodologiesForRealm(params: {
  db: DbPort;
  orgId: string;
  targetRealmId: string;
  methodologies: LedgerRecord[];
  visibleObjectsById: Map<string, MindObject>;
  duplicateObjectKeys: Set<string>;
  vis: VisibilityHelpers;
  rawObjIdsByEntry?: Map<string, string[]>;
  rawTagsByEntry?: Map<string, string[]>;
  excludeSensitivities?: Sensitivity[];
}): ApplicableGuidanceMethodology[] {
  const excludeSensitivities = params.excludeSensitivities ?? ["secret"];
  const excluded = new Set(excludeSensitivities);
  const activeMeths = params.methodologies.filter(
    (r) => isMethodologyRule(r) && !excluded.has(r.sensitivity),
  );
  if (activeMeths.length === 0) return [];

  const ids = activeMeths.map((r) => r.id);
  const rawObjIdsByEntry =
    params.rawObjIdsByEntry ??
    params.db.listObjectIdsByEntryIds(params.orgId, ids);
  const rawTagsByEntry =
    params.rawTagsByEntry ??
    params.db.listResourceTagsByEntryIds(params.orgId, ids);

  const realmItems: Array<{ rec: LedgerRecord; sourceRef: string }> = [];
  const scopedItems: Array<{ rec: LedgerRecord; sourceRef: string }> = [];
  const thingRefCache = new Map<string, string | null>();

  for (const r of activeMeths) {
    const rawObjIds = rawObjIdsByEntry.get(r.id) ?? [];
    const rawTags = rawTagsByEntry.get(r.id) ?? [];
    if (rawObjIds.length === 0 && rawTags.length === 0 && !r.thingId) {
      realmItems.push({
        rec: r,
        sourceRef: params.vis.getSanitizedRealmPath(r.realmId),
      });
      continue;
    }

    const visibleRefs: string[] = [];
    for (const oid of rawObjIds) {
      const obj = params.visibleObjectsById.get(oid);
      if (obj) {
        const rPath = params.vis.getSanitizedRealmPath(obj.realmId);
        visibleRefs.push(
          formatCanonicalObjectRef(obj, rPath, params.duplicateObjectKeys),
        );
      }
    }
    for (const tag of rawTags) {
      visibleRefs.push(tag);
    }
    if (r.thingId) {
      const thingRef = resolveVisibleThingRef({
        db: params.db,
        orgId: params.orgId,
        thingId: r.thingId,
        vis: params.vis,
        cache: thingRefCache,
        excludeSensitivities,
      });
      if (thingRef) {
        visibleRefs.push(thingRef);
      }
    }
    const dedupRefs = Array.from(new Set(visibleRefs)).sort(compareByteOrder);
    // If ALL bindings are invisible (rawObjIds/thingId present && dedupRefs.length === 0),
    // EXCLUDE completely — NEVER promote to realm wall!
    if (dedupRefs.length === 0) continue;

    scopedItems.push({
      rec: r,
      sourceRef: dedupRefs.join(", "),
    });
  }

  realmItems.sort((a, b) => compareRuleOrder(a.rec, b.rec));
  scopedItems.sort((a, b) => compareRuleOrder(a.rec, b.rec));

  const out: ApplicableGuidanceMethodology[] = [];
  for (const item of realmItems) {
    out.push({
      id: item.rec.id,
      realmPath: params.vis.getSanitizedRealmPath(item.rec.realmId),
      title: item.rec.title,
      source: "realm",
      sourceRef: item.sourceRef,
    });
  }
  for (const item of scopedItems) {
    out.push({
      id: item.rec.id,
      realmPath: params.vis.getSanitizedRealmPath(item.rec.realmId),
      title: item.rec.title,
      source: "object",
      sourceRef: item.sourceRef,
    });
  }
  return out;
}

/**
 * Unified six-entry stateless collector for `ApplicableGuidance` + stable `digest`.
 *
 * Shared by `show <realm>`, `show <object>`, `show <rec>`, `ls`, `search`, and `write`.
 * - Single batched DB preload across all target scopes (zero per-hit DB scans in cross-realm `search`).
 * - Primary scope binding rules are ALWAYS delivered in full first.
 * - Cross-scope expansion caps unique binding rules at `maxBindingRules` (default 20 when
 *   `additionalScopes` is non-empty); any undelivered unique rules mark `status: "partial"`
 *   and populate `omittedScopes` (NEVER claiming `status: "complete"` when rules were omitted).
 */
export function collectApplicableGuidance(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects?: MindObject[];
  allowedRealmIds?: Set<string>;
  primaryScope: GuidanceTargetScope;
  additionalScopes?: GuidanceTargetScope[];
  scopeLabel: string;
  maxBindingRules?: number;
  includeBody?: boolean;
  excludeRecordId?: string;
  restrictObjectRulesToTargetGoverning?: boolean;
  preloadedObjIdsByEntry?: ReadonlyMap<string, string[]>;
  preloadedTagsByEntry?: ReadonlyMap<string, string[]>;
  excludeSensitivities?: Sensitivity[];
}): ApplicableGuidance {
  const {
    db,
    realms,
    orgId,
    scope,
    vis,
    primaryScope,
    additionalScopes,
    scopeLabel,
    includeBody = false,
    excludeRecordId,
    restrictObjectRulesToTargetGoverning = false,
  } = params;
  const excludeSensitivities = params.excludeSensitivities ?? ["secret"];

  const sanitizedVisibleObjects =
    params.sanitizedVisibleObjects ??
    vis.sanitizeObjects(
      db.listObjects({
        orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
  const visibleObjectsById = new Map(
    sanitizedVisibleObjects.map((o) => [o.id, o]),
  );
  const readableSet =
    params.allowedRealmIds ?? new Set(scope.readableLedgerIds);
  const orgRealmsById = new Map(
    realms.filter((r) => r.orgId === orgId).map((r) => [r.id, r]),
  );
  const govMemo = new Map<string, Set<string>>();

  const allTargets: GuidanceTargetScope[] = [
    primaryScope,
    ...(additionalScopes ?? []),
  ];
  const expandedList: ExpandedScopeTargets[] = allTargets.map((target) =>
    expandTargetScopeObjects({
      db,
      orgId,
      vis,
      target,
      targetGov: resolveGoverningSetMemo(
        govMemo,
        orgRealmsById,
        readableSet,
        target.realmId,
      ),
      orgRealmsById,
      readableSet,
      govMemo,
      sanitizedVisibleObjects,
      visibleObjectsById,
      excludeSensitivities,
    }),
  );

  // Union of ALL governing realm IDs across every scope & targeted object ancestor chain
  const unionGovRealmIds = new Set<string>();
  const addGov = (rid: string) => {
    for (const id of resolveGoverningSetMemo(
      govMemo,
      orgRealmsById,
      readableSet,
      rid,
    )) {
      unionGovRealmIds.add(id);
    }
  };
  for (const exp of expandedList) {
    addGov(exp.targetRealmId);
    if (!restrictObjectRulesToTargetGoverning) {
      for (const obj of [...exp.primaryObjects, ...exp.withObjects]) {
        for (const node of walkVisibleWithinAncestors(
          sanitizedVisibleObjects,
          obj,
        )) {
          addGov(node.realmId);
        }
      }
      for (const tagItem of [...exp.primaryTagOnly, ...exp.withTagOnly]) {
        if (tagItem.scopedRealmId) {
          addGov(tagItem.scopedRealmId);
        } else {
          for (const rid of readableSet) unionGovRealmIds.add(rid);
        }
      }
      for (const thingItem of exp.primaryThingIds) {
        addGov(thingItem.scopedRealmId);
      }
    }
  }

  const preloadCtx = buildPreloadedRuleAssetContext({
    db,
    realms,
    orgId,
    vis,
    sanitizedVisibleObjects,
    governingRealmIds: Array.from(unionGovRealmIds),
    preloadedObjIdsByEntry: params.preloadedObjIdsByEntry,
    preloadedTagsByEntry: params.preloadedTagsByEntry,
    excludeSensitivities,
  });

  const hasAdditional = Boolean(additionalScopes && additionalScopes.length > 0);
  const effectiveCap =
    params.maxBindingRules !== undefined
      ? params.maxBindingRules
      : hasAdditional
        ? MAX_GUIDANCE_BINDING_RULES
        : Number.POSITIVE_INFINITY;

  const allDedupedBinding: ResolvedScopeGuidanceItem[] = [];
  const seenBindingIds = new Set<string>();
  const primaryBindingIds = new Set<string>();
  const deliveredMethodologies: ApplicableGuidanceMethodology[] = [];
  const deliveredMethIds = new Set<string>();

  const toGuidanceRule = (
    item: {
      rec: LedgerRecord;
      source: ScopedRuleSource;
      sourceRef: string;
    },
    fromHitObject: boolean,
  ): ApplicableGuidanceRule => ({
    id: item.rec.id,
    realmPath: vis.getSanitizedRealmPath(item.rec.realmId),
    title: item.rec.title,
    source: item.source,
    sourceRef: item.sourceRef,
    ...(includeBody ? { body: extractRuleBodyText(item.rec) } : {}),
    ...(fromHitObject ? { fromHitObject: true } : {}),
  });

  const toGuidanceMethodology = (item: {
    rec: LedgerRecord;
    source: ScopedRuleSource;
    sourceRef: string;
  }): ApplicableGuidanceMethodology => ({
    id: item.rec.id,
    realmPath: vis.getSanitizedRealmPath(item.rec.realmId),
    title: item.rec.title,
    source: item.source,
    sourceRef: item.sourceRef,
  });

  // 1. Collect & deduplicate ALL visible binding rules and methodologies across primary + additional
  //    scopes, strictly preserving primary-scope-first ordering.
  for (let i = 0; i < expandedList.length; i += 1) {
    const isPrimaryScope = i === 0;
    const resolved = resolveGuidanceForExpandedScope({
      expanded: expandedList[i]!,
      ctx: preloadCtx,
      govMemo,
      readableSet,
      vis,
      restrictObjectRulesToTargetGoverning,
      excludeRecordId,
    });
    for (const item of resolved.binding) {
      if (seenBindingIds.has(item.rec.id)) continue;
      seenBindingIds.add(item.rec.id);
      if (isPrimaryScope) {
        primaryBindingIds.add(item.rec.id);
      }
      allDedupedBinding.push(item);
    }
    for (const item of resolved.methodologies) {
      if (deliveredMethIds.has(item.rec.id)) continue;
      deliveredMethIds.add(item.rec.id);
      deliveredMethodologies.push(toGuidanceMethodology(item));
    }
  }

  // 2. Compute deterministic digest STRICTLY over the primary scope's visible binding rules
  //    (`expandedList[0]`) — NEVER including hit-derived `additionalScopes` — so `search`,
  //    `grep`, and `ls` share an invariant digest matching `show <realm>` (or `show <object>`
  //    when `--about` explicitly scopes the primary query).
  const primaryBindingForDigest = allDedupedBinding.filter((item) =>
    primaryBindingIds.has(item.rec.id),
  );
  const digestInputs: GuidanceDigestRuleInput[] = primaryBindingForDigest.map(
    ({ rec }) => {
      const rawObjIds = preloadCtx.rawObjIdsByEntry.get(rec.id) ?? [];
      const visibleObjectIds = rawObjIds.filter((oid) =>
        preloadCtx.visibleObjectsById.has(oid),
      );
      const resourceTags = preloadCtx.rawTagsByEntry.get(rec.id) ?? [];
      return {
        id: rec.id,
        realmId: rec.realmId,
        title: rec.title,
        visibleBody: extractRuleBodyText(rec),
        visibleObjectIds,
        resourceTags,
      };
    },
  );
  const digest = computeGuidanceDigest(digestInputs);

  // 3. Apply `effectiveCap` across the ENTIRE deduplicated binding set (primary + additional together).
  //    Every emitted `omittedScopes[i].try` MUST be structurally guaranteed to return EVERY rule
  //    in `omittedScopes[i].ruleIds` when executed via `show <ref>`:
  //    - Case 1 (realm wall): `show <ruleRealmPath>` via `brief()`
  //    - Case 2 (visible MindObject whose governing realms include `rec.realmId`): `show <canonicalObjRef>`
  //    - Case 2b (slash-free round-trippable tag in `rec.realmId` with no case conflict): `show /<realmPath>/<kind>:<name>`
  //    - Case 3 (everything else — tags containing `/` or `//`, cross-realm `thingId`, child-realm rules on parent objects, etc.):
  //      `show <rec.id>` (exact immutable rule ID, 100% guaranteed to return the rule).
  const isPartial =
    Number.isFinite(effectiveCap) && allDedupedBinding.length > effectiveCap;
  const deliveredItems = isPartial
    ? allDedupedBinding.slice(0, effectiveCap)
    : allDedupedBinding;
  const omittedItems = isPartial ? allDedupedBinding.slice(effectiveCap) : [];
  const deliveredBinding = deliveredItems.map((item) =>
    toGuidanceRule(item, !primaryBindingIds.has(item.rec.id)),
  );

  const resolveGuaranteedExpandableOmittedTarget = (
    item: ResolvedScopeGuidanceItem,
  ): string => {
    if (item.source === "realm") {
      const realmPath = vis.getSanitizedRealmPath(item.rec.realmId);
      try {
        if (parseRefSyntax(realmPath).kind === "realm") {
          return realmPath;
        }
      } catch {
        // Fall through to exact rule ID
      }
      return item.rec.id;
    }

    if (
      item.matchedObject &&
      preloadCtx.visibleObjectsById.has(item.matchedObject.id)
    ) {
      const objGov = resolveGoverningSetMemo(
        govMemo,
        preloadCtx.orgRealmsById,
        readableSet,
        item.matchedObject.realmId,
      );
      if (objGov.has(item.rec.realmId)) {
        const objRealmPath = vis.getSanitizedRealmPath(
          item.matchedObject.realmId,
        );
        const canonicalObjRef = formatCanonicalObjectRef(
          item.matchedObject,
          objRealmPath,
          preloadCtx.duplicateObjectKeys,
        );
        try {
          if (parseRefSyntax(canonicalObjRef).kind === "object") {
            return canonicalObjRef;
          }
        } catch {
          // Fall through to exact rule ID
        }
      }
    }

    if (item.matchedTag) {
      const colonIdx = item.matchedTag.indexOf(":");
      if (colonIdx > 0 && colonIdx < item.matchedTag.length - 1) {
        const kind = item.matchedTag.slice(0, colonIdx).toLowerCase();
        const name = item.matchedTag.slice(colonIdx + 1);
        if (!name.includes("/") && isRoundTrippableObjectRef(kind, name)) {
          const ruleRealmPath = vis.getSanitizedRealmPath(item.rec.realmId);
          const qualified = formatRealmQualifiedObjectRef(
            ruleRealmPath,
            kind,
            name,
          );
          const hasCaseConflictInRealm =
            preloadCtx.sanitizedVisibleObjects.some(
              (o) =>
                o.realmId === item.rec.realmId &&
                o.kind.toLowerCase() === kind &&
                o.name.toLowerCase() === name.toLowerCase() &&
                o.name !== name,
            );
          if (!hasCaseConflictInRealm) {
            try {
              const parsed = parseRefSyntax(qualified);
              if (
                parsed.kind === "object" &&
                parsed.realmRef === ruleRealmPath &&
                parsed.objectKind === kind &&
                parsed.objectName === name &&
                tryNormalizeResourceTag(
                  `${parsed.objectKind}:${parsed.objectName}`,
                ) === item.matchedTag
              ) {
                return qualified;
              }
            } catch {
              // Fall through to exact rule ID
            }
          }
        }
      }
    }

    return item.rec.id;
  };

  const omittedByTarget = new Map<string, Set<string>>();
  for (const item of omittedItems) {
    const targetRef = resolveGuaranteedExpandableOmittedTarget(item);
    let bucket = omittedByTarget.get(targetRef);
    if (!bucket) {
      bucket = new Set<string>();
      omittedByTarget.set(targetRef, bucket);
    }
    bucket.add(item.rec.id);
  }

  const omittedScopes: ApplicableGuidanceOmittedScope[] | undefined = isPartial
    ? Array.from(omittedByTarget.entries())
        .sort(([a], [b]) => compareByteOrder(a, b))
        .map(([targetRef, ids]) => {
          const ruleIds = Array.from(ids).sort(compareByteOrder);
          return {
            realm: targetRef,
            bindingCount: ruleIds.length,
            ruleIds,
            try: `meru-mind show ${formatShellSafeArg(targetRef)}`,
          };
        })
    : undefined;

  return {
    version: 1,
    status: isPartial ? "partial" : "complete",
    digest,
    scopeLabel,
    binding: deliveredBinding,
    bindingCount: deliveredBinding.length,
    methodologies: deliveredMethodologies,
    methodologyCount: deliveredMethodologies.length,
    ...(omittedScopes && omittedScopes.length > 0 ? { omittedScopes } : {}),
  };
}

/**
 * Shared server-authoritative governance inventory calculator for a realm, consumed identically
 * by `show <realm>`, `admin doctor`, and Studio's top inventory bar.
 */
export function computeGovernanceInventoryForRealm(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  targetRealmId: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  sanitizedVisibleObjects?: MindObject[];
  nowMs?: number;
  excludeSensitivities?: Sensitivity[];
  preloaded?: {
    bindingAssetsInGoverning: LedgerRecord[];
    methodologyAssetsInGoverning: LedgerRecord[];
    rawObjIdsByEntry: Map<string, string[]>;
    rawTagsByEntry: Map<string, string[]>;
    recentProposalsCount: number;
    staleProposalsCount: number;
  };
}): GovernanceInventorySummary {
  const { db, realms, orgId, targetRealmId, scope, vis } = params;
  const excludeSensitivities = params.excludeSensitivities ?? ["secret"];
  const excluded = new Set(excludeSensitivities);
  const nowMs = params.nowMs ?? Date.now();
  const targetRealm = realms.find(
    (r) => r.id === targetRealmId && r.orgId === orgId,
  );
  const isRoot = targetRealm?.parentId === null;
  const realmPath = targetRealm
    ? vis.getSanitizedRealmPath(targetRealm.id)
    : targetRealmId;

  const sanitizedVisibleObjects =
    params.sanitizedVisibleObjects ??
    vis.sanitizeObjects(
      db.listObjects({
        orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
  const visibleObjectsById = new Map(
    sanitizedVisibleObjects.map((o) => [o.id, o]),
  );
  const dupKeys = computeDuplicateObjectKeys(sanitizedVisibleObjects);

  let bindingAssets: LedgerRecord[];
  let methodologyAssets: LedgerRecord[];
  let rawObjIdsByEntry: Map<string, string[]>;
  let rawTagsByEntry: Map<string, string[]>;
  let recentProposalsCount: number;
  let staleProposalsCount: number;

  if (params.preloaded) {
    bindingAssets = params.preloaded.bindingAssetsInGoverning.filter(
      (r) => !excluded.has(r.sensitivity),
    );
    methodologyAssets = params.preloaded.methodologyAssetsInGoverning.filter(
      (r) => !excluded.has(r.sensitivity),
    );
    rawObjIdsByEntry = params.preloaded.rawObjIdsByEntry;
    rawTagsByEntry = params.preloaded.rawTagsByEntry;
    recentProposalsCount = params.preloaded.recentProposalsCount;
    staleProposalsCount = params.preloaded.staleProposalsCount;
  } else {
    const governing = computeGoverningRealmIds({
      realms,
      orgId,
      targetRealmId,
      scope,
    });
    const allAssets = fetchActiveRuleAssetsInRealms({
      db,
      orgId,
      realmIds: Array.from(governing),
      vis,
      excludeSensitivities,
    });
    bindingAssets = allAssets.filter((r) => isBindingRule(r));
    methodologyAssets = allAssets.filter((r) => isMethodologyRule(r));
    const assetIds = allAssets.map((r) => r.id);
    rawObjIdsByEntry =
      assetIds.length > 0
        ? db.listObjectIdsByEntryIds(orgId, assetIds)
        : new Map();
    rawTagsByEntry =
      assetIds.length > 0
        ? db.listResourceTagsByEntryIds(orgId, assetIds)
        : new Map();
    const pendingRes = scope.readableLedgerIds.includes(targetRealmId)
      ? db.listPendingHumanQuestions({
          realmIds: [targetRealmId],
          excludeSensitivities,
          limit: 1,
          nowMs,
          windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
        })
      : { items: [], total: 0, olderCount: 0, windowDays: RECENT_PROPOSAL_WINDOW_DAYS };
    recentProposalsCount = pendingRes.total;
    staleProposalsCount = pendingRes.olderCount;
  }

  const wallRules: LedgerRecord[] = [];
  let objectScopedBindingCount = 0;
  const thingRefCache = new Map<string, string | null>();
  for (const r of bindingAssets) {
    const rawObjIds = rawObjIdsByEntry.get(r.id) ?? [];
    const rawTags = rawTagsByEntry.get(r.id) ?? [];
    const hasVisibleObj = rawObjIds.some((oid) => visibleObjectsById.has(oid));
    if (!hasVisibleObj && rawTags.length === 0 && !r.thingId) {
      wallRules.push(r);
    } else if (hasVisibleObj || rawTags.length > 0) {
      objectScopedBindingCount += 1;
    } else if (r.thingId) {
      const thingRef = resolveVisibleThingRef({
        db,
        orgId,
        thingId: r.thingId,
        vis,
        cache: thingRefCache,
        excludeSensitivities,
      });
      if (thingRef) {
        objectScopedBindingCount += 1;
      }
    }
  }

  const ownBindingCount = wallRules.filter(
    (r) => r.realmId === targetRealmId,
  ).length;
  const inheritedBindingCount = wallRules.length - ownBindingCount;
  const bindingCount = wallRules.length;
  const titleCodePoints = wallRules.reduce(
    (sum, r) => sum + countUnicodeCodePoints(normalizeRuleText(r.title)),
    0,
  );

  let rootUnboundOwn: number | undefined;
  if (isRoot) {
    let unbound = 0;
    for (const r of wallRules) {
      if (r.realmId !== targetRealmId) continue;
      const rawObjIds = rawObjIdsByEntry.get(r.id) ?? [];
      const rawTags = rawTagsByEntry.get(r.id) ?? [];
      if (rawObjIds.length === 0 && rawTags.length === 0 && !r.thingId) {
        unbound += 1;
      }
    }
    rootUnboundOwn = unbound;
  }

  const visibleMethodologies = collectBriefMethodologiesForRealm({
    db,
    orgId,
    targetRealmId,
    methodologies: methodologyAssets,
    visibleObjectsById,
    duplicateObjectKeys: dupKeys,
    vis,
    rawObjIdsByEntry,
    rawTagsByEntry,
    excludeSensitivities,
  });

  const warnings: string[] = [];
  if (rootUnboundOwn !== undefined) {
    if (rootUnboundOwn > RULE_REALM_OWN_LIMIT) {
      warnings.push(
        `Root "/" has ${rootUnboundOwn} unbound active binding rules (over budget > ${RULE_REALM_OWN_LIMIT}); consider scoping with --about or demoting procedures to --methodology.`,
      );
    } else if (rootUnboundOwn > ROOT_UNBOUND_RULE_ADVISORY_LIMIT) {
      warnings.push(
        `Root "/" has ${rootUnboundOwn} unbound active binding rules (advisory > ${ROOT_UNBOUND_RULE_ADVISORY_LIMIT}).`,
      );
    }
  }
  if (
    ownBindingCount > RULE_REALM_OWN_LIMIT &&
    (rootUnboundOwn === undefined || rootUnboundOwn <= RULE_REALM_OWN_LIMIT)
  ) {
    warnings.push(
      `Realm "${realmPath}" has ${ownBindingCount} own wall binding rules (over budget > ${RULE_REALM_OWN_LIMIT}).`,
    );
  }
  if (bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT) {
    warnings.push(
      `Realm "${realmPath}" has ${bindingCount} effective binding rules (budget alert >= ${RULE_EFFECTIVE_BUDGET_LIMIT}).`,
    );
  }
  if (titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT) {
    warnings.push(
      `Realm "${realmPath}" binding rule titles total ${titleCodePoints} chars (budget limit ${RULE_TITLE_CODE_POINTS_LIMIT}).`,
    );
  }

  const overBudget =
    ownBindingCount > RULE_REALM_OWN_LIMIT ||
    bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT ||
    titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT ||
    (rootUnboundOwn !== undefined && rootUnboundOwn > RULE_REALM_OWN_LIMIT);

  return {
    bindingCount,
    ownBindingCount,
    inheritedBindingCount,
    objectScopedBindingCount,
    ownLimit: RULE_REALM_OWN_LIMIT,
    effectiveLimit: RULE_EFFECTIVE_BUDGET_LIMIT,
    titleCodePoints,
    titleLimit: RULE_TITLE_CODE_POINTS_LIMIT,
    ...(rootUnboundOwn !== undefined ? { rootUnboundOwn } : {}),
    methodologyCount: visibleMethodologies.length,
    pendingProposalsCount: recentProposalsCount + staleProposalsCount,
    staleProposalsCount,
    overBudget,
    warnings,
  };
}

/**
 * Shared server-authoritative governance inventory calculator for an object brief (`show <object>`).
 */
export function computeGovernanceInventoryForObject(params: {
  objectRef: string;
  objectRealmId: string;
  mergedBindingRules: ReadonlyArray<ObjectBriefRule>;
  methodologies: ReadonlyArray<ApplicableGuidanceMethodology>;
  recentProposalsCount: number;
  staleProposalsCount: number;
  excludeSensitivities?: Sensitivity[];
}): GovernanceInventorySummary {
  const {
    objectRef,
    objectRealmId,
    mergedBindingRules,
    methodologies,
    recentProposalsCount,
    staleProposalsCount,
  } = params;

  const ownBindingCount = mergedBindingRules.filter(
    (r) => r.scopeSource === "realm" && r.realmId === objectRealmId,
  ).length;
  const inheritedBindingCount = mergedBindingRules.filter(
    (r) => r.scopeSource === "realm" && r.realmId !== objectRealmId,
  ).length;
  const objectScopedBindingCount = mergedBindingRules.filter(
    (r) => r.scopeSource !== "realm",
  ).length;
  const bindingCount = mergedBindingRules.length;
  const titleCodePoints = mergedBindingRules.reduce(
    (sum, r) => sum + countUnicodeCodePoints(normalizeRuleText(r.title)),
    0,
  );

  const warnings: string[] = [];
  if (ownBindingCount > RULE_REALM_OWN_LIMIT) {
    warnings.push(
      `Object "${objectRef}" inherits ${ownBindingCount} own-realm wall rules (over budget > ${RULE_REALM_OWN_LIMIT}).`,
    );
  }
  if (bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT) {
    warnings.push(
      `Object "${objectRef}" has ${bindingCount} effective binding rules (budget alert >= ${RULE_EFFECTIVE_BUDGET_LIMIT}).`,
    );
  }
  if (titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT) {
    warnings.push(
      `Object "${objectRef}" binding rule titles total ${titleCodePoints} chars (budget limit ${RULE_TITLE_CODE_POINTS_LIMIT}).`,
    );
  }

  const overBudget =
    ownBindingCount > RULE_REALM_OWN_LIMIT ||
    bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT ||
    titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT;

  return {
    bindingCount,
    ownBindingCount,
    inheritedBindingCount,
    objectScopedBindingCount,
    ownLimit: RULE_REALM_OWN_LIMIT,
    effectiveLimit: RULE_EFFECTIVE_BUDGET_LIMIT,
    titleCodePoints,
    titleLimit: RULE_TITLE_CODE_POINTS_LIMIT,
    methodologyCount: methodologies.length,
    pendingProposalsCount: recentProposalsCount + staleProposalsCount,
    staleProposalsCount,
    overBudget,
    warnings,
  };
}
