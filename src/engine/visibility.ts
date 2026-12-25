import { getAncestorIds, resolveAccess } from "../policy.js";
import type {
  DbPort,
  RecordVisibilityMeta,
  SeabedVisibilityMeta,
} from "../ports.js";
import {
  isRuleAsset,
  type AccessScope,
  Actor,
  ChangeAssetClass,
  Distillation,
  LedgerRecord,
  MindObject,
  Realm,
  RealmMount,
  type RefStatus,
  SeabedEntry,
  Sensitivity,
  SupersedeChainResult,
} from "../types.js";
import {
  getOriginSessionHmacKey,
  sanitizePublicOriginSession,
} from "./session-provenance.js";

const DRIVE_SOURCE_REF_RE = /^drive:\/\/([^/]+)\/(.+?)(?:@v\d+)?$/;
export const RECORD_PAYLOAD_REF_KEYS = [
  "proposalId",
  "ruleId",
  "sourceId",
  "sourceRef",
] as const;
const DISTILLATION_HARD_FACT_ID_LIST_KEYS = [
  "activeRuleIds",
  "activeDecisionIds",
  "activeThingIds",
] as const;

export function normalizeRefValue(raw: string): string {
  return raw.trim().normalize("NFC");
}

export function collectDistillationRefsForPreload(
  dists: Iterable<Distillation>,
  out: string[] = [],
): string[] {
  for (const d of dists) {
    for (const sid of d.sourceIds) {
      const norm = normalizeRefValue(sid);
      if (norm) out.push(norm);
    }
    if (d.hardFacts && typeof d.hardFacts === "object") {
      for (const key of DISTILLATION_HARD_FACT_ID_LIST_KEYS) {
        const list = d.hardFacts[key];
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item === "string") {
              const norm = normalizeRefValue(item);
              if (norm) out.push(norm);
            }
          }
        }
      }
    }
  }
  return out;
}

export function collectRecordRefsForPreload(
  records: Iterable<LedgerRecord>,
  out: string[] = [],
): string[] {
  const pushNorm = (raw: string | null | undefined) => {
    if (!raw) return;
    const norm = normalizeRefValue(raw);
    if (norm) out.push(norm);
  };
  for (const r of records) {
    for (const ref of r.refs) pushNorm(ref);
    pushNorm(r.thingId);
    pushNorm(r.sourceRef);
    pushNorm(r.supersedesId);
    if (r.supersedesIds) {
      for (const sid of r.supersedesIds) pushNorm(sid);
    }
    pushNorm(r.supersededById);
    pushNorm(r.retiredById);
    if (r.payload && typeof r.payload === "object") {
      for (const key of RECORD_PAYLOAD_REF_KEYS) {
        const val = r.payload[key];
        if (typeof val === "string") {
          pushNorm(val);
        }
      }
    }
  }
  return out;
}

export function parseDriveSourceRef(
  sourceRef: string,
): { realmId: string; relPath: string } | null {
  const m = DRIVE_SOURCE_REF_RE.exec(normalizeRefValue(sourceRef));
  if (!m) return null;
  return { realmId: m[1]!, relPath: m[2]! };
}

/**
 * P0-1 Hard-Wall Zero-Leak Realm Sanitizer.
 *
 * For every realm visible in `scope`, if ANY ancestor of that realm is NOT in
 * `scope.readableLedgerIds` (e.g., a mounted sibling `C1` under hidden branch `B1`):
 * - Rewrite `path` to `"@mounted/" + alias` derived strictly from the realm's OWN `slug`
 *   (deterministically disambiguated with its own short ID suffix on slug collision —
 *   NEVER exposing any hidden ancestor slug).
 * - Set `parentId = null` (NEVER exposing any hidden ancestor realm ID).
 */
export function sanitizeRealmsForScope(
  realms: Realm[],
  scope: AccessScope,
): Map<string, Realm> {
  const orgRealms = realms.filter((r) => r.orgId === scope.orgId);
  const orgRealmsById = new Map(orgRealms.map((r) => [r.id, r]));
  const readableLedgerSet = new Set(scope.readableLedgerIds);
  const visibleSet = new Set<string>([
    ...scope.readableLedgerIds,
    ...scope.readableDriveIds,
    ...scope.readableSeabedIds,
  ]);

  const hiddenAncestorRealms: Realm[] = [];
  const cleanMap = new Map<string, Realm>();

  for (const r of orgRealms) {
    if (!visibleSet.has(r.id)) continue;
    const ancestors = getAncestorIds(orgRealmsById, r.id);
    const hasHiddenAncestor =
      ancestors.some((aid) => !readableLedgerSet.has(aid)) ||
      (r.parentId !== null && !readableLedgerSet.has(r.parentId));
    if (hasHiddenAncestor) {
      hiddenAncestorRealms.push(r);
    } else {
      cleanMap.set(r.id, { ...r });
    }
  }

  // Deterministic, provably collision-free `@mounted/<alias>` assignment using strictly each realm's
  // own slug + ID. Starts at bare `slug` and widens colliding realms across tiers (`slug-shortId`,
  // `slug-suffix`, `slug-id`, `slug-id-<n>`) in a fixed-point loop until every mounted alias is
  // case-insensitively unique across the entire mounted set.
  const sortedHidden = [...hiddenAncestorRealms].sort(
    (a, b) =>
      a.slug.toLowerCase().localeCompare(b.slug.toLowerCase()) ||
      a.id.localeCompare(b.id),
  );
  const aliasForTier = (r: Realm, tier: number): string => {
    if (tier === 0) return r.slug;
    const suffix = r.id.replace(/^realm_/, "");
    if (tier === 1) return `${r.slug}-${suffix.slice(0, 6)}`;
    if (tier === 2) return `${r.slug}-${suffix}`;
    if (tier === 3) return `${r.slug}-${r.id}`;
    return `${r.slug}-${r.id}-${tier - 2}`;
  };
  const tiers = new Map<string, number>();
  for (const r of sortedHidden) {
    tiers.set(r.id, 0);
  }
  for (;;) {
    const counts = new Map<string, number>();
    const current = new Map<string, string>();
    for (const r of sortedHidden) {
      const alias = aliasForTier(r, tiers.get(r.id)!);
      current.set(r.id, alias);
      const lower = alias.toLowerCase();
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
    }
    let collided = false;
    for (const r of sortedHidden) {
      const lower = current.get(r.id)!.toLowerCase();
      if ((counts.get(lower) ?? 0) > 1) {
        tiers.set(r.id, tiers.get(r.id)! + 1);
        collided = true;
      }
    }
    if (!collided) {
      for (const r of sortedHidden) {
        cleanMap.set(r.id, {
          ...r,
          parentId: null,
          path: `@mounted/${current.get(r.id)!}`,
        });
      }
      break;
    }
  }

  return cleanMap;
}

