import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  LocalFsDriveAdapter,
  MAX_TOTAL_SESSIONS,
  MindError,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  sanitizePulseNoteText,
  startMindServer,
  type MindEngine,
  type MindServerHandle,
  type Principal,
  type PulseListResult,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const openEngines: MindEngine[] = [];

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

async function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ stdout: string; stderr: string }> {
  const mergedEnv: Record<string, string | undefined> = { ...process.env };
  delete mergedEnv.MERU_MIND_URL;
  delete mergedEnv.MERU_MIND_TOKEN;
  delete mergedEnv.MERU_MIND_HOME;
  delete mergedEnv.MERU_MIND_VIEWER_REALM_ID;
  delete mergedEnv.MERU_MIND_PULSE_NOTE;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
    else mergedEnv[k] = v;
  }
  return execFileAsync(
    process.execPath,
    ["--no-warnings", path.resolve("dist/cli.js"), ...args],
    { env: mergedEnv, encoding: "utf8" },
  );
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.4 C1 — Schema v16 & Admin-Minted Token no_pulse Attribute", () => {
  it("C1.1 Fresh DB starts at Schema v18 (33 tables, 38 indexes, 0 sqlite_stat%) and v15->v18 migration creates pre-v18-from-v15 backup defaulting existing tokens to noPulse=false", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);

    const homeDir = makeTempDir("meru-v084-c1-mig16-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    const legacyTok = srv1.createToken({
      actorId: "legacy-agent",
      actorKind: "agent",
    });
    expect(legacyTok.record.noPulse).toBe(false);
    await srv1.close();

    const dbPath = path.join(homeDir, "mind.sqlite");
    const checkFresh = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaRow = checkFresh
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = checkFresh
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const coreIndexes = checkFresh
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const statTables = checkFresh
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all();
      const tokenCols = checkFresh
        .prepare("PRAGMA table_info(tokens)")
        .all() as Array<{ name: string }>;

      expect(schemaRow.v).toBe(18);
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
      expect(statTables).toHaveLength(0);
      expect(tokenCols.map((c) => c.name)).toContain("no_pulse");
    } finally {
      checkFresh.close();
    }

    // Downgrade on-disk DB to an authentic v15 schema (drop v16/v17 columns + v18 tables + remove >=16 migration rows)
    const rawDowngrade = new DatabaseSync(dbPath);
    try {
      rawDowngrade.exec(`
        DROP TABLE IF EXISTS entry_blobs;
        DROP TABLE IF EXISTS pending_uploads;
        ALTER TABLE tokens DROP COLUMN no_pulse;
        ALTER TABLE tokens DROP COLUMN strict_about;
        ALTER TABLE tokens DROP COLUMN require_about;
        ALTER TABLE records DROP COLUMN about_explicit_none;
        DELETE FROM schema_migrations WHERE version >= 16;
      `);
    } finally {
      rawDowngrade.close();
    }

    // Reopen -> triggers automatic VACUUM INTO pre-v18-from-v15-*.sqlite backup + idempotent v16/v17/v18 migration
    const eng2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng2);

    const backupDir = path.join(homeDir, "backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    const backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v18-from-v15-") && f.endsWith(".sqlite"));
    expect(backups).toHaveLength(1);

    const restoredLegacy = eng2.db.getToken(legacyTok.record.id);
    expect(restoredLegacy).not.toBeNull();
    expect(restoredLegacy!.noPulse).toBe(false);

    const verifyAfter = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaRow = verifyAfter
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = verifyAfter
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const coreIndexes = verifyAfter
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      expect(schemaRow.v).toBe(18);
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
    } finally {
      verifyAfter.close();
    }
  });

  it("C1.2 Admin mints --no-pulse token via local CLI, remote CLI, and HTTP POST /v1/tokens; non-admin/agent/Cookie gets 403 and invalid noPulse gets 400", async () => {
    // 1. Local CLI --no-pulse minting & help budget
    const localHome = makeTempDir("meru-v084-c1-local-cli-");
    await runCli(["admin", "init", "--home", localHome, "--as-human"]);
    const localMintOut = await runCli([
      "token",
      "create",
      "--home",
      localHome,
      "--actor-id",
      "local-probe",
      "--kind",
      "agent",
      "--no-pulse",
      "--label",
      "probe",
      "--as-human",
      "--json",
    ]);
    const localMint = JSON.parse(localMintOut.stdout) as {
      token: string;
      record: { id: string; noPulse: boolean };
    };
    expect(localMint.token).toMatch(/^mm_live_/);
    expect(localMint.record.noPulse).toBe(true);

    const tokenHelp = await runCli(["token", "--help"]);
    expect(tokenHelp.stdout).toContain("--no-pulse");

    const topHelp = await runCli(["--help"]);
    expect(topHelp.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);
    expect(topHelp.stdout).not.toContain("--no-pulse");

    // 2. Remote HTTP & CLI token creation + access control
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c1-http-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({
      actorId: "root-admin",
      actorKind: "human",
      actorRole: "admin",
    });
    const memberTok = srv.createToken({
      actorId: "regular-member",
      actorKind: "human",
      actorRole: "member",
    });
    const agentTok = srv.createToken({
      actorId: "worker-agent",
      actorKind: "agent",
    });
    const cookiePair = await mintCookiePair(srv.url, adminTok.token);

    // Non-admin human, agent, and admin Cookie MUST all get 403 forbidden
    for (const [label, headers] of [
      ["member", { Authorization: `Bearer ${memberTok.token}` }],
      ["agent", { Authorization: `Bearer ${agentTok.token}` }],
      ["cookie", { Cookie: cookiePair, Origin: srv.url }],
    ] as Array<[string, Record<string, string>]>) {
      const r = await fetch(`${srv.url}/v1/tokens`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          actorId: `unauth-${label}`,
          actorKind: "agent",
          noPulse: true,
        }),
      });
      expect(r.status, `${label} must be rejected 403`).toBe(403);
    }

    // Invalid non-boolean noPulse returns 400 invalid_input
    const badType = await fetch(`${srv.url}/v1/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actorId: "bad-probe",
        actorKind: "agent",
        noPulse: "true",
      }),
    });
    expect(badType.status).toBe(400);
    const badJson = (await badType.json()) as { error: string };
    expect(badJson.error).toBe("invalid_input");

    // Admin HTTP POST /v1/tokens with noPulse: true succeeds
    const goodHttp = await fetch(`${srv.url}/v1/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actorId: "http-probe",
        actorKind: "agent",
        noPulse: true,
      }),
    });
    expect(goodHttp.status).toBe(200);
    const goodHttpJson = (await goodHttp.json()) as {
      token: string;
      record: { noPulse: boolean };
    };
    expect(goodHttpJson.record.noPulse).toBe(true);

    // Admin remote CLI with --no-pulse succeeds
    const remoteCliOut = await runCli(
      [
        "token",
        "create",
        "--actor-id",
        "remote-cli-probe",
        "--kind",
        "agent",
        "--no-pulse",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: adminTok.token },
    );
    const remoteMint = JSON.parse(remoteCliOut.stdout) as {
      token: string;
      record: { id: string; noPulse: boolean };
    };
    expect(remoteMint.record.noPulse).toBe(true);

    // Token list exposes noPulse cleanly
    const listResp = await fetch(`${srv.url}/v1/tokens`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(listResp.status).toBe(200);
    const listed = (await listResp.json()) as Array<{
      actorId: string;
      noPulse: boolean;
    }>;
    expect(listed.find((t) => t.actorId === "http-probe")?.noPulse).toBe(true);
    expect(listed.find((t) => t.actorId === "remote-cli-probe")?.noPulse).toBe(true);
    expect(listed.find((t) => t.actorId === "worker-agent")?.noPulse).toBe(false);
  });

  it("C1.3 no_pulse token emits ZERO passive pulse rows across all verbs, gets 403 on POST /v1/pulse, and preserves 100% visibility parity on search & GET /v1/pulse", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c1-runtime-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      actorRole: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
      sessionId: "admin-sess",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "secret-branch",
      name: "Secret Branch",
      scope: "Include: hidden sibling.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const normalTok = await admin.createToken({
      actorId: "ops-normal",
      actorKind: "agent",
      boundRealmRef: "/ops",
    });
    const probeTok = await admin.createToken({
      actorId: "ops-probe",
      actorKind: "agent",
      boundRealmRef: "/ops",
      noPulse: true,
    });
    const secretTok = await admin.createToken({
      actorId: "secret-worker",
      actorKind: "agent",
      boundRealmRef: "/secret-branch",
    });

    // Seed visible ops data + invisible sibling data
    const normalSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: normalTok.token,
      sessionId: "normal-sess",
      clientHint: "codex",
    });
    const opsWrite = await normalSurf.write({
      in: "/ops",
      kind: "finding",
      title: "Ops latency baseline OPS-401",
      body: "Baseline latency measured at 42ms.",
    });
    const secretSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: secretTok.token,
      sessionId: "secret-sess",
    });
    await secretSurf.write({
      in: "/secret-branch",
      kind: "finding",
      title: "Secret sibling baseline OPS-401",
      body: "Hidden sibling latency note.",
    });

    // Probe connects with MERU_MIND_PULSE_NOTE header + explicit sessionId and runs all verbs
    const probeSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: probeTok.token,
      sessionId: "probe-sess",
      clientHint: "probe-cli",
      pulseNote: "Running OPS-999 probe sweep",
    });
    const probeWhoami = await probeSurf.whoami();
    const normalWhoami = await normalSurf.whoami();
    expect(probeWhoami.noPulse).toBe(true);
    expect("noPulse" in normalWhoami).toBe(false);

    await probeSurf.tree();
    await probeSurf.ls({ ref: "/ops" });
    await probeSurf.show({ ref: "/ops" });
    await probeSurf.show({ ref: opsWrite.record.id });
    const probeSearch = await probeSurf.search({ query: "OPS-401" });
    const normalSearch = await normalSurf.search({ query: "OPS-401" });
    await probeSurf.write({
      in: "/ops",
      kind: "finding",
      title: "Probe synthetic check OPS-998",
      body: "Synthetic check entry.",
    });
    await probeSurf.createObject({
      in: "/ops",
      kind: "service",
      name: "probe-svc",
    });

    // 1. Admin GET /v1/pulse MUST show ZERO presence for ops-probe
    const adminPulse = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    expect(adminPulse.pulses.some((p) => p.actorId === "ops-probe")).toBe(false);
    expect(JSON.stringify(adminPulse)).not.toContain("ops-probe");
    expect(JSON.stringify(adminPulse)).not.toContain("OPS-999");
    expect(JSON.stringify(adminPulse)).not.toContain("OPS-998");
    expect(JSON.stringify(adminPulse)).not.toContain("probe-svc");

    // 2. POST /v1/pulse with no_pulse token MUST be rejected with 403 forbidden
    const postPulse = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${probeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "probe-decl",
        realmRef: "/ops",
        note: "Should fail",
      }),
    });
    expect(postPulse.status).toBe(403);
    const postPulseErr = (await postPulse.json()) as { error: string };
    expect(postPulseErr.error).toBe("forbidden");

    // 3. Visibility parity: search & GET /v1/pulse match normal token on /ops identically (and hide /secret-branch!)
    expect(probeSearch.items.map((i) => i.id)).toEqual(
      normalSearch.items.map((i) => i.id),
    );
    const probePulseRes = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${probeTok.token}` },
      })
    ).json()) as PulseListResult;
    const normalPulseRes = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${normalTok.token}` },
      })
    ).json()) as PulseListResult;
    expect(probePulseRes.pulses.map((p) => p.sessionId)).toEqual(
      normalPulseRes.pulses.map((p) => p.sessionId),
    );
    expect(JSON.stringify(probePulseRes)).not.toContain("secret-worker");
    expect(JSON.stringify(probePulseRes)).not.toContain("secret-branch");

    // 4. Direct unit verification of inner MindPulseStore defense-in-depth noPulse guards
    const opsRealm = srv.engine.db.getRealmByPath(srv.orgId, "/ops")!;
    const noPulsePrincipal: Principal = {
      tokenId: probeTok.record.id,
      orgId: srv.orgId,
      actor: { id: "ops-probe", kind: "agent" },
      boundRealmId: opsRealm.id,
      boundSource: "token",
      authKind: "bearer",
      noPulse: true,
    };
    const directStore = new MindPulseStore();
    directStore.observe({
      db: srv.engine.db,
      principal: noPulsePrincipal,
      sessionTag: "direct-no-pulse-obs",
      realmId: opsRealm.id,
      actionKind: "write",
      activity: 'wrote finding: "Should be ignored"',
      mode: "working",
    });
    expect(directStore.size()).toBe(0);

    let directErr: unknown = null;
    try {
      directStore.declare({
        db: srv.engine.db,
        principal: noPulsePrincipal,
        sessionId: "direct-no-pulse-decl",
        realmRef: "/ops",
        note: "Should throw ACCESS_DENIED",
      });
    } catch (err) {
      directErr = err;
    }
    expect(directErr).toBeInstanceOf(MindError);
    expect((directErr as MindError).code).toBe("ACCESS_DENIED");
    expect(directStore.size()).toBe(0);

    await probeSurf.close();
    await normalSurf.close();
    await secretSurf.close();
    await admin.close();
  });
});

