import { parseSearchQuery } from "../adapters/sqlite-db.js";
import {
  compileAliasMatcher,
  isAliasRowMentionEligible,
  matchesCompiledAlias,
  type CompiledAliasMatcher,
} from "../format/inactive-badges.js";
import { extractReadableText } from "../format/snippet.js";
import type { DbPort } from "../ports.js";
import {
  EVERYDAY_WRITABLE_RECORD_KINDS,
  isRuleAsset,
  type LedgerRecord,
  MindObject,
  RecallItem,
  RecordKind,
} from "../types.js";

/**
 * Everyday record kinds eligible for `unfiled` / `mentions` / triage.
 * Wall `rule` and `thing` are strictly excluded (`S2`): adding an object link to a wall
 * rule narrows it into an object-scoped rule, and `thing` anchors are themselves objects/things.
 */
export const UNFILED_RECORD_KINDS = EVERYDAY_WRITABLE_RECORD_KINDS;

export const UNFILED_RECORD_KINDS_SET = new Set<string>(UNFILED_RECORD_KINDS);

export const MENTIONS_WINDOW_DAYS = 90;
export const MENTIONS_CANDIDATE_CAP = 5000;
export const MENTIONS_IN_MEMORY_SCAN_THRESHOLD = 500;
export const MENTIONS_GENERIC_ALIAS_BREAKER = 200;
export const MENTIONS_BODY_SCAN_MAX_CHARS = 4000;
export const BRIEF_UNFILED_COUNT_CAP = 1000;

/**
 * Shared FTS5 expression builder for object aliases (reused by both `ObjectEngine.setObjectState`
 * and `findUnfiledMentionsForObject` — zero duplication, S13).
 */
export function buildAliasFtsExpr(aliasNorm: string): string | null {
  const parsed = parseSearchQuery(aliasNorm);
  const clauses: string[] = [];
  if (parsed.ftsAndExpression) {
    clauses.push(`(${parsed.ftsAndExpression})`);
  }
  if (aliasNorm.includes(" ") && /^[a-z0-9 ]+$/.test(aliasNorm)) {
    const underscored = aliasNorm.replace(/ /g, "_");
    clauses.push(`"${underscored.replace(/"/g, '""')}"`);
  }
  if (clauses.length === 0) return null;
  return clauses.length === 1 ? clauses[0]! : clauses.join(" OR ");
}

/**
 * Builds the exact bounded text scanned by mentions & write-echo matchers (`S14`).
 * Caps body at `MENTIONS_BODY_SCAN_MAX_CHARS` (4,000 chars) so 2 MB records never stall reads/writes.
 */
export function buildBoundedScanText(
  title: string,
  bodyOrPayload: string | Record<string, unknown>,
): { nfkc: string; nfkcLower: string } {
  const rawBody =
    typeof bodyOrPayload === "string"
      ? bodyOrPayload
      : extractReadableText(bodyOrPayload);
  const boundedBody =
    rawBody.length > MENTIONS_BODY_SCAN_MAX_CHARS
      ? rawBody.slice(0, MENTIONS_BODY_SCAN_MAX_CHARS)
      : rawBody;
  const nfkc = `${title}\n${boundedBody}`.normalize("NFKC");
  return { nfkc, nfkcLower: nfkc.toLowerCase() };
}

/**
 * Single shared Unicode-aware tag/object key normalizer used identically in TypeScript
 * and in SQLite's custom deterministic `unicode_lower(...)` function (`NFC` + lowercase).
 */
export function normalizeObjectTagKey(raw: string): string {
  return raw.trim().normalize("NFC").toLowerCase();
}

/**
 * Single authoritative relative-to-visibility `unfiled` predicate (`S1`, `S2`, v0.8.9 three-state).
 *
 * A record is **unfiled (relative to viewer)** iff:
 * 1. It is an active, non-redacted, non-secret, everyday record (`kind` not `rule` or `thing`, `thingId === null`).
 * 2. Three-state filter:
 *    - `declaredNoneOnly === true`: requires `aboutExplicitNone === true` (regardless of `sourceRef`).
 *    - default (`declaredNoneOnly !== true`): requires `aboutExplicitNone !== true`, and when
 *      `includeImported !== true` also requires `sourceRef == null`.
 * 3. It has ZERO links in `entry_objects` pointing to any **visible** object (`visibleObjectIdSet`).
 * 4. It has ZERO `resource_tags` matching `<o.kind>:<o.name>` (Unicode NFC case-insensitive) of any **visible** object (`visibleObjectKeySet`).
 *
 * Links to hidden sibling-realm objects do NOT mark a record as filed -> zero 1-bit oracle.
 */
