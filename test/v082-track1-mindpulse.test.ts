import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  effectiveWriteScope,
  MAX_NOTE_CHARS,
  MAX_TRAIL_ITEMS,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  sanitizePulseHeaderNote,
  sanitizePulseNoteText,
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

    // 4. Subtree agent passively reading ancestor (/) or @mount stays anchored to /ops;
    //    authorized Readers(R) ∩ Legal(/ops) (e.g. root admin) see the read trail & cursor,
    //    while unrelated sibling /external sees ZERO covert channel!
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
    expect(readerRow!.cursor?.realmId).toBe(mountedLeaf.id);
    expect(readerRow!.trail.some((t) => t.summary.includes("ROOT_ANCESTOR_FINDING_C1"))).toBe(true);
    expect(readerRow!.trail.some((t) => t.summary.includes("MOUNTED_LEAF_SECRET_C1"))).toBe(true);

    // Unrelated sibling /external/shared viewer MUST NOT see /ops agent (fails Legal(/ops))
    const mountedView = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${mountedTok.token}` },
      })
    ).json()) as PulseListResult;
    expect(
      mountedView.pulses.some((p) => p.actorId === "ops-subtree-agent"),
    ).toBe(false);
    expect(
      mountedView.pulses.some((p) => p.sessionTag === "subtree-reader"),
    ).toBe(false);

    // 5. Self-token bound to /ops MUST still be rejected (403) on child Bearer declare;
    //    passive read of /ops/sub keeps realmId anchored to /ops and stays hidden from /ops/other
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
    expect(selfRow!.cursor?.realmId).toBe(opsSub.id);

    const otherSiblingTok = await admin.createToken({
      actorId: "ops-other-viewer",
      actorKind: "agent",
      boundRealmRef: "/ops/other",
    });
    const otherSiblingRaw = await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${otherSiblingTok.token}` },
      })
    ).text();
    expect(otherSiblingRaw).not.toContain("Subtree child deployment check");
    expect(otherSiblingRaw).not.toContain("/ops/sub");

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

    // HTTP Cookie cursor-only POST on readable read-only child /ops/sub succeeds (200) with zero intent layer,
    // while actual Cookie write to /ops/sub still fails 403 (effectiveWriteScope stays downgraded to self)
    const cookieDeclSub = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "cookie-sess",
        realmRef: "/ops/sub",
        note: "should-be-stripped",
        mode: "working",
      }),
    });
    expect(cookieDeclSub.status).toBe(200);
    const cookieDeclSubJson = (await cookieDeclSub.json()) as {
      realmPath: string;
      sessionTag: string | null;
      note: string | null;
      mode: string;
      cursor: { realmPath: string } | null;
    };
    expect(cookieDeclSubJson.realmPath).toBe("/ops/sub");
    expect(cookieDeclSubJson.cursor?.realmPath).toBe("/ops/sub");
    expect(cookieDeclSubJson.sessionTag).toBeNull();
    expect(cookieDeclSubJson.note).toBeNull();
    expect(cookieDeclSubJson.mode).toBe("observing");

    // HTTP Cookie cursor-only POST on bound /ops succeeds (200)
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
    // effectiveWriteScope() downgrades it to "self", Cookie declare stays cursor-only (strips intent),
    // and passive Cookie observe never moves cursor or leaks to unreadable siblings!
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
    const directCookieDecl = store.declare({
      db: srv.engine.db,
      principal: forgedCookiePrincipal,
      sessionId: "forged-cookie-decl",
      realmRef: "/ops/sub",
      note: "stripped-note",
      keys: ["ENG-999"],
      mode: "working",
    });
    expect(directCookieDecl.cursor?.realmId).toBe(opsSub.id);
    expect(directCookieDecl.note).toBeNull();
    expect(directCookieDecl.keys).toEqual([]);
    expect(directCookieDecl.mode).toBe("observing");
    expect(directCookieDecl.sessionTag).toBeNull();

    store.observe({
      db: srv.engine.db,
      principal: forgedCookiePrincipal,
      sessionTag: "forged-cookie-obs",
      realmId: opsSub.id,
      activity: `reading "${subEntry.record.title}"`,
      keys: ["service:secret-sub"],
      updateCursor: true,
    });
    const visible = store.listVisible({
      db: srv.engine.db,
      principal: forgedCookiePrincipal,
    });
    const obsRow = visible.find(
      (p) => p.actorId === "ops-lead" && p.cursor === null,
    );
    expect(obsRow).toBeDefined();
    expect(obsRow!.sessionTag).toBeNull();
    // Cookie passive observe MUST NEVER move cursor
    expect(obsRow!.cursor).toBeNull();
    expect(obsRow!.trail.some((t) => t.summary.includes("SUB_ONLY_COOKIE_GUARD_C1"))).toBe(true);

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
    // Under per-equivalence-class lastWriteBuckets, the hidden /ops/sub write NEVER clobbers /ops's visible lastWrite!
    expect(siblingRow!.lastWrite?.realmPath).toBe("/ops");
    expect(siblingRow!.lastWrite?.summary).toContain("SHARED_PARENT_NOTICE");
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
      appliesWhen: "When checking pinned lastWrite persistence on service:api",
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

    // Perform 6 distinct substantive reads (pushes the write out of 5-item trail, while lastWrite stays pinned!)
    const distinctIds: string[] = [written.record.id];
    for (let i = 0; i < 5; i += 1) {
      const seeded = await admin.write({
        in: "/ops",
        kind: "finding",
        title: `Readable ops note ${i}`,
        body: `Seeded entry ${i}.`,
      });
      distinctIds.push(seeded.record.id);
    }
    for (const entryId of distinctIds) {
      await worker.show({ ref: entryId });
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
    // Session A runs navigation-only `ls` (no cursor update) at t=+20m: does NOT move lastSeenAt or lastActionAt
    store.observe({
      db: srv.engine.db,
      principal: pA,
      sessionTag: "sess-a",
      nowMs: t0 + 20 * 60_000,
    });
    const afterBareLs = store.listVisible({
      db: srv.engine.db,
      principal: pA,
      nowMs: t0 + 20 * 60_000,
    });
    const rowABare = afterBareLs.find((p) => p.sessionTag === "sess-a")!;
    expect(rowABare.lastSeenAt).toBe(new Date(t0).toISOString());
    expect(rowABare.lastActionAt).toBe(new Date(t0).toISOString());

    // Session A runs explicit `show /ops` cursor refresh (`updateCursor: true`) at t=+20m:
    // refreshes cursor.seenMs -> lastSeenAt without freshening lastActionAt or outranking Session B!
    store.observe({
      db: srv.engine.db,
      principal: pA,
      sessionTag: "sess-a",
      realmId: ops.id,
      updateCursor: true,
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
    expect(savedRaw.version).toBe(5);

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

describe("v0.8.2 Track 1 C3 — Passive Observation Coverage & Human/Root Search Privacy Rules", () => {
  it("C3.1 Root human (Bearer & Cookie) reading /personal entry/object & running global/scoped search leaks ZERO /personal path, title, object, or search term to /acme agent; tree-mode root agent search also omits query text", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c3-privacy-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "root-admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
      sessionId: "root-human-bearer",
      clientHint: "cli",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "personal",
      name: "Personal",
      scope: "Include: private personal notes.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "acme",
      name: "Acme",
      scope: "Include: Acme team work.",
    });
    await admin.createRealm({
      parentRef: "/acme",
      slug: "infra",
      name: "Infra",
      scope: "Include: Acme infra.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "meru",
      name: "Meru",
      scope: "Include: Meru project.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    // Seed /personal entry and object using a /personal-bound token
    const personalTok = await admin.createToken({
      actorId: "personal-writer",
      actorKind: "human",
      boundRealmRef: "/personal",
    });
    const personalSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: personalTok.token,
    });
    await personalSurf.createObject({
      in: "/personal",
      kind: "project",
      name: "private-tax-2026",
    });
    const personalEntry = await personalSurf.write({
      in: "/personal",
      kind: "finding",
      title: "PERSONAL_PRIVATE_MEDICAL_RECORD_9981",
      body: "Private details about PERSONAL_SECRET_QUERY_TOKEN.",
      about: ["project:private-tax-2026"],
    });

    // 1. Root human (Bearer) reads /personal entry, reads /personal object, runs global search AND scoped search
    await admin.show({ ref: personalEntry.record.id });
    await admin.show({ ref: "/personal/project:private-tax-2026" });
    await admin.search({ query: "PERSONAL_SECRET_QUERY_TOKEN PER-777" });
    await admin.search({
      in: "/personal",
      query: "PERSONAL_SCOPED_QUERY_TOKEN PER-888",
    });

    // 2. Root human (Cookie) does the exact same reads & searches via HTTP with Cookie!
    const cookiePair = await mintCookiePair(srv.url, adminTok.token);
    for (const urlPath of [
      `/v1/show?ref=${encodeURIComponent(personalEntry.record.id)}`,
      `/v1/show?ref=${encodeURIComponent("/personal/project:private-tax-2026")}`,
      `/v1/search?query=${encodeURIComponent("COOKIE_GLOBAL_SECRET_TERM PER-999")}`,
      `/v1/search?in=%2Fpersonal&query=${encodeURIComponent("COOKIE_SCOPED_SECRET_TERM")}`,
    ]) {
      const r = await fetch(`${srv.url}${urlPath}`, {
        headers: { Cookie: cookiePair },
      });
      expect(r.status).toBe(200);
    }

    // 3. Tree-mode root-bound agent runs search without --in AND with --in /
    const rootAgentTok = await admin.createToken({
      actorId: "root-agent",
      actorKind: "agent",
    });
    const rootAgent = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootAgentTok.token,
      sessionId: "root-agent-sess",
      clientHint: "codex",
    });
    await rootAgent.search({ query: "ROOT_AGENT_PRIVATE_QUERY_4444 ROOT-444" });
    await rootAgent.search({ in: "/", query: "ROOT_AGENT_SCOPED_QUERY_5555" });

    // 4. Now /acme agent inspects GET /v1/pulse AND `show /`!
    const acmeTok = await admin.createToken({
      actorId: "acme-agent",
      actorKind: "agent",
      boundRealmRef: "/acme",
      writeScope: "subtree",
    });
    const acmePulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${acmeTok.token}` },
    });
    expect(acmePulseRes.status).toBe(200);
    const acmePulse = (await acmePulseRes.json()) as PulseListResult;
    const pulseRaw = JSON.stringify(acmePulse);

    const acmeSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: acmeTok.token,
      sessionId: "acme-viewer",
    });
    const rootShow = await acmeSurf.show({ ref: "/" });
    const showRaw = JSON.stringify(rootShow);

    for (const payload of [pulseRaw, showRaw]) {
      expect(payload).not.toContain("/personal");
      expect(payload).not.toContain("PERSONAL_PRIVATE_MEDICAL_RECORD_9981");
      expect(payload).not.toContain("private-tax-2026");
      expect(payload).not.toContain("PERSONAL_SECRET_QUERY_TOKEN");
      expect(payload).not.toContain("PERSONAL_SCOPED_QUERY_TOKEN");
      expect(payload).not.toContain("COOKIE_GLOBAL_SECRET_TERM");
      expect(payload).not.toContain("COOKIE_SCOPED_SECRET_TERM");
      expect(payload).not.toContain("PER-777");
      expect(payload).not.toContain("PER-888");
      expect(payload).not.toContain("PER-999");
      expect(payload).not.toContain("ROOT_AGENT_PRIVATE_QUERY_4444");
      expect(payload).not.toContain("ROOT_AGENT_SCOPED_QUERY_5555");
      expect(payload).not.toContain("ROOT-444");
    }

    // Both root human and root agent show ONLY generic "searching" (never query text)
    const rootAgentRow = acmePulse.pulses.find(
      (p) => p.actorId === "root-agent" && p.sessionTag === "root-agent-sess",
    );
    expect(rootAgentRow).toBeDefined();
    expect(rootAgentRow!.activity).toBe("searching");
    expect(rootAgentRow!.keys).toEqual([]);

    const rootHumanRow = acmePulse.pulses.find(
      (p) => p.actorId === "root-admin" && p.sessionTag === "root-human-bearer",
    );
    expect(rootHumanRow).toBeDefined();
    expect(rootHumanRow!.activity).toBe("searching");
    expect(rootHumanRow!.keys).toEqual([]);

    // 5. Sub-realm subtree agent searches in /acme/infra -> /acme/infra peer sees it; /meru does NOT
    const infraPeerTok = await admin.createToken({
      actorId: "infra-peer",
      actorKind: "agent",
      boundRealmRef: "/acme/infra",
    });
    const meruPeerTok = await admin.createToken({
      actorId: "meru-peer",
      actorKind: "agent",
      boundRealmRef: "/meru",
    });

    await acmeSurf.search({
      in: "/acme/infra",
      query: "INFRA_REDIS_TIMEOUT SLA-62",
    });

    const infraView = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${infraPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    const seenByInfra = infraView.pulses.find(
      (p) => p.actorId === "acme-agent" && p.sessionTag === "acme-viewer",
    );
    expect(seenByInfra).toBeDefined();
    expect(seenByInfra!.activity).toContain("INFRA_REDIS_TIMEOUT");
    expect(seenByInfra!.keys).toContain("work:linear:SLA-62");

    const meruView = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${meruPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    const meruRaw = JSON.stringify(meruView);
    expect(meruRaw).not.toContain("INFRA_REDIS_TIMEOUT");
    expect(meruRaw).not.toContain("SLA-62");
    expect(meruRaw).not.toContain("/acme/infra");

    await personalSurf.close();
    await rootAgent.close();
    await acmeSurf.close();
    await admin.close();
  });

  it("C3.2 Confidential/secret write & show NEVER expose title; object mutations, settle, and move record into actual landing realm with mode working and object keys", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c3-coverage-"),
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
      slug: "infra",
      name: "Infra",
      scope: "Include: infra.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const opsSubtreeTok = await admin.createToken({
      actorId: "ops-bot",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const opsHumanTok = await admin.createToken({
      actorId: "ops-human",
      actorKind: "human",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const infraHumanTok = await admin.createToken({
      actorId: "infra-human",
      actorKind: "human",
      boundRealmRef: "/ops/infra",
    });

    // 1. Confidential write & show MUST NEVER expose title in trail, lastWrite, or activity
    const confBot = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsSubtreeTok.token,
      sessionId: "conf-sess",
      clientHint: "codex",
    });
    const confRec = await confBot.write({
      in: "/ops/infra",
      kind: "finding",
      title: "ULTRA_CONFIDENTIAL_INCIDENT_TITLE_777",
      body: "Restricted.",
      sensitivity: "confidential",
    });
    await confBot.show({ ref: confRec.record.id });

    const pulseConf = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const confRow = pulseConf.pulses.find((p) => p.sessionTag === "conf-sess")!;
    expect(JSON.stringify(confRow)).not.toContain("ULTRA_CONFIDENTIAL_INCIDENT_TITLE_777");
    expect(confRow.activity).toBe("reading entry");
    expect(confRow.lastWrite?.summary).toBe("wrote entry");
    expect(confRow.lastWrite?.realmPath).toBe("/ops/infra");

    // 2. Object mutations: createObject, setObjectScope, updateObjectAliases, setObjectState, linkObject, unlinkObject, moveObject, deleteObject
    const objBot = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsSubtreeTok.token,
      sessionId: "obj-sess",
      clientHint: "codex",
    });
    const createdObj = await objBot.createObject({
      in: "/ops/infra",
      kind: "service",
      name: "billing-api",
    });
    expect(createdObj.object.name).toBe("billing-api");

    const afterCreate = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const objRow1 = afterCreate.pulses.find((p) => p.sessionTag === "obj-sess")!;
    expect(objRow1.realmPath).toBe("/ops/infra");
    expect(objRow1.mode).toBe("working");
    expect(objRow1.lastWrite?.kind).toBe("object");
    expect(objRow1.lastWrite?.summary).toContain("service:billing-api");
    expect(objRow1.keys).toContain("service:billing-api");

    // Link entry to service:billing-api in /ops/infra
    const publicRec = await objBot.write({
      in: "/ops/infra",
      kind: "finding",
      title: "Billing latency observation",
      body: "Observed p99 latency.",
    });
    await objBot.linkObject({
      entryId: publicRec.record.id,
      objectRef: "/ops/infra/service:billing-api",
    });
    const afterLink = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const objRow2 = afterLink.pulses.find((p) => p.sessionTag === "obj-sess")!;
    expect(objRow2.lastWrite?.kind).toBe("object");
    expect(objRow2.lastWrite?.summary).toBe("linked service:billing-api");
    expect(objRow2.lastWrite?.realmPath).toBe("/ops/infra");
    expect(objRow2.keys).toContain("service:billing-api");

    // setObjectScope (human on /ops/infra)
    const infraHuman = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: infraHumanTok.token,
      sessionId: "infra-human-sess",
      clientHint: "cli",
    });
    await infraHuman.setObjectScope({
      ref: "service:billing-api",
      scope: "Include: billing API runtime. Exclude: frontend.",
    });
    const afterScope = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const scopeRow = afterScope.pulses.find((p) => p.sessionTag === "infra-human-sess")!;
    expect(scopeRow.mode).toBe("working");
    expect(scopeRow.lastWrite?.kind).toBe("object");
    expect(scopeRow.lastWrite?.summary).toBe("updated scope for service:billing-api");
    expect(scopeRow.lastWrite?.realmPath).toBe("/ops/infra");
    expect(scopeRow.keys).toContain("service:billing-api");

    // settle in /ops/infra
    const settleBot = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsSubtreeTok.token,
      sessionId: "settle-sess",
      clientHint: "codex",
    });
    await settleBot.settle({
      in: "/ops/infra",
      layer: "card_realm",
      periodKey: "2026-11",
      narrativeMd: `Settled infra findings [${publicRec.record.id}].`,
      sourceIds: [publicRec.record.id],
    });
    const afterSettle = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const settleRow = afterSettle.pulses.find((p) => p.sessionTag === "settle-sess")!;
    expect(settleRow.mode).toBe("working");
    expect(settleRow.realmPath).toBe("/ops/infra");
    expect(settleRow.lastWrite?.kind).toBe("settle");
    expect(settleRow.lastWrite?.summary).toContain("settled card_realm");

    // move entry from /ops -> /ops/infra (human with subtree writeScope on /ops)
    const opsHuman = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsHumanTok.token,
      sessionId: "move-sess",
      clientHint: "cli",
    });
    const toMove = await opsHuman.write({
      in: "/ops",
      kind: "finding",
      title: "Entry destined for infra",
      body: "Needs triage.",
    });
    await opsHuman.move({
      entryIds: [toMove.record.id],
      targetRealmRef: "/ops/infra",
    });
    const afterMove = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const moveRow = afterMove.pulses.find((p) => p.sessionTag === "move-sess")!;
    expect(moveRow.mode).toBe("working");
    expect(moveRow.realmPath).toBe("/ops/infra");
    expect(moveRow.lastWrite?.kind).toBe("move");
    expect(moveRow.lastWrite?.summary).toBe("moved 1 entry");
    expect(moveRow.lastWrite?.realmPath).toBe("/ops/infra");

    // deleteObject records deletion cleanly on /ops/infra
    const tempObj = await infraHuman.createObject({
      in: "/ops/infra",
      kind: "service",
      name: "ephemeral-worker",
    });
    expect(tempObj.created).toBe(true);
    const deleted = await infraHuman.deleteObject({
      ref: "service:ephemeral-worker",
    });
    expect(deleted).toBe(true);
    const afterDelete = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const delRow = afterDelete.pulses.find((p) => p.sessionTag === "infra-human-sess")!;
    expect(delRow.lastWrite?.kind).toBe("object");
    expect(delRow.lastWrite?.summary).toBe("deleted service:ephemeral-worker");
    expect(delRow.lastWrite?.realmPath).toBe("/ops/infra");

    await confBot.close();
    await objBot.close();
    await infraHuman.close();
    await settleBot.close();
    await opsHuman.close();
    await admin.close();
  });

  it("C3.3 M4a guard: human search terms are ALWAYS suppressed outside tree-root (non-root tree human & open-policy human)", async () => {
    // (a) Non-root human bound to /ops in tree mode searching /ops
    const treeSrv = await startMindServer({
      homeDir: makeTempDir("meru-v082-m4a-tree-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(treeSrv);

    const treeAdminTok = treeSrv.createToken({ actorId: "tree-admin", actorKind: "human" });
    const treeAdmin = await RemoteMindSurface.connect({
      baseUrl: treeSrv.url,
      token: treeAdminTok.token,
    });
    await treeAdmin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    await treeAdmin.setOrgPolicy({ policy: "tree" });

    const opsHumanTok = await treeAdmin.createToken({
      actorId: "ops-human",
      actorKind: "human",
      boundRealmRef: "/ops",
    });
    const opsPeerTok = await treeAdmin.createToken({
      actorId: "ops-peer",
      actorKind: "agent",
      boundRealmRef: "/ops",
    });
    const opsHuman = await RemoteMindSurface.connect({
      baseUrl: treeSrv.url,
      token: opsHumanTok.token,
      sessionId: "ops-human-search",
      clientHint: "cli",
    });

    await opsHuman.search({
      in: "/ops",
      query: "HUMAN_SUBREALM_QUERY_5555 HUM-555",
    });

    const opsPeerPulse = (await (
      await fetch(`${treeSrv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${opsPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    const opsPeerRaw = JSON.stringify(opsPeerPulse);
    expect(opsPeerRaw).not.toContain("HUMAN_SUBREALM_QUERY_5555");
    expect(opsPeerRaw).not.toContain("HUM-555");
    const opsHumanRow = opsPeerPulse.pulses.find(
      (p) => p.actorId === "ops-human" && p.sessionTag === "ops-human-search",
    );
    expect(opsHumanRow).toBeDefined();
    expect(opsHumanRow!.activity).toBe("searching");
    expect(opsHumanRow!.keys).toEqual([]);

    // (b) Human in an open-policy org searching /
    const openSrv = await startMindServer({
      homeDir: makeTempDir("meru-v082-m4a-open-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(openSrv);

    const openHumanTok = openSrv.createToken({
      actorId: "open-human",
      actorKind: "human",
    });
    const openPeerTok = openSrv.createToken({
      actorId: "open-peer",
      actorKind: "agent",
    });
    const openHuman = await RemoteMindSurface.connect({
      baseUrl: openSrv.url,
      token: openHumanTok.token,
      sessionId: "open-human-search",
      clientHint: "cli",
    });

    await openHuman.search({
      in: "/",
      query: "HUMAN_OPEN_QUERY_6666 HUM-666",
    });

    const openPeerPulse = (await (
      await fetch(`${openSrv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${openPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    const openPeerRaw = JSON.stringify(openPeerPulse);
    expect(openPeerRaw).not.toContain("HUMAN_OPEN_QUERY_6666");
    expect(openPeerRaw).not.toContain("HUM-666");
    const openHumanRow = openPeerPulse.pulses.find(
      (p) => p.actorId === "open-human" && p.sessionTag === "open-human-search",
    );
    expect(openHumanRow).toBeDefined();
    expect(openHumanRow!.activity).toBe("searching");
    expect(openHumanRow!.keys).toEqual([]);

    await opsHuman.close();
    await treeAdmin.close();
    await openHuman.close();
  });
});

describe("v0.8.2 Track 1 C4 — MERU_MIND_PULSE_NOTE Env Var & X-Meru-Pulse-Note Header", () => {
  it("C4.1 Chinese UTF-8 MERU_MIND_PULSE_NOTE is percent-encoded via RemoteMindSurface, decoded on server, extracts SLA-62 into inFlight on first call, and obeys tree-mode privacy", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c4-note-"),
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
      slug: "acme",
      name: "Acme",
      scope: "Include: acme.",
    });
    await admin.createRealm({
      parentRef: "/acme",
      slug: "sla",
      name: "SLA",
      scope: "Include: sla.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "meru",
      name: "Meru",
      scope: "Include: meru.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const acmeTok = await admin.createToken({
      actorId: "dispatcher-acme",
      actorKind: "agent",
      boundRealmRef: "/acme",
      writeScope: "subtree",
    });
    const meruTok = await admin.createToken({
      actorId: "meru-worker",
      actorKind: "agent",
      boundRealmRef: "/meru",
      writeScope: "subtree",
    });

    // 1. Set process.env.MERU_MIND_PULSE_NOTE with Chinese UTF-8 + linear key + literal '%'
    const prevEnv = process.env.MERU_MIND_PULSE_NOTE;
    process.env.MERU_MIND_PULSE_NOTE = "排查 SLA-62 线上告警 (100% 复现)";
    let acmeSurf: RemoteMindSurface | null = null;
    try {
      // RemoteMindSurface.connect() calls /v1/whoami -> intent & SLA-62 key immediately appear!
      acmeSurf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: acmeTok.token,
        sessionId: "dispatcher-sla62",
        clientHint: "codex",
      });
    } finally {
      if (prevEnv === undefined) {
        delete process.env.MERU_MIND_PULSE_NOTE;
      } else {
        process.env.MERU_MIND_PULSE_NOTE = prevEnv;
      }
    }

    const pulseAfterConnect = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${acmeTok.token}` },
      })
    ).json()) as PulseListResult;
    const slaRow = pulseAfterConnect.pulses.find(
      (p) => p.sessionTag === "dispatcher-sla62",
    );
    expect(slaRow).toBeDefined();
    expect(slaRow!.note).toBe("排查 SLA-62 线上告警 (100% 复现)");
    expect(slaRow!.realmPath).toBe("/acme");
    expect(slaRow!.keys).toContain("work:linear:SLA-62");
    expect(
      pulseAfterConnect.inFlight.some((g) => g.key === "work:linear:SLA-62"),
    ).toBe(true);

    // 2. Privacy check: /meru agent sets MERU_MIND_PULSE_NOTE -> /acme viewer MUST NOT see note or MER-123 in inFlight!
    const meruSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: meruTok.token,
      sessionId: "meru-intent-sess",
      clientHint: "claude-code",
      pulseNote: "修复 MER-123 记忆检索延迟",
    });
    await meruSurf.tree();

    const meruOwnPulse = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${meruTok.token}` },
      })
    ).json()) as PulseListResult;
    expect(
      meruOwnPulse.pulses.some(
        (p) =>
          p.sessionTag === "meru-intent-sess" &&
          p.note === "修复 MER-123 记忆检索延迟",
      ),
    ).toBe(true);
    expect(
      meruOwnPulse.inFlight.some((g) => g.key === "work:linear:MER-123"),
    ).toBe(true);

    const acmeView = (await (
      await fetch(`${srv.url}/v1/pulse?match=MER-123`, {
        headers: { Authorization: `Bearer ${acmeTok.token}` },
      })
    ).json()) as PulseListResult;
    const acmeRaw = JSON.stringify(acmeView);
    expect(acmeRaw).not.toContain("修复 MER-123");
    expect(acmeRaw).not.toContain("MER-123");
    expect(acmeRaw).not.toContain("meru-worker");

    await acmeSurf.close();
    await meruSurf.close();
    await admin.close();
  });

  it("C4.2 Credential-like notes are silently dropped, overlong/control/bidi notes are sanitized & truncated, malformed percent-encoding never crashes, and Cookie ignores X-Meru-Pulse-Note", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c4-hardening-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const botTok = srv.createToken({ actorId: "sec-bot", actorKind: "agent" });

    // 1. Credential-like notes MUST be dropped silently while request still returns 200
    // (Construct synthetic credential strings dynamically so static OSS secret scanners stay green.)
    const fakeGh = ["ghp", "1234567890abcdef1234567890abcd"].join("_");
    const fakeSk = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const fakeJwt = ["Bearer ", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".abc.def"].join("");
    const fakeMeruEnv = ["MERU_MIND_TOKEN", "secret_value_123456"].join("=");
    const fakeAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const secretNotes = [
      `Fixing ${fakeGh} leak`,
      `Using ${fakeSk}`,
      `Header ${fakeJwt}`,
      `Export ${fakeMeruEnv}`,
      `AWS key ${fakeAws} rotated`,
    ];
    for (let i = 0; i < secretNotes.length; i += 1) {
      const r = await fetch(`${srv.url}/v1/tree`, {
        headers: {
          Authorization: `Bearer ${botTok.token}`,
          "X-Meru-Session-Id": `cred-sess-${i}`,
          "X-Meru-Pulse-Note": encodeURIComponent(secretNotes[i]!),
        },
      });
      expect(r.status).toBe(200);
    }

    // 2. Malformed percent-encoding MUST NOT crash request (returns 200, ignored)
    for (const [idx, badHeader] of ["%E0%A4%A", "%ZZ", "bad%2"].entries()) {
      const r = await fetch(`${srv.url}/v1/tree`, {
        headers: {
          Authorization: `Bearer ${botTok.token}`,
          "X-Meru-Session-Id": `malformed-${idx}`,
          "X-Meru-Pulse-Note": badHeader,
        },
      });
      expect(r.status).toBe(200);
    }

    // 3. Overlong note + control chars (\r\n\u0000\u202e) safely sanitized and truncated to <= MAX_NOTE_CHARS
    const noisyOverlong = `排查\r\n\t\u0000\u202eMER-999   ${"很长的任务说明".repeat(40)}`;
    const rOver = await fetch(`${srv.url}/v1/tree`, {
      headers: {
        Authorization: `Bearer ${botTok.token}`,
        "X-Meru-Session-Id": "overlong-sess",
        "X-Meru-Pulse-Note": encodeURIComponent(noisyOverlong),
      },
    });
    expect(rOver.status).toBe(200);

    // 4. Cookie session sending X-Meru-Pulse-Note is ignored safely
    const cookiePair = await mintCookiePair(srv.url, adminTok.token);
    const rCookie = await fetch(`${srv.url}/v1/tree`, {
      headers: {
        Cookie: cookiePair,
        "X-Meru-Session-Id": "cookie-hdr-sess",
        "X-Meru-Pulse-Note": encodeURIComponent("COOKIE_INJECTED_NOTE_SHOULD_DROP"),
      },
    });
    expect(rCookie.status).toBe(200);

    const pulseRes = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const rawJson = JSON.stringify(pulseRes);

    // Zero credential values leaked anywhere
    expect(rawJson).not.toContain(fakeGh.slice(0, 14));
    expect(rawJson).not.toContain(fakeSk.slice(0, 14));
    expect(rawJson).not.toContain("eyJhbGciOiJIUzI1NiIs");
    expect(rawJson).not.toContain(fakeMeruEnv);
    expect(rawJson).not.toContain(fakeAws);
    expect(rawJson).not.toContain("COOKIE_INJECTED_NOTE_SHOULD_DROP");

    for (let i = 0; i < secretNotes.length; i += 1) {
      const row = pulseRes.pulses.find((p) => p.sessionTag === `cred-sess-${i}`);
      expect(row?.note ?? null).toBeNull();
    }
    for (let idx = 0; idx < 3; idx += 1) {
      const row = pulseRes.pulses.find((p) => p.sessionTag === `malformed-${idx}`);
      expect(row?.note ?? null).toBeNull();
    }

    const overRow = pulseRes.pulses.find((p) => p.sessionTag === "overlong-sess");
    expect(overRow).toBeDefined();
    expect(overRow!.note).toBeTruthy();
    expect(overRow!.note!.length).toBeLessThanOrEqual(MAX_NOTE_CHARS);
    expect(overRow!.note!).toMatch(/…$/);
    expect(overRow!.note!).not.toMatch(/[\r\n\t\x00-\x1f\u202e]/);
    expect(overRow!.keys).toContain("work:linear:MER-999");

    // Unit check: credential at the tail of an overlong string is STILL dropped before truncation
    const tailSecret = `${"a".repeat(200)} ${fakeGh}`;
    expect(sanitizePulseHeaderNote(encodeURIComponent(tailSecret))).toBeNull();

    // P2-5: Zero-width / soft-hyphen stripping & expanded credential patterns
    const standaloneJwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "signature1234",
    ].join(".");
    const stripeLive = ["sk", "live", "1234567890abcdef"].join("_");
    const stripeRestricted = ["rk", "live", "1234567890abcdef"].join("_");
    const gitlabPat = ["glpat", "abcdef1234567890"].join("-");
    const googleApiKey = ["AIza", "SyDummyTestKey1234567890abcd"].join("");
    const urlCreds = ["https://deploy", "s3cr3t@git.example.com/org/repo"].join(":");
    const zwBypassGh = ["ghp_\u200b", "1234567890abcdef1234567890abcd"].join("");
    const softHyphenPass = ["pass\u00adword", "hunter2"].join("=");
    const zwJoinerApi = ["api\u2060_key", "supersecret999"].join(": ");
    const bomGoogle = ["\ufeffAI\u200cza", "SyDummyTestKey1234567890abcd"].join("");

    for (const secretText of [
      `Token ${standaloneJwt}`,
      `Stripe ${stripeLive}`,
      `Restricted ${stripeRestricted}`,
      `GitLab ${gitlabPat}`,
      `Google ${googleApiKey}`,
      `Using ${urlCreds}`,
      `db password=hunter2`,
      `cfg password: mysecret`,
      `hdr api-key: 123456`,
      `env api_key=123456`,
      `Leak ${zwBypassGh}`,
      `Auth ${softHyphenPass}`,
      `Cfg ${zwJoinerApi}`,
      `Key ${bomGoogle}`,
    ]) {
      expect(sanitizePulseNoteText(secretText), `should drop: ${secretText}`).toBeNull();
    }

    // Zero-width characters are stripped from benign notes without false-positive drops
    expect(
      sanitizePulseNoteText("Fixing\u200b password reset via https://github.com/org/repo/pull/42"),
    ).toBe("Fixing password reset via https://github.com/org/repo/pull/42");
  });
});

describe("v0.8.2 R1 Audit Regression Suite — Drive-Mount Gate, Workspace-Hint SessionTag Hash, Canonical Write Keys & Heartbeat Hardening", () => {
  it("R1 P1-1: drive-only mount NEVER leaks target realm note/focus/keys/trail/lastWrite/inFlight/activePeers, while ledger/all mounts remain visible", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-r1-drive-mount-"),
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
      slug: "a",
      name: "Branch A",
      scope: "Include: A.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "hidden-parent",
      name: "Hidden Parent",
      scope: "Include: hidden parent.",
    });
    await admin.createRealm({
      parentRef: "/hidden-parent",
      slug: "b",
      name: "Branch B",
      scope: "Include: B.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "c",
      name: "Branch C",
      scope: "Include: C.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    // /a mounts /hidden-parent/b with scope: "drive" (NO ledger access!)
    await admin.mountRealm({
      viewerRef: "/a",
      targetRef: "/hidden-parent/b",
      scope: "drive",
    });
    // /c mounts /hidden-parent/b with scope: "ledger" (HAS ledger access!)
    await admin.mountRealm({
      viewerRef: "/c",
      targetRef: "/hidden-parent/b",
      scope: "ledger",
    });

    const tokA = await admin.createToken({
      actorId: "viewer-a",
      actorKind: "agent",
      boundRealmRef: "/a",
    });
    const tokB = await admin.createToken({
      actorId: "worker-b",
      actorKind: "agent",
      boundRealmRef: "/hidden-parent/b",
    });
    const tokC = await admin.createToken({
      actorId: "viewer-c",
      actorKind: "agent",
      boundRealmRef: "/c",
    });

    const surfB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokB.token,
      sessionId: "b-active-sess",
      clientHint: "codex",
    });
    await surfB.createObject({
      in: "/hidden-parent/b",
      kind: "service",
      name: "secret-b-ledger-svc",
    });
    const declB = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokB.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "b-active-sess",
        realmRef: "/hidden-parent/b",
        focus: ["service:secret-b-ledger-svc"],
        keys: ["DRV-808"],
        note: "PRIVATE_B_PULSE_NOTE_909",
        mode: "working",
      }),
    });
    expect(declB.status).toBe(200);

    const writtenB = await surfB.write({
      in: "/hidden-parent/b",
      kind: "finding",
      title: "PRIVATE_B_LEDGER_FINDING_TITLE_777",
      body: "Confidential branch B details.",
      about: ["service:secret-b-ledger-svc"],
    });
    await surfB.search({
      in: "/hidden-parent/b",
      query: "PRIVATE_B_SEARCH_TERM_666",
    });

    // /a (drive-only mount) inspects GET /v1/pulse, filtered GET /v1/pulse?realm=@mounted/b, and show @mounted/b
    const pulseA = (await (
      await fetch(`${srv.url}/v1/pulse?match=DRV-808&realm=%40mounted%2Fb`, {
        headers: { Authorization: `Bearer ${tokA.token}` },
      })
    ).json()) as PulseListResult;
    const pulseARaw = JSON.stringify(pulseA);

    const surfA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokA.token,
      sessionId: "a-viewer-sess",
    });
    const showMountResp = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent("@mounted/b")}`,
      { headers: { Authorization: `Bearer ${tokA.token}` } },
    );
    const showMountRaw = await showMountResp.text();

    for (const payload of [pulseARaw, showMountRaw]) {
      expect(payload).not.toContain("hidden-parent");
      expect(payload).not.toContain("PRIVATE_B_PULSE_NOTE_909");
      expect(payload).not.toContain("PRIVATE_B_LEDGER_FINDING_TITLE_777");
      expect(payload).not.toContain("PRIVATE_B_SEARCH_TERM_666");
      expect(payload).not.toContain("secret-b-ledger-svc");
      expect(payload).not.toContain("DRV-808");
      expect(payload).not.toContain(writtenB.record.id);
      expect(payload).not.toContain("worker-b");
      expect(payload).not.toContain("b-active-sess");
    }
    expect(pulseA.pulses.some((p) => p.actorId === "worker-b")).toBe(false);
    expect(pulseA.inFlight.length).toBe(0);
    expect(pulseA.overlaps).toEqual([]);

    // /c (ledger mount) DOES see /hidden-parent/b projected cleanly under @mounted/b (zero hidden-parent leak)
    const pulseC = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokC.token}` },
      })
    ).json()) as PulseListResult;
    expect(JSON.stringify(pulseC)).not.toContain("hidden-parent");
    const rowBInC = pulseC.pulses.find((p) => p.actorId === "worker-b");
    expect(rowBInC).toBeDefined();
    expect(rowBInC!.realmPath).toBe("@mounted/b");
    expect(rowBInC!.note).toBe("PRIVATE_B_PULSE_NOTE_909");
    expect(rowBInC!.lastWrite?.summary).toContain("PRIVATE_B_LEDGER_FINDING_TITLE_777");
    expect(rowBInC!.keys).toContain("service:secret-b-ledger-svc");
    expect(pulseC.inFlight.some((g) => g.key === "work:linear:DRV-808")).toBe(true);

    // Upgrade /a mount to scope: "all" -> now /a sees /hidden-parent/b ledger pulse normally
    await admin.unmountRealm({ viewerRef: "/a", targetRef: "/hidden-parent/b" });
    await admin.mountRealm({
      viewerRef: "/a",
      targetRef: "/hidden-parent/b",
      scope: "all",
    });
    const pulseAAll = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokA.token}` },
      })
    ).json()) as PulseListResult;
    const rowBInAAll = pulseAAll.pulses.find((p) => p.actorId === "worker-b");
    expect(rowBInAAll).toBeDefined();
    expect(rowBInAAll!.realmPath).toBe("@mounted/b");
    expect(rowBInAAll!.note).toBe("PRIVATE_B_PULSE_NOTE_909");

    await surfA.close();
    await surfB.close();
    await admin.close();
  });

  it("R1 P1-2: fallback sessionTag hashes X-Meru-Workspace-Hint (zero raw path leak while differentiating workspaces)", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-r1-sessiontag-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({ actorId: "root-owner", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
      sessionId: "admin-setup",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "personal",
      name: "Personal",
      scope: "Include: personal.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "acme",
      name: "Acme",
      scope: "Include: acme.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const acmeTok = await admin.createToken({
      actorId: "acme-agent",
      actorKind: "agent",
      boundRealmRef: "/acme",
    });

    // Root human sends remote read requests WITHOUT X-Meru-Session-Id and WITH sensitive workspace hints
    const r1 = await fetch(`${srv.url}/v1/search?query=status`, {
      headers: {
        Authorization: `Bearer ${rootTok.token}`,
        "X-Meru-Workspace-Hint": "/personal/secret-dir",
      },
    });
    expect(r1.status).toBe(200);

    const r2 = await fetch(`${srv.url}/v1/search?query=status`, {
      headers: {
        Authorization: `Bearer ${rootTok.token}`,
        "X-Meru-Workspace-Hint": "/personal/other-dir",
        "X-Meru-Client": "/personal/evil-client-path",
      },
    });
    expect(r2.status).toBe(200);

    // /acme agent inspects GET /v1/pulse (with realm=/) and show / (activePeers)
    const acmePulse = (await (
      await fetch(`${srv.url}/v1/pulse?realm=%2F`, {
        headers: { Authorization: `Bearer ${acmeTok.token}` },
      })
    ).json()) as PulseListResult;
    const acmeSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: acmeTok.token,
      sessionId: "acme-reader",
    });
    const acmeShowRoot = await acmeSurf.show({ ref: "/" });

    for (const payload of [JSON.stringify(acmePulse), JSON.stringify(acmeShowRoot)]) {
      expect(payload).not.toContain("/personal/secret-dir");
      expect(payload).not.toContain("secret-dir");
      expect(payload).not.toContain("/personal/other-dir");
      expect(payload).not.toContain("other-dir");
      expect(payload).not.toContain("evil-client-path");
      expect(payload).not.toContain("/personal");
    }

    const fallbackRows = acmePulse.pulses.filter(
      (p) => p.actorId === "root-owner" && p.sessionTag !== "admin-setup",
    );
    expect(fallbackRows.length).toBe(2);
    // N3 hardening (v0.8.4): workspace-hint fallback NEVER exposes unsalted hash in sessionTag (returns null),
    // while distinct workspaces still get distinct opaque `ps_*` sessionIds!
    expect(fallbackRows[0]!.sessionTag).toBeNull();
    expect(fallbackRows[1]!.sessionTag).toBeNull();
    expect(fallbackRows[0]!.sessionId).toMatch(/^ps_[0-9a-f]{16}$/);
    expect(fallbackRows[1]!.sessionId).toMatch(/^ps_[0-9a-f]{16}$/);
    expect(fallbackRows[0]!.sessionId).not.toBe(fallbackRows[1]!.sessionId);

    await acmeSurf.close();
    await admin.close();
  });

  it("R1 P1-3: write & addRule emit only canonical canExposeObjectKeyInRealm-gated object keys (zero cross-realm leak, alias canonicalization for inFlight)", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-r1-about-keys-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "root-owner",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
      sessionId: "root-writer-sess",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "personal",
      name: "Personal",
      scope: "Include: personal.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "acme",
      name: "Acme",
      scope: "Include: acme.",
    });
    await admin.createRealm({
      parentRef: "/acme",
      slug: "infra",
      name: "Infra",
      scope: "Include: infra.",
    });
    await admin.createRealm({
      parentRef: "/acme",
      slug: "sla",
      name: "SLA",
      scope: "Include: sla.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    // Seed /personal object `project:secret`, /acme/infra object `service:infra-only`,
    // and /acme/infra object `service:payment-gateway` with explicit alias `gw-alias`
    const personalTok = await admin.createToken({
      actorId: "personal-human",
      actorKind: "human",
      boundRealmRef: "/personal",
    });
    const personalSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: personalTok.token,
    });
    await personalSurf.createObject({
      in: "/personal",
      kind: "project",
      name: "secret",
    });

    const acmeSubtreeTok = await admin.createToken({
      actorId: "acme-lead",
      actorKind: "agent",
      boundRealmRef: "/acme",
      writeScope: "subtree",
    });
    const infraHumanTok = await admin.createToken({
      actorId: "infra-human",
      actorKind: "human",
      boundRealmRef: "/acme/infra",
    });
    const infraPeerTok = await admin.createToken({
      actorId: "infra-peer",
      actorKind: "agent",
      boundRealmRef: "/acme/infra",
    });
    const slaViewerTok = await admin.createToken({
      actorId: "sla-viewer",
      actorKind: "agent",
      boundRealmRef: "/acme/sla",
    });

    const infraHuman = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: infraHumanTok.token,
      sessionId: "infra-rule-sess",
    });
    await infraHuman.createObject({
      in: "/acme/infra",
      kind: "service",
      name: "infra-only",
    });
    const gwObj = await infraHuman.createObject({
      in: "/acme/infra",
      kind: "service",
      name: "payment-gateway",
    });
    await infraHuman.updateObjectAliases({
      ref: gwObj.object.id,
      add: ["gw-alias"],
    });

    // 1. Root human writes `--in / --about project:secret` (owned by /personal)
    //    AND adds a rule `--in / --about project:secret`
    await admin.write({
      in: "/",
      kind: "finding",
      title: "Root note referencing OPS-101",
      body: "Root write linked to personal object.",
      about: ["project:secret"],
    });
    await admin.addRule({
      in: "/",
      title: "Root rule referencing OPS-102",
      body: "Root rule linked to personal object.",
      about: ["project:secret"],
    });

    // 2. /acme subtree agent writes `--in /acme --about service:infra-only` (owned by /acme/infra)
    const acmeLead = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: acmeSubtreeTok.token,
      sessionId: "acme-parent-writer",
    });
    await acmeLead.write({
      in: "/acme",
      kind: "finding",
      title: "Acme parent status update",
      body: "Parent summary.",
      about: ["service:infra-only"],
    });

    // Check /acme/sla sibling viewer: ZERO `project:secret` AND ZERO `service:infra-only`!
    const slaPulse = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${slaViewerTok.token}` },
      })
    ).json()) as PulseListResult;
    const slaRaw = JSON.stringify(slaPulse);
    expect(slaRaw).not.toContain("project:secret");
    expect(slaRaw).not.toContain("service:infra-only");
    // Ticket keys extracted from non-confidential `/` titles remain intact
    expect(slaPulse.inFlight.some((g) => g.key === "work:linear:OPS-101")).toBe(true);
    expect(slaPulse.inFlight.some((g) => g.key === "work:linear:OPS-102")).toBe(true);

    // 3. C6 alias canonicalization:
    //    Agent A writes `--in /acme/infra --about service:gw-alias`
    //    Agent B writes `--in /acme/infra --about service:payment-gateway`
    //    Human adds rule `--in /acme/infra --about service:gw-alias`
    const infraPeer = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: infraPeerTok.token,
      sessionId: "infra-canonical-writer",
    });
    await acmeLead.write({
      in: "/acme/infra",
      kind: "finding",
      title: "Gateway latency spike",
      body: "Observed via alias.",
      about: ["service:gw-alias"],
    });
    await infraPeer.write({
      in: "/acme/infra",
      kind: "finding",
      title: "Gateway pool tuning",
      body: "Observed via canonical name.",
      about: ["service:payment-gateway"],
    });
    await infraHuman.addRule({
      in: "/acme/infra",
      title: "Gateway timeout budget",
      body: "Keep timeout <= 5s.",
      about: ["service:gw-alias"],
    });

    const infraPulse = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${infraPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    const infraRaw = JSON.stringify(infraPulse);
    expect(infraRaw).not.toContain("gw-alias");

    const gwGroup = infraPulse.inFlight.find(
      (g) => g.key === "service:payment-gateway",
    );
    expect(gwGroup).toBeDefined();
    expect(gwGroup!.workingRoots).toBe(3);
    expect(gwGroup!.hasCollision).toBe(true);

    const aliasWriterRow = infraPulse.pulses.find(
      (p) => p.sessionTag === "acme-parent-writer",
    );
    expect(aliasWriterRow!.keys).toContain("service:payment-gateway");
    expect(aliasWriterRow!.lastWrite?.keys).toContain("service:payment-gateway");

    const ruleWriterRow = infraPulse.pulses.find(
      (p) => p.sessionTag === "infra-rule-sess",
    );
    expect(ruleWriterRow!.keys).toContain("service:payment-gateway");
    expect(ruleWriterRow!.lastWrite?.keys).toContain("service:payment-gateway");

    await personalSurf.close();
    await infraHuman.close();
    await infraPeer.close();
    await acmeLead.close();
    await admin.close();
  });

  it("R1 P2-1/P2-3/P2-4: POST /v1/pulse body note is sanitized (bidi/zero-width/credentials) and keepalive heartbeats never bump declaredMs or clobber cross-realm workingRoots", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-r1-p2-hardening-"),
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

    // P2-1: POST /v1/pulse body note strips bidi/zero-width/controls and drops credential notes
    const fakeSecretBody = `Deploying with ${["glpat", "secret9876543210"].join("-")}`;
    const credBodyRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "body-cred-sess",
        realmRef: "/ops",
        note: fakeSecretBody,
      }),
    });
    expect(credBodyRes.status).toBe(200);
    const credBodyJson = (await credBodyRes.json()) as { note: string | null };
    expect(credBodyJson.note).toBeNull();

    const noisyBodyRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "body-clean-sess",
        realmRef: "/ops",
        note: "Check\r\n\u202e\u200b OPS-303   status",
      }),
    });
    expect(noisyBodyRes.status).toBe(200);
    const noisyBodyJson = (await noisyBodyRes.json()) as {
      note: string | null;
      keys: string[];
    };
    expect(noisyBodyJson.note).toBe("Check OPS-303 status");
    expect(noisyBodyJson.keys).toContain("work:linear:OPS-303");

    // P2-3 & P2-4: Keepalive heartbeat refreshes lastSeenAt WITHOUT advancing declaredMs
    // or clobbering cross-realm workingRoots / lastActionAt sort order
    const store = new MindPulseStore();
    const t0 = 1_760_000_000_000;
    const pA: Principal = {
      tokenId: "tok_hb_a",
      orgId: srv.orgId,
      actor: { id: "worker-a", kind: "agent" },
      boundRealmId: ops.id,
      boundSource: "token",
      authKind: "bearer",
      writeScope: "subtree",
    };
    const pB: Principal = {
      tokenId: "tok_hb_b",
      orgId: srv.orgId,
      actor: { id: "worker-b", kind: "agent" },
      boundRealmId: opsSub.id,
      boundSource: "token",
      authKind: "bearer",
      writeScope: "self",
    };

    // Agent A declares home on /ops at t0 (observing), then writes in child /ops/sub at t0+60s
    store.declare({
      db: srv.engine.db,
      principal: pA,
      sessionId: "hb-a",
      realmRef: "/ops",
      note: "Tracking rollout",
      nowMs: t0,
    });
    store.observe({
      db: srv.engine.db,
      principal: pA,
      sessionTag: "hb-a",
      realmId: opsSub.id,
      actionKind: "write",
      activity: 'wrote finding: "Worker A sub write"',
      keys: ["service:worker"],
      mode: "working",
      nowMs: t0 + 60_000,
    });
    // Agent B writes in /ops/sub at t0+90s (newer action than A!)
    store.observe({
      db: srv.engine.db,
      principal: pB,
      sessionTag: "hb-b",
      realmId: opsSub.id,
      actionKind: "write",
      activity: 'wrote finding: "Worker B sub write"',
      keys: ["service:worker"],
      mode: "working",
      nowMs: t0 + 90_000,
    });

    // At t0+180s, Agent A sends an unchanged keepalive heartbeat on /ops
    store.declare({
      db: srv.engine.db,
      principal: pA,
      sessionId: "hb-a",
      realmRef: "/ops",
      event: "heartbeat",
      nowMs: t0 + 180_000,
    });

    const list = store.listVisibleWithNow({
      db: srv.engine.db,
      principal: pA,
      nowMs: t0 + 180_000,
    });
    const rowA = list.pulses.find((p) => p.sessionTag === "hb-a")!;
    const rowB = list.pulses.find((p) => p.sessionTag === "hb-b")!;
    expect(rowA.lastSeenAt).toBe(new Date(t0 + 180_000).toISOString());
    expect(rowA.online).toBe(true);
    // Keepalive heartbeat MUST NOT bump lastActionAt past t0+60s -> B (t0+90s) STILL ranks first!
    expect(rowA.lastActionAt).toBe(new Date(t0 + 60_000).toISOString());
    expect(rowB.lastActionAt).toBe(new Date(t0 + 90_000).toISOString());
    expect(list.pulses[0]!.sessionTag).toBe("hb-b");
    expect(list.pulses[1]!.sessionTag).toBe("hb-a");
    // Cross-realm active write in /ops/sub MUST keep mode="working" and workingRoots=2!
    expect(rowA.mode).toBe("working");
    const workerGroup = list.inFlight.find((g) => g.key === "service:worker");
    expect(workerGroup).toBeDefined();
    expect(workerGroup!.workingRoots).toBe(2);
    expect(workerGroup!.hasCollision).toBe(true);

    await admin.close();
  });
});
