import { afterEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createAuthToken,
  createMindEngine,
  MERU_MIND_VERSION,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  startMindServer,
  VALID_PULSE_ACTION_OPS,
  MindError,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import {
  buildDiacriticFoldMap,
  HYPHEN_IDENTIFIER_BOUNDARY_CLASS,
  IDENTIFIER_STRICT_BOUNDARY_CLASS,
  parseSearchQuery,
} from "../src/query/fts-query.js";
import { formatChangesMarkdown, formatSearchMarkdown, formatShowMarkdown } from "../src/format/markdown.js";
import { toSurfaceError } from "../src/format/errors.js";
import { computePayloadHash } from "../src/engine/content-hash.js";
import { createMindMcpServer } from "../src/mcp.js";
import { SqliteDb } from "../src/adapters/sqlite-db.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await s.close();
  }
  while (openEngines.length > 0) {
    const e = openEngines.pop()!;
    e.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("v0.9.7 — Phase 0 Honesty & Deterministic Fixes", () => {
  it("1. whoami reports MERU_MIND_VERSION (0.9.8) and brief.drilldownHint uses active verbs only", async () => {
    const homeDir = makeTempDir("meru-v097-whoami-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "WhoamiOrg", policy: "tree" });
    const team = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
    });

    const who = engine.sea.whoami({ actor: human, viewerRealmId: team.id });
    expect(who.version).toBe(MERU_MIND_VERSION);
    expect(who.version).toBe("0.9.8");
    expect(who.version).not.toBe("0.2.0");

    const brief = engine.sea.brief({ actor: human, viewerRealmId: team.id });
    expect(brief.drilldownHint).toContain("show");
    expect(brief.drilldownHint).toContain("search");
    expect(brief.drilldownHint).toContain("changes");
    expect(brief.drilldownHint).not.toMatch(/\b(recall|cat|replay)\b/);
  });

  it("2. FTS fullwidth colon/slash normalization & per-concept hyphen isolation (P0-1 replay)", async () => {
    expect(IDENTIFIER_STRICT_BOUNDARY_CLASS).toBe("A-Za-z0-9:/-");
    expect(HYPHEN_IDENTIFIER_BOUNDARY_CLASS).toBe("A-Za-z0-9-");

    // Offset map preserves 1:1 alignment & fullwidth delimiter provenance for matching + highlighting
    const folded = buildDiacriticFoldMap("告警：service:order-db 延迟");
    expect(folded.folded).toBe("告警\uFF1Aservice:order-db 延迟");
    const svcConcept = parseSearchQuery("service:order-db").concepts[0]!;
    const svcMatch = svcConcept.matchRegex!.exec(folded.folded);
    expect(svcMatch).not.toBeNull();
    expect(svcMatch!.index).toBe(3);
    expect(
      "告警：service:order-db 延迟".slice(
        folded.startMap[svcMatch!.index]!,
        folded.endMap[svcMatch!.index + svcMatch![0].length - 1]!,
      ),
    ).toBe("service:order-db");

    const homeDir = makeTempDir("meru-v097-fts-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "FtsOrg", policy: "open" });
    const infra = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "infra",
      name: "Infra",
    });

    const rColonHyphen = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "DBA 临时告警：order-db PG16 备库同步延迟突发抖动",
      payload: { body: "批量写入复制延迟飙升至 4.8s" },
    });
    const rColonService = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "告警：service:order-db 连接池打满",
      payload: { body: "请检查地址：redis:6379 和路径／foo／agent-worker" },
    });
    const rBridge = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "Deploy agent-worker-bridge with 4 replicas",
      payload: { body: "Bridge service only" },
    });

    const hitOrderDb = await engine.sea.search({ actor: human, viewerRealmId: infra.id, query: "order-db" });
    expect(hitOrderDb.items.map((i) => i.id)).toContain(rColonHyphen.id);
    expect(hitOrderDb.items.map((i) => i.id)).toContain(rColonService.id);

    const hitSvcOrderDb = await engine.sea.search({ actor: human, viewerRealmId: infra.id, query: "service:order-db" });
    expect(hitSvcOrderDb.items.map((i) => i.id)).toContain(rColonService.id);

    const hitRedis = await engine.sea.search({ actor: human, viewerRealmId: infra.id, query: "redis:6379" });
    expect(hitRedis.items.map((i) => i.id)).toContain(rColonService.id);

    // Pure hyphen isolation still strictly rejects agent-worker-bridge while matching ／agent-worker
    const hitWorker = await engine.sea.search({ actor: human, viewerRealmId: infra.id, query: "agent-worker" });
    expect(hitWorker.items.map((i) => i.id)).toContain(rColonService.id);
    expect(hitWorker.items.map((i) => i.id)).not.toContain(rBridge.id);

    // Per-concept check: mixed query uses strict boundary for colon concept and hyphen boundary for pure hyphen concept
    const mixed = parseSearchQuery("service:api order-db");
    expect(mixed.concepts.length).toBe(2);
    expect(mixed.concepts[0]!.matchText("xservice:api")).toBe(false);
    expect(mixed.concepts[1]!.matchText("service:order-db")).toBe(true);
  });

  it("3. Explicit occurredAt: null vs omitted occurredAt idempotency (appendRecord & captureSeabed) with legacy backwards compat", async () => {
    const homeDir = makeTempDir("meru-v097-idemp-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "IdempOrg", policy: "open" });

    // Record: omitted vs explicit null collides -> IDEMPOTENCY_MISMATCH
    const rec1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "No date explicit null",
      payload: { body: "Explicit unknown date" },
      occurredAt: null,
      idempotencyKey: "k-rec-null-1",
    });
    expect(rec1.occurredAt).toBeNull();

    // Same explicit null replays cleanly
    const rec1Replay = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "No date explicit null",
      payload: { body: "Explicit unknown date" },
      occurredAt: null,
      idempotencyKey: "k-rec-null-1",
    });
    expect(rec1Replay.id).toBe(rec1.id);

    // Omitted occurredAt with same explicit key MUST reject
    await expect(
      engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "No date explicit null",
        payload: { body: "Explicit unknown date" },
        idempotencyKey: "k-rec-null-1",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });

    // Simulate legacy pre-v0.9.7 idempotency_keys row stored with legacy base hash (without occurredAtExplicitNull)
    const legacyBaseRecHash = computePayloadHash({
      targetTable: "records",
      targetRealmId: rootRealm.id,
      thingId: null,
      kind: "finding",
      extKind: null,
      title: "No date explicit null",
      payload: { body: "Explicit unknown date" },
      refs: [],
      supersedesId: null,
      occurredAt: null,
      originSessionId: null,
      sensitivity: "internal",
    });
    engine.db.rawDb
      .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
      .run(legacyBaseRecHash, org.id, "k-rec-null-1");

    // Backwards compat: explicit null retry still replays legacy null row
    const recLegacyReplay = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "No date explicit null",
      payload: { body: "Explicit unknown date" },
      occurredAt: null,
      idempotencyKey: "k-rec-null-1",
    });
    expect(recLegacyReplay.id).toBe(rec1.id);

    // Guard: omitted retry MUST NOT collide onto legacy null row
    await expect(
      engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "No date explicit null",
        payload: { body: "Explicit unknown date" },
        idempotencyKey: "k-rec-null-1",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });

    // Seabed symmetric check
    const sea1 = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "evidence",
      text: "Seabed explicit null",
      occurredAt: null,
      idempotencyKey: "k-sea-null-1",
    });
    expect(sea1.occurredAt).toBeNull();
    const seaReplay = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "evidence",
      text: "Seabed explicit null",
      occurredAt: null,
      idempotencyKey: "k-sea-null-1",
    });
    expect(seaReplay.id).toBe(sea1.id);
    await expect(
      engine.ledger.captureSeabed({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "evidence",
        text: "Seabed explicit null",
        idempotencyKey: "k-sea-null-1",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
  });

  it("4. show <realm> brief dive passthrough, scopeCeiling enforcement & Object card count parity + raw breakdown", async () => {
    const homeDir = makeTempDir("meru-v097-brief-obj-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "BriefObjOrg", policy: "tree" });
    const acme = engine.ledger.createRealm({ actor: human, orgId: org.id, parentId: rootRealm.id, slug: "acme", name: "Acme" });
    const infra = engine.ledger.createRealm({ actor: human, orgId: org.id, parentId: acme.id, slug: "infra", name: "Infra" });
    const sibling = engine.ledger.createRealm({ actor: human, orgId: org.id, parentId: rootRealm.id, slug: "sibling", name: "Sibling" });
    engine.ledger.mountRealm({ actor: human, viewerRealmId: sibling.id, targetRealmId: infra.id, scope: "ledger" });

    const obj = engine.objects.createObject({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmRef: "/acme/infra",
      kind: "service",
      name: "order-db",
    });
    const sea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "evidence",
      text: "Alice quote: two stress tests and 20% cost reduction required",
      objectIds: [obj.id],
    });
    const dec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "decision",
      title: "Migrate order-db",
      payload: { body: "Conditional approval" },
      refs: [sea.id],
      objectIds: [obj.id],
    });
    const f1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "Cost v1",
      payload: { body: "-23%" },
      objectIds: [obj.id],
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "Cost v2",
      payload: { body: "-8%" },
      supersedesId: f1.id,
      objectIds: [obj.id],
    });

    // Parent-bound reader: default hides child seabed refs; explicit dive exposes them
    const briefDefault = await engine.sea.show({ actor: human, viewerRealmId: acme.id, ref: "/acme/infra" });
    expect(briefDefault.refType).toBe("realm");
    if (briefDefault.refType === "realm") {
      const d = briefDefault.brief.upperLedger.activeDecisions.items.find((x) => x.id === dec.id);
      expect(d?.refs).toEqual([]);
      expect(briefDefault.brief.buckets.raw).toBe(0);
    }

    const briefDive = await engine.sea.show({
      actor: human,
      viewerRealmId: acme.id,
      ref: "/acme/infra",
      includeDescendantSeabed: true,
    });
    expect(briefDive.refType).toBe("realm");
    if (briefDive.refType === "realm") {
      const d = briefDive.brief.upperLedger.activeDecisions.items.find((x) => x.id === dec.id);
      expect(d?.refs).toEqual([sea.id]);
      expect(briefDive.brief.buckets.raw).toBe(1);
    }

    // Ledger-only @mount viewer (addressing mounted realm by ID since ancestor /acme is hidden) NEVER sees seabed even with includeDescendantSeabed=true
    const mountDive = await engine.sea.show({
      actor: human,
      viewerRealmId: sibling.id,
      ref: infra.id,
      includeDescendantSeabed: true,
    });
    expect(mountDive.refType).toBe("realm");
    if (mountDive.refType === "realm") {
      const d = mountDive.brief.upperLedger.activeDecisions.items.find((x) => x.id === dec.id);
      expect(d?.refs).toEqual([]);
      expect(mountDive.brief.buckets.raw).toBe(0);
    }

    // Object card count parity: default (active only, no dive) -> total === viaObject === 2 (dec + f2, excluding superseded f1)
    const cardDefault = await engine.sea.show({ actor: human, viewerRealmId: acme.id, ref: "service:order-db" });
    expect(cardDefault.refType).toBe("object");
    if (cardDefault.refType === "object") {
      expect(cardDefault.card.counts.total).toBe(2);
      expect(cardDefault.card.counts.viaObject).toBe(2);
      expect(cardDefault.card.counts.raw).toBeUndefined();
    }

    // With history=true: total === viaObject === 3 (dec + f1 + f2)
    const cardHist = await engine.sea.show({ actor: human, viewerRealmId: acme.id, ref: "service:order-db", history: true });
    expect(cardHist.refType).toBe("object");
    if (cardHist.refType === "object") {
      expect(cardHist.card.counts.total).toBe(3);
      expect(cardHist.card.counts.viaObject).toBe(3);
    }

    // With dive=true: total === viaObject === 3 (records=2, raw=1), rendered in Markdown footer
    const cardDive = await engine.sea.show({
      actor: human,
      viewerRealmId: acme.id,
      ref: "service:order-db",
      includeDescendantSeabed: true,
    });
    expect(cardDive.refType).toBe("object");
    if (cardDive.refType === "object") {
      expect(cardDive.card.counts.total).toBe(3);
      expect(cardDive.card.counts.viaObject).toBe(3);
      expect(cardDive.card.counts.records).toBe(2);
      expect(cardDive.card.counts.raw).toBe(1);
      const md = formatShowMarkdown(cardDive);
      expect(md).toContain("records=2, raw=1");
    }

    // ls --history still sees superseded f1 (entryIds not mutated!)
    const lsHist = await engine.sea.ls({ actor: human, viewerRealmId: acme.id, ref: "service:order-db", history: true });
    expect(lsHist.items.map((x) => x.id)).toContain(f1.id);
  });

  it("5. Request-flag-only empty search honesty (zero-probe), capped truncation footer, shell-safe next-page & changes resetRequired", async () => {
    const homeDir = makeTempDir("meru-v097-search-md-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "SearchHonestyOrg", policy: "tree" });
    const child = engine.ledger.createRealm({ actor: human, orgId: org.id, parentId: rootRealm.id, slug: "child", name: "Child" });

    // Zero-probe: empty message MUST be identical before and after adding a hidden child seabed entry
    const emptyBefore = await engine.sea.search({ actor: human, viewerRealmId: rootRealm.id, query: "unicornneedle" });
    await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: child.id,
      targetRealmId: child.id,
      kind: "evidence",
      text: "unicornneedle hidden in child seabed",
    });
    const emptyAfter = await engine.sea.search({ actor: human, viewerRealmId: rootRealm.id, query: "unicornneedle" });
    expect(emptyAfter.message).toBe(emptyBefore.message);
    expect(emptyAfter.message).toContain("--history");
    expect(emptyAfter.message).toContain("--include-descendant-seabed");

    // When both switches are enabled, neither flag is listed as excluded
    const emptyFull = await engine.sea.search({
      actor: human,
      viewerRealmId: rootRealm.id,
      query: "nohitanywhere",
      history: true,
      includeDescendantSeabed: true,
    });
    expect(emptyFull.message).not.toContain("--history");
    expect(emptyFull.message).not.toContain("--include-descendant-seabed");

    // Shell-safe next-page hint preserves all flags and safely quotes hostile values
    const mdNext = formatSearchMarkdown({
      viewerRealmId: rootRealm.id,
      query: 'bad "quote" $(whoami)',
      in: "/child",
      about: "service:order-db",
      kind: "finding",
      since: "2026-12-01",
      until: "2026-12-15",
      history: true,
      includeDescendantSeabed: true,
      limit: 5,
      items: [
        {
          id: "rec_1111111111111111",
          sourceType: "record",
          kind: "finding",
          realmId: child.id,
          realmPath: "/child",
          status: "active",
          title: "Hit 1",
          snippet: "Snippet 1",
          occurredAt: "2026-12-10T00:00:00.000Z",
          score: 1,
          matchedBy: ["fts"],
          truncated: false,
          totalChars: 9,
          shownChars: 9,
          refs: [],
        },
      ],
      totalMatched: 10,
      omittedCount: 9,
      vectorUsed: false,
      message: "Found 10 matching item(s) (FTS5).",
      nextCursor: "5",
    });
    expect(mdNext).toContain("--in /child");
    expect(mdNext).toContain("--about service:order-db");
    expect(mdNext).toContain("--kind finding");
    expect(mdNext).toContain("--since 2026-12-01");
    expect(mdNext).toContain("--until 2026-12-15");
    expect(mdNext).toContain("--history");
    expect(mdNext).toContain("--include-descendant-seabed");
    expect(mdNext).toContain("--limit 5");
    expect(mdNext).toContain("--cursor 5");
    expect(mdNext).toContain("-- 'bad \"quote\" $(whoami)'");
    expect(mdNext).toContain("meru-mind search --in /child");

    // Capped footer when resultsCapped=true and nextCursor=null distinguishes walkable matches vs candidate bound
    const mdCapped = formatSearchMarkdown({
      viewerRealmId: rootRealm.id,
      query: "order-db",
      items: [],
      totalMatched: 0,
      omittedCount: 0,
      resultsCapped: true,
      walkableCount: 0,
      candidateBound: 1,
      vectorUsed: false,
      message: "No matching records found.",
      nextCursor: null,
    });
    expect(mdCapped).toContain("0 walkable match");
    expect(mdCapped).toContain("up to 1 unverified candidate");
    expect(mdCapped).toContain("candidate bound: 1");
    expect(mdCapped).not.toContain("(1 matched)");

    // formatChangesMarkdown resetRequired renders reset notice instead of _(no changes)_
    const resetMd = formatChangesMarkdown({
      generation: 5,
      sinceSeq: 40,
      latestSeq: 3,
      topologyVersion: 2,
      resetRequired: true,
      entries: [],
    });
    expect(resetMd.toLowerCase()).toContain("reset required");
    expect(resetMd).not.toContain("_(no changes)_");
  });

  it("6. Remote UNAVAILABLE mapping, zero-oracle auth try:, remote raw add --about, and changes --generation across HTTP & MCP", async () => {
    const homeDir = makeTempDir("meru-v097-remote-");
    const seedEngine = await createMindEngine({ homeDir, enableVector: false });
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = seedEngine.ledger.createOrg({ name: "RemoteOrg", policy: "tree" });
    const team = seedEngine.ledger.createRealm({ actor: human, orgId: org.id, parentId: rootRealm.id, slug: "team", name: "Team" });
    const hidden = seedEngine.ledger.createRealm({ actor: human, orgId: org.id, parentId: rootRealm.id, slug: "secret-team", name: "SecretTeam" });
    seedEngine.objects.createObject({ actor: human, viewerRealmId: team.id, targetRealmRef: "/team", kind: "service", name: "order-db" });
    seedEngine.objects.createObject({ actor: human, viewerRealmId: hidden.id, targetRealmRef: "/secret-team", kind: "service", name: "hidden-svc" });

    const teamTok = createAuthToken({
      db: seedEngine.db,
      orgId: org.id,
      actorId: "agent-team",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: team.id,
      writeScope: "subtree",
      strictAbout: true,
      requireAbout: true,
      createdBy: "alice",
      label: "team-agent",
    });
    const revokedTok = createAuthToken({
      db: seedEngine.db,
      orgId: org.id,
      actorId: "agent-revoked",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: team.id,
      createdBy: "alice",
      label: "revoked-agent",
    });
    seedEngine.db.revokeToken(org.id, revokedTok.record.id, new Date().toISOString());
    seedEngine.close();

    const srv = await startMindServer({ homeDir, host: "127.0.0.1", port: 0, enableVector: false });
    openServers.push(srv);

    // 6a. Auth failure payloads are byte-identical across malformed, unknown, and revoked tokens with static try:
    const badTokens = ["not-a-valid-token", "mm_live_000000000000000000000000000000000000000000000000", revokedTok.token];
    const authBodies: string[] = [];
    for (const tok of badTokens) {
      const r = await fetch(`${srv.url}/v1/whoami`, { headers: { Authorization: `Bearer ${tok}` } });
      expect(r.status).toBe(401);
      const bodyText = await r.text();
      authBodies.push(bodyText);
      const parsed = JSON.parse(bodyText) as { error: string; try?: string };
      expect(parsed.error).toBe("forbidden");
      expect(parsed.try).toContain("MERU_MIND_URL");
    }
    expect(authBodies[0]).toBe(authBodies[1]);
    expect(authBodies[1]).toBe(authBodies[2]);

    // 6b. RemoteMindSurface UNAVAILABLE classification & caller AbortError preservation
    const errPayload = toSurfaceError(new MindError("UNAVAILABLE", "Server unreachable"));
    expect(errPayload.error).toBe("unavailable");

    const connFailSurface = new RemoteMindSurface({
      baseUrl: "http://127.0.0.1:1",
      token: teamTok.token,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(connFailSurface.whoami()).rejects.toMatchObject({ code: "UNAVAILABLE" });

    const server500Surface = new RemoteMindSurface({
      baseUrl: srv.url,
      token: teamTok.token,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "invalid_input", message: "Internal crash" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(server500Surface.whoami()).rejects.toMatchObject({ code: "UNAVAILABLE" });

    const html200Surface = new RemoteMindSurface({
      baseUrl: srv.url,
      token: teamTok.token,
      fetchImpl: async () =>
        new Response("<html><body>Login</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
    await expect(html200Surface.whoami()).rejects.toMatchObject({ code: "UNAVAILABLE" });

    // Empty HTTP 204 on typed JSON endpoints (e.g. /v1/changes, /v1/whoami) -> UNAVAILABLE (never TypeError/invalid_input)
    const empty204Surface = new RemoteMindSurface({
      baseUrl: srv.url,
      token: teamTok.token,
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    await expect(empty204Surface.changes({ sinceSeq: 0 })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(empty204Surface.whoami()).rejects.toMatchObject({ code: "UNAVAILABLE" });

    // Upstream AbortError with NO caller signal (or non-aborted signal) -> UNAVAILABLE (not caller cancellation)
    const upstreamAbortSurface = new RemoteMindSurface({
      baseUrl: srv.url,
      token: teamTok.token,
      fetchImpl: async () => {
        const e = new Error("Upstream proxy timeout");
        e.name = "AbortError";
        throw e;
      },
    });
    await expect(upstreamAbortSurface.changes({ sinceSeq: 0 })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const nonAbortedAc = new AbortController();
    await expect(
      upstreamAbortSurface.changes({ sinceSeq: 0, signal: nonAbortedAc.signal }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });

    const ac = new AbortController();
    ac.abort();
    const abortSurface = new RemoteMindSurface({
      baseUrl: srv.url,
      token: teamTok.token,
      fetchImpl: async (_url, init) => {
        if (init?.signal?.aborted) {
          const e = new Error("The operation was aborted");
          e.name = "AbortError";
          throw e;
        }
        return new Response("{}", { status: 200 });
      },
    });
    await expect(abortSurface.changes({ sinceSeq: 0, signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });

    // 6c. Remote raw add --about (links object, exempt from require_about, honors token strict_about with zero oracle)
    const remoteSurface = await RemoteMindSurface.connect({ baseUrl: srv.url, token: teamTok.token });
    const whoRemote = await remoteSurface.whoami();
    expect(whoRemote.version).toBe("0.9.8");

    // Exempt from require_about even though token has requireAbout=true
    const rawUnlinked = await remoteSurface.rawAdd({ in: "/team", kind: "evidence", text: "Unlinked raw evidence" });
    expect(rawUnlinked.id).toMatch(/^sea_/);

    // Explicit --about links cleanly
    const rawLinked = await remoteSurface.rawAdd({
      in: "/team",
      kind: "evidence",
      text: "Linked raw evidence",
      about: ["service:order-db"],
    });
    const objLs = await remoteSurface.ls({ ref: "service:order-db" });
    expect(objLs.items.map((x) => x.id)).toContain(rawLinked.id);

    // Hidden object vs nonexistent object under strict_about yields identical NOT_FOUND
    let hiddenErr = "";
    let missingErr = "";
    try {
      await remoteSurface.rawAdd({ in: "/team", kind: "evidence", text: "Probe hidden", about: ["service:hidden-svc"] });
    } catch (e) {
      hiddenErr = JSON.stringify(toSurfaceError(e));
    }
    try {
      await remoteSurface.rawAdd({ in: "/team", kind: "evidence", text: "Probe missing", about: ["service:does-not-exist"] });
    } catch (e) {
      missingErr = JSON.stringify(toSurfaceError(e));
    }
    expect(hiddenErr).toContain("not_found");
    expect(missingErr).toContain("not_found");

    // Invalid about type returns 400
    const badRawRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: { Authorization: `Bearer ${teamTok.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ in: "/team", kind: "evidence", text: "Bad about", about: "service:order-db" }),
    });
    expect(badRawRes.status).toBe(400);

    // raw add --strict-about recovery try: hint MUST NOT suggest `meru-mind write`
    const parsedMissingErr = JSON.parse(missingErr) as { error: string; try?: string };
    expect(parsedMissingErr.error).toBe("not_found");
    if (parsedMissingErr.try) {
      expect(parsedMissingErr.try).not.toContain("meru-mind write");
    }

    // Remote structural payload validation: HTTP 200 {}, [], {error,message}, or partial whoami -> UNAVAILABLE
    for (const badBody of ["{}", "[]", JSON.stringify({ error: "not_found", message: "fake 200 error" })]) {
      const badJsonSurface = new RemoteMindSurface({
        baseUrl: srv.url,
        token: teamTok.token,
        fetchImpl: async () =>
          new Response(badBody, { status: 200, headers: { "content-type": "application/json" } }),
      });
      await expect(badJsonSurface.whoami()).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(badJsonSurface.search({ query: "order-db" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(badJsonSurface.changes({ sinceSeq: 0 })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    await expect(
      RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: teamTok.token,
        fetchImpl: async () =>
          new Response(JSON.stringify({ org: { id: "o1" }, bound: { realmId: "r1" }, actor: {}, write: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });

    // 6d. changes --generation mismatch via RemoteMindSurface and real stdio vs Streamable HTTP MCP
    const chReset = await remoteSurface.changes({ sinceSeq: 0, generation: 999999 });
    expect(chReset.resetRequired).toBe(true);
    expect(chReset.entries).toEqual([]);

    // True stdio (`createMindMcpServer`) vs Streamable HTTP (`/mcp`) deep equality + 7 tools <= 6000 chars
    const mcpHomeDir = makeTempDir("meru-v097-stdio-mcp-");
    const realStdioMcp = await createMindMcpServer({ homeDir: mcpHomeDir, actorId: "v097-stdio" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await realStdioMcp.server.connect(serverTransport);
    const stdioClient = new Client({ name: "v097-stdio-test", version: "1.0.0" });
    await stdioClient.connect(clientTransport);
    const stdioTools = await stdioClient.listTools();

    const httpClient = new Client({ name: "v097-http-test", version: "1.0.0" });
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${teamTok.token}` } },
    });
    await httpClient.connect(httpTransport);
    const httpTools = await httpClient.listTools();

    expect(stdioTools.tools.length).toBe(7);
    expect(httpTools.tools).toEqual(stdioTools.tools);
    const wireLen = JSON.stringify(stdioTools).length;
    expect(wireLen).toBeLessThanOrEqual(6000);

    // Real MCP parameter name `since` + `generation` reset + safe-integer upper bound rejection on BOTH transports
    const mcpChangesRes = await httpClient.callTool({
      name: "mind_changes",
      arguments: { since: 0, generation: 999999 },
    });
    const mcpText = (mcpChangesRes.content as Array<{ text?: string }>)[0]?.text ?? "";
    const mcpParsed = JSON.parse(mcpText) as { resetRequired?: boolean; entries?: unknown[] };
    expect(mcpParsed.resetRequired).toBe(true);
    expect(mcpParsed.entries).toEqual([]);

    const unsafeGen = Number.MAX_SAFE_INTEGER + 1;
    for (const [client, args] of [
      [stdioClient, { since: 0, generation: unsafeGen }],
      [httpClient, { since: 0, generation: unsafeGen }],
      [stdioClient, { since: unsafeGen }],
      [httpClient, { since: unsafeGen }],
    ] as const) {
      const badRes = await client.callTool({ name: "mind_changes", arguments: args });
      expect(badRes.isError).toBe(true);
      const badText = (badRes.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(badText).toContain("9007199254740991");
    }

    await stdioClient.close();
    await realStdioMcp.server.close();
    await realStdioMcp.engine.close();
    await httpClient.close();
  });

  it("7. Hard architectural invariants (Schema v18, 0-diff policy.ts & ui-assets.ts & SKILL.md, Pulse 5/20, TOP_LEVEL_HELP <= 30, OSS hygiene)", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.9.8");
    expect(MERU_MIND_VERSION).toBe("0.9.8");
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);
    const helpRes = spawnSync("node", ["dist/cli.js", "--help"], { encoding: "utf8" });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout.trim().split("\n").length).toBeLessThanOrEqual(30);
    expect(fs.readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8").trim().split("\n").length).toBe(25);

    // Fresh DB Schema v18 / 33 core tables / 38 explicit indexes / 0 sqlite_stat%
    const homeDir = makeTempDir("meru-v097-schema-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const verRow = engine.db.rawDb.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    expect(verRow.v).toBe(18);
    const tables = engine.db.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'")
      .all() as Array<{ name: string }>;
    expect(tables.length).toBe(33);
    const indexes = engine.db.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
      .all() as Array<{ name: string }>;
    expect(indexes.length).toBe(38);
    const stats = engine.db.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
      .all();
    expect(stats.length).toBe(0);

    // OSS hygiene & generated UI asset sync
    const oss = spawnSync("node", ["scripts/check-oss.mjs"], { encoding: "utf8" });
    expect(oss.status).toBe(0);
    const uiSync = spawnSync("node", ["scripts/generate-ui-assets.mjs", "--check"], { encoding: "utf8" });
    expect(uiSync.status).toBe(0);

    // Deterministic SHA-256 baseline pin against v0.9.6 (2f19c9889fd41355f7c6b400a61c728299af8cae)
    // Works in shallow PR checkouts, detached release-tag checkouts, and tarballs without local `main`.
    const V096_BASELINE_COMMIT = "2f19c9889fd41355f7c6b400a61c728299af8cae";
    const sha256File = (rel: string) =>
      crypto.createHash("sha256").update(fs.readFileSync(path.resolve(rel))).digest("hex");
    expect(sha256File("src/policy.ts")).toBe(
      "e74ee385ee3f332084262308bcf3f18df28861aaac46e0ec6b3e9235bde28f17",
    );
    expect(sha256File("src/server/ui-assets.ts")).toBe(
      "54dd211c454e0c9489b1a5e158c9928c1e1f518080fd5c398d634e6031ca3e02",
    );
    expect(sha256File("skills/meru-mind/SKILL.md")).toBe(
      "2cfc8afcb6ad46affcb147c89ca511eb80cd9c7198ad3352f10250775bc259fa",
    );
    const hasBaseline =
      spawnSync("git", ["cat-file", "-e", `${V096_BASELINE_COMMIT}^{commit}`], {
        encoding: "utf8",
      }).status === 0;
    if (hasBaseline) {
      const diffOut = execFileSync(
        "git",
        [
          "diff",
          V096_BASELINE_COMMIT,
          "--",
          "src/policy.ts",
          "src/server/ui-assets.ts",
          "skills/meru-mind/SKILL.md",
        ],
        { encoding: "utf8" },
      );
      expect(diffOut).toBe("");
    }
  });

  it("8. R1 regressions: interior fullwidth delimiters & /foo/bar, exact obj_ & --query next-page replay, capped candidateBound, and thing --history card counts", async () => {
    const homeDir = makeTempDir("meru-v097-r1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "R1Org", policy: "tree" });
    const infra = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "infra",
      name: "Infra",
    });

    // 8a. Interior fullwidth delimiters (`：`, `﹕`, `︓`, `／`) and leading-slash `/foo/bar`
    const recFwColon = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "地址 redis：6379 与备节点 redis﹕6380 和 redis︓6381",
      payload: { body: "路径 foo／bar 与路径：/foo/bar 可直达" },
    });
    const recLongerPath = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "路径：/foo/bar/baz 深层目录",
    });

    for (const q of ["redis:6379", "redis:6380", "redis:6381", "foo/bar", "/foo/bar"]) {
      const res = await engine.sea.search({ actor: human, viewerRealmId: infra.id, query: q });
      expect(res.items.map((x) => x.id)).toEqual([recFwColon.id]);
    }
    expect(recLongerPath.id).toBeTruthy();

    // Verify highlight fold map preserves exact original UTF-16 slice for interior fullwidth & leading-slash
    const fmInterior = buildDiacriticFoldMap("地址 redis：6379");
    const redisConceptR1 = parseSearchQuery("redis:6379").concepts[0]!;
    const mInterior = redisConceptR1.matchRegex!.exec(fmInterior.folded);
    expect(mInterior).not.toBeNull();
    expect(
      "地址 redis：6379".slice(
        fmInterior.startMap[mInterior!.index]!,
        fmInterior.endMap[mInterior!.index + mInterior![0].length - 1]!,
      ),
    ).toBe("redis：6379");
    const fmSlash = buildDiacriticFoldMap("路径：/foo/bar");
    const slashConceptR1 = parseSearchQuery("/foo/bar").concepts[0]!;
    const mSlash = slashConceptR1.matchRegex!.exec(fmSlash.folded);
    expect(mSlash).not.toBeNull();
    expect(
      "路径：/foo/bar".slice(
        fmSlash.startMap[mSlash!.index]!,
        fmSlash.endMap[mSlash!.index + mSlash![0].length - 1]!,
      ),
    ).toBe("/foo/bar");

    // 8b. Exact `--about obj_<id>` replay preserves obj_ scope AND `--freshneedle` query parses cleanly via `--`
    const replayObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmRef: "/infra",
      kind: "service",
      name: "replay",
    });
    const recObj1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "--freshneedle replay first linked",
      objectIds: [replayObj.id],
    });
    const recObj2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "--freshneedle replay second linked",
      objectIds: [replayObj.id],
    });
    // Tag-only record (NOT linked via entry_objects) MUST NOT be admitted by exact obj_ replay
    const recTagOnly = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "--freshneedle replay tag-only third",
      resourceTags: ["service:replay"],
    });
    expect(recTagOnly.id).toBeTruthy();

    const page1 = await engine.sea.search({
      actor: human,
      viewerRealmId: infra.id,
      query: "--freshneedle",
      about: replayObj.id,
      limit: 1,
    });
    expect(page1.totalMatched).toBe(2);
    expect(page1.items.length).toBe(1);
    expect(page1.aboutSelector).toBe(replayObj.id);
    expect(page1.nextCursor).toBe("1");
    const page1Md = formatSearchMarkdown(page1);
    expect(page1Md).toContain(`--about ${replayObj.id}`);
    expect(page1Md).toContain("-- '--freshneedle'");

    // Execute generated next-page CLI args against local CLI (`dist/cli.js`) to verify parse & exact scope
    const cliPage2 = spawnSync(
      "node",
      [
        "dist/cli.js",
        "search",
        "--about",
        replayObj.id,
        "--limit",
        "1",
        "--cursor",
        "1",
        "--json",
        "--home",
        homeDir,
        "--",
        "--freshneedle",
      ],
      { encoding: "utf8", env: { ...process.env, MERU_MIND_VIEWER_REALM_ID: infra.id } },
    );
    expect(cliPage2.status).toBe(0);
    const page2Json = JSON.parse(cliPage2.stdout) as {
      totalMatched: number;
      items: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(page2Json.totalMatched).toBe(2);
    expect(page2Json.items.length).toBe(1);
    expect(page2Json.items[0]!.id).not.toBe(page1.items[0]!.id);
    expect([recObj1.id, recObj2.id]).toContain(page2Json.items[0]!.id);
    expect(page2Json.items[0]!.id).not.toBe(recTagOnly.id);
    expect(page2Json.nextCursor).toBeNull();

    // 8c. Object card includes superseded thing-linked children on `--history` while keeping ls/search independent
    const thingAnchor = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "thing",
      title: "Thing Card Anchor",
      externalRef: "service:thing-card",
    });
    const thingOld = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "Thing superseded finding",
      thingId: thingAnchor.id,
    });
    const thingNew = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "finding",
      title: "Thing active finding",
      thingId: thingAnchor.id,
      supersedesId: thingOld.id,
    });
    const thingRaw = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: infra.id,
      targetRealmId: infra.id,
      kind: "evidence",
      text: "Thing raw evidence",
      resourceTags: ["service:thing-card"],
    });
    expect(thingNew.id).toBeTruthy();
    expect(thingRaw.id).toBeTruthy();

    const showThingDefault = await engine.sea.show({
      actor: human,
      viewerRealmId: infra.id,
      ref: "service:thing-card",
    });
    expect(showThingDefault.refType).toBe("object");
    if (showThingDefault.refType === "object") {
      expect(showThingDefault.card.counts.total).toBe(3);
      expect(showThingDefault.card.counts.viaThing).toBe(2);
      expect(showThingDefault.card.counts.records).toBe(2);
      expect(showThingDefault.card.counts.raw).toBe(1);
    }

    const showThingHistory = await engine.sea.show({
      actor: human,
      viewerRealmId: infra.id,
      ref: "service:thing-card",
      history: true,
    });
    expect(showThingHistory.refType).toBe("object");
    if (showThingHistory.refType === "object") {
      expect(showThingHistory.card.counts.total).toBe(4);
      expect(showThingHistory.card.counts.viaThing).toBe(3);
      expect(showThingHistory.card.counts.records).toBe(3);
      expect(showThingHistory.card.counts.raw).toBe(1);
      expect(showThingHistory.card.recentEntries.map((e) => e.id)).toContain(thingOld.id);
    }

    // ls without --history stays independent (active-only thing children)
    const lsThingDefault = await engine.sea.ls({
      actor: human,
      viewerRealmId: infra.id,
      ref: "service:thing-card",
    });
    expect(lsThingDefault.items.map((i) => i.id)).not.toContain(thingOld.id);

    // 8d. Capped search with 501 JS-rejected `agent-worker-bridge` records reports totalMatched=0, walkableCount=0, candidateBound=1
    const capRealm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "cap-bridge",
      name: "CapBridge",
    });
    for (let i = 0; i < 501; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: capRealm.id,
        targetRealmId: capRealm.id,
        kind: "finding",
        title: `Bridge entry ${i} agent-worker-bridge`,
      });
    }
    const capSearch = await engine.sea.search({
      actor: human,
      viewerRealmId: capRealm.id,
      query: "agent-worker",
      in: "/cap-bridge",
    });
    expect(capSearch.items).toEqual([]);
    expect(capSearch.totalMatched).toBe(0);
    expect(capSearch.omittedCount).toBe(0);
    expect(capSearch.resultsCapped).toBe(true);
    expect(capSearch.walkableCount).toBe(0);
    expect(capSearch.candidateBound).toBe(1);
    const capMd = formatSearchMarkdown(capSearch);
    expect(capMd).toContain("0 walkable match");
    expect(capMd).toContain("up to 1 unverified candidate");
    expect(capMd).toContain("candidate bound: 1");
    expect(capMd).not.toContain("(1 matched)");
  });

  it("9. R2 regressions: live Pulse redact cursor isolation, fullwidth provenance (目录：／baz／qux & DBA：redis:6381), capped 500+1 bridge honesty, lossless ZWSP next-page replay, and superseded Thing --history", async () => {
    const homeDir = makeTempDir("meru-v097-r2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "R2Org", policy: "tree" });
    const teamA = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "TeamA",
    });
    const teamB = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "TeamB",
    });
    engine.ledger.mountRealm({
      actor: human,
      viewerRealmId: teamB.id,
      targetRealmId: teamA.id,
      scope: "ledger",
    });

    // 9a. Live purgeTargetRef() on seabed cursor MUST NOT downgrade to "ledger" (live or after snapshot round-trip)
    const botATok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "bot-a",
      actorKind: "agent",
      boundRealmId: teamA.id,
      createdBy: "alice",
      label: "bot-a",
    });
    const botBTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "bot-b",
      actorKind: "agent",
      boundRealmId: teamB.id,
      createdBy: "alice",
      label: "bot-b",
    });
    const adminTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "admin",
    });
    const seaPriv = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "evidence",
      text: "Private raw evidence for redaction cursor test",
    });
    const nowMs = Date.now();
    const pulse = new MindPulseStore();
    const botAPrincipal = {
      tokenId: botATok.record.id,
      orgId: org.id,
      actor: { id: "bot-a", kind: "agent" as const },
      boundRealmId: teamA.id,
      boundSource: "token" as const,
      authKind: "bearer" as const,
    };
    const botBPrincipal = {
      tokenId: botBTok.record.id,
      orgId: org.id,
      actor: { id: "bot-b", kind: "agent" as const },
      boundRealmId: teamB.id,
      boundSource: "token" as const,
      authKind: "bearer" as const,
    };
    const parentPrincipal = {
      tokenId: adminTok.record.id,
      orgId: org.id,
      actor: { id: "alice", kind: "human" as const, role: "admin" as const },
      boundRealmId: rootRealm.id,
      boundSource: "token" as const,
      authKind: "bearer" as const,
    };
    pulse.observe({
      db: engine.db,
      principal: botAPrincipal,
      sessionTag: "live-redact-sess",
      realmId: teamA.id,
      actionKind: "read",
      assetClass: "seabed",
      action: { op: "read_raw", rawKind: "evidence" },
      targetRef: seaPriv.id,
      updateCursor: true,
      nowMs,
    });
    for (const p of [botBPrincipal, parentPrincipal]) {
      expect(pulse.listVisible({ db: engine.db, principal: p, nowMs })).toEqual([]);
    }
    // Live redaction calls purgeTargetRef -> MUST keep cursor hidden (never downgrade to ledger)
    pulse.purgeTargetRef(org.id, seaPriv.id);
    for (const p of [botBPrincipal, parentPrincipal]) {
      expect(pulse.listVisible({ db: engine.db, principal: p, nowMs })).toEqual([]);
    }
    const snapPath = path.join(homeDir, "after-live-redact-v5.json");
    pulse.saveSnapshot(snapPath, nowMs);
    const restoredPulse = new MindPulseStore();
    restoredPulse.loadSnapshot(snapPath, { db: engine.db, nowMs: nowMs + 100 });
    for (const p of [botBPrincipal, parentPrincipal]) {
      expect(
        restoredPulse.listVisible({ db: engine.db, principal: p, nowMs: nowMs + 100 }),
      ).toEqual([]);
    }

    // 9b. Fullwidth delimiter provenance: `目录：／baz／qux` & `DBA：redis:6381 告警`
    const recFwPath = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "目录：／baz／qux 与 DBA：redis:6381 告警",
    });
    const recFwDeep = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "目录：／baz／qux／deep 子路径",
    });
    expect(recFwDeep.id).toBeTruthy();

    const hitSlash = await engine.sea.search({
      actor: human,
      viewerRealmId: teamA.id,
      query: "/baz/qux",
    });
    expect(hitSlash.items.map((x) => x.id)).toEqual([recFwPath.id]);
    const missUnleading = await engine.sea.search({
      actor: human,
      viewerRealmId: teamA.id,
      query: "baz/qux",
    });
    expect(missUnleading.items).toEqual([]);

    const hitDbaRedis = await engine.sea.search({
      actor: human,
      viewerRealmId: teamA.id,
      query: "redis:6381",
    });
    expect(hitDbaRedis.items.map((x) => x.id)).toEqual([recFwPath.id]);

    // Highlight fold map matches exact original UTF-16 slices for both cases
    const slashConcept = parseSearchQuery("/baz/qux").concepts[0]!;
    const fmDir = buildDiacriticFoldMap("目录：／baz／qux");
    const mDir = slashConcept.matchRegex!.exec(fmDir.folded);
    expect(mDir).not.toBeNull();
    expect(
      "目录：／baz／qux".slice(
        fmDir.startMap[mDir!.index]!,
        fmDir.endMap[mDir!.index + mDir![0].length - 1]!,
      ),
    ).toBe("／baz／qux");

    const redisConcept = parseSearchQuery("redis:6381").concepts[0]!;
    const fmDba = buildDiacriticFoldMap("DBA：redis:6381 告警");
    const mDba = redisConcept.matchRegex!.exec(fmDba.folded);
    expect(mDba).not.toBeNull();
    expect(
      "DBA：redis:6381 告警".slice(
        fmDba.startMap[mDba!.index]!,
        fmDba.endMap[mDba!.index + mDba![0].length - 1]!,
      ),
    ).toBe("redis:6381");

    // 9c. 500 strict `agent-worker` + 1 `agent-worker-bridge` beyond scan cap -> verified totalMatched=500, omittedCount=499, candidateBound=501
    const cap501Realm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "cap-500-plus-1",
      name: "Cap500Plus1",
    });
    for (let i = 0; i < 500; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: cap501Realm.id,
        targetRealmId: cap501Realm.id,
        kind: "finding",
        title: `Strict match ${i} agent-worker`,
      });
    }
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cap501Realm.id,
      targetRealmId: cap501Realm.id,
      kind: "finding",
      title: "Unscanned prefilter hit agent-worker-bridge",
    });
    const cap501Page1 = await engine.sea.search({
      actor: human,
      viewerRealmId: cap501Realm.id,
      query: "agent-worker",
      in: "/cap-500-plus-1",
      limit: 1,
    });
    expect(cap501Page1.items.length).toBe(1);
    expect(cap501Page1.totalMatched).toBe(500);
    expect(cap501Page1.omittedCount).toBe(499);
    expect(cap501Page1.resultsCapped).toBe(true);
    expect(cap501Page1.walkableCount).toBe(500);
    expect(cap501Page1.candidateBound).toBe(501);
    const cap501Md = formatSearchMarkdown(cap501Page1);
    expect(cap501Md).toContain("... and 499 more");
    expect(cap501Md).toContain("candidate bound: 501");
    expect(cap501Md).not.toContain("... and 500 more");

    // 9d. Lossless shell quoting preserves `\u200b` in next-page query across zsh + CLI replay
    const zwRealm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "zwsp-replay",
      name: "ZwspReplay",
    });
    const zw1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: zwRealm.id,
      targetRealmId: zwRealm.id,
      kind: "finding",
      title: "First Alpha\u200bWidget entry",
    });
    const zw2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: zwRealm.id,
      targetRealmId: zwRealm.id,
      kind: "finding",
      title: "Second Alpha\u200bWidget entry",
    });
    const zwPage1 = await engine.sea.search({
      actor: human,
      viewerRealmId: zwRealm.id,
      query: "Alpha\u200bWidget",
      in: "/zwsp-replay",
      limit: 1,
    });
    expect(zwPage1.totalMatched).toBe(2);
    expect(zwPage1.nextCursor).toBe("1");
    const zwMd = formatSearchMarkdown(zwPage1);
    const nextMatch = /```+sh\n(meru-mind search [^\n]+)\n```+/.exec(zwMd);
    expect(nextMatch).not.toBeNull();
    const emittedCmd = nextMatch![1]!;
    expect(emittedCmd).toContain("$'Alpha\\xe2\\x80\\x8bWidget'");

    const hasZsh = spawnSync("zsh", ["-c", "true"], { encoding: "utf8" }).status === 0;
    if (hasZsh || process.env.MERU_REQUIRE_ZSH === "1") {
      const cliBin = path.resolve("dist/cli.js");
      const replayCmd = emittedCmd.replace(
        /^meru-mind search/,
        `node '${cliBin}' search --json --home '${homeDir}'`,
      );
      const zshRun = spawnSync("zsh", ["-c", replayCmd], {
        encoding: "utf8",
        env: { ...process.env, MERU_MIND_VIEWER_REALM_ID: zwRealm.id },
      });
      expect(zshRun.status).toBe(0);
      const zwPage2 = JSON.parse(zshRun.stdout) as {
        totalMatched: number;
        items: Array<{ id: string }>;
      };
      expect(zwPage2.totalMatched).toBe(2);
      expect(zwPage2.items.length).toBe(1);
      expect(zwPage2.items[0]!.id).not.toBe(zwPage1.items[0]!.id);
      expect([zw1.id, zw2.id]).toContain(zwPage2.items[0]!.id);
    }

    // 9e. Superseded Thing externalRef (when successor has a different externalRef) still appears on `show --history`
    const oldThing = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "thing",
      title: "Legacy Thing Anchor",
      externalRef: "service:sup-thing",
    });
    const linkedToOldThing = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Finding linked to legacy thing",
      thingId: oldThing.id,
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "thing",
      title: "Renamed Thing Anchor",
      externalRef: "service:renamed-thing",
      supersedesId: oldThing.id,
    });

    // Without an object row: `show service:sup-thing --history` discovers the superseded thing & its finding
    const histThingOnly = await engine.sea.show({
      actor: human,
      viewerRealmId: teamA.id,
      ref: "service:sup-thing",
      history: true,
    });
    expect(histThingOnly.refType).toBe("object");
    if (histThingOnly.refType === "object") {
      expect(histThingOnly.card.counts.total).toBe(2);
      expect(histThingOnly.card.counts.viaThing).toBe(2);
      expect(histThingOnly.card.recentEntries.map((e) => e.id).sort()).toEqual(
        [oldThing.id, linkedToOldThing.id].sort(),
      );
    }

    // With an object row matching `service:sup-thing`: default shows 0, `--history` shows total=2 & viaThing=2
    engine.objects.createObject({
      actor: human,
      viewerRealmId: teamA.id,
      targetRealmRef: "/team-a",
      kind: "service",
      name: "sup-thing",
    });
    const defaultObjThing = await engine.sea.show({
      actor: human,
      viewerRealmId: teamA.id,
      ref: "service:sup-thing",
    });
    expect(defaultObjThing.refType).toBe("object");
    if (defaultObjThing.refType === "object") {
      expect(defaultObjThing.card.counts.total).toBe(0);
      expect(defaultObjThing.card.counts.viaThing).toBe(0);
    }
    const histObjThing = await engine.sea.show({
      actor: human,
      viewerRealmId: teamA.id,
      ref: "service:sup-thing",
      history: true,
    });
    expect(histObjThing.refType).toBe("object");
    if (histObjThing.refType === "object") {
      expect(histObjThing.card.counts.total).toBe(2);
      expect(histObjThing.card.counts.viaThing).toBe(2);
    }

    // Default ls stays active-only; ls --history & search --history consistently expand superseded Thing entries
    const lsSupThing = await engine.sea.ls({
      actor: human,
      viewerRealmId: teamA.id,
      ref: "service:sup-thing",
    });
    expect(lsSupThing.items).toEqual([]);
    const lsSupThingHistory = await engine.sea.ls({
      actor: human,
      viewerRealmId: teamA.id,
      ref: "service:sup-thing",
      history: true,
    });
    expect(lsSupThingHistory.items.map((i) => i.id).sort()).toEqual(
      [oldThing.id, linkedToOldThing.id].sort(),
    );
    const searchSupThingHistory = await engine.sea.search({
      actor: human,
      viewerRealmId: teamA.id,
      query: "legacy thing",
      about: "service:sup-thing",
      history: true,
    });
    expect(searchSupThingHistory.items.map((i) => i.id).sort()).toEqual(
      [oldThing.id, linkedToOldThing.id].sort(),
    );
  });

  it("10. R4 regressions: fullwidth-slash ISO/MD dates (short + long body), hybrid sqlite-vec strict identifier isolation & verified FTS attribution, and uncapped recovery after supplement pass", async () => {
    const human = { kind: "human" as const, id: "matthew" };

    // 10a. ISO-date search (`2026-12-08`) matches BOTH ASCII `2026/12/08` and fullwidth `2026／12／08`
    //      with `occurredAt: null` (short body AND >2000-char long body seam), plus year-less `12月8日` -> `12／08`,
    //      while rejecting wrong-year `2025／12／08`.
    const dateEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v097-r4-dates-"),
      enableVector: false,
    });
    openEngines.push(dateEngine);
    const { rootRealm: dateRoot } = dateEngine.ledger.createOrg({
      name: "DateOrg",
      policy: "open",
    });

    const recAsciiDate = await dateEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: dateRoot.id,
      kind: "finding",
      title: "ASCII slash dated note",
      payload: { body: "切流日期 2026/12/08 验收完成" },
      occurredAt: null,
    });
    const recFullwidthDate = await dateEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: dateRoot.id,
      kind: "finding",
      title: "Fullwidth slash dated note",
      payload: { body: "切流日期 2026／12／08 验收完成" },
      occurredAt: null,
    });
    // Long >2000-char body with `2026／12／08` straddling the 1000-char stride boundary (2026|／12／08)
    const longFullwidthBody = `${"x ".repeat(498)}2026／12／08 ${"y".repeat(1500)}`;
    const recLongFullwidthDate = await dateEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: dateRoot.id,
      kind: "finding",
      title: "Long body fullwidth slash seam note",
      payload: { body: longFullwidthBody },
      occurredAt: null,
    });
    const recWrongYearFullwidth = await dateEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: dateRoot.id,
      kind: "finding",
      title: "Wrong year fullwidth slash note",
      payload: { body: `${"z ".repeat(498)}2025／12／08 ${"w".repeat(1500)}` },
      occurredAt: null,
    });
    const recMdFullwidth = await dateEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: dateRoot.id,
      kind: "finding",
      title: "Year-less fullwidth MD note",
      payload: { body: "回归日期 12／08 留档" },
      occurredAt: null,
    });

    const isoSearch = await dateEngine.sea.search({
      actor: human,
      viewerRealmId: dateRoot.id,
      query: "2026-12-08",
      limit: 20,
    });
    const isoIds = new Set(isoSearch.items.map((i) => i.id));
    expect(isoIds.has(recAsciiDate.id)).toBe(true);
    expect(isoIds.has(recFullwidthDate.id)).toBe(true);
    expect(isoIds.has(recLongFullwidthDate.id)).toBe(true);
    expect(isoIds.has(recWrongYearFullwidth.id)).toBe(false);
    for (const hit of isoSearch.items) {
      expect(hit.matchedBy).toEqual(["fts"]);
    }

    const mdSearch = await dateEngine.sea.search({
      actor: human,
      viewerRealmId: dateRoot.id,
      query: "回归 12月8日",
      limit: 20,
    });
    expect(mdSearch.items.some((i) => i.id === recMdFullwidth.id)).toBe(true);
    const dcMdFullwidth = parseSearchQuery("10月10日", { extractDates: true })
      .dateConcepts![0]!;
    expect(dcMdFullwidth.matchLiteralText("10／10 回归")).toBe(true);
    expect(dcMdFullwidth.matchLiteralText("2010／10／05 归档")).toBe(false);

    // 10b. Hybrid sqlite-vec + FTS preserves strict hyphen/slash/colon isolation and never assigns
    //      `fts` from a boundary-rejected SQL prefilter hit.
    const identEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      async embed(text: string): Promise<Float32Array | null> {
        if (text.includes("agent-worker") || text.includes("semantic-beacon-hit")) {
          return new Float32Array([1, 0, 0, 0]);
        }
        if (text.includes("foo/bar") || text.includes("redis:6380")) {
          return new Float32Array([0, 1, 0, 0]);
        }
        return new Float32Array([0, 0, 1, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return Promise.all(texts.map((t) => this.embed(t)));
      },
    };
    const vecEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v097-r4-hybrid-ident-"),
      embedder: identEmbedder,
      vectorDimensions: 4,
    });
    openEngines.push(vecEngine);
    expect(vecEngine.db.vecEnabled).toBe(true);
    const { rootRealm: vecRoot } = vecEngine.ledger.createOrg({
      name: "HybridIdentOrg",
      policy: "open",
    });

    const recBridgeOnly = await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Incident in agent-worker-bridge",
      payload: { body: "agent-worker-bridge restarted cleanly" },
      occurredAt: "2026-12-08T10:00:00.000Z",
    });
    const recSlashLonger = await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Nested path foo/bar/baz",
      payload: { body: "route foo/bar/baz active" },
    });
    const recColonLonger = await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Proxy target proxy:redis:6380",
      payload: { body: "upstream proxy:redis:6380 healthy" },
    });

    // Before syncEmbeddings: strict isolation returns 0 hits
    const beforeEmbed = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "agent-worker",
    });
    expect(beforeEmbed.items).toHaveLength(0);

    await vecEngine.sea.syncEmbeddings();

    // After syncEmbeddings: sqlite-vec MUST NOT bypass strict hyphen/slash/colon isolation
    const afterEmbedHyphen = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "agent-worker",
    });
    expect(afterEmbedHyphen.vectorUsed).toBe(true);
    expect(afterEmbedHyphen.items).toHaveLength(0);

    const afterEmbedSlash = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "foo/bar",
    });
    expect(afterEmbedSlash.items.some((i) => i.id === recSlashLonger.id)).toBe(false);

    const afterEmbedColon = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "redis:6380",
    });
    expect(afterEmbedColon.items.some((i) => i.id === recColonLonger.id)).toBe(false);

    // Mixed date + boundary-rejected identifier: rejected consistently even when occurredAt & vector align
    const mixedDateIdent = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "2026-12-08 agent-worker",
    });
    expect(mixedDateIdent.items.some((i) => i.id === recBridgeOnly.id)).toBe(false);

    // Pure date query hitting dateWindow (occurredAt=2026-12-08) AND wrong-year FTS prefilter (2025年12月8日):
    // survives via `filter` + `vector`, NEVER falsely attributed to `fts`.
    const recWrongYearInWindow = await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "回顾 2025年12月8日 事故",
      payload: { body: "在 2026 年补录去年 2025年12月8日 的复盘" },
      occurredAt: "2026-12-08T10:00:00.000Z",
    });
    await vecEngine.sea.syncEmbeddings();
    const pureDateWrongYear = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "2026-12-08",
    });
    const wrongYearHit = pureDateWrongYear.items.find(
      (i) => i.id === recWrongYearInWindow.id,
    );
    expect(wrongYearHit).toBeDefined();
    expect(wrongYearHit!.matchedBy).toContain("filter");
    expect(wrongYearHit!.matchedBy).not.toContain("fts");

    // Adding an exact `agent-worker` record returns ONLY the exact match labeled `["fts", "vector"]`
    const recExactWorker = await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Exact service agent-worker",
      payload: { body: "agent-worker latency steady" },
    });
    await vecEngine.sea.syncEmbeddings();
    const exactAfterEmbed = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "agent-worker",
    });
    expect(exactAfterEmbed.items.map((i) => i.id)).toEqual([recExactWorker.id]);
    expect(exactAfterEmbed.items[0]!.matchedBy).toEqual(["fts", "vector"]);

    // 10c. 500 findings + 1 decision recovered by the authoritative supplement pass returns ALL 501 hits
    //      with NO truncation flag (`resultsCapped === undefined`) and NO capped footer; adding a 501st
    //      finding (502 total, 501 walkable) restores `resultsCapped: true`, `walkableCount: 501`, `candidateBound: 502`.
    const capEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v097-r4-cap-complete-"),
      enableVector: false,
    });
    openEngines.push(capEngine);
    const { rootRealm: capRoot } = capEngine.ledger.createOrg({
      name: "CompleteRecoveryOrg",
      policy: "open",
    });

    for (let i = 0; i < 500; i += 1) {
      await capEngine.ledger.appendRecord({
        actor: human,
        viewerRealmId: capRoot.id,
        kind: "finding",
        title: `zqrecovery zqrecovery zqrecovery finding ${i}`,
      });
    }
    const supDecision = await capEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: capRoot.id,
      kind: "decision",
      title: "Authoritative low-TF decision",
      payload: {
        body: `${"background ".repeat(40)}zqrecovery`,
      },
    });

    // Walk every page via cursor to confirm all 501 unique items are returned without any cap notice
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    let lastPage = await capEngine.sea.search({
      actor: human,
      viewerRealmId: capRoot.id,
      query: "zqrecovery",
      limit: 100,
    });
    for (let guard = 0; guard < 10; guard += 1) {
      expect(lastPage.totalMatched).toBe(501);
      expect(lastPage.resultsCapped).toBeUndefined();
      expect("resultsCapped" in lastPage).toBe(false);
      expect("walkableCount" in lastPage).toBe(false);
      expect("candidateBound" in lastPage).toBe(false);
      expect(formatSearchMarkdown(lastPage)).not.toContain("Results capped");
      for (const item of lastPage.items) {
        seenIds.add(item.id);
      }
      if (!lastPage.nextCursor) break;
      cursor = lastPage.nextCursor;
      lastPage = await capEngine.sea.search({
        actor: human,
        viewerRealmId: capRoot.id,
        query: "zqrecovery",
        limit: 100,
        cursor,
      });
    }
    expect(seenIds.size).toBe(501);
    expect(seenIds.has(supDecision.id)).toBe(true);
    expect(lastPage.omittedCount).toBe(0);
    expect(lastPage.nextCursor).toBeNull();

    // Now add 1 more matching finding (502 total, 501 walkable) -> genuinely capped!
    await capEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: capRoot.id,
      kind: "finding",
      title: "zqrecovery zqrecovery zqrecovery finding 500",
    });
    const trulyCapped = await capEngine.sea.search({
      actor: human,
      viewerRealmId: capRoot.id,
      query: "zqrecovery",
      limit: 5,
    });
    expect(trulyCapped.totalMatched).toBe(501);
    expect(trulyCapped.resultsCapped).toBe(true);
    expect(trulyCapped.walkableCount).toBe(501);
    expect(trulyCapped.candidateBound).toBe(502);
    expect(formatSearchMarkdown(trulyCapped)).toContain(
      "Results capped at 501 walkable match(es) (up to 1 unverified candidate(s) beyond scan cap; candidate bound: 502)",
    );
  });

  it("11. R5 regressions: two-connection atomic changes --generation snapshot across SeaEngine/HTTP/MCP and zero-probe empty search --about trace", async () => {
    const human = { kind: "human" as const, id: "matthew" };

    // 11a. Two-connection SQLite race: forcing resetChangeLog() on conn2 right between
    //      getChangeLogGeneration() and listChangeLogForPump() on conn1 MUST NEVER return
    //      the new generation without resetRequired across SeaEngine, stdio MCP, HTTP REST, or HTTP MCP.
    const raceHome = makeTempDir("meru-v097-r5-gen-race-");
    const srv = await startMindServer({
      homeDir: raceHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "race-agent",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    // Separate second SQLite WAL connection pointed at the exact same DB file
    const writerDb = new SqliteDb({
      dbPath: path.join(raceHome, "mind.sqlite"),
      enableVector: false,
    });

    const seedGenRecord = async (tag: string) => {
      await srv.engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Concurrent reset probe ${tag}`,
      });
    };

    try {
      const runMidReadResetCheck = async (
        label: string,
        invoke: (expectedGen: number) => Promise<{
          generation: number;
          resetRequired?: boolean;
          entries: unknown[];
        }>,
      ) => {
        await seedGenRecord(label);
        const genBefore = srv.engine.db.getChangeLogGeneration();
        const origGetGen = srv.engine.db.getChangeLogGeneration.bind(srv.engine.db);
        let injected = false;
        srv.engine.db.getChangeLogGeneration = () => {
          const g = origGetGen();
          if (!injected) {
            injected = true;
            writerDb.resetChangeLog();
          }
          return g;
        };
        try {
          const first = await invoke(genBefore);
          expect(injected).toBe(true);
          // Must NEVER return the post-reset generation without resetRequired=true
          if (first.generation !== genBefore) {
            expect(first.resetRequired).toBe(true);
            expect(first.entries).toEqual([]);
          } else {
            // Single SQLite WAL readTransaction snapshot returns consistent pre-reset page
            expect(first.resetRequired).toBeFalsy();
            expect(first.entries.length).toBeGreaterThan(0);
          }
        } finally {
          srv.engine.db.getChangeLogGeneration = origGetGen;
        }

        // Subsequent read sees the new generation and MUST report resetRequired=true
        const after = await invoke(genBefore);
        expect(after.generation).toBe(genBefore + 1);
        expect(after.resetRequired).toBe(true);
        expect(after.entries).toEqual([]);
        expect(
          formatChangesMarkdown({
            generation: after.generation,
            sinceSeq: 0,
            latestSeq: 0,
            resetRequired: after.resetRequired,
            entries: [],
          }),
        ).toContain("Reset required");
      };

      // Surface 1: SeaEngine.changes (backs local CLI & stdio MCP)
      await runMidReadResetCheck("sea", async (expectedGen) =>
        srv.engine.sea.changes({
          actor: human,
          viewerRealmId: rootRealm.id,
          sinceSeq: 0,
          generation: expectedGen,
          limit: 20,
        }),
      );

      // Surface 2: HTTP REST GET /v1/changes (backs RemoteMindSurface & remote CLI)
      await runMidReadResetCheck("http-rest", async (expectedGen) => {
        const resp = await fetch(
          `${srv.url}/v1/changes?since=0&generation=${expectedGen}&limit=20`,
          {
            headers: { Authorization: `Bearer ${tok.token}` },
          },
        );
        expect(resp.status).toBe(200);
        return (await resp.json()) as {
          generation: number;
          resetRequired?: boolean;
          entries: unknown[];
        };
      });

      // Surface 3: HTTP MCP mind_changes (/mcp StreamableHTTP)
      const httpMcpClient = new Client({ name: "r5-http-mcp", version: "1.0.0" });
      const httpMcpTx = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tok.token}` } },
      });
      await httpMcpClient.connect(httpMcpTx);
      try {
        await runMidReadResetCheck("http-mcp", async (expectedGen) => {
          const res = await httpMcpClient.callTool({
            name: "mind_changes",
            arguments: { since: 0, generation: expectedGen, limit: 20 },
          });
          expect(res.isError).toBeFalsy();
          const text = (res.content as Array<{ text: string }>)[0]!.text;
          return JSON.parse(text) as {
            generation: number;
            resetRequired?: boolean;
            entries: unknown[];
          };
        });
      } finally {
        await httpMcpClient.close();
      }
    } finally {
      writerDb.close();
    }

    // Surface 4: stdio MCP mind_changes (createMindMcpServer + second WAL SqliteDb connection)
    const stdioHome = makeTempDir("meru-v097-r5-stdio-race-");
    const stdioMcp = await createMindMcpServer({
      homeDir: stdioHome,
      actorId: "r5-stdio-agent",
    });
    const stdioWriterDb = new SqliteDb({
      dbPath: path.join(stdioHome, "mind.sqlite"),
      enableVector: false,
    });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const stdioClient = new Client({ name: "r5-stdio", version: "1.0.0" });
    await stdioMcp.server.connect(serverTx);
    await stdioClient.connect(clientTx);
    try {
      const stdioRoot = stdioMcp.engine.db.listRealms()[0]!;
      await stdioMcp.engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: stdioRoot.id,
        kind: "finding",
        title: "Stdio MCP concurrent reset probe",
      });
      const genBefore = stdioMcp.engine.db.getChangeLogGeneration();
      const origGetGen = stdioMcp.engine.db.getChangeLogGeneration.bind(
        stdioMcp.engine.db,
      );
      let injected = false;
      stdioMcp.engine.db.getChangeLogGeneration = () => {
        const g = origGetGen();
        if (!injected) {
          injected = true;
          stdioWriterDb.resetChangeLog();
        }
        return g;
      };
      try {
        const res = await stdioClient.callTool({
          name: "mind_changes",
          arguments: { since: 0, generation: genBefore, limit: 20 },
        });
        expect(injected).toBe(true);
        expect(res.isError).toBeFalsy();
        const first = JSON.parse(
          (res.content as Array<{ text: string }>)[0]!.text,
        ) as { generation: number; resetRequired?: boolean; entries: unknown[] };
        if (first.generation !== genBefore) {
          expect(first.resetRequired).toBe(true);
          expect(first.entries).toEqual([]);
        } else {
          expect(first.resetRequired).toBeFalsy();
          expect(first.entries.length).toBeGreaterThan(0);
        }
      } finally {
        stdioMcp.engine.db.getChangeLogGeneration = origGetGen;
      }

      const afterRes = await stdioClient.callTool({
        name: "mind_changes",
        arguments: { since: 0, generation: genBefore, limit: 20 },
      });
      expect(afterRes.isError).toBeFalsy();
      const after = JSON.parse(
        (afterRes.content as Array<{ text: string }>)[0]!.text,
      ) as { generation: number; resetRequired?: boolean; entries: unknown[] };
      expect(after.generation).toBe(genBefore + 1);
      expect(after.resetRequired).toBe(true);
      expect(after.entries).toEqual([]);
    } finally {
      await stdioClient.close();
      await stdioMcp.server.close();
      stdioMcp.engine.close();
      stdioWriterDb.close();
    }

    // 11b. Empty `search --about` on a tag-only superseded record MUST NOT run `lsEntriesByIdsUnified`
    //      with `includeSuperseded: true`, MUST match an unused tag control byte-for-byte,
    //      while preserving association IDs for `--history` search/ls and NOT_FOUND on strict `ls`.
    const probeEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v097-r5-zero-probe-"),
      enableVector: false,
    });
    openEngines.push(probeEngine);
    const { rootRealm: probeRoot } = probeEngine.ledger.createOrg({
      name: "ZeroProbeOrg",
      policy: "open",
    });

    const oldTagged = await probeEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: probeRoot.id,
      kind: "finding",
      title: "Superseded tag-only canary zqhistoryprobe",
      payload: { body: "historical zqhistoryprobe payload" },
    });
    probeEngine.objects.tagEntryResource({
      actor: human,
      viewerRealmId: probeRoot.id,
      entryId: oldTagged.id,
      tag: "service:tag-only",
    });
    await probeEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: probeRoot.id,
      kind: "finding",
      title: "Active replacement without tag",
      payload: { body: "replacement body" },
      supersedesId: oldTagged.id,
    });

    const origLsUnified = probeEngine.db.lsEntriesByIdsUnified.bind(probeEngine.db);
    const lsTrace: Array<{ includeSuperseded?: boolean; entryIds: string[] }> = [];
    probeEngine.db.lsEntriesByIdsUnified = (p) => {
      lsTrace.push({
        includeSuperseded: p.includeSuperseded,
        entryIds: [...p.entryIds],
      });
      return origLsUnified(p);
    };
    try {
      const taggedEmpty = await probeEngine.sea.search({
        actor: human,
        viewerRealmId: probeRoot.id,
        query: "zqhistoryprobe",
        about: "service:tag-only",
      });
      expect(lsTrace).toEqual([]);
      expect(taggedEmpty.items).toEqual([]);
      expect(taggedEmpty.totalMatched).toBe(0);

      const unusedEmpty = await probeEngine.sea.search({
        actor: human,
        viewerRealmId: probeRoot.id,
        query: "zqhistoryprobe",
        about: "service:unused-control",
      });
      expect(lsTrace).toEqual([]);
      expect(taggedEmpty.message).toBe(unusedEmpty.message);
      expect(formatSearchMarkdown(taggedEmpty).replace("service:tag-only", "service:unused-control")).toBe(
        formatSearchMarkdown(unusedEmpty),
      );
    } finally {
      probeEngine.db.lsEntriesByIdsUnified = origLsUnified;
    }

    // Association IDs preserved for `--history` search & `ls`, and strict `ls` still throws NOT_FOUND on unused tag
    const withHistory = await probeEngine.sea.search({
      actor: human,
      viewerRealmId: probeRoot.id,
      query: "zqhistoryprobe",
      about: "service:tag-only",
      history: true,
    });
    expect(withHistory.items.map((i) => i.id)).toEqual([oldTagged.id]);

    const lsWithHistory = await probeEngine.sea.ls({
      actor: human,
      viewerRealmId: probeRoot.id,
      ref: "service:tag-only",
      history: true,
    });
    expect(lsWithHistory.items.map((i) => i.id)).toEqual([oldTagged.id]);

    await expect(
      probeEngine.sea.ls({
        actor: human,
        viewerRealmId: probeRoot.id,
        ref: "service:unused-control",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("12. R6 regressions: empty search --about history-only vs unused tag JSON/Markdown parity under 501 vectors, fullwidth slash prose vs path continuation, and exact-500 vs 501 vector window cap honesty", async () => {
    const human = { kind: "human" as const, id: "matthew" };

    // 12a & 12c share a real sqlite-vec engine with uniform eligible embeddings so we verify:
    //  - exact-500 eligible vector window -> uncapped (resultsCapped omitted, no cap footer)
    //  - 500 eligible + 1 orthogonal (distance > 1.25) -> still uncapped!
    //  - 501st eligible vector -> genuinely capped (resultsCapped: true, walkableCount: 500, candidateBound omitted)
    //  - empty search --about on history-only tag vs unused tag under 501 active vectors -> byte-identical JSON & Markdown, vectorUsed: false
    const vecEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      async embed(text: string): Promise<Float32Array | null> {
        if (text.includes("ORTHOGONAL_DECOY_VEC")) {
          return new Float32Array([0, 1, 0, 0]);
        }
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return Promise.all(texts.map((t) => this.embed(t)));
      },
    };
    const vecEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v097-r6-vec500-"),
      embedder: vecEmbedder,
      vectorDimensions: 4,
    });
    openEngines.push(vecEngine);
    expect(vecEngine.db.vecEnabled).toBe(true);
    const { rootRealm: vecRoot } = vecEngine.ledger.createOrg({
      name: "ExactVec500Org",
      policy: "open",
    });

    for (let i = 0; i < 500; i += 1) {
      await vecEngine.ledger.appendRecord({
        actor: human,
        viewerRealmId: vecRoot.id,
        kind: "finding",
        title: `Exact window vector entry ${i}`,
      });
    }
    // Orthogonal decoy vector (distance = sqrt(2) > 1.25) must NOT trigger vectorCapped on an exact-500 window
    await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "ORTHOGONAL_DECOY_VEC unrelated item",
    });

    let sync = await vecEngine.sea.syncEmbeddings({ batchSize: 200 });
    while (sync.remaining > 0) {
      sync = await vecEngine.sea.syncEmbeddings({ batchSize: 200 });
    }

    // Walk all 500 across 3 pages (200 + 200 + 100): zero truncation flag or footer!
    const exact500Ids = new Set<string>();
    let pageCursor: string | undefined;
    let exactPage = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "unrelatedexactvecprobe",
      limit: 200,
    });
    for (let step = 0; step < 5; step += 1) {
      expect(exactPage.vectorUsed).toBe(true);
      expect(exactPage.totalMatched).toBe(500);
      expect(exactPage.resultsCapped).toBeUndefined();
      expect("resultsCapped" in exactPage).toBe(false);
      expect("walkableCount" in exactPage).toBe(false);
      expect("candidateBound" in exactPage).toBe(false);
      expect(formatSearchMarkdown(exactPage)).not.toContain("Results capped");
      for (const item of exactPage.items) exact500Ids.add(item.id);
      if (!exactPage.nextCursor) break;
      pageCursor = exactPage.nextCursor;
      exactPage = await vecEngine.sea.search({
        actor: human,
        viewerRealmId: vecRoot.id,
        query: "unrelatedexactvecprobe",
        limit: 200,
        cursor: pageCursor,
      });
    }
    expect(exact500Ids.size).toBe(500);
    expect(exactPage.nextCursor).toBeNull();
    expect(exactPage.omittedCount).toBe(0);

    // Add a 501st eligible vector (plus a superseded tag-only finding to verify 12a under 501 active vectors!)
    const histTagged = await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Superseded history tag canary zqr6hist",
      payload: { body: "old zqr6hist body" },
    });
    vecEngine.objects.tagEntryResource({
      actor: human,
      viewerRealmId: vecRoot.id,
      entryId: histTagged.id,
      tag: "service:r6-history-only",
    });
    await vecEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Active 501st eligible vector entry",
      supersedesId: histTagged.id,
    });
    sync = await vecEngine.sea.syncEmbeddings({ batchSize: 200 });
    while (sync.remaining > 0) {
      sync = await vecEngine.sea.syncEmbeddings({ batchSize: 200 });
    }

    // 501 eligible vectors -> NOW genuinely capped!
    const overflowVecRes = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "unrelatedexactvecprobe",
      limit: 10,
    });
    expect(overflowVecRes.vectorUsed).toBe(true);
    expect(overflowVecRes.totalMatched).toBe(500);
    expect(overflowVecRes.resultsCapped).toBe(true);
    expect(overflowVecRes.walkableCount).toBe(500);
    expect("candidateBound" in overflowVecRes).toBe(false);
    expect(formatSearchMarkdown(overflowVecRes)).toContain(
      "Results capped at 500 walkable match(es) (additional unverified candidates may exist beyond scan cap)",
    );

    // 12a. History-only tag vs unused tag without `--history` under 501 active vectors:
    //      MUST short-circuit before FTS & vector (vectorUsed: false, resultsCapped omitted)
    //      with byte-identical JSON and Markdown!
    const histOnlySearch = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "zqr6hist",
      about: "service:r6-history-only",
    });
    const unusedTagSearch = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "zqr6hist",
      about: "service:r6-unused-ctrl",
    });
    expect(histOnlySearch.items).toEqual([]);
    expect(histOnlySearch.vectorUsed).toBe(false);
    expect(unusedTagSearch.vectorUsed).toBe(false);
    expect("resultsCapped" in histOnlySearch).toBe(false);
    expect("resultsCapped" in unusedTagSearch).toBe(false);
    expect(
      JSON.stringify(histOnlySearch).replaceAll("service:r6-history-only", "service:r6-unused-ctrl"),
    ).toBe(JSON.stringify(unusedTagSearch));
    expect(
      formatSearchMarkdown(histOnlySearch).replaceAll("service:r6-history-only", "service:r6-unused-ctrl"),
    ).toBe(formatSearchMarkdown(unusedTagSearch));

    // With explicit `--history`, association IDs still return the superseded record
    const histExplicit = await vecEngine.sea.search({
      actor: human,
      viewerRealmId: vecRoot.id,
      query: "zqr6hist",
      about: "service:r6-history-only",
      history: true,
    });
    expect(histExplicit.items.map((i) => i.id)).toEqual([histTagged.id]);

    // 12b. Fullwidth slash prose (`发布说明：api/v1／上线记录`) matches & highlights `api/v1`,
    //      while fullwidth path continuation (`api/v1／health`, `prefix／api/v1`) stays strictly isolated.
    const slashEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v097-r6-slash-cjk-"),
      enableVector: false,
    });
    openEngines.push(slashEngine);
    const { rootRealm: slashRoot } = slashEngine.ledger.createOrg({
      name: "SlashCjkOrg",
      policy: "open",
    });
    const recProseSlash = await slashEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: slashRoot.id,
      kind: "finding",
      title: "发布说明：api/v1／上线记录",
      payload: { body: "灰度验证通过：api/v1／上线记录" },
    });
    const recLongerRight = await slashEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: slashRoot.id,
      kind: "finding",
      title: "健康检查：api/v1／health",
      payload: { body: "探针路径 api/v1／health" },
    });
    const recLongerLeft = await slashEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: slashRoot.id,
      kind: "finding",
      title: "前缀路径：prefix／api/v1",
      payload: { body: "转发规则 prefix／api/v1" },
    });

    const apiSearch = await slashEngine.sea.search({
      actor: human,
      viewerRealmId: slashRoot.id,
      query: "api/v1",
      limit: 10,
    });
    expect(apiSearch.items.map((i) => i.id)).toEqual([recProseSlash.id]);
    expect(apiSearch.items.some((i) => i.id === recLongerRight.id)).toBe(false);
    expect(apiSearch.items.some((i) => i.id === recLongerLeft.id)).toBe(false);

    // Highlight fold map matches exact `api/v1` slice inside `发布说明：api/v1／上线记录` and rejects `api/v1／health`
    const apiConcept = parseSearchQuery("api/v1").concepts[0]!;
    const proseText = "发布说明：api/v1／上线记录";
    const fmProse = buildDiacriticFoldMap(proseText);
    const mProse = apiConcept.matchRegex!.exec(fmProse.folded);
    expect(mProse).not.toBeNull();
    expect(
      proseText.slice(
        fmProse.startMap[mProse!.index]!,
        fmProse.endMap[mProse!.index + mProse![0].length - 1]!,
      ),
    ).toBe("api/v1");
    expect(apiConcept.matchRegex!.test(buildDiacriticFoldMap("发布说明：api/v1／health").folded)).toBe(false);
    expect(apiConcept.matchRegex!.test(buildDiacriticFoldMap("发布说明：prefix／api/v1").folded)).toBe(false);
  });
});
