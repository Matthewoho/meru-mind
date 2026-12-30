import { getAncestorIds, resolveAccess } from "../policy.js";
import type {
  DbPort,
  RecordVisibilityMeta,
  SeabedVisibilityMeta,
} from "../ports.js";
import {
  type DriveFileMeta,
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
import { RECORD_PAYLOAD_REF_KEYS } from "../format/snippet.js";
import {
  getOriginSessionHmacKey,
  sanitizePublicOriginSession,
} from "./session-provenance.js";

const DRIVE_SOURCE_PREFIX_RE = /^drive:\/\/([^/]+)\/(.+)$/;
const DRIVE_SOURCE_VERSION_SUFFIX_RE = /^(.+)@v([^/]*)$/;
const POSITIVE_CANONICAL_VERSION_RE = /^[1-9]\d*$/;
export { RECORD_PAYLOAD_REF_KEYS };
export const DISTILLATION_HARD_FACT_ID_LIST_KEYS = [
  "activeRuleIds",
  "activeDecisionIds",
  "activeThingIds",
  "recentFindingIds",
] as const;

export interface ParsedDriveSourceRef {
  realmId: string;
  relPath: string;
  /** Original unstripped relative path after `drive://<realmId>/` (preserves literal filenames containing `@v`, e.g. `runbook@variant.md`). */
  rawRelPath: string;
  version?: number;
  invalidVersion?: boolean;
}

export function normalizeRefValue(raw: string): string {
  return raw.trim().normalize("NFC");
}

/**
 * Single-source distillation reference collector (`sourceIds` ∪ `hardFacts` ID lists).
 * Used by both visibility preloading and transitive redaction cascade so read-time
 * closure and write-time retraction never diverge.
 */
export function collectDistillationSourceIds(
  dist: Pick<Distillation, "sourceIds" | "hardFacts">,
  out: string[] = [],
): string[] {
  if (Array.isArray(dist.sourceIds)) {
    for (const sid of dist.sourceIds) {
      if (typeof sid !== "string") continue;
      const norm = normalizeRefValue(sid);
      if (norm) out.push(norm);
    }
  }
  if (dist.hardFacts && typeof dist.hardFacts === "object") {
    for (const key of DISTILLATION_HARD_FACT_ID_LIST_KEYS) {
      const list = dist.hardFacts[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item !== "string") continue;
        const norm = normalizeRefValue(item);
        if (norm) out.push(norm);
      }
    }
  }
  return out;
}

/**
 * Strict fail-closed variant of `collectDistillationSourceIds` for `canSeeDistillation`:
 * rejects any malformed (non-array, non-string, or blank) source entry.
 */
export function extractStrictDistillationSourceIds(
  dist: Pick<Distillation, "sourceIds" | "hardFacts">,
): { valid: boolean; refs: string[] } {
  if (!Array.isArray(dist.sourceIds)) {
    return { valid: false, refs: [] };
  }
  const refs: string[] = [];
  for (const rawSid of dist.sourceIds) {
    if (typeof rawSid !== "string") {
      return { valid: false, refs: [] };
    }
    const norm = normalizeRefValue(rawSid);
    if (!norm) {
      return { valid: false, refs: [] };
    }
    refs.push(norm);
  }
  const hf =
    dist.hardFacts && typeof dist.hardFacts === "object"
      ? dist.hardFacts
      : null;
  if (hf) {
    for (const key of DISTILLATION_HARD_FACT_ID_LIST_KEYS) {
      if (!(key in hf) || hf[key] === undefined) continue;
      const list = hf[key];
      if (!Array.isArray(list)) {
        return { valid: false, refs: [] };
      }
      for (const item of list) {
        if (typeof item !== "string") {
          return { valid: false, refs: [] };
        }
        const norm = normalizeRefValue(item);
        if (!norm) {
          return { valid: false, refs: [] };
        }
        refs.push(norm);
      }
    }
  }
  return { valid: true, refs };
}

