import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getActorPulseVisibility,
  MAX_COOKIE_SESSIONS_PER_PRINCIPAL,
  MAX_TRAIL_ITEMS,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  setActorPulseVisibility,
  STALE_EVICT_MS,
  startMindServer,
  type MindServerHandle,
  type Principal,
  type PulseDeclareResult,
  type PulseEntry,
  type PulseListResult,
  type WhoamiResult,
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

describe("v0.8.17 — MindPulse Cursor Model, Intersection Audience, Human Visibility & Cookie Isolation", () => {
  it("1. tree audience matrix: root human Cookie reading /meru/mind entry is visible to /meru/mind & /meru, while /acme sees nothing", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t1-matrix-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
      sessionId: "admin-seed",
    });
    await admin.createRealm({ parentRef: "/", slug: "meru", name: "Meru" });
    await admin.createRealm({ parentRef: "/meru", slug: "mind", name: "Mind" });
    await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    await admin.setOrgPolicy({ policy: "tree" });

    const mindTok = await admin.createToken({
      actorId: "mind-agent",
      actorKind: "agent",
      boundRealmRef: "/meru/mind",
    });
    const meruTok = await admin.createToken({
      actorId: "meru-agent",
      actorKind: "agent",
      boundRealmRef: "/meru",
    });
    const acmeTok = await admin.createToken({
      actorId: "acme-agent",
      actorKind: "agent",
      boundRealmRef: "/acme",
    });

    const mindSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: mindTok.token,
      sessionId: "mind-seed",
    });
    const mindEntry = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "MIND_INTERNAL_BENCHMARK_817",
      body: "Kernel latency finding.",
    });

    // Clear setup pulses so assertions isolate Matthew's Cookie session cleanly
    srv.pulseStore.removeAllForActor(srv.orgId, "matthew");

    const cookie = await mintCookiePair(srv.url, rootTok.token);
    const showRes = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(mindEntry.record.id)}`,
      {
        headers: {
          Cookie: cookie,
          "X-Meru-Session-Id": "studio-tab-1",
          "X-Meru-Client": "browser",
        },
      },
    );
    expect(showRes.status).toBe(200);

    const cursorRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "studio-tab-1",
      },
      body: JSON.stringify({
        realmRef: "/meru/mind",
        cursorRef: mindEntry.record.id,
        clientHint: "browser",
      }),
    });
    expect(cursorRes.status).toBe(200);

    // /meru/mind agent sees Matthew's cursor + read item
    const mindPulse = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${mindTok.token}` },
      })
    ).json()) as PulseListResult;
    const matthewInMind = mindPulse.pulses.find((p) => p.actorId === "matthew");
    expect(matthewInMind).toBeDefined();
    expect(matthewInMind!.sessionTag).toBeNull();
    expect(matthewInMind!.realmPath).toBe("/meru/mind");
    expect(matthewInMind!.cursor?.realmPath).toBe("/meru/mind");
    expect(matthewInMind!.cursor?.targetRef).toBe(mindEntry.record.id);
    expect(matthewInMind!.trail).toHaveLength(1);
    expect(matthewInMind!.trail[0]!.kind).toBe("read");
    expect(matthewInMind!.trail[0]!.targetRef).toBe(mindEntry.record.id);
    expect(matthewInMind!.trail[0]!.summary).toContain("MIND_INTERNAL_BENCHMARK_817");

    // /meru parent agent also sees Matthew's cursor + read item
    const meruPulse = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${meruTok.token}` },
      })
    ).json()) as PulseListResult;
    const matthewInMeru = meruPulse.pulses.find((p) => p.actorId === "matthew");
    expect(matthewInMeru).toBeDefined();
    expect(matthewInMeru!.cursor?.realmPath).toBe("/meru/mind");
    expect(matthewInMeru!.cursor?.targetRef).toBe(mindEntry.record.id);

    // /acme unrelated branch sees NOTHING (zero Matthew row, zero /meru/mind leak)
    const acmeRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${acmeTok.token}` },
    });
    expect(acmeRes.status).toBe(200);
    const acmeRaw = await acmeRes.text();
    const acmePulse = JSON.parse(acmeRaw) as PulseListResult;
    expect(acmePulse.pulses.some((p) => p.actorId === "matthew")).toBe(false);
    expect(acmeRaw).not.toContain("/meru/mind");
    expect(acmeRaw).not.toContain("MIND_INTERNAL_BENCHMARK_817");
    expect(acmeRaw).not.toContain(mindEntry.record.id);

    await mindSurf.close();
    await admin.close();
  });

  it("2. covert channel closed: /a reading / entry & show / is invisible to /b (NO row), while /a peer & /a/x see cursor + read trail", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t2-covert-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.createRealm({ parentRef: "/", slug: "a", name: "Branch A" });
    await admin.createRealm({ parentRef: "/a", slug: "x", name: "Branch A-X" });
    await admin.createRealm({ parentRef: "/", slug: "b", name: "Branch B" });
    const rootEntry = await admin.write({
      in: "/",
      kind: "decision",
      appliesWhen: "When applying shared org constitution across branches",
      title: "SHARED_ORG_CONSTITUTION",
      body: "Visible read-only to all branches.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const tokA1 = await admin.createToken({
      actorId: "agent-a1",
      actorKind: "agent",
      boundRealmRef: "/a",
    });
    const tokA2 = await admin.createToken({
      actorId: "agent-a2",
      actorKind: "agent",
      boundRealmRef: "/a",
    });
    const tokAX = await admin.createToken({
      actorId: "agent-ax",
      actorKind: "agent",
      boundRealmRef: "/a/x",
    });
    const tokB = await admin.createToken({
      actorId: "agent-b",
      actorKind: "agent",
      boundRealmRef: "/b",
    });

    const surfA1 = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokA1.token,
      sessionId: "a1-sess",
      clientHint: "codex",
    });
    await surfA1.show({ ref: rootEntry.record.id });
    await surfA1.show({ ref: "/" });

    // /b sees NO row for agent-a1 (blocked by Legal(/a))
    const pulseB = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokB.token}` },
      })
    ).json()) as PulseListResult;
    expect(pulseB.pulses.some((p) => p.actorId === "agent-a1")).toBe(false);
    expect(pulseB.pulses.some((p) => p.sessionTag === "a1-sess")).toBe(false);

    // /a peer and /a/x descendant both see agent-a1's cursor (/) and read trail, while realmPath stays /a
    for (const viewerTok of [tokA2.token, tokAX.token]) {
      const pulse = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${viewerTok}` },
        })
      ).json()) as PulseListResult;
      const rowA1 = pulse.pulses.find((p) => p.actorId === "agent-a1");
      expect(rowA1).toBeDefined();
      expect(rowA1!.realmPath).toBe("/a");
      expect(rowA1!.cursor?.realmPath).toBe("/");
      expect(rowA1!.cursor?.targetRef).toBeUndefined();
      expect(rowA1!.trail).toHaveLength(1);
      expect(rowA1!.trail[0]!.summary).toContain("SHARED_ORG_CONSTITUTION");
    }

    await surfA1.close();
    await admin.close();
  });

  it("3. pulseVisibility='private': retroactive stealth hides cursor/reads/bare presence from peers & descendants in tree & open modes, while self, ancestors & writes stay visible", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t3-stealth-"),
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
    });
    await admin.createRealm({ parentRef: "/", slug: "eng", name: "Engineering" });
    await admin.createRealm({ parentRef: "/eng", slug: "api", name: "API" });
    await admin.createRealm({ parentRef: "/", slug: "sales", name: "Sales" });
    await admin.setOrgPolicy({ policy: "tree" });

    const engHumanTok = await admin.createToken({
      actorId: "alice",
      actorKind: "human",
      boundRealmRef: "/eng",
    });
    const engPeerTok = await admin.createToken({
      actorId: "bob-peer",
      actorKind: "agent",
      boundRealmRef: "/eng",
    });
    const apiChildTok = await admin.createToken({
      actorId: "api-bot",
      actorKind: "agent",
      boundRealmRef: "/eng/api",
    });
    const salesTok = await admin.createToken({
      actorId: "sales-bot",
      actorKind: "agent",
      boundRealmRef: "/sales",
    });

    const engSeed = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: engPeerTok.token,
    });
    const engEntry = await engSeed.write({
      in: "/eng",
      kind: "finding",
      title: "ENG_LATENCY_INVESTIGATION",
      body: "Trace details.",
    });

    // Default whoami omits pulseVisibility (byte-identical default)
    const whoDefault = (await (
      await fetch(`${srv.url}/v1/whoami`, {
        headers: { Authorization: `Bearer ${engHumanTok.token}` },
      })
    ).json()) as WhoamiResult;
    expect("pulseVisibility" in whoDefault).toBe(false);
    expect(getActorPulseVisibility(srv.engine.db, srv.orgId, "alice")).toBe("scoped");

    // Validation & fail-fast tests on POST /v1/me/profile
    const emptyBodyRes = await fetch(`${srv.url}/v1/me/profile`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(emptyBodyRes.status).toBe(400);

    const invalidVisRes = await fetch(`${srv.url}/v1/me/profile`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        displayName: "ShouldNotPersist",
        pulseVisibility: "invisible",
      }),
    });
    expect(invalidVisRes.status).toBe(400);
    expect(srv.engine.db.getActor(srv.orgId, "alice")?.displayName ?? null).toBeNull();

    const agentVisRes = await fetch(`${srv.url}/v1/me/profile`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engPeerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pulseVisibility: "private" }),
    });
    expect(agentVisRes.status).toBe(403);

    // Mint Alice's Cookie session BEFORE toggling visibility (verifies live projection, independent of cached UiSession!)
    const aliceCookie = await mintCookiePair(srv.url, engHumanTok.token);

    // Set displayName first so we verify visibility-only update preserves it
    const setNameRes = await fetch(`${srv.url}/v1/me/profile`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ displayName: "Alice Eng" }),
    });
    expect(setNameRes.status).toBe(200);
    expect(await setNameRes.json()).toEqual({
      actorId: "alice",
      displayName: "Alice Eng",
      role: "member",
      pulseVisibility: "scoped",
    });

    // Alice (Cookie) reads engEntry and sets cursor while still "scoped"
    await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(engEntry.record.id)}`,
      {
        headers: {
          Cookie: aliceCookie,
          "X-Meru-Session-Id": "alice-tab",
        },
      },
    );
    await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "alice-tab",
      },
      body: JSON.stringify({
        realmRef: "/eng",
        cursorRef: engEntry.record.id,
      }),
    });

    // While "scoped", both peer (/eng) and descendant (/eng/api) see Alice's read + cursor
    for (const tok of [engPeerTok.token, apiChildTok.token]) {
      const p = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${tok}` },
        })
      ).json()) as PulseListResult;
      const row = p.pulses.find((x) => x.actorId === "alice");
      expect(row).toBeDefined();
      expect(row!.cursor?.targetRef).toBe(engEntry.record.id);
      expect(row!.trail).toHaveLength(1);
    }

    // Now Alice toggles pulseVisibility -> "private" via Cookie (omitting displayName!)
    const setPrivRes = await fetch(`${srv.url}/v1/me/profile`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pulseVisibility: "private" }),
    });
    expect(setPrivRes.status).toBe(200);
    expect(await setPrivRes.json()).toEqual({
      actorId: "alice",
      displayName: "Alice Eng",
      role: "member",
      pulseVisibility: "private",
    });

    // whoami emits pulseVisibility: "private" for human Alice
    const whoPriv = (await (
      await fetch(`${srv.url}/v1/whoami`, {
        headers: { Cookie: aliceCookie },
      })
    ).json()) as WhoamiResult;
    expect(whoPriv.pulseVisibility).toBe("private");

    // Retroactively hidden from peer (/eng) and descendant (/eng/api)!
    for (const tok of [engPeerTok.token, apiChildTok.token]) {
      const p = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${tok}` },
        })
      ).json()) as PulseListResult;
      expect(p.pulses.some((x) => x.actorId === "alice")).toBe(false);
    }

    // Self (Alice via Bearer OR Cookie) AND ancestor-bound viewer (root-owner on /) STILL see cursor & read trail!
    for (const hdrs of [
      { Authorization: `Bearer ${engHumanTok.token}` },
      { Cookie: aliceCookie },
      { Authorization: `Bearer ${rootTok.token}` },
    ]) {
      const p = (await (
        await fetch(`${srv.url}/v1/pulse`, { headers: hdrs })
      ).json()) as PulseListResult;
      const row = p.pulses.find((x) => x.actorId === "alice");
      expect(row).toBeDefined();
      expect(row!.cursor?.targetRef).toBe(engEntry.record.id);
      expect(row!.trail).toHaveLength(1);
    }

    // Also verify bare presence (Bearer heartbeat without declaredMs) is hidden under stealth
    await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "alice-bare-hb", realmRef: "/eng" }),
    });
    const peerAfterBareHb = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${engPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    expect(peerAfterBareHb.pulses.some((x) => x.actorId === "alice")).toBe(false);

    // Now Alice performs a WRITE -> write trail & lastWrite REMAIN visible to peers & descendants,
    // while read trail & cursor STAY hidden!
    const writeRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Cookie: aliceCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "alice-tab",
      },
      body: JSON.stringify({
        in: "/eng",
        kind: "finding",
        title: "ALICE_COMMITTED_FINDING",
        body: "Committed to ledger.",
      }),
    });
    expect(writeRes.status).toBe(200);

    const peerAfterWrite = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${engPeerTok.token}` },
      })
    ).json()) as PulseListResult;
    const aliceWriteRow = peerAfterWrite.pulses.find((x) => x.actorId === "alice");
    expect(aliceWriteRow).toBeDefined();
    expect(aliceWriteRow!.cursor).toBeNull();
    expect(aliceWriteRow!.lastWrite?.summary).toContain("ALICE_COMMITTED_FINDING");
    expect(aliceWriteRow!.trail).toHaveLength(1);
    expect(aliceWriteRow!.trail[0]!.kind).toBe("write");
    expect(JSON.stringify(aliceWriteRow)).not.toContain("ENG_LATENCY_INVESTIGATION");

    // Switch org to `open` policy: stealth MUST behave identically (structural ancestor check, not ledgerSet!)
    await admin.setOrgPolicy({ policy: "open" });
    // Sibling /sales is NOT an ancestor of /eng -> STILL cannot see Alice's read or cursor (only write)!
    const salesInOpen = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${salesTok.token}` },
      })
    ).json()) as PulseListResult;
    const aliceInSales = salesInOpen.pulses.find((x) => x.actorId === "alice");
    expect(aliceInSales).toBeDefined();
    expect(aliceInSales!.cursor).toBeNull();
    expect(aliceInSales!.trail.every((t) => t.kind === "write")).toBe(true);
    expect(JSON.stringify(aliceInSales)).not.toContain("ENG_LATENCY_INVESTIGATION");

    // Root ancestor STILL sees Alice's cursor & read item under open mode
    const rootInOpen = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const aliceInRootOpen = rootInOpen.pulses.find((x) => x.actorId === "alice");
    expect(aliceInRootOpen!.cursor?.targetRef).toBe(engEntry.record.id);
    expect(aliceInRootOpen!.trail.some((t) => t.kind === "read")).toBe(true);

    // Agent token sharing the same actorId is NOT affected by human pulseVisibility meta
    setActorPulseVisibility(srv.engine.db, srv.orgId, "bob-peer", "private");
    const whoAgent = (await (
      await fetch(`${srv.url}/v1/whoami`, {
        headers: { Authorization: `Bearer ${engPeerTok.token}` },
      })
    ).json()) as WhoamiResult;
    expect("pulseVisibility" in whoAgent).toBe(false);

    // Toggling Alice back to "scoped" removes pulseVisibility from whoami and restores visibility
    const setScopedRes = await fetch(`${srv.url}/v1/me/profile`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pulseVisibility: "scoped" }),
    });
    expect(setScopedRes.status).toBe(200);
    const whoScoped = (await (
      await fetch(`${srv.url}/v1/whoami`, {
        headers: { Authorization: `Bearer ${engHumanTok.token}` },
      })
    ).json()) as WhoamiResult;
    expect("pulseVisibility" in whoScoped).toBe(false);

    await engSeed.close();
    await admin.close();
  });

  it("4. Cookie intent layer closed: note/keys/mode/event/parentSessionId/extra focus silently stripped with 200; session_end deletes own tab", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t4-cookie-intent-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const peerTok = srv.createToken({
      actorId: "peer-agent",
      actorKind: "agent",
    });
    const cookie = await mintCookiePair(srv.url, rootTok.token);

    const resp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "tab-intent-probe",
        "X-Meru-Pulse-Note": encodeURIComponent("HEADER_NOTE_ENG-77"),
      },
      body: JSON.stringify({
        realmRef: "/",
        note: "Working on ENG-42 secret intent note " + "x".repeat(200),
        keys: ["ENG-42", "service:auth", "branch:repo@fix/abc"],
        focus: ["/", "a", "b", "c", "d", "e"],
        mode: "working",
        source: "hook",
        event: "turn_start",
        parentSessionId: "forged-parent-session",
        clientHint: "browser",
      }),
    });
    expect(resp.status).toBe(200);
    const selfPulse = (await resp.json()) as PulseDeclareResult;
    expect(selfPulse.sessionTag).toBeNull();
    expect(selfPulse.parentSessionId).toBeNull();
    expect(selfPulse.note).toBeNull();
    expect(selfPulse.focus).toEqual([]);
    expect(selfPulse.keys).toEqual([]);
    expect(selfPulse.mode).toBe("observing");
    expect(selfPulse.source).toBe("declared");
    expect(selfPulse.overlaps).toEqual([]);
    expect(selfPulse.unkeyedPeers).toBe(0);
    expect(selfPulse.cursor?.realmPath).toBe("/");
    expect(selfPulse.cursor?.targetRef).toBeUndefined();

    // Peer viewing GET /v1/pulse sees zero leaked note/keys/inFlight
    const peerRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${peerTok.token}` },
    });
    const peerRaw = await peerRes.text();
    expect(peerRaw).not.toContain("ENG-42");
    expect(peerRaw).not.toContain("ENG-77");
    expect(peerRaw).not.toContain("service:auth");
    expect(peerRaw).not.toContain("forged-parent-session");
    const peerJson = JSON.parse(peerRaw) as PulseListResult;
    expect(peerJson.inFlight).toEqual([]);

    // session_end via Cookie deletes caller's own tab session cleanly
    const endRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "tab-intent-probe",
      },
      body: JSON.stringify({ event: "session_end" }),
    });
    expect(endRes.status).toBe(200);
    const afterEnd = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${peerTok.token}` },
      })
    ).json()) as PulseListResult;
    expect(afterEnd.pulses.some((p) => p.actorId === "matthew")).toBe(false);
  });

  it("5. Cookie cursor allows read-only readable realms and downgrades cross-realm/secret/confidential/nonexistent cursorRef to realm-only", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t5-cookie-cursor-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const child = await admin.createRealm({
      parentRef: "/",
      slug: "child",
      name: "Child",
    });
    await admin.createRealm({ parentRef: "/", slug: "other", name: "Other" });
    await admin.setOrgPolicy({ policy: "tree" });

    const childTok = await admin.createToken({
      actorId: "child-writer",
      actorKind: "human",
      boundRealmRef: "/child",
    });
    const otherTok = await admin.createToken({
      actorId: "other-writer",
      actorKind: "human",
      boundRealmRef: "/other",
    });
    const childSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: childTok.token,
    });
    const otherSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: otherTok.token,
    });

    const childObj = await childSurf.createObject({
      in: "/child",
      kind: "service",
      name: "payments",
    });
    await childSurf.updateObjectAliases({
      ref: childObj.object.id,
      add: ["pay-alias"],
    });
    const publicRec = await childSurf.write({
      in: "/child",
      kind: "finding",
      title: "Public child note",
      body: "Visible.",
    });
    const confRec = await childSurf.write({
      in: "/child",
      kind: "finding",
      title: "Confidential child note",
      body: "Restricted.",
      sensitivity: "confidential",
    });
    const secretRec = await childSurf.write({
      in: "/child",
      kind: "finding",
      title: "Secret child note",
      body: "Top secret.",
      sensitivity: "secret",
    });
    const otherRec = await otherSurf.write({
      in: "/other",
      kind: "finding",
      title: "Other branch entry",
      body: "Other branch.",
    });

    const rootCookie = await mintCookiePair(srv.url, rootTok.token);
    const cookieHeaders = {
      Cookie: rootCookie,
      Origin: srv.url,
      "Content-Type": "application/json",
      "X-Meru-Session-Id": "tab-cursor-guard",
    };

    // Valid read-only descendant realm + public entry -> 200 with cursor.targetRef
    const okEntryRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/child",
        cursorRef: publicRec.record.id,
      }),
    });
    expect(okEntryRes.status).toBe(200);
    const okEntry = (await okEntryRes.json()) as PulseEntry;
    expect(okEntry.cursor?.realmId).toBe(child.id);
    expect(okEntry.cursor?.realmPath).toBe("/child");
    expect(okEntry.cursor?.targetRef).toBe(publicRec.record.id);

    // Valid object alias canonicalizes to kind:name
    const okAliasRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/child",
        cursorRef: "service:pay-alias",
      }),
    });
    expect(okAliasRes.status).toBe(200);
    const okAlias = (await okAliasRes.json()) as PulseEntry;
    expect(okAlias.cursor?.targetRef).toBe("service:payments");

    // Cross-realm, confidential, secret, nonexistent -> all 200 and silently downgraded to realm-only
    for (const badRef of [
      otherRec.record.id,
      confRec.record.id,
      secretRec.record.id,
      "rec_does_not_exist_9999",
      "service:nonexistent",
      "/other",
    ]) {
      const r = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({ realmRef: "/child", cursorRef: badRef }),
      });
      expect(r.status, `cursorRef=${badRef} should return 200`).toBe(200);
      const body = (await r.json()) as PulseEntry;
      expect(body.cursor?.realmPath).toBe("/child");
      expect(
        body.cursor?.targetRef,
        `cursorRef=${badRef} must downgrade to realm-only`,
      ).toBeUndefined();
    }

    // Invisible sibling realmRef for /child Cookie returns 404 NOT_FOUND
    const childCookie = await mintCookiePair(srv.url, childTok.token);
    const invisibleRealmRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: childCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ realmRef: "/other" }),
    });
    expect(invisibleRealmRes.status).toBe(404);

    await childSurf.close();
    await otherSurf.close();
    await admin.close();
  });

  it("6. navigate-away non-stickiness & WS revalidation resilience: background show A neither hijacks cursor nor duplicates/refreshes trail[0]", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t6-nav-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.createRealm({ parentRef: "/", slug: "meru", name: "Meru" });
    await admin.createRealm({ parentRef: "/meru", slug: "mind", name: "Mind" });
    await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    await admin.createRealm({ parentRef: "/acme", slug: "sla", name: "SLA" });
    await admin.setOrgPolicy({ policy: "tree" });

    const mindTok = await admin.createToken({
      actorId: "mind-seed",
      actorKind: "agent",
      boundRealmRef: "/meru/mind",
    });
    const mindSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: mindTok.token,
    });
    const entryA = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "ENTRY_A_NON_STICKY",
      body: "Entry A body.",
    });

    srv.pulseStore.removeAllForActor(srv.orgId, "matthew");
    const cookie = await mintCookiePair(srv.url, rootTok.token);
    const tabHeaders = {
      Cookie: cookie,
      Origin: srv.url,
      "Content-Type": "application/json",
      "X-Meru-Session-Id": "studio-nav-tab",
    };

    // Step 1: Show A via Cookie -> pushes trail[0] = read A
    const show1 = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(entryA.record.id)}`,
      { headers: { Cookie: cookie, "X-Meru-Session-Id": "studio-nav-tab" } },
    );
    expect(show1.status).toBe(200);

    // Step 2: Cookie POST cursor A
    const postA = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: tabHeaders,
      body: JSON.stringify({
        realmRef: "/meru/mind",
        cursorRef: entryA.record.id,
      }),
    });
    expect(postA.status).toBe(200);
    const pulseA = (await postA.json()) as PulseEntry;
    expect(pulseA.cursor?.realmPath).toBe("/meru/mind");
    expect(pulseA.cursor?.targetRef).toBe(entryA.record.id);
    expect(pulseA.trail).toHaveLength(1);
    const originalReadAt = pulseA.trail[0]!.at;
    const originalCursorAt = pulseA.cursor!.at;

    // Wait a tiny tick so any spurious timestamp overwrite is detectable
    await new Promise((r) => setTimeout(r, 25));

    // Keepalive with identical cursor preserves cursor.at while updating lastSeenAt
    const keepaliveA = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: tabHeaders,
      body: JSON.stringify({
        realmRef: "/meru/mind",
        cursorRef: entryA.record.id,
      }),
    });
    const pulseKeepalive = (await keepaliveA.json()) as PulseEntry;
    expect(pulseKeepalive.cursor!.at).toBe(originalCursorAt);

    // Step 3: Navigate away -> Cookie POST cursor /acme/sla (no cursorRef)
    const postSla = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: tabHeaders,
      body: JSON.stringify({ realmRef: "/acme/sla" }),
    });
    expect(postSla.status).toBe(200);
    const pulseSla = (await postSla.json()) as PulseEntry;
    expect(pulseSla.realmPath).toBe("/acme/sla");
    expect(pulseSla.cursor?.realmPath).toBe("/acme/sla");
    expect(pulseSla.cursor?.targetRef).toBeUndefined();
    expect(pulseSla.trail).toHaveLength(1);
    expect(pulseSla.trail[0]!.targetRef).toBe(entryA.record.id);
    expect(pulseSla.trail[0]!.at).toBe(originalReadAt);

    await new Promise((r) => setTimeout(r, 25));

    // Step 4: Simulate Studio background WS revalidation re-fetching show(A) via Cookie!
    const bgShow = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(entryA.record.id)}`,
      {
        headers: {
          Cookie: cookie,
          "X-Meru-Session-Id": "studio-nav-tab",
          "X-Meru-Pulse-Revalidate": "1",
        },
      },
    );
    expect(bgShow.status).toBe(200);

    const afterBg = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const matthewRow = afterBg.pulses.find((p) => p.actorId === "matthew");
    expect(matthewRow).toBeDefined();
    // Cursor MUST remain on /acme/sla with no targetRef; trail[0] MUST NOT duplicate or refresh!
    expect(matthewRow!.realmPath).toBe("/acme/sla");
    expect(matthewRow!.cursor?.realmPath).toBe("/acme/sla");
    expect(matthewRow!.cursor?.targetRef).toBeUndefined();
    expect(matthewRow!.trail).toHaveLength(1);
    expect(matthewRow!.trail[0]!.targetRef).toBe(entryA.record.id);
    expect(matthewRow!.trail[0]!.at).toBe(originalReadAt);

    // Step 5: Foreground manual reopen of A (no X-Meru-Pulse-Revalidate header) MUST refresh read A!
    await new Promise((r) => setTimeout(r, 25));
    const manualShow = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(entryA.record.id)}`,
      { headers: { Cookie: cookie, "X-Meru-Session-Id": "studio-nav-tab" } },
    );
    expect(manualShow.status).toBe(200);
    const afterManual = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const matthewManual = afterManual.pulses.find((p) => p.actorId === "matthew")!;
    expect(matthewManual.trail).toHaveLength(1);
    expect(matthewManual.trail[0]!.targetRef).toBe(entryA.record.id);
    expect(Date.parse(matthewManual.trail[0]!.at)).toBeGreaterThan(
      Date.parse(originalReadAt),
    );

    await mindSurf.close();
    await admin.close();
  });

  it("7. Bearer zero regression: working /eng agent reading root entry & show / keeps realmId=/eng with zero false root overlap, and confidential show omits cursor.targetRef", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t7-bearer-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const eng = await admin.createRealm({
      parentRef: "/",
      slug: "eng",
      name: "Engineering",
    });
    const rootEntry = await admin.write({
      in: "/",
      kind: "decision",
      appliesWhen: "When evaluating org-wide root policy",
      title: "Org-wide root policy",
      body: "Root policy details.",
    });
    const rootConf = await admin.write({
      in: "/",
      kind: "finding",
      title: "Root confidential memo",
      body: "Confidential details.",
      sensitivity: "confidential",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const engTok = await admin.createToken({
      actorId: "eng-worker",
      actorKind: "agent",
      boundRealmRef: "/eng",
    });
    const rootWorkerTok = await admin.createToken({
      actorId: "root-worker",
      actorKind: "agent",
    });

    const engSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: engTok.token,
      sessionId: "eng-main",
      clientHint: "codex",
    });
    await engSurf.write({
      in: "/eng",
      kind: "finding",
      title: "Shipping auth service fix",
      body: "Done.",
    });
    // Glance at root entry, then confidential root entry, then show /
    await engSurf.show({ ref: rootEntry.record.id });
    const afterPublicRead = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const rowAfterPublic = afterPublicRead.pulses.find(
      (p) => p.sessionTag === "eng-main",
    )!;
    expect(rowAfterPublic.realmId).toBe(eng.id);
    expect(rowAfterPublic.realmPath).toBe("/eng");
    expect(rowAfterPublic.cursor?.realmPath).toBe("/");
    expect(rowAfterPublic.cursor?.targetRef).toBe(rootEntry.record.id);

    await engSurf.show({ ref: rootConf.record.id });
    const afterConfRead = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const rowAfterConf = afterConfRead.pulses.find(
      (p) => p.sessionTag === "eng-main",
    )!;
    expect(rowAfterConf.cursor?.realmPath).toBe("/");
    expect(rowAfterConf.cursor?.targetRef).toBeUndefined();

    await engSurf.show({ ref: "/" });

    // Root worker declaring on "/" MUST get ZERO false same-realm overlap with eng-worker!
    const rootDeclRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootWorkerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "root-main",
        realmRef: "/",
        mode: "working",
      }),
    });
    expect(rootDeclRes.status).toBe(200);
    const rootDecl = (await rootDeclRes.json()) as PulseDeclareResult;
    expect(
      rootDecl.overlaps.some((o) => o.actorId === "eng-worker"),
    ).toBe(false);

    const engRowFinal = (
      (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult
    ).pulses.find((p) => p.sessionTag === "eng-main")!;
    expect(engRowFinal.realmId).toBe(eng.id);
    expect(engRowFinal.realmPath).toBe("/eng");
    expect(engRowFinal.cursor?.realmPath).toBe("/");
    expect(engRowFinal.cursor?.targetRef).toBeUndefined();

    await engSurf.close();
    await admin.close();
  });

  it("8. Cookie per-principal cap (MAX_COOKIE_SESSIONS_PER_PRINCIPAL=16): 17th tab evicts oldest lastSeenMs while 30 Bearer sessions coexist", async () => {
    expect(MAX_COOKIE_SESSIONS_PER_PRINCIPAL).toBe(16);

    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t8-cap-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const cookiePrincipal: Principal = {
      tokenId: "tok_human_1",
      orgId: srv.orgId,
      actor: { id: "matthew", kind: "human" },
      boundRealmId: rootRealm.id,
      boundSource: "cookie",
      authKind: "cookie",
    };
    const bearerPrincipal: Principal = {
      tokenId: "tok_human_1",
      orgId: srv.orgId,
      actor: { id: "matthew", kind: "human" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const store = new MindPulseStore();
    const t0 = 1_760_000_000_000;

    // Open 17 Cookie tabs with strictly increasing lastSeenMs
    const tabIds: string[] = [];
    for (let i = 1; i <= 17; i += 1) {
      const res = store.declare({
        db: srv.engine.db,
        principal: cookiePrincipal,
        sessionId: `tab-${i}`,
        realmRef: "/",
        nowMs: t0 + i * 1_000,
      });
      tabIds.push(res.sessionId);
    }

    const visibleAfter17 = store.listVisible({
      db: srv.engine.db,
      principal: cookiePrincipal,
      nowMs: t0 + 18_000,
    });
    expect(visibleAfter17).toHaveLength(16);
    // Oldest tab (tab-1) evicted; tab-2..tab-17 retained
    const visibleIds = new Set(visibleAfter17.map((p) => p.sessionId));
    expect(visibleIds.has(tabIds[0]!)).toBe(false);
    for (let i = 1; i < 17; i += 1) {
      expect(visibleIds.has(tabIds[i]!)).toBe(true);
    }

    // Refresh tab-2 so tab-3 becomes the oldest, then add tab-18 -> tab-3 evicted, tab-2 kept!
    store.declare({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionId: "tab-2",
      realmRef: "/",
      nowMs: t0 + 20_000,
    });
    const tab18 = store.declare({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionId: "tab-18",
      realmRef: "/",
      nowMs: t0 + 21_000,
    });
    const visibleAfter18 = store.listVisible({
      db: srv.engine.db,
      principal: cookiePrincipal,
      nowMs: t0 + 22_000,
    });
    expect(visibleAfter18).toHaveLength(16);
    const ids18 = new Set(visibleAfter18.map((p) => p.sessionId));
    expect(ids18.has(tabIds[1]!)).toBe(true); // tab-2 refreshed -> kept
    expect(ids18.has(tabIds[2]!)).toBe(false); // tab-3 oldest -> evicted
    expect(ids18.has(tab18.sessionId)).toBe(true);

    // 30 Bearer sessions for the exact same actor + tokenId coexist without eviction
    for (let i = 1; i <= 30; i += 1) {
      store.declare({
        db: srv.engine.db,
        principal: bearerPrincipal,
        sessionId: `bearer-${i}`,
        realmRef: "/",
        nowMs: t0 + 30_000 + i * 100,
      });
    }
    const allVisible = store.listVisible({
      db: srv.engine.db,
      principal: bearerPrincipal,
      nowMs: t0 + 40_000,
    });
    expect(allVisible).toHaveLength(16 + 30);
    expect(allVisible.filter((p) => p.sessionTag !== null)).toHaveLength(30);
    expect(allVisible.filter((p) => p.sessionTag === null)).toHaveLength(16);
  });

  it("9. Snapshot v5: discards v3/v4, round-trips boundRealmId/authKind/cursor(+seenMs)/trailBuckets/lastWriteBuckets/lastCursorSeq, drops entries missing boundRealmId, strips Cookie intent & clamps file: cursor to drive", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    const dir = makeTempDir("meru-v0817-t9-snap-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({ actorId: "admin", actorKind: "human" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const eng = await admin.createRealm({ parentRef: "/", slug: "eng", name: "Eng" });
    const ledgerViewerRealm = await admin.createRealm({
      parentRef: "/",
      slug: "ledger-only",
      name: "Ledger Only",
    });
    const rootEntry = await admin.write({
      in: "/",
      kind: "finding",
      title: "Root snap doc",
      body: "Body.",
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.mountRealm({
      viewerRef: "/ledger-only",
      targetRef: "/eng",
      scope: "ledger",
    });

    const t0 = 1_760_000_000_000;

    // 9a. Legacy v3 snapshot is cleanly discarded
    const v3Path = path.join(dir, "pulse-v3.json");
    fs.writeFileSync(
      v3Path,
      JSON.stringify({
        version: 3,
        savedAt: new Date(t0).toISOString(),
        entries: [
          {
            compositeKey: `${srv.orgId}\0old\0tok\0bearer\0s1`,
            principalNamespace: `${srv.orgId}\0old\0tok\0bearer`,
            sessionTag: "s1",
            parentSessionTag: null,
            orgId: srv.orgId,
            homeRealmId: eng.id,
            lastNavRealmId: null,
            actorId: "old",
            actorKind: "agent",
            clientHint: null,
            focus: [],
            declaredKeys: [],
            note: null,
            declaredMs: null,
            declaredMode: "observing",
            trail: [],
            lastWrite: null,
            source: "observed",
            turnPhase: "none",
            turnEndedMs: null,
            heartbeat: false,
            lastSeenMs: t0,
          },
        ],
      }),
      "utf8",
    );
    const v3Loader = new MindPulseStore();
    expect(v3Loader.loadSnapshot(v3Path, t0 + 1_000)).toBe(0);
    expect(v3Loader.size()).toBe(0);

    // 9a2. Legacy v4 snapshot is also cleanly discarded
    const v4LegacyPath = path.join(dir, "pulse-v4-legacy.json");
    fs.writeFileSync(
      v4LegacyPath,
      JSON.stringify({
        version: 4,
        savedAt: new Date(t0).toISOString(),
        entries: [],
      }),
      "utf8",
    );
    expect(v3Loader.loadSnapshot(v4LegacyPath, t0 + 1_000)).toBe(0);

    // 9b. v5 round-trip preserves boundRealmId, authKind, cursor (+seenMs), trailBuckets, lastWriteBuckets & lastCursorSeq
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const engBearer: Principal = {
      tokenId: "tok_eng",
      orgId: srv.orgId,
      actor: { id: "eng-bot", kind: "agent" },
      boundRealmId: eng.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const rootCookieP: Principal = {
      tokenId: "tok_root",
      orgId: srv.orgId,
      actor: { id: "admin", kind: "human" },
      boundRealmId: rootRealm.id,
      boundSource: "cookie",
      authKind: "cookie",
    };
    const store1 = new MindPulseStore();
    store1.observe({
      db: srv.engine.db,
      principal: engBearer,
      sessionTag: "eng-s1",
      realmId: rootRealm.id,
      action: { op: "read_entry", title: "Root snap doc" },
      targetRef: rootEntry.record.id,
      updateCursor: true,
      nowMs: t0,
    });
    store1.declare({
      db: srv.engine.db,
      principal: rootCookieP,
      sessionId: "cookie-tab-1",
      realmRef: "/eng",
      nowMs: t0 + 1_000,
    });

    const v4Path = path.join(dir, "pulse-v5.json");
    store1.saveSnapshot(v4Path, t0 + 2_000);
    const savedV4 = JSON.parse(fs.readFileSync(v4Path, "utf8")) as {
      version: number;
      entries: Array<Record<string, unknown>>;
    };
    expect(savedV4.version).toBe(5);

    // Inject corrupt entries + tampered Cookie intent + spoofed drive cursor into v5 JSON
    savedV4.entries.push(
      {
        // Missing boundRealmId -> MUST be dropped
        compositeKey: `${srv.orgId}\0bad-no-bound\0tok\0bearer\0s1`,
        principalNamespace: `${srv.orgId}\0bad-no-bound\0tok\0bearer`,
        sessionTag: "s1",
        parentSessionTag: null,
        orgId: srv.orgId,
        homeRealmId: eng.id,
        authKind: "bearer",
        cursor: null,
        lastCursorSeq: 0,
        actorId: "bad-no-bound",
        actorKind: "agent",
        clientHint: null,
        focus: [],
        declaredKeys: [],
        note: null,
        declaredMs: null,
        intentSeenMs: null,
        declaredMode: "observing",
        trailBuckets: {},
        lastWriteBuckets: {},
        source: "observed",
        turnPhase: "none",
        turnEndedMs: null,
        heartbeat: false,
        lastSeenMs: t0 + 1_000,
      },
      {
        // Invalid authKind -> MUST be dropped
        compositeKey: `${srv.orgId}\0bad-auth\0tok\0bearer\0s1`,
        principalNamespace: `${srv.orgId}\0bad-auth\0tok\0bearer`,
        sessionTag: "s1",
        parentSessionTag: null,
        orgId: srv.orgId,
        boundRealmId: eng.id,
        homeRealmId: eng.id,
        authKind: "superuser",
        cursor: null,
        lastCursorSeq: 0,
        actorId: "bad-auth",
        actorKind: "agent",
        clientHint: null,
        focus: [],
        declaredKeys: [],
        note: null,
        declaredMs: null,
        intentSeenMs: null,
        declaredMode: "observing",
        trailBuckets: {},
        lastWriteBuckets: {},
        source: "observed",
        turnPhase: "none",
        turnEndedMs: null,
        heartbeat: false,
        lastSeenMs: t0 + 1_000,
      },
      {
        // Tampered Cookie entry trying to smuggle intent + spoof file: cursor as ledger
        compositeKey: `${srv.orgId}\0tampered-cookie\0tok\0cookie\0tab-x`,
        principalNamespace: `${srv.orgId}\0tampered-cookie\0tok\0cookie`,
        sessionTag: "tab-x",
        parentSessionTag: "forged-parent",
        orgId: srv.orgId,
        boundRealmId: eng.id,
        homeRealmId: eng.id,
        authKind: "cookie",
        cursor: {
          realmId: eng.id,
          assetClass: "ledger", // spoofed! file: targetRef MUST clamp to "drive"
          atMs: t0 + 1_000,
          seenMs: t0 + 1_000,
          targetRef: "file:secret-design.md",
          inWriteScope: false,
        },
        lastCursorSeq: 0,
        actorId: "tampered-cookie",
        actorKind: "human",
        clientHint: "browser",
        focus: ["service:forged"],
        declaredKeys: [{ key: "work:linear:ENG-999", ownerRealmId: null }],
        note: "SMUGGLED_COOKIE_NOTE",
        declaredMs: t0 + 1_000,
        intentSeenMs: t0 + 1_000,
        declaredMode: "working",
        trailBuckets: {},
        lastWriteBuckets: {},
        source: "declared",
        turnPhase: "in_turn",
        turnEndedMs: null,
        heartbeat: true,
        lastSeenMs: t0 + 1_000,
      },
    );
    fs.writeFileSync(v4Path, JSON.stringify(savedV4), "utf8");

    const store2 = new MindPulseStore();
    expect(store2.loadSnapshot(v4Path, t0 + 3_000)).toBe(3);

    const rootAdminPrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: srv.orgId,
      actor: { id: "admin", kind: "human" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const restoredAll = store2.listVisible({
      db: srv.engine.db,
      principal: rootAdminPrincipal,
      nowMs: t0 + 3_000,
    });
    expect(restoredAll.some((p) => p.actorId === "bad-no-bound")).toBe(false);
    expect(restoredAll.some((p) => p.actorId === "bad-auth")).toBe(false);

    // eng-bot retained boundRealmId=/eng, cursor=/, inWriteScope=false -> stays anchored on /eng
    const restoredEng = restoredAll.find((p) => p.actorId === "eng-bot")!;
    expect(restoredEng.realmPath).toBe("/eng");
    expect(restoredEng.cursor?.realmPath).toBe("/");
    expect(restoredEng.cursor?.targetRef).toBe(rootEntry.record.id);

    // Cookie tab restored with sessionTag: null and cursor on /eng
    const restoredCookie = restoredAll.find((p) => p.actorId === "admin")!;
    expect(restoredCookie.sessionTag).toBeNull();
    expect(restoredCookie.cursor?.realmPath).toBe("/eng");

    // Tampered cookie entry had intent stripped completely
    const restoredTampered = restoredAll.find((p) => p.actorId === "tampered-cookie")!;
    expect(restoredTampered.note).toBeNull();
    expect(restoredTampered.focus).toEqual([]);
    expect(restoredTampered.keys).toEqual([]);
    expect(restoredTampered.mode).toBe("observing");
    expect(restoredTampered.sessionTag).toBeNull();

    // Ledger-only mount viewer (/ledger-only) MUST NOT see the file:-clamped drive cursor!
    const ledgerViewerPrincipal: Principal = {
      tokenId: "tok_lo",
      orgId: srv.orgId,
      actor: { id: "lo-viewer", kind: "agent" },
      boundRealmId: ledgerViewerRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const ledgerView = store2.listVisible({
      db: srv.engine.db,
      principal: ledgerViewerPrincipal,
      nowMs: t0 + 3_000,
    });
    expect(ledgerView.some((p) => p.actorId === "tampered-cookie")).toBe(false);
    expect(JSON.stringify(ledgerView)).not.toContain("secret-design.md");

    await admin.close();
  });

  it("10. redact & search: redact strips cursor.targetRef to realm-only; human search suppresses query & keeps cursor; /a/x search --in /a invisible to /a/y", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t10-redact-search-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
      sessionId: "admin-sess",
    });
    await admin.createRealm({ parentRef: "/", slug: "a", name: "Branch A" });
    await admin.createRealm({ parentRef: "/a", slug: "x", name: "Branch A-X" });
    await admin.createRealm({ parentRef: "/a", slug: "y", name: "Branch A-Y" });
    await admin.setOrgPolicy({ policy: "tree" });

    const tokA = await admin.createToken({
      actorId: "parent-a",
      actorKind: "agent",
      boundRealmRef: "/a",
    });
    const tokAX = await admin.createToken({
      actorId: "child-ax",
      actorKind: "agent",
      boundRealmRef: "/a/x",
    });
    const tokAY = await admin.createToken({
      actorId: "child-ay",
      actorKind: "agent",
      boundRealmRef: "/a/y",
    });

    const aSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokA.token,
      sessionId: "a-seed",
    });
    const aEntry = await aSurf.write({
      in: "/a",
      kind: "finding",
      title: "SENSITIVE_ENTRY_FOR_REDACT_817",
      body: "Will be redacted.",
    });

    // 10a. Both Cookie & Bearer point cursor at aEntry; redact strips cursor.targetRef to realm-only
    const rootCookie = await mintCookiePair(srv.url, rootTok.token);
    await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: rootCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "redact-cookie-tab",
      },
      body: JSON.stringify({
        realmRef: "/a",
        cursorRef: aEntry.record.id,
      }),
    });
    await admin.show({ ref: aEntry.record.id });

    // Human search suppresses query AND does NOT move Bearer cursor away from aEntry
    await admin.search({ in: "/a", query: "HUMAN_PRIVATE_SEARCH_QUERY_817" });
    const beforeRedact = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const adminBearerBefore = beforeRedact.pulses.find(
      (p) => p.sessionTag === "admin-sess",
    )!;
    expect(adminBearerBefore.cursor?.realmPath).toBe("/a");
    expect(adminBearerBefore.cursor?.targetRef).toBe(aEntry.record.id);
    expect(adminBearerBefore.trail[0]!.kind).toBe("search");
    expect(adminBearerBefore.trail[0]!.summary).toBe("searching");
    expect(JSON.stringify(beforeRedact)).not.toContain(
      "HUMAN_PRIVATE_SEARCH_QUERY_817",
    );

    // Redact aEntry -> cursor.targetRef stripped to realm-only on BOTH Cookie & Bearer sessions!
    await admin.redact({
      entryId: aEntry.record.id,
      reason: "test redaction",
    });
    const afterRedact = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const afterRedactRaw = JSON.stringify(afterRedact);
    expect(afterRedactRaw).not.toContain(aEntry.record.id);
    expect(afterRedactRaw).not.toContain("SENSITIVE_ENTRY_FOR_REDACT_817");

    const cookieAfterRedact = afterRedact.pulses.find(
      (p) => p.actorId === "admin" && p.sessionTag === null,
    )!;
    expect(cookieAfterRedact).toBeDefined();
    expect(cookieAfterRedact.cursor?.realmPath).toBe("/a");
    expect(cookieAfterRedact.cursor?.targetRef).toBeUndefined();

    const bearerAfterRedact = afterRedact.pulses.find(
      (p) => p.sessionTag === "admin-sess",
    )!;
    expect(bearerAfterRedact).toBeDefined();
    expect(bearerAfterRedact.cursor?.realmPath).toBe("/a");
    expect(bearerAfterRedact.cursor?.targetRef).toBeUndefined();

    // 10b. /a/x searching --in /a is visible to /a (parent) and INVISIBLE to /a/y (sibling)
    const axSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokAX.token,
      sessionId: "ax-search-sess",
      clientHint: "codex",
    });
    await axSurf.search({ in: "/a", query: "AX_ANCESTOR_SEARCH_TERM_817" });

    const parentView = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokA.token}` },
      })
    ).json()) as PulseListResult;
    const axInParent = parentView.pulses.find((p) => p.actorId === "child-ax");
    expect(axInParent).toBeDefined();
    expect(axInParent!.realmPath).toBe("/a/x");
    expect(axInParent!.cursor).toBeNull(); // search NEVER moves cursor
    expect(axInParent!.trail[0]!.kind).toBe("search");
    expect(axInParent!.trail[0]!.realmPath).toBe("/a");
    expect(axInParent!.trail[0]!.summary).toContain("AX_ANCESTOR_SEARCH_TERM_817");

    const siblingViewRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${tokAY.token}` },
    });
    const siblingViewRaw = await siblingViewRes.text();
    const siblingView = JSON.parse(siblingViewRaw) as PulseListResult;
    expect(siblingView.pulses.some((p) => p.actorId === "child-ax")).toBe(false);
    expect(siblingViewRaw).not.toContain("AX_ANCESTOR_SEARCH_TERM_817");
    expect(siblingViewRaw).not.toContain("ax-search-sess");

    await axSurf.close();
    await aSurf.close();
    await admin.close();
  });

  it("11. P1-1 timing side-channel closed: hidden browsing freezes lastSeenAt & online=false for both root-to-subrealm Cookie and private-human-after-write", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t11-timing-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const meru = await admin.createRealm({ parentRef: "/", slug: "meru", name: "Meru" });
    const mind = await admin.createRealm({ parentRef: "/meru", slug: "mind", name: "Mind" });
    const acme = await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    const eng = await admin.createRealm({ parentRef: "/", slug: "eng", name: "Eng" });
    await admin.setOrgPolicy({ policy: "tree" });

    const rootEntry = await admin.write({
      in: "/",
      kind: "decision",
      appliesWhen: "When checking root entry timing across branches",
      title: "SHARED_ROOT_ENTRY_TIMING",
      body: "Visible to all branches.",
    });
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;

    const store = new MindPulseStore();
    const t0 = 1_760_000_000_000;

    // Case A: Root Cookie reads shared `/` entry at t0, then moves into unreadable `/meru/mind` at t0+20s and keeps heartbeating at t0+40s
    const rootCookieP: Principal = {
      tokenId: "tok_root_cookie",
      orgId: srv.orgId,
      actor: { id: "matthew", kind: "human" },
      boundRealmId: rootRealm.id,
      boundSource: "cookie",
      authKind: "cookie",
    };
    const acmeViewer: Principal = {
      tokenId: "tok_acme_view",
      orgId: srv.orgId,
      actor: { id: "acme-bot", kind: "agent" },
      boundRealmId: acme.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const mindViewer: Principal = {
      tokenId: "tok_mind_view",
      orgId: srv.orgId,
      actor: { id: "mind-bot", kind: "agent" },
      boundRealmId: mind.id,
      boundSource: "token",
      authKind: "bearer",
    };

    store.observe({
      db: srv.engine.db,
      principal: rootCookieP,
      sessionTag: "root-tab",
      realmId: rootRealm.id,
      action: { op: "read_entry", title: "SHARED_ROOT_ENTRY_TIMING" },
      targetRef: rootEntry.record.id,
      nowMs: t0,
    });
    store.declare({
      db: srv.engine.db,
      principal: rootCookieP,
      sessionId: "root-tab",
      realmRef: "/",
      cursorRef: rootEntry.record.id,
      nowMs: t0,
    });

    // While Matthew is on "/", /acme sees live online=true and lastSeenAt=t0
    const acmeAtT0 = store.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: t0 + 1_000,
    });
    const mAcme0 = acmeAtT0.find((p) => p.actorId === "matthew")!;
    expect(mAcme0.online).toBe(true);
    expect(mAcme0.heartbeat).toBe(true);
    expect(mAcme0.lastSeenAt).toBe(new Date(t0).toISOString());

    // Now Matthew navigates into /meru/mind at t0+20s and keeps heartbeating at t0+40s
    store.declare({
      db: srv.engine.db,
      principal: rootCookieP,
      sessionId: "root-tab",
      realmRef: "/meru/mind",
      nowMs: t0 + 20_000,
    });
    store.declare({
      db: srv.engine.db,
      principal: rootCookieP,
      sessionId: "root-tab",
      realmRef: "/meru/mind",
      nowMs: t0 + 40_000,
    });

    // /acme MUST see lastSeenAt frozen at t0 (zero tick-up!) and online=false / heartbeat=false / cursor=null
    const acmeAtT40 = store.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: t0 + 45_000,
    });
    const mAcme40 = acmeAtT40.find((p) => p.actorId === "matthew")!;
    expect(mAcme40).toBeDefined();
    expect(mAcme40.cursor).toBeNull();
    expect(mAcme40.online).toBe(false);
    expect(mAcme40.heartbeat).toBe(false);
    expect(mAcme40.lastSeenAt).toBe(new Date(t0).toISOString());
    expect(mAcme40.ageSeconds).toBe(45);

    // Meanwhile /meru/mind viewer sees live cursor, online=true, lastSeenAt=t0+40s
    const mindAtT40 = store.listVisible({
      db: srv.engine.db,
      principal: mindViewer,
      nowMs: t0 + 45_000,
    });
    const mMind40 = mindAtT40.find((p) => p.actorId === "matthew")!;
    expect(mMind40.cursor?.realmId).toBe(mind.id);
    expect(mMind40.online).toBe(true);
    expect(mMind40.heartbeat).toBe(true);
    expect(mMind40.lastSeenAt).toBe(new Date(t0 + 40_000).toISOString());

    // Case B: private human writes in /eng at t0, then keeps browsing & heartbeating at t0+20s and t0+40s
    setActorPulseVisibility(srv.engine.db, srv.orgId, "alice-priv", "private");
    const aliceCookieP: Principal = {
      tokenId: "tok_alice_priv",
      orgId: srv.orgId,
      actor: { id: "alice-priv", kind: "human" },
      boundRealmId: eng.id,
      boundSource: "cookie",
      authKind: "cookie",
    };
    const engPeerP: Principal = {
      tokenId: "tok_eng_peer",
      orgId: srv.orgId,
      actor: { id: "bob-eng", kind: "agent" },
      boundRealmId: eng.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const rootViewerP: Principal = {
      tokenId: rootTok.record.id,
      orgId: srv.orgId,
      actor: { id: "matthew", kind: "human" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };

    store.observe({
      db: srv.engine.db,
      principal: aliceCookieP,
      sessionTag: "alice-tab",
      realmId: eng.id,
      action: { op: "write_entry", recordKind: "finding", title: "Private human write" },
      keys: [{ key: "service:qa-gateway", ownerRealmId: eng.id }],
      nowMs: t0,
    });
    store.declare({
      db: srv.engine.db,
      principal: aliceCookieP,
      sessionId: "alice-tab",
      realmRef: "/eng",
      nowMs: t0 + 20_000,
    });
    store.declare({
      db: srv.engine.db,
      principal: aliceCookieP,
      sessionId: "alice-tab",
      realmRef: "/eng",
      nowMs: t0 + 40_000,
    });

    // Same-realm peer sees lastWrite & keys & inFlight intact, but lastSeenAt frozen at t0 and online=false!
    const peerList = store.listVisibleWithNow({
      db: srv.engine.db,
      principal: engPeerP,
      nowMs: t0 + 45_000,
    });
    const aliceForPeer = peerList.pulses.find((p) => p.actorId === "alice-priv")!;
    expect(aliceForPeer).toBeDefined();
    expect(aliceForPeer.cursor).toBeNull();
    expect(aliceForPeer.lastWrite).not.toBeNull();
    expect(aliceForPeer.keys).toContain("service:qa-gateway");
    expect(aliceForPeer.mode).toBe("working");
    expect(aliceForPeer.active).toBe(true);
    expect(aliceForPeer.online).toBe(false);
    expect(aliceForPeer.heartbeat).toBe(false);
    expect(aliceForPeer.lastSeenAt).toBe(new Date(t0).toISOString());
    expect(aliceForPeer.ageSeconds).toBe(45);
    expect(peerList.inFlight.some((w) => w.key === "service:qa-gateway")).toBe(true);

    // Self & ancestor (/) still see live online=true & lastSeenAt=t0+40s
    for (const privViewer of [aliceCookieP, rootViewerP]) {
      const seen = store.listVisible({
        db: srv.engine.db,
        principal: privViewer,
        nowMs: t0 + 45_000,
      });
      const row = seen.find((p) => p.actorId === "alice-priv")!;
      expect(row.online).toBe(true);
      expect(row.heartbeat).toBe(true);
      expect(row.cursor?.realmId).toBe(eng.id);
      expect(row.lastSeenAt).toBe(new Date(t0 + 40_000).toISOString());
    }

    expect(meru.id).toBeTruthy();
    await admin.close();
  });

  it("12. P1-2 Part A: toggling pulseVisibility broadcasts contentless WS pulse_refresh with zero SQLite change_log writes", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t12-ws-pulse-refresh-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const aliceTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
    });
    const bobTok = srv.createToken({
      actorId: "bob",
      actorKind: "human",
      role: "member",
    });
    const aliceCookie = await mintCookiePair(srv.url, aliceTok.token);
    const bobCookie = await mintCookiePair(srv.url, bobTok.token);

    // Connect Bob over raw RFC 6455 WS /v1/ws
    const wsClient = await new Promise<{
      sendMaskedText: (text: string) => void;
      nextFrame: (timeoutMs?: number) => Promise<{ opcode: number; payload: Buffer }>;
      close: () => void;
    }>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: srv.port });
      const key = crypto.randomBytes(16).toString("base64");
      let headerBuf = Buffer.alloc(0);
      let handshakeDone = false;
      let frameBuf = Buffer.alloc(0);
      const waiters: Array<(f: { opcode: number; payload: Buffer }) => void> = [];
      const queue: Array<{ opcode: number; payload: Buffer }> = [];

      const parseFrames = () => {
        while (frameBuf.length >= 2) {
          const opcode = frameBuf[0]! & 0x0f;
          let len = frameBuf[1]! & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (frameBuf.length < 4) return;
            len = frameBuf.readUInt16BE(2);
            offset = 4;
          }
          if (frameBuf.length < offset + len) return;
          const payload = Buffer.from(frameBuf.subarray(offset, offset + len));
          frameBuf = frameBuf.subarray(offset + len);
          const frame = { opcode, payload };
          const w = waiters.shift();
          if (w) w(frame);
          else queue.push(frame);
        }
      };

      socket.on("error", (err) => {
        if (!handshakeDone) reject(err);
      });
      socket.on("connect", () => {
        socket.write(
          [
            "GET /v1/ws HTTP/1.1",
            `Host: 127.0.0.1:${srv.port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Key: ${key}`,
            "Sec-WebSocket-Version: 13",
            `Origin: ${srv.url}`,
            `Cookie: ${bobCookie}`,
            "\r\n",
          ].join("\r\n"),
        );
      });
      socket.on("data", (chunk: Buffer) => {
        if (!handshakeDone) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const sep = headerBuf.indexOf("\r\n\r\n");
          if (sep === -1) return;
          handshakeDone = true;
          frameBuf = headerBuf.subarray(sep + 4);
          parseFrames();
          resolve({
            sendMaskedText: (text: string) => {
              const payload = Buffer.from(text, "utf8");
              const mask = crypto.randomBytes(4);
              const hdr = Buffer.from([0x81, 0x80 | payload.length]);
              const masked = Buffer.alloc(payload.length);
              for (let i = 0; i < payload.length; i += 1) {
                masked[i] = payload[i]! ^ mask[i % 4]!;
              }
              socket.write(Buffer.concat([hdr, mask, masked]));
            },
            nextFrame: (timeoutMs = 3000) => {
              const q = queue.shift();
              if (q) return Promise.resolve(q);
              return new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error("WS frame timeout")), timeoutMs);
                waiters.push((f) => {
                  clearTimeout(timer);
                  res(f);
                });
              });
            },
            close: () => socket.destroy(),
          });
          return;
        }
        frameBuf = Buffer.concat([frameBuf, chunk]);
        parseFrames();
      });
    });

    try {
      const seqBefore = srv.engine.db.getLatestChangeLogSeq(srv.orgId);
      wsClient.sendMaskedText(JSON.stringify({ type: "hello", sinceSeq: seqBefore }));
      const welcomeFrame = await wsClient.nextFrame();
      expect(JSON.parse(welcomeFrame.payload.toString("utf8")).type).toBe("welcome");

      // Alice toggles pulseVisibility -> "private"
      const resp = await fetch(`${srv.url}/v1/me/profile`, {
        method: "POST",
        headers: {
          Cookie: aliceCookie,
          Origin: srv.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pulseVisibility: "private" }),
      });
      expect(resp.status).toBe(200);

      // Bob immediately receives strictly contentless { type: "pulse_refresh" }
      const refreshFrame = await wsClient.nextFrame();
      const refreshText = refreshFrame.payload.toString("utf8");
      expect(JSON.parse(refreshText)).toEqual({ type: "pulse_refresh" });
      expect(refreshText).not.toContain("alice");
      expect(refreshText).not.toContain("private");

      // Zero SQLite change_log writes!
      expect(srv.engine.db.getLatestChangeLogSeq(srv.orgId)).toBe(seqBefore);
    } finally {
      wsClient.close();
    }
  });

  it("13. P2-1: v5 snapshot restore validates principalNamespace/compositeKey identity and DB-validates boundRealmId & cursor targets", async () => {
    const dir = makeTempDir("meru-v0817-t13-snap-hardening-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({ actorId: "admin", actorKind: "human", role: "admin" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const eng = await admin.createRealm({ parentRef: "/", slug: "eng", name: "Eng" });
    const other = await admin.createRealm({ parentRef: "/", slug: "other", name: "Other" });
    const engPublic = await admin.write({
      in: "/eng",
      kind: "finding",
      title: "Valid eng entry",
      body: "Body.",
    });
    const engSecret = await admin.write({
      in: "/eng",
      kind: "finding",
      title: "Secret eng entry",
      body: "Secret body.",
      sensitivity: "secret",
    });
    const otherEntry = await admin.write({
      in: "/other",
      kind: "finding",
      title: "Other realm entry",
      body: "Other.",
    });
    const engObj = await admin.createObject({ in: "/eng", kind: "service", name: "gateway" });
    const t0 = 1_760_000_000_000;

    const tokFakeCursor = srv.createToken({ actorId: "fake-cursor", actorKind: "human", boundRealmId: eng.id });
    const tokSecretCursor = srv.createToken({ actorId: "secret-cursor", actorKind: "human", boundRealmId: eng.id });
    const tokCrossCursor = srv.createToken({ actorId: "cross-realm-cursor", actorKind: "human", boundRealmId: eng.id });
    const tokValidRec = srv.createToken({ actorId: "valid-rec", actorKind: "human", boundRealmId: eng.id });
    const tokValidObj = srv.createToken({ actorId: "valid-obj", actorKind: "human", boundRealmId: eng.id });

    const makeEntry = (overrides: Record<string, unknown>) => ({
      compositeKey: `${srv.orgId}\0alice\0tok1\0cookie\0tab1`,
      principalNamespace: `${srv.orgId}\0alice\0tok1\0cookie`,
      sessionTag: "tab1",
      parentSessionTag: null,
      orgId: srv.orgId,
      boundRealmId: eng.id,
      homeRealmId: eng.id,
      authKind: "cookie",
      cursor: { realmId: eng.id, assetClass: "ledger", atMs: t0, seenMs: t0, targetRef: engPublic.record.id, inWriteScope: false },
      lastCursorSeq: 0,
      actorId: "alice",
      actorDisplayName: "Alice",
      actorKind: "human",
      clientHint: "browser",
      focus: [],
      declaredKeys: [],
      note: null,
      declaredMs: null,
      intentSeenMs: null,
      declaredMode: "observing",
      trailBuckets: {},
      lastWriteBuckets: {},
      source: "declared",
      turnPhase: "none",
      turnEndedMs: null,
      heartbeat: true,
      lastSeenMs: t0,
      ...overrides,
    });

    const snapPath = path.join(dir, "tampered-v5.json");
    fs.writeFileSync(
      snapPath,
      JSON.stringify({
        version: PULSE_SNAPSHOT_VERSION,
        savedAt: new Date(t0).toISOString(),
        entries: [
          // 1. Mismatched actorId vs principalNamespace -> DROPPED
          makeEntry({
            actorId: "spoofed-victim",
            compositeKey: `${srv.orgId}\0attacker\0${tokValidRec.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0attacker\0${tokValidRec.record.id}\0cookie`,
          }),
          // 2. Mismatched authKind vs principalNamespace -> DROPPED
          makeEntry({
            actorId: "bad-kind",
            authKind: "bearer",
            compositeKey: `${srv.orgId}\0bad-kind\0${tokValidRec.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0bad-kind\0${tokValidRec.record.id}\0cookie`,
          }),
          // 3. Mismatched compositeKey vs principalNamespace + sessionTag -> DROPPED
          makeEntry({
            actorId: "bad-key",
            sessionTag: "tab-real",
            compositeKey: `${srv.orgId}\0bad-key\0${tokValidRec.record.id}\0cookie\0tab-other`,
            principalNamespace: `${srv.orgId}\0bad-key\0${tokValidRec.record.id}\0cookie`,
          }),
          // 4. Nonexistent boundRealmId -> DROPPED when db is provided
          makeEntry({
            actorId: "ghost-realm",
            boundRealmId: "realm_does_not_exist",
            homeRealmId: "realm_does_not_exist",
            compositeKey: `${srv.orgId}\0ghost-realm\0${tokValidRec.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0ghost-realm\0${tokValidRec.record.id}\0cookie`,
          }),
          // 5. Valid row with nonexistent cursor targetRef -> targetRef stripped to realm-only
          makeEntry({
            actorId: "fake-cursor",
            compositeKey: `${srv.orgId}\0fake-cursor\0${tokFakeCursor.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0fake-cursor\0${tokFakeCursor.record.id}\0cookie`,
            cursor: { realmId: eng.id, assetClass: "ledger", atMs: t0, seenMs: t0, targetRef: "rec_nonexistent_999", inWriteScope: false },
          }),
          // 6. Valid row with secret cursor targetRef -> targetRef stripped to realm-only
          makeEntry({
            actorId: "secret-cursor",
            compositeKey: `${srv.orgId}\0secret-cursor\0${tokSecretCursor.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0secret-cursor\0${tokSecretCursor.record.id}\0cookie`,
            cursor: { realmId: eng.id, assetClass: "ledger", atMs: t0, seenMs: t0, targetRef: engSecret.record.id, inWriteScope: false },
          }),
          // 7. Valid row with cross-realm cursor targetRef -> targetRef stripped to realm-only
          makeEntry({
            actorId: "cross-realm-cursor",
            compositeKey: `${srv.orgId}\0cross-realm-cursor\0${tokCrossCursor.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0cross-realm-cursor\0${tokCrossCursor.record.id}\0cookie`,
            cursor: { realmId: eng.id, assetClass: "ledger", atMs: t0, seenMs: t0, targetRef: otherEntry.record.id, inWriteScope: false },
          }),
          // 8. Valid row with real public record cursor -> preserved!
          makeEntry({
            actorId: "valid-rec",
            compositeKey: `${srv.orgId}\0valid-rec\0${tokValidRec.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0valid-rec\0${tokValidRec.record.id}\0cookie`,
            cursor: { realmId: eng.id, assetClass: "ledger", atMs: t0, seenMs: t0, targetRef: engPublic.record.id, inWriteScope: false },
          }),
          // 9. Valid row with real object cursor -> preserved!
          makeEntry({
            actorId: "valid-obj",
            compositeKey: `${srv.orgId}\0valid-obj\0${tokValidObj.record.id}\0cookie\0tab1`,
            principalNamespace: `${srv.orgId}\0valid-obj\0${tokValidObj.record.id}\0cookie`,
            cursor: { realmId: eng.id, assetClass: "ledger", atMs: t0, seenMs: t0, targetRef: `service:${engObj.object.name}`, inWriteScope: false },
          }),
        ],
      }),
      "utf8",
    );

    const store = new MindPulseStore();
    expect(store.loadSnapshot(snapPath, { db: srv.engine.db, nowMs: t0 + 1_000 })).toBe(5);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const all = store.listVisible({
      db: srv.engine.db,
      principal: {
        tokenId: rootTok.record.id,
        orgId: srv.orgId,
        actor: { id: "admin", kind: "human" },
        boundRealmId: rootRealm.id,
        boundSource: "token",
        authKind: "bearer",
      },
      nowMs: t0 + 1_000,
    });
    const byActor = new Map(all.map((p) => [p.actorId, p]));
    expect(byActor.has("spoofed-victim")).toBe(false);
    expect(byActor.has("bad-kind")).toBe(false);
    expect(byActor.has("bad-key")).toBe(false);
    expect(byActor.has("ghost-realm")).toBe(false);

    expect(byActor.get("fake-cursor")?.cursor?.realmId).toBe(eng.id);
    expect(byActor.get("fake-cursor")?.cursor?.targetRef).toBeUndefined();
    expect(byActor.get("secret-cursor")?.cursor?.realmId).toBe(eng.id);
    expect(byActor.get("secret-cursor")?.cursor?.targetRef).toBeUndefined();
    expect(byActor.get("cross-realm-cursor")?.cursor?.realmId).toBe(eng.id);
    expect(byActor.get("cross-realm-cursor")?.cursor?.targetRef).toBeUndefined();

    expect(byActor.get("valid-rec")?.cursor?.targetRef).toBe(engPublic.record.id);
    expect(byActor.get("valid-obj")?.cursor?.targetRef).toBe("service:gateway");

    expect(other.id).toBeTruthy();
    await admin.close();
  });

  it("14. P2-2: Cookie POST /v1/pulse safely handles malformed JSON field types (numeric clientHint, object note, array keys) with 200 and pins clientHint='browser'", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-t14-type-safe-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const cookie = await mintCookiePair(srv.url, rootTok.token);

    // Malformed non-string types on Cookie POST /v1/pulse -> MUST return 200 (never 500 TypeError) and pin clientHint="browser"
    const r1 = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "tab-junk-1",
      },
      body: JSON.stringify({
        realmRef: "/",
        clientHint: 12345,
        note: { nested: "bad" },
        keys: [1, { bad: true }],
        focus: 99,
        mode: { invalid: 1 },
        source: [],
        parentSessionId: 42,
        cursorRef: { bad: true },
      }),
    });
    expect(r1.status).toBe(200);
    const p1 = (await r1.json()) as PulseDeclareResult;
    expect(p1.clientHint).toBe("browser");
    expect(p1.note).toBeNull();
    expect(p1.keys).toEqual([]);
    expect(p1.focus).toEqual([]);
    expect(p1.mode).toBe("observing");

    // Spoofed string clientHint on Cookie is also ignored and pinned to "browser"
    const r2 = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "tab-junk-2",
        "X-Meru-Client": "claude-code",
      },
      body: JSON.stringify({
        realmRef: 999,
        sessionId: { bad: true },
        clientHint: "claude-code",
      }),
    });
    expect(r2.status).toBe(200);
    const p2 = (await r2.json()) as PulseDeclareResult;
    expect(p2.clientHint).toBe("browser");
    expect(p2.cursor?.realmPath).toBe("/");
  });

  it("15. R2 P1-1: per-realm bounded trail + viewer-scoped TTL prevent hidden-realm browsing from evicting visible trail or extending unauthorized row/lastWrite retention", async () => {
    const dir = makeTempDir("meru-v0817-t15-r2-p1-1-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    srv.engine.db.updateOrgPolicy(org.id, "tree");
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const acme = await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    const meru = await admin.createRealm({ parentRef: "/", slug: "meru", name: "Meru" });
    const mind = await admin.createRealm({ parentRef: "/meru", slug: "mind", name: "Mind" });

    const acmeTok = srv.createToken({
      actorId: "acme-bot",
      actorKind: "agent",
      boundRealmId: acme.id,
    });
    const mindTok = srv.createToken({
      actorId: "mind-bot",
      actorKind: "agent",
      boundRealmId: mind.id,
    });

    const rootCookiePrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: org.id,
      actor: { id: "matthew", kind: "human", role: "admin" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "cookie",
    };
    const acmeViewer: Principal = {
      tokenId: acmeTok.record.id,
      orgId: org.id,
      actor: { id: "acme-bot", kind: "agent" },
      boundRealmId: acme.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const mindViewer: Principal = {
      tokenId: mindTok.record.id,
      orgId: org.id,
      actor: { id: "mind-bot", kind: "agent" },
      boundRealmId: mind.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const store = new MindPulseStore();
    const t0 = 1_760_100_000_000;

    // 1. Matthew reads an entry in `/` (visible to `/acme`), then moves cursor to hidden `/meru/mind`
    // and reads 12 distinct items in `/meru/mind`.
    store.declare({
      db: srv.engine.db,
      principal: rootCookiePrincipal,
      sessionId: "tab-r2-1",
      realmRef: "/",
      nowMs: t0,
    });
    store.observe({
      db: srv.engine.db,
      principal: rootCookiePrincipal,
      sessionTag: "tab-r2-1",
      realmId: rootRealm.id,
      action: { op: "read_entry", target: "rec_root_visible_1" },
      targetRef: "rec_root_visible_1",
      nowMs: t0 + 1_000,
    });
    store.declare({
      db: srv.engine.db,
      principal: rootCookiePrincipal,
      sessionId: "tab-r2-1",
      realmRef: "/meru/mind",
      nowMs: t0 + 2_000,
    });
    for (let i = 1; i <= 12; i += 1) {
      store.observe({
        db: srv.engine.db,
        principal: rootCookiePrincipal,
        sessionTag: "tab-r2-1",
        realmId: mind.id,
        action: { op: "read_entry", target: `rec_hidden_mind_${i}` },
        targetRef: `rec_hidden_mind_${i}`,
        nowMs: t0 + 2_000 + i * 1_000,
      });
    }

    // R2 P1-1a: `/acme` MUST still see the earlier `/` read (NOT evicted by 12 hidden `/meru/mind` reads!),
    // with cursor hidden and lastSeenAt frozen at the visible `/` read timestamp!
    const acmeAt15s = store.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: t0 + 15_000,
    });
    const acmeRow = acmeAt15s.find((p) => p.actorId === "matthew");
    expect(acmeRow).toBeDefined();
    expect(acmeRow!.cursor).toBeNull();
    expect(acmeRow!.trail.map((ti) => ti.targetRef)).toEqual(["rec_root_visible_1"]);
    expect(acmeRow!.lastSeenAt).toBe(new Date(t0 + 1_000).toISOString());

    // Meanwhile `/meru/mind` viewer sees at most MAX_TRAIL_ITEMS (5) newest visible trail items!
    const mindAt15s = store.listVisible({
      db: srv.engine.db,
      principal: mindViewer,
      nowMs: t0 + 15_000,
    });
    const mindRow = mindAt15s.find((p) => p.actorId === "matthew");
    expect(mindRow).toBeDefined();
    expect(mindRow!.trail.length).toBe(MAX_TRAIL_ITEMS);
    expect(mindRow!.trail[0]!.targetRef).toBe("rec_hidden_mind_12");

    // R2 P1-1b: Matthew continues browsing hidden `/meru/mind` past STALE_EVICT_MS (45m + 5m = 50m).
    // Global `stored.lastSeenMs` stays fresh, so `/meru/mind` still sees Matthew live,
    // BUT `/acme` MUST see `null` (row expired cleanly at STALE_EVICT_MS since its last visible event)!
    const tAfterEvict = t0 + 1_000 + STALE_EVICT_MS + 60_000;
    store.declare({
      db: srv.engine.db,
      principal: rootCookiePrincipal,
      sessionId: "tab-r2-1",
      realmRef: "/meru/mind",
      nowMs: tAfterEvict - 10_000,
    });
    store.observe({
      db: srv.engine.db,
      principal: rootCookiePrincipal,
      sessionTag: "tab-r2-1",
      realmId: mind.id,
      action: { op: "read_entry", target: "rec_hidden_mind_late" },
      targetRef: "rec_hidden_mind_late",
      nowMs: tAfterEvict - 5_000,
    });

    const acmeAfterEvict = store.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: tAfterEvict,
    });
    expect(acmeAfterEvict.find((p) => p.actorId === "matthew")).toBeUndefined();

    const mindAfterEvict = store.listVisible({
      db: srv.engine.db,
      principal: mindViewer,
      nowMs: tAfterEvict,
    });
    expect(mindAfterEvict.find((p) => p.actorId === "matthew")?.cursor?.realmId).toBe(mind.id);

    // R2 P1-1b (part 2): Same invariant for `private` human with an older `lastWrite` in `/acme`:
    // Peer in `/acme` sees the write while within STALE_EVICT_MS, but once STALE_EVICT_MS passes
    // even if the private human keeps browsing continuously, peer sees `null` (expired lastWrite dropped!).
    const aliceTok = srv.createToken({
      actorId: "alice-priv",
      actorKind: "human",
      boundRealmId: acme.id,
    });
    const aliceCookie: Principal = {
      tokenId: aliceTok.record.id,
      orgId: org.id,
      actor: { id: "alice-priv", kind: "human" },
      boundRealmId: acme.id,
      boundSource: "token",
      authKind: "cookie",
    };
    setActorPulseVisibility(srv.engine.db, org.id, "alice-priv", "private");

    store.observe({
      db: srv.engine.db,
      principal: aliceCookie,
      sessionTag: "tab-alice-1",
      realmId: acme.id,
      action: { op: "write_entry", recordKind: "finding", title: "Acme finding" },
      targetRef: "rec_acme_w1",
      nowMs: t0,
    });
    // Within STALE_EVICT_MS, peer sees the write
    const peerMid = store.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: t0 + 10 * 60_000,
    });
    expect(peerMid.find((p) => p.actorId === "alice-priv")?.lastWrite?.targetRef).toBe("rec_acme_w1");

    // Alice keeps heartbeating in private past STALE_EVICT_MS
    const tAliceExpired = t0 + STALE_EVICT_MS + 60_000;
    store.declare({
      db: srv.engine.db,
      principal: aliceCookie,
      sessionId: "tab-alice-1",
      realmRef: "/acme",
      nowMs: tAliceExpired - 5_000,
    });
    const peerLate = store.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: tAliceExpired,
    });
    expect(peerLate.find((p) => p.actorId === "alice-priv")).toBeUndefined();

    // Self still sees live private session
    const selfLate = store.listVisible({
      db: srv.engine.db,
      principal: aliceCookie,
      nowMs: tAliceExpired,
    });
    expect(selfLate.find((p) => p.actorId === "alice-priv")?.cursor?.realmId).toBe(acme.id);

    expect(meru.id).toBeTruthy();
    await admin.close();
  });

  it("16. R2 P1-3: loadSnapshot(path, { db }) authoritatively verifies DB token/OIDC identity, actor status, boundRealmId & Bearer write scope", async () => {
    const dir = makeTempDir("meru-v0817-t16-r2-p1-3-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    srv.engine.db.updateOrgPolicy(org.id, "tree");
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootTok = srv.createToken({ actorId: "admin", actorKind: "human", role: "admin" });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    const eng = await admin.createRealm({ parentRef: "/", slug: "eng", name: "Eng" });
    const other = await admin.createRealm({ parentRef: "/", slug: "other", name: "Other" });

    const t0 = 1_760_200_000_000;
    const validEngTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      boundRealmId: eng.id,
    });
    const validAgentTok = srv.createToken({
      actorId: "bot-eng",
      actorKind: "agent",
      boundRealmId: eng.id,
    });
    const revokedTok = srv.createToken({
      actorId: "revoked-user",
      actorKind: "human",
      boundRealmId: eng.id,
    });
    srv.engine.db.revokeToken(org.id, revokedTok.record.id, new Date(t0 - 1_000).toISOString());

    const expiredTok = srv.createToken({
      actorId: "expired-user",
      actorKind: "human",
      boundRealmId: eng.id,
      expiresAt: new Date(t0 - 60_000).toISOString(),
    });
    const noPulseTok = srv.createToken({
      actorId: "silent-probe",
      actorKind: "agent",
      boundRealmId: eng.id,
      noPulse: true,
    });
    const disabledTok = srv.createToken({
      actorId: "disabled-user",
      actorKind: "human",
      boundRealmId: eng.id,
    });
    srv.engine.db.disableActor({
      orgId: org.id,
      actorId: "disabled-user",
      reason: "test",
      disabledBy: "admin",
      disabledAt: new Date(t0 - 1_000).toISOString(),
    });

    // Register a legitimate active OIDC identity (`tokenId: null` -> nsTokenId = "none")
    srv.engine.db.insertIdentity({
      id: "oid_valid_1",
      orgId: org.id,
      issuer: "https://id.example.test",
      subject: "sub-oidc-valid",
      actorId: "oidc-alice",
      actorKind: "human",
      boundRealmId: eng.id,
      email: "oidc-alice@example.test",
      displayName: "OIDC Alice",
      disabledAt: null,
      createdAt: new Date(t0 - 5_000).toISOString(),
      updatedAt: new Date(t0 - 5_000).toISOString(),
    });

    const mk = (p: {
      actorId: string;
      actorKind: "human" | "agent";
      tokenId: string;
      authKind: "cookie" | "bearer";
      boundRealmId: string;
      homeRealmId?: string;
      sessionTag?: string;
    }) => {
      const sessionTag = p.sessionTag ?? "tab1";
      const ns = `${org.id}\0${p.actorId}\0${p.tokenId}\0${p.authKind}`;
      return {
        compositeKey: `${ns}\0${sessionTag}`,
        principalNamespace: ns,
        sessionTag,
        parentSessionTag: null,
        orgId: org.id,
        boundRealmId: p.boundRealmId,
        homeRealmId: p.homeRealmId ?? p.boundRealmId,
        authKind: p.authKind,
        cursor: { realmId: p.boundRealmId, assetClass: "ledger", atMs: t0, seenMs: t0, inWriteScope: false },
        lastCursorSeq: 0,
        actorId: p.actorId,
        actorDisplayName: null,
        actorKind: p.actorKind,
        clientHint: p.authKind === "cookie" ? "browser" : "cli",
        focus: [],
        declaredKeys: [],
        note: null,
        declaredMs: p.authKind === "bearer" ? t0 : null,
        intentSeenMs: p.authKind === "bearer" ? t0 : null,
        declaredMode: "observing",
        trailBuckets: {},
        lastWriteBuckets: {},
        source: "declared",
        turnPhase: "none",
        turnEndedMs: null,
        heartbeat: true,
        lastSeenMs: t0,
      };
    };

    const snapPath = path.join(dir, "db-auth-v5.json");
    fs.writeFileSync(
      snapPath,
      JSON.stringify({
        version: PULSE_SNAPSHOT_VERSION,
        savedAt: new Date(t0).toISOString(),
        entries: [
          // 1. Nonexistent tokenId -> DROPPED
          mk({ actorId: "ghost-tok", actorKind: "human", tokenId: "tok_forged_does_not_exist", authKind: "cookie", boundRealmId: eng.id }),
          // 2. Real tokenId but mismatched actorId -> DROPPED
          mk({ actorId: "imposter", actorKind: "human", tokenId: validEngTok.record.id, authKind: "cookie", boundRealmId: eng.id }),
          // 3. Real tokenId but mismatched actorKind -> DROPPED
          mk({ actorId: "alice", actorKind: "agent", tokenId: validEngTok.record.id, authKind: "cookie", boundRealmId: eng.id }),
          // 4. Real tokenId bound to /eng but forged boundRealmId elevated to root `/` -> DROPPED
          mk({ actorId: "alice", actorKind: "human", tokenId: validEngTok.record.id, authKind: "cookie", boundRealmId: rootRealm.id, sessionTag: "tab-elevated" }),
          // 5. Revoked tokenId -> DROPPED
          mk({ actorId: "revoked-user", actorKind: "human", tokenId: revokedTok.record.id, authKind: "cookie", boundRealmId: eng.id }),
          // 6. Expired tokenId -> DROPPED
          mk({ actorId: "expired-user", actorKind: "human", tokenId: expiredTok.record.id, authKind: "cookie", boundRealmId: eng.id }),
          // 7. noPulse tokenId -> DROPPED
          mk({ actorId: "silent-probe", actorKind: "agent", tokenId: noPulseTok.record.id, authKind: "bearer", boundRealmId: eng.id }),
          // 8. Disabled actor -> DROPPED
          mk({ actorId: "disabled-user", actorKind: "human", tokenId: disabledTok.record.id, authKind: "cookie", boundRealmId: eng.id }),
          // 9. Tokenless (`none`) Bearer entry -> DROPPED
          mk({ actorId: "oidc-alice", actorKind: "human", tokenId: "none", authKind: "bearer", boundRealmId: eng.id }),
          // 10. Tokenless (`none`) Cookie entry with unknown OIDC actor -> DROPPED
          mk({ actorId: "forged-oidc", actorKind: "human", tokenId: "none", authKind: "cookie", boundRealmId: eng.id }),
          // 11. Tokenless (`none`) Cookie entry for real OIDC actor with elevated boundRealmId (`/`) -> DROPPED
          mk({ actorId: "oidc-alice", actorKind: "human", tokenId: "none", authKind: "cookie", boundRealmId: rootRealm.id, sessionTag: "tab-oidc-elevated" }),
          // 12. Valid Bearer token bound to /eng with tampered homeRealmId=/other (no write access!) -> DROPPED
          mk({ actorId: "bot-eng", actorKind: "agent", tokenId: validAgentTok.record.id, authKind: "bearer", boundRealmId: eng.id, homeRealmId: other.id, sessionTag: "tab-bad-home" }),
          // 13. LEGITIMATE token-backed Cookie session -> PRESERVED
          mk({ actorId: "alice", actorKind: "human", tokenId: validEngTok.record.id, authKind: "cookie", boundRealmId: eng.id, sessionTag: "tab-valid-cookie" }),
          // 14. LEGITIMATE token-backed Bearer session -> PRESERVED
          mk({ actorId: "bot-eng", actorKind: "agent", tokenId: validAgentTok.record.id, authKind: "bearer", boundRealmId: eng.id, sessionTag: "tab-valid-bearer" }),
          // 15. LEGITIMATE OIDC Cookie session (`tokenId = "none"`) -> PRESERVED
          mk({ actorId: "oidc-alice", actorKind: "human", tokenId: "none", authKind: "cookie", boundRealmId: eng.id, sessionTag: "tab-valid-oidc" }),
        ],
      }),
      "utf8",
    );

    const store = new MindPulseStore();
    expect(store.loadSnapshot(snapPath, { db: srv.engine.db, nowMs: t0 + 1_000 })).toBe(3);

    const visible = store.listVisible({
      db: srv.engine.db,
      principal: {
        tokenId: rootTok.record.id,
        orgId: org.id,
        actor: { id: "admin", kind: "human", role: "admin" },
        boundRealmId: rootRealm.id,
        boundSource: "token",
        authKind: "bearer",
      },
      nowMs: t0 + 1_000,
    });
    expect(visible.map((p) => p.actorId).sort()).toEqual(["alice", "bot-eng", "oidc-alice"]);
    for (const p of visible) {
      expect(p.realmPath).toBe("/eng");
    }

    await admin.close();
  });
});