export function isRecordUnfiledRelativeToVisibleObjects(params: {
  record: Pick<
    LedgerRecord,
    "status" | "redactedAt" | "sensitivity" | "kind" | "thingId"
  > & {
    aboutExplicitNone?: boolean;
    sourceRef?: string | null;
  };
  linkedObjectIds: string[];
  resourceTags: string[];
  visibleObjectIdSet: Set<string>;
  visibleObjectKeySet: Set<string>;
  includeImported?: boolean;
  declaredNoneOnly?: boolean;
}): boolean {
  const {
    record,
    linkedObjectIds,
    resourceTags,
    visibleObjectIdSet,
    visibleObjectKeySet,
    includeImported = false,
    declaredNoneOnly = false,
  } = params;
  if (
    record.status !== "active" ||
    record.redactedAt !== null ||
    record.sensitivity === "secret" ||
    isRuleAsset(record) ||
    record.kind === "thing" ||
    record.thingId !== null
  ) {
    return false;
  }
  const isExplicitNone = record.aboutExplicitNone === true;
  if (declaredNoneOnly) {
    if (!isExplicitNone) return false;
  } else {
    if (isExplicitNone) return false;
    if (!includeImported && record.sourceRef != null) return false;
  }
  for (const oid of linkedObjectIds) {
    if (visibleObjectIdSet.has(oid)) return false;
  }
  for (const tag of resourceTags) {
    if (visibleObjectKeySet.has(normalizeObjectTagKey(tag))) return false;
  }
  return true;
}

/**
 * Single shared predicate for whether a sanitized search hit counts as unfiled in
 * `SearchResult.scopeSummary` and CLI Markdown (`[unfiled]`).
 *
 * When hydrated by `SeaEngine.recallInternal()`, `item.unfiled` is precomputed from the
 * exact authoritative visibility-filtered predicate (`isRecordUnfiledRelativeToVisibleObjects`
 * for records, matching eligibility + visible links/tags for seabed, `false` for distillations).
 * When `item.unfiled` is absent (e.g. synthetic objects), falls back to local field checks.
 */
export function isUnfiledSearchHit(
  item: Pick<
    RecallItem,
    "sourceType" | "kind" | "objectRefs" | "aboutExplicitNone" | "unfiled"
  > &
    Partial<Pick<RecallItem, "status" | "sourceRefs">>,
): boolean {
  if (typeof item.unfiled === "boolean") {
    return item.unfiled;
  }
  if (item.objectRefs && item.objectRefs.length > 0) return false;
  if (item.sourceType === "distillation") return false;
  if (item.sourceType === "record") {
    if (item.status && item.status !== "active") return false;
    if (isRuleAsset(item) || item.kind === "thing") return false;
    if (item.aboutExplicitNone === true) return false;
    return true;
  }
  if (item.status === "retracted" || item.status === "archived") return false;
  if (item.sourceRefs && item.sourceRefs.length > 0) return false;
  return true;
}

/**
 * Computes the Unicode-normalized visible object key set (`<kind>:<name>`) and ID set
 * for the shared relative-to-visibility unfiled predicate.
 */
