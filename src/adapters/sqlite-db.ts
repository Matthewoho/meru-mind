import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { normalizeAlias } from "../format/inactive-badges.js";
import {
  parseStrictSqlCompatibleIsoMs,
  RECENT_PROPOSAL_WINDOW_DAYS,
} from "../engine/proposals.js";
import { isStandardObjectIdRef } from "../engine/refs.js";
import { buildRecordFtsBody } from "../format/snippet.js";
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
  UnifiedEntryRef,
  UnifiedFtsSearchParams,
  UnifiedFtsSearchResult,
  VectorMatch,
} from "../ports.js";
import { sanitizeDisplayName } from "../server/tokens.js";
import {
  validateWorkBindingConfig,
  type WorkBindingRecord,
} from "../work/provider.js";
import {
  isRuleAsset,
  MindError,
  RULE_SUBTYPE_METHODOLOGY,
  type ActorRecord,
  type ActorRole,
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
  type RedactedBlocklistEntry,
  type ResourceTag,
  type ResourceTagSummary,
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
  type ParsedSearchQuery,
  type SearchConcept,
};

export interface SqliteDbOptions {
  dbPath: string;
  vectorDimensions?: number;
  enableVector?: boolean;
}

export const CURRENT_SCHEMA_VERSION = 18;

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