export interface VisibilityHelpers {
  canSeeRecord(
    rec: Pick<LedgerRecord, "realmId" | "sensitivity" | "kind">,
  ): boolean;
  canSeeSeabed(sea: Pick<SeabedEntry, "realmId" | "sensitivity">): boolean;
  canSeeDistillation(dist: Distillation): boolean;
  canSeeDriveRealm(realmId: string): boolean;
  isRefVisible(ref: string): boolean;
  preloadRefs(refs: string[]): void;
  /** Lightweight metadata-only ref preloader for `sanitizeRecord`/`sanitizeSeabed` (zero payload/text hydration). */
  preloadRefVisibilityMeta(refs: string[]): void;
  sanitizeRealm(realm: Realm): Realm;
  sanitizeRealms(realms: Realm[]): Realm[];
  getSanitizedRealmPath(realmId: string): string;
  sanitizeObject(obj: MindObject): MindObject;
  sanitizeObjects(objects: MindObject[]): MindObject[];
  sanitizeRecord(rec: LedgerRecord): LedgerRecord;
  sanitizeSeabed(sea: SeabedEntry): SeabedEntry;
  sanitizeDistillation(dist: Distillation): Distillation;
  projectEntryOriginSessionHash(entry: {
    id: string;
    orgId: string;
    originSessionId: string | null;
    originSessionHash?: string;
    redactedAt?: string | null;
  }): string | undefined;
  resolveRefStatuses(refs: readonly string[]): RefStatus[];
  isOrphanSuperseded(rec: LedgerRecord): boolean;
  resolveCurrentHeadId(rec: LedgerRecord): string | null;
  traverseSupersedeDag(start: LedgerRecord): SupersedeChainResult;
  withExcludedSensitivities(
    excludeSensitivities?: readonly Sensitivity[],
  ): VisibilityHelpers;
}

/**
 * Single shared visibility, P0-1 realm/object path/parent sanitizer,
 * and field-level reference sanitizer used across LedgerEngine, ObjectEngine, and SeaEngine.
 */
