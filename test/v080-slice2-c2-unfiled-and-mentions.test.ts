import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthToken,
  createMindEngine,
  formatBriefMarkdown,
  formatLsMarkdown,
  formatShowMarkdown,
  isRecordUnfiledRelativeToVisibleObjects,
  LocalMindSurface,
  startMindServer,
  type Actor,
  type MindEngine,
  type RunningMindServer,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: RunningMindServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCliExpectFail(
  homeDir: string,
  args: string[],
  envExtra?: Record<string, string>,
): { status: number; stderr: string } {
  try {
    execFileSync(
      process.execPath,
      [cliBin, "--home", homeDir, ...args, "--json"],
      {
        encoding: "utf8",
        env: { ...process.env, ...envExtra },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    throw new Error(`Expected CLI failure for: ${args.join(" ")}`);
  } catch (err: unknown) {
    const e = err as { status?: number; stderr?: string | Buffer };
    return {
      status: e.status ?? 1,
      stderr: String(e.stderr ?? ""),
    };
  }
}

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentB2: Actor = { id: "agent-b2", kind: "agent" };

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.0 Slice 2 C2: relative-visibility unfiled predicate, ls --unfiled/--mentions & realm brief index", () => {
  it("T1 #5: Relative-to-visibility unfiled — linking/unlinking hidden sibling object produces byte-identical unfiledCount & ls --unfiled", async () => {
    const homeDir = makeTempDir("meru-v080-c2-t5-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "TreeUnfiledOrg",
      policy: "tree",
    });
    const b1 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b1",
      name: "Hidden Sibling B1",
      scope: "Hidden sibling realm",
    });
    const b2 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b2",
      name: "Viewer B2",
      scope: "Viewer realm",
    });

    const hiddenObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b1.id,
      targetRealmRef: "/b1",
      kind: "service",
      name: "secret-core",
    });
    const visObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "service",
      name: "public-edge",
    });

    // Entry in root `/` (visible to b2!), initially unfiled
    const rootRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Root latency observation",
      payload: { body: "Observed p99 spike in gateway." },
    });
    // Another entry tagged with hidden sibling's kind:name (NO visible object matches!)
    const taggedHiddenRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Tagged with hidden sibling key",
      payload: { body: "Mentions hidden tag only." },
      resourceTags: ["service:secret-core"],
    });

    const lsBefore = await engine.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "/",
      mode: "unfiled",
    });
    const briefBefore = engine.sea.brief({
      actor: agentB2,
      viewerRealmId: b2.id,
      target: "/",
    });
    expect(lsBefore.items.map((i) => i.id).sort()).toEqual(
      [rootRec.id, taggedHiddenRec.id].sort(),
    );
    expect(briefBefore.unfiledCount).toBe(2);
    expect(briefBefore.unfiledCountDisplay).toBe("2");

    // Link rootRec ONLY to hidden sibling object in /b1
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: rootRec.id,
      objectId: hiddenObj.id,
    });

    const lsAfterHiddenLink = await engine.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "/",
      mode: "unfiled",
    });
    const briefAfterHiddenLink = engine.sea.brief({
      actor: agentB2,
      viewerRealmId: b2.id,
      target: "/",
    });

    // Byte-identical for viewer b2! (zero 1-bit hidden-link oracle)
    expect(JSON.stringify(lsAfterHiddenLink)).toBe(JSON.stringify(lsBefore));
    expect(briefAfterHiddenLink.unfiledCount).toBe(briefBefore.unfiledCount);
    expect(briefAfterHiddenLink.unfiledCountDisplay).toBe(
      briefBefore.unfiledCountDisplay,
    );

    // Unlink hidden object -> STILL byte-identical
    engine.objects.unlinkEntryObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: rootRec.id,
      objectId: hiddenObj.id,
    });
    const lsAfterUnlink = await engine.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "/",
      mode: "unfiled",
    });
    expect(JSON.stringify(lsAfterUnlink)).toBe(JSON.stringify(lsBefore));

    // Now link rootRec to VISIBLE object visObj in /b2 -> drops out of b2's unfiled list & count!
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: rootRec.id,
      objectId: visObj.id,
    });
    const lsAfterVisLink = await engine.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "/",
      mode: "unfiled",
    });
    const briefAfterVisLink = engine.sea.brief({
      actor: agentB2,
      viewerRealmId: b2.id,
      target: "/",
    });
    expect(lsAfterVisLink.items.map((i) => i.id)).toEqual([taggedHiddenRec.id]);
    expect(briefAfterVisLink.unfiledCount).toBe(1);
  });

  it("T1 #6 & #7: Wall rule & thing NEVER appear in --unfiled/--mentions; matching visible tag = filed, orphan tag = unfiled", async () => {
    const homeDir = makeTempDir("meru-v080-c2-t67-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "RuleThingTagOrg",
      policy: "open",
    });
    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "billing-core",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      objectId: svc.id,
      add: ["Billing Engine"],
    });

    // Wall rule mentioning "Billing Engine" -> MUST NEVER appear in unfiled or mentions!
    const wallRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "rule",
      title: "Billing Engine deploy freeze",
      payload: { body: "Never deploy Billing Engine on Fridays." },
    });
    // Thing anchor mentioning "Billing Engine" -> MUST NEVER appear in unfiled or mentions!
    const thingRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "thing",
      title: "Billing Engine migration ticket",
      externalRef: "ticket:BILL-1",
      payload: { body: "Tracks Billing Engine migration." },
    });
    // Finding with tag matching visible object service:billing-core -> FILED!
    const filedByTag = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Billing Engine latency ok",
      payload: { body: "Tagged with visible object kind:name." },
      resourceTags: ["service:billing-core"],
    });
    // Finding with orphan tag (no visible object) mentioning Billing Engine -> UNFILED + MENTION!
    const orphanTagged = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Billing Engine retry storm",
      payload: { body: "Billing Engine retried 5x." },
      resourceTags: ["service:does-not-exist"],
    });

    const unfiledRes = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/",
      mode: "unfiled",
    });
    const unfiledIds = unfiledRes.items.map((i) => i.id);
    expect(unfiledIds).toEqual([orphanTagged.id]);
    expect(unfiledIds).not.toContain(wallRule.id);
    expect(unfiledIds).not.toContain(thingRec.id);
    expect(unfiledIds).not.toContain(filedByTag.id);

    const mentionsRes = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:billing-core",
      mode: "mentions",
    });
    expect(mentionsRes.items.map((i) => i.id)).toEqual([orphanTagged.id]);
    expect(mentionsRes.mode).toBe("mentions");

    // show <object> surfaces unfiledMentionsCount=1 and footer hint
    const showObj = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:billing-core",
    });
    expect(showObj.refType).toBe("object");
    if (showObj.refType === "object") {
      expect(showObj.card.unfiledMentionsCount).toBe(1);
    }
    expect(formatShowMarkdown(showObj)).toContain(
      "未归位提及 1 (ls service:billing-core --mentions)",
    );

    // show /realm surfaces unfiledCount=1 and footer hint
    const brief = engine.sea.brief({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      target: "/",
    });
    expect(brief.unfiledCount).toBe(1);
    expect(formatBriefMarkdown(brief)).toContain("meru-mind ls / --unfiled");
  });

  it("T1 #8: Every mutual-exclusion rule returns invalid_input across ALL 4 entrypoints (CLI, stdio MCP, HTTP REST, HTTP MCP) + MCP wire budget <= 6000", async () => {
    const homeDir = makeTempDir("meru-v080-c2-t8-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "MutexOrg",
      policy: "open",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "api",
    });
    const tok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: "bootstrap",
    });
    await engine.close();

    // 1. CLI mutex cases
    const cliBadCases: string[][] = [
      ["ls", "/", "--unfiled", "--mentions"],
      ["ls", "/", "--unfiled", "--history"],
      ["ls", "/", "--unfiled", "--about", "service:api"],
      ["ls", "/", "--unfiled", "--include-descendant-seabed"],
      ["ls", "/", "--unfiled", "--only", "objects"],
      ["ls", "/", "--unfiled", "--kind", "rule"],
      ["ls", "/", "--unfiled", "--kind", "thing"],
      ["ls", "/", "--unfiled", "--kind", "message"],
      ["ls", "service:api", "--unfiled"],
      ["ls", "/", "--mentions"],
      ["ls", "service:api", "--mentions", "--since", "2026-01-01"],
      ["ls", "service:api", "--mentions", "--until", "2026-12-31"],
      ["ls", "service:api", "--mentions", "--history"],
      ["ls", "service:api", "--mentions", "--only", "files"],
      ["ls", "service:api", "--mentions", "--kind", "rule"],
    ];
    for (const args of cliBadCases) {
      const fail = runCliExpectFail(homeDir, args);
      expect(fail.status).not.toBe(0);
      const errObj = JSON.parse(fail.stderr) as { error: string };
      expect(errObj.error).toBe("invalid_input");
    }

    // 2. Stdio MCP (in-memory transport) + wire budget check
    const stdioServer = await createMindMcpServer({
      homeDir,
      orgId: org.id,
      viewerRealmId: rootRealm.id,
      actor: humanAlice,
      enableVector: false,
    });
    const [stdioC, stdioS] = InMemoryTransport.createLinkedPair();
    await stdioServer.server.connect(stdioS);
    const stdioClient = new Client({ name: "c2-stdio", version: "0.8.0" });
    await stdioClient.connect(stdioC);

    const stdioTools = await stdioClient.listTools();
    expect(stdioTools.tools).toHaveLength(7);
    expect(JSON.stringify(stdioTools).length).toBeLessThanOrEqual(6000);
    for (const t of stdioTools.tools) {
      expect((t.description ?? "").length).toBeLessThanOrEqual(220);
    }

    const mcpBadCases: Array<Record<string, unknown>> = [
      { ref: "/", mode: "unfiled", history: true },
      { ref: "/", mode: "unfiled", about: "service:api" },
      { ref: "/", mode: "unfiled", include_descendant_seabed: true },
      { ref: "/", mode: "unfiled", only: "objects" },
      { ref: "/", mode: "unfiled", kind: "rule" },
      { ref: "/", mode: "unfiled", kind: "thing" },
      { ref: "/", mode: "unfiled", kind: "message" },
      { ref: "service:api", mode: "unfiled" },
      { ref: "/", mode: "mentions" },
      { ref: "service:api", mode: "mentions", since: "2026-01-01" },
      { ref: "service:api", mode: "mentions", until: "2026-12-31" },
      { ref: "service:api", mode: "mentions", history: true },
    ];
    for (const args of mcpBadCases) {
      const res = await stdioClient.callTool({ name: "mind_ls", arguments: args });
      expect(res.isError).toBe(true);
      const txt = (res.content as Array<{ text: string }>)[0]!.text;
      expect((JSON.parse(txt) as { error: string }).error).toBe("invalid_input");
    }
    await stdioClient.close();
    await stdioServer.server.close();
    await stdioServer.engine.close();

    // 3. HTTP REST + 4. HTTP MCP
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    const httpBadQueries = [
      "ref=/&mode=bogus",
      "ref=/&only=bogus",
      "ref=/&mode=unfiled&history=1",
      "ref=/&mode=unfiled&about=service:api",
      "ref=/&mode=unfiled&include_descendant_seabed=1",
      "ref=/&mode=unfiled&only=objects",
      "ref=/&mode=unfiled&kind=rule",
      "ref=/&mode=unfiled&kind=thing",
      "ref=/&mode=unfiled&kind=message",
      "ref=service:api&mode=unfiled",
      "ref=/&mode=mentions",
      "ref=service:api&mode=mentions&since=2026-01-01",
      "ref=service:api&mode=mentions&until=2026-12-31",
    ];
    for (const qs of httpBadQueries) {
      const resp = await fetch(`${srv.url}/v1/ls?${qs}`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(resp.status).toBe(400);
      const payload = (await resp.json()) as { error: string };
      expect(payload.error).toBe("invalid_input");
    }

    // 4. HTTP MCP (`createSurfaceMcpServer`) + wire budget check
    const surface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "bearer",
      },
    });
    const httpMcpServer = createSurfaceMcpServer(surface);
    const [httpC, httpS] = InMemoryTransport.createLinkedPair();
    await httpMcpServer.connect(httpS);
    const httpClient = new Client({ name: "c2-http-mcp", version: "0.8.0" });
    await httpClient.connect(httpC);

    const httpTools = await httpClient.listTools();
    expect(httpTools.tools).toHaveLength(7);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);
    for (const t of httpTools.tools) {
      expect((t.description ?? "").length).toBeLessThanOrEqual(220);
    }
    for (const args of mcpBadCases) {
      const res = await httpClient.callTool({ name: "mind_ls", arguments: args });
      expect(res.isError).toBe(true);
      const txt = (res.content as Array<{ text: string }>)[0]!.text;
      expect((JSON.parse(txt) as { error: string }).error).toBe("invalid_input");
    }
    await httpClient.close();
    await httpMcpServer.close();
  });

  it("T1 #9: Undated (occurred_at=NULL) record created within 90d appears in mentions and is NOT crowded out by 600 older high-bm25 docs", async () => {
    const homeDir = makeTempDir("meru-v080-c2-t9-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "Window90dOrg",
      policy: "open",
    });
    const gw = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "phoenix-gw",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      objectId: gw.id,
      add: ["Phoenix Gateway"],
    });

    // Write 1 undated (occurredAt: null) recent unfiled finding mentioning "Phoenix Gateway"
    const undatedRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Undated Phoenix Gateway note",
      occurredAt: null,
      payload: { body: "Phoenix Gateway timeout increased." },
    });
    expect(undatedRec.occurredAt).toBeNull();

    // Seed 600 OLD (>120d) high-bm25 records directly into SQLite + FTS so they would overwhelm a naive bm25 top-500 query
    await engine.close();
    openEngines.pop();

    const oldIso = new Date(
      Date.now() - 120 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    const insRec = rawDb.prepare(
      `INSERT INTO records (id, org_id, realm_id, thing_id, kind, ext_kind, status, supersedes_id, supersedes_ids_json, superseded_by_id, author_id, author_kind, author_family, confirmed_by_human, title, payload_json, refs_json, external_ref, source_ref, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, created_at)
       VALUES (?, ?, ?, NULL, 'finding', NULL, 'active', NULL, NULL, NULL, 'alice', 'human', NULL, 1, ?, ?, '[]', NULL, NULL, ?, NULL, 'internal', NULL, NULL, NULL, ?)`,
    );
    const insFtsDoc = rawDb.prepare(
      `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at) VALUES (?, ?, 'record', ?, 'active', 'finding', ?)`,
    );
    const insFts = rawDb.prepare(
      `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
    );
    rawDb.exec("BEGIN");
    for (let i = 0; i < 600; i += 1) {
      const id = `rec_old_highbm25_${String(i).padStart(4, "0")}`;
      const title = `Phoenix Gateway Phoenix Gateway old ${i}`;
      const body = "Phoenix Gateway Phoenix Gateway Phoenix Gateway";
      insRec.run(
        id,
        org.id,
        rootRealm.id,
        title,
        JSON.stringify({ body }),
        oldIso,
        oldIso,
      );
      const info = insFtsDoc.run(id, org.id, rootRealm.id, oldIso);
      insFts.run(Number(info.lastInsertRowid), title.toLowerCase(), body.toLowerCase());
    }
    rawDb.exec("COMMIT");
    rawDb.close();

    const eng2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng2);

    const mentions = await eng2.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:phoenix-gw",
      mode: "mentions",
    });
    expect(mentions.items.map((i) => i.id)).toEqual([undatedRec.id]);

    // Also test |U| > 500 path (add 520 recent noise unfiled records so |U| = 521 -> FTS5 narrowed path!)
    await eng2.close();
    openEngines.pop();
    const recentIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const rawDb2 = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    const insRec2 = rawDb2.prepare(
      `INSERT INTO records (id, org_id, realm_id, thing_id, kind, ext_kind, status, supersedes_id, supersedes_ids_json, superseded_by_id, author_id, author_kind, author_family, confirmed_by_human, title, payload_json, refs_json, external_ref, source_ref, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, created_at)
       VALUES (?, ?, ?, NULL, 'finding', NULL, 'active', NULL, NULL, NULL, 'alice', 'human', NULL, 1, ?, ?, '[]', NULL, NULL, ?, NULL, 'internal', NULL, NULL, NULL, ?)`,
    );
    const insFtsDoc2 = rawDb2.prepare(
      `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at) VALUES (?, ?, 'record', ?, 'active', 'finding', ?)`,
    );
    const insFts2 = rawDb2.prepare(
      `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
    );
    rawDb2.exec("BEGIN");
    for (let i = 0; i < 520; i += 1) {
      const id = `rec_recent_noise_${String(i).padStart(4, "0")}`;
      const title = `Unrelated noise ${i}`;
      const body = "General telemetry log line";
      insRec2.run(
        id,
        org.id,
        rootRealm.id,
        title,
        JSON.stringify({ body }),
        recentIso,
        recentIso,
      );
      const info = insFtsDoc2.run(id, org.id, rootRealm.id, recentIso);
      insFts2.run(Number(info.lastInsertRowid), title.toLowerCase(), body.toLowerCase());
    }
    rawDb2.exec("COMMIT");
    rawDb2.close();

    const eng3 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng3);
    const mentionsLargeU = await eng3.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:phoenix-gw",
      mode: "mentions",
    });
    expect(mentionsLargeU.items.map((i) => i.id)).toEqual([undatedRec.id]);
  });

  it("T1 #10: Per-alias >200 breaker runs strictly inside visible U; flooding 1,000 hits in hidden realm changes NOTHING", async () => {
    const homeDir = makeTempDir("meru-v080-c2-t10-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "BreakerOrg",
      policy: "tree",
    });
    const b1 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b1",
      name: "Hidden B1",
      scope: "Hidden sibling",
    });
    const b2 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b2",
      name: "Viewer B2",
      scope: "Viewer branch",
    });

    const obj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "service",
      name: "edge-proxy",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b2.id,
      objectId: obj.id,
      add: ["deploy-unit", "edge-unique"],
    });

    await engine.close();
    openEngines.pop();

    const nowIso = new Date().toISOString();
    const seedBatch = (
      realmId: string,
      prefix: string,
      count: number,
      phrase: string,
    ) => {
      const raw = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
      const insRec = raw.prepare(
        `INSERT INTO records (id, org_id, realm_id, thing_id, kind, ext_kind, status, supersedes_id, supersedes_ids_json, superseded_by_id, author_id, author_kind, author_family, confirmed_by_human, title, payload_json, refs_json, external_ref, source_ref, occurred_at, origin_session_id, sensitivity, redacted_at, redacted_by, redacted_reason, created_at)
         VALUES (?, ?, ?, NULL, 'finding', NULL, 'active', NULL, NULL, NULL, 'alice', 'human', NULL, 1, ?, ?, '[]', NULL, NULL, ?, NULL, 'internal', NULL, NULL, NULL, ?)`,
      );
      const insFtsDoc = raw.prepare(
        `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at) VALUES (?, ?, 'record', ?, 'active', 'finding', ?)`,
      );
      const insFts = raw.prepare(
        `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
      );
      raw.exec("BEGIN");
      for (let i = 0; i < count; i += 1) {
        const id = `rec_${prefix}_${String(i).padStart(4, "0")}`;
        const title = `Note ${phrase} ${i}`;
        const body = `Discussing ${phrase} rollout`;
        insRec.run(
          id,
          org.id,
          realmId,
          title,
          JSON.stringify({ body }),
          nowIso,
          nowIso,
        );
        const info = insFtsDoc.run(id, org.id, realmId, nowIso);
        insFts.run(
          Number(info.lastInsertRowid),
          title.toLowerCase().replace(/-/g, " "),
          body.toLowerCase().replace(/-/g, " "),
        );
      }
      raw.exec("COMMIT");
      raw.close();
    };

    // 50 visible hits on "deploy-unit" + 2 visible hits on "edge-unique"
    seedBatch(b2.id, "vis_du", 50, "deploy-unit");
    seedBatch(b2.id, "vis_eu", 2, "edge-unique");

    const engBefore = await createMindEngine({ homeDir, enableVector: false });
    const beforeFlood = await engBefore.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "service:edge-proxy",
      mode: "mentions",
      limit: 100,
    });
    expect(beforeFlood.totalMatched).toBe(52);
    expect(beforeFlood.skippedGenericAliases).toBeUndefined();
    await engBefore.close();

    // Flood 1,000 hits on "deploy-unit" into HIDDEN sibling realm /b1
    seedBatch(b1.id, "hid_du", 1000, "deploy-unit");

    const engAfterHidden = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    const afterHiddenFlood = await engAfterHidden.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "service:edge-proxy",
      mode: "mentions",
      limit: 100,
    });
    // Zero hidden-realm leakage: exact same count & no breaker tripped!
    expect(afterHiddenFlood.totalMatched).toBe(52);
    expect(afterHiddenFlood.skippedGenericAliases).toBeUndefined();
    expect(afterHiddenFlood.items.map((i) => i.id)).toEqual(
      beforeFlood.items.map((i) => i.id),
    );
    await engAfterHidden.close();

    // Now add 160 more visible hits in /b2 (total 210 > 200 inside visible U) -> breaker trips!
    seedBatch(b2.id, "vis_du2", 160, "deploy-unit");

    const engAfterVis = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engAfterVis);
    const afterVisFlood = await engAfterVis.sea.ls({
      actor: agentB2,
      viewerRealmId: b2.id,
      ref: "service:edge-proxy",
      mode: "mentions",
      limit: 100,
    });
    expect(afterVisFlood.skippedGenericAliases).toEqual(["deploy-unit"]);
    expect(afterVisFlood.totalMatched).toBe(2);
    expect(formatLsMarkdown(afterVisFlood)).toContain("Skipped generic aliases");
  });

  it("T1 #11: When U is empty, show <object> & ls --mentions execute 0 FTS queries; 2 MB body respects 4,000-char scan bound cleanly", async () => {
    const homeDir = makeTempDir("meru-v080-c2-t11-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "PerfOrg",
      policy: "open",
    });
    const obj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "zero-fts-svc",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      objectId: obj.id,
      add: ["ZeroFTS Engine"],
    });
    // Add a filed record (so corpus isn't empty, ONLY U is empty!)
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "ZeroFTS Engine linked decision",
      payload: { body: "Linked directly to object." },
      objectIds: [obj.id],
    });

    // Reset FTS query counter and verify 0 FTS queries!
    engine.db.resetFtsQueryCount();
    const showEmptyU = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:zero-fts-svc",
    });
    expect(engine.db.getFtsQueryCount()).toBe(0);
    expect(showEmptyU.refType).toBe("object");
    if (showEmptyU.refType === "object") {
      expect(showEmptyU.card.unfiledMentionsCount).toBeUndefined();
    }

    const lsEmptyU = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:zero-fts-svc",
      mode: "mentions",
    });
    expect(engine.db.getFtsQueryCount()).toBe(0);
    expect(lsEmptyU.items).toHaveLength(0);

    // 2 MB body records: one with alias inside first 4,000 chars, one ONLY past char 4,000
    const pad2mb = "a ".repeat(1_000_000); // 2,000,000 chars
    const headHitRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Large report head hit",
      payload: { body: `ZeroFTS Engine alert.\n${pad2mb}` },
    });
    const tailOnlyRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Large report tail only",
      payload: { body: `${pad2mb}\nZeroFTS Engine buried at 2MB.` },
    });

    const t0 = Date.now();
    const showLarge = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:zero-fts-svc",
    });
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(2000);
    expect(showLarge.refType).toBe("object");
    if (showLarge.refType === "object") {
      expect(showLarge.card.unfiledMentionsCount).toBe(1);
    }

    const mentionsLarge = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "service:zero-fts-svc",
      mode: "mentions",
    });
    expect(mentionsLarge.items.map((i) => i.id)).toEqual([headHitRec.id]);
    expect(mentionsLarge.items.map((i) => i.id)).not.toContain(tailOnlyRec.id);
  });

  it("Audit R1 M5a/M6a: Direct unit tests for exported isRecordUnfiledRelativeToVisibleObjects()", () => {
    const baseRecord = {
      status: "active" as const,
      redactedAt: null as string | null,
      sensitivity: "internal" as const,
      kind: "finding" as const,
      thingId: null as string | null,
    };
    const visibleObjectIdSet = new Set(["obj_visible"]);
    const visibleObjectKeySet = new Set(["service:visible-api"]);

    // Baseline active everyday finding with no visible links/tags -> unfiled (true)
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: baseRecord,
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(true);

    // kind: "rule" and kind: "thing" -> strictly false
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, kind: "rule" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, kind: "thing" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, thingId: "rec_thing_1" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);

    // sensitivity: "secret", status: "superseded", status: "retracted", redactedAt != null -> strictly false
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, sensitivity: "secret" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, status: "superseded" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, status: "retracted" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: { ...baseRecord, redactedAt: "2026-11-29T00:00:00Z" },
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);

    // Relative-to-visibility object link: hidden object -> STILL unfiled (true); visible object -> filed (false)
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: baseRecord,
        linkedObjectIds: ["obj_hidden"],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(true);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: baseRecord,
        linkedObjectIds: ["obj_visible"],
        resourceTags: [],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);

    // Relative-to-visibility resource tags: unknown/hidden tag -> true; matching visible object key -> false
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: baseRecord,
        linkedObjectIds: [],
        resourceTags: ["service:hidden-api"],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(true);
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: baseRecord,
        linkedObjectIds: [],
        resourceTags: ["Service:Visible-API"],
        visibleObjectIdSet,
        visibleObjectKeySet,
      }),
    ).toBe(false);
  });
});
