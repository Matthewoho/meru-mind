import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import * as sqliteVec from "sqlite-vec";
import {
  appendAttachmentText,
  isIndexableAttachmentCandidate,
} from "../engine/attachments.js";
import { normalizeAlias } from "../format/inactive-badges.js";
import {
  parseStrictSqlCompatibleIsoMs,
  RECENT_PROPOSAL_WINDOW_DAYS,
} from "../engine/proposals.js";
import { isStandardObjectIdRef } from "../engine/refs.js";
import {
  collectDistillationSourceIds,
  normalizeRefValue,
} from "../engine/visibility.js";
import {
  buildRecordFtsBody,
  isInternalMeruRef,
  RECORD_PAYLOAD_REF_KEYS,
} from "../format/snippet.js";
import {
  buildDateLiteralFtsExpr,
  buildFtsMatchExpression,
  CJK_COVERAGE_THRESHOLD,
  normalizeForFts,
  parseSearchQuery,
  placeholders,
  type DateConcept,
  type ParsedSearchQuery,
  type SearchConcept,
} from "../query/fts-query.js";
import type {
  ActorActivityCandidateRow,
  ArchiveSeabedEntriesDbParams,
  ChangeLogAboutFilter,
  DateWindowMatch,
  DateWindowQueryParams,
  DateWindowQueryResult,
  DateWindowSpec,
  DbPort,
  FtsMatch,
  FtsRecentMatch,
  FtsRecentSearchParams,
  FtsRecentSearchResult,
  PendingVectorItem,
  RealmRecordCountRow,
  RecordVisibilityMeta,
  SeabedVisibilityMeta,
  UnifiedEntryRef,
  UnifiedFtsSearchParams,
  UnifiedFtsSearchResult,
  VectorMatch,
  VisibleTermStatsParams,
  VisibleTermStatsResult,
  VisibleVectorStats,
} from "../ports.js";
import { sanitizeDisplayName } from "../server/tokens.js";
import {
  acquireServeWriterLock,
  acquireStoreWriterLease,
  assertNoLiveServeLock,
  type ServeWriterLockHandle,
  type StoreWriterLeaseHandle,
} from "../server/writer-lock.js";
import {
  validateWorkBindingConfig,
  type WorkBindingRecord,
} from "../work/provider.js";
import {
  EVERYDAY_WRITABLE_RECORD_KINDS,
  EVERYDAY_WRITABLE_RECORD_KINDS_SET,
  isRuleAsset,
  MindError,
  REVERSE_REF_ACTIVE_RECORD_STATUSES,
  REVERSE_REF_HISTORY_RECORD_STATUSES,
  RULE_SUBTYPE_METHODOLOGY,
  type ActorRecord,
  type ActorRole,
  type ArchiveSeabedEntriesResult,
  type AttachmentChannel,
  type AuthTokenRecord,
  type ChangeAssetClass,
  type ChangeCommittedEvent,
  type ChangeLogEntry,
  type ConsumerCursor,
  type DeliveryRecord,
  type DeliveryState,
  type DisabledActorRecord,
  type Distillation,
  type DistillationLayer,
  type DriveFileMeta,
  type EntryAttachmentRecord,
  type EntryObjectLink,
  type IdempotencyRecord,
  type InviteRecord,
  type LedgerRecord,
  type MigrateV18OfflineOptions,
  type MigrateV18OfflineResult,
  type MindObject,
  type ObjectAlias,
  type ObjectState,
  type OidcIdentityRecord,
  type Organization,
  type OrgPolicy,
  type PendingUploadRecord,
  type PumpChangeFrame,
  type Realm,
  type RealmMount,
  type RecordKind,
  type RecordRestoreVerificationInput,
  type RecordRestoreVerificationResult,
  type RedactedBlocklistEntry,
  type ResourceTag,
  type ResourceTagSummary,
  type RestoreVerificationRecord,
  type SchemaMigrationRecord,
  type SeabedEntry,
  type SeabedKind,
  type Sensitivity,
  type WalCheckpointResult,
} from "../types.js";

export {
  buildDateLiteralFtsExpr,
  buildFtsMatchExpression,
  CJK_COVERAGE_THRESHOLD,
  normalizeForFts,
  parseSearchQuery,
  placeholders,
  type DateConcept,
  type MigrateV18OfflineOptions,
  type MigrateV18OfflineResult,
  type ParsedSearchQuery,
  type SearchConcept,
};

export interface SqliteDbOptions {
  dbPath: string;
  vectorDimensions?: number;
  enableVector?: boolean;
  /** Open SQLite strictly read-only (no migrations, writer lease, or FTS/meta writes). */
  readonly?: boolean;
  /** Optional test hook overriding native `sqlite-vec` extension loading. */
  sqliteVecLoader?: (rawDb: DatabaseSync) => void;
  /** Internal flag set when caller already holds an exclusive lock or shared writer lease. */
  skipWriterLease?: boolean;
}

export const CURRENT_SCHEMA_VERSION = 19;
export const CURRENT_FTS_BODY_VERSION = "2";
export const META_KEY_FTS_BODY_VERSION = "fts_body_version";

const DEFAULT_VECTOR_DIM = 1536;
const DEFAULT_BUSY_TIMEOUT_MS = 30000;
/**
 * Guarded strict ISO-8601 `unixepoch(..., 'subsec')` expression matching `parseStrictSqlCompatibleIsoMs`:
 * rejects bare Julian-day numbers (`'2099'`), calendar rollovers (`'2026-02-31'`), non-T/space
 * separators, and hour `'24'` so SQLite and JS never diverge on proposal recency windowing.
 */
export function strictIsoUnixEpochSql(col: string): string {
  const t = `trim(${col}, ' ' || char(9, 10, 11, 12, 13))`;
  return `CASE WHEN ${t} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' AND date(substr(${t}, 1, 10)) = substr(${t}, 1, 10) AND (length(${t}) = 10 OR (substr(${t}, 11, 1) IN ('T', ' ') AND substr(${t}, 12, 2) GLOB '[0-2][0-9]' AND substr(${t}, 12, 2) < '24')) THEN unixepoch(${t}, 'subsec') ELSE NULL END`;
}

export function registerMeruIsoMsFunction(rawDb: DatabaseSync): void {
  // Register deterministic strict ISO-8601 -> integer epoch ms parser matching TS
  // `parseStrictSqlCompatibleIsoMs` (query-time only; never used in schema DDL/indexes/triggers/views).
  rawDb.function(
    "meru_iso_ms",
    { deterministic: true },
    (v: SQLInputValue) =>
      typeof v === "string" ? parseStrictSqlCompatibleIsoMs(v) : null,
  );
}

function parseSqlBoundEpochMs(name: "since" | "until", raw: string): number {
  const ms = parseStrictSqlCompatibleIsoMs(raw);
  if (ms === null) {
    throw new MindError(
      "INVALID_INPUT",
      `${name} must be a valid ISO-8601 date or timestamp (e.g. 2026-12-17 or 2026-12-17T00:00:00Z), got "${raw}"`,
    );
  }
  return ms;
}

function appendOccurredAtRangeFilter(
  where: string[],
  params: SQLInputValue[],
  col: string,
  since?: string,
  until?: string,
): void {
  if (since === undefined && until === undefined) return;
  const msExpr = `meru_iso_ms(${col})`;
  if (since !== undefined) {
    const sinceMs = parseSqlBoundEpochMs("since", since);
    where.push(`${col} IS NOT NULL AND ${msExpr} >= ?`);
    params.push(sinceMs);
  }
  if (until !== undefined) {
    const untilMs = parseSqlBoundEpochMs("until", until);
    where.push(`${col} IS NOT NULL AND ${msExpr} <= ?`);
    params.push(untilMs);
  }
}
const OCCURRED_TS_SQL = "meru_iso_ms(p.occurred_at)";
const CREATED_TS_SQL = "meru_iso_ms(p.created_at)";
/** Monotonic proposal window timestamp (integer epoch ms) matching `resolveProposalTimestampMs`: min(occurred_at, created_at). */
const PROPOSAL_TS_SQL = `MIN(COALESCE(${OCCURRED_TS_SQL}, ${CREATED_TS_SQL}), ${CREATED_TS_SQL})`;
/**
 * Unified legacy-settlement SQL predicate matching `isLegacyHumanSettlingVerdictForProposal`:
 * ONLY an active, non-redacted, non-secret same-realm HUMAN verdict with `payload.proposalId = p.id`
 * settles a legacy proposal without `superseded_by_id`. Agent verdicts and `refs`-only citations
 * NEVER settle a proposal.
 */
const LEGACY_HUMAN_VERDICT_WHERE_CLAUSE = `v.kind = 'verdict'
        AND v.author_kind = 'human'
        AND v.status = 'active'
        AND v.redacted_at IS NULL
        AND v.sensitivity != 'secret'`;
const LEGACY_HUMAN_VERDICT_SETTLED_EXISTS_SQL = `EXISTS (
      SELECT 1 FROM records v
      WHERE v.realm_id = p.realm_id
        AND ${LEGACY_HUMAN_VERDICT_WHERE_CLAUSE}
        AND json_extract(v.payload_json, '$.proposalId') = p.id
    )`;

function appendSensitivityExclusion(
  where: string[],
  params: SQLInputValue[],
  column: string,
  excludeSensitivities: Sensitivity[],
): void {
  const unique = Array.from(new Set(excludeSensitivities));
  for (const s of unique) {
    if (s === "secret") {
      where.push(`${column} != 'secret'`);
    } else if (s === "confidential") {
      where.push(`${column} != 'confidential'`);
    } else if (s === "internal") {
      where.push(`${column} != 'internal'`);
    } else if (s === "public") {
      where.push(`${column} != 'public'`);
    } else {
      where.push(`${column} != ?`);
      params.push(s);
    }
  }
}

function normalizeL2(embedding: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < embedding.length; i += 1) {
    const v = embedding[i]!;
    sumSq += v * v;
  }
  if (sumSq === 0) return embedding;
  const invNorm = 1 / Math.sqrt(sumSq);
  const out = new Float32Array(embedding.length);
  for (let i = 0; i < embedding.length; i += 1) {
    out[i] = embedding[i]! * invNorm;
  }
  return out;
}

function toVecBlob(embedding: Float32Array): Uint8Array {
  const unit = normalizeL2(embedding);
  return new Uint8Array(unit.buffer, unit.byteOffset, unit.byteLength);
}

function l2DistanceFloat32Blob(
  queryUnit: Float32Array,
  blob: Uint8Array,
): number | null {
  const dims = queryUnit.length;
  if (!blob || blob.byteLength !== dims * 4) return null;
  const vec =
    blob.byteOffset % 4 === 0
      ? new Float32Array(blob.buffer, blob.byteOffset, dims)
      : new Float32Array(
          blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
        );
  let sumSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const d = queryUnit[i]! - vec[i]!;
    sumSq += d * d;
  }
  if (!Number.isFinite(sumSq) || sumSq < 0) return null;
  return Math.sqrt(sumSq);
}

function fsyncFileStrict(filePath: string): void {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new MindError(
        "CONFLICT",
        `Expected regular file for fsync at ${filePath}`,
      );
    }
    fs.fsyncSync(fd);
  } catch (err) {
    if (err instanceof MindError) throw err;
    throw new MindError(
      "CONFLICT",
      `Failed to fsync file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

const VECTOR_HISTORICAL_RECORD_STATUSES = [
  "active",
  "superseded",
  "retired",
] as const;
const VECTOR_HISTORICAL_DISTILLATION_STATUSES = [
  "active",
  "superseded",
] as const;

/**
 * Single authoritative SQL eligibility predicate on `fts_docs` shared across:
 * - `enqueueMissingVectorsForModel` (`includeHistorical = true`)
 * - `getVectorCoverageStats` (`includeHistorical !== false`)
 * - `searchVectors` (`includeSuperseded`)
 *
 * Active eligibility:
 *   - records: `status = 'active'`
 *   - seabed: `status = 'evidence'` (non-archived)
 *   - distillations: `status = 'active'`
 * Historical eligibility:
 *   - records: `status IN ('active', 'superseded', 'retired')`
 *   - seabed: `status IN ('evidence', 'archived')`
 *   - distillations: `status IN ('active', 'superseded')`
 * (All rows in `fts_docs` are non-secret, non-redacted, non-retracted, non-card_object.)
 */
function buildVectorFtsEligibilitySql(
  alias: string,
  includeHistorical: boolean,
): string {
  if (!includeHistorical) {
    return `((${alias}.source_type = 'record' AND ${alias}.status = 'active') OR (${alias}.source_type = 'seabed' AND ${alias}.status = 'evidence') OR (${alias}.source_type = 'distillation' AND ${alias}.status = 'active'))`;
  }
  return `((${alias}.source_type = 'record' AND ${alias}.status IN (${VECTOR_HISTORICAL_RECORD_STATUSES.map((s) => `'${s}'`).join(", ")})) OR (${alias}.source_type = 'seabed' AND ${alias}.status IN ('evidence', 'archived')) OR (${alias}.source_type = 'distillation' AND ${alias}.status IN (${VECTOR_HISTORICAL_DISTILLATION_STATUSES.map((s) => `'${s}'`).join(", ")})))`;
}

function fsyncDirWithErrno(dirPath: string, noFollow = false): void {
  const openFlags =
    fs.constants.O_RDONLY | (noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isDirectory()) {
      throw new MindError(
        "CONFLICT",
        `Expected directory for fsync at ${dirPath}`,
      );
    }
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function fsyncDirStrict(dirPath: string, noFollow = false): void {
  try {
    fsyncDirWithErrno(dirPath, noFollow);
  } catch (err) {
    if (err instanceof MindError) throw err;
    throw new MindError(
      "CONFLICT",
      `Failed to fsync directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function isAncestorPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM";
}

function buildAncestorPathList(realTarget: string): string[] {
  const ancestors: string[] = [];
  let cur = realTarget;
  while (true) {
    ancestors.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return ancestors;
}

function findPhysicalAncestorIndex(
  physicalAncestors: readonly string[],
  candidateDir: string,
): number {
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(path.resolve(candidateDir));
  } catch {
    return -1;
  }
  return physicalAncestors.indexOf(realCandidate);
}

function fsyncSameDeviceAncestorChain(params: {
  targetDir: string;
  newlyCreatedSet?: ReadonlySet<string>;
  nearestExistingAncestor?: string;
  durableRoot?: string;
}): string[] {
  const resolved = path.resolve(params.targetDir);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(resolved);
  } catch (err) {
    throw new MindError(
      "CONFLICT",
      `Failed to resolve physical directory path for durable sync at ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let targetStat: fs.Stats;
  try {
    targetStat = fs.statSync(realTarget);
  } catch (err) {
    throw new MindError(
      "CONFLICT",
      `Failed to stat directory for durable sync at ${realTarget}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!targetStat.isDirectory()) {
    throw new MindError(
      "CONFLICT",
      `Expected directory for durable sync at ${realTarget}`,
    );
  }
  const targetDev = targetStat.dev;
  const allAncestors = buildAncestorPathList(realTarget);
  const newlyCreatedSet = new Set<string>();
  if (params.newlyCreatedSet) {
    for (const d of params.newlyCreatedSet) {
      try {
        newlyCreatedSet.add(fs.realpathSync(path.resolve(d)));
      } catch {
        newlyCreatedSet.add(path.resolve(d));
      }
    }
  }

  // Required (always-fatal) prefix on the physical ancestor chain:
  // - realTarget (index 0)
  // - immediate physical parent (index 1, when distinct)
  // - every newly created directory through realNearestExisting
  // - every directory at or below realDurableRoot (when durableRoot is a physical ancestor)
  let requiredEndIdx = Math.min(1, allAncestors.length - 1);
  if (params.nearestExistingAncestor !== undefined) {
    const nearestIdx = findPhysicalAncestorIndex(
      allAncestors,
      params.nearestExistingAncestor,
    );
    if (nearestIdx > requiredEndIdx) {
      requiredEndIdx = nearestIdx;
    }
  }
  const hasDurableRoot = params.durableRoot !== undefined;
  let durableRootIdx = -1;
  if (params.durableRoot !== undefined) {
    durableRootIdx = findPhysicalAncestorIndex(
      allAncestors,
      params.durableRoot,
    );
    if (durableRootIdx > requiredEndIdx) {
      requiredEndIdx = durableRootIdx;
    }
  }

  // Build the same-device physical chain, checking `st.dev !== targetDev` at EVERY step i >= 1
  // (never skipping device boundary checks even for required ancestors!). Retain fs.Stats so
  // caller-owned same-device ancestors keep fatal permission-error enforcement when no explicit
  // durableRoot bounds the walk.
  const sameDeviceChain: Array<{ dir: string; stat: fs.Stats }> = [
    { dir: realTarget, stat: targetStat },
  ];
  for (let i = 1; i < allAncestors.length; i += 1) {
    const candidate = allAncestors[i]!;
    const isRequired = i <= requiredEndIdx;
    let st: fs.Stats;
    try {
      st = fs.statSync(candidate);
    } catch (err) {
      if (!isRequired && isAncestorPermissionError(err)) {
        break;
      }
      throw new MindError(
        "CONFLICT",
        `Failed to stat ancestor directory ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (st.dev !== targetDev) {
      break;
    }
    sameDeviceChain.push({ dir: candidate, stat: st });
  }

  const effectiveStrictEndIdx = Math.min(
    requiredEndIdx,
    sameDeviceChain.length - 1,
  );
  const currentUid =
    typeof process.getuid === "function" ? process.getuid() : null;
  const syncedChain: string[] = [];

  for (let i = 0; i < sameDeviceChain.length; i += 1) {
    const entry = sameDeviceChain[i]!;
    const dir = entry.dir;
    const isStrict = i <= effectiveStrictEndIdx;
    try {
      fsyncDirWithErrno(dir, newlyCreatedSet.has(dir));
      syncedChain.push(dir);
    } catch (err) {
      const canStopOnPermDenied =
        !isStrict &&
        isAncestorPermissionError(err) &&
        ((hasDurableRoot && durableRootIdx !== -1 && i > durableRootIdx) ||
          currentUid === null ||
          entry.stat.uid !== currentUid);
      if (canStopOnPermDenied) {
        break;
      }
      if (err instanceof MindError) throw err;
      throw new MindError(
        "CONFLICT",
        `Failed to fsync directory ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return syncedChain;
}

/**
 * Walks upward BEFORE `mkdirSync` to locate the nearest pre-existing ancestor,
 * resolves the physical path via `realpathSync`, creates any missing directory segments,
 * and on EVERY attempt (including retries when `targetDir` already exists) walks ALL
 * physical ancestors upward on the same filesystem device (`st.dev === targetDev` at every
 * step) through `durableRoot` / filesystem mount boundary, fsyncing every directory bottom-up.
 * Any stat/open/fsync error on `targetDir`, newly created dirs, immediate physical parent, or
 * any dir at/below `durableRoot` is fatal; upward traversal stops only on `EACCES`/`EPERM`
 * strictly above the required prefix (never ignoring `EIO`/`EROFS`).
 */
export function ensureDirDurable(
  targetDir: string,
  mode?: number,
  durableRoot?: string,
): string[] {
  const resolved = path.resolve(targetDir);
  const missingChain: string[] = [];
  let cur = resolved;
  let nearestExistingAncestor = "";
  while (true) {
    const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (lst) {
      const st = lst.isSymbolicLink()
        ? fs.statSync(cur, { throwIfNoEntry: false })
        : lst;
      if (!st || !st.isDirectory()) {
        throw new MindError("CONFLICT", `Expected directory at ${cur}`);
      }
      nearestExistingAncestor = cur;
      break;
    }
    missingChain.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) {
      throw new MindError(
        "CONFLICT",
        `Filesystem root does not exist while creating directory: ${resolved}`,
      );
    }
    cur = parent;
  }

  const realNearestExisting = fs.realpathSync(nearestExistingAncestor);
  if (missingChain.length > 0) {
    fs.mkdirSync(
      resolved,
      mode !== undefined ? { recursive: true, mode } : { recursive: true },
    );
    if (mode !== undefined && (mode & 0o077) === 0) {
      for (const dir of missingChain) {
        fs.chmodSync(dir, mode);
      }
    }
  }

  const realTarget = fs.realpathSync(resolved);
  const realCreatedSet = new Set(
    missingChain.map((d) => fs.realpathSync(d)),
  );
  const realDurableRoot =
    durableRoot !== undefined && fs.existsSync(path.resolve(durableRoot))
      ? fs.realpathSync(path.resolve(durableRoot))
      : durableRoot;

  return fsyncSameDeviceAncestorChain({
    targetDir: realTarget,
    newlyCreatedSet: realCreatedSet,
    nearestExistingAncestor:
      missingChain.length > 0 ? realNearestExisting : undefined,
    durableRoot: realDurableRoot,
  });
}

/**
 * Re-fsyncs `parentDir` and its full same-device ancestor chain bottom-up after an
 * atomic rename/link publication so every directory entry along the chain is durable.
 */
export function fsyncParentChainAfterPublish(
  parentDir: string,
  durableRoot?: string,
): string[] {
  return fsyncSameDeviceAncestorChain({
    targetDir: parentDir,
    durableRoot,
  });
}

function safeRunRawStatement(
  stmt: ReturnType<DatabaseSync["prepare"]>,
  ...args: SQLInputValue[]
): { changes: number | bigint; lastInsertRowid: number | bigint } {
  const canToggleBigInts = typeof stmt.setReadBigInts === "function";
  if (canToggleBigInts) stmt.setReadBigInts(true);
  try {
    const res = stmt.run(...args);
    const rawChanges = res.changes;
    const rawRowid = res.lastInsertRowid;
    const changes =
      typeof rawChanges === "bigint" &&
      rawChanges >= -9007199254740991n &&
      rawChanges <= 9007199254740991n
        ? Number(rawChanges)
        : rawChanges;
    const lastInsertRowid =
      typeof rawRowid === "bigint" &&
      rawRowid >= -9007199254740991n &&
      rawRowid <= 9007199254740991n
        ? Number(rawRowid)
        : rawRowid;
    return { changes, lastInsertRowid };
  } finally {
    if (canToggleBigInts) stmt.setReadBigInts(false);
  }
}

function rawTableExists(rawDb: DatabaseSync, name: string): boolean {
  const row = rawDb
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE name = ? LIMIT 1`)
    .get(name) as { ok: number } | undefined;
  return Boolean(row);
}

function rawHasColumn(
  rawDb: DatabaseSync,
  table: string,
  column: string,
): boolean {
  const rows = rawDb
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  return rows.some((r) => String(r.name) === column);
}

function rawEnsureColumn(
  rawDb: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  if (!rawHasColumn(rawDb, table, column)) {
    rawDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

function enqueueHistorySearchableCanonicalItemsOnDb(
  rawDb: DatabaseSync,
  nowIso: string,
): void {
  if (!rawTableExists(rawDb, "vec_pending")) return;
  if (rawTableExists(rawDb, "records")) {
    const recStatusesSql = VECTOR_HISTORICAL_RECORD_STATUSES.map(
      (s) => `'${s}'`,
    ).join(", ");
    safeRunRawStatement(
      rawDb.prepare(
        `INSERT INTO vec_pending
           (item_id, source_type, org_id, realm_id, status, text, queued_at, attempts, retry_after, last_error)
         SELECT id, 'record', org_id, realm_id, status, '', ?, 0, NULL, NULL
         FROM records
         WHERE status IN (${recStatusesSql}) AND redacted_at IS NULL AND sensitivity != 'secret'
         ON CONFLICT(item_id) DO UPDATE SET
           source_type = excluded.source_type,
           org_id = excluded.org_id,
           realm_id = excluded.realm_id,
           status = excluded.status,
           text = '',
           queued_at = excluded.queued_at,
           attempts = 0,
           retry_after = NULL,
           last_error = NULL`,
      ),
      nowIso,
    );
  }
  if (rawTableExists(rawDb, "seabed_entries")) {
    const hasArchivedCol = rawHasColumn(rawDb, "seabed_entries", "archived_at");
    const seabedStatusExpr = hasArchivedCol
      ? `CASE WHEN archived_at IS NOT NULL THEN 'archived' ELSE 'evidence' END`
      : `'evidence'`;
    safeRunRawStatement(
      rawDb.prepare(
        `INSERT INTO vec_pending
           (item_id, source_type, org_id, realm_id, status, text, queued_at, attempts, retry_after, last_error)
         SELECT id, 'seabed', org_id, realm_id, ${seabedStatusExpr}, '', ?, 0, NULL, NULL
         FROM seabed_entries
         WHERE redacted_at IS NULL AND sensitivity != 'secret'
         ON CONFLICT(item_id) DO UPDATE SET
           source_type = excluded.source_type,
           org_id = excluded.org_id,
           realm_id = excluded.realm_id,
           status = excluded.status,
           text = '',
           queued_at = excluded.queued_at,
           attempts = 0,
           retry_after = NULL,
           last_error = NULL`,
      ),
      nowIso,
    );
  }
  if (
    rawTableExists(rawDb, "distillations") &&
    rawTableExists(rawDb, "realms")
  ) {
    const distStatusesSql = VECTOR_HISTORICAL_DISTILLATION_STATUSES.map(
      (s) => `'${s}'`,
    ).join(", ");
    safeRunRawStatement(
      rawDb.prepare(
        `INSERT INTO vec_pending
           (item_id, source_type, org_id, realm_id, status, text, queued_at, attempts, retry_after, last_error)
         SELECT d.id, 'distillation', r.org_id, d.realm_id, d.status, '', ?, 0, NULL, NULL
         FROM distillations d
         INNER JOIN realms r ON r.id = d.realm_id
         WHERE d.status IN (${distStatusesSql}) AND d.layer != 'card_object'
         ON CONFLICT(item_id) DO UPDATE SET
           source_type = excluded.source_type,
           org_id = excluded.org_id,
           realm_id = excluded.realm_id,
           status = excluded.status,
           text = '',
           queued_at = excluded.queued_at,
           attempts = 0,
           retry_after = NULL,
           last_error = NULL`,
      ),
      nowIso,
    );
  }
  if (rawTableExists(rawDb, "meta")) {
    const maxRow = rawDb
      .prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM vec_pending`)
      .get() as { m?: number } | undefined;
    const existingSeqRow = rawDb
      .prepare(`SELECT value FROM meta WHERE key = 'vec_pending_seq'`)
      .get() as { value?: string } | undefined;
    const prevSeq = existingSeqRow?.value
      ? Number.parseInt(String(existingSeqRow.value), 10)
      : 0;
    const nextSeq = Math.max(
      Number(maxRow?.m ?? 0),
      Number.isSafeInteger(prevSeq) && prevSeq > 0 ? prevSeq : 0,
    );
    if (nextSeq > 0) {
      safeRunRawStatement(
        rawDb.prepare(
          `INSERT INTO meta (key, value) VALUES ('vec_pending_seq', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ),
        String(nextSeq),
      );
    }
  }
}

function rebuildFtsOnRawDb(rawDb: DatabaseSync): void {
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS fts_docs (
      docid INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL UNIQUE,
      org_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      realm_id TEXT NOT NULL,
      status TEXT NOT NULL,
      kind TEXT NOT NULL,
      occurred_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_fts_docs_realm_type_status
      ON fts_docs(realm_id, source_type, status);
    CREATE INDEX IF NOT EXISTS idx_fts_docs_org
      ON fts_docs(org_id);
    DELETE FROM fts_docs;

    DROP TABLE IF EXISTS fts_index;
    CREATE VIRTUAL TABLE fts_index USING fts5(
      title,
      body,
      content='',
      contentless_delete=1,
      tokenize='unicode61'
    );
    INSERT INTO fts_index(fts_index, rank) VALUES('secure-delete', 1);
  `);

  const hasEntryBlobs = rawTableExists(rawDb, "entry_blobs");
  const hasBodyTextCol =
    hasEntryBlobs && rawHasColumn(rawDb, "entry_blobs", "body_text");
  const loadBlobsForIds = (
    entryIds: string[],
  ): Map<
    string,
    Array<{
      filename: string;
      companionText: string;
      bodyText?: string;
      redactedAt: string | null;
    }>
  > => {
    const out = new Map<
      string,
      Array<{
        filename: string;
        companionText: string;
        bodyText?: string;
        redactedAt: string | null;
      }>
    >();
    if (!hasEntryBlobs || entryIds.length === 0) return out;
    const bodyExpr = hasBodyTextCol ? "body_text" : "NULL AS body_text";
    const rows = rawDb
      .prepare(
        `SELECT entry_id, filename, companion_text, ${bodyExpr}, redacted_at
         FROM entry_blobs
         WHERE entry_id IN (SELECT value FROM json_each(?))
           AND redacted_at IS NULL
         ORDER BY entry_id ASC, ordinal ASC`,
      )
      .all(JSON.stringify(entryIds)) as Array<{
      entry_id: string;
      filename: string;
      companion_text: string;
      body_text: string | null;
      redacted_at: string | null;
    }>;
    for (const r of rows) {
      const eid = String(r.entry_id);
      let list = out.get(eid);
      if (!list) {
        list = [];
        out.set(eid, list);
      }
      list.push({
        filename: String(r.filename),
        companionText: String(r.companion_text),
        ...(r.body_text != null ? { bodyText: String(r.body_text) } : {}),
        redactedAt: r.redacted_at != null ? String(r.redacted_at) : null,
      });
    }
    return out;
  };

  const insertDocStmt = rawDb.prepare(
    `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFtsStmt = rawDb.prepare(
    `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
  );
  const BATCH = 500;

  if (rawTableExists(rawDb, "records")) {
    const selectRecBatch = rawDb.prepare(
      `SELECT r.id, COALESCE(r.org_id, rl.org_id, '') AS org_id, r.realm_id, r.status, r.kind, r.occurred_at, r.title, r.payload_json
       FROM records r
       LEFT JOIN realms rl ON rl.id = r.realm_id
       WHERE r.id > ? AND r.sensitivity != 'secret' AND r.status != 'retracted' AND r.redacted_at IS NULL
       ORDER BY r.id ASC
       LIMIT ?`,
    );
    let lastId = "";
    while (true) {
      const rows = selectRecBatch.all(lastId, BATCH) as Array<{
        id: string;
        org_id: string;
        realm_id: string;
        status: string;
        kind: string;
        occurred_at: string | null;
        title: string;
        payload_json: string;
      }>;
      if (rows.length === 0) break;
      const attMap = loadBlobsForIds(rows.map((r) => String(r.id)));
      for (const r of rows) {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(String(r.payload_json)) as Record<
            string,
            unknown
          >;
        } catch {
          payload = {};
        }
        const body = appendAttachmentText(
          buildRecordFtsBody(payload),
          attMap.get(String(r.id)) ?? [],
        );
        const info = safeRunRawStatement(
          insertDocStmt,
          String(r.id),
          String(r.org_id ?? ""),
          "record",
          String(r.realm_id),
          String(r.status),
          String(r.kind),
          r.occurred_at == null ? null : String(r.occurred_at),
        );
        safeRunRawStatement(
          insertFtsStmt,
          Number(info.lastInsertRowid),
          normalizeForFts(String(r.title)),
          normalizeForFts(body),
        );
      }
      lastId = String(rows[rows.length - 1]!.id);
      if (rows.length < BATCH) break;
    }
  }

  if (rawTableExists(rawDb, "seabed_entries")) {
    const hasArchivedCol = rawHasColumn(rawDb, "seabed_entries", "archived_at");
    const archivedSel = hasArchivedCol
      ? "s.archived_at"
      : "NULL AS archived_at";
    const selectSeaBatch = rawDb.prepare(
      `SELECT s.id, COALESCE(s.org_id, rl.org_id, '') AS org_id, s.realm_id, s.kind, s.topic_id, s.occurred_at, s.text, ${archivedSel}
       FROM seabed_entries s
       LEFT JOIN realms rl ON rl.id = s.realm_id
       WHERE s.id > ? AND s.sensitivity != 'secret' AND s.redacted_at IS NULL
       ORDER BY s.id ASC
       LIMIT ?`,
    );
    let lastId = "";
    while (true) {
      const rows = selectSeaBatch.all(lastId, BATCH) as Array<{
        id: string;
        org_id: string;
        realm_id: string;
        kind: string;
        topic_id: string | null;
        occurred_at: string | null;
        text: string;
        archived_at: string | null;
      }>;
      if (rows.length === 0) break;
      const attMap = loadBlobsForIds(rows.map((r) => String(r.id)));
      for (const s of rows) {
        const title = `${String(s.kind)}:${s.topic_id ?? s.realm_id}`;
        const status = s.archived_at != null ? "archived" : "evidence";
        const body = appendAttachmentText(
          String(s.text),
          attMap.get(String(s.id)) ?? [],
        );
        const info = safeRunRawStatement(
          insertDocStmt,
          String(s.id),
          String(s.org_id ?? ""),
          "seabed",
          String(s.realm_id),
          status,
          String(s.kind),
          s.occurred_at == null ? null : String(s.occurred_at),
        );
        safeRunRawStatement(
          insertFtsStmt,
          Number(info.lastInsertRowid),
          normalizeForFts(title),
          normalizeForFts(body),
        );
      }
      lastId = String(rows[rows.length - 1]!.id);
      if (rows.length < BATCH) break;
    }
  }

  if (rawTableExists(rawDb, "distillations")) {
    const selectDistBatch = rawDb.prepare(
      `SELECT d.id, COALESCE(rl.org_id, '') AS org_id, d.realm_id, d.status, d.layer, d.period_key, d.created_at, d.narrative_md
       FROM distillations d
       LEFT JOIN realms rl ON rl.id = d.realm_id
       WHERE d.id > ? AND d.status != 'retracted' AND d.layer != 'card_object'
       ORDER BY d.id ASC
       LIMIT ?`,
    );
    let lastId = "";
    while (true) {
      const rows = selectDistBatch.all(lastId, BATCH) as Array<{
        id: string;
        org_id: string;
        realm_id: string;
        status: string;
        layer: string;
        period_key: string;
        created_at: string;
        narrative_md: string;
      }>;
      if (rows.length === 0) break;
      for (const d of rows) {
        const title = `${String(d.layer)}:${String(d.period_key)}`;
        const info = safeRunRawStatement(
          insertDocStmt,
          String(d.id),
          String(d.org_id ?? ""),
          "distillation",
          String(d.realm_id),
          String(d.status),
          String(d.layer),
          String(d.created_at),
        );
        safeRunRawStatement(
          insertFtsStmt,
          Number(info.lastInsertRowid),
          normalizeForFts(title),
          normalizeForFts(String(d.narrative_md)),
        );
      }
      lastId = String(rows[rows.length - 1]!.id);
      if (rows.length < BATCH) break;
    }
  }
}

function resolveCanonicalPathWithoutCreate(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  const trailing: string[] = [];
  let cur = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length > 0 ? path.join(real, ...trailing) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      trailing.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function copyFileNoSymlinkStrict(
  srcFile: string,
  dstFile: string,
  mode: number,
): void {
  const openSrcFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  try {
    srcFd = fs.openSync(srcFile, openSrcFlags);
    const st = fs.fstatSync(srcFd);
    if (!st.isFile()) {
      throw new MindError(
        "CONFLICT",
        `Refusing to copy non-regular file during offline migration: ${srcFile}`,
        { reason: "invalid_source_asset" },
      );
    }
    const cleanMode = mode & 0o777;
    dstFd = fs.openSync(
      dstFile,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      cleanMode,
    );
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        offset += fs.writeSync(dstFd, buf, offset, bytesRead - offset);
      }
    }
    fs.fchmodSync(dstFd, cleanMode);
    fs.fsyncSync(dstFd);
  } finally {
    if (dstFd !== undefined) fs.closeSync(dstFd);
    if (srcFd !== undefined) fs.closeSync(srcFd);
  }
}

function copyDirectoryTreeNoSymlinks(srcDir: string, dstDir: string): number {
  const srcLstat = fs.lstatSync(srcDir);
  if (srcLstat.isSymbolicLink()) {
    throw new MindError(
      "CONFLICT",
      `Refusing to copy symlinked directory during offline migration: ${srcDir}`,
      { reason: "symlink_in_source_store" },
    );
  }
  if (!srcLstat.isDirectory()) {
    throw new MindError(
      "CONFLICT",
      `Expected directory in source store during offline migration: ${srcDir}`,
      { reason: "invalid_source_asset" },
    );
  }
  const origDirMode = srcLstat.mode & 0o777;
  // Ensure owner rwx while populating; restore exact mode after copying children
  fs.mkdirSync(dstDir, { mode: origDirMode | 0o700 });

  let copiedFiles = 0;
  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    const srcEntry = path.join(srcDir, name);
    const dstEntry = path.join(dstDir, name);
    const st = fs.lstatSync(srcEntry);
    if (st.isSymbolicLink()) {
      throw new MindError(
        "CONFLICT",
        `Refusing to copy symlink during offline migration: ${srcEntry}`,
        { reason: "symlink_in_source_store" },
      );
    }
    if (st.isDirectory()) {
      copiedFiles += copyDirectoryTreeNoSymlinks(srcEntry, dstEntry);
    } else if (st.isFile()) {
      copyFileNoSymlinkStrict(srcEntry, dstEntry, st.mode);
      copiedFiles += 1;
    } else {
      throw new MindError(
        "CONFLICT",
        `Refusing to copy special filesystem entry during offline migration: ${srcEntry}`,
        { reason: "invalid_source_asset" },
      );
    }
  }
  if ((origDirMode | 0o700) !== origDirMode) {
    fs.chmodSync(dstDir, origDirMode);
  }
  return copiedFiles;
}

function fsyncTreeBottomUpLocal(rootDir: string): void {
  const st = fs.lstatSync(rootDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new MindError(
      "CONFLICT",
      `Expected non-symlink directory for bottom-up fsync at ${rootDir}`,
    );
  }
  const entries = fs.readdirSync(rootDir);
  for (const name of entries) {
    const entryPath = path.join(rootDir, name);
    const est = fs.lstatSync(entryPath);
    if (est.isSymbolicLink()) {
      throw new MindError(
        "CONFLICT",
        `Unexpected symlink in migration staging tree: ${entryPath}`,
      );
    }
    if (est.isDirectory()) {
      fsyncTreeBottomUpLocal(entryPath);
    } else if (est.isFile()) {
      fsyncFileStrict(entryPath);
    }
  }
  fsyncDirStrict(rootDir, true);
}

const SAFE_MIGRATION_ATTACHMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_MIGRATION_SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_MIGRATION_REALM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

interface StagedReferencedAssets {
  entryBlobs: Array<{
    id: string;
    storageKey: string;
    bytes: number;
    sha256: string;
  }>;
  blobDigests: Array<{
    sha256: string;
    allowFlatFallback: boolean;
  }>;
  driveFiles: Array<{
    realmId: string;
    relPath: string;
    sha256: string;
    bytes?: number;
  }>;
}

function collectStagedReferencedAssets(
  stagingDb: DatabaseSync,
): StagedReferencedAssets {
  const entryBlobs: StagedReferencedAssets["entryBlobs"] = [];
  if (rawTableExists(stagingDb, "entry_blobs")) {
    const rows = stagingDb
      .prepare(
        `SELECT id, storage_key, bytes, sha256
         FROM entry_blobs
         WHERE redacted_at IS NULL AND purged_at IS NULL
         ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      storage_key: string;
      bytes: number;
      sha256: string;
    }>;
    for (const r of rows) {
      entryBlobs.push({
        id: String(r.id),
        storageKey: String(r.storage_key),
        bytes: Number(r.bytes),
        sha256: String(r.sha256),
      });
    }
  }

  const digestMap = new Map<string, boolean>();
  if (
    rawTableExists(stagingDb, "seabed_entries") &&
    rawHasColumn(stagingDb, "seabed_entries", "blob_sha256")
  ) {
    const rows = stagingDb
      .prepare(
        `SELECT DISTINCT blob_sha256
         FROM seabed_entries
         WHERE blob_sha256 IS NOT NULL AND redacted_at IS NULL
         ORDER BY blob_sha256 ASC`,
      )
      .all() as Array<{ blob_sha256: string }>;
    for (const r of rows) {
      const d = String(r.blob_sha256).trim().toLowerCase();
      if (!digestMap.has(d)) digestMap.set(d, false);
    }
  }

  const driveFiles: StagedReferencedAssets["driveFiles"] = [];
  if (rawTableExists(stagingDb, "drive_files")) {
    const hasDeletedAt = rawHasColumn(stagingDb, "drive_files", "deleted_at");
    const hasBytes = rawHasColumn(stagingDb, "drive_files", "bytes");
    const whereClause = hasDeletedAt ? `WHERE deleted_at IS NULL` : "";
    const bytesSelect = hasBytes ? `, bytes` : "";
    const rows = stagingDb
      .prepare(
        `SELECT realm_id, rel_path, sha256${bytesSelect}
         FROM drive_files
         ${whereClause}
         ORDER BY realm_id ASC, rel_path ASC`,
      )
      .all() as Array<{
      realm_id: string;
      rel_path: string;
      sha256: string;
      bytes?: number | null;
    }>;
    for (const r of rows) {
      const sha = String(r.sha256).trim().toLowerCase();
      if (!digestMap.has(sha)) digestMap.set(sha, false);
      driveFiles.push({
        realmId: String(r.realm_id),
        relPath: String(r.rel_path),
        sha256: sha,
        ...(hasBytes && r.bytes !== null && r.bytes !== undefined
          ? { bytes: Number(r.bytes) }
          : {}),
      });
    }
  }

  if (rawTableExists(stagingDb, "blobs")) {
    const digestCol = rawHasColumn(stagingDb, "blobs", "sha256")
      ? "sha256"
      : rawHasColumn(stagingDb, "blobs", "digest")
        ? "digest"
        : null;
    if (digestCol) {
      const rows = stagingDb
        .prepare(
          `SELECT DISTINCT ${digestCol} AS digest FROM blobs WHERE ${digestCol} IS NOT NULL`,
        )
        .all() as Array<{ digest: string }>;
      for (const r of rows) {
        const d = String(r.digest).trim().toLowerCase();
        digestMap.set(d, true);
      }
    }
  }

  const blobDigests = Array.from(digestMap.entries()).map(
    ([sha256, allowFlatFallback]) => ({ sha256, allowFlatFallback }),
  );
  return { entryBlobs, blobDigests, driveFiles };
}

function verifyStagedRegularFileIntegrity(params: {
  stagingRoot: string;
  filePath: string;
  expectedSha256: string;
  expectedBytes?: number;
  label: string;
}): void {
  const rel = path.relative(params.stagingRoot, params.filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new MindError(
      "CONFLICT",
      `Referenced ${params.label} escapes migration staging directory: ${params.filePath}`,
      { reason: "staged_asset_verification_failed" },
    );
  }
  const normalizedSha = params.expectedSha256.trim().toLowerCase();
  if (!SAFE_MIGRATION_SHA256_RE.test(normalizedSha)) {
    throw new MindError(
      "CONFLICT",
      `Referenced ${params.label} has invalid sha256 digest: ${params.expectedSha256}`,
      { reason: "staged_asset_verification_failed" },
    );
  }
  if (
    params.expectedBytes !== undefined &&
    (!Number.isSafeInteger(params.expectedBytes) || params.expectedBytes < 0)
  ) {
    throw new MindError(
      "CONFLICT",
      `Referenced ${params.label} has invalid byte size: ${String(params.expectedBytes)}`,
      { reason: "staged_asset_verification_failed" },
    );
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(params.filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new MindError(
        "CONFLICT",
        `Referenced ${params.label} is not a regular file: ${params.filePath}`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    if (
      params.expectedBytes !== undefined &&
      st.size !== params.expectedBytes
    ) {
      throw new MindError(
        "CONFLICT",
        `Referenced ${params.label} byte size mismatch: expected ${params.expectedBytes}, got ${st.size} (${params.filePath})`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(65536);
    let totalBytes = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      totalBytes += n;
      hash.update(buf.subarray(0, n));
    }
    if (
      params.expectedBytes !== undefined &&
      totalBytes !== params.expectedBytes
    ) {
      throw new MindError(
        "CONFLICT",
        `Referenced ${params.label} read byte count mismatch: expected ${params.expectedBytes}, got ${totalBytes} (${params.filePath})`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    const actualSha = hash.digest("hex");
    if (actualSha !== normalizedSha) {
      throw new MindError(
        "CONFLICT",
        `Referenced ${params.label} sha256 mismatch: expected ${normalizedSha}, got ${actualSha} (${params.filePath})`,
        { reason: "staged_asset_verification_failed" },
      );
    }
  } catch (err) {
    if (err instanceof MindError) throw err;
    throw new MindError(
      "CONFLICT",
      `Referenced ${params.label} failed verification at ${params.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { reason: "staged_asset_verification_failed" },
    );
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function verifyStagedReferencedAssets(
  stagingDir: string,
  assets: StagedReferencedAssets,
): void {
  const attBlobsRoot = path.join(stagingDir, "attachments", "blobs");
  for (const att of assets.entryBlobs) {
    if (
      !att.storageKey ||
      att.storageKey === "." ||
      att.storageKey === ".." ||
      att.storageKey.includes("..") ||
      att.storageKey.includes("/") ||
      att.storageKey.includes("\\") ||
      !SAFE_MIGRATION_ATTACHMENT_KEY_RE.test(att.storageKey)
    ) {
      throw new MindError(
        "CONFLICT",
        `Active attachment "${att.id}" has unsafe storage_key "${att.storageKey}"`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    verifyStagedRegularFileIntegrity({
      stagingRoot: stagingDir,
      filePath: path.join(attBlobsRoot, att.storageKey),
      expectedBytes: att.bytes,
      expectedSha256: att.sha256,
      label: `attachment ${att.id} (${att.storageKey})`,
    });
  }

  const blobsRoot = path.join(stagingDir, "blobs");
  for (const blob of assets.blobDigests) {
    if (!SAFE_MIGRATION_SHA256_RE.test(blob.sha256)) {
      throw new MindError(
        "CONFLICT",
        `Referenced blob has invalid sha256 digest "${blob.sha256}"`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    const shardedPath = path.join(blobsRoot, blob.sha256.slice(0, 2), blob.sha256);
    let targetBlobPath = shardedPath;
    if (blob.allowFlatFallback && !fs.existsSync(shardedPath)) {
      const flatPath = path.join(blobsRoot, blob.sha256);
      if (fs.existsSync(flatPath)) {
        targetBlobPath = flatPath;
      }
    }
    verifyStagedRegularFileIntegrity({
      stagingRoot: stagingDir,
      filePath: targetBlobPath,
      expectedSha256: blob.sha256,
      label: `blob ${blob.sha256}`,
    });
  }

  const driveRealmsRoot = path.join(stagingDir, "drive", "realms");
  for (const df of assets.driveFiles) {
    if (
      !df.realmId ||
      df.realmId === "." ||
      df.realmId === ".." ||
      df.realmId.includes("..") ||
      !SAFE_MIGRATION_REALM_ID_RE.test(df.realmId)
    ) {
      throw new MindError(
        "CONFLICT",
        `Referenced drive file has invalid realm_id "${df.realmId}"`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    if (typeof df.relPath !== "string" || /[\x00-\x1f]/.test(df.relPath)) {
      throw new MindError(
        "CONFLICT",
        `Referenced drive file has invalid rel_path "${df.relPath}"`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    const cleaned = df.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const segments = cleaned.split("/");
    if (
      !cleaned ||
      cleaned.endsWith("/") ||
      segments.some((s) => !s || s === "." || s === "..")
    ) {
      throw new MindError(
        "CONFLICT",
        `Referenced drive file has unsafe rel_path "${df.relPath}"`,
        { reason: "staged_asset_verification_failed" },
      );
    }
    const driveFilePath = path.join(driveRealmsRoot, df.realmId, ...segments);
    verifyStagedRegularFileIntegrity({
      stagingRoot: stagingDir,
      filePath: driveFilePath,
      expectedSha256: df.sha256,
      ...(df.bytes !== undefined ? { expectedBytes: df.bytes } : {}),
      label: `drive file ${df.realmId}/${cleaned}`,
    });
  }
}

/**
 * Standalone offline staged v18 -> v19 migration that builds a clean v19 store
 * in a brand-new target directory WITHOUT mutating or replacing files in the source
 * store directory. Safe when native `sqlite-vec` cannot be loaded to drop `vec_items`.
 */
export function migrateV18StoreOffline(
  options: MigrateV18OfflineOptions,
): MigrateV18OfflineResult {
  if (
    typeof options.sourceHomeDir !== "string" ||
    !options.sourceHomeDir.trim()
  ) {
    throw new MindError(
      "INVALID_INPUT",
      "sourceHomeDir must be a non-empty directory path",
    );
  }
  if (typeof options.intoDir !== "string" || !options.intoDir.trim()) {
    throw new MindError(
      "INVALID_INPUT",
      "intoDir must be a non-empty directory path",
    );
  }

  const resolvedSource = path.resolve(options.sourceHomeDir);
  const resolvedInto = path.resolve(options.intoDir);

  let srcStat: fs.Stats;
  try {
    srcStat = fs.lstatSync(resolvedSource);
  } catch {
    throw new MindError(
      "NOT_FOUND",
      `Source store directory does not exist: ${resolvedSource}`,
    );
  }
  if (srcStat.isSymbolicLink()) {
    throw new MindError(
      "INVALID_INPUT",
      `Source store directory must not be a symlink: ${resolvedSource}`,
      { reason: "symlink_in_source_store" },
    );
  }
  if (!srcStat.isDirectory()) {
    throw new MindError(
      "INVALID_INPUT",
      `Source store path is not a directory: ${resolvedSource}`,
    );
  }

  // Refuse if a live meru-mind serve daemon holds mind.serve.lock on sourceHomeDir
  assertNoLiveServeLock(resolvedSource);

  const sourceDbPath = path.join(resolvedSource, "mind.sqlite");
  let srcDbStat: fs.Stats;
  try {
    srcDbStat = fs.lstatSync(sourceDbPath);
  } catch {
    throw new MindError(
      "NOT_FOUND",
      `Source SQLite database not found: ${sourceDbPath}`,
    );
  }
  if (srcDbStat.isSymbolicLink() || !srcDbStat.isFile()) {
    throw new MindError(
      "INVALID_INPUT",
      `Source mind.sqlite must be a regular file (not a symlink): ${sourceDbPath}`,
      { reason: "symlink_in_source_store" },
    );
  }
  for (const sidecar of [`${sourceDbPath}-wal`, `${sourceDbPath}-shm`]) {
    try {
      const sst = fs.lstatSync(sidecar);
      if (sst.isSymbolicLink()) {
        throw new MindError(
          "CONFLICT",
          `Source SQLite sidecar must not be a symlink: ${sidecar}`,
          { reason: "symlink_in_source_store" },
        );
      }
    } catch (err) {
      if (err instanceof MindError) throw err;
    }
  }

  // Validate target directory is distinct, non-overlapping, non-symlink, and strictly absent
  try {
    const intoLstat = fs.lstatSync(resolvedInto);
    if (intoLstat.isSymbolicLink()) {
      throw new MindError(
        "INVALID_INPUT",
        `Target migration path must not be a symlink: ${resolvedInto}`,
        { reason: "invalid_target_dir" },
      );
    }
    if (!intoLstat.isDirectory()) {
      throw new MindError(
        "INVALID_INPUT",
        `Target migration path already exists and is not a directory: ${resolvedInto}`,
        { reason: "invalid_target_dir" },
      );
    }
    throw new MindError(
      "CONFLICT",
      `Destination directory already exists: ${resolvedInto}`,
      { reason: "target_dir_exists" },
    );
  } catch (err) {
    if (err instanceof MindError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") throw err;
  }

  const realSource = fs.realpathSync(resolvedSource);
  const canonicalInto = resolveCanonicalPathWithoutCreate(resolvedInto);
  if (
    canonicalInto === realSource ||
    canonicalInto.startsWith(`${realSource}${path.sep}`) ||
    realSource.startsWith(`${canonicalInto}${path.sep}`)
  ) {
    throw new MindError(
      "INVALID_INPUT",
      `Target migration directory "${resolvedInto}" must be distinct from and outside source store "${resolvedSource}"`,
      { reason: "invalid_target_dir" },
    );
  }

  let sourceLock: ServeWriterLockHandle | null = null;
  let stagingDir: string | null = null;
  let sourceDb: DatabaseSync | null = null;
  let stagingDb: DatabaseSync | null = null;
  let published = false;

  try {
    // Acquire source-wide exclusive writer lock in the writable control directory BEFORE
    // WAL checkpoint and hold continuously through WAL quiesce, SQLite snapshot, asset copy,
    // staged asset verification, and atomic publish (supports read-only source directories).
    sourceLock = acquireServeWriterLock({
      homeDir: resolvedSource,
      url: "offline://admin-migrate",
      allowReadOnlyHome: true,
    });

    // Quiesce source WAL cleanly without ever unlinking live source -wal/-shm files
    let canWriteSource = false;
    try {
      fs.accessSync(sourceDbPath, fs.constants.R_OK | fs.constants.W_OK);
      fs.accessSync(resolvedSource, fs.constants.W_OK);
      canWriteSource = true;
    } catch {
      canWriteSource = false;
    }

    if (canWriteSource) {
      const ckptDb = new DatabaseSync(sourceDbPath, { allowExtension: false });
      try {
        ckptDb.exec(`PRAGMA busy_timeout = 5000;`);
        const ckpt = ckptDb
          .prepare(`PRAGMA wal_checkpoint(TRUNCATE);`)
          .get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
        if (ckpt && Number(ckpt.busy ?? 0) !== 0) {
          throw new MindError(
            "CONFLICT",
            `Source SQLite database has active readers or writers (WAL checkpoint busy); stop all processes accessing "${resolvedSource}" before running offline migration.`,
            { reason: "source_db_busy" },
          );
        }
      } finally {
        ckptDb.close();
      }
    } else {
      try {
        const walStat = fs.lstatSync(`${sourceDbPath}-wal`);
        if (walStat.size > 0) {
          throw new MindError(
            "CONFLICT",
            `Source store has a non-empty WAL file on a read-only path and cannot be quiesced safely before offline migration: ${sourceDbPath}-wal`,
            { reason: "source_wal_not_quiesced" },
          );
        }
      } catch (err) {
        if (err instanceof MindError) throw err;
      }
    }

    const parentDir = path.dirname(resolvedInto);
    ensureDirDurable(parentDir, 0o700);

    const sourceOpenTarget = canWriteSource
      ? sourceDbPath
      : `${pathToFileURL(sourceDbPath).href}?immutable=1`;
    sourceDb = new DatabaseSync(sourceOpenTarget, { readOnly: true });
    sourceDb.exec(`PRAGMA busy_timeout = 5000;`);
    sourceDb.exec(`BEGIN DEFERRED;`);
    sourceDb.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get();

    const sourceMaxVRow = rawTableExists(sourceDb, "schema_migrations")
      ? (sourceDb
          .prepare(`SELECT MAX(version) AS max_v FROM schema_migrations`)
          .get() as { max_v: number | null } | undefined)
      : undefined;
    const sourceMaxV = Number(sourceMaxVRow?.max_v ?? 0);
    if (sourceMaxV > CURRENT_SCHEMA_VERSION) {
      throw new MindError(
        "INVALID_INPUT",
        `Source database schema version v${sourceMaxV} is newer than this meru-mind binary supports (max v${CURRENT_SCHEMA_VERSION}).`,
      );
    }
    if (sourceMaxV < 18) {
      throw new MindError(
        "INVALID_INPUT",
        `Offline v18 -> v19 migration requires a schema v18+ source store; found schema v${sourceMaxV}.`,
      );
    }

    const legacyVecRows = sourceDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
      )
      .all() as Array<{ name: string }>;
    const hadLegacyVecItems = legacyVecRows.length > 0;

    const tableDefs = sourceDb
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'table'
           AND sql IS NOT NULL
           AND name NOT LIKE 'sqlite_%'
           AND name != 'vec_items'
           AND name NOT LIKE 'vec_items_%'
           AND name != 'fts_index'
           AND name NOT LIKE 'fts_index_%'
         ORDER BY rowid ASC`,
      )
      .all() as Array<{ name: string; sql: string }>;
    const regularTables = tableDefs.filter(
      (t) => !/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(String(t.sql)),
    );
    const copiedTableNames = new Set(regularTables.map((t) => String(t.name)));

    const derivedUpgradedTables = new Set<string>([
      "fts_docs",
      "vec_pending",
      "schema_migrations",
      "vec_embeddings",
    ]);
    const expectedCounts = new Map<string, number>();
    for (const tbl of regularTables) {
      const name = String(tbl.name);
      if (derivedUpgradedTables.has(name)) continue;
      const quotedTbl = `"${name.replace(/"/g, '""')}"`;
      const cntRow = sourceDb
        .prepare(`SELECT COUNT(*) AS c FROM ${quotedTbl}`)
        .get() as { c: number };
      expectedCounts.set(name, Number(cntRow.c));
    }
    const sourceMetaNonSeqCount = copiedTableNames.has("meta")
      ? Number(
          (
            sourceDb
              .prepare(
                `SELECT COUNT(*) AS c FROM meta WHERE key != 'vec_pending_seq'`,
              )
              .get() as { c: number }
          ).c,
        )
      : 0;
    const sourceHadVecPendingSeq = copiedTableNames.has("meta")
      ? Boolean(
          sourceDb
            .prepare(
              `SELECT 1 AS ok FROM meta WHERE key = 'vec_pending_seq' LIMIT 1`,
            )
            .get(),
        )
      : false;

    const indexDefs = sourceDb
      .prepare(
        `SELECT name, tbl_name, sql FROM sqlite_master
         WHERE type = 'index'
           AND sql IS NOT NULL
           AND tbl_name NOT LIKE 'sqlite_%'
           AND tbl_name != 'vec_items'
           AND tbl_name NOT LIKE 'vec_items_%'
           AND tbl_name != 'fts_index'
           AND tbl_name NOT LIKE 'fts_index_%'
         ORDER BY rowid ASC`,
      )
      .all() as Array<{ name: string; tbl_name: string; sql: string }>;

    const triggerAndViewDefs = sourceDb
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE type IN ('view', 'trigger')
           AND sql IS NOT NULL
           AND tbl_name NOT LIKE 'sqlite_%'
           AND tbl_name != 'vec_items'
           AND tbl_name NOT LIKE 'vec_items_%'
           AND tbl_name != 'fts_index'
           AND tbl_name NOT LIKE 'fts_index_%'
         ORDER BY rowid ASC`,
      )
      .all() as Array<{
      type: string;
      name: string;
      tbl_name: string;
      sql: string;
    }>;

    const sourceSeqRows = rawTableExists(sourceDb, "sqlite_sequence")
      ? (sourceDb
          .prepare(`SELECT name, seq FROM sqlite_sequence`)
          .all() as Array<{ name: string; seq: number }>)
      : [];

    stagingDir = fs.mkdtempSync(path.join(parentDir, ".meru-migrate-v19-"));
    fs.chmodSync(stagingDir, 0o700);
    const stagingDbPath = path.join(stagingDir, "mind.sqlite");

    // Pre-create staging mind.sqlite exclusively with 0600 (zero group/other/exec bits) BEFORE opening DatabaseSync
    const sourceMode = srcDbStat.mode & 0o777;
    const safeMode = (sourceMode & 0o600) | 0o600;
    const preFd = fs.openSync(
      stagingDbPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR,
      safeMode,
    );
    try {
      fs.fchmodSync(preFd, safeMode);
    } finally {
      fs.closeSync(preFd);
    }

    stagingDb = new DatabaseSync(stagingDbPath);
    stagingDb.function(
      "unicode_lower",
      { deterministic: true },
      (v: SQLInputValue) =>
        v == null ? null : String(v).trim().normalize("NFC").toLowerCase(),
    );
    registerMeruIsoMsFunction(stagingDb);
    stagingDb.exec(`PRAGMA journal_mode = DELETE;`);
    stagingDb.exec(`PRAGMA foreign_keys = OFF;`);
    stagingDb.exec(`PRAGMA secure_delete = ON;`);

    const nowIso = (options.now ?? new Date()).toISOString();

    stagingDb.exec("BEGIN IMMEDIATE;");
    try {
      for (const tbl of regularTables) {
        stagingDb.exec(`${String(tbl.sql)};`);
      }

      for (const tbl of regularTables) {
        const tableName = String(tbl.name);
        const quotedTbl = `"${tableName.replace(/"/g, '""')}"`;
        const colInfos = sourceDb
          .prepare(`PRAGMA table_info(${quotedTbl})`)
          .all() as Array<{ name: string }>;
        if (colInfos.length === 0) continue;
        const colNames = colInfos.map((c) => String(c.name));
        const quotedCols = colNames
          .map((c) => `"${c.replace(/"/g, '""')}"`)
          .join(", ");
        const srcStmt = sourceDb.prepare(
          `SELECT ${quotedCols} FROM ${quotedTbl}`,
        );
        const dstStmt = stagingDb.prepare(
          `INSERT INTO ${quotedTbl} (${quotedCols}) VALUES (${placeholders(colNames.length)})`,
        );
        for (const row of srcStmt.iterate() as Iterable<
          Record<string, SQLInputValue>
        >) {
          const vals = colNames.map((col) => row[col] ?? null);
          safeRunRawStatement(dstStmt, ...vals);
        }
      }

      if (
        sourceSeqRows.length > 0 &&
        rawTableExists(stagingDb, "sqlite_sequence")
      ) {
        stagingDb.exec(`DELETE FROM sqlite_sequence;`);
        const seqInsert = stagingDb.prepare(
          `INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)`,
        );
        for (const sr of sourceSeqRows) {
          if (copiedTableNames.has(String(sr.name))) {
            safeRunRawStatement(seqInsert, String(sr.name), Number(sr.seq));
          }
        }
      }

      for (const idx of indexDefs) {
        if (copiedTableNames.has(String(idx.tbl_name))) {
          stagingDb.exec(`${String(idx.sql)};`);
        }
      }
      for (const tv of triggerAndViewDefs) {
        if (
          tv.type === "view" ||
          copiedTableNames.has(String(tv.tbl_name))
        ) {
          stagingDb.exec(`${String(tv.sql)};`);
        }
      }

      // Apply v19 DDL idempotently
      rawEnsureColumn(stagingDb, "records", "applies_when", "TEXT");
      rawEnsureColumn(
        stagingDb,
        "records",
        "retired_by_id",
        "TEXT REFERENCES records(id)",
      );
      rawEnsureColumn(stagingDb, "seabed_entries", "archived_at", "TEXT");
      rawEnsureColumn(stagingDb, "entry_blobs", "body_text", "TEXT");
      rawEnsureColumn(
        stagingDb,
        "vec_pending",
        "attempts",
        "INTEGER NOT NULL DEFAULT 0",
      );
      rawEnsureColumn(stagingDb, "vec_pending", "retry_after", "TEXT");
      rawEnsureColumn(stagingDb, "vec_pending", "last_error", "TEXT");
      stagingDb.exec(`
        DROP INDEX IF EXISTS idx_seabed_live_ls;
        CREATE INDEX IF NOT EXISTS idx_seabed_live_ls ON seabed_entries(
          realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, redacted_at, archived_at
        ) WHERE redacted_at IS NULL AND sensitivity != 'secret' AND archived_at IS NULL;

        CREATE TABLE IF NOT EXISTS vec_embeddings (
          item_id TEXT NOT NULL,
          chunk_no INTEGER NOT NULL DEFAULT 0 CHECK (chunk_no >= 0),
          model TEXT NOT NULL,
          dims INTEGER NOT NULL CHECK (dims > 0),
          content_sha256 TEXT NOT NULL,
          embedding BLOB NOT NULL,
          indexed_at TEXT NOT NULL,
          PRIMARY KEY (item_id, model, chunk_no)
        );
        CREATE INDEX IF NOT EXISTS idx_vec_embeddings_model_item
          ON vec_embeddings(model, item_id);
      `);
      rebuildFtsOnRawDb(stagingDb);
      enqueueHistorySearchableCanonicalItemsOnDb(stagingDb, nowIso);
      safeRunRawStatement(
        stagingDb.prepare(
          `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at)
           VALUES (19, 'v19_v0100_lifecycle_attachments_vec_embeddings', ?)`,
        ),
        nowIso,
      );

      stagingDb.exec("COMMIT;");
    } catch (innerErr) {
      try {
        stagingDb.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw innerErr;
    }

    // Verification gates on staging DB before publishing
    stagingDb.exec("PRAGMA foreign_keys = ON;");
    const icRows = stagingDb
      .prepare(`PRAGMA integrity_check;`)
      .all() as Array<{ integrity_check: string }>;
    if (
      icRows.length !== 1 ||
      String(icRows[0]?.integrity_check) !== "ok"
    ) {
      throw new Error(
        `Offline v19 migration integrity_check failed: ${icRows.map((r) => r.integrity_check).join("; ") || "empty"}`,
      );
    }

    const fkRows = stagingDb.prepare(`PRAGMA foreign_key_check;`).all();
    if (fkRows.length > 0) {
      throw new Error(
        `Offline v19 migration foreign_key_check failed with ${fkRows.length} violation(s)`,
      );
    }

    const vecLeftover = stagingDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
      )
      .all() as Array<{ name: string }>;
    if (vecLeftover.length > 0) {
      throw new Error(
        `Offline v19 migration still contains legacy vec_items objects: ${vecLeftover.map((r) => r.name).join(", ")}`,
      );
    }

    const canonicalRowCounts: Record<string, number> = {};
    for (const [tbl, expected] of expectedCounts.entries()) {
      const quotedTbl = `"${tbl.replace(/"/g, '""')}"`;
      const gotRow = stagingDb
        .prepare(`SELECT COUNT(*) AS c FROM ${quotedTbl}`)
        .get() as { c: number };
      const got = Number(gotRow.c);
      if (tbl === "meta") {
        // v19 migration legitimately seeds `meta['vec_pending_seq']` when enqueuing
        // historical canonical items on a real v18 store that predates vec_pending_seq.
        const gotNonSeqRow = stagingDb
          .prepare(
            `SELECT COUNT(*) AS c FROM meta WHERE key != 'vec_pending_seq'`,
          )
          .get() as { c: number };
        const gotNonSeq = Number(gotNonSeqRow.c);
        const stagingHasVecPendingSeq = Boolean(
          stagingDb
            .prepare(
              `SELECT 1 AS ok FROM meta WHERE key = 'vec_pending_seq' LIMIT 1`,
            )
            .get(),
        );
        const expectedMetaTotal =
          expected + (!sourceHadVecPendingSeq && stagingHasVecPendingSeq ? 1 : 0);
        if (gotNonSeq !== sourceMetaNonSeqCount || got !== expectedMetaTotal) {
          throw new Error(
            `Offline v19 migration row count mismatch on meta: expected ${expectedMetaTotal} (non-seq ${sourceMetaNonSeqCount}), got ${got} (non-seq ${gotNonSeq})`,
          );
        }
      } else if (got !== expected) {
        throw new Error(
          `Offline v19 migration row count mismatch on ${tbl}: expected ${expected}, got ${got}`,
        );
      }
      canonicalRowCounts[tbl] = got;
    }

    const targetVerRow = stagingDb
      .prepare(`SELECT MAX(version) AS max_v FROM schema_migrations`)
      .get() as { max_v: number | null } | undefined;
    const targetSchemaVersion = Number(targetVerRow?.max_v ?? 0);
    if (targetSchemaVersion !== CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `Offline v19 migration target schema version mismatch: expected v${CURRENT_SCHEMA_VERSION}, got v${targetSchemaVersion}`,
      );
    }

    const vpRow = stagingDb
      .prepare(`SELECT COUNT(*) AS c FROM vec_pending`)
      .get() as { c: number } | undefined;
    const vecPendingCount = Number(vpRow?.c ?? 0);

    const referencedAssets = collectStagedReferencedAssets(stagingDb);

    stagingDb.close();
    stagingDb = null;

    sourceDb.exec("COMMIT;");
    sourceDb.close();
    sourceDb = null;

    // Verify strict 0600 permissions before publish
    const stagedDbStat = fs.statSync(stagingDbPath);
    if ((stagedDbStat.mode & 0o177) !== 0) {
      throw new MindError(
        "CONFLICT",
        `Staged v19 mind.sqlite has unsafe permissions ${(stagedDbStat.mode & 0o777).toString(8)} (expected 0600)`,
        { reason: "unsafe_db_permissions" },
      );
    }

    // Copy optional asset directories (attachments/, blobs/, drive/) without symlinks
    const copiedAssetDirs: string[] = [];
    let copiedAssetFiles = 0;
    for (const assetDirName of ["attachments", "blobs", "drive"] as const) {
      const srcAssetDir = path.join(resolvedSource, assetDirName);
      if (!fs.existsSync(srcAssetDir)) continue;
      const dstAssetDir = path.join(stagingDir, assetDirName);
      copiedAssetFiles += copyDirectoryTreeNoSymlinks(srcAssetDir, dstAssetDir);
      copiedAssetDirs.push(assetDirName);
    }

    // Verify every active entry_blobs, blob digest, and drive_files reference exists in stagingDir
    // as a regular non-symlink file with exact byte size and SHA-256 BEFORE atomic publish.
    verifyStagedReferencedAssets(stagingDir, referencedAssets);

    // Bottom-up recursive fsync of entire staging tree
    fsyncTreeBottomUpLocal(stagingDir);

    // Single-step atomic directory publish into uncontested target path (resolvedInto never
    // appears on disk until it holds the complete, verified, fsynced v19 store).
    // Offline migration is a single-operator quiesced maintenance operation; pure Node.js
    // has no portable renameat2(RENAME_NOREPLACE)/renamex_np(RENAME_EXCL) syscall, so we
    // re-check strict absence immediately before renameSync and map ENOTEMPTY/EEXIST to CONFLICT.
    let destAlreadyExists = false;
    try {
      fs.lstatSync(resolvedInto);
      destAlreadyExists = true;
    } catch (lstatErr) {
      const code = (lstatErr as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        throw lstatErr;
      }
    }
    if (destAlreadyExists) {
      throw new MindError(
        "CONFLICT",
        `Destination directory already exists: ${resolvedInto}`,
        { reason: "target_dir_exists" },
      );
    }

    try {
      fs.renameSync(stagingDir, resolvedInto);
      published = true;
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException)?.code;
      if (code === "ENOTEMPTY" || code === "EEXIST") {
        throw new MindError(
          "CONFLICT",
          `Destination directory already exists: ${resolvedInto}`,
          { reason: "target_dir_exists" },
        );
      }
      throw renameErr;
    }

    fsyncDirStrict(resolvedInto, true);
    fsyncParentChainAfterPublish(parentDir);

    return {
      sourceHomeDir: resolvedSource,
      intoDir: resolvedInto,
      sourceSchemaVersion: sourceMaxV,
      targetSchemaVersion,
      hadLegacyVecItems,
      copiedTables: regularTables.length,
      canonicalRowCounts,
      copiedAssetDirs,
      copiedAssetFiles,
      vecPendingCount,
      migratedAt: nowIso,
    };
  } catch (err) {
    if (err instanceof MindError) throw err;
    throw new MindError(
      "CONFLICT",
      `Offline v18 -> v19 migration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (stagingDb) {
      try {
        stagingDb.close();
      } catch {
        // ignore close failure
      }
    }
    if (sourceDb) {
      try {
        sourceDb.close();
      } catch {
        // ignore close failure
      }
    }
    if (!published && stagingDir) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore staging cleanup failure
      }
    }
    if (sourceLock) {
      sourceLock.release();
    }
  }
}

function parseRestoreVerificationMetaRecord(
  rawJson: string | null,
  legacyAt: string | null,
  legacySha: string | null,
): RestoreVerificationRecord | null {
  let jsonRec: RestoreVerificationRecord | null = null;
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof parsed.verifiedAt === "string" &&
        Number.isFinite(Date.parse(parsed.verifiedAt))
      ) {
        jsonRec = {
          verifiedAt: parsed.verifiedAt.trim(),
          bundleId:
            typeof parsed.bundleId === "string" && parsed.bundleId.trim()
              ? parsed.bundleId.trim()
              : null,
          bundleSha256:
            typeof parsed.bundleSha256 === "string" &&
            parsed.bundleSha256.trim()
              ? parsed.bundleSha256.trim()
              : null,
        };
      }
    } catch {
      jsonRec = null;
    }
  }

  let legacyRec: RestoreVerificationRecord | null = null;
  if (legacyAt && Number.isFinite(Date.parse(legacyAt))) {
    legacyRec = {
      verifiedAt: legacyAt.trim(),
      bundleId: null,
      bundleSha256: legacySha?.trim() || null,
    };
  }

  if (jsonRec && legacyRec) {
    return Date.parse(legacyRec.verifiedAt) > Date.parse(jsonRec.verifiedAt)
      ? legacyRec
      : jsonRec;
  }
  return jsonRec ?? legacyRec;
}

/**
 * Atomically records monotonic restore-verification metadata onto a raw `DatabaseSync`
 * handle (used by both `SqliteDb.recordRestoreVerification` and CLI raw DB flows).
 * Updates `meta['last_restore_verified']`, `meta['last_restore_verified_at']`, and
 * sets/deletes `meta['last_restore_verified_bundle_sha256']` inside one transaction,
 * ignoring delayed reports whose `verifiedAt` is older than or equal to the current record.
 */
export function recordRestoreVerificationOnRawDb(
  rawDb: DatabaseSync,
  input: RecordRestoreVerificationInput,
  opts?: { manageTransaction?: boolean },
): RecordRestoreVerificationResult {
  const verifiedAt =
    typeof input.verifiedAt === "string" ? input.verifiedAt.trim() : "";
  const incomingMs = Date.parse(verifiedAt);
  if (!verifiedAt || !Number.isFinite(incomingMs)) {
    throw new MindError(
      "INVALID_INPUT",
      `verifiedAt must be a valid ISO-8601 timestamp, got "${String(input.verifiedAt)}"`,
    );
  }
  const bundleId =
    typeof input.bundleId === "string" && input.bundleId.trim()
      ? input.bundleId.trim()
      : null;
  const bundleSha256 =
    typeof input.bundleSha256 === "string" && input.bundleSha256.trim()
      ? input.bundleSha256.trim()
      : null;

  const runBody = (): RecordRestoreVerificationResult => {
    const getVal = (key: string): string | null => {
      const row = rawDb
        .prepare(`SELECT value FROM meta WHERE key = ?`)
        .get(key) as { value: string } | undefined;
      return row ? String(row.value) : null;
    };
    const existing = parseRestoreVerificationMetaRecord(
      getVal("last_restore_verified"),
      getVal("last_restore_verified_at"),
      getVal("last_restore_verified_bundle_sha256"),
    );
    if (existing !== null) {
      const existingMs = Date.parse(existing.verifiedAt);
      if (Number.isFinite(existingMs) && incomingMs <= existingMs) {
        return { updated: false, current: existing };
      }
    }
    const next: RestoreVerificationRecord = {
      verifiedAt,
      bundleId,
      bundleSha256,
    };
    const upsertStmt = rawDb.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    safeRunRawStatement(upsertStmt, "last_restore_verified", JSON.stringify(next));
    safeRunRawStatement(upsertStmt, "last_restore_verified_at", next.verifiedAt);
    if (next.bundleSha256 !== null) {
      safeRunRawStatement(
        upsertStmt,
        "last_restore_verified_bundle_sha256",
        next.bundleSha256,
      );
    } else {
      safeRunRawStatement(
        rawDb.prepare(`DELETE FROM meta WHERE key = ?`),
        "last_restore_verified_bundle_sha256",
      );
    }
    return { updated: true, current: next };
  };

  const manageTx = opts?.manageTransaction !== false;
  if (!manageTx) {
    return runBody();
  }
  rawDb.exec("BEGIN IMMEDIATE;");
  try {
    const result = runBody();
    rawDb.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      rawDb.exec("ROLLBACK;");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

function canonicalizeTargetPath(
  rawPath: string,
  createParentDir: boolean,
): string {
  const resolved = path.resolve(rawPath);
  const parentDir = path.dirname(resolved);
  if (createParentDir) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Check for dangling symlink so symlink-to-nonexistent-sidecar still resolves to its real target
    try {
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink()) {
        const linkTarget = path.resolve(parentDir, fs.readlinkSync(resolved));
        return canonicalizeTargetPath(linkTarget, false);
      }
    } catch {
      // Target does not exist yet
    }
    let realParent = parentDir;
    try {
      realParent = fs.realpathSync(parentDir);
    } catch {
      // Parent directory does not exist yet (only possible when createParentDir === false)
    }
    return path.join(realParent, path.basename(resolved));
  }
}

function validateLikePatternHasLiteral(pattern: string): {
  valid: boolean;
  hasLiteral: boolean;
} {
  let hasLiteral = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      if (i + 1 >= pattern.length) {
        return { valid: false, hasLiteral: false };
      }
      // Escaped literal character (`\%`, `\_`, `\\`, `\x`)
      hasLiteral = true;
      i += 1;
      continue;
    }
    if (ch === "%" || ch === "_") {
      continue;
    }
    hasLiteral = true;
  }
  return { valid: true, hasLiteral };
}

function validateGlobPatternHasLiteral(pattern: string): boolean {
  let hasLiteral = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*" || ch === "?") {
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      if (j < pattern.length && (pattern[j] === "^" || pattern[j] === "!")) {
        j += 1;
      }
      if (j < pattern.length && pattern[j] === "]") {
        j += 1;
      }
      while (j < pattern.length && pattern[j] !== "]") {
        j += 1;
      }
      if (j < pattern.length) {
        i = j;
        continue;
      }
      // Unclosed `[` bracket class is never treated as literal characters
      break;
    }
    hasLiteral = true;
  }
  return hasLiteral;
}

function sleepSyncMs(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function isSqliteBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

const RECORDS_WITH_MALFORMED_PAYLOAD = new WeakSet<LedgerRecord>();

/** Returns true if a mapped LedgerRecord had unparseable or non-object `payload_json`. */
export function hasMalformedRecordPayload(rec: LedgerRecord): boolean {
  return RECORDS_WITH_MALFORMED_PAYLOAD.has(rec);
}

export class SqliteDb implements DbPort {
  private rawDb: DatabaseSync;
  readonly dbPath: string;
  private readonly isReadonly: boolean;
  private readonly wantVec: boolean;
  private readonly db: {
    prepare: DatabaseSync["prepare"];
    exec: DatabaseSync["exec"];
    close: DatabaseSync["close"];
  };
  readonly vecEnabled: boolean;
  private sqliteVecLoaded = false;
  private sqliteVecLoadedForLegacyDrop = false;
  private readonly sqliteVecLoader: (rawDb: DatabaseSync) => void;
  readonly vectorDimensions: number;
  private inTransaction = false;
  private inReadTransaction = false;
  private queryCount = 0;
  private ftsQueryCount = 0;
  private ftsProbeDb: DatabaseSync | null = null;
  private ftsProbeInsertStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private ftsProbeMatchStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private writerLease: StoreWriterLeaseHandle | null = null;
  private pendingCommitEvents: ChangeCommittedEvent[] = [];
  private readonly changeCommittedListeners = new Set<
    (events: ChangeCommittedEvent[]) => void
  >();

  constructor(options: SqliteDbOptions) {
    this.dbPath = options.dbPath;
    this.isReadonly = Boolean(options.readonly);
    this.vectorDimensions = options.vectorDimensions ?? DEFAULT_VECTOR_DIM;
    if (
      !Number.isInteger(this.vectorDimensions) ||
      this.vectorDimensions <= 0
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `vectorDimensions must be a positive integer, got ${this.vectorDimensions}`,
      );
    }

    let openTargetDbPath = options.dbPath;
    if (options.dbPath !== ":memory:") {
      const absDbPath = path.resolve(options.dbPath);
      const rawDir = path.dirname(absDbPath);
      let canonicalDbPath: string;
      let canonicalHomeDir: string;
      const existingDbStat = fs.lstatSync(absDbPath, { throwIfNoEntry: false });
      if (existingDbStat) {
        canonicalDbPath = fs.realpathSync(absDbPath);
        canonicalHomeDir = path.dirname(canonicalDbPath);
      } else if (this.isReadonly) {
        canonicalDbPath = absDbPath;
        canonicalHomeDir = rawDir;
      } else {
        fs.mkdirSync(rawDir, { recursive: true });
        canonicalHomeDir = fs.realpathSync(rawDir);
        canonicalDbPath = path.join(canonicalHomeDir, path.basename(absDbPath));
      }
      openTargetDbPath = canonicalDbPath;
      if (!this.isReadonly && !options.skipWriterLease) {
        this.writerLease = acquireStoreWriterLease({
          homeDir: canonicalHomeDir,
          url: "local://sqlite-db",
        });
      }
    }

    this.wantVec = options.enableVector ?? true;
    this.sqliteVecLoader = options.sqliteVecLoader ?? sqliteVec.load;
    try {
      this.rawDb = this.openRawDbHandle(openTargetDbPath, this.isReadonly);
    } catch (err) {
      if (this.writerLease) {
        this.writerLease.release();
        this.writerLease = null;
      }
      throw err;
    }
    const self = this;
    this.db = {
      prepare(sql: string) {
        const stmt = self.rawDb.prepare(sql);
        const origGet = stmt.get.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        const origRun = stmt.run.bind(stmt);
        const origIterate =
          typeof stmt.iterate === "function" ? stmt.iterate.bind(stmt) : null;
        const isFts = sql.includes("fts_index");
        stmt.get = ((...args: SQLInputValue[]) => {
          self.queryCount += 1;
          if (isFts) self.ftsQueryCount += 1;
          return origGet(...args);
        }) as typeof stmt.get;
        stmt.all = ((...args: SQLInputValue[]) => {
          self.queryCount += 1;
          if (isFts) self.ftsQueryCount += 1;
          return origAll(...args);
        }) as typeof stmt.all;
        if (origIterate) {
          stmt.iterate = ((...args: SQLInputValue[]) => {
            self.queryCount += 1;
            if (isFts) self.ftsQueryCount += 1;
            return origIterate(...args);
          }) as typeof stmt.iterate;
        }
        stmt.run = ((...args: SQLInputValue[]) => {
          self.queryCount += 1;
          // SQLite FTS5 internal shadow tables (fts_index_data) use 64-bit
          // composite block rowids >= 2^53. Because sqlite3_last_insert_rowid()
          // is connection-wide, any FTS5 write or subsequent DELETE/UPDATE on
          // the same connection crashes node:sqlite with ERR_OUT_OF_RANGE unless
          // run() reads BigInts and safely narrows values within JS safe range.
          const canToggleBigInts = typeof stmt.setReadBigInts === "function";
          if (canToggleBigInts) stmt.setReadBigInts(true);
          try {
            const res = origRun(...args);
            const rawChanges = res.changes;
            const rawRowid = res.lastInsertRowid;
            const changes =
              typeof rawChanges === "bigint" &&
              rawChanges >= -9007199254740991n &&
              rawChanges <= 9007199254740991n
                ? Number(rawChanges)
                : rawChanges;
            const lastInsertRowid =
              typeof rawRowid === "bigint" &&
              rawRowid >= -9007199254740991n &&
              rawRowid <= 9007199254740991n
                ? Number(rawRowid)
                : rawRowid;
            return { changes, lastInsertRowid };
          } finally {
            if (canToggleBigInts) stmt.setReadBigInts(false);
          }
        }) as typeof stmt.run;
        return stmt;
      },
      exec(sql: string) {
        return self.rawDb.exec(sql);
      },
      close() {
        return self.rawDb.close();
      },
    };

    try {
      this.configureOpenConnection();
      // v19 stores normalized Float32 BLOBs in `vec_embeddings`; portable JS L2 distance works
      // even when native `sqlite-vec` cannot be loaded at runtime.
      this.vecEnabled = this.wantVec;
      if (this.isReadonly) {
        this.assertMinSqliteVersion(3, 43);
        this.assertSchemaCompatible(CURRENT_SCHEMA_VERSION);
      } else {
        this.initSchema();
        this.ensureFtsBodyVersionCurrent();
      }
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close failure on aborted init
      }
      if (this.writerLease) {
        this.writerLease.release();
        this.writerLease = null;
      }
      throw err;
    }
  }

  private openRawDbHandle(dbPath: string, readOnly = false): DatabaseSync {
    const rawDb = new DatabaseSync(dbPath, {
      allowExtension: true,
      ...(readOnly ? { readOnly: true } : {}),
    });
    // Register deterministic Unicode-aware normalizer matching TS `normalizeObjectTagKey`
    // (SQLite's built-in LOWER() is ASCII-only).
    rawDb.function(
      "unicode_lower",
      { deterministic: true },
      (v: SQLInputValue) =>
        v == null ? null : String(v).trim().normalize("NFC").toLowerCase(),
    );
    registerMeruIsoMsFunction(rawDb);
    return rawDb;
  }

  private configureOpenConnection(): void {
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    if (!this.isReadonly) {
      this.execPragmaWithBusyRetry("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (!this.isReadonly) {
      this.db.exec("PRAGMA secure_delete = ON;");
    }

    let loadedVec = false;
    if (this.wantVec) {
      try {
        this.sqliteVecLoader(this.rawDb);
        loadedVec = true;
      } catch {
        loadedVec = false;
      }
    }
    try {
      this.rawDb.enableLoadExtension(false);
    } catch {
      // ignore if unsupported
    }
    this.sqliteVecLoaded = loadedVec;
    this.sqliteVecLoadedForLegacyDrop = loadedVec;
  }

  get isSqliteVecLoaded(): boolean {
    return this.sqliteVecLoaded;
  }

  getQueryCount(): number {
    return this.queryCount;
  }

  resetQueryCount(): void {
    this.queryCount = 0;
  }

  getFtsQueryCount(): number {
    return this.ftsQueryCount;
  }

  resetFtsQueryCount(): void {
    this.ftsQueryCount = 0;
  }

  private execPragmaWithBusyRetry(sql: string, maxAttempts = 25): void {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        this.db.exec(sql);
        return;
      } catch (err) {
        if (!isSqliteBusyError(err) || attempt === maxAttempts) {
          throw err;
        }
        sleepSyncMs(5 + Math.floor(Math.random() * 20));
      }
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    return rows.some((r) => String(r.name) === column);
  }

  private ensureColumn(
    table: string,
    column: string,
    definition: string,
  ): void {
    if (!this.hasColumn(table, column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE name = ? LIMIT 1`)
      .get(name) as { ok: number } | undefined;
    return Boolean(row);
  }

  private listLegacyVecItemsObjects(): string[] {
    const rows = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => String(r.name));
  }

  private tryLoadSqliteVecForLegacyDrop(): { ok: true } | { ok: false; message: string } {
    if (this.sqliteVecLoaded || this.sqliteVecLoadedForLegacyDrop) {
      return { ok: true };
    }
    let enabledExt = false;
    try {
      try {
        this.rawDb.enableLoadExtension(true);
        enabledExt = true;
      } catch {
        // ignore if enableLoadExtension is unavailable
      }
      this.sqliteVecLoader(this.rawDb);
      this.sqliteVecLoadedForLegacyDrop = true;
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (enabledExt) {
        try {
          this.rawDb.enableLoadExtension(false);
        } catch {
          // ignore
        }
      }
    }
  }

  private migrateAndDropLegacyVecItems(nowIso: string): void {
    const legacyTables = this.listLegacyVecItemsObjects();
    if (legacyTables.length === 0) return;

    const hasVecItemsVirtual = legacyTables.includes("vec_items");
    if (hasVecItemsVirtual && !this.sqliteVecLoaded && !this.sqliteVecLoadedForLegacyDrop) {
      const loaded = this.tryLoadSqliteVecForLegacyDrop();
      if (!loaded.ok) {
        throw new MindError(
          "CONFLICT",
          "Cannot drop legacy vec_items without native sqlite-vec during automatic open; run offline migration into a new directory first.",
          {
            reason: "v18_vec_items_requires_offline_migration",
            try: "meru-mind admin migrate --home <v18_store_dir> --into <new_v19_store_dir>",
            loaderError: loaded.message,
          },
        );
      }
    }

    // Legacy `vec_items` carried no model identity or L2-norm guarantee; never strand rows
    // under a fake "default" model label. Re-enqueue ALL history-searchable canonical items
    // (`active` + `superseded` records/distillations, non-archived seabed) with their canonical
    // status so `sync-embeddings` rebuilds verified vectors under the configured model.
    enqueueHistorySearchableCanonicalItemsOnDb(this.rawDb, nowIso);

    if (hasVecItemsVirtual) {
      this.db.exec(`DROP TABLE IF EXISTS vec_items;`);
    }

    const leftover = this.listLegacyVecItemsObjects();
    if (leftover.length > 0) {
      throw new MindError(
        "CONFLICT",
        `Failed to remove legacy vec_items tables cleanly during v19 migration; leftover objects: ${leftover.join(", ")}`,
      );
    }
  }

  private assertMinSqliteVersion(minMajor: number, minMinor: number): void {
    const row = this.db
      .prepare(`SELECT sqlite_version() AS v`)
      .get() as { v: string } | undefined;
    const raw = String(row?.v ?? "0.0.0");
    const parts = raw.split(".").map((p) => Number.parseInt(p, 10) || 0);
    const major = parts[0] ?? 0;
    const minor = parts[1] ?? 0;
    if (major < minMajor || (major === minMajor && minor < minMinor)) {
      throw new MindError(
        "INVALID_INPUT",
        `SQLite >= ${minMajor}.${minMinor}.0 is required for contentless_delete FTS5; got ${raw}`,
      );
    }
  }

  /**
   * Creates an atomic, durable, self-contained SQLite backup snapshot using VACUUM INTO
   * via a private sibling staging file + fsync + atomic publish.
   * Refuses destinations resolving to the active database or its -wal/-shm sidecars,
   * and NEVER unlinks the destination before VACUUM INTO succeeds.
   */
  vacuumInto(destPath: string, opts?: { noOverwrite?: boolean }): void {
    if (typeof destPath !== "string" || !destPath.trim()) {
      throw new MindError(
        "INVALID_INPUT",
        "vacuumInto destination path must be a non-empty string",
      );
    }
    const resolved = path.resolve(destPath);
    const parentDir = path.dirname(resolved);
    ensureDirDurable(parentDir);

    try {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) {
        throw new MindError(
          "INVALID_INPUT",
          `vacuumInto destination "${destPath}" is a directory`,
        );
      }
    } catch (err) {
      if (err instanceof MindError) throw err;
    }

    const canonicalDest = canonicalizeTargetPath(resolved, true);
    if (this.dbPath !== ":memory:") {
      const canonicalDb = canonicalizeTargetPath(this.dbPath, false);
      const forbidden = new Set<string>([
        canonicalDb,
        `${canonicalDb}-wal`,
        `${canonicalDb}-shm`,
        canonicalizeTargetPath(`${this.dbPath}-wal`, false),
        canonicalizeTargetPath(`${this.dbPath}-shm`, false),
      ]);
      if (forbidden.has(canonicalDest)) {
        throw new MindError(
          "INVALID_INPUT",
          `Refusing to VACUUM INTO active SQLite database or sidecar file "${destPath}"`,
        );
      }
    }

    if (opts?.noOverwrite && fs.existsSync(resolved)) {
      throw new MindError(
        "CONFLICT",
        `Refusing to overwrite existing destination "${destPath}"`,
      );
    }

    const stagingPath = path.join(
      parentDir,
      `.meru-vacuum-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.sqlite`,
    );
    let published = false;
    try {
      const escaped = stagingPath.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}';`);
      const st = fs.statSync(stagingPath);
      if (!st.isFile() || st.size <= 0) {
        throw new MindError(
          "CONFLICT",
          `VACUUM INTO produced an empty snapshot at ${stagingPath}`,
        );
      }
      fsyncFileStrict(stagingPath);
      if (opts?.noOverwrite) {
        try {
          fs.linkSync(stagingPath, resolved);
          published = true;
        } catch (linkErr) {
          const code = (linkErr as NodeJS.ErrnoException)?.code;
          if (code === "EEXIST") {
            throw new MindError(
              "CONFLICT",
              `Refusing to overwrite existing destination "${destPath}"`,
            );
          }
          throw linkErr;
        }
        try {
          fs.unlinkSync(stagingPath);
        } catch {
          // best-effort cleanup of linked staging name
        }
      } else {
        fs.renameSync(stagingPath, resolved);
        published = true;
      }
      fsyncParentChainAfterPublish(parentDir);
    } finally {
      if (!published) {
        try {
          if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
        } catch {
          // ignore staging cleanup failure
        }
      }
    }
  }

  private assertSchemaCompatible(latestVersion: number): void {
    const tbl = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
      )
      .get() as { name: string } | undefined;
    if (!tbl) return;
    const row = this.db
      .prepare(`SELECT MAX(version) AS max_v FROM schema_migrations`)
      .get() as { max_v: number | null } | undefined;
    const maxV = Number(row?.max_v ?? 0);
    if (maxV > latestVersion) {
      throw new MindError(
        "INVALID_INPUT",
        `Database schema version v${maxV} is newer than this meru-mind binary supports (max v${latestVersion}). Upgrade meru-mind or restore a compatible backup.`,
      );
    }
  }

  private maybeBackupBeforeMigration(latestVersion: number): void {
    if (this.dbPath === ":memory:") return;
    const tbl = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
      )
      .get() as { name: string } | undefined;
    if (!tbl) return;
    const row = this.db
      .prepare(`SELECT MAX(version) AS max_v FROM schema_migrations`)
      .get() as { max_v: number | null } | undefined;
    const maxV = Number(row?.max_v ?? 0);
    if (maxV > 0 && maxV < latestVersion) {
      const backupDir = path.join(path.dirname(this.dbPath), "backups");
      const prefix = `pre-v${latestVersion}-from-v${maxV}-`;
      let stagingPath: string | null = null;
      let published = false;
      try {
        const homeRoot = path.dirname(path.resolve(this.dbPath));
        ensureDirDurable(backupDir, 0o700, homeRoot);
        const suffix = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
        stagingPath = path.join(backupDir, `.meru-premig-${suffix}.sqlite`);
        const finalPath = path.join(backupDir, `${prefix}${suffix}.sqlite`);
        const escaped = stagingPath.replace(/'/g, "''");
        this.db.exec(`VACUUM INTO '${escaped}';`);

        const st = fs.statSync(stagingPath);
        if (!st.isFile() || st.size <= 0) {
          throw new Error("VACUUM INTO produced an empty pre-migration snapshot");
        }

        // Verify staged pre-migration snapshot integrity and source schema version before publishing
        const verifyDb = new DatabaseSync(stagingPath, { readOnly: true });
        try {
          const qcRows = verifyDb
            .prepare(`PRAGMA quick_check;`)
            .all() as Array<{ quick_check: string }>;
          if (
            qcRows.length !== 1 ||
            String(qcRows[0]?.quick_check) !== "ok"
          ) {
            throw new Error(
              `PRAGMA quick_check failed: ${qcRows.map((r) => r.quick_check).join("; ") || "empty"}`,
            );
          }
          const verRow = verifyDb
            .prepare(`SELECT MAX(version) AS max_v FROM schema_migrations`)
            .get() as { max_v: number | null } | undefined;
          const snapMaxV = Number(verRow?.max_v ?? -1);
          if (snapMaxV !== maxV) {
            throw new Error(
              `Snapshot schema version mismatch: expected v${maxV}, got v${snapMaxV}`,
            );
          }
        } finally {
          verifyDb.close();
        }

        fsyncFileStrict(stagingPath);
        fs.renameSync(stagingPath, finalPath);
        published = true;
        fsyncParentChainAfterPublish(backupDir, homeRoot);
      } catch (err) {
        if (stagingPath && !published) {
          try {
            if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
          } catch {
            // ignore partial staging cleanup failure
          }
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        throw new MindError(
          "INVALID_INPUT",
          `Pre-migration backup failed before migrating v${maxV} -> v${latestVersion}: ${errMsg}`,
        );
      }
    }
  }

  private initSchema(): void {
    this.assertMinSqliteVersion(3, 43);
    this.assertSchemaCompatible(CURRENT_SCHEMA_VERSION);
    const legacyVecPre = this.listLegacyVecItemsObjects();
    if (
      legacyVecPre.includes("vec_items") &&
      !this.sqliteVecLoaded &&
      !this.sqliteVecLoadedForLegacyDrop
    ) {
      const loaded = this.tryLoadSqliteVecForLegacyDrop();
      if (!loaded.ok) {
        // NEVER perform automatic in-place file replacement during `new SqliteDb(...)`.
        // Refuse cleanly and instruct the operator to run offline migration into a new directory.
        throw new MindError(
          "CONFLICT",
          "Cannot drop legacy vec_items without native sqlite-vec during automatic open; run offline migration into a new directory first.",
          {
            reason: "v18_vec_items_requires_offline_migration",
            try: "meru-mind admin migrate --home <v18_store_dir> --into <new_v19_store_dir>",
            loaderError: loaded.message,
          },
        );
      }
    }
    this.maybeBackupBeforeMigration(CURRENT_SCHEMA_VERSION);
    let reclaimedVecPendingText = false;
    this.transaction(() => {
      const now = new Date().toISOString();

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO meta (key, value) VALUES ('change_log_generation', '1')`,
        )
        .run();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO meta (key, value) VALUES ('retrieval_rev', '1')`,
        )
        .run();

      const applied = new Set<number>(
        (
          this.db
            .prepare(`SELECT version FROM schema_migrations`)
            .all() as Array<{ version: number }>
        ).map((r) => Number(r.version)),
      );

      // Migration v1: V0.1 baseline schema
      if (!applied.has(1)) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS orgs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            is_personal_root INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS realms (
            id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            parent_id TEXT REFERENCES realms(id),
            slug TEXT NOT NULL,
            path TEXT NOT NULL,
            name TEXT NOT NULL,
            archived_at TEXT,
            created_at TEXT NOT NULL,
            UNIQUE(org_id, path)
          );
          CREATE INDEX IF NOT EXISTS idx_realms_org_parent ON realms(org_id, parent_id);

          CREATE TABLE IF NOT EXISTS realm_mounts (
            id TEXT PRIMARY KEY,
            viewer_realm_id TEXT NOT NULL REFERENCES realms(id),
            target_realm_id TEXT NOT NULL REFERENCES realms(id),
            scope TEXT NOT NULL,
            mounted_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(viewer_realm_id, target_realm_id)
          );
          CREATE INDEX IF NOT EXISTS idx_mounts_viewer ON realm_mounts(viewer_realm_id);

          CREATE TABLE IF NOT EXISTS seabed_entries (
            id TEXT PRIMARY KEY,
            realm_id TEXT NOT NULL REFERENCES realms(id),
            topic_id TEXT,
            kind TEXT NOT NULL,
            author_id TEXT NOT NULL,
            author_kind TEXT NOT NULL,
            author_family TEXT,
            text TEXT NOT NULL,
            blob_sha256 TEXT,
            source_ref TEXT,
            metadata_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_seabed_realm_time ON seabed_entries(realm_id, created_at DESC);

          CREATE TABLE IF NOT EXISTS records (
            id TEXT PRIMARY KEY,
            realm_id TEXT NOT NULL REFERENCES realms(id),
            thing_id TEXT,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            supersedes_id TEXT REFERENCES records(id),
            superseded_by_id TEXT REFERENCES records(id),
            author_id TEXT NOT NULL,
            author_kind TEXT NOT NULL,
            author_family TEXT,
            title TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            refs_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_records_realm_kind_status ON records(realm_id, kind, status, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_records_thing ON records(thing_id, created_at ASC);

          CREATE TABLE IF NOT EXISTS distillations (
            id TEXT PRIMARY KEY,
            realm_id TEXT NOT NULL REFERENCES realms(id),
            layer TEXT NOT NULL,
            period_key TEXT NOT NULL,
            status TEXT NOT NULL,
            hard_facts_json TEXT NOT NULL,
            narrative_md TEXT NOT NULL,
            source_ids_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_distill_realm_layer ON distillations(realm_id, layer, status, created_at DESC);

          CREATE TABLE IF NOT EXISTS drive_files (
            realm_id TEXT NOT NULL REFERENCES realms(id),
            rel_path TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            version INTEGER NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (realm_id, rel_path)
          );

          CREATE VIRTUAL TABLE IF NOT EXISTS fts_index USING fts5(
            item_id UNINDEXED,
            source_type UNINDEXED,
            realm_id UNINDEXED,
            status UNINDEXED,
            title,
            body,
            tokenize = 'unicode61'
          );

          CREATE TABLE IF NOT EXISTS vec_pending (
            item_id TEXT PRIMARY KEY,
            source_type TEXT NOT NULL,
            realm_id TEXT NOT NULL,
            status TEXT NOT NULL,
            text TEXT NOT NULL
          );
        `);

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'v0.1_baseline', ?)`,
          )
          .run(now);
      }

      // Migration v2: V0.2a Slice 1a (org policy, provenance/sensitivity/redaction columns,
      // idempotency_keys, change_log, redacted_blocklist, vec_pending rebuild + re-enqueue)
      if (!applied.has(2)) {
        // 1. orgs.policy: nullable column, existing V0.1 orgs backfilled to 'tree'
        this.ensureColumn("orgs", "policy", "TEXT");
        this.db.exec(`UPDATE orgs SET policy = 'tree' WHERE policy IS NULL;`);

        // 2. seabed_entries incremental columns + backfills + indexes
        this.ensureColumn("seabed_entries", "org_id", "TEXT");
        this.ensureColumn("seabed_entries", "occurred_at", "TEXT");
        this.ensureColumn("seabed_entries", "origin_session_id", "TEXT");
        this.ensureColumn(
          "seabed_entries",
          "sensitivity",
          "TEXT NOT NULL DEFAULT 'internal'",
        );
        this.ensureColumn("seabed_entries", "redacted_at", "TEXT");
        this.ensureColumn("seabed_entries", "redacted_by", "TEXT");
        this.ensureColumn("seabed_entries", "redacted_reason", "TEXT");

        this.db.exec(`
          UPDATE seabed_entries
          SET org_id = (SELECT realms.org_id FROM realms WHERE realms.id = seabed_entries.realm_id)
          WHERE org_id IS NULL;
          UPDATE seabed_entries
          SET occurred_at = created_at
          WHERE occurred_at IS NULL;
          CREATE INDEX IF NOT EXISTS idx_seabed_org ON seabed_entries(org_id, occurred_at DESC);
          CREATE INDEX IF NOT EXISTS idx_seabed_realm_occurred ON seabed_entries(realm_id, occurred_at DESC);
        `);

        // 3. records incremental columns + backfills + indexes
        this.ensureColumn("records", "org_id", "TEXT");
        this.ensureColumn("records", "occurred_at", "TEXT");
        this.ensureColumn("records", "origin_session_id", "TEXT");
        this.ensureColumn(
          "records",
          "sensitivity",
          "TEXT NOT NULL DEFAULT 'internal'",
        );
        this.ensureColumn("records", "redacted_at", "TEXT");
        this.ensureColumn("records", "redacted_by", "TEXT");
        this.ensureColumn("records", "redacted_reason", "TEXT");
        this.ensureColumn(
          "records",
          "confirmed_by_human",
          "INTEGER NOT NULL DEFAULT 0",
        );
        this.ensureColumn("records", "ext_kind", "TEXT");

        this.db.exec(`
          UPDATE records
          SET org_id = (SELECT realms.org_id FROM realms WHERE realms.id = records.realm_id)
          WHERE org_id IS NULL;
          UPDATE records
          SET occurred_at = created_at
          WHERE occurred_at IS NULL;
          UPDATE records
          SET confirmed_by_human = 1
          WHERE author_kind = 'human' AND confirmed_by_human = 0;
          CREATE INDEX IF NOT EXISTS idx_records_org ON records(org_id, occurred_at DESC);
          CREATE INDEX IF NOT EXISTS idx_records_realm_occurred ON records(realm_id, occurred_at DESC);
        `);

        // 4. idempotency_keys, change_log, redacted_blocklist
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS idempotency_keys (
            org_id TEXT NOT NULL,
            key TEXT NOT NULL,
            target_table TEXT NOT NULL,
            target_id TEXT NOT NULL,
            realm_id TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (org_id, key)
          );

          CREATE TABLE IF NOT EXISTS change_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            generation INTEGER NOT NULL,
            org_id TEXT NOT NULL,
            realm_id TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            op TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_change_log_org_seq ON change_log(org_id, seq ASC);

          CREATE TABLE IF NOT EXISTS redacted_blocklist (
            org_id TEXT NOT NULL,
            source_ref TEXT NOT NULL,
            content_sha256 TEXT NOT NULL,
            reason TEXT,
            redacted_at TEXT NOT NULL,
            PRIMARY KEY (org_id, source_ref, content_sha256)
          );
        `);

        // 5. Explicit vec_pending rebuild + C2 re-enqueue all non-secret, non-redacted entries missing from vec_items
        this.db.exec(`
          DROP TABLE IF EXISTS vec_pending;
          CREATE TABLE vec_pending (
            item_id TEXT PRIMARY KEY,
            source_type TEXT NOT NULL,
            org_id TEXT NOT NULL,
            realm_id TEXT NOT NULL,
            status TEXT NOT NULL,
            text TEXT NOT NULL,
            queued_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_vec_pending_queued ON vec_pending(queued_at ASC, item_id ASC);
        `);

        const existingVecIds = new Set<string>();
        if (this.vecEnabled && this.tableExists("vec_items")) {
          const vecRows = this.db
            .prepare(`SELECT item_id FROM vec_items`)
            .all() as Array<{ item_id: string }>;
          for (const vr of vecRows) {
            existingVecIds.add(String(vr.item_id));
          }
        }

        const insertPendingStmt = this.db.prepare(
          `INSERT OR REPLACE INTO vec_pending
           (item_id, source_type, org_id, realm_id, status, text, queued_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        const recRows = this.db
          .prepare(
            `SELECT id, org_id, realm_id, status, title, payload_json
             FROM records
             WHERE redacted_at IS NULL AND sensitivity != 'secret' AND status != 'retracted'`,
          )
          .all() as Array<{
          id: string;
          org_id: string;
          realm_id: string;
          status: string;
          title: string;
          payload_json: string;
        }>;
        for (const r of recRows) {
          if (existingVecIds.has(r.id)) continue;
          let payloadText = "";
          try {
            const parsed = JSON.parse(String(r.payload_json)) as Record<
              string,
              unknown
            >;
            payloadText = Object.entries(parsed)
              .map(
                ([k, v]) =>
                  `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
              )
              .join("\n");
          } catch {
            payloadText = "";
          }
          const embedText = `${r.title}\n${payloadText}`.trim();
          if (!embedText) continue;
          insertPendingStmt.run(
            r.id,
            "record",
            r.org_id,
            r.realm_id,
            r.status,
            embedText,
            now,
          );
        }

        const seaRows = this.db
          .prepare(
            `SELECT id, org_id, realm_id, topic_id, kind, text
             FROM seabed_entries
             WHERE redacted_at IS NULL AND sensitivity != 'secret'`,
          )
          .all() as Array<{
          id: string;
          org_id: string;
          realm_id: string;
          topic_id: string | null;
          kind: string;
          text: string;
        }>;
        for (const s of seaRows) {
          if (existingVecIds.has(s.id)) continue;
          const title = `${s.kind}:${s.topic_id ?? s.realm_id}`;
          const embedText = `${title}\n${s.text}`.trim();
          if (!embedText) continue;
          insertPendingStmt.run(
            s.id,
            "seabed",
            s.org_id,
            s.realm_id,
            "evidence",
            embedText,
            now,
          );
        }

        const distRows = this.db
          .prepare(
            `SELECT d.id, r.org_id, d.realm_id, d.layer, d.period_key, d.status, d.narrative_md
             FROM distillations d
             JOIN realms r ON r.id = d.realm_id
             WHERE d.status != 'retracted'`,
          )
          .all() as Array<{
          id: string;
          org_id: string;
          realm_id: string;
          layer: string;
          period_key: string;
          status: string;
          narrative_md: string;
        }>;
        for (const d of distRows) {
          if (existingVecIds.has(d.id)) continue;
          const embedText =
            `${d.layer}:${d.period_key}\n${d.narrative_md}`.trim();
          if (!embedText) continue;
          insertPendingStmt.run(
            d.id,
            "distillation",
            d.org_id,
            d.realm_id,
            d.status,
            embedText,
            now,
          );
        }

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'v0.2a_slice1a', ?)`,
          )
          .run(now);
      }

      // Migration v3: V0.2a Slice 2a (objects single-parent tree, entry_objects, resource_tags,
      // records.external_ref for reusing kind='thing', records.source_ref for fast chain-head lookup)
      if (!applied.has(3)) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS objects (
            id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            parent_object_id TEXT REFERENCES objects(id),
            realm_id TEXT NOT NULL REFERENCES realms(id),
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_objects_org_realm ON objects(org_id, realm_id);
          CREATE INDEX IF NOT EXISTS idx_objects_org_parent ON objects(org_id, parent_object_id);

          CREATE TABLE IF NOT EXISTS entry_objects (
            entry_id TEXT NOT NULL,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
            PRIMARY KEY (entry_id, object_id)
          );
          CREATE INDEX IF NOT EXISTS idx_entry_objects_org_object ON entry_objects(org_id, object_id);

          CREATE TABLE IF NOT EXISTS resource_tags (
            entry_id TEXT NOT NULL,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            tag TEXT NOT NULL,
            PRIMARY KEY (entry_id, tag)
          );
          CREATE INDEX IF NOT EXISTS idx_resource_tags_org_tag ON resource_tags(org_id, tag);
        `);

        this.ensureColumn("records", "external_ref", "TEXT");
        this.ensureColumn("records", "source_ref", "TEXT");

        const hasSourceRefsJson = this.hasColumn("records", "source_refs_json");
        const backfillRows = this.db
          .prepare(
            hasSourceRefsJson
              ? `SELECT id, payload_json, source_refs_json FROM records WHERE source_ref IS NULL OR external_ref IS NULL`
              : `SELECT id, payload_json FROM records WHERE source_ref IS NULL OR external_ref IS NULL`,
          )
          .all() as Array<{
          id: string;
          payload_json: string;
          source_refs_json?: string | null;
        }>;

        const updateBackfill = this.db.prepare(
          `UPDATE records
           SET source_ref = COALESCE(source_ref, ?),
               external_ref = COALESCE(external_ref, ?)
           WHERE id = ?`,
        );

        for (const row of backfillRows) {
          let sourceRef: string | null = null;
          let externalRef: string | null = null;

          if (hasSourceRefsJson && row.source_refs_json) {
            try {
              const arr = JSON.parse(String(row.source_refs_json)) as unknown;
              if (
                Array.isArray(arr) &&
                typeof arr[0] === "string" &&
                arr[0].trim()
              ) {
                sourceRef = arr[0].trim();
              }
            } catch {
              // ignore malformed json
            }
          }

          try {
            const payload = JSON.parse(String(row.payload_json)) as Record<
              string,
              unknown
            >;
            if (!sourceRef) {
              if (
                typeof payload.sourceRef === "string" &&
                payload.sourceRef.trim()
              ) {
                sourceRef = payload.sourceRef.trim();
              } else if (
                typeof payload.source_ref === "string" &&
                payload.source_ref.trim()
              ) {
                sourceRef = payload.source_ref.trim();
              } else if (
                Array.isArray(payload.sourceRefs) &&
                typeof payload.sourceRefs[0] === "string" &&
                payload.sourceRefs[0].trim()
              ) {
                sourceRef = payload.sourceRefs[0].trim();
              }
            }
            if (
              typeof payload.externalRef === "string" &&
              payload.externalRef.trim()
            ) {
              externalRef = payload.externalRef.trim();
            } else if (
              typeof payload.external_ref === "string" &&
              payload.external_ref.trim()
            ) {
              externalRef = payload.external_ref.trim();
            }
          } catch {
            // ignore malformed payload_json
          }

          if (sourceRef !== null || externalRef !== null) {
            updateBackfill.run(sourceRef, externalRef, row.id);
          }
        }

        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_records_org_external_ref ON records(org_id, external_ref);
          CREATE INDEX IF NOT EXISTS idx_records_org_source_ref_status ON records(org_id, source_ref, status);
        `);

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, 'v0.2a_slice2a', ?)`,
          )
          .run(now);
      }

      // Migration v4: V0.2a-Polish (multi-predecessor supersedes_ids_json + nullable occurred_at expression indexes)
      // Explicit legacy note: migration v2's one-time backfill (`SET occurred_at = created_at WHERE occurred_at IS NULL`)
      // on pre-v2 databases is NOT rolled back because historical timestamps cannot be distinguished from backfilled ones;
      // benchmark databases must be freshly re-imported from source.
      if (!applied.has(4)) {
        this.ensureColumn("records", "supersedes_ids_json", "TEXT");
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_records_realm_occ_nulls
            ON records(realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC);
          CREATE INDEX IF NOT EXISTS idx_seabed_realm_occ_nulls
            ON seabed_entries(realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC);
        `);
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (4, 'v0.2a_polish', ?)`,
          )
          .run(now);
      }

      // Migration v5: V0.2a-Surface (global content-hash blocklist index for O(1) write-path enforcement)
      if (!applied.has(5)) {
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_redacted_blocklist_org_sha
            ON redacted_blocklist(org_id, content_sha256);
        `);
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (5, 'v0.2a_surface', ?)`,
          )
          .run(now);
      }

      // Migration v6: V0.2a-Perf (fts_docs metadata side-table + contentless_delete CJK-bigram FTS5
      // + partial covering indexes + streaming keyset-batched backfill)
      if (!applied.has(6)) {
        this.assertMinSqliteVersion(3, 43);

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS fts_docs (
            docid INTEGER PRIMARY KEY AUTOINCREMENT,
            item_id TEXT NOT NULL UNIQUE,
            org_id TEXT NOT NULL,
            source_type TEXT NOT NULL,
            realm_id TEXT NOT NULL,
            status TEXT NOT NULL,
            kind TEXT NOT NULL,
            occurred_at TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_fts_docs_realm_type_status
            ON fts_docs(realm_id, source_type, status);
          CREATE INDEX IF NOT EXISTS idx_fts_docs_org
            ON fts_docs(org_id);
          DELETE FROM fts_docs;

          DROP TABLE IF EXISTS fts_index;
          CREATE VIRTUAL TABLE fts_index USING fts5(
            title,
            body,
            content='',
            contentless_delete=1,
            tokenize='unicode61'
          );
          INSERT INTO fts_index(fts_index, rank) VALUES('secure-delete', 1);

          CREATE INDEX IF NOT EXISTS idx_records_live_ls ON records(
            realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, status, redacted_at
          ) WHERE status = 'active' AND redacted_at IS NULL AND sensitivity != 'secret';

          CREATE INDEX IF NOT EXISTS idx_records_live_counts ON records(
            realm_id, kind, sensitivity, status, redacted_at
          ) WHERE status = 'active' AND redacted_at IS NULL AND sensitivity != 'secret';

          CREATE INDEX IF NOT EXISTS idx_seabed_live_ls ON seabed_entries(
            realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, redacted_at
          ) WHERE redacted_at IS NULL AND sensitivity != 'secret';
        `);

        const BATCH = 500;
        const insertDocStmt = this.db.prepare(
          `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertFtsStmt = this.db.prepare(
          `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
        );

        // 1) Stream records via keyset pagination (WHERE id > ? ORDER BY id ASC LIMIT 500)
        const selectRecBatch = this.db.prepare(
          `SELECT r.id, COALESCE(r.org_id, rl.org_id, '') AS org_id, r.realm_id, r.status, r.kind, r.occurred_at, r.title, r.payload_json
           FROM records r
           LEFT JOIN realms rl ON rl.id = r.realm_id
           WHERE r.id > ? AND r.sensitivity != 'secret' AND r.status != 'retracted' AND r.redacted_at IS NULL
           ORDER BY r.id ASC
           LIMIT ?`,
        );
        let lastRecId = "";
        while (true) {
          const rows = selectRecBatch.all(lastRecId, BATCH) as Array<{
            id: string;
            org_id: string;
            realm_id: string;
            status: string;
            kind: string;
            occurred_at: string | null;
            title: string;
            payload_json: string;
          }>;
          if (rows.length === 0) break;
          for (const r of rows) {
            let payload: Record<string, unknown> = {};
            try {
              payload = JSON.parse(String(r.payload_json)) as Record<
                string,
                unknown
              >;
            } catch {
              payload = {};
            }
            const body = buildRecordFtsBody(payload);
            const info = insertDocStmt.run(
              r.id,
              String(r.org_id ?? ""),
              "record",
              r.realm_id,
              r.status,
              r.kind,
              r.occurred_at == null ? null : String(r.occurred_at),
            );
            insertFtsStmt.run(
              Number(info.lastInsertRowid),
              normalizeForFts(String(r.title)),
              normalizeForFts(body),
            );
          }
          lastRecId = String(rows[rows.length - 1]!.id);
          if (rows.length < BATCH) break;
        }

        // 2) Stream seabed_entries via keyset pagination
        const selectSeaBatch = this.db.prepare(
          `SELECT s.id, COALESCE(s.org_id, rl.org_id, '') AS org_id, s.realm_id, s.kind, s.topic_id, s.occurred_at, s.text
           FROM seabed_entries s
           LEFT JOIN realms rl ON rl.id = s.realm_id
           WHERE s.id > ? AND s.sensitivity != 'secret' AND s.redacted_at IS NULL
           ORDER BY s.id ASC
           LIMIT ?`,
        );
        let lastSeaId = "";
        while (true) {
          const rows = selectSeaBatch.all(lastSeaId, BATCH) as Array<{
            id: string;
            org_id: string;
            realm_id: string;
            kind: string;
            topic_id: string | null;
            occurred_at: string | null;
            text: string;
          }>;
          if (rows.length === 0) break;
          for (const s of rows) {
            const title = `${s.kind}:${s.topic_id ?? s.realm_id}`;
            const info = insertDocStmt.run(
              s.id,
              String(s.org_id ?? ""),
              "seabed",
              s.realm_id,
              "evidence",
              s.kind,
              s.occurred_at == null ? null : String(s.occurred_at),
            );
            insertFtsStmt.run(
              Number(info.lastInsertRowid),
              normalizeForFts(title),
              normalizeForFts(String(s.text)),
            );
          }
          lastSeaId = String(rows[rows.length - 1]!.id);
          if (rows.length < BATCH) break;
        }

        // 3) Stream distillations via keyset pagination (org_id from realm, kind = layer, occurred_at = created_at)
        const selectDistBatch = this.db.prepare(
          `SELECT d.id, r.org_id, d.realm_id, d.layer, d.period_key, d.status, d.narrative_md, d.created_at
           FROM distillations d
           JOIN realms r ON r.id = d.realm_id
           WHERE d.id > ? AND d.status != 'retracted'
           ORDER BY d.id ASC
           LIMIT ?`,
        );
        let lastDistId = "";
        while (true) {
          const rows = selectDistBatch.all(lastDistId, BATCH) as Array<{
            id: string;
            org_id: string;
            realm_id: string;
            layer: string;
            period_key: string;
            status: string;
            narrative_md: string;
            created_at: string;
          }>;
          if (rows.length === 0) break;
          for (const d of rows) {
            const title = `${d.layer}:${d.period_key}`;
            const info = insertDocStmt.run(
              d.id,
              String(d.org_id ?? ""),
              "distillation",
              d.realm_id,
              d.status,
              d.layer,
              String(d.created_at),
            );
            insertFtsStmt.run(
              Number(info.lastInsertRowid),
              normalizeForFts(title),
              normalizeForFts(String(d.narrative_md)),
            );
          }
          lastDistId = String(rows[rows.length - 1]!.id);
          if (rows.length < BATCH) break;
        }

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (6, 'v0.2a_perf_fts_docs', ?)`,
          )
          .run(now);
      }

      // Migration v7: V0.2a-Causal-Lifecycle (objects state columns + partial inactive index + object_aliases + keyset backfill)
      if (!applied.has(7)) {
        this.ensureColumn(
          "objects",
          "state",
          "TEXT NOT NULL DEFAULT 'active'",
        );
        this.ensureColumn("objects", "state_label", "TEXT");
        this.ensureColumn("objects", "state_since", "TEXT");
        this.ensureColumn("objects", "state_evidence_id", "TEXT");

        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_objects_inactive
            ON objects(org_id, realm_id) WHERE state != 'active';

          CREATE TABLE IF NOT EXISTS object_aliases (
            org_id TEXT NOT NULL,
            object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
            alias TEXT NOT NULL,
            alias_norm TEXT NOT NULL,
            is_name INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (object_id, alias_norm)
          );
          CREATE INDEX IF NOT EXISTS idx_object_aliases_norm
            ON object_aliases(org_id, alias_norm);
        `);

        const BATCH = 500;
        const selectObjBatch = this.db.prepare(
          `SELECT id, org_id, name
           FROM objects
           WHERE id > ?
           ORDER BY id ASC
           LIMIT ?`,
        );
        const insertNameAliasStmt = this.db.prepare(
          `INSERT OR IGNORE INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
           VALUES (?, ?, ?, ?, 1)`,
        );
        let lastObjId = "";
        while (true) {
          const rows = selectObjBatch.all(lastObjId, BATCH) as Array<{
            id: string;
            org_id: string;
            name: string;
          }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            const norm = normalizeAlias(String(row.name));
            if (norm.length > 0) {
              insertNameAliasStmt.run(
                String(row.org_id),
                String(row.id),
                String(row.name),
                norm,
              );
            }
          }
          lastObjId = String(rows[rows.length - 1]!.id);
          if (rows.length < BATCH) break;
        }

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (7, 'v0.2a_causal_object_lifecycle', ?)`,
          )
          .run(now);
      }

      if (!applied.has(8)) {
        const now = new Date().toISOString();
        this.ensureColumn("realms", "scope", "TEXT");
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (8, 'v8_realm_scope', ?)`,
          )
          .run(now);
      }

      // Migration v9: v0.3 Server Auth Tokens, Pump asset_class + topology_version, Outbox cursors & deliveries
      if (!applied.has(9)) {
        const nowV9 = new Date().toISOString();
        this.ensureColumn("change_log", "asset_class", "TEXT");
        this.db.exec(`
          UPDATE change_log
          SET asset_class = CASE
            WHEN entity_type = 'org' THEN 'org'
            WHEN entity_type = 'seabed' THEN 'seabed'
            WHEN entity_type = 'drive' THEN 'drive'
            WHEN entity_type = 'record' AND EXISTS (
              SELECT 1 FROM records r WHERE r.id = change_log.entity_id AND r.kind = 'rule'
            ) THEN 'rule'
            ELSE 'ledger'
          END
          WHERE asset_class IS NULL;

          CREATE INDEX IF NOT EXISTS idx_change_log_org_seq
            ON change_log(org_id, seq);

          INSERT OR IGNORE INTO meta (key, value) VALUES ('topology_version', '1');

          CREATE TABLE IF NOT EXISTS tokens (
            id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            token_hash TEXT NOT NULL UNIQUE,
            actor_id TEXT NOT NULL,
            actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
            actor_family TEXT,
            bound_realm_id TEXT REFERENCES realms(id),
            no_pulse INTEGER NOT NULL DEFAULT 0,
            label TEXT,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            revoked_at TEXT,
            last_used_at TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_tokens_org ON tokens(org_id, revoked_at);

          CREATE TABLE IF NOT EXISTS consumer_cursors (
            consumer TEXT PRIMARY KEY,
            generation INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS deliveries (
            consumer TEXT NOT NULL,
            seq INTEGER NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'succeeded', 'failed', 'dead')),
            attempts INTEGER NOT NULL DEFAULT 0,
            due_at TEXT NOT NULL,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (consumer, seq)
          );
          CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(state, due_at);
        `);
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (9, 'v9_v03_server_tokens_pump_outbox', ?)`,
          )
          .run(nowV9);
      }

      // Migration v10: v0.5 WorkProvider realm bindings (zero task tables in mind-core; config_json env refs only)
      if (!applied.has(10)) {
        const nowV10 = new Date().toISOString();
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS work_bindings (
            org_id TEXT NOT NULL REFERENCES orgs(id),
            realm_id TEXT NOT NULL REFERENCES realms(id),
            provider TEXT NOT NULL,
            config_json TEXT NOT NULL,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (org_id, realm_id)
          );
          CREATE INDEX IF NOT EXISTS idx_work_bindings_org ON work_bindings(org_id);
        `);
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (10, 'v10_v05_work_bindings', ?)`,
          )
          .run(nowV10);
      }

      // Migration v11: v0.5.5 thin pointer-only vec_pending (zero duplicate body text stored in queue)
      if (!applied.has(11)) {
        const nowV11 = new Date().toISOString();
        const cleared = this.db
          .prepare(`UPDATE vec_pending SET text = '' WHERE text != ''`)
          .run();
        if (Number(cleared.changes ?? 0) > 0) {
          reclaimedVecPendingText = true;
        }
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (11, 'v11_v055_vec_pending_thin', ?)`,
          )
          .run(nowV11);
      }

      // Migration v12: v0.6.0 Standard OIDC identities, single-use invites, actor disable, and token expiry
      if (!applied.has(12)) {
        const nowV12 = new Date().toISOString();
        this.ensureColumn("tokens", "expires_at", "TEXT");
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_tokens_org_actor
            ON tokens(org_id, actor_id, revoked_at);

          CREATE TABLE IF NOT EXISTS identities (
            id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            issuer TEXT NOT NULL,
            subject TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
            bound_realm_id TEXT REFERENCES realms(id),
            email TEXT,
            display_name TEXT,
            disabled_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(org_id, issuer, subject)
          );
          CREATE INDEX IF NOT EXISTS idx_identities_org_actor
            ON identities(org_id, actor_id);

          CREATE TABLE IF NOT EXISTS invites (
            id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL REFERENCES orgs(id),
            code_hash TEXT NOT NULL UNIQUE,
            actor_id TEXT NOT NULL,
            actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
            bound_realm_id TEXT REFERENCES realms(id),
            created_by TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            used_at TEXT,
            used_by_issuer TEXT,
            used_by_subject TEXT,
            revoked_at TEXT,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_invites_org
            ON invites(org_id, created_at DESC);

          CREATE TABLE IF NOT EXISTS disabled_actors (
            org_id TEXT NOT NULL REFERENCES orgs(id),
            actor_id TEXT NOT NULL,
            reason TEXT,
            disabled_by TEXT NOT NULL,
            disabled_at TEXT NOT NULL,
            PRIMARY KEY (org_id, actor_id)
          );
        `);
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (12, 'v12_v060_oidc_identities_invites', ?)`,
          )
          .run(nowV12);
      }

      // Migration v13: v0.6.1 actors table (role: admin|member, display_name) + invites.actor_role
      if (!applied.has(13)) {
        const nowV13 = new Date().toISOString();
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS actors (
            org_id TEXT NOT NULL REFERENCES orgs(id),
            actor_id TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
            display_name TEXT,
            created_by TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (org_id, actor_id)
          );
          CREATE INDEX IF NOT EXISTS idx_actors_org_role
            ON actors(org_id, role);
        `);
        this.ensureColumn("invites", "actor_role", "TEXT NOT NULL DEFAULT 'member'");

        // Backfill existing org actors from tokens, identities, and disabled_actors:
        // Any existing non-revoked root-realm human token actor or active root-realm human identity actor
        // receives role='admin' (preserving backward compatibility for existing installs & tests);
        // all other actors receive role='member'. Carry over display_name from identities when present.
        const orgRows = this.db
          .prepare(`SELECT id FROM orgs`)
          .all() as Array<{ id: string }>;
        const insertBackfill = this.db.prepare(
          `INSERT OR IGNORE INTO actors
           (org_id, actor_id, role, display_name, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'migration-v13', ?, ?)`,
        );

        for (const { id: backOrgId } of orgRows) {
          const rootRow =
            (this.db
              .prepare(
                `SELECT id FROM realms WHERE org_id = ? AND path = '/' LIMIT 1`,
              )
              .get(backOrgId) as { id?: string } | undefined) ??
            (this.db
              .prepare(
                `SELECT id FROM realms WHERE org_id = ? ORDER BY created_at ASC LIMIT 1`,
              )
              .get(backOrgId) as { id?: string } | undefined);
          const rootRealmId = rootRow?.id ?? null;

          const actorMap = new Map<
            string,
            { role: ActorRole; displayName: string | null; createdAt: string }
          >();

          const tokenRows = this.db
            .prepare(
              `SELECT actor_id, actor_kind, bound_realm_id, revoked_at, created_at
               FROM tokens WHERE org_id = ? ORDER BY created_at ASC`,
            )
            .all(backOrgId) as Array<{
            actor_id: string;
            actor_kind: string;
            bound_realm_id: string | null;
            revoked_at: string | null;
            created_at: string;
          }>;
          for (const t of tokenRows) {
            const norm = String(t.actor_id).trim().toLowerCase();
            if (!norm) continue;
            const isRootHumanActive =
              t.actor_kind === "human" &&
              t.revoked_at === null &&
              (t.bound_realm_id === null ||
                (rootRealmId !== null && t.bound_realm_id === rootRealmId));
            const cur = actorMap.get(norm);
            if (!cur) {
              actorMap.set(norm, {
                role: isRootHumanActive ? "admin" : "member",
                displayName: null,
                createdAt: String(t.created_at || nowV13),
              });
            } else if (isRootHumanActive) {
              cur.role = "admin";
            }
          }

          const identityRows = this.db
            .prepare(
              `SELECT actor_id, actor_kind, bound_realm_id, display_name, disabled_at, created_at
               FROM identities WHERE org_id = ? ORDER BY updated_at DESC`,
            )
            .all(backOrgId) as Array<{
            actor_id: string;
            actor_kind: string;
            bound_realm_id: string | null;
            display_name: string | null;
            disabled_at: string | null;
            created_at: string;
          }>;
          for (const idRow of identityRows) {
            const norm = String(idRow.actor_id).trim().toLowerCase();
            if (!norm) continue;
            const isRootHumanActive =
              idRow.actor_kind === "human" &&
              idRow.disabled_at === null &&
              (idRow.bound_realm_id === null ||
                (rootRealmId !== null && idRow.bound_realm_id === rootRealmId));
            const rawDn =
              typeof idRow.display_name === "string"
                ? sanitizeDisplayName(idRow.display_name)
                : null;
            const cur = actorMap.get(norm);
            if (!cur) {
              actorMap.set(norm, {
                role: isRootHumanActive ? "admin" : "member",
                displayName: rawDn,
                createdAt: String(idRow.created_at || nowV13),
              });
            } else {
              if (isRootHumanActive) cur.role = "admin";
              if (cur.displayName === null && rawDn !== null) {
                cur.displayName = rawDn;
              }
            }
          }

          const disabledRows = this.db
            .prepare(
              `SELECT actor_id, disabled_at FROM disabled_actors WHERE org_id = ?`,
            )
            .all(backOrgId) as Array<{ actor_id: string; disabled_at: string }>;
          for (const d of disabledRows) {
            const norm = String(d.actor_id).trim().toLowerCase();
            if (!norm || actorMap.has(norm)) continue;
            actorMap.set(norm, {
              role: "member",
              displayName: null,
              createdAt: String(d.disabled_at || nowV13),
            });
          }

          for (const [normId, info] of actorMap.entries()) {
            insertBackfill.run(
              backOrgId,
              normId,
              info.role,
              info.displayName,
              info.createdAt,
              nowV13,
            );
          }
        }

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (13, 'v13_v061_actors_role_and_display_name', ?)`,
          )
          .run(nowV13);
      }

      // Migration v14: v0.6.5 opt-in token write_scope ('self' | 'subtree'), conditional object unique index,
      // and NFC normalization backfill of existing source_ref values.
      if (!applied.has(14)) {
        const nowV14 = new Date().toISOString();
        this.ensureColumn("tokens", "write_scope", "TEXT NOT NULL DEFAULT 'self'");
        const dupObjRow = this.db
          .prepare(
            `SELECT 1 AS has_dup
             FROM objects
             GROUP BY org_id, realm_id, LOWER(kind), LOWER(name)
             HAVING COUNT(*) > 1
             LIMIT 1`,
          )
          .get() as { has_dup?: number } | undefined;
        if (!dupObjRow?.has_dup) {
          this.db.exec(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_objects_realm_kind_name_unique
              ON objects(org_id, realm_id, LOWER(kind), LOWER(name));
          `);
        }

        // P1-5: Expression index for O(log N) cross-chunk payload.sourceId lookup in records
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_records_org_realm_source_id
            ON records(org_id, realm_id, json_extract(payload_json, '$.sourceId'))
            WHERE json_extract(payload_json, '$.sourceId') IS NOT NULL;
        `);

        // Backfill any pre-existing non-NFC source_ref values in records, seabed_entries, and redacted_blocklist
        const recRefs = this.db
          .prepare(
            `SELECT DISTINCT source_ref FROM records WHERE source_ref IS NOT NULL AND source_ref != ''`,
          )
          .all() as Array<{ source_ref: string }>;
        const updateRecRef = this.db.prepare(
          `UPDATE records SET source_ref = ? WHERE source_ref = ?`,
        );
        for (const row of recRefs) {
          const nfc = row.source_ref.normalize("NFC");
          if (nfc !== row.source_ref) {
            updateRecRef.run(nfc, row.source_ref);
          }
        }

        const seaRefs = this.db
          .prepare(
            `SELECT DISTINCT source_ref FROM seabed_entries WHERE source_ref IS NOT NULL AND source_ref != ''`,
          )
          .all() as Array<{ source_ref: string }>;
        const updateSeaRef = this.db.prepare(
          `UPDATE seabed_entries SET source_ref = ? WHERE source_ref = ?`,
        );
        for (const row of seaRefs) {
          const nfc = row.source_ref.normalize("NFC");
          if (nfc !== row.source_ref) {
            updateSeaRef.run(nfc, row.source_ref);
          }
        }

        const blRows = this.db
          .prepare(
            `SELECT org_id, source_ref, content_sha256, reason, redacted_at
             FROM redacted_blocklist
             WHERE source_ref IS NOT NULL AND source_ref != ''`,
          )
          .all() as Array<{
          org_id: string;
          source_ref: string;
          content_sha256: string;
          reason: string | null;
          redacted_at: string;
        }>;
        const upsertBl = this.db.prepare(
          `INSERT OR IGNORE INTO redacted_blocklist (org_id, source_ref, content_sha256, reason, redacted_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const delBl = this.db.prepare(
          `DELETE FROM redacted_blocklist WHERE org_id = ? AND source_ref = ? AND content_sha256 = ?`,
        );
        for (const row of blRows) {
          const nfc = row.source_ref.normalize("NFC");
          if (nfc !== row.source_ref) {
            upsertBl.run(
              row.org_id,
              nfc,
              row.content_sha256,
              row.reason,
              row.redacted_at,
            );
            delBl.run(row.org_id, row.source_ref, row.content_sha256);
          }
        }

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (14, 'v14_v065_token_write_scope_and_object_unique', ?)`,
          )
          .run(nowV14);
      }

      // Migration v15: v0.8.0 objects.scope TEXT column & isolated /-prefixed path alias namespace backfill
      if (!applied.has(15)) {
        const nowV15 = new Date().toISOString();
        this.ensureColumn("objects", "scope", "TEXT");

        const PATH_ALIAS_MIG_RE = /^\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/i;
        const pathAliasRows = this.db
          .prepare(
            `SELECT oa.org_id, oa.object_id, oa.alias, oa.alias_norm, oa.is_name, o.name AS object_name
             FROM object_aliases oa
             JOIN objects o ON o.id = oa.object_id
             WHERE oa.is_name IN (0, 2) AND oa.alias LIKE '/%'`,
          )
          .all() as Array<{
          org_id: string;
          object_id: string;
          alias: string;
          alias_norm: string;
          is_name: number;
          object_name: string;
        }>;
        const insertPathAlias = this.db.prepare(
          `INSERT OR IGNORE INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
           VALUES (?, ?, ?, ?, 0)`,
        );
        const deleteOldExplicitAlias = this.db.prepare(
          `DELETE FROM object_aliases WHERE object_id = ? AND alias_norm = ? AND is_name = 0`,
        );
        const restorePrimaryNameAlias = this.db.prepare(
          `UPDATE object_aliases SET alias = ?, is_name = 1 WHERE object_id = ? AND alias_norm = ? AND is_name = 2`,
        );
        for (const row of pathAliasRows) {
          const trimmed = String(row.alias).trim();
          if (!PATH_ALIAS_MIG_RE.test(trimmed)) continue;
          const nextNorm = trimmed.toLowerCase();
          if (nextNorm !== row.alias_norm) {
            insertPathAlias.run(row.org_id, row.object_id, trimmed, nextNorm);
            if (row.is_name === 0) {
              deleteOldExplicitAlias.run(row.object_id, row.alias_norm);
            } else if (row.is_name === 2) {
              restorePrimaryNameAlias.run(
                row.object_name,
                row.object_id,
                row.alias_norm,
              );
            }
          }
        }

        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (15, 'v15_v080_object_scope_and_path_aliases', ?)`,
          )
          .run(nowV15);
      }

      // Migration v16: v0.8.4 admin-minted token no_pulse attribute (INTEGER NOT NULL DEFAULT 0)
      if (!applied.has(16)) {
        const nowV16 = new Date().toISOString();
        this.ensureColumn("tokens", "no_pulse", "INTEGER NOT NULL DEFAULT 0");
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (16, 'v16_v084_token_no_pulse', ?)`,
          )
          .run(nowV16);
      }

      // Migration v17: v0.8.9 unfiled three-state (records.about_explicit_none) & token about policy (tokens.strict_about, tokens.require_about)
      if (!applied.has(17)) {
        const nowV17 = new Date().toISOString();
        this.ensureColumn(
          "records",
          "about_explicit_none",
          "INTEGER NOT NULL DEFAULT 0",
        );
        this.ensureColumn(
          "tokens",
          "strict_about",
          "INTEGER NOT NULL DEFAULT 0",
        );
        this.ensureColumn(
          "tokens",
          "require_about",
          "INTEGER NOT NULL DEFAULT 0",
        );
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (17, 'v17_v089_unfiled_three_state_and_token_about_policy', ?)`,
          )
          .run(nowV17);
      }

      // Migration v18: v0.9.0 immutable entry attachments (entry_blobs + pending_uploads, pure additive)
      if (!applied.has(18)) {
        const nowV18 = new Date().toISOString();
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS entry_blobs (
            id             TEXT PRIMARY KEY,
            org_id         TEXT NOT NULL REFERENCES orgs(id),
            entry_id       TEXT NOT NULL,
            ordinal        INTEGER NOT NULL,
            storage_key    TEXT NOT NULL UNIQUE,
            filename       TEXT NOT NULL,
            mime           TEXT NOT NULL,
            channel        TEXT NOT NULL CHECK (channel IN ('image','video','audio','html','file')),
            bytes          INTEGER NOT NULL,
            sha256         TEXT NOT NULL,
            companion_text TEXT NOT NULL,
            created_by     TEXT NOT NULL,
            created_at     TEXT NOT NULL,
            redacted_at    TEXT,
            purged_at      TEXT,
            UNIQUE (entry_id, ordinal)
          );

          CREATE TABLE IF NOT EXISTS pending_uploads (
            upload_id         TEXT PRIMARY KEY,
            org_id            TEXT NOT NULL REFERENCES orgs(id),
            actor_id          TEXT NOT NULL,
            bound_realm_id    TEXT NOT NULL,
            tmp_key           TEXT NOT NULL,
            storage_key       TEXT NOT NULL,
            filename          TEXT NOT NULL,
            mime              TEXT NOT NULL,
            expected_bytes    INTEGER NOT NULL,
            declared_sha256   TEXT NOT NULL,
            created_at        TEXT NOT NULL,
            expires_at        TEXT NOT NULL,
            consumed_at       TEXT,
            consumed_entry_id TEXT
          );

          CREATE INDEX IF NOT EXISTS idx_pending_uploads_actor
            ON pending_uploads(org_id, actor_id, consumed_at);
        `);
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (18, 'v18_v090_entry_attachments', ?)`,
          )
          .run(nowV18);
      }

      // Migration v19: v0.10.0 lifecycle semantics (applies_when, retired_by_id, seabed archived_at),
      // attachment body_text, vec_pending retry columns, and ordinary BLOB vec_embeddings table
      if (!applied.has(19)) {
        const nowV19 = new Date().toISOString();
        this.ensureColumn("records", "applies_when", "TEXT");
        this.ensureColumn(
          "records",
          "retired_by_id",
          "TEXT REFERENCES records(id)",
        );
        this.ensureColumn("seabed_entries", "archived_at", "TEXT");
        this.ensureColumn("entry_blobs", "body_text", "TEXT");
        this.ensureColumn(
          "vec_pending",
          "attempts",
          "INTEGER NOT NULL DEFAULT 0",
        );
        this.ensureColumn("vec_pending", "retry_after", "TEXT");
        this.ensureColumn("vec_pending", "last_error", "TEXT");
        this.db.exec(`
          DROP INDEX IF EXISTS idx_seabed_live_ls;
          CREATE INDEX IF NOT EXISTS idx_seabed_live_ls ON seabed_entries(
            realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, redacted_at, archived_at
          ) WHERE redacted_at IS NULL AND sensitivity != 'secret' AND archived_at IS NULL;

          CREATE TABLE IF NOT EXISTS vec_embeddings (
            item_id TEXT NOT NULL,
            chunk_no INTEGER NOT NULL DEFAULT 0 CHECK (chunk_no >= 0),
            model TEXT NOT NULL,
            dims INTEGER NOT NULL CHECK (dims > 0),
            content_sha256 TEXT NOT NULL,
            embedding BLOB NOT NULL,
            indexed_at TEXT NOT NULL,
            PRIMARY KEY (item_id, model, chunk_no)
          );
          CREATE INDEX IF NOT EXISTS idx_vec_embeddings_model_item
            ON vec_embeddings(model, item_id);
        `);
        if (this.listLegacyVecItemsObjects().length > 0) {
          this.migrateAndDropLegacyVecItems(nowV19);
        }
        this.db
          .prepare(
            `INSERT INTO schema_migrations (version, name, applied_at) VALUES (19, 'v19_v0100_lifecycle_attachments_vec_embeddings', ?)`,
          )
          .run(nowV19);
      }

      if (this.listLegacyVecItemsObjects().length > 0) {
        this.migrateAndDropLegacyVecItems(now);
      }

      const currentGen = this.getChangeLogGeneration();
      const headSeq = this.getGlobalChangeLogHeadSeq();
      const indexedGen = this.getMeta(SqliteDb.TOPO_IDX_META_KEY);
      const coveredSeq = this.parseCoveredSeqMeta();
      if (
        indexedGen !== String(currentGen) ||
        coveredSeq === null ||
        coveredSeq > headSeq
      ) {
        this.rebuildTopologyMetaIndex(currentGen);
      } else if (headSeq > coveredSeq) {
        this.catchUpTopologyMetaIndex(currentGen, coveredSeq, headSeq);
      }
    });
    if (reclaimedVecPendingText && this.dbPath !== ":memory:") {
      try {
        this.db.exec(`VACUUM;`);
      } catch {
        // Non-fatal if another reader holds a lock during open; cleared rows still reuse freed pages
      }
    }
  }

  /**
   * Targeted zero-DDL auto-scrub for pre-v0.10.2 stores (`meta.fts_body_version = "2"`):
   * re-indexes ONLY active/historical records whose `RECORD_PAYLOAD_REF_KEYS` carry an
   * internal Meru ref (`drive://`, `rec_`, `sea_`, etc.) so legacy poisoned FTS postings
   * cannot act as a BM25/score/cap oracle, while leaving `vec_embeddings` and all other
   * records untouched. Runs strictly on writable opens and exits in O(1) once marked `"2"`.
   */
  private ensureFtsBodyVersionCurrent(): void {
    if (this.isReadonly) return;
    if (this.getMeta(META_KEY_FTS_BODY_VERSION) === CURRENT_FTS_BODY_VERSION) {
      return;
    }
    this.transaction(() => {
      if (
        this.getMeta(META_KEY_FTS_BODY_VERSION) === CURRENT_FTS_BODY_VERSION
      ) {
        return;
      }
      const rows = this.db
        .prepare(
          `SELECT r.id, COALESCE(r.org_id, rl.org_id, '') AS org_id, r.realm_id, r.status, r.kind, r.occurred_at, r.title, r.payload_json
           FROM records r
           LEFT JOIN realms rl ON rl.id = r.realm_id
           WHERE r.redacted_at IS NULL
             AND r.sensitivity != 'secret'
             AND r.status != 'retracted'
             AND (
               r.payload_json LIKE '%"proposalId"%'
               OR r.payload_json LIKE '%"ruleId"%'
               OR r.payload_json LIKE '%"sourceId"%'
               OR r.payload_json LIKE '%"sourceRef"%'
             )`,
        )
        .all() as Array<{
        id: string;
        org_id: string;
        realm_id: string;
        status: string;
        kind: string;
        occurred_at: string | null;
        title: string;
        payload_json: string;
      }>;
      for (const row of rows) {
        let payload: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(String(row.payload_json));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
          }
        } catch {
          payload = null;
        }
        if (!payload) continue;
        let hasInternalRef = false;
        for (const key of RECORD_PAYLOAD_REF_KEYS) {
          const val = payload[key];
          if (typeof val === "string" && isInternalMeruRef(val)) {
            hasInternalRef = true;
            break;
          }
        }
        if (!hasInternalRef) continue;
        const atts = this.listEntryBlobsByEntryId(String(row.id));
        const body = appendAttachmentText(buildRecordFtsBody(payload), atts);
        this.writeFtsItem(
          {
            itemId: String(row.id),
            orgId: String(row.org_id),
            sourceType: "record",
            realmId: String(row.realm_id),
            status: String(row.status),
            kind: String(row.kind),
            occurredAt:
              row.occurred_at != null ? String(row.occurred_at) : null,
            title: String(row.title),
            body,
          },
          { preserveVectors: true },
        );
      }
      this.setMeta(META_KEY_FTS_BODY_VERSION, CURRENT_FTS_BODY_VERSION);
    });
  }

  close(): void {
    try {
      if (this.ftsProbeDb) {
        try {
          this.ftsProbeDb.close();
        } catch {
          // ignore probe close error
        }
        this.ftsProbeDb = null;
        this.ftsProbeInsertStmt = null;
        this.ftsProbeMatchStmt = null;
      }
      this.db.close();
    } finally {
      if (this.writerLease) {
        this.writerLease.release();
        this.writerLease = null;
      }
    }
  }

  onChangeCommitted(
    listener: (events: ChangeCommittedEvent[]) => void,
  ): () => void {
    this.changeCommittedListeners.add(listener);
    return () => {
      this.changeCommittedListeners.delete(listener);
    };
  }

  private emitCommittedEvents(events: ChangeCommittedEvent[]): void {
    if (events.length === 0 || this.changeCommittedListeners.size === 0) return;
    for (const listener of this.changeCommittedListeners) {
      try {
        listener(events);
      } catch {
        // Wakeup listeners are best-effort signals and must never fail committed writes
      }
    }
  }

  private recordCommittedEvent(ev: ChangeCommittedEvent): void {
    if (this.inTransaction) {
      this.pendingCommitEvents.push(ev);
    } else if (this.inReadTransaction) {
      throw new MindError(
        "CONFLICT",
        "Cannot record a committed change event inside a read-only transaction",
      );
    } else {
      this.emitCommittedEvents([ev]);
    }
  }

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    if (this.inReadTransaction) {
      throw new MindError(
        "CONFLICT",
        "Cannot start a write transaction inside a readTransaction",
      );
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.inTransaction = true;
    this.pendingCommitEvents = [];
    let committed = false;
    let flushedEvents: ChangeCommittedEvent[] = [];
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      committed = true;
      flushedEvents = this.pendingCommitEvents;
      this.pendingCommitEvents = [];
      return result;
    } catch (err) {
      this.pendingCommitEvents = [];
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      this.inTransaction = false;
      if (committed && flushedEvents.length > 0) {
        this.emitCommittedEvents(flushedEvents);
      }
    }
  }

  readTransaction<T>(fn: () => T): T {
    if (this.inTransaction || this.inReadTransaction) {
      return fn();
    }
    const prevQueryOnlyRow = this.rawDb
      .prepare("PRAGMA query_only;")
      .get() as { query_only?: number } | undefined;
    const prevQueryOnly = Number(prevQueryOnlyRow?.query_only ?? 0) !== 0;
    let txStarted = false;
    try {
      if (!prevQueryOnly) {
        this.db.exec("PRAGMA query_only = ON;");
      }
      this.db.exec("BEGIN DEFERRED;");
      txStarted = true;
      this.inReadTransaction = true;
      const result = fn();
      this.db.exec("COMMIT;");
      txStarted = false;
      return result;
    } catch (err) {
      if (txStarted) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    } finally {
      this.inReadTransaction = false;
      if (!prevQueryOnly) {
        try {
          this.db.exec("PRAGMA query_only = OFF;");
        } catch {
          // ignore restore error if connection was closed
        }
      }
    }
  }

  dryRunTransaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      const prevLen = this.pendingCommitEvents.length;
      this.db.exec("SAVEPOINT meru_dry_run;");
      let bodyErr: unknown;
      let hasBodyErr = false;
      try {
        return fn();
      } catch (err) {
        bodyErr = err;
        hasBodyErr = true;
        throw err;
      } finally {
        this.pendingCommitEvents.length = prevLen;
        let rollbackErr: unknown = null;
        try {
          this.db.exec("ROLLBACK TO SAVEPOINT meru_dry_run;");
          this.db.exec("RELEASE SAVEPOINT meru_dry_run;");
        } catch (err) {
          rollbackErr = err;
        }
        if (rollbackErr && !hasBodyErr) {
          throw rollbackErr;
        }
        if (rollbackErr && hasBodyErr) {
          // Prefer surfacing fatal rollback error chained with body error
          void bodyErr;
          throw rollbackErr;
        }
      }
    }
    if (this.inReadTransaction) {
      throw new MindError(
        "CONFLICT",
        "Cannot start a dryRunTransaction inside a readTransaction",
      );
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.inTransaction = true;
    this.pendingCommitEvents = [];
    let bodyErr: unknown;
    let hasBodyErr = false;
    try {
      return fn();
    } catch (err) {
      bodyErr = err;
      hasBodyErr = true;
      throw err;
    } finally {
      this.pendingCommitEvents = [];
      let rollbackErr: unknown = null;
      try {
        this.db.exec("ROLLBACK;");
      } catch (err) {
        rollbackErr = err;
      } finally {
        this.inTransaction = false;
      }
      if (rollbackErr) {
        void bodyErr;
        throw rollbackErr;
      }
    }
  }

  // ---- Schema & Meta ----

  listSchemaMigrations(): SchemaMigrationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      version: Number(r.version),
      name: String(r.name),
      appliedAt: String(r.applied_at),
    }));
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare(`SELECT value FROM meta WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getMetaJson<T = unknown>(key: string): T | null {
    const raw = this.getMeta(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  setMetaJson(key: string, value: unknown): void {
    this.setMeta(key, JSON.stringify(value));
  }

  getReclassifyBatchReceipt<T = unknown>(manifestHash: string): T | null {
    if (!manifestHash) return null;
    return this.getMetaJson<T>(`reclassify_batch:${manifestHash}`);
  }

  findReclassifyBatchReceiptByHash<T = unknown>(
    manifestHash: string,
  ): T | null {
    return this.getReclassifyBatchReceipt<T>(manifestHash);
  }

  saveReclassifyBatchReceipt(manifestHash: string, receipt: unknown): void {
    if (!manifestHash) {
      throw new MindError("INVALID_INPUT", "manifestHash is required");
    }
    this.setMetaJson(`reclassify_batch:${manifestHash}`, receipt);
  }

  scrubReclassifyBatchReceiptsForRecord(recordId: string): number {
    if (!recordId) return 0;
    const rows = this.db
      .prepare(`SELECT key, value FROM meta WHERE key LIKE 'reclassify_batch:%'`)
      .all() as Array<{ key: string; value: string }>;
    const nowIso = new Date().toISOString();
    const jsonReferencesRecordId = (val: unknown): boolean => {
      if (typeof val === "string") {
        return val === recordId || val.includes(recordId);
      }
      if (Array.isArray(val)) {
        return val.some((el) => jsonReferencesRecordId(el));
      }
      if (val && typeof val === "object") {
        return Object.values(val as Record<string, unknown>).some((v) =>
          jsonReferencesRecordId(v),
        );
      }
      return false;
    };
    let scrubbedReceipts = 0;
    for (const row of rows) {
      const key = String(row.key);
      const rawVal = String(row.value);
      let matched = false;
      try {
        const parsed: unknown = JSON.parse(rawVal);
        matched = jsonReferencesRecordId(parsed);
      } catch {
        matched = rawVal.includes(recordId);
      }
      if (matched) {
        const manifestHash = key.slice("reclassify_batch:".length);
        // Zero-plaintext redaction tombstone: remove ALL changes, undoManifest, reason, and appliesWhen strings.
        const tombstone = {
          manifestHash,
          invalidatedByRedaction: true,
          invalidatedAt: nowIso,
        };
        this.setMeta(key, JSON.stringify(tombstone));
        scrubbedReceipts += 1;
      }
    }
    return scrubbedReceipts;
  }

  recordRestoreVerification(
    input: RecordRestoreVerificationInput,
  ): RecordRestoreVerificationResult {
    return this.transaction(() =>
      recordRestoreVerificationOnRawDb(this.rawDb, input, {
        manageTransaction: false,
      }),
    );
  }

  getRetrievalRev(): number {
    const raw = this.getMeta("retrieval_rev");
    const parsed = raw ? Number.parseInt(raw, 10) : 1;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
  }

  bumpRetrievalRev(): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES ('retrieval_rev', '2')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
      )
      .run();
  }

  private bumpScopedRevKey(key: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, '2')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
      )
      .run(key);
  }

  private bumpLedgerRev(realmId: string | null | undefined): void {
    if (!realmId) return;
    this.bumpScopedRevKey(`rev:L:${realmId}`);
  }

  private bumpSeabedRev(realmId: string | null | undefined): void {
    if (!realmId) return;
    this.bumpScopedRevKey(`rev:S:${realmId}`);
  }

  private bumpVectorLedgerRev(realmId: string | null | undefined): void {
    if (!realmId) return;
    this.bumpScopedRevKey(`rev:VL:${realmId}`);
  }

  private bumpVectorSeabedRev(realmId: string | null | undefined): void {
    if (!realmId) return;
    this.bumpScopedRevKey(`rev:VS:${realmId}`);
  }

  private resolveEntryRealmAndSourceType(
    entryId: string,
  ): {
    realmId: string;
    sourceType: "record" | "seabed" | "distillation";
    sensitivity: Sensitivity | null;
  } | null {
    const fts = this.db
      .prepare(`SELECT realm_id, source_type FROM fts_docs WHERE item_id = ?`)
      .get(entryId) as { realm_id: string; source_type: string } | undefined;
    if (fts) {
      return {
        realmId: String(fts.realm_id),
        sourceType: String(fts.source_type) as
          | "record"
          | "seabed"
          | "distillation",
        sensitivity: null,
      };
    }
    const rec = this.db
      .prepare(`SELECT realm_id, sensitivity FROM records WHERE id = ?`)
      .get(entryId) as { realm_id: string; sensitivity: string } | undefined;
    if (rec) {
      return {
        realmId: String(rec.realm_id),
        sourceType: "record",
        sensitivity: String(rec.sensitivity) as Sensitivity,
      };
    }
    const sea = this.db
      .prepare(`SELECT realm_id, sensitivity FROM seabed_entries WHERE id = ?`)
      .get(entryId) as { realm_id: string; sensitivity: string } | undefined;
    if (sea) {
      return {
        realmId: String(sea.realm_id),
        sourceType: "seabed",
        sensitivity: String(sea.sensitivity) as Sensitivity,
      };
    }
    const dist = this.db
      .prepare(`SELECT realm_id FROM distillations WHERE id = ?`)
      .get(entryId) as { realm_id: string } | undefined;
    if (dist) {
      return {
        realmId: String(dist.realm_id),
        sourceType: "distillation",
        sensitivity: null,
      };
    }
    return null;
  }

  private bumpRevForEntryId(entryId: string): boolean {
    const info = this.resolveEntryRealmAndSourceType(entryId);
    if (!info || info.sensitivity === "secret") return false;
    if (info.sourceType === "seabed") {
      this.bumpSeabedRev(info.realmId);
    } else if (info.sourceType === "record") {
      this.bumpLedgerRev(info.realmId);
    }
    return true;
  }

  private collectRealmsForObjectAndLinkedEntries(objectId: string): {
    ledgerRealms: Set<string>;
    seabedRealms: Set<string>;
  } {
    const ledgerRealms = new Set<string>();
    const seabedRealms = new Set<string>();
    const obj = this.db
      .prepare(`SELECT realm_id FROM objects WHERE id = ?`)
      .get(objectId) as { realm_id: string } | undefined;
    if (obj) {
      ledgerRealms.add(String(obj.realm_id));
    }
    const recRealms = this.db
      .prepare(
        `SELECT DISTINCT r.realm_id
         FROM entry_objects eo
         INNER JOIN records r ON r.id = eo.entry_id
         WHERE eo.object_id = ? AND r.sensitivity != 'secret'`,
      )
      .all(objectId) as Array<{ realm_id: string }>;
    for (const r of recRealms) {
      ledgerRealms.add(String(r.realm_id));
    }
    const seaRealms = this.db
      .prepare(
        `SELECT DISTINCT s.realm_id
         FROM entry_objects eo
         INNER JOIN seabed_entries s ON s.id = eo.entry_id
         WHERE eo.object_id = ? AND s.sensitivity != 'secret'`,
      )
      .all(objectId) as Array<{ realm_id: string }>;
    for (const s of seaRealms) {
      seabedRealms.add(String(s.realm_id));
    }
    return { ledgerRealms, seabedRealms };
  }

  private bumpCollectedRealms(collected: {
    ledgerRealms: Set<string>;
    seabedRealms: Set<string>;
  }): void {
    for (const rid of collected.ledgerRealms) {
      this.bumpLedgerRev(rid);
    }
    for (const rid of collected.seabedRealms) {
      this.bumpSeabedRev(rid);
    }
  }

  bumpEntryLexicalRev(
    entryId: string,
    realmId?: string,
    sourceType?: "record" | "seabed" | "distillation",
  ): void {
    const info = this.resolveEntryRealmAndSourceType(entryId);
    if (info?.sensitivity === "secret") {
      return;
    }
    if (realmId) {
      if (sourceType === "seabed") {
        this.bumpSeabedRev(realmId);
      } else if (sourceType !== "distillation") {
        this.bumpLedgerRev(realmId);
      }
    } else if (info) {
      if (info.sourceType === "seabed") {
        this.bumpSeabedRev(info.realmId);
      } else if (info.sourceType === "record") {
        this.bumpLedgerRev(info.realmId);
      }
    } else {
      return;
    }
    this.bumpRetrievalRev();
  }

  getScopedRetrievalFingerprint(params: {
    orgId: string;
    ledgerRealmIds: readonly string[];
    seabedRealmIds: readonly string[];
    includeVectors: boolean;
    includeDistillations?: boolean;
    excludedDistillationIds?: readonly string[];
  }): string {
    const sortedLedger = Array.from(new Set(params.ledgerRealmIds.filter(Boolean))).sort();
    const sortedSeabed = Array.from(new Set(params.seabedRealmIds.filter(Boolean))).sort();
    const keys: string[] = [];
    // Strictly caller-scoped asset revisions ONLY (ZERO org-wide `rev:T:<orgId>`).
    // Visible topology changes are bound separately in `visibleTopologyHash`.
    for (const rid of sortedLedger) {
      keys.push(`rev:L:${rid}`);
      if (params.includeVectors) {
        keys.push(`rev:VL:${rid}`);
      }
    }
    for (const rid of sortedSeabed) {
      keys.push(`rev:S:${rid}`);
      if (params.includeVectors) {
        keys.push(`rev:VS:${rid}`);
      }
    }
    const vals = new Map<string, string>();
    const CHUNK = 400;
    for (let i = 0; i < keys.length; i += CHUNK) {
      const slice = keys.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT key, value FROM meta WHERE key IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<{ key: string; value: string }>;
      for (const r of rows) {
        vals.set(String(r.key), String(r.value));
      }
    }
    const hash = crypto.createHash("sha256");
    hash.update(params.includeVectors ? "srev1:vec\0" : "srev1:lex\0");
    for (const k of keys) {
      hash.update(k);
      hash.update("=");
      hash.update(vals.get(k) ?? "1");
      hash.update("\0");
    }

    // Bind strictly caller-VISIBLE searchable distillations (excluding `excludedDistillationIds`)
    // so inserting/mutating a hidden distillation NEVER alters a narrow reader's search cursor,
    // while visible distillation writes/supersedes/retractions/visibility changes still invalidate properly.
    if (params.includeDistillations !== false && sortedLedger.length > 0) {
      const excludedSet = new Set(params.excludedDistillationIds ?? []);
      const visibleDistRows: Array<{
        itemId: string;
        docid: number;
        realmId: string;
        status: string;
        kind: string;
        occurredAt: string;
        createdAt: string;
      }> = [];
      for (let i = 0; i < sortedLedger.length; i += CHUNK) {
        const slice = sortedLedger.slice(i, i + CHUNK);
        const rows = this.db
          .prepare(
            `SELECT f.item_id, f.docid, f.realm_id, f.status, f.kind, f.occurred_at, d.created_at
             FROM fts_docs f
             INNER JOIN distillations d ON d.id = f.item_id
             WHERE f.source_type = 'distillation'
               AND f.realm_id IN (${placeholders(slice.length)})`,
          )
          .all(...slice) as Array<{
          item_id: string;
          docid: number;
          realm_id: string;
          status: string;
          kind: string;
          occurred_at: string | null;
          created_at: string;
        }>;
        for (const r of rows) {
          const itemId = String(r.item_id);
          if (excludedSet.has(itemId)) continue;
          visibleDistRows.push({
            itemId,
            docid: Number(r.docid),
            realmId: String(r.realm_id),
            status: String(r.status),
            kind: String(r.kind),
            occurredAt: r.occurred_at == null ? "" : String(r.occurred_at),
            createdAt: String(r.created_at),
          });
        }
      }
      visibleDistRows.sort((a, b) =>
        a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0,
      );
      hash.update("dists:\0");
      for (const d of visibleDistRows) {
        hash.update(
          `${d.itemId}|${d.docid}|${d.realmId}|${d.status}|${d.kind}|${d.occurredAt}|${d.createdAt}\0`,
        );
      }
      if (params.includeVectors && visibleDistRows.length > 0) {
        const visibleDistIds = visibleDistRows.map((d) => d.itemId);
        const vecRows: Array<{
          itemId: string;
          model: string;
          chunkNo: number;
          dims: number;
          contentSha256: string;
          indexedAt: string;
        }> = [];
        for (let i = 0; i < visibleDistIds.length; i += CHUNK) {
          const slice = visibleDistIds.slice(i, i + CHUNK);
          const rows = this.db
            .prepare(
              `SELECT item_id, model, chunk_no, dims, content_sha256, indexed_at
               FROM vec_embeddings
               WHERE item_id IN (${placeholders(slice.length)})`,
            )
            .all(...slice) as Array<{
            item_id: string;
            model: string;
            chunk_no: number;
            dims: number;
            content_sha256: string;
            indexed_at: string;
          }>;
          for (const r of rows) {
            vecRows.push({
              itemId: String(r.item_id),
              model: String(r.model),
              chunkNo: Number(r.chunk_no),
              dims: Number(r.dims),
              contentSha256: String(r.content_sha256),
              indexedAt: String(r.indexed_at),
            });
          }
        }
        vecRows.sort(
          (a, b) =>
            (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0) ||
            (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) ||
            a.chunkNo - b.chunkNo,
        );
        hash.update("vdists:\0");
        for (const v of vecRows) {
          hash.update(
            `${v.itemId}|${v.model}|${v.chunkNo}|${v.dims}|${v.contentSha256}|${v.indexedAt}\0`,
          );
        }
      }
    }

    return hash.digest("hex");
  }

  getTopologyVersion(): number {
    const raw = this.getMeta("topology_version");
    const parsed = raw ? Number.parseInt(raw, 10) : 1;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  }

  private static readonly TOPO_IDX_META_KEY = "topo_idx_v1_gen";
  private static readonly TOPO_IDX_COVERED_SEQ_KEY = "topo_idx_v1_covered_seq";
  private static readonly TOPO_EV_PREFIX = "topo_ev:";
  private static readonly TOPO_EV_END = "topo_ev;";

  private getGlobalChangeLogHeadSeq(): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM change_log`)
      .get() as { s: number } | undefined;
    return Number(row?.s ?? 0);
  }

  private parseCoveredSeqMeta(): number | null {
    const raw = this.getMeta(SqliteDb.TOPO_IDX_COVERED_SEQ_KEY);
    if (raw === null || !/^\d+$/.test(raw)) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  private static safeDecodeKeySegment(raw: string): string | null {
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }

  private buildTopologyMetaKey(params: {
    generation: number;
    orgId: string;
    realmId: string;
    entityType: string;
    entityId: string;
    op: string;
  }): string | null {
    const orgKey = encodeURIComponent(params.orgId);
    const base = `${SqliteDb.TOPO_EV_PREFIX}${params.generation}:${orgKey}:`;
    if (params.entityType === "org") {
      return `${base}o:${params.realmId}`;
    }
    if (params.entityType === "realm") {
      return `${base}r:${params.realmId}`;
    }
    if (params.entityType === "mount") {
      if (params.op === "mount_realm") {
        return `${base}m:${encodeURIComponent(params.realmId)}:${params.entityId}`;
      }
      if (params.op === "unmount_realm") {
        const prefix = `${params.realmId}->`;
        if (
          params.entityId.startsWith(prefix) &&
          params.entityId.length > prefix.length
        ) {
          const targetId = params.entityId.slice(prefix.length);
          return `${base}u:${encodeURIComponent(params.realmId)}:${targetId}`;
        }
      }
      return null;
    }
    return null;
  }

  private upsertTopologyMetaSeq(key: string, seq: number): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = CASE
           WHEN CAST(excluded.value AS INTEGER) > CAST(meta.value AS INTEGER) THEN excluded.value
           ELSE meta.value
         END`,
      )
      .run(key, String(seq));
  }

  private rebuildTopologyMetaIndex(generation: number): void {
    this.transaction(() => {
      const headSeq = this.getGlobalChangeLogHeadSeq();
      this.db
        .prepare(`DELETE FROM meta WHERE key >= ? AND key < ?`)
        .run(SqliteDb.TOPO_EV_PREFIX, SqliteDb.TOPO_EV_END);
      const rows = this.db
        .prepare(
          `SELECT org_id, realm_id, entity_type, entity_id, op, MAX(seq) AS max_seq
           FROM change_log
           WHERE generation = ?
             AND seq <= ?
             AND entity_type IN ('org', 'realm', 'mount')
           GROUP BY org_id, realm_id, entity_type, entity_id, op`,
        )
        .all(generation, headSeq) as Array<{
        org_id: string;
        realm_id: string;
        entity_type: string;
        entity_id: string;
        op: string;
        max_seq: number;
      }>;
      const upsertStmt = this.db.prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = CASE
           WHEN CAST(excluded.value AS INTEGER) > CAST(meta.value AS INTEGER) THEN excluded.value
           ELSE meta.value
         END`,
      );
      for (const row of rows) {
        const key = this.buildTopologyMetaKey({
          generation,
          orgId: String(row.org_id),
          realmId: String(row.realm_id),
          entityType: String(row.entity_type),
          entityId: String(row.entity_id),
          op: String(row.op),
        });
        if (key !== null) {
          upsertStmt.run(key, String(Number(row.max_seq)));
        }
      }
      this.setMeta(SqliteDb.TOPO_IDX_META_KEY, String(generation));
      this.setMeta(SqliteDb.TOPO_IDX_COVERED_SEQ_KEY, String(headSeq));
    });
  }

  private catchUpTopologyMetaIndex(
    generation: number,
    fromSeq: number,
    toSeq: number,
  ): void {
    if (toSeq <= fromSeq) return;
    this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT org_id, realm_id, entity_type, entity_id, op, MAX(seq) AS max_seq
           FROM change_log
           WHERE generation = ?
             AND seq > ?
             AND seq <= ?
             AND entity_type IN ('org', 'realm', 'mount')
           GROUP BY org_id, realm_id, entity_type, entity_id, op`,
        )
        .all(generation, fromSeq, toSeq) as Array<{
        org_id: string;
        realm_id: string;
        entity_type: string;
        entity_id: string;
        op: string;
        max_seq: number;
      }>;
      const upsertStmt = this.db.prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = CASE
           WHEN CAST(excluded.value AS INTEGER) > CAST(meta.value AS INTEGER) THEN excluded.value
           ELSE meta.value
         END`,
      );
      for (const row of rows) {
        const key = this.buildTopologyMetaKey({
          generation,
          orgId: String(row.org_id),
          realmId: String(row.realm_id),
          entityType: String(row.entity_type),
          entityId: String(row.entity_id),
          op: String(row.op),
        });
        if (key !== null) {
          upsertStmt.run(key, String(Number(row.max_seq)));
        }
      }
      this.setMeta(SqliteDb.TOPO_IDX_COVERED_SEQ_KEY, String(toSeq));
    });
  }

  private queryVisibleTopologySeqFromChangeLog(params: {
    orgId: string;
    generation: number;
    ledgerRealmIds: string[];
    visibleRealmIds: string[];
    afterSeq?: number;
  }): number {
    const branches: string[] = [
      `(topo.realm_id = '__org__' AND topo.entity_type = 'org')`,
    ];
    const sqlParams: SQLInputValue[] = [params.orgId, params.generation];
    const seqFilter =
      params.afterSeq !== undefined ? ` AND topo.seq > ?` : "";
    if (params.afterSeq !== undefined) {
      sqlParams.push(params.afterSeq);
    }

    if (params.ledgerRealmIds.length > 0) {
      const ledgerPh = placeholders(params.ledgerRealmIds.length);
      branches.push(
        `(topo.entity_type = 'org' AND topo.realm_id IN (${ledgerPh}))`,
      );
      sqlParams.push(...params.ledgerRealmIds);
    }
    if (params.visibleRealmIds.length > 0) {
      const visPh = placeholders(params.visibleRealmIds.length);
      branches.push(
        `(topo.entity_type = 'realm' AND topo.realm_id IN (${visPh}))`,
      );
      sqlParams.push(...params.visibleRealmIds);
    }
    if (params.ledgerRealmIds.length > 0 && params.visibleRealmIds.length > 0) {
      const ledgerPh = placeholders(params.ledgerRealmIds.length);
      const visPh = placeholders(params.visibleRealmIds.length);
      branches.push(`(
        topo.entity_type = 'mount'
        AND topo.realm_id IN (${ledgerPh})
        AND (
          (
            topo.op = 'mount_realm'
            AND EXISTS (
              SELECT 1 FROM realm_mounts rm
              WHERE rm.id = topo.entity_id
                AND rm.viewer_realm_id = topo.realm_id
                AND rm.target_realm_id IN (${visPh})
            )
          )
          OR (
            topo.op = 'unmount_realm'
            AND substr(topo.entity_id, 1, length(topo.realm_id) + 2) = (topo.realm_id || '->')
            AND substr(topo.entity_id, length(topo.realm_id) + 3) IN (${visPh})
          )
        )
      )`);
      sqlParams.push(
        ...params.ledgerRealmIds,
        ...params.visibleRealmIds,
        ...params.visibleRealmIds,
      );
    }

    const seqRow = this.db
      .prepare(
        `SELECT COALESCE(MAX(topo.seq), 0) AS s
         FROM change_log topo
         WHERE topo.org_id = ?
           AND topo.generation = ?${seqFilter}
           AND (${branches.join(" OR ")})`,
      )
      .get(...sqlParams) as { s: number };
    return Number(seqRow.s ?? 0);
  }

  getVisibleTopologyVersion(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    driveRealmIds: string[];
  }): number {
    const generation = this.getChangeLogGeneration();
    const visibleRealmIds = Array.from(
      new Set([
        ...params.ledgerRealmIds,
        ...params.seabedRealmIds,
        ...params.driveRealmIds,
      ]),
    );

    let visibleMountCount = 0;
    const visibleMountViewerById = new Map<string, string>();
    if (params.ledgerRealmIds.length > 0 && visibleRealmIds.length > 0) {
      const ledgerPh = placeholders(params.ledgerRealmIds.length);
      const visPh = placeholders(visibleRealmIds.length);
      const mRows = this.db
        .prepare(
          `SELECT rm.id, rm.viewer_realm_id
           FROM realm_mounts rm
           WHERE rm.viewer_realm_id IN (${ledgerPh})
             AND rm.target_realm_id IN (${visPh})`,
        )
        .all(...params.ledgerRealmIds, ...visibleRealmIds) as Array<{
        id: string;
        viewer_realm_id: string;
      }>;
      visibleMountCount = mRows.length;
      for (const r of mRows) {
        visibleMountViewerById.set(String(r.id), String(r.viewer_realm_id));
      }
    }

    const genStr = String(generation);
    const headSeq = this.getGlobalChangeLogHeadSeq();
    let coveredSeq = this.parseCoveredSeqMeta();
    let indexReady =
      this.getMeta(SqliteDb.TOPO_IDX_META_KEY) === genStr &&
      coveredSeq !== null &&
      coveredSeq <= headSeq;

    if (!indexReady && !this.inReadTransaction) {
      try {
        this.rebuildTopologyMetaIndex(generation);
        indexReady = true;
        coveredSeq = headSeq;
      } catch {
        indexReady = false;
      }
    } else if (
      indexReady &&
      coveredSeq !== null &&
      headSeq > coveredSeq &&
      !this.inReadTransaction
    ) {
      try {
        this.catchUpTopologyMetaIndex(generation, coveredSeq, headSeq);
        coveredSeq = headSeq;
      } catch {
        // Read-only DB: merge bounded tail delta below without mutating meta
      }
    }

    let maxTopoSeq = 0;
    if (indexReady) {
      const ledgerSet = new Set(params.ledgerRealmIds);
      const visibleSet = new Set(visibleRealmIds);
      const orgKey = encodeURIComponent(params.orgId);
      const prefix = `${SqliteDb.TOPO_EV_PREFIX}${generation}:${orgKey}:`;
      const upperBound = `${SqliteDb.TOPO_EV_PREFIX}${generation}:${orgKey};`;
      const topoRows = this.db
        .prepare(`SELECT key, value FROM meta WHERE key >= ? AND key < ?`)
        .all(prefix, upperBound) as Array<{ key: string; value: string }>;

      for (const row of topoRows) {
        const seq = Number(row.value);
        if (!Number.isSafeInteger(seq) || seq <= maxTopoSeq) continue;
        const rest = String(row.key).slice(prefix.length);
        const tag = rest.slice(0, 2);
        const payload = rest.slice(2);
        if (tag === "o:") {
          if (payload === "__org__" || ledgerSet.has(payload)) {
            maxTopoSeq = seq;
          }
        } else if (tag === "r:") {
          if (visibleSet.has(payload)) {
            maxTopoSeq = seq;
          }
        } else if (tag === "m:") {
          const sep = payload.indexOf(":");
          if (sep === -1) continue;
          const viewerId = SqliteDb.safeDecodeKeySegment(payload.slice(0, sep));
          const mountId = payload.slice(sep + 1);
          if (
            viewerId !== null &&
            ledgerSet.has(viewerId) &&
            visibleMountViewerById.get(mountId) === viewerId
          ) {
            maxTopoSeq = seq;
          }
        } else if (tag === "u:") {
          const sep = payload.indexOf(":");
          if (sep === -1) continue;
          const viewerId = SqliteDb.safeDecodeKeySegment(payload.slice(0, sep));
          const targetId = payload.slice(sep + 1);
          if (
            viewerId !== null &&
            ledgerSet.has(viewerId) &&
            visibleSet.has(targetId)
          ) {
            maxTopoSeq = seq;
          }
        }
      }
      if (coveredSeq !== null && headSeq > coveredSeq) {
        const tailMax = this.queryVisibleTopologySeqFromChangeLog({
          orgId: params.orgId,
          generation,
          ledgerRealmIds: params.ledgerRealmIds,
          visibleRealmIds,
          afterSeq: coveredSeq,
        });
        if (tailMax > maxTopoSeq) {
          maxTopoSeq = tailMax;
        }
      }
    } else {
      maxTopoSeq = this.queryVisibleTopologySeqFromChangeLog({
        orgId: params.orgId,
        generation,
        ledgerRealmIds: params.ledgerRealmIds,
        visibleRealmIds,
      });
    }

    const minor = Math.min(999_999, visibleRealmIds.length + visibleMountCount);
    return maxTopoSeq * 1_000_000 + minor;
  }

  bumpTopologyVersion(orgId?: string): number {
    const next = this.getTopologyVersion() + 1;
    this.setMeta("topology_version", String(next));
    this.bumpRetrievalRev();
    if (orgId) {
      this.recordCommittedEvent({ orgId, realmId: "__org__" });
    }
    return next;
  }

  // ---- Organizations ----

  insertOrg(org: Organization): void {
    this.db
      .prepare(
        `INSERT INTO orgs (id, name, is_personal_root, policy, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        org.id,
        org.name,
        org.isPersonalRoot ? 1 : 0,
        org.policy,
        org.createdAt,
      );
  }

  getOrg(id: string): Organization | null {
    const row = this.db
      .prepare(`SELECT * FROM orgs WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapOrg(row) : null;
  }

  listOrgs(): Organization[] {
    const rows = this.db
      .prepare(`SELECT * FROM orgs ORDER BY created_at ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapOrg(r));
  }

  updateOrgPolicy(orgId: string, policy: OrgPolicy): boolean {
    const res = this.db
      .prepare(`UPDATE orgs SET policy = ? WHERE id = ?`)
      .run(policy, orgId);
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpTopologyVersion(orgId);
    }
    return changed;
  }

  private mapOrg(row: Record<string, unknown>): Organization {
    return {
      id: String(row.id),
      name: String(row.name),
      isPersonalRoot: Number(row.is_personal_root) === 1,
      policy: (row.policy === "open" || row.policy === "tree"
        ? row.policy
        : "tree") as OrgPolicy,
      createdAt: String(row.created_at),
    };
  }

  // ---- Realms ----

  insertRealm(realm: Realm): void {
    this.db
      .prepare(
        `INSERT INTO realms (id, org_id, parent_id, slug, path, name, scope, archived_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        realm.id,
        realm.orgId,
        realm.parentId,
        realm.slug,
        realm.path,
        realm.name,
        realm.scope ?? null,
        realm.archivedAt,
        realm.createdAt,
      );
    this.bumpTopologyVersion(realm.orgId);
  }

  updateRealmMetadata(
    id: string,
    fields: { name?: string; scope?: string | null },
  ): void {
    const sets: string[] = [];
    const args: Array<string | null> = [];
    if (fields.name !== undefined) {
      sets.push("name = ?");
      args.push(fields.name);
    }
    if (fields.scope !== undefined) {
      sets.push("scope = ?");
      args.push(fields.scope);
    }
    if (sets.length === 0) return;
    args.push(id);
    this.db
      .prepare(`UPDATE realms SET ${sets.join(", ")} WHERE id = ?`)
      .run(...args);
  }

  setRealmArchivedAt(id: string, archivedAt: string | null): void {
    const existing = this.getRealm(id);
    this.db
      .prepare(`UPDATE realms SET archived_at = ? WHERE id = ?`)
      .run(archivedAt, id);
    if (existing) {
      this.bumpTopologyVersion(existing.orgId);
    }
  }

  getRealm(id: string): Realm | null {
    const row = this.db
      .prepare(`SELECT * FROM realms WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRealm(row) : null;
  }

  getRealmByPath(orgId: string, realmPath: string): Realm | null {
    const row = this.db
      .prepare(`SELECT * FROM realms WHERE org_id = ? AND path = ?`)
      .get(orgId, realmPath) as Record<string, unknown> | undefined;
    return row ? this.mapRealm(row) : null;
  }

  listRealms(orgId?: string): Realm[] {
    const rows = orgId
      ? (this.db
          .prepare(
            `SELECT * FROM realms WHERE org_id = ? ORDER BY path ASC, created_at ASC`,
          )
          .all(orgId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM realms ORDER BY org_id ASC, path ASC`)
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapRealm(r));
  }

  private mapRealm(row: Record<string, unknown>): Realm {
    const scope =
      row.scope !== null && row.scope !== undefined ? String(row.scope) : null;
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      parentId: row.parent_id ? String(row.parent_id) : null,
      slug: String(row.slug),
      path: String(row.path),
      name: String(row.name),
      ...(scope !== null ? { scope } : {}),
      archivedAt: row.archived_at ? String(row.archived_at) : null,
      createdAt: String(row.created_at),
    };
  }

  // ---- Mounts ----

  insertMount(mount: RealmMount): void {
    this.db
      .prepare(
        `INSERT INTO realm_mounts (id, viewer_realm_id, target_realm_id, scope, mounted_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(viewer_realm_id, target_realm_id) DO UPDATE SET
           scope = excluded.scope,
           mounted_by = excluded.mounted_by,
           created_at = excluded.created_at`,
      )
      .run(
        mount.id,
        mount.viewerRealmId,
        mount.targetRealmId,
        mount.scope,
        mount.mountedBy,
        mount.createdAt,
      );
    const viewer = this.getRealm(mount.viewerRealmId);
    this.bumpTopologyVersion(viewer?.orgId);
  }

  deleteMount(viewerRealmId: string, targetRealmId: string): boolean {
    const viewer = this.getRealm(viewerRealmId);
    const res = this.db
      .prepare(
        `DELETE FROM realm_mounts WHERE viewer_realm_id = ? AND target_realm_id = ?`,
      )
      .run(viewerRealmId, targetRealmId);
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpTopologyVersion(viewer?.orgId);
    }
    return changed;
  }

  listMounts(viewerRealmId?: string): RealmMount[] {
    const rows = viewerRealmId
      ? (this.db
          .prepare(
            `SELECT * FROM realm_mounts WHERE viewer_realm_id = ? ORDER BY created_at ASC`,
          )
          .all(viewerRealmId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM realm_mounts ORDER BY created_at ASC`)
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: String(r.id),
      viewerRealmId: String(r.viewer_realm_id),
      targetRealmId: String(r.target_realm_id),
      scope: String(r.scope) as RealmMount["scope"],
      mountedBy: String(r.mounted_by),
      createdAt: String(r.created_at),
    }));
  }

  // ---- Seabed ----

  insertSeabedEntry(entry: SeabedEntry): void {
    this.db
      .prepare(
        `INSERT INTO seabed_entries
         (id, org_id, realm_id, topic_id, kind, author_id, author_kind, author_family, text, blob_sha256, source_ref, metadata_json, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, archived_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.orgId,
        entry.realmId,
        entry.topicId,
        entry.kind,
        entry.authorId,
        entry.authorKind,
        entry.authorFamily,
        entry.text,
        entry.blobSha256,
        entry.sourceRef,
        JSON.stringify(entry.metadata),
        entry.occurredAt,
        entry.originSessionId,
        entry.sensitivity,
        entry.redactedAt,
        entry.redactedBy,
        entry.redactedReason,
        entry.archivedAt ?? null,
        entry.createdAt,
      );
    if (entry.sensitivity !== "secret") {
      this.bumpSeabedRev(entry.realmId);
    }
  }

  getSeabedEntry(id: string): SeabedEntry | null {
    const row = this.db
      .prepare(`SELECT * FROM seabed_entries WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSeabed(row) : null;
  }

  getSeabedEntriesByIds(ids: string[]): SeabedEntry[] {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return [];
    const results: SeabedEntry[] = [];
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT * FROM seabed_entries WHERE id IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        results.push(this.mapSeabed(r));
      }
    }
    return results;
  }

  listSeabedEntries(filter: {
    realmIds: string[];
    kinds?: SeabedKind[];
    authorId?: string;
    topicId?: string;
    since?: string;
    until?: string;
    includeArchived?: boolean;
    excludeSensitivities?: Sensitivity[];
    limit?: number | null;
    offset?: number;
  }): { items: SeabedEntry[]; total: number } {
    if (filter.realmIds.length === 0) {
      return { items: [], total: 0 };
    }
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
      `redacted_at IS NULL`,
      ...(filter.includeArchived ? [] : [`archived_at IS NULL`]),
    ];
    const params: SQLInputValue[] = [...filter.realmIds];

    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);

    if (filter.kinds && filter.kinds.length > 0) {
      where.push(`kind IN (${placeholders(filter.kinds.length)})`);
      params.push(...filter.kinds);
    }
    if (filter.authorId) {
      where.push(`author_id = ?`);
      params.push(filter.authorId);
    }
    if (filter.topicId) {
      where.push(`topic_id = ?`);
      params.push(filter.topicId);
    }
    appendOccurredAtRangeFilter(
      where,
      params,
      "occurred_at",
      filter.since,
      filter.until,
    );

    const whereSql = where.join(" AND ");
    if (filter.limit === null && !filter.offset) {
      const rows = this.db
        .prepare(
          `SELECT * FROM seabed_entries WHERE ${whereSql} ORDER BY (occurred_at IS NULL) ASC, occurred_at DESC, created_at DESC, id DESC`,
        )
        .all(...params) as Array<Record<string, unknown>>;
      const items = rows.map((r) => this.mapSeabed(r));
      return {
        items,
        total: items.length,
      };
    }

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) as c FROM seabed_entries WHERE ${whereSql}`)
      .get(...params) as { c: number };

    const limit = filter.limit === null ? -1 : (filter.limit ?? 50);
    const offset = filter.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM seabed_entries WHERE ${whereSql} ORDER BY (occurred_at IS NULL) ASC, occurred_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      items: rows.map((r) => this.mapSeabed(r)),
      total: Number(totalRow.c),
    };
  }

  listSeabedIdsForScan(filter: {
    realmIds: string[];
    kinds?: SeabedKind[];
    includeArchived?: boolean;
    since?: string;
    until?: string;
    excludeSensitivities?: Sensitivity[];
    entryIds?: readonly string[];
    limit?: number;
  }): string[] {
    if (filter.realmIds.length === 0) {
      return [];
    }
    if (filter.entryIds !== undefined && filter.entryIds.length === 0) {
      return [];
    }
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
      `redacted_at IS NULL`,
      ...(filter.includeArchived ? [] : [`archived_at IS NULL`]),
    ];
    const params: SQLInputValue[] = [...filter.realmIds];

    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);

    if (filter.kinds && filter.kinds.length > 0) {
      where.push(`kind IN (${placeholders(filter.kinds.length)})`);
      params.push(...filter.kinds);
    }
    if (filter.entryIds !== undefined) {
      const uniqueEntryIds = Array.from(new Set(filter.entryIds));
      if (uniqueEntryIds.length === 0) return [];
      if (uniqueEntryIds.length <= 400) {
        where.push(`id IN (${placeholders(uniqueEntryIds.length)})`);
        params.push(...uniqueEntryIds);
      } else {
        where.push(`id IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(uniqueEntryIds));
      }
    }
    appendOccurredAtRangeFilter(
      where,
      params,
      "occurred_at",
      filter.since,
      filter.until,
    );

    const whereSql = where.join(" AND ");
    const hasLimit =
      typeof filter.limit === "number" &&
      Number.isInteger(filter.limit) &&
      filter.limit > 0;
    const limitSql = hasLimit ? " LIMIT ?" : "";
    if (hasLimit) params.push(filter.limit!);
    const rows = this.db
      .prepare(
        `SELECT id FROM seabed_entries WHERE ${whereSql} ORDER BY (meru_iso_ms(occurred_at) IS NULL) ASC, meru_iso_ms(occurred_at) DESC, (meru_iso_ms(created_at) IS NULL) ASC, meru_iso_ms(created_at) DESC, created_at DESC, id ASC${limitSql}`,
      )
      .all(...params) as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  getSeabedVisibilityMetaByIds(ids: string[]): SeabedVisibilityMeta[] {
    if (ids.length === 0) return [];
    const unique = Array.from(new Set(ids));
    const out: SeabedVisibilityMeta[] = [];
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT id, org_id, realm_id, sensitivity, redacted_at FROM seabed_entries WHERE id IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          id: String(r.id),
          orgId: String(r.org_id),
          realmId: String(r.realm_id),
          sensitivity: (r.sensitivity as Sensitivity | null) ?? "internal",
          redactedAt: r.redacted_at ? String(r.redacted_at) : null,
        });
      }
    }
    return out;
  }

  listAllSeabedEntries(): SeabedEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM seabed_entries ORDER BY created_at ASC, rowid ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSeabed(r));
  }

  listSeabedEntriesBatch(afterId: string, limit: number): SeabedEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM seabed_entries WHERE id > ? ORDER BY id ASC LIMIT ?`,
      )
      .all(afterId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSeabed(r));
  }

  archiveSeabedEntries(
    params: ArchiveSeabedEntriesDbParams,
  ): ArchiveSeabedEntriesResult {
    const rawIds = params.ids ?? [];
    if (
      rawIds.some((s) => typeof s === "string" && s.includes("\0")) ||
      (typeof params.sourceRefPrefix === "string" &&
        params.sourceRefPrefix.includes("\0")) ||
      (typeof params.sourceRefPattern === "string" &&
        params.sourceRefPattern.includes("\0")) ||
      (typeof params.reason === "string" && params.reason.includes("\0"))
    ) {
      throw new MindError(
        "INVALID_INPUT",
        "Provenance selectors must not contain NUL bytes",
      );
    }
    const ids = Array.from(
      new Set(rawIds.map((s) => s.trim()).filter(Boolean)),
    );
    const sourceRefPrefix = params.sourceRefPrefix?.trim() || undefined;
    const sourceRefPattern = params.sourceRefPattern?.trim() || undefined;
    if (ids.length === 0 && !sourceRefPrefix && !sourceRefPattern) {
      throw new MindError(
        "INVALID_INPUT",
        "archiveSeabedEntries requires at least one explicit provenance selector (ids, sourceRefPrefix, or sourceRefPattern)",
      );
    }
    let sourceRefGrammar: "like" | "glob" | null = null;
    if (sourceRefPattern) {
      const hasGlobMeta = /[*?[]/.test(sourceRefPattern);
      const useLike =
        !hasGlobMeta &&
        (sourceRefPattern.includes("%") || sourceRefPattern.includes("_"));
      if (useLike) {
        sourceRefGrammar = "like";
        const check = validateLikePatternHasLiteral(sourceRefPattern);
        if (!check.valid) {
          throw new MindError(
            "INVALID_INPUT",
            `sourceRefPattern "${sourceRefPattern}" has an invalid trailing escape backslash`,
          );
        }
        if (!check.hasLiteral) {
          throw new MindError(
            "INVALID_INPUT",
            `sourceRefPattern "${sourceRefPattern}" must contain at least one literal character`,
          );
        }
      } else {
        sourceRefGrammar = "glob";
        if (!validateGlobPatternHasLiteral(sourceRefPattern)) {
          throw new MindError(
            "INVALID_INPUT",
            `sourceRefPattern "${sourceRefPattern}" must contain at least one literal character`,
          );
        }
      }
    }
    if (params.action !== "archive" && params.action !== "unarchive") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid archive action "${String(params.action)}": expected "archive" or "unarchive"`,
      );
    }

    const where: string[] = [`org_id = ?`, `redacted_at IS NULL`];
    const sqlParams: SQLInputValue[] = [params.orgId];

    if (ids.length > 0) {
      where.push(`id IN (${placeholders(ids.length)})`);
      sqlParams.push(...ids);
    }
    if (sourceRefPrefix) {
      where.push(
        `source_ref IS NOT NULL AND substr(source_ref, 1, length(?)) = ?`,
      );
      sqlParams.push(sourceRefPrefix, sourceRefPrefix);
    }
    if (sourceRefPattern && sourceRefGrammar) {
      if (sourceRefGrammar === "like") {
        where.push(`source_ref IS NOT NULL AND source_ref LIKE ? ESCAPE '\\'`);
        sqlParams.push(sourceRefPattern);
      } else {
        where.push(`source_ref IS NOT NULL AND source_ref GLOB ?`);
        sqlParams.push(sourceRefPattern);
      }
    }
    if (params.kind) {
      where.push(`kind = ?`);
      sqlParams.push(params.kind);
    }
    if (params.realmId) {
      where.push(`realm_id = ?`);
      sqlParams.push(params.realmId);
    }
    if (params.createdBefore !== undefined) {
      const cutoffMs = parseStrictSqlCompatibleIsoMs(params.createdBefore);
      if (cutoffMs === null) {
        throw new MindError(
          "INVALID_INPUT",
          `createdBefore must be a valid ISO-8601 date or timestamp, got "${params.createdBefore}"`,
        );
      }
      where.push(`meru_iso_ms(created_at) < ?`);
      sqlParams.push(cutoffMs);
    }
    if (params.occurredBefore !== undefined) {
      const cutoffMs = parseStrictSqlCompatibleIsoMs(params.occurredBefore);
      if (cutoffMs === null) {
        throw new MindError(
          "INVALID_INPUT",
          `occurredBefore must be a valid ISO-8601 date or timestamp, got "${params.occurredBefore}"`,
        );
      }
      where.push(`occurred_at IS NOT NULL AND meru_iso_ms(occurred_at) < ?`);
      sqlParams.push(cutoffMs);
    }

    const whereSql = where.join(" AND ");
    const reason = params.reason.trim();
    const runBody = (): ArchiveSeabedEntriesResult => {
      const matched = this.db
        .prepare(
          `SELECT id, realm_id, archived_at, sensitivity
           FROM seabed_entries
           WHERE ${whereSql}
           ORDER BY created_at DESC, id DESC`,
        )
        .all(...sqlParams) as Array<{
        id: string;
        realm_id: string;
        archived_at: string | null;
        sensitivity: string;
      }>;

      const toChange =
        params.action === "archive"
          ? matched.filter((r) => r.archived_at === null)
          : matched.filter((r) => r.archived_at !== null);

      if (params.dryRun) {
        return {
          dryRun: true,
          action: params.action,
          matchedCount: matched.length,
          changedCount: 0,
          sampleIds: toChange.slice(0, 20).map((r) => String(r.id)),
          reason,
        };
      }

      const nowIso = params.nowIso ?? new Date().toISOString();
      const nextArchivedAt = params.action === "archive" ? nowIso : null;
      const nextFtsStatus =
        params.action === "archive" ? "archived" : "evidence";

      const updateSeabedStmt = this.db.prepare(
        `UPDATE seabed_entries
         SET archived_at = ?
         WHERE id = ? AND org_id = ? AND redacted_at IS NULL`,
      );
      const updateFtsStmt = this.db.prepare(
        `UPDATE fts_docs SET status = ? WHERE item_id = ?`,
      );
      const updateVecPendingStmt = this.db.prepare(
        `UPDATE vec_pending SET status = ? WHERE item_id = ?`,
      );

      let changedCount = 0;
      const changedIds: string[] = [];
      const changedSeabedRealms = new Set<string>();
      for (const row of toChange) {
        const res = updateSeabedStmt.run(nextArchivedAt, row.id, params.orgId);
        if (Number(res.changes) === 1) {
          changedCount += 1;
          if (String(row.sensitivity) !== "secret") {
            changedSeabedRealms.add(String(row.realm_id));
          }
          if (changedIds.length < 20) {
            changedIds.push(String(row.id));
          }
          updateFtsStmt.run(nextFtsStatus, row.id);
          updateVecPendingStmt.run(nextFtsStatus, row.id);
          this.appendChangeLog({
            orgId: params.orgId,
            realmId: String(row.realm_id),
            entityType: "seabed",
            entityId: String(row.id),
            op: params.action,
            assetClass: "seabed",
            actorId: params.actorId,
            createdAt: nowIso,
          });
        }
      }

      if (changedSeabedRealms.size > 0) {
        for (const rid of changedSeabedRealms) {
          this.bumpSeabedRev(rid);
        }
        this.bumpRetrievalRev();
      }

      return {
        dryRun: false,
        action: params.action,
        matchedCount: matched.length,
        changedCount,
        sampleIds: changedIds,
        reason,
      };
    };

    return params.dryRun
      ? this.readTransaction(runBody)
      : this.transaction(runBody);
  }

  private mapSeabed(row: Record<string, unknown>): SeabedEntry {
    let metadata: Record<string, unknown> = {};
    if (row.metadata_json) {
      try {
        const parsed = JSON.parse(String(row.metadata_json)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = {};
      }
    }
    return {
      id: String(row.id),
      orgId: String(row.org_id ?? ""),
      realmId: String(row.realm_id),
      topicId: row.topic_id ? String(row.topic_id) : null,
      kind: String(row.kind) as SeabedKind,
      authorId: String(row.author_id),
      authorKind: String(row.author_kind) as SeabedEntry["authorKind"],
      authorFamily: row.author_family ? String(row.author_family) : null,
      text: String(row.text),
      blobSha256: row.blob_sha256 ? String(row.blob_sha256) : null,
      sourceRef: row.source_ref ? String(row.source_ref) : null,
      metadata,
      occurredAt: row.occurred_at == null ? null : String(row.occurred_at),
      originSessionId:
        typeof row.origin_session_id === "string"
          ? row.origin_session_id
          : null,
      sensitivity: (row.sensitivity
        ? String(row.sensitivity)
        : "internal") as Sensitivity,
      redactedAt: row.redacted_at != null ? String(row.redacted_at) : null,
      redactedBy: row.redacted_by ? String(row.redacted_by) : null,
      redactedReason: row.redacted_reason ? String(row.redacted_reason) : null,
      archivedAt: row.archived_at != null ? String(row.archived_at) : null,
      createdAt: String(row.created_at),
    };
  }

  // ---- Ledger Records ----

  insertRecord(record: LedgerRecord): void {
    const supersedesList =
      record.supersedesIds && record.supersedesIds.length > 0
        ? Array.from(new Set(record.supersedesIds))
        : record.supersedesId
          ? [record.supersedesId]
          : [];
    const supersedesId = supersedesList[0] ?? null;
    const supersedesIdsJson =
      supersedesList.length > 0 ? JSON.stringify(supersedesList) : null;
    this.db
      .prepare(
        `INSERT INTO records
         (id, org_id, realm_id, thing_id, kind, ext_kind, status, supersedes_id, supersedes_ids_json, superseded_by_id, applies_when, retired_by_id, author_id, author_kind, author_family, confirmed_by_human, about_explicit_none, title, payload_json, refs_json, external_ref, source_ref, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.orgId,
        record.realmId,
        record.thingId,
        record.kind,
        record.extKind,
        record.status,
        supersedesId,
        supersedesIdsJson,
        record.supersededById,
        record.appliesWhen ?? null,
        record.retiredById ?? null,
        record.authorId,
        record.authorKind,
        record.authorFamily,
        record.confirmedByHuman ? 1 : 0,
        record.aboutExplicitNone ? 1 : 0,
        record.title,
        JSON.stringify(record.payload),
        JSON.stringify(record.refs),
        record.externalRef,
        record.sourceRef,
        record.occurredAt,
        record.originSessionId,
        record.sensitivity,
        record.redactedAt,
        record.redactedBy,
        record.redactedReason,
        record.createdAt,
      );
    if (record.sensitivity !== "secret") {
      this.bumpLedgerRev(record.realmId);
    }
  }

  setRecordAboutExplicitNone(id: string, value: boolean): boolean {
    const res = this.db
      .prepare(`UPDATE records SET about_explicit_none = ? WHERE id = ?`)
      .run(value ? 1 : 0, id);
    return Number(res.changes) > 0;
  }

  markRecordSuperseded(oldId: string, newId: string, orgId?: string): boolean {
    const res = orgId
      ? this.db
          .prepare(
            `UPDATE records
             SET superseded_by_id = ?, status = 'superseded'
             WHERE id = ? AND org_id = ? AND status = 'active' AND superseded_by_id IS NULL AND retired_by_id IS NULL`,
          )
          .run(newId, oldId, orgId)
      : this.db
          .prepare(
            `UPDATE records
             SET superseded_by_id = ?, status = 'superseded'
             WHERE id = ? AND status = 'active' AND superseded_by_id IS NULL AND retired_by_id IS NULL`,
          )
          .run(newId, oldId);
    const changed = Number(res.changes) === 1;
    if (changed) {
      this.bumpRevForEntryId(oldId);
    }
    return changed;
  }

  markRecordRetired(oldId: string, retiredById: string, orgId?: string): boolean {
    const res = orgId
      ? this.db
          .prepare(
            `UPDATE records
             SET status = 'retired', retired_by_id = ?
             WHERE id = ? AND org_id = ? AND status = 'active' AND superseded_by_id IS NULL AND retired_by_id IS NULL`,
          )
          .run(retiredById, oldId, orgId)
      : this.db
          .prepare(
            `UPDATE records
             SET status = 'retired', retired_by_id = ?
             WHERE id = ? AND status = 'active' AND superseded_by_id IS NULL AND retired_by_id IS NULL`,
          )
          .run(retiredById, oldId);
    const changed = Number(res.changes) === 1;
    if (changed) {
      this.bumpRevForEntryId(oldId);
    }
    return changed;
  }

  listRecordIdsRetiredBy(orgId: string, retiredById: string): string[] {
    if (!orgId || !retiredById) return [];
    const rows = this.db
      .prepare(
        `SELECT id FROM records WHERE org_id = ? AND retired_by_id = ? ORDER BY id ASC`,
      )
      .all(orgId, retiredById) as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  listRetiredRecordIdsByRetirer(retirerId: string, orgId?: string): string[] {
    if (!retirerId) return [];
    const rows = orgId
      ? (this.db
          .prepare(
            `SELECT id FROM records WHERE org_id = ? AND retired_by_id = ? ORDER BY id ASC`,
          )
          .all(orgId, retirerId) as Array<{ id: string }>)
      : (this.db
          .prepare(
            `SELECT id FROM records WHERE retired_by_id = ? ORDER BY id ASC`,
          )
          .all(retirerId) as Array<{ id: string }>);
    return rows.map((r) => String(r.id));
  }

  reclassifyRecordKind(params: {
    id: string;
    orgId: string;
    expectedKind: RecordKind;
    targetKind: RecordKind;
    appliesWhen?: string | null;
  }): boolean {
    const updateAppliesWhen = params.appliesWhen !== undefined;
    return this.transaction(() => {
      const res = updateAppliesWhen
        ? this.db
            .prepare(
              `UPDATE records
               SET kind = ?, applies_when = ?
               WHERE id = ? AND org_id = ? AND kind = ? AND redacted_at IS NULL AND status != 'retracted'`,
            )
            .run(
              params.targetKind,
              params.appliesWhen ?? null,
              params.id,
              params.orgId,
              params.expectedKind,
            )
        : this.db
            .prepare(
              `UPDATE records
               SET kind = ?
               WHERE id = ? AND org_id = ? AND kind = ? AND redacted_at IS NULL AND status != 'retracted'`,
            )
            .run(params.targetKind, params.id, params.orgId, params.expectedKind);
      if (Number(res.changes) !== 1) {
        return false;
      }
      this.db
        .prepare(`UPDATE fts_docs SET kind = ? WHERE item_id = ?`)
        .run(params.targetKind, params.id);
      const rec = this.getRecord(params.id);
      if (rec && rec.sensitivity !== "secret") {
        this.bumpLedgerRev(rec.realmId);
        if (updateAppliesWhen) {
          const delVecRes = this.db
            .prepare(`DELETE FROM vec_embeddings WHERE item_id = ?`)
            .run(rec.id);
          if (Number(delVecRes.changes) > 0) {
            this.bumpVectorLedgerRev(rec.realmId);
          }
          if (rec.redactedAt === null && rec.status !== "retracted") {
            this.markVectorPending({
              itemId: rec.id,
              sourceType: "record",
              orgId: rec.orgId,
              realmId: rec.realmId,
              status: rec.status,
              text: "",
              queuedAt: new Date().toISOString(),
            });
          }
        }
        this.bumpRetrievalRev();
      }
      return true;
    });
  }

  getRecord(id: string): LedgerRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM records WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRecord(row) : null;
  }

  getRecordsByIds(ids: string[]): LedgerRecord[] {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return [];
    const results: LedgerRecord[] = [];
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT * FROM records WHERE id IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        results.push(this.mapRecord(r));
      }
    }
    return results;
  }

  findActiveRecordBySourceRef(
    orgId: string,
    sourceRef: string,
    realmId?: string,
  ): LedgerRecord | null {
    const row = realmId
      ? (this.db
          .prepare(
            `SELECT * FROM records
             WHERE org_id = ? AND source_ref = ? AND status = 'active' AND realm_id = ? AND redacted_at IS NULL
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(orgId, sourceRef, realmId) as Record<string, unknown> | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM records
             WHERE org_id = ? AND source_ref = ? AND status = 'active' AND redacted_at IS NULL
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(orgId, sourceRef) as Record<string, unknown> | undefined);
    return row ? this.mapRecord(row) : null;
  }

  findLatestRecordBySourceRef(
    orgId: string,
    sourceRef: string,
    realmId?: string,
  ): LedgerRecord | null {
    const row = realmId
      ? (this.db
          .prepare(
            `SELECT * FROM records
             WHERE org_id = ? AND source_ref = ? AND realm_id = ? AND redacted_at IS NULL AND status != 'retracted'
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(orgId, sourceRef, realmId) as Record<string, unknown> | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM records
             WHERE org_id = ? AND source_ref = ? AND redacted_at IS NULL AND status != 'retracted'
             ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(orgId, sourceRef) as Record<string, unknown> | undefined);
    return row ? this.mapRecord(row) : null;
  }

  findActiveRecordsBySourceRefInRealms(
    orgId: string,
    sourceRef: string,
    realmIds: string[],
    options?: { excludeSecret?: boolean },
  ): LedgerRecord[] {
    if (realmIds.length === 0) return [];
    const secretClause = options?.excludeSecret
      ? `AND sensitivity != 'secret'`
      : ``;
    const rows = this.db
      .prepare(
        `SELECT * FROM records
         WHERE org_id = ? AND source_ref = ? AND status = 'active' AND redacted_at IS NULL ${secretClause}
           AND realm_id IN (${placeholders(realmIds.length)})
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(orgId, sourceRef, ...realmIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  hasRealmSourceRefMoveOut(
    orgId: string,
    realmId: string,
    sourceRef: string,
    options?: { excludeSecret?: boolean },
  ): boolean {
    const excludeSecret = options?.excludeSecret !== false;
    const secretClause = excludeSecret ? `AND r.sensitivity != 'secret'` : ``;
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM change_log cl
         INNER JOIN records r ON r.id = cl.entity_id
         WHERE cl.org_id = ?
           AND cl.realm_id = ?
           AND cl.entity_type = 'record'
           AND cl.op = 'move_out'
           AND r.org_id = ?
           AND r.source_ref = ?
           AND r.redacted_at IS NULL
           AND r.status != 'retracted'
           ${secretClause}
         LIMIT 1`,
      )
      .get(orgId, realmId, orgId, sourceRef) as { hit: number } | undefined;
    return Boolean(row);
  }

  findLatestRecordsBySourceRefInRealms(
    orgId: string,
    sourceRef: string,
    realmIds: string[],
    options?: { excludeSecret?: boolean },
  ): LedgerRecord[] {
    if (realmIds.length === 0) return [];
    const secretClause = options?.excludeSecret
      ? `AND sensitivity != 'secret'`
      : ``;
    // Fetch strictly 1 latest non-redacted record per realm (preferring active) to avoid OOM on long histories
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *,
             ROW_NUMBER() OVER (
               PARTITION BY realm_id
               ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
             ) AS _rn
           FROM records
           WHERE org_id = ? AND source_ref = ? AND redacted_at IS NULL AND status != 'retracted' ${secretClause}
             AND realm_id IN (${placeholders(realmIds.length)})
         ) WHERE _rn = 1
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at DESC`,
      )
      .all(orgId, sourceRef, ...realmIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  findLatestRecordByPayloadSourceIdInRealms(
    orgId: string,
    sourceId: string,
    realmIds: string[],
    options?: { excludeSecret?: boolean },
  ): LedgerRecord | null {
    if (realmIds.length === 0) return null;
    const secretClause = options?.excludeSecret
      ? `AND sensitivity != 'secret'`
      : ``;
    const row = this.db
      .prepare(
        `SELECT * FROM records
         WHERE org_id = ? AND redacted_at IS NULL AND status != 'retracted' ${secretClause}
           AND realm_id IN (${placeholders(realmIds.length)})
           AND json_extract(payload_json, '$.sourceId') IS NOT NULL
           AND json_extract(payload_json, '$.sourceId') = ?
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(orgId, ...realmIds, sourceId) as Record<string, unknown> | undefined;
    return row ? this.mapRecord(row) : null;
  }

  findSeabedBySourceRefInRealms(
    orgId: string,
    sourceRef: string,
    realmIds: string[],
    options?: { excludeSecret?: boolean; limitPerRealm?: number },
  ): SeabedEntry[] {
    if (realmIds.length === 0) return [];
    const secretClause = options?.excludeSecret
      ? `AND sensitivity != 'secret'`
      : ``;
    const limitPerRealm = Math.max(1, Math.floor(options?.limitPerRealm ?? 20));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *,
             ROW_NUMBER() OVER (
               PARTITION BY realm_id
               ORDER BY created_at DESC, rowid DESC
             ) AS _rn
           FROM seabed_entries
           WHERE org_id = ? AND source_ref = ? AND redacted_at IS NULL ${secretClause}
             AND realm_id IN (${placeholders(realmIds.length)})
         ) WHERE _rn <= ?
         ORDER BY created_at DESC`,
      )
      .all(orgId, sourceRef, ...realmIds, limitPerRealm) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSeabed(r));
  }

  listImportedSourceRefsInRealms(
    orgId: string,
    ledgerRealmIds: string[],
    seabedRealmIds: string[],
    options?: { excludeSecret?: boolean },
  ): Array<{
    sourceRef: string;
    realmId: string;
    layer: "record" | "seabed";
    entryId: string;
    status: string;
  }> {
    const excludeSecret = options?.excludeSecret !== false;
    const secretClause = excludeSecret ? `AND sensitivity != 'secret'` : ``;
    const out: Array<{
      sourceRef: string;
      realmId: string;
      layer: "record" | "seabed";
      entryId: string;
      status: string;
    }> = [];
    if (ledgerRealmIds.length > 0) {
      const recRows = this.db
        .prepare(
          `SELECT id, realm_id, source_ref, status
           FROM records
           WHERE org_id = ?
             AND source_ref IS NOT NULL
             AND source_ref != ''
             AND redacted_at IS NULL
             AND status != 'retracted' ${secretClause}
             AND (status = 'active' OR superseded_by_id IS NULL)
             AND realm_id IN (${placeholders(ledgerRealmIds.length)})
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(orgId, ...ledgerRealmIds) as Array<{
        id: string;
        realm_id: string;
        source_ref: string;
        status: string;
      }>;
      for (const r of recRows) {
        out.push({
          sourceRef: String(r.source_ref),
          realmId: String(r.realm_id),
          layer: "record",
          entryId: String(r.id),
          status: String(r.status),
        });
      }
    }
    if (seabedRealmIds.length > 0) {
      const seaRows = this.db
        .prepare(
          `SELECT id, realm_id, source_ref, archived_at
           FROM seabed_entries
           WHERE org_id = ?
             AND source_ref IS NOT NULL
             AND source_ref != ''
             AND redacted_at IS NULL ${secretClause}
             AND realm_id IN (${placeholders(seabedRealmIds.length)})
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(orgId, ...seabedRealmIds) as Array<{
        id: string;
        realm_id: string;
        source_ref: string;
        archived_at: string | null;
      }>;
      for (const s of seaRows) {
        out.push({
          sourceRef: String(s.source_ref),
          realmId: String(s.realm_id),
          layer: "seabed",
          entryId: String(s.id),
          status: s.archived_at != null ? "archived" : "evidence",
        });
      }
    }
    return out;
  }

  findRecordsByExternalRef(
    orgId: string,
    externalRef: string,
    realmIds?: string[],
    excludeSensitivities: Sensitivity[] = ["secret"],
    options?: { includeSuperseded?: boolean },
  ): LedgerRecord[] {
    if (realmIds && realmIds.length === 0) return [];
    const where: string[] = [
      `org_id = ?`,
      `external_ref = ?`,
      options?.includeSuperseded
        ? `status IN ('active', 'superseded', 'retired')`
        : `status = 'active'`,
      `redacted_at IS NULL`,
    ];
    const params: SQLInputValue[] = [orgId, externalRef];
    if (realmIds && realmIds.length > 0) {
      where.push(`realm_id IN (${placeholders(realmIds.length)})`);
      params.push(...realmIds);
    }
    appendSensitivityExclusion(where, params, "sensitivity", excludeSensitivities);
    const rows = this.db
      .prepare(
        `SELECT * FROM records WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  listRecords(filter: {
    realmIds: string[];
    thingId?: string;
    kinds?: RecordKind[];
    authorId?: string;
    externalRef?: string;
    includeSuperseded?: boolean;
    since?: string;
    until?: string;
    excludeSensitivities?: Sensitivity[];
    limit?: number | null;
    offset?: number;
  }): { items: LedgerRecord[]; total: number } {
    if (filter.realmIds.length === 0) {
      return { items: [], total: 0 };
    }
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];

    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);

    if (!filter.includeSuperseded) {
      where.push(`status = 'active'`);
      where.push(`redacted_at IS NULL`);
    }
    if (filter.thingId) {
      where.push(`thing_id = ?`);
      params.push(filter.thingId);
    }
    if (filter.kinds && filter.kinds.length > 0) {
      where.push(`kind IN (${placeholders(filter.kinds.length)})`);
      params.push(...filter.kinds);
    }
    if (filter.authorId) {
      where.push(`author_id = ?`);
      params.push(filter.authorId);
    }
    if (filter.externalRef) {
      where.push(`external_ref = ?`);
      params.push(filter.externalRef);
    }
    appendOccurredAtRangeFilter(
      where,
      params,
      "occurred_at",
      filter.since,
      filter.until,
    );

    const whereSql = where.join(" AND ");
    if (filter.limit === null && !filter.offset) {
      const rows = this.db
        .prepare(
          `SELECT * FROM records WHERE ${whereSql} ORDER BY (occurred_at IS NULL) ASC, occurred_at DESC, created_at DESC, id DESC`,
        )
        .all(...params) as Array<Record<string, unknown>>;
      const items = rows.map((r) => this.mapRecord(r));
      return {
        items,
        total: items.length,
      };
    }

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) as c FROM records WHERE ${whereSql}`)
      .get(...params) as { c: number };

    const limit = filter.limit === null ? -1 : (filter.limit ?? 50);
    const offset = filter.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM records WHERE ${whereSql} ORDER BY (occurred_at IS NULL) ASC, occurred_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      items: rows.map((r) => this.mapRecord(r)),
      total: Number(totalRow.c),
    };
  }

  listRecordIdsForScan(filter: {
    realmIds: string[];
    kinds?: RecordKind[];
    includeSuperseded?: boolean;
    since?: string;
    until?: string;
    excludeSensitivities?: Sensitivity[];
    entryIds?: readonly string[];
    limit?: number;
  }): string[] {
    if (filter.realmIds.length === 0) {
      return [];
    }
    if (filter.entryIds !== undefined && filter.entryIds.length === 0) {
      return [];
    }
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
      `redacted_at IS NULL`,
      filter.includeSuperseded ? `status != 'retracted'` : `status = 'active'`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];

    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);

    if (filter.kinds && filter.kinds.length > 0) {
      where.push(`kind IN (${placeholders(filter.kinds.length)})`);
      params.push(...filter.kinds);
    }
    if (filter.entryIds !== undefined) {
      const uniqueEntryIds = Array.from(new Set(filter.entryIds));
      if (uniqueEntryIds.length === 0) return [];
      if (uniqueEntryIds.length <= 400) {
        where.push(`id IN (${placeholders(uniqueEntryIds.length)})`);
        params.push(...uniqueEntryIds);
      } else {
        where.push(`id IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(uniqueEntryIds));
      }
    }
    appendOccurredAtRangeFilter(
      where,
      params,
      "occurred_at",
      filter.since,
      filter.until,
    );

    const whereSql = where.join(" AND ");
    const hasLimit =
      typeof filter.limit === "number" &&
      Number.isInteger(filter.limit) &&
      filter.limit > 0;
    const limitSql = hasLimit ? " LIMIT ?" : "";
    if (hasLimit) params.push(filter.limit!);
    const rows = this.db
      .prepare(
        `SELECT id FROM records WHERE ${whereSql} ORDER BY (meru_iso_ms(occurred_at) IS NULL) ASC, meru_iso_ms(occurred_at) DESC, (meru_iso_ms(created_at) IS NULL) ASC, meru_iso_ms(created_at) DESC, created_at DESC, id ASC${limitSql}`,
      )
      .all(...params) as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  getRecordVisibilityMetaByIds(ids: string[]): RecordVisibilityMeta[] {
    if (ids.length === 0) return [];
    const unique = Array.from(new Set(ids));
    const out: RecordVisibilityMeta[] = [];
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT id, org_id, realm_id, kind, status, sensitivity, redacted_at, thing_id, external_ref FROM records WHERE id IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          id: String(r.id),
          orgId: String(r.org_id),
          realmId: String(r.realm_id),
          kind: r.kind as RecordKind,
          status: r.status as LedgerRecord["status"],
          sensitivity: (r.sensitivity as Sensitivity | null) ?? "internal",
          redactedAt: r.redacted_at ? String(r.redacted_at) : null,
          thingId: r.thing_id ? String(r.thing_id) : null,
          externalRef: r.external_ref ? String(r.external_ref) : null,
        });
      }
    }
    return out;
  }

  listRecordVisibilityMetaByExternalRef(
    orgId: string,
    externalRef: string,
    realmIds?: string[],
    excludeSensitivities: Sensitivity[] = ["secret"],
    options?: { includeSuperseded?: boolean },
  ): RecordVisibilityMeta[] {
    if (realmIds && realmIds.length === 0) return [];
    const where: string[] = [
      `org_id = ?`,
      `external_ref = ?`,
      options?.includeSuperseded
        ? `status IN ('active', 'superseded', 'retired')`
        : `status = 'active'`,
      `redacted_at IS NULL`,
    ];
    const params: SQLInputValue[] = [orgId, externalRef];
    if (realmIds && realmIds.length > 0) {
      where.push(`realm_id IN (${placeholders(realmIds.length)})`);
      params.push(...realmIds);
    }
    appendSensitivityExclusion(where, params, "sensitivity", excludeSensitivities);
    const rows = this.db
      .prepare(
        `SELECT id, org_id, realm_id, kind, status, sensitivity, redacted_at, thing_id, external_ref FROM records WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      orgId: String(r.org_id),
      realmId: String(r.realm_id),
      kind: r.kind as RecordKind,
      status: r.status as LedgerRecord["status"],
      sensitivity: (r.sensitivity as Sensitivity | null) ?? "internal",
      redactedAt: r.redacted_at ? String(r.redacted_at) : null,
      thingId: r.thing_id ? String(r.thing_id) : null,
      externalRef: r.external_ref ? String(r.external_ref) : null,
    }));
  }

  listRecordVisibilityMetaByThingIds(filter: {
    orgId: string;
    realmIds: string[];
    thingIds: string[];
    includeSuperseded?: boolean;
    excludeSensitivities?: Sensitivity[];
  }): RecordVisibilityMeta[] {
    if (filter.realmIds.length === 0 || filter.thingIds.length === 0) return [];
    const uniqueThingIds = Array.from(new Set(filter.thingIds));
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const out: RecordVisibilityMeta[] = [];
    const CHUNK = 400;
    for (let i = 0; i < uniqueThingIds.length; i += CHUNK) {
      const slice = uniqueThingIds.slice(i, i + CHUNK);
      const where: string[] = [
        `org_id = ?`,
        `realm_id IN (${placeholders(filter.realmIds.length)})`,
        `thing_id IN (${placeholders(slice.length)})`,
        `redacted_at IS NULL`,
        filter.includeSuperseded ? `status != 'retracted'` : `status = 'active'`,
      ];
      const params: SQLInputValue[] = [
        filter.orgId,
        ...filter.realmIds,
        ...slice,
      ];
      appendSensitivityExclusion(where, params, "sensitivity", excludeSens);
      const rows = this.db
        .prepare(
          `SELECT id, org_id, realm_id, kind, status, sensitivity, redacted_at, thing_id, external_ref FROM records WHERE ${where.join(" AND ")}`,
        )
        .all(...params) as Array<Record<string, unknown>>;
      for (const r of rows) {
        out.push({
          id: String(r.id),
          orgId: String(r.org_id),
          realmId: String(r.realm_id),
          kind: r.kind as RecordKind,
          status: r.status as LedgerRecord["status"],
          sensitivity: (r.sensitivity as Sensitivity | null) ?? "internal",
          redactedAt: r.redacted_at ? String(r.redacted_at) : null,
          thingId: r.thing_id ? String(r.thing_id) : null,
          externalRef: r.external_ref ? String(r.external_ref) : null,
        });
      }
    }
    return out;
  }

  listRecordsWindow(params: {
    realmIds: string[];
    anchorTime: string;
    anchorId: string;
    direction: "before" | "after";
    timeBasis?: "occurred_at" | "created_at";
    limit: number;
    excludeSensitivities?: Sensitivity[];
  }): LedgerRecord[] {
    if (params.realmIds.length === 0 || params.limit <= 0) return [];
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const timeCol =
      params.timeBasis === "created_at" ? "created_at" : "occurred_at";
    const where: string[] = [
      `realm_id IN (${placeholders(params.realmIds.length)})`,
      `redacted_at IS NULL`,
      `status != 'retracted'`,
      `id != ?`,
    ];
    if (timeCol === "occurred_at") {
      where.push(`occurred_at IS NOT NULL`);
    }
    const sqlParams: SQLInputValue[] = [...params.realmIds, params.anchorId];
    appendSensitivityExclusion(where, sqlParams, "sensitivity", excludeSens);
    if (params.direction === "before") {
      where.push(`(${timeCol} < ? OR (${timeCol} = ? AND id < ?))`);
      sqlParams.push(params.anchorTime, params.anchorTime, params.anchorId);
    } else {
      where.push(`(${timeCol} > ? OR (${timeCol} = ? AND id > ?))`);
      sqlParams.push(params.anchorTime, params.anchorTime, params.anchorId);
    }
    const order =
      params.direction === "before"
        ? `ORDER BY ${timeCol} DESC, id DESC`
        : `ORDER BY ${timeCol} ASC, id ASC`;
    const rows = this.db
      .prepare(
        `SELECT * FROM records WHERE ${where.join(" AND ")} ${order} LIMIT ?`,
      )
      .all(...sqlParams, params.limit) as Array<Record<string, unknown>>;
    const mapped = rows.map((r) => this.mapRecord(r));
    return params.direction === "before" ? mapped.reverse() : mapped;
  }

  listSeabedWindow(params: {
    realmIds: string[];
    anchorTime: string;
    anchorId: string;
    direction: "before" | "after";
    timeBasis?: "occurred_at" | "created_at";
    limit: number;
    excludeSensitivities?: Sensitivity[];
  }): SeabedEntry[] {
    if (params.realmIds.length === 0 || params.limit <= 0) return [];
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const timeCol =
      params.timeBasis === "created_at" ? "created_at" : "occurred_at";
    const where: string[] = [
      `realm_id IN (${placeholders(params.realmIds.length)})`,
      `redacted_at IS NULL`,
      `id != ?`,
    ];
    if (timeCol === "occurred_at") {
      where.push(`occurred_at IS NOT NULL`);
    }
    const sqlParams: SQLInputValue[] = [...params.realmIds, params.anchorId];
    appendSensitivityExclusion(where, sqlParams, "sensitivity", excludeSens);
    if (params.direction === "before") {
      where.push(`(${timeCol} < ? OR (${timeCol} = ? AND id < ?))`);
      sqlParams.push(params.anchorTime, params.anchorTime, params.anchorId);
    } else {
      where.push(`(${timeCol} > ? OR (${timeCol} = ? AND id > ?))`);
      sqlParams.push(params.anchorTime, params.anchorTime, params.anchorId);
    }
    const order =
      params.direction === "before"
        ? `ORDER BY ${timeCol} DESC, id DESC`
        : `ORDER BY ${timeCol} ASC, id ASC`;
    const rows = this.db
      .prepare(
        `SELECT * FROM seabed_entries WHERE ${where.join(" AND ")} ${order} LIMIT ?`,
      )
      .all(...sqlParams, params.limit) as Array<Record<string, unknown>>;
    const mapped = rows.map((r) => this.mapSeabed(r));
    return params.direction === "before" ? mapped.reverse() : mapped;
  }

  listAllRecords(): LedgerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM records ORDER BY created_at ASC, rowid ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  listRecordsBatch(afterId: string, limit: number): LedgerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM records WHERE id > ? ORDER BY id ASC LIMIT ?`)
      .all(afterId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  listActorActivityCandidates(params: {
    orgId: string;
    authorId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    kind?:
      | "all"
      | "decision"
      | "finding"
      | "proposal"
      | "claim"
      | "rule"
      | "raw";
    cursor?: { createdAt: string; id: string } | null;
    limit: number;
  }): ActorActivityCandidateRow[] {
    const branches: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    const kindFilter = params.kind ?? "all";
    const includeRecords = kindFilter !== "raw";
    const includeSeabed = kindFilter === "all" || kindFilter === "raw";

    if (includeRecords && params.ledgerRealmIds.length > 0) {
      const conds = [
        `org_id = ?`,
        `unicode_lower(author_id) = unicode_lower(?)`,
        `realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
        `redacted_at IS NULL`,
        `sensitivity != 'secret'`,
        `status IN ('active', 'superseded', 'retired')`,
      ];
      sqlParams.push(params.orgId, params.authorId, ...params.ledgerRealmIds);
      if (kindFilter !== "all") {
        conds.push(`kind = ?`);
        sqlParams.push(kindFilter);
      }
      if (params.cursor) {
        conds.push(`(created_at < ? OR (created_at = ? AND id < ?))`);
        sqlParams.push(
          params.cursor.createdAt,
          params.cursor.createdAt,
          params.cursor.id,
        );
      }
      branches.push(
        `SELECT 'record' AS source_type, id, created_at FROM records WHERE ${conds.join(" AND ")}`,
      );
    }

    if (includeSeabed && params.seabedRealmIds.length > 0) {
      const conds = [
        `org_id = ?`,
        `unicode_lower(author_id) = unicode_lower(?)`,
        `realm_id IN (${placeholders(params.seabedRealmIds.length)})`,
        `redacted_at IS NULL`,
        `sensitivity != 'secret'`,
      ];
      sqlParams.push(params.orgId, params.authorId, ...params.seabedRealmIds);
      if (params.cursor) {
        conds.push(`(created_at < ? OR (created_at = ? AND id < ?))`);
        sqlParams.push(
          params.cursor.createdAt,
          params.cursor.createdAt,
          params.cursor.id,
        );
      }
      branches.push(
        `SELECT 'seabed' AS source_type, id, created_at FROM seabed_entries WHERE ${conds.join(" AND ")}`,
      );
    }

    if (branches.length === 0 || params.limit <= 0) {
      return [];
    }

    const unionSql =
      branches.length === 1
        ? branches[0]!
        : `SELECT source_type, id, created_at FROM (${branches.join(" UNION ALL ")})`;
    const rows = this.db
      .prepare(`${unionSql} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...sqlParams, params.limit) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      sourceType: row.source_type === "seabed" ? "seabed" : "record",
      id: String(row.id),
      createdAt: String(row.created_at),
    }));
  }

  listPendingHumanQuestions(filter: {
    realmIds: string[];
    excludeSensitivities?: Sensitivity[];
    limit?: number;
    nowMs?: number;
    windowDays?: number;
  }): {
    items: LedgerRecord[];
    total: number;
    olderCount: number;
    windowDays: number;
  } {
    const windowDays = filter.windowDays ?? RECENT_PROPOSAL_WINDOW_DAYS;
    if (filter.realmIds.length === 0) {
      return { items: [], total: 0, olderCount: 0, windowDays };
    }
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const nowMs = filter.nowMs ?? Date.now();
    const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
    const where: string[] = [
      `p.realm_id IN (${placeholders(filter.realmIds.length)})`,
      `p.kind = 'proposal'`,
      `p.status = 'active'`,
      `p.superseded_by_id IS NULL`,
      `p.redacted_at IS NULL`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];
    appendSensitivityExclusion(where, params, "p.sensitivity", excludeSens);
    where.push(`NOT ${LEGACY_HUMAN_VERDICT_SETTLED_EXISTS_SQL}`);

    const whereSql = where.join(" AND ");
    const countsRow = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${PROPOSAL_TS_SQL} >= ? THEN 1 ELSE 0 END), 0) AS recent_c,
           COALESCE(SUM(CASE WHEN ${PROPOSAL_TS_SQL} IS NULL OR ${PROPOSAL_TS_SQL} < ? THEN 1 ELSE 0 END), 0) AS older_c
         FROM records p
         WHERE ${whereSql}`,
      )
      .get(cutoffMs, cutoffMs, ...params) as {
      recent_c: number;
      older_c: number;
    };
    const limit = filter.limit ?? 50;
    const rows = this.db
      .prepare(
        `SELECT p.* FROM records p
         WHERE ${whereSql} AND ${PROPOSAL_TS_SQL} >= ?
         ORDER BY ${PROPOSAL_TS_SQL} DESC, p.created_at DESC, p.id DESC
         LIMIT ?`,
      )
      .all(...params, cutoffMs, limit) as Array<Record<string, unknown>>;
    return {
      items: rows.map((r) => this.mapRecord(r)),
      total: Number(countsRow.recent_c),
      olderCount: Number(countsRow.older_c),
      windowDays,
    };
  }

  listStalePendingHumanQuestions(filter: {
    realmIds: string[];
    excludeSensitivities?: Sensitivity[];
    limit?: number;
    nowMs?: number;
    windowDays?: number;
  }): {
    items: LedgerRecord[];
    total: number;
    windowDays: number;
  } {
    const windowDays = filter.windowDays ?? RECENT_PROPOSAL_WINDOW_DAYS;
    if (filter.realmIds.length === 0) {
      return { items: [], total: 0, windowDays };
    }
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const nowMs = filter.nowMs ?? Date.now();
    const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
    const where: string[] = [
      `p.realm_id IN (${placeholders(filter.realmIds.length)})`,
      `p.kind = 'proposal'`,
      `p.status = 'active'`,
      `p.superseded_by_id IS NULL`,
      `p.redacted_at IS NULL`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];
    appendSensitivityExclusion(where, params, "p.sensitivity", excludeSens);
    where.push(`NOT ${LEGACY_HUMAN_VERDICT_SETTLED_EXISTS_SQL}`);
    where.push(`(${PROPOSAL_TS_SQL} IS NULL OR ${PROPOSAL_TS_SQL} < ?)`);
    params.push(cutoffMs);

    const whereSql = where.join(" AND ");
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM records p WHERE ${whereSql}`)
      .get(...params) as { c: number };
    const limit = filter.limit ?? 50;
    const rows = this.db
      .prepare(
        `SELECT p.* FROM records p
         WHERE ${whereSql}
         ORDER BY (${PROPOSAL_TS_SQL} IS NULL) ASC, ${PROPOSAL_TS_SQL} ASC, p.created_at ASC, p.id ASC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return {
      items: rows.map((r) => this.mapRecord(r)),
      total: Number(countRow.c),
      windowDays,
    };
  }

  findLegacySettlingHumanVerdictForProposal(
    realmId: string,
    proposalId: string,
  ): LedgerRecord | null {
    const row = this.db
      .prepare(
        `SELECT v.* FROM records v
         WHERE v.realm_id = ?
           AND ${LEGACY_HUMAN_VERDICT_WHERE_CLAUSE}
           AND json_extract(v.payload_json, '$.proposalId') = ?
         ORDER BY v.created_at DESC, v.id DESC
         LIMIT 1`,
      )
      .get(realmId, proposalId) as Record<string, unknown> | undefined;
    return row ? this.mapRecord(row) : null;
  }

  findLegacySettlingHumanVerdictsByRealm(
    realmId: string,
    proposalIds: string[],
  ): Map<string, LedgerRecord> {
    const out = new Map<string, LedgerRecord>();
    const unique = Array.from(new Set(proposalIds));
    if (unique.length === 0) return out;
    const chunkSize = 400;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const rows = this.db
        .prepare(
          `SELECT v.* FROM records v
           WHERE v.realm_id = ?
             AND ${LEGACY_HUMAN_VERDICT_WHERE_CLAUSE}
             AND json_extract(v.payload_json, '$.proposalId') IN (${placeholders(chunk.length)})
           ORDER BY v.created_at DESC, v.id DESC`,
        )
        .all(realmId, ...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const rec = this.mapRecord(row);
        const pid =
          typeof rec.payload.proposalId === "string"
            ? rec.payload.proposalId
            : null;
        if (pid && !out.has(pid)) {
          out.set(pid, rec);
        }
      }
    }
    return out;
  }

  countRecordsByKind(filter: {
    realmIds: string[];
    includeSuperseded?: boolean;
    excludeSensitivities?: Sensitivity[];
  }): Record<string, number> {
    if (filter.realmIds.length === 0) return {};
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];
    if (!filter.includeSuperseded) {
      where.push(`status = 'active'`);
      where.push(`redacted_at IS NULL`);
    }
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);
    const rows = this.db
      .prepare(
        `SELECT kind, COUNT(*) AS c FROM records WHERE ${where.join(" AND ")} GROUP BY kind`,
      )
      .all(...params) as Array<{ kind: string; c: number }>;
    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[String(r.kind)] = Number(r.c);
    }
    return counts;
  }

  countRecentReceipts(filter: {
    realmIds: string[];
    sinceIso: string;
    untilIso?: string;
    excludeSensitivities?: Sensitivity[];
  }): number {
    if (filter.realmIds.length === 0) return 0;
    const cutoffMs = parseStrictSqlCompatibleIsoMs(filter.sinceIso);
    if (cutoffMs === null) return 0;
    const upperMs =
      filter.untilIso !== undefined
        ? parseStrictSqlCompatibleIsoMs(filter.untilIso)
        : null;
    if (filter.untilIso !== undefined && upperMs === null) return 0;
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
      `kind = 'receipt'`,
      `status = 'active'`,
      `redacted_at IS NULL`,
      `COALESCE(meru_iso_ms(occurred_at), meru_iso_ms(created_at)) >= ?`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds, cutoffMs];
    if (upperMs !== null) {
      where.push(
        `COALESCE(meru_iso_ms(occurred_at), meru_iso_ms(created_at)) <= ?`,
      );
      params.push(upperMs);
    }
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM records WHERE ${where.join(" AND ")}`)
      .get(...params) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  countActiveReferencingRecordsByTargetIds(params: {
    orgId: string;
    targetIds: string[];
    ledgerRealmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): Map<string, number> {
    const out = new Map<string, number>();
    const uniqueTargets = Array.from(
      new Set(params.targetIds.filter((id) => typeof id === "string" && id.length > 0)),
    );
    if (uniqueTargets.length === 0 || params.ledgerRealmIds.length === 0) {
      return out;
    }
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const CHUNK = 400;
    for (let i = 0; i < uniqueTargets.length; i += CHUNK) {
      const chunk = uniqueTargets.slice(i, i + CHUNK);
      const where: string[] = [
        `r.org_id = ?`,
        `r.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
        `r.status = 'active'`,
        `r.redacted_at IS NULL`,
        `r.refs_json <> '[]'`,
        `CASE WHEN json_valid(r.refs_json) = 1 THEN json_type(r.refs_json) END = 'array'`,
        `j.type = 'text'`,
        `j.value IN (${placeholders(chunk.length)})`,
      ];
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        ...params.ledgerRealmIds,
        ...chunk,
      ];
      appendSensitivityExclusion(where, sqlParams, "r.sensitivity", excludeSens);
      const rows = this.db
        .prepare(
          `SELECT j.value AS target_id, COUNT(DISTINCT r.id) AS c
           FROM records r,
                json_each(
                  CASE
                    WHEN json_valid(r.refs_json) = 1 AND json_type(r.refs_json) = 'array' THEN r.refs_json
                    ELSE '[]'
                  END
                ) AS j
           WHERE ${where.join(" AND ")}
           GROUP BY j.value`,
        )
        .all(...sqlParams) as Array<{ target_id: string; c: number }>;
      for (const row of rows) {
        const key = String(row.target_id);
        out.set(key, (out.get(key) ?? 0) + Number(row.c ?? 0));
      }
    }
    return out;
  }

  countActiveRecordsMissingFts(params: {
    orgId: string;
    ledgerRealmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): number {
    if (params.ledgerRealmIds.length === 0) return 0;
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const where: string[] = [
      `r.org_id = ?`,
      `r.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
      `r.status = 'active'`,
      `r.redacted_at IS NULL`,
      `f.item_id IS NULL`,
    ];
    const sqlParams: SQLInputValue[] = [params.orgId, ...params.ledgerRealmIds];
    appendSensitivityExclusion(where, sqlParams, "r.sensitivity", excludeSens);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM records r
         LEFT JOIN fts_docs f ON f.item_id = r.id
         WHERE ${where.join(" AND ")}`,
      )
      .get(...sqlParams) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  listVisibleEntryBlobsMissingBodyText(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): EntryAttachmentRecord[] {
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return [];
    }
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const out: EntryAttachmentRecord[] = [];
    if (params.ledgerRealmIds.length > 0) {
      const where: string[] = [
        `b.org_id = ?`,
        `b.body_text IS NULL`,
        `b.redacted_at IS NULL`,
        `b.purged_at IS NULL`,
        `r.org_id = ?`,
        `r.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
        `r.redacted_at IS NULL`,
        `r.status != 'retracted'`,
      ];
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        params.orgId,
        ...params.ledgerRealmIds,
      ];
      appendSensitivityExclusion(where, sqlParams, "r.sensitivity", excludeSens);
      const rows = this.db
        .prepare(
          `SELECT b.*
           FROM entry_blobs b
           INNER JOIN records r ON r.id = b.entry_id
           WHERE ${where.join(" AND ")}
           ORDER BY b.id ASC`,
        )
        .all(...sqlParams) as Array<Record<string, unknown>>;
      for (const r of rows) out.push(this.mapEntryBlob(r));
    }
    if (params.seabedRealmIds.length > 0) {
      const where: string[] = [
        `b.org_id = ?`,
        `b.body_text IS NULL`,
        `b.redacted_at IS NULL`,
        `b.purged_at IS NULL`,
        `s.org_id = ?`,
        `s.realm_id IN (${placeholders(params.seabedRealmIds.length)})`,
        `s.redacted_at IS NULL`,
      ];
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        params.orgId,
        ...params.seabedRealmIds,
      ];
      appendSensitivityExclusion(where, sqlParams, "s.sensitivity", excludeSens);
      const rows = this.db
        .prepare(
          `SELECT b.*
           FROM entry_blobs b
           INNER JOIN seabed_entries s ON s.id = b.entry_id
           WHERE ${where.join(" AND ")}
           ORDER BY b.id ASC`,
        )
        .all(...sqlParams) as Array<Record<string, unknown>>;
      for (const r of rows) out.push(this.mapEntryBlob(r));
    }
    return out;
  }

  countMissingAttachmentBodyTexts(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): number {
    const missing = this.listVisibleEntryBlobsMissingBodyText(params);
    let count = 0;
    for (const blob of missing) {
      if (isIndexableAttachmentCandidate(blob.filename, blob.mime)) {
        count += 1;
      }
    }
    return count;
  }

  countActiveRecordsByRealm(filter: {
    realmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): Map<string, RealmRecordCountRow> {
    const out = new Map<string, RealmRecordCountRow>();
    if (filter.realmIds.length === 0) return out;
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
      `status = 'active'`,
      `redacted_at IS NULL`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);
    const rows = this.db
      .prepare(
        `SELECT realm_id, kind, COUNT(*) AS c FROM records WHERE ${where.join(" AND ")} GROUP BY realm_id, kind`,
      )
      .all(...params) as Array<{ realm_id: string; kind: string; c: number }>;
    const ruleRealmIds: string[] = [];
    for (const r of rows) {
      const rid = String(r.realm_id);
      const bucket = out.get(rid) ?? {
        rules: 0,
        methodologies: 0,
        conclusions: 0,
        things: 0,
        decisions: 0,
      };
      const count = Number(r.c);
      if (isRuleAsset(r)) {
        bucket.rules += count;
        if (count > 0) ruleRealmIds.push(rid);
      } else {
        bucket.conclusions += count;
        if (r.kind === "thing") bucket.things += count;
        if (r.kind === "decision") bucket.decisions += count;
      }
      out.set(rid, bucket);
    }
    if (ruleRealmIds.length > 0) {
      const methWhere: string[] = [
        `realm_id IN (${placeholders(ruleRealmIds.length)})`,
        `kind = 'rule'`,
        `status = 'active'`,
        `redacted_at IS NULL`,
        `ext_kind = ?`,
      ];
      const methParams: SQLInputValue[] = [
        ...ruleRealmIds,
        RULE_SUBTYPE_METHODOLOGY,
      ];
      appendSensitivityExclusion(methWhere, methParams, "sensitivity", excludeSens);
      const methRows = this.db
        .prepare(
          `SELECT realm_id, COUNT(*) AS c FROM records WHERE ${methWhere.join(" AND ")} GROUP BY realm_id`,
        )
        .all(...methParams) as Array<{ realm_id: string; c: number }>;
      for (const mr of methRows) {
        const rid = String(mr.realm_id);
        const methCount = Number(mr.c);
        const bucket = out.get(rid);
        if (bucket) {
          bucket.methodologies = methCount;
          bucket.rules = Math.max(0, bucket.rules - methCount);
        }
      }
    }
    return out;
  }

  countSeabedByRealm(filter: {
    realmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): Map<string, number> {
    const out = new Map<string, number>();
    if (filter.realmIds.length === 0) return out;
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
      `redacted_at IS NULL`,
      `archived_at IS NULL`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];
    appendSensitivityExclusion(where, params, "sensitivity", excludeSens);
    const rows = this.db
      .prepare(
        `SELECT realm_id, COUNT(*) AS c FROM seabed_entries WHERE ${where.join(" AND ")} GROUP BY realm_id`,
      )
      .all(...params) as Array<{ realm_id: string; c: number }>;
    for (const r of rows) {
      out.set(String(r.realm_id), Number(r.c));
    }
    return out;
  }

  countPendingQuestionsByRealm(filter: {
    realmIds: string[];
    excludeSensitivities?: Sensitivity[];
    nowMs?: number;
    windowDays?: number;
  }): Map<string, number> {
    const out = new Map<string, number>();
    if (filter.realmIds.length === 0) return out;
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const windowDays = filter.windowDays ?? RECENT_PROPOSAL_WINDOW_DAYS;
    const nowMs = filter.nowMs ?? Date.now();
    const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
    const where: string[] = [
      `p.realm_id IN (${placeholders(filter.realmIds.length)})`,
      `p.kind = 'proposal'`,
      `p.status = 'active'`,
      `p.superseded_by_id IS NULL`,
      `p.redacted_at IS NULL`,
      `${PROPOSAL_TS_SQL} >= ?`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds, cutoffMs];
    appendSensitivityExclusion(where, params, "p.sensitivity", excludeSens);
    where.push(`NOT ${LEGACY_HUMAN_VERDICT_SETTLED_EXISTS_SQL}`);
    const rows = this.db
      .prepare(
        `SELECT p.realm_id, COUNT(*) AS c FROM records p WHERE ${where.join(" AND ")} GROUP BY p.realm_id`,
      )
      .all(...params) as Array<{ realm_id: string; c: number }>;
    for (const r of rows) {
      out.set(String(r.realm_id), Number(r.c));
    }
    return out;
  }

  countObjectsByRealm(filter: {
    orgId: string;
    realmIds: string[];
  }): Map<string, number> {
    const out = new Map<string, number>();
    if (filter.realmIds.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT realm_id, COUNT(*) AS c FROM objects
         WHERE org_id = ? AND realm_id IN (${placeholders(filter.realmIds.length)})
         GROUP BY realm_id`,
      )
      .all(filter.orgId, ...filter.realmIds) as Array<{
      realm_id: string;
      c: number;
    }>;
    for (const r of rows) {
      out.set(String(r.realm_id), Number(r.c));
    }
    return out;
  }

  countLinkedEntriesByObjectRealm(filter: {
    orgId: string;
    realmIds: string[];
    excludeSensitivities?: Sensitivity[];
  }): Map<string, number> {
    const out = new Map<string, number>();
    if (filter.realmIds.length === 0) return out;
    const excludeSens = filter.excludeSensitivities ?? ["secret"];
    const recSensWhere: string[] = [];
    const recSensParams: SQLInputValue[] = [];
    appendSensitivityExclusion(
      recSensWhere,
      recSensParams,
      "r.sensitivity",
      excludeSens,
    );
    const seaSensWhere: string[] = [];
    const seaSensParams: SQLInputValue[] = [];
    appendSensitivityExclusion(
      seaSensWhere,
      seaSensParams,
      "s.sensitivity",
      excludeSens,
    );
    const sensClauseRec =
      recSensWhere.length > 0 ? `AND ${recSensWhere.join(" AND ")}` : "";
    const sensClauseSea =
      seaSensWhere.length > 0 ? `AND ${seaSensWhere.join(" AND ")}` : "";
    const sql = `
      SELECT realm_id, COUNT(DISTINCT entry_id) AS c FROM (
        SELECT o.realm_id AS realm_id, eo.entry_id AS entry_id
        FROM objects o
        CROSS JOIN entry_objects eo ON eo.org_id = o.org_id AND eo.object_id = o.id
        JOIN records r ON r.id = eo.entry_id AND +r.org_id = o.org_id
        WHERE o.org_id = ?
          AND o.realm_id IN (${placeholders(filter.realmIds.length)})
          AND r.realm_id != o.realm_id
          AND r.status = 'active'
          AND r.redacted_at IS NULL
          ${sensClauseRec}
        UNION
        SELECT o.realm_id AS realm_id, eo.entry_id AS entry_id
        FROM objects o
        CROSS JOIN entry_objects eo ON eo.org_id = o.org_id AND eo.object_id = o.id
        JOIN seabed_entries s ON s.id = eo.entry_id AND +s.org_id = o.org_id
        WHERE o.org_id = ?
          AND o.realm_id IN (${placeholders(filter.realmIds.length)})
          AND s.realm_id != o.realm_id
          AND s.redacted_at IS NULL
          AND s.archived_at IS NULL
          ${sensClauseSea}
      ) linked
      GROUP BY realm_id
    `;
    const params: SQLInputValue[] = [
      filter.orgId,
      ...filter.realmIds,
      ...recSensParams,
      filter.orgId,
      ...filter.realmIds,
      ...seaSensParams,
    ];
    const rows = this.db.prepare(sql).all(...params) as Array<{
      realm_id: string;
      c: number;
    }>;
    for (const r of rows) {
      out.set(String(r.realm_id), Number(r.c));
    }
    return out;
  }

  lsRealmEntriesUnified(params: {
    orgId: string;
    targetRealmId: string;
    includePhysicalLedger: boolean;
    includePhysicalSeabed: boolean;
    includeObjectLinkedOpenMode: boolean;
    includeSuperseded: boolean;
    kind?: string;
    kinds?: string[];
    tag?: string;
    since?: string;
    until?: string;
    entryIdsFilter?: string[];
    excludeSensitivities?: Sensitivity[];
    limit: number;
    offset: number;
  }): { rows: UnifiedEntryRef[]; total: number } {
    if (params.entryIdsFilter && params.entryIdsFilter.length === 0) {
      return { rows: [], total: 0 };
    }
    const kindList =
      params.kinds && params.kinds.length > 0
        ? params.kinds
        : params.kind
          ? [params.kind]
          : [];
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const branchLimit = Math.max(0, params.offset + params.limit);
    const pageBranches: string[] = [];
    const pageParams: SQLInputValue[] = [];
    const countSubqueries: string[] = [];
    const countParams: SQLInputValue[] = [];

    const addRecordBranch = (
      realmConditions: string[],
      condParams: SQLInputValue[],
      fromClause = `records r`,
      fromParams: SQLInputValue[] = [],
    ) => {
      const where: string[] = [
        `+r.org_id = ?`,
        ...realmConditions,
        `r.redacted_at IS NULL`,
        params.includeSuperseded ? `r.status != 'retracted'` : `r.status = 'active'`,
      ];
      const bParams: SQLInputValue[] = [...fromParams, params.orgId, ...condParams];
      appendSensitivityExclusion(where, bParams, "r.sensitivity", excludeSens);
      if (kindList.length === 1) {
        where.push(`r.kind = ?`);
        bParams.push(kindList[0]!);
      } else if (kindList.length > 1) {
        where.push(`r.kind IN (${placeholders(kindList.length)})`);
        bParams.push(...kindList);
      }
      if (params.tag) {
        where.push(
          `EXISTS (SELECT 1 FROM resource_tags rt WHERE rt.org_id = r.org_id AND rt.entry_id = r.id AND rt.tag = ?)`,
        );
        bParams.push(params.tag);
      }
      appendOccurredAtRangeFilter(
        where,
        bParams,
        "r.occurred_at",
        params.since,
        params.until,
      );
      if (params.entryIdsFilter && params.entryIdsFilter.length > 0) {
        where.push(`r.id IN (${placeholders(params.entryIdsFilter.length)})`);
        bParams.push(...params.entryIdsFilter);
      }
      const whereSql = where.join(" AND ");
      countSubqueries.push(
        `(SELECT COUNT(*) FROM ${fromClause} WHERE ${whereSql})`,
      );
      countParams.push(...bParams);
      pageBranches.push(
        `SELECT id, source_type, occurred_at, created_at FROM (SELECT r.id AS id, 'record' AS source_type, r.occurred_at AS occurred_at, r.created_at AS created_at FROM ${fromClause} WHERE ${whereSql} ORDER BY (r.occurred_at IS NULL) ASC, r.occurred_at DESC, r.created_at DESC, r.id DESC LIMIT ?)`,
      );
      pageParams.push(...bParams, branchLimit);
    };

    const addSeabedBranch = (
      realmConditions: string[],
      condParams: SQLInputValue[],
      fromClause = `seabed_entries s`,
      fromParams: SQLInputValue[] = [],
    ) => {
      const where: string[] = [
        `+s.org_id = ?`,
        ...realmConditions,
        `s.redacted_at IS NULL`,
        ...(params.includeSuperseded ? [] : [`s.archived_at IS NULL`]),
      ];
      const bParams: SQLInputValue[] = [...fromParams, params.orgId, ...condParams];
      appendSensitivityExclusion(where, bParams, "s.sensitivity", excludeSens);
      if (kindList.length === 1) {
        where.push(`s.kind = ?`);
        bParams.push(kindList[0]!);
      } else if (kindList.length > 1) {
        where.push(`s.kind IN (${placeholders(kindList.length)})`);
        bParams.push(...kindList);
      }
      if (params.tag) {
        where.push(
          `EXISTS (SELECT 1 FROM resource_tags rt WHERE rt.org_id = s.org_id AND rt.entry_id = s.id AND rt.tag = ?)`,
        );
        bParams.push(params.tag);
      }
      appendOccurredAtRangeFilter(
        where,
        bParams,
        "s.occurred_at",
        params.since,
        params.until,
      );
      if (params.entryIdsFilter && params.entryIdsFilter.length > 0) {
        where.push(`s.id IN (${placeholders(params.entryIdsFilter.length)})`);
        bParams.push(...params.entryIdsFilter);
      }
      const whereSql = where.join(" AND ");
      countSubqueries.push(
        `(SELECT COUNT(*) FROM ${fromClause} WHERE ${whereSql})`,
      );
      countParams.push(...bParams);
      pageBranches.push(
        `SELECT id, source_type, occurred_at, created_at FROM (SELECT s.id AS id, 'seabed' AS source_type, s.occurred_at AS occurred_at, s.created_at AS created_at FROM ${fromClause} WHERE ${whereSql} ORDER BY (s.occurred_at IS NULL) ASC, s.occurred_at DESC, s.created_at DESC, s.id DESC LIMIT ?)`,
      );
      pageParams.push(...bParams, branchLimit);
    };

    // 4 strictly disjoint branches (UNION ALL, zero cross-branch duplicates)
    if (params.includePhysicalLedger) {
      addRecordBranch([`r.realm_id = ?`], [params.targetRealmId]);
    }
    if (params.includePhysicalSeabed) {
      addSeabedBranch([`s.realm_id = ?`], [params.targetRealmId]);
    }
    if (params.includeObjectLinkedOpenMode) {
      // Drive strictly from small objects -> entry_objects -> records/seabed PK
      // via CROSS JOIN so SQLite never scans org-wide records on open-mode ls!
      const linkedFromRec = `(SELECT DISTINCT eo.entry_id FROM objects o CROSS JOIN entry_objects eo ON eo.org_id = o.org_id AND eo.object_id = o.id WHERE o.org_id = ? AND o.realm_id = ?) linked CROSS JOIN records r ON r.id = linked.entry_id`;
      const linkedFromSea = `(SELECT DISTINCT eo.entry_id FROM objects o CROSS JOIN entry_objects eo ON eo.org_id = o.org_id AND eo.object_id = o.id WHERE o.org_id = ? AND o.realm_id = ?) linked CROSS JOIN seabed_entries s ON s.id = linked.entry_id`;
      if (params.includePhysicalLedger) {
        addRecordBranch(
          [`r.realm_id != ?`],
          [params.targetRealmId],
          linkedFromRec,
          [params.orgId, params.targetRealmId],
        );
      } else {
        addRecordBranch([], [], linkedFromRec, [
          params.orgId,
          params.targetRealmId,
        ]);
      }
      if (params.includePhysicalSeabed) {
        addSeabedBranch(
          [`s.realm_id != ?`],
          [params.targetRealmId],
          linkedFromSea,
          [params.orgId, params.targetRealmId],
        );
      } else {
        addSeabedBranch([], [], linkedFromSea, [
          params.orgId,
          params.targetRealmId,
        ]);
      }
    }

    if (pageBranches.length === 0) {
      return { rows: [], total: 0 };
    }

    const totalRow = this.db
      .prepare(`SELECT ${countSubqueries.join(" + ")} AS c`)
      .get(...countParams) as { c: number };

    const unionSql = pageBranches.join(" UNION ALL ");
    const rows = this.db
      .prepare(
        `SELECT id, source_type, occurred_at, created_at
         FROM (${unionSql}) u
         ORDER BY (occurred_at IS NULL) ASC, occurred_at DESC, created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...pageParams, params.limit, params.offset) as Array<
      Record<string, unknown>
    >;

    return {
      total: Number(totalRow.c),
      rows: rows.map((r) => ({
        id: String(r.id),
        sourceType: String(r.source_type) as "record" | "seabed",
        occurredAt: r.occurred_at == null ? null : String(r.occurred_at),
        createdAt: String(r.created_at),
      })),
    };
  }

  lsEntriesByIdsUnified(params: {
    orgId: string;
    entryIds: string[];
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    includeSuperseded: boolean;
    kind?: string;
    kinds?: string[];
    tag?: string;
    since?: string;
    until?: string;
    excludeSensitivities?: Sensitivity[];
    limit: number;
    offset: number;
  }): { rows: UnifiedEntryRef[]; total: number } {
    const uniqueIds = Array.from(new Set(params.entryIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
      return { rows: [], total: 0 };
    }
    const kindList =
      params.kinds && params.kinds.length > 0
        ? params.kinds
        : params.kind
          ? [params.kind]
          : [];
    const excludeSens = params.excludeSensitivities ?? ["secret"];
    const branches: string[] = [];
    const sqlParams: SQLInputValue[] = [];

    if (params.ledgerRealmIds.length > 0) {
      const where: string[] = [
        `+r.org_id = ?`,
        `r.id IN (${placeholders(uniqueIds.length)})`,
        `+r.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
        `r.redacted_at IS NULL`,
        params.includeSuperseded ? `r.status != 'retracted'` : `r.status = 'active'`,
      ];
      const bParams: SQLInputValue[] = [
        params.orgId,
        ...uniqueIds,
        ...params.ledgerRealmIds,
      ];
      appendSensitivityExclusion(where, bParams, "r.sensitivity", excludeSens);
      if (kindList.length === 1) {
        where.push(`r.kind = ?`);
        bParams.push(kindList[0]!);
      } else if (kindList.length > 1) {
        where.push(`r.kind IN (${placeholders(kindList.length)})`);
        bParams.push(...kindList);
      }
      if (params.tag) {
        where.push(
          `EXISTS (SELECT 1 FROM resource_tags rt WHERE rt.org_id = r.org_id AND rt.entry_id = r.id AND rt.tag = ?)`,
        );
        bParams.push(params.tag);
      }
      appendOccurredAtRangeFilter(
        where,
        bParams,
        "r.occurred_at",
        params.since,
        params.until,
      );
      branches.push(
        `SELECT r.id AS id, 'record' AS source_type, r.occurred_at AS occurred_at, r.created_at AS created_at FROM records r WHERE ${where.join(" AND ")}`,
      );
      sqlParams.push(...bParams);
    }

    if (params.seabedRealmIds.length > 0) {
      const where: string[] = [
        `+s.org_id = ?`,
        `s.id IN (${placeholders(uniqueIds.length)})`,
        `+s.realm_id IN (${placeholders(params.seabedRealmIds.length)})`,
        `s.redacted_at IS NULL`,
        ...(params.includeSuperseded ? [] : [`s.archived_at IS NULL`]),
      ];
      const bParams: SQLInputValue[] = [
        params.orgId,
        ...uniqueIds,
        ...params.seabedRealmIds,
      ];
      appendSensitivityExclusion(where, bParams, "s.sensitivity", excludeSens);
      if (kindList.length === 1) {
        where.push(`s.kind = ?`);
        bParams.push(kindList[0]!);
      } else if (kindList.length > 1) {
        where.push(`s.kind IN (${placeholders(kindList.length)})`);
        bParams.push(...kindList);
      }
      if (params.tag) {
        where.push(
          `EXISTS (SELECT 1 FROM resource_tags rt WHERE rt.org_id = s.org_id AND rt.entry_id = s.id AND rt.tag = ?)`,
        );
        bParams.push(params.tag);
      }
      appendOccurredAtRangeFilter(
        where,
        bParams,
        "s.occurred_at",
        params.since,
        params.until,
      );
      branches.push(
        `SELECT s.id AS id, 'seabed' AS source_type, s.occurred_at AS occurred_at, s.created_at AS created_at FROM seabed_entries s WHERE ${where.join(" AND ")}`,
      );
      sqlParams.push(...bParams);
    }

    if (branches.length === 0) {
      return { rows: [], total: 0 };
    }

    const unionSql = branches.join(" UNION ");
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM (${unionSql}) u`)
      .get(...sqlParams) as { c: number };
    const rows = this.db
      .prepare(
        `SELECT id, source_type, occurred_at, created_at
         FROM (${unionSql}) u
         ORDER BY (occurred_at IS NULL) ASC, occurred_at DESC, created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, params.limit, params.offset) as Array<
      Record<string, unknown>
    >;

    return {
      total: Number(totalRow.c),
      rows: rows.map((r) => ({
        id: String(r.id),
        sourceType: String(r.source_type) as "record" | "seabed",
        occurredAt: r.occurred_at == null ? null : String(r.occurred_at),
        createdAt: String(r.created_at),
      })),
    };
  }

  private buildUnfiledVisibleObjectsCteAndPredicates(params: {
    orgId: string;
    visibleRealmIds: string[];
    realmConditionSql: string;
    realmConditionParams: SQLInputValue[];
    extraConditionsSql?: string[];
    extraParams?: SQLInputValue[];
    includeImported?: boolean;
    declaredNoneOnly?: boolean;
  }): {
    ctePrefix: string;
    whereClause: string;
    sqlParams: SQLInputValue[];
  } {
    const visJson = JSON.stringify(params.visibleRealmIds);
    const ctePrefix = `WITH vis_objs(id, ltag) AS MATERIALIZED (
      SELECT o.id, unicode_lower(o.kind || ':' || o.name)
      FROM objects o
      WHERE o.org_id = ?
        AND o.realm_id IN (SELECT value FROM json_each(?))
    )`;
    const stateClauses: string[] = params.declaredNoneOnly === true
      ? [`r.about_explicit_none = 1`]
      : [
          `r.about_explicit_none = 0`,
          ...(params.includeImported === true ? [] : [`r.source_ref IS NULL`]),
        ];
    const where: string[] = [
      `+r.org_id = ?`,
      params.realmConditionSql,
      `r.status = 'active'`,
      `r.redacted_at IS NULL`,
      `r.sensitivity != 'secret'`,
      `r.kind NOT IN ('rule', 'thing')`,
      `r.thing_id IS NULL`,
      ...stateClauses,
      ...(params.extraConditionsSql ?? []),
      `NOT EXISTS (
        SELECT 1
        FROM entry_objects eo
        WHERE eo.entry_id = r.id
          AND +eo.org_id = r.org_id
          AND +eo.object_id IN (SELECT id FROM vis_objs)
      )`,
      `NOT EXISTS (
        SELECT 1
        FROM resource_tags rt
        WHERE rt.entry_id = r.id
          AND +rt.org_id = r.org_id
          AND unicode_lower(rt.tag) IN (SELECT ltag FROM vis_objs)
      )`,
    ];
    const sqlParams: SQLInputValue[] = [
      params.orgId,
      visJson,
      params.orgId,
      ...params.realmConditionParams,
      ...(params.extraParams ?? []),
    ];
    return {
      ctePrefix,
      whereClause: where.join(" AND "),
      sqlParams,
    };
  }

  lsUnfiledRecords(params: {
    orgId: string;
    targetRealmId: string;
    visibleRealmIds: string[];
    kinds?: RecordKind[];
    since?: string;
    until?: string;
    includeImported?: boolean;
    declaredNone?: boolean;
    limit: number;
    offset: number;
  }): { rows: UnifiedEntryRef[]; total: number } {
    if (params.visibleRealmIds.length === 0) {
      return { rows: [], total: 0 };
    }
    const extraWhere: string[] = [];
    const extraParams: SQLInputValue[] = [];
    if (params.kinds && params.kinds.length > 0) {
      extraWhere.push(`r.kind IN (${placeholders(params.kinds.length)})`);
      extraParams.push(...params.kinds);
    }
    appendOccurredAtRangeFilter(
      extraWhere,
      extraParams,
      "r.occurred_at",
      params.since,
      params.until,
    );

    const { ctePrefix, whereClause, sqlParams } =
      this.buildUnfiledVisibleObjectsCteAndPredicates({
        orgId: params.orgId,
        visibleRealmIds: params.visibleRealmIds,
        realmConditionSql: `r.realm_id = ?`,
        realmConditionParams: [params.targetRealmId],
        extraConditionsSql: extraWhere,
        extraParams,
        includeImported: params.includeImported === true,
        declaredNoneOnly: params.declaredNone === true,
      });

    const totalRow = this.db
      .prepare(`${ctePrefix} SELECT COUNT(*) AS c FROM records r WHERE ${whereClause}`)
      .get(...sqlParams) as { c: number };
    const total = Number(totalRow.c);
    if (total === 0) {
      return { rows: [], total: 0 };
    }
    const rows = this.db
      .prepare(
        `${ctePrefix}
         SELECT r.id, r.occurred_at, r.created_at
         FROM records r
         WHERE ${whereClause}
         ORDER BY (r.occurred_at IS NULL) ASC, r.occurred_at DESC, r.created_at DESC, r.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, params.limit, params.offset) as Array<
      Record<string, unknown>
    >;
    return {
      total,
      rows: rows.map((r) => ({
        id: String(r.id),
        sourceType: "record" as const,
        occurredAt: r.occurred_at == null ? null : String(r.occurred_at),
        createdAt: String(r.created_at),
      })),
    };
  }

  countImportedUnfiledRecords(params: {
    orgId: string;
    targetRealmId: string;
    visibleRealmIds: string[];
    kinds?: RecordKind[];
    since?: string;
    until?: string;
  }): number {
    if (params.visibleRealmIds.length === 0) {
      return 0;
    }
    const extraWhere: string[] = [`r.source_ref IS NOT NULL`];
    const extraParams: SQLInputValue[] = [];
    if (params.kinds && params.kinds.length > 0) {
      extraWhere.push(`r.kind IN (${placeholders(params.kinds.length)})`);
      extraParams.push(...params.kinds);
    }
    appendOccurredAtRangeFilter(
      extraWhere,
      extraParams,
      "r.occurred_at",
      params.since,
      params.until,
    );

    const { ctePrefix, whereClause, sqlParams } =
      this.buildUnfiledVisibleObjectsCteAndPredicates({
        orgId: params.orgId,
        visibleRealmIds: params.visibleRealmIds,
        realmConditionSql: `r.realm_id = ?`,
        realmConditionParams: [params.targetRealmId],
        extraConditionsSql: extraWhere,
        extraParams,
        includeImported: true,
        declaredNoneOnly: false,
      });

    const row = this.db
      .prepare(`${ctePrefix} SELECT COUNT(*) AS c FROM records r WHERE ${whereClause}`)
      .get(...sqlParams) as { c: number };
    return Number(row.c);
  }

  countUnfiledRecordsBounded(params: {
    orgId: string;
    targetRealmId: string;
    visibleRealmIds: string[];
    cap: number;
  }): { count: number; capped: boolean } {
    if (params.visibleRealmIds.length === 0 || params.cap <= 0) {
      return { count: 0, capped: false };
    }
    const { ctePrefix, whereClause, sqlParams } =
      this.buildUnfiledVisibleObjectsCteAndPredicates({
        orgId: params.orgId,
        visibleRealmIds: params.visibleRealmIds,
        realmConditionSql: `r.realm_id = ?`,
        realmConditionParams: [params.targetRealmId],
        includeImported: false,
        declaredNoneOnly: false,
      });
    const row = this.db
      .prepare(
        `${ctePrefix}
         SELECT COUNT(*) AS c FROM (
           SELECT 1
           FROM records r
           WHERE ${whereClause}
           LIMIT ?
         )`,
      )
      .get(...sqlParams, params.cap + 1) as { c: number };
    const c = Number(row.c);
    if (c > params.cap) {
      return { count: params.cap, capped: true };
    }
    return { count: c, capped: false };
  }

  listRecentUnfiledRecordIds(params: {
    orgId: string;
    visibleRealmIds: string[];
    createdSinceIso: string;
    kinds?: RecordKind[];
    limit: number;
  }): string[] {
    if (params.visibleRealmIds.length === 0 || params.limit <= 0) {
      return [];
    }
    const visJson = JSON.stringify(params.visibleRealmIds);
    const extraWhere: string[] = [`r.created_at >= ?`];
    const extraParams: SQLInputValue[] = [params.createdSinceIso];
    if (params.kinds && params.kinds.length > 0) {
      extraWhere.push(`r.kind IN (${placeholders(params.kinds.length)})`);
      extraParams.push(...params.kinds);
    }
    const { ctePrefix, whereClause, sqlParams } =
      this.buildUnfiledVisibleObjectsCteAndPredicates({
        orgId: params.orgId,
        visibleRealmIds: params.visibleRealmIds,
        realmConditionSql: `r.realm_id IN (SELECT value FROM json_each(?))`,
        realmConditionParams: [visJson],
        extraConditionsSql: extraWhere,
        extraParams,
        includeImported: true,
        declaredNoneOnly: false,
      });
    const rows = this.db
      .prepare(
        `${ctePrefix}
         SELECT r.id
         FROM records r
         WHERE ${whereClause}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ?`,
      )
      .all(...sqlParams, params.limit) as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  listRecentRelatedMentionCandidateIds(params: {
    orgId: string;
    visibleRealmIds: string[];
    createdSinceIso: string;
    excludeObjectIds: string[];
    excludeTagKey: string;
    kinds?: RecordKind[];
    excludeSensitivities?: Sensitivity[];
    limit: number;
  }): string[] {
    if (params.visibleRealmIds.length === 0 || params.limit <= 0) {
      return [];
    }
    const allowedKinds =
      params.kinds && params.kinds.length > 0
        ? params.kinds.filter((k) => EVERYDAY_WRITABLE_RECORD_KINDS_SET.has(k))
        : [...EVERYDAY_WRITABLE_RECORD_KINDS];
    if (allowedKinds.length === 0) {
      return [];
    }
    const visJson = JSON.stringify(params.visibleRealmIds);
    const excludeSens = Array.from(
      new Set<Sensitivity>(["secret", ...(params.excludeSensitivities ?? [])]),
    );
    const where: string[] = [
      `+r.org_id = ?`,
      `r.realm_id IN (SELECT value FROM json_each(?))`,
      `r.status = 'active'`,
      `r.redacted_at IS NULL`,
      `r.sensitivity NOT IN (${placeholders(excludeSens.length)})`,
      `r.kind IN (${placeholders(allowedKinds.length)})`,
      `r.thing_id IS NULL`,
      `r.about_explicit_none = 0`,
      `r.created_at >= ?`,
    ];
    const sqlParams: SQLInputValue[] = [
      params.orgId,
      visJson,
      ...excludeSens,
      ...allowedKinds,
      params.createdSinceIso,
    ];
    const excludeObjIds = Array.from(
      new Set(params.excludeObjectIds.filter(Boolean)),
    );
    if (excludeObjIds.length > 0) {
      where.push(
        `NOT EXISTS (
          SELECT 1
          FROM entry_objects eo
          WHERE eo.entry_id = r.id
            AND +eo.org_id = r.org_id
            AND +eo.object_id IN (SELECT value FROM json_each(?))
        )`,
      );
      sqlParams.push(JSON.stringify(excludeObjIds));
    }
    if (params.excludeTagKey) {
      where.push(
        `NOT EXISTS (
          SELECT 1
          FROM resource_tags rt
          WHERE rt.entry_id = r.id
            AND +rt.org_id = r.org_id
            AND unicode_lower(rt.tag) = ?
        )`,
      );
      sqlParams.push(params.excludeTagKey);
    }

    const rows = this.db
      .prepare(
        `SELECT r.id
         FROM records r
         WHERE ${where.join(" AND ")}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ?`,
      )
      .all(...sqlParams, params.limit) as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  // ---- Redaction & Blocklist ----

  redactRecordRow(params: {
    id: string;
    redactedAt: string;
    redactedBy: string;
    redactedReason: string | null;
  }): boolean {
    return this.transaction(() => {
      const existing = this.db
        .prepare(`SELECT realm_id, sensitivity FROM records WHERE id = ?`)
        .get(params.id) as { realm_id: string; sensitivity: string } | undefined;
      const res = this.db
        .prepare(
          `UPDATE records
           SET status = 'retracted',
               title = '[REDACTED]',
               payload_json = '{}',
               external_ref = NULL,
               source_ref = NULL,
               origin_session_id = NULL,
               applies_when = NULL,
               redacted_at = ?,
               redacted_by = ?,
               redacted_reason = ?
           WHERE id = ?`,
        )
        .run(
          params.redactedAt,
          params.redactedBy,
          params.redactedReason,
          params.id,
        );
      const changed = Number(res.changes) > 0;
      if (changed) {
        this.scrubReclassifyBatchReceiptsForRecord(params.id);
        if (existing && String(existing.sensitivity) !== "secret") {
          this.bumpLedgerRev(String(existing.realm_id));
          this.bumpRetrievalRev();
        }
      }
      return changed;
    });
  }

  redactSeabedRow(params: {
    id: string;
    redactedAt: string;
    redactedBy: string;
    redactedReason: string | null;
  }): boolean {
    return this.transaction(() => {
      const existing = this.db
        .prepare(`SELECT realm_id, sensitivity FROM seabed_entries WHERE id = ?`)
        .get(params.id) as { realm_id: string; sensitivity: string } | undefined;
      const res = this.db
        .prepare(
          `UPDATE seabed_entries
           SET text = '[REDACTED]',
               metadata_json = '{}',
               blob_sha256 = NULL,
               origin_session_id = NULL,
               redacted_at = ?,
               redacted_by = ?,
               redacted_reason = ?
           WHERE id = ?`,
        )
        .run(
          params.redactedAt,
          params.redactedBy,
          params.redactedReason,
          params.id,
        );
      const changed = Number(res.changes) > 0;
      if (changed) {
        if (existing && String(existing.sensitivity) !== "secret") {
          this.bumpSeabedRev(String(existing.realm_id));
          this.bumpRetrievalRev();
        }
      }
      return changed;
    });
  }

  redactChangeLogForEntry(entryId: string): number {
    const res = this.db
      .prepare(
        `UPDATE change_log
         SET entity_id = ?
         WHERE entity_id LIKE ? AND op != 'redact'`,
      )
      .run(entryId, `${entryId}:%`);
    return Number(res.changes);
  }

  findDistillationsBySourceId(sourceId: string): Distillation[] {
    const normTarget = normalizeRefValue(sourceId);
    if (!normTarget) return [];
    // Evaluate directly through `collectDistillationSourceIds` (identical to read-time closure)
    // so legacy unnormalized rows containing trailing `\n`/`\r`/`\t` or NFD Unicode can never
    // be silently skipped by SQLite's ASCII-space-only `TRIM()` or bytewise `=`.
    const candidateRows = this.db
      .prepare(
        `SELECT id, source_ids_json, hard_facts_json
         FROM distillations
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{
      id: unknown;
      source_ids_json: unknown;
      hard_facts_json: unknown;
    }>;
    const matchedIds: string[] = [];
    for (const row of candidateRows) {
      let sourceIds: string[] = [];
      let hardFacts: Record<string, unknown> = {};
      try {
        const parsedSources: unknown = JSON.parse(String(row.source_ids_json));
        if (Array.isArray(parsedSources)) {
          sourceIds = parsedSources as string[];
        }
      } catch {
        sourceIds = [];
      }
      try {
        const parsedHf: unknown = JSON.parse(String(row.hard_facts_json));
        if (
          parsedHf !== null &&
          typeof parsedHf === "object" &&
          !Array.isArray(parsedHf)
        ) {
          hardFacts = parsedHf as Record<string, unknown>;
        }
      } catch {
        hardFacts = {};
      }
      if (
        collectDistillationSourceIds({ sourceIds, hardFacts }).includes(
          normTarget,
        )
      ) {
        matchedIds.push(String(row.id));
      }
    }
    if (matchedIds.length === 0) return [];
    const byId = new Map(
      this.getDistillationsByIds(matchedIds).map((d) => [d.id, d]),
    );
    const ordered: Distillation[] = [];
    for (const id of matchedIds) {
      const dist = byId.get(id);
      if (dist) ordered.push(dist);
    }
    return ordered;
  }

  findRecordsReferencingEntry(input: {
    orgId: string;
    targetId: string;
    ledgerRealmIds: string[];
    includeSuperseded: boolean;
    excludeSensitivities: Sensitivity[];
  }): LedgerRecord[] {
    if (!input.targetId || input.ledgerRealmIds.length === 0) return [];
    const allowedStatuses = input.includeSuperseded
      ? REVERSE_REF_HISTORY_RECORD_STATUSES
      : REVERSE_REF_ACTIVE_RECORD_STATUSES;
    const where: string[] = [
      `r.org_id = ?`,
      `r.realm_id IN (${placeholders(input.ledgerRealmIds.length)})`,
      `r.redacted_at IS NULL`,
      `r.status IN (${placeholders(allowedStatuses.length)})`,
      `r.refs_json <> '[]'`,
      `CASE WHEN json_valid(r.refs_json) = 1 THEN json_type(r.refs_json) END = 'array'`,
      `EXISTS (
         SELECT 1
         FROM json_each(
           CASE
             WHEN json_valid(r.refs_json) = 1 THEN
               CASE WHEN json_type(r.refs_json) = 'array' THEN r.refs_json ELSE '[]' END
             ELSE '[]'
           END
         ) AS j
         WHERE j.type = 'text'
           AND j.value = ? COLLATE BINARY
       )`,
    ];
    const params: SQLInputValue[] = [
      input.orgId,
      ...input.ledgerRealmIds,
      ...allowedStatuses,
      input.targetId,
    ];
    if (input.excludeSensitivities.length > 0) {
      where.push(
        `r.sensitivity NOT IN (${placeholders(input.excludeSensitivities.length)})`,
      );
      params.push(...input.excludeSensitivities);
    }
    const rows = this.db
      .prepare(
        `SELECT r.*
         FROM records r
         WHERE ${where.join(" AND ")}
         ORDER BY COALESCE(r.occurred_at, r.created_at) DESC, r.created_at DESC, r.id DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecord(r));
  }

  redactDistillationRow(params: {
    id: string;
    hardFacts: Record<string, unknown>;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE distillations
         SET status = 'retracted',
             narrative_md = '[REDACTED]',
             hard_facts_json = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(params.hardFacts), params.id);
    return Number(res.changes) > 0;
  }

  countBlobReferences(sha256: string): {
    seabedCount: number;
    driveFiles: DriveFileMeta[];
  } {
    const seaRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM seabed_entries WHERE blob_sha256 = ?`)
      .get(sha256) as { c: number };
    const driveRows = this.db
      .prepare(`SELECT * FROM drive_files WHERE sha256 = ? ORDER BY realm_id ASC, rel_path ASC`)
      .all(sha256) as Array<Record<string, unknown>>;
    return {
      seabedCount: Number(seaRow.c),
      driveFiles: driveRows.map((r) => this.mapDriveMeta(r)),
    };
  }

  insertRedactedBlocklist(entry: RedactedBlocklistEntry): void {
    const normSourceRef = normalizeRefValue(entry.sourceRef);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO redacted_blocklist
         (org_id, source_ref, content_sha256, reason, redacted_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        entry.orgId,
        normSourceRef,
        entry.contentSha256,
        entry.reason,
        entry.redactedAt,
      );
  }

  isRedactedBlocked(
    orgId: string,
    sourceRef: string,
    contentSha256: string,
  ): boolean {
    const norm = normalizeRefValue(sourceRef);
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM redacted_blocklist
         WHERE org_id = ? AND source_ref = ? AND content_sha256 = ?
         LIMIT 1`,
      )
      .get(orgId, norm, contentSha256) as { ok: number } | undefined;
    if (row) return true;
    const shaRows = this.db
      .prepare(
        `SELECT source_ref FROM redacted_blocklist
         WHERE org_id = ? AND content_sha256 = ?`,
      )
      .all(orgId, contentSha256) as Array<{ source_ref: unknown }>;
    return shaRows.some((r) => normalizeRefValue(String(r.source_ref)) === norm);
  }

  isSourceRefRedacted(orgId: string, sourceRef: string): boolean {
    const norm = normalizeRefValue(sourceRef);
    if (!norm) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM redacted_blocklist
         WHERE org_id = ? AND source_ref = ?
         LIMIT 1`,
      )
      .get(orgId, norm) as { ok: number } | undefined;
    if (row) return true;
    const nfd = norm.normalize("NFD");
    if (nfd !== norm) {
      const nfdRow = this.db
        .prepare(
          `SELECT 1 AS ok FROM redacted_blocklist
           WHERE org_id = ? AND source_ref = ?
           LIMIT 1`,
        )
        .get(orgId, nfd) as { ok: number } | undefined;
      if (nfdRow) return true;
    }
    return false;
  }

  isContentShaBlocked(orgId: string, contentSha256: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM redacted_blocklist
         WHERE org_id = ? AND content_sha256 = ?
         LIMIT 1`,
      )
      .get(orgId, contentSha256) as { ok: number } | undefined;
    return Boolean(row);
  }

  listRedactedBlocklist(orgId: string): RedactedBlocklistEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM redacted_blocklist WHERE org_id = ? ORDER BY redacted_at ASC`,
      )
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      orgId: String(r.org_id),
      sourceRef: String(r.source_ref),
      contentSha256: String(r.content_sha256),
      reason: r.reason ? String(r.reason) : null,
      redactedAt: String(r.redacted_at),
    }));
  }

  optimizeFtsAndCheckpoint(): WalCheckpointResult {
    // Optimize FTS5 b-trees to purge tombstone segments (secure_delete zeroes freed pages)
    this.db.exec(`INSERT INTO fts_index(fts_index) VALUES('optimize');`);
    // Use a short busy_timeout for TRUNCATE checkpoint so an active concurrent reader
    // surfaces busy=1 promptly instead of stalling for 10 seconds.
    this.db.exec(`PRAGMA busy_timeout = 100;`);
    try {
      const row = this.db
        .prepare(`PRAGMA wal_checkpoint(TRUNCATE)`)
        .get() as
        | { busy?: number; log?: number; checkpointed?: number }
        | undefined;
      return {
        busy: Number(row?.busy ?? 0),
        log: Number(row?.log ?? 0),
        checkpointed: Number(row?.checkpointed ?? 0),
      };
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    }
  }

  private mapRecord(row: Record<string, unknown>): LedgerRecord {
    const supersedesId = row.supersedes_id ? String(row.supersedes_id) : null;
    let supersedesIds: string[] = [];
    if (row.supersedes_ids_json) {
      try {
        const parsed = JSON.parse(String(row.supersedes_ids_json)) as unknown;
        if (Array.isArray(parsed)) {
          supersedesIds = parsed
            .filter((x): x is string => typeof x === "string" && x.length > 0);
        }
      } catch {
        supersedesIds = supersedesId ? [supersedesId] : [];
      }
    } else if (supersedesId) {
      supersedesIds = [supersedesId];
    }

    let payload: Record<string, unknown> = {};
    let malformedPayload = false;
    if (typeof row.payload_json !== "string" || row.payload_json.trim().length === 0) {
      malformedPayload = true;
    } else {
      try {
        const parsed = JSON.parse(row.payload_json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        } else {
          malformedPayload = true;
        }
      } catch {
        payload = {};
        malformedPayload = true;
      }
    }
    let refs: string[] = [];
    if (row.refs_json) {
      try {
        const parsed = JSON.parse(String(row.refs_json)) as unknown;
        if (Array.isArray(parsed)) {
          refs = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        refs = [];
      }
    }

    const mapped: LedgerRecord = {
      id: String(row.id),
      orgId: String(row.org_id ?? ""),
      realmId: String(row.realm_id),
      thingId: row.thing_id ? String(row.thing_id) : null,
      kind: String(row.kind) as RecordKind,
      extKind: row.ext_kind ? String(row.ext_kind) : null,
      status: String(row.status) as LedgerRecord["status"],
      supersedesId,
      supersedesIds,
      supersededById:
        row.superseded_by_id != null ? String(row.superseded_by_id) : null,
      ...(row.applies_when != null
        ? { appliesWhen: String(row.applies_when) }
        : {}),
      ...(row.retired_by_id != null
        ? { retiredById: String(row.retired_by_id) }
        : {}),
      authorId: String(row.author_id),
      authorKind: String(row.author_kind) as LedgerRecord["authorKind"],
      authorFamily: row.author_family ? String(row.author_family) : null,
      confirmedByHuman: Number(row.confirmed_by_human ?? 0) === 1,
      ...(Number(row.about_explicit_none ?? 0) === 1
        ? { aboutExplicitNone: true }
        : {}),
      title: String(row.title),
      payload,
      refs,
      externalRef: row.external_ref ? String(row.external_ref) : null,
      sourceRef: row.source_ref ? String(row.source_ref) : null,
      occurredAt: row.occurred_at == null ? null : String(row.occurred_at),
      originSessionId:
        typeof row.origin_session_id === "string"
          ? row.origin_session_id
          : null,
      sensitivity: (row.sensitivity
        ? String(row.sensitivity)
        : "internal") as Sensitivity,
      redactedAt: row.redacted_at != null ? String(row.redacted_at) : null,
      redactedBy: row.redacted_by ? String(row.redacted_by) : null,
      redactedReason: row.redacted_reason ? String(row.redacted_reason) : null,
      createdAt: String(row.created_at),
    };
    if (malformedPayload) {
      RECORDS_WITH_MALFORMED_PAYLOAD.add(mapped);
    }
    return mapped;
  }

  // ---- Objects, Entry-Object Links & Resource Tags (Migration v3) ----

  insertObject(obj: MindObject): void {
    if (!isStandardObjectIdRef(obj.id)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid objectId "${obj.id}". Object IDs must start with "obj_" and contain only letters, digits, "_", or "-".`,
      );
    }
    this.transaction(() => {
      const state = obj.state ?? "active";
      this.db
        .prepare(
          `INSERT INTO objects (id, org_id, parent_object_id, realm_id, kind, name, scope, created_at, state, state_label, state_since, state_evidence_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          obj.id,
          obj.orgId,
          obj.parentObjectId,
          obj.realmId,
          obj.kind,
          obj.name,
          obj.scope ?? null,
          obj.createdAt,
          state,
          state !== "active" ? (obj.stateLabel ?? null) : null,
          state !== "active" ? (obj.stateSince ?? null) : null,
          state !== "active" ? (obj.stateEvidenceId ?? null) : null,
        );
      const norm = normalizeAlias(obj.name);
      if (norm.length > 0) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
             VALUES (?, ?, ?, ?, 1)`,
          )
          .run(obj.orgId, obj.id, obj.name, norm);
      }
      this.bumpLedgerRev(obj.realmId);
      this.bumpRetrievalRev();
    });
  }

  getObject(id: string): MindObject | null {
    const row = this.db
      .prepare(`SELECT * FROM objects WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapObject(row) : null;
  }

  getObjectsByIds(ids: string[]): MindObject[] {
    const unique = Array.from(
      new Set(ids.filter((id): id is string => typeof id === "string")),
    );
    if (unique.length === 0) return [];
    const results: MindObject[] = [];
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT * FROM objects WHERE id IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        results.push(this.mapObject(r));
      }
    }
    return results;
  }

  findObjectsByKindName(
    orgId: string,
    kind: string,
    name: string,
    realmIds?: string[],
  ): MindObject[] {
    if (realmIds && realmIds.length === 0) return [];
    const targetKind = kind.normalize("NFC").toLowerCase();
    const targetName = name.normalize("NFC").toLowerCase();
    const where: string[] = [`org_id = ?`];
    const params: SQLInputValue[] = [orgId];
    if (/^[\x00-\x7f]*$/.test(kind)) {
      where.push(`LOWER(kind) = LOWER(?)`);
      params.push(kind);
    }
    if (realmIds && realmIds.length > 0) {
      where.push(`realm_id IN (${placeholders(realmIds.length)})`);
      params.push(...realmIds);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM objects WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    const matched: MindObject[] = [];
    for (const r of rows) {
      const obj = this.mapObject(r);
      if (
        obj.kind.normalize("NFC").toLowerCase() === targetKind &&
        obj.name.normalize("NFC").toLowerCase() === targetName
      ) {
        matched.push(obj);
      }
    }
    return matched;
  }

  listObjects(filter: {
    orgId: string;
    realmIds?: string[];
    parentObjectId?: string | null;
    kind?: string;
  }): MindObject[] {
    if (filter.realmIds && filter.realmIds.length === 0) return [];
    const where: string[] = [`org_id = ?`];
    const params: SQLInputValue[] = [filter.orgId];

    if (filter.realmIds && filter.realmIds.length > 0) {
      where.push(`realm_id IN (${placeholders(filter.realmIds.length)})`);
      params.push(...filter.realmIds);
    }
    if (filter.parentObjectId !== undefined) {
      if (filter.parentObjectId === null) {
        where.push(`parent_object_id IS NULL`);
      } else {
        where.push(`parent_object_id = ?`);
        params.push(filter.parentObjectId);
      }
    }
    if (filter.kind) {
      where.push(`kind = ?`);
      params.push(filter.kind);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM objects WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObject(r));
  }

  updateObjectParent(id: string, parentObjectId: string | null): boolean {
    const existing = this.getObject(id);
    const oldParent = existing?.parentObjectId
      ? this.getObject(existing.parentObjectId)
      : null;
    const newParent = parentObjectId ? this.getObject(parentObjectId) : null;
    const res = this.db
      .prepare(`UPDATE objects SET parent_object_id = ? WHERE id = ?`)
      .run(parentObjectId, id);
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpCollectedRealms(this.collectRealmsForObjectAndLinkedEntries(id));
      if (oldParent) this.bumpLedgerRev(oldParent.realmId);
      if (newParent) this.bumpLedgerRev(newParent.realmId);
      this.bumpRetrievalRev();
    }
    return changed;
  }

  updateObjectScope(id: string, scope: string | null): boolean {
    const res = this.db
      .prepare(`UPDATE objects SET scope = ? WHERE id = ?`)
      .run(scope, id);
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpCollectedRealms(this.collectRealmsForObjectAndLinkedEntries(id));
    }
    return changed;
  }

  updateObjectState(params: {
    id: string;
    state: ObjectState;
    stateLabel: string | null;
    stateSince: string | null;
    stateEvidenceId: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE objects
         SET state = ?,
             state_label = ?,
             state_since = ?,
             state_evidence_id = ?
         WHERE id = ?`,
      )
      .run(
        params.state,
        params.stateLabel,
        params.stateSince,
        params.stateEvidenceId,
        params.id,
      );
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpCollectedRealms(
        this.collectRealmsForObjectAndLinkedEntries(params.id),
      );
      this.bumpRetrievalRev();
    }
    return changed;
  }

  listInactiveObjects(orgId: string, realmIds: string[]): MindObject[] {
    if (realmIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM objects
         WHERE org_id = ? AND realm_id IN (${placeholders(realmIds.length)}) AND state != 'active'
         ORDER BY created_at ASC, id ASC`,
      )
      .all(orgId, ...realmIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObject(r));
  }

  listObjectAliases(objectIds: string[]): ObjectAlias[] {
    const unique = Array.from(new Set(objectIds.filter(Boolean)));
    if (unique.length === 0) return [];
    const results: ObjectAlias[] = [];
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT org_id, object_id, alias, alias_norm, is_name
           FROM object_aliases
           WHERE object_id IN (${placeholders(slice.length)})
           ORDER BY is_name ASC, alias_norm ASC`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const flag = Number(r.is_name ?? 0);
        results.push({
          orgId: String(r.org_id),
          objectId: String(r.object_id),
          alias: String(r.alias),
          aliasNorm: String(r.alias_norm),
          isName: flag === 1 || flag === 2,
          isExplicit: flag === 0 || flag === 2,
        });
      }
    }
    return results;
  }

  listVisibleExplicitObjectAliases(
    orgId: string,
    realmIds: string[],
  ): ObjectAlias[] {
    const uniqueRealms = Array.from(new Set(realmIds.filter(Boolean)));
    if (uniqueRealms.length === 0) return [];
    const results: ObjectAlias[] = [];
    const CHUNK = 500;
    for (let i = 0; i < uniqueRealms.length; i += CHUNK) {
      const slice = uniqueRealms.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT oa.org_id, oa.object_id, oa.alias, oa.alias_norm, oa.is_name
           FROM object_aliases oa
           JOIN objects o ON o.id = oa.object_id AND o.org_id = oa.org_id
           WHERE oa.org_id = ?
             AND oa.is_name IN (0, 2)
             AND o.realm_id IN (${placeholders(slice.length)})
           ORDER BY oa.is_name ASC, oa.alias_norm ASC`,
        )
        .all(orgId, ...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const flag = Number(r.is_name ?? 0);
        results.push({
          orgId: String(r.org_id),
          objectId: String(r.object_id),
          alias: String(r.alias),
          aliasNorm: String(r.alias_norm),
          isName: flag === 1 || flag === 2,
          isExplicit: flag === 0 || flag === 2,
        });
      }
    }
    return results;
  }

  listVisibleObjectAliases(
    orgId: string,
    realmIds: string[],
  ): ObjectAlias[] {
    const uniqueRealms = Array.from(new Set(realmIds.filter(Boolean)));
    if (uniqueRealms.length === 0) return [];
    const results: ObjectAlias[] = [];
    const CHUNK = 500;
    for (let i = 0; i < uniqueRealms.length; i += CHUNK) {
      const slice = uniqueRealms.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT oa.org_id, oa.object_id, oa.alias, oa.alias_norm, oa.is_name
           FROM object_aliases oa
           JOIN objects o ON o.id = oa.object_id AND o.org_id = oa.org_id
           WHERE oa.org_id = ?
             AND o.realm_id IN (${placeholders(slice.length)})
           ORDER BY oa.is_name ASC, oa.alias_norm ASC`,
        )
        .all(orgId, ...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const flag = Number(r.is_name ?? 0);
        results.push({
          orgId: String(r.org_id),
          objectId: String(r.object_id),
          alias: String(r.alias),
          aliasNorm: String(r.alias_norm),
          isName: flag === 1 || flag === 2,
          isExplicit: flag === 0 || flag === 2,
        });
      }
    }
    return results;
  }

  upsertObjectAlias(alias: ObjectAlias): void {
    const flag = alias.isName ? (alias.isExplicit ? 2 : 1) : 0;
    this.db
      .prepare(
        `INSERT INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(object_id, alias_norm) DO UPDATE SET
           alias = excluded.alias,
           is_name = excluded.is_name`,
      )
      .run(alias.orgId, alias.objectId, alias.alias, alias.aliasNorm, flag);
    this.bumpCollectedRealms(
      this.collectRealmsForObjectAndLinkedEntries(alias.objectId),
    );
    this.bumpRetrievalRev();
  }

  deleteObjectAlias(objectId: string, aliasNorm: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM object_aliases WHERE object_id = ? AND alias_norm = ?`,
      )
      .run(objectId, aliasNorm);
    const changed = Number(res.changes) > 0;
    if (changed) {
      this.bumpCollectedRealms(
        this.collectRealmsForObjectAndLinkedEntries(objectId),
      );
      this.bumpRetrievalRev();
    }
    return changed;
  }

  countVisibleAliasOwners(params: {
    orgId: string;
    realmIds: string[];
    aliasNorms: string[];
  }): Map<string, number> {
    const out = new Map<string, number>();
    if (params.realmIds.length === 0 || params.aliasNorms.length === 0) {
      return out;
    }
    const uniqueNorms = Array.from(new Set(params.aliasNorms.filter(Boolean)));
    if (uniqueNorms.length === 0) return out;
    const CHUNK = 300;
    for (let i = 0; i < uniqueNorms.length; i += CHUNK) {
      const slice = uniqueNorms.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT oa.alias_norm AS alias_norm, COUNT(DISTINCT oa.object_id) AS c
           FROM object_aliases oa
           JOIN objects o ON o.id = oa.object_id
           WHERE oa.org_id = ?
             AND o.org_id = ?
             AND o.realm_id IN (${placeholders(params.realmIds.length)})
             AND oa.alias_norm IN (${placeholders(slice.length)})
           GROUP BY oa.alias_norm`,
        )
        .all(params.orgId, params.orgId, ...params.realmIds, ...slice) as Array<{
        alias_norm: string;
        c: number;
      }>;
      for (const r of rows) {
        out.set(String(r.alias_norm), Number(r.c));
      }
    }
    return out;
  }

  findObjectsByExactPathAlias(params: {
    orgId: string;
    pathAliasNorm: string;
    visibleRealmIds: string[];
  }): MindObject[] {
    if (
      params.visibleRealmIds.length === 0 ||
      !params.pathAliasNorm.startsWith("/")
    ) {
      return [];
    }
    const visJson = JSON.stringify(params.visibleRealmIds);
    const rows = this.db
      .prepare(
        `SELECT DISTINCT o.*
         FROM object_aliases oa
         JOIN objects o ON o.id = oa.object_id
         WHERE oa.org_id = ?
           AND oa.alias_norm = ?
           AND oa.is_name = 0
           AND o.org_id = ?
           AND o.realm_id IN (SELECT value FROM json_each(?))
         ORDER BY o.created_at ASC, o.id ASC`,
      )
      .all(
        params.orgId,
        params.pathAliasNorm,
        params.orgId,
        visJson,
      ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObject(r));
  }

  clearObjectStateEvidenceByEntry(
    entryId: string,
  ): Array<{ id: string; orgId: string; realmId: string }> {
    // Keyed strictly on state_evidence_id + state != 'active' (NO org_id filter:
    // redact() fallback orgId can be "" on edge cases). Preserves state and state_since.
    const rows = this.db
      .prepare(
        `SELECT id, org_id, realm_id
         FROM objects
         WHERE state != 'active' AND state_evidence_id = ?
         ORDER BY id ASC`,
      )
      .all(entryId) as Array<{
      id: string;
      org_id: string;
      realm_id: string;
    }>;
    if (rows.length === 0) return [];
    this.db
      .prepare(
        `UPDATE objects
         SET state_label = NULL,
             state_evidence_id = NULL
         WHERE state != 'active' AND state_evidence_id = ?`,
      )
      .run(entryId);
    return rows.map((r) => ({
      id: String(r.id),
      orgId: String(r.org_id),
      realmId: String(r.realm_id),
    }));
  }

  countVisibleLinkedEntriesForObject(params: {
    orgId: string;
    objectId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    excludeEntryId?: string | null;
  }): number {
    let total = 0;
    const excludeId = params.excludeEntryId?.trim() || null;

    if (params.ledgerRealmIds.length > 0) {
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        params.objectId,
        params.orgId,
        ...params.ledgerRealmIds,
      ];
      let excludeClause = "";
      if (excludeId) {
        excludeClause = " AND r.id != ?";
        sqlParams.push(excludeId);
      }
      const row = this.db
        .prepare(
          `SELECT COUNT(DISTINCT eo.entry_id) AS c
           FROM entry_objects eo
           JOIN records r ON r.id = eo.entry_id
           WHERE eo.org_id = ?
             AND eo.object_id = ?
             AND +r.org_id = ?
             AND r.realm_id IN (${placeholders(params.ledgerRealmIds.length)})
             AND r.status = 'active'
             AND r.redacted_at IS NULL
             AND r.sensitivity != 'secret'${excludeClause}`,
        )
        .get(...sqlParams) as { c: number };
      total += Number(row.c);
    }

    if (params.seabedRealmIds.length > 0) {
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        params.objectId,
        params.orgId,
        ...params.seabedRealmIds,
      ];
      let excludeClause = "";
      if (excludeId) {
        excludeClause = " AND s.id != ?";
        sqlParams.push(excludeId);
      }
      const row = this.db
        .prepare(
          `SELECT COUNT(DISTINCT eo.entry_id) AS c
           FROM entry_objects eo
           JOIN seabed_entries s ON s.id = eo.entry_id
           WHERE eo.org_id = ?
             AND eo.object_id = ?
             AND +s.org_id = ?
             AND s.realm_id IN (${placeholders(params.seabedRealmIds.length)})
             AND s.redacted_at IS NULL
             AND s.sensitivity != 'secret'${excludeClause}`,
        )
        .get(...sqlParams) as { c: number };
      total += Number(row.c);
    }

    return total;
  }

  countChildObjects(parentObjectId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM objects WHERE parent_object_id = ?`)
      .get(parentObjectId) as { c: number };
    return Number(row.c);
  }

  deleteObject(id: string): boolean {
    return this.transaction(() => {
      const affected = this.collectRealmsForObjectAndLinkedEntries(id);
      const res = this.db.prepare(`DELETE FROM objects WHERE id = ?`).run(id);
      const changed = Number(res.changes) > 0;
      if (changed) {
        this.bumpCollectedRealms(affected);
        this.bumpRetrievalRev();
      }
      return changed;
    });
  }

  private mapObject(row: Record<string, unknown>): MindObject {
    const state = row.state ? String(row.state) : "active";
    const obj: MindObject = {
      id: String(row.id),
      orgId: String(row.org_id),
      parentObjectId:
        row.parent_object_id !== null && row.parent_object_id !== undefined
          ? String(row.parent_object_id)
          : null,
      realmId: String(row.realm_id),
      kind: String(row.kind),
      name: String(row.name),
      createdAt: String(row.created_at),
    };
    if (typeof row.scope === "string" && row.scope.length > 0) {
      obj.scope = row.scope;
    }
    if (state !== "active") {
      obj.state = state as ObjectState;
      obj.stateLabel = row.state_label == null ? null : String(row.state_label);
      obj.stateSince = row.state_since == null ? null : String(row.state_since);
      obj.stateEvidenceId =
        row.state_evidence_id == null ? null : String(row.state_evidence_id);
    }
    return obj;
  }

  insertEntryObject(link: EntryObjectLink): void {
    this.transaction(() => {
      const insRes = this.db
        .prepare(
          `INSERT OR IGNORE INTO entry_objects (entry_id, org_id, object_id)
           VALUES (?, ?, ?)`,
        )
        .run(link.entryId, link.orgId, link.objectId);
      const updRes = this.db
        .prepare(
          `UPDATE records
           SET about_explicit_none = 0
           WHERE id = ? AND about_explicit_none != 0`,
        )
        .run(link.entryId);
      if (Number(insRes.changes) > 0 || Number(updRes.changes) > 0) {
        // Bump ONLY the entry's own `(asset, entry.realmId)` revision — NEVER `object.realmId`
        // and NEVER for `secret` entries so linking hidden or secret entries never leaks.
        if (this.bumpRevForEntryId(link.entryId)) {
          this.bumpRetrievalRev();
        }
      }
    });
  }

  deleteEntryObject(entryId: string, objectId: string): boolean {
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `DELETE FROM entry_objects WHERE entry_id = ? AND object_id = ?`,
        )
        .run(entryId, objectId);
      const changed = Number(res.changes) > 0;
      if (changed && this.bumpRevForEntryId(entryId)) {
        this.bumpRetrievalRev();
      }
      return changed;
    });
  }

  deleteEntryObjectsByEntry(entryId: string): number {
    return this.transaction(() => {
      const res = this.db
        .prepare(`DELETE FROM entry_objects WHERE entry_id = ?`)
        .run(entryId);
      const removed = Number(res.changes);
      if (removed > 0 && this.bumpRevForEntryId(entryId)) {
        this.bumpRetrievalRev();
      }
      return removed;
    });
  }

  listObjectIdsForEntry(entryId: string, orgId?: string): string[] {
    const rows = orgId
      ? (this.db
          .prepare(
            `SELECT object_id FROM entry_objects WHERE entry_id = ? AND +org_id = ? ORDER BY object_id ASC`,
          )
          .all(entryId, orgId) as Array<{ object_id: string }>)
      : (this.db
          .prepare(
            `SELECT object_id FROM entry_objects WHERE entry_id = ? ORDER BY object_id ASC`,
          )
          .all(entryId) as Array<{ object_id: string }>);
    return rows.map((r) => String(r.object_id));
  }

  listObjectIdsByEntryIds(
    orgId: string,
    entryIds: string[],
  ): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const unique = Array.from(new Set(entryIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT entry_id, object_id FROM entry_objects
           WHERE +org_id = ? AND entry_id IN (${placeholders(slice.length)})
           ORDER BY object_id ASC`,
        )
        .all(orgId, ...slice) as Array<{ entry_id: string; object_id: string }>;
      for (const r of rows) {
        const eid = String(r.entry_id);
        const list = out.get(eid) ?? [];
        list.push(String(r.object_id));
        out.set(eid, list);
      }
    }
    return out;
  }

  listObjectRealmIdsForEntry(entryId: string, orgId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT o.realm_id
         FROM entry_objects eo
         JOIN objects o ON o.id = eo.object_id
         WHERE eo.entry_id = ? AND +eo.org_id = ? AND +o.org_id = ?`,
      )
      .all(entryId, orgId, orgId) as Array<{ realm_id: string }>;
    return rows.map((r) => String(r.realm_id));
  }

  listObjectRealmIdsByEntryIds(
    orgId: string,
    entryIds: string[],
  ): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const unique = Array.from(new Set(entryIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT DISTINCT eo.entry_id, o.realm_id
           FROM entry_objects eo
           JOIN objects o ON o.id = eo.object_id
           WHERE +eo.org_id = ? AND +o.org_id = ? AND eo.entry_id IN (${placeholders(slice.length)})`,
        )
        .all(orgId, orgId, ...slice) as Array<{
        entry_id: string;
        realm_id: string;
      }>;
      for (const r of rows) {
        const eid = String(r.entry_id);
        const list = out.get(eid) ?? [];
        list.push(String(r.realm_id));
        out.set(eid, list);
      }
    }
    return out;
  }

  listEntryIdsForObjects(orgId: string, objectIds: string[]): string[] {
    if (objectIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT entry_id
         FROM entry_objects
         WHERE org_id = ? AND object_id IN (${placeholders(objectIds.length)})`,
      )
      .all(orgId, ...objectIds) as Array<{ entry_id: string }>;
    return rows.map((r) => String(r.entry_id));
  }

  listVisibleLinkedEntryRefsForObject(params: {
    orgId: string;
    objectId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    includeSuperseded: boolean;
    recordKinds?: RecordKind[];
    seabedKinds?: SeabedKind[];
    since?: string;
    until?: string;
    allowedEntryIds?: string[];
    limit: number;
  }): Array<{ itemId: string; sourceType: "record" | "seabed" }> {
    const limit = Math.max(1, Math.trunc(params.limit));
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return [];
    }
    if (
      params.allowedEntryIds !== undefined &&
      params.allowedEntryIds.length === 0
    ) {
      return [];
    }
    const hasRecKinds = Boolean(
      params.recordKinds && params.recordKinds.length > 0,
    );
    const hasSeaKinds = Boolean(
      params.seabedKinds && params.seabedKinds.length > 0,
    );

    const out: Array<{
      itemId: string;
      sourceType: "record" | "seabed";
      sortTime: string;
      createdAt: string;
    }> = [];
    const seen = new Set<string>();

    if (params.ledgerRealmIds.length > 0 && !(hasSeaKinds && !hasRecKinds)) {
      const where: string[] = [
        `eo.org_id = ?`,
        `eo.object_id = ?`,
        `r.org_id = eo.org_id`,
        `r.realm_id IN (SELECT value FROM json_each(?))`,
        `r.redacted_at IS NULL`,
        `r.sensitivity != 'secret'`,
        params.includeSuperseded
          ? `r.status IN ('active', 'superseded', 'retired')`
          : `r.status = 'active'`,
      ];
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        params.objectId,
        JSON.stringify(params.ledgerRealmIds),
      ];
      if (hasRecKinds) {
        where.push(`r.kind IN (SELECT value FROM json_each(?))`);
        sqlParams.push(JSON.stringify(params.recordKinds!));
      }
      appendOccurredAtRangeFilter(
        where,
        sqlParams,
        "r.occurred_at",
        params.since,
        params.until,
      );
      if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
        where.push(`r.id IN (SELECT value FROM json_each(?))`);
        sqlParams.push(JSON.stringify(params.allowedEntryIds));
      }
      sqlParams.push(limit);
      const recRows = this.db
        .prepare(
          `SELECT r.id AS item_id, COALESCE(r.occurred_at, r.created_at) AS sort_time, r.created_at AS created_at
           FROM entry_objects eo
           JOIN records r ON r.id = eo.entry_id
           WHERE ${where.join(" AND ")}
           ORDER BY sort_time DESC, r.created_at DESC, r.id DESC
           LIMIT ?`,
        )
        .all(...sqlParams) as Array<{
        item_id: string;
        sort_time: string;
        created_at: string;
      }>;
      for (const r of recRows) {
        const id = String(r.item_id);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          itemId: id,
          sourceType: "record",
          sortTime: String(r.sort_time ?? ""),
          createdAt: String(r.created_at ?? ""),
        });
      }
    }

    if (params.seabedRealmIds.length > 0 && !(hasRecKinds && !hasSeaKinds)) {
      const where: string[] = [
        `eo.org_id = ?`,
        `eo.object_id = ?`,
        `s.org_id = eo.org_id`,
        `s.realm_id IN (SELECT value FROM json_each(?))`,
        `s.redacted_at IS NULL`,
        `s.sensitivity != 'secret'`,
      ];
      if (!params.includeSuperseded) {
        where.push(`s.archived_at IS NULL`);
      }
      const sqlParams: SQLInputValue[] = [
        params.orgId,
        params.objectId,
        JSON.stringify(params.seabedRealmIds),
      ];
      if (hasSeaKinds) {
        where.push(`s.kind IN (SELECT value FROM json_each(?))`);
        sqlParams.push(JSON.stringify(params.seabedKinds!));
      }
      appendOccurredAtRangeFilter(
        where,
        sqlParams,
        "s.occurred_at",
        params.since,
        params.until,
      );
      if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
        where.push(`s.id IN (SELECT value FROM json_each(?))`);
        sqlParams.push(JSON.stringify(params.allowedEntryIds));
      }
      sqlParams.push(limit);
      const seaRows = this.db
        .prepare(
          `SELECT s.id AS item_id, COALESCE(s.occurred_at, s.created_at) AS sort_time, s.created_at AS created_at
           FROM entry_objects eo
           JOIN seabed_entries s ON s.id = eo.entry_id
           WHERE ${where.join(" AND ")}
           ORDER BY sort_time DESC, s.created_at DESC, s.id DESC
           LIMIT ?`,
        )
        .all(...sqlParams) as Array<{
        item_id: string;
        sort_time: string;
        created_at: string;
      }>;
      for (const s of seaRows) {
        const id = String(s.item_id);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          itemId: id,
          sourceType: "seabed",
          sortTime: String(s.sort_time ?? ""),
          createdAt: String(s.created_at ?? ""),
        });
      }
    }

    if (out.length > 1) {
      out.sort(
        (a, b) =>
          b.sortTime.localeCompare(a.sortTime) ||
          b.createdAt.localeCompare(a.createdAt) ||
          b.itemId.localeCompare(a.itemId),
      );
    }
    if (out.length > limit) {
      return out
        .slice(0, limit)
        .map(({ itemId, sourceType }) => ({ itemId, sourceType }));
    }
    return out.map(({ itemId, sourceType }) => ({ itemId, sourceType }));
  }

  listEntryIdsByObjectRealm(orgId: string, realmId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT eo.entry_id
         FROM entry_objects eo
         JOIN objects o ON o.id = eo.object_id
         WHERE eo.org_id = ? AND o.org_id = ? AND o.realm_id = ?`,
      )
      .all(orgId, orgId, realmId) as Array<{ entry_id: string }>;
    return rows.map((r) => String(r.entry_id));
  }

  insertResourceTag(tag: ResourceTag): void {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO resource_tags (entry_id, org_id, tag)
         VALUES (?, ?, ?)`,
      )
      .run(tag.entryId, tag.orgId, tag.tag);
    if (Number(res.changes) > 0 && this.bumpRevForEntryId(tag.entryId)) {
      this.bumpRetrievalRev();
    }
  }

  deleteResourceTag(entryId: string, tag: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM resource_tags WHERE entry_id = ? AND tag = ?`)
      .run(entryId, tag);
    const changed = Number(res.changes) > 0;
    if (changed && this.bumpRevForEntryId(entryId)) {
      this.bumpRetrievalRev();
    }
    return changed;
  }

  deleteResourceTagsByEntry(entryId: string): number {
    const res = this.db
      .prepare(`DELETE FROM resource_tags WHERE entry_id = ?`)
      .run(entryId);
    const removed = Number(res.changes);
    if (removed > 0 && this.bumpRevForEntryId(entryId)) {
      this.bumpRetrievalRev();
    }
    return removed;
  }

  listResourceTagsForEntry(entryId: string, orgId?: string): string[] {
    const rows = orgId
      ? (this.db
          .prepare(
            `SELECT tag FROM resource_tags WHERE entry_id = ? AND +org_id = ? ORDER BY tag ASC`,
          )
          .all(entryId, orgId) as Array<{ tag: string }>)
      : (this.db
          .prepare(
            `SELECT tag FROM resource_tags WHERE entry_id = ? ORDER BY tag ASC`,
          )
          .all(entryId) as Array<{ tag: string }>);
    return rows.map((r) => String(r.tag));
  }

  listResourceTagsByEntryIds(
    orgId: string,
    entryIds: string[],
  ): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const unique = Array.from(new Set(entryIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT entry_id, tag FROM resource_tags
           WHERE +org_id = ? AND entry_id IN (${placeholders(slice.length)})
           ORDER BY tag ASC`,
        )
        .all(orgId, ...slice) as Array<{ entry_id: string; tag: string }>;
      for (const r of rows) {
        const eid = String(r.entry_id);
        const list = out.get(eid) ?? [];
        list.push(String(r.tag));
        out.set(eid, list);
      }
    }
    return out;
  }

  listEntryIdsByResourceTag(orgId: string, tag: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT entry_id FROM resource_tags WHERE org_id = ? AND tag = ?`,
      )
      .all(orgId, tag) as Array<{ entry_id: string }>;
    return rows.map((r) => String(r.entry_id));
  }

  listVisibleResourceTags(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    prefix?: string;
  }): ResourceTagSummary[] {
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return [];
    }

    const visibilityClauses: string[] = [];
    const sqlParams: SQLInputValue[] = [params.orgId];

    if (params.ledgerRealmIds.length > 0) {
      visibilityClauses.push(
        `EXISTS (
          SELECT 1 FROM records r
          WHERE r.id = rt.entry_id
            AND r.org_id = rt.org_id
            AND r.realm_id IN (${placeholders(params.ledgerRealmIds.length)})
            AND r.sensitivity != 'secret'
            AND r.redacted_at IS NULL
            AND r.status != 'retracted'
        )`,
      );
      sqlParams.push(...params.ledgerRealmIds);
    }

    if (params.seabedRealmIds.length > 0) {
      visibilityClauses.push(
        `EXISTS (
          SELECT 1 FROM seabed_entries s
          WHERE s.id = rt.entry_id
            AND s.org_id = rt.org_id
            AND s.realm_id IN (${placeholders(params.seabedRealmIds.length)})
            AND s.sensitivity != 'secret'
            AND s.redacted_at IS NULL
        )`,
      );
      sqlParams.push(...params.seabedRealmIds);
    }

    const where: string[] = [
      `rt.org_id = ?`,
      `(${visibilityClauses.join(" OR ")})`,
    ];
    if (params.prefix && params.prefix.trim()) {
      where.push(`rt.tag LIKE ?`);
      sqlParams.push(`${params.prefix.trim()}%`);
    }

    const rows = this.db
      .prepare(
        `SELECT rt.tag AS tag, COUNT(DISTINCT rt.entry_id) AS c
         FROM resource_tags rt
         WHERE ${where.join(" AND ")}
         GROUP BY rt.tag
         ORDER BY c DESC, rt.tag ASC`,
      )
      .all(...sqlParams) as Array<{ tag: string; c: number }>;

    return rows.map((r) => ({
      tag: String(r.tag),
      count: Number(r.c),
    }));
  }

  // ---- Distillations ----

  insertDistillation(distillation: Distillation): void {
    this.db
      .prepare(
        `INSERT INTO distillations
         (id, realm_id, layer, period_key, status, hard_facts_json, narrative_md, source_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        distillation.id,
        distillation.realmId,
        distillation.layer,
        distillation.periodKey,
        distillation.status,
        JSON.stringify(distillation.hardFacts),
        distillation.narrativeMd,
        JSON.stringify(distillation.sourceIds),
        distillation.createdAt,
      );
  }

  supersedeActiveDistillations(
    realmId: string,
    layer: DistillationLayer,
    periodKey: string,
    exceptId: string,
  ): void {
    const rows = this.db
      .prepare(
        `SELECT id FROM distillations
         WHERE realm_id = ? AND layer = ? AND period_key = ? AND status = 'active' AND id != ?`,
      )
      .all(realmId, layer, periodKey, exceptId) as Array<{ id: string }>;

    this.db
      .prepare(
        `UPDATE distillations SET status = 'superseded'
         WHERE realm_id = ? AND layer = ? AND period_key = ? AND status = 'active' AND id != ?`,
      )
      .run(realmId, layer, periodKey, exceptId);

    for (const row of rows) {
      this.updateFtsStatus(row.id, "superseded");
      this.updateVectorStatus(row.id, "superseded");
    }
  }

  getDistillation(id: string): Distillation | null {
    const row = this.db
      .prepare(`SELECT * FROM distillations WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapDistillation(row) : null;
  }

  getDistillationsByIds(ids: string[]): Distillation[] {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return [];
    const results: Distillation[] = [];
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT * FROM distillations WHERE id IN (${placeholders(slice.length)})`,
        )
        .all(...slice) as Array<Record<string, unknown>>;
      for (const r of rows) {
        results.push(this.mapDistillation(r));
      }
    }
    return results;
  }

  getLatestDistillation(
    realmId: string,
    layer: DistillationLayer,
  ): Distillation | null {
    const row = this.db
      .prepare(
        `SELECT * FROM distillations
         WHERE realm_id = ? AND layer = ? AND status = 'active'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(realmId, layer) as Record<string, unknown> | undefined;
    return row ? this.mapDistillation(row) : null;
  }

  getLatestDistillationByPeriodKey(
    realmId: string,
    layer: DistillationLayer,
    periodKey: string,
    options?: { includeRetracted?: boolean },
  ): Distillation | null {
    const statusClause = options?.includeRetracted
      ? `status IN ('active', 'retracted')`
      : `status = 'active'`;
    const row = this.db
      .prepare(
        `SELECT * FROM distillations
         WHERE realm_id = ? AND layer = ? AND period_key = ? AND ${statusClause}
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(realmId, layer, periodKey) as Record<string, unknown> | undefined;
    return row ? this.mapDistillation(row) : null;
  }

  getLatestDistillationsByRealms(
    realmIds: string[],
    layer: DistillationLayer,
  ): Map<string, Distillation> {
    const out = new Map<string, Distillation>();
    const unique = Array.from(new Set(realmIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT * FROM distillations
         WHERE realm_id IN (${placeholders(unique.length)}) AND layer = ? AND status = 'active'
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(...unique, layer) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const rid = String(r.realm_id);
      if (!out.has(rid)) {
        out.set(rid, this.mapDistillation(r));
      }
    }
    return out;
  }

  listDistillations(filter: {
    realmIds: string[];
    layers?: DistillationLayer[];
    includeSuperseded?: boolean;
    limit?: number;
    offset?: number;
  }): { items: Distillation[]; total: number } {
    if (filter.realmIds.length === 0) {
      return { items: [], total: 0 };
    }
    const where: string[] = [
      `realm_id IN (${placeholders(filter.realmIds.length)})`,
    ];
    const params: SQLInputValue[] = [...filter.realmIds];

    if (!filter.includeSuperseded) {
      where.push(`status = 'active'`);
    }
    if (filter.layers && filter.layers.length > 0) {
      where.push(`layer IN (${placeholders(filter.layers.length)})`);
      params.push(...filter.layers);
    }

    const whereSql = where.join(" AND ");
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) as c FROM distillations WHERE ${whereSql}`)
      .get(...params) as { c: number };

    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM distillations WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      items: rows.map((r) => this.mapDistillation(r)),
      total: Number(totalRow.c),
    };
  }

  listSearchableDistillationsByRealms(realmIds: string[]): Distillation[] {
    const unique = Array.from(new Set(realmIds.filter(Boolean)));
    if (unique.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM distillations
         WHERE realm_id IN (${placeholders(unique.length)})
           AND status != 'retracted'
           AND layer != 'card_object'
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(...unique) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDistillation(r));
  }

  listAllDistillations(): Distillation[] {
    const rows = this.db
      .prepare(`SELECT * FROM distillations ORDER BY created_at ASC, rowid ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDistillation(r));
  }

  listDistillationsBatch(afterId: string, limit: number): Distillation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM distillations WHERE id > ? ORDER BY id ASC LIMIT ?`,
      )
      .all(afterId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDistillation(r));
  }

  listAllCanonicalIds(): Set<string> {
    const out = new Set<string>();
    const BATCH = 500;
    const collectTable = (table: "records" | "seabed_entries" | "distillations") => {
      const stmt = this.db.prepare(
        `SELECT id FROM ${table} WHERE id > ? ORDER BY id ASC LIMIT ?`,
      );
      let lastId = "";
      while (true) {
        const rows = stmt.all(lastId, BATCH) as Array<{ id: string }>;
        if (rows.length === 0) break;
        for (const r of rows) {
          out.add(String(r.id));
        }
        lastId = String(rows[rows.length - 1]!.id);
        if (rows.length < BATCH) break;
      }
    };
    collectTable("records");
    collectTable("seabed_entries");
    collectTable("distillations");
    return out;
  }

  private mapDistillation(row: Record<string, unknown>): Distillation {
    return {
      id: String(row.id),
      realmId: String(row.realm_id),
      layer: String(row.layer) as DistillationLayer,
      periodKey: String(row.period_key),
      status: String(row.status) as Distillation["status"],
      hardFacts: JSON.parse(String(row.hard_facts_json)) as Record<
        string,
        unknown
      >,
      narrativeMd: String(row.narrative_md),
      sourceIds: JSON.parse(String(row.source_ids_json)) as string[],
      createdAt: String(row.created_at),
    };
  }

  // ---- Drive File Meta ----

  upsertDriveFileMeta(meta: DriveFileMeta): void {
    const canonicalRelPath = meta.relPath.normalize("NFC");
    this.transaction(() => {
      // Remove any superseded pre-existing non-NFC duplicate row for the same logical file path.
      if (/[^\x00-\x7f]/.test(canonicalRelPath)) {
        const existingRows = this.db
          .prepare(
            `SELECT rel_path FROM drive_files WHERE realm_id = ? AND rel_path != ?`,
          )
          .all(meta.realmId, canonicalRelPath) as Array<{ rel_path: unknown }>;
        for (const row of existingRows) {
          const oldPath = String(row.rel_path);
          if (oldPath.normalize("NFC") === canonicalRelPath) {
            this.db
              .prepare(
                `DELETE FROM drive_files WHERE realm_id = ? AND rel_path = ?`,
              )
              .run(meta.realmId, oldPath);
          }
        }
      }
      this.db
        .prepare(
          `INSERT INTO drive_files (realm_id, rel_path, sha256, version, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(realm_id, rel_path) DO UPDATE SET
             sha256 = excluded.sha256,
             version = excluded.version,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`,
        )
        .run(
          meta.realmId,
          canonicalRelPath,
          meta.sha256,
          meta.version,
          meta.updatedBy,
          meta.updatedAt,
        );
    });
  }

  getDriveFileMeta(realmId: string, relPath: string): DriveFileMeta | null {
    // 1. Fast indexed O(1) exact lookup first
    const exact = this.db
      .prepare(
        `SELECT * FROM drive_files WHERE realm_id = ? AND rel_path = ?`,
      )
      .get(realmId, relPath) as Record<string, unknown> | undefined;
    if (exact) return this.mapDriveMeta(exact);

    // 2. Fast indexed O(1) NFC canonical lookup
    const nfc = relPath.normalize("NFC");
    if (nfc !== relPath) {
      const nfcRow = this.db
        .prepare(
          `SELECT * FROM drive_files WHERE realm_id = ? AND rel_path = ?`,
        )
        .get(realmId, nfc) as Record<string, unknown> | undefined;
      if (nfcRow) return this.mapDriveMeta(nfcRow);
    }

    // 3. Backwards-compatible NFC/NFD fallback for pre-existing NFD-stored rows (e.g. macOS)
    const realmRows = this.db
      .prepare(
        `SELECT * FROM drive_files WHERE realm_id = ? ORDER BY rel_path ASC`,
      )
      .all(realmId) as Array<Record<string, unknown>>;
    for (const row of realmRows) {
      if (String(row.rel_path).normalize("NFC") === nfc) {
        return this.mapDriveMeta(row);
      }
    }
    return null;
  }

  listDriveFilesMeta(realmIds: string[]): DriveFileMeta[] {
    if (realmIds.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM drive_files WHERE realm_id IN (${placeholders(realmIds.length)}) ORDER BY realm_id ASC, rel_path ASC`,
      )
      .all(...realmIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDriveMeta(r));
  }

  private mapDriveMeta(row: Record<string, unknown>): DriveFileMeta {
    return {
      realmId: String(row.realm_id),
      relPath: String(row.rel_path),
      sha256: String(row.sha256),
      version: Number(row.version),
      updatedBy: String(row.updated_by),
      updatedAt: String(row.updated_at),
    };
  }

  // ---- Idempotency Keys ----

  getIdempotencyKey(orgId: string, key: string): IdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM idempotency_keys WHERE org_id = ? AND key = ?`,
      )
      .get(orgId, key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      orgId: String(row.org_id),
      key: String(row.key),
      targetTable: String(row.target_table) as IdempotencyRecord["targetTable"],
      targetId: String(row.target_id),
      realmId: String(row.realm_id),
      payloadHash: String(row.payload_hash),
      createdAt: String(row.created_at),
    };
  }

  insertIdempotencyKey(record: IdempotencyRecord): void {
    this.db
      .prepare(
        `INSERT INTO idempotency_keys
         (org_id, key, target_table, target_id, realm_id, payload_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.orgId,
        record.key,
        record.targetTable,
        record.targetId,
        record.realmId,
        record.payloadHash,
        record.createdAt,
      );
  }

  /**
   * Atomically updates every realm_id copy for a moved entry inside caller's transaction:
   * records/seabed_entries, fts_docs, vec_pending, and idempotency_keys.
   * (`vec_embeddings` inherits realm via its join to `fts_docs`, so zero vector copy is needed.)
   */
  moveEntryRealm(params: {
    orgId: string;
    targetTable: "records" | "seabed_entries";
    entryId: string;
    newRealmId: string;
  }): void {
    if (!this.inTransaction) {
      throw new MindError(
        "CONFLICT",
        "moveEntryRealm must execute inside an active SQLite transaction",
      );
    }
    const oldRealmRow =
      params.targetTable === "records"
        ? (this.db
            .prepare(`SELECT realm_id, sensitivity FROM records WHERE id = ?`)
            .get(params.entryId) as
            | { realm_id: string; sensitivity: string }
            | undefined)
        : (this.db
            .prepare(
              `SELECT realm_id, sensitivity FROM seabed_entries WHERE id = ?`,
            )
            .get(params.entryId) as
            | { realm_id: string; sensitivity: string }
            | undefined);
    const oldRealmId = oldRealmRow ? String(oldRealmRow.realm_id) : null;
    const isSecret = oldRealmRow
      ? String(oldRealmRow.sensitivity) === "secret"
      : false;
    const hasVec = Boolean(
      this.db
        .prepare(`SELECT 1 AS ok FROM vec_embeddings WHERE item_id = ? LIMIT 1`)
        .get(params.entryId),
    );
    if (params.targetTable === "records") {
      this.db
        .prepare(`UPDATE records SET realm_id = ? WHERE id = ?`)
        .run(params.newRealmId, params.entryId);
    } else {
      this.db
        .prepare(`UPDATE seabed_entries SET realm_id = ? WHERE id = ?`)
        .run(params.newRealmId, params.entryId);
    }
    this.db
      .prepare(`UPDATE fts_docs SET realm_id = ? WHERE item_id = ?`)
      .run(params.newRealmId, params.entryId);
    this.db
      .prepare(`UPDATE vec_pending SET realm_id = ? WHERE item_id = ?`)
      .run(params.newRealmId, params.entryId);
    this.db
      .prepare(
        `UPDATE idempotency_keys
         SET realm_id = ?
         WHERE org_id = ? AND target_table = ? AND target_id = ?`,
      )
      .run(params.newRealmId, params.orgId, params.targetTable, params.entryId);
    if (!isSecret) {
      if (params.targetTable === "records") {
        this.bumpLedgerRev(oldRealmId);
        this.bumpLedgerRev(params.newRealmId);
        if (hasVec) {
          this.bumpVectorLedgerRev(oldRealmId);
          this.bumpVectorLedgerRev(params.newRealmId);
        }
      } else {
        this.bumpSeabedRev(oldRealmId);
        this.bumpSeabedRev(params.newRealmId);
        if (hasVec) {
          this.bumpVectorSeabedRev(oldRealmId);
          this.bumpVectorSeabedRev(params.newRealmId);
        }
      }
      this.bumpRetrievalRev();
    }
  }

  listRecordSupersedeNeighborIds(orgId: string, recordId: string): string[] {
    const out = new Set<string>();
    const self = this.getRecord(recordId);
    if (self && self.orgId === orgId) {
      if (self.supersedesId) out.add(self.supersedesId);
      if (self.supersededById) out.add(self.supersededById);
      if (self.supersedesIds) {
        for (const sid of self.supersedesIds) out.add(sid);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT id, supersedes_id, superseded_by_id, supersedes_ids_json FROM records
         WHERE org_id = ?
           AND (supersedes_id = ? OR superseded_by_id = ? OR supersedes_ids_json LIKE ?)`,
      )
      .all(orgId, recordId, recordId, `%"${recordId}"%`) as Array<{
      id: string;
      supersedes_id: string | null;
      superseded_by_id: string | null;
      supersedes_ids_json: string | null;
    }>;
    for (const r of rows) {
      if (r.id === recordId) continue;
      if (r.supersedes_id === recordId || r.superseded_by_id === recordId) {
        out.add(String(r.id));
        continue;
      }
      if (r.supersedes_ids_json) {
        try {
          const arr = JSON.parse(String(r.supersedes_ids_json)) as unknown[];
          if (Array.isArray(arr) && arr.includes(recordId)) {
            out.add(String(r.id));
          }
        } catch {
          // ignore malformed json
        }
      }
    }
    out.delete(recordId);
    return Array.from(out);
  }

  // ---- Change Log ----

  getChangeLogGeneration(): number {
    const raw = this.getMeta("change_log_generation");
    const parsed = raw ? Number.parseInt(raw, 10) : 1;
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
  }

  getLatestChangeLogSeq(orgId?: string): number {
    const row = orgId
      ? (this.db
          .prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM change_log WHERE org_id = ?`)
          .get(orgId) as { s: number })
      : (this.db
          .prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM change_log`)
          .get() as { s: number });
    return Number(row.s ?? 0);
  }

  private appendVisibleMountGuard(
    where: string[],
    sqlParams: SQLInputValue[],
    alias: string,
    visibleRealmIds: string[],
  ): void {
    if (visibleRealmIds.length === 0) {
      where.push(`NOT (${alias}.entity_type = 'mount')`);
      return;
    }
    const visPh = placeholders(visibleRealmIds.length);
    where.push(`NOT (
      ${alias}.entity_type = 'mount'
      AND NOT (
        (
          ${alias}.op = 'mount_realm'
          AND EXISTS (
            SELECT 1 FROM realm_mounts rm
            WHERE rm.id = ${alias}.entity_id
              AND rm.viewer_realm_id = ${alias}.realm_id
              AND rm.target_realm_id IN (${visPh})
          )
        )
        OR (
          ${alias}.op = 'unmount_realm'
          AND substr(${alias}.entity_id, 1, length(${alias}.realm_id) + 2) = (${alias}.realm_id || '->')
          AND substr(${alias}.entity_id, length(${alias}.realm_id) + 3) IN (${visPh})
        )
      )
    )`);
    sqlParams.push(...visibleRealmIds, ...visibleRealmIds);
  }

  private appendVisibleChangeLogGuards(params: {
    where: string[];
    sqlParams: SQLInputValue[];
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    driveRealmIds: string[];
    includeSecret: boolean;
  }): void {
    const { where, sqlParams, ledgerRealmIds, seabedRealmIds, driveRealmIds } =
      params;
    where.push(`cl.entity_type != 'token'`);

    // Exclude entry_object/resource_tag frames targeting seabed entries outside seabedRealmIds
    if (seabedRealmIds.length > 0) {
      where.push(`NOT (
        cl.entity_type IN ('entry_object', 'resource_tag')
        AND EXISTS (
          SELECT 1 FROM seabed_entries s
          WHERE s.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
            AND s.realm_id NOT IN (${placeholders(seabedRealmIds.length)})
        )
      )`);
      sqlParams.push(...seabedRealmIds);
    } else {
      where.push(`NOT (
        cl.entity_type IN ('entry_object', 'resource_tag')
        AND EXISTS (
          SELECT 1 FROM seabed_entries s
          WHERE s.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
        )
      )`);
    }

    // Exclude entry_object frames targeting objects outside ledgerRealmIds
    if (ledgerRealmIds.length > 0) {
      where.push(`NOT (
        cl.entity_type = 'entry_object'
        AND instr(cl.entity_id, ':') > 0
        AND EXISTS (
          SELECT 1 FROM objects o
          WHERE o.id = substr(cl.entity_id, instr(cl.entity_id, ':') + 1)
            AND o.realm_id NOT IN (${placeholders(ledgerRealmIds.length)})
        )
      )`);
      sqlParams.push(...ledgerRealmIds);
    } else {
      where.push(
        `NOT (cl.entity_type = 'entry_object' AND instr(cl.entity_id, ':') > 0)`,
      );
    }

    // Fail-closed visibility predicate for mount & unmount frames
    const visibleMountTargetIds = Array.from(
      new Set([...ledgerRealmIds, ...seabedRealmIds, ...driveRealmIds]),
    );
    this.appendVisibleMountGuard(where, sqlParams, "cl", visibleMountTargetIds);

    if (!params.includeSecret) {
      where.push(`NOT (
        cl.entity_type = 'record'
        AND EXISTS (
          SELECT 1 FROM records r
          WHERE r.id = cl.entity_id AND r.sensitivity = 'secret'
        )
      )`);
      where.push(`NOT (
        cl.entity_type = 'seabed'
        AND EXISTS (
          SELECT 1 FROM seabed_entries s
          WHERE s.id = cl.entity_id AND s.sensitivity = 'secret'
        )
      )`);
      where.push(`NOT (
        cl.entity_type IN ('entry_object', 'resource_tag')
        AND (
          EXISTS (
            SELECT 1 FROM records r
            WHERE r.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
              AND r.sensitivity = 'secret'
          )
          OR EXISTS (
            SELECT 1 FROM seabed_entries s
            WHERE s.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
              AND s.sensitivity = 'secret'
          )
        )
      )`);
    }
  }

  getLatestVisibleChangeLogSeq(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    driveRealmIds?: string[];
    includeSecret?: boolean;
  }): number {
    const driveRealmIds = params.driveRealmIds ?? [];
    const visClauses: string[] = [
      `(cl.realm_id = '__org__' AND cl.entity_type = 'org')`,
    ];
    const sqlParams: SQLInputValue[] = [params.orgId];

    if (params.ledgerRealmIds.length > 0) {
      visClauses.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'seabed' THEN 'seabed' WHEN cl.entity_type = 'drive' THEN 'drive' WHEN cl.entity_type = 'org' THEN 'org' ELSE 'ledger' END) IN ('rule', 'ledger') AND cl.realm_id IN (${placeholders(params.ledgerRealmIds.length)}))`,
      );
      sqlParams.push(...params.ledgerRealmIds);
      visClauses.push(
        `(cl.entity_type = 'org' AND cl.realm_id IN (${placeholders(params.ledgerRealmIds.length)}))`,
      );
      sqlParams.push(...params.ledgerRealmIds);
    }
    if (params.seabedRealmIds.length > 0) {
      visClauses.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'seabed' THEN 'seabed' ELSE 'ledger' END) = 'seabed' AND cl.realm_id IN (${placeholders(params.seabedRealmIds.length)}))`,
      );
      sqlParams.push(...params.seabedRealmIds);
    }
    if (driveRealmIds.length > 0) {
      visClauses.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'drive' THEN 'drive' ELSE 'ledger' END) = 'drive' AND cl.realm_id IN (${placeholders(driveRealmIds.length)}))`,
      );
      sqlParams.push(...driveRealmIds);
    }

    const where: string[] = [
      `cl.org_id = ?`,
      `(${visClauses.join(" OR ")})`,
    ];
    this.appendVisibleChangeLogGuards({
      where,
      sqlParams,
      ledgerRealmIds: params.ledgerRealmIds,
      seabedRealmIds: params.seabedRealmIds,
      driveRealmIds,
      includeSecret: Boolean(params.includeSecret),
    });

    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(cl.seq), 0) AS s FROM change_log cl WHERE ${where.join(" AND ")}`,
      )
      .get(...sqlParams) as { s: number };
    return Number(row.s ?? 0);
  }

  getChangeLogSeqForEntity(entityType: string, entityId: string): number | null {
    const row = this.db
      .prepare(
        `SELECT seq FROM change_log
         WHERE entity_type = ? AND entity_id = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(entityType, entityId) as { seq: number } | undefined;
    return row ? Number(row.seq) : null;
  }

  hasRecordLineageChangeLogOp(
    orgId: string,
    recordId: string,
    op: string,
    realmId?: string,
  ): boolean {
    const visited = new Set<string>([recordId]);
    const queue: string[] = [recordId];
    const MAX_LINEAGE = 512;
    while (queue.length > 0 && visited.size < MAX_LINEAGE) {
      const curId = queue.shift()!;
      const rec = this.getRecord(curId);
      if (!rec || rec.orgId !== orgId) continue;
      const parents: string[] = [];
      if (rec.supersedesId) parents.push(rec.supersedesId);
      if (rec.supersedesIds) {
        for (const pid of rec.supersedesIds) parents.push(pid);
      }
      for (const pid of parents) {
        if (!visited.has(pid) && visited.size < MAX_LINEAGE) {
          visited.add(pid);
          queue.push(pid);
        }
      }
    }
    const ids = Array.from(visited);
    if (ids.length === 0) return false;
    const ph = placeholders(ids.length);
    const sql = realmId
      ? `SELECT 1 AS hit FROM change_log
         WHERE org_id = ? AND entity_type = 'record' AND op = ? AND realm_id = ? AND entity_id IN (${ph})
         LIMIT 1`
      : `SELECT 1 AS hit FROM change_log
         WHERE org_id = ? AND entity_type = 'record' AND op = ? AND entity_id IN (${ph})
         LIMIT 1`;
    const row = realmId
      ? (this.db.prepare(sql).get(orgId, op, realmId, ...ids) as
          | { hit: number }
          | undefined)
      : (this.db.prepare(sql).get(orgId, op, ...ids) as
          | { hit: number }
          | undefined);
    return Boolean(row);
  }

  countChangeLogSince(params: {
    orgId: string;
    realmIds: string[];
    ledgerRealmIds?: string[];
    seabedRealmIds?: string[];
    driveRealmIds?: string[];
    sinceSeq: number;
    generation: number;
    includeSecret?: boolean;
  }): number {
    if (params.realmIds.length === 0) return 0;
    const targetSet = new Set(params.realmIds);
    const fullLedgerIds = params.ledgerRealmIds ?? params.realmIds;
    const fullSeabedIds = params.seabedRealmIds ?? params.realmIds;
    const fullDriveIds = params.driveRealmIds ?? params.realmIds;
    const effLedgerIds = fullLedgerIds.filter((id) => targetSet.has(id));
    const effSeabedIds = fullSeabedIds.filter((id) => targetSet.has(id));
    const effDriveIds = fullDriveIds.filter((id) => targetSet.has(id));

    const branches: string[] = [];
    const sqlParams: SQLInputValue[] = [
      params.orgId,
      params.generation,
      params.sinceSeq,
    ];
    if (effLedgerIds.length > 0) {
      branches.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'seabed' THEN 'seabed' WHEN cl.entity_type = 'drive' THEN 'drive' WHEN cl.entity_type = 'org' THEN 'org' ELSE 'ledger' END) IN ('rule', 'ledger') AND cl.realm_id IN (${placeholders(effLedgerIds.length)}))`,
      );
      sqlParams.push(...effLedgerIds);
      branches.push(
        `(cl.entity_type = 'org' AND cl.realm_id IN (${placeholders(effLedgerIds.length)}))`,
      );
      sqlParams.push(...effLedgerIds);
    }
    if (effSeabedIds.length > 0) {
      branches.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'seabed' THEN 'seabed' ELSE 'ledger' END) = 'seabed' AND cl.realm_id IN (${placeholders(effSeabedIds.length)}))`,
      );
      sqlParams.push(...effSeabedIds);
    }
    if (effDriveIds.length > 0) {
      branches.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'drive' THEN 'drive' ELSE 'ledger' END) = 'drive' AND cl.realm_id IN (${placeholders(effDriveIds.length)}))`,
      );
      sqlParams.push(...effDriveIds);
    }
    if (branches.length === 0) return 0;

    const where: string[] = [
      `cl.org_id = ?`,
      `cl.generation = ?`,
      `cl.seq > ?`,
      `(${branches.join(" OR ")})`,
    ];
    this.appendVisibleChangeLogGuards({
      where,
      sqlParams,
      ledgerRealmIds: fullLedgerIds,
      seabedRealmIds: fullSeabedIds,
      driveRealmIds: fullDriveIds,
      includeSecret: Boolean(params.includeSecret),
    });

    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM change_log cl WHERE ${where.join(" AND ")}`)
      .get(...sqlParams) as { c: number };
    return Number(row.c ?? 0);
  }

  private deriveAssetClass(
    entry: Omit<ChangeLogEntry, "seq" | "generation"> & {
      assetClass?: ChangeAssetClass;
    },
  ): ChangeAssetClass {
    if (entry.assetClass) return entry.assetClass;
    if (entry.entityType === "org" || entry.realmId === "__org__") return "org";
    if (entry.entityType === "seabed") return "seabed";
    if (entry.entityType === "drive") return "drive";
    if (
      entry.entityType === "entry_object" ||
      entry.entityType === "resource_tag"
    ) {
      const colonIdx = entry.entityId.indexOf(":");
      const entryId =
        colonIdx === -1 ? entry.entityId : entry.entityId.slice(0, colonIdx);
      if (entryId.startsWith("sea_")) return "seabed";
      const seaRow = this.db
        .prepare(`SELECT 1 AS hit FROM seabed_entries WHERE id = ?`)
        .get(entryId) as { hit: number } | undefined;
      if (seaRow) return "seabed";
      const recRow = this.db
        .prepare(`SELECT kind FROM records WHERE id = ?`)
        .get(entryId) as { kind: string } | undefined;
      if (isRuleAsset(recRow)) return "rule";
      return "ledger";
    }
    if (entry.entityType === "record") {
      const row = this.db
        .prepare(`SELECT kind FROM records WHERE id = ?`)
        .get(entry.entityId) as { kind: string } | undefined;
      if (isRuleAsset(row)) return "rule";
    }
    return "ledger";
  }

  appendChangeLog(
    entry: Omit<ChangeLogEntry, "seq" | "generation"> & {
      assetClass?: ChangeAssetClass;
    },
  ): ChangeLogEntry {
    const generation = this.getChangeLogGeneration();
    const assetClass = this.deriveAssetClass(entry);
    const res = this.db
      .prepare(
        `INSERT INTO change_log
         (generation, org_id, realm_id, entity_type, entity_id, op, asset_class, actor_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        generation,
        entry.orgId,
        entry.realmId,
        entry.entityType,
        entry.entityId,
        entry.op,
        assetClass,
        entry.actorId,
        entry.createdAt,
      );
    const seq = Number(res.lastInsertRowid);
    if (
      entry.entityType === "org" ||
      entry.entityType === "realm" ||
      entry.entityType === "mount"
    ) {
      const topoKey = this.buildTopologyMetaKey({
        generation,
        orgId: entry.orgId,
        realmId: entry.realmId,
        entityType: entry.entityType,
        entityId: entry.entityId,
        op: entry.op,
      });
      if (topoKey !== null) {
        this.upsertTopologyMetaSeq(topoKey, seq);
      }
    }
    if (this.getMeta(SqliteDb.TOPO_IDX_META_KEY) === String(generation)) {
      const prevCovered = this.parseCoveredSeqMeta();
      if (prevCovered !== null && prevCovered < seq) {
        if (seq > prevCovered + 1) {
          this.catchUpTopologyMetaIndex(generation, prevCovered, seq - 1);
        }
        this.setMeta(SqliteDb.TOPO_IDX_COVERED_SEQ_KEY, String(seq));
      }
    }
    this.recordCommittedEvent({
      orgId: entry.orgId,
      realmId: entry.realmId,
      seq,
    });
    return {
      seq,
      generation,
      ...entry,
      assetClass,
    };
  }

  listChangeLog(params?: {
    orgId?: string;
    realmIds?: string[];
    sinceSeq?: number;
    sinceCreatedAt?: string;
    combineSinceWithOr?: boolean;
    order?: "asc" | "desc";
    limit?: number;
    includeSecret?: boolean;
  }): { generation: number; entries: ChangeLogEntry[] } {
    const generation = this.getChangeLogGeneration();
    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    if (params?.orgId) {
      where.push(`cl.org_id = ?`);
      sqlParams.push(params.orgId);
    }
    if (params?.realmIds) {
      if (params.realmIds.length === 0) {
        return { generation, entries: [] };
      }
      where.push(`cl.realm_id IN (${placeholders(params.realmIds.length)})`);
      sqlParams.push(...params.realmIds);
    }
    if (
      params?.combineSinceWithOr &&
      params?.sinceSeq !== undefined &&
      params?.sinceCreatedAt !== undefined
    ) {
      where.push(`(cl.seq > ? OR cl.created_at >= ?)`);
      sqlParams.push(params.sinceSeq, params.sinceCreatedAt);
    } else {
      if (params?.sinceSeq !== undefined) {
        where.push(`cl.seq > ?`);
        sqlParams.push(params.sinceSeq);
      }
      if (params?.sinceCreatedAt !== undefined) {
        where.push(`cl.created_at >= ?`);
        sqlParams.push(params.sinceCreatedAt);
      }
    }
    if (!params?.includeSecret) {
      where.push(`NOT (
        cl.entity_type = 'record'
        AND EXISTS (
          SELECT 1 FROM records r
          WHERE r.id = cl.entity_id AND r.sensitivity = 'secret'
        )
      )`);
      where.push(`NOT (
        cl.entity_type = 'seabed'
        AND EXISTS (
          SELECT 1 FROM seabed_entries s
          WHERE s.id = cl.entity_id AND s.sensitivity = 'secret'
        )
      )`);
      where.push(`NOT (
        cl.entity_type IN ('entry_object', 'resource_tag')
        AND (
          EXISTS (
            SELECT 1 FROM records r
            WHERE r.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
              AND r.sensitivity = 'secret'
          )
          OR EXISTS (
            SELECT 1 FROM seabed_entries s
            WHERE s.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
              AND s.sensitivity = 'secret'
          )
        )
      )`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql = params?.order === "desc" ? "DESC" : "ASC";
    const limit = params?.limit ?? 200;
    const rows = this.db
      .prepare(
        `SELECT cl.* FROM change_log cl ${whereSql} ORDER BY cl.seq ${orderSql} LIMIT ?`,
      )
      .all(...sqlParams, limit) as Array<Record<string, unknown>>;

    return {
      generation,
      entries: rows.map((r) => ({
        seq: Number(r.seq),
        generation: Number(r.generation),
        orgId: String(r.org_id),
        realmId: String(r.realm_id),
        entityType: String(r.entity_type),
        entityId: String(r.entity_id),
        op: String(r.op),
        ...(r.asset_class
          ? { assetClass: String(r.asset_class) as ChangeAssetClass }
          : {}),
        actorId: String(r.actor_id),
        createdAt: String(r.created_at),
      })),
    };
  }

  /**
   * Single-cursor Pump query: reads thin, contentless frames directly from SQLite WAL
   * with strict (ledgerSet, seabedSet, driveSet) separation and the __org__ invariant
   * (realm_id = '__org__' is ONLY visible when entity_type = 'org', never leaking sibling realms).
   */
  listChangeLogForPump(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    driveRealmIds: string[];
    sinceSeq: number;
    limit: number;
    includeSecret?: boolean;
    filterRealmIds?: string[];
    aboutFilter?: ChangeLogAboutFilter;
    topologyVersion?: number;
  }): { generation: number; topologyVersion: number; frames: PumpChangeFrame[] } {
    const generation = this.getChangeLogGeneration();
    const topologyVersion =
      params.topologyVersion ??
      this.getVisibleTopologyVersion({
        orgId: params.orgId,
        ledgerRealmIds: params.ledgerRealmIds,
        seabedRealmIds: params.seabedRealmIds,
        driveRealmIds: params.driveRealmIds,
      });

    const filterSet = params.filterRealmIds
      ? new Set(params.filterRealmIds)
      : null;
    const ledgerIds = filterSet
      ? params.ledgerRealmIds.filter((id) => filterSet.has(id))
      : params.ledgerRealmIds;
    const seabedIds = filterSet
      ? params.seabedRealmIds.filter((id) => filterSet.has(id))
      : params.seabedRealmIds;
    const driveIds = filterSet
      ? params.driveRealmIds.filter((id) => filterSet.has(id))
      : params.driveRealmIds;

    const branches: string[] = [];
    const sqlParams: SQLInputValue[] = [params.orgId, generation, params.sinceSeq];

    // Org-level events are only ever visible when entity_type = 'org' (unless caller narrowed to specific realms or --about)
    if (!filterSet && !params.aboutFilter) {
      branches.push(`(cl.realm_id = '__org__' AND cl.entity_type = 'org')`);
      if (ledgerIds.length > 0) {
        branches.push(
          `(cl.entity_type = 'org' AND cl.realm_id IN (${placeholders(ledgerIds.length)}))`,
        );
        sqlParams.push(...ledgerIds);
      }
    }
    if (ledgerIds.length > 0) {
      branches.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'seabed' THEN 'seabed' WHEN cl.entity_type = 'drive' THEN 'drive' WHEN cl.entity_type = 'org' THEN 'org' ELSE 'ledger' END) IN ('rule', 'ledger') AND cl.realm_id IN (${placeholders(ledgerIds.length)}))`,
      );
      sqlParams.push(...ledgerIds);
    }
    if (seabedIds.length > 0) {
      branches.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'seabed' THEN 'seabed' ELSE 'ledger' END) = 'seabed' AND cl.realm_id IN (${placeholders(seabedIds.length)}))`,
      );
      sqlParams.push(...seabedIds);
    }
    if (driveIds.length > 0 && !params.aboutFilter) {
      branches.push(
        `(COALESCE(cl.asset_class, CASE WHEN cl.entity_type = 'drive' THEN 'drive' ELSE 'ledger' END) = 'drive' AND cl.realm_id IN (${placeholders(driveIds.length)}))`,
      );
      sqlParams.push(...driveIds);
    }

    if (branches.length === 0) {
      return { generation, topologyVersion, frames: [] };
    }

    const where: string[] = [
      `cl.org_id = ?`,
      `cl.generation = ?`,
      `cl.seq > ?`,
      `(${branches.join(" OR ")})`,
    ];

    if (params.aboutFilter) {
      const af = params.aboutFilter;
      const objIds = Array.from(new Set(af.objectIds.filter(Boolean)));
      const thingIds = Array.from(new Set((af.thingEntryIds ?? []).filter(Boolean))).slice(
        0,
        500,
      );
      const aboutClauses: string[] = [];

      if (objIds.length > 0) {
        const objPh = placeholders(objIds.length);
        // 1. Direct object lifecycle events (create, move, state, alias, delete, evidence_redacted)
        aboutClauses.push(`(cl.entity_type = 'object' AND cl.entity_id IN (${objPh}))`);
        sqlParams.push(...objIds);
        // 2. Link AND unlink events matched by ":<objectId>" suffix even after entry_objects row deletion
        aboutClauses.push(
          `(cl.entity_type = 'entry_object' AND instr(cl.entity_id, ':') > 0 AND substr(cl.entity_id, instr(cl.entity_id, ':') + 1) IN (${objPh}))`,
        );
        sqlParams.push(...objIds);
        // 3. Record, seabed, and resource_tag events for entries linked via entry_objects
        aboutClauses.push(
          `(cl.entity_type IN ('record', 'seabed', 'resource_tag') AND EXISTS (SELECT 1 FROM entry_objects eo WHERE +eo.org_id = cl.org_id AND eo.entry_id = cl.entity_id AND +eo.object_id IN (${objPh})))`,
        );
        sqlParams.push(...objIds);
        // 4. card_object distillations settled for the target object (or its visible descendants)
        aboutClauses.push(
          `(cl.entity_type = 'distillation' AND EXISTS (SELECT 1 FROM distillations d WHERE d.id = cl.entity_id AND d.layer = 'card_object' AND d.period_key IN (${objPh})))`,
        );
        sqlParams.push(...objIds);
      }

      if (af.resourceTag) {
        if (af.scopedRealmId) {
          aboutClauses.push(
            `(cl.entity_type IN ('record', 'seabed', 'resource_tag') AND cl.realm_id = ? AND EXISTS (SELECT 1 FROM resource_tags rt WHERE rt.org_id = cl.org_id AND rt.entry_id = cl.entity_id AND rt.tag = ?))`,
          );
          sqlParams.push(af.scopedRealmId, af.resourceTag);
        } else {
          aboutClauses.push(
            `(cl.entity_type IN ('record', 'seabed', 'resource_tag') AND EXISTS (SELECT 1 FROM resource_tags rt WHERE rt.org_id = cl.org_id AND rt.entry_id = cl.entity_id AND rt.tag = ?))`,
          );
          sqlParams.push(af.resourceTag);
        }
      }

      if (thingIds.length > 0) {
        aboutClauses.push(
          `(cl.entity_type = 'record' AND cl.entity_id IN (${placeholders(thingIds.length)}))`,
        );
        sqlParams.push(...thingIds);
      }

      if (aboutClauses.length === 0) {
        return { generation, topologyVersion, frames: [] };
      }
      where.push(`(${aboutClauses.join(" OR ")})`);
    } else {
      const visibleMountTargetIds = Array.from(
        new Set([
          ...params.ledgerRealmIds,
          ...params.seabedRealmIds,
          ...params.driveRealmIds,
        ]),
      );
      this.appendVisibleMountGuard(where, sqlParams, "cl", visibleMountTargetIds);
    }

    if (!params.includeSecret) {
      where.push(`NOT (
        cl.entity_type = 'record'
        AND EXISTS (
          SELECT 1 FROM records r
          WHERE r.id = cl.entity_id AND r.sensitivity = 'secret'
        )
      )`);
      where.push(`NOT (
        cl.entity_type = 'seabed'
        AND EXISTS (
          SELECT 1 FROM seabed_entries s
          WHERE s.id = cl.entity_id AND s.sensitivity = 'secret'
        )
      )`);
      where.push(`NOT (
        cl.entity_type IN ('entry_object', 'resource_tag')
        AND (
          EXISTS (
            SELECT 1 FROM records r
            WHERE r.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
              AND r.sensitivity = 'secret'
          )
          OR EXISTS (
            SELECT 1 FROM seabed_entries s
            WHERE s.id = CASE WHEN instr(cl.entity_id, ':') > 0 THEN substr(cl.entity_id, 1, instr(cl.entity_id, ':') - 1) ELSE cl.entity_id END
              AND s.sensitivity = 'secret'
          )
        )
      )`);
    }

    const limit = Math.max(1, Math.min(params.limit, 500));
    const rows = this.db
      .prepare(
        `SELECT cl.seq, cl.generation, cl.realm_id, cl.entity_type, cl.entity_id, cl.op, cl.asset_class, cl.actor_id, cl.created_at
         FROM change_log cl
         WHERE ${where.join(" AND ")}
         ORDER BY cl.seq ASC
         LIMIT ?`,
      )
      .all(...sqlParams, limit) as Array<Record<string, unknown>>;

    return {
      generation,
      topologyVersion,
      frames: rows.map((r) => {
        const entityType = String(r.entity_type);
        const fallbackClass: ChangeAssetClass =
          entityType === "org"
            ? "org"
            : entityType === "seabed"
              ? "seabed"
              : entityType === "drive"
                ? "drive"
                : "ledger";
        return {
          seq: Number(r.seq),
          generation: Number(r.generation),
          realmId: String(r.realm_id),
          entityType,
          entityId: String(r.entity_id),
          op: String(r.op),
          assetClass: (r.asset_class
            ? String(r.asset_class)
            : fallbackClass) as ChangeAssetClass,
          actorId: String(r.actor_id),
          createdAt: String(r.created_at),
        };
      }),
    };
  }

  resetChangeLog(): { generation: number; clearedCount: number } {
    return this.transaction(() => {
      const countRow = this.db
        .prepare(`SELECT COUNT(*) AS c FROM change_log`)
        .get() as { c: number };
      this.db.exec(`DELETE FROM change_log;`);
      this.db
        .prepare(`DELETE FROM meta WHERE key >= ? AND key < ?`)
        .run(SqliteDb.TOPO_EV_PREFIX, SqliteDb.TOPO_EV_END);
      const nextGen = this.getChangeLogGeneration() + 1;
      this.setMeta("change_log_generation", String(nextGen));
      this.setMeta(SqliteDb.TOPO_IDX_META_KEY, String(nextGen));
      this.setMeta(SqliteDb.TOPO_IDX_COVERED_SEQ_KEY, "0");
      return {
        generation: nextGen,
        clearedCount: Number(countRow.c),
      };
    });
  }

  // ---- Auth Tokens (Migration v9 + v12 expires_at + v14 write_scope + v16 no_pulse + v17 strict_about/require_about) ----

  insertToken(token: AuthTokenRecord): void {
    const writeScope = token.writeScope === "subtree" ? "subtree" : "self";
    const noPulse = token.noPulse ? 1 : 0;
    const strictAbout = token.strictAbout ? 1 : 0;
    const requireAbout = token.requireAbout ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO tokens
         (id, org_id, token_hash, actor_id, actor_kind, actor_family, bound_realm_id, write_scope, no_pulse, strict_about, require_about, label, created_by, created_at, expires_at, revoked_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        token.id,
        token.orgId,
        token.tokenHash,
        token.actorId,
        token.actorKind,
        token.actorFamily,
        token.boundRealmId,
        writeScope,
        noPulse,
        strictAbout,
        requireAbout,
        token.label,
        token.createdBy,
        token.createdAt,
        token.expiresAt,
        token.revokedAt,
        token.lastUsedAt,
      );
  }

  private mapToken(row: Record<string, unknown>): AuthTokenRecord {
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      tokenHash: String(row.token_hash),
      actorId: String(row.actor_id),
      actorKind: String(row.actor_kind) as "human" | "agent",
      actorFamily: row.actor_family ? String(row.actor_family) : null,
      boundRealmId: row.bound_realm_id ? String(row.bound_realm_id) : null,
      writeScope: row.write_scope === "subtree" ? "subtree" : "self",
      noPulse: Boolean(Number(row.no_pulse ?? 0)),
      strictAbout: Boolean(Number(row.strict_about ?? 0)),
      requireAbout: Boolean(Number(row.require_about ?? 0)),
      label: row.label ? String(row.label) : null,
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    };
  }

  updateTokenFlags(params: {
    orgId: string;
    id: string;
    strictAbout?: boolean;
    requireAbout?: boolean;
    noPulse?: boolean;
  }): AuthTokenRecord | null {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    if (params.strictAbout !== undefined) {
      sets.push(`strict_about = ?`);
      values.push(params.strictAbout ? 1 : 0);
    }
    if (params.requireAbout !== undefined) {
      sets.push(`require_about = ?`);
      values.push(params.requireAbout ? 1 : 0);
    }
    if (params.noPulse !== undefined) {
      sets.push(`no_pulse = ?`);
      values.push(params.noPulse ? 1 : 0);
    }
    if (sets.length === 0) {
      return null;
    }
    const res = this.db
      .prepare(
        `UPDATE tokens
         SET ${sets.join(", ")}
         WHERE org_id = ? AND id = ? AND revoked_at IS NULL`,
      )
      .run(...values, params.orgId, params.id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.getToken(params.id);
  }

  getToken(id: string): AuthTokenRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM tokens WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapToken(row) : null;
  }

  getTokenByHash(tokenHash: string): AuthTokenRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM tokens WHERE token_hash = ?`)
      .get(tokenHash) as Record<string, unknown> | undefined;
    return row ? this.mapToken(row) : null;
  }

  listTokens(orgId: string, includeRevoked = false): AuthTokenRecord[] {
    const sql = includeRevoked
      ? `SELECT * FROM tokens WHERE org_id = ? ORDER BY created_at DESC`
      : `SELECT * FROM tokens WHERE org_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`;
    const rows = this.db.prepare(sql).all(orgId) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapToken(r));
  }

  revokeToken(orgId: string, id: string, revokedAt: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE tokens SET revoked_at = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL`,
      )
      .run(revokedAt, orgId, id);
    return Number(res.changes) > 0;
  }

  revokeTokensForActor(
    orgId: string,
    actorId: string,
    revokedAt: string,
  ): number {
    const res = this.db
      .prepare(
        `UPDATE tokens SET revoked_at = ? WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) AND revoked_at IS NULL`,
      )
      .run(revokedAt, orgId, actorId);
    return Number(res.changes ?? 0);
  }

  touchTokenLastUsed(id: string, usedAt: string): void {
    this.db
      .prepare(`UPDATE tokens SET last_used_at = ? WHERE id = ?`)
      .run(usedAt, id);
  }

  // ---- OIDC Identities, Invitations & Actor Disable (Migration v12) ----

  private mapIdentity(row: Record<string, unknown>): OidcIdentityRecord {
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      issuer: String(row.issuer),
      subject: String(row.subject),
      actorId: String(row.actor_id),
      actorKind: String(row.actor_kind) as "human" | "agent",
      boundRealmId: row.bound_realm_id ? String(row.bound_realm_id) : null,
      email: row.email ? String(row.email) : null,
      displayName: row.display_name ? String(row.display_name) : null,
      disabledAt: row.disabled_at ? String(row.disabled_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  insertIdentity(identity: OidcIdentityRecord): void {
    this.db
      .prepare(
        `INSERT INTO identities
         (id, org_id, issuer, subject, actor_id, actor_kind, bound_realm_id, email, display_name, disabled_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        identity.id,
        identity.orgId,
        identity.issuer,
        identity.subject,
        identity.actorId,
        identity.actorKind,
        identity.boundRealmId,
        identity.email,
        identity.displayName,
        identity.disabledAt,
        identity.createdAt,
        identity.updatedAt,
      );
  }

  updateIdentityProfile(params: {
    id: string;
    email: string | null;
    displayName: string | null;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `UPDATE identities SET email = ?, display_name = ?, updated_at = ? WHERE id = ?`,
      )
      .run(params.email, params.displayName, params.updatedAt, params.id);
  }

  getIdentityBySubject(
    orgId: string,
    issuer: string,
    subject: string,
  ): OidcIdentityRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM identities WHERE org_id = ? AND issuer = ? AND subject = ?`,
      )
      .get(orgId, issuer, subject) as Record<string, unknown> | undefined;
    return row ? this.mapIdentity(row) : null;
  }

  listIdentities(orgId: string): OidcIdentityRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM identities WHERE org_id = ? ORDER BY created_at DESC`)
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapIdentity(r));
  }

  listIdentitiesByActor(orgId: string, actorId: string): OidcIdentityRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM identities WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) ORDER BY created_at DESC`,
      )
      .all(orgId, actorId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapIdentity(r));
  }

  private mapInvite(row: Record<string, unknown>): InviteRecord {
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      codeHash: String(row.code_hash),
      actorId: String(row.actor_id),
      actorKind: String(row.actor_kind) as "human" | "agent",
      actorRole: row.actor_role === "admin" ? "admin" : "member",
      boundRealmId: row.bound_realm_id ? String(row.bound_realm_id) : null,
      createdBy: String(row.created_by),
      expiresAt: String(row.expires_at),
      usedAt: row.used_at ? String(row.used_at) : null,
      usedByIssuer: row.used_by_issuer ? String(row.used_by_issuer) : null,
      usedBySubject: row.used_by_subject ? String(row.used_by_subject) : null,
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      createdAt: String(row.created_at),
    };
  }

  insertInvite(invite: InviteRecord): void {
    const actorRole: ActorRole = invite.actorRole === "admin" ? "admin" : "member";
    this.db
      .prepare(
        `INSERT INTO invites
         (id, org_id, code_hash, actor_id, actor_kind, actor_role, bound_realm_id, created_by, expires_at, used_at, used_by_issuer, used_by_subject, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        invite.id,
        invite.orgId,
        invite.codeHash,
        invite.actorId,
        invite.actorKind,
        actorRole,
        invite.boundRealmId,
        invite.createdBy,
        invite.expiresAt,
        invite.usedAt,
        invite.usedByIssuer,
        invite.usedBySubject,
        invite.revokedAt,
        invite.createdAt,
      );
  }

  getInvite(orgId: string, id: string): InviteRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM invites WHERE org_id = ? AND id = ?`)
      .get(orgId, id) as Record<string, unknown> | undefined;
    return row ? this.mapInvite(row) : null;
  }

  getInviteByHash(orgId: string, codeHash: string): InviteRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM invites WHERE org_id = ? AND code_hash = ?`)
      .get(orgId, codeHash) as Record<string, unknown> | undefined;
    return row ? this.mapInvite(row) : null;
  }

  listInvites(orgId: string): InviteRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM invites WHERE org_id = ? ORDER BY created_at DESC`)
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInvite(r));
  }

  consumeInviteAndBindIdentity(params: {
    orgId: string;
    codeHash: string;
    nowIso: string;
    identityId: string;
    issuer: string;
    subject: string;
    email: string | null;
    displayName: string | null;
  }): OidcIdentityRecord | null {
    return this.transaction(() => {
      const invite = this.getInviteByHash(params.orgId, params.codeHash);
      if (!invite) return null;
      if (invite.usedAt !== null || invite.revokedAt !== null) return null;
      if (Date.parse(invite.expiresAt) <= Date.parse(params.nowIso)) return null;
      if (this.isActorDisabled(params.orgId, invite.actorId)) return null;

      // Atomically mark invite used first (strict single-use + unexpired check inside SQL)
      const upd = this.db
        .prepare(
          `UPDATE invites
           SET used_at = ?, used_by_issuer = ?, used_by_subject = ?
           WHERE id = ? AND org_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
        )
        .run(
          params.nowIso,
          params.issuer,
          params.subject,
          invite.id,
          params.orgId,
          params.nowIso,
        );
      if (Number(upd.changes ?? 0) !== 1) return null;

      const identity: OidcIdentityRecord = {
        id: params.identityId,
        orgId: params.orgId,
        issuer: params.issuer,
        subject: params.subject,
        actorId: invite.actorId,
        actorKind: invite.actorKind,
        boundRealmId: invite.boundRealmId,
        email: params.email,
        displayName: params.displayName,
        disabledAt: null,
        createdAt: params.nowIso,
        updatedAt: params.nowIso,
      };
      this.insertIdentity(identity);
      const rootRealmId = this.getRealmByPath(params.orgId, "/")?.id ?? null;
      const isRootBound =
        invite.boundRealmId === null ||
        (rootRealmId !== null && invite.boundRealmId === rootRealmId);
      const inviteRole: ActorRole =
        invite.actorRole === "admin" &&
        invite.actorKind === "human" &&
        isRootBound
          ? "admin"
          : "member";
      const sanitizedDn =
        typeof params.displayName === "string"
          ? sanitizeDisplayName(params.displayName)
          : null;
      this.upsertActor({
        orgId: params.orgId,
        actorId: invite.actorId,
        role: inviteRole,
        displayName: sanitizedDn,
        createdBy: invite.createdBy,
        nowIso: params.nowIso,
        overwriteRole: inviteRole === "admin",
      });
      return identity;
    });
  }

  revokeInvite(orgId: string, id: string, revokedAt: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE invites SET revoked_at = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL AND used_at IS NULL`,
      )
      .run(revokedAt, orgId, id);
    return Number(res.changes ?? 0) > 0;
  }

  disableActor(params: {
    orgId: string;
    actorId: string;
    reason: string | null;
    disabledBy: string;
    disabledAt: string;
  }): {
    revokedTokens: number;
    revokedAgentTokens: number;
    revokedInvites: number;
    disabledIdentities: number;
  } {
    const normalizedActorId = params.actorId.trim().toLowerCase();
    return this.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM disabled_actors WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
        )
        .run(params.orgId, normalizedActorId);
      this.db
        .prepare(
          `INSERT INTO disabled_actors (org_id, actor_id, reason, disabled_by, disabled_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          params.orgId,
          normalizedActorId,
          params.reason,
          params.disabledBy,
          params.disabledAt,
        );
      const idRes = this.db
        .prepare(
          `UPDATE identities SET disabled_at = ?, updated_at = ?
           WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) AND disabled_at IS NULL`,
        )
        .run(
          params.disabledAt,
          params.disabledAt,
          params.orgId,
          normalizedActorId,
        );
      const revokedTokens = this.revokeTokensForActor(
        params.orgId,
        normalizedActorId,
        params.disabledAt,
      );
      // Cascade: revoke any delegated agent tokens created by this actor
      const agentTokRes = this.db
        .prepare(
          `UPDATE tokens SET revoked_at = ?
           WHERE org_id = ?
             AND actor_kind = 'agent'
             AND revoked_at IS NULL
             AND (LOWER(created_by) = LOWER(?) OR LOWER(created_by) = LOWER(?))`,
        )
        .run(
          params.disabledAt,
          params.orgId,
          normalizedActorId,
          `oidc-device:${normalizedActorId}`,
        );
      // Cascade: revoke all unused invites created by this actor
      const invRes = this.db
        .prepare(
          `UPDATE invites SET revoked_at = ?
           WHERE org_id = ?
             AND LOWER(created_by) = LOWER(?)
             AND used_at IS NULL
             AND revoked_at IS NULL`,
        )
        .run(params.disabledAt, params.orgId, normalizedActorId);
      return {
        revokedTokens,
        revokedAgentTokens: Number(agentTokRes.changes ?? 0),
        revokedInvites: Number(invRes.changes ?? 0),
        disabledIdentities: Number(idRes.changes ?? 0),
      };
    });
  }

  enableActor(orgId: string, actorId: string): boolean {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const del = this.db
        .prepare(
          `DELETE FROM disabled_actors WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
        )
        .run(orgId, actorId);
      const upd = this.db
        .prepare(
          `UPDATE identities SET disabled_at = NULL, updated_at = ? WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) AND disabled_at IS NOT NULL`,
        )
        .run(now, orgId, actorId);
      return Number(del.changes ?? 0) > 0 || Number(upd.changes ?? 0) > 0;
    });
  }

  isActorDisabled(orgId: string, actorId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM disabled_actors WHERE org_id = ? AND unicode_lower(actor_id) = unicode_lower(?)`,
      )
      .get(orgId, actorId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  isActorIdClaimedInOrg(orgId: string, actorId: string): boolean {
    const hit = this.db
      .prepare(
        `SELECT 1 AS hit FROM actors WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)
         UNION ALL
         SELECT 1 AS hit FROM identities WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)
         UNION ALL
         SELECT 1 AS hit FROM tokens WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)
         UNION ALL
         SELECT 1 AS hit FROM disabled_actors WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)
         UNION ALL
         SELECT 1 AS hit FROM invites WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) AND revoked_at IS NULL
         UNION ALL
         SELECT 1 AS hit FROM records r JOIN realms rm ON rm.id = r.realm_id WHERE rm.org_id = ? AND LOWER(r.author_id) = LOWER(?)
         UNION ALL
         SELECT 1 AS hit FROM seabed_entries s JOIN realms rm ON rm.id = s.realm_id WHERE rm.org_id = ? AND LOWER(s.author_id) = LOWER(?)
         LIMIT 1`,
      )
      .get(
        orgId,
        actorId,
        orgId,
        actorId,
        orgId,
        actorId,
        orgId,
        actorId,
        orgId,
        actorId,
        orgId,
        actorId,
        orgId,
        actorId,
      ) as { hit?: number } | undefined;
    return Boolean(hit?.hit);
  }

  listDisabledActors(orgId: string): DisabledActorRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM disabled_actors WHERE org_id = ? ORDER BY disabled_at DESC`,
      )
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      orgId: String(r.org_id),
      actorId: String(r.actor_id),
      reason: r.reason ? String(r.reason) : null,
      disabledBy: String(r.disabled_by),
      disabledAt: String(r.disabled_at),
    }));
  }

  // ---- Actors & Org Roles (Migration v13) ----

  private mapActor(row: Record<string, unknown>): ActorRecord {
    return {
      orgId: String(row.org_id),
      actorId: String(row.actor_id),
      role: row.role === "admin" ? "admin" : "member",
      displayName: row.display_name ? String(row.display_name) : null,
      createdBy: row.created_by ? String(row.created_by) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getActor(orgId: string, actorId: string): ActorRecord | null {
    const normalized = actorId.trim();
    if (!normalized) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM actors WHERE org_id = ? AND unicode_lower(actor_id) = unicode_lower(?) LIMIT 1`,
      )
      .get(orgId, normalized) as Record<string, unknown> | undefined;
    return row ? this.mapActor(row) : null;
  }

  upsertActor(params: {
    orgId: string;
    actorId: string;
    role: ActorRole;
    displayName?: string | null;
    createdBy?: string | null;
    nowIso?: string;
    overwriteRole?: boolean;
  }): ActorRecord {
    const normalized = params.actorId.trim().toLowerCase();
    if (!normalized) {
      throw new MindError("INVALID_INPUT", "actorId must not be empty");
    }
    const role: ActorRole = params.role === "admin" ? "admin" : "member";
    const now = params.nowIso ?? new Date().toISOString();
    return this.transaction(() => {
      const existing = this.getActor(params.orgId, normalized);
      if (existing) {
        const nextRole = params.overwriteRole ? role : existing.role;
        const nextDisplayName =
          existing.displayName === null &&
          params.displayName !== undefined &&
          params.displayName !== null
            ? params.displayName
            : existing.displayName;
        if (
          nextRole !== existing.role ||
          nextDisplayName !== existing.displayName
        ) {
          this.db
            .prepare(
              `UPDATE actors SET role = ?, display_name = ?, updated_at = ?
               WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
            )
            .run(nextRole, nextDisplayName, now, params.orgId, existing.actorId);
          return {
            ...existing,
            role: nextRole,
            displayName: nextDisplayName,
            updatedAt: now,
          };
        }
        return existing;
      }
      const displayName =
        params.displayName !== undefined ? params.displayName : null;
      const createdBy = params.createdBy ?? null;
      this.db
        .prepare(
          `INSERT INTO actors (org_id, actor_id, role, display_name, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.orgId,
          normalized,
          role,
          displayName,
          createdBy,
          now,
          now,
        );
      return {
        orgId: params.orgId,
        actorId: normalized,
        role,
        displayName,
        createdBy,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  private hasActiveRootHumanCredential(
    orgId: string,
    actorId: string,
    nowMs: number,
  ): boolean {
    const rootRealmId = this.getRealmByPath(orgId, "/")?.id ?? null;
    const idRows = this.db
      .prepare(
        `SELECT actor_kind, bound_realm_id, disabled_at FROM identities
         WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
      )
      .all(orgId, actorId) as Array<{
      actor_kind: string;
      bound_realm_id: string | null;
      disabled_at: string | null;
    }>;
    if (idRows.length > 0 && idRows.every((r) => r.disabled_at !== null)) {
      return false;
    }
    const hasActiveRootHumanIdentity = idRows.some(
      (r) =>
        r.actor_kind === "human" &&
        r.disabled_at === null &&
        (r.bound_realm_id === null ||
          (rootRealmId !== null && r.bound_realm_id === rootRealmId)),
    );
    if (hasActiveRootHumanIdentity) {
      return true;
    }
    const tokRows = this.db
      .prepare(
        `SELECT actor_kind, bound_realm_id, expires_at FROM tokens
         WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) AND revoked_at IS NULL`,
      )
      .all(orgId, actorId) as Array<{
      actor_kind: string;
      bound_realm_id: string | null;
      expires_at: string | null;
    }>;
    return tokRows.some((t) => {
      if (t.actor_kind !== "human") return false;
      if (
        t.bound_realm_id !== null &&
        (rootRealmId === null || t.bound_realm_id !== rootRealmId)
      ) {
        return false;
      }
      if (t.expires_at === null) return true;
      const parsed = Date.parse(t.expires_at);
      return Number.isFinite(parsed) && parsed > nowMs;
    });
  }

  private hasHumanCredentialHistory(orgId: string): boolean {
    return (
      Boolean(
        this.db
          .prepare(
            `SELECT 1 AS hit FROM tokens WHERE org_id = ? AND actor_kind = 'human' LIMIT 1`,
          )
          .get(orgId),
      ) ||
      Boolean(
        this.db
          .prepare(
            `SELECT 1 AS hit FROM identities WHERE org_id = ? AND actor_kind = 'human' LIMIT 1`,
          )
          .get(orgId),
      )
    );
  }

  private hasNonRootOrAgentCredential(orgId: string, actorId: string): boolean {
    const rootRealmId = this.getRealmByPath(orgId, "/")?.id ?? null;
    const tokRows = this.db
      .prepare(
        `SELECT actor_kind, bound_realm_id FROM tokens
         WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
      )
      .all(orgId, actorId) as Array<{
      actor_kind: string;
      bound_realm_id: string | null;
    }>;
    const idRows = this.db
      .prepare(
        `SELECT actor_kind, bound_realm_id FROM identities
         WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
      )
      .all(orgId, actorId) as Array<{
      actor_kind: string;
      bound_realm_id: string | null;
    }>;
    return [...tokRows, ...idRows].some(
      (r) =>
        r.actor_kind !== "human" ||
        (r.bound_realm_id !== null &&
          (rootRealmId === null || r.bound_realm_id !== rootRealmId)),
    );
  }

  private isActorEligibleAdmin(
    orgId: string,
    actorId: string,
    nowMs: number,
    credentialBacked: boolean,
  ): boolean {
    if (this.isActorDisabled(orgId, actorId)) {
      return false;
    }
    if (credentialBacked) {
      return this.hasActiveRootHumanCredential(orgId, actorId, nowMs);
    }
    // Pure local-only org (no human tokens/identities issued yet): actor must exist in actors table
    // and must not be an agent-only or sub-realm-bound credential actor.
    const existing = this.getActor(orgId, actorId);
    if (!existing) return false;
    return !this.hasNonRootOrAgentCredential(orgId, actorId);
  }

  setActorRole(
    orgId: string,
    actorId: string,
    role: ActorRole,
    updatedAt?: string,
  ): ActorRecord {
    const normalized = actorId.trim().toLowerCase();
    if (!normalized) {
      throw new MindError("INVALID_INPUT", "actorId must not be empty");
    }
    if (role !== "admin" && role !== "member") {
      throw new MindError(
        "INVALID_INPUT",
        `Actor role must be "admin" or "member", got "${String(role)}"`,
      );
    }
    // Always evaluate token expiry against real wall-clock Date.now(), never caller-supplied updatedAt
    const checkNowMs = Date.now();
    const now = updatedAt ?? new Date(checkNowMs).toISOString();
    return this.transaction(() => {
      if (role === "admin") {
        const credentialBacked = this.hasHumanCredentialHistory(orgId);
        if (
          !this.isActorEligibleAdmin(
            orgId,
            normalized,
            checkNowMs,
            credentialBacked,
          )
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `Cannot grant admin role to "${normalized}": target actor must already exist in this organization as an active root-realm human.`,
          );
        }
      }
      const existing = this.getActor(orgId, normalized);
      if (existing) {
        this.db
          .prepare(
            `UPDATE actors SET role = ?, updated_at = ?
             WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
          )
          .run(role, now, orgId, existing.actorId);
        return {
          ...existing,
          role,
          updatedAt: now,
        };
      }
      const idRow = this.db
        .prepare(
          `SELECT display_name FROM identities
           WHERE org_id = ? AND LOWER(actor_id) = LOWER(?) AND display_name IS NOT NULL
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(orgId, normalized) as { display_name?: string | null } | undefined;
      const inheritedDn =
        typeof idRow?.display_name === "string"
          ? sanitizeDisplayName(idRow.display_name)
          : null;
      this.db
        .prepare(
          `INSERT INTO actors (org_id, actor_id, role, display_name, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(orgId, normalized, role, inheritedDn, now, now);
      return {
        orgId,
        actorId: normalized,
        role,
        displayName: inheritedDn,
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  setActorDisplayName(
    orgId: string,
    actorId: string,
    displayName: string | null,
    updatedAt?: string,
  ): ActorRecord {
    const normalized = actorId.trim().toLowerCase();
    if (!normalized) {
      throw new MindError("INVALID_INPUT", "actorId must not be empty");
    }
    const now = updatedAt ?? new Date().toISOString();
    return this.transaction(() => {
      const existing = this.getActor(orgId, normalized);
      if (existing) {
        this.db
          .prepare(
            `UPDATE actors SET display_name = ?, updated_at = ?
             WHERE org_id = ? AND LOWER(actor_id) = LOWER(?)`,
          )
          .run(displayName, now, orgId, existing.actorId);
        return {
          ...existing,
          displayName,
          updatedAt: now,
        };
      }
      this.db
        .prepare(
          `INSERT INTO actors (org_id, actor_id, role, display_name, created_by, created_at, updated_at)
           VALUES (?, ?, 'member', ?, NULL, ?, ?)`,
        )
        .run(orgId, normalized, displayName, now, now);
      return {
        orgId,
        actorId: normalized,
        role: "member",
        displayName,
        createdBy: null,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  listActors(orgId: string): ActorRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM actors WHERE org_id = ? ORDER BY role ASC, actor_id ASC`,
      )
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapActor(r));
  }

  countActiveAdmins(orgId: string): number {
    const candidates = this.db
      .prepare(
        `SELECT a.actor_id
         FROM actors a
         WHERE a.org_id = ?
           AND a.role = 'admin'
           AND NOT EXISTS (
             SELECT 1 FROM disabled_actors d
             WHERE d.org_id = a.org_id AND LOWER(d.actor_id) = LOWER(a.actor_id)
           )`,
      )
      .all(orgId) as Array<{ actor_id: string }>;
    if (candidates.length === 0) return 0;

    // Shared eligibility invariant with setActorRole(): never diverge between grant and count
    const credentialBacked = this.hasHumanCredentialHistory(orgId);
    const nowMs = Date.now();
    let count = 0;
    for (const c of candidates) {
      if (this.isActorEligibleAdmin(orgId, c.actor_id, nowMs, credentialBacked)) {
        count += 1;
      }
    }
    return count;
  }

  // ---- Outbox Consumer Cursors & Deliveries (Migration v9) ----

  upsertConsumerCursor(cursor: ConsumerCursor): void {
    this.db
      .prepare(
        `INSERT INTO consumer_cursors (consumer, generation, seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(consumer) DO UPDATE SET
           generation = excluded.generation,
           seq = excluded.seq,
           updated_at = excluded.updated_at`,
      )
      .run(cursor.consumer, cursor.generation, cursor.seq, cursor.updatedAt);
  }

  getConsumerCursor(consumer: string): ConsumerCursor | null {
    const row = this.db
      .prepare(`SELECT * FROM consumer_cursors WHERE consumer = ?`)
      .get(consumer) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      consumer: String(row.consumer),
      generation: Number(row.generation),
      seq: Number(row.seq),
      updatedAt: String(row.updated_at),
    };
  }

  enqueueDelivery(delivery: {
    consumer: string;
    seq: number;
    dueAt: string;
    createdAt: string;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO deliveries
         (consumer, seq, state, attempts, due_at, last_error, created_at, updated_at)
         VALUES (?, ?, 'pending', 0, ?, NULL, ?, ?)`,
      )
      .run(
        delivery.consumer,
        delivery.seq,
        delivery.dueAt,
        delivery.createdAt,
        delivery.createdAt,
      );
    return Number(res.changes) > 0;
  }

  listDueDeliveries(params: {
    consumer?: string;
    nowIso: string;
    limit: number;
  }): DeliveryRecord[] {
    const where = [`state IN ('pending', 'failed')`, `due_at <= ?`];
    const sqlParams: SQLInputValue[] = [params.nowIso];
    if (params.consumer) {
      where.push(`consumer = ?`);
      sqlParams.push(params.consumer);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM deliveries WHERE ${where.join(" AND ")} ORDER BY due_at ASC, seq ASC LIMIT ?`,
      )
      .all(...sqlParams, Math.max(1, Math.min(params.limit, 200))) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      consumer: String(r.consumer),
      seq: Number(r.seq),
      state: String(r.state) as DeliveryState,
      attempts: Number(r.attempts),
      dueAt: String(r.due_at),
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  updateDeliveryState(params: {
    consumer: string;
    seq: number;
    state: DeliveryState;
    attempts: number;
    dueAt: string;
    lastError: string | null;
    updatedAt: string;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE deliveries
         SET state = ?, attempts = ?, due_at = ?, last_error = ?, updated_at = ?
         WHERE consumer = ? AND seq = ?`,
      )
      .run(
        params.state,
        params.attempts,
        params.dueAt,
        params.lastError,
        params.updatedAt,
        params.consumer,
        params.seq,
      );
    return Number(res.changes) > 0;
  }

  // ---- External Work Bindings (Migration v10) ----

  upsertWorkBinding(binding: WorkBindingRecord): void {
    validateWorkBindingConfig(binding.config);
    this.db
      .prepare(
        `INSERT INTO work_bindings (org_id, realm_id, provider, config_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, realm_id) DO UPDATE SET
           provider = excluded.provider,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        binding.orgId,
        binding.realmId,
        binding.provider,
        JSON.stringify(binding.config),
        binding.createdBy,
        binding.createdAt,
        binding.updatedAt,
      );
  }

  private mapWorkBinding(row: Record<string, unknown>): WorkBindingRecord {
    let config: Record<string, unknown> = {};
    try {
      config = JSON.parse(String(row.config_json ?? "{}")) as Record<
        string,
        unknown
      >;
    } catch {
      config = {};
    }
    return {
      orgId: String(row.org_id),
      realmId: String(row.realm_id),
      provider: String(row.provider),
      config,
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getWorkBinding(orgId: string, realmId: string): WorkBindingRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM work_bindings WHERE org_id = ? AND realm_id = ?`,
      )
      .get(orgId, realmId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkBinding(row) : null;
  }

  listWorkBindings(orgId: string): WorkBindingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM work_bindings WHERE org_id = ? ORDER BY created_at ASC`,
      )
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkBinding(r));
  }

  deleteWorkBinding(orgId: string, realmId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM work_bindings WHERE org_id = ? AND realm_id = ?`)
      .run(orgId, realmId);
    return Number(res.changes) > 0;
  }

  // ---- Rebuildable FTS5 Index (fts_docs side-table + contentless_delete FTS5) ----

  upsertFtsItem(item: {
    itemId: string;
    orgId: string;
    sourceType: "record" | "seabed" | "distillation";
    realmId: string;
    status: string;
    kind: string;
    occurredAt: string | null;
    title: string;
    body: string;
  }): void {
    this.writeFtsItem(item, { preserveVectors: false });
  }

  private writeFtsItem(
    item: {
      itemId: string;
      orgId: string;
      sourceType: "record" | "seabed" | "distillation";
      realmId: string;
      status: string;
      kind: string;
      occurredAt: string | null;
      title: string;
      body: string;
    },
    options?: { preserveVectors?: boolean },
  ): void {
    const preserveVectors = options?.preserveVectors === true;
    this.transaction(() => {
      const existing = this.db
        .prepare(`SELECT docid, realm_id, source_type FROM fts_docs WHERE item_id = ?`)
        .get(item.itemId) as
        | { docid: number; realm_id: string; source_type: string }
        | undefined;
      if (existing) {
        this.db
          .prepare(`DELETE FROM fts_index WHERE rowid = ?`)
          .run(existing.docid);
        this.db
          .prepare(`DELETE FROM fts_docs WHERE docid = ?`)
          .run(existing.docid);
        if (String(existing.source_type) === "seabed") {
          this.bumpSeabedRev(String(existing.realm_id));
        } else if (String(existing.source_type) === "record") {
          this.bumpLedgerRev(String(existing.realm_id));
        }
        if (!preserveVectors) {
          // Overwriting an existing indexed entry's title/body invalidates all models' vectors
          const delVecRes = this.db
            .prepare(`DELETE FROM vec_embeddings WHERE item_id = ?`)
            .run(item.itemId);
          if (Number(delVecRes.changes) > 0) {
            if (String(existing.source_type) === "seabed") {
              this.bumpVectorSeabedRev(String(existing.realm_id));
            } else if (String(existing.source_type) === "record") {
              this.bumpVectorLedgerRev(String(existing.realm_id));
            }
            if (item.sourceType === "seabed") {
              this.bumpVectorSeabedRev(item.realmId);
            } else if (item.sourceType === "record") {
              this.bumpVectorLedgerRev(item.realmId);
            }
          }
        }
      }
      const info = this.db
        .prepare(
          `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          item.itemId,
          item.orgId,
          item.sourceType,
          item.realmId,
          item.status,
          item.kind,
          item.occurredAt,
        );
      const newDocid = Number(info.lastInsertRowid);
      this.db
        .prepare(
          `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
        )
        .run(
          newDocid,
          normalizeForFts(item.title),
          normalizeForFts(item.body),
        );
      if (item.sourceType === "seabed") {
        this.bumpSeabedRev(item.realmId);
      } else if (item.sourceType === "record") {
        this.bumpLedgerRev(item.realmId);
      }
      this.bumpRetrievalRev();
    });
  }

  updateFtsStatus(itemId: string, status: string): void {
    const existing = this.db
      .prepare(`SELECT realm_id, source_type FROM fts_docs WHERE item_id = ?`)
      .get(itemId) as { realm_id: string; source_type: string } | undefined;
    const res = this.db
      .prepare(`UPDATE fts_docs SET status = ? WHERE item_id = ?`)
      .run(status, itemId);
    if (Number(res.changes) > 0) {
      if (existing) {
        if (String(existing.source_type) === "seabed") {
          this.bumpSeabedRev(String(existing.realm_id));
        } else if (String(existing.source_type) === "record") {
          this.bumpLedgerRev(String(existing.realm_id));
        }
      }
      this.bumpRetrievalRev();
    }
  }

  deleteFtsItem(itemId: string): void {
    this.transaction(() => {
      const existing = this.db
        .prepare(`SELECT docid, realm_id, source_type FROM fts_docs WHERE item_id = ?`)
        .get(itemId) as
        | { docid: number; realm_id: string; source_type: string }
        | undefined;
      if (!existing) return;
      this.db
        .prepare(`DELETE FROM fts_index WHERE rowid = ?`)
        .run(existing.docid);
      this.db
        .prepare(`DELETE FROM fts_docs WHERE docid = ?`)
        .run(existing.docid);
      if (String(existing.source_type) === "seabed") {
        this.bumpSeabedRev(String(existing.realm_id));
      } else if (String(existing.source_type) === "record") {
        this.bumpLedgerRev(String(existing.realm_id));
      }
      this.bumpRetrievalRev();
    });
  }

  searchFts(params: {
    query?: string;
    ftsExpression?: string;
    realmIds: string[];
    sourceTypes?: Array<"record" | "seabed" | "distillation">;
    includeSuperseded: boolean;
    limit: number;
  }): FtsMatch[] {
    if (params.realmIds.length === 0) return [];
    const expr =
      params.ftsExpression ??
      (params.query ? buildFtsMatchExpression(params.query) : null);
    if (!expr) return [];

    const where: string[] = [
      `fts_index MATCH ?`,
      `d.realm_id IN (${placeholders(params.realmIds.length)})`,
    ];
    const sqlParams: SQLInputValue[] = [expr, ...params.realmIds];
    if (params.sourceTypes && params.sourceTypes.length > 0) {
      where.push(`d.source_type IN (${placeholders(params.sourceTypes.length)})`);
      sqlParams.push(...params.sourceTypes);
    }
    if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
    }

    const rows = this.db
      .prepare(
        `SELECT d.item_id, d.source_type, d.realm_id, d.status, 0 AS rank
         FROM fts_index
         CROSS JOIN fts_docs d ON d.docid = fts_index.rowid
         WHERE ${where.join(" AND ")}
         ORDER BY COALESCE(d.occurred_at, '') DESC, d.docid DESC, d.item_id ASC
         LIMIT ?`,
      )
      .all(...sqlParams, params.limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      itemId: String(r.item_id),
      sourceType: String(r.source_type) as FtsMatch["sourceType"],
      realmId: String(r.realm_id),
      status: String(r.status),
      rank: Number(r.rank),
    }));
  }

  countFts(params: {
    query?: string;
    ftsExpression?: string;
    realmIds: string[];
    sourceTypes?: Array<"record" | "seabed" | "distillation">;
    includeSuperseded: boolean;
  }): number {
    if (params.realmIds.length === 0) return 0;
    const expr =
      params.ftsExpression ??
      (params.query ? buildFtsMatchExpression(params.query) : null);
    if (!expr) return 0;

    const where: string[] = [
      `fts_index MATCH ?`,
      `d.realm_id IN (${placeholders(params.realmIds.length)})`,
    ];
    const sqlParams: SQLInputValue[] = [expr, ...params.realmIds];
    if (params.sourceTypes && params.sourceTypes.length > 0) {
      where.push(`d.source_type IN (${placeholders(params.sourceTypes.length)})`);
      sqlParams.push(...params.sourceTypes);
    }
    if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
    }

    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM fts_index
         CROSS JOIN fts_docs d ON d.docid = fts_index.rowid
         WHERE ${where.join(" AND ")}`,
      )
      .get(...sqlParams) as { c: number };
    return Number(row.c);
  }

  private ensureFtsProbeDb(): {
    db: DatabaseSync;
    insertStmt: ReturnType<DatabaseSync["prepare"]>;
    matchStmt: ReturnType<DatabaseSync["prepare"]>;
  } {
    if (!this.ftsProbeDb) {
      const probe = new DatabaseSync(":memory:");
      probe.exec(
        `CREATE VIRTUAL TABLE probe USING fts5(content, tokenize='unicode61');`,
      );
      this.ftsProbeDb = probe;
      this.ftsProbeInsertStmt = probe.prepare(
        `INSERT INTO probe(rowid, content) VALUES (?, ?)`,
      );
      this.ftsProbeMatchStmt = probe.prepare(
        `SELECT rowid FROM probe WHERE probe MATCH ?`,
      );
    }
    return {
      db: this.ftsProbeDb,
      insertStmt: this.ftsProbeInsertStmt!,
      matchStmt: this.ftsProbeMatchStmt!,
    };
  }

  matchFtsTextsBatch(
    ftsExpressions: readonly string[],
    normalizedTexts: readonly string[],
  ): Set<number>[] {
    if (ftsExpressions.length === 0) return [];
    if (normalizedTexts.length === 0) {
      return ftsExpressions.map(() => new Set<number>());
    }
    let hasNonEmptyExpr = false;
    for (let i = 0; i < ftsExpressions.length; i += 1) {
      if (ftsExpressions[i]!.trim().length > 0) {
        hasNonEmptyExpr = true;
        break;
      }
    }
    if (!hasNonEmptyExpr) {
      return ftsExpressions.map(() => new Set<number>());
    }
    const { db, insertStmt, matchStmt } = this.ensureFtsProbeDb();
    let inTx = false;
    try {
      db.exec("BEGIN");
      inTx = true;
      let insertedAny = false;
      for (let i = 0; i < normalizedTexts.length; i += 1) {
        const txt = normalizedTexts[i];
        if (!txt) continue;
        insertStmt.run(i + 1, txt);
        insertedAny = true;
      }
      if (!insertedAny) {
        return ftsExpressions.map(() => new Set<number>());
      }
      const cache = new Map<string, Set<number>>();
      const results: Set<number>[] = new Array(ftsExpressions.length);
      for (let i = 0; i < ftsExpressions.length; i += 1) {
        const expr = ftsExpressions[i]!.trim();
        if (!expr) {
          results[i] = new Set<number>();
          continue;
        }
        const cached = cache.get(expr);
        if (cached) {
          results[i] = new Set<number>(cached);
          continue;
        }
        const matched = new Set<number>();
        try {
          const rows = matchStmt.all(expr) as Array<{ rowid: number }>;
          for (const row of rows) {
            const idx = Number(row.rowid) - 1;
            if (idx >= 0 && idx < normalizedTexts.length) {
              matched.add(idx);
            }
          }
        } catch {
          // Invalid FTS5 syntax fails closed to an empty set for this expression only
        }
        cache.set(expr, matched);
        results[i] = matched;
      }
      return results;
    } catch {
      return ftsExpressions.map(() => new Set<number>());
    } finally {
      if (inTx) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore probe rollback error
        }
      }
    }
  }

  matchFtsTexts(
    ftsExpression: string,
    normalizedTexts: readonly string[],
  ): Set<number> {
    return (
      this.matchFtsTextsBatch([ftsExpression], normalizedTexts)[0] ??
      new Set<number>()
    );
  }

  searchFtsUnified(params: UnifiedFtsSearchParams): UnifiedFtsSearchResult {
    const empty: UnifiedFtsSearchResult = {
      rows: [],
      total: 0,
      ledgerCount: 0,
      seabedCount: 0,
    };
    if (!params.ftsExpression || params.perBucketLimit <= 0) {
      return empty;
    }
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return empty;
    }
    if (
      params.allowedEntryIds !== undefined &&
      params.allowedEntryIds.length === 0
    ) {
      return empty;
    }

    const hasRecKinds = Boolean(
      params.recordKinds && params.recordKinds.length > 0,
    );
    const hasSeaKinds = Boolean(
      params.seabedKinds && params.seabedKinds.length > 0,
    );
    if (hasRecKinds && !hasSeaKinds && params.ledgerRealmIds.length === 0) {
      return empty;
    }
    if (hasSeaKinds && !hasRecKinds && params.seabedRealmIds.length === 0) {
      return empty;
    }

    const where: string[] = [`fts_index MATCH ?`];
    const sqlParams: SQLInputValue[] = [params.ftsExpression];

    // Strict ledger vs seabed realm scope isolation (never union realm arrays)
    if (
      params.ledgerRealmIds.length > 0 &&
      params.seabedRealmIds.length > 0
    ) {
      where.push(
        `((d.source_type IN ('record', 'distillation') AND d.realm_id IN (${placeholders(params.ledgerRealmIds.length)})) OR (d.source_type = 'seabed' AND d.realm_id IN (${placeholders(params.seabedRealmIds.length)})))`,
      );
      sqlParams.push(...params.ledgerRealmIds, ...params.seabedRealmIds);
    } else if (params.ledgerRealmIds.length > 0) {
      where.push(
        `d.source_type IN ('record', 'distillation') AND d.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
      );
      sqlParams.push(...params.ledgerRealmIds);
    } else {
      where.push(
        `d.source_type = 'seabed' AND d.realm_id IN (${placeholders(params.seabedRealmIds.length)})`,
      );
      sqlParams.push(...params.seabedRealmIds);
    }

    if (params.historicalOnly) {
      where.push(`d.status IN ('superseded', 'retired', 'archived')`);
    } else if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
    } else {
      where.push(`d.status != 'retracted'`);
    }

    // Explicit --kind SQL pushdown matching Stage 2 & JS semantics
    if (hasRecKinds && hasSeaKinds) {
      where.push(
        `((d.source_type = 'record' AND d.kind IN (${placeholders(params.recordKinds!.length)})) OR (d.source_type = 'seabed' AND d.kind IN (${placeholders(params.seabedKinds!.length)})))`,
      );
      sqlParams.push(...params.recordKinds!, ...params.seabedKinds!);
    } else if (hasRecKinds) {
      where.push(
        `d.source_type = 'record' AND d.kind IN (${placeholders(params.recordKinds!.length)})`,
      );
      sqlParams.push(...params.recordKinds!);
    } else if (hasSeaKinds) {
      where.push(
        `d.source_type = 'seabed' AND d.kind IN (${placeholders(params.seabedKinds!.length)})`,
      );
      sqlParams.push(...params.seabedKinds!);
    }

    appendOccurredAtRangeFilter(
      where,
      sqlParams,
      "d.occurred_at",
      params.since,
      params.until,
    );
    if (params.dateWindows && params.dateWindows.length > 0) {
      const dateOrClauses: string[] = [];
      for (const w of params.dateWindows) {
        if (w.startDate && w.endDate) {
          dateOrClauses.push(
            `(substr(d.occurred_at, 1, 10) >= ? AND substr(d.occurred_at, 1, 10) <= ?)`,
          );
          sqlParams.push(w.startDate, w.endDate);
        } else if (w.monthDays && w.monthDays.length > 0) {
          dateOrClauses.push(
            `(substr(d.occurred_at, 6, 5) IN (${placeholders(w.monthDays.length)}))`,
          );
          sqlParams.push(...w.monthDays);
        }
      }
      if (dateOrClauses.length > 0) {
        where.push(
          `d.occurred_at IS NOT NULL AND (${dateOrClauses.join(" OR ")})`,
        );
      }
    }
    if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
      where.push(`d.item_id IN (SELECT value FROM json_each(?))`);
      sqlParams.push(JSON.stringify(params.allowedEntryIds));
    }
    if (params.excludedItemIds && params.excludedItemIds.length > 0) {
      where.push(`d.item_id NOT IN (SELECT value FROM json_each(?))`);
      sqlParams.push(JSON.stringify(params.excludedItemIds));
    }

    const sql = `
      WITH m AS MATERIALIZED (
        SELECT d.item_id, d.source_type, d.realm_id, d.status, d.kind,
               COALESCE(d.occurred_at, '') AS sort_occurred_at,
               d.docid
        FROM fts_index
        CROSS JOIN fts_docs d ON d.docid = fts_index.rowid
        WHERE ${where.join(" AND ")}
      )
      SELECT item_id, source_type, realm_id, status, 0 AS rank,
             (SELECT COUNT(*) FROM m) AS total
      FROM (
        SELECT m.*,
               ROW_NUMBER() OVER (
                 PARTITION BY CASE
                   WHEN source_type = 'seabed' THEN 1
                   WHEN source_type = 'record' AND kind = 'receipt' THEN 2
                   ELSE 0
                 END
                 ORDER BY sort_occurred_at DESC, docid DESC, item_id ASC
               ) AS rn
        FROM m
      )
      WHERE rn <= ?
      ORDER BY sort_occurred_at DESC, docid DESC, item_id ASC
    `;

    const rawRows = this.db
      .prepare(sql)
      .all(...sqlParams, params.perBucketLimit) as Array<
      Record<string, unknown>
    >;

    if (rawRows.length === 0) {
      return empty;
    }

    const total = Number(rawRows[0]!.total ?? 0);
    let ledgerCount = 0;
    let seabedCount = 0;
    const rows: FtsMatch[] = rawRows.map((r) => {
      const sourceType = String(r.source_type) as FtsMatch["sourceType"];
      if (sourceType === "seabed") seabedCount += 1;
      else ledgerCount += 1;
      return {
        itemId: String(r.item_id),
        sourceType,
        realmId: String(r.realm_id),
        status: String(r.status),
        rank: Number(r.rank),
      };
    });

    return { rows, total, ledgerCount, seabedCount };
  }

  computeVisibleTermStats(
    params: VisibleTermStatsParams,
  ): VisibleTermStatsResult {
    const termDf = new Map<string, number>();
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return { totalDocs: 0, termDf };
    }
    if (
      params.allowedEntryIds !== undefined &&
      params.allowedEntryIds.length === 0
    ) {
      return { totalDocs: 0, termDf };
    }

    const hasRecKinds = Boolean(
      params.recordKinds && params.recordKinds.length > 0,
    );
    const hasSeaKinds = Boolean(
      params.seabedKinds && params.seabedKinds.length > 0,
    );
    if (hasRecKinds && !hasSeaKinds && params.ledgerRealmIds.length === 0) {
      return { totalDocs: 0, termDf };
    }
    if (hasSeaKinds && !hasRecKinds && params.seabedRealmIds.length === 0) {
      return { totalDocs: 0, termDf };
    }

    const where: string[] = [];
    const baseParams: SQLInputValue[] = [];
    if (params.orgId) {
      where.push(`d.org_id = ?`);
      baseParams.push(params.orgId);
    }

    // Strict ledger vs seabed realm scope isolation (zero hidden-realm oracle).
    // Uses json_each(?) so parameter counts stay O(1) even with hundreds of realms.
    if (
      params.ledgerRealmIds.length > 0 &&
      params.seabedRealmIds.length > 0
    ) {
      where.push(
        `((d.source_type IN ('record', 'distillation') AND d.realm_id IN (SELECT value FROM json_each(?))) OR (d.source_type = 'seabed' AND d.realm_id IN (SELECT value FROM json_each(?))))`,
      );
      baseParams.push(
        JSON.stringify(params.ledgerRealmIds),
        JSON.stringify(params.seabedRealmIds),
      );
    } else if (params.ledgerRealmIds.length > 0) {
      where.push(
        `d.source_type IN ('record', 'distillation') AND d.realm_id IN (SELECT value FROM json_each(?))`,
      );
      baseParams.push(JSON.stringify(params.ledgerRealmIds));
    } else {
      where.push(
        `d.source_type = 'seabed' AND d.realm_id IN (SELECT value FROM json_each(?))`,
      );
      baseParams.push(JSON.stringify(params.seabedRealmIds));
    }

    if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
    } else {
      where.push(`d.status != 'retracted'`);
    }

    if (hasRecKinds && hasSeaKinds) {
      where.push(
        `((d.source_type = 'record' AND d.kind IN (SELECT value FROM json_each(?))) OR (d.source_type = 'seabed' AND d.kind IN (SELECT value FROM json_each(?))))`,
      );
      baseParams.push(
        JSON.stringify(params.recordKinds!),
        JSON.stringify(params.seabedKinds!),
      );
    } else if (hasRecKinds) {
      where.push(
        `d.source_type = 'record' AND d.kind IN (SELECT value FROM json_each(?))`,
      );
      baseParams.push(JSON.stringify(params.recordKinds!));
    } else if (hasSeaKinds) {
      where.push(
        `d.source_type = 'seabed' AND d.kind IN (SELECT value FROM json_each(?))`,
      );
      baseParams.push(JSON.stringify(params.seabedKinds!));
    }

    appendOccurredAtRangeFilter(
      where,
      baseParams,
      "d.occurred_at",
      params.since,
      params.until,
    );
    if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
      where.push(`d.item_id IN (SELECT value FROM json_each(?))`);
      baseParams.push(JSON.stringify(params.allowedEntryIds));
    }
    if (params.excludedItemIds && params.excludedItemIds.length > 0) {
      where.push(`d.item_id NOT IN (SELECT value FROM json_each(?))`);
      baseParams.push(JSON.stringify(params.excludedItemIds));
    }

    const whereSql = where.join(" AND ");
    const uniqueTerms: Array<{ key: string; ftsExpr: string }> = [];
    const seenKeys = new Set<string>();
    for (const t of params.terms) {
      if (!t.key || !t.ftsExpr.trim() || seenKeys.has(t.key)) continue;
      seenKeys.add(t.key);
      uniqueTerms.push(t);
    }

    // Build non-OR index-backed total_docs expression using `idx_fts_docs_realm_type_status(realm_id, source_type, status)`
    // (using `+d.org_id = ?` so SQLite cold planner NEVER falls back to single-column `idx_fts_docs_org`).
    const totalBranches: string[] = [];
    const totalBranchParams: SQLInputValue[] = [];
    const statusPredicate = !params.includeSuperseded
      ? `d.status IN ('active', 'evidence')`
      : `d.status IN ('active', 'evidence', 'superseded', 'retired', 'archived')`;

    const buildTotalBranch = (
      branchRealms: string[],
      sourceTypePred: string,
      kinds?: string[],
      kindSourceType?: "record" | "seabed",
    ): void => {
      const bWhere: string[] = [
        `d.realm_id IN (SELECT value FROM json_each(?))`,
        sourceTypePred,
        statusPredicate,
      ];
      const bParams: SQLInputValue[] = [JSON.stringify(branchRealms)];
      if (params.orgId) {
        bWhere.push(`+d.org_id = ?`);
        bParams.push(params.orgId);
      }
      if (kinds && kinds.length > 0 && kindSourceType) {
        bWhere.push(`d.source_type = ? AND d.kind IN (SELECT value FROM json_each(?))`);
        bParams.push(kindSourceType, JSON.stringify(kinds));
      }
      appendOccurredAtRangeFilter(
        bWhere,
        bParams,
        "d.occurred_at",
        params.since,
        params.until,
      );
      if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
        bWhere.push(`d.item_id IN (SELECT value FROM json_each(?))`);
        bParams.push(JSON.stringify(params.allowedEntryIds));
      }
      if (params.excludedItemIds && params.excludedItemIds.length > 0) {
        bWhere.push(`d.item_id NOT IN (SELECT value FROM json_each(?))`);
        bParams.push(JSON.stringify(params.excludedItemIds));
      }
      totalBranches.push(
        `(SELECT COUNT(*) FROM fts_docs d WHERE ${bWhere.join(" AND ")})`,
      );
      totalBranchParams.push(...bParams);
    };

    if (params.ledgerRealmIds.length > 0 && !(hasSeaKinds && !hasRecKinds)) {
      buildTotalBranch(
        params.ledgerRealmIds,
        `d.source_type IN ('record', 'distillation')`,
        hasRecKinds ? params.recordKinds : undefined,
        hasRecKinds ? "record" : undefined,
      );
    }
    if (params.seabedRealmIds.length > 0 && !(hasRecKinds && !hasSeaKinds)) {
      buildTotalBranch(
        params.seabedRealmIds,
        `d.source_type = 'seabed'`,
        hasSeaKinds ? params.seabedKinds : undefined,
        hasSeaKinds ? "seabed" : undefined,
      );
    }
    const totalDocsExpr =
      totalBranches.length > 0 ? `(${totalBranches.join(" + ")})` : "0";

    if (uniqueTerms.length === 0) {
      const totalRow = this.db
        .prepare(`SELECT ${totalDocsExpr} AS c`)
        .get(...totalBranchParams) as { c?: number } | undefined;
      return { totalDocs: Number(totalRow?.c ?? 0), termDf };
    }

    // Batch into a single SQLite statement per chunk (up to 16 terms) so typical queries
    // run in ONE atomic SQL query using FTS5 posting lists directly.
    const CHUNK = 16;
    let totalDocs = 0;
    for (let start = 0; start < uniqueTerms.length; start += CHUNK) {
      const slice = uniqueTerms.slice(start, start + CHUNK);
      const selectCols: string[] = [];
      const stmtParams: SQLInputValue[] = [];
      if (start === 0) {
        selectCols.push(`${totalDocsExpr} AS total_docs`);
        stmtParams.push(...totalBranchParams);
      }
      for (let i = 0; i < slice.length; i += 1) {
        selectCols.push(
          `(SELECT COUNT(*) FROM fts_index CROSS JOIN fts_docs d ON d.docid = fts_index.rowid WHERE fts_index MATCH ? AND ${whereSql}) AS df_${i}`,
        );
        stmtParams.push(slice[i]!.ftsExpr, ...baseParams);
      }
      try {
        const row = this.db
          .prepare(`SELECT ${selectCols.join(", ")}`)
          .get(...stmtParams) as Record<string, unknown> | undefined;
        if (start === 0) {
          totalDocs = Number(row?.total_docs ?? 0);
        }
        for (let i = 0; i < slice.length; i += 1) {
          termDf.set(slice[i]!.key, Number(row?.[`df_${i}`] ?? 0));
        }
      } catch {
        // Fallback per-term so a single malformed expression never fails the whole batch
        if (start === 0) {
          const totalRow = this.db
            .prepare(`SELECT ${totalDocsExpr} AS c`)
            .get(...totalBranchParams) as { c?: number } | undefined;
          totalDocs = Number(totalRow?.c ?? 0);
        }
        const singleStmt = this.db.prepare(
          `SELECT COUNT(*) AS c FROM fts_index CROSS JOIN fts_docs d ON d.docid = fts_index.rowid WHERE fts_index MATCH ? AND ${whereSql}`,
        );
        for (const t of slice) {
          try {
            const r = singleStmt.get(t.ftsExpr, ...baseParams) as
              | { c?: number }
              | undefined;
            termDf.set(t.key, Number(r?.c ?? 0));
          } catch {
            termDf.set(t.key, 0);
          }
        }
      }
    }

    return { totalDocs, termDf };
  }

  searchFtsRecent(params: FtsRecentSearchParams): FtsRecentSearchResult {
    const empty: FtsRecentSearchResult = { rows: [], total: 0 };
    if (params.limit <= 0) {
      return empty;
    }
    const hasFtsExpr = Boolean(
      params.ftsExpression && params.ftsExpression.trim(),
    );
    const hasDateWindows = Boolean(
      params.dateWindows && params.dateWindows.length > 0,
    );
    if (!hasFtsExpr && !hasDateWindows) {
      return empty;
    }
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return empty;
    }
    if (
      params.allowedEntryIds !== undefined &&
      params.allowedEntryIds.length === 0
    ) {
      return empty;
    }

    const hasRecKinds = Boolean(
      params.recordKinds && params.recordKinds.length > 0,
    );
    const hasSeaKinds = Boolean(
      params.seabedKinds && params.seabedKinds.length > 0,
    );
    if (hasRecKinds && !hasSeaKinds && params.ledgerRealmIds.length === 0) {
      return empty;
    }
    if (hasSeaKinds && !hasRecKinds && params.seabedRealmIds.length === 0) {
      return empty;
    }

    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    let fromSql: string;
    let rankSelectSql: string;

    if (hasFtsExpr) {
      fromSql = `fts_index CROSS JOIN fts_docs d ON d.docid = fts_index.rowid`;
      // Recent mode never reads global FTS5 bm25() so cross-org corpus mutations cannot leak into display scores
      rankSelectSql = `0 AS rank`;
      where.push(`fts_index MATCH ?`);
      sqlParams.push(params.ftsExpression!);
    } else {
      fromSql = `fts_docs d`;
      rankSelectSql = `0 AS rank`;
    }

    // Strict ledger vs seabed realm scope isolation (matching searchFtsUnified)
    if (
      params.ledgerRealmIds.length > 0 &&
      params.seabedRealmIds.length > 0
    ) {
      where.push(
        `((d.source_type IN ('record', 'distillation') AND d.realm_id IN (${placeholders(params.ledgerRealmIds.length)})) OR (d.source_type = 'seabed' AND d.realm_id IN (${placeholders(params.seabedRealmIds.length)})))`,
      );
      sqlParams.push(...params.ledgerRealmIds, ...params.seabedRealmIds);
    } else if (params.ledgerRealmIds.length > 0) {
      where.push(
        `d.source_type IN ('record', 'distillation') AND d.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
      );
      sqlParams.push(...params.ledgerRealmIds);
    } else {
      where.push(
        `d.source_type = 'seabed' AND d.realm_id IN (${placeholders(params.seabedRealmIds.length)})`,
      );
      sqlParams.push(...params.seabedRealmIds);
    }

    if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
    } else {
      where.push(`d.status != 'retracted'`);
    }

    if (hasRecKinds && hasSeaKinds) {
      where.push(
        `((d.source_type = 'record' AND d.kind IN (${placeholders(params.recordKinds!.length)})) OR (d.source_type = 'seabed' AND d.kind IN (${placeholders(params.seabedKinds!.length)})))`,
      );
      sqlParams.push(...params.recordKinds!, ...params.seabedKinds!);
    } else if (hasRecKinds) {
      where.push(
        `d.source_type = 'record' AND d.kind IN (${placeholders(params.recordKinds!.length)})`,
      );
      sqlParams.push(...params.recordKinds!);
    } else if (hasSeaKinds) {
      where.push(
        `d.source_type = 'seabed' AND d.kind IN (${placeholders(params.seabedKinds!.length)})`,
      );
      sqlParams.push(...params.seabedKinds!);
    }

    appendOccurredAtRangeFilter(
      where,
      sqlParams,
      "d.occurred_at",
      params.since,
      params.until,
    );

    if (params.dateWindows && params.dateWindows.length > 0) {
      const dateOrClauses: string[] = [];
      for (const w of params.dateWindows) {
        if (w.startDate && w.endDate) {
          dateOrClauses.push(
            `(substr(d.occurred_at, 1, 10) >= ? AND substr(d.occurred_at, 1, 10) <= ?)`,
          );
          sqlParams.push(w.startDate, w.endDate);
        } else if (w.monthDays && w.monthDays.length > 0) {
          dateOrClauses.push(
            `(substr(d.occurred_at, 6, 5) IN (${placeholders(w.monthDays.length)}))`,
          );
          sqlParams.push(...w.monthDays);
        }
      }
      if (dateOrClauses.length > 0) {
        where.push(
          `d.occurred_at IS NOT NULL AND (${dateOrClauses.join(" OR ")})`,
        );
      } else if (!hasFtsExpr) {
        return empty;
      }
    }

    if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
      where.push(`d.item_id IN (SELECT value FROM json_each(?))`);
      sqlParams.push(JSON.stringify(params.allowedEntryIds));
    }
    if (params.excludedItemIds && params.excludedItemIds.length > 0) {
      where.push(`d.item_id NOT IN (SELECT value FROM json_each(?))`);
      sqlParams.push(JSON.stringify(params.excludedItemIds));
    }

    const recGuards: string[] = [
      `m.source_type = 'record'`,
      `r.id IS NOT NULL`,
      `r.redacted_at IS NULL`,
      `r.sensitivity != 'secret'`,
      params.includeSuperseded
        ? `r.status != 'retracted'`
        : `r.status = 'active'`,
    ];
    const recGuardParams: SQLInputValue[] = [];
    if (params.authorId) {
      recGuards.push(`r.author_id = ?`);
      recGuardParams.push(params.authorId);
    }
    if (params.thingId) {
      recGuards.push(`r.thing_id = ?`);
      recGuardParams.push(params.thingId);
    }

    const seaGuards: string[] = [
      `m.source_type = 'seabed'`,
      `s.id IS NOT NULL`,
      `s.redacted_at IS NULL`,
      `s.sensitivity != 'secret'`,
      ...(params.includeSuperseded ? [] : [`s.archived_at IS NULL`]),
    ];
    const seaGuardParams: SQLInputValue[] = [];
    if (params.thingId) {
      seaGuards.push(`0`);
    } else if (params.authorId) {
      seaGuards.push(`s.author_id = ?`);
      seaGuardParams.push(params.authorId);
    }

    const distGuards: string[] = [
      `m.source_type = 'distillation'`,
      `x.id IS NOT NULL`,
      `x.layer != 'card_object'`,
      params.includeSuperseded
        ? `x.status != 'retracted'`
        : `x.status = 'active'`,
    ];
    if (
      hasRecKinds ||
      hasSeaKinds ||
      params.thingId ||
      (params.authorId && params.authorId !== "system")
    ) {
      distGuards.push(`0`);
    }

    const occEpochSql = "meru_iso_ms(j.occurred_at)";
    const createdEpochSql = "meru_iso_ms(j.created_at)";

    const sql = `
      WITH m AS MATERIALIZED (
        SELECT d.item_id, d.source_type, d.realm_id, d.status, ${rankSelectSql}
        FROM ${fromSql}
        WHERE ${where.join(" AND ")}
      ),
      j AS (
        SELECT m.item_id,
               m.source_type,
               m.realm_id,
               m.status,
               m.rank,
               CASE m.source_type
                 WHEN 'record' THEN r.occurred_at
                 WHEN 'seabed' THEN s.occurred_at
                 WHEN 'distillation' THEN x.created_at
               END AS occurred_at,
               COALESCE(r.created_at, s.created_at, x.created_at) AS created_at
        FROM m
        LEFT JOIN records r ON m.source_type = 'record' AND r.id = m.item_id
        LEFT JOIN seabed_entries s ON m.source_type = 'seabed' AND s.id = m.item_id
        LEFT JOIN distillations x ON m.source_type = 'distillation' AND x.id = m.item_id
        WHERE (${recGuards.join(" AND ")})
           OR (${seaGuards.join(" AND ")})
           OR (${distGuards.join(" AND ")})
      ),
      e AS MATERIALIZED (
        SELECT j.item_id,
               j.source_type,
               j.realm_id,
               j.status,
               j.rank,
               j.occurred_at,
               j.created_at,
               ${occEpochSql} AS occ_epoch,
               ${createdEpochSql} AS created_epoch
        FROM j
      )
      SELECT e.item_id,
             e.source_type,
             e.realm_id,
             e.status,
             e.rank,
             e.occurred_at,
             e.created_at,
             (SELECT COUNT(*) FROM e) AS total
      FROM e
      ORDER BY (e.occ_epoch IS NULL) ASC,
               e.occ_epoch DESC,
               (e.created_epoch IS NULL) ASC,
               e.created_epoch DESC,
               e.item_id COLLATE BINARY DESC
      LIMIT ?
    `;

    const rawRows = this.db
      .prepare(sql)
      .all(
        ...sqlParams,
        ...recGuardParams,
        ...seaGuardParams,
        params.limit,
      ) as Array<Record<string, unknown>>;

    if (rawRows.length === 0) {
      return empty;
    }

    const total = Number(rawRows[0]!.total ?? 0);
    const rows: FtsRecentMatch[] = rawRows.map((r) => ({
      itemId: String(r.item_id),
      sourceType: String(r.source_type) as FtsRecentMatch["sourceType"],
      realmId: String(r.realm_id),
      status: String(r.status),
      rank: Number(r.rank),
      occurredAt: r.occurred_at == null ? null : String(r.occurred_at),
      createdAt: r.created_at == null ? null : String(r.created_at),
    }));

    return { rows, total };
  }

  listEntriesByDateWindow(
    params: DateWindowQueryParams,
  ): DateWindowQueryResult {
    const empty: DateWindowQueryResult = {
      rows: [],
      total: 0,
      ledgerCount: 0,
      seabedCount: 0,
    };
    if (
      !params.dateWindows ||
      params.dateWindows.length === 0 ||
      params.perBucketLimit <= 0
    ) {
      return empty;
    }
    if (
      params.ledgerRealmIds.length === 0 &&
      params.seabedRealmIds.length === 0
    ) {
      return empty;
    }
    if (
      params.allowedEntryIds !== undefined &&
      params.allowedEntryIds.length === 0
    ) {
      return empty;
    }

    const hasRecKinds = Boolean(
      params.recordKinds && params.recordKinds.length > 0,
    );
    const hasSeaKinds = Boolean(
      params.seabedKinds && params.seabedKinds.length > 0,
    );
    if (hasRecKinds && !hasSeaKinds && params.ledgerRealmIds.length === 0) {
      return empty;
    }
    if (hasSeaKinds && !hasRecKinds && params.seabedRealmIds.length === 0) {
      return empty;
    }

    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];

    // Strict ledger vs seabed realm scope isolation (matching searchFtsUnified)
    if (
      params.ledgerRealmIds.length > 0 &&
      params.seabedRealmIds.length > 0
    ) {
      where.push(
        `((d.source_type IN ('record', 'distillation') AND d.realm_id IN (${placeholders(params.ledgerRealmIds.length)})) OR (d.source_type = 'seabed' AND d.realm_id IN (${placeholders(params.seabedRealmIds.length)})))`,
      );
      sqlParams.push(...params.ledgerRealmIds, ...params.seabedRealmIds);
    } else if (params.ledgerRealmIds.length > 0) {
      where.push(
        `d.source_type IN ('record', 'distillation') AND d.realm_id IN (${placeholders(params.ledgerRealmIds.length)})`,
      );
      sqlParams.push(...params.ledgerRealmIds);
    } else {
      where.push(
        `d.source_type = 'seabed' AND d.realm_id IN (${placeholders(params.seabedRealmIds.length)})`,
      );
      sqlParams.push(...params.seabedRealmIds);
    }

    if (params.historicalOnly) {
      where.push(`d.status IN ('superseded', 'retired', 'archived')`);
    } else if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
    } else {
      where.push(`d.status != 'retracted'`);
    }

    if (hasRecKinds && hasSeaKinds) {
      where.push(
        `((d.source_type = 'record' AND d.kind IN (${placeholders(params.recordKinds!.length)})) OR (d.source_type = 'seabed' AND d.kind IN (${placeholders(params.seabedKinds!.length)})))`,
      );
      sqlParams.push(...params.recordKinds!, ...params.seabedKinds!);
    } else if (hasRecKinds) {
      where.push(
        `d.source_type = 'record' AND d.kind IN (${placeholders(params.recordKinds!.length)})`,
      );
      sqlParams.push(...params.recordKinds!);
    } else if (hasSeaKinds) {
      where.push(
        `d.source_type = 'seabed' AND d.kind IN (${placeholders(params.seabedKinds!.length)})`,
      );
      sqlParams.push(...params.seabedKinds!);
    }

    appendOccurredAtRangeFilter(
      where,
      sqlParams,
      "d.occurred_at",
      params.since,
      params.until,
    );

    const dateOrClauses: string[] = [];
    for (const w of params.dateWindows) {
      if (w.startDate && w.endDate) {
        dateOrClauses.push(
          `(substr(d.occurred_at, 1, 10) >= ? AND substr(d.occurred_at, 1, 10) <= ?)`,
        );
        sqlParams.push(w.startDate, w.endDate);
      } else if (w.monthDays && w.monthDays.length > 0) {
        dateOrClauses.push(
          `(substr(d.occurred_at, 6, 5) IN (${placeholders(w.monthDays.length)}))`,
        );
        sqlParams.push(...w.monthDays);
      }
    }
    if (dateOrClauses.length === 0) {
      return empty;
    }
    where.push(`d.occurred_at IS NOT NULL AND (${dateOrClauses.join(" OR ")})`);

    if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
      where.push(`d.item_id IN (SELECT value FROM json_each(?))`);
      sqlParams.push(JSON.stringify(params.allowedEntryIds));
    }
    if (params.excludedItemIds && params.excludedItemIds.length > 0) {
      where.push(`d.item_id NOT IN (SELECT value FROM json_each(?))`);
      sqlParams.push(JSON.stringify(params.excludedItemIds));
    }

    const sql = `
      WITH m AS MATERIALIZED (
        SELECT d.item_id, d.source_type, d.realm_id, d.status, d.occurred_at
        FROM fts_docs d
        WHERE ${where.join(" AND ")}
      )
      SELECT item_id, source_type, realm_id, status, occurred_at,
             (SELECT COUNT(*) FROM m) AS total
      FROM (
        SELECT m.*,
               ROW_NUMBER() OVER (
                 PARTITION BY CASE WHEN source_type = 'seabed' THEN 1 ELSE 0 END
                 ORDER BY occurred_at DESC, item_id ASC
               ) AS rn
        FROM m
      )
      WHERE rn <= ?
      ORDER BY occurred_at DESC, item_id ASC
    `;

    const rawRows = this.db
      .prepare(sql)
      .all(...sqlParams, params.perBucketLimit) as Array<
      Record<string, unknown>
    >;

    if (rawRows.length === 0) {
      return empty;
    }

    const total = Number(rawRows[0]!.total ?? 0);
    let ledgerCount = 0;
    let seabedCount = 0;
    const rows: DateWindowMatch[] = rawRows.map((r) => {
      const sourceType = String(r.source_type) as DateWindowMatch["sourceType"];
      if (sourceType === "seabed") seabedCount += 1;
      else ledgerCount += 1;
      return {
        itemId: String(r.item_id),
        sourceType,
        realmId: String(r.realm_id),
        status: String(r.status),
        occurredAt: r.occurred_at == null ? null : String(r.occurred_at),
      };
    });

    return { rows, total, ledgerCount, seabedCount };
  }

  clearFtsIndex(): void {
    this.transaction(() => {
      const affected = this.db
        .prepare(`SELECT DISTINCT realm_id, source_type FROM fts_docs`)
        .all() as Array<{ realm_id: string; source_type: string }>;
      this.db.exec(`INSERT INTO fts_index(fts_index) VALUES('delete-all');`);
      this.db.exec(`DELETE FROM fts_docs;`);
      for (const row of affected) {
        if (String(row.source_type) === "seabed") {
          this.bumpSeabedRev(String(row.realm_id));
        } else if (String(row.source_type) === "record") {
          this.bumpLedgerRev(String(row.realm_id));
        }
      }
      this.bumpRetrievalRev();
    });
  }

  // ---- Rebuildable sqlite-vec BLOB Embedding Index (`vec_embeddings` + `vec_pending`) ----

  upsertVectorItem(item: {
    itemId: string;
    sourceType: "record" | "seabed" | "distillation";
    realmId: string;
    status: string;
    embedding: Float32Array;
    chunkNo?: number;
    model?: string;
    contentSha256?: string;
    replaceExistingChunks?: boolean;
    indexedAt?: string;
    expectedPendingRowid?: number;
    keepPending?: boolean;
  }): boolean {
    if (item.embedding.length <= 0) {
      throw new MindError(
        "INVALID_INPUT",
        "Embedding vector cannot be empty",
      );
    }
    const model = item.model?.trim() || "default";
    const chunkNo = item.chunkNo ?? 0;
    if (!Number.isInteger(chunkNo) || chunkNo < 0) {
      throw new MindError(
        "INVALID_INPUT",
        `chunkNo must be a non-negative integer, got ${String(chunkNo)}`,
      );
    }
    const contentSha256 = item.contentSha256 ?? "";
    const indexedAt = item.indexedAt ?? new Date().toISOString();
    const shouldReplace =
      item.replaceExistingChunks ?? item.chunkNo === undefined;
    return this.transaction(() => {
      if (item.expectedPendingRowid !== undefined) {
        const liveRow = this.db
          .prepare(`SELECT rowid FROM vec_pending WHERE item_id = ?`)
          .get(item.itemId) as { rowid?: number } | undefined;
        if (
          !liveRow ||
          Number(liveRow.rowid) !== item.expectedPendingRowid
        ) {
          return false;
        }
      }
      if (shouldReplace) {
        this.db
          .prepare(
            `DELETE FROM vec_embeddings WHERE item_id = ? AND model = ?`,
          )
          .run(item.itemId, model);
        if (contentSha256) {
          // Purge any other model's stale vectors generated from a different canonical text hash
          this.db
            .prepare(
              `DELETE FROM vec_embeddings WHERE item_id = ? AND model != ? AND content_sha256 != ?`,
            )
            .run(item.itemId, model, contentSha256);
        }
      }
      this.db
        .prepare(
          `INSERT INTO vec_embeddings (item_id, chunk_no, model, dims, content_sha256, embedding, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_id, model, chunk_no) DO UPDATE SET
             dims = excluded.dims,
             content_sha256 = excluded.content_sha256,
             embedding = excluded.embedding,
             indexed_at = excluded.indexed_at`,
        )
        .run(
          item.itemId,
          chunkNo,
          model,
          item.embedding.length,
          contentSha256,
          toVecBlob(item.embedding),
          indexedAt,
        );
      if (item.keepPending !== true) {
        if (item.expectedPendingRowid !== undefined) {
          this.db
            .prepare(`DELETE FROM vec_pending WHERE item_id = ? AND rowid = ?`)
            .run(item.itemId, item.expectedPendingRowid);
        } else {
          this.db
            .prepare(`DELETE FROM vec_pending WHERE item_id = ?`)
            .run(item.itemId);
        }
      }
      if (item.sourceType === "seabed") {
        this.bumpVectorSeabedRev(item.realmId);
      } else if (item.sourceType === "record") {
        this.bumpVectorLedgerRev(item.realmId);
      }
      this.bumpRetrievalRev();
      return true;
    });
  }

  completePendingVector(item: {
    itemId: string;
    sourceType: "record" | "seabed" | "distillation";
    realmId: string;
    status: string;
    embeddings: Float32Array[];
    model?: string;
    contentSha256?: string;
    indexedAt?: string;
    expectedPendingRowid: number;
  }): boolean {
    if (item.embeddings.length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        "completePendingVector requires at least one embedding chunk",
      );
    }
    for (const vec of item.embeddings) {
      if (vec.length <= 0) {
        throw new MindError(
          "INVALID_INPUT",
          "Embedding vector cannot be empty",
        );
      }
    }
    const model = item.model?.trim() || "default";
    const contentSha256 = item.contentSha256 ?? "";
    const indexedAt = item.indexedAt ?? new Date().toISOString();
    return this.transaction(() => {
      const liveRow = this.db
        .prepare(`SELECT rowid FROM vec_pending WHERE item_id = ?`)
        .get(item.itemId) as { rowid?: number } | undefined;
      if (!liveRow || Number(liveRow.rowid) !== item.expectedPendingRowid) {
        return false;
      }
      this.db
        .prepare(`DELETE FROM vec_embeddings WHERE item_id = ? AND model = ?`)
        .run(item.itemId, model);
      if (contentSha256) {
        this.db
          .prepare(
            `DELETE FROM vec_embeddings WHERE item_id = ? AND model != ? AND content_sha256 != ?`,
          )
          .run(item.itemId, model, contentSha256);
      }
      const insStmt = this.db.prepare(
        `INSERT INTO vec_embeddings (item_id, chunk_no, model, dims, content_sha256, embedding, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let ci = 0; ci < item.embeddings.length; ci += 1) {
        const vec = item.embeddings[ci]!;
        insStmt.run(
          item.itemId,
          ci,
          model,
          vec.length,
          contentSha256,
          toVecBlob(vec),
          indexedAt,
        );
      }
      this.db
        .prepare(`DELETE FROM vec_pending WHERE item_id = ? AND rowid = ?`)
        .run(item.itemId, item.expectedPendingRowid);
      if (item.sourceType === "seabed") {
        this.bumpVectorSeabedRev(item.realmId);
      } else if (item.sourceType === "record") {
        this.bumpVectorLedgerRev(item.realmId);
      }
      this.bumpRetrievalRev();
      return true;
    });
  }

  hasMatchingVectorChunks(params: {
    itemId: string;
    model: string;
    dims: number;
    contentSha256: string;
    chunkCount: number;
  }): boolean {
    if (params.chunkCount <= 0) return false;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total_cnt,
                SUM(CASE WHEN dims = ? AND content_sha256 = ? THEN 1 ELSE 0 END) AS match_cnt
         FROM vec_embeddings
         WHERE item_id = ? AND model = ?`,
      )
      .get(params.dims, params.contentSha256, params.itemId, params.model) as
      | { total_cnt?: number; match_cnt?: number }
      | undefined;
    return (
      Number(row?.total_cnt ?? 0) === params.chunkCount &&
      Number(row?.match_cnt ?? 0) === params.chunkCount
    );
  }

  markVectorPending(item: PendingVectorItem): void {
    const queuedAt = item.queuedAt ?? new Date().toISOString();
    const attempts = item.attempts ?? 0;
    const retryAfter = item.retryAfter ?? null;
    const lastError = item.lastError ?? null;
    this.transaction(() => {
      // Invalidate ALL models' stale vectors for `itemId` when canonical text changes
      // so switching back to an earlier model can never reactivate pre-edit vectors.
      const delRes = this.db
        .prepare(`DELETE FROM vec_embeddings WHERE item_id = ?`)
        .run(item.itemId);
      if (item.sourceType === "seabed") {
        this.bumpVectorSeabedRev(item.realmId);
      } else if (item.sourceType === "record") {
        this.bumpVectorLedgerRev(item.realmId);
      }
      if (Number(delRes.changes) > 0) {
        this.bumpRetrievalRev();
      }
      // Allocate a strictly monotonic SQLite rowid (backed by `meta['vec_pending_seq']` so even
      // deleting the sole row in `vec_pending` and re-inserting in the exact same ms NEVER reuses a rowid).
      const maxExisting = this.db
        .prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM vec_pending`)
        .get() as { m?: number } | undefined;
      const metaSeqRaw = this.getMeta("vec_pending_seq");
      const metaSeq = metaSeqRaw ? Number.parseInt(metaSeqRaw, 10) : 0;
      const nextRowid =
        Math.max(
          Number(maxExisting?.m ?? 0),
          Number.isSafeInteger(metaSeq) && metaSeq > 0 ? metaSeq : 0,
        ) + 1;
      this.setMeta("vec_pending_seq", String(nextRowid));

      this.db
        .prepare(`DELETE FROM vec_pending WHERE item_id = ?`)
        .run(item.itemId);
      this.db
        .prepare(
          `INSERT INTO vec_pending (rowid, item_id, source_type, org_id, realm_id, status, text, queued_at, attempts, retry_after, last_error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nextRowid,
          item.itemId,
          item.sourceType,
          item.orgId,
          item.realmId,
          item.status,
          item.text,
          queuedAt,
          attempts,
          retryAfter,
          lastError,
        );
    });
  }

  private mapPendingVectorRow(row: Record<string, unknown>): PendingVectorItem {
    return {
      itemId: String(row.item_id),
      sourceType: String(row.source_type) as PendingVectorItem["sourceType"],
      orgId: String(row.org_id),
      realmId: String(row.realm_id),
      status: String(row.status),
      text: String(row.text),
      queuedAt: String(row.queued_at),
      attempts: Number(row.attempts ?? 0),
      retryAfter: row.retry_after != null ? String(row.retry_after) : null,
      lastError: row.last_error != null ? String(row.last_error) : null,
      ...(row.pending_rowid !== undefined && row.pending_rowid !== null
        ? { pendingRowid: Number(row.pending_rowid) }
        : {}),
    };
  }

  getPendingVector(itemId: string): PendingVectorItem | null {
    const row = this.db
      .prepare(
        `SELECT rowid AS pending_rowid, * FROM vec_pending WHERE item_id = ?`,
      )
      .get(itemId) as Record<string, unknown> | undefined;
    return row ? this.mapPendingVectorRow(row) : null;
  }

  deletePendingVector(itemId: string, expectedPendingRowid?: number): void {
    if (expectedPendingRowid !== undefined) {
      this.db
        .prepare(`DELETE FROM vec_pending WHERE item_id = ? AND rowid = ?`)
        .run(itemId, expectedPendingRowid);
      return;
    }
    this.db.prepare(`DELETE FROM vec_pending WHERE item_id = ?`).run(itemId);
  }

  recordPendingVectorFailure(params: {
    itemId: string;
    lastError: string;
    retryAfter?: string | null;
    incrementAttempts?: boolean;
  }): { attempts: number; retryAfter: string | null } | null {
    const truncatedError = params.lastError.slice(0, 500);
    const retryAfter = params.retryAfter ?? null;
    const incrementAttempts = params.incrementAttempts !== false;
    const res = incrementAttempts
      ? this.db
          .prepare(
            `UPDATE vec_pending
             SET attempts = attempts + 1,
                 retry_after = ?,
                 last_error = ?
             WHERE item_id = ?`,
          )
          .run(retryAfter, truncatedError, params.itemId)
      : this.db
          .prepare(
            `UPDATE vec_pending
             SET retry_after = ?,
                 last_error = ?
             WHERE item_id = ?`,
          )
          .run(retryAfter, truncatedError, params.itemId);
    if (Number(res.changes) === 0) return null;
    const row = this.db
      .prepare(`SELECT attempts, retry_after FROM vec_pending WHERE item_id = ?`)
      .get(params.itemId) as
      | { attempts: number; retry_after: string | null }
      | undefined;
    if (!row) return null;
    return {
      attempts: Number(row.attempts),
      retryAfter: row.retry_after != null ? String(row.retry_after) : null,
    };
  }

  resetTerminalVecPending(maxAttempts = 3): number {
    const res = this.db
      .prepare(
        `UPDATE vec_pending
         SET attempts = 0, retry_after = NULL, last_error = NULL
         WHERE attempts >= ?`,
      )
      .run(maxAttempts);
    return Number(res.changes);
  }

  getPendingVectorQueueSummary(params?: {
    nowIso?: string;
    maxAttempts?: number;
  }): {
    remaining: number;
    retryableRemaining: number;
    terminalFailed: number;
    nextRetryAt: string | null;
  } {
    const maxAttempts = params?.maxAttempts ?? 3;
    const nowIso = params?.nowIso ?? new Date().toISOString();
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS remaining,
           COALESCE(SUM(CASE WHEN attempts < ? THEN 1 ELSE 0 END), 0) AS retryable_remaining,
           COALESCE(SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END), 0) AS terminal_failed,
           MIN(CASE WHEN attempts < ? AND retry_after IS NOT NULL AND retry_after > ? THEN retry_after ELSE NULL END) AS next_retry_at
         FROM vec_pending`,
      )
      .get(maxAttempts, maxAttempts, maxAttempts, nowIso) as
      | {
          remaining?: number;
          retryable_remaining?: number;
          terminal_failed?: number;
          next_retry_at?: string | null;
        }
      | undefined;
    return {
      remaining: Number(row?.remaining ?? 0),
      retryableRemaining: Number(row?.retryable_remaining ?? 0),
      terminalFailed: Number(row?.terminal_failed ?? 0),
      nextRetryAt:
        row?.next_retry_at != null ? String(row.next_retry_at) : null,
    };
  }

  enqueueMissingVectorsForModel(
    model: string,
    expectedDimensions?: number,
    nowIso = new Date().toISOString(),
  ): number {
    const cleanModel = model.trim() || "default";
    const hasDims =
      typeof expectedDimensions === "number" &&
      Number.isInteger(expectedDimensions) &&
      expectedDimensions > 0;
    const dimsClause = hasDims ? `AND v.dims = ?` : "";
    const sqlParams: SQLInputValue[] = [nowIso, cleanModel];
    if (hasDims) sqlParams.push(expectedDimensions);
    return this.transaction(() => {
      const maxExisting = this.db
        .prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM vec_pending`)
        .get() as { m?: number } | undefined;
      const metaSeqRaw = this.getMeta("vec_pending_seq");
      const metaSeq = metaSeqRaw ? Number.parseInt(metaSeqRaw, 10) : 0;
      const baseSeq = Math.max(
        Number(maxExisting?.m ?? 0),
        Number.isSafeInteger(metaSeq) && metaSeq > 0 ? metaSeq : 0,
      );
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO vec_pending
             (rowid, item_id, source_type, org_id, realm_id, status, text, queued_at, attempts, retry_after, last_error)
           SELECT
             ? + ROW_NUMBER() OVER (ORDER BY f.item_id ASC),
             f.item_id, f.source_type, f.org_id, f.realm_id, f.status, '', ?, 0, NULL, NULL
           FROM fts_docs f
           WHERE ${buildVectorFtsEligibilitySql("f", true)}
             AND NOT EXISTS (
               SELECT 1 FROM vec_embeddings v
               WHERE v.item_id = f.item_id
                 AND v.model = ?
                 ${dimsClause}
             )`,
        )
        .run(baseSeq, ...sqlParams);
      const inserted = Number(res.changes);
      if (inserted > 0) {
        const newMax = this.db
          .prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM vec_pending`)
          .get() as { m?: number } | undefined;
        const nextSeq = Math.max(baseSeq, Number(newMax?.m ?? 0));
        this.setMeta("vec_pending_seq", String(nextSeq));
      }
      return inserted;
    });
  }

  countPendingVectors(options?: {
    readyBeforeIso?: string;
    maxAttempts?: number;
  }): number {
    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    if (options?.readyBeforeIso !== undefined) {
      where.push(`(retry_after IS NULL OR retry_after <= ?)`);
      sqlParams.push(options.readyBeforeIso);
    }
    if (options?.maxAttempts !== undefined) {
      where.push(`attempts < ?`);
      sqlParams.push(options.maxAttempts);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM vec_pending ${whereSql}`)
      .get(...sqlParams) as { c: number };
    return Number(row.c);
  }

  countVisibleVectorStats(params: {
    orgId: string;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    model?: string;
    dimensions?: number;
    includeHistorical?: boolean;
  }): VisibleVectorStats {
    return this.getVectorCoverageStats({
      orgId: params.orgId,
      visibleRealmIds: params.ledgerRealmIds,
      visibleSeabedRealmIds: params.seabedRealmIds,
      model: params.model,
      dimensions: params.dimensions,
      includeHistorical: params.includeHistorical,
    });
  }

  getVectorCoverageStats(params: {
    orgId?: string;
    visibleRealmIds: string[];
    visibleSeabedRealmIds: string[];
    model?: string;
    dimensions?: number;
    includeHistorical?: boolean;
  }): VisibleVectorStats {
    if (
      params.visibleRealmIds.length === 0 &&
      params.visibleSeabedRealmIds.length === 0
    ) {
      return { eligible: 0, indexed: 0, pending: 0 };
    }
    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    if (params.orgId) {
      where.push(`f.org_id = ?`);
      sqlParams.push(params.orgId);
    }

    // Strict ledger vs seabed realm isolation (never union realm arrays)
    if (
      params.visibleRealmIds.length > 0 &&
      params.visibleSeabedRealmIds.length > 0
    ) {
      where.push(
        `((f.source_type IN ('record', 'distillation') AND f.realm_id IN (${placeholders(params.visibleRealmIds.length)})) OR (f.source_type = 'seabed' AND f.realm_id IN (${placeholders(params.visibleSeabedRealmIds.length)})))`,
      );
      sqlParams.push(...params.visibleRealmIds, ...params.visibleSeabedRealmIds);
    } else if (params.visibleRealmIds.length > 0) {
      where.push(
        `f.source_type IN ('record', 'distillation') AND f.realm_id IN (${placeholders(params.visibleRealmIds.length)})`,
      );
      sqlParams.push(...params.visibleRealmIds);
    } else {
      where.push(
        `f.source_type = 'seabed' AND f.realm_id IN (${placeholders(params.visibleSeabedRealmIds.length)})`,
      );
      sqlParams.push(...params.visibleSeabedRealmIds);
    }

    where.push(
      buildVectorFtsEligibilitySql("f", params.includeHistorical !== false),
    );

    const vecWhere: string[] = [];
    if (params.model) {
      vecWhere.push(`v.model = ?`);
      sqlParams.push(params.model);
    }
    if (
      typeof params.dimensions === "number" &&
      Number.isInteger(params.dimensions) &&
      params.dimensions > 0
    ) {
      vecWhere.push(`v.dims = ?`);
      sqlParams.push(params.dimensions);
    }
    const vecWhereClause =
      vecWhere.length > 0 ? `WHERE ${vecWhere.join(" AND ")}` : "";

    const row = this.db
      .prepare(
        `WITH visible_docs AS (
           SELECT f.item_id
           FROM fts_docs f
           WHERE ${where.join(" AND ")}
         )
         SELECT
           (SELECT COUNT(*) FROM visible_docs) AS eligible,
           (SELECT COUNT(DISTINCT v.item_id)
            FROM vec_embeddings v
            INNER JOIN visible_docs d ON d.item_id = v.item_id
            ${vecWhereClause}) AS indexed,
           (SELECT COUNT(*)
            FROM vec_pending p
            INNER JOIN visible_docs d ON d.item_id = p.item_id) AS pending`,
      )
      .get(...sqlParams) as
      | { eligible?: number; indexed?: number; pending?: number }
      | undefined;

    return {
      eligible: Number(row?.eligible ?? 0),
      indexed: Number(row?.indexed ?? 0),
      pending: Number(row?.pending ?? 0),
    };
  }

  updateVectorStatus(itemId: string, status: string): void {
    // Status lives solely in `fts_docs` (joined by `searchVectors`); only update `vec_pending`.
    this.db
      .prepare(`UPDATE vec_pending SET status = ? WHERE item_id = ?`)
      .run(status, itemId);
  }

  deleteVectorItem(itemId: string): void {
    this.transaction(() => {
      const info = this.resolveEntryRealmAndSourceType(itemId);
      this.db.prepare(`DELETE FROM vec_pending WHERE item_id = ?`).run(itemId);
      const res = this.db
        .prepare(`DELETE FROM vec_embeddings WHERE item_id = ?`)
        .run(itemId);
      if (Number(res.changes) > 0) {
        if (info) {
          if (info.sourceType === "seabed") {
            this.bumpVectorSeabedRev(info.realmId);
          } else if (info.sourceType === "record") {
            this.bumpVectorLedgerRev(info.realmId);
          }
        }
        this.bumpRetrievalRev();
      }
    });
  }

  listPendingVectors(
    limit = 200,
    offset = 0,
    options?: {
      readyBeforeIso?: string;
      maxAttempts?: number;
    },
  ): PendingVectorItem[] {
    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    if (options?.readyBeforeIso !== undefined) {
      where.push(`(retry_after IS NULL OR retry_after <= ?)`);
      sqlParams.push(options.readyBeforeIso);
    }
    if (options?.maxAttempts !== undefined) {
      where.push(`attempts < ?`);
      sqlParams.push(options.maxAttempts);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT rowid AS pending_rowid, * FROM vec_pending ${whereSql} ORDER BY queued_at ASC, item_id ASC LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPendingVectorRow(r));
  }

  searchVectors(params: {
    embedding: Float32Array;
    realmIds: string[];
    sourceTypes?: Array<"record" | "seabed" | "distillation">;
    includeSuperseded: boolean;
    recordKinds?: RecordKind[];
    seabedKinds?: SeabedKind[];
    allowedEntryIds?: string[];
    excludedItemIds?: string[];
    since?: string;
    until?: string;
    model?: string;
    limit: number;
  }): VectorMatch[] {
    if (
      !this.vecEnabled ||
      params.realmIds.length === 0 ||
      params.embedding.length === 0 ||
      params.limit <= 0
    ) {
      return [];
    }
    if (
      params.allowedEntryIds !== undefined &&
      params.allowedEntryIds.length === 0
    ) {
      return [];
    }

    const where: string[] = [
      `v.dims = ?`,
      `f.realm_id IN (${placeholders(params.realmIds.length)})`,
    ];
    const whereParams: SQLInputValue[] = [
      params.embedding.length,
      ...params.realmIds,
    ];

    if (params.model) {
      where.push(`v.model = ?`);
      whereParams.push(params.model);
    }
    if (params.sourceTypes && params.sourceTypes.length > 0) {
      where.push(
        `f.source_type IN (${placeholders(params.sourceTypes.length)})`,
      );
      whereParams.push(...params.sourceTypes);
    }
    where.push(buildVectorFtsEligibilitySql("f", params.includeSuperseded));

    const hasRecKinds = Boolean(
      params.recordKinds && params.recordKinds.length > 0,
    );
    const hasSeaKinds = Boolean(
      params.seabedKinds && params.seabedKinds.length > 0,
    );
    if (hasRecKinds && hasSeaKinds) {
      where.push(
        `((f.source_type = 'record' AND f.kind IN (${placeholders(params.recordKinds!.length)})) OR (f.source_type = 'seabed' AND f.kind IN (${placeholders(params.seabedKinds!.length)})))`,
      );
      whereParams.push(...params.recordKinds!, ...params.seabedKinds!);
    } else if (hasRecKinds) {
      where.push(
        `f.source_type = 'record' AND f.kind IN (${placeholders(params.recordKinds!.length)})`,
      );
      whereParams.push(...params.recordKinds!);
    } else if (hasSeaKinds) {
      where.push(
        `f.source_type = 'seabed' AND f.kind IN (${placeholders(params.seabedKinds!.length)})`,
      );
      whereParams.push(...params.seabedKinds!);
    }

    appendOccurredAtRangeFilter(
      where,
      whereParams,
      "f.occurred_at",
      params.since,
      params.until,
    );

    if (params.allowedEntryIds && params.allowedEntryIds.length > 0) {
      where.push(`f.item_id IN (SELECT value FROM json_each(?))`);
      whereParams.push(JSON.stringify(params.allowedEntryIds));
    }
    if (params.excludedItemIds && params.excludedItemIds.length > 0) {
      where.push(`f.item_id NOT IN (SELECT value FROM json_each(?))`);
      whereParams.push(JSON.stringify(params.excludedItemIds));
    }

    if (this.sqliteVecLoaded) {
      const rows = this.db
        .prepare(
          `SELECT f.item_id, f.source_type, f.realm_id, f.status,
                  MIN(vec_distance_L2(v.embedding, ?)) AS distance
           FROM vec_embeddings v
           INNER JOIN fts_docs f ON f.item_id = v.item_id
           WHERE ${where.join(" AND ")}
           GROUP BY f.item_id, f.source_type, f.realm_id, f.status
           ORDER BY distance ASC, f.item_id ASC
           LIMIT ?`,
        )
        .all(toVecBlob(params.embedding), ...whereParams, params.limit) as Array<
        Record<string, unknown>
      >;

      return rows.map((r) => ({
        itemId: String(r.item_id),
        sourceType: String(r.source_type) as VectorMatch["sourceType"],
        realmId: String(r.realm_id),
        status: String(r.status),
        distance: Number(r.distance),
      }));
    }

    // Portable JS Float32 L2 distance fallback: streaming `stmt.iterate()` ordered by
    // `v.item_id ASC` + bounded top-`limit` max-heap keeps peak RAM strictly O(limit).
    const queryUnit = normalizeL2(params.embedding);
    const compareMatch = (a: VectorMatch, b: VectorMatch): number =>
      a.distance - b.distance ||
      (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);

    // Binary max-heap where heap[0] is the WORST (largest by compareMatch) entry in top-K
    const heap: VectorMatch[] = [];
    const maxK = params.limit;
    const siftUp = (idx: number): void => {
      let i = idx;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (compareMatch(heap[i]!, heap[parent]!) > 0) {
          const tmp = heap[parent]!;
          heap[parent] = heap[i]!;
          heap[i] = tmp;
          i = parent;
        } else {
          break;
        }
      }
    };
    const siftDown = (idx: number): void => {
      let i = idx;
      const n = heap.length;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let worst = i;
        if (left < n && compareMatch(heap[left]!, heap[worst]!) > 0) {
          worst = left;
        }
        if (right < n && compareMatch(heap[right]!, heap[worst]!) > 0) {
          worst = right;
        }
        if (worst === i) break;
        const tmp = heap[i]!;
        heap[i] = heap[worst]!;
        heap[worst] = tmp;
        i = worst;
      }
    };
    const insertTopK = (candidate: VectorMatch): void => {
      if (heap.length < maxK) {
        heap.push(candidate);
        siftUp(heap.length - 1);
      } else if (compareMatch(candidate, heap[0]!) < 0) {
        heap[0] = candidate;
        siftDown(0);
      }
    };

    let curItemId: string | null = null;
    let curMinDist = Number.POSITIVE_INFINITY;
    let curSourceType: VectorMatch["sourceType"] = "record";
    let curRealmId = "";
    let curStatus = "";

    const flushCurrent = (): void => {
      if (curItemId !== null && Number.isFinite(curMinDist)) {
        insertTopK({
          itemId: curItemId,
          sourceType: curSourceType,
          realmId: curRealmId,
          status: curStatus,
          distance: curMinDist,
        });
      }
    };

    // Pin the exact ordered index + CROSS JOIN outer table `vec_embeddings` so SQLite NEVER
    // spills an O(N) `USE TEMP B-TREE FOR ORDER BY` sorter regardless of ANALYZE statistics.
    const vecIndexName = params.model
      ? "idx_vec_embeddings_model_item"
      : "sqlite_autoindex_vec_embeddings_1";
    const stmt = this.db.prepare(
      `SELECT f.item_id, f.source_type, f.realm_id, f.status, v.embedding
       FROM vec_embeddings v INDEXED BY ${vecIndexName}
       CROSS JOIN fts_docs f ON f.item_id = v.item_id
       WHERE ${where.join(" AND ")}
       ORDER BY v.item_id ASC`,
    );
    for (const r of stmt.iterate(...whereParams) as Iterable<
      Record<string, unknown>
    >) {
      const blob = r.embedding as Uint8Array;
      const dist = l2DistanceFloat32Blob(queryUnit, blob);
      if (dist === null) continue;
      const itemId = String(r.item_id);
      if (itemId !== curItemId) {
        flushCurrent();
        curItemId = itemId;
        curMinDist = dist;
        curSourceType = String(r.source_type) as VectorMatch["sourceType"];
        curRealmId = String(r.realm_id);
        curStatus = String(r.status);
      } else if (dist < curMinDist) {
        curMinDist = dist;
      }
    }
    flushCurrent();
    heap.sort(compareMatch);
    return heap;
  }

  clearVectorIndex(): void {
    this.transaction(() => {
      const affected = this.db
        .prepare(
          `SELECT DISTINCT f.realm_id, f.source_type
           FROM vec_embeddings v
           INNER JOIN fts_docs f ON f.item_id = v.item_id`,
        )
        .all() as Array<{ realm_id: string; source_type: string }>;
      const affectedRecs = this.db
        .prepare(
          `SELECT DISTINCT r.realm_id
           FROM vec_embeddings v
           INNER JOIN records r ON r.id = v.item_id`,
        )
        .all() as Array<{ realm_id: string }>;
      const affectedSeas = this.db
        .prepare(
          `SELECT DISTINCT s.realm_id
           FROM vec_embeddings v
           INNER JOIN seabed_entries s ON s.id = v.item_id`,
        )
        .all() as Array<{ realm_id: string }>;
      const affectedDists = this.db
        .prepare(
          `SELECT DISTINCT d.realm_id
           FROM vec_embeddings v
           INNER JOIN distillations d ON d.id = v.item_id`,
        )
        .all() as Array<{ realm_id: string }>;
      this.db.exec(`DELETE FROM vec_pending;`);
      this.db.exec(`DELETE FROM vec_embeddings;`);
      const vlRealms = new Set<string>();
      const vsRealms = new Set<string>();
      for (const row of affected) {
        if (String(row.source_type) === "seabed") {
          vsRealms.add(String(row.realm_id));
        } else if (String(row.source_type) === "record") {
          vlRealms.add(String(row.realm_id));
        }
      }
      for (const r of affectedRecs) vlRealms.add(String(r.realm_id));
      for (const s of affectedSeas) vsRealms.add(String(s.realm_id));
      for (const rid of vlRealms) this.bumpVectorLedgerRev(rid);
      for (const rid of vsRealms) this.bumpVectorSeabedRev(rid);
      this.bumpRetrievalRev();
    });
  }

  // ---- Immutable Entry Attachments & Pending Uploads (Migration v18) ----

  private mapPendingUpload(row: Record<string, unknown>): PendingUploadRecord {
    return {
      uploadId: String(row.upload_id),
      orgId: String(row.org_id),
      actorId: String(row.actor_id),
      boundRealmId: String(row.bound_realm_id),
      tmpKey: String(row.tmp_key),
      storageKey: String(row.storage_key),
      filename: String(row.filename),
      mime: String(row.mime),
      expectedBytes: Number(row.expected_bytes),
      declaredSha256: String(row.declared_sha256),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      consumedAt: row.consumed_at === null ? null : String(row.consumed_at),
      consumedEntryId:
        row.consumed_entry_id === null ? null : String(row.consumed_entry_id),
    };
  }

  private mapEntryBlob(row: Record<string, unknown>): EntryAttachmentRecord {
    const redactedAt = row.redacted_at === null ? null : String(row.redacted_at);
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      entryId: String(row.entry_id),
      ordinal: Number(row.ordinal),
      storageKey: String(row.storage_key),
      filename: String(row.filename),
      mime: String(row.mime),
      channel: String(row.channel) as AttachmentChannel,
      bytes: Number(row.bytes),
      sha256: String(row.sha256),
      companionText: String(row.companion_text),
      ...(redactedAt === null && row.body_text != null
        ? { bodyText: String(row.body_text) }
        : {}),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      redactedAt,
      purgedAt: row.purged_at === null ? null : String(row.purged_at),
    };
  }

  insertPendingUpload(row: PendingUploadRecord): void {
    this.db
      .prepare(
        `INSERT INTO pending_uploads (
           upload_id, org_id, actor_id, bound_realm_id, tmp_key, storage_key,
           filename, mime, expected_bytes, declared_sha256,
           created_at, expires_at, consumed_at, consumed_entry_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.uploadId,
        row.orgId,
        row.actorId,
        row.boundRealmId,
        row.tmpKey,
        row.storageKey,
        row.filename,
        row.mime,
        row.expectedBytes,
        row.declaredSha256,
        row.createdAt,
        row.expiresAt,
        row.consumedAt,
        row.consumedEntryId,
      );
  }

  getPendingUpload(uploadId: string): PendingUploadRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM pending_uploads WHERE upload_id = ?`)
      .get(uploadId) as Record<string, unknown> | undefined;
    return row ? this.mapPendingUpload(row) : null;
  }

  getActorUnconsumedUploadStats(
    orgId: string,
    actorId: string,
    nowIso: string,
  ): { count: number; totalBytes: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(expected_bytes), 0) AS total_bytes
         FROM pending_uploads
         WHERE org_id = ? AND actor_id = ? AND consumed_at IS NULL AND expires_at > ?`,
      )
      .get(orgId, actorId, nowIso) as
      | { cnt?: number; total_bytes?: number }
      | undefined;
    return {
      count: Number(row?.cnt ?? 0),
      totalBytes: Number(row?.total_bytes ?? 0),
    };
  }

  consumePendingUploadCas(params: {
    uploadId: string;
    orgId: string;
    actorId: string;
    boundRealmId: string;
    consumedAt: string;
    consumedEntryId: string;
    nowIso: string;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE pending_uploads
         SET consumed_at = ?, consumed_entry_id = ?, filename = '[CONSUMED]'
         WHERE upload_id = ?
           AND org_id = ?
           AND actor_id = ?
           AND bound_realm_id = ?
           AND consumed_at IS NULL
           AND expires_at > ?`,
      )
      .run(
        params.consumedAt,
        params.consumedEntryId,
        params.uploadId,
        params.orgId,
        params.actorId,
        params.boundRealmId,
        params.nowIso,
      );
    return Number(res.changes) === 1;
  }

  claimPendingUploadForCleanup(uploadId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE pending_uploads
         SET expires_at = '1970-01-01T00:00:00.000Z',
             filename = '[CLEANUP]'
         WHERE upload_id = ? AND consumed_at IS NULL`,
      )
      .run(uploadId);
    return Number(res.changes) === 1;
  }

  insertEntryBlob(row: EntryAttachmentRecord): void {
    this.db
      .prepare(
        `INSERT INTO entry_blobs (
           id, org_id, entry_id, ordinal, storage_key, filename, mime, channel,
           bytes, sha256, companion_text, body_text, created_by, created_at, redacted_at, purged_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.orgId,
        row.entryId,
        row.ordinal,
        row.storageKey,
        row.filename,
        row.mime,
        row.channel,
        row.bytes,
        row.sha256,
        row.companionText,
        row.bodyText ?? null,
        row.createdBy,
        row.createdAt,
        row.redactedAt,
        row.purgedAt,
      );
  }

  listEntryBlobsByEntryId(
    entryId: string,
    includeRedacted = false,
  ): EntryAttachmentRecord[] {
    const sql = includeRedacted
      ? `SELECT * FROM entry_blobs WHERE entry_id = ? ORDER BY ordinal ASC`
      : `SELECT * FROM entry_blobs WHERE entry_id = ? AND redacted_at IS NULL ORDER BY ordinal ASC`;
    const rows = this.db.prepare(sql).all(entryId) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapEntryBlob(r));
  }

  listEntryBlobsByEntryIds(
    entryIds: string[],
    includeRedactedOrOptions:
      | boolean
      | {
          includeRedacted?: boolean;
          includeBodyText?: boolean;
          attachmentIds?: string[];
        } = false,
  ): Map<string, EntryAttachmentRecord[]> {
    const out = new Map<string, EntryAttachmentRecord[]>();
    if (entryIds.length === 0) return out;
    const includeRedacted =
      typeof includeRedactedOrOptions === "boolean"
        ? includeRedactedOrOptions
        : Boolean(includeRedactedOrOptions?.includeRedacted);
    const includeBodyText =
      typeof includeRedactedOrOptions === "boolean"
        ? true
        : includeRedactedOrOptions?.includeBodyText !== false;
    const attachmentIds =
      typeof includeRedactedOrOptions === "boolean"
        ? undefined
        : includeRedactedOrOptions?.attachmentIds;
    const selectCols = includeBodyText
      ? `*`
      : `id, org_id, entry_id, ordinal, storage_key, filename, mime, channel, bytes, sha256, companion_text, created_by, created_at, redacted_at, purged_at`;
    const unique = Array.from(new Set(entryIds.filter(Boolean)));
    if (unique.length === 0) return out;
    let rows: Array<Record<string, unknown>>;
    if (attachmentIds !== undefined) {
      const uniqueAttIds = Array.from(new Set(attachmentIds.filter(Boolean)));
      if (uniqueAttIds.length === 0) return out;
      const sql = includeRedacted
        ? `SELECT ${selectCols} FROM entry_blobs WHERE entry_id IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?)) ORDER BY entry_id ASC, ordinal ASC`
        : `SELECT ${selectCols} FROM entry_blobs WHERE entry_id IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?)) AND redacted_at IS NULL ORDER BY entry_id ASC, ordinal ASC`;
      rows = this.db
        .prepare(sql)
        .all(JSON.stringify(unique), JSON.stringify(uniqueAttIds)) as Array<
        Record<string, unknown>
      >;
    } else {
      const sql = includeRedacted
        ? `SELECT ${selectCols} FROM entry_blobs WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id ASC, ordinal ASC`
        : `SELECT ${selectCols} FROM entry_blobs WHERE entry_id IN (SELECT value FROM json_each(?)) AND redacted_at IS NULL ORDER BY entry_id ASC, ordinal ASC`;
      rows = this.db.prepare(sql).all(JSON.stringify(unique)) as Array<
        Record<string, unknown>
      >;
    }
    for (const r of rows) {
      const mapped = this.mapEntryBlob(r);
      let list = out.get(mapped.entryId);
      if (!list) {
        list = [];
        out.set(mapped.entryId, list);
      }
      list.push(mapped);
    }
    return out;
  }

  listEntryBlobBodyTextSizesByEntryIds(entryIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (entryIds.length === 0) return out;
    const unique = Array.from(new Set(entryIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT entry_id, SUM(LENGTH(CAST(body_text AS BLOB))) AS body_bytes
         FROM entry_blobs
         WHERE entry_id IN (SELECT value FROM json_each(?))
           AND redacted_at IS NULL
           AND body_text IS NOT NULL
           AND body_text != ''
         GROUP BY entry_id`,
      )
      .all(JSON.stringify(unique)) as Array<{
      entry_id: string;
      body_bytes: number;
    }>;
    for (const r of rows) {
      const bytes = Number(r.body_bytes ?? 0);
      if (bytes > 0) {
        out.set(String(r.entry_id), bytes);
      }
    }
    return out;
  }

  countActiveAttachmentsByEntryIds(
    orgId: string,
    entryIds: string[],
  ): Map<string, number> {
    const out = new Map<string, number>();
    if (!orgId || entryIds.length === 0) return out;
    const unique = Array.from(
      new Set(entryIds.filter((id) => typeof id === "string" && id.length > 0)),
    );
    if (unique.length === 0) return out;
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(
          `SELECT entry_id, COUNT(*) AS cnt
           FROM entry_blobs
           WHERE org_id = ? AND redacted_at IS NULL AND entry_id IN (${placeholders(chunk.length)})
           GROUP BY entry_id`,
        )
        .all(orgId, ...chunk) as Array<{ entry_id: string; cnt: number }>;
      for (const r of rows) {
        const cnt = Number(r.cnt ?? 0);
        if (Number.isInteger(cnt) && cnt > 0) {
          out.set(String(r.entry_id), cnt);
        }
      }
    }
    return out;
  }

  getEntryBlobById(attId: string): EntryAttachmentRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM entry_blobs WHERE id = ?`)
      .get(attId) as Record<string, unknown> | undefined;
    return row ? this.mapEntryBlob(row) : null;
  }

  redactEntryBlobsForEntry(
    entryId: string,
    redactedAt: string,
  ): EntryAttachmentRecord[] {
    const existing = this.listEntryBlobsByEntryId(entryId, false);
    if (existing.length === 0) return [];
    this.db
      .prepare(
        `UPDATE entry_blobs
         SET companion_text = '[REDACTED]',
             filename = '[REDACTED]',
             body_text = NULL,
             redacted_at = ?
         WHERE entry_id = ? AND redacted_at IS NULL`,
      )
      .run(redactedAt, entryId);
    return existing.map((row) => {
      const cleaned: EntryAttachmentRecord = {
        ...row,
        filename: "[REDACTED]",
        companionText: "[REDACTED]",
        redactedAt,
      };
      delete cleaned.bodyText;
      return cleaned;
    });
  }

  markEntryBlobPurged(attId: string, purgedAt: string): void {
    this.db
      .prepare(
        `UPDATE entry_blobs SET purged_at = ? WHERE id = ? AND purged_at IS NULL`,
      )
      .run(purgedAt, attId);
  }

  listActiveEntryBlobsMissingBodyText(
    afterId = "",
    limit = 200,
  ): EntryAttachmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM entry_blobs
         WHERE body_text IS NULL
           AND redacted_at IS NULL
           AND purged_at IS NULL
           AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(afterId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEntryBlob(r));
  }

  listEntryIdsWithActiveBlobsMissingBodyText(
    afterEntryId = "",
    limit = 100,
  ): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT entry_id
         FROM entry_blobs
         WHERE body_text IS NULL
           AND redacted_at IS NULL
           AND purged_at IS NULL
           AND entry_id > ?
         ORDER BY entry_id ASC
         LIMIT ?`,
      )
      .all(afterEntryId, limit) as Array<{ entry_id: string }>;
    return rows.map((r) => String(r.entry_id));
  }

  listActiveEntryBlobsMissingBodyTextByEntryIds(
    entryIds: string[],
  ): Map<string, EntryAttachmentRecord[]> {
    const out = new Map<string, EntryAttachmentRecord[]>();
    const unique = Array.from(new Set(entryIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT *
         FROM entry_blobs
         WHERE entry_id IN (SELECT value FROM json_each(?))
           AND body_text IS NULL
           AND redacted_at IS NULL
           AND purged_at IS NULL
         ORDER BY entry_id ASC, ordinal ASC, id ASC`,
      )
      .all(JSON.stringify(unique)) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const mapped = this.mapEntryBlob(r);
      let list = out.get(mapped.entryId);
      if (!list) {
        list = [];
        out.set(mapped.entryId, list);
      }
      list.push(mapped);
    }
    return out;
  }

  updateEntryBlobBodyText(attId: string, bodyText: string | null): boolean {
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT entry_id FROM entry_blobs WHERE id = ? AND redacted_at IS NULL AND purged_at IS NULL`,
        )
        .get(attId) as { entry_id: string } | undefined;
      if (!existing) return false;
      const res = this.db
        .prepare(
          `UPDATE entry_blobs
           SET body_text = ?
           WHERE id = ? AND redacted_at IS NULL AND purged_at IS NULL`,
        )
        .run(bodyText, attId);
      if (Number(res.changes) !== 1) return false;
      this.bumpEntryLexicalRev(String(existing.entry_id));
      return true;
    });
  }

  updateEntryBlobBodyTextVerified(params: {
    blobId: string;
    entryId: string;
    expectedBytes: number;
    expectedSha256: string;
    bodyText: string;
    requireBodyTextNull?: boolean;
  }): boolean {
    return this.transaction(() => {
      const requireNull = params.requireBodyTextNull !== false;
      const row = this.db
        .prepare(
          `SELECT bytes, sha256, body_text, redacted_at, purged_at
           FROM entry_blobs
           WHERE id = ? AND entry_id = ?`,
        )
        .get(params.blobId, params.entryId) as
        | {
            bytes: number;
            sha256: string;
            body_text: string | null;
            redacted_at: string | null;
            purged_at: string | null;
          }
        | undefined;
      if (!row) return false;
      if (row.redacted_at !== null || row.purged_at !== null) return false;
      if (Number(row.bytes) !== params.expectedBytes) return false;
      if (String(row.sha256) !== params.expectedSha256) return false;
      if (requireNull && row.body_text !== null) return false;

      const res = this.db
        .prepare(
          `UPDATE entry_blobs
           SET body_text = ?
           WHERE id = ?
             AND entry_id = ?
             AND bytes = ?
             AND sha256 = ?
             AND redacted_at IS NULL
             AND purged_at IS NULL${requireNull ? " AND body_text IS NULL" : ""}`,
        )
        .run(
          params.bodyText,
          params.blobId,
          params.entryId,
          params.expectedBytes,
          params.expectedSha256,
        );
      if (Number(res.changes) !== 1) return false;
      this.bumpEntryLexicalRev(params.entryId);
      return true;
    });
  }

  countActiveEntryBlobs(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM entry_blobs WHERE redacted_at IS NULL`,
      )
      .get() as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  listUnpurgedRedactedEntryBlobs(
    limit = 100,
    after?: { redactedAt: string; id: string },
    order: "asc" | "desc" = "asc",
  ): EntryAttachmentRecord[] {
    const isDesc = order === "desc";
    const rows = after
      ? (this.db
          .prepare(
            isDesc
              ? `SELECT * FROM entry_blobs
                 WHERE redacted_at IS NOT NULL
                   AND purged_at IS NULL
                   AND (redacted_at < ? OR (redacted_at = ? AND id < ?))
                 ORDER BY redacted_at DESC, id DESC
                 LIMIT ?`
              : `SELECT * FROM entry_blobs
                 WHERE redacted_at IS NOT NULL
                   AND purged_at IS NULL
                   AND (redacted_at > ? OR (redacted_at = ? AND id > ?))
                 ORDER BY redacted_at ASC, id ASC
                 LIMIT ?`,
          )
          .all(after.redactedAt, after.redactedAt, after.id, limit) as Array<
          Record<string, unknown>
        >)
      : (this.db
          .prepare(
            isDesc
              ? `SELECT * FROM entry_blobs
                 WHERE redacted_at IS NOT NULL AND purged_at IS NULL
                 ORDER BY redacted_at DESC, id DESC
                 LIMIT ?`
              : `SELECT * FROM entry_blobs
                 WHERE redacted_at IS NOT NULL AND purged_at IS NULL
                 ORDER BY redacted_at ASC, id ASC
                 LIMIT ?`,
          )
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapEntryBlob(r));
  }

  listExpiredPendingUploads(
    cutoffIso: string,
    limit = 100,
    after?: { expiresAt: string; uploadId: string },
    order: "asc" | "desc" = "asc",
  ): PendingUploadRecord[] {
    const isDesc = order === "desc";
    const rows = after
      ? (this.db
          .prepare(
            isDesc
              ? `SELECT * FROM pending_uploads
                 WHERE expires_at <= ?
                   AND (expires_at < ? OR (expires_at = ? AND upload_id < ?))
                 ORDER BY expires_at DESC, upload_id DESC
                 LIMIT ?`
              : `SELECT * FROM pending_uploads
                 WHERE expires_at <= ?
                   AND (expires_at > ? OR (expires_at = ? AND upload_id > ?))
                 ORDER BY expires_at ASC, upload_id ASC
                 LIMIT ?`,
          )
          .all(
            cutoffIso,
            after.expiresAt,
            after.expiresAt,
            after.uploadId,
            limit,
          ) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            isDesc
              ? `SELECT * FROM pending_uploads
                 WHERE expires_at <= ?
                 ORDER BY expires_at DESC, upload_id DESC
                 LIMIT ?`
              : `SELECT * FROM pending_uploads
                 WHERE expires_at <= ?
                 ORDER BY expires_at ASC, upload_id ASC
                 LIMIT ?`,
          )
          .all(cutoffIso, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapPendingUpload(r));
  }

  deletePendingUpload(uploadId: string, requireUnconsumed = false): boolean {
    const sql = requireUnconsumed
      ? `DELETE FROM pending_uploads WHERE upload_id = ? AND consumed_at IS NULL`
      : `DELETE FROM pending_uploads WHERE upload_id = ?`;
    const res = this.db.prepare(sql).run(uploadId);
    return Number(res.changes) === 1;
  }

  getStorageBloatStats(): import("../types.js").StorageBloatStats {
    const recRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS bytes FROM records`,
      )
      .get() as { cnt?: number; bytes?: number } | undefined;
    const vpRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS bytes FROM vec_pending`,
      )
      .get() as { cnt?: number; bytes?: number } | undefined;
    return {
      recordsCount: Number(recRow?.cnt ?? 0),
      recordsPayloadBytes: Number(recRow?.bytes ?? 0),
      vecPendingCount: Number(vpRow?.cnt ?? 0),
      vecPendingTextBytes: Number(vpRow?.bytes ?? 0),
    };
  }
}