function sleepSyncMs(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function isSqliteBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

export class SqliteDb implements DbPort {
  private readonly rawDb: DatabaseSync;
  readonly dbPath: string;
  private readonly db: {
    prepare: DatabaseSync["prepare"];
    exec: DatabaseSync["exec"];
    close: DatabaseSync["close"];
  };
  readonly vecEnabled: boolean;
  readonly vectorDimensions: number;
  private inTransaction = false;
  private inReadTransaction = false;
  private queryCount = 0;
  private ftsQueryCount = 0;
  private ftsProbeDb: DatabaseSync | null = null;
  private ftsProbeInsertStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private ftsProbeMatchStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  private pendingCommitEvents: ChangeCommittedEvent[] = [];
  private readonly changeCommittedListeners = new Set<
    (events: ChangeCommittedEvent[]) => void
  >();

  constructor(options: SqliteDbOptions) {
    this.dbPath = options.dbPath;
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

    if (options.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }

    const wantVec = options.enableVector ?? true;
    const rawDb = new DatabaseSync(options.dbPath, {
      allowExtension: wantVec,
    });
    this.rawDb = rawDb;
    // Register deterministic Unicode-aware normalizer matching TS `normalizeObjectTagKey`
    // (SQLite's built-in LOWER() is ASCII-only).
    this.rawDb.function(
      "unicode_lower",
      { deterministic: true },
      (v: SQLInputValue) =>
        v == null ? null : String(v).trim().normalize("NFC").toLowerCase(),
    );
    registerMeruIsoMsFunction(this.rawDb);
    const self = this;
    this.db = {
      prepare(sql: string) {
        const stmt = rawDb.prepare(sql);
        const origGet = stmt.get.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        const origRun = stmt.run.bind(stmt);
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
        stmt.run = ((...args: SQLInputValue[]) => {
          self.queryCount += 1;
          return origRun(...args);
        }) as typeof stmt.run;
        return stmt;
      },
      exec(sql: string) {
        return rawDb.exec(sql);
      },
      close() {
        return rawDb.close();
      },
    };

    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    this.execPragmaWithBusyRetry("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA secure_delete = ON;");

    let loadedVec = false;
    if (wantVec) {
      try {
        sqliteVec.load(this.rawDb);
        loadedVec = true;
      } catch {
        loadedVec = false;
      }
    }
    this.vecEnabled = loadedVec;
    this.initSchema();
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

  private createVecItemsTable(): void {
    if (!this.vecEnabled) return;
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_items USING vec0(
        item_id TEXT PRIMARY KEY,
        realm_id TEXT PARTITION KEY,
        status TEXT,
        source_type TEXT,
        embedding FLOAT[${this.vectorDimensions}]
      );
    `);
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
   * Creates an atomic, self-contained SQLite backup snapshot using VACUUM INTO.
   * Safe to run while WAL readers are active; never copies transient -wal/-shm files.
   */
  vacuumInto(destPath: string): void {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    const escaped = resolved.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}';`);
  }

  private maybeBackupBeforeMigration(latestVersion: number): void {
    if (this.dbPath === ":memory:") return;
    try {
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
        if (fs.existsSync(backupDir)) {
          const existing = fs
            .readdirSync(backupDir)
            .find((name) => name.startsWith(prefix) && name.endsWith(".sqlite"));
          if (existing) return;
        }
        const suffix = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
        const backupPath = path.join(backupDir, `${prefix}${suffix}.sqlite`);
        this.vacuumInto(backupPath);
      }
    } catch {
      // Never block opening an older DB if backup dir is read-only; migration transaction still protects integrity
    }
  }

  private initSchema(): void {
    this.assertMinSqliteVersion(3, 43);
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

        this.createVecItemsTable();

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

      if (this.vecEnabled && !this.tableExists("vec_items")) {
        this.createVecItemsTable();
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

  close(): void {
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
         (id, org_id, realm_id, topic_id, kind, author_id, author_kind, author_family, text, blob_sha256, source_ref, metadata_json, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        entry.createdAt,
      );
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
         (id, org_id, realm_id, thing_id, kind, ext_kind, status, supersedes_id, supersedes_ids_json, superseded_by_id, author_id, author_kind, author_family, confirmed_by_human, about_explicit_none, title, payload_json, refs_json, external_ref, source_ref, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
             WHERE id = ? AND org_id = ? AND status = 'active' AND superseded_by_id IS NULL`,
          )
          .run(newId, oldId, orgId)
      : this.db
          .prepare(
            `UPDATE records
             SET superseded_by_id = ?, status = 'superseded'
             WHERE id = ? AND status = 'active' AND superseded_by_id IS NULL`,
          )
          .run(newId, oldId);
    return Number(res.changes) === 1;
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
          `SELECT id, realm_id, source_ref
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
      }>;
      for (const s of seaRows) {
        out.push({
          sourceRef: String(s.source_ref),
          realmId: String(s.realm_id),
          layer: "seabed",
          entryId: String(s.id),
          status: "evidence",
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
        ? `status IN ('active', 'superseded')`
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
        `status IN ('active', 'superseded')`,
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

  // ---- Redaction & Blocklist ----

  redactRecordRow(params: {
    id: string;
    redactedAt: string;
    redactedBy: string;
    redactedReason: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE records
         SET status = 'retracted',
             title = '[REDACTED]',
             payload_json = '{}',
             external_ref = NULL,
             source_ref = NULL,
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
    return Number(res.changes) > 0;
  }

  redactSeabedRow(params: {
    id: string;
    redactedAt: string;
    redactedBy: string;
    redactedReason: string | null;
  }): boolean {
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
    return Number(res.changes) > 0;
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
    const rows = this.db
      .prepare(
        `SELECT * FROM distillations
         WHERE EXISTS (
           SELECT 1 FROM json_each(distillations.source_ids_json)
           WHERE json_each.value = ?
         )
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sourceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDistillation(r));
  }

  findRecordsReferencingEntry(input: {
    orgId: string;
    targetId: string;
    ledgerRealmIds: string[];
    includeSuperseded: boolean;
    excludeSensitivities: Sensitivity[];
  }): LedgerRecord[] {
    if (!input.targetId || input.ledgerRealmIds.length === 0) return [];
    const where: string[] = [
      `r.org_id = ?`,
      `r.realm_id IN (${placeholders(input.ledgerRealmIds.length)})`,
      `r.redacted_at IS NULL`,
      input.includeSuperseded
        ? `r.status IN ('active', 'superseded')`
        : `r.status = 'active'`,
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
    this.db
      .prepare(
        `INSERT OR REPLACE INTO redacted_blocklist
         (org_id, source_ref, content_sha256, reason, redacted_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        entry.orgId,
        entry.sourceRef,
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
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM redacted_blocklist
         WHERE org_id = ? AND source_ref = ? AND content_sha256 = ?
         LIMIT 1`,
      )
      .get(orgId, sourceRef, contentSha256) as { ok: number } | undefined;
    return Boolean(row);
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
    if (row.payload_json) {
      try {
        const parsed = JSON.parse(String(row.payload_json)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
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

    return {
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
    const where: string[] = [
      `org_id = ?`,
      `LOWER(kind) = LOWER(?)`,
      `LOWER(name) = LOWER(?)`,
    ];
    const params: SQLInputValue[] = [orgId, kind, name];
    if (realmIds && realmIds.length > 0) {
      where.push(`realm_id IN (${placeholders(realmIds.length)})`);
      params.push(...realmIds);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM objects WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObject(r));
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
    const res = this.db
      .prepare(`UPDATE objects SET parent_object_id = ? WHERE id = ?`)
      .run(parentObjectId, id);
    return Number(res.changes) > 0;
  }

  updateObjectScope(id: string, scope: string | null): boolean {
    const res = this.db
      .prepare(`UPDATE objects SET scope = ? WHERE id = ?`)
      .run(scope, id);
    return Number(res.changes) > 0;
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
    return Number(res.changes) > 0;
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
  }

  deleteObjectAlias(objectId: string, aliasNorm: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM object_aliases WHERE object_id = ? AND alias_norm = ?`,
      )
      .run(objectId, aliasNorm);
    return Number(res.changes) > 0;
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
    const res = this.db.prepare(`DELETE FROM objects WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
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
      this.db
        .prepare(
          `INSERT OR IGNORE INTO entry_objects (entry_id, org_id, object_id)
           VALUES (?, ?, ?)`,
        )
        .run(link.entryId, link.orgId, link.objectId);
      this.db
        .prepare(
          `UPDATE records
           SET about_explicit_none = 0
           WHERE id = ? AND about_explicit_none != 0`,
        )
        .run(link.entryId);
    });
  }

  deleteEntryObject(entryId: string, objectId: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM entry_objects WHERE entry_id = ? AND object_id = ?`,
      )
      .run(entryId, objectId);
    return Number(res.changes) > 0;
  }

  deleteEntryObjectsByEntry(entryId: string): number {
    const res = this.db
      .prepare(`DELETE FROM entry_objects WHERE entry_id = ?`)
      .run(entryId);
    return Number(res.changes);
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
    this.db
      .prepare(
        `INSERT OR IGNORE INTO resource_tags (entry_id, org_id, tag)
         VALUES (?, ?, ?)`,
      )
      .run(tag.entryId, tag.orgId, tag.tag);
  }

  deleteResourceTag(entryId: string, tag: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM resource_tags WHERE entry_id = ? AND tag = ?`)
      .run(entryId, tag);
    return Number(res.changes) > 0;
  }

  deleteResourceTagsByEntry(entryId: string): number {
    const res = this.db
      .prepare(`DELETE FROM resource_tags WHERE entry_id = ?`)
      .run(entryId);
    return Number(res.changes);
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
        meta.relPath,
        meta.sha256,
        meta.version,
        meta.updatedBy,
        meta.updatedAt,
      );
  }

  getDriveFileMeta(realmId: string, relPath: string): DriveFileMeta | null {
    const row = this.db
      .prepare(
        `SELECT * FROM drive_files WHERE realm_id = ? AND rel_path = ?`,
      )
      .get(realmId, relPath) as Record<string, unknown> | undefined;
    return row ? this.mapDriveMeta(row) : null;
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
   * records/seabed_entries, fts_docs, vec_pending, vec_items (delete + re-insert), and idempotency_keys.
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
    if (this.vecEnabled) {
      const row = this.db
        .prepare(
          `SELECT status, source_type, embedding FROM vec_items WHERE item_id = ?`,
        )
        .get(params.entryId) as
        | { status: string; source_type: string; embedding: Uint8Array }
        | undefined;
      if (row) {
        this.db
          .prepare(`DELETE FROM vec_items WHERE item_id = ?`)
          .run(params.entryId);
        this.db
          .prepare(
            `INSERT INTO vec_items (item_id, realm_id, status, source_type, embedding)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            params.entryId,
            params.newRealmId,
            row.status,
            row.source_type,
            row.embedding,
          );
      }
    }
    this.db
      .prepare(
        `UPDATE idempotency_keys
         SET realm_id = ?
         WHERE org_id = ? AND target_table = ? AND target_id = ?`,
      )
      .run(params.newRealmId, params.orgId, params.targetTable, params.entryId);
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
    this.transaction(() => {
      const existing = this.db
        .prepare(`SELECT docid FROM fts_docs WHERE item_id = ?`)
        .get(item.itemId) as { docid: number } | undefined;
      if (existing) {
        this.db
          .prepare(`DELETE FROM fts_index WHERE rowid = ?`)
          .run(existing.docid);
        this.db
          .prepare(`DELETE FROM fts_docs WHERE docid = ?`)
          .run(existing.docid);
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
    });
  }

  updateFtsStatus(itemId: string, status: string): void {
    this.db
      .prepare(`UPDATE fts_docs SET status = ? WHERE item_id = ?`)
      .run(status, itemId);
  }

  deleteFtsItem(itemId: string): void {
    this.transaction(() => {
      const existing = this.db
        .prepare(`SELECT docid FROM fts_docs WHERE item_id = ?`)
        .get(itemId) as { docid: number } | undefined;
      if (!existing) return;
      this.db
        .prepare(`DELETE FROM fts_index WHERE rowid = ?`)
        .run(existing.docid);
      this.db
        .prepare(`DELETE FROM fts_docs WHERE docid = ?`)
        .run(existing.docid);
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
        `SELECT d.item_id, d.source_type, d.realm_id, d.status, bm25(fts_index) AS rank
         FROM fts_index
         CROSS JOIN fts_docs d ON d.docid = fts_index.rowid
         WHERE ${where.join(" AND ")}
         ORDER BY rank ASC, d.item_id ASC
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

    if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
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

    const sql = `
      WITH m AS MATERIALIZED (
        SELECT d.item_id, d.source_type, d.realm_id, d.status, bm25(fts_index) AS rank
        FROM fts_index
        CROSS JOIN fts_docs d ON d.docid = fts_index.rowid
        WHERE ${where.join(" AND ")}
      )
      SELECT item_id, source_type, realm_id, status, rank,
             (SELECT COUNT(*) FROM m) AS total
      FROM (
        SELECT m.*,
               ROW_NUMBER() OVER (
                 PARTITION BY CASE WHEN source_type = 'seabed' THEN 1 ELSE 0 END
                 ORDER BY rank ASC, item_id ASC
               ) AS rn
        FROM m
      )
      WHERE rn <= ?
      ORDER BY rank ASC, item_id ASC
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

    if (!params.includeSuperseded) {
      where.push(`d.status IN ('active', 'evidence')`);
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
      this.db.exec(`INSERT INTO fts_index(fts_index) VALUES('delete-all');`);
      this.db.exec(`DELETE FROM fts_docs;`);
    });
  }

  // ---- Rebuildable sqlite-vec Index ----

  upsertVectorItem(item: {
    itemId: string;
    sourceType: "record" | "seabed" | "distillation";
    realmId: string;
    status: string;
    embedding: Float32Array;
  }): void {
    if (!this.vecEnabled) return;
    if (item.embedding.length !== this.vectorDimensions) {
      throw new MindError(
        "INVALID_INPUT",
        `Embedding dimension mismatch: expected ${this.vectorDimensions}, got ${item.embedding.length}`,
      );
    }
    this.db.prepare(`DELETE FROM vec_items WHERE item_id = ?`).run(item.itemId);
    this.db
      .prepare(
        `INSERT INTO vec_items (item_id, realm_id, status, source_type, embedding)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        item.itemId,
        item.realmId,
        item.status,
        item.sourceType,
        toVecBlob(item.embedding),
      );
    this.db
      .prepare(`DELETE FROM vec_pending WHERE item_id = ?`)
      .run(item.itemId);
  }

  markVectorPending(item: PendingVectorItem): void {
    const queuedAt = item.queuedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO vec_pending (item_id, source_type, org_id, realm_id, status, text, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           source_type = excluded.source_type,
           org_id = excluded.org_id,
           realm_id = excluded.realm_id,
           status = excluded.status,
           text = excluded.text,
           queued_at = excluded.queued_at`,
      )
      .run(
        item.itemId,
        item.sourceType,
        item.orgId,
        item.realmId,
        item.status,
        item.text,
        queuedAt,
      );
  }

  getPendingVector(itemId: string): PendingVectorItem | null {
    const row = this.db
      .prepare(`SELECT * FROM vec_pending WHERE item_id = ?`)
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      itemId: String(row.item_id),
      sourceType: String(row.source_type) as PendingVectorItem["sourceType"],
      orgId: String(row.org_id),
      realmId: String(row.realm_id),
      status: String(row.status),
      text: String(row.text),
      queuedAt: String(row.queued_at),
    };
  }

  deletePendingVector(itemId: string): void {
    this.db.prepare(`DELETE FROM vec_pending WHERE item_id = ?`).run(itemId);
  }

  countPendingVectors(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM vec_pending`)
      .get() as { c: number };
    return Number(row.c);
  }

  updateVectorStatus(itemId: string, status: string): void {
    this.db
      .prepare(`UPDATE vec_pending SET status = ? WHERE item_id = ?`)
      .run(status, itemId);

    if (!this.vecEnabled) return;
    const row = this.db
      .prepare(
        `SELECT realm_id, source_type, embedding FROM vec_items WHERE item_id = ?`,
      )
      .get(itemId) as
      | { realm_id: string; source_type: string; embedding: Uint8Array }
      | undefined;
    if (!row) return;

    this.db.prepare(`DELETE FROM vec_items WHERE item_id = ?`).run(itemId);
    this.db
      .prepare(
        `INSERT INTO vec_items (item_id, realm_id, status, source_type, embedding)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(itemId, row.realm_id, status, row.source_type, row.embedding);
  }

  deleteVectorItem(itemId: string): void {
    this.db.prepare(`DELETE FROM vec_pending WHERE item_id = ?`).run(itemId);
    if (this.vecEnabled) {
      this.db.prepare(`DELETE FROM vec_items WHERE item_id = ?`).run(itemId);
    }
  }

  listPendingVectors(limit = 200, offset = 0): PendingVectorItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM vec_pending ORDER BY queued_at ASC, item_id ASC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      itemId: String(r.item_id),
      sourceType: String(r.source_type) as PendingVectorItem["sourceType"],
      orgId: String(r.org_id),
      realmId: String(r.realm_id),
      status: String(r.status),
      text: String(r.text),
      queuedAt: String(r.queued_at),
    }));
  }

  searchVectors(params: {
    embedding: Float32Array;
    realmIds: string[];
    sourceTypes?: Array<"record" | "seabed" | "distillation">;
    includeSuperseded: boolean;
    limit: number;
  }): VectorMatch[] {
    if (!this.vecEnabled || params.realmIds.length === 0) return [];
    if (params.embedding.length !== this.vectorDimensions) {
      throw new MindError(
        "INVALID_INPUT",
        `Query embedding dimension mismatch: expected ${this.vectorDimensions}, got ${params.embedding.length}`,
      );
    }

    // Partition-key + status + source_type pre-filter ensures hidden siblings,
    // hidden descendant seabed, and superseded records are excluded at the vec0
    // index scan level before Top-K selection.
    const where: string[] = [
      `embedding MATCH ?`,
      `k = ?`,
      `realm_id IN (${placeholders(params.realmIds.length)})`,
    ];
    const sqlParams: SQLInputValue[] = [
      toVecBlob(params.embedding),
      params.limit,
      ...params.realmIds,
    ];
    if (params.sourceTypes && params.sourceTypes.length > 0) {
      where.push(`source_type IN (${placeholders(params.sourceTypes.length)})`);
      sqlParams.push(...params.sourceTypes);
    }
    if (!params.includeSuperseded) {
      where.push(`status IN ('active', 'evidence')`);
    }

    const rows = this.db
      .prepare(
        `SELECT item_id, source_type, realm_id, status, distance
         FROM vec_items
         WHERE ${where.join(" AND ")}`,
      )
      .all(...sqlParams) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      itemId: String(r.item_id),
      sourceType: String(r.source_type) as VectorMatch["sourceType"],
      realmId: String(r.realm_id),
      status: String(r.status),
      distance: Number(r.distance),
    }));
  }

  clearVectorIndex(): void {
    this.db.exec(`DELETE FROM vec_pending;`);
    if (this.vecEnabled) {
      this.db.exec(`DELETE FROM vec_items;`);
    }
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
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      redactedAt: row.redacted_at === null ? null : String(row.redacted_at),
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
           bytes, sha256, companion_text, created_by, created_at, redacted_at, purged_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    includeRedacted = false,
  ): Map<string, EntryAttachmentRecord[]> {
    const out = new Map<string, EntryAttachmentRecord[]>();
    if (entryIds.length === 0) return out;
    const unique = Array.from(new Set(entryIds));
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const sql = includeRedacted
        ? `SELECT * FROM entry_blobs WHERE entry_id IN (${placeholders(chunk.length)}) ORDER BY entry_id ASC, ordinal ASC`
        : `SELECT * FROM entry_blobs WHERE entry_id IN (${placeholders(chunk.length)}) AND redacted_at IS NULL ORDER BY entry_id ASC, ordinal ASC`;
      const rows = this.db.prepare(sql).all(...chunk) as Array<
        Record<string, unknown>
      >;
      for (const r of rows) {
        const mapped = this.mapEntryBlob(r);
        let list = out.get(mapped.entryId);
        if (!list) {
          list = [];
          out.set(mapped.entryId, list);
        }
        list.push(mapped);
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
             redacted_at = ?
         WHERE entry_id = ? AND redacted_at IS NULL`,
      )
      .run(redactedAt, entryId);
    return existing.map((row) => ({
      ...row,
      filename: "[REDACTED]",
      companionText: "[REDACTED]",
      redactedAt,
    }));
  }

  markEntryBlobPurged(attId: string, purgedAt: string): void {
    this.db
      .prepare(
        `UPDATE entry_blobs SET purged_at = ? WHERE id = ? AND purged_at IS NULL`,
      )
      .run(purgedAt, attId);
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
