import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalMindSurface,
  MERU_MIND_VERSION,
  startMindServer,
  type Actor,
  type MindServerHandle,
} from "../src/index.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";
import { PULSE_SNAPSHOT_VERSION } from "../src/server/pulse.js";
import {
  CLIENT_JS_SOURCE,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
} from "../src/server/ui-assets.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const humanAdmin: Actor = { id: "root-admin", kind: "human", role: "admin" };

function makeTempDir(prefix = "meru-v0815-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start === -1) {
    throw new Error(`Marker not found: ${marker}`);
  }
  const braceStart = source.indexOf("{", start);
  if (braceStart === -1) {
    throw new Error(`Opening brace not found for: ${marker}`);
  }
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unclosed block for: ${marker}`);
}

describe("v0.8.15 — Studio Elastic Tab Motion, Slide-Up Pulse Drawer & Zero-Oracle Actor Activity History", () => {
  it("1. GET /v1/actors/activity enforces all 7 invariants: syntax validation, show-subset, tree/mount isolation, secret/redacted exclusion, zero existence oracle, zero counts, visible-only cursors & zero pulse emission", async () => {
    const homeDir = makeTempDir("meru-v0815-activity-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db
      .listRealms()
      .find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAdmin,
      orgId: org.id,
      policy: "tree",
    });

    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "beta",
      name: "Beta",
    });
    const gamma = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "gamma",
      name: "Gamma",
    });
    const gammaLeaf = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: gamma.id,
      slug: "mounted-leaf",
      name: "Mounted Leaf",
    });

    // Mount gammaLeaf onto alpha with LEDGER-ONLY scope (no seabed!)
    srv.engine.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmId: gammaLeaf.id,
      scope: "ledger",
    });

    // Register actors with display names
    srv.engine.db.upsertActor({
      orgId: org.id,
      actorId: "bot-alice",
      role: "member",
      displayName: "Alice Agent",
    });
    srv.engine.db.upsertActor({
      orgId: org.id,
      actorId: "hidden-bob",
      role: "member",
      displayName: "Secret Bob",
    });

    const makeSurface = (boundRealmId: string, actor: Actor) =>
      new LocalMindSurface({
        engine: srv.engine,
        principal: {
          tokenId: null,
          orgId: org.id,
          boundRealmId,
          boundSource: "test",
          authKind: "local",
          actor,
          writeScope: "self",
        },
        ownsEngine: false,
      });

    const alphaBotSurface = makeSurface(alpha.id, {
      id: "bot-alice",
      kind: "agent",
      displayName: "Alice Agent",
    });
    const betaBotSurface = makeSurface(beta.id, {
      id: "bot-alice",
      kind: "agent",
      displayName: "Alice Agent",
    });
    const betaHiddenBobSurface = makeSurface(beta.id, {
      id: "hidden-bob",
      kind: "human",
      displayName: "Secret Bob",
    });
    const mountedSurface = makeSurface(gammaLeaf.id, {
      id: "bot-alice",
      kind: "agent",
      displayName: "Alice Agent",
    });
    const alphaHumanSurface = makeSurface(alpha.id, {
      id: "alpha-admin",
      kind: "human",
      role: "admin",
    });

    // Create objects in visible alpha and hidden beta
    await alphaBotSurface.createObject({
      in: "/alpha",
      kind: "service",
      name: "visible-svc",
    });
    const hiddenBetaCreated = await betaBotSurface.createObject({
      in: "/beta",
      kind: "service",
      name: "hidden-svc",
    });

    // Populate diverse activity for bot-alice
    const w1 = await alphaBotSurface.write({
      in: "/alpha",
      kind: "finding",
      title: "Alpha finding v1",
      body: "Initial benchmark numbers for visible-svc.",
      about: ["service:visible-svc"],
    });
    const w2 = await alphaBotSurface.write({
      in: "/alpha",
      kind: "decision",
      title: "Alpha decision v2",
      body: "Superseding v1 with settled rollout threshold.",
      supersedes: [w1.record.id],
      about: ["service:visible-svc"],
    });
    const wRedacted = await alphaBotSurface.write({
      in: "/alpha",
      kind: "finding",
      title: "Redacted draft",
      body: "Should disappear from activity after redaction.",
      about: ["none"],
    });
    await alphaHumanSurface.redact({
      entryId: wRedacted.record.id,
      reason: "test compliance",
    });
    const wSecret = await alphaBotSurface.write({
      in: "/alpha",
      kind: "finding",
      title: "Sealed secret record",
      body: "Never visible on activity timeline.",
      sensitivity: "secret",
      about: ["none"],
    });
    const seaVisible = await alphaBotSurface.rawAdd({
      in: "/alpha",
      kind: "evidence",
      text: "Visible raw evidence in alpha seabed.",
    });
    const seaSecret = await alphaBotSurface.rawAdd({
      in: "/alpha",
      kind: "evidence",
      text: "Secret raw evidence in alpha seabed.",
      sensitivity: "secret",
    });

    // Mounted realm (ledger-only mount onto alpha): record IS visible with @mounted path; seabed is NOT visible!
    const wMounted = await mountedSurface.write({
      in: "/gamma/mounted-leaf",
      kind: "finding",
      title: "Mounted leaf finding",
      body: "Visible through ledger mount with sanitized @mounted path.",
      about: ["none"],
    });
    const seaMounted = await mountedSurface.rawAdd({
      in: "/gamma/mounted-leaf",
      kind: "message",
      text: "Mounted leaf seabed message must NOT leak on ledger-only mount.",
    });

    // Hidden sibling /beta writes by bot-alice and hidden-bob
    const wBetaAlice = await betaBotSurface.write({
      in: "/beta",
      kind: "finding",
      title: "Hidden beta finding",
      body: "Must never appear to alpha viewer.",
      about: ["service:hidden-svc"],
    });
    await betaHiddenBobSurface.write({
      in: "/beta",
      kind: "decision",
      title: "Beta private decision by hidden-bob",
      body: "Must never reveal hidden-bob exists to alpha viewer.",
      about: ["service:hidden-svc"],
    });

    // Link hidden beta object to visible alpha record directly in DB to verify `about` filtering!
    srv.engine.db.insertEntryObject({
      orgId: org.id,
      entryId: w2.record.id,
      objectId: hiddenBetaCreated.object.id,
      createdAt: new Date().toISOString(),
    });

    // Mint alpha-scoped viewer token
    const alphaToken = srv.createToken({
      actorId: "alpha-viewer",
      actorKind: "human",
      boundRealmId: alpha.id,
      writeScope: "self",
    }).token;

    const api = async (urlPath: string, token = alphaToken) => {
      const res = await fetch(`${srv.url}${urlPath}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const text = await res.text();
      return {
        status: res.status,
        text,
        json: text ? JSON.parse(text) : null,
      };
    };

    // A. Strict syntax validation (400 on malformed actor / limit / kind / cursor, including ASCII+C1 controls, padded overlength & explicit blanks)
    expect((await api("/v1/actors/activity")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=%20%20")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bad%0Aid")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=%0Abot-alice")).status).toBe(400);
    expect((await api(`/v1/actors/activity?actor=${encodeURIComponent("\u0085bot-alice")}`)).status).toBe(400);
    expect((await api(`/v1/actors/activity?actor=${encodeURIComponent("bot-alice\u009f")}`)).status).toBe(400);
    expect((await api(`/v1/actors/activity?actor=${encodeURIComponent(`${" ".repeat(100)}${"a".repeat(4004)}`)}`)).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=%20")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=0")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=%0A10")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=51")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=50")).status).toBe(200);
    expect((await api("/v1/actors/activity?actor=bot-alice&limit=10abc")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&kind=")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&kind=%20")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&kind=bogus")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&kind=%0Afinding")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&cursor=")).status).toBe(400);
    expect((await api("/v1/actors/activity?actor=bot-alice&cursor=not-valid-base64!!!")).status).toBe(400);
    expect(
      (await api(`/v1/actors/activity?actor=bot-alice&cursor=${Buffer.from("{}").toString("base64url")}`)).status,
    ).toBe(400);
    expect(
      (
        await api(
          `/v1/actors/activity?actor=bot-alice&cursor=${Buffer.from(JSON.stringify({ c: "2026-01-01T00:00:00.000Z", i: "rec_1" })).toString("base64url")}`,
        )
      ).status,
    ).toBe(400);

    // B. Zero existence oracle: nonexistent actor vs hidden-bob (exists only in /beta) are byte-identical!
    const nonExistRes = await api("/v1/actors/activity?actor=nobody-at-all");
    const hiddenBobRes = await api("/v1/actors/activity?actor=hidden-bob");
    expect(nonExistRes.status).toBe(200);
    expect(hiddenBobRes.status).toBe(200);
    expect(nonExistRes.json).toEqual({
      actor: { id: "nobody-at-all", displayName: null, kind: null },
      items: [],
      nextCursor: null,
    });
    expect(hiddenBobRes.json).toEqual({
      actor: { id: "hidden-bob", displayName: null, kind: null },
      items: [],
      nextCursor: null,
    });
    expect(hiddenBobRes.text.replace('"hidden-bob"', '"nobody-at-all"')).toBe(
      nonExistRes.text,
    );

    // C. Paginated read for bot-alice across limit=2 pages
    const page1 = await api("/v1/actors/activity?actor=bot-alice&limit=2");
    expect(page1.status).toBe(200);
    expect(page1.json.actor).toEqual({
      id: "bot-alice",
      displayName: "Alice Agent",
      kind: "agent",
    });
    expect("total" in page1.json).toBe(false);
    expect("totalMatched" in page1.json).toBe(false);
    expect(page1.json.items).toHaveLength(2);
    expect(typeof page1.json.nextCursor).toBe("string");

    // Verify cursor encodes strictly the last returned visible row + v2 actor/kind binding!
    const decodedCursor = JSON.parse(
      Buffer.from(page1.json.nextCursor, "base64url").toString("utf8"),
    ) as { v: number; b: string; c: string; i: string };
    expect(decodedCursor.v).toBe(2);
    expect(typeof decodedCursor.b).toBe("string");
    expect(decodedCursor.b.length).toBe(32);
    expect(decodedCursor.c).toBe(page1.json.items[1].createdAt);
    expect(decodedCursor.i).toBe(page1.json.items[1].id);

    // Cross-actor, cross-filter, and tampered anchor cursor replay MUST be rejected with 400!
    expect(
      (
        await api(
          `/v1/actors/activity?actor=other-actor&limit=2&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await api(
          `/v1/actors/activity?actor=bot-alice&kind=finding&limit=2&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
        )
      ).status,
    ).toBe(400);
    const tamperedDateCursor = Buffer.from(
      JSON.stringify({ ...decodedCursor, c: "not-a-real-date" }),
      "utf8",
    ).toString("base64url");
    expect(
      (
        await api(
          `/v1/actors/activity?actor=bot-alice&limit=2&cursor=${encodeURIComponent(tamperedDateCursor)}`,
        )
      ).status,
    ).toBe(400);
    const tamperedIdCursor = Buffer.from(
      JSON.stringify({ ...decodedCursor, i: "rec_forged_anchor_id" }),
      "utf8",
    ).toString("base64url");
    expect(
      (
        await api(
          `/v1/actors/activity?actor=bot-alice&limit=2&cursor=${encodeURIComponent(tamperedIdCursor)}`,
        )
      ).status,
    ).toBe(400);
    const extraKeyCursor = Buffer.from(
      JSON.stringify({ ...decodedCursor, extra: 1 }),
      "utf8",
    ).toString("base64url");
    expect(
      (
        await api(
          `/v1/actors/activity?actor=bot-alice&limit=2&cursor=${encodeURIComponent(extraKeyCursor)}`,
        )
      ).status,
    ).toBe(400);
    const dupKeyCursor = Buffer.from(
      Buffer.from(page1.json.nextCursor, "base64url")
        .toString("utf8")
        .replace(/^\{/, '{"v":2,'),
      "utf8",
    ).toString("base64url");
    expect(
      (
        await api(
          `/v1/actors/activity?actor=bot-alice&limit=2&cursor=${encodeURIComponent(dupKeyCursor)}`,
        )
      ).status,
    ).toBe(400);

    // Server-side canonical kind filtering BEFORE pagination
    const rawOnly = await api("/v1/actors/activity?actor=bot-alice&kind=raw");
    expect(rawOnly.status).toBe(200);
    expect(rawOnly.json.items.map((x: { id: string }) => x.id)).toEqual([seaVisible.id]);
    expect(rawOnly.json.actor).toEqual({
      id: "bot-alice",
      displayName: "Alice Agent",
      kind: "agent",
    });
    const decisionOnly = await api("/v1/actors/activity?actor=bot-alice&kind=decision");
    expect(decisionOnly.status).toBe(200);
    expect(decisionOnly.json.items.map((x: { id: string }) => x.id)).toEqual([w2.record.id]);
    const findingOnly = await api("/v1/actors/activity?actor=bot-alice&kind=finding");
    expect(findingOnly.status).toBe(200);
    expect(new Set(findingOnly.json.items.map((x: { id: string }) => x.id))).toEqual(
      new Set([w1.record.id, wMounted.record.id]),
    );
    const emptyRuleKind = await api("/v1/actors/activity?actor=bot-alice&kind=rule");
    expect(emptyRuleKind.status).toBe(200);
    expect(emptyRuleKind.json.items).toEqual([]);
    expect(emptyRuleKind.json.actor.displayName).toBe("Alice Agent");
    // Hidden actor with kind filter still returns zero-oracle null metadata
    const hiddenBobFiltered = await api("/v1/actors/activity?actor=hidden-bob&kind=decision");
    expect(hiddenBobFiltered.status).toBe(200);
    expect(hiddenBobFiltered.json).toEqual({
      actor: { id: "hidden-bob", displayName: null, kind: null },
      items: [],
      nextCursor: null,
    });

    const page2 = await api(
      `/v1/actors/activity?actor=bot-alice&limit=2&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.json.items).toHaveLength(2);
    expect(page2.json.nextCursor).toBeNull();

    const allItems = [...page1.json.items, ...page2.json.items] as Array<{
      id: string;
      status: string;
      realmPath: string;
      about: string[];
      createdAt: string;
    }>;
    const allIds = allItems.map((x) => x.id);

    // Exact visible set: w1 (superseded), w2 (active), seaVisible, wMounted
    expect(new Set(allIds)).toEqual(
      new Set([w1.record.id, w2.record.id, seaVisible.id, wMounted.record.id]),
    );
    // Excluded: redacted, secret record, secret seabed, hidden sibling /beta, ledger-only mount seabed
    for (const forbidden of [
      wRedacted.record.id,
      wSecret.record.id,
      seaSecret.id,
      seaMounted.id,
      wBetaAlice.record.id,
    ]) {
      expect(allIds).not.toContain(forbidden);
    }

    // Sanitized @mounted path (zero /gamma leak!) & visible-only `about` (hidden-svc stripped!)
    const mountedItem = allItems.find((x) => x.id === wMounted.record.id)!;
    expect(mountedItem.realmPath).toBe("@mounted/mounted-leaf");
    expect(mountedItem.realmPath).not.toContain("gamma");

    const w2Item = allItems.find((x) => x.id === w2.record.id)!;
    expect(w2Item.about).toEqual(["service:visible-svc"]);
    expect(w2Item.about).not.toContain("service:hidden-svc");

    const w1Item = allItems.find((x) => x.id === w1.record.id)!;
    expect(w1Item.status).toBe("superseded");

    // D. Strict show-subset invariant: EVERY returned item succeeds via GET /v1/show with the SAME token!
    for (const item of allItems) {
      const showRes = await api(`/v1/show?ref=${encodeURIComponent(item.id)}`);
      expect(showRes.status, `show(${item.id}) must succeed`).toBe(200);
    }

    // E. Zero MindPulse telemetry emission AND zero SQLite writes (tokens.last_used_at stays NULL!) from GET /v1/actors/activity!
    const probeMinted = srv.createToken({
      actorId: "activity-probe-viewer",
      actorKind: "human",
      boundRealmId: alpha.id,
      writeScope: "self",
    });
    const probeToken = probeMinted.token;
    const probeRes = await api("/v1/actors/activity?actor=bot-alice", probeToken);
    expect(probeRes.status).toBe(200);
    // Verify tokens.last_used_at was NOT written by GET /v1/actors/activity
    const probeTokenRow = srv.engine.db.getToken(probeMinted.record.id);
    expect(probeTokenRow).not.toBeNull();
    expect(probeTokenRow?.lastUsedAt ?? null).toBeNull();
    const pulseRes = await api("/v1/pulse", probeToken);
    expect(pulseRes.status).toBe(200);
    const probePulses = (pulseRes.json.pulses as Array<{ actorId: string }>).filter(
      (p) => p.actorId === "activity-probe-viewer",
    );
    expect(probePulses).toEqual([]);

    // F. Long valid actor IDs (> 512 chars, e.g. long OIDC subjects accepted by tokens/write) work seamlessly
    const longActorId = `oidc-subject-${"a".repeat(513)}`;
    const longActorSurf = makeSurface(alpha.id, { id: longActorId, kind: "agent", role: "member" });
    const longRec = await longActorSurf.write({
      in: "/alpha",
      kind: "claim",
      title: "Long actor ID claim",
      body: "Verifying >128-char actor IDs remain queryable.",
      about: ["service:visible-svc"],
    });
    const longRes = await api(`/v1/actors/activity?actor=${encodeURIComponent(longActorId)}`);
    expect(longRes.status).toBe(200);
    expect(longRes.json.items.map((x: { id: string }) => x.id)).toContain(longRec.record.id);

    // G. Non-ASCII actor ID case-folding parity (`Équipe-Audit` <-> `équipe-audit`)
    const unicodeActorSurf = makeSurface(alpha.id, { id: "Équipe-Audit", kind: "agent", role: "member" });
    const unicodeRec = await unicodeActorSurf.write({
      in: "/alpha",
      kind: "finding",
      title: "Non-ASCII author record",
      body: "Verifies unicode_lower matches JS NFC lowercasing.",
      about: ["service:visible-svc"],
    });
    const uniUpper = await api(`/v1/actors/activity?actor=${encodeURIComponent("Équipe-Audit")}`);
    const uniLower = await api(`/v1/actors/activity?actor=${encodeURIComponent("équipe-audit")}`);
    expect(uniUpper.status).toBe(200);
    expect(uniLower.status).toBe(200);
    expect(uniUpper.json.items.map((x: { id: string }) => x.id)).toContain(unicodeRec.record.id);
    expect(uniLower.json.items.map((x: { id: string }) => x.id)).toContain(unicodeRec.record.id);

    // H. Same-named visible Objects across realms emit unambiguous qualified refs (zero hidden-object oracle!)
    // Create duplicate `service:dup-svc` in BOTH /alpha and mounted /gamma/mounted-leaf (both visible to alphaToken!)
    await alphaBotSurface.createObject({
      in: "/alpha",
      kind: "service",
      name: "dup-svc",
    });
    await mountedSurface.createObject({
      in: "/gamma/mounted-leaf",
      kind: "service",
      name: "dup-svc",
    });
    // Also create a HIDDEN duplicate of `service:visible-svc` in invisible /beta — must NOT qualify `service:visible-svc`!
    await betaBotSurface.createObject({
      in: "/beta",
      kind: "service",
      name: "visible-svc",
    });
    const dupRec = await unicodeActorSurf.write({
      in: "/alpha",
      kind: "decision",
      title: "Linked to qualified duplicate object",
      body: "Verifies duplicate visible object ref is realm-qualified.",
      about: ["/alpha/service:dup-svc"],
    });
    const dupActivity = await api(`/v1/actors/activity?actor=${encodeURIComponent("équipe-audit")}`);
    expect(dupActivity.status).toBe(200);
    const dupItem = (dupActivity.json.items as Array<{ id: string; about: string[] }>).find(
      (x) => x.id === dupRec.record.id,
    )!;
    expect(dupItem.about).toEqual(["/alpha/service:dup-svc"]);
    // Resolving the emitted about chip through /v1/show MUST succeed (200, not 400 ambiguous_ref)!
    const dupShow = await api(`/v1/show?ref=${encodeURIComponent(dupItem.about[0]!)}`);
    expect(dupShow.status).toBe(200);
    // And `service:visible-svc` MUST remain bare (hidden /beta duplicate must not leak existence via qualification!)
    const uniItem = (dupActivity.json.items as Array<{ id: string; about: string[] }>).find(
      (x) => x.id === unicodeRec.record.id,
    )!;
    expect(uniItem.about).toEqual(["service:visible-svc"]);

    // I. Disabled actor zero-oracle isolation: once disabled via POST /v1/actors/disable, returns byte-identical empty null-metadata payload as unknown actor!
    const adminToken = srv.createToken({
      actorId: "root-admin",
      actorKind: "human",
      role: "admin",
      boundRealmId: root.id,
      writeScope: "self",
    }).token;
    const disableHttpRes = await fetch(`${srv.url}/v1/actors/disable`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actorId: "bot-alice",
        reason: "test disable isolation",
      }),
    });
    expect(disableHttpRes.status).toBe(200);
    const disabledAliceRes = await api("/v1/actors/activity?actor=bot-alice");
    const disabledAliceUpperRes = await api("/v1/actors/activity?actor=BOT-ALICE");
    expect(disabledAliceRes.status).toBe(200);
    expect(disabledAliceRes.json).toEqual({
      actor: { id: "bot-alice", displayName: null, kind: null },
      items: [],
      nextCursor: null,
    });
    expect(disabledAliceRes.text.replace('"bot-alice"', '"nobody-at-all"')).toBe(
      nonExistRes.text,
    );
    expect(disabledAliceUpperRes.json).toEqual({
      actor: { id: "BOT-ALICE", displayName: null, kind: null },
      items: [],
      nextCursor: null,
    });
  });

  it("2. Studio UI motion, elastic tab ink-bar math, Pulse slide-up drawer & Actor Activity VM/DOM contracts", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(stdout).toContain("in sync");

    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/createElement\s*\(\s*["']select["']\s*\)/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    // Unified navEpoch architecture invariant: zero legacy fragmented navigation counters & strictly <= 1.5px SVG strokes
    expect(DEFAULT_SHELL_JS).not.toMatch(/\b(selectObjectSeq|openEntryReqSeq|actorActivitySeq|urlHydrateSeq)\b/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/makeSvg\([^)]*,\s*2\.\d+\s*\)/);
    expect(() => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, ""))).not.toThrow();

    expect(CLIENT_JS_SOURCE).toContain("actors:");
    expect(CLIENT_JS_SOURCE).toContain('"/v1/actors/activity"');

    for (const cssMarker of [
      ".tab-ink",
      "border-radius: 0;",
      ".tab-bar:not(.has-ink) .tab-btn.active::after",
      ".meru-view-enter",
      ".meru-tab-enter-right",
      ".meru-tab-enter-left",
      ".meru-view-fade",
      ".workspace-nav-progress",
      ".sidebar-body",
      ".presence-pane.is-drawer",
      ".presence-drawer-spacer",
      ".presence-drawer-btn",
      "rotate(180deg)",
      ".actor-page-canvas",
      ".actor-live-card",
      ".actor-history-row",
    ]) {
      expect(DEFAULT_SHELL_CSS, `missing CSS marker ${cssMarker}`).toContain(cssMarker);
    }

    for (const jsMarker of [
      "computeElasticTabInkKeyframes",
      "syncTabInkBar",
      "renderWithNav",
      "togglePresenceDrawer",
      'dataset.ui = "presence-drawer-toggle"',
      'dataset.ui = "tab-ink"',
      'dataset.ui = "center-actor-page"',
      "openActorActivityInCenter",
      "buildActorActivityPage",
      "updateActorLiveSectionInPlace",
      'sp.set("actor", activeActorId)',
    ]) {
      expect(DEFAULT_SHELL_JS, `missing JS marker ${jsMarker}`).toContain(jsMarker);
    }

    const motionBundle = [
      extractBlock(DEFAULT_SHELL_JS, "function computeElasticTabInkKeyframes("),
      extractBlock(DEFAULT_SHELL_JS, "function isReservedShellPath("),
      extractBlock(DEFAULT_SHELL_JS, "function normalizeRealmPathname("),
      extractBlock(DEFAULT_SHELL_JS, "function parseUrlState("),
      extractBlock(DEFAULT_SHELL_JS, "function buildUrlFromState("),
      "({ computeElasticTabInkKeyframes, parseUrlState, buildUrlFromState })",
    ].join("\n\n");

    const mockLocation = { pathname: "/eng", search: "?actor=bot-alice&entry=rec_42" };
    const mockState: Record<string, unknown> = {
      activeRealmPath: "/eng",
      activeTab: "entries",
      canvasSearch: { active: false, q: "" },
      selectedObject: null,
      previousObject: null,
      unfiledTriageOpen: false,
      actorActivity: { actorId: "bot-alice" },
      openEntry: { id: "rec_42" },
      readerView: "md",
    };

    const api = vm.runInNewContext(motionBundle, {
      window: { location: mockLocation },
      state: mockState,
      URLSearchParams,
      normalizeTabParam: (v: string) =>
        ["entries", "objects", "rules", "inbox", "unfiled"].includes(v) ? v : null,
      getEffectiveSearchScope: () => "all",
    }) as {
      computeElasticTabInkKeyframes: (
        fL: number,
        fW: number,
        tL: number,
        tW: number,
      ) => Array<{ transform: string; offset: number }>;
      parseUrlState: () => Record<string, unknown>;
      buildUrlFromState: () => string;
    };

    const parseTf = (tf: string) => {
      const m = /translateX\(([0-9.-]+)px\)\s+scaleX\(([0-9.-]+)\)/.exec(tf);
      expect(m, `unexpected transform: ${tf}`).not.toBeNull();
      return { x: Number(m![1]), w: Number(m![2]) };
    };

    // Moving right: from tab 0 (x=0, w=56) to tab 2 (x=156, w=72)
    const rightFrames = api.computeElasticTabInkKeyframes(0, 56, 156, 72);
    expect(rightFrames).toHaveLength(4);
    expect(parseTf(rightFrames[0]!.transform)).toEqual({ x: 0, w: 56 });
    const rightStretch = parseTf(rightFrames[1]!.transform);
    expect(rightStretch.w).toBeGreaterThan(150);
    const rightOver = parseTf(rightFrames[2]!.transform);
    expect(rightOver.x).toBeGreaterThan(156);
    expect(parseTf(rightFrames[3]!.transform)).toEqual({ x: 156, w: 72 });

    // Moving left (规矩 -> 记录): from tab 2 (x=156, w=72) to tab 0 (x=0, w=56)
    const leftFrames = api.computeElasticTabInkKeyframes(156, 72, 0, 56);
    expect(leftFrames).toHaveLength(4);
    expect(parseTf(leftFrames[0]!.transform)).toEqual({ x: 156, w: 72 });
    const leftStretch = parseTf(leftFrames[1]!.transform);
    expect(leftStretch.x).toBeLessThan(0);
    expect(leftStretch.w).toBeGreaterThan(150);
    const leftOver = parseTf(leftFrames[2]!.transform);
    expect(leftOver.x).toBeLessThan(0);
    expect(parseTf(leftFrames[3]!.transform)).toEqual({ x: 0, w: 56 });

    // URL round-trip: ?actor=bot-alice&entry=rec_42 coexists cleanly for Reader Back continuity!
    const parsed = api.parseUrlState();
    expect(parsed.actorId).toBe("bot-alice");
    expect(parsed.entryId).toBe("rec_42");
    expect(api.buildUrlFromState()).toBe("/eng?actor=bot-alice&entry=rec_42");
    mockState.openEntry = null;
    expect(api.buildUrlFromState()).toBe("/eng?actor=bot-alice");
  });

  it("3. Release hard-budget gate: Schema v17 (31 core tables, 37 core indexes, 0 sqlite_stat%), PULSE_SNAPSHOT_VERSION=3, MCP 7 tools <= 6000 chars, SKILL.md 25 lines, version 0.8.16 parity", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(3);

    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("0.8.16");
    expect(MERU_MIND_VERSION).toBe("0.8.16");
    expect(fs.readFileSync(path.resolve("src/version.ts"), "utf8")).toContain(
      'return "0.8.16"',
    );

    const homeDir = makeTempDir("meru-v0815-schema-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    const org = srv.engine.db.listOrgs()[0]!;
    await srv.close();

    const db = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      const migrations = db
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      expect(migrations.v).toBe(17);

      const coreTables = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
        )
        .all() as Array<{ name: string }>;
      const coreIndexes = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'`,
        )
        .all() as Array<{ name: string }>;
      const statTables = db
        .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`)
        .all();

      expect(coreTables.length).toBe(31);
      expect(coreIndexes.length).toBe(37);
      expect(statTables).toHaveLength(0);
    } finally {
      db.close();
    }

    const srv2 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv2);
    const root = srv2.engine.db
      .listRealms()
      .find((r) => r.orgId === org.id && r.parentId === null)!;
    const surface = new LocalMindSurface({
      engine: srv2.engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        boundRealmId: root.id,
        boundSource: "test",
        authKind: "local",
        actor: { id: "mcp-check", kind: "agent" },
      },
      ownsEngine: false,
    });
    const mcp = createSurfaceMcpServer(surface);
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await mcp.connect(t1);
    const client = new Client({ name: "v0815-gate", version: "1.0.0" });
    await client.connect(t2);
    const tools = (await client.listTools()).tools;
    await client.close();
    await mcp.close();
    expect(tools).toHaveLength(7);
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(6000);

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n");
    expect(skillLines).toHaveLength(25);
  });
});
