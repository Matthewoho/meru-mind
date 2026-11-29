import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  effectiveWriteScope,
  MindPulseStore,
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
