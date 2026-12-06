import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  LocalMindSurface,
  placeholders,
  type Actor,
  type MindEngine,
  type Principal,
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

afterEach(async () => {
  while (openEngines.length > 0) {
    const eng = openEngines.pop()!;
    try {
      await eng.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * Exact legacy v0.8.0 SQL for the three unfiled methods, embedded verbatim for
 * semantic parity verification against the v0.8.1 MATERIALIZED-CTE rewrite.
 */
function legacyV080LsUnfiledRecords(
  rawDb: DatabaseSync,
  params: {
    orgId: string;
    targetRealmId: string;
    visibleRealmIds: string[];
    kinds?: RecordKind[];
    since?: string;
    until?: string;
    limit: number;
    offset: number;
  },
): { rows: Array<{ id: string; occurredAt: string | null; createdAt: string }>; total: number } {
  if (params.visibleRealmIds.length === 0) {
    return { rows: [], total: 0 };
  }
  const visJson = JSON.stringify(params.visibleRealmIds);
  const where: string[] = [
    `r.org_id = ?`,
    `r.realm_id = ?`,
    `r.status = 'active'`,
    `r.redacted_at IS NULL`,
    `r.sensitivity != 'secret'`,
    `r.kind NOT IN ('rule', 'thing')`,
    `r.thing_id IS NULL`,
    `NOT EXISTS (
      SELECT 1
      FROM entry_objects eo
      JOIN objects o ON o.id = eo.object_id
      WHERE eo.org_id = r.org_id
        AND eo.entry_id = r.id
        AND o.org_id = r.org_id
        AND o.realm_id IN (SELECT value FROM json_each(?))
    )`,
    `NOT EXISTS (
      SELECT 1
      FROM resource_tags rt
      JOIN objects o ON o.org_id = rt.org_id
        AND LOWER(o.kind || ':' || o.name) = LOWER(rt.tag)
      WHERE rt.org_id = r.org_id
        AND rt.entry_id = r.id
        AND o.realm_id IN (SELECT value FROM json_each(?))
    )`,
  ];
  const sqlParams: SQLInputValue[] = [
    params.orgId,
    params.targetRealmId,
    visJson,
    visJson,
  ];
  if (params.kinds && params.kinds.length > 0) {
    where.push(`r.kind IN (${placeholders(params.kinds.length)})`);
    sqlParams.push(...params.kinds);
  }
  if (params.since) {
    where.push(`r.occurred_at IS NOT NULL AND r.occurred_at >= ?`);
    sqlParams.push(params.since);
  }
  if (params.until) {
    where.push(`r.occurred_at IS NOT NULL AND r.occurred_at <= ?`);
    sqlParams.push(params.until);
  }
  const whereClause = where.join(" AND ");
  const totalRow = rawDb
    .prepare(`SELECT COUNT(*) AS c FROM records r WHERE ${whereClause}`)
    .get(...sqlParams) as { c: number };
  const total = Number(totalRow.c);
  if (total === 0) return { rows: [], total: 0 };
  const rows = rawDb
    .prepare(
      `SELECT r.id, r.occurred_at, r.created_at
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
      occurredAt: r.occurred_at == null ? null : String(r.occurred_at),
      createdAt: String(r.created_at),
    })),
  };
}

function legacyV080CountUnfiledRecordsBounded(
  rawDb: DatabaseSync,
  params: {
    orgId: string;
    targetRealmId: string;
    visibleRealmIds: string[];
    cap: number;
  },
): { count: number; capped: boolean } {
  if (params.visibleRealmIds.length === 0 || params.cap <= 0) {
    return { count: 0, capped: false };
  }
  const visJson = JSON.stringify(params.visibleRealmIds);
  const row = rawDb
    .prepare(
      `SELECT COUNT(*) AS c FROM (
         SELECT 1
         FROM records r
         WHERE r.org_id = ?
           AND r.realm_id = ?
           AND r.status = 'active'
           AND r.redacted_at IS NULL
           AND r.sensitivity != 'secret'
           AND r.kind NOT IN ('rule', 'thing')
           AND r.thing_id IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM entry_objects eo
             JOIN objects o ON o.id = eo.object_id
             WHERE eo.org_id = r.org_id
               AND eo.entry_id = r.id
               AND o.org_id = r.org_id
               AND o.realm_id IN (SELECT value FROM json_each(?))
           )
           AND NOT EXISTS (
             SELECT 1
             FROM resource_tags rt
             JOIN objects o ON o.org_id = rt.org_id
               AND LOWER(o.kind || ':' || o.name) = LOWER(rt.tag)
             WHERE rt.org_id = r.org_id
               AND rt.entry_id = r.id
               AND o.realm_id IN (SELECT value FROM json_each(?))
           )
         LIMIT ?
       )`,
    )
    .get(
      params.orgId,
      params.targetRealmId,
      visJson,
      visJson,
      params.cap + 1,
    ) as { c: number };
  const c = Number(row.c);
  if (c > params.cap) return { count: params.cap, capped: true };
  return { count: c, capped: false };
}

function legacyV080ListRecentUnfiledRecordIds(
  rawDb: DatabaseSync,
  params: {
    orgId: string;
    visibleRealmIds: string[];
    createdSinceIso: string;
    kinds?: RecordKind[];
    limit: number;
  },
): string[] {
  if (params.visibleRealmIds.length === 0 || params.limit <= 0) {
    return [];
  }
  const visJson = JSON.stringify(params.visibleRealmIds);
  const where: string[] = [
    `r.org_id = ?`,
    `r.realm_id IN (SELECT value FROM json_each(?))`,
    `r.status = 'active'`,
    `r.redacted_at IS NULL`,
    `r.sensitivity != 'secret'`,
    `r.kind NOT IN ('rule', 'thing')`,
    `r.thing_id IS NULL`,
    `r.created_at >= ?`,
    `NOT EXISTS (
      SELECT 1
      FROM entry_objects eo
      JOIN objects o ON o.id = eo.object_id
      WHERE eo.org_id = r.org_id
        AND eo.entry_id = r.id
        AND o.org_id = r.org_id
        AND o.realm_id IN (SELECT value FROM json_each(?))
    )`,
    `NOT EXISTS (
      SELECT 1
      FROM resource_tags rt
      JOIN objects o ON o.org_id = rt.org_id
        AND LOWER(o.kind || ':' || o.name) = LOWER(rt.tag)
      WHERE rt.org_id = r.org_id
        AND rt.entry_id = r.id
        AND o.realm_id IN (SELECT value FROM json_each(?))
    )`,
  ];
  const sqlParams: SQLInputValue[] = [
    params.orgId,
    visJson,
    params.createdSinceIso,
    visJson,
    visJson,
  ];
  if (params.kinds && params.kinds.length > 0) {
    where.push(`r.kind IN (${placeholders(params.kinds.length)})`);
    sqlParams.push(...params.kinds);
  }
  const rows = rawDb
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

/**
 * Populates a cold single-org database matching production characteristics:
 * 6 realms, 120 objects, 2,000 records, 20,000 entry_objects, 10,000 resource_tags,
 * plus seabed entries and change_log entries. Closes and reopens with ZERO ANALYZE.
 */
async function buildColdSingleOrgFixture(): Promise<{
  homeDir: string;
  engine: MindEngine;
  orgId: string;
  realmIds: string[];
  objectIds: string[];
  recordIds: string[];
  principal: Principal;
}> {
  const homeDir = makeTempDir("meru-v081-cold-fixture-");
  const setupEngine = await createMindEngine({ homeDir, enableVector: false });
  const { org, rootRealm } = setupEngine.ledger.createOrg({
    name: "ColdPlannerSingleOrg",
    policy: "open",
  });
  const realms = [rootRealm];
  for (let i = 1; i <= 5; i += 1) {
    realms.push(
      setupEngine.ledger.createRealm({
        orgId: org.id,
        actor: humanAlice,
        parentId: rootRealm.id,
        slug: `r${i}`,
        name: `Realm ${i}`,
      }),
    );
  }
  const objects = [];
  for (let i = 0; i < 120; i += 1) {
    const targetRealm = realms[i % realms.length]!;
    objects.push(
      setupEngine.objects.createObject({
        actor: humanAlice,
        viewerRealmId: targetRealm.id,
        targetRealmRef: targetRealm.path,
        kind: "service",
        name: `svc-${i}`,
      }),
    );
  }

  const rawSetup = (setupEngine.db as unknown as { rawDb: DatabaseSync }).rawDb;
  const baseMs = Date.now();
  const recordIds: string[] = [];

  rawSetup.exec("BEGIN");
  try {
    const insRec = rawSetup.prepare(
      `INSERT INTO records (
         id, realm_id, kind, title, payload_json, refs_json, status,
         author_id, author_kind, created_at, org_id, occurred_at,
         sensitivity, confirmed_by_human
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insSea = rawSetup.prepare(
      `INSERT INTO seabed_entries (
         id, realm_id, kind, text, metadata_json, author_id, author_kind,
         created_at, org_id, occurred_at, sensitivity
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insEo = rawSetup.prepare(
      `INSERT OR IGNORE INTO entry_objects (entry_id, org_id, object_id) VALUES (?, ?, ?)`,
    );
    const insRt = rawSetup.prepare(
      `INSERT OR IGNORE INTO resource_tags (entry_id, org_id, tag) VALUES (?, ?, ?)`,
    );
    const insCl = rawSetup.prepare(
      `INSERT INTO change_log (
         generation, org_id, realm_id, entity_type, entity_id, op, actor_id, created_at
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insFtsDoc = rawSetup.prepare(
      `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insFtsIdx = rawSetup.prepare(
      `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
    );

    // 2,000 records, 20,000 entry_objects links, 10,000 resource_tags
    for (let i = 0; i < 2000; i += 1) {
      const rid = `rec_cold_${String(i).padStart(6, "0")}`;
      recordIds.push(rid);
      const rlmId = realms[i % realms.length]!.id;
      const ts = new Date(baseMs - i * 60_000).toISOString();
      const status = i % 25 === 0 ? "superseded" : "active";
      const kind = i % 4 === 0 ? "decision" : "finding";
      const title = `Cold planner record ${i} benchmark latency`;
      const body = `Detailed observation ${i} mentioning service:svc-0 and svc-0 latency`;
      insRec.run(
        rid,
        rlmId,
        kind,
        title,
        JSON.stringify({ body }),
        "[]",
        status,
        "alice",
        "human",
        ts,
        org.id,
        i % 13 === 0 ? null : ts,
        "internal",
        1,
      );
      insCl.run(org.id, rlmId, "record", rid, "create", "alice", ts);
      const docInfo = insFtsDoc.run(
        rid,
        org.id,
        "record",
        rlmId,
        status,
        kind,
        i % 13 === 0 ? null : ts,
      );
      insFtsIdx.run(Number(docInfo.lastInsertRowid), title, body);

      // First 1,667 records each get 12 distinct object links => 20,004 entry_objects rows
      // Remaining 333 records have 0 entry_objects (unfiled candidates!)
      if (i < 1667) {
        for (let k = 0; k < 12; k += 1) {
          const objIdx = (i + k * 9) % objects.length;
          insEo.run(rid, org.id, objects[objIdx]!.id);
        }
      }

      // First 1,667 records each get 6 distinct resource_tags => 10,002 resource_tags rows
      if (i < 1667) {
        for (let k = 0; k < 6; k += 1) {
          insRt.run(rid, org.id, `topic:tag-${(i + k * 3) % 40}`);
        }
      }
    }

    // 200 seabed entries so seabed branches & UNION queries have realistic rows
    for (let i = 0; i < 200; i += 1) {
      const sid = `sea_cold_${String(i).padStart(6, "0")}`;
      const rlmId = realms[i % realms.length]!.id;
      const ts = new Date(baseMs - i * 60_000).toISOString();
      const text = `Seabed log ${i} benchmark latency svc-0`;
      insSea.run(
        sid,
        rlmId,
        "message",
        text,
        "{}",
        "alice",
        "human",
        ts,
        org.id,
        ts,
        "internal",
      );
      insEo.run(sid, org.id, objects[i % objects.length]!.id);
      insRt.run(sid, org.id, `topic:tag-${i % 40}`);
      insCl.run(org.id, rlmId, "seabed", sid, "create", "alice", ts);
      const docInfo = insFtsDoc.run(
        sid,
        org.id,
        "seabed",
        rlmId,
        "evidence",
        "message",
        ts,
      );
      insFtsIdx.run(Number(docInfo.lastInsertRowid), `message:${rlmId}`, text);
    }

    rawSetup.exec("COMMIT");
  } catch (err) {
    rawSetup.exec("ROLLBACK");
    throw err;
  }

  // Verify fixture scale before closing
  const eoCount = Number(
    (rawSetup.prepare(`SELECT COUNT(*) AS c FROM entry_objects`).get() as { c: number }).c,
  );
  const rtCount = Number(
    (rawSetup.prepare(`SELECT COUNT(*) AS c FROM resource_tags`).get() as { c: number }).c,
  );
  expect(eoCount).toBeGreaterThanOrEqual(20_000);
  expect(rtCount).toBeGreaterThanOrEqual(10_000);

  // Close & reopen COLD (zero ANALYZE)
  await setupEngine.close();
  const engine = await createMindEngine({ homeDir, enableVector: false });
  openEngines.push(engine);

  const principal: Principal = {
    actor: humanAlice,
    orgId: org.id,
    boundRealmId: rootRealm.id,
    role: "admin",
    authKind: "local",
    writeScope: "self",
  };

  return {
    homeDir,
    engine,
    orgId: org.id,
    realmIds: realms.map((r) => r.id),
    objectIds: objects.map((o) => o.id),
    recordIds,
    principal,
  };
}

describe("v0.8.1 Cold-Planner Performance Gate (Zero ANALYZE, Single-Org)", () => {
  it("1. Dynamic class gate + positive EQP assertions + scale latency bounds + zero sqlite_stat% on 2k-record / 20k-link cold DB", async () => {
    const fixture = await buildColdSingleOrgFixture();
    const { engine, orgId, realmIds, objectIds, recordIds, principal } = fixture;
    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;

    // 1a. Verify zero sqlite_stat% tables on freshly reopened cold DB
    const statBefore = rawDb
      .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`)
      .all();
    expect(statBefore).toHaveLength(0);

    // 1b. Dynamically discover EVERY org_id-leading index on high-cardinality tables
    const watchedTables = [
      "records",
      "seabed_entries",
      "entry_objects",
      "resource_tags",
      "fts_docs",
    ];
    const orgIdLeadingIndexes = new Set<string>();
    for (const tbl of watchedTables) {
      const idxList = rawDb
        .prepare(`PRAGMA index_list(${tbl})`)
        .all() as Array<{ name: string }>;
      for (const idx of idxList) {
        const cols = rawDb
          .prepare(`PRAGMA index_info("${idx.name}")`)
          .all() as Array<{ seqno: number; name: string | null }>;
        if (cols[0]?.name === "org_id") {
          orgIdLeadingIndexes.add(idx.name);
        }
      }
    }
    expect(orgIdLeadingIndexes.has("idx_records_org")).toBe(true);
    expect(orgIdLeadingIndexes.has("idx_records_org_external_ref")).toBe(true);
    expect(orgIdLeadingIndexes.has("idx_seabed_org")).toBe(true);
    expect(orgIdLeadingIndexes.has("idx_entry_objects_org_object")).toBe(true);
    expect(orgIdLeadingIndexes.has("idx_resource_tags_org_tag")).toBe(true);
    expect(orgIdLeadingIndexes.has("idx_fts_docs_org")).toBe(true);

    // Documented minimal allowlist ONLY for intentional whole-org aggregation scans:
    // - listVisibleResourceTags outer query intentionally groups ALL resource_tags in the org
    //   via idx_resource_tags_org_tag (org_id=?) to avoid a GROUP BY temp B-tree; its inner
    //   records/seabed EXISTS probes MUST still use PK id=? (checked separately below).
    const isAllowlistedSingleOrgScan = (
      normalizedSql: string,
      planDetail: string,
    ): boolean => {
      if (
        normalizedSql.startsWith(
          "SELECT rt.tag AS tag, COUNT(DISTINCT rt.entry_id) AS c FROM resource_tags rt WHERE rt.org_id = ?",
        ) &&
        /SEARCH rt USING (?:COVERING )?INDEX idx_resource_tags_org_tag \(org_id=\?\)/.test(
          planDetail,
        )
      ) {
        return true;
      }
      return false;
    };

    // 1c. Hook DatabaseSync.prototype.prepare and run EXPLAIN QUERY PLAN on every SELECT
    const origPrepare = DatabaseSync.prototype.prepare;
    let inHook = false;
    let currentOp = "";
    const violations: string[] = [];
    const capturedByOp = new Map<
      string,
      Array<{ sql: string; plan: string[] }>
    >();

    const inspectQuery = (sql: string, params: unknown[]) => {
      const trimmed = sql.trimStart();
      if (!/^(SELECT|WITH)\b/i.test(trimmed)) return;
      if (/^EXPLAIN\b/i.test(trimmed)) return;
      const planRows = origPrepare
        .call(rawDb, `EXPLAIN QUERY PLAN ${sql}`)
        .all(...(params as SQLInputValue[])) as Array<{ detail: string }>;
      const plan = planRows.map((r) => String(r.detail));
      const normSql = trimmed.replace(/\s+/g, " ");
      const list = capturedByOp.get(currentOp) ?? [];
      list.push({ sql: normSql, plan });
      capturedByOp.set(currentOp, list);

      for (const detail of plan) {
        for (const idxName of orgIdLeadingIndexes) {
          const singleColOrgRe = new RegExp(
            `USING (?:COVERING )?INDEX ${idxName} \\(org_id=\\?\\)`,
          );
          if (
            singleColOrgRe.test(detail) &&
            !isAllowlistedSingleOrgScan(normSql, detail)
          ) {
            violations.push(
              `[${currentOp}] single-column org_id index scan: "${detail}"\n  SQL: ${normSql.slice(0, 220)}\n  PLAN: ${plan.join(" | ")}`,
            );
          }
        }
        if (/^SCAN (?:entry_objects|resource_tags|eo|rt)\b/.test(detail)) {
          violations.push(
            `[${currentOp}] full scan on link/tag table: "${detail}"\n  SQL: ${normSql.slice(0, 220)}\n  PLAN: ${plan.join(" | ")}`,
          );
        }
      }
    };

    DatabaseSync.prototype.prepare = function (sql: string) {
      const stmt = origPrepare.call(this, sql);
      if (inHook || this !== rawDb) return stmt;
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      stmt.all = ((...args: unknown[]) => {
        inHook = true;
        try {
          inspectQuery(sql, args);
        } finally {
          inHook = false;
        }
        return origAll(...(args as SQLInputValue[]));
      }) as typeof stmt.all;
      stmt.get = ((...args: unknown[]) => {
        inHook = true;
        try {
          inspectQuery(sql, args);
        } finally {
          inHook = false;
        }
        return origGet(...(args as SQLInputValue[]));
      }) as typeof stmt.get;
      return stmt;
    };

    const surface = new LocalMindSurface({ engine, principal });
    const runOp = async (label: string, fn: () => unknown) => {
      currentOp = label;
      await fn();
    };

    try {
      // High-level surface workflows
      await runOp("show /r1", () => surface.show({ ref: "/r1" }));
      await runOp("show /", () => surface.show({ ref: "/" }));
      await runOp("ls /r1", () => surface.ls({ ref: "/r1", limit: 25 }));
      await runOp("ls /r1 --tag", () =>
        surface.ls({ ref: "/r1", tag: "topic:tag-1", limit: 25 }),
      );
      await runOp("ls /r1 --include-superseded", () =>
        surface.ls({ ref: "/r1", includeSuperseded: true, limit: 25 }),
      );
      await runOp("ls /r1 --unfiled", () =>
        surface.ls({ ref: "/r1", mode: "unfiled", limit: 25 }),
      );
      await runOp("ls <object>", () =>
        surface.ls({ ref: "service:svc-0", limit: 25 }),
      );
      await runOp("ls <object> --tag", () =>
        surface.ls({ ref: "service:svc-0", tag: "topic:tag-1", limit: 25 }),
      );
      await runOp("ls <object> --mentions", () =>
        surface.ls({ ref: "service:svc-0", mode: "mentions", limit: 25 }),
      );
      await runOp("show <object>", () =>
        surface.show({ ref: "service:svc-0" }),
      );
      await runOp("changes --about <object>", () =>
        surface.changes({ about: "service:svc-0", sinceSeq: 0, limit: 50 }),
      );
      await runOp("changes --about <tag>", () =>
        surface.changes({ about: "topic:tag-1", sinceSeq: 0, limit: 50 }),
      );
      await runOp("search", () =>
        surface.search({ query: "benchmark latency", limit: 20 }),
      );

      // Direct DB checks covering all 3 unfiled methods, all 6 entry_id lookups,
      // and every gate-decided method from the v0.8.1 audit
      const since90d = new Date(Date.now() - 90 * 86_400_000).toISOString();
      await runOp("db:lsUnfiledRecords", () =>
        engine.db.lsUnfiledRecords({
          orgId,
          targetRealmId: realmIds[1]!,
          visibleRealmIds: realmIds,
          limit: 25,
          offset: 0,
        }),
      );
      await runOp("db:countUnfiledRecordsBounded", () =>
        engine.db.countUnfiledRecordsBounded({
          orgId,
          targetRealmId: realmIds[1]!,
          visibleRealmIds: realmIds,
          cap: 1000,
        }),
      );
      await runOp("db:listRecentUnfiledRecordIds", () =>
        engine.db.listRecentUnfiledRecordIds({
          orgId,
          visibleRealmIds: realmIds,
          createdSinceIso: since90d,
          limit: 200,
        }),
      );
      await runOp("db:listObjectIdsForEntry", () =>
        engine.db.listObjectIdsForEntry(recordIds[0]!, orgId),
      );
      await runOp("db:listObjectIdsByEntryIds", () =>
        engine.db.listObjectIdsByEntryIds(orgId, recordIds.slice(0, 200)),
      );
      await runOp("db:listObjectRealmIdsForEntry", () =>
        engine.db.listObjectRealmIdsForEntry(recordIds[0]!, orgId),
      );
      await runOp("db:listObjectRealmIdsByEntryIds", () =>
        engine.db.listObjectRealmIdsByEntryIds(orgId, recordIds.slice(0, 200)),
      );
      await runOp("db:listResourceTagsForEntry", () =>
        engine.db.listResourceTagsForEntry(recordIds[0]!, orgId),
      );
      await runOp("db:listResourceTagsByEntryIds", () =>
        engine.db.listResourceTagsByEntryIds(orgId, recordIds.slice(0, 200)),
      );
      await runOp("db:countLinkedEntriesByObjectRealm", () =>
        engine.db.countLinkedEntriesByObjectRealm({ orgId, realmIds }),
      );
      await runOp("db:lsRealmEntriesUnified(superseded+tag)", () =>
        engine.db.lsRealmEntriesUnified({
          orgId,
          targetRealmId: realmIds[1]!,
          includePhysicalLedger: true,
          includePhysicalSeabed: true,
          includeObjectLinkedOpenMode: true,
          includeSuperseded: true,
          tag: "topic:tag-1",
          limit: 25,
          offset: 0,
        }),
      );
      await runOp("db:lsEntriesByIdsUnified(200)", () =>
        engine.db.lsEntriesByIdsUnified({
          orgId,
          entryIds: recordIds.slice(0, 200),
          ledgerRealmIds: realmIds,
          seabedRealmIds: realmIds,
          includeSuperseded: false,
          limit: 25,
          offset: 0,
        }),
      );
      await runOp("db:lsEntriesByIdsUnified(200+tag)", () =>
        engine.db.lsEntriesByIdsUnified({
          orgId,
          entryIds: recordIds.slice(0, 200),
          ledgerRealmIds: realmIds,
          seabedRealmIds: realmIds,
          includeSuperseded: false,
          tag: "topic:tag-1",
          limit: 25,
          offset: 0,
        }),
      );
      await runOp("db:countVisibleLinkedEntriesForObject", () =>
        engine.db.countVisibleLinkedEntriesForObject({
          orgId,
          objectId: objectIds[0]!,
          ledgerRealmIds: realmIds,
          seabedRealmIds: realmIds,
        }),
      );
      await runOp("db:listVisibleResourceTags", () =>
        engine.db.listVisibleResourceTags({
          orgId,
          ledgerRealmIds: realmIds,
          seabedRealmIds: realmIds,
        }),
      );
      await runOp("db:listChangeLogForPump(25objs+tag)", () =>
        engine.db.listChangeLogForPump({
          orgId,
          sinceSeq: 0,
          limit: 50,
          ledgerRealmIds: realmIds,
          seabedRealmIds: realmIds,
          driveRealmIds: realmIds,
          includeOrgEvents: true,
          aboutFilter: {
            objectIds: objectIds.slice(0, 25),
            resourceTag: "topic:tag-1",
          },
        }),
      );
      await runOp("db:listChangeLogForPump(scopedTag)", () =>
        engine.db.listChangeLogForPump({
          orgId,
          sinceSeq: 0,
          limit: 50,
          ledgerRealmIds: realmIds,
          seabedRealmIds: realmIds,
          driveRealmIds: realmIds,
          includeOrgEvents: true,
          aboutFilter: {
            objectIds: [],
            resourceTag: "topic:tag-1",
            scopedRealmId: realmIds[1]!,
          },
        }),
      );
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }

    // 1d. Dynamic class gate MUST report ZERO violations
    expect(violations, violations.join("\n\n")).toEqual([]);

    // 1e. Positive EQP assertions on the 3 unfiled methods + entry_id lookups + gate-fixed methods
    const lsUnfiledPlans = capturedByOp.get("db:lsUnfiledRecords") ?? [];
    expect(lsUnfiledPlans).toHaveLength(2); // COUNT + PAGE
    for (const q of lsUnfiledPlans) {
      expect(q.plan.some((d) => /MATERIALIZE vis_objs/.test(d))).toBe(true);
      expect(q.plan.some((d) => /SEARCH r USING .* \(realm_id=\?/.test(d))).toBe(
        true,
      );
      expect(
        q.plan.some((d) =>
          /SEARCH eo USING (?:COVERING )?INDEX sqlite_autoindex_entry_objects_1 \(entry_id=\?\)/.test(
            d,
          ),
        ),
      ).toBe(true);
      expect(
        q.plan.some((d) =>
          /SEARCH rt USING (?:COVERING )?INDEX sqlite_autoindex_resource_tags_1 \(entry_id=\?\)/.test(
            d,
          ),
        ),
      ).toBe(true);
    }
    // Page query must have NO temp B-tree for ORDER BY
    expect(
      lsUnfiledPlans[1]!.plan.some((d) => /USE TEMP B-TREE FOR ORDER BY/.test(d)),
    ).toBe(false);

    const countBoundedPlans =
      capturedByOp.get("db:countUnfiledRecordsBounded") ?? [];
    expect(countBoundedPlans).toHaveLength(1);
    expect(
      countBoundedPlans[0]!.plan.some((d) => /MATERIALIZE vis_objs/.test(d)),
    ).toBe(true);
    expect(
      countBoundedPlans[0]!.plan.some((d) =>
        /SEARCH r USING .* \(realm_id=\?/.test(d),
      ),
    ).toBe(true);
    expect(
      countBoundedPlans[0]!.plan.some((d) =>
        /SEARCH eo USING (?:COVERING )?INDEX sqlite_autoindex_entry_objects_1 \(entry_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);
    expect(
      countBoundedPlans[0]!.plan.some((d) =>
        /SEARCH rt USING (?:COVERING )?INDEX sqlite_autoindex_resource_tags_1 \(entry_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);

    const recentUnfiledPlans =
      capturedByOp.get("db:listRecentUnfiledRecordIds") ?? [];
    expect(recentUnfiledPlans).toHaveLength(1);
    expect(
      recentUnfiledPlans[0]!.plan.some((d) => /MATERIALIZE vis_objs/.test(d)),
    ).toBe(true);
    expect(
      recentUnfiledPlans[0]!.plan.some((d) =>
        /SEARCH eo USING (?:COVERING )?INDEX sqlite_autoindex_entry_objects_1 \(entry_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);
    expect(
      recentUnfiledPlans[0]!.plan.some((d) =>
        /SEARCH rt USING (?:COVERING )?INDEX sqlite_autoindex_resource_tags_1 \(entry_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);

    // Entry-ID lookup positive EQP assertions
    for (const op of [
      "db:listObjectIdsForEntry",
      "db:listObjectIdsByEntryIds",
      "db:listObjectRealmIdsForEntry",
      "db:listObjectRealmIdsByEntryIds",
    ]) {
      const plans = capturedByOp.get(op) ?? [];
      expect(plans.length, op).toBeGreaterThan(0);
      expect(
        plans[0]!.plan.some((d) =>
          /SEARCH (?:entry_objects|eo) USING (?:COVERING )?INDEX sqlite_autoindex_entry_objects_1 \(entry_id=\?\)/.test(
            d,
          ),
        ),
        `${op}: ${plans[0]!.plan.join(" | ")}`,
      ).toBe(true);
    }
    for (const op of [
      "db:listObjectRealmIdsForEntry",
      "db:listObjectRealmIdsByEntryIds",
    ]) {
      const plans = capturedByOp.get(op) ?? [];
      expect(
        plans[0]!.plan.some((d) =>
          /SEARCH o USING INDEX sqlite_autoindex_objects_1 \(id=\?\)/.test(d),
        ),
        `${op}: ${plans[0]!.plan.join(" | ")}`,
      ).toBe(true);
    }
    for (const op of [
      "db:listResourceTagsForEntry",
      "db:listResourceTagsByEntryIds",
    ]) {
      const plans = capturedByOp.get(op) ?? [];
      expect(plans.length, op).toBeGreaterThan(0);
      expect(
        plans[0]!.plan.some((d) =>
          /SEARCH resource_tags USING (?:COVERING )?INDEX sqlite_autoindex_resource_tags_1 \(entry_id=\?\)/.test(
            d,
          ),
        ),
        `${op}: ${plans[0]!.plan.join(" | ")}`,
      ).toBe(true);
    }

    // Gate-fixed methods positive EQP assertions
    const byIdsPlans = capturedByOp.get("db:lsEntriesByIdsUnified(200)") ?? [];
    expect(byIdsPlans).toHaveLength(2);
    for (const q of byIdsPlans) {
      expect(
        q.plan.some((d) =>
          /SEARCH r USING INDEX sqlite_autoindex_records_1 \(id=\?\)/.test(d),
        ),
      ).toBe(true);
      expect(
        q.plan.some((d) =>
          /SEARCH s USING INDEX sqlite_autoindex_seabed_entries_1 \(id=\?\)/.test(
            d,
          ),
        ),
      ).toBe(true);
    }

    const visLinkedPlans =
      capturedByOp.get("db:countVisibleLinkedEntriesForObject") ?? [];
    expect(visLinkedPlans).toHaveLength(2);
    expect(
      visLinkedPlans[0]!.plan.some((d) =>
        /SEARCH eo USING (?:COVERING )?INDEX idx_entry_objects_org_object \(org_id=\? AND object_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);
    expect(
      visLinkedPlans[0]!.plan.some((d) =>
        /SEARCH r USING INDEX sqlite_autoindex_records_1 \(id=\?\)/.test(d),
      ),
    ).toBe(true);

    const linkedByRealmPlans =
      capturedByOp.get("db:countLinkedEntriesByObjectRealm") ?? [];
    expect(linkedByRealmPlans).toHaveLength(1);
    expect(
      linkedByRealmPlans[0]!.plan.some((d) =>
        /SEARCH o USING (?:COVERING )?INDEX idx_objects_(?:org_realm|realm_kind_name_unique) \(org_id=\? AND realm_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);
    expect(
      linkedByRealmPlans[0]!.plan.some((d) =>
        /SEARCH eo USING (?:COVERING )?INDEX idx_entry_objects_org_object \(org_id=\? AND object_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);

    const pump25Plans =
      capturedByOp.get("db:listChangeLogForPump(25objs+tag)") ?? [];
    const pumpMainPlan = pump25Plans.find((q) =>
      q.sql.includes("FROM change_log cl"),
    );
    expect(pumpMainPlan).toBeDefined();
    expect(
      pumpMainPlan!.plan.some((d) =>
        /SEARCH eo USING (?:COVERING )?INDEX sqlite_autoindex_entry_objects_1 \(entry_id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);

    const visTagsPlans = capturedByOp.get("db:listVisibleResourceTags") ?? [];
    expect(visTagsPlans).toHaveLength(1);
    expect(
      visTagsPlans[0]!.plan.some((d) =>
        /SEARCH r USING INDEX sqlite_autoindex_records_1 \(id=\?\)/.test(d),
      ),
    ).toBe(true);
    expect(
      visTagsPlans[0]!.plan.some((d) =>
        /SEARCH s USING INDEX sqlite_autoindex_seabed_entries_1 \(id=\?\)/.test(
          d,
        ),
      ),
    ).toBe(true);

    // 1f. Scale latency bounds (without hook overhead) on the cold 2k/20k DB
    const since90d = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const timed = async (label: string, fn: () => unknown): Promise<number> => {
      const t0 = performance.now();
      await fn();
      const ms = performance.now() - t0;
      expect(ms, `${label} took ${ms.toFixed(1)}ms (budget < 500ms)`).toBeLessThan(
        500,
      );
      return ms;
    };

    await timed("lsUnfiledRecords", () =>
      engine.db.lsUnfiledRecords({
        orgId,
        targetRealmId: realmIds[1]!,
        visibleRealmIds: realmIds,
        limit: 25,
        offset: 0,
      }),
    );
    await timed("countUnfiledRecordsBounded", () =>
      engine.db.countUnfiledRecordsBounded({
        orgId,
        targetRealmId: realmIds[1]!,
        visibleRealmIds: realmIds,
        cap: 1000,
      }),
    );
    await timed("listRecentUnfiledRecordIds", () =>
      engine.db.listRecentUnfiledRecordIds({
        orgId,
        visibleRealmIds: realmIds,
        createdSinceIso: since90d,
        limit: 200,
      }),
    );
    await timed("show /r1", () => surface.show({ ref: "/r1" }));
    await timed("show service:svc-0", () =>
      surface.show({ ref: "service:svc-0" }),
    );

    // 1g. Zero sqlite_stat% tables and Schema v15 invariants after full lifecycle
    const statAfter = rawDb
      .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`)
      .all();
    expect(statAfter).toHaveLength(0);

    const maxSchemaRow = rawDb
      .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
      .get() as { v: number };
    expect(Number(maxSchemaRow.v)).toBe(17);

    const coreTables = rawDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      )
      .all();
    const nonSqliteIndexes = rawDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'`,
      )
      .all();
    expect(coreTables).toHaveLength(31);
    expect(nonSqliteIndexes).toHaveLength(37);
  });

  it("2. Semantic parity vs legacy v0.8.0 SQL across 200-record edge-case corpus (mixed-case tags, hidden-realm-only links, exclusions, empty vis_objs)", async () => {
    const homeDir = makeTempDir("meru-v081-semantic-parity-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ParityOrg",
      policy: "tree",
    });
    const realmVis = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      parentId: rootRealm.id,
      slug: "vis",
      name: "Visible Branch",
    });
    const realmHidden = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      parentId: rootRealm.id,
      slug: "hidden",
      name: "Hidden Sibling",
    });
    const realmEmptyObjs = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      parentId: rootRealm.id,
      slug: "empty-objs",
      name: "Empty Objects Realm",
    });

    const visObjApi = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmVis.id,
      targetRealmRef: realmVis.path,
      kind: "service",
      name: "API",
    });
    const visObjRoot = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: rootRealm.path,
      kind: "project",
      name: "AlphaCore",
    });
    const hiddenObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmHidden.id,
      targetRealmRef: realmHidden.path,
      kind: "service",
      name: "HiddenCore",
    });

    const rawDb = (engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    const nowMs = Date.now();

    rawDb.exec("BEGIN");
    try {
      const insRec = rawDb.prepare(
        `INSERT INTO records (
           id, realm_id, kind, title, payload_json, refs_json, status,
           author_id, author_kind, created_at, org_id, occurred_at,
           sensitivity, confirmed_by_human, redacted_at, thing_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insEo = rawDb.prepare(
        `INSERT OR IGNORE INTO entry_objects (entry_id, org_id, object_id) VALUES (?, ?, ?)`,
      );
      const insRt = rawDb.prepare(
        `INSERT OR IGNORE INTO resource_tags (entry_id, org_id, tag) VALUES (?, ?, ?)`,
      );

      for (let i = 0; i < 200; i += 1) {
        const rid = `rec_par_${String(i).padStart(4, "0")}`;
        const bucket = i % 10;
        const realmId =
          i < 120
            ? realmVis.id
            : i < 160
              ? rootRealm.id
              : realmEmptyObjs.id;
        const createdAt = new Date(
          nowMs - (i % 120) * 86_400_000,
        ).toISOString();
        const occurredAt =
          i % 7 === 0
            ? null
            : new Date(nowMs - (i % 100) * 86_400_000).toISOString();

        // Cover every exclusion and filing edge case deterministically
        let kind = "finding";
        let status = "active";
        let sensitivity = "internal";
        let redactedAt: string | null = null;
        let thingId: string | null = null;

        if (bucket === 0) {
          // Purely unfiled active finding
        } else if (bucket === 1) {
          // Filed via entry_objects to visible object
        } else if (bucket === 2) {
          // Linked ONLY to hidden-realm object (MUST stay unfiled for viewer who cannot see realmHidden!)
        } else if (bucket === 3) {
          // Filed via mixed-case resource_tag matching Service:API or project:alphacore
        } else if (bucket === 4) {
          // Tagged ONLY with hidden-realm object key or orphan tag (MUST stay unfiled for viewer!)
        } else if (bucket === 5) {
          kind = "rule"; // excluded
        } else if (bucket === 6) {
          kind = "thing"; // excluded
        } else if (bucket === 7) {
          thingId = "thing_parent_1"; // excluded
        } else if (bucket === 8) {
          if (i % 2 === 0) sensitivity = "secret"; // excluded
          else redactedAt = createdAt; // excluded
        } else {
          if (i % 2 === 0) status = "superseded"; // excluded
          else kind = "decision"; // active decision, unfiled
        }

        insRec.run(
          rid,
          realmId,
          kind,
          `Parity rec ${i}`,
          "{}",
          "[]",
          status,
          "alice",
          "human",
          createdAt,
          org.id,
          occurredAt,
          sensitivity,
          1,
          redactedAt,
          thingId,
        );

        if (bucket === 1) {
          insEo.run(rid, org.id, i % 2 === 0 ? visObjApi.id : visObjRoot.id);
        } else if (bucket === 2) {
          insEo.run(rid, org.id, hiddenObj.id);
        } else if (bucket === 3) {
          // Mixed-case variants of `service:API` and `project:AlphaCore`
          const mixedTag =
            i % 4 === 3
              ? "Service:api"
              : i % 4 === 1
                ? "SERVICE:API"
                : "PROJECT:alphacore";
          insRt.run(rid, org.id, mixedTag);
        } else if (bucket === 4) {
          insRt.run(
            rid,
            org.id,
            i % 2 === 0 ? "Service:HiddenCore" : "orphan:not-an-object",
          );
        }
      }
      rawDb.exec("COMMIT");
    } catch (err) {
      rawDb.exec("ROLLBACK");
      throw err;
    }

    const viewerSets: Array<{
      name: string;
      targetRealmId: string;
      visibleRealmIds: string[];
    }> = [
      {
        name: "vis+root (cannot see hidden)",
        targetRealmId: realmVis.id,
        visibleRealmIds: [rootRealm.id, realmVis.id],
      },
      {
        name: "all realms (can see hidden)",
        targetRealmId: realmVis.id,
        visibleRealmIds: [
          rootRealm.id,
          realmVis.id,
          realmHidden.id,
          realmEmptyObjs.id,
        ],
      },
      {
        name: "empty vis_objs (0 objects in visible realms)",
        targetRealmId: realmEmptyObjs.id,
        visibleRealmIds: [realmEmptyObjs.id],
      },
      {
        name: "empty visibleRealmIds (early return)",
        targetRealmId: realmVis.id,
        visibleRealmIds: [],
      },
    ];

    const since45d = new Date(nowMs - 45 * 86_400_000).toISOString();
    const until10d = new Date(nowMs - 10 * 86_400_000).toISOString();

    for (const vs of viewerSets) {
      // 1. lsUnfiledRecords (unfiltered, paginated, filtered by kinds/since/until)
      for (const extra of [
        { limit: 100, offset: 0 },
        { limit: 7, offset: 5 },
        { kinds: ["decision" as RecordKind], limit: 50, offset: 0 },
        { since: since45d, until: until10d, limit: 50, offset: 0 },
      ]) {
        const legacy = legacyV080LsUnfiledRecords(rawDb, {
          orgId: org.id,
          targetRealmId: vs.targetRealmId,
          visibleRealmIds: vs.visibleRealmIds,
          ...extra,
        });
        const actual = engine.db.lsUnfiledRecords({
          orgId: org.id,
          targetRealmId: vs.targetRealmId,
          visibleRealmIds: vs.visibleRealmIds,
          ...extra,
        });
        expect(actual.total, `${vs.name} ls total`).toBe(legacy.total);
        expect(
          actual.rows.map((r) => ({
            id: r.id,
            occurredAt: r.occurredAt,
            createdAt: r.createdAt,
          })),
          `${vs.name} ls rows`,
        ).toEqual(legacy.rows);
      }

      // 2. countUnfiledRecordsBounded across multiple caps (including exact boundary)
      for (const cap of [0, 1, 5, 15, 1000]) {
        const legacy = legacyV080CountUnfiledRecordsBounded(rawDb, {
          orgId: org.id,
          targetRealmId: vs.targetRealmId,
          visibleRealmIds: vs.visibleRealmIds,
          cap,
        });
        const actual = engine.db.countUnfiledRecordsBounded({
          orgId: org.id,
          targetRealmId: vs.targetRealmId,
          visibleRealmIds: vs.visibleRealmIds,
          cap,
        });
        expect(actual, `${vs.name} cap=${cap}`).toEqual(legacy);
      }

      // 3. listRecentUnfiledRecordIds (with and without kinds)
      for (const kinds of [undefined, ["finding" as RecordKind]]) {
        const legacy = legacyV080ListRecentUnfiledRecordIds(rawDb, {
          orgId: org.id,
          visibleRealmIds: vs.visibleRealmIds,
          createdSinceIso: since45d,
          kinds,
          limit: 200,
        });
        const actual = engine.db.listRecentUnfiledRecordIds({
          orgId: org.id,
          visibleRealmIds: vs.visibleRealmIds,
          createdSinceIso: since45d,
          kinds,
          limit: 200,
        });
        expect(actual, `${vs.name} recentUnfiled`).toEqual(legacy);
      }
    }

    // Sanity check: hidden-realm-only links MUST be unfiled for vis+root and filed when hidden is visible
    const visOnly = engine.db.lsUnfiledRecords({
      orgId: org.id,
      targetRealmId: realmVis.id,
      visibleRealmIds: [rootRealm.id, realmVis.id],
      limit: 200,
      offset: 0,
    });
    const allVis = engine.db.lsUnfiledRecords({
      orgId: org.id,
      targetRealmId: realmVis.id,
      visibleRealmIds: [rootRealm.id, realmVis.id, realmHidden.id],
      limit: 200,
      offset: 0,
    });
    expect(visOnly.total).toBeGreaterThan(allVis.total);
    expect(visOnly.rows.some((r) => r.id === "rec_par_0002")).toBe(true);
    expect(allVis.rows.some((r) => r.id === "rec_par_0002")).toBe(false);
    // Mixed-case Service:api tag MUST be treated as filed when realmVis is visible
    expect(visOnly.rows.some((r) => r.id === "rec_par_0003")).toBe(false);
    // Empty vis_objs realm MUST return all eligible records in that realm as unfiled
    const emptyObjsRes = engine.db.lsUnfiledRecords({
      orgId: org.id,
      targetRealmId: realmEmptyObjs.id,
      visibleRealmIds: [realmEmptyObjs.id],
      limit: 200,
      offset: 0,
    });
    expect(emptyObjsRes.total).toBeGreaterThan(0);
  });
});
