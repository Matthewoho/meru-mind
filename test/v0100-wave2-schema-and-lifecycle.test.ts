import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_RECORD_KINDS,
  ALL_RECORD_STATUSES,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  EVERYDAY_WRITABLE_RECORD_KINDS,
  isAllowedSupersedeKind,
  RECORD_KIND_META,
  RECORD_STATUS_META,
  resolveAccessScope,
  writeEverydayConclusion,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type RecordKind,
} from "../src/index.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentWorker: Actor = { id: "agent-w2", kind: "agent", family: "gemini" };

function runCli(homeDir: string, args: string[]) {
  const res = spawnSync(
    process.execPath,
    [path.resolve("dist/cli.js"), "--home", homeDir, ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        MERU_MIND_URL: "",
        MERU_MIND_TOKEN: "",
        MERU_MIND_VIEWER_REALM_ID: "",
      },
    },
  );
  return res;
}

class MapEmbedder implements EmbedderPort {
  readonly configured = true;
  constructor(
    readonly dimensions: number,
    private readonly resolver: (text: string) => Float32Array,
  ) {}
  async embed(text: string): Promise<Float32Array | null> {
    return this.resolver(text);
  }
}

afterEach(async () => {
  while (openEngines.length > 0) {
    const eng = openEngines.pop()!;
    await eng.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.0 Wave 2 — Schema v19, Exhaustive Lifecycle Semantics, vec_embeddings & Seabed Archival", () => {
  it("1. Migrates an authentic v18 fixture DB (with vec_items, records, refs & attachments) cleanly to v19 with backup", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(19);

    const homeDir = makeTempDir("meru-v0100-w2-mig-");
    const dbPath = path.join(homeDir, "mind.sqlite");

    // Seed a current DB with real data, then downgrade schema & tables to an authentic v18 state
    const seedEng = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
    });
    const { org, rootRealm } = seedEng.ledger.createOrg({
      name: "AcmeV18",
      policy: "open",
    });
    const sea = await seedEng.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "Legacy v18 seabed note",
      sourceRef: "pka:notes/v18.md",
    });
    const rec = await seedEng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Legacy v18 decision",
      payload: { body: "Must survive v18->v19 migration intact." },
      refs: [sea.id],
    });
    seedEng.db.insertEntryBlob({
      id: "att_v18_existing",
      orgId: org.id,
      entryId: rec.id,
      ordinal: 0,
      storageKey: "blobs/att_v18_existing",
      filename: "report.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 128,
      sha256: "a".repeat(64),
      companionText: "v18 report caption",
      createdBy: humanAlice.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    await seedEng.close();

    // Downgrade DB to authentic v18 state (recreate vec_items virtual table, drop v19 columns & vec_embeddings)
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
        DELETE FROM schema_migrations WHERE version >= 19;
        CREATE VIRTUAL TABLE vec_items USING vec0(
          item_id TEXT PRIMARY KEY,
          realm_id TEXT PARTITION KEY,
          status TEXT,
          source_type TEXT,
          embedding FLOAT[4]
        );
      `);
      const vec = new Float32Array([1, 0, 0, 0]);
      raw
        .prepare(
          `INSERT INTO vec_items (item_id, realm_id, status, source_type, embedding)
           VALUES (?, ?, 'active', 'record', ?)`,
        )
        .run(
          rec.id,
          rootRealm.id,
          new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
        );
    } finally {
      raw.close();
    }

    // Reopen -> triggers pre-v19-from-v18 VACUUM INTO backup + v19 migration
    const upgraded = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
    });
    openEngines.push(upgraded);

    // Verify pre-migration backup created
    const backupDir = path.join(homeDir, "backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    const backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v19-from-v18-") && f.endsWith(".sqlite"));
    expect(backups).toHaveLength(1);

    // Verify schema version, new tables/columns, and vec_items dropped
    const migrations = upgraded.db.listSchemaMigrations();
    expect(migrations[migrations.length - 1]?.version).toBe(19);
    expect(migrations[migrations.length - 1]?.name).toBe(
      "v19_v0100_lifecycle_attachments_vec_embeddings",
    );

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const vecItemsTables = inspect
        .prepare(
          `SELECT name FROM sqlite_master WHERE name = 'vec_items' OR name LIKE 'vec_items_%'`,
        )
        .all();
      expect(vecItemsTables).toHaveLength(0);

      const vecEmbTable = inspect
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vec_embeddings'`,
        )
        .get();
      expect(vecEmbTable).toBeDefined();

      const vecEmbIdx = inspect
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_vec_embeddings_model_item'`,
        )
        .get();
      expect(vecEmbIdx).toBeDefined();

      const colNames = (table: string) =>
        (
          inspect.prepare(`PRAGMA table_info(${table})`).all() as Array<{
            name: string;
          }>
        ).map((c) => c.name);

      expect(colNames("records")).toEqual(
        expect.arrayContaining(["applies_when", "retired_by_id"]),
      );
      expect(colNames("seabed_entries")).toContain("archived_at");
      expect(colNames("entry_blobs")).toContain("body_text");
      expect(colNames("vec_pending")).toEqual(
        expect.arrayContaining(["attempts", "retry_after", "last_error"]),
      );
    } finally {
      inspect.close();
    }

    // Verify existing data, refs, attachments, and migrated vector are all intact
    const recAfter = upgraded.db.getRecord(rec.id);
    expect(recAfter?.title).toBe("Legacy v18 decision");
    expect(recAfter?.refs).toEqual([sea.id]);
    const seaAfter = upgraded.db.getSeabedEntry(sea.id);
    expect(seaAfter?.text).toBe("Legacy v18 seabed note");
    expect(seaAfter?.archivedAt).toBeNull();
    const attAfter = upgraded.db.getEntryBlobById("att_v18_existing");
    expect(attAfter?.filename).toBe("report.md");
    expect(attAfter?.companionText).toBe("v18 report caption");

    // Unverified legacy vec_items rows are NOT stranded under fake "default" in vec_embeddings;
    // eligible active canonical items are enqueued into vec_pending for clean rebuild under the active model.
    const vecHits = upgraded.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [rootRealm.id],
      includeSuperseded: false,
      limit: 5,
    });
    expect(vecHits).toHaveLength(0);
    const pendingRec = upgraded.db.getPendingVector(rec.id);
    expect(pendingRec).not.toBeNull();
    expect(pendingRec?.attempts).toBe(0);
    expect(pendingRec?.retryAfter).toBeNull();
    const pendingSea = upgraded.db.getPendingVector(sea.id);
    expect(pendingSea).not.toBeNull();
    expect(pendingSea?.attempts).toBe(0);
    expect(pendingSea?.retryAfter).toBeNull();
  });

  it("2. Exhaustive RECORD_STATUS_META & RECORD_KIND_META, receipt kind, and all 4 retired-lifecycle spots", async () => {
    // Verify exhaustive metadata tables
    expect(Object.keys(RECORD_STATUS_META).sort()).toEqual(
      [...ALL_RECORD_STATUSES].sort(),
    );
    expect(Object.keys(RECORD_KIND_META).sort()).toEqual(
      [...ALL_RECORD_KINDS].sort(),
    );
    expect(RECORD_STATUS_META.retired).toEqual({
      isCurrent: false,
      visibleInDefaultSearch: false,
      visibleInHistorySearch: true,
      visibleInBrief: false,
      searchStatusPriority: 1,
      allowedAsSupersedeTarget: false,
      allowedAsRetireTarget: false,
      allowedInIdempotentAutoReuse: false,
      includedInReverseRefsActive: false,
      includedInReverseRefsHistory: true,
    });
    expect(RECORD_KIND_META.receipt).toEqual({
      behaviorClass: "conclusion",
      everydayWritable: true,
      entersBriefActiveDecisions: false,
      entersBriefRecentFindings: false,
      entersBriefRecentConclusions: false,
      authorityTier: 2,
      datedAuthorityBand: 1,
    });
    expect(EVERYDAY_WRITABLE_RECORD_KINDS).toContain("receipt");
    expect(isAllowedSupersedeKind("receipt", "receipt")).toBe(true);
    expect(isAllowedSupersedeKind("receipt", "decision")).toBe(false);
    expect(isAllowedSupersedeKind("receipt", "rule")).toBe(false);

    const homeDir = makeTempDir("meru-v0100-w2-life-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "LifecycleOrg",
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

    const realms = engine.db.listRealms(org.id);
    const mounts = engine.db.listMounts();
    const teamAScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: teamA.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });

    // Receipt write works via writeEverydayConclusion, ls --kind receipt, search --kind receipt,
    // stays OUT of brief recentConclusions/activeDecisions/recentFindings, and can supersede receipt only
    const receipt1 = await writeEverydayConclusion({
      db: engine.db,
      ledger: engine.ledger,
      realms,
      mounts,
      scope: teamAScope,
      actor: agentWorker,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "receipt",
      about: ["service:ci"],
      title: "CI smoke receipt run 1",
      body: "All 42 checks passed for build sha abc123.",
    });
    expect(receipt1.kind).toBe("receipt");

    const receipt2 = await writeEverydayConclusion({
      db: engine.db,
      ledger: engine.ledger,
      realms,
      mounts,
      scope: teamAScope,
      actor: agentWorker,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "receipt",
      about: ["service:ci"],
      title: "CI smoke receipt run 2",
      body: "Reran smoke checks after retry; all passed.",
      supersedes: [receipt1.id],
    });
    expect(receipt2.supersedesIds).toEqual([receipt1.id]);

    const lsReceipt = await engine.sea.ls({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      target: teamA.path,
      kind: "receipt",
    });
    expect(lsReceipt.items.map((i) => i.id)).toEqual([receipt2.id]);

    const searchReceipt = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      query: "smoke",
      kind: "receipt",
    });
    expect(searchReceipt.items.map((i) => i.id)).toEqual([receipt2.id]);

    const briefA = engine.sea.brief({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      target: teamA.path,
    });
    expect(
      briefA.recentConclusions.items.some((i) => i.id === receipt2.id),
    ).toBe(false);
    expect(
      briefA.upperLedger.activeDecisions.items.some((i) => i.id === receipt2.id),
    ).toBe(false);
    expect(
      briefA.upperLedger.recentFindings?.items.some((i) => i.id === receipt2.id),
    ).toBe(false);

    // Receipt MUST NOT supersede a decision
    const dec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Primary DB decision",
      payload: { body: "Use PostgreSQL." },
    });
    await expect(
      writeEverydayConclusion({
        db: engine.db,
        ledger: engine.ledger,
        realms,
        mounts,
        scope: teamAScope,
        actor: agentWorker,
        viewerRealmId: teamA.id,
        targetRealmId: teamA.id,
        kind: "receipt",
        about: ["service:ci"],
        title: "Attempt to supersede decision with receipt",
        body: "Should fail.",
        supersedes: [dec.id],
      }),
    ).rejects.toThrow(/cannot supersede/i);

    // --- Prepare retired records + shared seabed evidence to test ALL 4 Opus-caught spots ---
    const citedSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "evidence",
      text: "QuantumFlux shared evidence token",
    });

    const visibleRetirer = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "verdict",
      title: "Visible retirement notice",
      payload: { body: "Retiring obsolete finding." },
    });
    const hiddenRetirer = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamHidden.id,
      kind: "verdict",
      title: "Hidden sibling retirement notice",
      payload: { body: "Retiring from hidden sibling realm." },
    });

    // Write target via writeEverydayConclusion (populates auto-idempotency key)
    const fixedNow = new Date("2026-12-22T10:00:00.000Z");
    const retiredTarget = await writeEverydayConclusion({
      db: engine.db,
      ledger: engine.ledger,
      realms,
      mounts,
      scope: teamAScope,
      actor: agentWorker,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "QuantumFlux finding",
      body: "QuantumFlux finding detail",
      because: [citedSea.id],
      now: fixedNow,
    });
    const retiredHiddenByTarget = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Retired by hidden sibling record",
      payload: { body: "Detail" },
    });
    const activePeer = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "QuantumFlux active finding",
      payload: { body: "QuantumFlux active finding detail" },
      refs: [citedSea.id],
    });
    const citingBoth = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Summary citing retired records",
      payload: { body: "Cites both retired records." },
      refs: [retiredTarget.id, retiredHiddenByTarget.id],
    });

    // Mark both targets retired directly in DB + fts_docs (Wave 4 adds the retire API)
    const internalDb = (engine.db as unknown as { db: DatabaseSync }).db;
    internalDb
      .prepare(
        `UPDATE records SET status = 'retired', retired_by_id = ? WHERE id = ?`,
      )
      .run(visibleRetirer.id, retiredTarget.id);
    engine.db.updateFtsStatus(retiredTarget.id, "retired");
    internalDb
      .prepare(
        `UPDATE records SET status = 'retired', retired_by_id = ? WHERE id = ?`,
      )
      .run(hiddenRetirer.id, retiredHiddenByTarget.id);
    engine.db.updateFtsStatus(retiredHiddenByTarget.id, "retired");

    // SPOT 1: visibility.ts resolveRefStatuses reports status="retired", retiredById, currentHeadId=null, NEVER orphanSuperseded
    const catCiting = await engine.sea.cat({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      target: citingBoth.id,
    });
    expect(catCiting.kind).toBe("record");
    if (catCiting.kind === "record") {
      const stVisible = catCiting.refStatuses?.find(
        (s) => s.id === retiredTarget.id,
      );
      expect(stVisible).toEqual({
        id: retiredTarget.id,
        targetType: "record",
        status: "retired",
        currentHeadId: null,
        retiredById: visibleRetirer.id,
      });
      // Hidden sibling retirer MUST be sanitized to null (zero leak!)
      const stHidden = catCiting.refStatuses?.find(
        (s) => s.id === retiredHiddenByTarget.id,
      );
      expect(stHidden).toEqual({
        id: retiredHiddenByTarget.id,
        targetType: "record",
        status: "retired",
        currentHeadId: null,
        retiredById: null,
      });
    }

    // SPOT 2: sea.ts statusPriority puts active (3) > evidence (2) > retired (1) in --history search,
    // and default search (without --history) hides retired!
    const defaultSearch = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      query: "QuantumFlux",
    });
    expect(defaultSearch.items.map((i) => i.id)).not.toContain(retiredTarget.id);
    expect(defaultSearch.items.map((i) => i.id)).toContain(activePeer.id);

    const historySearch = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      query: "QuantumFlux",
      history: true,
    });
    const rankedIds = historySearch.items.map((i) => i.id);
    const activeIdx = rankedIds.indexOf(activePeer.id);
    const evidenceIdx = rankedIds.indexOf(citedSea.id);
    const retiredIdx = rankedIds.indexOf(retiredTarget.id);
    expect(activeIdx).toBeGreaterThanOrEqual(0);
    expect(evidenceIdx).toBeGreaterThanOrEqual(0);
    expect(retiredIdx).toBeGreaterThanOrEqual(0);
    expect(activeIdx).toBeLessThan(evidenceIdx);
    expect(evidenceIdx).toBeLessThan(retiredIdx);

    // SPOT 3: surface-write.ts auto-idempotency advances past a retired record -> fresh active record!
    const rewritten = await writeEverydayConclusion({
      db: engine.db,
      ledger: engine.ledger,
      realms,
      mounts,
      scope: teamAScope,
      actor: agentWorker,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "QuantumFlux finding",
      body: "QuantumFlux finding detail",
      because: [citedSea.id],
      now: fixedNow,
    });
    expect(rewritten.id).not.toBe(retiredTarget.id);
    expect(rewritten.status).toBe("active");

    // Re-running the same write while `rewritten` is active MUST still replay idempotently!
    const replayedActive = await writeEverydayConclusion({
      db: engine.db,
      ledger: engine.ledger,
      realms,
      mounts,
      scope: teamAScope,
      actor: agentWorker,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "QuantumFlux finding",
      body: "QuantumFlux finding detail",
      because: [citedSea.id],
      now: fixedNow,
    });
    expect(replayedActive.id).toBe(rewritten.id);

    // SPOT 4: findRecordsReferencingEntry includes retired when includeSuperseded=true, excludes when false
    const activeRefs = engine.db.findRecordsReferencingEntry({
      orgId: org.id,
      targetId: citedSea.id,
      ledgerRealmIds: [teamA.id],
      includeSuperseded: false,
      excludeSensitivities: ["secret"],
    });
    expect(activeRefs.map((r) => r.id)).not.toContain(retiredTarget.id);
    expect(activeRefs.map((r) => r.id)).toContain(activePeer.id);

    const historyRefs = engine.db.findRecordsReferencingEntry({
      orgId: org.id,
      targetId: citedSea.id,
      ledgerRealmIds: [teamA.id],
      includeSuperseded: true,
      excludeSensitivities: ["secret"],
    });
    expect(historyRefs.map((r) => r.id)).toContain(retiredTarget.id);
    expect(historyRefs.map((r) => r.id)).toContain(activePeer.id);

    const catSeaHistory = await engine.sea.cat({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      target: citedSea.id,
      history: true,
    });
    expect(catSeaHistory.kind).toBe("seabed");
    if (catSeaHistory.kind === "seabed") {
      const retiredRef = catSeaHistory.referencedBy?.find(
        (r) => r.id === retiredTarget.id,
      );
      expect(retiredRef?.status).toBe("retired");
    }
  });

  it("3. vec_embeddings exact scan fixes multi-partition Top-K, supports pre-filtering/chunks/move/redact & visible stats", async () => {
    const homeDir = makeTempDir("meru-v0100-w2-vec-");
    const vecMap = new Map<string, Float32Array>();
    const embedder = new MapEmbedder(4, (text) => {
      for (const [key, vec] of vecMap.entries()) {
        if (text.includes(key)) return vec;
      }
      return new Float32Array([0, 0, 0, 1]);
    });

    const engine = await createMindEngine({
      homeDir,
      vectorDimensions: 4,
      enableVector: true,
      embedder,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "VecOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "realm-a",
      name: "Realm A",
    });
    const realmB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "realm-b",
      name: "Realm B",
    });

    // 3a. Multi-realm Top-2 regression (Astra's vec0 multi-partition bug):
    // Query = [1, 0, 0, 0].
    // Realm A has medium-far vectors (cos ~ 0.6, 0.5, 0.4).
    // Realm B has the 2 closest vectors (cos = 1.0, ~0.98) + 1 far vector.
    vecMap.set("A_3", new Float32Array([0.6, 0.8, 0, 0]));
    vecMap.set("A_4", new Float32Array([0.5, 0.866, 0, 0]));
    vecMap.set("A_5", new Float32Array([0.4, 0.916, 0, 0]));
    vecMap.set("B_1", new Float32Array([1.0, 0, 0, 0]));
    vecMap.set("B_2", new Float32Array([0.98, 0.2, 0, 0]));
    vecMap.set("B_6", new Float32Array([0.1, 0.995, 0, 0]));

    const aIds: string[] = [];
    for (const tag of ["A_3", "A_4", "A_5"]) {
      const r = await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: realmA.id,
        kind: "finding",
        title: `Item ${tag}`,
        payload: { body: tag },
      });
      aIds.push(r.id);
    }
    const bIds: string[] = [];
    for (const tag of ["B_1", "B_2", "B_6"]) {
      const r = await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: realmB.id,
        kind: "finding",
        title: `Item ${tag}`,
        payload: { body: tag },
      });
      bIds.push(r.id);
    }
    await engine.sea.syncEmbeddings();

    const top2 = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [realmA.id, realmB.id],
      includeSuperseded: false,
      limit: 2,
    });
    expect(top2.map((m) => m.itemId)).toEqual([bIds[0], bIds[1]]);

    // 3b. Pre-filtering before Top-K with 501 closer non-matching vectors
    const targetDec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Needle decision",
      payload: { body: "needle_target" },
    });
    // Target is moderately far from [1, 0, 0, 0]
    engine.db.upsertVectorItem({
      itemId: targetDec.id,
      sourceType: "record",
      realmId: realmA.id,
      status: "active",
      embedding: new Float32Array([0.3, 0.95, 0, 0]),
      model: "model-v1",
      contentSha256: "sha-needle",
    });

    // Insert 501 claims that are IDENTICAL to query [1, 0, 0, 0] (distance = 0)
    engine.db.transaction(() => {
      for (let i = 0; i < 501; i += 1) {
        const id = `rec_noise_${String(i).padStart(4, "0")}`;
        engine.db.upsertFtsItem({
          itemId: id,
          orgId: org.id,
          sourceType: "record",
          realmId: realmA.id,
          status: "active",
          kind: "claim",
          occurredAt: "2026-12-22T00:00:00.000Z",
          title: `Noise ${i}`,
          body: `Noise body ${i}`,
        });
        engine.db.upsertVectorItem({
          itemId: id,
          sourceType: "record",
          realmId: realmA.id,
          status: "active",
          embedding: new Float32Array([1, 0, 0, 0]),
          model: "model-v1",
          contentSha256: `sha-noise-${i}`,
        });
      }
    });

    // Also insert a closer vector with DIFFERENT dims (8-dim) and DIFFERENT model for targetDec / noise
    engine.db.upsertVectorItem({
      itemId: aIds[0]!,
      sourceType: "record",
      realmId: realmA.id,
      status: "active",
      embedding: new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
      model: "model-8d",
      contentSha256: "sha-8d",
    });

    // Pre-filter by recordKinds=["decision"] + model="model-v1" finds needle despite 501 closer claims!
    const byKind = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [realmA.id],
      includeSuperseded: false,
      recordKinds: ["decision"],
      model: "model-v1",
      limit: 1,
    });
    expect(byKind.map((m) => m.itemId)).toEqual([targetDec.id]);

    // Pre-filter by allowedEntryIds finds needle despite 501 closer claims!
    const byAllowed = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [realmA.id],
      includeSuperseded: false,
      allowedEntryIds: [targetDec.id],
      model: "model-v1",
      limit: 1,
    });
    expect(byAllowed.map((m) => m.itemId)).toEqual([targetDec.id]);

    // Query with 8-dim vector matches ONLY 8-dim vectors and NEVER throws on 4-dim rows!
    const hits8d = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
      realmIds: [realmA.id],
      includeSuperseded: false,
      limit: 5,
    });
    expect(hits8d.map((m) => m.itemId)).toEqual([aIds[0]]);

    // Multi-chunk aggregation: add closer chunk_no=1 for targetDec -> returns distance ~0 once
    engine.db.upsertVectorItem({
      itemId: targetDec.id,
      sourceType: "record",
      realmId: realmA.id,
      status: "active",
      embedding: new Float32Array([1, 0, 0, 0]),
      chunkNo: 1,
      model: "model-v1",
      contentSha256: "sha-needle",
      replaceExistingChunks: false,
    });
    const chunkedHit = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [realmA.id],
      includeSuperseded: false,
      recordKinds: ["decision"],
      model: "model-v1",
      limit: 5,
    });
    expect(chunkedHit).toHaveLength(1);
    expect(chunkedHit[0]!.distance).toBeLessThan(1e-5);

    // 3c. entry move updates realm cleanly without corrupting vectors
    const movedId = bIds[0]!;
    engine.ledger.moveEntries({
      actor: humanAlice,
      orgId: org.id,
      entryIds: [movedId],
      targetRealmId: realmA.id,
    });
    const afterMoveB = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [realmB.id],
      includeSuperseded: false,
      model: "default",
      limit: 10,
    });
    expect(afterMoveB.map((m) => m.itemId)).not.toContain(movedId);
    const afterMoveA = engine.db.searchVectors({
      embedding: new Float32Array([1, 0, 0, 0]),
      realmIds: [realmA.id],
      includeSuperseded: false,
      model: "default",
      limit: 10,
    });
    expect(afterMoveA.map((m) => m.itemId)).toContain(movedId);

    // 3d. redact clears vec_embeddings AND wipes entry_blobs.body_text = NULL
    engine.db.insertEntryBlob({
      id: "att_w2_redact_body",
      orgId: org.id,
      entryId: targetDec.id,
      ordinal: 0,
      storageKey: "blobs/att_w2_redact_body",
      filename: "secret-doc.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 64,
      sha256: "b".repeat(64),
      companionText: "Attachment caption",
      bodyText: "Extracted confidential attachment text that must be wiped",
      createdBy: humanAlice.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    expect(engine.db.getEntryBlobById("att_w2_redact_body")?.bodyText).toBe(
      "Extracted confidential attachment text that must be wiped",
    );

    await engine.ledger.redact({
      actor: humanAlice,
      entryId: targetDec.id,
      reason: "wipe vec and attachment body_text",
    });

    const internalDb = (engine.db as unknown as { db: DatabaseSync }).db;
    const remVecs = internalDb
      .prepare(`SELECT COUNT(*) AS c FROM vec_embeddings WHERE item_id = ?`)
      .get(targetDec.id) as { c: number };
    expect(Number(remVecs.c)).toBe(0);

    const rawBlobRow = internalDb
      .prepare(
        `SELECT filename, companion_text, body_text, redacted_at FROM entry_blobs WHERE id = ?`,
      )
      .get("att_w2_redact_body") as {
      filename: string;
      companion_text: string;
      body_text: string | null;
      redacted_at: string | null;
    };
    expect(rawBlobRow.filename).toBe("[REDACTED]");
    expect(rawBlobRow.companion_text).toBe("[REDACTED]");
    expect(rawBlobRow.body_text).toBeNull();
    expect(rawBlobRow.redacted_at).not.toBeNull();
    expect(
      engine.db.getEntryBlobById("att_w2_redact_body")?.bodyText,
    ).toBeUndefined();

    // 3e. vec_pending retry columns + caller-scoped countVisibleVectorStats
    const pendingRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Pending retry record",
      payload: { body: "Waiting for embedder" },
    });
    const secretRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Secret excluded from vector stats",
      payload: { body: "Secret body" },
      sensitivity: "secret",
    });
    expect(secretRec.sensitivity).toBe("secret");

    const failRes = engine.db.recordPendingVectorFailure({
      itemId: pendingRec.id,
      lastError: "HTTP 429 rate limited",
      retryAfter: "2099-01-01T00:00:00.000Z",
    });
    expect(failRes).toEqual({
      attempts: 1,
      retryAfter: "2099-01-01T00:00:00.000Z",
    });
    const pendingRow = engine.db.getPendingVector(pendingRec.id);
    expect(pendingRow?.attempts).toBe(1);
    expect(pendingRow?.lastError).toBe("HTTP 429 rate limited");
    expect(
      engine.db.listPendingVectors(100, 0, {
        readyBeforeIso: "2026-12-22T12:00:00.000Z",
      }),
    ).toHaveLength(0);
    expect(
      engine.db.countPendingVectors({
        readyBeforeIso: "2026-12-22T12:00:00.000Z",
      }),
    ).toBe(0);
    expect(
      engine.db.listPendingVectors(100, 0, {
        readyBeforeIso: "2099-12-31T00:00:00.000Z",
        maxAttempts: 2,
      }),
    ).toHaveLength(1);

    // Caller scoped strictly to realmB sees ONLY realmB's 3 visible docs (bIds[1], bIds[2], pendingRec),
    // NEVER realmA's 500+ docs and NEVER secretRec!
    const statsB = engine.db.countVisibleVectorStats({
      orgId: org.id,
      ledgerRealmIds: [realmB.id],
      seabedRealmIds: [],
      model: "default",
    });
    expect(statsB).toEqual({
      eligible: 3,
      indexed: 2,
      pending: 1,
    });
  });

  it("4. admin archive-seabed supports --dry-run, reversible archive/unarchive, search/ls/show isolation, and rejects bare-date or non-human calls", async () => {
    const homeDir = makeTempDir("meru-v0100-w2-archive-");
    const engine = await createMindEngine({ homeDir, enableVector: false });

    const { rootRealm } = engine.ledger.createOrg({
      name: "ArchiveOrg",
      policy: "open",
    });
    const pka1 = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "LegacyPkaToken daily note 1",
      sourceRef: "pka:vault/2025-01-01.md",
      occurredAt: "2025-01-01T00:00:00.000Z",
    });
    const pka2 = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "artifact",
      text: "LegacyPkaToken weekly digest 2",
      sourceRef: "pka:vault/2025-01-07.md",
      occurredAt: "2025-01-07T00:00:00.000Z",
    });
    const liveSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      text: "LegacyPkaToken live operational note",
      sourceRef: "live:ops/2026-12-22.md",
      occurredAt: "2026-12-22T00:00:00.000Z",
    });
    const citingRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Finding citing archived seabed",
      payload: { body: "Cites pka1" },
      refs: [pka1.id],
    });
    await engine.close();

    // Non-human rejected with ACCESS_DENIED
    const nonHumanCli = runCli(homeDir, [
      "admin",
      "archive-seabed",
      "--source-ref-prefix",
      "pka:",
      "--reason",
      "test",
      "--json",
    ]);
    expect(nonHumanCli.status).not.toBe(0);
    expect(`${nonHumanCli.stdout}\n${nonHumanCli.stderr}`).toMatch(
      /requires --as-human|forbidden/i,
    );

    // Bare-date-only (no provenance selector) REFUSED with INVALID_INPUT
    const bareDateCli = runCli(homeDir, [
      "admin",
      "archive-seabed",
      "--created-before",
      "2030-01-01T00:00:00.000Z",
      "--reason",
      "dangerous bare date",
      "--as-human",
      "--json",
    ]);
    expect(bareDateCli.status).not.toBe(0);
    expect(`${bareDateCli.stdout}\n${bareDateCli.stderr}`).toMatch(
      /provenance selector|invalid_input/i,
    );

    // Dry-run reports exact matchedCount=2, changedCount=0, sampleIds, and makes 0 DB changes
    const dryRunCli = runCli(homeDir, [
      "admin",
      "archive-seabed",
      "--source-ref-prefix",
      "pka:",
      "--reason",
      "Retire legacy PKA raw notes",
      "--dry-run",
      "--as-human",
      "--json",
    ]);
    expect(dryRunCli.status, dryRunCli.stderr).toBe(0);
    const dryJson = JSON.parse(dryRunCli.stdout) as {
      dryRun: boolean;
      action: string;
      matchedCount: number;
      changedCount: number;
      sampleIds: string[];
      reason: string;
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.action).toBe("archive");
    expect(dryJson.matchedCount).toBe(2);
    expect(dryJson.changedCount).toBe(0);
    expect(dryJson.sampleIds.sort()).toEqual([pka1.id, pka2.id].sort());
    expect(dryJson.reason).toBe("Retire legacy PKA raw notes");

    // Real archive
    const archiveCli = runCli(homeDir, [
      "admin",
      "archive-seabed",
      "--source-ref-prefix",
      "pka:",
      "--reason",
      "Retire legacy PKA raw notes",
      "--as-human",
      "--json",
    ]);
    expect(archiveCli.status, archiveCli.stderr).toBe(0);
    const archiveJson = JSON.parse(archiveCli.stdout) as typeof dryJson;
    expect(archiveJson.dryRun).toBe(false);
    expect(archiveJson.action).toBe("archive");
    expect(archiveJson.matchedCount).toBe(2);
    expect(archiveJson.changedCount).toBe(2);
    expect(archiveJson.sampleIds.sort()).toEqual([pka1.id, pka2.id].sort());

    // Inspect behavior after archival
    const engAfterArchive = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    expect(engAfterArchive.db.getSeabedEntry(pka1.id)?.archivedAt).not.toBeNull();
    expect(engAfterArchive.db.getSeabedEntry(pka2.id)?.archivedAt).not.toBeNull();
    expect(engAfterArchive.db.getSeabedEntry(liveSea.id)?.archivedAt).toBeNull();

    // Default search & ls hide archived seabed, keeping liveSea visible
    const defaultSearch = await engAfterArchive.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "LegacyPkaToken",
    });
    expect(defaultSearch.items.map((i) => i.id)).toEqual([liveSea.id]);

    const defaultLs = await engAfterArchive.sea.ls({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      target: "/",
    });
    expect(defaultLs.items.map((i) => i.id)).not.toContain(pka1.id);
    expect(defaultLs.items.map((i) => i.id)).not.toContain(pka2.id);
    expect(defaultLs.items.map((i) => i.id)).toContain(liveSea.id);

    // --history search, --history ls, and direct show STILL find archived seabed
    const histSearch = await engAfterArchive.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "LegacyPkaToken",
      history: true,
    });
    expect(histSearch.items.map((i) => i.id).sort()).toEqual(
      [liveSea.id, pka1.id, pka2.id].sort(),
    );
    expect(histSearch.items[0]!.id).toBe(liveSea.id); // active evidence (priority 2) ranks above archived (priority 1)
    expect(histSearch.items.find((i) => i.id === pka1.id)?.status).toBe(
      "archived",
    );

    const histLs = await engAfterArchive.sea.ls({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      target: "/",
      history: true,
    });
    expect(histLs.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([pka1.id, pka2.id, liveSea.id]),
    );

    const directShow = await engAfterArchive.sea.cat({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      target: pka1.id,
    });
    expect(directShow.kind).toBe("seabed");
    if (directShow.kind === "seabed") {
      expect(directShow.seabed.archivedAt).not.toBeNull();
    }

    // Citation status on citingRec reports seabed archived
    const catCiting = await engAfterArchive.sea.cat({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      target: citingRec.id,
    });
    if (catCiting.kind === "record") {
      expect(catCiting.refStatuses).toEqual([
        { id: pka1.id, targetType: "seabed", status: "archived" },
      ]);
    }

    // Change log recorded archive ops
    const changes = engAfterArchive.sea.listChangeLog({
      orgId: rootRealm.orgId,
    });
    expect(
      changes.entries.filter((e) => e.op === "archive").map((e) => e.entityId).sort(),
    ).toEqual([pka1.id, pka2.id].sort());

    // Rebuild preserves fts_docs status='archived'
    await engAfterArchive.sea.rebuild({ restoreDrive: false });
    const searchAfterRebuild = await engAfterArchive.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "LegacyPkaToken",
    });
    expect(searchAfterRebuild.items.map((i) => i.id)).toEqual([liveSea.id]);
    await engAfterArchive.close();

    // Unarchive restores default visibility
    const unarchiveCli = runCli(homeDir, [
      "admin",
      "archive-seabed",
      "--unarchive",
      "--source-ref-prefix",
      "pka:",
      "--reason",
      "Restore legacy PKA notes",
      "--as-human",
      "--json",
    ]);
    expect(unarchiveCli.status, unarchiveCli.stderr).toBe(0);
    const unarchiveJson = JSON.parse(unarchiveCli.stdout) as typeof dryJson;
    expect(unarchiveJson.action).toBe("unarchive");
    expect(unarchiveJson.matchedCount).toBe(2);
    expect(unarchiveJson.changedCount).toBe(2);

    const engRestored = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engRestored);
    expect(engRestored.db.getSeabedEntry(pka1.id)?.archivedAt).toBeNull();
    const restoredSearch = await engRestored.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "LegacyPkaToken",
    });
    expect(restoredSearch.items.map((i) => i.id).sort()).toEqual(
      [liveSea.id, pka1.id, pka2.id].sort(),
    );
    const changesAfterRestore = engRestored.sea.listChangeLog({
      orgId: rootRealm.orgId,
    });
    expect(
      changesAfterRestore.entries
        .filter((e) => e.op === "unarchive")
        .map((e) => e.entityId)
        .sort(),
    ).toEqual([pka1.id, pka2.id].sort());
  });
});
