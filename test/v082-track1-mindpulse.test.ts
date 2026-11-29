import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  effectiveWriteScope,
  MAX_TRAIL_ITEMS,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  startMindServer,
  type MindServerHandle,
  type Principal,
  type PulseListResult,
} from "../src/index.js";

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function httpGetNoRedirect(
  urlStr: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
  });
}

async function mintCookiePair(
  serverUrl: string,
  bearerToken: string,
): Promise<string> {
  const mintResp = await fetch(`${serverUrl}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
  expect(mintResp.status).toBe(200);
  const { loginUrl } = (await mintResp.json()) as { loginUrl: string };
  const authResp = await httpGetNoRedirect(loginUrl, {
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
  });
  expect(authResp.status).toBe(302);
  const rawSetCookie = authResp.headers["set-cookie"];
  const setCookie = Array.isArray(rawSetCookie)
    ? (rawSetCookie[0] ?? "")
    : (rawSetCookie ?? "");
  return setCookie.split(";")[0]!;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.2 Track 1 C1 — Pulse unified resolveWriteAccess & shared effectiveWriteScope downgrade", () => {
  it("C1.1 subtree agent accepts child realm write/observe & declare(200), while rejecting @mount, ancestor, sibling, and self-token descendant", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c1-subtree-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });

    const ops = await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    const opsSub = await admin.createRealm({
      parentRef: "/ops",
      slug: "sub",
      name: "Ops Sub",
      scope: "Include: ops sub.",
    });
    await admin.createRealm({
      parentRef: "/ops",
      slug: "other",
      name: "Ops Other",
      scope: "Include: ops other.",
    });
    const ext = await admin.createRealm({
      parentRef: "/",
      slug: "external",
      name: "External",
      scope: "Include: external.",
    });
    const mountedLeaf = await admin.createRealm({
      parentRef: "/external",
      slug: "shared",
      name: "Shared",
      scope: "Include: shared.",
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.mountRealm({
      viewerRef: "/ops",
      targetRef: "/external/shared",
      scope: "ledger",
    });

    const rootEntry = await admin.write({
      in: "/",
      kind: "finding",
      title: "ROOT_ANCESTOR_FINDING_C1",
      body: "Root ancestor note.",
    });
    const mountedTok = await admin.createToken({
      actorId: "mounted-writer",
      actorKind: "agent",
      boundRealmRef: "/external/shared",
    });
    const mountedSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: mountedTok.token,
    });
    const mountedEntry = await mountedSurf.write({
      in: "/external/shared",
      kind: "finding",
      title: "MOUNTED_LEAF_SECRET_C1",
      body: "Mounted leaf content.",
    });

    const subtreeTok = await admin.createToken({
      actorId: "ops-subtree-agent",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const selfTok = await admin.createToken({
      actorId: "ops-self-agent",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "self",
    });

    // 1. Subtree agent writing in child realm /ops/sub MUST get passive activity accepted on /ops/sub
    const subtreeSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: subtreeTok.token,
      sessionId: "subtree-writer",
      clientHint: "codex",
    });
    const childWrite = await subtreeSurf.write({
      in: "/ops/sub",
      kind: "finding",
      title: "Subtree child deployment check",
      body: "Verified child realm write.",
      about: ["service:billing"],
    });
    expect(childWrite.record.realmId).toBe(opsSub.id);

    const listAfterWrite = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const writerRow = listAfterWrite.pulses.find(
      (p) => p.actorId === "ops-subtree-agent" && p.sessionTag === "subtree-writer",
    );
    expect(writerRow).toBeDefined();
    expect(writerRow!.realmPath).toBe("/ops/sub");
    expect(writerRow!.activity).toContain("Subtree child deployment check");
    expect(writerRow!.keys).toContain("service:billing");
    expect(writerRow!.mode).toBe("working");

    // 2. Subtree agent explicit POST /v1/pulse declare in child realm /ops/sub returns 200
    const declChild = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "subtree-decl",
        realmRef: "/ops/sub",
        note: "Declared in child realm",
      }),
    });
    expect(declChild.status).toBe(200);
    const declChildJson = (await declChild.json()) as { realmPath: string; note: string };
    expect(declChildJson.realmPath).toBe("/ops/sub");
    expect(declChildJson.note).toBe("Declared in child realm");

    // 3. Subtree agent MUST be rejected (403) when declaring in ancestor (/), @mount, or sibling (/external)
    for (const badRef of ["/", "@mounted/shared"]) {
      const res = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${subtreeTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sessionId: "subtree-bad", realmRef: badRef }),
      });
      expect(res.status).toBe(403);
    }
    // Sibling /external is invisible -> 404 (not_found), never 200
    const declSibling = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${subtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "subtree-bad", realmRef: ext.path }),
    });
    expect([403, 404]).toContain(declSibling.status);

    // 4. Subtree agent passively reading ancestor (/) or @mount MUST NOT record into those realms
    const subtreeReader = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: subtreeTok.token,
      sessionId: "subtree-reader",
      clientHint: "codex",
    });
    await subtreeReader.show({ ref: rootEntry.record.id });
    await subtreeReader.show({ ref: mountedEntry.record.id });

    const listAfterReads = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const readerRow = listAfterReads.pulses.find(
      (p) => p.actorId === "ops-subtree-agent" && p.sessionTag === "subtree-reader",
    );
    expect(readerRow).toBeDefined();
    expect(readerRow!.realmId).toBe(ops.id);
    expect(readerRow!.realmId).not.toBe(mountedLeaf.id);
    expect(JSON.stringify(readerRow)).not.toContain("ROOT_ANCESTOR_FINDING_C1");
    expect(JSON.stringify(readerRow)).not.toContain("MOUNTED_LEAF_SECRET_C1");

    // 5. Self-token bound to /ops MUST be rejected (403) on child declare & MUST NOT record child observe
    const selfDeclChild = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${selfTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "self-bad", realmRef: "/ops/sub" }),
    });
    expect(selfDeclChild.status).toBe(403);

    const selfSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: selfTok.token,
      sessionId: "self-reader",
      clientHint: "codex",
    });
    await selfSurf.show({ ref: childWrite.record.id });

    const listAfterSelf = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const selfRow = listAfterSelf.pulses.find(
      (p) => p.actorId === "ops-self-agent" && p.sessionTag === "self-reader",
    );
    expect(selfRow).toBeDefined();
    expect(selfRow!.realmId).toBe(ops.id);
    expect(JSON.stringify(selfRow)).not.toContain("Subtree child deployment check");

    await mountedSurf.close();
    await subtreeSurf.close();
    await subtreeReader.close();
    await selfSurf.close();
    await admin.close();
  });

  it("C1.2 Cookie session ALWAYS downgrades writeScope subtree -> self in both HTTP declare/observe and direct MindPulseStore calls", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c1-cookie-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    const ops = await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    const opsSub = await admin.createRealm({
      parentRef: "/ops",
      slug: "sub",
      name: "Ops Sub",
      scope: "Include: ops sub.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    // Create a subtree human Bearer token on /ops, seed an entry in /ops/sub, then exchange for Cookie
    const opsHumanTok = await admin.createToken({
      actorId: "ops-lead",
      actorKind: "human",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const opsHumanSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsHumanTok.token,
    });
    const subEntry = await opsHumanSurf.write({
      in: "/ops/sub",
      kind: "finding",
      title: "SUB_ONLY_COOKIE_GUARD_C1",
      body: "Child finding.",
    });

    const cookiePair = await mintCookiePair(srv.url, opsHumanTok.token);

    // HTTP Cookie declare on /ops/sub MUST return 403 (downgraded to self)
    const cookieDeclSub = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "cookie-sess", realmRef: "/ops/sub" }),
    });
    expect(cookieDeclSub.status).toBe(403);

    // HTTP Cookie declare on bound /ops succeeds (200)
    const cookieDeclSelf = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "cookie-sess", realmRef: "/ops" }),
    });
    expect(cookieDeclSelf.status).toBe(200);

    // Direct defense-in-depth test: even if a Cookie Principal object still carries writeScope: "subtree",
    // effectiveWriteScope() downgrades it to "self" and MindPulseStore rejects child declare & observe!
    const forgedCookiePrincipal: Principal = {
      tokenId: opsHumanTok.record.id,
      orgId: srv.orgId,
      actor: { id: "ops-lead", kind: "human" },
      boundRealmId: ops.id,
      boundSource: "cookie",
      authKind: "cookie",
      writeScope: "subtree",
    };
    expect(effectiveWriteScope(forgedCookiePrincipal)).toBe("self");

    const store = new MindPulseStore();
    expect(() =>
      store.declare({
        db: srv.engine.db,
        principal: forgedCookiePrincipal,
        sessionId: "forged-cookie-decl",
        realmRef: "/ops/sub",
      }),
    ).toThrow(/read-only realm/i);

    store.observe({
      db: srv.engine.db,
      principal: forgedCookiePrincipal,
      sessionTag: "forged-cookie-obs",
      realmId: opsSub.id,
      activity: `reading "${subEntry.record.title}"`,
      keys: ["service:secret-sub"],
    });
    const visible = store.listVisible({
      db: srv.engine.db,
      principal: forgedCookiePrincipal,
    });
    const obsRow = visible.find((p) => p.sessionTag === "forged-cookie-obs");
    expect(obsRow).toBeDefined();
    expect(obsRow!.realmId).toBe(ops.id);
    expect(obsRow!.activity).toBeNull();
    expect(obsRow!.keys).toEqual([]);
    expect(JSON.stringify(obsRow)).not.toContain("SUB_ONLY_COOKIE_GUARD_C1");
    expect(JSON.stringify(obsRow)).not.toContain("service:secret-sub");

    await opsHumanSurf.close();
    await admin.close();
  });
});

describe("v0.8.2 Track 1 C2 — Home Realm, Provenanced 5-item Trail, Pinned lastWrite, Per-Viewer Filtering & Snapshot v2", () => {
  it("C2.1 Sibling-realm viewer GET /v1/pulse JSON (incl. inFlight, trail, lastWrite) contains ZERO child-realm titles, object names, keys, or notes even after parent observe", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c2-privacy-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    await admin.createRealm({
      parentRef: "/ops",
      slug: "sub",
      name: "Ops Sub",
      scope: "Include: ops sub.",
    });
    await admin.createRealm({
      parentRef: "/ops",
      slug: "other",
      name: "Ops Other",
      scope: "Include: ops other.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const opsSubtreeTok = await admin.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const otherTok = await admin.createToken({
      actorId: "other-viewer",
      actorKind: "agent",
      boundRealmRef: "/ops/other",
    });

    const opsAgent = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsSubtreeTok.token,
      sessionId: "sub-work-sess",
      clientHint: "codex",
    });

    // Seed an object in /ops/sub and an entry in /ops
    await opsAgent.createObject({
      in: "/ops/sub",
      kind: "service",
      name: "sub-secret-vault",
    });
    const parentEntry = await opsAgent.write({
      in: "/ops",
      kind: "finding",
      title: "SHARED_PARENT_NOTICE",
      body: "Visible in /ops.",
    });

    // Declare home realm = /ops/sub with secret child note, focus, and linear key
    const declRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsSubtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "sub-work-sess",
        realmRef: "/ops/sub",
        focus: ["service:sub-secret-vault"],
        keys: ["SUB-901"],
        note: "CHILD_SECRET_NOTE_ONLY_FOR_SUB",
        mode: "working",
      }),
    });
    expect(declRes.status).toBe(200);

    // Perform substantive write & read inside /ops/sub
    await opsAgent.write({
      in: "/ops/sub",
      kind: "finding",
      title: "CHILD_ONLY_TITLE_XYZ",
      body: "Private child details.",
      about: ["service:sub-secret-vault"],
    });
    await opsAgent.show({ ref: "/ops/sub/service:sub-secret-vault" });

    // Now passively observe in parent /ops (which sibling /ops/other CAN read!)
    await opsAgent.show({ ref: parentEntry.record.id });
    await opsAgent.show({ ref: "/ops" });

    // Sibling /ops/other queries GET /v1/pulse -> MUST contain ZERO child-realm data anywhere!
    const siblingRes = await fetch(`${srv.url}/v1/pulse?match=SUB-901`, {
      headers: { Authorization: `Bearer ${otherTok.token}` },
    });
    expect(siblingRes.status).toBe(200);
    const siblingJson = (await siblingRes.json()) as PulseListResult;
    const siblingRaw = JSON.stringify(siblingJson);

    expect(siblingRaw).not.toContain("CHILD_SECRET_NOTE_ONLY_FOR_SUB");
    expect(siblingRaw).not.toContain("CHILD_ONLY_TITLE_XYZ");
    expect(siblingRaw).not.toContain("sub-secret-vault");
    expect(siblingRaw).not.toContain("SUB-901");
    expect(siblingRaw).not.toContain("/ops/sub");

    // Sibling CAN see the session's /ops trail action, anchored to /ops (homeRealmId hidden!)
    const siblingRow = siblingJson.pulses.find(
      (p) => p.actorId === "ops-agent" && p.sessionTag === "sub-work-sess",
    );
    expect(siblingRow).toBeDefined();
    expect(siblingRow!.realmPath).toBe("/ops");
    expect(siblingRow!.note).toBeNull();
    expect(siblingRow!.focus).toEqual([]);
    expect(siblingRow!.lastWrite).toBeNull();
    expect(siblingRow!.trail.every((t) => t.realmPath === "/ops")).toBe(true);
    expect(siblingRow!.trail.some((t) => t.summary.includes("SHARED_PARENT_NOTICE"))).toBe(true);

    // Meanwhile admin (who CAN read /ops/sub) sees full trail, pinned child lastWrite, note, focus, and inFlight keys!
    const adminRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    const adminJson = (await adminRes.json()) as PulseListResult;
    const adminRow = adminJson.pulses.find(
      (p) => p.actorId === "ops-agent" && p.sessionTag === "sub-work-sess",
    );
    expect(adminRow).toBeDefined();
    expect(adminRow!.note).toBe("CHILD_SECRET_NOTE_ONLY_FOR_SUB");
    expect(adminRow!.focus).toEqual(["service:sub-secret-vault"]);
    expect(adminRow!.lastWrite?.summary).toContain("CHILD_ONLY_TITLE_XYZ");
    expect(adminRow!.lastWrite?.realmPath).toBe("/ops/sub");
    expect(adminRow!.trail.length).toBeLessThanOrEqual(MAX_TRAIL_ITEMS);
    expect(adminJson.inFlight.some((g) => g.key === "work:linear:SUB-901")).toBe(true);
    expect(adminJson.inFlight.some((g) => g.key === "service:sub-secret-vault")).toBe(true);

    await opsAgent.close();
    await admin.close();
  });

  it("C2.2 Pinned lastWrite survives 6 navigations AND 6 substantive reads; 20-min-later ls never freshens lastActionAt or outranks genuinely active peers", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c2-trail-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    const ops = await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    const agentTok = await admin.createToken({
      actorId: "worker",
      actorKind: "agent",
      boundRealmRef: "/ops",
    });
    const worker = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: agentTok.token,
      sessionId: "pin-test",
      clientHint: "codex",
    });

    // Write once, then perform 6 navigations (tree, ls, show /ops x2)
    const written = await worker.write({
      in: "/ops",
      kind: "decision",
      title: "Pinned write decision",
      body: "Must not be evicted by navigation.",
      about: ["service:api"],
    });
    await worker.tree();
    await worker.ls({ ref: "/ops" });
    await worker.show({ ref: "/ops" });
    await worker.tree({ ref: "/ops" });
    await worker.ls({ ref: "/ops" });
    await worker.show({ ref: "/ops" });

    const afterNav = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const pinRow1 = afterNav.pulses.find((p) => p.sessionTag === "pin-test")!;
    expect(pinRow1.trail.length).toBe(1);
    expect(pinRow1.lastWrite?.summary).toContain("Pinned write decision");
    expect(pinRow1.lastWrite?.kind).toBe("write");
    expect(pinRow1.activity).toContain("Pinned write decision");

    // Perform 6 substantive reads (pushes the write out of 5-item trail, but lastWrite MUST stay pinned!)
    for (let i = 0; i < 6; i += 1) {
      await worker.show({ ref: written.record.id });
    }
    const afterReads = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const pinRow2 = afterReads.pulses.find((p) => p.sessionTag === "pin-test")!;
    expect(pinRow2.trail.length).toBe(MAX_TRAIL_ITEMS);
    expect(pinRow2.trail.every((t) => t.kind === "read")).toBe(true);
    expect(pinRow2.lastWrite).not.toBeNull();
    expect(pinRow2.lastWrite!.summary).toContain("Pinned write decision");
    expect(pinRow2.keys).toContain("service:api");

    // Deterministic clock test: action at t=0, ls at t=+20m -> lastActionAt stays t=0 and ranks behind peer active at t=+10m
    const store = new MindPulseStore();
    const t0 = 1_750_000_000_000;
    const pA: Principal = {
      tokenId: "tok_a",
      orgId: srv.orgId,
      actor: { id: "stale-browser", kind: "agent" },
      boundRealmId: ops.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const pB: Principal = {
      tokenId: "tok_b",
      orgId: srv.orgId,
      actor: { id: "fresh-worker", kind: "agent" },
      boundRealmId: ops.id,
      boundSource: "token",
      authKind: "bearer",
    };

    // Session A writes at t=0
    store.observe({
      db: srv.engine.db,
      principal: pA,
      sessionTag: "sess-a",
      realmId: ops.id,
      actionKind: "write",
      activity: 'wrote finding: "Old action"',
      mode: "working",
      nowMs: t0,
    });
    // Session B writes at t=+10m
    store.observe({
      db: srv.engine.db,
      principal: pB,
      sessionTag: "sess-b",
      realmId: ops.id,
      actionKind: "write",
      activity: 'wrote finding: "Fresh action"',
      mode: "working",
      nowMs: t0 + 10 * 60_000,
    });
    // Session A runs navigation-only `ls` at t=+20m
    store.observe({
      db: srv.engine.db,
      principal: pA,
      sessionTag: "sess-a",
      nowMs: t0 + 20 * 60_000,
    });

    const listed = store.listVisible({
      db: srv.engine.db,
      principal: pA,
      nowMs: t0 + 20 * 60_000,
    });
    const rowA = listed.find((p) => p.sessionTag === "sess-a")!;
    const rowB = listed.find((p) => p.sessionTag === "sess-b")!;
    expect(rowA.lastActionAt).toBe(new Date(t0).toISOString());
    expect(rowA.lastSeenAt).toBe(new Date(t0 + 20 * 60_000).toISOString());
    expect(rowB.lastActionAt).toBe(new Date(t0 + 10 * 60_000).toISOString());
    // Session B (lastActionAt = t+10m) MUST rank ahead of Session A (lastActionAt = t0, even though lastSeenAt = t+20m)!
    expect(listed[0]!.sessionTag).toBe("sess-b");
    expect(listed[1]!.sessionTag).toBe("sess-a");

    await worker.close();
    await admin.close();
  });

  it("C2.3 Snapshot v1 is cleanly discarded and snapshot v2 round-trips homeRealmId, trail, lastWrite, note, focus, declaredKeys, declaredAt", async () => {
    const dir = makeTempDir("meru-v082-c2-snap-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    const ops = await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    const opsSub = await admin.createRealm({
      parentRef: "/ops",
      slug: "sub",
      name: "Ops Sub",
      scope: "Include: ops sub.",
    });

    const principal: Principal = {
      tokenId: "tok_snap",
      orgId: srv.orgId,
      actor: { id: "snap-bot", kind: "agent" },
      boundRealmId: ops.id,
      boundSource: "token",
      authKind: "bearer",
      writeScope: "subtree",
    };

    const snapPath = path.join(dir, "custom-pulse-snapshot.json");
    const t0 = 1_750_000_000_000;

    // 1. Legacy v1 snapshot is discarded cleanly without throwing
    fs.writeFileSync(
      snapPath,
      JSON.stringify({
        version: 1,
        savedAt: new Date(t0).toISOString(),
        entries: [
          {
            compositeKey: "legacy",
            principalNamespace: "legacy",
            sessionTag: "old",
            parentSessionTag: null,
            orgId: srv.orgId,
            realmId: ops.id,
            actorId: "old-bot",
            actorKind: "agent",
            clientHint: null,
            focus: [],
            keys: [],
            note: "legacy v1",
            activity: null,
            mode: "observing",
            source: "declared",
            turnPhase: "none",
            turnEndedMs: null,
            heartbeat: true,
            lastSeenMs: t0,
          },
        ],
      }),
      "utf8",
    );
    const loaderV1 = new MindPulseStore();
    expect(loaderV1.loadSnapshot(snapPath, t0 + 1000)).toBe(0);
    expect(loaderV1.size()).toBe(0);

    // 2. Snapshot v2 saves and restores homeRealmId, trail, lastWrite, note, focus, declaredKeys, declaredAt
    const store1 = new MindPulseStore();
    store1.declare({
      db: srv.engine.db,
      principal,
      sessionId: "snap-sess",
      realmRef: "/ops",
      focus: ["service:billing"],
      keys: ["ENG-404"],
      note: "Holding home intent",
      mode: "working",
      event: "turn_end",
      nowMs: t0,
    });
    store1.observe({
      db: srv.engine.db,
      principal,
      sessionTag: "snap-sess",
      realmId: opsSub.id,
      actionKind: "write",
      activity: 'wrote finding: "Child snapshot write"',
      keys: ["service:worker"],
      targetRef: "rec_123",
      mode: "working",
      nowMs: t0 + 5_000,
    });
    store1.observe({
      db: srv.engine.db,
      principal,
      sessionTag: "snap-sess",
      realmId: ops.id,
      actionKind: "read",
      activity: 'reading "Parent overview"',
      nowMs: t0 + 10_000,
    });

    store1.saveSnapshot(snapPath, t0 + 15_000);
    const savedRaw = JSON.parse(fs.readFileSync(snapPath, "utf8")) as {
      version: number;
    };
    expect(savedRaw.version).toBe(PULSE_SNAPSHOT_VERSION);
    expect(savedRaw.version).toBe(2);

    const store2 = new MindPulseStore();
    expect(store2.loadSnapshot(snapPath, t0 + 20_000)).toBe(1);
    const restored = store2.listVisible({
      db: srv.engine.db,
      principal,
      nowMs: t0 + 20_000,
    });
    expect(restored.length).toBe(1);
    const r = restored[0]!;
    expect(r.note).toBe("Holding home intent");
    expect(r.focus).toEqual(["service:billing"]);
    expect(r.keys).toContain("work:linear:ENG-404");
    expect(r.keys).toContain("service:billing");
    expect(r.keys).toContain("service:worker");
    expect(r.trail.length).toBe(2);
    expect(r.trail[0]!.summary).toBe('reading "Parent overview"');
    expect(r.trail[0]!.realmPath).toBe("/ops");
    expect(r.trail[1]!.summary).toBe('wrote finding: "Child snapshot write"');
    expect(r.trail[1]!.realmPath).toBe("/ops/sub");
    expect(r.lastWrite?.summary).toBe('wrote finding: "Child snapshot write"');
    expect(r.lastWrite?.targetRef).toBe("rec_123");
    expect(r.lastActionAt).toBe(new Date(t0 + 10_000).toISOString());

    await admin.close();
  });
});
