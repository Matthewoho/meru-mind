import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  ADVERSARIAL_FIXTURE_KEYS,
  createMindEngine,
  DEMO_ORG_ID,
  LocalMindSurface,
  MERU_MIND_VERSION,
  MindError,
  PULSE_SNAPSHOT_VERSION,
  seedAdversarialFixtures,
  seedDemoOrg,
  SERVE_LOCK_FILENAME,
  startMindServer,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

const execFileAsync = promisify(execFile);
const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const openEngines: MindEngine[] = [];
const spawnedProcs: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cleanCliEnv(
  extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_HOME;
  delete env.MERU_MIND_HOST;
  delete env.MERU_MIND_PORT;
  delete env.MERU_MIND_PUBLIC_URL;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env as NodeJS.ProcessEnv;
}

async function runCliOnce(
  args: string[],
  envExtra?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(
      process.execPath,
      ["--no-warnings", cliBin, ...args],
      {
        env: cleanCliEnv(envExtra),
        timeout: 20_000,
      },
    );
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

async function spawnServeUntilListening(
  args: string[],
  envExtra?: Record<string, string | undefined>,
): Promise<{
  proc: ChildProcess;
  stdout: string;
  stop: () => Promise<void>;
}> {
  const proc = spawn(process.execPath, ["--no-warnings", cliBin, ...args], {
    env: cleanCliEnv(envExtra),
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawnedProcs.push(proc);

  let stdout = "";
  let stderr = "";

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for serve startup.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
        ),
      );
    }, 15_000);

    const checkReady = () => {
      if (
        stdout.includes("Meru Mind server listening at ") &&
        stdout.includes("MCP:")
      ) {
        clearTimeout(timer);
        resolve();
      }
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      checkReady();
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `serve exited prematurely with code ${String(code)}.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
        ),
      );
    });
  });

  const stop = async () => {
    if (proc.exitCode !== null || proc.killed) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 5_000);
      proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  };

  return { proc, stdout, stop };
}

function rawHttpRequest(params: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: params.port,
        method: params.method,
        path: params.path,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (params.body !== undefined) {
      req.write(params.body);
    }
    req.end();
  });
}

function rawWsHandshake(params: {
  port: number;
  hostHeader: string;
  origin: string;
  cookie: string;
  path?: string;
}): Promise<{ statusCode: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.connect(params.port, "127.0.0.1", () => {
      const reqLines = [
        `GET ${params.path ?? "/v1/ws"} HTTP/1.1`,
        `Host: ${params.hostHeader}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        `Origin: ${params.origin}`,
        `Cookie: ${params.cookie}`,
        "",
        "",
      ].join("\r\n");
      socket.write(reqLines);
    });
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      socket.off("data", onData);
      const statusLine = buf.slice(0, buf.indexOf("\r\n"));
      const m = /^HTTP\/1\.1\s+(\d+)/.exec(statusLine);
      resolve({
        statusCode: m ? Number.parseInt(m[1]!, 10) : 0,
        close: () => {
          socket.destroy();
        },
      });
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    const proc = spawnedProcs.pop()!;
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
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