export function buildVisibleObjectLookup(visibleObjects: MindObject[]): {
  visibleObjectIdSet: Set<string>;
  visibleObjectKeySet: Set<string>;
} {
  const visibleObjectIdSet = new Set<string>();
  const visibleObjectKeySet = new Set<string>();
  for (const o of visibleObjects) {
    visibleObjectIdSet.add(o.id);
    visibleObjectKeySet.add(normalizeObjectTagKey(`${o.kind}:${o.name}`));
  }
  return { visibleObjectIdSet, visibleObjectKeySet };
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Exact boundary matcher for a literal `<kind>:<name>` token in text (case-insensitive).
 * Matches `service:api` in `"fix service:api now"` or `"(service:api)."`,
 * rejects `"myservice:api"`, `"service:api2"`, `"service:api-v2"`.
 */
export function buildLiteralKindNameRegex(kind: string, name: string): RegExp {
  const escaped = escapeRegexLiteral(`${kind}:${name}`.normalize("NFKC"));
  return new RegExp(
    `(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-]|:[A-Za-z0-9])`,
    "i",
  );
}

export interface UnfiledMentionsResult {
  matchedRecordIds: string[];
  skippedGenericAliases: string[];
  approximate: boolean;
}

/**
 * 5-step visibility-scoped unfiled-mentions finder (`S1`, `S2`, `S11`, `S12`, `S13`, `S14`).
 *
 * 1. Fetch candidate set `U`: visible, active, non-secret, non-rule/thing, relative-to-visibility
 *    unfiled, `created_at >= now - 90d`, ordered by `created_at DESC LIMIT 5001` (cap 5000).
 * 2. If `U` is empty: return immediately with **0 FTS queries**.
 * 3. Collect mention-eligible aliases for `object` (skipping short ineligible forms & aliases
 *    owned by >= 2 visible objects in `visibleRealmIds`).
 * 4. If `|U| <= 500`: scan `title + body.slice(0, 4000)` in memory directly (exact, zero bm25 truncation).
 *    If `|U| > 500`: narrow per-alias with `searchFtsUnified({ ..., allowedEntryIds: U })` via shared
 *    `buildAliasFtsExpr` (fallback to bounded chunked scan if expr is null), then verify exact boundary match.
 * 5. Per-alias >200 circuit breaker strictly inside `U`: skip generic alias & record in `skippedGenericAliases`.
 */
export function findUnfiledMentionsForObject(params: {
  db: DbPort;
  orgId: string;
  object: MindObject;
  visibleRealmIds: string[];
  kinds?: RecordKind[];
  now?: Date;
}): UnfiledMentionsResult {
  const { db, orgId, object, visibleRealmIds, kinds } = params;
  if (visibleRealmIds.length === 0) {
    return {
      matchedRecordIds: [],
      skippedGenericAliases: [],
      approximate: false,
    };
  }

  const nowMs = (params.now ?? new Date()).getTime();
  const createdSinceIso = new Date(
    nowMs - MENTIONS_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  // Step 1: Bounded recent relative-to-visibility unfiled candidate pool U
  const rawCandidateIds = db.listRecentUnfiledRecordIds({
    orgId,
    visibleRealmIds,
    createdSinceIso,
    kinds,
    limit: MENTIONS_CANDIDATE_CAP + 1,
  });
  const approximate = rawCandidateIds.length > MENTIONS_CANDIDATE_CAP;
  const uIds = approximate
    ? rawCandidateIds.slice(0, MENTIONS_CANDIDATE_CAP)
    : rawCandidateIds;

  // Step 2: Fast exit — 0 FTS queries when U is empty!
  if (uIds.length === 0) {
    return {
      matchedRecordIds: [],
      skippedGenericAliases: [],
      approximate: false,
    };
  }

  // Step 3: Collect mention-eligible aliases owned uniquely by this object within visible scope
  const rawAliases = db
    .listObjectAliases([object.id])
    .filter(isAliasRowMentionEligible);
  const uniqueNorms = Array.from(new Set(rawAliases.map((a) => a.aliasNorm)));
  const ownerCounts =
    uniqueNorms.length > 0
      ? db.countVisibleAliasOwners({
          orgId,
          realmIds: visibleRealmIds,
          aliasNorms: uniqueNorms,
        })
      : new Map<string, number>();

  const eligibleAliases = rawAliases.filter(
    (a) => (ownerCounts.get(a.aliasNorm) ?? 0) < 2,
  );

  // Also check literal `kind:name` if this object's `kind:name` is unique in visible scope
  const sameKindNameVisible = db.findObjectsByKindName(
    orgId,
    object.kind,
    object.name,
    visibleRealmIds,
  );
  const literalKindNameRe =
    sameKindNameVisible.length === 1
      ? buildLiteralKindNameRegex(object.kind, object.name)
      : null;

  if (eligibleAliases.length === 0 && !literalKindNameRe) {
    return {
      matchedRecordIds: [],
      skippedGenericAliases: [],
      approximate,
    };
  }

  const matchedIds = new Set<string>();
  const skippedGenericAliases: string[] = [];

  // Step 4a: Small candidate set (|U| <= 500) -> exact bounded in-memory scan (zero FTS, zero bm25 truncation)
  if (uIds.length <= MENTIONS_IN_MEMORY_SCAN_THRESHOLD) {
    const records = db.getRecordsByIds(uIds);
    const scanCache = records.map((r) => ({
      id: r.id,
      ...buildBoundedScanText(r.title, r.payload),
    }));

    for (const alias of eligibleAliases) {
      const matcher: CompiledAliasMatcher = compileAliasMatcher(
        alias.aliasNorm,
      );
      const hits: string[] = [];
      let exceeded = false;
      for (const item of scanCache) {
        if (matchesCompiledAlias(item.nfkc, item.nfkcLower, matcher)) {
          hits.push(item.id);
          if (hits.length > MENTIONS_GENERIC_ALIAS_BREAKER) {
            exceeded = true;
            break;
          }
        }
      }
      if (exceeded) {
        skippedGenericAliases.push(alias.alias);
      } else {
        for (const id of hits) matchedIds.add(id);
      }
    }

    if (literalKindNameRe) {
      const hits: string[] = [];
      let exceeded = false;
      for (const item of scanCache) {
        if (literalKindNameRe.test(item.nfkc)) {
          hits.push(item.id);
          if (hits.length > MENTIONS_GENERIC_ALIAS_BREAKER) {
            exceeded = true;
            break;
          }
        }
      }
      if (!exceeded) {
        for (const id of hits) matchedIds.add(id);
      }
    }

    // Preserve U's recency order
    return {
      matchedRecordIds: uIds.filter((id) => matchedIds.has(id)),
      skippedGenericAliases,
      approximate,
    };
  }

  // Step 4b: Large candidate set (500 < |U| <= 5000) -> FTS5 narrowed strictly via allowedEntryIds = U,
  // with chunked record hydration and immediate >200 breaker stop!
  const scanTextCache = new Map<string, { nfkc: string; nfkcLower: string }>();
  const getOrLoadScanBatch = (
    ids: string[],
  ): Array<{ id: string; nfkc: string; nfkcLower: string }> => {
    const missing = ids.filter((id) => !scanTextCache.has(id));
    if (missing.length > 0) {
      const recs = db.getRecordsByIds(missing);
      for (const r of recs) {
        scanTextCache.set(r.id, buildBoundedScanText(r.title, r.payload));
      }
    }
    const out: Array<{ id: string; nfkc: string; nfkcLower: string }> = [];
    for (const id of ids) {
      const cached = scanTextCache.get(id);
      if (cached) out.push({ id, ...cached });
    }
    return out;
  };

  const verifyIdsInChunks = (
    candidateIds: string[],
    predicate: (nfkc: string, nfkcLower: string) => boolean,
  ): { hits: string[]; exceeded: boolean } => {
    const hits: string[] = [];
    const CHUNK = 250;
    for (let i = 0; i < candidateIds.length; i += CHUNK) {
      const batch = getOrLoadScanBatch(candidateIds.slice(i, i + CHUNK));
      for (const item of batch) {
        if (predicate(item.nfkc, item.nfkcLower)) {
          hits.push(item.id);
          if (hits.length > MENTIONS_GENERIC_ALIAS_BREAKER) {
            return { hits: [], exceeded: true };
          }
        }
      }
    }
    return { hits, exceeded: false };
  };

  const ftsRecordKinds =
    kinds && kinds.length > 0 ? kinds : [...UNFILED_RECORD_KINDS];

  for (const alias of eligibleAliases) {
    const matcher = compileAliasMatcher(alias.aliasNorm);
    const expr = buildAliasFtsExpr(alias.aliasNorm);
    let candidateIds: string[];
    if (expr) {
      const ftsRes = db.searchFtsUnified({
        ftsExpression: expr,
        ledgerRealmIds: visibleRealmIds,
        seabedRealmIds: [],
        recordKinds: ftsRecordKinds,
        includeSuperseded: false,
        allowedEntryIds: uIds,
        perBucketLimit: MENTIONS_CANDIDATE_CAP,
      });
      candidateIds = ftsRes.rows.map((r) => r.itemId);
    } else {
      candidateIds = uIds;
    }

    const { hits, exceeded } = verifyIdsInChunks(candidateIds, (nfkc, lower) =>
      matchesCompiledAlias(nfkc, lower, matcher),
    );
    if (exceeded) {
      skippedGenericAliases.push(alias.alias);
    } else {
      for (const id of hits) matchedIds.add(id);
    }
  }

  if (literalKindNameRe) {
    const expr = buildAliasFtsExpr(`${object.kind} ${object.name}`.toLowerCase());
    let candidateIds: string[];
    if (expr) {
      const ftsRes = db.searchFtsUnified({
        ftsExpression: expr,
        ledgerRealmIds: visibleRealmIds,
        seabedRealmIds: [],
        recordKinds: ftsRecordKinds,
        includeSuperseded: false,
        allowedEntryIds: uIds,
        perBucketLimit: MENTIONS_CANDIDATE_CAP,
      });
      candidateIds = ftsRes.rows.map((r) => r.itemId);
    } else {
      candidateIds = uIds;
    }
    const { hits, exceeded } = verifyIdsInChunks(candidateIds, (nfkc) =>
      literalKindNameRe.test(nfkc),
    );
    if (!exceeded) {
      for (const id of hits) matchedIds.add(id);
    }
  }

  return {
    matchedRecordIds: uIds.filter((id) => matchedIds.has(id)),
    skippedGenericAliases,
    approximate,
  };
}
