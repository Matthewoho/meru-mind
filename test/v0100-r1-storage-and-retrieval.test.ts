import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSignedAttachmentAdapter } from "../src/adapters/attachment-local.js";
import {
  EmbeddingTransientError,
  OpenAICompatibleEmbedder,
} from "../src/adapters/embedder.js";
import {
  ensureDirDurable,
  fsyncParentChainAfterPublish,
  migrateV18StoreOffline,
  recordRestoreVerificationOnRawDb,
} from "../src/adapters/sqlite-db.js";
import { detachBoundedString } from "../src/engine/sea.js";
import {
  acquireServeWriterLock,
  assertNoLiveServeLock,
  readLiveServeLock,
} from "../src/server/writer-lock.js";
import {
  SqliteDb,
  computeRecordContentSha256,
  createBackupBundle,
  createMindEngine,
  formatSearchMarkdown,
  MindError,
  startMindServer,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openDbs: SqliteDb[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const base = (() => {
    try {
      return fs.realpathSync(os.tmpdir());
    } catch {
      return os.tmpdir();
    }
  })();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBot: Actor = { id: "agent-r1", kind: "agent", family: "gemini" };

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function seedAndDowngradeToV18(homeDir: string): Promise<{
  dbPath: string;
  orgId: string;
  rootRealmId: string;
  recId: string;
  seaId: string;
}> {
  const dbPath = path.join(homeDir, "mind.sqlite");
  const seed = await createMindEngine({
    homeDir,
    vectorDimensions: 4,
    enableVector: true,
  });
  const { org, rootRealm } = seed.ledger.createOrg({
    name: "V18FixtureOrg",
    policy: "open",
  });
  const sea = await seed.ledger.captureSeabed({
    actor: humanAlice,
    viewerRealmId: rootRealm.id,
    kind: "evidence",
    text: "Legacy v18 seabed evidence",
    sourceRef: "pka:v18/evidence.md",
  });
  const rec = await seed.ledger.appendRecord({
    actor: humanAlice,
    viewerRealmId: rootRealm.id,
    kind: "decision",
    appliesWhen: "When running v18 fixture",
    title: "Legacy v18 decision",
    payload: { body: "Must survive v18->v19 migration cleanly." },
    refs: [sea.id],
  });
  await seed.close();

  const raw = new DatabaseSync(dbPath, { allowExtension: true });
  sqliteVec.load(raw);
  try {
    raw.exec(`
      DROP TABLE IF EXISTS vec_embeddings;
      DROP INDEX IF EXISTS idx_seabed_live_ls;
      ALTER TABLE records DROP COLUMN applies_when;
      ALTER TABLE records DROP COLUMN retired_by_id;
      ALTER TABLE seabed_entries DROP COLUMN archived_at;
      ALTER TABLE entry_blobs DROP COLUMN body_text;
      ALTER TABLE vec_pending DROP COLUMN attempts;
      ALTER TABLE vec_pending DROP COLUMN retry_after;
      ALTER TABLE vec_pending DROP COLUMN last_error;
      CREATE INDEX idx_seabed_live_ls ON seabed_entries(
        realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, redacted_at
      ) WHERE redacted_at IS NULL AND sensitivity != 'secret';
      DELETE FROM vec_pending;
      DELETE FROM meta WHERE key = 'vec_pending_seq';
      DELETE FROM schema_migrations WHERE version >= 19;
      CREATE VIRTUAL TABLE vec_items USING vec0(
        item_id TEXT PRIMARY KEY,
        realm_id TEXT PARTITION KEY,
        status TEXT,
        source_type TEXT,
        embedding FLOAT[4]
      );
    `);
    const unnormalizedVec = new Float32Array([3, 4, 0, 0]);
    raw
      .prepare(
        `INSERT INTO vec_items (item_id, realm_id, status, source_type, embedding)
         VALUES (?, ?, 'active', 'record', ?)`,
      )
      .run(
        rec.id,
        rootRealm.id,
        new Uint8Array(
          unnormalizedVec.buffer,
          unnormalizedVec.byteOffset,
          unnormalizedVec.byteLength,
        ),
      );
  } finally {
    raw.close();
  }

  return {
    dbPath,
    orgId: org.id,
    rootRealmId: rootRealm.id,
    recId: rec.id,
    seaId: sea.id,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    const eng = openEngines.pop()!;
    await eng.close().catch(() => {});
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    const restorePerms = (p: string) => {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) return;
        if (st.isDirectory()) {
          fs.chmodSync(p, 0o700);
          for (const name of fs.readdirSync(p)) {
            restorePerms(path.join(p, name));
          }
        } else if (st.isFile()) {
          fs.chmodSync(p, 0o600);
        }
      } catch {
        // ignore cleanup chmod error
      }
    };
    restorePerms(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.10.0 Cycle 1 R1 — Storage, Migration, Retrieval, Streaming Attachments, Cursors & Vector Sync", () => {
  it("1. [A-P0-1] vacuumInto refuses active DB/WAL/SHM (including via symlinks), stages+fsyncs atomically, and never unlinks target before VACUUM succeeds", async () => {
    const homeDir = makeTempDir("meru-r1-vacuum-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({ name: "VacOrg" });
    const rec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Critical live record",
      payload: { body: "Must survive hostile vacuumInto attempts." },
    });

    const dbPath = path.join(homeDir, "mind.sqlite");
    const symlinkToDb = path.join(homeDir, "alias-to-db.sqlite");
    const symlinkToWal = path.join(homeDir, "alias-to-wal.sqlite");
    fs.symlinkSync(dbPath, symlinkToDb);
    fs.symlinkSync(`${dbPath}-wal`, symlinkToWal);

    for (const hostileDest of [
      dbPath,
      `${dbPath}-wal`,
      `${dbPath}-shm`,
      symlinkToDb,
      symlinkToWal,
      homeDir,
    ]) {
      expect(() => engine.db.vacuumInto(hostileDest)).toThrow(MindError);
    }

    // Active DB must remain completely intact and readable
    expect(engine.db.getRecord(rec.id)?.title).toBe("Critical live record");

    // Normal atomic publish into a safe path succeeds and leaves zero staging files behind
    const safeOut = path.join(homeDir, "snapshots", "snap.sqlite");
    engine.db.vacuumInto(safeOut);
    expect(fs.existsSync(safeOut)).toBe(true);
    const leftStaging = fs
      .readdirSync(path.dirname(safeOut))
      .filter((f) => f.startsWith(".meru-vacuum-"));
    expect(leftStaging).toHaveLength(0);

    // noOverwrite refuses to overwrite an existing destination without clobbering it
    const beforeSize = fs.statSync(safeOut).size;
    expect(() =>
      engine.db.vacuumInto(safeOut, { noOverwrite: true }),
    ).toThrow(MindError);
    expect(fs.statSync(safeOut).size).toBe(beforeSize);

    // Verify published snapshot is a valid standalone SQLite database with our record
    const checkDb = new DatabaseSync(safeOut, { readOnly: true });
    try {
      const row = checkDb
        .prepare(`SELECT title FROM records WHERE id = ?`)
        .get(rec.id) as { title?: string } | undefined;
      expect(row?.title).toBe("Critical live record");
    } finally {
      checkDb.close();
    }
  });

  it("2. [A-P0-4] maybeBackupBeforeMigration always takes a fresh quick_check + schema_version validated snapshot even when a stale pre-v19 filename already exists", async () => {
    const homeDir = makeTempDir("meru-r1-premig-");
    const { dbPath, recId } = await seedAndDowngradeToV18(homeDir);

    // Plant a bogus/corrupt stale pre-v19 backup file in backups/
    const backupDir = path.join(homeDir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const stalePath = path.join(
      backupDir,
      "pre-v19-from-v18-stale-corrupt.sqlite",
    );
    fs.writeFileSync(stalePath, "NOT A REAL SQLITE DATABASE", "utf8");

    const upgraded = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
    });
    openEngines.push(upgraded);

    const backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v19-from-v18-") && f.endsWith(".sqlite"))
      .sort();
    // Must NOT skip because stalePath existed: fresh backup MUST be created alongside it
    expect(backups.length).toBe(2);
    const freshName = backups.find((f) => f !== path.basename(stalePath))!;
    expect(freshName).toBeDefined();

    // Fresh backup must pass quick_check and contain v18 schema + recId
    const freshDb = new DatabaseSync(path.join(backupDir, freshName), {
      readOnly: true,
    });
    try {
      const qc = freshDb.prepare(`PRAGMA quick_check;`).all() as Array<{
        quick_check: string;
      }>;
      expect(qc).toEqual([{ quick_check: "ok" }]);
      const ver = freshDb
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(Number(ver.v)).toBe(18);
      const recRow = freshDb
        .prepare(`SELECT id FROM records WHERE id = ?`)
        .get(recId) as { id?: string } | undefined;
      expect(recRow?.id).toBe(recId);
    } finally {
      freshDb.close();
    }

    // No leftover staging files in backups/
    expect(
      fs.readdirSync(backupDir).filter((f) => f.startsWith(".meru-premig-")),
    ).toHaveLength(0);
    expect(dbPath).toBeTruthy();
  });

  it("3. [A-P1-3 & A-P1-4] v19 migration drops vec_items even when enableVector=false, requeues active items without stranding under fake 'default', and fails closed if sqlite-vec cannot load to drop vec_items", async () => {
    // 3a. enableVector: false STILL temporarily loads sqlite-vec solely to drop vec_items & requeue active items
    const homeDisabled = makeTempDir("meru-r1-v19-disabled-");
    const fx1 = await seedAndDowngradeToV18(homeDisabled);

    const engDisabled = await createMindEngine({
      homeDir: homeDisabled,
      enableVector: false,
    });
    openEngines.push(engDisabled);
    expect(engDisabled.db.vecEnabled).toBe(false);

    const inspect1 = new DatabaseSync(fx1.dbPath, { readOnly: true });
    try {
      const leftover = inspect1
        .prepare(
          `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
        )
        .all();
      expect(leftover).toHaveLength(0);
      const embCount = inspect1
        .prepare(`SELECT COUNT(*) AS c FROM vec_embeddings`)
        .get() as { c: number };
      expect(Number(embCount.c)).toBe(0);
      const maxVer = inspect1
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(Number(maxVer.v)).toBe(19);
    } finally {
      inspect1.close();
    }
    expect(engDisabled.db.getPendingVector(fx1.recId)?.attempts).toBe(0);
    expect(engDisabled.db.getPendingVector(fx1.seaId)?.attempts).toBe(0);

    // 3b. [C2 Class 1] If sqliteVecLoader throws on a v18 DB with vec_items,
    // `new SqliteDb(...)` MUST refuse automatic in-place file replacement (failing closed with
    // `reason: "v18_vec_items_requires_offline_migration"`), leaving source untouched at v18.
    const homeBroken = makeTempDir("meru-r1-v19-refuse-");
    const fx2 = await seedAndDowngradeToV18(homeBroken);

    let openErr: unknown;
    try {
      new SqliteDb({
        dbPath: fx2.dbPath,
        enableVector: false,
        sqliteVecLoader: () => {
          throw new Error("simulated missing sqlite-vec native binary");
        },
      });
    } catch (err) {
      openErr = err;
    }
    expect(openErr).toBeInstanceOf(MindError);
    expect((openErr as MindError).code).toBe("CONFLICT");
    expect((openErr as MindError).details?.reason).toBe(
      "v18_vec_items_requires_offline_migration",
    );
    expect(String((openErr as MindError).details?.try)).toContain(
      "meru-mind admin migrate --home",
    );

    const inspect2 = new DatabaseSync(fx2.dbPath, { readOnly: true });
    try {
      const maxVer = inspect2
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(Number(maxVer.v)).toBe(18);
      const stillPresent = inspect2
        .prepare(
          `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
        )
        .all();
      expect(stillPresent.length).toBeGreaterThanOrEqual(1);
    } finally {
      inspect2.close();
    }
    expect(fs.existsSync(path.join(homeBroken, "backups"))).toBe(false);
  });

  it("4. [B-P1-6] Portable v19 BLOB vector sync & search work 100% identically without native sqlite-vec loaded", async () => {
    const homeDir = makeTempDir("meru-r1-portable-vec-");
    const dbPath = path.join(homeDir, "mind.sqlite");
    const portableDb = new SqliteDb({
      dbPath,
      vectorDimensions: 4,
      enableVector: true,
      sqliteVecLoader: () => {
        throw new Error("sqlite-vec unavailable on this platform");
      },
    });
    openDbs.push(portableDb);

    expect(portableDb.vecEnabled).toBe(true);
    expect(portableDb.isSqliteVecLoaded).toBe(false);

    const now = new Date().toISOString();
    portableDb.insertOrg({
      id: "org_p",
      name: "PortableOrg",
      isPersonalRoot: false,
      policy: "open",
      createdAt: now,
    });
    portableDb.insertRealm({
      id: "realm_p",
      orgId: "org_p",
      parentId: null,
      slug: "root",
      path: "/",
      name: "Root",
      archivedAt: null,
      createdAt: now,
    });
    portableDb.upsertFtsItem({
      itemId: "rec_close",
      orgId: "org_p",
      sourceType: "record",
      realmId: "realm_p",
      status: "active",
      kind: "decision",
      occurredAt: now,
      title: "Close vector",
      body: "Body close",
    });
    portableDb.upsertFtsItem({
      itemId: "rec_far",
      orgId: "org_p",
      sourceType: "record",
      realmId: "realm_p",
      status: "active",
      kind: "finding",
      occurredAt: now,
      title: "Far vector",
      body: "Body far",
    });

    // Multi-chunk vector for rec_close: chunk 0 is far, chunk 1 is identical to query -> MIN(distance) === 0
    portableDb.upsertVectorItem({
      itemId: "rec_close",
      sourceType: "record",
      realmId: "realm_p",
      status: "active",
      embedding: new Float32Array([0, 1, 0, 0]),
      chunkNo: 0,
      model: "portable-m1",
      contentSha256: "sha1",
      replaceExistingChunks: true,
    });
    portableDb.upsertVectorItem({
      itemId: "rec_close",
      sourceType: "record",
      realmId: "realm_p",
      status: "active",
      embedding: new Float32Array([1, 0, 0, 0]),
      chunkNo: 1,
      model: "portable-m1",
      contentSha256: "sha1",
      replaceExistingChunks: false,
    });
    portableDb.upsertVectorItem({
      itemId: "rec_far",
      sourceType: "record",
      realmId: "realm_p",
      status: "active",
      embedding: new Float32Array([0.5, 0.8660254, 0, 0]),
      chunkNo: 0,
      model: "portable-m1",
      contentSha256: "sha2",
      replaceExistingChunks: true,
    });

    const hits = portableDb.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: ["realm_p"],
      includeSuperseded: false,
      model: "portable-m1",
      limit: 5,
    });
    expect(hits.map((h) => h.itemId)).toEqual(["rec_close", "rec_far"]);
    expect(hits[0]!.distance).toBeCloseTo(0, 5);
    expect(hits[1]!.distance).toBeCloseTo(1, 3);

    // Pre-filter by recordKinds still works identically in portable JS path
    const decisionOnly = portableDb.searchVectors({
      embedding: new Float32Array([0.5, 0.8660254, 0, 0]),
      realmIds: ["realm_p"],
      includeSuperseded: false,
      recordKinds: ["decision"],
      model: "portable-m1",
      limit: 5,
    });
    expect(decisionOnly.map((h) => h.itemId)).toEqual(["rec_close"]);
  });

  it("5. [A-P0-5] Zero-leak visible-only SQL cutoff: 1,000 adversarial hidden sibling docs have ZERO effect on surviving candidates, ranking, or scores even above 500-cap, while visible title pass preserves old title hit", async () => {
    const homeDir = makeTempDir("meru-r1-zero-oracle-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ZeroOracleOrg",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamHidden = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-hidden",
      name: "Hidden Sibling",
    });

    // Seed an older high-signal title match in Team A + 520 newer body-only ubiquitous docs in Team A
    // so Pass 1 / Pass 2 exceed the 500-doc perBucketLimit!
    const oldTitleHit = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "decision",
      appliesWhen: "When configuring sentinel gateway routes",
      title: "sentinel gateway policy",
      payload: { body: "Authoritative sentinel gateway policy document." },
      occurredAt: "2025-01-01T00:00:00.000Z",
    });

    const baseNow = new Date().toISOString();
    engine.db.transaction(() => {
      for (let i = 0; i < 520; i += 1) {
        const id = `rec_vis_pad_${String(i).padStart(4, "0")}`;
        const occ = `2026-06-${String((i % 28) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z`;
        engine.db.insertRecord({
          id,
          orgId: org.id,
          realmId: teamA.id,
          thingId: null,
          kind: "finding",
          extKind: null,
          status: "active",
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          authorId: humanAlice.id,
          authorKind: "human",
          authorFamily: null,
          confirmedByHuman: true,
          title: `Routine operations log #${i}`,
          payload: {
            body:
              i % 2 === 0
                ? `Routine mention of gateway item ${i}.`
                : `Routine mention of sentinel item ${i}.`,
          },
          refs: [],
          externalRef: null,
          sourceRef: null,
          occurredAt: occ,
          originSessionId: null,
          sensitivity: "internal",
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
          createdAt: baseNow,
        });
        engine.db.upsertFtsItem({
          itemId: id,
          orgId: org.id,
          sourceType: "record",
          realmId: teamA.id,
          status: "active",
          kind: "finding",
          occurredAt: occ,
          title: `Routine operations log #${i}`,
          body:
            i % 2 === 0
              ? `Routine mention of gateway item ${i}.`
              : `Routine mention of sentinel item ${i}.`,
        });
      }
    });

    const before = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      query: "sentinel gateway policy",
      limit: 20,
    });
    expect(before.items[0]?.id).toBe(oldTitleHit.id);

    // Flood unauthorized sibling realm with 1,000 adversarial docs stuffed with query terms
    engine.db.transaction(() => {
      for (let i = 0; i < 1000; i += 1) {
        const id = `rec_hidden_adv_${String(i).padStart(4, "0")}`;
        engine.db.upsertFtsItem({
          itemId: id,
          orgId: org.id,
          sourceType: "record",
          realmId: teamHidden.id,
          status: "active",
          kind: "finding",
          occurredAt: "2026-12-20T00:00:00.000Z",
          title: "sentinel sentinel sentinel gateway gateway",
          body: "sentinel ".repeat(40) + "gateway ".repeat(40),
        });
      }
    });

    const after = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      query: "sentinel gateway policy",
      limit: 20,
    });

    // Zero-oracle guarantee: exact same top items, exact same order, exact same scores & counts
    expect(after.evidenceState).toBe(before.evidenceState);
    expect(after.strongCount).toBe(before.strongCount);
    expect(after.weakCount).toBe(before.weakCount);
    expect(after.totalMatched).toBe(before.totalMatched);
    expect(after.items.map((x) => ({ id: x.id, score: x.score }))).toEqual(
      before.items.map((x) => ({ id: x.id, score: x.score })),
    );
  });

  it("6. [A-P0-6] Byte-bounded streaming attachment body hydration caps per-batch loaded body_text <= 24 entries & <= 4 MiB while preserving exact body search recall and matchedAttachments", async () => {
    const homeDir = makeTempDir("meru-r1-stream-att-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "StreamAttOrg",
      policy: "open",
    });

    // Create 35 entries each with a ~300 KiB .md attachment (~10.5 MiB total body_text > 4 MiB cap)
    const now = new Date().toISOString();
    const padChunk = "STREAM_COMMON_TOKEN ".repeat(15_000); // ~300 KiB
    let needleRecId = "";
    engine.db.transaction(() => {
      for (let i = 0; i < 35; i += 1) {
        const recId = `rec_att_stream_${String(i).padStart(3, "0")}`;
        const bodyText =
          i === 30
            ? `${padChunk}\nSTREAM_UNIQUE_NEEDLE_9942\n`
            : `${padChunk}\nentry_${i}\n`;
        if (i === 30) needleRecId = recId;
        engine.db.insertRecord({
          id: recId,
          orgId: org.id,
          realmId: rootRealm.id,
          thingId: null,
          kind: "finding",
          extKind: null,
          status: "active",
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          authorId: humanAlice.id,
          authorKind: "human",
          authorFamily: null,
          confirmedByHuman: true,
          title: `Streaming candidate ${i}`,
          payload: { body: "STREAM_COMMON_TOKEN summary" },
          refs: [],
          externalRef: null,
          sourceRef: null,
          occurredAt: now,
          originSessionId: null,
          sensitivity: "internal",
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
          createdAt: now,
        });
        engine.db.insertEntryBlob({
          id: `att_stream_${String(i).padStart(3, "0")}`,
          orgId: org.id,
          entryId: recId,
          ordinal: 0,
          storageKey: `blobs/att_stream_${i}`,
          filename: `spec-${i}.md`,
          mime: "text/markdown",
          channel: "file",
          bytes: Buffer.byteLength(bodyText, "utf8"),
          sha256: sha256Hex(bodyText),
          companionText: `Spec ${i}`,
          bodyText,
          createdBy: humanAlice.id,
          createdAt: now,
          redactedAt: null,
          purgedAt: null,
        });
        engine.db.upsertFtsItem({
          itemId: recId,
          orgId: org.id,
          sourceType: "record",
          realmId: rootRealm.id,
          status: "active",
          kind: "finding",
          occurredAt: now,
          title: `Streaming candidate ${i}`,
          body: `STREAM_COMMON_TOKEN summary\n[attachment:spec-${i}.md] Spec ${i}\n${bodyText}`,
        });
      }
    });

    const spy = vi.spyOn(engine.db, "listEntryBlobsByEntryIds");
    const res = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "STREAM_COMMON_TOKEN STREAM_UNIQUE_NEEDLE_9942",
      limit: 5,
    });

    // Needle in the 31st entry's 300 KiB attachment body MUST rank #1 with matchedIn='body'
    expect(res.items[0]?.id).toBe(needleRecId);
    expect(res.items[0]?.matchedAttachments).toEqual([
      {
        id: "att_stream_030",
        filename: "spec-30.md",
        matchedIn: "body",
      },
    ]);

    // Verify NO single includeBodyText=true call ever loaded > 24 entries or > 4 MiB
    const fullBodyCalls = spy.mock.calls.filter(([, opts]) => {
      if (typeof opts === "boolean") return true;
      return opts?.includeBodyText !== false;
    });
    expect(fullBodyCalls.length).toBeGreaterThanOrEqual(3); // 10.5 MiB split across >= 3 batches
    for (let idx = 0; idx < spy.mock.calls.length; idx += 1) {
      const [ids, opts] = spy.mock.calls[idx]!;
      const isFull =
        typeof opts === "boolean" ? true : opts?.includeBodyText !== false;
      if (!isFull) continue;
      expect(ids.length).toBeLessThanOrEqual(24);
      const returnedMap = spy.mock.results[idx]?.value as
        | Map<string, Array<{ bodyText?: string | null }>>
        | undefined;
      let totalBytes = 0;
      if (returnedMap) {
        for (const blobs of returnedMap.values()) {
          for (const b of blobs) {
            if (b.bodyText) totalBytes += Buffer.byteLength(b.bodyText, "utf8");
          }
        }
      }
      expect(totalBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    spy.mockRestore();
  });

  it("7. [A-P1-5 / B-P1-8] archiveSeabedEntries applies grammar-first wildcard validation rejecting _%, %, _, %%, __, *, ?, [a-z]* while allowing escaped LIKE literals and literal GLOB patterns", async () => {
    const homeDir = makeTempDir("meru-r1-archive-glob-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "WildcardOrg",
      policy: "open",
    });

    const sea1 = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Matching underscore source",
      sourceRef: "pka_notes/2026-01.md",
    });
    const sea2 = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Literal percent source",
      sourceRef: "%special-feed",
    });

    for (const badPattern of [
      "_%",
      "%",
      "_",
      "%%",
      "__",
      "%_%",
      "*",
      "?",
      "*?",
      "[a-z]",
      "[a-z]*",
      "[!0-9]?",
      "[abc",
      "%\\",
    ]) {
      expect(() =>
        engine.db.archiveSeabedEntries({
          orgId: org.id,
          action: "archive",
          sourceRefPattern: badPattern,
          reason: "wildcard test",
          dryRun: true,
          actorId: humanAlice.id,
        }),
      ).toThrow(MindError);
    }

    // Valid GLOB with underscore literal + wildcard matches sea1 only
    const globDry = engine.db.archiveSeabedEntries({
      orgId: org.id,
      action: "archive",
      sourceRefPattern: "pka_notes/*",
      reason: "valid glob",
      dryRun: true,
      actorId: humanAlice.id,
    });
    expect(globDry.matchedCount).toBe(1);
    expect(globDry.sampleIds).toEqual([sea1.id]);

    // Valid escaped LIKE literal (`\%%`) matches literal leading `%` on sea2 only
    const escapedLikeDry = engine.db.archiveSeabedEntries({
      orgId: org.id,
      action: "archive",
      sourceRefPattern: "\\%%",
      reason: "valid escaped like",
      dryRun: true,
      actorId: humanAlice.id,
    });
    expect(escapedLikeDry.matchedCount).toBe(1);
    expect(escapedLikeDry.sampleIds).toEqual([sea2.id]);
  });

  it("8. [A-P1-6 & A-P1-7] backfillAttachmentBodyTexts verifies SHA-256 + bytes streaming, writes empty-string sentinel for empty text, skips tampered blobs, and commits per-entry atomically", async () => {
    const homeDir = makeTempDir("meru-r1-backfill-");
    const attDir = path.join(homeDir, "attachments");
    const storage = new LocalSignedAttachmentAdapter({
      rootDir: attDir,
    });
    const engine = await createMindEngine({
      homeDir,
      enableVector: false,
      attachmentStorage: storage,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "BackfillOrg",
      policy: "open",
    });

    const stageAndPromote = async (key: string, content: Buffer) => {
      const tmpKey = `tmp_${key}`;
      const sha = sha256Hex(content);
      await storage.stageLocalStream({
        tmpKey,
        source: Readable.from([content]),
        expectBytes: content.length,
        expectSha256: sha,
      });
      await storage.promote({
        tmpKey,
        finalKey: key,
        expectBytes: content.length,
        expectSha256: sha,
      });
      return { sha, bytes: content.length };
    };

    const now = new Date().toISOString();
    const recGood = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Good backfill entry",
      payload: { body: "Has valid markdown and empty text attachment." },
    });
    const recTampered = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Tampered backfill entry",
      payload: { body: "Has corrupted on-disk attachment." },
    });
    const recAtomicFail = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Atomic rollback entry",
      payload: { body: "Will simulate FTS write error." },
    });

    const goodBuf = Buffer.from("BACKFILL_VERIFIED_NEEDLE_8821", "utf8");
    const goodMeta = await stageAndPromote("blob_good.md", goodBuf);
    engine.db.insertEntryBlob({
      id: "att_bf_good",
      orgId: org.id,
      entryId: recGood.id,
      ordinal: 0,
      storageKey: "blob_good.md",
      filename: "good.md",
      mime: "text/markdown",
      channel: "file",
      bytes: goodMeta.bytes,
      sha256: goodMeta.sha,
      companionText: "Good md",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });

    const emptyBuf = Buffer.from("   \n\t  ", "utf8");
    const emptyMeta = await stageAndPromote("blob_empty.txt", emptyBuf);
    engine.db.insertEntryBlob({
      id: "att_bf_empty",
      orgId: org.id,
      entryId: recGood.id,
      ordinal: 1,
      storageKey: "blob_empty.txt",
      filename: "empty.txt",
      mime: "text/plain",
      channel: "file",
      bytes: emptyMeta.bytes,
      sha256: emptyMeta.sha,
      companionText: "Whitespace-only txt",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });

    const origTamperedBuf = Buffer.from("original clean content", "utf8");
    const tamperedMeta = await stageAndPromote(
      "blob_tampered.md",
      origTamperedBuf,
    );
    // Corrupt file on disk after promotion (same byte length, different SHA-256!)
    fs.writeFileSync(
      path.join(attDir, "blobs", "blob_tampered.md"),
      Buffer.from("TAMPERED_POISON_STRING", "utf8"),
    );
    engine.db.insertEntryBlob({
      id: "att_bf_tampered",
      orgId: org.id,
      entryId: recTampered.id,
      ordinal: 0,
      storageKey: "blob_tampered.md",
      filename: "tampered.md",
      mime: "text/markdown",
      channel: "file",
      bytes: tamperedMeta.bytes,
      sha256: tamperedMeta.sha,
      companionText: "Tampered md",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });

    const bfRes = await engine.sea.backfillAttachmentBodyTexts();
    expect(bfRes.scanned).toBe(3);
    expect(bfRes.updated).toBe(2); // good.md + empty.txt sentinel
    expect(bfRes.skippedIntegrityMismatch).toBe(1);
    expect(bfRes.reindexedEntries).toBe(1);

    // good.md indexed & searchable; empty.txt stored as "" sentinel (not NULL); tampered.md stayed NULL
    expect(engine.db.getEntryBlobById("att_bf_good")?.bodyText).toBe(
      "BACKFILL_VERIFIED_NEEDLE_8821",
    );
    expect(engine.db.getEntryBlobById("att_bf_empty")?.bodyText).toBe("");
    expect(engine.db.getEntryBlobById("att_bf_tampered")?.bodyText).toBeUndefined();

    // countMissingAttachmentBodyTexts counts ONLY body_text IS NULL among indexable candidates
    // (empty.txt has "" sentinel so it is NOT counted; tampered.md is still NULL so count === 1)
    expect(
      engine.db.countMissingAttachmentBodyTexts({
        orgId: org.id,
        ledgerRealmIds: [rootRealm.id],
        seabedRealmIds: [rootRealm.id],
      }),
    ).toBe(1);

    const searchGood = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "BACKFILL_VERIFIED_NEEDLE_8821",
    });
    expect(searchGood.items.map((i) => i.id)).toEqual([recGood.id]);

    // Atomicity check: if FTS upsert throws mid-entry, entry_blobs.body_text MUST roll back to NULL
    const atomicBuf = Buffer.from("ATOMIC_ROLLBACK_TEXT", "utf8");
    const atomicMeta = await stageAndPromote("blob_atomic.md", atomicBuf);
    engine.db.insertEntryBlob({
      id: "att_bf_atomic",
      orgId: org.id,
      entryId: recAtomicFail.id,
      ordinal: 0,
      storageKey: "blob_atomic.md",
      filename: "atomic.md",
      mime: "text/markdown",
      channel: "file",
      bytes: atomicMeta.bytes,
      sha256: atomicMeta.sha,
      companionText: "Atomic test",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });
    const origUpsertFts = engine.db.upsertFtsItem.bind(engine.db);
    const ftsSpy = vi
      .spyOn(engine.db, "upsertFtsItem")
      .mockImplementation((item) => {
        if (item.itemId === recAtomicFail.id) {
          throw new Error("simulated FTS failure during backfill");
        }
        return origUpsertFts(item);
      });
    await expect(engine.sea.backfillAttachmentBodyTexts()).rejects.toThrow(
      /simulated FTS failure/,
    );
    ftsSpy.mockRestore();
    // Because body_text update and FTS upsert share ONE transaction per entry, body_text rolled back!
    expect(engine.db.getEntryBlobById("att_bf_atomic")?.bodyText).toBeUndefined();
  });

  it("9. [A-P1-8, A-P1-9, A-P2-2] s2: cursor authenticates offset, invalidates on retrieval_rev mutation with cursor_stale, pins lexical mode when embedder recovers, and rejects hybrid fallback with cursor_mode_mismatch", async () => {
    let embedderOnline = false;
    let embedCalls = 0;
    const toggleEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "cursor-model-v1",
      isAvailable: () => embedderOnline,
      async embed(): Promise<Float32Array | null> {
        embedCalls += 1;
        if (!embedderOnline) return null;
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        if (!embedderOnline) {
          throw new EmbeddingTransientError("offline");
        }
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };

    const homeDir = makeTempDir("meru-r1-cursor-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder: toggleEmbedder,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "CursorOrg",
      policy: "open",
    });

    for (let i = 1; i <= 3; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `CURSOR_PIN_DOC ${i}`,
        payload: { body: `Cursor pinning document ${i}.` },
        occurredAt: `2026-12-0${i}T10:00:00.000Z`,
      });
    }

    // Page 1 while embedder is offline -> issues lexical s2: cursor
    const lexPage1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "CURSOR_PIN_DOC",
      limit: 1,
    });
    expect(lexPage1.vectorUsed).toBe(false);
    expect(lexPage1.nextCursor).toMatch(/^s2:1:lexical:[0-9a-f]{16}$/);

    // A-P2-2: tampering with <offset> MUST fail with CONFLICT (cursor_scope_mismatch)
    const tamperedOffsetCursor = lexPage1.nextCursor!.replace(
      /^s2:1:/,
      "s2:2:",
    );
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "CURSOR_PIN_DOC",
        limit: 1,
        cursor: tamperedOffsetCursor,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_scope_mismatch",
    );

    // A-P1-8: embedder comes back online WITHOUT changing index -> lexical cursor PINS to lexical,
    // skips embedder query call completely, and serves page 2 cleanly!
    embedderOnline = true;
    embedCalls = 0;
    const lexPage2 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "CURSOR_PIN_DOC",
      limit: 1,
      cursor: lexPage1.nextCursor!,
    });
    expect(embedCalls).toBe(0);
    expect(lexPage2.vectorUsed).toBe(false);
    expect(lexPage2.items).toHaveLength(1);
    expect(lexPage2.items[0]!.id).not.toBe(lexPage1.items[0]!.id);
    expect(lexPage2.nextCursor).toMatch(/^s2:2:lexical:[0-9a-f]{16}$/);

    // [R2-P1-8] Background vector sync does NOT spuriously invalidate a lexical-pinned cursor
    // (lexical cursors depend only on rev:T / rev:L / rev:S), while a visible ledger write DOES
    // invalidate lexical cursors AND vector sync DOES invalidate hybrid cursors!
    await engine.sea.syncEmbeddings();
    const lexPage3 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "CURSOR_PIN_DOC",
      limit: 1,
      cursor: lexPage2.nextCursor!,
    });
    expect(lexPage3.vectorUsed).toBe(false);
    expect(lexPage3.items).toHaveLength(1);

    // Start fresh in hybrid mode -> issues hybrid cursor
    const hybPage1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "CURSOR_PIN_DOC",
      limit: 1,
    });
    expect(hybPage1.vectorUsed).toBe(true);
    expect(hybPage1.nextCursor).toMatch(/^s2:1:hybrid:[0-9a-f]{16}$/);

    // A visible ledger write invalidates BOTH lexical and hybrid cursors with cursor_stale
    const extraRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "CURSOR_PIN_DOC 4",
      payload: { body: "Cursor invalidation record." },
      occurredAt: "2026-12-04T10:00:00.000Z",
    });
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "CURSOR_PIN_DOC",
        limit: 1,
        cursor: lexPage2.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );

    // Fresh hybrid cursor BEFORE syncing extraRec's vector -> syncEmbeddings invalidates hybrid cursor!
    const hybBeforeVecSync = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "CURSOR_PIN_DOC",
      limit: 1,
    });
    expect(hybBeforeVecSync.vectorUsed).toBe(true);
    expect(engine.db.getPendingVector(extraRec.id)).not.toBeNull();
    await engine.sea.syncEmbeddings();
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "CURSOR_PIN_DOC",
        limit: 1,
        cursor: hybBeforeVecSync.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );

    // Fresh hybrid cursor after sync -> embedder going offline rejects with cursor_mode_mismatch
    const hybPageFresh = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "CURSOR_PIN_DOC",
      limit: 1,
    });
    embedderOnline = false;
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "CURSOR_PIN_DOC",
        limit: 1,
        cursor: hybPageFresh.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_mode_mismatch",
    );
  });

  it("10. [A-P1-10] search --about reaches auto historical fallback when the object has only a retired record (and stays isolated to that object)", async () => {
    const homeDir = makeTempDir("meru-r1-about-hist-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "AboutHistOrg",
      policy: "open",
    });

    const svcObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "legacy-billing",
    });
    const otherObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "other-svc",
    });

    const rec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When configuring legacy billing webhook timeouts",
      title: "Legacy billing webhook timeout",
      payload: { body: "BILLING_TIMEOUT_HIST_404 set to 15s." },
      objectIds: [svcObj.id],
    });
    const otherRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When configuring other service billing webhook timeouts",
      title: "Other service billing timeout",
      payload: { body: "BILLING_TIMEOUT_HIST_404 on other service." },
      objectIds: [otherObj.id],
    });

    // Retire both records so service:legacy-billing has ZERO active entries!
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Retire old billing decisions",
      payload: { body: "Legacy billing retired." },
      retiresIds: [rec.id, otherRec.id],
    });

    const res = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      about: "service:legacy-billing",
      query: "BILLING_TIMEOUT_HIST_404",
    });
    expect("evidenceState" in res).toBe(false);
    expect(res.fallbackHistoricalCount).toBe(1);
    expect(res.items.map((i) => i.id)).toEqual([rec.id]);
    expect(res.items[0]!.status).toBe("retired");
  });

  it("11. [A-P1-13 & B-P1-7] syncEmbeddings distinguishes transient outages from terminal input errors, supports retryFailed, heals model/dims switch coverage gaps, and exposes getVectorCoverageStats", async () => {
    let mode: "transient" | "poison" | "ok" = "transient";
    let activeModel = "model-a";
    let activeDims = 4;

    const dynamicEmbedder: EmbedderPort = {
      get dimensions() {
        return activeDims;
      },
      configured: true,
      get modelId() {
        return activeModel;
      },
      isAvailable: () => true,
      async embed(text: string): Promise<Float32Array | null> {
        const res = await this.embedBatch!([text], { purpose: "document" });
        return res[0] ?? null;
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        if (mode === "transient") {
          throw new EmbeddingTransientError("HTTP 503 upstream overloaded", {
            status: 503,
          });
        }
        if (mode === "poison") {
          return texts.map((t) =>
            t.includes("POISON_ITEM")
              ? null
              : new Float32Array(activeDims).fill(1 / Math.sqrt(activeDims)),
          );
        }
        return texts.map(() => {
          const v = new Float32Array(activeDims);
          v[0] = 1;
          return v;
        });
      },
    };

    const homeDir = makeTempDir("meru-r1-vec-sync-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder: dynamicEmbedder,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SyncOrg",
      policy: "open",
    });

    const goodRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Healthy finding",
      payload: { body: "Normal document for embedding." },
    });
    const poisonRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Poison finding",
      payload: { body: "POISON_ITEM fails input validation." },
    });

    // 1) Repeated transient outages MUST NEVER increment terminal `attempts` or brick items
    for (let round = 1; round <= 4; round += 1) {
      // Clear retry_after between rounds to simulate backoff expiry
      if (round > 1) {
        engine.db.markVectorPending({
          ...engine.db.getPendingVector(goodRec.id)!,
          retryAfter: null,
        });
        engine.db.markVectorPending({
          ...engine.db.getPendingVector(poisonRec.id)!,
          retryAfter: null,
        });
      }
      const tr = await engine.sea.syncEmbeddings();
      expect(tr.failed).toBe(2);
      expect(tr.retryableRemaining).toBe(2);
      expect(tr.terminalFailed).toBe(0);
      expect(tr.nextRetryAt).not.toBeNull();
      expect(engine.db.getPendingVector(goodRec.id)?.attempts).toBe(0);
      expect(engine.db.getPendingVector(goodRec.id)?.lastError).toMatch(
        new RegExp(`^transient:${round}:`),
      );
    }

    // 2) Input/poison-pill error increments attempts until terminal (attempts === 3)
    mode = "poison";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const pGood = engine.db.getPendingVector(goodRec.id);
      if (pGood) {
        engine.db.markVectorPending({ ...pGood, retryAfter: null });
      }
      const pPoison = engine.db.getPendingVector(poisonRec.id)!;
      engine.db.markVectorPending({ ...pPoison, retryAfter: null });
      await engine.sea.syncEmbeddings();
    }
    expect(engine.db.getPendingVector(goodRec.id)).toBeNull();
    expect(engine.db.getPendingVector(poisonRec.id)?.attempts).toBe(3);

    const idleSummary = await engine.sea.syncEmbeddings();
    expect(idleSummary.processed).toBe(0);
    expect(idleSummary.terminalFailed).toBe(1);
    expect(idleSummary.retryableRemaining).toBe(0);

    // 3) retryFailed: true resets terminal rows and indexes them once fixed
    mode = "ok";
    const retryRes = await engine.sea.syncEmbeddings({ retryFailed: true });
    expect(retryRes.indexed).toBe(1);
    expect(retryRes.remaining).toBe(0);
    expect(retryRes.terminalFailed).toBe(0);
    expect(retryRes.retryableRemaining).toBe(0);
    expect(retryRes.nextRetryAt).toBeNull();

    // 4) Switching model AND dimensions automatically heals coverage gap via enqueueMissingVectorsForModel
    activeModel = "model-b";
    activeDims = 8;
    const beforeHeal = engine.db.getVectorCoverageStats({
      orgId: org.id,
      visibleRealmIds: [rootRealm.id],
      visibleSeabedRealmIds: [rootRealm.id],
      model: "model-b",
      dimensions: 8,
      includeHistorical: false,
    });
    expect(beforeHeal.eligible).toBe(2);
    expect(beforeHeal.indexed).toBe(0);

    const healRes = await engine.sea.syncEmbeddings();
    expect(healRes.indexed).toBe(2);
    expect(healRes.remaining).toBe(0);

    const afterHeal = engine.db.getVectorCoverageStats({
      orgId: org.id,
      visibleRealmIds: [rootRealm.id],
      visibleSeabedRealmIds: [rootRealm.id],
      model: "model-b",
      dimensions: 8,
      includeHistorical: false,
    });
    expect(afterHeal.eligible).toBe(2);
    expect(afterHeal.indexed).toBe(2);
    expect(afterHeal.pending).toBe(0);

    // Dimension mismatch on same model is also detected by getVectorCoverageStats
    const wrongDims = engine.db.getVectorCoverageStats({
      visibleRealmIds: [rootRealm.id],
      visibleSeabedRealmIds: [rootRealm.id],
      model: "model-b",
      dimensions: 4,
      includeHistorical: false,
    });
    expect(wrongDims.indexed).toBe(0);
  });

  it("12. [A-P2-3] absentTerms confirms identifier boundaries so 'agent worker' / 'agent-worker-bridge' does not mask absence of 'agent-worker'", async () => {
    const homeDir = makeTempDir("meru-r1-ident-absent-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "IdentOrg",
      policy: "open",
    });

    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Scaling notes for agent worker deployment",
      payload: {
        body: "Discusses agent worker and agent-worker-bridge rollout.",
      },
    });

    const missingIdent = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "agent-worker rollout",
    });
    expect(missingIdent.absentTerms).toContain("agent-worker");

    // Once a real standalone `agent-worker` document exists, it is no longer absent
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Standalone agent-worker rollout",
      payload: { body: "Confirmed agent-worker rollout checklist." },
    });
    const presentIdent = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "agent-worker rollout",
    });
    expect(presentIdent.absentTerms ?? []).not.toContain("agent-worker");
  });

  it("13. [B-P2-1] Brief 7-day receipt count excludes future-dated receipts while keeping them in totalCount", async () => {
    const homeDir = makeTempDir("meru-r1-brief-receipts-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "ReceiptBoundOrg",
      policy: "open",
    });

    const nowMs = Date.now();
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      resourceTags: ["service:receipt-bound"],
      title: "Current week receipt",
      payload: { body: "Within last 7 days." },
      occurredAt: new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      resourceTags: ["service:receipt-bound"],
      title: "Old receipt",
      payload: { body: "30 days ago." },
      occurredAt: new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      resourceTags: ["service:receipt-bound"],
      title: "Future-dated receipt",
      payload: { body: "Scheduled in far future." },
      occurredAt: new Date(nowMs + 10 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const brief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
    });
    expect(brief.upperLedger.recentReceiptsSummary).toEqual({
      count7d: 1,
      totalCount: 3,
    });
  });

  it("14. [B-P2-5] --sort recent returns evidenceState='none', weakCount=0, filteredWeakCount=N and accurate Markdown notice when all matches are weak", async () => {
    const homeDir = makeTempDir("meru-r1-recent-weak-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "RecentWeakOrg",
      policy: "open",
    });

    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Alpha baseline",
      payload: { body: "Only mentions alpha, none of the other terms." },
      occurredAt: "2026-12-20T00:00:00.000Z",
    });

    const recentRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "alpha nonexistentbeta nonexistentgamma",
      sort: "recent",
    });
    expect(recentRes.items).toHaveLength(0);
    expect("evidenceState" in recentRes).toBe(false);
    expect("strongCount" in recentRes).toBe(false);
    expect("weakCount" in recentRes).toBe(false);
    expect(recentRes.filteredWeakCount).toBe(1);
    expect(recentRes.matchedTerms).toEqual([{ term: "alpha", docCount: 1 }]);
    expect(recentRes.absentTerms).toEqual([
      "nonexistentbeta",
      "nonexistentgamma",
    ]);

    const md = formatSearchMarkdown(recentRes);
    expect(md).toContain(
      "0 recent matches (1 partial match(es) filtered out by --sort recent",
    );
    expect(md).not.toContain("showing weak leads only");
  });

  it("15. [Phase C Helpers] listRetiredRecordIdsByRetirer, atomic applies_when reclassify (+ retrieval_rev bump & vec_pending re-enqueue), and meta JSON / reclassify receipt helpers", async () => {
    const homeDir = makeTempDir("meru-r1-phase-c-helpers-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "PhaseCHelpersOrg",
      policy: "open",
    });

    const target1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Candidate finding 1",
      payload: { body: "Body 1" },
    });
    const target2 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Candidate finding 2",
      payload: { body: "Body 2" },
    });
    const retirer = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Retires target 1",
      payload: { body: "Retiring target 1" },
      retiresIds: [target1.id],
    });

    // listRetiredRecordIdsByRetirer works with or without orgId
    expect(engine.db.listRetiredRecordIdsByRetirer(retirer.id)).toEqual([
      target1.id,
    ]);
    expect(engine.db.listRetiredRecordIdsByRetirer(retirer.id, org.id)).toEqual(
      [target1.id],
    );

    // Atomic reclassifyRecordKind with appliesWhen set -> updates kind + applies_when + bumps retrieval_rev + re-enqueues vec_pending
    engine.db.deletePendingVector(target2.id);
    const revBefore = engine.db.getRetrievalRev();
    const okSet = engine.db.reclassifyRecordKind({
      id: target2.id,
      orgId: org.id,
      expectedKind: "finding",
      targetKind: "decision",
      appliesWhen: "When configuring retry budgets",
    });
    expect(okSet).toBe(true);
    expect(engine.db.getRetrievalRev()).toBeGreaterThan(revBefore);
    const afterSet = engine.db.getRecord(target2.id);
    expect(afterSet?.kind).toBe("decision");
    expect(afterSet?.appliesWhen).toBe("When configuring retry budgets");
    expect(engine.db.getPendingVector(target2.id)).not.toBeNull();

    // Passing appliesWhen: null clears applies_when back to undefined/null
    const okClear = engine.db.reclassifyRecordKind({
      id: target2.id,
      orgId: org.id,
      expectedKind: "decision",
      targetKind: "finding",
      appliesWhen: null,
    });
    expect(okClear).toBe(true);
    expect(engine.db.getRecord(target2.id)?.kind).toBe("finding");
    expect(engine.db.getRecord(target2.id)?.appliesWhen).toBeUndefined();

    // Meta JSON & reclassify batch receipt round-trip inside transaction
    const receipt = {
      batchId: "batch_001",
      changedCount: 1,
      undo: [{ id: target2.id, expectedKind: "decision", targetKind: "finding" }],
    };
    engine.db.transaction(() => {
      engine.db.saveReclassifyBatchReceipt("hash_abc123", receipt);
      engine.db.setMetaJson("custom_test_json", { ok: true, count: 42 });
    });
    expect(engine.db.getReclassifyBatchReceipt("hash_abc123")).toEqual(receipt);
    expect(engine.db.getMetaJson("custom_test_json")).toEqual({
      ok: true,
      count: 42,
    });
  });
});