describe("v0.8.11 — Northstar Showcase Demo, Guardrail, Env Vars & Wildcard Host Normalization", () => {
  it("1. Default --demo seeds clean Northstar showcase dataset and stays idempotent even after /inbox triage", async () => {
    const homeDir = makeTempDir("meru-v0811-showcase-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      demo: true,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    expect(srv.orgId).toBe(DEMO_ORG_ID);
    const org = srv.engine.db.getOrg(srv.orgId)!;
    expect(org.name).toBe("Northstar");
    expect(org.policy).toBe("open");

    const seed = srv.demoSeed!;
    expect(seed.orgId).toBe(DEMO_ORG_ID);
    expect(seed.chainHeadId).toMatch(/^rec_/);
    expect(seed.inboxEntryId).toMatch(/^rec_/);
    expect(seed.supersededDecisionId).toMatch(/^rec_/);
    expect(seed.paymentsObjectId).toMatch(/^obj_/);
    expect(seed.gatewayObjectId).toMatch(/^obj_/);
    // Adversarial fields must be omitted by default
    expect(seed.ruleTailSentinelId).toBeUndefined();
    expect(seed.xssEntryId).toBeUndefined();
    expect(seed.redactedEntryId).toBeUndefined();
    expect(seed.unknownKindEntryId).toBeUndefined();

    // Realms: /, /engineering, /engineering/api, /ops, /product, /inbox
    const realms = srv.engine.db.listRealms(srv.orgId);
    const realmPaths = realms.map((r) => r.path).sort();
    expect(realmPaths).toEqual([
      "/",
      "/engineering",
      "/engineering/api",
      "/inbox",
      "/ops",
      "/product",
    ]);
    expect(realms.find((r) => r.path === "/")?.name).toBe("Northstar Root");
    expect(realms.find((r) => r.path === "/engineering/api")?.name).toBe(
      "API & Gateway",
    );

    // 2 structured service objects in /engineering/api with explicit scopes
    const apiRealm = srv.engine.db.getRealmByPath(srv.orgId, "/engineering/api")!;
    const objects = srv.engine.db.listObjects({ orgId: srv.orgId });
    expect(objects.map((o) => `${o.kind}:${o.name}`).sort()).toEqual([
      "service:edge-gateway",
      "service:payments-api",
    ]);
    for (const obj of objects) {
      expect(obj.realmId).toBe(apiRealm.id);
      expect(obj.scope).toBeTruthy();
    }

    // 5 distinct real human rules, zero adversarial boilerplate / XSS / tombstones / unknown extKind
    const allRealmIds = realms.map((r) => r.id);
    const allRecords = srv.engine.db.listRecords({
      realmIds: allRealmIds,
      includeSuperseded: true,
      limit: 200,
    }).items;
    const rules = allRecords.filter((r) => r.kind === "rule");
    expect(rules.length).toBe(5);
    expect(new Set(rules.map((r) => r.title)).size).toBe(5);
    for (const rec of allRecords) {
      expect(rec.title).not.toContain("RULE-TAIL-SENTINEL");
      expect(rec.title).not.toContain("window.__xss");
      expect(rec.redactedAt).toBeNull();
      expect(rec.extKind).toBeNull();
    }

    // Real decision -> decision supersede chain on service:payments-api while preserving active proposal
    const head = srv.engine.db.getRecord(seed.chainHeadId)!;
    const prev = srv.engine.db.getRecord(seed.supersededDecisionId!)!;
    expect(head.kind).toBe("decision");
    expect(head.status).toBe("active");
    expect(head.supersedesIds).toContain(prev.id);
    expect(prev.kind).toBe("decision");
    expect(prev.status).toBe("superseded");
    expect(prev.supersededById).toBe(head.id);

    const activeProposals = allRecords.filter(
      (r) => r.kind === "proposal" && r.status === "active",
    );
    expect(activeProposals.length).toBe(1);
    expect(activeProposals[0]!.title).toContain("circuit breaker");

    // Triage /inbox entry -> /ops, then re-run seedDemoOrg: MUST remain idempotent without recreating in /inbox
    const opsRealm = srv.engine.db.getRealmByPath(srv.orgId, "/ops")!;
    const inboxRealm = srv.engine.db.getRealmByPath(srv.orgId, "/inbox")!;
    const moved = srv.engine.ledger.moveEntries({
      orgId: srv.orgId,
      actor: { id: "demo-lead", kind: "human" },
      entryIds: [seed.inboxEntryId],
      targetRealmId: opsRealm.id,
    });
    expect(moved.moved.length).toBe(1);
    expect(srv.engine.db.getRecord(seed.inboxEntryId)?.realmId).toBe(opsRealm.id);

    const countBeforeReseed = allRecords.length;
    const reseeded = await seedDemoOrg(srv.engine, srv.orgId);
    expect(reseeded.inboxEntryId).toBe(seed.inboxEntryId);
    expect(reseeded.chainHeadId).toBe(seed.chainHeadId);
    // Entry stays in /ops and /inbox stays empty
    expect(srv.engine.db.getRecord(seed.inboxEntryId)?.realmId).toBe(opsRealm.id);
    const inboxAfter = srv.engine.db.listRecords({
      realmIds: [inboxRealm.id],
    }).items;
    expect(inboxAfter.length).toBe(0);
    const allAfter = srv.engine.db.listRecords({
      realmIds: allRealmIds,
      includeSuperseded: true,
      limit: 200,
    }).items;
    expect(allAfter.length).toBe(countBeforeReseed);
  });

  it('2. demo: "adversarial" & seedAdversarialFixtures pin all 4 adversarial items and re-seed idempotently', async () => {
    const homeDir = makeTempDir("meru-v0811-adversarial-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      demo: "adversarial",
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const seed = srv.demoSeed!;
    expect(seed.ruleTailSentinelId).toMatch(/^rec_/);
    expect(seed.xssEntryId).toMatch(/^rec_/);
    expect(seed.redactedEntryId).toMatch(/^rec_/);
    expect(seed.unknownKindEntryId).toMatch(/^rec_/);

    const sentinel = srv.engine.db.getRecord(seed.ruleTailSentinelId!)!;
    expect(sentinel.kind).toBe("rule");
    expect(sentinel.title).toContain("RULE-TAIL-SENTINEL");

    const xss = srv.engine.db.getRecord(seed.xssEntryId!)!;
    expect(xss.title).toContain('<img src=x onerror="window.__xss=1">');

    const redacted = srv.engine.db.getRecord(seed.redactedEntryId!)!;
    expect(redacted.redactedAt).not.toBeNull();
    expect(redacted.status).toBe("retracted");

    const unknownKind = srv.engine.db.getRecord(seed.unknownKindEntryId!)!;
    expect(unknownKind.extKind).toBe("future_telemetry_probe");

    // Showcase items are also present underneath the overlay
    expect(srv.engine.db.getRecord(seed.chainHeadId)?.title).toContain(
      "exponential backoff and jitter",
    );

    // Re-running adversarial overlay is completely idempotent (even with redacted tombstone)
    const allRealmIds = srv.engine.db.listRealms(srv.orgId).map((r) => r.id);
    const beforeCount = srv.engine.db.listRecords({
      realmIds: allRealmIds,
      includeSuperseded: true,
      limit: 200,
    }).total;
    const secondOverlay = await seedAdversarialFixtures(srv.engine, srv.orgId);
    expect(secondOverlay.ruleTailSentinelId).toBe(seed.ruleTailSentinelId);
    expect(secondOverlay.xssEntryId).toBe(seed.xssEntryId);
    expect(secondOverlay.redactedEntryId).toBe(seed.redactedEntryId);
    expect(secondOverlay.unknownKindEntryId).toBe(seed.unknownKindEntryId);
    const afterCount = srv.engine.db.listRecords({
      realmIds: allRealmIds,
      includeSuperseded: true,
      limit: 200,
    }).total;
    expect(afterCount).toBe(beforeCount);
  });

  it("3. Demo guardrail refuses CONFLICT on non-demo store, releases writer lock cleanly, and supports isolated CLI --demo + re-run login URL", async () => {
    // 3a. Non-demo store refusal (both implicit and explicit orgId) + lock release
    const realHome = makeTempDir("meru-v0811-real-store-");
    const engine = await createMindEngine({ homeDir: realHome, enableVector: false });
    openEngines.push(engine);
    const { org } = engine.ledger.createOrg({ name: "ProductionCorp", policy: "open" });
    await engine.close();
    openEngines.pop();

    let caughtImplicit: unknown;
    try {
      await startMindServer({
        homeDir: realHome,
        host: "127.0.0.1",
        port: 0,
        demo: true,
        enableVector: false,
        accessLog: false,
      });
    } catch (err) {
      caughtImplicit = err;
    }
    expect(caughtImplicit).toBeInstanceOf(MindError);
    expect((caughtImplicit as MindError).code).toBe("CONFLICT");
    expect(String((caughtImplicit as MindError).details?.try ?? "")).toContain(
      'MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
    );

    let caughtExplicit: unknown;
    try {
      await startMindServer({
        homeDir: realHome,
        host: "127.0.0.1",
        port: 0,
        orgId: org.id,
        demo: true,
        enableVector: false,
        accessLog: false,
      });
    } catch (err) {
      caughtExplicit = err;
    }
    expect(caughtExplicit).toBeInstanceOf(MindError);
    expect((caughtExplicit as MindError).code).toBe("CONFLICT");

    // Writer lock MUST have been released cleanly so normal serve succeeds immediately
    const normalSrv = await startMindServer({
      homeDir: realHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(normalSrv);
    expect(normalSrv.orgId).toBe(org.id);
    // Real org was untouched (zero demo realms/records injected)
    expect(normalSrv.engine.db.listRealms(org.id).map((r) => r.path)).toEqual(["/"]);
    await normalSrv.close();
    openServers.pop();

    // 3b. --fixtures without --demo fails fast with INVALID_INPUT
    const badFixtures = await runCliOnce(["serve", "--fixtures", "--port", "0"]);
    expect(badFixtures.exitCode).not.toBe(0);
    expect(badFixtures.stderr + badFixtures.stdout).toMatch(/--fixtures.*--demo/i);

    // 3c. CLI `serve --demo` without --home or MERU_MIND_HOME allocates isolated temp dir (never touches ~/.meru-mind)
    const fakeUserHome = makeTempDir("meru-v0811-fake-home-");
    const implicitProc = await spawnServeUntilListening(
      ["serve", "--demo", "--port", "0"],
      { HOME: fakeUserHome },
    );
    try {
      expect(fs.existsSync(path.join(fakeUserHome, ".meru-mind"))).toBe(false);
      expect(implicitProc.stdout).toContain(`(org: ${DEMO_ORG_ID})`);
      expect(implicitProc.stdout).toContain("isolated temporary demo directory");
      expect(implicitProc.stdout).toContain("Admin Token (shown ONCE):");
      expect(implicitProc.stdout).toContain("Demo 60s Login URL: http://127.0.0.1:");

      const dataMatch = /Data:\s+(\S+)\s+\(isolated temporary demo directory\)/.exec(
        implicitProc.stdout,
      );
      expect(dataMatch?.[1]).toBeTruthy();
      if (dataMatch?.[1]) {
        tempDirs.push(dataMatch[1]);
      }
    } finally {
      await implicitProc.stop();
    }

    // 3d. Re-running CLI `serve --demo` on an existing DEMO_ORG_ID dir succeeds and still mints a fresh Demo 60s Login URL
    const explicitDemoHome = makeTempDir("meru-v0811-rerun-demo-");
    const run1 = await spawnServeUntilListening([
      "serve",
      "--demo",
      "--home",
      explicitDemoHome,
      "--port",
      "0",
    ]);
    try {
      expect(run1.stdout).toContain("Admin Token (shown ONCE):");
      expect(run1.stdout).toContain("Demo 60s Login URL: http://127.0.0.1:");
    } finally {
      await run1.stop();
    }

    const run2 = await spawnServeUntilListening([
      "serve",
      "--demo",
      "--home",
      explicitDemoHome,
      "--port",
      "0",
    ]);
    try {
      expect(run2.stdout).not.toContain("Admin Token (shown ONCE):");
      const loginMatch = /Demo 60s Login URL:\s+(http:\/\/\S+)/.exec(run2.stdout);
      expect(loginMatch?.[1]).toBeTruthy();
      const loginUrl = new URL(loginMatch![1]!);
      const authRes = await rawHttpRequest({
        port: Number(loginUrl.port),
        method: "GET",
        path: `${loginUrl.pathname}${loginUrl.search}`,
        headers: {
          Host: loginUrl.host,
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
        },
      });
      expect(authRes.status).toBe(302);
      const sc = Array.isArray(authRes.headers["set-cookie"])
        ? authRes.headers["set-cookie"][0] ?? ""
        : authRes.headers["set-cookie"] ?? "";
      expect(sc).toContain("meru_session=");
    } finally {
      await run2.stop();
    }
  });

  it("4. CLI reads MERU_MIND_HOST & MERU_MIND_PORT with strict validation, CLI flag precedence, and loopback --web-dir guard", async () => {
    // 4a. Invalid MERU_MIND_PORT fails fast with INVALID_INPUT
    for (const badPort of ["abc", "99999", "-1", "3800.5"]) {
      const res = await runCliOnce(["serve"], {
        MERU_MIND_HOME: makeTempDir("meru-v0811-badport-"),
        MERU_MIND_PORT: badPort,
      });
      expect(res.exitCode, `MERU_MIND_PORT=${badPort}`).not.toBe(0);
      expect(res.stderr + res.stdout, `MERU_MIND_PORT=${badPort}`).toContain(
        "MERU_MIND_PORT",
      );
    }

    // 4b. --web-dir is still rejected when MERU_MIND_HOST=0.0.0.0
    const webDir = makeTempDir("meru-v0811-webdir-");
    fs.writeFileSync(path.join(webDir, "index.html"), "<html>ok</html>", "utf8");
    const blockedWebDir = await runCliOnce(
      ["serve", "--web-dir", webDir, "--port", "0"],
      {
        MERU_MIND_HOME: makeTempDir("meru-v0811-webdir-home-"),
        MERU_MIND_HOST: "0.0.0.0",
      },
    );
    expect(blockedWebDir.exitCode).not.toBe(0);
    expect(blockedWebDir.stderr + blockedWebDir.stdout).toMatch(/loopback-only/i);

    // 4c. MERU_MIND_HOST=0.0.0.0 & MERU_MIND_PORT=0 bind 0.0.0.0 and print localhost browserUrl across all endpoints
    const wildcardHome = makeTempDir("meru-v0811-env-wildcard-");
    const wildcardRun = await spawnServeUntilListening(["serve", "--demo"], {
      MERU_MIND_HOME: wildcardHome,
      MERU_MIND_HOST: "0.0.0.0",
      MERU_MIND_PORT: "0",
    });
    try {
      expect(wildcardRun.stdout).toMatch(
        /Meru Mind server listening at http:\/\/0\.0\.0\.0:\d+/,
      );
      expect(wildcardRun.stdout).toMatch(/UI:\s+http:\/\/localhost:\d+\//);
      expect(wildcardRun.stdout).toMatch(
        /REST:\s+http:\/\/localhost:\d+\/v1\/whoami/,
      );
      expect(wildcardRun.stdout).toMatch(/WS:\s+ws:\/\/localhost:\d+\/v1\/ws/);
      expect(wildcardRun.stdout).toMatch(/MCP:\s+http:\/\/localhost:\d+\/mcp/);
      expect(wildcardRun.stdout).toMatch(
        /Demo 60s Login URL:\s+http:\/\/localhost:\d+\/_meru\/auth\?code=/,
      );
    } finally {
      await wildcardRun.stop();
    }

    // 4d. Explicit CLI --host & --port override MERU_MIND_HOST & MERU_MIND_PORT
    const overrideHome = makeTempDir("meru-v0811-env-override-");
    const overrideRun = await spawnServeUntilListening(
      ["serve", "--demo", "--host", "127.0.0.1", "--port", "0"],
      {
        MERU_MIND_HOME: overrideHome,
        MERU_MIND_HOST: "0.0.0.0",
        MERU_MIND_PORT: "not-a-port",
      },
    );
    try {
      expect(overrideRun.stdout).toMatch(
        /Meru Mind server listening at http:\/\/127\.0\.0\.1:\d+/,
      );
      expect(overrideRun.stdout).toMatch(/UI:\s+http:\/\/127\.0\.0\.1:\d+\//);
    } finally {
      await overrideRun.stop();
    }
  });

  it("5. Wildcard 0.0.0.0 bind normalizes browserUrl, login URLs & Mermaid CSP to localhost while preserving strict Origin checks (200 write, 101 WS, 403 bad Origin)", async () => {
    const prevPublicUrl = process.env.MERU_MIND_PUBLIC_URL;
    delete process.env.MERU_MIND_PUBLIC_URL;
    try {
      const srv = await startMindServer({
        homeDir: makeTempDir("meru-v0811-wildcard-http-"),
        host: "0.0.0.0",
        port: 0,
        demo: true,
        enableVector: false,
        accessLog: false,
      });
      openServers.push(srv);

      expect(srv.url).toBe(`http://0.0.0.0:${srv.port}`);
      expect(srv.browserUrl).toBe(`http://localhost:${srv.port}`);

      const tok = srv.createToken({ actorId: "demo-lead", actorKind: "human" });
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const directMint = srv.mintUiLoginCode({
        tokenId: tok.record.id,
        orgId: srv.orgId,
        actor: { id: "demo-lead", kind: "human" },
        boundRealmId: root.id,
        boundSource: "demo",
        authKind: "bearer",
      });
      expect(directMint.loginUrl).toBe(
        `http://localhost:${srv.port}/_meru/auth?code=${encodeURIComponent(directMint.code)}`,
      );

      // POST /v1/ui/login-code with Host: 0.0.0.0:<port> falls back to http://localhost:<port>
      const wildcardMintRes = await rawHttpRequest({
        port: srv.port,
        method: "POST",
        path: "/v1/ui/login-code",
        headers: {
          Host: `0.0.0.0:${srv.port}`,
          Authorization: `Bearer ${tok.token}`,
        },
      });
      expect(wildcardMintRes.status).toBe(200);
      const wildcardMintJson = JSON.parse(wildcardMintRes.body) as {
        code: string;
        loginUrl: string;
      };
      expect(wildcardMintJson.loginUrl).toBe(
        `http://localhost:${srv.port}/_meru/auth?code=${encodeURIComponent(wildcardMintJson.code)}`,
      );

      // Mermaid sandbox CSP allows http://localhost:<port> (and loopback alias 127.0.0.1:<port>) but never 0.0.0.0 or evil.example
      const mermaidLocalhost = await rawHttpRequest({
        port: srv.port,
        method: "GET",
        path: "/_meru/mermaid-frame.html?id=m1",
        headers: { Host: `localhost:${srv.port}` },
      });
      expect(mermaidLocalhost.status).toBe(200);
      const cspLocalhost = String(
        mermaidLocalhost.headers["content-security-policy"] ?? "",
      );
      expect(cspLocalhost).toContain(
        `http://localhost:${srv.port}/_meru/vendor/mermaid.min.js`,
      );
      expect(cspLocalhost).toContain(
        `http://localhost:${srv.port}/_meru/mermaid-frame.js`,
      );
      expect(cspLocalhost).not.toContain("0.0.0.0");

      const mermaidIp = await rawHttpRequest({
        port: srv.port,
        method: "GET",
        path: "/_meru/mermaid-frame.html?id=m2",
        headers: { Host: `127.0.0.1:${srv.port}` },
      });
      expect(
        String(mermaidIp.headers["content-security-policy"] ?? ""),
      ).toContain(`http://127.0.0.1:${srv.port}/_meru/vendor/mermaid.min.js`);

      const mermaidSpoof = await rawHttpRequest({
        port: srv.port,
        method: "GET",
        path: "/_meru/mermaid-frame.html?id=m3",
        headers: { Host: "evil.example:9999" },
      });
      expect(
        String(mermaidSpoof.headers["content-security-policy"] ?? ""),
      ).not.toContain("evil.example");

      // Exchange login code over 127.0.0.1 with Host: localhost:<port>
      const authRes = await rawHttpRequest({
        port: srv.port,
        method: "GET",
        path: `/_meru/auth?code=${encodeURIComponent(wildcardMintJson.code)}`,
        headers: {
          Host: `localhost:${srv.port}`,
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
        },
      });
      expect(authRes.status).toBe(302);
      const rawCookie = Array.isArray(authRes.headers["set-cookie"])
        ? authRes.headers["set-cookie"][0] ?? ""
        : authRes.headers["set-cookie"] ?? "";
      const cookiePair = rawCookie.split(";")[0]!;
      expect(cookiePair).toContain("meru_session=");

      // Same-host Cookie write (Host: localhost:<port>, Origin: http://localhost:<port>) -> 200
      const okWrite = await rawHttpRequest({
        port: srv.port,
        method: "POST",
        path: "/v1/write",
        headers: {
          Host: `localhost:${srv.port}`,
          Origin: `http://localhost:${srv.port}`,
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops",
          kind: "finding",
          title: "Wildcard localhost Cookie write check",
          body: "Verified same-origin Cookie write succeeds on 0.0.0.0 bind.",
        }),
      });
      expect(okWrite.status).toBe(200);

      // Cross-origin Cookie write (Origin: http://evil.example) -> 403
      const badWrite = await rawHttpRequest({
        port: srv.port,
        method: "POST",
        path: "/v1/write",
        headers: {
          Host: `localhost:${srv.port}`,
          Origin: "http://evil.example",
          Cookie: cookiePair,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops",
          kind: "finding",
          title: "Should fail CSRF",
          body: "Blocked cross-origin write.",
        }),
      });
      expect(badWrite.status).toBe(403);

      // Same-host WS upgrade -> 101
      const okWs = await rawWsHandshake({
        port: srv.port,
        hostHeader: `localhost:${srv.port}`,
        origin: `http://localhost:${srv.port}`,
        cookie: cookiePair,
      });
      try {
        expect(okWs.statusCode).toBe(101);
      } finally {
        okWs.close();
      }

      // Cross-origin WS upgrade -> 403
      const badWs = await rawWsHandshake({
        port: srv.port,
        hostHeader: `localhost:${srv.port}`,
        origin: "http://evil.example",
        cookie: cookiePair,
      });
      try {
        expect(badWs.statusCode).toBe(403);
      } finally {
        badWs.close();
      }

      // MERU_MIND_PUBLIC_URL override takes precedence for browserUrl, mintUiLoginCode, and Mermaid CSP
      process.env.MERU_MIND_PUBLIC_URL = "http://localhost:8080/";
      const pubSrv = await startMindServer({
        homeDir: makeTempDir("meru-v0811-public-url-"),
        host: "0.0.0.0",
        port: 0,
        enableVector: false,
        accessLog: false,
      });
      openServers.push(pubSrv);

      expect(pubSrv.browserUrl).toBe("http://localhost:8080");
      const pubTok = pubSrv.createToken({ actorId: "admin", actorKind: "human" });
      const pubRoot = pubSrv.engine.db.getRealmByPath(pubSrv.orgId, "/")!;
      const pubMint = pubSrv.mintUiLoginCode({
        tokenId: pubTok.record.id,
        orgId: pubSrv.orgId,
        actor: { id: "admin", kind: "human" },
        boundRealmId: pubRoot.id,
        boundSource: "demo",
        authKind: "bearer",
      });
      expect(pubMint.loginUrl).toBe(
        `http://localhost:8080/_meru/auth?code=${encodeURIComponent(pubMint.code)}`,
      );
      const pubMermaid = await rawHttpRequest({
        port: pubSrv.port,
        method: "GET",
        path: "/_meru/mermaid-frame.html?id=m4",
        headers: { Host: "localhost:8080" },
      });
      expect(
        String(pubMermaid.headers["content-security-policy"] ?? ""),
      ).toContain("http://localhost:8080/_meru/vendor/mermaid.min.js");
    } finally {
      if (prevPublicUrl === undefined) delete process.env.MERU_MIND_PUBLIC_URL;
      else process.env.MERU_MIND_PUBLIC_URL = prevPublicUrl;
    }
  });

  it("6. v0.8.11 release invariants: version, Schema v17 (31 tables, 37 indexes, 0 sqlite_stat%), MCP 7 tools <= 6000, TOP_LEVEL_HELP <= 30, SKILL.md 25 lines & OSS hygiene", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(3);

    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe("0.8.11");
    expect(MERU_MIND_VERSION).toBe("0.8.11");
    expect(fs.readFileSync(path.resolve("src/version.ts"), "utf8")).toContain(
      'return "0.8.11"',
    );

    // Schema v17, 31 tables, 37 indexes, 0 sqlite_stat%
    const schemaHome = makeTempDir("meru-v0811-schema-");
    const srv = await startMindServer({
      homeDir: schemaHome,
      host: "127.0.0.1",
      port: 0,
      demo: true,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const db = new DatabaseSync(path.join(schemaHome, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const schemaRow = db
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const coreIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const statTables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all() as Array<{ name: string }>;
      expect(schemaRow.v).toBe(17);
      expect(coreTables.length).toBe(31);
      expect(coreIndexes.length).toBe(37);
      expect(statTables.length).toBe(0);
    } finally {
      db.close();
    }

    // MCP strictly 7 tools <= 6000 wire JSON chars (stdio + HTTP)
    const mcpHome = makeTempDir("meru-v0811-mcp-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "budget-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v0811-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const httpSurface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: null,
        orgId: srv.orgId,
        actor: { id: "budget-agent", kind: "agent" },
        boundRealmId: root.id,
        boundSource: "token",
        authKind: "bearer",
      },
      wakeBus: srv.wakeBus,
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(httpSurface);
    const [ht1, ht2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(ht1);
    const httpClient = new Client({ name: "v0811-http", version: "1.0.0" });
    await httpClient.connect(ht2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();

    expect(localTools.length).toBe(7);
    expect(httpTools.length).toBe(7);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    // TOP_LEVEL_HELP <= 30 lines
    const helpRes = await runCliOnce(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    // skills/meru-mind/SKILL.md strictly 25 lines
    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n").length;
    expect(skillLines).toBe(25);

    // Docs & OSS check
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain(
      'MERU_MIND_HOME="$(mktemp -d)" node dist/cli.js serve --demo',
    );
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain(
      'MERU_MIND_HOME="$(mktemp -d)" node dist/cli.js serve --demo',
    );
    expect(
      fs.readFileSync(path.resolve("docs/UI_BUILDER_SKILL.md"), "utf8"),
    ).toContain("meru-mind serve --demo --fixtures");
    expect(
      fs.readFileSync(path.resolve("docs/deployment-and-frontend.md"), "utf8"),
    ).toContain("-e MERU_MIND_PUBLIC_URL=http://localhost:8080");

    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
  });

  it("7. P1 #1 regression: refused --demo inspects read-only before createMindEngine and leaves pre-v17 non-demo mind.sqlite bit-for-bit unchanged (zero migration, zero backups, lock released)", async () => {
    const sha256File = (filePath: string) =>
      crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

    // 7a. Pure synthetic pre-v17 SQLite store (PRAGMA user_version = 16 + schema_migrations v16 + non-demo org)
    const syntheticHome = makeTempDir("meru-v0811-p1-1-synth-");
    const syntheticDbPath = path.join(syntheticHome, "mind.sqlite");
    const synthDb = new DatabaseSync(syntheticDbPath);
    try {
      synthDb.exec(`
        PRAGMA user_version = 16;
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
        INSERT INTO schema_migrations (version, name, applied_at)
        VALUES (16, 'v16_v084_token_no_pulse', '2026-11-01T00:00:00.000Z');
        CREATE TABLE orgs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          is_personal_root INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          policy TEXT
        );
        INSERT INTO orgs (id, name, is_personal_root, created_at, policy)
        VALUES ('org_legacy_v16', 'LegacyCorp', 1, '2026-11-01T00:00:00.000Z', 'open');
      `);
    } finally {
      synthDb.close();
    }

    const synthHashBefore = sha256File(syntheticDbPath);
    const synthFilesBefore = fs.readdirSync(syntheticHome).sort();

    for (const demoOpt of [true, "adversarial"] as const) {
      let caught: unknown;
      try {
        await startMindServer({
          homeDir: syntheticHome,
          host: "127.0.0.1",
          port: 0,
          demo: demoOpt,
          enableVector: false,
          accessLog: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MindError);
      expect((caught as MindError).code).toBe("CONFLICT");
      expect(
        fs.existsSync(path.join(syntheticHome, SERVE_LOCK_FILENAME)),
      ).toBe(false);
      expect(fs.existsSync(path.join(syntheticHome, "backups"))).toBe(false);
      expect(fs.readdirSync(syntheticHome).sort()).toEqual(synthFilesBefore);
      expect(sha256File(syntheticDbPath)).toBe(synthHashBefore);

      const verifyRo = new DatabaseSync(syntheticDbPath, { readOnly: true });
      try {
        const uv = verifyRo.prepare("PRAGMA user_version").get() as {
          user_version: number;
        };
        const sm = verifyRo
          .prepare("SELECT MAX(version) AS v FROM schema_migrations")
          .get() as { v: number };
        expect(uv.user_version).toBe(16);
        expect(sm.v).toBe(16);
      } finally {
        verifyRo.close();
      }
    }

    // 7b. Realistic full Meru Mind pre-v17 DB copy (would trigger maybeBackupBeforeMigration + v17 DDL if createMindEngine ran)
    const seedHome = makeTempDir("meru-v0811-p1-1-seed-");
    const seedEngine = await createMindEngine({
      homeDir: seedHome,
      enableVector: false,
    });
    openEngines.push(seedEngine);
    const { org: realOrg } = seedEngine.ledger.createOrg({
      name: "ProductionV16",
      policy: "open",
    });
    await seedEngine.close();
    openEngines.pop();

    const legacyHome = makeTempDir("meru-v0811-p1-1-legacy-");
    const legacyDbPath = path.join(legacyHome, "mind.sqlite");
    fs.copyFileSync(path.join(seedHome, "mind.sqlite"), legacyDbPath);
    const downgradeDb = new DatabaseSync(legacyDbPath);
    try {
      downgradeDb.exec(`
        DELETE FROM schema_migrations WHERE version >= 17;
        PRAGMA user_version = 16;
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
    } finally {
      downgradeDb.close();
    }

    const legacyHashBefore = sha256File(legacyDbPath);
    const legacyFilesBefore = fs.readdirSync(legacyHome).sort();

    let caughtLegacy: unknown;
    try {
      await startMindServer({
        homeDir: legacyHome,
        host: "127.0.0.1",
        port: 0,
        demo: true,
        enableVector: false,
        accessLog: false,
      });
    } catch (err) {
      caughtLegacy = err;
    }
    expect(caughtLegacy).toBeInstanceOf(MindError);
    expect((caughtLegacy as MindError).code).toBe("CONFLICT");
    expect(fs.existsSync(path.join(legacyHome, SERVE_LOCK_FILENAME))).toBe(false);
    expect(fs.existsSync(path.join(legacyHome, "backups"))).toBe(false);
    expect(fs.readdirSync(legacyHome).sort()).toEqual(legacyFilesBefore);
    expect(sha256File(legacyDbPath)).toBe(legacyHashBefore);

    // Lock is cleanly released and normal non-demo serve succeeds immediately on the intact DB
    const normalSrv = await startMindServer({
      homeDir: legacyHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(normalSrv);
    expect(normalSrv.orgId).toBe(realOrg.id);
    await normalSrv.close();
    openServers.pop();
  });

  it("8. P1 #2 regression: demo restart with revoked bootstrap human token + active agent token mints a fresh human token and working 60s Login URL", async () => {
    const demoHome = makeTempDir("meru-v0811-p1-2-demo-");

    // First run: mint bootstrap demo-human token, create an active agent token, then revoke demo-human
    const run1 = await spawnServeUntilListening(["serve", "--demo", "--port", "0"], {
      MERU_MIND_HOME: demoHome,
    });
    let agentToken = "";
    try {
      const listenMatch = /Meru Mind server listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(
        run1.stdout,
      );
      const tokenMatch = /Admin Token \(shown ONCE\):\s+(mm_live_\S+)/.exec(
        run1.stdout,
      );
      expect(listenMatch?.[1]).toBeTruthy();
      expect(tokenMatch?.[1]).toBeTruthy();
      const port1 = Number(listenMatch![1]!);
      const humanToken1 = tokenMatch![1]!;

      // Create an active agent token
      const createAgentRes = await rawHttpRequest({
        port: port1,
        method: "POST",
        path: "/v1/tokens",
        headers: {
          Authorization: `Bearer ${humanToken1}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          actorId: "ci-agent",
          actorKind: "agent",
          label: "demo-agent",
        }),
      });
      expect(createAgentRes.status).toBe(200);
      const createdAgent = JSON.parse(createAgentRes.body) as {
        token: string;
        record: { id: string };
      };
      agentToken = createdAgent.token;
      expect(agentToken).toMatch(/^mm_live_/);

      // List active tokens to locate the bootstrap demo-human token ID and revoke it
      const listRes = await rawHttpRequest({
        port: port1,
        method: "GET",
        path: "/v1/tokens",
        headers: { Authorization: `Bearer ${humanToken1}` },
      });
      expect(listRes.status).toBe(200);
      const tokens = JSON.parse(listRes.body) as Array<{
        id: string;
        actorKind: string;
        label: string | null;
      }>;
      const demoHuman = tokens.find(
        (t) => t.actorKind === "human" && t.label === "demo-human",
      );
      expect(demoHuman).toBeTruthy();

      const revokeRes = await rawHttpRequest({
        port: port1,
        method: "POST",
        path: "/v1/tokens/revoke",
        headers: {
          Authorization: `Bearer ${humanToken1}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tokenId: demoHuman!.id }),
      });
      expect(revokeRes.status).toBe(200);
    } finally {
      await run1.stop();
    }

    // Second run: only the active agent token remains; CLI must mint a new demo-human token + working 60s Login URL
    const run2 = await spawnServeUntilListening(["serve", "--demo", "--port", "0"], {
      MERU_MIND_HOME: demoHome,
    });
    try {
      const newTokenMatch = /Admin Token \(shown ONCE\):\s+(mm_live_\S+)/.exec(
        run2.stdout,
      );
      const loginMatch = /Demo 60s Login URL:\s+(http:\/\/\S+)/.exec(run2.stdout);
      expect(newTokenMatch?.[1]).toBeTruthy();
      expect(loginMatch?.[1]).toBeTruthy();

      const loginUrl = new URL(loginMatch![1]!);
      const authRes = await rawHttpRequest({
        port: Number(loginUrl.port),
        method: "GET",
        path: `${loginUrl.pathname}${loginUrl.search}`,
        headers: {
          Host: loginUrl.host,
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
        },
      });
      expect(authRes.status).toBe(302);
      const setCookie = Array.isArray(authRes.headers["set-cookie"])
        ? authRes.headers["set-cookie"][0] ?? ""
        : authRes.headers["set-cookie"] ?? "";
      expect(setCookie).toContain("meru_session=");

      // Both the newly minted human token and the existing agent token authenticate cleanly
      const humanWhoami = await rawHttpRequest({
        port: Number(loginUrl.port),
        method: "GET",
        path: "/v1/whoami",
        headers: { Authorization: `Bearer ${newTokenMatch![1]!}` },
      });
      expect(humanWhoami.status).toBe(200);

      const agentWhoami = await rawHttpRequest({
        port: Number(loginUrl.port),
        method: "GET",
        path: "/v1/whoami",
        headers: { Authorization: `Bearer ${agentToken}` },
      });
      expect(agentWhoami.status).toBe(200);
    } finally {
      await run2.stop();
    }

    // Third run: active human token now exists -> must mint Demo 60s Login URL WITHOUT creating a duplicate token
    const run3 = await spawnServeUntilListening(["serve", "--demo", "--port", "0"], {
      MERU_MIND_HOME: demoHome,
    });
    try {
      expect(run3.stdout).not.toContain("Admin Token (shown ONCE):");
      expect(run3.stdout).toMatch(/Demo 60s Login URL:\s+http:\/\/127\.0\.0\.1:/);
    } finally {
      await run3.stop();
    }
  });

  it("9. P1 #3 regression: plain --demo refuses with CONFLICT on a store seeded with --demo --fixtures without mutating it, while --demo --fixtures stays idempotent", async () => {
    expect(ADVERSARIAL_FIXTURE_KEYS).toContain("demo-rule-12");
    expect(ADVERSARIAL_FIXTURE_KEYS).toContain("demo-xss-entry");
    expect(ADVERSARIAL_FIXTURE_KEYS).toContain("demo-redact-src");
    expect(ADVERSARIAL_FIXTURE_KEYS).toContain("demo-unknown-kind");

    const homeDir = makeTempDir("meru-v0811-p1-3-fixtures-");
    const dbPath = path.join(homeDir, "mind.sqlite");
    const sha256File = (filePath: string) =>
      crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

    // 9a. Seed with demo: "adversarial" and close cleanly
    const advSrv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      demo: "adversarial",
      enableVector: false,
      accessLog: false,
    });
    openServers.push(advSrv1);
    const seed1 = advSrv1.demoSeed!;
    expect(seed1.ruleTailSentinelId).toMatch(/^rec_/);
    expect(seed1.xssEntryId).toMatch(/^rec_/);
    expect(seed1.redactedEntryId).toMatch(/^rec_/);
    expect(seed1.unknownKindEntryId).toMatch(/^rec_/);
    await advSrv1.close();
    openServers.pop();

    const hashBeforeRefusal = sha256File(dbPath);

    // 9b. Plain demo: true against the same homeDir MUST fail with CONFLICT before mutating mind.sqlite
    let caughtPlain: unknown;
    try {
      await startMindServer({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        demo: true,
        enableVector: false,
        accessLog: false,
      });
    } catch (err) {
      caughtPlain = err;
    }
    expect(caughtPlain).toBeInstanceOf(MindError);
    expect((caughtPlain as MindError).code).toBe("CONFLICT");
    expect((caughtPlain as MindError).message).toContain("adversarial fixtures");
    expect(String((caughtPlain as MindError).details?.try ?? "")).toContain(
      "meru-mind serve --demo --fixtures",
    );
    expect(fs.existsSync(path.join(homeDir, SERVE_LOCK_FILENAME))).toBe(false);
    expect(sha256File(dbPath)).toBe(hashBeforeRefusal);

    // 9b-cli. CLI `serve --demo` without `--fixtures` also fails cleanly without mutating mind.sqlite
    const cliRefused = await runCliOnce([
      "serve",
      "--demo",
      "--home",
      homeDir,
      "--port",
      "0",
    ]);
    expect(cliRefused.exitCode).not.toBe(0);
    expect(cliRefused.stderr + cliRefused.stdout).toContain("adversarial fixtures");
    expect(cliRefused.stderr + cliRefused.stdout).toContain("--fixtures");
    expect(sha256File(dbPath)).toBe(hashBeforeRefusal);

    // 9c. Direct seedDemoOrg(engine, DEMO_ORG_ID) without { fixtures: true } also refuses with CONFLICT
    const directEngine = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(directEngine);
    let caughtDirect: unknown;
    try {
      await seedDemoOrg(directEngine, DEMO_ORG_ID);
    } catch (err) {
      caughtDirect = err;
    }
    expect(caughtDirect).toBeInstanceOf(MindError);
    expect((caughtDirect as MindError).code).toBe("CONFLICT");
    await directEngine.close();
    openEngines.pop();

    // 9d. Re-running startMindServer({ demo: "adversarial" }) continues to succeed idempotently with fixtures preserved
    const advSrv2 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      demo: "adversarial",
      enableVector: false,
      accessLog: false,
    });
    openServers.push(advSrv2);
    expect(advSrv2.demoSeed?.ruleTailSentinelId).toBe(seed1.ruleTailSentinelId);
    expect(advSrv2.demoSeed?.xssEntryId).toBe(seed1.xssEntryId);
    expect(advSrv2.demoSeed?.redactedEntryId).toBe(seed1.redactedEntryId);
    expect(advSrv2.demoSeed?.unknownKindEntryId).toBe(seed1.unknownKindEntryId);
    await advSrv2.close();
    openServers.pop();
  });

  it("10. Refused --demo against WAL-present store without -shm creates ZERO sidecar files in homeDir", async () => {
    const walHome = makeTempDir("meru-v0811-wal-noshm-");
    const dbPath = path.join(walHome, "mind.sqlite");
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;

    // Build a non-demo WAL-mode v16 DB with committed WAL frames and NO -shm file
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      PRAGMA user_version = 16;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (16, '2026-11-30T00:00:00.000Z');
      CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, policy TEXT NOT NULL);
      INSERT INTO orgs (id, name, policy) VALUES ('org_real_wal_store', 'Real WAL Org', 'tree');
    `);
    // Keep WAL file on disk by copying it before close checkpoints it, then restoring WAL without SHM
    expect(fs.existsSync(walPath)).toBe(true);
    const savedDb = fs.readFileSync(dbPath);
    const savedWal = fs.readFileSync(walPath);
    raw.close();
    fs.writeFileSync(dbPath, savedDb);
    fs.writeFileSync(walPath, savedWal);
    if (fs.existsSync(shmPath)) fs.rmSync(shmPath);

    const sha256File = (p: string) =>
      crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    const filesBefore = fs.readdirSync(walHome).sort();
    expect(filesBefore).toEqual(["mind.sqlite", "mind.sqlite-wal"]);
    const dbHashBefore = sha256File(dbPath);
    const walHashBefore = sha256File(walPath);

    for (const demoMode of [true, "adversarial"] as const) {
      let caught: unknown;
      try {
        await startMindServer({
          homeDir: walHome,
          host: "127.0.0.1",
          port: 0,
          demo: demoMode,
          enableVector: false,
          accessLog: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MindError);
      expect((caught as MindError).code).toBe("CONFLICT");
      expect(fs.existsSync(shmPath)).toBe(false);
      expect(fs.readdirSync(walHome).sort()).toEqual(filesBefore);
      expect(sha256File(dbPath)).toBe(dbHashBefore);
      expect(sha256File(walPath)).toBe(walHashBefore);
    }
  });
});