export function createVisibilityHelpers(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  ledgerRealmIds?: string[];
  seabedRealmIds?: string[];
  includeDescendantSeabed?: boolean;
  excludeSensitivities?: readonly Sensitivity[];
}): VisibilityHelpers {
  const {
    db,
    realms,
    mounts,
    actor,
    viewerRealmId,
    scope,
    includeDescendantSeabed = false,
  } = params;
  const ledgerRealmIds = params.ledgerRealmIds ?? scope.readableLedgerIds;
  const seabedRealmIds = params.seabedRealmIds ?? scope.readableSeabedIds;
  const explicitExcludedSet =
    params.excludeSensitivities !== undefined
      ? new Set<Sensitivity>(params.excludeSensitivities)
      : null;
  const refExcludedSet = new Set<Sensitivity>([
    "secret",
    ...(params.excludeSensitivities ?? []),
  ]);

  const ledgerSet = new Set(ledgerRealmIds);
  const seabedSet = new Set(seabedRealmIds);
  const driveSet = new Set(scope.readableDriveIds);
  const realmIdSet = new Set(realms.map((r) => r.id));
  const viewerOrgId =
    realms.find((r) => r.id === viewerRealmId)?.orgId ??
    realms[0]?.orgId ??
    scope.orgId;

  const sanitizedRealmsMap = sanitizeRealmsForScope(realms, scope);

  // Per-call read-only cache for org HMAC keys (NEVER creates keys on read paths)
  const hmacKeyCache = new Map<string, string | null>();
  const getHmacKey = (orgId: string | undefined): string | null => {
    const resolvedOrgId = orgId || viewerOrgId;
    if (!resolvedOrgId) return null;
    if (hmacKeyCache.has(resolvedOrgId)) {
      return hmacKeyCache.get(resolvedOrgId)!;
    }
    const key = getOriginSessionHmacKey(db, resolvedOrgId);
    hmacKeyCache.set(resolvedOrgId, key);
    return key;
  };

  // Per-call caches populated by preloadRefs() (full rows) and preloadRefVisibilityMeta() (metadata-only)
  const recordCache = new Map<string, LedgerRecord | null>();
  const seabedCache = new Map<string, SeabedEntry | null>();
  const recordVisCache = new Map<string, RecordVisibilityMeta | null>();
  const seabedVisCache = new Map<string, SeabedVisibilityMeta | null>();
  const distCache = new Map<string, Distillation | null>();

  const getCachedRecord = (rawId: string): LedgerRecord | null => {
    const id = normalizeRefValue(rawId);
    if (!id) return null;
    if (recordCache.has(id)) return recordCache.get(id)!;
    const rec = db.getRecord(id);
    recordCache.set(id, rec);
    return rec;
  };

  const getCachedSeabed = (rawId: string): SeabedEntry | null => {
    const id = normalizeRefValue(rawId);
    if (!id) return null;
    if (seabedCache.has(id)) return seabedCache.get(id)!;
    const sea = db.getSeabedEntry(id);
    seabedCache.set(id, sea);
    return sea;
  };

  const getCachedRecordVisMeta = (rawId: string): RecordVisibilityMeta | null => {
    const id = normalizeRefValue(rawId);
    if (!id) return null;
    if (recordVisCache.has(id)) return recordVisCache.get(id)!;
    if (recordCache.has(id)) {
      const full = recordCache.get(id)!;
      const meta: RecordVisibilityMeta | null = full
        ? {
            id: full.id,
            orgId: full.orgId,
            realmId: full.realmId,
            kind: full.kind,
            status: full.status,
            sensitivity: full.sensitivity,
            redactedAt: full.redactedAt,
            thingId: full.thingId,
            externalRef: full.externalRef,
          }
        : null;
      recordVisCache.set(id, meta);
      return meta;
    }
    const meta = db.getRecordVisibilityMetaByIds([id])[0] ?? null;
    recordVisCache.set(id, meta);
    return meta;
  };

  const getCachedSeabedVisMeta = (rawId: string): SeabedVisibilityMeta | null => {
    const id = normalizeRefValue(rawId);
    if (!id) return null;
    if (seabedVisCache.has(id)) return seabedVisCache.get(id)!;
    if (seabedCache.has(id)) {
      const full = seabedCache.get(id)!;
      const meta: SeabedVisibilityMeta | null = full
        ? {
            id: full.id,
            orgId: full.orgId,
            realmId: full.realmId,
            sensitivity: full.sensitivity,
            redactedAt: full.redactedAt,
          }
        : null;
      seabedVisCache.set(id, meta);
      return meta;
    }
    const meta = db.getSeabedVisibilityMetaByIds([id])[0] ?? null;
    seabedVisCache.set(id, meta);
    return meta;
  };

  const getCachedDistillation = (rawId: string): Distillation | null => {
    const id = normalizeRefValue(rawId);
    if (!id) return null;
    if (distCache.has(id)) return distCache.get(id)!;
    const dist = db.getDistillation(id);
    distCache.set(id, dist);
    return dist;
  };

  const preloadRefVisibilityMeta = (refs: string[]): void => {
    const toCheck: string[] = [];
    for (const rawRef of refs) {
      if (!rawRef) continue;
      const ref = normalizeRefValue(rawRef);
      if (!ref || parseDriveSourceRef(ref) || realmIdSet.has(ref)) continue;
      if (
        !recordVisCache.has(ref) &&
        !recordCache.has(ref) &&
        !seabedVisCache.has(ref) &&
        !seabedCache.has(ref) &&
        !distCache.has(ref)
      ) {
        toCheck.push(ref);
      }
    }
    const unique = Array.from(new Set(toCheck));
    if (unique.length === 0) return;

    const recs = db.getRecordVisibilityMetaByIds(unique);
    const foundRecIds = new Set<string>();
    for (const r of recs) {
      recordVisCache.set(r.id, r);
      foundRecIds.add(r.id);
    }

    const remainingForSea = unique.filter((id) => !foundRecIds.has(id));
    for (const id of remainingForSea) {
      recordVisCache.set(id, null);
    }
    if (remainingForSea.length === 0) return;

    const seas = db.getSeabedVisibilityMetaByIds(remainingForSea);
    const foundSeaIds = new Set<string>();
    for (const s of seas) {
      seabedVisCache.set(s.id, s);
      foundSeaIds.add(s.id);
    }

    const remainingForDist = remainingForSea.filter(
      (id) => !foundSeaIds.has(id),
    );
    for (const id of remainingForDist) {
      seabedVisCache.set(id, null);
    }
    if (remainingForDist.length === 0) return;

    const dists = db.getDistillationsByIds(remainingForDist);
    const foundDistIds = new Set<string>();
    for (const d of dists) {
      distCache.set(d.id, d);
      foundDistIds.add(d.id);
    }
    for (const id of remainingForDist) {
      if (!foundDistIds.has(id)) {
        distCache.set(id, null);
      }
    }
  };

  const preloadRefs = (refs: string[]): void => {
    const toCheck: string[] = [];
    for (const rawRef of refs) {
      if (!rawRef) continue;
      const ref = normalizeRefValue(rawRef);
      if (!ref || parseDriveSourceRef(ref) || realmIdSet.has(ref)) continue;
      if (
        !recordCache.has(ref) &&
        !seabedCache.has(ref) &&
        !distCache.has(ref)
      ) {
        toCheck.push(ref);
      }
    }
    const unique = Array.from(new Set(toCheck));
    if (unique.length === 0) return;

    const recs = db.getRecordsByIds(unique);
    const foundRecIds = new Set<string>();
    for (const r of recs) {
      recordCache.set(r.id, r);
      foundRecIds.add(r.id);
    }

    const remainingForSea = unique.filter((id) => !foundRecIds.has(id));
    for (const id of remainingForSea) {
      recordCache.set(id, null);
    }
    if (remainingForSea.length === 0) return;

    const seas = db.getSeabedEntriesByIds(remainingForSea);
    const foundSeaIds = new Set<string>();
    for (const s of seas) {
      seabedCache.set(s.id, s);
      foundSeaIds.add(s.id);
    }

    const remainingForDist = remainingForSea.filter(
      (id) => !foundSeaIds.has(id),
    );
    for (const id of remainingForDist) {
      seabedCache.set(id, null);
    }
    if (remainingForDist.length === 0) return;

    const dists = db.getDistillationsByIds(remainingForDist);
    const foundDistIds = new Set<string>();
    for (const d of dists) {
      distCache.set(d.id, d);
      foundDistIds.add(d.id);
    }
    for (const id of remainingForDist) {
      if (!foundDistIds.has(id)) {
        distCache.set(id, null);
      }
    }
  };

  const canSeeRecord = (
    rec: Pick<LedgerRecord, "realmId" | "sensitivity" | "kind">,
  ): boolean => {
    if (explicitExcludedSet && explicitExcludedSet.has(rec.sensitivity)) {
      return false;
    }
    if (!ledgerSet.has(rec.realmId)) return false;
    const access = resolveAccess({
      realms,
      mounts,
      actor,
      viewerRealmId,
      targetRealmId: rec.realmId,
      assetKind: isRuleAsset(rec) ? "rule" : "ledger",
      orgPolicy: scope.policy,
    });
    return access !== "none";
  };

  const canSeeSeabed = (
    sea: Pick<SeabedEntry, "realmId" | "sensitivity">,
  ): boolean => {
    if (explicitExcludedSet && explicitExcludedSet.has(sea.sensitivity)) {
      return false;
    }
    if (!seabedSet.has(sea.realmId)) return false;
    const access = resolveAccess({
      realms,
      mounts,
      actor,
      viewerRealmId,
      targetRealmId: sea.realmId,
      assetKind: "seabed",
      explicitDescendantDive: includeDescendantSeabed,
      orgPolicy: scope.policy,
    });
    return access !== "none";
  };

  /**
   * Fail-closed source visibility check strictly for `card_object` L5 source closure.
   * NEVER falls back to `true` for missing/dangling/unknown IDs (unlike `isRefVisible`).
   */
  const isStrictCardSourceVisible = (rawSid: string): boolean => {
    const sid = normalizeRefValue(rawSid);
    if (!sid) return false;
    const rec = getCachedRecordVisMeta(sid);
    if (rec) {
      if (
        rec.orgId !== scope.orgId ||
        refExcludedSet.has(rec.sensitivity) ||
        rec.redactedAt !== null ||
        rec.status === "retracted"
      ) {
        return false;
      }
      return canSeeRecord(rec);
    }
    const sea = getCachedSeabedVisMeta(sid);
    if (sea) {
      if (
        sea.orgId !== scope.orgId ||
        refExcludedSet.has(sea.sensitivity) ||
        sea.redactedAt !== null
      ) {
        return false;
      }
      return canSeeSeabed(sea);
    }
    return false;
  };

  const canSeeDistillation = (dist: Distillation): boolean => {
    if (!ledgerSet.has(dist.realmId)) return false;
    const access = resolveAccess({
      realms,
      mounts,
      actor,
      viewerRealmId,
      targetRealmId: dist.realmId,
      assetKind: "ledger",
      orgPolicy: scope.policy,
    });
    if (access === "none") return false;

    if (dist.layer === "card_object") {
      // Precedence: retracted > L5 source closure > V3 freshness
      if ((dist.status as string) === "retracted") return false;
      const targetObj = db.getObject(dist.periodKey);
      if (
        !targetObj ||
        targetObj.orgId !== scope.orgId ||
        !ledgerSet.has(targetObj.realmId)
      ) {
        return false;
      }
      if (dist.sourceIds.length > 0) {
        preloadRefVisibilityMeta(dist.sourceIds);
        for (const sid of dist.sourceIds) {
          if (!isStrictCardSourceVisible(sid)) {
            return false;
          }
        }
      }
    } else if (explicitExcludedSet && explicitExcludedSet.size > 0) {
      const distRefs = collectDistillationRefsForPreload([dist]);
      if (distRefs.length > 0) {
        preloadRefVisibilityMeta(distRefs);
        for (const sid of distRefs) {
          const rec = getCachedRecordVisMeta(sid);
          if (rec && explicitExcludedSet.has(rec.sensitivity)) {
            return false;
          }
          const sea = rec ? null : getCachedSeabedVisMeta(sid);
          if (sea && explicitExcludedSet.has(sea.sensitivity)) {
            return false;
          }
        }
      }
    }
    return true;
  };

  const canSeeDriveRealm = (realmId: string): boolean => {
    if (!driveSet.has(realmId)) return false;
    return (
      resolveAccess({
        realms,
        mounts,
        actor,
        viewerRealmId,
        targetRealmId: realmId,
        assetKind: "drive",
        orgPolicy: scope.policy,
      }) !== "none"
    );
  };

  const isRefVisible = (rawRef: string): boolean => {
    const ref = normalizeRefValue(rawRef);
    if (!ref) return true;
    const driveRef = parseDriveSourceRef(ref);
    if (driveRef) {
      return canSeeDriveRealm(driveRef.realmId);
    }
    const rec = getCachedRecordVisMeta(ref);
    if (rec) {
      if (refExcludedSet.has(rec.sensitivity)) return false;
      return canSeeRecord(rec);
    }
    const sea = getCachedSeabedVisMeta(ref);
    if (sea) {
      if (refExcludedSet.has(sea.sensitivity)) return false;
      return canSeeSeabed(sea);
    }
    const dist = getCachedDistillation(ref);
    if (dist) {
      return canSeeDistillation(dist);
    }
    if (realmIdSet.has(ref)) {
      return ledgerSet.has(ref);
    }
    return true;
  };

  const sanitizeRealm = (realm: Realm): Realm => {
    const found = sanitizedRealmsMap.get(realm.id);
    if (found) return { ...found };
    return {
      ...realm,
      parentId: null,
      path: `@mounted/${realm.slug}`,
    };
  };

  const sanitizeRealms = (list: Realm[]): Realm[] => {
    const out: Realm[] = [];
    for (const r of list) {
      const clean = sanitizedRealmsMap.get(r.id);
      if (clean) out.push({ ...clean });
    }
    return out;
  };

  const getSanitizedRealmPath = (realmId: string): string => {
    return sanitizedRealmsMap.get(realmId)?.path ?? "/";
  };

  const sanitizeObjects = (objects: MindObject[]): MindObject[] => {
    if (objects.length === 0) return [];
    const byId = new Map<string, MindObject>();
    for (const o of objects) {
      byId.set(o.id, o);
    }
    const missingParents: string[] = [];
    const evidenceIds: string[] = [];
    for (const o of objects) {
      if (o.parentObjectId !== null && !byId.has(o.parentObjectId)) {
        missingParents.push(o.parentObjectId);
      }
      if (o.stateEvidenceId) {
        evidenceIds.push(o.stateEvidenceId);
      }
    }
    if (missingParents.length > 0) {
      for (const p of db.getObjectsByIds(missingParents)) {
        byId.set(p.id, p);
      }
    }
    if (evidenceIds.length > 0) {
      preloadRefVisibilityMeta(evidenceIds);
    }
    const fullReadableLedger = new Set(scope.readableLedgerIds);
    return objects.map((o) => {
      const next: MindObject = { ...o };
      if (next.parentObjectId !== null) {
        const parent = byId.get(next.parentObjectId);
        if (
          !parent ||
          parent.orgId !== scope.orgId ||
          !fullReadableLedger.has(parent.realmId)
        ) {
          next.parentObjectId = null;
        }
      }
      if (next.stateEvidenceId && !isRefVisible(next.stateEvidenceId)) {
        next.stateEvidenceId = null;
      }
      return next;
    });
  };

  const sanitizeObject = (obj: MindObject): MindObject => {
    return sanitizeObjects([obj])[0]!;
  };

  const projectEntryOriginSessionHash = (entry: {
    id: string;
    orgId: string;
    originSessionId: string | null;
    originSessionHash?: string;
    redactedAt?: string | null;
  }): string | undefined => {
    if (entry.redactedAt !== null && entry.redactedAt !== undefined) {
      return undefined;
    }
    const projected = sanitizePublicOriginSession(
      {
        id: entry.id,
        originSessionId: entry.originSessionId,
        ...(entry.originSessionHash !== undefined
          ? { originSessionHash: entry.originSessionHash }
          : {}),
      },
      getHmacKey(entry.orgId),
    );
    return projected.originSessionHash;
  };

  const sanitizeRecord = (rec: LedgerRecord): LedgerRecord => {
    const rawSupersedesIds =
      rec.supersedesIds && rec.supersedesIds.length > 0
        ? rec.supersedesIds
        : rec.supersedesId
          ? [rec.supersedesId]
          : [];
    const visibleSupersedesIds = rawSupersedesIds.filter(isRefVisible);
    let sanitizedPayload = rec.payload;
    if (rec.payload && typeof rec.payload === "object") {
      let payloadChanged = false;
      for (const key of RECORD_PAYLOAD_REF_KEYS) {
        const val = rec.payload[key];
        if (typeof val === "string" && val.length > 0 && !isRefVisible(val)) {
          if (!payloadChanged) {
            sanitizedPayload = { ...rec.payload };
            payloadChanged = true;
          }
          delete sanitizedPayload[key];
        }
      }
    }
    const sanitizedRetiredById =
      rec.retiredById && isRefVisible(rec.retiredById)
        ? rec.retiredById
        : null;
    const baseRecord: LedgerRecord = {
      ...rec,
      thingId: rec.thingId && isRefVisible(rec.thingId) ? rec.thingId : null,
      sourceRef:
        rec.sourceRef && isRefVisible(rec.sourceRef) ? rec.sourceRef : null,
      payload: sanitizedPayload,
      refs: rec.refs.filter(isRefVisible),
      supersedesId: visibleSupersedesIds[0] ?? null,
      supersedesIds: visibleSupersedesIds,
      supersededById:
        rec.supersededById && isRefVisible(rec.supersededById)
          ? rec.supersededById
          : null,
    };
    if (sanitizedRetiredById !== null) {
      baseRecord.retiredById = sanitizedRetiredById;
    } else if ("retiredById" in baseRecord) {
      delete baseRecord.retiredById;
    }
    if (rec.redactedAt !== null) {
      const redactedOut: LedgerRecord = { ...baseRecord, originSessionId: null };
      delete redactedOut.originSessionHash;
      delete redactedOut.appliesWhen;
      return redactedOut;
    }
    return sanitizePublicOriginSession(baseRecord, getHmacKey(rec.orgId));
  };

  const sanitizeSeabed = (sea: SeabedEntry): SeabedEntry => {
    const baseSeabed: SeabedEntry = {
      ...sea,
      sourceRef:
        sea.sourceRef && isRefVisible(sea.sourceRef) ? sea.sourceRef : null,
    };
    if (sea.redactedAt !== null) {
      const redactedOut: SeabedEntry = { ...baseSeabed, originSessionId: null };
      delete redactedOut.originSessionHash;
      return redactedOut;
    }
    return sanitizePublicOriginSession(baseSeabed, getHmacKey(sea.orgId));
  };

  const sanitizeDistillation = (dist: Distillation): Distillation => {
    const cleanHardFacts = { ...dist.hardFacts };
    delete cleanHardFacts.basisRealmIds;
    delete cleanHardFacts.objectRef;
    for (const key of DISTILLATION_HARD_FACT_ID_LIST_KEYS) {
      const list = cleanHardFacts[key];
      if (Array.isArray(list)) {
        cleanHardFacts[key] = list.filter(
          (item) => typeof item !== "string" || isRefVisible(item),
        );
      }
    }
    return {
      ...dist,
      hardFacts: cleanHardFacts,
      sourceIds: dist.sourceIds.filter(isRefVisible),
    };
  };

  const isOrphanSuperseded = (rec: LedgerRecord): boolean =>
    rec.status === "superseded" && rec.supersededById === null;

  const isRecordLifecycleConsistent = (rec: LedgerRecord): boolean => {
    if (rec.status === "active") {
      return rec.supersededById === null && rec.redactedAt === null;
    }
    if (rec.status === "superseded") {
      return rec.redactedAt === null;
    }
    if (rec.status === "retired") {
      return rec.supersededById === null && rec.redactedAt === null;
    }
    return rec.status === "retracted";
  };

  const isVisibleSupersedeNeighbor = (rec: LedgerRecord): boolean =>
    Boolean(viewerOrgId) &&
    rec.orgId === viewerOrgId &&
    !refExcludedSet.has(rec.sensitivity) &&
    canSeeRecord(rec);

  const isValidActiveHead = (rec: LedgerRecord): boolean =>
    isVisibleSupersedeNeighbor(rec) &&
    rec.status === "active" &&
    rec.supersededById === null &&
    rec.redactedAt === null;

  /**
   * Shared directed supersede-edge validator (`from` validly superseded by `to`).
   * Enforces exact stored `supersededById` equality (no whitespace trimming),
   * same-org scope, and consistent lifecycle states on both endpoints.
   * Forward head resolution requires `from.status === "superseded"`; backward
   * DAG traversal may optionally include a redacted predecessor whose
   * `supersededById` still points to `to.id`.
   */
  const isValidSupersedeEdge = (
    from: LedgerRecord,
    to: LedgerRecord,
    opts?: { allowRedactedPredecessor?: boolean },
  ): boolean => {
    if (!viewerOrgId) return false;
    if (from.id === to.id) return false;
    if (from.orgId !== viewerOrgId || to.orgId !== viewerOrgId) return false;
    if (from.supersededById !== to.id) return false;
    const toPreds =
      to.supersedesIds && to.supersedesIds.length > 0
        ? to.supersedesIds
        : to.supersedesId !== null
          ? [to.supersedesId]
          : [];
    if (!toPreds.includes(from.id)) return false;
    if (!isRecordLifecycleConsistent(from) || !isRecordLifecycleConsistent(to)) {
      return false;
    }
    return (
      from.status === "superseded" ||
      (opts?.allowRedactedPredecessor === true && from.redactedAt !== null)
    );
  };

  /**
   * Hop-by-hop visible chain-head resolver shared across `refStatuses`,
   * `entry.currentHeadId`, and `history.currentHeadId`.
   * Stops immediately (returns `null`) at any missing, malformed, inconsistent,
   * cross-org, secret/excluded, or otherwise invisible intermediate — NEVER
   * jumps through an inaccessible or malformed node.
   */
  const resolveVisibleChainHeadId = (target: LedgerRecord): string | null => {
    if (
      !viewerOrgId ||
      target.orgId !== viewerOrgId ||
      target.status !== "superseded" ||
      target.redactedAt !== null ||
      target.supersededById === null
    ) {
      return null;
    }
    let cur: LedgerRecord = target;
    const visited = new Set<string>([target.id]);
    while (
      cur.status === "superseded" &&
      cur.redactedAt === null &&
      cur.supersededById !== null
    ) {
      const nextId = cur.supersededById;
      if (visited.has(nextId)) {
        return null;
      }
      visited.add(nextId);
      const next =
        nextId === normalizeRefValue(nextId)
          ? getCachedRecord(nextId)
          : db.getRecord(nextId);
      if (
        !next ||
        !isVisibleSupersedeNeighbor(next) ||
        !isValidSupersedeEdge(cur, next)
      ) {
        return null;
      }
      cur = next;
    }
    if (cur.id === target.id) return null;
    return isValidActiveHead(cur) ? cur.id : null;
  };

  /**
   * Pure-fact lifecycle status for non-active visible cited records and seabed entries.
   * Fail-closed on dangling, drive, realm, cross-org, secret/excluded, and invisible targets.
   */
  const resolveRefStatuses = (refs: readonly string[]): RefStatus[] => {
    if (!viewerOrgId || refs.length === 0) return [];
    const seen = new Set<string>();
    const normalizedRefs: string[] = [];
    for (const rawRef of refs) {
      if (!rawRef) continue;
      const ref = normalizeRefValue(rawRef);
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      if (parseDriveSourceRef(ref) || realmIdSet.has(ref)) continue;
      normalizedRefs.push(ref);
    }
    if (normalizedRefs.length === 0) return [];

    preloadRefs(normalizedRefs);

    const statuses: RefStatus[] = [];
    for (const ref of normalizedRefs) {
      const rec = getCachedRecord(ref);
      if (rec) {
        if (
          rec.orgId !== viewerOrgId ||
          refExcludedSet.has(rec.sensitivity) ||
          !canSeeRecord(rec)
        ) {
          continue;
        }
        // Precedence: redactedAt !== null overrides status === "retracted"
        if (rec.redactedAt !== null) {
          statuses.push({
            id: rec.id,
            targetType: "record",
            status: "redacted",
            currentHeadId: null,
          });
        } else if (rec.status === "retracted") {
          statuses.push({
            id: rec.id,
            targetType: "record",
            status: "retracted",
            currentHeadId: null,
          });
        } else if (rec.status === "retired") {
          statuses.push({
            id: rec.id,
            targetType: "record",
            status: "retired",
            currentHeadId: null,
            retiredById:
              rec.retiredById && isRefVisible(rec.retiredById)
                ? rec.retiredById
                : null,
          });
        } else if (rec.status === "superseded") {
          statuses.push({
            id: rec.id,
            targetType: "record",
            status: "superseded",
            currentHeadId: resolveVisibleChainHeadId(rec),
            ...(isOrphanSuperseded(rec) ? { orphanSuperseded: true } : {}),
          });
        }
        continue;
      }

      const sea = getCachedSeabed(ref);
      if (sea) {
        if (
          sea.orgId !== viewerOrgId ||
          refExcludedSet.has(sea.sensitivity) ||
          !canSeeSeabed(sea)
        ) {
          continue;
        }
        if (sea.redactedAt !== null) {
          statuses.push({
            id: sea.id,
            targetType: "seabed",
            status: "redacted",
          });
        } else if (sea.archivedAt !== null) {
          statuses.push({
            id: sea.id,
            targetType: "seabed",
            status: "archived",
          });
        }
      }
    }
    return statuses;
  };

  const resolveCurrentHeadId = (rec: LedgerRecord): string | null =>
    resolveVisibleChainHeadId(rec);

  const traverseSupersedeDag = (start: LedgerRecord): SupersedeChainResult => {
    const visited = new Set<string>([start.id]);
    const queue: LedgerRecord[] = [start];
    const collected: LedgerRecord[] = [];
    recordCache.set(start.id, start);

    while (queue.length > 0) {
      const node = queue.shift()!;
      collected.push(node);

      const candidatePredIds: string[] = [];
      const preds =
        node.supersedesIds && node.supersedesIds.length > 0
          ? node.supersedesIds
          : node.supersedesId
            ? [node.supersedesId]
            : [];
      for (const pid of preds) {
        if (!visited.has(pid)) candidatePredIds.push(pid);
      }
      const forwardId =
        node.status === "superseded" &&
        node.redactedAt === null &&
        node.supersededById !== null &&
        !visited.has(node.supersededById)
          ? node.supersededById
          : null;

      const idsToFetch: string[] = [...candidatePredIds];
      if (forwardId && !idsToFetch.includes(forwardId)) {
        idsToFetch.push(forwardId);
      }

      if (idsToFetch.length > 0) {
        const uncached = idsToFetch.filter((id) => !recordCache.has(id));
        if (uncached.length > 0) {
          const fetched = db.getRecordsByIds(uncached);
          const fetchedSet = new Set<string>();
          for (const f of fetched) {
            recordCache.set(f.id, f);
            fetchedSet.add(f.id);
          }
          for (const id of uncached) {
            if (!fetchedSet.has(id)) recordCache.set(id, null);
          }
        }
        for (const pid of candidatePredIds) {
          if (visited.has(pid)) continue;
          const pred = recordCache.get(pid);
          if (
            pred &&
            isVisibleSupersedeNeighbor(pred) &&
            isValidSupersedeEdge(pred, node, {
              allowRedactedPredecessor: true,
            })
          ) {
            visited.add(pid);
            queue.push(pred);
          }
        }
        if (forwardId && !visited.has(forwardId)) {
          const succ = recordCache.get(forwardId);
          if (
            succ &&
            isVisibleSupersedeNeighbor(succ) &&
            isValidSupersedeEdge(node, succ)
          ) {
            visited.add(forwardId);
            queue.push(succ);
          }
        }
      }
    }

    const visibleNodes = collected.filter(
      (node) =>
        canSeeRecord(node) &&
        (node.id === start.id || !refExcludedSet.has(node.sensitivity)),
    );

    // Deterministic topological sort (predecessors before successors),
    // breaking ties chronologically: (occurredAt ?? createdAt) ASC, createdAt ASC, id ASC.
    const compareChrono = (a: LedgerRecord, b: LedgerRecord): number => {
      const tA = a.occurredAt ?? a.createdAt;
      const tB = b.occurredAt ?? b.createdAt;
      if (tA !== tB) return tA.localeCompare(tB);
      if (a.createdAt !== b.createdAt) {
        return a.createdAt.localeCompare(b.createdAt);
      }
      return a.id.localeCompare(b.id);
    };

    const visibleMap = new Map(visibleNodes.map((n) => [n.id, n]));
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, Set<string>>();
    for (const n of visibleNodes) {
      inDegree.set(n.id, 0);
      dependents.set(n.id, new Set());
    }
    const addEdge = (fromId: string, toId: string): void => {
      if (fromId === toId) return;
      const fromNode = visibleMap.get(fromId);
      const toNode = visibleMap.get(toId);
      if (!fromNode || !toNode) return;
      if (
        !isValidSupersedeEdge(fromNode, toNode, {
          allowRedactedPredecessor: true,
        })
      ) {
        return;
      }
      const deps = dependents.get(fromId)!;
      if (!deps.has(toId)) {
        deps.add(toId);
        inDegree.set(toId, (inDegree.get(toId) ?? 0) + 1);
      }
    };
    for (const n of visibleNodes) {
      const preds =
        n.supersedesIds && n.supersedesIds.length > 0
          ? n.supersedesIds
          : n.supersedesId
            ? [n.supersedesId]
            : [];
      for (const pid of preds) {
        addEdge(pid, n.id);
      }
      if (n.supersededById) {
        addEdge(n.id, n.supersededById);
      }
    }

    const ready = visibleNodes
      .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
      .sort(compareChrono);
    const orderedVisible: LedgerRecord[] = [];
    const emitted = new Set<string>();
    while (ready.length > 0) {
      const curr = ready.shift()!;
      orderedVisible.push(curr);
      emitted.add(curr.id);
      for (const nextId of dependents.get(curr.id) ?? []) {
        const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) {
          ready.push(visibleMap.get(nextId)!);
          ready.sort(compareChrono);
        }
      }
    }
    if (orderedVisible.length < visibleNodes.length) {
      const remaining = visibleNodes
        .filter((n) => !emitted.has(n.id))
        .sort(compareChrono);
      orderedVisible.push(...remaining);
    }

    const refsToPreload = collectRecordRefsForPreload(orderedVisible);
    preloadRefs(refsToPreload);

    const sanitizedNodes = orderedVisible.map(sanitizeRecord);

    const orphanSuperseded = isOrphanSuperseded(start);
    let currentHeadId: string | null = null;
    if (!orphanSuperseded) {
      if (isValidActiveHead(start)) {
        currentHeadId = start.id;
      } else if (
        isVisibleSupersedeNeighbor(start) &&
        start.status === "superseded" &&
        start.redactedAt === null &&
        start.supersededById !== null
      ) {
        currentHeadId = resolveVisibleChainHeadId(start);
      }
    }

    return {
      nodes: sanitizedNodes,
      currentHeadId,
      orphanSuperseded,
    };
  };

  const withExcludedSensitivities = (
    nextExcludeSensitivities?: readonly Sensitivity[],
  ): VisibilityHelpers => {
    if (!nextExcludeSensitivities || nextExcludeSensitivities.length === 0) {
      return helpers;
    }
    const merged = Array.from(
      new Set<Sensitivity>([
        ...(params.excludeSensitivities ?? []),
        ...nextExcludeSensitivities,
      ]),
    );
    return createVisibilityHelpers({
      ...params,
      excludeSensitivities: merged,
    });
  };

  const helpers: VisibilityHelpers = {
    canSeeRecord,
    canSeeSeabed,
    canSeeDistillation,
    canSeeDriveRealm,
    isRefVisible,
    preloadRefs,
    preloadRefVisibilityMeta,
    sanitizeRealm,
    sanitizeRealms,
    getSanitizedRealmPath,
    sanitizeObject,
    sanitizeObjects,
    sanitizeRecord,
    sanitizeSeabed,
    sanitizeDistillation,
    projectEntryOriginSessionHash,
    resolveRefStatuses,
    isOrphanSuperseded,
    resolveCurrentHeadId,
    traverseSupersedeDag,
    withExcludedSensitivities,
  };
  return helpers;
}