describe("v0.8.4 C2 — Remove 16-Session Cap, Priority Eviction & Eliminate Empty Navigation Shells", () => {
  it("C2.1 30 distinct sessions sharing ONE principal token all coexist in GET /v1/pulse and global cap is raised to 4096", async () => {
    expect(MAX_TOTAL_SESSIONS).toBe(4_096);

    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c2-nocap-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const sharedTok = srv.createToken({
      actorId: "shared-swarm",
      actorKind: "agent",
    });

    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sharedTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: `swarm-worker-${i}`,
          mode: "working",
          note: `Handling shard ${i}`,
        }),
      });
      expect(r.status).toBe(200);
    }

    const listRes = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${sharedTok.token}` },
      })
    ).json()) as PulseListResult;

    const tags = new Set(
      listRes.pulses
        .filter((p) => p.actorId === "shared-swarm")
        .map((p) => p.sessionTag),
    );
    expect(tags.size).toBe(30);
    expect(tags.has("swarm-worker-0")).toBe(true);
    expect(tags.has("swarm-worker-15")).toBe(true);
    expect(tags.has("swarm-worker-29")).toBe(true);
  });

  it("C2.2 Priority eviction evicts expired first, then turn_ended, then observing/passive, and active working ONLY as last resort", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c2-evict-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.listRealms()[0]!;
    const principal: Principal = {
      tokenId: "tok_evict",
      orgId: srv.orgId,
      actor: { id: "evict-bot", kind: "agent" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const store = new MindPulseStore({ maxTotalSessions: 4 });
    const t0 = 1_760_000_000_000;

    // Seed 2 working sessions (older timestamps!), 1 observing session (newer), 1 turn_ended session (newest!)
    store.declare({
      db: srv.engine.db,
      principal,
      sessionId: "work-old",
      mode: "working",
      nowMs: t0,
    });
    store.declare({
      db: srv.engine.db,
      principal,
      sessionId: "work-new",
      mode: "working",
      nowMs: t0 + 10_000,
    });
    store.observe({
      db: srv.engine.db,
      principal,
      sessionTag: "passive-idle",
      realmId: rootRealm.id,
      actionKind: "search",
      activity: 'searching "docs"',
      nowMs: t0 + 20_000,
    });
    store.declare({
      db: srv.engine.db,
      principal,
      sessionId: "ended-recent",
      event: "turn_end",
      mode: "working",
      nowMs: t0 + 30_000,
    });
    expect(store.size()).toBe(4);

    // 5th session arrives -> MUST evict `ended-recent` FIRST (even though it has the newest lastSeenMs!)
    store.declare({
      db: srv.engine.db,
      principal,
      sessionId: "work-3",
      mode: "working",
      nowMs: t0 + 40_000,
    });
    const tagsAfter5 = new Set(
      store.listVisible({ db: srv.engine.db, principal, nowMs: t0 + 40_000 }).map((p) => p.sessionTag),
    );
    expect(tagsAfter5.has("ended-recent")).toBe(false);
    expect(tagsAfter5.has("passive-idle")).toBe(true);
    expect(tagsAfter5.has("work-old")).toBe(true);
    expect(tagsAfter5.has("work-new")).toBe(true);
    expect(tagsAfter5.has("work-3")).toBe(true);

    // 6th session arrives -> MUST evict `passive-idle` SECOND (before any active working session!)
    store.declare({
      db: srv.engine.db,
      principal,
      sessionId: "work-4",
      mode: "working",
      nowMs: t0 + 50_000,
    });
    const tagsAfter6 = new Set(
      store.listVisible({ db: srv.engine.db, principal, nowMs: t0 + 50_000 }).map((p) => p.sessionTag),
    );
    expect(tagsAfter6.has("passive-idle")).toBe(false);
    expect(tagsAfter6.has("work-old")).toBe(true);
    expect(tagsAfter6.has("work-new")).toBe(true);
    expect(tagsAfter6.has("work-3")).toBe(true);
    expect(tagsAfter6.has("work-4")).toBe(true);

    // 7th session arrives (all 4 are active working) -> ONLY NOW evicts oldest working (`work-old`)
    store.declare({
      db: srv.engine.db,
      principal,
      sessionId: "work-5",
      mode: "working",
      nowMs: t0 + 60_000,
    });
    const tagsAfter7 = new Set(
      store.listVisible({ db: srv.engine.db, principal, nowMs: t0 + 60_000 }).map((p) => p.sessionTag),
    );
    expect(tagsAfter7.has("work-old")).toBe(false);
    expect(tagsAfter7.has("work-new")).toBe(true);
    expect(tagsAfter7.has("work-3")).toBe(true);
    expect(tagsAfter7.has("work-4")).toBe(true);
    expect(tagsAfter7.has("work-5")).toBe(true);
  });

  it("C2.3 Navigation calls (tree/ls/show <realm>) never create empty shell rows in open or tree mode, while refreshing existing sessions without touching lastWrite or lastActionAt", async () => {
    for (const policy of ["open", "tree"] as const) {
      const srv = await startMindServer({
        homeDir: makeTempDir(`meru-v084-c2-nav-${policy}-`),
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
      });
      openServers.push(srv);

      const adminTok = srv.createToken({
        actorId: "admin",
        actorKind: "human",
        actorRole: "admin",
      });
      const admin = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: adminTok.token,
        sessionId: "admin-setup",
      });
      const ops = await admin.createRealm({
        parentRef: "/",
        slug: "ops",
        name: "Operations",
        scope: "Include: ops.",
      });
      if (policy === "tree") {
        await admin.setOrgPolicy({ policy: "tree" });
      }

      const workerTok = await admin.createToken({
        actorId: "nav-worker",
        actorKind: "agent",
        boundRealmRef: "/ops",
      });

      // Cold navigation-only session (no MERU_MIND_PULSE_NOTE) -> ZERO pulse row created!
      const coldNav = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: workerTok.token,
        sessionId: "cold-nav-sess",
        clientHint: "codex",
      });
      await coldNav.tree();
      await coldNav.ls({ ref: "/ops" });
      await coldNav.show({ ref: "/ops" });

      const afterCold = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${adminTok.token}` },
        })
      ).json()) as PulseListResult;
      expect(
        afterCold.pulses.some((p) => p.sessionTag === "cold-nav-sess"),
      ).toBe(false);

      // Cold navigation WITH explicit pulseNote DOES create a row carrying the note
      const notedNav = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: workerTok.token,
        sessionId: "noted-nav-sess",
        pulseNote: "Triaging OPS-502 rollout",
      });
      await notedNav.ls({ ref: "/ops" });
      const afterNoted = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${adminTok.token}` },
        })
      ).json()) as PulseListResult;
      const notedRow = afterNoted.pulses.find(
        (p) => p.sessionTag === "noted-nav-sess",
      );
      expect(notedRow).toBeDefined();
      expect(notedRow!.note).toBe("Triaging OPS-502 rollout");

      // After a real write, subsequent tree/ls/show <realm> refresh lastSeenAt WITHOUT overwriting lastWrite or lastActionAt
      const store = new MindPulseStore();
      const t0 = 1_760_000_000_000;
      const p: Principal = {
        tokenId: workerTok.record.id,
        orgId: srv.orgId,
        actor: { id: "nav-worker", kind: "agent" },
        boundRealmId: ops.id,
        boundSource: "token",
        authKind: "bearer",
      };
      // Cold nav on unit store creates nothing
      store.observe({ db: srv.engine.db, principal: p, sessionTag: "unit-nav", realmId: ops.id, nowMs: t0 });
      expect(store.size()).toBe(0);

      // Real write creates session at t0
      store.observe({
        db: srv.engine.db,
        principal: p,
        sessionTag: "unit-nav",
        realmId: ops.id,
        actionKind: "write",
        activity: 'wrote finding: "Saved finding"',
        mode: "working",
        nowMs: t0,
      });
      // Bare nav without cursor update at t0+60s does NOT advance projected lastSeenAt (Non-Interference)
      store.observe({
        db: srv.engine.db,
        principal: p,
        sessionTag: "unit-nav",
        realmId: ops.id,
        nowMs: t0 + 60_000,
      });
      const bareRows = store.listVisible({ db: srv.engine.db, principal: p, nowMs: t0 + 60_000 });
      expect(bareRows).toHaveLength(1);
      expect(bareRows[0]!.lastSeenAt).toBe(new Date(t0).toISOString());

      // Explicit `show <realm>` (`updateCursor: true`) at t0+60s refreshes cursor.seenMs -> lastSeenAt without clobbering lastWrite or lastActionAt
      store.observe({
        db: srv.engine.db,
        principal: p,
        sessionTag: "unit-nav",
        realmId: ops.id,
        updateCursor: true,
        nowMs: t0 + 60_000,
      });
      const rows = store.listVisible({ db: srv.engine.db, principal: p, nowMs: t0 + 60_000 });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.lastSeenAt).toBe(new Date(t0 + 60_000).toISOString());
      expect(rows[0]!.lastActionAt).toBe(new Date(t0).toISOString());
      expect(rows[0]!.lastWrite?.summary).toBe('wrote finding: "Saved finding"');

      await coldNav.close();
      await notedNav.close();
      await admin.close();
    }
  });

  it("C2.4 Cross-principal noisy-neighbor fair eviction prevents one spamming principal from flushing another principal's working or turn_ended sessions", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c2-fair-evict-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.listRealms()[0]!;
    const principalA: Principal = {
      tokenId: "tok_noisy_a",
      orgId: srv.orgId,
      actor: { id: "noisy-a", kind: "agent" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const principalB: Principal = {
      tokenId: "tok_quiet_b",
      orgId: srv.orgId,
      actor: { id: "quiet-b", kind: "agent" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const store = new MindPulseStore({ maxTotalSessions: 8 });
    const t0 = 1_760_000_000_000;

    // Principal B holds 1 active working session + 1 turn_ended session (2 total)
    store.declare({
      db: srv.engine.db,
      principal: principalB,
      sessionId: "b-working",
      mode: "working",
      nowMs: t0,
    });
    store.declare({
      db: srv.engine.db,
      principal: principalB,
      sessionId: "b-ended",
      event: "turn_end",
      mode: "working",
      nowMs: t0 + 1_000,
    });

    // Principal A floods 8 working sessions -> once pool fills (A=6, B=2), A MUST evict ONLY A's own oldest!
    for (let i = 0; i < 8; i += 1) {
      store.declare({
        db: srv.engine.db,
        principal: principalA,
        sessionId: `a-work-${i}`,
        mode: "working",
        nowMs: t0 + 10_000 + i * 1_000,
      });
    }

    expect(store.size()).toBe(8);
    const visible = store.listVisible({
      db: srv.engine.db,
      principal: principalB,
      nowMs: t0 + 20_000,
    });
    const visibleTags = new Set(visible.map((p) => p.sessionTag));

    // BOTH of Principal B's sessions (working AND turn_ended) MUST survive 100%
    expect(visibleTags.has("b-working")).toBe(true);
    expect(visibleTags.has("b-ended")).toBe(true);
    // Principal A's 2 oldest sessions were evicted while its 6 newest survived
    expect(visibleTags.has("a-work-0")).toBe(false);
    expect(visibleTags.has("a-work-1")).toBe(false);
    for (let i = 2; i < 8; i += 1) {
      expect(visibleTags.has(`a-work-${i}`)).toBe(true);
    }

    // Solo principal still utilizes all 8 slots (zero artificial per-principal hard cap)
    const soloStore = new MindPulseStore({ maxTotalSessions: 8 });
    for (let i = 0; i < 8; i += 1) {
      soloStore.declare({
        db: srv.engine.db,
        principal: principalA,
        sessionId: `solo-${i}`,
        mode: "working",
        nowMs: t0 + i * 1_000,
      });
    }
    expect(soloStore.size()).toBe(8);
  });
});

describe("v0.8.4 C3 — Unified Projection Provenance (N1–N4), N5/N9 Hardening & Snapshot v3", () => {
  it("C3.1 N1 + N4 + Snapshot v3: cross-tree ledger mount hides ancestor object keys (ownerRealmId) AND drive file reads (assetClass=drive), surviving Snapshot v3 round-trip while discarding v2", async () => {
    const dir = makeTempDir("meru-v084-c3-n1-n4-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(dir, "drive")),
    });
    openServers.push(srv);

    const adminTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      actorRole: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
      sessionId: "admin-setup",
    });
    const hiddenParent = await admin.createRealm({
      parentRef: "/",
      slug: "hidden-parent",
      name: "Hidden Parent",
      scope: "Include: hidden parent.",
    });
    const branchB = await admin.createRealm({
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
    await admin.createRealm({
      parentRef: "/",
      slug: "d",
      name: "Branch D",
      scope: "Include: D.",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    // /c mounts /hidden-parent/b with scope: "ledger" (NO drive access, NO /hidden-parent access)
    await admin.mountRealm({
      viewerRef: "/c",
      targetRef: "/hidden-parent/b",
      scope: "ledger",
    });
    // /d mounts /hidden-parent/b with scope: "all" (HAS ledger + drive access, NO /hidden-parent access)
    await admin.mountRealm({
      viewerRef: "/d",
      targetRef: "/hidden-parent/b",
      scope: "all",
    });

    // Create ancestor object `service:parent-only` owned by `/hidden-parent` and local object `service:b-local` in `/hidden-parent/b`
    const parentTok = await admin.createToken({
      actorId: "parent-human",
      actorKind: "human",
      boundRealmRef: "/hidden-parent",
    });
    const parentSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: parentTok.token,
    });
    await parentSurf.createObject({
      in: "/hidden-parent",
      kind: "service",
      name: "parent-only",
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
    const tokD = await admin.createToken({
      actorId: "viewer-d",
      actorKind: "agent",
      boundRealmRef: "/d",
    });

    // Seed a drive file in /hidden-parent/b
    await srv.engine.ledger.writeDriveFile({
      actor: { id: "worker-b", kind: "agent" },
      viewerRealmId: branchB.id,
      relPath: "secret-notes.md",
      content: "# Secret Drive Notes\nDo not expose to ledger-only mounts.",
    });

    const surfB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokB.token,
      sessionId: "b-sess",
      clientHint: "codex",
    });
    await surfB.createObject({
      in: "/hidden-parent/b",
      kind: "service",
      name: "b-local",
    });
    // N1: Agent in /hidden-parent/b writes entry linked to ancestor object `service:parent-only` AND local `service:b-local`
    const recB = await surfB.write({
      in: "/hidden-parent/b",
      kind: "finding",
      title: "Branch B rollout verification",
      body: "Verified integration.",
      about: ["service:parent-only", "service:b-local"],
    });
    // Also exercise linkObject against ancestor object
    const recB2 = await surfB.write({
      in: "/hidden-parent/b",
      kind: "finding",
      title: "Second B observation",
      body: "Details.",
    });
    await surfB.linkObject({
      entryId: recB2.record.id,
      objectRef: "/hidden-parent/service:parent-only",
    });
    // N4: Agent in /hidden-parent/b reads drive file `secret-notes.md`
    await surfB.show({ ref: "file:/hidden-parent/b/secret-notes.md" });
    expect(recB.record.realmId).toBe(branchB.id);

    // Inspect /c (ledger-only mount):
    // - Sees /hidden-parent/b trail under @mounted/b and `service:b-local`
    // - Contains ZERO `service:parent-only` in trail[].keys, lastWrite.keys, keys, or inFlight (N1)
    // - Contains ZERO `secret-notes.md` anywhere (N4)
    const pulseC = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokC.token}` },
      })
    ).json()) as PulseListResult;
    const rawC = JSON.stringify(pulseC);
    expect(rawC).not.toContain("parent-only");
    expect(rawC).not.toContain("hidden-parent");
    expect(rawC).not.toContain("secret-notes.md");
    const rowBInC = pulseC.pulses.find((p) => p.actorId === "worker-b");
    expect(rowBInC).toBeDefined();
    expect(rowBInC!.realmPath).toBe("@mounted/b");
    expect(rowBInC!.keys).toContain("service:b-local");
    expect(rowBInC!.trail.some((t) => t.summary.includes("Branch B rollout verification"))).toBe(
      true,
    );

    // Inspect /d (scope: "all" mount):
    // - DOES see `reading file:secret-notes.md` (N4 positive check)
    // - Still sees ZERO `service:parent-only` (N1 holds even for scope="all" mount of child!)
    const pulseD = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokD.token}` },
      })
    ).json()) as PulseListResult;
    const rawD = JSON.stringify(pulseD);
    expect(rawD).toContain("secret-notes.md");
    expect(rawD).not.toContain("parent-only");
    expect(rawD).not.toContain("hidden-parent");
    const rowBInD = pulseD.pulses.find((p) => p.actorId === "worker-b");
    expect(rowBInD!.activity).toBe("reading file:secret-notes.md");
    expect(rowBInD!.keys).toContain("file:secret-notes.md");

    // Meanwhile worker-b (descendant of /hidden-parent) & admin DO see both `service:parent-only` and `secret-notes.md`!
    const pulseB = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tokB.token}` },
      })
    ).json()) as PulseListResult;
    const rowBInB = pulseB.pulses.find((p) => p.actorId === "worker-b");
    expect(rowBInB!.keys).toContain("service:parent-only");
    expect(rowBInB!.keys).toContain("file:secret-notes.md");

    // Snapshot v2 discarded cleanly; Snapshot v3 round-trips ownerRealmId & assetClass completely!
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    const snapV2Path = path.join(dir, "legacy-v2.json");
    fs.writeFileSync(
      snapV2Path,
      JSON.stringify({
        version: 2,
        savedAt: new Date().toISOString(),
        entries: [
          {
            compositeKey: "legacy-v2",
            principalNamespace: "legacy-v2",
            sessionTag: "old-v2",
            parentSessionTag: null,
            orgId: srv.orgId,
            homeRealmId: branchB.id,
            lastNavRealmId: null,
            actorId: "old-v2",
            actorKind: "agent",
            clientHint: null,
            focus: [],
            declaredKeys: ["service:parent-only"],
            note: null,
            declaredMs: null,
            declaredMode: "observing",
            trail: [],
            lastWrite: null,
            source: "observed",
            turnPhase: "none",
            turnEndedMs: null,
            heartbeat: false,
            lastSeenMs: Date.now(),
          },
        ],
      }),
      "utf8",
    );
    const v2Loader = new MindPulseStore();
    expect(v2Loader.loadSnapshot(snapV2Path)).toBe(0);
    expect(v2Loader.size()).toBe(0);

    const snapV3Path = path.join(dir, "pulse-v3.json");
    srv.pulseStore.saveSnapshot(snapV3Path);
    const savedV3 = JSON.parse(fs.readFileSync(snapV3Path, "utf8")) as {
      version: number;
      entries: Array<{
        trailBuckets: Record<
          string,
          Array<{
            assetClass: string;
            keys: Array<{ key: string; ownerRealmId: string | null }>;
          }>
        >;
      }>;
    };
    expect(savedV3.version).toBe(5);
    const allItems = (e: (typeof savedV3.entries)[number]) =>
      Object.values(e.trailBuckets ?? {}).flat();
    const savedBEntry = savedV3.entries.find((e) =>
      allItems(e).some((t) => t.assetClass === "drive"),
    );
    expect(savedBEntry).toBeDefined();
    expect(
      allItems(savedBEntry!).some((t) =>
        t.keys.some(
          (k) =>
            k.key === "service:parent-only" && k.ownerRealmId === hiddenParent.id,
        ),
      ),
    ).toBe(true);

    const reloadedStore = new MindPulseStore();
    expect(reloadedStore.loadSnapshot(snapV3Path)).toBeGreaterThanOrEqual(1);
    const realmC = srv.engine.db.getRealmByPath(srv.orgId, "/c")!;
    const realmD = srv.engine.db.getRealmByPath(srv.orgId, "/d")!;
    const cAfterReload = reloadedStore.listVisibleWithNow({
      db: srv.engine.db,
      principal: {
        tokenId: tokC.record.id,
        orgId: srv.orgId,
        actor: { id: "viewer-c", kind: "agent" },
        boundRealmId: realmC.id,
        boundSource: "token",
        authKind: "bearer",
      },
    });
    const dAfterReload = reloadedStore.listVisibleWithNow({
      db: srv.engine.db,
      principal: {
        tokenId: tokD.record.id,
        orgId: srv.orgId,
        actor: { id: "viewer-d", kind: "agent" },
        boundRealmId: realmD.id,
        boundSource: "token",
        authKind: "bearer",
      },
    });
    const bAfterReload = reloadedStore.listVisibleWithNow({
      db: srv.engine.db,
      principal: {
        tokenId: tokB.record.id,
        orgId: srv.orgId,
        actor: { id: "worker-b", kind: "agent" },
        boundRealmId: branchB.id,
        boundSource: "token",
        authKind: "bearer",
      },
    });
    expect(JSON.stringify(cAfterReload)).not.toContain("parent-only");
    expect(JSON.stringify(cAfterReload)).not.toContain("secret-notes.md");
    expect(JSON.stringify(dAfterReload)).toContain("secret-notes.md");
    expect(JSON.stringify(dAfterReload)).not.toContain("parent-only");
    expect(JSON.stringify(bAfterReload)).toContain("parent-only");
    expect(JSON.stringify(bAfterReload)).toContain("secret-notes.md");

    await surfB.close();
    await parentSurf.close();
    await admin.close();
  });

  it("C3.2 N2 + N3 + N5 + N9: settle drops unresolvable about, workspace-hint fallback returns sessionTag=null with distinct ps_* IDs, Bearer focus sanitized, and credential-like write titles fall back to generic 'wrote <kind>'", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c3-n2-n3-n5-n9-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      actorRole: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
      sessionId: "admin-setup",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops.",
    });
    const workerTok = await admin.createToken({
      actorId: "ops-worker",
      actorKind: "agent",
      boundRealmRef: "/ops",
    });

    // N2: Domain-level settle with unresolvable `--about` emits ZERO raw about text into keys/activity/inFlight
    const settleSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: workerTok.token,
      sessionId: "n2-settle-sess",
      clientHint: "codex",
    });
    const rec = await settleSurf.write({
      in: "/ops",
      kind: "finding",
      title: "Ops baseline note",
      body: "Baseline body.",
    });
    await settleSurf.settle({
      in: "/ops",
      about: "service:nonexistent-ghost-svc",
      layer: "card_realm",
      periodKey: "2026-11",
      narrativeMd: `Settled ops [${rec.record.id}].`,
      sourceIds: [rec.record.id],
    });
    const afterSettle = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const settleRow = afterSettle.pulses.find(
      (p) => p.sessionTag === "n2-settle-sess",
    )!;
    expect(JSON.stringify(afterSettle)).not.toContain("nonexistent-ghost-svc");
    expect(settleRow.lastWrite?.kind).toBe("settle");
    expect(settleRow.lastWrite?.keys).toEqual([]);

    // N3: Request with X-Meru-Workspace-Hint and NO X-Meru-Session-Id -> sessionTag === null,
    // ZERO raw path AND ZERO unsalted SHA-256 hash, while distinct hints yield distinct opaque ps_* sessionIds
    const hint1 = "/personal/secret-dir";
    const hint2 = "/personal/other-dir";
    const unsaltedHash1 = crypto
      .createHash("sha256")
      .update(hint1, "utf8")
      .digest("hex")
      .slice(0, 8);
    const unsaltedHash2 = crypto
      .createHash("sha256")
      .update(hint2, "utf8")
      .digest("hex")
      .slice(0, 8);

    const h1Res = await fetch(`${srv.url}/v1/search?query=status`, {
      headers: {
        Authorization: `Bearer ${workerTok.token}`,
        "X-Meru-Workspace-Hint": hint1,
      },
    });
    expect(h1Res.status).toBe(200);
    const h2Res = await fetch(`${srv.url}/v1/search?query=status`, {
      headers: {
        Authorization: `Bearer ${workerTok.token}`,
        "X-Meru-Workspace-Hint": hint2,
      },
    });
    expect(h2Res.status).toBe(200);

    const afterHints = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const rawHints = JSON.stringify(afterHints);
    expect(rawHints).not.toContain(hint1);
    expect(rawHints).not.toContain(hint2);
    expect(rawHints).not.toContain(unsaltedHash1);
    expect(rawHints).not.toContain(unsaltedHash2);
    const derivedRows = afterHints.pulses.filter(
      (p) => p.actorId === "ops-worker" && p.sessionTag === null,
    );
    expect(derivedRows).toHaveLength(2);
    expect(derivedRows[0]!.sessionId).toMatch(/^ps_[0-9a-f]{16}$/);
    expect(derivedRows[1]!.sessionId).toMatch(/^ps_[0-9a-f]{16}$/);
    expect(derivedRows[0]!.sessionId).not.toBe(derivedRows[1]!.sessionId);

    // N3 snapshot hygiene: saveSnapshot() skips per-process HMAC `~derived:*` entries while keeping explicit sessions
    const n3SnapPath = path.join(makeTempDir("meru-v084-c3-n3-snap-"), "pulse-v3.json");
    srv.pulseStore.saveSnapshot(n3SnapPath);
    const n3Snap = JSON.parse(fs.readFileSync(n3SnapPath, "utf8")) as {
      version: number;
      entries: Array<{ sessionTag: string }>;
    };
    expect(n3Snap.version).toBe(5);
    expect(n3Snap.entries.some((e) => e.sessionTag.startsWith("~derived:"))).toBe(false);
    expect(n3Snap.entries.some((e) => e.sessionTag === "n2-settle-sess")).toBe(true);

    // N3 reserved prefix: client sessionId / X-Meru-Session-Id starting with `~` is rejected with 400 on POST/DELETE /v1/pulse
    const spoofBodyRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "~derived:spoofed",
        realmRef: "/ops",
      }),
    });
    expect(spoofBodyRes.status).toBe(400);
    expect(((await spoofBodyRes.json()) as { error: string }).error).toBe("invalid_input");

    const spoofHeaderRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerTok.token}`,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "~spoof-header",
      },
      body: JSON.stringify({ realmRef: "/ops" }),
    });
    expect(spoofHeaderRes.status).toBe(400);
    expect(((await spoofHeaderRes.json()) as { error: string }).error).toBe("invalid_input");

    const spoofDeleteRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${workerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "~derived:spoofed" }),
    });
    expect(spoofDeleteRes.status).toBe(400);

    // N5: Bearer POST /v1/pulse focus strips bidi/zero-width and drops credential-like items
    const fakeSecretFocus = `service:${["glpat", "abcdef1234567890"].join("-")}`;
    const focusRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "n5-focus-sess",
        realmRef: "/ops",
        focus: [fakeSecretFocus, "service:\u202e\u180e\u034f\u2061auth-api"],
      }),
    });
    expect(focusRes.status).toBe(200);
    const focusJson = (await focusRes.json()) as {
      focus: string[];
      keys: string[];
    };
    expect(JSON.stringify(focusJson)).not.toContain("abcdef1234567890");
    expect(focusJson.focus).toEqual(["service:auth-api"]);
    expect(focusJson.keys).toContain("service:auth-api");

    // N9: Normal write with title tripping credential regex ("password: rotation") falls back to
    // generic "wrote finding" instead of dropping the trail item; expanded invisible chars stripped
    const n9Surf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: workerTok.token,
      sessionId: "n9-write-sess",
      clientHint: "codex",
    });
    await n9Surf.write({
      in: "/ops",
      kind: "finding",
      title: "password: rotation checklist",
      body: "Rotate DB credentials quarterly.",
    });
    const afterN9 = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${adminTok.token}` },
      })
    ).json()) as PulseListResult;
    const n9Row = afterN9.pulses.find((p) => p.sessionTag === "n9-write-sess");
    expect(n9Row).toBeDefined();
    expect(n9Row!.activity).toBe("wrote finding");
    expect(n9Row!.lastWrite?.summary).toBe("wrote finding");
    expect(n9Row!.trail).toHaveLength(1);
    expect(n9Row!.mode).toBe("working");
    expect(JSON.stringify(n9Row)).not.toContain("password:");
    expect(JSON.stringify(n9Row)).not.toContain("rotation checklist");

    // N9 invisible character expansion (\p{Default_Ignorable_Code_Point}: variation selectors, bidi, fillers)
    expect(sanitizePulseNoteText(`pass\u034fword: s3cr3t`)).toBeNull();
    expect(sanitizePulseNoteText(`api\u180e_key=xyz`)).toBeNull();
    expect(sanitizePulseNoteText(`ghp_\u20611234567890abcdef`)).toBeNull();
    expect(sanitizePulseNoteText(`ghp_\uFE0F1234567890abcdef`)).toBeNull();
    expect(sanitizePulseNoteText(`pass\u206Aword: s3cr3t`)).toBeNull();
    expect(sanitizePulseNoteText(`api\u3164_key=xyz`)).toBeNull();
    expect(sanitizePulseNoteText(`Check\u180e\u034f\u2062\u2064 status`)).toBe(
      "Check status",
    );
    expect(sanitizePulseNoteText("Check status 正常中文 (v0.8.4)!")).toBe(
      "Check status 正常中文 (v0.8.4)!",
    );

    await settleSurf.close();
    await n9Surf.close();
    await admin.close();
  });
});