describe("v0.10.0 Cycle 1 R2 — Ancestor Durability, Detached Passages, Staged v19 Migration, Scoped Cursors, Streaming Vectors & Invariants", () => {
  it("R2-1. [R2-P0-1] ensureDirDurable, vacuumInto, and maybeBackupBeforeMigration fsync newly created directory chains bottom-up INCLUDING the nearest pre-existing ancestor", async () => {
    const homeDir = makeTempDir("meru-r2-dir-durability-");

    // 1a. Direct ensureDirDurable check on a 2-level non-existent directory chain
    const nestedDir = path.join(homeDir, "lvl1", "lvl2");
    const openPathByFd = new Map<number, string>();
    const fsyncedPaths: string[] = [];
    const origOpenSync = fs.openSync;
    const origFsyncSync = fs.fsyncSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      const fd = origOpenSync(p, flags as number, mode as number);
      openPathByFd.set(fd, path.resolve(String(p)));
      return fd;
    });
    const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const p = openPathByFd.get(fd);
      if (p) fsyncedPaths.push(p);
      return origFsyncSync(fd);
    });

    try {
      const chain = ensureDirDurable(nestedDir);
      expect(chain.slice(0, 3)).toEqual([
        path.resolve(nestedDir),
        path.resolve(path.join(homeDir, "lvl1")),
        path.resolve(homeDir),
      ]);
      // Bottom-up fsync order starts with lvl2 -> lvl1 -> nearest pre-existing ancestor (homeDir)
      // and continues upward across all same-device ancestors.
      expect(fsyncedPaths.slice(0, 3)).toEqual([
        path.resolve(nestedDir),
        path.resolve(path.join(homeDir, "lvl1")),
        path.resolve(homeDir),
      ]);

      // Retry path on ALREADY-EXISTING nestedDir STILL walks all same-device ancestors bottom-up
      // (including homeDir even without passing durableRoot!).
      fsyncedPaths.length = 0;
      const retryChain = ensureDirDurable(nestedDir);
      expect(retryChain.slice(0, 3)).toEqual([
        path.resolve(nestedDir),
        path.resolve(path.join(homeDir, "lvl1")),
        path.resolve(homeDir),
      ]);
      expect(fsyncedPaths.slice(0, 3)).toEqual([
        path.resolve(nestedDir),
        path.resolve(path.join(homeDir, "lvl1")),
        path.resolve(homeDir),
      ]);

      fsyncedPaths.length = 0;
      const retryRootChain = ensureDirDurable(nestedDir, 0o700, homeDir);
      expect(retryRootChain.slice(0, 3)).toEqual([
        path.resolve(nestedDir),
        path.resolve(path.join(homeDir, "lvl1")),
        path.resolve(homeDir),
      ]);
      expect(fsyncedPaths.slice(0, 3)).toEqual([
        path.resolve(nestedDir),
        path.resolve(path.join(homeDir, "lvl1")),
        path.resolve(homeDir),
      ]);

      // 1b. vacuumInto into a brand-new multi-level directory fsyncs new segments + pre-existing ancestor before & after publish
      const eng = await createMindEngine({ homeDir, enableVector: false });
      openEngines.push(eng);
      fsyncedPaths.length = 0;
      const deepSnap = path.join(homeDir, "snapA", "snapB", "out.sqlite");
      eng.db.vacuumInto(deepSnap);
      expect(fs.existsSync(deepSnap)).toBe(true);
      const snapA = path.resolve(path.join(homeDir, "snapA"));
      const snapB = path.resolve(path.join(homeDir, "snapA", "snapB"));
      const rootResolved = path.resolve(homeDir);
      // Both during directory creation and after atomic publish
      expect(fsyncedPaths.filter((p) => p === snapB).length).toBeGreaterThanOrEqual(2);
      expect(fsyncedPaths.filter((p) => p === snapA).length).toBeGreaterThanOrEqual(2);
      expect(fsyncedPaths.filter((p) => p === rootResolved).length).toBeGreaterThanOrEqual(2);
      await eng.close();

      // 1c. maybeBackupBeforeMigration on fresh backups/ dir fsyncs backups/ AND its parent homeDir
      const migHome = makeTempDir("meru-r2-premig-dur-");
      await seedAndDowngradeToV18(migHome);
      const migBackups = path.resolve(path.join(migHome, "backups"));
      const migRoot = path.resolve(migHome);
      expect(fs.existsSync(migBackups)).toBe(false);
      fsyncedPaths.length = 0;
      const upgraded = await createMindEngine({
        homeDir: migHome,
        vectorDimensions: 4,
        enableVector: true,
      });
      openEngines.push(upgraded);
      expect(fsyncedPaths.filter((p) => p === migBackups).length).toBeGreaterThanOrEqual(2);
      expect(fsyncedPaths.filter((p) => p === migRoot).length).toBeGreaterThanOrEqual(2);
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
  });

  it("R2-2. [R2-P0-2] detachBoundedString detaches slices from huge parent strings and search extracts bounded detached bestPassage across streaming batches", async () => {
    // Verify detachBoundedString handles empty, ASCII, and multi-byte UTF-8 faithfully
    expect(detachBoundedString("")).toBe("");
    const hugeParent = "A".repeat(500_000) + "中文片段_NEEDLE_42" + "B".repeat(500_000);
    const sliced = hugeParent.slice(499_990, 500_030);
    const detached = detachBoundedString(sliced);
    expect(detached).toBe(sliced);
    expect(detached.length).toBe(40);

    // End-to-end streaming search over > 24 large attachments (each > 250 KiB)
    const homeDir = makeTempDir("meru-r2-detach-passage-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DetachOrg",
      policy: "open",
    });
    const now = new Date().toISOString();
    const bigPad = "DETACH_BATCH_COMMON ".repeat(14_000); // ~280 KiB
    engine.db.transaction(() => {
      for (let i = 0; i < 26; i += 1) {
        const recId = `rec_detach_${String(i).padStart(3, "0")}`;
        const bodyText =
          i === 25
            ? `${bigPad}\nDETACH_FINAL_NEEDLE_7711 exact passage marker.\n${bigPad.slice(0, 5000)}`
            : `${bigPad}\nrow_${i}\n`;
        engine.db.insertRecord({
          id: recId,
          orgId: org.id,
          realmId: rootRealm.id,
          thingId: null,
          kind: "finding",
          extKind: null,
          status: "active",
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          authorId: humanAlice.id,
          authorKind: "human",
          authorFamily: null,
          confirmedByHuman: true,
          title: `Detach candidate ${i}`,
          payload: { body: "DETACH_BATCH_COMMON overview" },
          refs: [],
          externalRef: null,
          sourceRef: null,
          occurredAt: now,
          originSessionId: null,
          sensitivity: "internal",
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
          createdAt: now,
        });
        engine.db.insertEntryBlob({
          id: `att_detach_${String(i).padStart(3, "0")}`,
          orgId: org.id,
          entryId: recId,
          ordinal: 0,
          storageKey: `blobs/att_detach_${i}`,
          filename: `doc-${i}.md`,
          mime: "text/markdown",
          channel: "file",
          bytes: Buffer.byteLength(bodyText, "utf8"),
          sha256: sha256Hex(bodyText),
          companionText: `Doc ${i}`,
          bodyText,
          createdBy: humanAlice.id,
          createdAt: now,
          redactedAt: null,
          purgedAt: null,
        });
        engine.db.upsertFtsItem({
          itemId: recId,
          orgId: org.id,
          sourceType: "record",
          realmId: rootRealm.id,
          status: "active",
          kind: "finding",
          occurredAt: now,
          title: `Detach candidate ${i}`,
          body: `DETACH_BATCH_COMMON overview\n[attachment:doc-${i}.md] Doc ${i}\n${bodyText}`,
        });
      }
    });

    const res = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "DETACH_BATCH_COMMON DETACH_FINAL_NEEDLE_7711",
      limit: 3,
    });
    expect(res.items[0]?.id).toBe("rec_detach_025");
    expect(res.items[0]?.snippet).toContain("DETACH_FINAL_NEEDLE_7711");
  });

  it("R2-3. [R2-P1-4] archiveSeabedEntries rejects embedded NUL bytes in ids, sourceRefPrefix, sourceRefPattern, and reason", async () => {
    const homeDir = makeTempDir("meru-r2-nul-reject-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org } = engine.ledger.createOrg({ name: "NulOrg", policy: "open" });

    const cases: Array<Parameters<typeof engine.db.archiveSeabedEntries>[0]> = [
      {
        orgId: org.id,
        action: "archive",
        ids: ["sea_valid", "sea_\0bad"],
        reason: "cleanup",
        dryRun: true,
        actorId: humanAlice.id,
      },
      {
        orgId: org.id,
        action: "archive",
        sourceRefPrefix: "pka/\0evil",
        reason: "cleanup",
        dryRun: true,
        actorId: humanAlice.id,
      },
      {
        orgId: org.id,
        action: "archive",
        sourceRefPattern: "pka/*\0*",
        reason: "cleanup",
        dryRun: true,
        actorId: humanAlice.id,
      },
      {
        orgId: org.id,
        action: "archive",
        sourceRefPrefix: "pka/ok",
        reason: "bad\0reason",
        dryRun: true,
        actorId: humanAlice.id,
      },
    ];
    for (const tc of cases) {
      expect(() => engine.db.archiveSeabedEntries(tc)).toThrow(
        /Provenance selectors must not contain NUL bytes/,
      );
    }
  });

  it("R2-4. [R2-P1-5 & C2-P2-4] v19 migration and enqueueMissingVectorsForModel share unified historical eligibility (active + superseded + retired records + live & archived seabed) while excluding secret and redacted entries", async () => {
    const homeDir = makeTempDir("meru-r2-hist-vec-");
    const dbPath = path.join(homeDir, "mind.sqlite");

    const seed = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
    });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "HistVecOrg",
      policy: "open",
    });

    const oldRec = await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When selecting legacy cache TTL",
      title: "Legacy cache TTL decision",
      payload: { body: "Old historical TTL was 300s." },
    });
    const activeRec = await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When selecting current cache TTL",
      title: "Current cache TTL decision",
      payload: { body: "Updated TTL is 900s." },
      supersedesIds: [oldRec.id],
    });
    const retiredRec = await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When using deprecated queue",
      title: "Retired queue decision",
      payload: { body: "Deprecated queue setting." },
    });
    await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Retire deprecated queue",
      payload: { body: "Queue removed." },
      retiresIds: [retiredRec.id],
    });
    const secretRec = await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Secret note",
      payload: { body: "Must never be queued." },
      sensitivity: "secret",
    });
    const liveSea = await seed.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Live seabed evidence",
      sourceRef: "hist/live.md",
    });
    const archSea = await seed.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Archived seabed evidence",
      sourceRef: "hist/archived.md",
    });
    seed.db.archiveSeabedEntries({
      orgId: org.id,
      action: "archive",
      ids: [archSea.id],
      reason: "archive before migration test",
      dryRun: false,
      actorId: humanAlice.id,
    });
    await seed.close();

    // Downgrade to v18 with vec_items (keep archived_at dropped as in real v18 -> re-check archived exclusion in enqueueMissingVectorsForModel)
    const raw = new DatabaseSync(dbPath, { allowExtension: true });
    sqliteVec.load(raw);
    try {
      raw.exec(`
        DROP TABLE IF EXISTS vec_embeddings;
        DELETE FROM vec_pending;
        DELETE FROM schema_migrations WHERE version >= 19;
        CREATE VIRTUAL TABLE vec_items USING vec0(
          item_id TEXT PRIMARY KEY,
          realm_id TEXT PARTITION KEY,
          status TEXT,
          source_type TEXT,
          embedding FLOAT[4]
        );
      `);
    } finally {
      raw.close();
    }

    const histEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "hist-m1",
      isAvailable: () => true,
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map((t) =>
          t.includes("Legacy cache TTL")
            ? new Float32Array([1, 0, 0, 0])
            : new Float32Array([0, 1, 0, 0]),
        );
      },
    };

    const migrated = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
      embedder: histEmbedder,
    });
    openEngines.push(migrated);

    // v19 migration MUST requeue ALL historically vector-eligible items (active, superseded,
    // retired records + live & archived seabed) with their canonical status, while excluding secret!
    expect(migrated.db.getPendingVector(activeRec.id)?.status).toBe("active");
    expect(migrated.db.getPendingVector(oldRec.id)?.status).toBe("superseded");
    expect(migrated.db.getPendingVector(retiredRec.id)?.status).toBe("retired");
    expect(migrated.db.getPendingVector(liveSea.id)?.status).toBe("evidence");
    expect(migrated.db.getPendingVector(archSea.id)?.status).toBe("archived");
    expect(migrated.db.getPendingVector(secretRec.id)).toBeNull();

    // Sync under hist-m1, then switch to hist-m2 -> enqueueMissingVectorsForModel uses the EXACT same historical predicate!
    await migrated.sea.syncEmbeddings();
    const enqM2 = migrated.db.enqueueMissingVectorsForModel("hist-m2", 4);
    expect(enqM2).toBeGreaterThanOrEqual(5);
    expect(migrated.db.getPendingVector(oldRec.id)?.status).toBe("superseded");
    expect(migrated.db.getPendingVector(retiredRec.id)?.status).toBe("retired");
    expect(migrated.db.getPendingVector(archSea.id)?.status).toBe("archived");
    expect(migrated.db.getPendingVector(secretRec.id)).toBeNull();

    // Hybrid --history search recovers superseded oldRec semantically under hist-m1!
    const histRes = await migrated.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "unrelated semantic probe",
      history: true,
    });
    expect(histRes.vectorUsed).toBe(true);
    expect(histRes.items.map((i) => i.id)).toContain(oldRec.id);
  });

  it("R2-5. [C2 Class 1] new SqliteDb refuses automatic file replacement without sqlite-vec, and migrateV18StoreOffline builds a verified 0600 v19 store in a fresh directory with 100% parity & asset copy", async () => {
    const workRoot = makeTempDir("meru-c2-offline-mig-");
    const srcHome = path.join(workRoot, "v18-src");
    fs.mkdirSync(srcHome, { recursive: true });
    const fx = await seedAndDowngradeToV18(srcHome);

    // Seed optional asset directories (attachments/, blobs/, drive/) with specific permissions
    fs.mkdirSync(path.join(srcHome, "attachments", "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(srcHome, "attachments", "sub", "note.md"),
      "Attachment content 123",
      { mode: 0o600 },
    );
    fs.mkdirSync(path.join(srcHome, "blobs"), { recursive: true });
    fs.writeFileSync(path.join(srcHome, "blobs", "sha_abc"), "Blob payload", {
      mode: 0o600,
    });
    fs.mkdirSync(path.join(srcHome, "drive"), { recursive: true });
    fs.writeFileSync(path.join(srcHome, "drive", "README.md"), "# Drive doc", {
      mode: 0o640,
    });

    // Record pre-migration change_log sqlite_sequence and row counts
    const beforeRaw = new DatabaseSync(fx.dbPath, { readOnly: true });
    let beforeChangeSeq = 0;
    let beforeRecCount = 0;
    try {
      const seqRow = beforeRaw
        .prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'change_log'`)
        .get() as { seq: number };
      beforeChangeSeq = Number(seqRow.seq);
      const cntRow = beforeRaw
        .prepare(`SELECT COUNT(*) AS c FROM records`)
        .get() as { c: number };
      beforeRecCount = Number(cntRow.c);
    } finally {
      beforeRaw.close();
    }

    // 1. Opening directly WITHOUT sqlite-vec MUST fail closed with v18_vec_items_requires_offline_migration
    expect(
      () =>
        new SqliteDb({
          dbPath: fx.dbPath,
          vectorDimensions: 4,
          enableVector: true,
          sqliteVecLoader: () => {
            throw new Error("no native sqlite-vec on host");
          },
        }),
    ).toThrow(MindError);

    // 2. Active mind.serve.lock refuses offline migration
    const lockPath = path.join(srcHome, "mind.serve.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        url: "http://127.0.0.1:3899",
        startedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const dstLocked = path.join(workRoot, "v19-locked");
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: dstLocked }),
    ).toThrow(/exclusively locked/i);
    expect(fs.existsSync(dstLocked)).toBe(false);
    fs.unlinkSync(lockPath);

    // 3. Hostile targets refused: same dir, inside source, non-empty dir, symlink
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: srcHome }),
    ).toThrow(MindError);
    expect(() =>
      migrateV18StoreOffline({
        sourceHomeDir: srcHome,
        intoDir: path.join(srcHome, "nested-dst"),
      }),
    ).toThrow(MindError);
    const nonEmptyDst = path.join(workRoot, "non-empty");
    fs.mkdirSync(nonEmptyDst);
    fs.writeFileSync(path.join(nonEmptyDst, "existing.txt"), "keep", "utf8");
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: nonEmptyDst }),
    ).toThrow(MindError);
    const symlinkDst = path.join(workRoot, "symlink-dst");
    fs.symlinkSync(path.join(workRoot, "real-empty"), symlinkDst);
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: symlinkDst }),
    ).toThrow(MindError);

    // 4. Clean offline migration into a brand-new directory succeeds with 0600 permissions & 100% parity!
    const dstHome = path.join(workRoot, "v19-dst");
    const migRes = migrateV18StoreOffline({
      sourceHomeDir: srcHome,
      intoDir: dstHome,
    });
    expect(migRes.sourceSchemaVersion).toBe(18);
    expect(migRes.targetSchemaVersion).toBe(19);
    expect(migRes.hadLegacyVecItems).toBe(true);
    expect(migRes.canonicalRowCounts.records).toBe(beforeRecCount);
    expect(migRes.copiedAssetDirs).toEqual(["attachments", "blobs", "drive"]);
    expect(migRes.copiedAssetFiles).toBe(3);
    expect(migRes.vecPendingCount).toBeGreaterThanOrEqual(2);

    const dstDbPath = path.join(dstHome, "mind.sqlite");
    expect(fs.statSync(dstDbPath).mode & 0o177).toBe(0);
    expect(
      fs.readFileSync(
        path.join(dstHome, "attachments", "sub", "note.md"),
        "utf8",
      ),
    ).toBe("Attachment content 123");
    expect(
      fs.readFileSync(path.join(dstHome, "blobs", "sha_abc"), "utf8"),
    ).toBe("Blob payload");
    expect(
      fs.readFileSync(path.join(dstHome, "drive", "README.md"), "utf8"),
    ).toBe("# Drive doc");
    expect(
      fs
        .readdirSync(workRoot)
        .filter((f) => f.startsWith(".meru-migrate-v19-")),
    ).toHaveLength(0);

    // Open migrated v19 store WITHOUT sqlite-vec -> opens cleanly with full FTS & canonical data!
    const db = new SqliteDb({
      dbPath: dstDbPath,
      vectorDimensions: 4,
      enableVector: true,
      sqliteVecLoader: () => {
        throw new Error("no native sqlite-vec on host");
      },
    });
    openDbs.push(db);
    expect(db.isSqliteVecLoaded).toBe(false);
    expect(db.getRecord(fx.recId)?.title).toBe("Legacy v18 decision");
    expect(db.getSeabedEntry(fx.seaId)?.text).toBe("Legacy v18 seabed evidence");

    const ftsHits = db.searchFts({
      query: "Legacy decision",
      realmIds: [fx.rootRealmId],
      includeSuperseded: false,
      limit: 5,
    });
    expect(ftsHits.map((h) => h.itemId)).toContain(fx.recId);
    db.close();

    // Inspect migrated file directly
    const afterRaw = new DatabaseSync(dstDbPath, { readOnly: true });
    try {
      expect(
        afterRaw
          .prepare(
            `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
          )
          .all(),
      ).toHaveLength(0);
      const seqRow = afterRaw
        .prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'change_log'`)
        .get() as { seq: number };
      expect(Number(seqRow.seq)).toBe(beforeChangeSeq);
      const cntRow = afterRaw
        .prepare(`SELECT COUNT(*) AS c FROM records`)
        .get() as { c: number };
      expect(Number(cntRow.c)).toBe(beforeRecCount);
      expect(afterRaw.prepare(`PRAGMA foreign_key_check;`).all()).toHaveLength(
        0,
      );
      expect(afterRaw.prepare(`PRAGMA integrity_check;`).all()).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      afterRaw.close();
    }

    // Source v18 store remains completely untouched at v18 with vec_items intact!
    const srcStillV18 = new DatabaseSync(fx.dbPath, { readOnly: true });
    try {
      const ver = srcStillV18
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(Number(ver.v)).toBe(18);
      expect(
        srcStillV18
          .prepare(`SELECT name FROM sqlite_master WHERE name = 'vec_items'`)
          .all(),
      ).toHaveLength(1);
    } finally {
      srcStillV18.close();
    }

    // 5. Symlink inside source attachments/ is rejected cleanly
    const symWork = makeTempDir("meru-c2-offline-mig-sym-");
    const symSrc = path.join(symWork, "src");
    fs.mkdirSync(symSrc);
    await seedAndDowngradeToV18(symSrc);
    fs.mkdirSync(path.join(symSrc, "attachments"), { recursive: true });
    fs.symlinkSync("/etc/hosts", path.join(symSrc, "attachments", "evil.md"));
    const symDst = path.join(symWork, "dst");
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: symSrc, intoDir: symDst }),
    ).toThrow(MindError);
    expect(fs.existsSync(symDst)).toBe(false);

    // 6. Failure case: corrupted FK in source DB -> fails verification, cleans staging dir, does not create dst
    const failWork = makeTempDir("meru-c2-offline-mig-fail-");
    const homeFail = path.join(failWork, "src");
    fs.mkdirSync(homeFail);
    const fxFail = await seedAndDowngradeToV18(homeFail);
    const corruptRaw = new DatabaseSync(fxFail.dbPath);
    try {
      corruptRaw.exec(`PRAGMA foreign_keys = OFF;`);
      corruptRaw
        .prepare(
          `UPDATE records SET realm_id = 'realm_does_not_exist' WHERE id = ?`,
        )
        .run(fxFail.recId);
    } finally {
      corruptRaw.close();
    }
    const failDst = path.join(failWork, "dst");
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: homeFail, intoDir: failDst }),
    ).toThrow(MindError);
    expect(fs.existsSync(failDst)).toBe(false);
    expect(
      fs
        .readdirSync(failWork)
        .filter((f) => f.startsWith(".meru-migrate-v19-")),
    ).toHaveLength(0);
  });

  it("R2-6. [R2-P1-7] Entry-grouped backfill commits multi-attachment entries atomically in one transaction and rebuild() rolls back body_text on transaction failure", async () => {
    const homeDir = makeTempDir("meru-r2-entry-grouped-bf-");
    const attDir = path.join(homeDir, "attachments");
    const storage = new LocalSignedAttachmentAdapter({ rootDir: attDir });
    const engine = await createMindEngine({
      homeDir,
      enableVector: false,
      attachmentStorage: storage,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "GroupedBfOrg",
      policy: "open",
    });

    const stageAndPromote = async (key: string, content: Buffer) => {
      const tmpKey = `tmp_${key}`;
      const sha = sha256Hex(content);
      await storage.stageLocalStream({
        tmpKey,
        source: Readable.from([content]),
        expectBytes: content.length,
        expectSha256: sha,
      });
      await storage.promote({
        tmpKey,
        finalKey: key,
        expectBytes: content.length,
        expectSha256: sha,
      });
      return { sha, bytes: content.length };
    };

    const now = new Date().toISOString();
    const multiRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Multi-attachment entry",
      payload: { body: "Entry with 3 markdown attachments." },
    });

    for (let i = 0; i < 3; i += 1) {
      const buf = Buffer.from(`MULTI_ATT_PART_${i}_TOKEN`, "utf8");
      const meta = await stageAndPromote(`multi_${i}.md`, buf);
      engine.db.insertEntryBlob({
        id: `att_multi_${i}`,
        orgId: org.id,
        entryId: multiRec.id,
        ordinal: i,
        storageKey: `multi_${i}.md`,
        filename: `part-${i}.md`,
        mime: "text/markdown",
        channel: "file",
        bytes: meta.bytes,
        sha256: meta.sha,
        companionText: `Part ${i}`,
        createdBy: humanAlice.id,
        createdAt: now,
        redactedAt: null,
        purgedAt: null,
      });
    }

    // Backfill must commit ALL 3 attachments of multiRec in ONE FTS upsert / transaction
    const upsertSpy = vi.spyOn(engine.db, "upsertFtsItem");
    const bf = await engine.sea.backfillAttachmentBodyTexts();
    expect(bf.updated).toBe(3);
    expect(bf.reindexedEntries).toBe(1);
    expect(
      upsertSpy.mock.calls.filter(([item]) => item.itemId === multiRec.id),
    ).toHaveLength(1);
    upsertSpy.mockRestore();

    // Now test atomic rebuild() rollback: add a new un-backfilled attachment, force failure inside rebuild() tx
    const rebuildRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Atomic rebuild target",
      payload: { body: "Should stay NULL if rebuild throws." },
    });
    const rbBuf = Buffer.from("REBUILD_ATOMIC_NEEDLE_5521", "utf8");
    const rbMeta = await stageAndPromote("rb_atomic.md", rbBuf);
    engine.db.insertEntryBlob({
      id: "att_rb_atomic",
      orgId: org.id,
      entryId: rebuildRec.id,
      ordinal: 0,
      storageKey: "rb_atomic.md",
      filename: "rb-atomic.md",
      mime: "text/markdown",
      channel: "file",
      bytes: rbMeta.bytes,
      sha256: rbMeta.sha,
      companionText: "Rebuild atomic doc",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });

    const origUpsert = engine.db.upsertFtsItem.bind(engine.db);
    const failSpy = vi
      .spyOn(engine.db, "upsertFtsItem")
      .mockImplementation((item) => {
        if (item.itemId === rebuildRec.id) {
          throw new Error("simulated crash inside rebuild tx");
        }
        return origUpsert(item);
      });
    await expect(engine.sea.rebuild({ restoreDrive: false })).rejects.toThrow(
      /simulated crash inside rebuild tx/,
    );
    failSpy.mockRestore();

    // CRITICAL: body_text MUST still be NULL after failed rebuild transaction!
    expect(engine.db.getEntryBlobById("att_rb_atomic")?.bodyText).toBeUndefined();

    // Retry healthy rebuild -> commits body_text AND indexes into FTS atomically!
    await engine.sea.rebuild({ restoreDrive: false });
    expect(engine.db.getEntryBlobById("att_rb_atomic")?.bodyText).toBe(
      "REBUILD_ATOMIC_NEEDLE_5521",
    );
    const found = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "REBUILD_ATOMIC_NEEDLE_5521",
    });
    expect(found.items.map((i) => i.id)).toEqual([rebuildRec.id]);
  });

  it("R2-7. [R2-P1-8 & R2-P1-9] Scoped revisions eliminate hidden-sibling cursor oracle, visible object unlink invalidates cursor, and page-1 snapshot is atomic across await embedder.embed()", async () => {
    let activeModel = "scoped-m1";
    let pauseOnNextEmbed = false;
    let resolveEmbedPause: (() => void) | null = null;
    let embedPauseEntered: (() => void) | null = null;

    const controlledEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      get modelId() {
        return activeModel;
      },
      isAvailable: () => true,
      async embed(): Promise<Float32Array | null> {
        if (pauseOnNextEmbed) {
          pauseOnNextEmbed = false;
          if (embedPauseEntered) embedPauseEntered();
          await new Promise<void>((resolve) => {
            resolveEmbedPause = resolve;
          });
        }
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };

    const homeDir = makeTempDir("meru-r2-scoped-cursor-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder: controlledEmbedder,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ScopedCursorOrg",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamHidden = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-hidden",
      name: "Hidden Sibling",
    });

    const svcObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "scoped-api",
    });

    const visRecs: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const r = await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: teamA.id,
        kind: "finding",
        title: `SCOPED_ITEM ${i}`,
        payload: { body: `Visible scoped item ${i}.` },
        occurredAt: `2026-12-0${i}T10:00:00.000Z`,
        objectIds: [svcObj.id],
      });
      visRecs.push(r.id);
    }
    await engine.sea.syncEmbeddings();

    // Page 1 in teamA (hybrid mode)
    const p1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      about: "service:scoped-api",
      query: "SCOPED_ITEM",
      limit: 1,
    });
    expect(p1.vectorUsed).toBe(true);
    expect(p1.nextCursor).toMatch(/^s2:1:hybrid:/);

    // Mutate HIDDEN sibling realm (record + seabed + vectors) -> MUST NOT trigger cursor_stale on teamA!
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamHidden.id,
      kind: "finding",
      title: "Hidden sibling SCOPED_ITEM write",
      payload: { body: "Must not affect teamA cursor." },
    });
    await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: teamHidden.id,
      kind: "evidence",
      text: "Hidden seabed SCOPED_ITEM",
      sourceRef: "hidden/item.md",
    });
    await engine.sea.syncEmbeddings();

    const p2AfterHidden = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      about: "service:scoped-api",
      query: "SCOPED_ITEM",
      limit: 1,
      cursor: p1.nextCursor!,
    });
    expect(p2AfterHidden.items).toHaveLength(1);
    expect(p2AfterHidden.items[0]!.id).not.toBe(p1.items[0]!.id);
    expect(p2AfterHidden.nextCursor).toMatch(/^s2:2:hybrid:/);

    // Changing embedding model invalidates hybrid cursor with cursor_stale
    activeModel = "scoped-m2";
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: teamA.id,
        about: "service:scoped-api",
        query: "SCOPED_ITEM",
        limit: 1,
        cursor: p2AfterHidden.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );
    activeModel = "scoped-m1";

    // Visible object UNLINK invalidates cursor with cursor_stale!
    engine.objects.unlinkEntryObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      entryId: visRecs[0]!,
      objectId: svcObj.id,
    });
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: teamA.id,
        about: "service:scoped-api",
        query: "SCOPED_ITEM",
        limit: 1,
        cursor: p2AfterHidden.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );

    // [R2-P1-9] Atomic page-1 snapshot across `await embedder.embed(...)`:
    // Mutate visible realm WHILE page-1 embedder.embed is paused -> page-1 reads post-await
    // snapshot atomically and its nextCursor paginates cleanly with ZERO torn snapshot!
    const enteredPromise = new Promise<void>((resolve) => {
      embedPauseEntered = resolve;
    });
    pauseOnNextEmbed = true;
    const p1Promise = engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      query: "SCOPED_ITEM",
      limit: 1,
    });
    await enteredPromise;

    const midFlightRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "SCOPED_ITEM 99",
      payload: { body: "Inserted mid-await before synchronous SQLite reads!" },
      occurredAt: "2026-12-25T10:00:00.000Z",
    });
    resolveEmbedPause!();

    const atomicP1 = await p1Promise;
    expect(atomicP1.vectorUsed).toBe(true);
    expect(atomicP1.items[0]!.id).toBe(midFlightRec.id);
    expect(atomicP1.nextCursor).toBeTruthy();

    // Page 2 immediately using atomicP1.nextCursor succeeds cleanly with zero cursor_stale
    const atomicP2 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      query: "SCOPED_ITEM",
      limit: 1,
      cursor: atomicP1.nextCursor!,
    });
    expect(atomicP2.items).toHaveLength(1);
    expect(atomicP2.items[0]!.id).not.toBe(midFlightRec.id);
  });

  it("R2-8. [R2-P1-10] syncEmbeddings puts wrong-dimension HTTP 200 and HTTP 400 invalid-model provider responses into transient backoff without burning terminal attempts", async () => {
    let serverMode: "wrong_dims" | "bad_model" = "wrong_dims";
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (serverMode === "wrong_dims") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [{ index: 0, embedding: [1, 0] }], // 2 dims instead of expected 4
            }),
          );
          return;
        }
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "model 'bogus-model' not found" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const embedder = new OpenAICompatibleEmbedder({
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      model: "bogus-model",
      dimensions: 4,
    });

    try {
      const homeDir = makeTempDir("meru-r2-sync-transient-");
      const engine = await createMindEngine({
        homeDir,
        enableVector: true,
        vectorDimensions: 4,
        embedder,
      });
      openEngines.push(engine);
      const { rootRealm } = engine.ledger.createOrg({
        name: "TransientSyncOrg",
        policy: "open",
      });
      const rec = await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: "Valid record facing misconfigured embedder",
        payload: { body: "Must never be marked terminal on provider error." },
      });

      // 1) HTTP 200 wrong dimensions -> transient backoff, attempts stays 0
      serverMode = "wrong_dims";
      const r1 = await engine.sea.syncEmbeddings();
      expect(r1.failed).toBe(1);
      expect(r1.terminalFailed).toBe(0);
      expect(r1.retryableRemaining).toBe(1);
      expect(engine.db.getPendingVector(rec.id)?.attempts).toBe(0);
      expect(engine.db.getPendingVector(rec.id)?.retryAfter).not.toBeNull();
      expect(engine.db.getPendingVector(rec.id)?.lastError).toMatch(/^transient:1:/);

      // 2) Clear retry_after and switch to HTTP 400 invalid-model -> still transient backoff, attempts STILL 0
      engine.db.markVectorPending({
        ...engine.db.getPendingVector(rec.id)!,
        retryAfter: null,
      });
      serverMode = "bad_model";
      const r2 = await engine.sea.syncEmbeddings();
      expect(r2.failed).toBe(1);
      expect(r2.terminalFailed).toBe(0);
      expect(r2.retryableRemaining).toBe(1);
      expect(engine.db.getPendingVector(rec.id)?.attempts).toBe(0);
      expect(engine.db.getPendingVector(rec.id)?.lastError).toMatch(/^transient:2:/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("R2-9. [R2-P1-12] Portable JS vector search streams via stmt.iterate() with O(limit) bounded top-K heap and exact multi-chunk MIN(distance) + itemId tie-breaking", () => {
    const homeDir = makeTempDir("meru-r2-stream-vec-");
    const dbPath = path.join(homeDir, "mind.sqlite");
    const db = new SqliteDb({
      dbPath,
      vectorDimensions: 4,
      enableVector: true,
      sqliteVecLoader: () => {
        throw new Error("force portable JS path");
      },
    });
    openDbs.push(db);
    expect(db.isSqliteVecLoaded).toBe(false);

    const now = new Date().toISOString();
    db.insertOrg({
      id: "org_sv",
      name: "StreamVecOrg",
      isPersonalRoot: false,
      policy: "open",
      createdAt: now,
    });
    db.insertRealm({
      id: "realm_sv",
      orgId: "org_sv",
      parentId: null,
      slug: "root",
      path: "/",
      name: "Root",
      archivedAt: null,
      createdAt: now,
    });

    // Seed 40 multi-chunk items (80 rows) with known angles + intentional ties
    db.transaction(() => {
      for (let i = 0; i < 40; i += 1) {
        const id = `rec_sv_${String(i).padStart(3, "0")}`;
        db.upsertFtsItem({
          itemId: id,
          orgId: "org_sv",
          sourceType: "record",
          realmId: "realm_sv",
          status: "active",
          kind: "finding",
          occurredAt: now,
          title: `Doc ${i}`,
          body: `Body ${i}`,
        });
        // Chunk 0 is orthogonal (distance = sqrt(2))
        db.upsertVectorItem({
          itemId: id,
          sourceType: "record",
          realmId: "realm_sv",
          status: "active",
          embedding: new Float32Array([0, 0, 1, 0]),
          chunkNo: 0,
          model: "sv-m1",
          contentSha256: `sha_${i}`,
          replaceExistingChunks: true,
        });
        // Chunk 1 carries the real angle: items 10 and 20 tie at exact match [1, 0, 0, 0]!
        const angle =
          i === 10 || i === 20
            ? 0
            : ((i + 1) / 41) * (Math.PI / 2);
        db.upsertVectorItem({
          itemId: id,
          sourceType: "record",
          realmId: "realm_sv",
          status: "active",
          embedding: new Float32Array([Math.cos(angle), Math.sin(angle), 0, 0]),
          chunkNo: 1,
          model: "sv-m1",
          contentSha256: `sha_${i}`,
          replaceExistingChunks: false,
        });
      }
    });

    // Spy on rawDb.prepare to verify `.iterate()` is used and `.all()` is NEVER called for vector scan
    const internalRaw = (db as unknown as { rawDb: DatabaseSync }).rawDb;
    let iterateCalls = 0;
    let allCalls = 0;
    const origPrepare = internalRaw.prepare.bind(internalRaw);
    const prepSpy = vi
      .spyOn(internalRaw, "prepare")
      .mockImplementation((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes("FROM vec_embeddings")) {
          const origIter = stmt.iterate.bind(stmt);
          const origAll = stmt.all.bind(stmt);
          stmt.iterate = ((...args: unknown[]) => {
            iterateCalls += 1;
            return origIter(...(args as []));
          }) as typeof stmt.iterate;
          stmt.all = ((...args: unknown[]) => {
            allCalls += 1;
            return origAll(...(args as []));
          }) as typeof stmt.all;
        }
        return stmt;
      });

    try {
      const top5 = db.searchVectors({
        embedding: new Float32Array([1, 0, 0, 0]),
        realmIds: ["realm_sv"],
        includeSuperseded: false,
        model: "sv-m1",
        limit: 5,
      });
      expect(iterateCalls).toBe(1);
      expect(allCalls).toBe(0);
      expect(top5).toHaveLength(5);
      // Exact match ties ordered by itemId ASC: rec_sv_010, rec_sv_020, then rec_sv_000, rec_sv_001, rec_sv_002
      expect(top5.map((h) => h.itemId)).toEqual([
        "rec_sv_010",
        "rec_sv_020",
        "rec_sv_000",
        "rec_sv_001",
        "rec_sv_002",
      ]);
      expect(top5[0]!.distance).toBeCloseTo(0, 5);
      expect(top5[1]!.distance).toBeCloseTo(0, 5);
      for (let i = 1; i < top5.length; i += 1) {
        expect(top5[i]!.distance).toBeGreaterThanOrEqual(top5[i - 1]!.distance);
      }
    } finally {
      prepSpy.mockRestore();
    }
  });

  it("R2-10. [R2-P1-15] Redacting a record atomically scrubs its appliesWhen plaintext from meta['reclassify_batch:*'] receipts and marks them invalidatedByRedaction", async () => {
    const homeDir = makeTempDir("meru-r2-scrub-reclassify-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "ScrubReclassOrg",
      policy: "open",
    });

    const sensitiveRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "SECRET_CONDITION_MUST_BE_SCRUBBED_9001",
      title: "Sensitive decision",
      payload: { body: "Sensitive body." },
    });
    const safeRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "SAFE_CONDITION_KEEP_INTACT",
      title: "Safe decision",
      payload: { body: "Safe body." },
    });

    // Save a realistic reclassify batch receipt referencing both records
    const receiptHash = "reclass_hash_r2_test";
    engine.db.saveReclassifyBatchReceipt(receiptHash, {
      dryRun: false,
      totalRequested: 2,
      changedCount: 2,
      changes: [
        {
          id: sensitiveRec.id,
          realmId: rootRealm.id,
          fromKind: "decision",
          toKind: "finding",
          contentHash: "h1",
          reason: "reclassify batch",
          fromAppliesWhen: "SECRET_CONDITION_MUST_BE_SCRUBBED_9001",
          toAppliesWhen: null,
        },
        {
          id: safeRec.id,
          realmId: rootRealm.id,
          fromKind: "decision",
          toKind: "finding",
          contentHash: "h2",
          reason: "reclassify batch",
          fromAppliesWhen: "SAFE_CONDITION_KEEP_INTACT",
          toAppliesWhen: null,
        },
      ],
      undoManifest: [
        {
          id: sensitiveRec.id,
          expectedKind: "finding",
          expectedContentHash: "h1",
          targetKind: "decision",
          reason: "undo: reclassify batch",
          appliesWhen: "SECRET_CONDITION_MUST_BE_SCRUBBED_9001",
        },
        {
          id: safeRec.id,
          expectedKind: "finding",
          expectedContentHash: "h2",
          targetKind: "decision",
          reason: "undo: reclassify batch",
          appliesWhen: "SAFE_CONDITION_KEEP_INTACT",
        },
      ],
    });

    // Redact sensitiveRec -> MUST atomically replace entire receipt with zero-plaintext tombstone!
    await engine.ledger.redact({
      actor: humanAlice,
      entryId: sensitiveRec.id,
      reason: "purge secret applies_when",
    });

    const rawMetaVal = engine.db.getMeta(`reclassify_batch:${receiptHash}`)!;
    expect(rawMetaVal).not.toContain("SECRET_CONDITION_MUST_BE_SCRUBBED_9001");
    expect(rawMetaVal).not.toContain("SAFE_CONDITION_KEEP_INTACT");
    expect(rawMetaVal).not.toContain("reclassify batch");
    expect(rawMetaVal).not.toContain("changes");
    expect(rawMetaVal).not.toContain("undoManifest");
    expect(rawMetaVal).not.toContain("appliesWhen");
    expect(rawMetaVal).not.toContain("reason");

    const tombstone = engine.db.findReclassifyBatchReceiptByHash<{
      manifestHash: string;
      invalidatedByRedaction: boolean;
      invalidatedAt: string;
    }>(receiptHash);
    expect(tombstone).not.toBeNull();
    expect(Object.keys(tombstone!).sort()).toEqual([
      "invalidatedAt",
      "invalidatedByRedaction",
      "manifestHash",
    ]);
    expect(tombstone!.manifestHash).toBe(receiptHash);
    expect(tombstone!.invalidatedByRedaction).toBe(true);
    expect(Number.isFinite(Date.parse(tombstone!.invalidatedAt))).toBe(true);
  });

  it("R2-11. [R2-P1-16] Canonical text changes purge ALL models' vectors so switching back to an earlier model never reactivates stale pre-edit vectors", async () => {
    let activeModel = "model-alpha";
    const switchEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      get modelId() {
        return activeModel;
      },
      isAvailable: () => true,
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map((t) =>
          t.includes("AFTER_EDIT_CONDITION")
            ? new Float32Array([0, 1, 0, 0])
            : new Float32Array([1, 0, 0, 0]),
        );
      },
    };

    const homeDir = makeTempDir("meru-r2-model-invalidate-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder: switchEmbedder,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ModelInvOrg",
      policy: "open",
    });
    const rec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Mutable appliesWhen record",
      payload: { body: "Canonical content." },
    });

    // Index under model-alpha, then switch to model-beta and index as well
    await engine.sea.syncEmbeddings();
    activeModel = "model-beta";
    await engine.sea.syncEmbeddings();

    // Both models exist in vec_embeddings before canonical text edit
    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    const beforeModels = (
      rawDb
        .prepare(`SELECT model FROM vec_embeddings WHERE item_id = ? ORDER BY model ASC`)
        .all(rec.id) as Array<{ model: string }>
    ).map((r) => r.model);
    expect(beforeModels).toEqual(["model-alpha", "model-beta"]);

    // Edit canonical applies_when via reclassifyRecordKind -> MUST delete BOTH model-alpha AND model-beta rows!
    const ok = engine.db.reclassifyRecordKind({
      id: rec.id,
      orgId: org.id,
      expectedKind: "finding",
      targetKind: "decision",
      appliesWhen: "AFTER_EDIT_CONDITION",
    });
    expect(ok).toBe(true);
    const afterEditCount = rawDb
      .prepare(`SELECT COUNT(*) AS c FROM vec_embeddings WHERE item_id = ?`)
      .get(rec.id) as { c: number };
    expect(Number(afterEditCount.c)).toBe(0);

    // Sync under model-beta, then switch BACK to model-alpha -> model-alpha MUST re-embed fresh text (NOT reactivate stale pre-edit [1,0,0,0])!
    await engine.sea.syncEmbeddings();
    activeModel = "model-alpha";
    const enqBack = engine.db.enqueueMissingVectorsForModel("model-alpha", 4);
    expect(enqBack).toBe(1);
    await engine.sea.syncEmbeddings();

    const hits = engine.db.searchVectors({
      embedding: new Float32Array([0, 1, 0, 0]),
      realmIds: [rootRealm.id],
      includeSuperseded: false,
      model: "model-alpha",
      limit: 5,
    });
    expect(hits[0]?.itemId).toBe(rec.id);
    expect(hits[0]!.distance).toBeCloseTo(0, 5);
  });

  it("R2-12. [R2-P2-1] Full-text identifier presence outside winning 2000-char passage and capped FTS probe inconclusive prevent false absentTerms", async () => {
    const homeDir = makeTempDir("meru-r2-ident-presence-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "IdentPresenceOrg",
      policy: "open",
    });

    // 12a. Long document (> 5000 chars): passage 0 has strong matches for 3 query terms,
    // while exact identifier `agent-worker` appears ONLY at char ~4500 (outside winning 2000-char passage!)
    const longBody =
      "alpha_cluster beta_scheduler gamma_router overview with alpha_cluster beta_scheduler gamma_router details.\n" +
      "filler_padding ".repeat(320) +
      "\nLate section confirms agent-worker handles failover cleanly.\n";
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Long multi-passage architecture doc",
      payload: { body: longBody },
    });

    const longRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "alpha_cluster beta_scheduler gamma_router agent-worker",
    });
    expect(longRes.items).toHaveLength(1);
    expect(longRes.absentTerms ?? []).not.toContain("agent-worker");

    // 12b. Capped probe inconclusive: seed 55 newer punctuation-folded false-positive docs ("probe worker")
    // plus 1 older true match ("probe-worker") pushed beyond the 50-row probe cap -> MUST NOT report absent!
    const now = new Date().toISOString();
    engine.db.transaction(() => {
      const trueId = "rec_probe_true_old";
      engine.db.insertRecord({
        id: trueId,
        orgId: org.id,
        realmId: rootRealm.id,
        thingId: null,
        kind: "finding",
        extKind: null,
        status: "active",
        supersedesId: null,
        supersedesIds: [],
        supersededById: null,
        authorId: humanAlice.id,
        authorKind: "human",
        authorFamily: null,
        confirmedByHuman: true,
        title: "Legacy probe-worker note",
        payload: { body: "Confirmed probe-worker exact identifier." },
        refs: [],
        externalRef: null,
        sourceRef: null,
        occurredAt: "2024-01-01T00:00:00.000Z",
        originSessionId: null,
        sensitivity: "internal",
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
        createdAt: now,
      });
      engine.db.upsertFtsItem({
        itemId: trueId,
        orgId: org.id,
        sourceType: "record",
        realmId: rootRealm.id,
        status: "active",
        kind: "finding",
        occurredAt: "2024-01-01T00:00:00.000Z",
        title: "Legacy probe-worker note",
        body: "Confirmed probe-worker exact identifier.",
      });

      for (let i = 0; i < 55; i += 1) {
        const id = `rec_probe_fp_${String(i).padStart(3, "0")}`;
        const occ = `2026-12-${String((i % 20) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z`;
        engine.db.insertRecord({
          id,
          orgId: org.id,
          realmId: rootRealm.id,
          thingId: null,
          kind: "finding",
          extKind: null,
          status: "active",
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          authorId: humanAlice.id,
          authorKind: "human",
          authorFamily: null,
          confirmedByHuman: true,
          title: `Recent probe worker log ${i}`,
          payload: { body: `Mentions probe worker without hyphen #${i}.` },
          refs: [],
          externalRef: null,
          sourceRef: null,
          occurredAt: occ,
          originSessionId: null,
          sensitivity: "internal",
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
          createdAt: now,
        });
        engine.db.upsertFtsItem({
          itemId: id,
          orgId: org.id,
          sourceType: "record",
          realmId: rootRealm.id,
          status: "active",
          kind: "finding",
          occurredAt: occ,
          title: `Recent probe worker log ${i}`,
          body: `Mentions probe worker without hyphen #${i}.`,
        });
      }
    });

    // In --sort recent mode, confirmVisibleIdentifierMatch runs the 50-row bounded probe:
    // because probeRes.total (56) > probeRes.rows.length (50), probe is inconclusive -> NOT falsely absent!
    const cappedProbeRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "probe-worker",
      sort: "recent",
    });
    expect(cappedProbeRes.absentTerms ?? []).not.toContain("probe-worker");
  });

  it("R2-13. [R2-P2-2] recordRestoreVerification and recordRestoreVerificationOnRawDb enforce atomic monotonic timestamps and clear stale bundle digests", async () => {
    const homeDir = makeTempDir("meru-r2-restore-ver-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    // 1) Initial write with digest
    const r1 = engine.db.recordRestoreVerification({
      verifiedAt: "2026-12-22T10:00:00.000Z",
      bundleId: "bundle_001",
      bundleSha256: "a".repeat(64),
    });
    expect(r1).toEqual({
      updated: true,
      current: {
        verifiedAt: "2026-12-22T10:00:00.000Z",
        bundleId: "bundle_001",
        bundleSha256: "a".repeat(64),
      },
    });
    expect(engine.db.getMeta("last_restore_verified_at")).toBe(
      "2026-12-22T10:00:00.000Z",
    );
    expect(engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(
      "a".repeat(64),
    );

    // 2) Delayed older and equal timestamps are rejected monotonically without clobbering
    const older = engine.db.recordRestoreVerification({
      verifiedAt: "2026-12-22T09:59:59.000Z",
      bundleId: "bundle_old",
      bundleSha256: "b".repeat(64),
    });
    expect(older.updated).toBe(false);
    expect(older.current).toEqual(r1.current);

    const equal = engine.db.recordRestoreVerification({
      verifiedAt: "2026-12-22T10:00:00.000Z",
      bundleId: "bundle_eq",
      bundleSha256: "c".repeat(64),
    });
    expect(equal.updated).toBe(false);
    expect(equal.current).toEqual(r1.current);
    expect(engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(
      "a".repeat(64),
    );

    // 3) Newer verification WITHOUT bundleSha256 MUST delete old meta['last_restore_verified_bundle_sha256']!
    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    const r2 = recordRestoreVerificationOnRawDb(rawDb, {
      verifiedAt: "2026-12-22T12:00:00.000Z",
      bundleId: "bundle_002",
    });
    expect(r2).toEqual({
      updated: true,
      current: {
        verifiedAt: "2026-12-22T12:00:00.000Z",
        bundleId: "bundle_002",
        bundleSha256: null,
      },
    });
    expect(engine.db.getMeta("last_restore_verified_at")).toBe(
      "2026-12-22T12:00:00.000Z",
    );
    expect(engine.db.getMeta("last_restore_verified_bundle_sha256")).toBeNull();
    expect(engine.db.getMetaJson("last_restore_verified")).toEqual(r2.current);
  });
});

describe("v0.10.0 Cycle 2 — Strictly Scoped Cursor Invalidation, Pinned Zero-Sorter Vector Scans, Same-ms Vector CAS & Disk-Staged Rebuild", () => {
  it("C2-1. [Class 2] Archiving unreadable sibling /b or linking hidden /b entry to root object NEVER invalidates /a cursor; unmounting readable object realm during --in /child DOES invalidate cursor", async () => {
    const homeDir = makeTempDir("meru-c2-cursor-isolation-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "C2CursorOrg",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "a",
      name: "Team A",
    });
    const childA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: teamA.id,
      slug: "child",
      name: "Child A",
    });
    const teamB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "b",
      name: "Hidden Sibling B",
    });
    const objRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ext-objs",
      name: "External Object Realm",
    });

    // Mount objRealm onto BOTH teamA and childA so childA can link to extObj while
    // searching `--in /a/child` excludes objRealm from candidateLedgerIds!
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      targetRealmId: objRealm.id,
      scope: "ledger",
    });
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: childA.id,
      targetRealmId: objRealm.id,
      scope: "ledger",
    });

    const rootSharedObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "root-shared-svc",
    });
    const extObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: objRealm.id,
      kind: "service",
      name: "ext-mounted-svc",
    });

    // Seed 3 records in /a/child (linking one to extObj and one to rootSharedObj)
    for (let i = 1; i <= 3; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: childA.id,
        kind: "finding",
        title: `C2_CURSOR_NEEDLE ${i}`,
        payload: { body: `Child A record ${i} for C2_CURSOR_NEEDLE.` },
        occurredAt: `2026-12-0${i}T10:00:00.000Z`,
        objectIds: i === 1 ? [extObj.id, rootSharedObj.id] : [rootSharedObj.id],
      });
    }

    // Seed a hidden record in /b (unlinked initially)
    const hiddenBRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamB.id,
      kind: "finding",
      title: "Hidden B record",
      payload: { body: "Unreadable by /a." },
    });

    // 1. Page 1 in /a (searching `--in /a/child`)
    const p1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      in: "/a/child",
      query: "C2_CURSOR_NEEDLE",
      limit: 1,
    });
    expect(p1.items).toHaveLength(1);
    expect(p1.nextCursor).toMatch(/^s2:1:lexical:/);

    // 2. Link hidden /b record to root-owned object + archive unreadable sibling /b!
    const rootLexRevBefore = engine.db.getMeta(`rev:L:${rootRealm.id}`);
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: teamB.id,
      entryId: hiddenBRec.id,
      objectId: rootSharedObj.id,
    });
    expect(engine.db.getMeta(`rev:L:${rootRealm.id}`)).toBe(rootLexRevBefore);

    engine.ledger.archiveRealm({
      actor: humanAlice,
      orgId: org.id,
      realmId: teamB.id,
    });

    // /a's cursor MUST remain 100% valid after BOTH hidden /b -> root object link AND /b archive!
    const p2AfterHidden = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      in: "/a/child",
      query: "C2_CURSOR_NEEDLE",
      limit: 1,
      cursor: p1.nextCursor!,
    });
    expect(p2AfterHidden.items).toHaveLength(1);
    expect(p2AfterHidden.items[0]!.id).not.toBe(p1.items[0]!.id);
    expect(p2AfterHidden.nextCursor).toMatch(/^s2:2:lexical:/);

    // 3. Unmounting readable object realm `/ext-objs` outside `--in /a/child` MUST invalidate cursor!
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      targetRealmId: objRealm.id,
    });
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: teamA.id,
        in: "/a/child",
        query: "C2_CURSOR_NEEDLE",
        limit: 1,
        cursor: p2AfterHidden.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );

    // 4. Re-mount `/ext-objs`, get fresh cursor, then ARCHIVE `/ext-objs` -> MUST also invalidate cursor!
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      targetRealmId: objRealm.id,
      scope: "ledger",
    });
    const p1Remounted = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      in: "/a/child",
      query: "C2_CURSOR_NEEDLE",
      limit: 1,
    });
    engine.ledger.archiveRealm({
      actor: humanAlice,
      orgId: org.id,
      realmId: objRealm.id,
    });
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: teamA.id,
        in: "/a/child",
        query: "C2_CURSOR_NEEDLE",
        limit: 1,
        cursor: p1Remounted.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );

    // 5. historicalAllowedEntryIdsHash binding: unlinking a superseded record from --about object invalidates history=false cursor!
    const oldAboutRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: childA.id,
      kind: "finding",
      title: "C2_HIST_ABOUT old",
      payload: { body: "Superseded entry linked to rootSharedObj." },
      objectIds: [rootSharedObj.id],
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: childA.id,
      kind: "finding",
      title: "C2_HIST_ABOUT new",
      payload: { body: "Supersedes old entry." },
      supersedesIds: [oldAboutRec.id],
      objectIds: [rootSharedObj.id],
    });
    const p1About = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: teamA.id,
      about: "service:root-shared-svc",
      query: "C2_CURSOR_NEEDLE",
      limit: 1,
    });
    expect(p1About.nextCursor).toBeTruthy();
    engine.objects.unlinkEntryObject({
      actor: humanAlice,
      viewerRealmId: childA.id,
      entryId: oldAboutRec.id,
      objectId: rootSharedObj.id,
    });
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: teamA.id,
        about: "service:root-shared-svc",
        query: "C2_CURSOR_NEEDLE",
        limit: 1,
        cursor: p1About.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );
  });

  it("C2-2. [Class 3A] Portable JS searchVectors pins INDEXED BY + CROSS JOIN with ZERO USE TEMP B-TREE FOR ORDER BY before ANALYZE, after ANALYZE at 10 rows, and after 1,000+ rows with stale stats", () => {
    const homeDir = makeTempDir("meru-c2-vec-eqp-");
    const dbPath = path.join(homeDir, "mind.sqlite");
    const db = new SqliteDb({
      dbPath,
      vectorDimensions: 4,
      enableVector: true,
      sqliteVecLoader: () => {
        throw new Error("force portable JS vector scan");
      },
    });
    openDbs.push(db);
    expect(db.isSqliteVecLoaded).toBe(false);

    const now = new Date().toISOString();
    db.insertOrg({
      id: "org_eqp",
      name: "EqpOrg",
      isPersonalRoot: false,
      policy: "open",
      createdAt: now,
    });
    db.insertRealm({
      id: "realm_eqp",
      orgId: "org_eqp",
      parentId: null,
      slug: "root",
      path: "/",
      name: "Root",
      archivedAt: null,
      createdAt: now,
    });

    const rawDb = (db as unknown as { rawDb: DatabaseSync }).rawDb;

    const assertZeroTempBtreeOnSearch = (
      label: string,
      opts: { model?: string; allowedEntryIds?: string[] },
    ): void => {
      const captured: Array<{ sql: string; args: unknown[] }> = [];
      const origPrepare = rawDb.prepare.bind(rawDb);
      const spy = vi
        .spyOn(rawDb, "prepare")
        .mockImplementation((sql: string) => {
          const stmt = origPrepare(sql);
          if (sql.includes("FROM vec_embeddings")) {
            const origIter = stmt.iterate.bind(stmt);
            stmt.iterate = ((...args: unknown[]) => {
              captured.push({ sql, args });
              return origIter(...(args as []));
            }) as typeof stmt.iterate;
          }
          return stmt;
        });
      try {
        db.searchVectors({
          embedding: new Float32Array([1, 0, 0, 0]),
          realmIds: ["realm_eqp"],
          includeSuperseded: false,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.allowedEntryIds
            ? { allowedEntryIds: opts.allowedEntryIds }
            : {}),
          limit: 5,
        });
      } finally {
        spy.mockRestore();
      }
      expect(captured.length, `${label}: expected vector query`).toBe(1);
      const { sql, args } = captured[0]!;
      const planRows = rawDb
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(args as Array<string | number | Uint8Array | null>)) as Array<{
        detail: string;
      }>;
      const details = planRows.map((r) => String(r.detail));
      for (const line of details) {
        expect(line, `${label} plan: ${details.join(" | ")}`).not.toMatch(
          /USE TEMP B-TREE FOR ORDER BY/i,
        );
      }
      if (opts.model) {
        expect(details.join(" | ")).toContain("idx_vec_embeddings_model_item");
      } else {
        expect(details.join(" | ")).toContain(
          "sqlite_autoindex_vec_embeddings_1",
        );
      }
    };

    const seedRange = (start: number, end: number): void => {
      db.transaction(() => {
        for (let i = start; i < end; i += 1) {
          const id = `rec_eqp_${String(i).padStart(4, "0")}`;
          db.upsertFtsItem({
            itemId: id,
            orgId: "org_eqp",
            sourceType: "record",
            realmId: "realm_eqp",
            status: "active",
            kind: "finding",
            occurredAt: now,
            title: `Eqp ${i}`,
            body: `Body ${i}`,
          });
          db.upsertVectorItem({
            itemId: id,
            sourceType: "record",
            realmId: "realm_eqp",
            status: "active",
            embedding: new Float32Array([
              i === 5 ? 1 : 0,
              i === 5 ? 0 : 1,
              0,
              0,
            ]),
            model: "eqp-m1",
            contentSha256: `sha_${i}`,
          });
        }
      });
    };

    // Phase 1: BEFORE ANALYZE
    assertZeroTempBtreeOnSearch("pre-analyze with model", { model: "eqp-m1" });
    assertZeroTempBtreeOnSearch("pre-analyze without model", {});

    // Phase 2: AFTER ANALYZE at 10 rows
    seedRange(0, 10);
    rawDb.exec("ANALYZE;");
    assertZeroTempBtreeOnSearch("post-analyze-10 with model", {
      model: "eqp-m1",
    });
    assertZeroTempBtreeOnSearch("post-analyze-10 without model", {});
    assertZeroTempBtreeOnSearch("post-analyze-10 with allowedEntryIds", {
      model: "eqp-m1",
      allowedEntryIds: ["rec_eqp_0005", "rec_eqp_0007"],
    });

    // Phase 3: AFTER inserting 1,100+ rows with STALE ANALYZE stats
    seedRange(10, 1120);
    assertZeroTempBtreeOnSearch("stale-stats-1120 with model", {
      model: "eqp-m1",
    });
    assertZeroTempBtreeOnSearch("stale-stats-1120 without model", {});
    assertZeroTempBtreeOnSearch("stale-stats-1120 without model + allowedIds", {
      allowedEntryIds: ["rec_eqp_0005", "rec_eqp_1100"],
    });

    // Sanity check accuracy at 1,120 rows
    const top1 = db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: ["realm_eqp"],
      includeSuperseded: false,
      model: "eqp-m1",
      limit: 1,
    });
    expect(top1[0]?.itemId).toBe("rec_eqp_0005");
    expect(top1[0]!.distance).toBeCloseTo(0, 5);
  });

  it("C2-3. [Class 3B] Same-millisecond requeue during await embed() discards stale vector via monotonic rowid CAS (zero resurrection)", async () => {
    const fixedIso = "2026-12-22T12:00:00.000Z";
    let pauseFirstBatch = true;
    let embedEntered: (() => void) | null = null;
    let resumeEmbed: (() => void) | null = null;
    let callNum = 0;

    const raceEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "cas-m1",
      isAvailable: () => true,
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([0, 1, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        callNum += 1;
        if (pauseFirstBatch) {
          pauseFirstBatch = false;
          if (embedEntered) embedEntered();
          await new Promise<void>((resolve) => {
            resumeEmbed = resolve;
          });
          // Return STALE vector [1, 0, 0, 0] from pre-edit text!
          return texts.map(() => new Float32Array([1, 0, 0, 0]));
        }
        // Second call returns FRESH post-edit vector [0, 1, 0, 0]
        return texts.map(() => new Float32Array([0, 1, 0, 0]));
      },
    };

    const homeDir = makeTempDir("meru-c2-vec-cas-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder: raceEmbedder,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "VecCasOrg",
      policy: "open",
    });

    const rec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Race target record",
      payload: { body: "Initial text before same-ms edit." },
    });

    // Force exact same queuedAt timestamp on initial pending row (sole row in vec_pending!)
    engine.db.markVectorPending({
      itemId: rec.id,
      sourceType: "record",
      orgId: org.id,
      realmId: rootRealm.id,
      status: "active",
      text: "",
      queuedAt: fixedIso,
    });
    const pendingBefore = engine.db.getPendingVector(rec.id)!;
    expect(pendingBefore.pendingRowid).toBeTypeOf("number");
    expect(engine.db.countPendingVectors()).toBe(1);

    const enteredPromise = new Promise<void>((resolve) => {
      embedEntered = resolve;
    });
    const sync1Promise = engine.sea.syncEmbeddings();
    await enteredPromise;

    // Concurrent SAME-MILLISECOND requeue with IDENTICAL queuedAt and IDENTICAL text=""!
    engine.db.markVectorPending({
      itemId: rec.id,
      sourceType: "record",
      orgId: org.id,
      realmId: rootRealm.id,
      status: "active",
      text: "",
      queuedAt: fixedIso,
    });
    const pendingAfter = engine.db.getPendingVector(rec.id)!;
    expect(pendingAfter.queuedAt).toBe(pendingBefore.queuedAt);
    expect(pendingAfter.text).toBe(pendingBefore.text);
    // Strictly new monotonic SQLite rowid even though vec_pending only had 1 row!
    expect(pendingAfter.pendingRowid!).toBeGreaterThan(
      pendingBefore.pendingRowid!,
    );

    // Let stale embed finish -> MUST be discarded cleanly with ZERO resurrection!
    resumeEmbed!();
    const sync1 = await sync1Promise;
    expect(callNum).toBe(1);
    expect(sync1.indexed).toBe(0);
    expect(sync1.skipped).toBeGreaterThanOrEqual(1);
    expect(sync1.remaining).toBe(1);

    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    const countAfterStale = rawDb
      .prepare(`SELECT COUNT(*) AS c FROM vec_embeddings WHERE item_id = ?`)
      .get(rec.id) as { c: number };
    expect(Number(countAfterStale.c)).toBe(0);

    // Pending row with new rowid is still intact -> second sync embeds fresh [0, 1, 0, 0]!
    expect(engine.db.getPendingVector(rec.id)?.pendingRowid).toBe(
      pendingAfter.pendingRowid,
    );
    const sync2 = await engine.sea.syncEmbeddings();
    expect(sync2.indexed).toBe(1);
    expect(sync2.remaining).toBe(0);

    const hits = engine.db.searchVectors({
      embedding: new Float32Array([0, 1, 0, 0]),
      realmIds: [rootRealm.id],
      includeSuperseded: false,
      model: "cas-m1",
      limit: 5,
    });
    expect(hits[0]?.itemId).toBe(rec.id);
    expect(hits[0]!.distance).toBeCloseTo(0, 5);
  });

  it("C2-4. [Class 3C] backfillAttachmentBodyTexts({ reindex: false }) invalidates all models' vectors & bumps lexical rev; rebuild() stages body texts via 0600 disk JSONL with chunked fs.readSync", async () => {
    let activeModel = "bf-m1";
    const bfEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      get modelId() {
        return activeModel;
      },
      isAvailable: () => true,
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };

    const homeDir = makeTempDir("meru-c2-bf-rebuild-");
    const attDir = path.join(homeDir, "attachments");
    const storage = new LocalSignedAttachmentAdapter({ rootDir: attDir });
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder: bfEmbedder,
      attachmentStorage: storage,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "BfRebuildOrg",
      policy: "open",
    });

    const stageAndPromote = async (key: string, content: Buffer) => {
      const tmpKey = `tmp_${key}`;
      const sha = sha256Hex(content);
      await storage.stageLocalStream({
        tmpKey,
        source: Readable.from([content]),
        expectBytes: content.length,
        expectSha256: sha,
      });
      await storage.promote({
        tmpKey,
        finalKey: key,
        expectBytes: content.length,
        expectSha256: sha,
      });
      return { sha, bytes: content.length };
    };

    const now = new Date().toISOString();
    const rec1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "BF_NO_REINDEX_ITEM 1",
      payload: { body: "First item for BF_NO_REINDEX_ITEM." },
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "BF_NO_REINDEX_ITEM 2",
      payload: { body: "Second item for BF_NO_REINDEX_ITEM." },
    });

    // Index vectors under TWO models (bf-m1 and bf-m2)
    await engine.sea.syncEmbeddings();
    activeModel = "bf-m2";
    await engine.sea.syncEmbeddings();

    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    expect(
      (
        rawDb
          .prepare(`SELECT COUNT(*) AS c FROM vec_embeddings WHERE item_id = ?`)
          .get(rec1.id) as { c: number }
      ).c,
    ).toBe(2);

    // Insert an un-backfilled markdown attachment (body_text = NULL) on rec1
    const attBuf = Buffer.from("BACKFILL_DEFERRED_REINDEX_BODY", "utf8");
    const attMeta = await stageAndPromote("bf_noreindex.md", attBuf);
    engine.db.insertEntryBlob({
      id: "att_bf_noreindex",
      orgId: org.id,
      entryId: rec1.id,
      ordinal: 0,
      storageKey: "bf_noreindex.md",
      filename: "deferred.md",
      mime: "text/markdown",
      channel: "file",
      bytes: attMeta.bytes,
      sha256: attMeta.sha,
      companionText: "Deferred reindex doc",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });

    // Capture a lexical Page-1 cursor AND scoped fingerprints BEFORE backfill({ reindex: false })
    const p1BeforeBf = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "BF_NO_REINDEX_ITEM",
      limit: 1,
    });
    expect(p1BeforeBf.nextCursor).toBeTruthy();
    const lexRevBefore = engine.db.getScopedRetrievalFingerprint({
      orgId: org.id,
      ledgerRealmIds: [rootRealm.id],
      seabedRealmIds: [rootRealm.id],
      includeVectors: false,
    });
    const vecRevBefore = engine.db.getScopedRetrievalFingerprint({
      orgId: org.id,
      ledgerRealmIds: [rootRealm.id],
      seabedRealmIds: [rootRealm.id],
      includeVectors: true,
    });

    // 1. backfillAttachmentBodyTexts({ reindex: false }) MUST delete ALL models' stale vectors AND bump lexical rev!
    const bfRes = await engine.sea.backfillAttachmentBodyTexts({
      reindex: false,
    });
    expect(bfRes.updated).toBe(1);
    expect(bfRes.reindexedEntries).toBe(0);
    expect(engine.db.getEntryBlobById("att_bf_noreindex")?.bodyText).toBe(
      "BACKFILL_DEFERRED_REINDEX_BODY",
    );
    expect(
      (
        rawDb
          .prepare(`SELECT COUNT(*) AS c FROM vec_embeddings WHERE item_id = ?`)
          .get(rec1.id) as { c: number }
      ).c,
    ).toBe(0);
    expect(engine.db.getPendingVector(rec1.id)).not.toBeNull();
    expect(
      engine.db.getScopedRetrievalFingerprint({
        orgId: org.id,
        ledgerRealmIds: [rootRealm.id],
        seabedRealmIds: [rootRealm.id],
        includeVectors: false,
      }),
    ).not.toBe(lexRevBefore);
    expect(
      engine.db.getScopedRetrievalFingerprint({
        orgId: org.id,
        ledgerRealmIds: [rootRealm.id],
        seabedRealmIds: [rootRealm.id],
        includeVectors: true,
      }),
    ).not.toBe(vecRevBefore);
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "BF_NO_REINDEX_ITEM",
        limit: 1,
        cursor: p1BeforeBf.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );

    // 2. Disk-staged synchronous rebuild() with > 64 KiB UTF-8 CJK attachment crossing buffer boundary
    const bigRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Disk-staged rebuild record",
      payload: { body: "Has > 70 KiB UTF-8 attachment." },
    });
    const bigUtf8Text =
      "中文多字节块_".repeat(4200) + "\nTAIL_MARKER_DISK_STAGE_9981"; // > 75 KiB UTF-8!
    const bigBuf = Buffer.from(bigUtf8Text, "utf8");
    expect(bigBuf.byteLength).toBeGreaterThan(70_000);
    const bigMeta = await stageAndPromote("big_utf8.md", bigBuf);
    engine.db.insertEntryBlob({
      id: "att_big_utf8",
      orgId: org.id,
      entryId: bigRec.id,
      ordinal: 0,
      storageKey: "big_utf8.md",
      filename: "big-utf8.md",
      mime: "text/markdown",
      channel: "file",
      bytes: bigMeta.bytes,
      sha256: bigMeta.sha,
      companionText: "Big UTF-8 doc",
      createdBy: humanAlice.id,
      createdAt: now,
      redactedAt: null,
      purgedAt: null,
    });

    const openedStageFiles: Array<{ path: string; mode: number | undefined; flags: number | string | undefined }> = [];
    let readSyncCallsOnStage = 0;
    let readFileSyncCallsOnStage = 0;
    const stageFds = new Set<number>();

    const origOpenSync = fs.openSync;
    const origReadSync = fs.readSync;
    const origReadFileSync = fs.readFileSync;
    const openSpy = vi
      .spyOn(fs, "openSync")
      .mockImplementation((p, flags, mode) => {
        const fd = origOpenSync(p, flags as number, mode as number);
        const s = String(p);
        if (s.includes(".meru-rebuild-bodies-")) {
          openedStageFiles.push({
            path: s,
            mode: typeof mode === "number" ? mode : undefined,
            flags: flags as number,
          });
          stageFds.add(fd);
        }
        return fd;
      });
    const readSpy = vi
      .spyOn(fs, "readSync")
      .mockImplementation((fd, buffer, offsetOrOpts, length, position) => {
        if (stageFds.has(fd)) {
          readSyncCallsOnStage += 1;
        }
        return origReadSync(
          fd,
          buffer as NodeJS.ArrayBufferView,
          offsetOrOpts as number,
          length as number,
          position as number | null,
        );
      });
    const readFileSpy = vi
      .spyOn(fs, "readFileSync")
      .mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (typeof p === "string" && p.includes(".meru-rebuild-bodies-")) {
          readFileSyncCallsOnStage += 1;
        }
        return (origReadFileSync as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.readFileSync);

    try {
      await engine.sea.rebuild({ restoreDrive: false });
    } finally {
      openSpy.mockRestore();
      readSpy.mockRestore();
      readFileSpy.mockRestore();
    }

    expect(openedStageFiles).toHaveLength(1);
    expect(openedStageFiles[0]!.mode).toBe(0o600);
    expect(readSyncCallsOnStage).toBeGreaterThanOrEqual(2);
    expect(readFileSyncCallsOnStage).toBe(0);
    // Temp staging file MUST be unlinked in finally!
    expect(fs.existsSync(openedStageFiles[0]!.path)).toBe(false);

    // Exact multi-byte UTF-8 body survived chunked readSync without corruption!
    expect(engine.db.getEntryBlobById("att_big_utf8")?.bodyText).toBe(
      bigUtf8Text,
    );
    const tailHit = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "TAIL_MARKER_DISK_STAGE_9981",
    });
    expect(tailHit.items.map((i) => i.id)).toContain(bigRec.id);

    // 3. Rollback during disk-staged rebuild cleans up temp JSONL file AND keeps body_text NULL
    engine.db.updateEntryBlobBodyText("att_big_utf8", null);
    const rollbackStagePaths: string[] = [];
    const origOpen2 = fs.openSync;
    const openSpy2 = vi
      .spyOn(fs, "openSync")
      .mockImplementation((p, flags, mode) => {
        const fd = origOpen2(p, flags as number, mode as number);
        const s = String(p);
        if (s.includes(".meru-rebuild-bodies-")) {
          rollbackStagePaths.push(s);
        }
        return fd;
      });
    const origClearFts = engine.db.clearFtsIndex.bind(engine.db);
    const failClearSpy = vi
      .spyOn(engine.db, "clearFtsIndex")
      .mockImplementation(() => {
        throw new Error("simulated failure after disk-staged body apply");
      });
    try {
      await expect(
        engine.sea.rebuild({ restoreDrive: false }),
      ).rejects.toThrow(/simulated failure after disk-staged body apply/);
    } finally {
      openSpy2.mockRestore();
      failClearSpy.mockRestore();
      void origClearFts;
    }
    expect(rollbackStagePaths).toHaveLength(1);
    expect(fs.existsSync(rollbackStagePaths[0]!)).toBe(false);
    expect(engine.db.getEntryBlobById("att_big_utf8")?.bodyText).toBeUndefined();
  });
});

