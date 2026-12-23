import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  RemoteMindSurface,
  startMindServer,
  type MindServerHandle,
  type PulseEntry,
  type PulseListResult,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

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

async function mintCookieHeader(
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

describe("v0.8.2 C5 — Server Cookie Focus Guard, Studio Heartbeat 403 Fix & MindPulse Redesign", () => {
  it("C5.1 Cookie focus guard silently drops cross-realm/descendant/unverified focus on POST /v1/pulse (200 OK, zero leak to siblings) while keeping same-realm focus", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c5-cookie-guard-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "owner",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });

    await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Operations branch.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "personal",
      name: "Personal",
      scope: "Private personal notes.",
    });

    const rootObj = await admin.createObject({
      in: "/",
      kind: "service",
      name: "root-portal",
    });
    const rootWrite = await admin.write({
      in: "/",
      kind: "decision",
      appliesWhen: "When governing root-portal access across org realms",
      title: "Root org portal decision",
      body: "Root owned entry.",
      about: ["service:root-portal"],
    });

    const opsTok = await admin.createToken({
      actorId: "ops-bot",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const personalTok = await admin.createToken({
      actorId: "personal-bot",
      actorKind: "agent",
      boundRealmRef: "/personal",
      writeScope: "self",
    });

    const pers = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: personalTok.token,
    });
    const persObj = await pers.createObject({
      in: "/personal",
      kind: "project",
      name: "secret-diary",
    });
    const persWrite = await pers.write({
      in: "/personal",
      kind: "finding",
      title: "Private medical appointment",
      body: "Confidential personal details.",
      about: ["project:secret-diary"],
    });
    // Add a path alias on the personal object (root human admin)
    await admin.updateObjectAliases({
      ref: persObj.object.id,
      add: ["/legacy-diary-path"],
    });

    const rootCookie = await mintCookieHeader(srv.url, rootTok.token);
    const cookieHeaders = {
      Cookie: rootCookie,
      Origin: srv.url,
      "Content-Type": "application/json",
    };

    // 1. Cross-realm focus attempts while landing on `/` MUST succeed with 200 (never 403)
    //    and MUST silently drop descendant realm, object ref, object ID, entry ID, path alias, and unverified refs
    const crossRealmPayloads = [
      ["/personal"],
      ["project:secret-diary"],
      ["/personal/project:secret-diary"],
      [persObj.object.id],
      [persWrite.record.id],
      ["/legacy-diary-path"],
      ["service:nonexistent-tag"],
      ["free-text-leak-attempt"],
    ];

    for (const focus of crossRealmPayloads) {
      const resp = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({
          realmRef: "/",
          focus,
          clientHint: "browser",
        }),
      });
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as PulseEntry;
      expect(body.realmPath).toBe("/");
      expect(body.focus).toEqual([]);
      expect(body.keys).toEqual([]);

      // Verify /ops agent NEVER sees any leaked personal path/object/entry in GET /v1/pulse
      const opsView = await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${opsTok.token}` },
      });
      expect(opsView.status).toBe(200);
      const opsRaw = await opsView.text();
      expect(opsRaw).not.toContain("/personal");
      expect(opsRaw).not.toContain("secret-diary");
      expect(opsRaw).not.toContain(persObj.object.id);
      expect(opsRaw).not.toContain(persWrite.record.id);
      expect(opsRaw).not.toContain("legacy-diary-path");
      expect(opsRaw).not.toContain("nonexistent-tag");
      expect(opsRaw).not.toContain("free-text-leak-attempt");
    }

    // 2. Valid same-realm cursorRef / legacy focus[0] on `/` updates cursor (never populates focus/keys)
    const validObjResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/",
        cursorRef: "service:root-portal",
        clientHint: "browser",
      }),
    });
    expect(validObjResp.status).toBe(200);
    const validObjPulse = (await validObjResp.json()) as PulseEntry;
    expect(validObjPulse.focus).toEqual([]);
    expect(validObjPulse.keys).toEqual([]);
    expect(validObjPulse.cursor?.realmPath).toBe("/");
    expect(validObjPulse.cursor?.targetRef).toBe("service:root-portal");

    // Legacy v0.8.16 `focus: [entryId]` fallback also maps to cursor.targetRef (zero intent layer)
    const validEntryResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/",
        focus: [rootWrite.record.id],
        clientHint: "browser",
      }),
    });
    expect(validEntryResp.status).toBe(200);
    const validPulse = (await validEntryResp.json()) as PulseEntry;
    expect(validPulse.focus).toEqual([]);
    expect(validPulse.keys).toEqual([]);
    expect(validPulse.cursor?.realmPath).toBe("/");
    expect(validPulse.cursor?.targetRef).toBe(rootWrite.record.id);

    // 3. Object ID in target realm canonicalizes to kind:name in cursor.targetRef; extra focus items stripped
    const mixedResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/",
        focus: [rootObj.object.id, "project:secret-diary"],
        clientHint: "browser",
      }),
    });
    expect(mixedResp.status).toBe(200);
    const mixedPulse = (await mixedResp.json()) as PulseEntry;
    expect(mixedPulse.focus).toEqual([]);
    expect(mixedPulse.keys).toEqual([]);
    expect(mixedPulse.cursor?.targetRef).toBe("service:root-portal");

    // 4. Clearing cursorRef (`focus: []` or omitted) downgrades to realm-only cursor
    const clearResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/",
        focus: [],
        clientHint: "browser",
      }),
    });
    expect(clearResp.status).toBe(200);
    const clearedPulse = (await clearResp.json()) as PulseEntry;
    expect(clearedPulse.focus).toEqual([]);
    expect(clearedPulse.keys).toEqual([]);
    expect(clearedPulse.cursor?.realmPath).toBe("/");
    expect(clearedPulse.cursor?.targetRef).toBeUndefined();

    // 4.5 Cookie `keys` & intent fields are ALWAYS silently stripped (v0.8.17 cursor-only contract)
    const cookieCrossKeysResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/",
        focus: [],
        keys: [
          "project:secret-diary",
          "/personal/project:secret-diary",
          "service:nonexistent-tag",
          "ENG-999",
        ],
        clientHint: "browser",
      }),
    });
    expect(cookieCrossKeysResp.status).toBe(200);
    const cookieCrossKeysPulse = (await cookieCrossKeysResp.json()) as PulseEntry;
    expect(cookieCrossKeysPulse.keys).toEqual([]);

    const opsAfterCookieKeys = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${opsTok.token}` },
    });
    const opsAfterCookieKeysRaw = await opsAfterCookieKeys.text();
    expect(opsAfterCookieKeysRaw).not.toContain("secret-diary");
    expect(opsAfterCookieKeysRaw).not.toContain("nonexistent-tag");
    expect(opsAfterCookieKeysRaw).not.toContain("ENG-999");

    const cookieValidKeyResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/",
        focus: [],
        keys: ["service:root-portal", "project:secret-diary"],
        clientHint: "browser",
      }),
    });
    expect(cookieValidKeyResp.status).toBe(200);
    const cookieValidKeyPulse = (await cookieValidKeyResp.json()) as PulseEntry;
    expect(cookieValidKeyPulse.keys).toEqual([]);

    // 5. v0.8.17: Cookie cursor targeting a read-only readable child realm returns 200 and stays invisible to /ops
    const explicitChildResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        realmRef: "/personal",
        cursorRef: "project:secret-diary",
        clientHint: "browser",
      }),
    });
    expect(explicitChildResp.status).toBe(200);
    const childCursorPulse = (await explicitChildResp.json()) as PulseEntry;
    expect(childCursorPulse.realmPath).toBe("/personal");
    expect(childCursorPulse.cursor?.realmPath).toBe("/personal");
    expect(childCursorPulse.cursor?.targetRef).toBe("project:secret-diary");
    const opsAfterChildCursor = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${opsTok.token}` },
    });
    const opsAfterChildRaw = await opsAfterChildCursor.text();
    expect(opsAfterChildRaw).not.toContain("/personal");
    expect(opsAfterChildRaw).not.toContain("secret-diary");
  });

  it("C5.2 Open-mode Cookie focus guard keeps target-realm focus and drops other-realm focus without 403", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c5-open-cookie-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "owner",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });

    await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Operations.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "design",
      name: "Design",
      scope: "Design.",
    });
    await admin.createObject({
      in: "/ops",
      kind: "service",
      name: "gateway",
    });
    await admin.createObject({
      in: "/design",
      kind: "project",
      name: "brand-kit",
    });

    const cookie = await mintCookieHeader(srv.url, rootTok.token);
    const resp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        realmRef: "/ops",
        focus: ["service:gateway", "project:brand-kit"],
        clientHint: "browser",
      }),
    });
    expect(resp.status).toBe(200);
    const pulse = (await resp.json()) as PulseEntry;
    expect(pulse.realmPath).toBe("/ops");
    expect(pulse.focus).toEqual([]);
    expect(pulse.cursor?.realmPath).toBe("/ops");
    expect(pulse.cursor?.targetRef).toBe("service:gateway");
  });

  it("C5.3 Studio isPulseRealmWritable & buildStudioCursorPayload emit exact cursor-only payloads across tree & open modes (no child-realm blanking)", () => {
    // Extract and execute the exact Studio cursor, writability & sorting helpers from DEFAULT_SHELL_JS
    const extractFn = (src: string, fnName: string): string => {
      const start = src.indexOf(`function ${fnName}(`);
      expect(start, `expected function ${fnName} in DEFAULT_SHELL_JS`).toBeGreaterThanOrEqual(0);
      let depth = 0;
      let started = false;
      for (let i = start; i < src.length; i++) {
        const ch = src[i];
        if (ch === "{") {
          depth += 1;
          started = true;
        } else if (ch === "}") {
          depth -= 1;
          if (started && depth === 0) {
            return src.slice(start, i + 1);
          }
        }
      }
      throw new Error(`Unclosed function ${fnName}`);
    };

    const helperBundle = [
      extractFn(DEFAULT_SHELL_JS, "isRealmArchivedInTree"),
      extractFn(DEFAULT_SHELL_JS, "isPulseRealmWritable"),
      extractFn(DEFAULT_SHELL_JS, "buildStudioCursorPayload"),
      extractFn(DEFAULT_SHELL_JS, "getSessionActionTimestamp"),
      extractFn(DEFAULT_SHELL_JS, "comparePulsesByActionTime"),
      extractFn(DEFAULT_SHELL_JS, "getSessionActionKind"),
      "({ isRealmArchivedInTree, isPulseRealmWritable, buildStudioCursorPayload, comparePulsesByActionTime, getSessionActionKind })",
    ].join("\n\n");

    const state: Record<string, unknown> = {
      whoami: {
        org: { policy: "tree" },
        bound: { realmPath: "/" },
      },
      realms: [
        { id: "r_root", path: "/", parentId: null, archivedAt: null },
        { id: "r_ops", path: "/ops", parentId: "r_root", archivedAt: null },
        { id: "r_infra", path: "/ops/infra", parentId: "r_ops", archivedAt: null },
        { id: "r_personal", path: "/personal", parentId: "r_root", archivedAt: null },
        { id: "r_arch", path: "/legacy", parentId: "r_root", archivedAt: "2026-01-01T00:00:00Z" },
        { id: "r_arch_child", path: "/legacy/sub", parentId: "r_arch", archivedAt: null },
      ],
      activeRealmPath: "/",
      selectedObject: null,
      openEntry: null,
    };

    const api = vm.runInNewContext(helperBundle, { state }) as {
      isPulseRealmWritable: (p: string) => boolean;
      buildStudioCursorPayload: (p?: string) => { realmRef: string; cursorRef: string | null };
      comparePulsesByActionTime: (a: Partial<PulseEntry>, b: Partial<PulseEntry>) => number;
      getSessionActionKind: (s: Partial<PulseEntry>) => string;
    };

    // 1. Write permission UI check (`isPulseRealmWritable`) remains strict for tree/open/archived realms
    expect(api.isPulseRealmWritable("/")).toBe(true);
    expect(api.isPulseRealmWritable("/ops")).toBe(false);
    expect(api.isPulseRealmWritable("/legacy")).toBe(false);
    expect(api.isPulseRealmWritable("/legacy/sub")).toBe(false);

    // 2. Tree-mode root human: cursor reports exact viewed child realm (server enforces intersection audience!)
    expect(api.buildStudioCursorPayload("/")).toEqual({ realmRef: "/", cursorRef: null });
    expect(api.buildStudioCursorPayload("/ops")).toEqual({ realmRef: "/ops", cursorRef: null });
    expect(api.buildStudioCursorPayload("/ops/infra")).toEqual({ realmRef: "/ops/infra", cursorRef: null });
    expect(api.buildStudioCursorPayload("/personal")).toEqual({ realmRef: "/personal", cursorRef: null });

    // 3. Selected object emits object's owning realmRef + cursorRef (no focus/keys/note/mode)
    state.selectedObject = { ref: "project:secret-diary", realmPath: "/personal" };
    expect(api.buildStudioCursorPayload("/")).toEqual({
      realmRef: "/personal",
      cursorRef: "project:secret-diary",
    });

    // 4. Open entry takes precedence over selectedObject and emits entry's realmRef + entry ID
    state.openEntry = { id: "rec_pers1", realmPath: "/personal" };
    expect(api.buildStudioCursorPayload("/")).toEqual({
      realmRef: "/personal",
      cursorRef: "rec_pers1",
    });
    state.openEntry = null;
    state.selectedObject = null;

    // 5. Open-mode writability allows non-archived child realms and still blocks archived realms/descendants
    state.whoami = { org: { policy: "open" }, bound: { realmPath: "/" } };
    expect(api.isPulseRealmWritable("/ops/infra")).toBe(true);
    expect(api.isPulseRealmWritable("/legacy")).toBe(false);
    expect(api.isPulseRealmWritable("/legacy/sub")).toBe(false);
    expect(api.buildStudioCursorPayload("/ops/infra")).toEqual({
      realmRef: "/ops/infra",
      cursorRef: null,
    });

    // 6. Action-time sort ranks recent writer above older writer who only ran a later `ls` (newer lastSeenAt)
    const activeWriter: Partial<PulseEntry> = {
      sessionId: "ps_writer",
      lastActionAt: "2026-11-30T04:10:00.000Z",
      lastSeenAt: "2026-11-30T04:10:00.000Z",
    };
    const passiveLsReader: Partial<PulseEntry> = {
      sessionId: "ps_ls",
      lastActionAt: "2026-11-30T03:50:00.000Z",
      lastSeenAt: "2026-11-30T04:15:00.000Z",
    };
    const sorted = [passiveLsReader, activeWriter].sort(api.comparePulsesByActionTime);
    expect(sorted.map((x) => x.sessionId)).toEqual(["ps_writer", "ps_ls"]);

    // 7. Action kind inference picks latest trail item kind, then lastWrite, then note/working, else idle
    expect(api.getSessionActionKind({ trail: [{ realmId: "r", realmPath: "/ops", at: "", kind: "write", summary: "x", keys: [] }] })).toBe("write");
    expect(api.getSessionActionKind({ trail: [], lastWrite: { realmId: "r", realmPath: "/ops", at: "", kind: "object", summary: "x", keys: [] } })).toBe("object");
    expect(api.getSessionActionKind({ trail: [], note: "SLA-62 check" })).toBe("note");
    expect(api.getSessionActionKind({ trail: [], note: null, activity: null })).toBe("idle");
  });

  it("C5.4 Studio MindPulse assets stay in sync, remove buildFlatActorRow, use unified session rows, collapsed preview, flat trail popover, and zero emojis/innerHTML", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(stdout).toContain("in sync");

    expect(() => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, ""))).not.toThrow();
    expect(DEFAULT_SHELL_JS).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

    // Old plain-name unkeyed row & legacy focus-blanking hacks removed; unified session row + cursor sync present
    expect(DEFAULT_SHELL_JS).not.toContain("buildFlatActorRow");
    expect(DEFAULT_SHELL_JS).not.toContain("presence-flat-actor-row");
    expect(DEFAULT_SHELL_JS).not.toContain("buildStudioPulsePayload");
    expect(DEFAULT_SHELL_JS).not.toContain("getWritablePulseRealm");
    expect(DEFAULT_SHELL_JS).toContain("buildUnifiedSessionRow");
    expect(DEFAULT_SHELL_JS).toContain("actor-collapsed-preview");
    expect(DEFAULT_SHELL_JS).toContain("buildPopoverTrailList");
    expect(DEFAULT_SHELL_JS).toContain("popover-trail-list");
    expect(DEFAULT_SHELL_JS).toContain("popover-trail-row");
    expect(DEFAULT_SHELL_JS).toContain("comparePulsesByActionTime");
    expect(DEFAULT_SHELL_JS).toContain("buildStudioCursorPayload");
    expect(DEFAULT_SHELL_JS).toContain("syncStudioSelfCursor");
    expect(DEFAULT_SHELL_JS).toContain("actionWrite");
    expect(DEFAULT_SHELL_JS).toContain("actionSearch");
    expect(DEFAULT_SHELL_JS).toContain("actionObject");

    // Flat trail CSS exists without nested card background/box
    expect(DEFAULT_SHELL_CSS).toContain(".popover-trail-list");
    expect(DEFAULT_SHELL_CSS).toContain(".popover-trail-row");
    expect(DEFAULT_SHELL_CSS).toContain(".presence-actor-preview-wrap");
    expect(DEFAULT_SHELL_CSS).toContain(".presence-action-icon");
    expect(DEFAULT_SHELL_CSS).toContain(".presence-session-primary");
    expect(DEFAULT_SHELL_CSS).toContain(".presence-session-time");
  });

  it("C5.5 End-to-end HTTP simulation of root Studio browsing all child realms produces zero 403s and exposes provenanced trails", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c5-http-flow-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.createRealm({ parentRef: "/", slug: "ops", name: "Ops", scope: "Ops." });
    await admin.createRealm({ parentRef: "/ops", slug: "infra", name: "Infra", scope: "Infra." });
    await admin.createRealm({ parentRef: "/", slug: "personal", name: "Personal", scope: "Personal." });

    const opsTok = await admin.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const opsAgent = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsTok.token,
      sessionId: "sess-unkeyed",
      pulseNote: "Audit ingress certificates",
    });
    await opsAgent.write({
      in: "/ops/infra",
      kind: "finding",
      title: "Cert renewal verified",
      body: "Expires in 89 days.",
      about: [],
    });

    const cookie = await mintCookieHeader(srv.url, rootTok.token);
    const cookieHeaders = {
      Cookie: cookie,
      Origin: srv.url,
      "Content-Type": "application/json",
    };

    // Simulate Studio browsing /, /ops, /ops/infra, /personal with fixed payload logic
    const browseRealms = ["/", "/ops", "/ops/infra", "/personal"];
    for (const rp of browseRealms) {
      const showResp = await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(rp)}`, {
        headers: { Cookie: cookie },
      });
      expect(showResp.status).toBe(200);

      const pulseResp = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: cookieHeaders,
        body: JSON.stringify({
          realmRef: "/",
          focus: rp === "/" ? ["/"] : [],
          clientHint: "browser",
        }),
      });
      expect(pulseResp.status).toBe(200);
    }

    const listResp = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Cookie: cookie },
    });
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as PulseListResult;
    const opsEntry = listJson.pulses.find((p) => p.actorId === "ops-agent");
    expect(opsEntry).toBeDefined();
    expect(opsEntry?.note).toBe("Audit ingress certificates");
    expect(opsEntry?.trail.length).toBe(1);
    expect(opsEntry?.trail[0]?.realmPath).toBe("/ops/infra");
    expect(opsEntry?.lastWrite?.summary).toContain("Cert renewal verified");
    expect(opsEntry?.lastActionAt).toBeTruthy();
  });
});