export interface FilterableChangeFrame {
  seq: number;
  realmId: string;
  entityType: string;
  entityId: string;
  op: string;
  assetClass?: ChangeAssetClass;
}

/**
 * Single authoritative visibility filter for `change_log` frames, shared by local `sea.changes`
 * and remote/pump `MindPump.readBatch`.
 *
 * Enforces ALL L2 security invariants:
 * 1. Filters `entry_object` and `resource_tag` frames referencing any `secret` entry.
 * 2. Filters `entry_object` and `resource_tag` frames referencing a `seabed` entry whose realm
 *    is not in `seabedRealmIds` / not visible via `vis.canSeeSeabed` (e.g. descendant seabed without dive).
 * 3. Filters `object` and `entry_object` frames referencing an object outside `scope.readableLedgerIds`.
 * 4. Filters `distillation` frames through `vis.canSeeDistillation` (enforcing L5 source closure).
 * 5. Enforces the `__org__` invariant (`realmId === "__org__"` only visible when `entityType === "org"`).
 */
export function filterVisibleChangeFrames<T extends FilterableChangeFrame>(params: {
  db: DbPort;
  frames: T[];
  vis: VisibilityHelpers;
  scope: AccessScope;
  ledgerRealmIds: string[];
  seabedRealmIds: string[];
  driveRealmIds?: string[];
  includeOrgLevel?: boolean;
  includeSecret?: boolean;
  limit?: number;
}): T[] {
  const {
    db,
    frames,
    vis,
    scope,
    ledgerRealmIds,
    seabedRealmIds,
    limit,
  } = params;
  if (frames.length === 0) return [];

  const includeOrgLevel = params.includeOrgLevel !== false;
  const includeSecret = Boolean(params.includeSecret);
  const ledgerSet = new Set(ledgerRealmIds);
  const seabedSet = new Set(seabedRealmIds);
  const driveSet = new Set(params.driveRealmIds ?? scope.readableDriveIds);
  const fullReadableLedgerSet = new Set(scope.readableLedgerIds);
  const visibleRealmSet = new Set<string>([
    ...scope.readableLedgerIds,
    ...scope.readableSeabedIds,
    ...scope.readableDriveIds,
  ]);

  // Batch preload referenced records, seabed entries, objects, distillations, and mounts (O(1) SQL queries)
  const checkEntryIds: string[] = [];
  const checkObjectIds: string[] = [];
  const checkDistIds: string[] = [];
  let hasMountFrame = false;
  for (const entry of frames) {
    if (entry.entityType === "record" || entry.entityType === "seabed") {
      checkEntryIds.push(entry.entityId);
    } else if (entry.entityType === "resource_tag") {
      const colonIdx = entry.entityId.indexOf(":");
      checkEntryIds.push(
        colonIdx === -1 ? entry.entityId : entry.entityId.slice(0, colonIdx),
      );
    } else if (entry.entityType === "entry_object") {
      const colonIdx = entry.entityId.indexOf(":");
      const eid =
        colonIdx === -1 ? entry.entityId : entry.entityId.slice(0, colonIdx);
      const oid = colonIdx === -1 ? "" : entry.entityId.slice(colonIdx + 1);
      if (eid) checkEntryIds.push(eid);
      if (oid) checkObjectIds.push(oid);
    } else if (entry.entityType === "object") {
      checkObjectIds.push(entry.entityId);
    } else if (entry.entityType === "distillation") {
      checkDistIds.push(entry.entityId);
    } else if (entry.entityType === "mount" && entry.op === "mount_realm") {
      hasMountFrame = true;
    }
  }

  const uniqueEntryIds = Array.from(new Set(checkEntryIds));
  const uniqueObjIds = Array.from(new Set(checkObjectIds));
  const uniqueDistIds = Array.from(new Set(checkDistIds));

  const recsMap = new Map(
    uniqueEntryIds.length > 0
      ? db.getRecordsByIds(uniqueEntryIds).map((r) => [r.id, r])
      : [],
  );
  const remainingSeaIds = uniqueEntryIds.filter((id) => !recsMap.has(id));
  const seasMap = new Map(
    remainingSeaIds.length > 0
      ? db.getSeabedEntriesByIds(remainingSeaIds).map((s) => [s.id, s])
      : [],
  );
  const objsMap = new Map(
    uniqueObjIds.length > 0
      ? db.getObjectsByIds(uniqueObjIds).map((o) => [o.id, o])
      : [],
  );
  const distsMap = new Map(
    uniqueDistIds.length > 0
      ? db.getDistillationsByIds(uniqueDistIds).map((d) => [d.id, d])
      : [],
  );
  const mountsById = new Map(
    hasMountFrame ? db.listMounts().map((m) => [m.id, m]) : [],
  );

  const out: T[] = [];
  for (const entry of frames) {
    if (entry.entityType === "token") {
      continue;
    }
    if (entry.realmId === "__org__") {
      if (!includeOrgLevel || entry.entityType !== "org") continue;
    } else if (entry.entityType === "seabed") {
      if (!seabedSet.has(entry.realmId)) continue;
      const sea = seasMap.get(entry.entityId);
      if (sea && ((!includeSecret && sea.sensitivity === "secret") || !vis.canSeeSeabed(sea))) {
        continue;
      }
    } else if (entry.entityType === "record") {
      if (!ledgerSet.has(entry.realmId)) continue;
      const rec = recsMap.get(entry.entityId);
      if (rec && ((!includeSecret && rec.sensitivity === "secret") || !vis.canSeeRecord(rec))) {
        continue;
      }
    } else if (entry.entityType === "distillation") {
      if (!ledgerSet.has(entry.realmId)) continue;
      const dist = distsMap.get(entry.entityId);
      if (dist && !vis.canSeeDistillation(dist)) {
        continue;
      }
    } else if (entry.entityType === "drive") {
      if (!driveSet.has(entry.realmId) || !vis.canSeeDriveRealm(entry.realmId)) {
        continue;
      }
    } else if (entry.entityType === "object") {
      if (!ledgerSet.has(entry.realmId)) continue;
      const obj = objsMap.get(entry.entityId);
      if (obj && (obj.orgId !== scope.orgId || !fullReadableLedgerSet.has(obj.realmId))) {
        continue;
      }
    } else if (
      entry.entityType === "entry_object" ||
      entry.entityType === "resource_tag"
    ) {
      const colonIdx = entry.entityId.indexOf(":");
      const entryId =
        colonIdx === -1 ? entry.entityId : entry.entityId.slice(0, colonIdx);
      const objId =
        entry.entityType === "entry_object" && colonIdx !== -1
          ? entry.entityId.slice(colonIdx + 1)
          : undefined;

      const rec = recsMap.get(entryId);
      const sea = rec ? undefined : seasMap.get(entryId);
      if (rec) {
        if (!ledgerSet.has(entry.realmId)) continue;
        if ((!includeSecret && rec.sensitivity === "secret") || !vis.canSeeRecord(rec)) {
          continue;
        }
      } else if (sea) {
        if (!seabedSet.has(entry.realmId)) continue;
        if ((!includeSecret && sea.sensitivity === "secret") || !vis.canSeeSeabed(sea)) {
          continue;
        }
      } else if (entryId.startsWith("sea_")) {
        if (!seabedSet.has(entry.realmId)) continue;
      } else {
        if (!ledgerSet.has(entry.realmId)) continue;
      }

      if (entry.entityType === "entry_object" && objId) {
        const obj = objsMap.get(objId);
        if (
          obj &&
          (obj.orgId !== scope.orgId || !fullReadableLedgerSet.has(obj.realmId))
        ) {
          continue;
        }
      }
    } else if (entry.entityType === "mount") {
      if (!ledgerSet.has(entry.realmId)) continue;
      let targetRealmId: string | null = null;
      if (entry.op === "mount_realm") {
        const mount = mountsById.get(entry.entityId);
        if (mount && mount.viewerRealmId === entry.realmId) {
          targetRealmId = mount.targetRealmId;
        }
      } else if (entry.op === "unmount_realm") {
        const prefix = `${entry.realmId}->`;
        if (
          entry.entityId.startsWith(prefix) &&
          entry.entityId.length > prefix.length
        ) {
          targetRealmId = entry.entityId.slice(prefix.length);
        }
      }
      if (!targetRealmId || !visibleRealmSet.has(targetRealmId)) {
        continue;
      }
    } else if (!ledgerSet.has(entry.realmId)) {
      continue;
    }

    out.push(entry);
    if (limit !== undefined && out.length >= limit) break;
  }

  return out;
}