describe("v0.10.0 Cycle 2 R2 — Full Ancestor Durability, Migration Lock & Asset Verification, Secret Rev Isolation, Cursor Flags/Topology & Unified Historical Vectors", () => {
  it("C2R2-1. [C2-P1-1] ensureDirDurable & fsyncParentChainAfterPublish walk ALL same-device ancestors on retry after mid-chain fsync failure, failing fatally on EIO/EROFS and below durableRoot while stopping cleanly on EACCES/EPERM strictly above durableRoot", () => {
    const volumeRoot = makeTempDir("meru-c2r2-dur-vol-");
    const dirA = path.resolve(path.join(volumeRoot, "a"));
    const dirB = path.resolve(path.join(dirA, "b"));
    const dirC = path.resolve(path.join(dirB, "c"));
    const resolvedVolume = path.resolve(volumeRoot);
    const aboveVolume = path.resolve(path.dirname(resolvedVolume));

    const openPathByFd = new Map<number, string>();
    const fsyncedPaths: string[] = [];
    let failOnPath: string | null = dirA;
    let failErrno: string = "EIO";

    const origOpenSync = fs.openSync;
    const origFsyncSync = fs.fsyncSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      const fd = origOpenSync(p, flags as number, mode as number);
      openPathByFd.set(fd, path.resolve(String(p)));
      return fd;
    });
    const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const p = openPathByFd.get(fd);
      if (p) fsyncedPaths.push(p);
      if (p && failOnPath && p === failOnPath) {
        const err = Object.assign(new Error(`injected ${failErrno} on ${p}`), {
          code: failErrno,
        });
        throw err;
      }
      return origFsyncSync(fd);
    });

    try {
      // 1) Attempt 1: mkdir creates a/b/c, fsync(c) & fsync(b) succeed, then fsync(a) fails with EIO!
      expect(() => ensureDirDurable(dirC)).toThrow(MindError);
      expect(fs.existsSync(dirC)).toBe(true);
      expect(fsyncedPaths).toEqual([dirC, dirB, dirA]);

      // 2) Attempt 2 (retry WITHOUT passing durableRoot!): a/b/c already exists,
      //    yet retry MUST STILL walk and fsync c -> b -> a -> volumeRoot -> same-device ancestors!
      failOnPath = null;
      fsyncedPaths.length = 0;
      const retryChain = ensureDirDurable(dirC);
      expect(retryChain.slice(0, 4)).toEqual([dirC, dirB, dirA, resolvedVolume]);
      expect(fsyncedPaths.slice(0, 4)).toEqual([dirC, dirB, dirA, resolvedVolume]);

      // 3) EACCES at or below durableRoot (volumeRoot) MUST still be fatal!
      failOnPath = resolvedVolume;
      failErrno = "EACCES";
      expect(() => ensureDirDurable(dirC, 0o700, resolvedVolume)).toThrow(
        /Failed to fsync directory/i,
      );

      // 4) EACCES strictly above durableRoot stops upward traversal cleanly after syncing through durableRoot!
      failOnPath = aboveVolume;
      failErrno = "EACCES";
      fsyncedPaths.length = 0;
      const stoppedChain = ensureDirDurable(dirC, 0o700, resolvedVolume);
      expect(stoppedChain).toEqual([dirC, dirB, dirA, resolvedVolume]);

      // 5) EIO / EROFS strictly above durableRoot MUST NEVER be ignored (fatal)!
      for (const fatalCode of ["EIO", "EROFS"] as const) {
        failOnPath = aboveVolume;
        failErrno = fatalCode;
        expect(() => ensureDirDurable(dirC, 0o700, resolvedVolume)).toThrow(
          /Failed to fsync directory/i,
        );
      }

      // 6) fsyncParentChainAfterPublish also walks the full same-device ancestor chain bottom-up!
      failOnPath = null;
      fsyncedPaths.length = 0;
      const pubChain = fsyncParentChainAfterPublish(dirB, resolvedVolume);
      expect(pubChain.slice(0, 3)).toEqual([dirB, dirA, resolvedVolume]);
      expect(fsyncedPaths.slice(0, 3)).toEqual([dirB, dirA, resolvedVolume]);
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
  });

  it("C2R2-2. [C2-P1-2 & C2-P2-1] migrateV18StoreOffline holds mind.serve.lock continuously, verifies active attachments/blobs/drive_files before rename, and strictly rejects even an existing empty destination directory", async () => {
    const workRoot = makeTempDir("meru-c2r2-mig-full-");
    const srcHome = path.join(workRoot, "v18-src");
    fs.mkdirSync(srcHome, { recursive: true });

    // Seed a real store with active attachment, redacted/purged attachment, seabed blob, AND drive file
    const attStorage = new LocalSignedAttachmentAdapter({
      rootDir: path.join(srcHome, "attachments"),
    });
    const seed = await createMindEngine({
      homeDir: srcHome,
      vectorDimensions: 4,
      enableVector: true,
      attachmentStorage: attStorage,
    });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "MigVerifyOrg",
      policy: "open",
    });

    const attBuf = Buffer.from("Active attachment payload verified by SHA-256", "utf8");
    const attSha = sha256Hex(attBuf);
    await attStorage.stageLocalStream({
      tmpKey: "tmp_mig_active.txt",
      source: Readable.from([attBuf]),
      expectBytes: attBuf.byteLength,
      expectSha256: attSha,
    });
    await attStorage.promote({
      tmpKey: "tmp_mig_active.txt",
      finalKey: "mig_active.txt",
      expectBytes: attBuf.byteLength,
      expectSha256: attSha,
    });

    const rec = await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When running full asset-verified migration",
      title: "Asset verified decision",
      payload: { body: "Has active attachment + drive file + seabed blob." },
    });
    const nowIso = new Date().toISOString();
    seed.db.insertEntryBlob({
      id: "att_mig_active",
      orgId: org.id,
      entryId: rec.id,
      ordinal: 0,
      storageKey: "mig_active.txt",
      filename: "active.txt",
      mime: "text/plain",
      channel: "file",
      bytes: attBuf.byteLength,
      sha256: attSha,
      companionText: "Active attachment",
      createdBy: humanAlice.id,
      createdAt: nowIso,
      redactedAt: null,
      purgedAt: null,
    });
    // Also insert a redacted+purged attachment whose blob file does not exist -> must NOT fail migration
    seed.db.insertEntryBlob({
      id: "att_mig_purged",
      orgId: org.id,
      entryId: rec.id,
      ordinal: 1,
      storageKey: "mig_purged_missing.txt",
      filename: "purged.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 12,
      sha256: sha256Hex("purged bytes"),
      companionText: "[REDACTED]",
      createdBy: humanAlice.id,
      createdAt: nowIso,
      redactedAt: nowIso,
      purgedAt: nowIso,
    });

    const seaWithBlob = await seed.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "artifact",
      text: "Seabed artifact with immutable blob",
      blobContent: "Immutable seabed blob bytes 98765",
      sourceRef: "mig:artifact/1",
    });
    expect(seaWithBlob.blobSha256).toMatch(/^[a-f0-9]{64}$/);

    const driveRes = await seed.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      relPath: "docs/runbook.md",
      content: "# Runbook\nVerified during offline migration.\n",
      message: "Seed drive file",
    });
    expect(driveRes.meta.sha256).toMatch(/^[a-f0-9]{64}$/);
    await seed.close();

    // Downgrade to schema v18 with legacy vec_items
    const srcDbPath = path.join(srcHome, "mind.sqlite");
    const raw = new DatabaseSync(srcDbPath, { allowExtension: true });
    sqliteVec.load(raw);
    try {
      raw.exec(`
        DROP TABLE IF EXISTS vec_embeddings;
        DROP INDEX IF EXISTS idx_seabed_live_ls;
        ALTER TABLE records DROP COLUMN applies_when;
        ALTER TABLE records DROP COLUMN retired_by_id;
        ALTER TABLE seabed_entries DROP COLUMN archived_at;
        ALTER TABLE entry_blobs DROP COLUMN body_text;
        ALTER TABLE vec_pending DROP COLUMN attempts;
        ALTER TABLE vec_pending DROP COLUMN retry_after;
        ALTER TABLE vec_pending DROP COLUMN last_error;
        CREATE INDEX idx_seabed_live_ls ON seabed_entries(
          realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, redacted_at
        ) WHERE redacted_at IS NULL AND sensitivity != 'secret';
        DELETE FROM vec_pending;
        DELETE FROM schema_migrations WHERE version >= 19;
        CREATE VIRTUAL TABLE vec_items USING vec0(
          item_id TEXT PRIMARY KEY,
          realm_id TEXT PARTITION KEY,
          status TEXT,
          source_type TEXT,
          embedding FLOAT[4]
        );
      `);
    } finally {
      raw.close();
    }

    // 1) Strict absent destination: even an EXISTING EMPTY directory MUST be rejected with CONFLICT!
    const emptyDst = path.join(workRoot, "empty-existing-dst");
    fs.mkdirSync(emptyDst, { recursive: true });
    expect(fs.readdirSync(emptyDst)).toEqual([]);
    expect(() =>
      migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: emptyDst }),
    ).toThrow(/Destination directory already exists/i);
    expect(fs.readdirSync(emptyDst)).toEqual([]);

    // 2) Concurrent empty destination creation right before renameSync is caught by pre-rename lstat check!
    const raceDst = path.join(workRoot, "race-empty-dst");
    const origMkdtempSync = fs.mkdtempSync;
    const mkdtempSpy = vi
      .spyOn(fs, "mkdtempSync")
      .mockImplementation((prefix, opts) => {
        const created = origMkdtempSync(prefix, opts);
        if (String(prefix).includes(".meru-migrate-v19-")) {
          fs.mkdirSync(raceDst, { recursive: true });
        }
        return created;
      });
    try {
      expect(() =>
        migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: raceDst }),
      ).toThrow(/Destination directory already exists/i);
    } finally {
      mkdtempSpy.mockRestore();
    }
    expect(fs.readdirSync(raceDst)).toEqual([]);
    expect(
      fs.readdirSync(workRoot).filter((f) => f.startsWith(".meru-migrate-v19-")),
    ).toHaveLength(0);

    // 3) Source-wide lock is held continuously during migration, blocking BOTH assertNoLiveServeLock
    //    AND acquireServeWriterLock (startMindServer) AND local createMindEngine!
    const dstClean = path.join(workRoot, "v19-clean");
    let lockObservedDuringRename = false;
    let lockUrlDuringRename: string | null = null;
    let assertBlockedDuringRename = false;
    let acquireBlockedDuringRename = false;
    const origRenameSync = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
      if (path.resolve(String(newP)) === path.resolve(dstClean)) {
        const lockFile = path.join(srcHome, "mind.serve.lock");
        lockObservedDuringRename = fs.existsSync(lockFile);
        if (lockObservedDuringRename) {
          const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8")) as {
            url?: string;
          };
          lockUrlDuringRename = parsed.url ?? null;
        }
        try {
          assertNoLiveServeLock(srcHome);
        } catch (err) {
          assertBlockedDuringRename =
            err instanceof MindError &&
            err.code === "CONFLICT" &&
            err.details?.reason === "serve_lock_active";
        }
        try {
          acquireServeWriterLock({
            homeDir: srcHome,
            url: "http://127.0.0.1:3899",
          });
        } catch (err) {
          acquireBlockedDuringRename =
            err instanceof MindError &&
            err.code === "CONFLICT" &&
            err.details?.reason === "serve_lock_active";
        }
      }
      return origRenameSync(oldP, newP);
    });
    try {
      const res = migrateV18StoreOffline({
        sourceHomeDir: srcHome,
        intoDir: dstClean,
      });
      expect(res.targetSchemaVersion).toBe(19);
    } finally {
      renameSpy.mockRestore();
    }
    expect(lockObservedDuringRename).toBe(true);
    expect(lockUrlDuringRename).toBe("offline://admin-migrate");
    expect(assertBlockedDuringRename).toBe(true);
    expect(acquireBlockedDuringRename).toBe(true);
    // Lock MUST be released after migration finishes!
    expect(fs.existsSync(path.join(srcHome, "mind.serve.lock"))).toBe(false);

    // Also verify createMindEngine({ homeDir }) enforces assertNoLiveServeLock against offline://admin-migrate
    const manualLock = acquireServeWriterLock({
      homeDir: srcHome,
      url: "offline://admin-migrate",
    });
    try {
      await expect(
        createMindEngine({ homeDir: srcHome, enableVector: false }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof MindError &&
          err.code === "CONFLICT" &&
          err.details?.reason === "serve_lock_active",
      );
    } finally {
      manualLock.release();
    }

    // 4) Corrupted active attachment (same byte size, 1-byte flip -> SHA-256 mismatch) MUST fail BEFORE rename
    const attFile = path.join(srcHome, "attachments", "blobs", "mig_active.txt");
    const origAttBytes = fs.readFileSync(attFile);
    const flipped = Buffer.from(origAttBytes);
    flipped[0] = flipped[0]! ^ 0xff;
    fs.writeFileSync(attFile, flipped);
    const dstBadSha = path.join(workRoot, "v19-bad-att-sha");
    try {
      expect(() =>
        migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: dstBadSha }),
      ).toThrow(/sha256 mismatch/i);
      expect(fs.existsSync(dstBadSha)).toBe(false);
      expect(fs.existsSync(path.join(srcHome, "mind.serve.lock"))).toBe(false);
    } finally {
      fs.writeFileSync(attFile, origAttBytes);
    }

    // 5) Missing active attachment file MUST fail BEFORE rename
    fs.unlinkSync(attFile);
    const dstMissingAtt = path.join(workRoot, "v19-missing-att");
    try {
      expect(() =>
        migrateV18StoreOffline({
          sourceHomeDir: srcHome,
          intoDir: dstMissingAtt,
        }),
      ).toThrow(/failed verification/i);
      expect(fs.existsSync(dstMissingAtt)).toBe(false);
    } finally {
      fs.writeFileSync(attFile, origAttBytes);
    }

    // 6) Missing referenced seabed blob MUST fail BEFORE rename
    const seaBlobSha = seaWithBlob.blobSha256!;
    const seaBlobFile = path.join(
      srcHome,
      "blobs",
      seaBlobSha.slice(0, 2),
      seaBlobSha,
    );
    const origSeaBlob = fs.readFileSync(seaBlobFile);
    fs.chmodSync(seaBlobFile, 0o644);
    fs.unlinkSync(seaBlobFile);
    const dstMissingBlob = path.join(workRoot, "v19-missing-blob");
    try {
      expect(() =>
        migrateV18StoreOffline({
          sourceHomeDir: srcHome,
          intoDir: dstMissingBlob,
        }),
      ).toThrow(/failed verification/i);
      expect(fs.existsSync(dstMissingBlob)).toBe(false);
    } finally {
      fs.writeFileSync(seaBlobFile, origSeaBlob, { mode: 0o444 });
    }

    // 7) Corrupted referenced drive file MUST fail BEFORE rename
    const driveFile = path.join(
      srcHome,
      "drive",
      "realms",
      rootRealm.id,
      "docs",
      "runbook.md",
    );
    const origDriveText = fs.readFileSync(driveFile, "utf8");
    fs.writeFileSync(driveFile, "# Tampered drive content\n", "utf8");
    const dstBadDrive = path.join(workRoot, "v19-bad-drive");
    try {
      expect(() =>
        migrateV18StoreOffline({
          sourceHomeDir: srcHome,
          intoDir: dstBadDrive,
        }),
      ).toThrow(/sha256 mismatch/i);
      expect(fs.existsSync(dstBadDrive)).toBe(false);
    } finally {
      fs.writeFileSync(driveFile, origDriveText, "utf8");
    }

    expect(
      fs.readdirSync(workRoot).filter((f) => f.startsWith(".meru-migrate-v19-")),
    ).toHaveLength(0);
  });

  it("C2R2-3. [C2-P1-4] Secret-only record and seabed mutations (insert, reclassify, move, archive, redact) NEVER bump rev:L/rev:S or invalidate public search cursors", async () => {
    const vecEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "sec-iso-m1",
      isAvailable: () => true,
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };
    const homeDir = makeTempDir("meru-c2r2-secret-rev-");
    const engine = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
      embedder: vecEmbedder,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SecretRevOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const realmASub = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: realmA.id,
      slug: "sub",
      name: "Alpha Sub",
    });
    const sharedObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmRef: realmA.path,
      kind: "service",
      name: "billing-core",
    });

    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "SECRET_REV_TOKEN public hit 1",
      payload: { body: "First public SECRET_REV_TOKEN finding." },
      objectIds: [sharedObj.id],
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "SECRET_REV_TOKEN public hit 2",
      payload: { body: "Second public SECRET_REV_TOKEN finding." },
      objectIds: [sharedObj.id],
    });
    await engine.sea.syncEmbeddings();

    // Capture BOTH hybrid AND lexical Page-1 cursors on realmA
    const hybridP1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: realmA.id,
      query: "SECRET_REV_TOKEN",
      limit: 1,
    });
    expect(hybridP1.vectorUsed).toBe(true);
    expect(hybridP1.nextCursor).toBeTruthy();

    const lexFpBefore = engine.db.getScopedRetrievalFingerprint({
      orgId: org.id,
      ledgerRealmIds: [realmA.id, realmASub.id],
      seabedRealmIds: [realmA.id, realmASub.id],
      includeVectors: false,
    });
    const vecFpBefore = engine.db.getScopedRetrievalFingerprint({
      orgId: org.id,
      ledgerRealmIds: [realmA.id, realmASub.id],
      seabedRealmIds: [realmA.id, realmASub.id],
      includeVectors: true,
    });

    // 1) Insert secret record linked to existing object + resource tag
    const secretRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Top secret finding",
      payload: { body: "SECRET_REV_TOKEN confidential payload" },
      sensitivity: "secret",
      objectIds: [sharedObj.id],
      resourceTags: ["k8s:secret-vault"],
    });

    // 2) Reclassify secret record (finding -> decision with appliesWhen)
    const reclRes = engine.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      dryRun: false,
      items: [
        {
          id: secretRec.id,
          expectedKind: "finding",
          expectedContentHash: computeRecordContentSha256(
            secretRec.title,
            secretRec.payload,
          ),
          targetKind: "decision",
          appliesWhen: "When rotating vault master key",
          reason: "Reclassify secret record",
        },
      ],
    });
    expect(reclRes.changedCount).toBe(1);

    // 3) Move secret record realmA -> realmASub -> realmA
    engine.ledger.moveEntries({
      actor: humanAlice,
      orgId: org.id,
      targetRealmId: realmASub.id,
      entryIds: [secretRec.id],
      dryRun: false,
    });
    engine.ledger.moveEntries({
      actor: humanAlice,
      orgId: org.id,
      targetRealmId: realmA.id,
      entryIds: [secretRec.id],
      dryRun: false,
    });

    // 4) Insert secret seabed entry, archive & unarchive it
    const secretSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "evidence",
      text: "Secret seabed raw trace",
      sensitivity: "secret",
      objectIds: [sharedObj.id],
      resourceTags: ["k8s:secret-vault"],
    });
    engine.db.archiveSeabedEntries({
      orgId: org.id,
      action: "archive",
      ids: [secretSea.id],
      reason: "archive secret seabed",
      dryRun: false,
      actorId: humanAlice.id,
    });
    engine.db.archiveSeabedEntries({
      orgId: org.id,
      action: "unarchive",
      ids: [secretSea.id],
      reason: "unarchive secret seabed",
      dryRun: false,
      actorId: humanAlice.id,
    });

    // 5) Redact BOTH secret record AND secret seabed entry
    engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      entryId: secretRec.id,
      reason: "secret rotation cleanup",
    });
    engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      entryId: secretSea.id,
      reason: "secret seabed cleanup",
    });

    // Scoped retrieval fingerprints MUST be 100% unchanged!
    expect(
      engine.db.getScopedRetrievalFingerprint({
        orgId: org.id,
        ledgerRealmIds: [realmA.id, realmASub.id],
        seabedRealmIds: [realmA.id, realmASub.id],
        includeVectors: false,
      }),
    ).toBe(lexFpBefore);
    expect(
      engine.db.getScopedRetrievalFingerprint({
        orgId: org.id,
        ledgerRealmIds: [realmA.id, realmASub.id],
        seabedRealmIds: [realmA.id, realmASub.id],
        includeVectors: true,
      }),
    ).toBe(vecFpBefore);

    // Public Page-2 cursor MUST remain completely valid (zero cursor_stale)!
    const hybridP2 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: realmA.id,
      query: "SECRET_REV_TOKEN",
      limit: 1,
      cursor: hybridP1.nextCursor!,
    });
    expect(hybridP2.items).toHaveLength(1);
    expect(hybridP2.items[0]!.id).not.toBe(hybridP1.items[0]!.id);
  });

  it("C2R2-4. [C2-P1-8] sea.search preserves explicit includeDescendantSeabed: false on SearchResult while omitting it when unspecified", async () => {
    const homeDir = makeTempDir("meru-c2r2-desc-flag-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DescFlagOrg",
      policy: "tree",
    });
    const child = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "child",
      name: "Child",
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "DESC_FLAG_PROBE root finding 1",
      payload: { body: "Root finding 1 DESC_FLAG_PROBE" },
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "DESC_FLAG_PROBE root finding 2",
      payload: { body: "Root finding 2 DESC_FLAG_PROBE" },
    });
    const childSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: child.id,
      kind: "evidence",
      text: "Child seabed DESC_FLAG_PROBE raw evidence",
    });

    const resFalse = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "DESC_FLAG_PROBE",
      includeDescendantSeabed: false,
      limit: 1,
    });
    expect(resFalse.includeDescendantSeabed).toBe(false);
    expect("includeDescendantSeabed" in resFalse).toBe(true);
    expect(resFalse.items.map((i) => i.id)).not.toContain(childSea.id);

    const resTrue = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "DESC_FLAG_PROBE",
      includeDescendantSeabed: true,
      limit: 10,
    });
    expect(resTrue.includeDescendantSeabed).toBe(true);
    expect(resTrue.items.map((i) => i.id)).toContain(childSea.id);

    const resDefault = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "DESC_FLAG_PROBE",
      limit: 10,
    });
    expect("includeDescendantSeabed" in resDefault).toBe(false);
    expect(resDefault.includeDescendantSeabed).toBeUndefined();
    expect(resDefault.items.map((i) => i.id)).toContain(childSea.id);
  });

  it("C2R2-5. [C2-P1-9 & C2-P2-3] rebuild() unlinks its staging file BEFORE writing plaintext on POSIX and replays directly from the anonymous open fd", async () => {
    const homeDir = makeTempDir("meru-c2r2-anon-rebuild-");
    const storage = new LocalSignedAttachmentAdapter({
      rootDir: path.join(homeDir, "attachments"),
    });
    const engine = await createMindEngine({
      homeDir,
      enableVector: false,
      attachmentStorage: storage,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "AnonRebuildOrg",
      policy: "open",
    });
    const rec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Anonymous FD rebuild host record",
      payload: { body: "Attachment staged via unlinked anonymous fd." },
    });

    const bodyText =
      "匿名FD重放正文_".repeat(4000) + "\nANON_FD_TAIL_MARKER_4421";
    const bodyBuf = Buffer.from(bodyText, "utf8");
    const bodySha = sha256Hex(bodyBuf);
    await storage.stageLocalStream({
      tmpKey: "tmp_anon_fd.md",
      source: Readable.from([bodyBuf]),
      expectBytes: bodyBuf.byteLength,
      expectSha256: bodySha,
    });
    await storage.promote({
      tmpKey: "tmp_anon_fd.md",
      finalKey: "anon_fd.md",
      expectBytes: bodyBuf.byteLength,
      expectSha256: bodySha,
    });
    engine.db.insertEntryBlob({
      id: "att_anon_fd",
      orgId: org.id,
      entryId: rec.id,
      ordinal: 0,
      storageKey: "anon_fd.md",
      filename: "anon-fd.md",
      mime: "text/markdown",
      channel: "file",
      bytes: bodyBuf.byteLength,
      sha256: bodySha,
      companionText: "Anonymous FD attachment",
      createdBy: humanAlice.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    const timeline: string[] = [];
    let stagePath: string | null = null;
    let stageFd: number | null = null;
    let stageOpenCount = 0;
    let fileExistedDuringWrite = false;
    let fileExistedDuringRead = false;

    const origOpenSync = fs.openSync;
    const origUnlinkSync = fs.unlinkSync;
    const origWriteSync = fs.writeSync;
    const origReadSync = fs.readSync;

    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      const fd = origOpenSync(p, flags as number, mode as number);
      const s = String(p);
      if (s.includes(".meru-rebuild-bodies-")) {
        stageOpenCount += 1;
        stagePath = s;
        stageFd = fd;
        timeline.push("open");
      }
      return fd;
    });
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
      const s = String(p);
      if (stagePath && s === stagePath) {
        timeline.push("unlink");
      }
      return origUnlinkSync(p);
    });
    const writeSpy = vi
      .spyOn(fs, "writeSync")
      .mockImplementation(((fd: number, ...rest: unknown[]) => {
        if (stageFd !== null && fd === stageFd) {
          if (!timeline.includes("write")) timeline.push("write");
          if (stagePath && fs.existsSync(stagePath)) {
            fileExistedDuringWrite = true;
          }
        }
        return (origWriteSync as (...a: unknown[]) => number)(fd, ...rest);
      }) as typeof fs.writeSync);
    const readSpy = vi
      .spyOn(fs, "readSync")
      .mockImplementation((fd, buffer, offsetOrOpts, length, position) => {
        if (stageFd !== null && fd === stageFd) {
          if (!timeline.includes("read")) timeline.push("read");
          if (stagePath && fs.existsSync(stagePath)) {
            fileExistedDuringRead = true;
          }
        }
        return origReadSync(
          fd,
          buffer as NodeJS.ArrayBufferView,
          offsetOrOpts as number,
          length as number,
          position as number | null,
        );
      });

    try {
      await engine.sea.rebuild({ restoreDrive: false });
    } finally {
      openSpy.mockRestore();
      unlinkSpy.mockRestore();
      writeSpy.mockRestore();
      readSpy.mockRestore();
    }

    expect(stageOpenCount).toBe(1);
    expect(stagePath).toBeTruthy();
    if (process.platform !== "win32") {
      expect(timeline).toEqual(["open", "unlink", "write", "read"]);
      expect(fileExistedDuringWrite).toBe(false);
      expect(fileExistedDuringRead).toBe(false);
    }
    expect(fs.existsSync(stagePath!)).toBe(false);
    expect(engine.db.getEntryBlobById("att_anon_fd")?.bodyText).toBe(bodyText);

    const hit = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "ANON_FD_TAIL_MARKER_4421",
    });
    expect(hit.items.map((i) => i.id)).toContain(rec.id);
  });

  it("C2R2-6. [C2-P2-2] Dead rev:T meta writes are removed, and visibleTopologyHash includes readableDriveIds + Drive-only mounts so unmounting a Drive-only mount invalidates stale cursors while unreadable sibling mutations do not", async () => {
    const homeDir = makeTempDir("meru-c2r2-drive-topo-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DriveTopoOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const realmB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
    });
    const realmC = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-c",
      name: "Team C",
    });

    // Mount realmB onto realmA with DRIVE-ONLY scope!
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmId: realmB.id,
      scope: "drive",
    });
    await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      relPath: "specs/api.md",
      content: "# Sibling Drive Spec\n",
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "DRIVE_TOPO_PROBE hit 1",
      payload: { body: "First DRIVE_TOPO_PROBE hit citing drive file." },
      sourceRef: `drive://${realmB.id}/specs/api.md@v1`,
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "DRIVE_TOPO_PROBE hit 2",
      payload: { body: "Second DRIVE_TOPO_PROBE hit citing drive file." },
      sourceRef: `drive://${realmB.id}/specs/api.md@v1`,
    });

    // Verify ZERO dead `rev:T:*` keys exist in SQLite meta table!
    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    const revTRows = rawDb
      .prepare(`SELECT key, value FROM meta WHERE key LIKE 'rev:T:%'`)
      .all();
    expect(revTRows).toHaveLength(0);

    // Issue Page-1 cursor on realmA
    const p1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: realmA.id,
      query: "DRIVE_TOPO_PROBE",
      limit: 1,
    });
    expect(p1.nextCursor).toBeTruthy();

    // Mutate UNREADABLE sibling realmC (mount + archive) -> MUST NOT invalidate realmA's cursor!
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: realmC.id,
      targetRealmId: realmB.id,
      scope: "drive",
    });
    engine.ledger.archiveRealm({
      actor: humanAlice,
      orgId: org.id,
      realmId: realmC.id,
    });
    expect(
      rawDb
        .prepare(`SELECT key FROM meta WHERE key LIKE 'rev:T:%'`)
        .all(),
    ).toHaveLength(0);

    const p2AfterUnrelated = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: realmA.id,
      query: "DRIVE_TOPO_PROBE",
      limit: 1,
      cursor: p1.nextCursor!,
    });
    expect(p2AfterUnrelated.items).toHaveLength(1);

    // Now UNMOUNT the Drive-only mount realmA -> realmB!
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmId: realmB.id,
    });

    // Stale Page-2 cursor MUST immediately fail with CONFLICT (cursor_stale)!
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: realmA.id,
        query: "DRIVE_TOPO_PROBE",
        limit: 1,
        cursor: p1.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "cursor_stale",
    );
  });

  it("C2R2-7. [C2-P2-4] Switching embedding models re-enqueues retired records and archived seabed under one shared historical predicate so vector history search keeps 100% coverage", async () => {
    let currentModel = "hist-switch-m1";
    const switchEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      get modelId() {
        return currentModel;
      },
      isAvailable: () => true,
      async embed(text: string): Promise<Float32Array | null> {
        if (text.includes("probe_retired")) return new Float32Array([1, 0, 0, 0]);
        if (text.includes("probe_archived")) return new Float32Array([0, 1, 0, 0]);
        return new Float32Array([0, 0, 1, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map((t) => {
          if (t.includes("Retired historical rule")) {
            return new Float32Array([1, 0, 0, 0]);
          }
          if (t.includes("Archived seabed evidence trace")) {
            return new Float32Array([0, 1, 0, 0]);
          }
          return new Float32Array([0, 0, 1, 0]);
        });
      },
    };

    const homeDir = makeTempDir("meru-c2r2-hist-model-switch-");
    const engine = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
      embedder: switchEmbedder,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "HistModelSwitchOrg",
      policy: "open",
    });

    const retiredRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When using deprecated batch worker",
      title: "Retired historical rule",
      payload: { body: "Old batch worker configuration before retirement." },
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Retire batch worker decision",
      payload: { body: "Batch worker decommissioned." },
      retiresIds: [retiredRec.id],
    });
    const secretRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Secret excluded note",
      payload: { body: "Never embedded." },
      sensitivity: "secret",
    });
    const liveSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Active seabed note",
    });
    const archSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Archived seabed evidence trace",
    });
    engine.db.archiveSeabedEntries({
      orgId: org.id,
      action: "archive",
      ids: [archSea.id],
      reason: "archive before model switch",
      dryRun: false,
      actorId: humanAlice.id,
    });

    // Sync under model 1
    await engine.sea.syncEmbeddings();
    const activeStatsM1 = engine.db.getVectorCoverageStats({
      orgId: org.id,
      visibleRealmIds: [rootRealm.id],
      visibleSeabedRealmIds: [rootRealm.id],
      model: "hist-switch-m1",
      dimensions: 4,
      includeHistorical: false,
    });
    const histStatsM1 = engine.db.getVectorCoverageStats({
      orgId: org.id,
      visibleRealmIds: [rootRealm.id],
      visibleSeabedRealmIds: [rootRealm.id],
      model: "hist-switch-m1",
      dimensions: 4,
      includeHistorical: true,
    });
    // Active excludes retiredRec & archSea (2 eligible: retiring finding + liveSea)
    expect(activeStatsM1).toEqual({ eligible: 2, indexed: 2, pending: 0 });
    // Historical includes retiredRec + archSea (4 eligible, excludes secretRec!)
    expect(histStatsM1).toEqual({ eligible: 4, indexed: 4, pending: 0 });

    // Switch embedding model to hist-switch-m2!
    currentModel = "hist-switch-m2";
    const enqM2 = engine.db.enqueueMissingVectorsForModel("hist-switch-m2", 4);
    expect(enqM2).toBe(4);
    expect(engine.db.getPendingVector(retiredRec.id)?.status).toBe("retired");
    expect(engine.db.getPendingVector(archSea.id)?.status).toBe("archived");
    expect(engine.db.getPendingVector(liveSea.id)?.status).toBe("evidence");
    expect(engine.db.getPendingVector(secretRec.id)).toBeNull();

    // Sync under model 2 -> 100% historical coverage restored with ZERO drop!
    await engine.sea.syncEmbeddings();
    const histStatsM2 = engine.db.getVectorCoverageStats({
      orgId: org.id,
      visibleRealmIds: [rootRealm.id],
      visibleSeabedRealmIds: [rootRealm.id],
      model: "hist-switch-m2",
      dimensions: 4,
      includeHistorical: true,
    });
    expect(histStatsM2).toEqual({ eligible: 4, indexed: 4, pending: 0 });

    // Vector --history search under model 2 recovers BOTH retiredRec AND archSea semantically!
    const retiredHit = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "probe_retired",
      history: true,
    });
    expect(retiredHit.vectorUsed).toBe(true);
    expect(retiredHit.items.map((i) => i.id)).toContain(retiredRec.id);

    const archivedHit = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "probe_archived",
      history: true,
    });
    expect(archivedHit.vectorUsed).toBe(true);
    expect(archivedHit.items.map((i) => i.id)).toContain(archSea.id);
  });

  it("C2R2-7. [C2R2-Lock-Leases] Active local createMindEngine (in-process & child process) and direct SqliteDb hold lifetime writer leases blocking startMindServer & migrateV18StoreOffline until closed; CLI restore-verify --home respects exclusive locks and holds a lease", async () => {
    const workRoot = makeTempDir("meru-c2r2-leases-");
    const homeDir = path.join(workRoot, "store");
    fs.mkdirSync(homeDir, { recursive: true });
    await seedAndDowngradeToV18(homeDir);

    // 7a. In-process direct SqliteDb holds a lifetime shared writer lease on store
    const v19Home = path.join(workRoot, "v19-store");
    fs.mkdirSync(v19Home, { recursive: true });
    const directDb = new SqliteDb({
      dbPath: path.join(v19Home, "mind.sqlite"),
      enableVector: false,
    });
    openDbs.push(directDb);
    await expect(
      startMindServer({
        homeDir: v19Home,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "serve_lock_active",
    );
    directDb.close();
    openDbs.pop();

    // After closing directDb, startMindServer succeeds cleanly!
    const srvAfterDb = await startMindServer({
      homeDir: v19Home,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srvAfterDb);
    await srvAfterDb.close();
    openServers.pop();

    // 7b. In-process createMindEngine holds a lifetime lease blocking startMindServer AND migrateV18StoreOffline
    const localEng = await createMindEngine({
      homeDir: v19Home,
      enableVector: false,
    });
    openEngines.push(localEng);
    await expect(
      startMindServer({
        homeDir: v19Home,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MindError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "serve_lock_active",
    );
    expect(() =>
      migrateV18StoreOffline({
        sourceHomeDir: v19Home,
        intoDir: path.join(workRoot, "blocked-inproc-mig"),
      }),
    ).toThrow(MindError);
    await localEng.close();
    openEngines.pop();

    // 7c. Spawned child Node process holding createMindEngine blocks BOTH migrateV18StoreOffline AND startMindServer cross-process!
    const childHoldScript = `
import { createMindEngine } from "./src/index.ts";
const homeDir = process.argv[1];
const engine = await createMindEngine({ homeDir, enableVector: false });
process.stdout.write("READY\\n");
await new Promise((resolve) => {
  process.stdin.resume();
  process.stdin.once("data", resolve);
  process.stdin.once("end", resolve);
});
await engine.close();
process.stdout.write("CLOSED\\n");
`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", childHoldScript, v19Home],
      {
        cwd: process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let errOut = "";
        const timer = setTimeout(
          () => reject(new Error(`Child engine timeout: stdout=${out} stderr=${errOut}`)),
          15_000,
        );
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
          if (out.includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on("data", (chunk) => {
          errOut += String(chunk);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited early (${code}): stderr=${errOut}`));
        });
      });

      // Cross-process startMindServer MUST fail with CONFLICT (serve_lock_active)
      await expect(
        startMindServer({
          homeDir: v19Home,
          host: "127.0.0.1",
          port: 0,
          enableVector: false,
          accessLog: false,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof MindError &&
          err.code === "CONFLICT" &&
          err.details?.reason === "serve_lock_active",
      );

      // Cross-process migrateV18StoreOffline MUST ALSO fail with CONFLICT (serve_lock_active)
      expect(() =>
        migrateV18StoreOffline({
          sourceHomeDir: v19Home,
          intoDir: path.join(workRoot, "blocked-child-mig"),
        }),
      ).toThrow(MindError);

      // Signal child to close engine cleanly and wait for exit
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      child.stdin.write("quit\n");
      child.stdin.end();
      expect(await exitPromise).toBe(0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }

    // After child closes engine, BOTH migrateV18StoreOffline AND startMindServer succeed cleanly!
    const migAfterChild = migrateV18StoreOffline({
      sourceHomeDir: v19Home,
      intoDir: path.join(workRoot, "unblocked-after-child-mig"),
    });
    expect(migAfterChild.targetSchemaVersion).toBe(19);

    const srvAfterChild = await startMindServer({
      homeDir: v19Home,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srvAfterChild);

    // 7d. CLI `admin restore-verify --home` while server holds exclusive lock skips meta cleanly (daemon_running),
    //     and after server closes acquires the shared writer lease and records meta cleanly!
    const bundleDir = path.join(workRoot, "verify-lease.mmb");
    const tmpEngForBundle = await createMindEngine({
      homeDir: path.join(workRoot, "unblocked-after-child-mig"),
      enableVector: false,
    });
    openEngines.push(tmpEngForBundle);
    createBackupBundle({
      db: tmpEngForBundle.db,
      homeDir: path.join(workRoot, "unblocked-after-child-mig"),
      destDir: bundleDir,
    });
    await tmpEngForBundle.close();
    openEngines.pop();

    const blockedCli = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.resolve("src/cli.ts"),
        "--home",
        v19Home,
        "admin",
        "restore-verify",
        "--bundle",
        bundleDir,
        "--json",
      ],
      { encoding: "utf8", cwd: process.cwd() },
    );
    expect(blockedCli.status, blockedCli.stderr).toBe(0);
    const blockedJson = JSON.parse(blockedCli.stdout) as {
      verified: boolean;
      metaRecorded: boolean;
      metaSkipReason?: string;
    };
    expect(blockedJson.verified).toBe(true);
    expect(blockedJson.metaRecorded).toBe(false);
    expect(blockedJson.metaSkipReason).toBe("daemon_running");

    await srvAfterChild.close();
    openServers.pop();

    const okCli = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.resolve("src/cli.ts"),
        "--home",
        v19Home,
        "admin",
        "restore-verify",
        "--bundle",
        bundleDir,
        "--json",
      ],
      { encoding: "utf8", cwd: process.cwd() },
    );
    expect(okCli.status, okCli.stderr).toBe(0);
    const okJson = JSON.parse(okCli.stdout) as {
      verified: boolean;
      metaRecorded: boolean;
    };
    expect(okJson.verified).toBe(true);
    expect(okJson.metaRecorded).toBe(true);
  }, 45_000);

  it("C2R2-8. [C2R2-RO-Migrate] migrateV18StoreOffline succeeds cleanly on a read-only source directory (chmod 0555 dir + 0444 files) using the writable control lock dir", async () => {
    const workRoot = makeTempDir("meru-c2r2-ro-mig-");
    const roSrc = path.join(workRoot, "v18-ro-src");
    fs.mkdirSync(roSrc, { recursive: true });
    const fx = await seedAndDowngradeToV18(roSrc);

    // Ensure WAL is cleanly checkpointed/truncated before making the source read-only
    const ckpt = new DatabaseSync(fx.dbPath, { allowExtension: true });
    sqliteVec.load(ckpt);
    try {
      ckpt.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      ckpt.close();
    }

    // Seed an immutable asset file inside the read-only source as well
    fs.mkdirSync(path.join(roSrc, "blobs"), { recursive: true });
    fs.writeFileSync(path.join(roSrc, "blobs", "ro_asset.txt"), "read-only payload", {
      mode: 0o444,
    });

    // Lock down every file (0444) and directory (0555) inside roSrc so NO writes can happen inside roSrc!
    const makeReadOnly = (p: string) => {
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(p)) {
          makeReadOnly(path.join(p, name));
        }
        fs.chmodSync(p, 0o555);
      } else if (st.isFile()) {
        fs.chmodSync(p, 0o444);
      }
    };
    makeReadOnly(roSrc);

    const dstV19 = path.join(workRoot, "v19-from-ro");
    let exclusiveActiveDuringPublish = false;
    const origRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
      if (path.resolve(String(newP)) === path.resolve(dstV19)) {
        // Mirror mind.serve.lock does NOT exist in RO source, yet OS control lock IS active!
        expect(fs.existsSync(path.join(roSrc, "mind.serve.lock"))).toBe(false);
        const live = readLiveServeLock(roSrc);
        exclusiveActiveDuringPublish = live?.url === "offline://admin-migrate";
      }
      return origRename(oldP, newP);
    });
    try {
      const res = migrateV18StoreOffline({
        sourceHomeDir: roSrc,
        intoDir: dstV19,
      });
      expect(res.sourceSchemaVersion).toBe(18);
      expect(res.targetSchemaVersion).toBe(19);
      expect(res.hadLegacyVecItems).toBe(true);
      expect(res.canonicalRowCounts.records).toBeGreaterThanOrEqual(1);
    } finally {
      renameSpy.mockRestore();
    }
    expect(exclusiveActiveDuringPublish).toBe(true);
    expect(readLiveServeLock(roSrc)).toBeNull();
    expect(fs.existsSync(path.join(dstV19, "mind.sqlite"))).toBe(true);
    expect(
      fs.readFileSync(path.join(dstV19, "blobs", "ro_asset.txt"), "utf8"),
    ).toBe("read-only payload");

    // Verify migrated v19 store opens cleanly WITHOUT sqlite-vec
    const migratedEng = await createMindEngine({
      homeDir: dstV19,
      vectorDimensions: 4,
      enableVector: true,
    });
    openEngines.push(migratedEng);
    expect(migratedEng.ledger.listOrgs().length).toBe(1);
  });

  it("C2R2-9. [C2R2-Lock-Race] Cross-process acquireServeWriterLock race enforces strict single-owner exclusivity even if mind.serve.lock mirror is corrupted or deleted, and SIGKILL releases immediately with zero stale lock", async () => {
    const workRoot = makeTempDir("meru-c2r2-lock-race-");
    const homeDir = path.join(workRoot, "shared-home");
    fs.mkdirSync(homeDir, { recursive: true });
    const controlDir = path.join(workRoot, "lock-ctl");

    const racerScript = `
import { acquireServeWriterLock } from "./src/server/writer-lock.ts";
const [homeDir, label] = process.argv.slice(1);
try {
  const handle = acquireServeWriterLock({ homeDir, url: "http://127.0.0.1:4100/" + label });
  process.stdout.write("WON:" + label + ":" + process.pid + "\\n");
  await new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once("data", resolve);
    process.stdin.once("end", resolve);
  });
  handle.release();
} catch (err) {
  const code = err && typeof err === "object" && "code" in err ? err.code : "ERR";
  const reason = err && typeof err === "object" && "details" in err && err.details ? err.details.reason : "";
  process.stdout.write("LOST:" + label + ":" + code + ":" + reason + "\\n");
  process.exit(0);
}
`;

    const env = { ...process.env, MERU_MIND_LOCK_DIR: controlDir };
    const spawnRacer = (label: string) =>
      spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", racerScript, homeDir, label],
        { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] },
      );

    const p1 = spawnRacer("racer1");
    const p2 = spawnRacer("racer2");
    const waitFirstLine = (child: ReturnType<typeof spawn>) =>
      new Promise<string>((resolve, reject) => {
        let buf = "";
        let errBuf = "";
        const timer = setTimeout(
          () => reject(new Error(`Racer timeout: out=${buf} err=${errBuf}`)),
          15_000,
        );
        child.stdout!.on("data", (d) => {
          buf += String(d);
          if (buf.includes("\n")) {
            clearTimeout(timer);
            resolve(buf.trim());
          }
        });
        child.stderr!.on("data", (d) => {
          errBuf += String(d);
        });
        child.once("exit", (code) => {
          if (!buf.includes("\n")) {
            clearTimeout(timer);
            reject(new Error(`Racer exited without line (${code}): err=${errBuf}`));
          }
        });
      });

    const prevLockDirEnv = process.env.MERU_MIND_LOCK_DIR;
    process.env.MERU_MIND_LOCK_DIR = controlDir;
    try {
      const [line1, line2] = await Promise.all([waitFirstLine(p1), waitFirstLine(p2)]);
      const results = [
        { child: p1, line: line1 },
        { child: p2, line: line2 },
      ];
      const winners = results.filter((r) => r.line.startsWith("WON:"));
      const losers = results.filter((r) => r.line.startsWith("LOST:"));
      expect(winners, `Expected exactly 1 winner, got: ${line1} / ${line2}`).toHaveLength(1);
      expect(losers, `Expected exactly 1 loser, got: ${line1} / ${line2}`).toHaveLength(1);
      expect(losers[0]!.line).toContain(":CONFLICT:serve_lock_active");

      const winnerChild = winners[0]!.child;

      // Corrupt mind.serve.lock mirror to 0 bytes AND then delete it while winner is STILL alive!
      const mirrorPath = path.join(homeDir, "mind.serve.lock");
      fs.writeFileSync(mirrorPath, "", "utf8");
      expect(() =>
        acquireServeWriterLock({ homeDir, url: "http://127.0.0.1:4199" }),
      ).toThrow(MindError);
      fs.unlinkSync(mirrorPath);
      expect(readLiveServeLock(homeDir)).not.toBeNull();
      expect(() =>
        acquireServeWriterLock({ homeDir, url: "http://127.0.0.1:4199" }),
      ).toThrow(MindError);

      // SIGKILL the winning child -> kernel immediately releases OS fcntl lock (zero stale lock!)
      const killedExit = new Promise<void>((resolve) => {
        winnerChild.once("exit", () => resolve());
      });
      winnerChild.kill("SIGKILL");
      await killedExit;

      expect(readLiveServeLock(homeDir)).toBeNull();
      const reclaimed = acquireServeWriterLock({
        homeDir,
        url: "http://127.0.0.1:4200",
      });
      try {
        expect(reclaimed.info.pid).toBe(process.pid);
        expect(readLiveServeLock(homeDir)?.url).toBe("http://127.0.0.1:4200");
      } finally {
        reclaimed.release();
      }
      expect(readLiveServeLock(homeDir)).toBeNull();
    } finally {
      if (prevLockDirEnv === undefined) delete process.env.MERU_MIND_LOCK_DIR;
      else process.env.MERU_MIND_LOCK_DIR = prevLockDirEnv;
      if (p1.exitCode === null) p1.kill("SIGKILL");
      if (p2.exitCode === null) p2.kill("SIGKILL");
    }
  }, 30_000);

  it("C2R2-10. [Option A] migrateV18StoreOffline single-step publish never leaks empty destination, copied v2 mirror never false-blocks read-only copy, and symlink SqliteDb leases canonical store dir", async () => {
    const workRoot = makeTempDir("meru-c2r2-opt-a-");
    const srcHome = path.join(workRoot, "v18-src");
    fs.mkdirSync(srcHome, { recursive: true });
    await seedAndDowngradeToV18(srcHome);

    // 10a. Single-step publish: if renameSync fails (e.g. EIO), resolvedInto NEVER exists on disk and stagingDir is cleaned up!
    const dstFail = path.join(workRoot, "dst-rename-eio");
    const origRenameSync = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
      if (path.resolve(String(newP)) === path.resolve(dstFail)) {
        const err = Object.assign(new Error("EIO: injected rename error"), {
          code: "EIO",
        });
        throw err;
      }
      return origRenameSync(oldP, newP);
    });
    try {
      expect(() =>
        migrateV18StoreOffline({ sourceHomeDir: srcHome, intoDir: dstFail }),
      ).toThrow(MindError);
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.existsSync(dstFail)).toBe(false);
    expect(
      fs.readdirSync(workRoot).filter((f) => f.startsWith(".meru-migrate-v19-")),
    ).toHaveLength(0);

    // 10b. Copied protocol v2 mirror (mind.serve.lock from a still-running original store) MUST NOT block an unlocked copy!
    const liveOrig = path.join(workRoot, "live-orig");
    fs.mkdirSync(liveOrig, { recursive: true });
    const origLock = acquireServeWriterLock({
      homeDir: liveOrig,
      url: "http://127.0.0.1:4321",
    });
    try {
      const copiedRo = path.join(workRoot, "copied-ro-snapshot");
      fs.cpSync(srcHome, copiedRo, { recursive: true });
      fs.copyFileSync(
        path.join(liveOrig, "mind.serve.lock"),
        path.join(copiedRo, "mind.serve.lock"),
      );
      expect(readLiveServeLock(copiedRo)).toBeNull();
      const dstFromCopy = path.join(workRoot, "v19-from-copied-mirror");
      const res = migrateV18StoreOffline({
        sourceHomeDir: copiedRo,
        intoDir: dstFromCopy,
      });
      expect(res.targetSchemaVersion).toBe(19);
    } finally {
      origLock.release();
    }

    // 10c. Direct SqliteDb opened through a symlinked mind.sqlite leases the canonical target store dir
    const canonicalStore = path.join(workRoot, "canonical-store");
    const aliasDir = path.join(workRoot, "alias-dir");
    fs.mkdirSync(canonicalStore, { recursive: true });
    fs.mkdirSync(aliasDir, { recursive: true });
    const seedDb = new SqliteDb({
      dbPath: path.join(canonicalStore, "mind.sqlite"),
      enableVector: false,
    });
    seedDb.close();
    const symlinkDbPath = path.join(aliasDir, "mind.sqlite");
    fs.symlinkSync(path.join(canonicalStore, "mind.sqlite"), symlinkDbPath);
    const aliasDb = new SqliteDb({
      dbPath: symlinkDbPath,
      enableVector: false,
    });
    try {
      expect(() =>
        acquireServeWriterLock({
          homeDir: canonicalStore,
          url: "http://127.0.0.1:4322",
        }),
      ).toThrow(MindError);
    } finally {
      aliasDb.close();
    }
    const afterCloseLock = acquireServeWriterLock({
      homeDir: canonicalStore,
      url: "http://127.0.0.1:4322",
    });
    afterCloseLock.release();
  });
});
