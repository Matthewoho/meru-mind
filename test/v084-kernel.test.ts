import { execFile } from "node:child_process";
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
  RemoteMindSurface,
  startMindServer,
  type MindEngine,
  type MindServerHandle,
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
  it("C1.1 Fresh DB starts at Schema v16 (31 tables, 37 indexes, 0 sqlite_stat%) and v15->v16 migration creates pre-v16-from-v15 backup defaulting existing tokens to noPulse=false", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(16);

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

      expect(schemaRow.v).toBe(16);
      expect(coreTables).toHaveLength(31);
      expect(coreIndexes).toHaveLength(37);
      expect(statTables).toHaveLength(0);
      expect(tokenCols.map((c) => c.name)).toContain("no_pulse");
    } finally {
      checkFresh.close();
    }

    // Downgrade on-disk DB to an authentic v15 schema (drop no_pulse column + remove v16 migration row)
    const rawDowngrade = new DatabaseSync(dbPath);
    try {
      rawDowngrade.exec(`
        ALTER TABLE tokens DROP COLUMN no_pulse;
        DELETE FROM schema_migrations WHERE version >= 16;
      `);
    } finally {
      rawDowngrade.close();
    }

    // Reopen -> triggers automatic VACUUM INTO pre-v16-from-v15-*.sqlite backup + idempotent v16 migration
    const eng2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng2);

    const backupDir = path.join(homeDir, "backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    const backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v16-from-v15-") && f.endsWith(".sqlite"));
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
      expect(schemaRow.v).toBe(16);
      expect(coreTables).toHaveLength(31);
      expect(coreIndexes).toHaveLength(37);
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

    await probeSurf.close();
    await normalSurf.close();
    await secretSurf.close();
    await admin.close();
  });
});