describe("v0.8.4 C4 — Optimize examples/hooks/heartbeat.sh Throttle-Before-Git", () => {
  it("C4.1 Throttled heartbeat.sh tool calls exit early with ZERO git subprocess spawns, while unthrottled and working-promotion calls still run git and publish", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c4-hook-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const tok = srv.createToken({ actorId: "hook-bot", actorKind: "agent" });
    const workDir = makeTempDir("meru-v084-c4-work-");
    const cacheDir = makeTempDir("meru-v084-c4-cache-");
    const fakeBinDir = makeTempDir("meru-v084-c4-bin-");
    const gitLogFile = path.join(cacheDir, "git-invocations.log");
    fs.writeFileSync(path.join(workDir, ".meru-mind-realm"), "/\n", "utf8");

    // Canary `git` shim earlier in PATH logs every invocation cleanly without touching real git state
    const fakeGitPath = path.join(fakeBinDir, "git");
    fs.writeFileSync(
      fakeGitPath,
      [
        "#!/usr/bin/env bash",
        `echo "$@" >> "${gitLogFile}"`,
        'if [[ "$*" == *"--abbrev-ref"* ]]; then echo "feat/c4-throttle"; else echo "' + workDir + '"; fi',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const hookScript = path.resolve("examples/hooks/heartbeat.sh");
    const runHeartbeat = (stdinObj: Record<string, unknown>): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = execFile(
          "bash",
          [hookScript],
          {
            cwd: workDir,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
              XDG_CACHE_HOME: cacheDir,
              MERU_MIND_URL: srv.url,
              MERU_MIND_TOKEN: tok.token,
              MERU_MIND_CLIENT: "claude-code",
            },
          },
          (err, stdout) => {
            if (err) reject(err);
            else resolve(stdout);
          },
        );
        child.stdin?.end(JSON.stringify(stdinObj));
      });

    const readGitCount = (): number =>
      fs.existsSync(gitLogFile)
        ? fs
            .readFileSync(gitLogFile, "utf8")
            .split("\n")
            .filter(Boolean).length
        : 0;

    const sid = `c4-sess-${Date.now()}`;

    // 1. First read tool call (unthrottled) -> runs git (2 calls) & publishes heartbeat
    const out1 = await runHeartbeat({
      session_id: sid,
      cwd: workDir,
      tool_name: "Read",
      tool_input: { file_path: path.join(workDir, "src/index.ts") },
    });
    expect(out1).toBe("");
    const countAfter1 = readGitCount();
    expect(countAfter1).toBe(2);

    // 2. Immediate second read tool call (within 60s throttle window) -> exits early with ZERO git spawns!
    const out2 = await runHeartbeat({
      session_id: sid,
      cwd: workDir,
      tool_name: "Read",
      tool_input: { file_path: path.join(workDir, "src/other.ts") },
    });
    expect(out2).toBe("");
    expect(readGitCount()).toBe(countAfter1);

    // 3. Mutation tool call (Edit) promotes to working -> bypasses throttle, runs git & publishes working + file key
    const out3 = await runHeartbeat({
      session_id: sid,
      cwd: workDir,
      tool_name: "Edit",
      tool_input: { file_path: path.join(workDir, "src/app.ts") },
    });
    expect(out3).toBe("");
    expect(readGitCount()).toBe(countAfter1 + 2);

    const pulseAfter = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      })
    ).json()) as PulseListResult;
    const row = pulseAfter.pulses.find((p) => p.sessionTag === sid);
    expect(row).toBeDefined();
    expect(row!.mode).toBe("working");
    expect(row!.keys).toContain("file:app.ts");
  });
});