export function collectDistillationRefsForPreload(
  dists: Iterable<Distillation>,
  out: string[] = [],
): string[] {
  for (const d of dists) {
    collectDistillationSourceIds(d, out);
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
): ParsedDriveSourceRef | null {
  const m = DRIVE_SOURCE_PREFIX_RE.exec(normalizeRefValue(sourceRef));
  if (!m) return null;
  const realmId = m[1]!;
  const tail = m[2]!;
  const vm = DRIVE_SOURCE_VERSION_SUFFIX_RE.exec(tail);
  if (!vm) {
    return { realmId, relPath: tail, rawRelPath: tail };
  }
  const relPath = vm[1]!;
  const rawVer = vm[2]!;
  if (!relPath || relPath.endsWith("/")) {
    return { realmId, relPath, rawRelPath: tail, invalidVersion: true };
  }
  if (!POSITIVE_CANONICAL_VERSION_RE.test(rawVer)) {
    return { realmId, relPath, rawRelPath: tail, invalidVersion: true };
  }
  const version = Number(rawVer);
  if (!Number.isSafeInteger(version) || version < 1) {
    return { realmId, relPath, rawRelPath: tail, invalidVersion: true };
  }
  return { realmId, relPath, rawRelPath: tail, version };
}

/**
 * Resolves a parsed `drive://` reference against canonical SQLite `drive_files` and
 * `redacted_blocklist` truth:
 * 1. Exact literal path match (`rawRelPath`) wins first so legitimate filenames containing
 *    literal `@v` (e.g. `runbook@variant.md`) resolve cleanly without false version rejection.
 * 2. Otherwise, trailing `@v...` is strictly validated as a positive canonical integer
 *    `1 <= N <= meta.version`.
 * 3. Rejects any redacted Drive revision (or unpinned ref whose current revision was redacted)
 *    against `redacted_blocklist`.
 */
export function resolveDriveSourceRef(
  db: Pick<DbPort, "getDriveFileMeta"> &
    Partial<Pick<DbPort, "isSourceRefRedacted" | "getRealm">>,
  driveRef: ParsedDriveSourceRef,
  orgId?: string,
): {
  relPath: string;
  meta: DriveFileMeta;
  version?: number;
} | null {
  const resolvedOrgId = orgId ?? db.getRealm?.(driveRef.realmId)?.orgId;
  const isRefRedacted = (candidateRef: string): boolean =>
    Boolean(
      resolvedOrgId &&
        db.isSourceRefRedacted &&
        db.isSourceRefRedacted(resolvedOrgId, candidateRef),
    );

  // 1. Exact literal filename check first (e.g. `runbook@variant.md`)
  const literalMeta = db.getDriveFileMeta(driveRef.realmId, driveRef.rawRelPath);
  if (
    literalMeta &&
    Number.isSafeInteger(literalMeta.version) &&
    literalMeta.version >= 1
  ) {
    const baseUri = `drive://${driveRef.realmId}/${driveRef.rawRelPath}`;
    if (
      isRefRedacted(`${baseUri}@v${literalMeta.version}`) ||
      isRefRedacted(baseUri)
    ) {
      return null;
    }
    return { relPath: literalMeta.relPath, meta: literalMeta };
  }

  // 2. Otherwise require valid trailing `@v<N>` pin against an existing base file
  if (driveRef.invalidVersion) return null;
  if (driveRef.rawRelPath === driveRef.relPath) return null;

  const meta = db.getDriveFileMeta(driveRef.realmId, driveRef.relPath);
  if (!meta || !Number.isSafeInteger(meta.version) || meta.version < 1) {
    return null;
  }
  if (driveRef.version !== undefined) {
    if (
      !Number.isSafeInteger(driveRef.version) ||
      driveRef.version < 1 ||
      driveRef.version > meta.version
    ) {
      return null;
    }
    const baseUri = `drive://${driveRef.realmId}/${driveRef.relPath}`;
    if (
      isRefRedacted(`${baseUri}@v${driveRef.version}`) ||
      isRefRedacted(baseUri)
    ) {
      return null;
    }
    return { relPath: meta.relPath, meta, version: driveRef.version };
  }

  const baseUri = `drive://${driveRef.realmId}/${driveRef.relPath}`;
  if (
    isRefRedacted(`${baseUri}@v${meta.version}`) ||
    isRefRedacted(baseUri)
  ) {
    return null;
  }
  return { relPath: meta.relPath, meta };
}

/**
 * Verifies that a parsed `drive://` source reference points to an existing, non-redacted Drive
 * file (or exact `@v<N>` revision) against canonical SQLite `drive_files` + `redacted_blocklist`.
 */
export function isDriveSourceRefExisting(
  db: Pick<DbPort, "getDriveFileMeta"> &
    Partial<Pick<DbPort, "isSourceRefRedacted" | "getRealm">>,
  driveRef: ParsedDriveSourceRef,
  orgId?: string,
): boolean {
  return resolveDriveSourceRef(db, driveRef, orgId) !== null;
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
  const fullReadableLedgerSet = new Set(scope.readableLedgerIds);
  const fullReadableSeabedSet = new Set(scope.readableSeabedIds);
  const driveSet = new Set(scope.readableDriveIds);
  const ancestorSet = new Set(scope.ancestorIds);
  const descendantSet = new Set(scope.descendantIds);
  const realmsById = new Map(realms.map((r) => [r.id, r]));
  const orgRealmsById = new Map(
    realms.filter((r) => r.orgId === scope.orgId).map((r) => [r.id, r]),
  );
  const realmIdSet = new Set(realms.map((r) => r.id));
  const viewerOrgId =
    realmsById.get(viewerRealmId)?.orgId ??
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
  const distSourceClosureCache = new Map<string, boolean>();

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

  const canSeeSourceRecord = (
    rec: Pick<LedgerRecord, "realmId" | "sensitivity" | "kind">,
  ): boolean => {
    if (refExcludedSet.has(rec.sensitivity)) return false;
    if (!fullReadableLedgerSet.has(rec.realmId)) return false;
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

  const canSeeSourceSeabed = (
    sea: Pick<SeabedEntry, "realmId" | "sensitivity">,
  ): boolean => {
    if (refExcludedSet.has(sea.sensitivity)) return false;
    if (!fullReadableSeabedSet.has(sea.realmId)) return false;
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
   * Unified fail-closed source visibility check across ALL distillation layers
   * (`card_object`, `card_realm`, period/slice summaries, nested distillations).
   * Supports records, seabed entries, visible existing `drive://` files, and
   * recursive nested distillations; NEVER falls back to `true` on missing/unknown IDs.
   */
  const isStrictCardSourceVisible = (
    rawSid: string,
    visiting: Set<string>,
  ): boolean => {
    const sid = normalizeRefValue(rawSid);
    if (!sid) return false;
    const driveRef = parseDriveSourceRef(sid);
    if (driveRef) {
      if (!canSeeDriveRealm(driveRef.realmId)) {
        return false;
      }
      const driveRealm = realmsById.get(driveRef.realmId);
      if (!driveRealm || driveRealm.orgId !== scope.orgId) {
        return false;
      }
      return isDriveSourceRefExisting(db, driveRef, scope.orgId);
    }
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
      return canSeeSourceRecord(rec);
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
      return canSeeSourceSeabed(sea);
    }
    const nestedDist = getCachedDistillation(sid);
    if (nestedDist) {
      return canSeeDistillationInternal(nestedDist, {
        requireInFilteredLedger: false,
        visiting,
      });
    }
    return false;
  };

  const canSeeDistillationInternal = (
    dist: Distillation,
    opts: { requireInFilteredLedger: boolean; visiting: Set<string> },
  ): boolean => {
    if ((dist.status as string) === "retracted") return false;
    const distRealm = realmsById.get(dist.realmId);
    if (!distRealm || distRealm.orgId !== scope.orgId) return false;

    const allowedRealmSet = opts.requireInFilteredLedger
      ? ledgerSet
      : fullReadableLedgerSet;
    if (!allowedRealmSet.has(dist.realmId)) return false;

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
      const targetObj = db.getObject(dist.periodKey);
      if (
        !targetObj ||
        targetObj.orgId !== scope.orgId ||
        !allowedRealmSet.has(targetObj.realmId)
      ) {
        return false;
      }
      const hfObjId =
        dist.hardFacts && typeof dist.hardFacts === "object"
          ? dist.hardFacts.objectId
          : undefined;
      if (typeof hfObjId === "string" && hfObjId !== dist.periodKey) {
        const hfObj = db.getObject(hfObjId);
        if (
          !hfObj ||
          hfObj.orgId !== scope.orgId ||
          !fullReadableLedgerSet.has(hfObj.realmId)
        ) {
          return false;
        }
      }
    }

    if (distSourceClosureCache.has(dist.id)) {
      return distSourceClosureCache.get(dist.id)!;
    }
    if (opts.visiting.has(dist.id)) {
      return false;
    }

    opts.visiting.add(dist.id);
    try {
      const extracted = extractStrictDistillationSourceIds(dist);
      if (!extracted.valid) {
        distSourceClosureCache.set(dist.id, false);
        return false;
      }
      const allRefs = extracted.refs;
      const hf =
        dist.hardFacts && typeof dist.hardFacts === "object"
          ? dist.hardFacts
          : null;

      if (allRefs.length === 0) {
        if (
          hf &&
          ((typeof hf.activeRecordCount === "number" &&
            hf.activeRecordCount > 0) ||
            (typeof hf.seabedEntryCount === "number" &&
              hf.seabedEntryCount > 0))
        ) {
          distSourceClosureCache.set(dist.id, false);
          return false;
        }
        if (hf && "basisRealmIds" in hf && hf.basisRealmIds !== undefined) {
          if (
            !Array.isArray(hf.basisRealmIds) ||
            !hf.basisRealmIds.every(
              (rid) => typeof rid === "string" && fullReadableLedgerSet.has(rid),
            )
          ) {
            distSourceClosureCache.set(dist.id, false);
            return false;
          }
        }
        // Mounted / hidden-ancestor readers cannot verify empty-source prose settled under
        // a realm whose ancestors or sibling subtree are outside this reader's visibility.
        const distAncestors = getAncestorIds(orgRealmsById, dist.realmId);
        const hasHiddenAncestor =
          distAncestors.some((aid) => !fullReadableLedgerSet.has(aid)) ||
          (distRealm.parentId !== null &&
            !fullReadableLedgerSet.has(distRealm.parentId));
        const isMountedOnlyRealm =
          scope.policy === "tree" &&
          dist.realmId !== viewerRealmId &&
          !ancestorSet.has(dist.realmId) &&
          !descendantSet.has(dist.realmId);
        if (hasHiddenAncestor || isMountedOnlyRealm) {
          distSourceClosureCache.set(dist.id, false);
          return false;
        }
        if (dist.layer !== "card_object") {
          if (
            !fullReadableSeabedSet.has(dist.realmId) ||
            !canSeeDriveRealm(dist.realmId)
          ) {
            distSourceClosureCache.set(dist.id, false);
            return false;
          }
          if (explicitExcludedSet && explicitExcludedSet.size > 0) {
            if (
              !hf ||
              hf.activeRecordCount !== 0 ||
              hf.seabedEntryCount !== 0
            ) {
              distSourceClosureCache.set(dist.id, false);
              return false;
            }
          }
        }
        distSourceClosureCache.set(dist.id, true);
        return true;
      }

      const uniqueRefs = Array.from(new Set(allRefs));
      preloadRefVisibilityMeta(uniqueRefs);
      for (const sid of uniqueRefs) {
        if (!isStrictCardSourceVisible(sid, opts.visiting)) {
          distSourceClosureCache.set(dist.id, false);
          return false;
        }
      }

      // Defense-in-depth for sensitivity-restricted exports (e.g. exportSlice / Pulse excluding
      // `confidential`): non-card_object distillations carry realm-wide aggregate metadata
      // (`participants`, `activeRecordCount`, `seabedEntryCount`, `countsByKind`). Only allow
      // legacy cards without `hardFactsExcludedSensitivities` covering every non-secret excluded
      // sensitivity when they carry zero aggregate counts/participants.
      if (
        dist.layer !== "card_object" &&
        explicitExcludedSet &&
        explicitExcludedSet.size > 0 &&
        hf
      ) {
        const nonSecretExcluded = Array.from(explicitExcludedSet).filter(
          (s) => s !== "secret",
        );
        if (nonSecretExcluded.length > 0) {
          const excludedList = Array.isArray(hf.hardFactsExcludedSensitivities)
            ? new Set(
                hf.hardFactsExcludedSensitivities.filter(
                  (s): s is string => typeof s === "string",
                ),
              )
            : null;
          const covered =
            excludedList !== null &&
            nonSecretExcluded.every((s) => excludedList.has(s));
          if (!covered) {
            const hasAggregateMeta =
              (typeof hf.activeRecordCount === "number" &&
                hf.activeRecordCount > 0) ||
              (typeof hf.seabedEntryCount === "number" &&
                hf.seabedEntryCount > 0) ||
              (Array.isArray(hf.participants) && hf.participants.length > 0) ||
              (hf.countsByKind !== null &&
                typeof hf.countsByKind === "object" &&
                Object.values(hf.countsByKind as Record<string, unknown>).some(
                  (v) => typeof v === "number" && v > 0,
                ));
            if (hasAggregateMeta) {
              distSourceClosureCache.set(dist.id, false);
              return false;
            }
          }
        }
      }

      distSourceClosureCache.set(dist.id, true);
      return true;
    } finally {
      opts.visiting.delete(dist.id);
    }
  };

  const canSeeDistillation = (dist: Distillation): boolean => {
    return canSeeDistillationInternal(dist, {
      requireInFilteredLedger: true,
      visiting: new Set<string>(),
    });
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
    delete cleanHardFacts.activeFindingCountByRealm;
    delete cleanHardFacts.activeFindingDigestByRealm;
    delete cleanHardFacts.hardFactsExcludedSensitivities;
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
