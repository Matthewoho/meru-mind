import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  streamReadableToOutputFile,
  streamUrlGetToOutputFile,
} from "../src/cli-attachments.js";
import {
  attachmentBlocklistKey,
  buildUiCsp,
  CLIENT_JS_SOURCE,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  entryAttachmentText,
  FrozenDriveAdapter,
  LocalFsDriveAdapter,
  LocalMindSurface,
  LocalSignedAttachmentAdapter,
  MAX_ATTACHMENTS_PER_ENTRY,
  MAX_UNCONSUMED_UPLOADS_PER_ACTOR,
  MERU_MIND_VERSION,
  MindPulseStore,
  normalizeAttachmentMime,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  startMindServer,
  STRICT_UI_CSP,
  sweepAttachments,
  writeEverydayConclusion,
  type AccessLogEntry,
  type AttachmentStoragePort,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { resolveAccessScope } from "../src/policy.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const openEngines: MindEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Buf(buf: Buffer | string): string {
  return crypto
    .createHash("sha256")
    .update(typeof buf === "string" ? Buffer.from(buf, "utf8") : buf)
    .digest("hex");
}

function rawHttpRequest(params: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  chunked?: boolean;
}): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(params.url);
    const headers: Record<string, string> = { ...(params.headers ?? {}) };
    if (params.chunked) {
      headers["Transfer-Encoding"] = "chunked";
    }
    const req = http.request(
      parsed,
      {
        method: params.method ?? "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    let settled = false;
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.on("response", () => {
      settled = true;
    });
    if (params.body !== undefined) {
      const buf = Buffer.isBuffer(params.body)
        ? params.body
        : Buffer.from(params.body, "utf8");
      if (params.chunked) {
        req.write(buf);
        req.end();
      } else {
        req.end(buf);
      }
    } else {
      req.end();
    }
  });
}

function assertMandatoryContentSecurityHeaders(
  headers: http.IncomingHttpHeaders,
  opts: { expectAllowScripts: boolean },
): void {
  const csp = String(headers["content-security-policy"] ?? "");
  expect(csp, "CSP header must contain sandbox").toContain("sandbox");
  expect(csp, "CSP must NEVER allow-same-origin").not.toContain(
    "allow-same-origin",
  );
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("form-action 'none'");
  if (opts.expectAllowScripts) {
    expect(csp).toContain("sandbox allow-scripts");
  } else {
    expect(csp).not.toContain("allow-scripts");
  }
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(String(headers["x-frame-options"] ?? "").toUpperCase()).not.toBe(
    "DENY",
  );
}

async function loginCookie(
  srv: MindServerHandle,
  boundRealmId: string,
  actorId = "studio-human",
): Promise<string> {
  const tok = srv.createToken({
    actorId,
    actorKind: "human",
    boundRealmId,
  });
  const mintRes = await fetch(`${srv.url}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok.token}` },
  });
  expect(mintRes.status).toBe(200);
  const { code } = (await mintRes.json()) as { code: string };
  const authRes = await rawHttpRequest({
    url: `${srv.url}/_meru/auth?code=${encodeURIComponent(code)}`,
    method: "GET",
    headers: {
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  });
  expect(authRes.status).toBe(302);
  const rawSetCookie = Array.isArray(authRes.headers["set-cookie"])
    ? (authRes.headers["set-cookie"][0] ?? "")
    : (authRes.headers["set-cookie"] ?? "");
  const cookie = rawSetCookie.split(";")[0]!;
  expect(cookie).toContain("meru_session=");
  return cookie;
}

async function uploadViaHttp(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: Buffer;
  putUrlRewrite?: (rawUrl: string) => string;
  putHeaders?: Record<string, string>;
}): Promise<{ uploadId: string; uploadUrl: string; sha256: string }> {
  const sha256 = sha256Buf(params.content);
  const res = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: params.content.byteLength,
      sha256,
    }),
  });
  expect(res.status).toBe(200);
  const ticket = (await res.json()) as {
    uploadId: string;
    method: string;
    uploadUrl: string;
    headers: Record<string, string>;
  };
  expect(ticket.method).toBe("PUT");
  const resolvedPutUrl = params.putUrlRewrite
    ? params.putUrlRewrite(ticket.uploadUrl)
    : new URL(ticket.uploadUrl, `${params.srvUrl}/`).toString();
  const putRes = await rawHttpRequest({
    url: resolvedPutUrl,
    method: "PUT",
    headers: { ...ticket.headers, ...(params.putHeaders ?? {}) },
    body: params.content,
  });
  expect(putRes.status).toBe(200);
  assertMandatoryContentSecurityHeaders(putRes.headers, {
    expectAllowScripts: false,
  });
  return { uploadId: ticket.uploadId, uploadUrl: ticket.uploadUrl, sha256 };
}

async function runCli(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.MERU_MIND_URL;
  delete cleanEnv.MERU_MIND_TOKEN;
  delete cleanEnv.MERU_MIND_HOME;
  delete cleanEnv.MERU_MIND_ORG_ID;
  delete cleanEnv.MERU_MIND_VIEWER_REALM_ID;
  delete cleanEnv.MERU_MIND_PUBLIC_URL;
  delete cleanEnv.MERU_MIND_CONTENT_URL;
  delete cleanEnv.MERU_MIND_DEFAULT_ABOUT;
  delete cleanEnv.MERU_MIND_STRICT_ABOUT;
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete cleanEnv[k];
      } else {
        cleanEnv[k] = v;
      }
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", path.resolve("dist/cli.js"), ...args],
      { env: cleanEnv, maxBuffer: 8 * 1024 * 1024 },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

async function callHttpMcpTool(params: {
  srvUrl: string;
  token: string;
  name: string;
  args: Record<string, unknown>;
}): Promise<{ isError: boolean; rawText: string; payload: Record<string, unknown> }> {
  const headers = {
    Authorization: `Bearer ${params.token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const initRes = await fetch(`${params.srvUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "v090-http-mcp-test", version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id");
  const toolHeaders: Record<string, string> = { ...headers };
  if (sessionId) toolHeaders["mcp-session-id"] = sessionId;

  const callRes = await fetch(`${params.srvUrl}/mcp`, {
    method: "POST",
    headers: toolHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: params.name, arguments: params.args },
    }),
  });
  expect(callRes.status).toBe(200);
  const raw = await callRes.text();
  let jsonRpc: { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  if (raw.trim().startsWith("{")) {
    jsonRpc = JSON.parse(raw);
  } else {
    const dataLine = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("data:"))
      .pop();
    expect(dataLine).toBeTruthy();
    jsonRpc = JSON.parse(dataLine!.slice("data:".length).trim());
  }
  const text = jsonRpc.result?.content?.[0]?.text ?? "{}";
  return {
    isError: Boolean(jsonRpc.result?.isError),
    rawText: text,
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

function rmTreeForce(target: string): void {
  if (!fs.existsSync(target)) return;
  const restoreWritable = (p: string) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) {
      fs.chmodSync(p, 0o700);
      for (const entry of fs.readdirSync(p)) {
        restoreWritable(path.join(p, entry));
      }
    } else if (!st.isSymbolicLink()) {
      fs.chmodSync(p, 0o600);
    }
  };
  try {
    restoreWritable(target);
  } catch {
    // best-effort chmod before rmSync
  }
  fs.rmSync(target, { recursive: true, force: true });
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmTreeForce(tempDirs.pop()!);
  }
});

describe("v0.9.0 — Immutable Entry Attachments, Streaming Adapter & Legacy Drive Hardening", () => {
  it("1. Schema v18 migration from authentic v17 fixture + hard budgets, version 0.9.3 parity & 0-diff invariants", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    // 1a. Fresh DB starts at Schema v18: 33 core tables, 38 core indexes, 0 sqlite_stat%
    const homeDir = makeTempDir("meru-v090-mig18-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    const healthRes = await fetch(`${srv1.url}/v1/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; version: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.version).toBe("0.9.6");

    const rootRealm = srv1.engine.db.getRealmByPath(srv1.orgId, "/")!;
    const legacyRec = await srv1.engine.ledger.appendRecord({
      actor: { id: "human-admin", kind: "human" },
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "decision",
      title: "Pre-v18 canonical record",
      payload: { body: "Must survive v17 -> v18 upgrade intact." },
    });
    const legacyTok = srv1.createToken({
      actorId: "v17-bot",
      actorKind: "agent",
    });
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
        .all() as Array<{ name: string }>;
      const coreIndexes = checkFresh
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const statTables = checkFresh
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all();
      expect(schemaRow.v).toBe(18);
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
      expect(statTables).toHaveLength(0);
      expect(coreTables.map((t) => t.name)).toContain("entry_blobs");
      expect(coreTables.map((t) => t.name)).toContain("pending_uploads");
      expect(coreIndexes.map((i) => i.name)).toContain(
        "idx_pending_uploads_actor",
      );
    } finally {
      checkFresh.close();
    }

    // 1b. Downgrade to authentic v17 fixture -> reopen -> automatic pre-v18-from-v17 VACUUM INTO backup & zero data loss
    const downgrade = new DatabaseSync(dbPath);
    try {
      downgrade.exec(`
        DROP TABLE IF EXISTS entry_blobs;
        DROP TABLE IF EXISTS pending_uploads;
        DELETE FROM schema_migrations WHERE version >= 18;
      `);
    } finally {
      downgrade.close();
    }

    const engUpgraded = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engUpgraded);

    const backupDir = path.join(homeDir, "backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    const v18Backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v18-from-v17-") && f.endsWith(".sqlite"));
    expect(v18Backups).toHaveLength(1);

    expect(engUpgraded.db.getRecord(legacyRec.id)?.title).toBe(
      "Pre-v18 canonical record",
    );
    expect(engUpgraded.db.getToken(legacyTok.record.id)?.actorId).toBe(
      "v17-bot",
    );
    expect(engUpgraded.db.listSchemaMigrations().map((m) => m.version)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
    );

    const checkUpgraded = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const coreTables = checkUpgraded
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const coreIndexes = checkUpgraded
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const statTables = checkUpgraded
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all();
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
      expect(statTables).toHaveLength(0);
    } finally {
      checkUpgraded.close();
    }

    // 1c. Hard budgets: TOP_LEVEL_HELP <= 30 lines, SKILL.md === 25 lines, policy.ts 0 diff vs v0.8.17
    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const liveHelp = await runCli(["--help"]);
    expect(liveHelp.exitCode).toBe(0);
    expect(liveHelp.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(
      30,
    );

    const cliVer = await runCli(["--version"]);
    expect(cliVer.exitCode).toBe(0);
    expect(cliVer.stdout.trim()).toContain("0.9.6");

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n");
    expect(skillLines).toHaveLength(25);

    const hasPrevTag = await execFileAsync("git", [
      "rev-parse",
      "--verify",
      "v0.8.17",
    ]).catch(() => null);
    if (hasPrevTag) {
      const { stdout: policyDiff } = await execFileAsync("git", [
        "diff",
        "v0.8.17",
        "--",
        "src/policy.ts",
      ]);
      expect(policyDiff).toBe("");
      // Note: v0.9.1 intentionally updated skills/meru-mind/SKILL.md for attachment guidance
      // while retaining the strict 25-line budget verified above.
    }

    // 1d. MCP stdio & HTTP strictly 7 tools <= 6000 wire JSON chars, ZERO new args on mind_write
    const mcpHome = makeTempDir("meru-v090-mcp-budget-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "budget-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v090-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const surface = new LocalMindSurface({
      engine: engUpgraded,
      principal: {
        tokenId: null,
        orgId: engUpgraded.db.listOrgs()[0]!.id,
        actor: { id: "budget-agent", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(surface);
    const [rt1, rt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(rt1);
    const httpClient = new Client({ name: "v090-http", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();
    await surface.close();

    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools.map((t) => t.name)).toEqual(httpTools.map((t) => t.name));
    expect(localTools).toEqual(httpTools);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    const expectedWriteArgs = [
      "about",
      "because",
      "body",
      "idempotency_key",
      "in",
      "kind",
      "occurred_at",
      "sensitivity",
      "supersedes",
      "title",
    ];
    for (const tools of [localTools, httpTools]) {
      const writeTool = tools.find((t) => t.name === "mind_write");
      expect(writeTool).toBeDefined();
      const propKeys = Object.keys(
        (writeTool!.inputSchema as { properties?: Record<string, unknown> })
          .properties ?? {},
      ).sort();
      expect(propKeys).toEqual(expectedWriteArgs);
      expect(propKeys).not.toContain("attachments");
      expect(propKeys).not.toContain("attach");
    }

    // 1e. Version 0.9.6 parity across package.json, src/version.ts, Compose, docs, CHANGELOG, ARCHITECTURE, THREAT_MODEL, READMEs & OSS check
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe("0.9.6");
    expect(MERU_MIND_VERSION).toBe("0.9.6");
    expect(fs.readFileSync(path.resolve("src/version.ts"), "utf8")).toContain(
      'return "0.9.6"',
    );
    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
      "docs/deployment-and-frontend.md",
    ]) {
      const txt = fs.readFileSync(path.resolve(rel), "utf8");
      expect(txt).toContain(
        "ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.6}",
      );
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.5");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.2");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.1");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.0");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.8.17");
    }
    expect(fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8")).toContain(
      "## [0.9.3] - 2026-12-10",
    );
    expect(fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8")).toContain(
      "## [0.9.2] - 2026-12-09",
    );
    expect(fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8")).toContain(
      "## [0.9.1] - 2026-12-09",
    );
    expect(fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8")).toContain(
      "## [0.9.0] - 2026-12-08",
    );
    expect(fs.readFileSync(path.resolve("ARCHITECTURE.md"), "utf8")).toContain(
      "AttachmentStoragePort",
    );
    expect(fs.readFileSync(path.resolve("ARCHITECTURE.md"), "utf8")).toContain(
      "FrozenDriveAdapter",
    );
    const threatModel = fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8");
    expect(threatModel).toContain("(`v0.9.0`)");
    expect(threatModel).toContain("sandboxAllowed");
    expect(threatModel).toContain("countBlobReferences");
    expect(threatModel).toContain("Server-side Cookie focus guard");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain(
      "- **`v0.9.0`**:",
    );
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain(
      "- **`v0.9.0`**：",
    );

    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
  });

  it("2. Upload & streaming security (Cookie 403, PUT 411/400/413/422/409/403, mandatory CSP on errors, quotas, max 10/entry & secret rejection)", async () => {
    const homeDir = makeTempDir("meru-v090-upload-sec-");
    let fakeNowMs = Date.now();
    const customStorage = new LocalSignedAttachmentAdapter({
      rootDir: path.join(homeDir, "attachments"),
      nowMs: () => fakeNowMs,
    });
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
      attachmentStorage: customStorage,
    });
    openServers.push(srv);
    customStorage.setBaseUrl(srv.url);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const bearerTok = srv.createToken({
      actorId: "uploader-agent",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const cookieHeader = await loginCookie(srv, rootRealm.id, "cookie-human");

    const payload = Buffer.from("hello-attachment-streaming-bytes-0123456789");
    const payloadSha = sha256Buf(payload);

    // 2a. Cookie rejected with 403 on POST /v1/uploads
    const cookieRes = await fetch(`${srv.url}/v1/uploads`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "report.txt",
        mime: "text/plain",
        bytes: payload.byteLength,
        sha256: payloadSha,
      }),
    });
    expect(cookieRes.status).toBe(403);

    // 2b. Bearer accepted with 200
    const issueTicket = async (
      filename: string,
      mime: string,
      bytes: number,
      sha256: string,
      token = bearerTok.token,
    ) => {
      const r = await fetch(`${srv.url}/v1/uploads`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ filename, mime, bytes, sha256 }),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };

    const t1 = await issueTicket(
      "sample.bin",
      "application/octet-stream",
      payload.byteLength,
      payloadSha,
    );
    expect(t1.status).toBe(200);
    const uploadUrl = String(t1.body.uploadUrl);
    const uploadId = String(t1.body.uploadId);
    expect(t1.body.method).toBe("PUT");
    expect(uploadUrl).toContain(`/_meru/content/${uploadId}?t=`);

    // 2c. Missing Content-Length (chunked) -> 411 + mandatory sandbox CSP
    const res411 = await rawHttpRequest({
      url: uploadUrl,
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: payload,
      chunked: true,
    });
    expect(res411.status).toBe(411);
    assertMandatoryContentSecurityHeaders(res411.headers, {
      expectAllowScripts: false,
    });

    // 2d. Content-Length mismatch (smaller) -> 400 + mandatory sandbox CSP
    const res400 = await rawHttpRequest({
      url: uploadUrl,
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload.byteLength - 5),
      },
      body: payload.subarray(0, payload.byteLength - 5),
    });
    expect(res400.status).toBe(400);
    assertMandatoryContentSecurityHeaders(res400.headers, {
      expectAllowScripts: false,
    });

    // 2e. Oversize Content-Length -> 413 + mandatory sandbox CSP
    const biggerBuf = Buffer.concat([payload, Buffer.from("EXTRA")]);
    const res413 = await rawHttpRequest({
      url: uploadUrl,
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(biggerBuf.byteLength),
      },
      body: biggerBuf,
    });
    expect(res413.status).toBe(413);
    assertMandatoryContentSecurityHeaders(res413.headers, {
      expectAllowScripts: false,
    });

    // 2f. SHA-256 mismatch (exact length, altered byte) -> 422 + tmp file deleted + mandatory CSP
    const wrongPayload = Buffer.from(payload);
    wrongPayload[0] = wrongPayload[0]! ^ 0xff;
    const res422 = await rawHttpRequest({
      url: uploadUrl,
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(wrongPayload.byteLength),
      },
      body: wrongPayload,
    });
    expect(res422.status).toBe(422);
    assertMandatoryContentSecurityHeaders(res422.headers, {
      expectAllowScripts: false,
    });
    const pendingRow1 = srv.engine.db.getPendingUpload(uploadId)!;
    const tmpFilePath = path.join(homeDir, "attachments", "tmp", pendingRow1.tmpKey);
    expect(fs.existsSync(tmpFilePath)).toBe(false);

    // 2g. Valid PUT -> 200; Replay PUT -> 409 + mandatory CSP
    const res200 = await rawHttpRequest({
      url: uploadUrl,
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload.byteLength),
      },
      body: payload,
    });
    expect(res200.status).toBe(200);
    assertMandatoryContentSecurityHeaders(res200.headers, {
      expectAllowScripts: false,
    });
    expect(fs.existsSync(tmpFilePath)).toBe(true);

    const res409 = await rawHttpRequest({
      url: uploadUrl,
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload.byteLength),
      },
      body: payload,
    });
    expect(res409.status).toBe(409);
    assertMandatoryContentSecurityHeaders(res409.headers, {
      expectAllowScripts: false,
    });

    // 2h. Tampered ticket -> 403; expired ticket -> 403; wrong method -> 405; missing path -> 404 (ALL carry sandbox CSP!)
    const tamperedUrl = `${uploadUrl.slice(0, -4)}AAAA`;
    const resTampered = await rawHttpRequest({
      url: tamperedUrl,
      method: "PUT",
      headers: { "Content-Length": String(payload.byteLength) },
      body: payload,
    });
    expect(resTampered.status).toBe(403);
    assertMandatoryContentSecurityHeaders(resTampered.headers, {
      expectAllowScripts: false,
    });

    const tExp = await issueTicket(
      "expiring.bin",
      "application/octet-stream",
      payload.byteLength,
      payloadSha,
    );
    expect(tExp.status).toBe(200);
    fakeNowMs += 16 * 60 * 1000; // advance past 15-minute PUT ticket TTL
    const resExpired = await rawHttpRequest({
      url: String(tExp.body.uploadUrl),
      method: "PUT",
      headers: { "Content-Length": String(payload.byteLength) },
      body: payload,
    });
    expect(resExpired.status).toBe(403);
    assertMandatoryContentSecurityHeaders(resExpired.headers, {
      expectAllowScripts: false,
    });
    fakeNowMs -= 16 * 60 * 1000; // restore clock

    const res405 = await rawHttpRequest({
      url: `${srv.url}/_meru/content/${uploadId}?t=invalid`,
      method: "DELETE",
    });
    expect(res405.status).toBe(405);
    assertMandatoryContentSecurityHeaders(res405.headers, {
      expectAllowScripts: false,
    });

    const res404Content = await rawHttpRequest({
      url: `${srv.url}/_meru/content/a/b/c`,
      method: "GET",
    });
    expect(res404Content.status).toBe(404);
    assertMandatoryContentSecurityHeaders(res404Content.headers, {
      expectAllowScripts: false,
    });

    // 2i. sensitivity: "secret" rejected for both write and raw add
    const surf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: bearerTok.token,
    });
    await expect(
      surf.write({
        in: "/",
        kind: "finding",
        title: "Secret with attachment",
        body: "Should fail",
        sensitivity: "secret",
        attachments: [{ uploadId, caption: "Should be blocked on secret" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    await expect(
      surf.rawAdd({
        in: "/",
        kind: "artifact",
        text: "Secret seabed with attachment",
        sensitivity: "secret",
        attachments: [{ uploadId, caption: "Blocked on secret raw add" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // 2j. Max 10 attachments per entry enforced (11 rejected)
    const elevenUploads: Array<{ uploadId: string; caption: string }> = [];
    for (let i = 0; i < MAX_ATTACHMENTS_PER_ENTRY + 1; i += 1) {
      const b = Buffer.from(`batch-file-${i}`);
      const u = await uploadViaHttp({
        srvUrl: srv.url,
        token: bearerTok.token,
        filename: `f-${i}.txt`,
        mime: "text/plain",
        content: b,
      });
      elevenUploads.push({ uploadId: u.uploadId, caption: `Attachment #${i}` });
    }
    await expect(
      surf.write({
        in: "/",
        kind: "finding",
        title: "Too many attachments",
        body: "Eleven attachments exceeds max 10",
        attachments: elevenUploads,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // 2k. Per-actor unconsumed upload quota: 20 files max, 21st rejected with 409 CONFLICT
    const quotaCountTok = srv.createToken({
      actorId: "quota-count-bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    for (let i = 0; i < MAX_UNCONSUMED_UPLOADS_PER_ACTOR; i += 1) {
      const r = await issueTicket(
        `q-${i}.txt`,
        "text/plain",
        10,
        sha256Buf(`q-${i}`),
        quotaCountTok.token,
      );
      expect(r.status).toBe(200);
    }
    const overCount = await issueTicket(
      "q-21.txt",
      "text/plain",
      10,
      sha256Buf("q-21"),
      quotaCountTok.token,
    );
    expect(overCount.status).toBe(409);

    // 2l. Per-actor unconsumed byte quota: 1 GiB max (10 * 100 MiB = 1000 MiB fits; 11th 50 MiB > 1024 MiB rejected!)
    const quotaBytesTok = srv.createToken({
      actorId: "quota-bytes-bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const hundredMiB = 100 * 1024 * 1024;
    for (let i = 0; i < 10; i += 1) {
      const r = await issueTicket(
        `big-${i}.bin`,
        "application/octet-stream",
        hundredMiB,
        sha256Buf(`big-${i}`),
        quotaBytesTok.token,
      );
      expect(r.status).toBe(200);
    }
    const overBytes = await issueTicket(
      "big-over.bin",
      "application/octet-stream",
      50 * 1024 * 1024,
      sha256Buf("big-over"),
      quotaBytesTok.token,
    );
    expect(overBytes.status).toBe(409);
  });

  it("3. CAS ownership (cross-actor/realm/expired/unuploaded), idempotent promote & retry, and sweepAttachments GC", async () => {
    const homeDir = makeTempDir("meru-v090-cas-sweep-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const adminTok = srv.createToken({
      actorId: "admin-human",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const adminSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    const realmA = await adminSurf.createRealm({
      parentRef: "/",
      slug: "alpha",
      name: "Alpha",
      scope: "Alpha team",
    });
    const realmB = await adminSurf.createRealm({
      parentRef: "/",
      slug: "beta",
      name: "Beta",
      scope: "Beta team",
    });

    const tokAliceA = srv.createToken({
      actorId: "alice",
      actorKind: "agent",
      boundRealmId: realmA.id,
    });
    const tokAliceB = srv.createToken({
      actorId: "alice",
      actorKind: "agent",
      boundRealmId: realmB.id,
    });
    const tokBobA = srv.createToken({
      actorId: "bob",
      actorKind: "agent",
      boundRealmId: realmA.id,
    });
    const surfAliceA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokAliceA.token,
    });
    const surfAliceB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokAliceB.token,
    });
    const surfBobA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokBobA.token,
    });

    // 3a. Cross-actor theft & cross-bound-realm theft -> uniform NOT_FOUND (404)
    const aliceUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokAliceA.token,
      filename: "design.txt",
      mime: "text/plain",
      content: Buffer.from("alice design notes"),
    });
    await expect(
      surfBobA.write({
        in: "/alpha",
        kind: "finding",
        title: "Cross-actor steal",
        body: "Bob tries to steal Alice upload",
        attachments: [{ uploadId: aliceUp.uploadId, caption: "stolen" }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      surfAliceB.write({
        in: "/beta",
        kind: "finding",
        title: "Cross-bound-realm steal",
        body: "Alice bound to /beta tries to steal upload bound to /alpha",
        attachments: [{ uploadId: aliceUp.uploadId, caption: "wrong realm" }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 3b. Unuploaded uploadId (ticket issued, no bytes PUT) -> rejected NOT_FOUND
    const unuploadedTicket = await surfAliceA.createUploadTicket({
      filename: "missing-bytes.bin",
      mime: "application/octet-stream",
      bytes: 12,
      sha256: sha256Buf("123456789012"),
    });
    await expect(
      surfAliceA.write({
        in: "/alpha",
        kind: "finding",
        title: "Missing bytes write",
        body: "Should reject missing tmp file",
        attachments: [
          { uploadId: unuploadedTicket.uploadId, caption: "never uploaded" },
        ],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 3c. Expired pending_uploads row -> uniform NOT_FOUND (404)
    const expUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokAliceA.token,
      filename: "expired.txt",
      mime: "text/plain",
      content: Buffer.from("will expire before write"),
    });
    const rawDb = (srv.engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    rawDb
      .prepare("UPDATE pending_uploads SET expires_at = ? WHERE upload_id = ?")
      .run("2020-01-01T00:00:00.000Z", expUp.uploadId);

    await expect(
      surfAliceA.write({
        in: "/alpha",
        kind: "finding",
        title: "Expired upload write",
        body: "Should reject expired pending upload",
        attachments: [{ uploadId: expUp.uploadId, caption: "expired" }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 3d. Transient pre-commit failure AFTER promote() -> idempotent retry succeeds without re-uploading!
    const preCommitRow = srv.engine.db.getPendingUpload(aliceUp.uploadId)!;
    const preFinalPath = path.join(
      homeDir,
      "attachments",
      "blobs",
      preCommitRow.storageKey,
    );
    await expect(
      surfAliceA.write({
        in: "/alpha",
        kind: "finding",
        title: "Will rollback inside tx",
        body: "Bad supersedes forces tx rollback after promote()",
        supersedes: ["rec_nonexistent_predecessor"],
        attachments: [{ uploadId: aliceUp.uploadId, caption: "promoted once" }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Bytes are already promoted at pre-allocated finalKey, while pending_uploads stayed unconsumed
    expect(fs.existsSync(preFinalPath)).toBe(true);
    expect(srv.engine.db.getPendingUpload(aliceUp.uploadId)?.consumedAt).toBeNull();

    // Retry write with SAME uploadId & explicit idempotencyKey -> succeeds cleanly!
    const retryWrite = await surfAliceA.write({
      in: "/alpha",
      kind: "finding",
      title: "Committed after pre-commit retry",
      body: "Idempotent promote reuses finalKey cleanly",
      idempotencyKey: "idem-v090-retry-1",
      attachments: [{ uploadId: aliceUp.uploadId, caption: "promoted once" }],
    });
    expect(retryWrite.record.id).toMatch(/^rec_/);
    const committedBlobs = srv.engine.db.listEntryBlobsByEntryId(
      retryWrite.record.id,
    );
    expect(committedBlobs).toHaveLength(1);
    expect(committedBlobs[0]!.storageKey).toBe(preCommitRow.storageKey);

    // 3e. Idempotency replay with same key & same attachments -> returns original record cleanly without CAS error
    const replayWrite = await surfAliceA.write({
      in: "/alpha",
      kind: "finding",
      title: "Committed after pre-commit retry",
      body: "Idempotent promote reuses finalKey cleanly",
      idempotencyKey: "idem-v090-retry-1",
      attachments: [{ uploadId: aliceUp.uploadId, caption: "promoted once" }],
    });
    expect(replayWrite.record.id).toBe(retryWrite.record.id);

    // Same idempotencyKey with different attachment payload -> CONFLICT
    const otherUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokAliceA.token,
      filename: "other.txt",
      mime: "text/plain",
      content: Buffer.from("different payload"),
    });
    await expect(
      surfAliceA.write({
        in: "/alpha",
        kind: "finding",
        title: "Committed after pre-commit retry",
        body: "Idempotent promote reuses finalKey cleanly",
        idempotencyKey: "idem-v090-retry-1",
        attachments: [{ uploadId: otherUp.uploadId, caption: "promoted once" }],
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });

    // 3f. sweepAttachments():
    // - Unconsumed expired upload (expUp): row + tmp file deleted
    // - Unconsumed expired upload that was already promoted to finalKey: row + finalKey deleted
    // - Consumed expired upload (aliceUp): tracking row deleted, committed finalKey PRESERVED on disk!
    // - Orphan stale tmp file (>24h mtime): deleted
    const abandonedPromoted = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokAliceA.token,
      filename: "abandoned-promoted.txt",
      mime: "text/plain",
      content: Buffer.from("promoted then abandoned"),
    });
    const abandonedRow = srv.engine.db.getPendingUpload(
      abandonedPromoted.uploadId,
    )!;
    await srv.engine.attachmentStorage.promote({
      tmpKey: abandonedRow.tmpKey,
      finalKey: abandonedRow.storageKey,
      expectBytes: abandonedRow.expectedBytes,
    });
    const abandonedFinalPath = path.join(
      homeDir,
      "attachments",
      "blobs",
      abandonedRow.storageKey,
    );
    expect(fs.existsSync(abandonedFinalPath)).toBe(true);

    // Mark abandonedPromoted AND already-consumed aliceUp as expired
    rawDb
      .prepare("UPDATE pending_uploads SET expires_at = ? WHERE upload_id IN (?, ?)")
      .run("2020-01-01T00:00:00.000Z", abandonedPromoted.uploadId, aliceUp.uploadId);

    // Create stale orphan file in attachments/tmp with mtime 48h ago
    const staleTmpFile = path.join(homeDir, "attachments", "tmp", "orphan_stale_48h");
    fs.writeFileSync(staleTmpFile, "orphan bytes");
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(staleTmpFile, oldTime, oldTime);

    const expRow = srv.engine.db.getPendingUpload(expUp.uploadId)!;
    const expTmpPath = path.join(homeDir, "attachments", "tmp", expRow.tmpKey);
    expect(fs.existsSync(expTmpPath)).toBe(true);

    const sweepRes = await sweepAttachments(
      srv.engine.db,
      srv.engine.attachmentStorage,
    );
    expect(sweepRes.expiredPendingDeleted).toBeGreaterThanOrEqual(3);
    expect(sweepRes.expiredBlobsDeleted).toBeGreaterThanOrEqual(2);
    expect(sweepRes.tmpOrphansDeleted).toBeGreaterThanOrEqual(1);

    expect(srv.engine.db.getPendingUpload(expUp.uploadId)).toBeNull();
    expect(srv.engine.db.getPendingUpload(abandonedPromoted.uploadId)).toBeNull();
    expect(srv.engine.db.getPendingUpload(aliceUp.uploadId)).toBeNull();
    expect(fs.existsSync(expTmpPath)).toBe(false);
    expect(fs.existsSync(abandonedFinalPath)).toBe(false);
    expect(fs.existsSync(staleTmpFile)).toBe(false);
    // CRITICAL: Consumed committed attachment bytes MUST survive sweep!
    expect(fs.existsSync(preFinalPath)).toBe(true);
  });

  it("4. Search (caption-only & filename-only), rebuild(), syncEmbeddings() canonical text & metadata-only exportSlice()", async () => {
    const homeDir = makeTempDir("meru-v090-search-embed-slice-");
    const embeddedTexts: string[] = [];
    const recordingEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      async embed(text: string): Promise<Float32Array | null> {
        embeddedTexts.push(text);
        return new Float32Array([0.25, 0.25, 0.25, 0.25]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        embeddedTexts.push(...texts);
        return texts.map(() => new Float32Array([0.25, 0.25, 0.25, 0.25]));
      },
    };

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: recordingEmbedder,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "researcher",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const surf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
    });

    // Record attachment with unique caption token & unique filename token not present in title/body
    const recUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: tok.token,
      filename: "quasar_telemetry_diagram.png",
      mime: "image/png",
      content: Buffer.from("fake-png-payload-1234"),
    });
    const recRes = await surf.write({
      in: "/",
      kind: "decision",
      title: "Routine system review",
      body: "General summary without special keywords.",
      attachments: [
        {
          uploadId: recUp.uploadId,
          caption: "Shows zephyr_latency_spike anomaly across shard seven.",
        },
      ],
    });

    // Seabed attachment with unique caption token & unique filename token
    const seaUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: tok.token,
      filename: "solstice_trace_capture.log",
      mime: "text/plain",
      content: Buffer.from("trace-log-payload"),
    });
    const seaRes = await surf.rawAdd({
      in: "/",
      kind: "artifact",
      text: "Raw capture entry.",
      attachments: [
        {
          uploadId: seaUp.uploadId,
          caption: "Contains nebula_handshake_retry diagnostic frames.",
        },
      ],
    });

    // Confidential record with attachment (must be excluded from exportSlice)
    const confUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: tok.token,
      filename: "confidential_board_deck.pdf",
      mime: "application/pdf",
      content: Buffer.from("%PDF-1.4 confidential"),
    });
    const confRes = await surf.write({
      in: "/",
      kind: "decision",
      title: "Confidential financial memo",
      body: "Internal eyes only.",
      sensitivity: "confidential",
      attachments: [
        {
          uploadId: confUp.uploadId,
          caption: "Confidential quarterly breakdown.",
        },
      ],
    });

    // 4a. Caption-only & filename-only search hits for BOTH record and seabed
    const hitRecCaption = await surf.search({ query: "zephyr_latency_spike" });
    expect(hitRecCaption.items.some((i) => i.id === recRes.record.id)).toBe(true);
    const hitRecFile = await surf.search({ query: "quasar_telemetry_diagram" });
    expect(hitRecFile.items.some((i) => i.id === recRes.record.id)).toBe(true);

    const hitSeaCaption = await surf.search({
      query: "nebula_handshake_retry",
      includeDescendantSeabed: true,
    });
    expect(hitSeaCaption.items.some((i) => i.id === seaRes.id)).toBe(true);
    const hitSeaFile = await surf.search({
      query: "solstice_trace_capture",
      includeDescendantSeabed: true,
    });
    expect(hitSeaFile.items.some((i) => i.id === seaRes.id)).toBe(true);

    // 4b. syncEmbeddings() hydrates identical entryAttachmentText() for both record and seabed
    embeddedTexts.length = 0;
    const recBlobs = srv.engine.db.listEntryBlobsByEntryId(recRes.record.id);
    const seaBlobs = srv.engine.db.listEntryBlobsByEntryId(seaRes.id);
    const expectedRecAttText = entryAttachmentText(recBlobs);
    const expectedSeaAttText = entryAttachmentText(seaBlobs);
    expect(expectedRecAttText).toContain("[attachment:quasar_telemetry_diagram.png]");
    expect(expectedRecAttText).toContain("zephyr_latency_spike");
    expect(expectedSeaAttText).toContain("[attachment:solstice_trace_capture.log]");
    expect(expectedSeaAttText).toContain("nebula_handshake_retry");

    await srv.engine.sea.syncEmbeddings();
    expect(embeddedTexts.some((t) => t.includes(expectedRecAttText))).toBe(true);
    expect(embeddedTexts.some((t) => t.includes(expectedSeaAttText))).toBe(true);

    // 4c. rebuild() preserves FTS5 hits for caption & filename on both record & seabed
    embeddedTexts.length = 0;
    await srv.engine.sea.rebuild();
    expect(embeddedTexts.some((t) => t.includes(expectedRecAttText))).toBe(true);
    expect(embeddedTexts.some((t) => t.includes(expectedSeaAttText))).toBe(true);

    const afterRebuildRecCap = await surf.search({
      query: "zephyr_latency_spike",
    });
    expect(afterRebuildRecCap.items.some((i) => i.id === recRes.record.id)).toBe(
      true,
    );
    const afterRebuildRecFile = await surf.search({
      query: "quasar_telemetry_diagram",
    });
    expect(afterRebuildRecFile.items.some((i) => i.id === recRes.record.id)).toBe(
      true,
    );
    const afterRebuildSeaCap = await surf.search({
      query: "nebula_handshake_retry",
      includeDescendantSeabed: true,
    });
    expect(afterRebuildSeaCap.items.some((i) => i.id === seaRes.id)).toBe(true);
    const afterRebuildSeaFile = await surf.search({
      query: "solstice_trace_capture",
      includeDescendantSeabed: true,
    });
    expect(afterRebuildSeaFile.items.some((i) => i.id === seaRes.id)).toBe(true);

    // 4d. exportSlice() exports metadata-only AttachmentCard[] (no bytes, no signed URLs) and excludes confidential
    const sliceDir = makeTempDir("meru-v090-slice-");
    await srv.engine.slice.exportSlice({
      actor: { id: "human-admin", kind: "human" },
      viewerRealmId: rootRealm.id,
      outDir: sliceDir,
    });

    const walkFiles = (dir: string, out: string[] = []): string[] => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkFiles(full, out);
        else out.push(full);
      }
      return out;
    };
    const sliceFiles = walkFiles(sliceDir);
    const allSliceText = sliceFiles
      .map((f) => fs.readFileSync(f, "utf8"))
      .join("\n");

    expect(allSliceText).toContain(recBlobs[0]!.id);
    expect(allSliceText).toContain("quasar_telemetry_diagram.png");
    expect(allSliceText).toContain("zephyr_latency_spike");
    // Must NEVER contain raw bytes, storage_key, signed URLs, or confidential entries/attachments
    expect(allSliceText).not.toContain("fake-png-payload-1234");
    expect(allSliceText).not.toContain(recBlobs[0]!.storageKey);
    expect(allSliceText).not.toContain("/_meru/content/");
    expect(allSliceText).not.toContain("?t=");
    expect(allSliceText).not.toContain(confRes.record.id);
    expect(allSliceText).not.toContain("confidential_board_deck.pdf");

    // Verify exact AttachmentCard metadata-only shape in self/decisions.json
    const decisionsJson = JSON.parse(
      fs.readFileSync(path.join(sliceDir, "self", "decisions.json"), "utf8"),
    ) as Array<{
      id: string;
      attachments?: Array<Record<string, unknown>>;
    }>;
    const exportedDecision = decisionsJson.find((d) => d.id === recRes.record.id);
    expect(exportedDecision).toBeDefined();
    expect(exportedDecision!.attachments).toHaveLength(1);
    const exportedCard = exportedDecision!.attachments![0]!;
    expect(Object.keys(exportedCard).sort()).toEqual([
      "bytes",
      "caption",
      "filename",
      "id",
      "mime",
      "previewMode",
    ]);
    expect(exportedCard.id).toBe(recBlobs[0]!.id);
    expect(exportedCard.filename).toBe("quasar_telemetry_diagram.png");
    expect(decisionsJson.some((d) => d.id === confRes.record.id)).toBe(false);
  });

  it("5. Visibility inheritance, entry move zero-copy, redact purge + retryable failure, countBlobReferences cross-realm fix & FrozenDriveAdapter", async () => {
    // 5a. Visibility inheritance (sibling realm, descendant seabed dive, confidential, post-redact) + zero-copy move + redact purge
    const homeDir = makeTempDir("meru-v090-vis-move-redact-");
    let failNextDelete = false;
    const spyStorage = new LocalSignedAttachmentAdapter({
      rootDir: path.join(homeDir, "attachments"),
    });
    const origDelete = spyStorage.delete.bind(spyStorage);
    spyStorage.delete = async (key: string): Promise<boolean> => {
      if (failNextDelete) return false;
      return origDelete(key);
    };

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
      attachmentStorage: spyStorage,
    });
    openServers.push(srv);
    spyStorage.setBaseUrl(srv.url);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const adminTok = srv.createToken({
      actorId: "org-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const adminSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await adminSurf.setOrgPolicy({ policy: "tree" });

    const branchA = await adminSurf.createRealm({
      parentRef: "/",
      slug: "branch-a",
      name: "Branch A",
      scope: "Team A",
    });
    const branchAChild = await adminSurf.createRealm({
      parentRef: "/branch-a",
      slug: "sub",
      name: "Branch A Sub",
      scope: "Sub team A",
    });
    const branchB = await adminSurf.createRealm({
      parentRef: "/",
      slug: "branch-b",
      name: "Branch B",
      scope: "Team B",
    });

    const tokA = srv.createToken({
      actorId: "human-a",
      actorKind: "human",
      boundRealmId: branchA.id,
    });
    const tokAChild = srv.createToken({
      actorId: "agent-a-child",
      actorKind: "agent",
      boundRealmId: branchAChild.id,
    });
    const tokB = srv.createToken({
      actorId: "human-b",
      actorKind: "human",
      boundRealmId: branchB.id,
    });
    const surfA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokA.token,
    });
    const surfAChild = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokAChild.token,
    });
    const surfB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokB.token,
    });
    const cookieA = await loginCookie(srv, branchA.id, "human-a");
    const cookieB = await loginCookie(srv, branchB.id, "human-b");

    // Upload & attach internal record in /branch-a
    const bytesA = Buffer.from("branch-a-internal-secret-bytes");
    const upA = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokA.token,
      filename: "branch-a-doc.txt",
      mime: "text/plain",
      content: bytesA,
    });
    const recA = await surfA.write({
      in: "/branch-a",
      kind: "finding",
      title: "Branch A finding",
      body: "Scoped to branch A.",
      attachments: [{ uploadId: upA.uploadId, caption: "Branch A attachment" }],
    });
    const attA = srv.engine.db.listEntryBlobsByEntryId(recA.record.id)[0]!;

    // Upload & attach confidential record in /branch-a
    const upConf = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokA.token,
      filename: "branch-a-conf.txt",
      mime: "text/plain",
      content: Buffer.from("confidential-branch-a-bytes"),
    });
    const recConf = await surfA.write({
      in: "/branch-a",
      kind: "finding",
      title: "Branch A confidential",
      body: "Confidential content.",
      sensitivity: "confidential",
      attachments: [
        { uploadId: upConf.uploadId, caption: "Confidential attachment" },
      ],
    });
    const attConf = srv.engine.db.listEntryBlobsByEntryId(recConf.record.id)[0]!;

    // Upload & attach seabed in /branch-a/sub (requires includeDescendantSeabed for parent /branch-a)
    const upSubSea = await uploadViaHttp({
      srvUrl: srv.url,
      token: tokAChild.token,
      filename: "sub-seabed.log",
      mime: "text/plain",
      content: Buffer.from("sub-seabed-bytes"),
    });
    const seaSub = await surfAChild.rawAdd({
      in: "/branch-a/sub",
      kind: "artifact",
      text: "Child seabed raw evidence",
      attachments: [{ uploadId: upSubSea.uploadId, caption: "Child seabed log" }],
    });
    const attSubSea = srv.engine.db.listEntryBlobsByEntryId(seaSub.id)[0]!;

    // Defense-in-depth: even if a blob row existed on a secret record, the owning actor gets uniform 404 across all 3 read surfaces
    const secretRec = await surfA.write({
      in: "/branch-a",
      kind: "finding",
      title: "Secret parent defense-in-depth",
      body: "Secret body",
      sensitivity: "secret",
    });
    const syntheticSecretAttId = "att_secret_defense_test";
    const visRawDb = (srv.engine.db as unknown as { rawDb: DatabaseSync }).rawDb;
    visRawDb
      .prepare(
        `INSERT INTO entry_blobs
         (id, org_id, entry_id, ordinal, storage_key, filename, mime, channel, bytes, sha256, companion_text, created_by, created_at)
         VALUES (?, ?, ?, 0, ?, 'secret.txt', 'text/plain', 'file', 4, ?, 'secret caption', 'human-a', ?)`,
      )
      .run(
        syntheticSecretAttId,
        srv.orgId,
        secretRec.record.id,
        "blob_secret_defense_key",
        sha256Buf("1234"),
        new Date().toISOString(),
      );
    await expect(surfA.show({ ref: syntheticSecretAttId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const secretAttTicket = await fetch(
      `${srv.url}/v1/attachments/${encodeURIComponent(syntheticSecretAttId)}/ticket`,
      { headers: { Authorization: `Bearer ${tokA.token}` } },
    );
    expect(secretAttTicket.status).toBe(404);
    const secretAttFile = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(syntheticSecretAttId)}`,
      headers: { Cookie: cookieA },
    });
    expect(secretAttFile.status).toBe(404);

    // Sibling /branch-b viewer gets uniform 404 across show att_..., /v1/attachments/:id/ticket, and /_meru/file/:id
    for (const targetAttId of [attA.id, attConf.id, attSubSea.id, "att_nonexistent_xyz"]) {
      await expect(surfB.show({ ref: targetAttId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const ticketRes = await fetch(
        `${srv.url}/v1/attachments/${encodeURIComponent(targetAttId)}/ticket`,
        { headers: { Authorization: `Bearer ${tokB.token}` } },
      );
      expect(ticketRes.status).toBe(404);
      const fileRes = await rawHttpRequest({
        url: `${srv.url}/_meru/file/${encodeURIComponent(targetAttId)}`,
        headers: { Cookie: cookieB },
      });
      expect(fileRes.status).toBe(404);
    }

    // Descendant seabed attachment requires include_descendant_seabed=true from parent /branch-a
    const noDiveTicket = await fetch(
      `${srv.url}/v1/attachments/${encodeURIComponent(attSubSea.id)}/ticket`,
      { headers: { Authorization: `Bearer ${tokA.token}` } },
    );
    expect(noDiveTicket.status).toBe(404);
    const withDiveTicket = await fetch(
      `${srv.url}/v1/attachments/${encodeURIComponent(attSubSea.id)}/ticket?include_descendant_seabed=1`,
      { headers: { Authorization: `Bearer ${tokA.token}` } },
    );
    expect(withDiveTicket.status).toBe(200);

    // 5b. entry move: move recA from /branch-a -> /branch-b -> zero storage_key change, immediate visibility transfer!
    const storageKeyBeforeMove = attA.storageKey;
    const blobDiskPathA = path.join(
      homeDir,
      "attachments",
      "blobs",
      storageKeyBeforeMove,
    );
    expect(fs.existsSync(blobDiskPathA)).toBe(true);

    await adminSurf.move({
      entryIds: [recA.record.id],
      targetRealmRef: "/branch-b",
    });

    const attAAfterMove = srv.engine.db.getEntryBlobById(attA.id)!;
    expect(attAAfterMove.storageKey).toBe(storageKeyBeforeMove);
    expect(fs.existsSync(blobDiskPathA)).toBe(true);

    // Now /branch-a sees 404, while /branch-b can show + ticket + /_meru/file/:id -> 302!
    await expect(surfA.show({ ref: attA.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const ticketFromA = await fetch(
      `${srv.url}/v1/attachments/${encodeURIComponent(attA.id)}/ticket`,
      { headers: { Authorization: `Bearer ${tokA.token}` } },
    );
    expect(ticketFromA.status).toBe(404);
    const fileFromA = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(attA.id)}`,
      headers: { Cookie: cookieA },
    });
    expect(fileFromA.status).toBe(404);

    const showFromB = await surfB.show({ ref: attA.id });
    expect(showFromB.refType).toBe("attachment");
    const ticketFromB = await surfB.getAttachmentDownloadTicket(attA.id);
    const dlFromB = await rawHttpRequest({ url: ticketFromB.url });
    expect(dlFromB.status).toBe(200);
    expect(dlFromB.body.equals(bytesA)).toBe(true);
    const fileFromB = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(attA.id)}`,
      headers: { Cookie: cookieB },
    });
    expect(fileFromB.status).toBe(302);

    // 5c. redact with failing storage.delete() -> wipes metadata, blacklists sha256, leaves purged_at=null, reports residual, then sweep retries!
    failNextDelete = true;
    const redactRes1 = await surfB.redact({
      entryId: recA.record.id,
      reason: "compliance withdrawal",
    });
    expect(redactRes1.residualLocations).toContain(`attachment:${attA.id}`);

    const blobRowAfterRedact = srv.engine.db.getEntryBlobById(attA.id)!;
    expect(blobRowAfterRedact.filename).toBe("[REDACTED]");
    expect(blobRowAfterRedact.companionText).toBe("[REDACTED]");
    expect(blobRowAfterRedact.redactedAt).not.toBeNull();
    expect(blobRowAfterRedact.purgedAt).toBeNull();
    expect(fs.existsSync(blobDiskPathA)).toBe(true);

    // Post-redact viewer gets uniform 404 on show, ticket, and /_meru/file/:id
    await expect(surfB.show({ ref: attA.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const postRedactTicket = await fetch(
      `${srv.url}/v1/attachments/${encodeURIComponent(attA.id)}/ticket`,
      { headers: { Authorization: `Bearer ${tokB.token}` } },
    );
    expect(postRedactTicket.status).toBe(404);
    const postRedactFile = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(attA.id)}`,
      headers: { Cookie: cookieB },
    });
    expect(postRedactFile.status).toBe(404);

    // Re-uploading the exact redacted bytes is blocked by redacted_blocklist
    const agentB = srv.createToken({
      actorId: "agent-b",
      actorKind: "agent",
      boundRealmId: branchB.id,
    });
    const surfAgentB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: agentB.token,
    });
    const reUp = await uploadViaHttp({
      srvUrl: srv.url,
      token: agentB.token,
      filename: "reupload.txt",
      mime: "text/plain",
      content: bytesA,
    });
    await expect(
      surfAgentB.write({
        in: "/branch-b",
        kind: "finding",
        title: "Attempt to re-ingest redacted bytes",
        body: "Must be blocked",
        attachments: [{ uploadId: reUp.uploadId, caption: "re-ingest blocked" }],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // Storage recovers -> sweepAttachments() retries deletion and sets purged_at!
    failNextDelete = false;
    const sweepRetry = await sweepAttachments(
      srv.engine.db,
      srv.engine.attachmentStorage,
    );
    expect(sweepRetry.redactedPurged).toBe(1);
    expect(sweepRetry.redactedFailed).toBe(0);
    expect(srv.engine.db.getEntryBlobById(attA.id)?.purgedAt).not.toBeNull();
    expect(fs.existsSync(blobDiskPathA)).toBe(false);

    // Successful immediate redact purge on recConf
    const confBlobPath = path.join(
      homeDir,
      "attachments",
      "blobs",
      attConf.storageKey,
    );
    expect(fs.existsSync(confBlobPath)).toBe(true);
    const redactConfRes = await surfA.redact({
      entryId: recConf.record.id,
      reason: "immediate purge test",
    });
    expect(redactConfRes.residualLocations).not.toContain(
      `attachment:${attConf.id}`,
    );
    expect(srv.engine.db.getEntryBlobById(attConf.id)?.purgedAt).not.toBeNull();
    expect(fs.existsSync(confBlobPath)).toBe(false);

    // 5d. Pre-existing countBlobReferences cross-realm leak fix (global refcount preserved, invisible drive path masked!)
    const driveLeakHome = makeTempDir("meru-v090-drive-leak-fix-");
    const localEng = await createMindEngine({
      homeDir: driveLeakHome,
      enableVector: false,
      drive: new LocalFsDriveAdapter(path.join(driveLeakHome, "drive")),
    });
    openEngines.push(localEng);
    const { org: leakOrg, rootRealm: leakRoot } = localEng.ledger.createOrg({
      name: "LeakFixOrg",
      policy: "tree",
      actor: { id: "root-admin", kind: "human" },
    });
    const dA = localEng.ledger.createRealm({
      orgId: leakOrg.id,
      parentId: leakRoot.id,
      slug: "team-a",
      name: "Team A",
      actor: { id: "root-admin", kind: "human" },
    });
    const dB = localEng.ledger.createRealm({
      orgId: leakOrg.id,
      parentId: leakRoot.id,
      slug: "team-b",
      name: "Team B",
      actor: { id: "root-admin", kind: "human" },
    });
    const sharedDriveBody = "# Shared identical content across two realms\n";
    const writeA = await localEng.ledger.writeDriveFile({
      actor: { id: "human-a", kind: "human" },
      viewerRealmId: dA.id,
      relPath: "visible-a.md",
      content: sharedDriveBody,
    });
    await localEng.ledger.writeDriveFile({
      actor: { id: "human-b", kind: "human" },
      viewerRealmId: dB.id,
      relPath: "secret-sibling-b.md",
      content: sharedDriveBody,
    });
    const sharedBlobSha = writeA.meta.sha256;
    expect(localEng.blobs.has(sharedBlobSha)).toBe(true);

    // Human bound to /team-a redacts team-a's seabed artifact via LocalMindSurface (passes readableDriveIds)
    const surfLeakA = new LocalMindSurface({
      engine: localEng,
      principal: {
        tokenId: null,
        orgId: leakOrg.id,
        actor: { id: "human-a", kind: "human" },
        boundRealmId: dA.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const leakRedact = await surfLeakA.redact({
      entryId: writeA.artifactId,
      reason: "test cross-realm residual masking",
    });
    await surfLeakA.close();
    expect(leakRedact.residualLocations).toContain(
      `drive://${dA.id}/visible-a.md@v1`,
    );
    expect(leakRedact.residualLocations).toContain(
      "drive://(+1 outside visible scope)",
    );
    expect(JSON.stringify(leakRedact.residualLocations)).not.toContain(
      "secret-sibling-b.md",
    );
    expect(JSON.stringify(leakRedact.residualLocations)).not.toContain(dB.id);
    // Global refcount preserved -> shared blob file MUST NOT be deleted!
    expect(localEng.blobs.has(sharedBlobSha)).toBe(true);
    expect(leakRedact.deletedBlobSha256).toBeNull();

    // 5e. FrozenDriveAdapter default in startMindServer: hides legacy drive files & blocks writes without touching disk/DB
    await localEng.close();
    openEngines.pop();

    const frozenSrv = await startMindServer({
      homeDir: driveLeakHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(frozenSrv);
    expect(frozenSrv.engine.drive).toBeInstanceOf(FrozenDriveAdapter);

    const frozenTok = frozenSrv.createToken({
      actorId: "human-a",
      actorKind: "human",
      boundRealmId: dA.id,
    });
    const frozenShowRes = await fetch(
      `${frozenSrv.url}/v1/show?ref=${encodeURIComponent("file:/team-a/visible-a.md")}`,
      { headers: { Authorization: `Bearer ${frozenTok.token}` } },
    );
    expect(frozenShowRes.status).toBe(404);
    const frozenLsRes = await fetch(
      `${frozenSrv.url}/v1/ls?target=${encodeURIComponent("/team-a")}`,
      { headers: { Authorization: `Bearer ${frozenTok.token}` } },
    );
    expect(frozenLsRes.status).toBe(200);
    const frozenLsJson = (await frozenLsRes.json()) as { driveFiles?: unknown[] };
    expect(frozenLsJson.driveFiles ?? []).toHaveLength(0);

    await expect(
      frozenSrv.engine.drive.writeFile({
        realmId: dA.id,
        relPath: "blocked.md",
        content: "nope",
        authorId: "human-a",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // On-disk drive file and SQLite drive_files row untouched
    expect(
      fs.existsSync(
        path.join(driveLeakHome, "drive", "realms", dA.id, "visible-a.md"),
      ),
    ).toBe(true);
    expect(frozenSrv.engine.db.getDriveFileMeta(dA.id, "visible-a.md")).not.toBeNull();
  });

  it("6. Download, Range 206/416, 0-byte file, channel TTLs, fail-closed sandboxAllowed, /_meru/file/:id bounce & access log hygiene", async () => {
    const accessLogs: AccessLogEntry[] = [];
    const homeLoopback = makeTempDir("meru-v090-dl-loopback-");
    const srv = await startMindServer({
      homeDir: homeLoopback,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      publicBaseUrl: null,
      accessLog: (entry) => accessLogs.push(entry),
    });
    openServers.push(srv);
    expect(srv.sandboxAllowed).toBe(true);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "dl-human",
      actorKind: "human",
      boundRealmId: rootRealm.id,
    });
    const surf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
    });
    const cookie = await loginCookie(srv, rootRealm.id, "dl-human");

    const uploadAndAttach = async (
      filename: string,
      mime: string,
      content: Buffer,
    ) => {
      const u = await uploadViaHttp({
        srvUrl: srv.url,
        token: tok.token,
        filename,
        mime,
        content,
      });
      const w = await surf.write({
        in: "/",
        kind: "finding",
        title: `Entry for ${filename}`,
        body: "Attachment download test",
        attachments: [{ uploadId: u.uploadId, caption: `Caption for ${filename}` }],
      });
      return srv.engine.db.listEntryBlobsByEntryId(w.record.id)[0]!;
    };

    const binData = Buffer.from("0123456789ABCDEF"); // 16 bytes
    const attPdf = await uploadAndAttach("spec.pdf", "application/pdf", binData);
    const attHtml = await uploadAndAttach(
      "report.html",
      "text/html",
      Buffer.from("<!doctype html><html><body><h1>Self-contained</h1></body></html>"),
    );
    const attSvg = await uploadAndAttach(
      "diagram.svg",
      "image/svg+xml",
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    );
    const attPng = await uploadAndAttach("pic.png", "image/png", binData);
    const attVid = await uploadAndAttach("clip.mp4", "video/mp4", binData);
    const attAud = await uploadAndAttach("note.mp3", "audio/mpeg", binData);
    const attEmpty = await uploadAndAttach("empty.bin", "application/octet-stream", Buffer.alloc(0));

    // 6a. Channel TTLs & previewMode on loopback (sandboxAllowed === true)
    const checkTicketTtl = async (
      attId: string,
      expectedMode: string,
      expectedTtlSec: number,
    ) => {
      const before = Date.now();
      const t = await surf.getAttachmentDownloadTicket(attId);
      const after = Date.now();
      expect(t.previewMode).toBe(expectedMode);
      const deltaSec = (Date.parse(t.expiresAt) - before) / 1000;
      const minDeltaSec = (Date.parse(t.expiresAt) - after) / 1000;
      expect(deltaSec).toBeLessThanOrEqual(expectedTtlSec + 5);
      expect(minDeltaSec).toBeGreaterThanOrEqual(expectedTtlSec - 5);
      return t;
    };

    const tPdf = await checkTicketTtl(attPdf.id, "download", 60);
    const tHtml = await checkTicketTtl(attHtml.id, "html-sandbox", 60);
    const tSvg = await checkTicketTtl(attSvg.id, "image", 300);
    const tPng = await checkTicketTtl(attPng.id, "image", 300);
    const tVid = await checkTicketTtl(attVid.id, "video", 3600);
    const tAud = await checkTicketTtl(attAud.id, "audio", 3600);
    const tEmpty = await checkTicketTtl(attEmpty.id, "download", 60);
    void tPng;
    void tAud;

    // 6b. GET / HEAD / Range 206 / multi-range 416 / OOB 416 / 0-byte 200 & 416
    const fullGet = await rawHttpRequest({ url: tVid.url, method: "GET" });
    expect(fullGet.status).toBe(200);
    expect(fullGet.body.equals(binData)).toBe(true);
    expect(fullGet.headers["accept-ranges"]).toBe("bytes");
    expect(fullGet.headers["content-length"]).toBe("16");
    assertMandatoryContentSecurityHeaders(fullGet.headers, {
      expectAllowScripts: false,
    });

    const fullHead = await rawHttpRequest({ url: tVid.url, method: "HEAD" });
    expect(fullHead.status).toBe(200);
    expect(fullHead.body.byteLength).toBe(0);
    expect(fullHead.headers["content-length"]).toBe("16");
    assertMandatoryContentSecurityHeaders(fullHead.headers, {
      expectAllowScripts: false,
    });

    // Valid single range
    const range206 = await rawHttpRequest({
      url: tVid.url,
      method: "GET",
      headers: { Range: "bytes=2-5" },
    });
    expect(range206.status).toBe(206);
    expect(range206.headers["content-range"]).toBe("bytes 2-5/16");
    expect(range206.headers["content-length"]).toBe("4");
    expect(range206.body.toString("utf8")).toBe("2345");
    assertMandatoryContentSecurityHeaders(range206.headers, {
      expectAllowScripts: false,
    });

    // HEAD ignores Range per RFC 9110 §14.2 and returns 200 OK full representation metadata
    const headRange200 = await rawHttpRequest({
      url: tVid.url,
      method: "HEAD",
      headers: { Range: "bytes=10-" },
    });
    expect(headRange200.status).toBe(200);
    expect(headRange200.headers["content-range"]).toBeUndefined();
    expect(headRange200.headers["accept-ranges"]).toBe("bytes");
    expect(headRange200.headers["content-length"]).toBe("16");
    expect(headRange200.body.byteLength).toBe(0);
    assertMandatoryContentSecurityHeaders(headRange200.headers, {
      expectAllowScripts: false,
    });

    // Multi-range -> 416
    const multiRange416 = await rawHttpRequest({
      url: tVid.url,
      method: "GET",
      headers: { Range: "bytes=0-1, 3-4" },
    });
    expect(multiRange416.status).toBe(416);
    expect(multiRange416.headers["content-range"]).toBe("bytes */16");
    assertMandatoryContentSecurityHeaders(multiRange416.headers, {
      expectAllowScripts: false,
    });

    // Out-of-bounds range -> 416
    const oobRange416 = await rawHttpRequest({
      url: tVid.url,
      method: "GET",
      headers: { Range: "bytes=100-200" },
    });
    expect(oobRange416.status).toBe(416);
    expect(oobRange416.headers["content-range"]).toBe("bytes */16");
    assertMandatoryContentSecurityHeaders(oobRange416.headers, {
      expectAllowScripts: false,
    });

    // 0-byte file: 200 on normal GET, 416 on Range
    const empty200 = await rawHttpRequest({ url: tEmpty.url, method: "GET" });
    expect(empty200.status).toBe(200);
    expect(empty200.headers["content-length"]).toBe("0");
    expect(empty200.body.byteLength).toBe(0);
    const empty416 = await rawHttpRequest({
      url: tEmpty.url,
      method: "GET",
      headers: { Range: "bytes=0-0" },
    });
    expect(empty416.status).toBe(416);
    expect(empty416.headers["content-range"]).toBe("bytes */0");

    // 6c. Loopback HTML vs SVG CSP headers
    const htmlGet = await rawHttpRequest({ url: tHtml.url, method: "GET" });
    expect(htmlGet.status).toBe(200);
    expect(String(htmlGet.headers["content-disposition"])).toContain("inline;");
    assertMandatoryContentSecurityHeaders(htmlGet.headers, {
      expectAllowScripts: true,
    });

    const svgGet = await rawHttpRequest({ url: tSvg.url, method: "GET" });
    expect(svgGet.status).toBe(200);
    expect(String(svgGet.headers["content-disposition"])).toContain("inline;");
    assertMandatoryContentSecurityHeaders(svgGet.headers, {
      expectAllowScripts: false,
    });

    const pdfGet = await rawHttpRequest({ url: tPdf.url, method: "GET" });
    expect(pdfGet.status).toBe(200);
    expect(String(pdfGet.headers["content-disposition"])).toContain(
      "attachment;",
    );
    assertMandatoryContentSecurityHeaders(pdfGet.headers, {
      expectAllowScripts: false,
    });

    // 6d. /_meru/file/:id bounce & Cookie auth
    // Authorized Cookie -> 302 to signed URL
    const fileAuth = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(attPdf.id)}`,
      headers: { Cookie: cookie },
    });
    expect(fileAuth.status).toBe(302);
    expect(String(fileAuth.headers.location)).toContain(
      `/_meru/content/${attPdf.id}?t=`,
    );

    // Unauthenticated without ?b=1 -> identical 200 bounce HTML for existing vs nonexistent ID (zero existence oracle!)
    const bounceReal = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(attPdf.id)}`,
    });
    const bounceFake = await rawHttpRequest({
      url: `${srv.url}/_meru/file/att_does_not_exist_999`,
    });
    expect(bounceReal.status).toBe(200);
    expect(bounceFake.status).toBe(200);
    const normReal = bounceReal.body
      .toString("utf8")
      .replaceAll(attPdf.id, "<ATT_ID>");
    const normFake = bounceFake.body
      .toString("utf8")
      .replaceAll("att_does_not_exist_999", "<ATT_ID>");
    expect(normReal).toBe(normFake);
    expect(normReal).toContain('http-equiv="refresh"');
    expect(normReal).toContain("/_meru/file/<ATT_ID>?b=1");

    // Unauthenticated with ?b=1 (no OIDC) -> 404
    const bounceAfterReal = await rawHttpRequest({
      url: `${srv.url}/_meru/file/${encodeURIComponent(attPdf.id)}?b=1`,
    });
    const bounceAfterFake = await rawHttpRequest({
      url: `${srv.url}/_meru/file/att_does_not_exist_999?b=1`,
    });
    expect(bounceAfterReal.status).toBe(404);
    expect(bounceAfterFake.status).toBe(404);
    expect(bounceAfterReal.body.toString("utf8")).toBe(
      bounceAfterFake.body.toString("utf8"),
    );

    // 6e. Access log hygiene: pathname logged, ?t= signed tickets NEVER appear in access logs!
    expect(
      accessLogs.some(
        (l) => l.pathname === `/v1/attachments/${attPdf.id}/ticket`,
      ),
    ).toBe(true);
    expect(
      accessLogs.some((l) => l.pathname === `/_meru/file/${attPdf.id}`),
    ).toBe(true);
    const serializedLogs = JSON.stringify(accessLogs);
    expect(serializedLogs).not.toContain("?t=");
    const rawHtmlTicket = new URL(tHtml.url).searchParams.get("t")!;
    const rawVidTicket = new URL(tVid.url).searchParams.get("t")!;
    expect(rawHtmlTicket.length).toBeGreaterThan(20);
    expect(serializedLogs).not.toContain(rawHtmlTicket);
    expect(serializedLogs).not.toContain(rawVidTicket);

    // 6f. Fail-closed sandboxAllowed: loopback WITH publicBaseUrl -> HTML & SVG downgrade to download + Content-Disposition: attachment!
    const homeProxied = makeTempDir("meru-v090-dl-proxied-");
    const srvProxied = await startMindServer({
      homeDir: homeProxied,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: "https://mind.example.com",
    });
    openServers.push(srvProxied);
    expect(srvProxied.sandboxAllowed).toBe(false);

    const proxRoot = srvProxied.engine.db.getRealmByPath(srvProxied.orgId, "/")!;
    const proxTok = srvProxied.createToken({
      actorId: "prox-user",
      actorKind: "human",
      boundRealmId: proxRoot.id,
    });
    const proxSurf = await RemoteMindSurface.connect({
      baseUrl: srvProxied.url,
      token: proxTok.token,
    });
    const pHtmlUp = await uploadViaHttp({
      srvUrl: srvProxied.url,
      token: proxTok.token,
      filename: "prox.html",
      mime: "text/html",
      content: Buffer.from("<html><body>proxied</body></html>"),
      putUrlRewrite: (u) => u.replace("https://mind.example.com", srvProxied.url),
    });
    expect(pHtmlUp.uploadUrl.startsWith("https://mind.example.com/_meru/content/")).toBe(true);
    const pSvgUp = await uploadViaHttp({
      srvUrl: srvProxied.url,
      token: proxTok.token,
      filename: "prox.svg",
      mime: "image/svg+xml",
      content: Buffer.from("<svg></svg>"),
      putUrlRewrite: (u) => u.replace("https://mind.example.com", srvProxied.url),
    });
    expect(pSvgUp.uploadUrl.startsWith("https://mind.example.com/_meru/content/")).toBe(true);
    const pRec = await proxSurf.write({
      in: "/",
      kind: "finding",
      title: "Proxied HTML and SVG",
      body: "Must downgrade to download",
      attachments: [
        { uploadId: pHtmlUp.uploadId, caption: "HTML artifact" },
        { uploadId: pSvgUp.uploadId, caption: "SVG diagram" },
      ],
    });
    const pBlobs = srvProxied.engine.db.listEntryBlobsByEntryId(pRec.record.id);
    const pHtmlBlob = pBlobs.find((b) => b.mime === "text/html")!;
    const pSvgBlob = pBlobs.find((b) => b.mime === "image/svg+xml")!;

    const pHtmlTicket = await proxSurf.getAttachmentDownloadTicket(pHtmlBlob.id);
    const pSvgTicket = await proxSurf.getAttachmentDownloadTicket(pSvgBlob.id);
    expect(pHtmlTicket.previewMode).toBe("download");
    expect(pSvgTicket.previewMode).toBe("download");

    const pHtmlLocalUrl = pHtmlTicket.url.replace(
      "https://mind.example.com",
      srvProxied.url,
    );
    const pSvgLocalUrl = pSvgTicket.url.replace(
      "https://mind.example.com",
      srvProxied.url,
    );
    const pHtmlResp = await rawHttpRequest({ url: pHtmlLocalUrl });
    expect(pHtmlResp.status).toBe(200);
    expect(String(pHtmlResp.headers["content-disposition"])).toContain(
      "attachment;",
    );
    assertMandatoryContentSecurityHeaders(pHtmlResp.headers, {
      expectAllowScripts: false,
    });

    const pSvgResp = await rawHttpRequest({ url: pSvgLocalUrl });
    expect(pSvgResp.status).toBe(200);
    expect(String(pSvgResp.headers["content-disposition"])).toContain(
      "attachment;",
    );
    assertMandatoryContentSecurityHeaders(pSvgResp.headers, {
      expectAllowScripts: false,
    });

    // Distinct contentBaseUrl unlocks sandboxAllowed & extends UI CSP cleanly
    const homeSplit = makeTempDir("meru-v090-dl-split-");
    const srvSplit = await startMindServer({
      homeDir: homeSplit,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: "https://mind.example.com",
      contentBaseUrl: "https://content.example.com",
    });
    openServers.push(srvSplit);
    expect(srvSplit.sandboxAllowed).toBe(true);
    expect(buildUiCsp([])).toBe(STRICT_UI_CSP);
    const cloudCsp = buildUiCsp(["https://content.example.com"]);
    expect(cloudCsp).toContain("img-src 'self' data: blob: https://content.example.com");
    expect(cloudCsp).toContain("media-src 'self' https://content.example.com");
    expect(cloudCsp).toContain("frame-src 'self' https://content.example.com");
  });

  it("7. CLI (local direct-engine & remote HTTP) and MCP (stdio & Streamable HTTP) end-to-end attachment workflow", async () => {
    const scratchDir = makeTempDir("meru-v090-cli-files-");
    const file1Path = path.join(scratchDir, "chart.png");
    const file2Path = path.join(scratchDir, "notes.html");
    const file1Bytes = Buffer.from(
      "PNG-BINARY-\x00\x01\x02\x03-END-OF-CHART-DATA",
      "binary",
    );
    const file2Bytes = Buffer.from(
      "<!doctype html><html><body>Self contained CLI artifact</body></html>",
      "utf8",
    );
    fs.writeFileSync(file1Path, file1Bytes);
    fs.writeFileSync(file2Path, file2Bytes);
    const longCaption =
      "PREFIX_START " + "detail-segment ".repeat(40) + "MIDDLE_ANCHOR_XYZ " + "tail-segment ".repeat(30);

    // 7a. Local direct-engine CLI
    const localHome = makeTempDir("meru-v090-cli-local-");
    const initLocal = await runCli([
      "admin",
      "init",
      "--home",
      localHome,
      "--as-human",
    ]);
    expect(initLocal.exitCode).toBe(0);

    // Mismatched --attach / --attach-caption counts -> non-zero error
    const mismatchLocal = await runCli([
      "write",
      "--home",
      localHome,
      "--title",
      "Mismatch test",
      "--body",
      "Should fail",
      "--attach",
      file1Path,
      "--attach",
      file2Path,
      "--attach-caption",
      "Only one caption",
    ]);
    expect(mismatchLocal.exitCode).not.toBe(0);
    expect(mismatchLocal.stderr + mismatchLocal.stdout).toMatch(/mismatch/i);

    const localWrite = await runCli([
      "write",
      "--home",
      localHome,
      "--title",
      "Local CLI attached finding",
      "--body",
      "Two attached files via local direct engine.",
      "--attach",
      file1Path,
      "--attach-caption",
      longCaption,
      "--attach",
      file2Path,
      "--attach-caption",
      "Interactive HTML summary",
      "--json",
    ]);
    expect(localWrite.exitCode).toBe(0);
    const localWriteJson = JSON.parse(localWrite.stdout) as {
      record?: { id: string };
      id?: string;
    };
    const localRecId = localWriteJson.record?.id ?? localWriteJson.id!;
    expect(localRecId).toMatch(/^rec_/);

    const localShowRec = await runCli([
      "show",
      localRecId,
      "--home",
      localHome,
      "--json",
    ]);
    expect(localShowRec.exitCode).toBe(0);
    const localShowRecJson = JSON.parse(localShowRec.stdout) as {
      attachments?: Array<{ id: string; filename: string; bytes: number }>;
    };
    expect(localShowRecJson.attachments).toHaveLength(2);
    expect(localShowRec.stdout).not.toContain("/_meru/content/");
    expect(localShowRec.stdout).not.toContain("?t=");

    const localAttId = localShowRecJson.attachments![0]!.id;
    expect(localAttId).toMatch(/^att_/);

    // Local raw add with --attach
    const localRaw = await runCli([
      "raw",
      "add",
      "--home",
      localHome,
      "--kind",
      "artifact",
      "--text",
      "Local seabed entry with attachment",
      "--attach",
      file1Path,
      "--attach-caption",
      "Seabed binary capture",
      "--json",
    ]);
    expect(localRaw.exitCode).toBe(0);
    const localRawJson = JSON.parse(localRaw.stdout) as { id: string };
    expect(localRawJson.id).toMatch(/^sea_/);

    // Local show att_... with window params (around + chars) & zero signed URLs
    const localShowAtt = await runCli([
      "show",
      localAttId,
      "--home",
      localHome,
      "--around",
      "MIDDLE_ANCHOR_XYZ",
      "--chars",
      "120",
      "--json",
    ]);
    expect(localShowAtt.exitCode).toBe(0);
    const localShowAttJson = JSON.parse(localShowAtt.stdout) as {
      refType: string;
      content: string;
      downloadHint: string;
    };
    expect(localShowAttJson.refType).toBe("attachment");
    expect(localShowAttJson.content).toContain("MIDDLE_ANCHOR_XYZ");
    expect(localShowAttJson.downloadHint).toContain(
      `meru-mind show ${localAttId} --out`,
    );
    expect(localShowAtt.stdout).not.toContain("/_meru/content/");
    expect(localShowAtt.stdout).not.toContain("?t=");

    // Local show att_... --out <path> -> byte-identical SHA-256; refuses overwrite without --force; overwrites with --force
    const localOutFile = path.join(scratchDir, "local-dl-chart.png");
    const localDl1 = await runCli([
      "show",
      localAttId,
      "--home",
      localHome,
      "--out",
      localOutFile,
    ]);
    expect(localDl1.exitCode).toBe(0);
    expect(sha256Buf(fs.readFileSync(localOutFile))).toBe(sha256Buf(file1Bytes));

    const localDlConflict = await runCli([
      "show",
      localAttId,
      "--home",
      localHome,
      "--out",
      localOutFile,
    ]);
    expect(localDlConflict.exitCode).not.toBe(0);

    fs.writeFileSync(localOutFile, "stale-content");
    const localDlForce = await runCli([
      "show",
      localAttId,
      "--home",
      localHome,
      "--out",
      localOutFile,
      "--force",
    ]);
    expect(localDlForce.exitCode).toBe(0);
    expect(sha256Buf(fs.readFileSync(localOutFile))).toBe(sha256Buf(file1Bytes));

    // 7b. Stdio MCP on localHome: mind_show entry returns attachments cards, mind_show att_... supports chars/cursor/around, zero signed URLs
    const localMcp = await createMindMcpServer({
      homeDir: localHome,
      actorId: "stdio-mcp-agent",
    });
    const [st1, st2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(st1);
    const stdioClient = new Client({ name: "v090-stdio", version: "1.0.0" });
    await stdioClient.connect(st2);
    try {
      const mcpRecRes = await stdioClient.callTool({
        name: "mind_show",
        arguments: { ref: localRecId },
      });
      const mcpRecText = (
        mcpRecRes.content as Array<{ type: string; text?: string }>
      )[0]!.text!;
      const mcpRecJson = JSON.parse(mcpRecText) as {
        attachments?: Array<{ id: string; filename: string }>;
      };
      expect(mcpRecJson.attachments).toHaveLength(2);
      expect(mcpRecText).not.toContain("/_meru/content/");
      expect(mcpRecText).not.toContain("?t=");

      const mcpAttRes = await stdioClient.callTool({
        name: "mind_show",
        arguments: {
          ref: localAttId,
          around: "MIDDLE_ANCHOR_XYZ",
          chars: 120,
        },
      });
      const mcpAttText = (
        mcpAttRes.content as Array<{ type: string; text?: string }>
      )[0]!.text!;
      const mcpAttJson = JSON.parse(mcpAttText) as {
        refType: string;
        content: string;
        downloadHint: string;
      };
      expect(mcpAttJson.refType).toBe("attachment");
      expect(mcpAttJson.content).toContain("MIDDLE_ANCHOR_XYZ");
      expect(mcpAttJson.downloadHint).toContain(`meru-mind show ${localAttId} --out`);
      expect(mcpAttText).not.toContain("/_meru/content/");
      expect(mcpAttText).not.toContain("?t=");

      const mcpAttCursor = await stdioClient.callTool({
        name: "mind_show",
        arguments: {
          ref: localAttId,
          cursor: "0",
          chars: 60,
        },
      });
      const mcpAttCursorText = (
        mcpAttCursor.content as Array<{ type: string; text?: string }>
      )[0]!.text!;
      expect(mcpAttCursorText).toContain("PREFIX_START");
      expect(mcpAttCursorText).not.toContain("?t=");
    } finally {
      await stdioClient.close();
      await localMcp.server.close();
      await localMcp.engine.close();
    }

    // 7c. Remote HTTP CLI + Streamable HTTP MCP
    const remoteHome = makeTempDir("meru-v090-cli-remote-");
    const srv = await startMindServer({
      homeDir: remoteHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const remoteTok = srv.createToken({
      actorId: "remote-cli-bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const remoteEnv = {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: remoteTok.token,
    };

    const mismatchRemote = await runCli(
      [
        "write",
        "--title",
        "Remote mismatch",
        "--body",
        "Should fail",
        "--attach",
        file1Path,
      ],
      remoteEnv,
    );
    expect(mismatchRemote.exitCode).not.toBe(0);

    const remoteWrite = await runCli(
      [
        "write",
        "--title",
        "Remote CLI attached finding",
        "--body",
        "Uploaded through two-stage HTTP streaming.",
        "--attach",
        file1Path,
        "--attach-caption",
        longCaption,
        "--json",
      ],
      remoteEnv,
    );
    expect(remoteWrite.exitCode).toBe(0);
    const remoteWriteJson = JSON.parse(remoteWrite.stdout) as {
      record?: { id: string };
      id?: string;
    };
    const remoteRecId = remoteWriteJson.record?.id ?? remoteWriteJson.id!;

    const remoteRaw = await runCli(
      [
        "raw",
        "add",
        "--kind",
        "artifact",
        "--text",
        "Remote raw seabed with attachment",
        "--attach",
        file2Path,
        "--attach-caption",
        "Remote seabed HTML",
        "--json",
      ],
      remoteEnv,
    );
    expect(remoteRaw.exitCode).toBe(0);
    const remoteSeaId = (JSON.parse(remoteRaw.stdout) as { id: string }).id;
    expect(remoteSeaId).toMatch(/^sea_/);

    const remoteShowRec = await runCli(
      ["show", remoteRecId, "--json"],
      remoteEnv,
    );
    expect(remoteShowRec.exitCode).toBe(0);
    const remoteShowRecJson = JSON.parse(remoteShowRec.stdout) as {
      attachments?: Array<{ id: string }>;
    };
    expect(remoteShowRecJson.attachments).toHaveLength(1);
    const remoteAttId = remoteShowRecJson.attachments![0]!.id;

    const remoteShowAtt = await runCli(
      [
        "show",
        remoteAttId,
        "--around",
        "MIDDLE_ANCHOR_XYZ",
        "--chars",
        "120",
        "--json",
      ],
      remoteEnv,
    );
    expect(remoteShowAtt.exitCode).toBe(0);
    expect(remoteShowAtt.stdout).toContain("MIDDLE_ANCHOR_XYZ");
    expect(remoteShowAtt.stdout).toContain(`meru-mind show ${remoteAttId} --out`);
    expect(remoteShowAtt.stdout).not.toContain("/_meru/content/");
    expect(remoteShowAtt.stdout).not.toContain("?t=");

    const remoteOutFile = path.join(scratchDir, "remote-dl-chart.png");
    const remoteDl1 = await runCli(
      ["show", remoteAttId, "--out", remoteOutFile],
      remoteEnv,
    );
    expect(remoteDl1.exitCode).toBe(0);
    expect(remoteDl1.stdout).not.toContain("?t=");
    expect(sha256Buf(fs.readFileSync(remoteOutFile))).toBe(
      sha256Buf(file1Bytes),
    );

    const remoteDlConflict = await runCli(
      ["show", remoteAttId, "--out", remoteOutFile],
      remoteEnv,
    );
    expect(remoteDlConflict.exitCode).not.toBe(0);

    fs.writeFileSync(remoteOutFile, "stale-remote-bytes");
    const remoteDlForce = await runCli(
      ["show", remoteAttId, "--out", remoteOutFile, "--force"],
      remoteEnv,
    );
    expect(remoteDlForce.exitCode).toBe(0);
    expect(sha256Buf(fs.readFileSync(remoteOutFile))).toBe(
      sha256Buf(file1Bytes),
    );

    // 7d. Streamable HTTP MCP (`/mcp`): mind_show entry & att_... with window params, zero signed URLs
    const httpMcpRec = await callHttpMcpTool({
      srvUrl: srv.url,
      token: remoteTok.token,
      name: "mind_show",
      args: { ref: remoteRecId },
    });
    expect(httpMcpRec.isError).toBe(false);
    expect(
      (httpMcpRec.payload.attachments as Array<{ id: string }>)?.[0]?.id,
    ).toBe(remoteAttId);
    expect(httpMcpRec.rawText).not.toContain("/_meru/content/");
    expect(httpMcpRec.rawText).not.toContain("?t=");

    const httpMcpSea = await callHttpMcpTool({
      srvUrl: srv.url,
      token: remoteTok.token,
      name: "mind_show",
      args: { ref: remoteSeaId },
    });
    expect(httpMcpSea.isError).toBe(false);
    expect(
      (httpMcpSea.payload.attachments as Array<{ id: string }>)?.length,
    ).toBe(1);
    expect(httpMcpSea.rawText).not.toContain("/_meru/content/");
    expect(httpMcpSea.rawText).not.toContain("?t=");

    const httpMcpAtt = await callHttpMcpTool({
      srvUrl: srv.url,
      token: remoteTok.token,
      name: "mind_show",
      args: { ref: remoteAttId, around: "MIDDLE_ANCHOR_XYZ", chars: 120 },
    });
    expect(httpMcpAtt.isError).toBe(false);
    expect(httpMcpAtt.payload.refType).toBe("attachment");
    expect(String(httpMcpAtt.payload.content)).toContain("MIDDLE_ANCHOR_XYZ");
    expect(String(httpMcpAtt.payload.downloadHint)).toContain(
      `meru-mind show ${remoteAttId} --out`,
    );
    expect(httpMcpAtt.rawText).not.toContain("/_meru/content/");
    expect(httpMcpAtt.rawText).not.toContain("?t=");
  });

  it("8. Studio static & functional regression check (attachments.ticket, zero direct /v1/* fetch, zero emojis, zero dangerous sinks, zero allow-same-origin)", async () => {
    // Generated shell in sync
    const { stdout: uiSyncOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiSyncOut).toContain("in sync");

    // Valid JS syntax
    expect(
      () => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, "")),
    ).not.toThrow();
    expect(
      () => new vm.Script(CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "")),
    ).not.toThrow();

    // Client SDK exposes attachments.ticket
    expect(CLIENT_JS_SOURCE).toContain("attachments:");
    expect(CLIENT_JS_SOURCE).toContain('"/v1/attachments/"');
    expect(CLIENT_JS_SOURCE).toContain('"/ticket"');

    // Studio shell uses client.attachments.ticket, mounts sandboxed HTML iframe, supports new tab & redaction removal
    expect(DEFAULT_SHELL_JS).toContain("attachments.ticket");
    expect(DEFAULT_SHELL_JS).toContain("entry-attachments-strip");
    expect(DEFAULT_SHELL_JS).toContain("inspector-attachments");
    expect(DEFAULT_SHELL_JS).toContain("attachment-chip");
    expect(DEFAULT_SHELL_JS).toContain("attachment-html-iframe");
    expect(DEFAULT_SHELL_JS).toContain('iframe.setAttribute("sandbox", "allow-scripts")');
    expect(DEFAULT_SHELL_JS).toContain('iframe.setAttribute("referrerpolicy", "no-referrer")');
    expect(DEFAULT_SHELL_JS).toContain("attachment-preview-open-tab");
    expect(DEFAULT_SHELL_JS).toContain("teardownAttachmentPreviewMedia");
    expect(DEFAULT_SHELL_CSS).toContain(".reader-attachments-strip");
    expect(DEFAULT_SHELL_CSS).toContain(".attachment-chip");

    // Hard security & hygiene gates on Studio & Client SDK
    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/fetch\s*\([^)]*\/v1\//);
    expect(DEFAULT_SHELL_JS).not.toMatch(emojiRe);
    expect(DEFAULT_SHELL_CSS).not.toMatch(emojiRe);
    expect(CLIENT_JS_SOURCE).not.toMatch(emojiRe);
    expect(DEFAULT_SHELL_JS).not.toContain("allow-same-origin");
    expect(CLIENT_JS_SOURCE).not.toContain("allow-same-origin");

    // Live HTTP serve check: Studio shell & client SDK served cleanly with strict CSP
    const homeDir = makeTempDir("meru-v090-studio-live-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const shellRes = await fetch(`${srv.url}/_meru/shell`);
    expect(shellRes.status).toBe(200);
    expect(shellRes.headers.get("content-security-policy")).toBe(STRICT_UI_CSP);

    const clientRes = await fetch(`${srv.url}/_meru/client.js`);
    expect(clientRes.status).toBe(200);
    const clientBody = await clientRes.text();
    expect(clientBody).toContain("/v1/attachments/");
  });

  it("9. Blind QA Round 1 regressions (P0-1..3, P1-1..7, P2-1..2)", async () => {
    // ---- P0-1: Atomic verified staging publish (.part_* hidden from promote() until SHA-256 verified) ----
    {
      const rootDir = makeTempDir("meru-v090-p0-1-");
      const tmpDir = path.join(rootDir, "tmp");
      const adapter = new LocalSignedAttachmentAdapter({ rootDir });
      const payload = Buffer.from("exact-verified-staging-payload-0123456789");
      const goodSha = sha256Buf(payload);
      const wrongSha = sha256Buf("different-bytes-same-length-0000000000000");

      // Stream ALL bytes without closing yet -> .part_* exists, <tmpKey> MUST NOT exist, promote() MUST fail NOT_FOUND!
      const pass = new PassThrough();
      const stagePromise = adapter.stageLocalStream({
        tmpKey: "tmp_p01_good",
        source: pass,
        expectBytes: payload.byteLength,
        expectSha256: goodSha,
      });
      pass.write(payload);
      // Wait for partial file to be created and flushed on disk
      let partFiles: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        partFiles = fs
          .readdirSync(tmpDir)
          .filter((f) => f.startsWith(".part_tmp_p01_good_"));
        if (partFiles.length > 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(partFiles.length).toBe(1);
      expect(fs.existsSync(path.join(tmpDir, "tmp_p01_good"))).toBe(false);
      await expect(
        adapter.promote({
          tmpKey: "tmp_p01_good",
          finalKey: "blob_p01_good",
          expectBytes: payload.byteLength,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Finish stream -> SHA-256 passes -> atomically published to <tmpKey>, .part_* removed, promote() succeeds!
      pass.end();
      await stagePromise;
      expect(fs.existsSync(path.join(tmpDir, "tmp_p01_good"))).toBe(true);
      expect(
        fs
          .readdirSync(tmpDir)
          .filter((f) => f.startsWith(".part_tmp_p01_good_")),
      ).toEqual([]);
      await adapter.promote({
        tmpKey: "tmp_p01_good",
        finalKey: "blob_p01_good",
        expectBytes: payload.byteLength,
      });

      // Wrong SHA-256 -> rejects AND leaves NEITHER .part_* NOR <tmpKey>
      const badPass = new PassThrough();
      const badPromise = adapter.stageLocalStream({
        tmpKey: "tmp_p01_bad",
        source: badPass,
        expectBytes: payload.byteLength,
        expectSha256: wrongSha,
      });
      badPass.end(payload);
      await expect(badPromise).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(fs.existsSync(path.join(tmpDir, "tmp_p01_bad"))).toBe(false);
      expect(
        fs
          .readdirSync(tmpDir)
          .filter((f) => f.startsWith(".part_tmp_p01_bad_")),
      ).toEqual([]);

      // sweepTmp cleans stale .part_* files older than olderThanMs
      const stalePart = path.join(tmpDir, ".part_stale_orphan_deadbeef");
      fs.writeFileSync(stalePart, "orphan");
      const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
      fs.utimesSync(stalePart, oldTime, oldTime);
      const swept = await adapter.sweepTmp(24 * 60 * 60 * 1000);
      expect(swept).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(stalePart)).toBe(false);
    }

    // ---- P0-2, P1-1, P1-2, P1-3 (API post-GC), P1-4, P2-1 ----
    {
      const homeDir = makeTempDir("meru-v090-r1-core-");
      let failDeletes = false;
      const baseStorage = new LocalSignedAttachmentAdapter({
        rootDir: path.join(homeDir, "attachments"),
      });
      const origDelete = baseStorage.delete.bind(baseStorage);
      baseStorage.delete = async (key: string): Promise<boolean> => {
        if (failDeletes) return false;
        return origDelete(key);
      };

      const srv = await startMindServer({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
        attachmentStorage: baseStorage,
      });
      openServers.push(srv);
      baseStorage.setBaseUrl(srv.url);

      const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const adminTok = srv.createToken({
        actorId: "r1-admin",
        actorKind: "human",
        actorRole: "admin",
        boundRealmId: rootRealm.id,
      });
      const adminSurf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: adminTok.token,
      });
      await adminSurf.setOrgPolicy({ policy: "tree" });
      const teamA = await adminSurf.createRealm({
        parentRef: "/",
        slug: "team-a",
        name: "Team A",
        scope: "Include: team A. Exclude: others.",
      });
      const childA = await adminSurf.createRealm({
        parentRef: "/team-a",
        slug: "child-a",
        name: "Child A",
        scope: "Include: child A. Exclude: others.",
      });

      const tokA = srv.createToken({
        actorId: "human-a",
        actorKind: "human",
        boundRealmId: teamA.id,
        writeScope: "subtree",
      });
      const surfA = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tokA.token,
      });
      const tokAgentA = srv.createToken({
        actorId: "agent-a",
        actorKind: "agent",
        boundRealmId: teamA.id,
        writeScope: "subtree",
      });
      const surfAgentA = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tokAgentA.token,
      });

      // Upload & commit an attachment in /team-a (verifies P2-1 filename scrub & P0-2 pre-issued ticket revocation)
      const secretPayload = Buffer.from("CONFIDENTIAL-PRE-ISSUED-TICKET-BYTES");
      const up1 = await uploadViaHttp({
        srvUrl: srv.url,
        token: tokA.token,
        filename: "sensitive-report-2026.txt",
        mime: "text/plain",
        content: secretPayload,
      });
      const rec1 = await surfA.write({
        in: "/team-a",
        kind: "finding",
        title: "Report with sensitive attachment",
        body: "See attached report",
        idempotencyKey: "r1-post-gc-key-1",
        attachments: [{ uploadId: up1.uploadId, caption: "Sensitive report" }],
      });

      // P2-1: pending_uploads.filename MUST be scrubbed to '[CONSUMED]' immediately on commit!
      const consumedRow = srv.engine.db.getPendingUpload(up1.uploadId)!;
      expect(consumedRow.consumedAt).not.toBeNull();
      expect(consumedRow.filename).toBe("[CONSUMED]");

      // P1-2 (post-commit replay): replaying valid unexpired PUT ticket after commit MUST return 409!
      const replayAfterCommit = await rawHttpRequest({
        url: up1.uploadUrl,
        method: "PUT",
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": String(secretPayload.byteLength),
        },
        body: secretPayload,
      });
      expect(replayAfterCommit.status).toBe(409);
      assertMandatoryContentSecurityHeaders(replayAfterCommit.headers, {
        expectAllowScripts: false,
      });

      // P1-2 (post-promote replay BEFORE commit): promote() moves tmpKey away while consumedAt is still null -> PUT replay MUST STILL return 409!
      const promoteBytes = Buffer.from("post-promote-replay-test-bytes");
      const upPromote = await uploadViaHttp({
        srvUrl: srv.url,
        token: tokA.token,
        filename: "promote-once.txt",
        mime: "text/plain",
        content: promoteBytes,
      });
      const promoteRow = srv.engine.db.getPendingUpload(upPromote.uploadId)!;
      await baseStorage.promote({
        tmpKey: promoteRow.tmpKey,
        finalKey: promoteRow.storageKey,
        expectBytes: promoteRow.expectedBytes,
      });
      expect(srv.engine.db.getPendingUpload(upPromote.uploadId)!.consumedAt).toBeNull();
      const replayAfterPromote = await rawHttpRequest({
        url: upPromote.uploadUrl,
        method: "PUT",
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": String(promoteBytes.byteLength),
        },
        body: promoteBytes,
      });
      expect(replayAfterPromote.status).toBe(409);
      assertMandatoryContentSecurityHeaders(replayAfterPromote.headers, {
        expectAllowScripts: false,
      });

      // P1-3(a): API replay with original uploadId + idempotencyKey succeeds AFTER sweepAttachments deletes consumed pending_uploads row!
      const futureSweepMs = Date.now() + 25 * 60 * 60 * 1000;
      await sweepAttachments(
        srv.engine.db,
        srv.engine.attachmentStorage,
        futureSweepMs,
      );
      expect(srv.engine.db.getPendingUpload(up1.uploadId)).toBeNull();

      const replayPostGc = await surfA.write({
        in: "/team-a",
        kind: "finding",
        title: "Report with sensitive attachment",
        body: "See attached report",
        idempotencyKey: "r1-post-gc-key-1",
        attachments: [{ uploadId: up1.uploadId, caption: "Sensitive report" }],
      });
      expect(replayPostGc.record.id).toBe(rec1.record.id);

      // Same idempotencyKey with mutated caption post-GC MUST reject with IDEMPOTENCY_MISMATCH
      await expect(
        surfA.write({
          in: "/team-a",
          kind: "finding",
          title: "Report with sensitive attachment",
          body: "See attached report",
          idempotencyKey: "r1-post-gc-key-1",
          attachments: [{ uploadId: up1.uploadId, caption: "Mutated caption" }],
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });

      // P0-2: Mint download ticket BEFORE redact, fail physical purge, redeem PRE-ISSUED ticket -> MUST return 404 with sandbox CSP!
      const att1 = srv.engine.db.listEntryBlobsByEntryId(rec1.record.id)[0]!;
      const preIssuedTicket = await surfA.getAttachmentDownloadTicket(att1.id);
      const beforeRedactGet = await rawHttpRequest({ url: preIssuedTicket.url });
      expect(beforeRedactGet.status).toBe(200);
      expect(beforeRedactGet.body.equals(secretPayload)).toBe(true);

      failDeletes = true;
      const redactRes = await surfA.redact({
        entryId: rec1.record.id,
        reason: "immediate logical revocation test",
      });
      expect(redactRes.residualLocations).toContain(`attachment:${att1.id}`);
      expect(
        fs.existsSync(
          path.join(homeDir, "attachments", "blobs", att1.storageKey),
        ),
      ).toBe(true);

      const postRedactPreIssuedGet = await rawHttpRequest({
        url: preIssuedTicket.url,
      });
      expect(postRedactPreIssuedGet.status).toBe(404);
      assertMandatoryContentSecurityHeaders(postRedactPreIssuedGet.headers, {
        expectAllowScripts: false,
      });
      const postRedactPreIssuedHead = await rawHttpRequest({
        url: preIssuedTicket.url,
        method: "HEAD",
      });
      expect(postRedactPreIssuedHead.status).toBe(404);
      assertMandatoryContentSecurityHeaders(postRedactPreIssuedHead.headers, {
        expectAllowScripts: false,
      });
      failDeletes = false;

      // P1-1(b): Zero hash-only blocklist oracle!
      // Calling POST /v1/uploads with blacklisted SHA-256 WITHOUT uploading bytes + POST /v1/write MUST NOT return 403 redacted_blocklist!
      const probeBlockedTicketRes = await fetch(`${srv.url}/v1/uploads`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokAgentA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: "probe-blocked.txt",
          mime: "text/plain",
          bytes: secretPayload.byteLength,
          sha256: up1.sha256,
        }),
      });
      expect(probeBlockedTicketRes.status).toBe(200);
      const probeBlockedTicket = (await probeBlockedTicketRes.json()) as {
        uploadId: string;
      };
      const probeCleanTicketRes = await fetch(`${srv.url}/v1/uploads`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokAgentA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: "probe-clean.txt",
          mime: "text/plain",
          bytes: secretPayload.byteLength,
          sha256: sha256Buf("never-redacted-bytes-012345678901234"),
        }),
      });
      expect(probeCleanTicketRes.status).toBe(200);
      const probeCleanTicket = (await probeCleanTicketRes.json()) as {
        uploadId: string;
      };

      const writeProbeBlocked = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokAgentA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/team-a",
          kind: "finding",
          title: "Probe blocked hash without upload",
          body: "Must not reveal blocklist",
          attachments: [
            { uploadId: probeBlockedTicket.uploadId, caption: "probe" },
          ],
        }),
      });
      const writeProbeClean = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokAgentA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/team-a",
          kind: "finding",
          title: "Probe clean hash without upload",
          body: "Must match blocked probe identically",
          attachments: [
            { uploadId: probeCleanTicket.uploadId, caption: "probe" },
          ],
        }),
      });
      expect(writeProbeBlocked.status).toBe(404);
      expect(writeProbeClean.status).toBe(404);
      const probeBlockedBody = await writeProbeBlocked.text();
      const probeCleanBody = await writeProbeClean.text();
      expect(probeBlockedBody).toBe(probeCleanBody);
      expect(probeBlockedBody).not.toContain("redacted_blocklist");

      // Once actual blacklisted bytes ARE uploaded, write STILL rejects with 403 redacted_blocklist
      const actualBlockedUp = await uploadViaHttp({
        srvUrl: srv.url,
        token: tokAgentA.token,
        filename: "actual-blocked.txt",
        mime: "text/plain",
        content: secretPayload,
      });
      await expect(
        surfAgentA.write({
          in: "/team-a",
          kind: "finding",
          title: "Actual blocked bytes",
          body: "Should be blocked after promote proves possession",
          attachments: [
            { uploadId: actualBlockedUp.uploadId, caption: "blocked bytes" },
          ],
        }),
      ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

      // P1-1(a): Dive-gated descendant seabed attachment returns EXACT SAME 404 JSON body (NO try hint!) as nonexistent attachment!
      const tokChildA = srv.createToken({
        actorId: "human-child",
        actorKind: "human",
        boundRealmId: childA.id,
      });
      const surfChildA = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tokChildA.token,
      });
      const subUp = await uploadViaHttp({
        srvUrl: srv.url,
        token: tokChildA.token,
        filename: "sub-seabed.txt",
        mime: "text/plain",
        content: Buffer.from("descendant seabed evidence"),
      });
      const subSea = await surfChildA.rawAdd({
        in: "/team-a/child-a",
        kind: "evidence",
        text: "Child seabed evidence",
        attachments: [{ uploadId: subUp.uploadId, caption: "sub evidence" }],
      });
      const subAtt = srv.engine.db.listEntryBlobsByEntryId(subSea.id)[0]!;

      const diveDeniedRes = await fetch(
        `${srv.url}/v1/attachments/${encodeURIComponent(subAtt.id)}/ticket`,
        { headers: { Authorization: `Bearer ${tokA.token}` } },
      );
      const nonexistentRes = await fetch(
        `${srv.url}/v1/attachments/att_definitely_missing_999/ticket`,
        { headers: { Authorization: `Bearer ${tokA.token}` } },
      );
      expect(diveDeniedRes.status).toBe(404);
      expect(nonexistentRes.status).toBe(404);
      const diveDeniedJson = await diveDeniedRes.text();
      const nonexistentJson = await nonexistentRes.text();
      expect(diveDeniedJson).toBe(nonexistentJson);
      expect(diveDeniedJson).not.toContain("include-descendant-seabed");
      expect(diveDeniedJson).not.toContain('"try"');

      // Explicit dive succeeds cleanly
      const diveAllowedRes = await fetch(
        `${srv.url}/v1/attachments/${encodeURIComponent(subAtt.id)}/ticket?include_descendant_seabed=true`,
        { headers: { Authorization: `Bearer ${tokA.token}` } },
      );
      expect(diveAllowedRes.status).toBe(200);

      // P1-4: Failed storage.delete() during sweepAttachments() RETAINS expired unconsumed pending_uploads row and retries cleanly once storage recovers!
      const orphanBytes = Buffer.from("orphaned-promoted-unconsumed-bytes");
      const upOrphan = await uploadViaHttp({
        srvUrl: srv.url,
        token: tokA.token,
        filename: "orphan-gc.txt",
        mime: "text/plain",
        content: orphanBytes,
      });
      const orphanRow = srv.engine.db.getPendingUpload(upOrphan.uploadId)!;
      await baseStorage.promote({
        tmpKey: orphanRow.tmpKey,
        finalKey: orphanRow.storageKey,
        expectBytes: orphanRow.expectedBytes,
      });
      const orphanBlobPath = path.join(
        homeDir,
        "attachments",
        "blobs",
        orphanRow.storageKey,
      );
      expect(fs.existsSync(orphanBlobPath)).toBe(true);
      const orphanFutureSweepMs = Date.now() + 25 * 60 * 60 * 1000;
      failDeletes = true;
      await sweepAttachments(
        srv.engine.db,
        srv.engine.attachmentStorage,
        orphanFutureSweepMs,
      );
      // MUST STILL exist in pending_uploads AND on disk!
      expect(srv.engine.db.getPendingUpload(upOrphan.uploadId)).not.toBeNull();
      expect(fs.existsSync(orphanBlobPath)).toBe(true);

      // Once storage recovers, sweep deletes BOTH storage file AND pending_uploads row!
      failDeletes = false;
      await sweepAttachments(
        srv.engine.db,
        srv.engine.attachmentStorage,
        orphanFutureSweepMs,
      );
      expect(srv.engine.db.getPendingUpload(upOrphan.uploadId)).toBeNull();
      expect(fs.existsSync(orphanBlobPath)).toBe(false);
    }

    // ---- P0-3 & P1-3(b): Local CLI missing-blob --out safety + CLI --idempotency-key & auto-idempotency retry ----
    {
      const scratchDir = makeTempDir("meru-v090-p03-p13-");
      const localHome = makeTempDir("meru-v090-p03-home-");
      const f1 = path.join(scratchDir, "diagram.png");
      const f2 = path.join(scratchDir, "different.png");
      const f1Bytes = Buffer.from("PNG-DIAGRAM-BYTES-12345");
      const f2Bytes = Buffer.from("PNG-OTHER-BYTES-99999");
      fs.writeFileSync(f1, f1Bytes);
      fs.writeFileSync(f2, f2Bytes);

      const initRes = await runCli([
        "admin",
        "init",
        "--home",
        localHome,
        "--as-human",
      ]);
      expect(initRes.exitCode).toBe(0);

      // P1-3(b) Local CLI explicit --idempotency-key retry with --attach -> idempotent hit!
      const localWrite1 = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "CLI idempotent attachment",
        "--body",
        "Body text",
        "--attach",
        f1,
        "--attach-caption",
        "Original diagram caption",
        "--idempotency-key",
        "cli-idem-key-1",
        "--json",
      ]);
      expect(localWrite1.exitCode).toBe(0);
      const localRec1 = JSON.parse(localWrite1.stdout) as { id: string };

      const localWriteRetry = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "CLI idempotent attachment",
        "--body",
        "Body text",
        "--attach",
        f1,
        "--attach-caption",
        "Original diagram caption",
        "--idempotency-key",
        "cli-idem-key-1",
        "--json",
      ]);
      expect(localWriteRetry.exitCode).toBe(0);
      const localRecRetry = JSON.parse(localWriteRetry.stdout) as { id: string };
      expect(localRecRetry.id).toBe(localRec1.id);

      // Mutating caption on same --idempotency-key MUST fail with IDEMPOTENCY_MISMATCH
      const localWriteBadCaption = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "CLI idempotent attachment",
        "--body",
        "Body text",
        "--attach",
        f1,
        "--attach-caption",
        "Changed caption",
        "--idempotency-key",
        "cli-idem-key-1",
        "--json",
      ]);
      expect(localWriteBadCaption.exitCode).toBe(1);
      expect(localWriteBadCaption.stderr).toContain("idempotency_mismatch");

      // Mutating file bytes on same --idempotency-key MUST fail with IDEMPOTENCY_MISMATCH
      const localWriteBadFile = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "CLI idempotent attachment",
        "--body",
        "Body text",
        "--attach",
        f2,
        "--attach-caption",
        "Original diagram caption",
        "--idempotency-key",
        "cli-idem-key-1",
        "--json",
      ]);
      expect(localWriteBadFile.exitCode).toBe(1);
      expect(localWriteBadFile.stderr).toContain("idempotency_mismatch");

      // Auto-idempotency (no explicit --idempotency-key) hashes { actorId, uploadId, caption } rather than
      // unverified pending_uploads metadata (prevents P0-2 pre-upload blocklist probes and preserves P1-4 post-GC exact replay).
      // Separate CLI invocations allocate distinct uploadIds; CLI retry dedup uses explicit --idempotency-key (verified above).
      const auto1 = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "Auto idempotent CLI attachment",
        "--body",
        "Same body within minute",
        "--occurred-at",
        "2026-12-08T12:00:00Z",
        "--attach",
        f1,
        "--attach-caption",
        "Auto diagram",
        "--json",
      ]);
      expect(auto1.exitCode).toBe(0);
      const auto2 = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "Auto idempotent CLI attachment",
        "--body",
        "Same body within minute",
        "--occurred-at",
        "2026-12-08T12:00:00Z",
        "--attach",
        f1,
        "--attach-caption",
        "Auto diagram",
        "--json",
      ]);
      expect(auto2.exitCode).toBe(0);
      expect((JSON.parse(auto2.stdout) as { id: string }).id).not.toBe(
        (JSON.parse(auto1.stdout) as { id: string }).id,
      );

      // P0-3: Delete blob file on disk -> local CLI `show att_... --out` exits cleanly with code 1, ZERO unhandled stream crash, ZERO partial output file!
      const showRec1 = await runCli([
        "show",
        localRec1.id,
        "--home",
        localHome,
        "--json",
      ]);
      const localAttId = (
        JSON.parse(showRec1.stdout) as { attachments: Array<{ id: string }> }
      ).attachments[0]!.id;
      const blobsDir = path.join(localHome, "attachments", "blobs");
      for (const f of fs.readdirSync(blobsDir)) {
        fs.unlinkSync(path.join(blobsDir, f));
      }

      const missingOut = path.join(scratchDir, "missing-blob-out.png");
      const missingDl = await runCli([
        "show",
        localAttId,
        "--home",
        localHome,
        "--out",
        missingOut,
      ]);
      expect(missingDl.exitCode).toBe(1);
      expect(missingDl.stderr).not.toContain("Unhandled 'error' event");
      expect(fs.existsSync(missingOut)).toBe(false);

      // Existing destination without --force -> openSource is NEVER called and existing file is untouched!
      const existingOut = path.join(scratchDir, "already-here.png");
      fs.writeFileSync(existingOut, "keep-me-intact");
      let openSourceCalls = 0;
      await expect(
        streamReadableToOutputFile({
          openSource: () => {
            openSourceCalls += 1;
            return fs.createReadStream(f1);
          },
          outPath: existingOut,
          force: false,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(openSourceCalls).toBe(0);
      expect(fs.readFileSync(existingOut, "utf8")).toBe("keep-me-intact");

      // Remote CLI explicit --idempotency-key retry with --attach (both write and raw add)
      const remoteHome = makeTempDir("meru-v090-p13-remote-");
      const remoteSrv = await startMindServer({
        homeDir: remoteHome,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(remoteSrv);
      const remoteRoot = remoteSrv.engine.db.getRealmByPath(
        remoteSrv.orgId,
        "/",
      )!;
      const remoteTok = remoteSrv.createToken({
        actorId: "remote-cli-idem",
        actorKind: "human",
        boundRealmId: remoteRoot.id,
      });
      const rEnv = {
        MERU_MIND_URL: remoteSrv.url,
        MERU_MIND_TOKEN: remoteTok.token,
      };
      const rW1 = await runCli(
        [
          "write",
          "--title",
          "Remote CLI idem",
          "--body",
          "Remote body",
          "--attach",
          f1,
          "--attach-caption",
          "Remote diagram",
          "--idempotency-key",
          "remote-cli-idem-1",
          "--json",
        ],
        rEnv,
      );
      expect(rW1.exitCode).toBe(0);
      const rW2 = await runCli(
        [
          "write",
          "--title",
          "Remote CLI idem",
          "--body",
          "Remote body",
          "--attach",
          f1,
          "--attach-caption",
          "Remote diagram",
          "--idempotency-key",
          "remote-cli-idem-1",
          "--json",
        ],
        rEnv,
      );
      expect(rW2.exitCode).toBe(0);
      expect((JSON.parse(rW2.stdout) as { id: string }).id).toBe(
        (JSON.parse(rW1.stdout) as { id: string }).id,
      );

      const rSea1 = await runCli(
        [
          "raw",
          "add",
          "--kind",
          "artifact",
          "--text",
          "Remote raw idem",
          "--attach",
          f1,
          "--attach-caption",
          "Raw diagram",
          "--idempotency-key",
          "remote-raw-idem-1",
          "--json",
        ],
        rEnv,
      );
      expect(rSea1.exitCode).toBe(0);
      const rSea2 = await runCli(
        [
          "raw",
          "add",
          "--kind",
          "artifact",
          "--text",
          "Remote raw idem",
          "--attach",
          f1,
          "--attach-caption",
          "Raw diagram",
          "--idempotency-key",
          "remote-raw-idem-1",
          "--json",
        ],
        rEnv,
      );
      expect(rSea2.exitCode).toBe(0);
      expect((JSON.parse(rSea2.stdout) as { id: string }).id).toBe(
        (JSON.parse(rSea1.stdout) as { id: string }).id,
      );
      const rSeaDiff = await runCli(
        [
          "raw",
          "add",
          "--kind",
          "artifact",
          "--text",
          "Remote raw idem",
          "--attach",
          f2,
          "--attach-caption",
          "Raw diagram",
          "--idempotency-key",
          "remote-raw-idem-1",
          "--json",
        ],
        rEnv,
      );
      expect(rSeaDiff.exitCode).toBe(1);
      expect(rSeaDiff.stderr).toContain("idempotency_mismatch");
    }

    // ---- P1-5: Bidirectional contentBaseUrl Host boundary + untrusted Host header anti-spoofing ----
    {
      const homeSplit = makeTempDir("meru-v090-p15-split-");
      const srvSplit = await startMindServer({
        homeDir: homeSplit,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: "https://mind.example.com",
        contentBaseUrl: "https://content.example.com",
      });
      openServers.push(srvSplit);
      expect(srvSplit.sandboxAllowed).toBe(true);

      const splitRoot = srvSplit.engine.db.getRealmByPath(srvSplit.orgId, "/")!;
      const splitTok = srvSplit.createToken({
        actorId: "split-user",
        actorKind: "human",
        boundRealmId: splitRoot.id,
      });

      // Spoofed Host: evil.example on /v1/uploads MUST NEVER appear in signed uploadUrl
      const spoofUploadRes = await rawHttpRequest({
        url: `${srvSplit.url}/v1/uploads`,
        method: "POST",
        headers: {
          Host: "evil.example",
          Authorization: `Bearer ${splitTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: "split.html",
          mime: "text/html",
          bytes: 19,
          sha256: sha256Buf("<p>split-origin</p>"),
        }),
      });
      expect(spoofUploadRes.status).toBe(200);
      const spoofUploadJson = JSON.parse(
        spoofUploadRes.body.toString("utf8"),
      ) as { uploadId: string; uploadUrl: string; headers: Record<string, string> };
      expect(spoofUploadJson.uploadUrl).toContain("https://content.example.com/_meru/content/");
      expect(spoofUploadJson.uploadUrl).not.toContain("evil.example");

      const localPutPath = spoofUploadJson.uploadUrl.replace(
        "https://content.example.com",
        srvSplit.url,
      );

      // PUT /_meru/content/* on the MAIN APP host MUST return 404 with sandbox headers!
      const putOnAppHost = await rawHttpRequest({
        url: localPutPath,
        method: "PUT",
        headers: {
          Host: "mind.example.com",
          ...spoofUploadJson.headers,
        },
        body: "<p>split-origin</p>",
      });
      expect(putOnAppHost.status).toBe(404);
      assertMandatoryContentSecurityHeaders(putOnAppHost.headers, {
        expectAllowScripts: false,
      });

      // PUT /_meru/content/* on the CONTENT host MUST return 200!
      const putOnContentHost = await rawHttpRequest({
        url: localPutPath,
        method: "PUT",
        headers: {
          Host: "content.example.com",
          ...spoofUploadJson.headers,
        },
        body: "<p>split-origin</p>",
      });
      expect(putOnContentHost.status).toBe(200);

      // Commit via main app host
      const splitSurf = await RemoteMindSurface.connect({
        baseUrl: srvSplit.url,
        token: splitTok.token,
      });
      const splitRec = await splitSurf.write({
        in: "/",
        kind: "finding",
        title: "Split origin HTML",
        body: "Served only on content host",
        attachments: [
          { uploadId: spoofUploadJson.uploadId, caption: "HTML page" },
        ],
      });
      const splitAtt = srvSplit.engine.db.listEntryBlobsByEntryId(
        splitRec.record.id,
      )[0]!;

      // Spoofed Host: evil.example on /v1/attachments/:id/ticket MUST NEVER appear in signed url
      const spoofTicketRes = await rawHttpRequest({
        url: `${srvSplit.url}/v1/attachments/${encodeURIComponent(splitAtt.id)}/ticket`,
        headers: {
          Host: "evil.example",
          Authorization: `Bearer ${splitTok.token}`,
        },
      });
      expect(spoofTicketRes.status).toBe(200);
      const splitTicket = JSON.parse(spoofTicketRes.body.toString("utf8")) as {
        url: string;
        previewMode: string;
      };
      expect(splitTicket.url).toContain("https://content.example.com/_meru/content/");
      expect(splitTicket.url).not.toContain("evil.example");
      expect(splitTicket.previewMode).toBe("html-sandbox");

      const localGetPath = splitTicket.url.replace(
        "https://content.example.com",
        srvSplit.url,
      );

      // GET /_meru/content/* on main app host -> 404 with sandbox headers!
      const getOnAppHost = await rawHttpRequest({
        url: localGetPath,
        headers: { Host: "mind.example.com" },
      });
      expect(getOnAppHost.status).toBe(404);
      assertMandatoryContentSecurityHeaders(getOnAppHost.headers, {
        expectAllowScripts: false,
      });

      // GET /v1/whoami AND /v1/health on content host -> 404 with sandbox headers!
      const whoamiOnContentHost = await rawHttpRequest({
        url: `${srvSplit.url}/v1/whoami`,
        headers: {
          Host: "content.example.com",
          Authorization: `Bearer ${splitTok.token}`,
        },
      });
      expect(whoamiOnContentHost.status).toBe(404);
      assertMandatoryContentSecurityHeaders(whoamiOnContentHost.headers, {
        expectAllowScripts: false,
      });
      const healthOnContentHost = await rawHttpRequest({
        url: `${srvSplit.url}/v1/health`,
        headers: { Host: "content.example.com" },
      });
      expect(healthOnContentHost.status).toBe(404);
      assertMandatoryContentSecurityHeaders(healthOnContentHost.headers, {
        expectAllowScripts: false,
      });

      // GET /_meru/content/* on content host -> 200 with allow-scripts sandbox CSP!
      const getOnContentHost = await rawHttpRequest({
        url: localGetPath,
        headers: { Host: "content.example.com" },
      });
      expect(getOnContentHost.status).toBe(200);
      expect(getOnContentHost.body.toString("utf8")).toBe("<p>split-origin</p>");
      assertMandatoryContentSecurityHeaders(getOnContentHost.headers, {
        expectAllowScripts: true,
      });

      // Non-loopback binding (0.0.0.0) with NO publicBaseUrl and NO contentBaseUrl:
      // NEVER trusts Host: evil.example; returns safe relative URL, and RemoteMindSurface resolves it cleanly!
      const homeWild = makeTempDir("meru-v090-p15-wild-");
      const srvWild = await startMindServer({
        homeDir: homeWild,
        host: "0.0.0.0",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
        contentBaseUrl: null,
      });
      openServers.push(srvWild);
      expect(srvWild.sandboxAllowed).toBe(false);
      const wildBaseUrl = `http://127.0.0.1:${srvWild.port}`;
      const wildRoot = srvWild.engine.db.getRealmByPath(srvWild.orgId, "/")!;
      const wildTok = srvWild.createToken({
        actorId: "wild-user",
        actorKind: "human",
        boundRealmId: wildRoot.id,
      });
      const wildSpoof = await rawHttpRequest({
        url: `${wildBaseUrl}/v1/uploads`,
        method: "POST",
        headers: {
          Host: "evil.example",
          Authorization: `Bearer ${wildTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: "rel.txt",
          mime: "text/plain",
          bytes: 5,
          sha256: sha256Buf("hello"),
        }),
      });
      expect(wildSpoof.status).toBe(200);
      const wildUploadJson = JSON.parse(wildSpoof.body.toString("utf8")) as {
        uploadUrl: string;
      };
      expect(wildUploadJson.uploadUrl.startsWith("/_meru/content/")).toBe(true);
      expect(wildUploadJson.uploadUrl).not.toContain("evil.example");

      // RemoteMindSurface cleanly resolves relative uploadUrl & download url against baseUrl
      const wildSurf = await RemoteMindSurface.connect({
        baseUrl: wildBaseUrl,
        token: wildTok.token,
      });
      const wildTicket = await wildSurf.createUploadTicket({
        filename: "rel-client.txt",
        mime: "text/plain",
        bytes: 5,
        sha256: sha256Buf("hello"),
      });
      expect(wildTicket.uploadUrl.startsWith(`${wildBaseUrl}/_meru/content/`)).toBe(true);
      const wildPut = await rawHttpRequest({
        url: wildTicket.uploadUrl,
        method: "PUT",
        headers: wildTicket.headers,
        body: "hello",
      });
      expect(wildPut.status).toBe(200);
      const wildRec = await wildSurf.write({
        in: "/",
        kind: "finding",
        title: "Relative URL resolved",
        body: "Works via RemoteMindSurface",
        attachments: [{ uploadId: wildTicket.uploadId, caption: "rel file" }],
      });
      const wildAtt = srvWild.engine.db.listEntryBlobsByEntryId(
        wildRec.record.id,
      )[0]!;
      const wildDlTicket = await wildSurf.getAttachmentDownloadTicket(wildAtt.id);
      expect(wildDlTicket.url.startsWith(`${wildBaseUrl}/_meru/content/`)).toBe(true);
      const wildDl = await rawHttpRequest({ url: wildDlTicket.url });
      expect(wildDl.status).toBe(200);
      expect(wildDl.body.toString("utf8")).toBe("hello");
    }

    // ---- P1-6: Mandatory sandbox headers on ALL /_meru/content/* unexpected error paths ----
    {
      const homeErr = makeTempDir("meru-v090-p16-err-");
      const errStorage = new LocalSignedAttachmentAdapter({
        rootDir: path.join(homeErr, "attachments"),
      });
      const srvErr = await startMindServer({
        homeDir: homeErr,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
        attachmentStorage: errStorage,
      });
      openServers.push(srvErr);
      errStorage.setBaseUrl(srvErr.url);

      const errRoot = srvErr.engine.db.getRealmByPath(srvErr.orgId, "/")!;
      const errTok = srvErr.createToken({
        actorId: "err-user",
        actorKind: "human",
        boundRealmId: errRoot.id,
      });
      const errUpRes = await fetch(`${srvErr.url}/v1/uploads`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${errTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename: "boom.txt",
          mime: "text/plain",
          bytes: 4,
          sha256: sha256Buf("boom"),
        }),
      });
      expect(errUpRes.status).toBe(200);
      const errTicket = (await errUpRes.json()) as {
        uploadUrl: string;
        headers: Record<string, string>;
      };

      // Obstruct tmp/ directory by replacing it with a regular file -> mkdir fails -> MUST still return 500 WITH sandbox headers!
      const tmpPathDir = path.join(homeErr, "attachments", "tmp");
      fs.rmSync(tmpPathDir, { recursive: true, force: true });
      fs.writeFileSync(tmpPathDir, "not-a-directory");
      const obstructedPut = await rawHttpRequest({
        url: errTicket.uploadUrl,
        method: "PUT",
        headers: errTicket.headers,
        body: "boom",
      });
      expect(obstructedPut.status).toBe(500);
      assertMandatoryContentSecurityHeaders(obstructedPut.headers, {
        expectAllowScripts: false,
      });

      // Unexpected throw escaping handleContentGet -> outer /_meru/content/* catch MUST still emit 500 WITH sandbox headers!
      errStorage.handleContentGet = async () => {
        throw new Error("simulated unexpected content handler failure");
      };
      const thrownGet = await rawHttpRequest({
        url: `${srvErr.url}/_meru/content/att_boom?t=anything`,
      });
      expect(thrownGet.status).toBe(500);
      assertMandatoryContentSecurityHeaders(thrownGet.headers, {
        expectAllowScripts: false,
      });
    }

    // ---- P1-7: Studio VM test for invalidateAttachmentPreview & post-await reader/focus binding ----
    {
      const extractFn = (src: string, sig: string): string => {
        const start = src.indexOf(sig);
        expect(start, `expected ${sig} in DEFAULT_SHELL_JS`).toBeGreaterThanOrEqual(0);
        const bodyOpen = src.indexOf(") {", start);
        expect(bodyOpen, `expected body open for ${sig}`).toBeGreaterThanOrEqual(0);
        let depth = 0;
        for (let i = bodyOpen + 2; i < src.length; i += 1) {
          const ch = src[i];
          if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              return src.slice(start, i + 1);
            }
          }
        }
        throw new Error(`unterminated function ${sig}`);
      };

      // Verify all navigation entrypoints invoke invalidateAttachmentPreview()
      expect(DEFAULT_SHELL_JS).toContain("function invalidateAttachmentPreview(");
      const selectRealmSrc = extractFn(DEFAULT_SHELL_JS, "async function selectRealm(");
      expect(selectRealmSrc).toContain("invalidateAttachmentPreview()");
      const unfiledSrc = extractFn(DEFAULT_SHELL_JS, "async function openUnfiledTriageView(");
      expect(unfiledSrc).toContain("invalidateAttachmentPreview()");
      const closeReaderSrc = extractFn(DEFAULT_SHELL_JS, "function closeReaderToList(");
      expect(closeReaderSrc).toContain("invalidateAttachmentPreview()");
      const selectObjSrc = extractFn(DEFAULT_SHELL_JS, "async function selectObjectByRef(");
      expect(selectObjSrc).toContain("invalidateAttachmentPreview()");
      const openEntrySrc = extractFn(DEFAULT_SHELL_JS, "async function openEntryInCenter(");
      expect(openEntrySrc).toContain("invalidateAttachmentPreview()");

      // Execute real extracted Studio functions inside VM to prove:
      // (a) invalidateAttachmentPreview closes mounted attachment-preview modal & increments seq
      // (b) in-flight ticket response that resolves after navigation / reader close does NOT mount modal!
      let resolveTicket: ((v: unknown) => void) | null = null;
      let closeModalCalls = 0;
      let renderModalCalls = 0;
      let toastMessages: string[] = [];
      const sandbox: Record<string, unknown> = {
        state: {
          openEntry: { id: "rec_1", redactedAt: null, status: "active" },
          focusedEntry: { id: "rec_1", redactedAt: null, status: "active" },
          modal: null as string | null,
          attachmentPreview: null as unknown,
          attachmentLoadingIds: new Set<string>(),
          attachmentTicketSeq: 0,
        },
        client: {
          attachments: {
            ticket: () =>
              new Promise((resolve) => {
                resolveTicket = resolve;
              }),
          },
        },
        document: {
          activeElement: null,
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        window: { location: { origin: "http://127.0.0.1:3800" } },
        requestAnimationFrame: (fn: () => void) => fn(),
        st: (k: string) => k,
        showToast: (m: string) => {
          toastMessages.push(m);
        },
        closePopover: () => {},
        renderModalLayer: () => {
          renderModalCalls += 1;
        },
        closeModal: () => {
          closeModalCalls += 1;
          (sandbox.state as { modal: string | null; attachmentPreview: unknown }).modal = null;
          (sandbox.state as { modal: string | null; attachmentPreview: unknown }).attachmentPreview = null;
        },
        triggerAttachmentDownload: () => {
          throw new Error("should not trigger download after invalidation");
        },
      };
      const vmCode = [
        extractFn(DEFAULT_SHELL_JS, "function isSafeAttachmentUrl("),
        extractFn(DEFAULT_SHELL_JS, "function invalidateAttachmentPreview("),
        extractFn(DEFAULT_SHELL_JS, "async function requestAttachmentTicket("),
        extractFn(DEFAULT_SHELL_JS, "async function openAttachmentByClick("),
      ].join("\n\n");
      vm.runInNewContext(vmCode, sandbox);

      const vmState = sandbox.state as {
        openEntry: { id: string; redactedAt: string | null; status: string } | null;
        focusedEntry: { id: string; redactedAt: string | null; status: string } | null;
        modal: string | null;
        attachmentPreview: unknown;
        attachmentLoadingIds: Set<string>;
        attachmentTicketSeq: number;
      };
      const vmInvalidate = sandbox.invalidateAttachmentPreview as () => void;
      const vmOpenClick = sandbox.openAttachmentByClick as (
        att: { id: string; filename: string; mime: string; bytes: number },
        entryId: string,
      ) => Promise<void>;

      // Case 1: Click starts ticket fetch, then user navigates away (realm switch / unfiled triage / reader close) -> invalidateAttachmentPreview cancels in-flight fetch
      const p1 = vmOpenClick(
        { id: "att_vm1", filename: "shot.png", mime: "image/png", bytes: 100 },
        "rec_1",
      );
      expect(vmState.attachmentLoadingIds.has("att_vm1")).toBe(true);
      vmInvalidate();
      vmState.openEntry = null;
      vmState.focusedEntry = null;
      expect(vmState.attachmentLoadingIds.size).toBe(0);
      resolveTicket!({
        url: "/_meru/content/att_vm1?t=valid",
        mime: "image/png",
        filename: "shot.png",
        bytes: 100,
        previewMode: "image",
      });
      await p1;
      expect(vmState.modal).toBeNull();
      expect(renderModalCalls).toBe(0);

      // Case 2: Ticket resolves for active entry -> modal mounts; then invalidateAttachmentPreview closes it cleanly!
      vmState.openEntry = { id: "rec_2", redactedAt: null, status: "active" };
      vmState.focusedEntry = vmState.openEntry;
      const p2 = vmOpenClick(
        { id: "att_vm2", filename: "shot2.png", mime: "image/png", bytes: 200 },
        "rec_2",
      );
      resolveTicket!({
        url: "/_meru/content/att_vm2?t=valid2",
        mime: "image/png",
        filename: "shot2.png",
        bytes: 200,
        previewMode: "image",
      });
      await p2;
      expect(vmState.modal).toBe("attachment-preview");
      expect(renderModalCalls).toBe(1);
      vmInvalidate();
      expect(closeModalCalls).toBe(1);
      expect(vmState.modal).toBeNull();

      // Case 3: Even without invalidateAttachmentPreview, if openEntry switched to another entry (or became redacted) while ticket was in flight -> MUST NOT mount modal!
      vmState.openEntry = { id: "rec_3", redactedAt: null, status: "active" };
      vmState.focusedEntry = vmState.openEntry;
      const p3 = vmOpenClick(
        { id: "att_vm3", filename: "shot3.png", mime: "image/png", bytes: 300 },
        "rec_3",
      );
      vmState.openEntry = { id: "rec_other", redactedAt: null, status: "active" };
      vmState.focusedEntry = vmState.openEntry;
      resolveTicket!({
        url: "/_meru/content/att_vm3?t=valid3",
        mime: "image/png",
        filename: "shot3.png",
        bytes: 300,
        previewMode: "image",
      });
      await p3;
      expect(vmState.modal).toBeNull();
      expect(toastMessages).toEqual([]);
    }

    // ---- P2-2: Preserve include_descendant_seabed=true across /_meru/file/:id bounce & OIDC return_to ----
    {
      const homeOidc = makeTempDir("meru-v090-p22-oidc-");
      const srvOidc = await startMindServer({
        homeDir: homeOidc,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
        oidc: {
          issuer: "https://idp.example.com",
          clientId: "meru-test-client",
          clientSecret: "meru-test-secret",
          trustIssuer: true,
        },
      });
      openServers.push(srvOidc);

      // Step 1 (no cookie, no b=1): bounce HTML preserves &include_descendant_seabed=true
      const bounceRes = await rawHttpRequest({
        url: `${srvOidc.url}/_meru/file/att_dive_test_1?include_descendant_seabed=true`,
      });
      expect(bounceRes.status).toBe(200);
      const bounceHtml = bounceRes.body.toString("utf8");
      expect(bounceHtml).toContain(
        "/_meru/file/att_dive_test_1?b=1&amp;include_descendant_seabed=true",
      );

      // Step 2 (no cookie, b=1, OIDC enabled): 302 Location preserves return_to with ?include_descendant_seabed=true
      const oidcRedirectRes = await rawHttpRequest({
        url: `${srvOidc.url}/_meru/file/att_dive_test_1?b=1&include_descendant_seabed=true`,
      });
      expect(oidcRedirectRes.status).toBe(302);
      const expectedReturnTo = encodeURIComponent(
        "/_meru/file/att_dive_test_1?include_descendant_seabed=true",
      );
      expect(String(oidcRedirectRes.headers.location)).toBe(
        `/_meru/oidc/login?return_to=${expectedReturnTo}`,
      );

      // Without include_descendant_seabed, neither bounce nor return_to adds the query param
      const plainBounce = await rawHttpRequest({
        url: `${srvOidc.url}/_meru/file/att_dive_test_1`,
      });
      expect(plainBounce.body.toString("utf8")).toContain(
        "/_meru/file/att_dive_test_1?b=1\"",
      );
      const plainOidc = await rawHttpRequest({
        url: `${srvOidc.url}/_meru/file/att_dive_test_1?b=1`,
      });
      expect(String(plainOidc.headers.location)).toBe(
        `/_meru/oidc/login?return_to=${encodeURIComponent("/_meru/file/att_dive_test_1")}`,
      );
    }
  });

  it("10. Blind QA Round 2 regressions (P0-1..2, P1-1..11, P2-1..2)", async () => {
    // ---- P0-1: Direct sync ledger writes with attachments rejected & verified promotion proof required ----
    {
      const homeP01 = makeTempDir("meru-v090-r2-p01-");
      const eng = await createMindEngine({ homeDir: homeP01, enableVector: false });
      try {
        const { org, rootRealm } = eng.ledger.createOrg({
          name: "P01Org",
          isPersonalRoot: true,
          policy: "tree",
        });
        const actor = { id: "alice", kind: "human" as const };
        const nowIso = new Date().toISOString();
        const futureIso = new Date(Date.now() + 3600_000).toISOString();
        const unpromotedId = "upl_r2_unpromoted_1";
        eng.db.insertPendingUpload({
          uploadId: unpromotedId,
          orgId: org.id,
          actorId: actor.id,
          boundRealmId: rootRealm.id,
          tmpKey: `tmp_${unpromotedId}`,
          storageKey: "blob_r2_missing_on_disk",
          filename: "ghost.pdf",
          mime: "application/pdf",
          expectedBytes: 42,
          declaredSha256: sha256Buf("ghost-bytes"),
          createdAt: nowIso,
          expiresAt: futureIso,
          consumedAt: null,
          consumedEntryId: null,
        });

        // Direct appendRecordSync with attachments MUST throw INVALID_INPUT
        expect(() =>
          eng.ledger.appendRecordSync({
            actor,
            viewerRealmId: rootRealm.id,
            targetRealmId: rootRealm.id,
            kind: "finding",
            title: "Sync bypass attempt",
            payload: { body: "Should never commit unpromoted blob" },
            attachments: [{ uploadId: unpromotedId, caption: "Ghost file" }],
          }),
        ).toThrow(/async appendRecord\/captureSeabed/i);

        // Direct captureSeabedSync with attachments MUST throw INVALID_INPUT
        expect(() =>
          eng.ledger.captureSeabedSync({
            actor,
            viewerRealmId: rootRealm.id,
            targetRealmId: rootRealm.id,
            kind: "artifact",
            text: "Sync seabed bypass attempt",
            attachments: [{ uploadId: unpromotedId, caption: "Ghost file" }],
          }),
        ).toThrow(/async appendRecord\/captureSeabed/i);

        // Async appendRecord without bytes uploaded MUST fail & never consume reservation
        await expect(
          eng.ledger.appendRecord({
            actor,
            viewerRealmId: rootRealm.id,
            targetRealmId: rootRealm.id,
            kind: "finding",
            title: "Async unuploaded attempt",
            payload: { body: "Still missing bytes" },
            attachments: [{ uploadId: unpromotedId, caption: "Ghost file" }],
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(eng.db.getPendingUpload(unpromotedId)?.consumedAt).toBeNull();
      } finally {
        await eng.close();
      }
    }

    // ---- P0-2 & P1-4: Zero pre-upload auto-idempotency oracle + auto-key post-GC replay + archived-realm replay ----
    {
      const homeP02 = makeTempDir("meru-v090-r2-p02-");
      const srv = await startMindServer({
        homeDir: homeP02,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const aliceTok = srv.createToken({
        actorId: "alice",
        actorKind: "human",
        boundRealmId: root.id,
      });
      const bobTok = srv.createToken({
        actorId: "bob",
        actorKind: "human",
        boundRealmId: root.id,
      });
      const aliceSurf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: aliceTok.token,
      });
      const bobSurf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: bobTok.token,
      });

      // 1. P0-2: Write & redact a record with attachment (no explicit idempotencyKey)
      const secretPayload = Buffer.from("TOP-SECRET-P02-FINGERPRINT-PAYLOAD");
      const secretSha = sha256Buf(secretPayload);
      const origUp = await aliceSurf.createUploadTicket({
        filename: "secret.txt",
        mime: "text/plain",
        bytes: secretPayload.byteLength,
        sha256: secretSha,
      });
      const putOrig = await rawHttpRequest({
        url: origUp.uploadUrl,
        method: "PUT",
        headers: origUp.headers,
        body: secretPayload,
      });
      expect(putOrig.status).toBe(200);

      const recRedacted = await aliceSurf.write({
        in: "/",
        kind: "finding",
        title: "P02 Fingerprint Title",
        body: "P02 Fingerprint Body",
        occurredAt: "2026-12-08T08:00:00Z",
        attachments: [{ uploadId: origUp.uploadId, caption: "Secret doc" }],
      });
      await srv.engine.ledger.redact({
        actor: { id: "alice", kind: "human" },
        viewerRealmId: root.id,
        entryId: recRedacted.record.id,
        reason: "withdraw secret fingerprint",
      });

      // Attacker creates unuploaded reservation with guessed blacklisted sha256 + matching title/body/occurredAt
      const probeUp = await bobSurf.createUploadTicket({
        filename: "secret.txt",
        mime: "text/plain",
        bytes: secretPayload.byteLength,
        sha256: secretSha,
      });
      const probeRes = await rawHttpRequest({
        url: `${srv.url}/v1/write`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${bobTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title: "P02 Fingerprint Title",
          body: "P02 Fingerprint Body",
          occurredAt: "2026-12-08T08:00:00Z",
          attachments: [{ uploadId: probeUp.uploadId, caption: "Secret doc" }],
        }),
      });
      expect(probeRes.status).toBe(404);
      expect(probeRes.body.toString("utf8")).not.toContain("redacted_blocklist");

      // Cross-actor replay of Alice's original uploadId MUST also never disclose redacted_blocklist
      const crossProbeRes = await rawHttpRequest({
        url: `${srv.url}/v1/write`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${bobTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title: "P02 Fingerprint Title",
          body: "P02 Fingerprint Body",
          occurredAt: "2026-12-08T08:00:00Z",
          attachments: [{ uploadId: origUp.uploadId, caption: "Secret doc" }],
        }),
      });
      expect(crossProbeRes.status).toBe(404);
      expect(crossProbeRes.body.toString("utf8")).not.toContain("redacted_blocklist");

      // Unuploaded reservation with explicit idempotencyKey of an existing record -> rejected with 400 invalid_input BEFORE replay
      const activeBytes = Buffer.from("ACTIVE-P02-EXPLICIT-KEY-CONTENT");
      const activeUp = await aliceSurf.createUploadTicket({
        filename: "active.txt",
        mime: "text/plain",
        bytes: activeBytes.byteLength,
        sha256: sha256Buf(activeBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: activeUp.uploadUrl,
            method: "PUT",
            headers: activeUp.headers,
            body: activeBytes,
          })
        ).status,
      ).toBe(200);
      await aliceSurf.write({
        in: "/",
        kind: "finding",
        title: "Active Explicit",
        body: "Body",
        idempotencyKey: "r2-explicit-probe-key",
        attachments: [{ uploadId: activeUp.uploadId, caption: "Active file" }],
      });
      const unuploadedProbe = await aliceSurf.createUploadTicket({
        filename: "active.txt",
        mime: "text/plain",
        bytes: activeBytes.byteLength,
        sha256: sha256Buf(activeBytes),
      });
      const explicitProbeRes = await rawHttpRequest({
        url: `${srv.url}/v1/write`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title: "Active Explicit",
          body: "Body",
          idempotencyKey: "r2-explicit-probe-key",
          attachments: [{ uploadId: unuploadedProbe.uploadId, caption: "Active file" }],
        }),
      });
      expect(explicitProbeRes.status).toBe(400);
      expect(explicitProbeRes.body.toString("utf8")).toContain("Uploaded file not found");

      // 2. P1-4 (Part 1): Auto-key exact replay with fixed occurredAt + original uploadId succeeds AFTER pending_uploads GC!
      const gcBytes = Buffer.from("POST-GC-AUTO-REPLAY-BYTES");
      const gcUp = await aliceSurf.createUploadTicket({
        filename: "gc-auto.txt",
        mime: "text/plain",
        bytes: gcBytes.byteLength,
        sha256: sha256Buf(gcBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: gcUp.uploadUrl,
            method: "PUT",
            headers: gcUp.headers,
            body: gcBytes,
          })
        ).status,
      ).toBe(200);
      const autoCreated = await aliceSurf.write({
        in: "/",
        kind: "finding",
        title: "Auto GC Replay Title",
        body: "Auto GC Replay Body",
        occurredAt: "2026-12-08T09:00:00Z",
        attachments: [{ uploadId: gcUp.uploadId, caption: "GC replay doc" }],
      });
      await sweepAttachments(
        srv.engine.db,
        srv.engine.attachmentStorage,
        Date.now() + 25 * 60 * 60 * 1000,
      );
      expect(srv.engine.db.getPendingUpload(gcUp.uploadId)).toBeNull();
      const autoReplayed = await aliceSurf.write({
        in: "/",
        kind: "finding",
        title: "Auto GC Replay Title",
        body: "Auto GC Replay Body",
        occurredAt: "2026-12-08T09:00:00Z",
        attachments: [{ uploadId: gcUp.uploadId, caption: "GC replay doc" }],
      });
      expect(autoReplayed.record.id).toBe(autoCreated.record.id);

      // 3. P1-4 (Part 2): Explicit-key replay succeeds AFTER realm archival (both record and seabed)!
      const archRealm = srv.engine.ledger.createRealm({
        orgId: srv.orgId,
        parentId: root.id,
        slug: "arch-replay",
        name: "Archive Replay Realm",
        actor: { id: "alice", kind: "human" },
      });
      const archTok = srv.createToken({
        actorId: "alice",
        actorKind: "human",
        boundRealmId: archRealm.id,
      });
      const archSurf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: archTok.token,
      });
      const archBytes = Buffer.from("ARCHIVED-REALM-REPLAY-BYTES");
      const archUpRec = await archSurf.createUploadTicket({
        filename: "arch-rec.txt",
        mime: "text/plain",
        bytes: archBytes.byteLength,
        sha256: sha256Buf(archBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: archUpRec.uploadUrl,
            method: "PUT",
            headers: archUpRec.headers,
            body: archBytes,
          })
        ).status,
      ).toBe(200);
      const archRec = await archSurf.write({
        in: "/arch-replay",
        kind: "finding",
        title: "Pre-archive record",
        body: "Committed before archive",
        idempotencyKey: "r2-arch-rec-key",
        attachments: [{ uploadId: archUpRec.uploadId, caption: "Archived rec doc" }],
      });
      const archUpSea = await archSurf.createUploadTicket({
        filename: "arch-sea.txt",
        mime: "text/plain",
        bytes: archBytes.byteLength,
        sha256: sha256Buf(archBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: archUpSea.uploadUrl,
            method: "PUT",
            headers: archUpSea.headers,
            body: archBytes,
          })
        ).status,
      ).toBe(200);
      const archSea = await archSurf.rawAdd({
        in: "/arch-replay",
        kind: "artifact",
        text: "Pre-archive seabed",
        idempotencyKey: "r2-arch-sea-key",
        attachments: [{ uploadId: archUpSea.uploadId, caption: "Archived sea doc" }],
      });

      // Archive the realm
      srv.engine.ledger.archiveRealm({
        actor: { id: "alice", kind: "human" },
        orgId: srv.orgId,
        realmId: archRealm.id,
      });

      // Exact replay on archived realm MUST succeed for BOTH record and seabed
      const archRecReplay = await archSurf.write({
        in: "/arch-replay",
        kind: "finding",
        title: "Pre-archive record",
        body: "Committed before archive",
        idempotencyKey: "r2-arch-rec-key",
        attachments: [{ uploadId: archUpRec.uploadId, caption: "Archived rec doc" }],
      });
      expect(archRecReplay.record.id).toBe(archRec.record.id);

      const archSeaReplay = await archSurf.rawAdd({
        in: "/arch-replay",
        kind: "artifact",
        text: "Pre-archive seabed",
        idempotencyKey: "r2-arch-sea-key",
        attachments: [{ uploadId: archUpSea.uploadId, caption: "Archived sea doc" }],
      });
      expect(archSeaReplay.id).toBe(archSea.id);

      // New write (fresh key) on archived realm MUST still fail with archive freeze ACCESS_DENIED
      const archUpNew = await archSurf.createUploadTicket({
        filename: "arch-new.txt",
        mime: "text/plain",
        bytes: archBytes.byteLength,
        sha256: sha256Buf(archBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: archUpNew.uploadUrl,
            method: "PUT",
            headers: archUpNew.headers,
            body: archBytes,
          })
        ).status,
      ).toBe(200);
      await expect(
        archSurf.write({
          in: "/arch-replay",
          kind: "finding",
          title: "New write on archived",
          body: "Should fail",
          idempotencyKey: "r2-arch-new-key",
          attachments: [{ uploadId: archUpNew.uploadId, caption: "Blocked" }],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }

    // ---- P1-1: Logical revocation race check immediately before writeHead ----
    {
      const dirP11 = makeTempDir("meru-v090-r2-p11-");
      const key = crypto.randomBytes(32);
      const adapter = new LocalSignedAttachmentAdapter({
        rootDir: dirP11,
        signingKey: key,
      });
      const blobBytes = Buffer.from("REVOCATION-RACE-SECRET-BYTES");
      fs.writeFileSync(path.join(dirP11, "blobs", "blob_race_1"), blobBytes);
      const signedUrl = adapter.signDownload({
        key: "blob_race_1",
        attId: "att_race_1",
        filename: "secret.txt",
        mime: "text/plain",
        channel: "file",
        previewMode: "download",
        bytes: blobBytes.byteLength,
        ttlSec: 300,
      });
      const ticket = new URL(signedUrl, "http://localhost").searchParams.get("t")!;

      let revokeChecks = 0;
      const raceSrv = http.createServer(async (req, res) => {
        await adapter.handleContentGet(req, res, "att_race_1", ticket, null, {
          // Simulate redaction committing AFTER open()+stat() right before writeHead():
          // call #1 (fast-path pre-open) -> false, call #2 (authoritative pre-writeHead) -> true!
          isAttachmentRevoked: () => {
            revokeChecks += 1;
            return revokeChecks >= 2;
          },
        });
      });
      await new Promise<void>((resolve) => raceSrv.listen(0, "127.0.0.1", resolve));
      const port = (raceSrv.address() as { port: number }).port;
      try {
        const res = await rawHttpRequest({
          url: `http://127.0.0.1:${port}/_meru/content/att_race_1?t=${encodeURIComponent(ticket)}`,
        });
        expect(revokeChecks).toBe(2);
        expect(res.status).toBe(404);
        expect(res.body.toString("utf8")).not.toContain("REVOCATION-RACE-SECRET-BYTES");
        assertMandatoryContentSecurityHeaders(res.headers, {
          expectAllowScripts: false,
        });
      } finally {
        await new Promise<void>((resolve) => raceSrv.close(() => resolve()));
      }
    }

    // ---- P1-2: Concurrent promote() race safety (zero false 404) ----
    {
      const dirP12 = makeTempDir("meru-v090-r2-p12-");
      const adapter = new LocalSignedAttachmentAdapter({ rootDir: dirP12 });
      const data = Buffer.from("CONCURRENT-PROMOTE-PAYLOAD");
      fs.writeFileSync(path.join(dirP12, "tmp", "tmp_race_1"), data);

      // Fire 8 concurrent promotes for the exact same (tmpKey, finalKey)
      await Promise.all(
        Array.from({ length: 8 }, () =>
          adapter.promote({
            tmpKey: "tmp_race_1",
            finalKey: "blob_race_promoted",
            expectBytes: data.byteLength,
          }),
        ),
      );
      expect(adapter.hasCommittedObject("blob_race_promoted", data.byteLength)).toBe(true);

      // Deterministic interleaving: simulate tmp->final rename happening strictly between stat(final) and stat(tmp)
      fs.writeFileSync(path.join(dirP12, "tmp", "tmp_race_2"), data);
      const origStat = fs.promises.stat.bind(fs.promises);
      let sawFinalMissing = false;
      const statSpy = vi.spyOn(fs.promises, "stat").mockImplementation(async (p, opts) => {
        const s = String(p);
        if (s.endsWith("blob_race_promoted_2") && !sawFinalMissing) {
          sawFinalMissing = true;
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          // Move tmp -> final right after final check returns ENOENT, BEFORE tmp check runs!
          fs.renameSync(
            path.join(dirP12, "tmp", "tmp_race_2"),
            path.join(dirP12, "blobs", "blob_race_promoted_2"),
          );
          throw err;
        }
        return origStat(p, opts as never);
      });
      try {
        await expect(
          adapter.promote({
            tmpKey: "tmp_race_2",
            finalKey: "blob_race_promoted_2",
            expectBytes: data.byteLength,
          }),
        ).resolves.toBeUndefined();
      } finally {
        statSpy.mockRestore();
      }
    }

    // ---- P1-3: Durable post-promotion PUT single-use across fresh adapter instance (zero evictable memory) ----
    {
      const dirP13 = makeTempDir("meru-v090-r2-p13-");
      const signingKey = crypto.randomBytes(32);
      const adapter1 = new LocalSignedAttachmentAdapter({
        rootDir: dirP13,
        signingKey,
      });
      const payload = Buffer.from("DURABLE-SINGLE-USE-PUT");
      const target = adapter1.signUpload({
        uploadId: "upl_durable_1",
        tmpKey: "tmp_upl_durable_1",
        storageKey: "blob_durable_1",
        bytes: payload.byteLength,
        mime: "text/plain",
        sha256: sha256Buf(payload),
        ttlSec: 900,
      });
      const ticket = new URL(target.url, "http://localhost").searchParams.get("t")!;

      let activeAdapter = adapter1;
      const putSrv = http.createServer(async (req, res) => {
        await activeAdapter.handleContentPut(req, res, "upl_durable_1", ticket, null);
      });
      await new Promise<void>((resolve) => putSrv.listen(0, "127.0.0.1", resolve));
      const port = (putSrv.address() as { port: number }).port;
      try {
        const put1 = await rawHttpRequest({
          url: `http://127.0.0.1:${port}/_meru/content/upl_durable_1?t=${encodeURIComponent(ticket)}`,
          method: "PUT",
          headers: target.headers,
          body: payload,
        });
        expect(put1.status).toBe(200);

        // Promote tmp -> blobs (removes tmp file!)
        await adapter1.promote({
          tmpKey: "tmp_upl_durable_1",
          finalKey: "blob_durable_1",
          expectBytes: payload.byteLength,
        });

        // Swap in a brand-new adapter instance (simulating complete memory eviction / restart)
        activeAdapter = new LocalSignedAttachmentAdapter({
          rootDir: dirP13,
          signingKey,
        });
        const put2 = await rawHttpRequest({
          url: `http://127.0.0.1:${port}/_meru/content/upl_durable_1?t=${encodeURIComponent(ticket)}`,
          method: "PUT",
          headers: target.headers,
          body: payload,
        });
        expect(put2.status).toBe(409);
      } finally {
        await new Promise<void>((resolve) => putSrv.close(() => resolve()));
      }
    }

    // ---- P1-5: Repeated explicit-key retries clean up redundant uploads & never exhaust 20-file actor quota ----
    {
      const homeP15 = makeTempDir("meru-v090-r2-p15-");
      const srv = await startMindServer({
        homeDir: homeP15,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "retry-bot",
        actorKind: "agent",
        boundRealmId: root.id,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });

      const retryPayload = Buffer.from("REPEATED-RETRY-CLEANUP-BYTES");
      const retrySha = sha256Buf(retryPayload);
      let firstRecId: string | null = null;
      let firstSeaId: string | null = null;

      // 22 retries (> 20 actor pending quota) for record write + 22 retries for raw add!
      for (let i = 0; i < 22; i += 1) {
        const upR = await surf.createUploadTicket({
          filename: "retry.txt",
          mime: "text/plain",
          bytes: retryPayload.byteLength,
          sha256: retrySha,
        });
        expect(
          (
            await rawHttpRequest({
              url: upR.uploadUrl,
              method: "PUT",
              headers: upR.headers,
              body: retryPayload,
            })
          ).status,
        ).toBe(200);
        const w = await surf.write({
          in: "/",
          kind: "finding",
          title: "Retry Quota Check",
          body: "Should clean up retry uploads",
          idempotencyKey: "r2-retry-quota-rec",
          attachments: [{ uploadId: upR.uploadId, caption: "Retry file" }],
        });
        if (firstRecId === null) firstRecId = w.record.id;
        expect(w.record.id).toBe(firstRecId);

        const upS = await surf.createUploadTicket({
          filename: "retry-sea.txt",
          mime: "text/plain",
          bytes: retryPayload.byteLength,
          sha256: retrySha,
        });
        expect(
          (
            await rawHttpRequest({
              url: upS.uploadUrl,
              method: "PUT",
              headers: upS.headers,
              body: retryPayload,
            })
          ).status,
        ).toBe(200);
        const s = await surf.rawAdd({
          in: "/",
          kind: "artifact",
          text: "Retry Quota Seabed",
          idempotencyKey: "r2-retry-quota-sea",
          attachments: [{ uploadId: upS.uploadId, caption: "Retry sea file" }],
        });
        if (firstSeaId === null) firstSeaId = s.id;
        expect(s.id).toBe(firstSeaId);
      }

      const stats = srv.engine.db.getActorUnconsumedUploadStats(
        srv.orgId,
        "retry-bot",
        new Date().toISOString(),
      );
      expect(stats.count).toBe(0);
      expect(fs.readdirSync(path.join(homeP15, "attachments", "tmp"))).toEqual([]);
      // Only the 2 committed blobs (1 for record, 1 for seabed) remain on disk
      expect(fs.readdirSync(path.join(homeP15, "attachments", "blobs")).length).toBe(2);
    }

    // ---- P1-6: Failed redaction purges do NOT starve later redactions in sweepAttachments ----
    {
      const homeP16 = makeTempDir("meru-v090-r2-p16-");
      const eng = await createMindEngine({ homeDir: homeP16, enableVector: false });
      try {
        const { org, rootRealm } = eng.ledger.createOrg({
          name: "P16Org",
          isPersonalRoot: true,
          policy: "tree",
        });
        const baseMs = Date.parse("2026-12-08T10:00:00Z");
        for (let i = 1; i <= 4; i += 1) {
          eng.db.insertEntryBlob({
            id: `att_p16_${i}`,
            orgId: org.id,
            entryId: `rec_p16_${i}`,
            ordinal: 0,
            storageKey: `blob_p16_${i}`,
            filename: "[REDACTED]",
            mime: "text/plain",
            channel: "file",
            bytes: 10,
            sha256: sha256Buf(`p16-${i}`),
            companionText: "[REDACTED]",
            createdBy: "alice",
            createdAt: new Date(baseMs).toISOString(),
            redactedAt: new Date(baseMs + i * 1000).toISOString(),
            purgedAt: null,
          });
        }
        const failKeys = new Set(["blob_p16_1", "blob_p16_2"]);
        const stubStorage: AttachmentStoragePort = {
          kind: "local",
          signUpload: () => ({ method: "PUT", url: "", headers: {} }),
          promote: async () => {},
          signDownload: () => "",
          delete: async (k) => !failKeys.has(k),
          sweepTmp: async () => 0,
          directOrigins: () => [],
        };
        const summary = await sweepAttachments(
          eng.db,
          stubStorage,
          baseMs + 60_000,
          { batchLimit: 2 },
        );
        expect(summary.redactedFailed).toBe(2);
        expect(summary.redactedPurged).toBe(2);
        expect(eng.db.getEntryBlobById("att_p16_1")?.purgedAt).toBeNull();
        expect(eng.db.getEntryBlobById("att_p16_2")?.purgedAt).toBeNull();
        expect(eng.db.getEntryBlobById("att_p16_3")?.purgedAt).not.toBeNull();
        expect(eng.db.getEntryBlobById("att_p16_4")?.purgedAt).not.toBeNull();
      } finally {
        await eng.close();
      }
    }

    // ---- P1-7 & P1-8 & P2-1: Split-host WS rejection, paired sandboxAllowed+CSP, and malformed /_meru/content URL headers ----
    {
      // P1-8(a): Non-loopback with contentBaseUrl ONLY (NO publicBaseUrl) -> fail-closed sandboxAllowed === false!
      const homeNoPub = makeTempDir("meru-v090-r2-p18-nopub-");
      const srvNoPub = await startMindServer({
        homeDir: homeNoPub,
        host: "0.0.0.0",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
        contentBaseUrl: "https://content.example.com",
      });
      openServers.push(srvNoPub);
      expect(srvNoPub.sandboxAllowed).toBe(false);

      // P1-8(b): Non-loopback with BOTH publicBaseUrl and distinct contentBaseUrl -> sandboxAllowed === true + frame-ancestors <appOrigin>!
      const homePair = makeTempDir("meru-v090-r2-p18-pair-");
      const srvPair = await startMindServer({
        homeDir: homePair,
        host: "0.0.0.0",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: "https://mind.example.com",
        contentBaseUrl: "https://content.example.com",
      });
      openServers.push(srvPair);
      expect(srvPair.sandboxAllowed).toBe(true);
      const pairBase = `http://127.0.0.1:${srvPair.port}`;
      const pairRoot = srvPair.engine.db.getRealmByPath(srvPair.orgId, "/")!;
      const pairTok = srvPair.createToken({
        actorId: "pair-user",
        actorKind: "human",
        boundRealmId: pairRoot.id,
      });
      const pairSurf = await RemoteMindSurface.connect({
        baseUrl: pairBase,
        token: pairTok.token,
      });
      const htmlBuf = Buffer.from("<!doctype html><html><body>pair</body></html>");
      const pairUp = await pairSurf.createUploadTicket({
        filename: "pair.html",
        mime: "text/html",
        bytes: htmlBuf.byteLength,
        sha256: sha256Buf(htmlBuf),
      });
      const pairPutUrl = pairUp.uploadUrl.replace("https://content.example.com", pairBase);
      expect(
        (
          await rawHttpRequest({
            url: pairPutUrl,
            method: "PUT",
            headers: { Host: "content.example.com", ...pairUp.headers },
            body: htmlBuf,
          })
        ).status,
      ).toBe(200);
      const pairRec = await pairSurf.write({
        in: "/",
        kind: "finding",
        title: "Pair HTML",
        body: "Paired origin test",
        attachments: [{ uploadId: pairUp.uploadId, caption: "HTML doc" }],
      });
      const pairAtt = srvPair.engine.db.listEntryBlobsByEntryId(pairRec.record.id)[0]!;
      const pairDl = await pairSurf.getAttachmentDownloadTicket(pairAtt.id);
      expect(pairDl.previewMode).toBe("html-sandbox");
      const pairGetRes = await rawHttpRequest({
        url: pairDl.url.replace("https://content.example.com", pairBase),
        headers: { Host: "content.example.com" },
      });
      expect(pairGetRes.status).toBe(200);
      expect(String(pairGetRes.headers["content-security-policy"])).toContain(
        "frame-ancestors https://mind.example.com",
      );
      expect(String(pairGetRes.headers["content-security-policy"])).not.toContain(
        "frame-ancestors 'self'",
      );

      // P1-7: WebSocket upgrade to /v1/ws on content host MUST be rejected with 404!
      const wsResp = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: srvPair.port }, () => {
          const key = crypto.randomBytes(16).toString("base64");
          sock.write(
            [
              "GET /v1/ws HTTP/1.1",
              "Host: content.example.com",
              "Origin: https://content.example.com",
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Key: ${key}`,
              "Sec-WebSocket-Version: 13",
              "\r\n",
            ].join("\r\n"),
          );
        });
        let raw = "";
        sock.on("data", (d) => {
          raw += d.toString("utf8");
        });
        sock.on("end", () => resolve(raw));
        sock.on("error", reject);
      });
      expect(wsResp.startsWith("HTTP/1.1 404 Not Found")).toBe(true);

      // P2-1: Malformed URL targeting /_meru/content/* returns 400 WITH mandatory sandbox CSP & Referrer-Policy!
      const malformedResp = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: srvPair.port }, () => {
          sock.write(
            "GET http://[bad/_meru/content/att_x?t=1 HTTP/1.1\r\nHost: content.example.com\r\nConnection: close\r\n\r\n",
          );
        });
        let raw = "";
        sock.on("data", (d) => {
          raw += d.toString("utf8");
        });
        sock.on("end", () => resolve(raw));
        sock.on("error", reject);
      });
      expect(malformedResp.startsWith("HTTP/1.1 400")).toBe(true);
      const lowerMalformed = malformedResp.toLowerCase();
      expect(lowerMalformed).toContain("content-security-policy: sandbox;");
      expect(lowerMalformed).toContain("x-content-type-options: nosniff");
      expect(lowerMalformed).toContain("referrer-policy: no-referrer");
    }

    // ---- P1-11: Truncated stored blob rejected with 500 + sandbox headers & CLI --out refuses truncated download ----
    {
      const homeP111 = makeTempDir("meru-v090-r2-p111-");
      const srv = await startMindServer({
        homeDir: homeP111,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "dl-check",
        actorKind: "human",
        boundRealmId: root.id,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });
      const fullBytes = Buffer.from("0123456789-EXACT-25-BYTES");
      const up = await surf.createUploadTicket({
        filename: "exact.bin",
        mime: "application/octet-stream",
        bytes: fullBytes.byteLength,
        sha256: sha256Buf(fullBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: up.uploadUrl,
            method: "PUT",
            headers: up.headers,
            body: fullBytes,
          })
        ).status,
      ).toBe(200);
      const rec = await surf.write({
        in: "/",
        kind: "finding",
        title: "Exact size check",
        body: "Test truncation detection",
        attachments: [{ uploadId: up.uploadId, caption: "Exact binary" }],
      });
      const att = srv.engine.db.listEntryBlobsByEntryId(rec.record.id)[0]!;
      const dlTicket = await surf.getAttachmentDownloadTicket(att.id);

      // Truncate committed blob on disk by 5 bytes
      const blobOnDisk = path.join(homeP111, "attachments", "blobs", att.storageKey);
      fs.truncateSync(blobOnDisk, fullBytes.byteLength - 5);

      // Server GET MUST return 500 + mandatory sandbox headers!
      const truncGet = await rawHttpRequest({ url: dlTicket.url });
      expect(truncGet.status).toBe(500);
      expect(truncGet.body.toString("utf8")).toContain("Attachment byte length mismatch");
      assertMandatoryContentSecurityHeaders(truncGet.headers, {
        expectAllowScripts: false,
      });

      // CLI streamUrlGetToOutputFile against a server returning fewer bytes than expectedBytes MUST fail without publishing outPath!
      const truncSrv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end("short");
      });
      await new Promise<void>((resolve) => truncSrv.listen(0, "127.0.0.1", resolve));
      const truncPort = (truncSrv.address() as { port: number }).port;
      const outDir = makeTempDir("meru-v090-r2-out-");
      const truncOut = path.join(outDir, "never-publish.bin");
      try {
        await expect(
          streamUrlGetToOutputFile({
            url: `http://127.0.0.1:${truncPort}/file`,
            outPath: truncOut,
            force: false,
            expectedBytes: 25,
          }),
        ).rejects.toMatchObject({ code: "INVALID_INPUT" });
        expect(fs.existsSync(truncOut)).toBe(false);
        expect(fs.readdirSync(outDir)).toEqual([]);
      } finally {
        await new Promise<void>((resolve) => truncSrv.close(() => resolve()));
      }
    }

    // ---- P1-9 & P1-10: Studio dive propagation + focusedEntry WS redaction revalidation ----
    {
      // P1-9(a): client.js `attachments.ticket` and `show` propagate include_descendant_seabed=true
      const recordedUrls: string[] = [];
      const clientFn = new Function(
        "fetch",
        "window",
        "EventSource",
        "WebSocket",
        "HTMLElement",
        "customElements",
        "document",
        "sessionStorage",
        `${CLIENT_JS_SOURCE.replace(/^export\s+/gm, "")}; return { createMindClient };`,
      );
      const mockFetch = async (url: string) => {
        recordedUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          json: async () => ({ ok: true }),
          text: async () => "{}",
        };
      };
      const { createMindClient } = clientFn(
        mockFetch,
        { location: { origin: "http://127.0.0.1:9999", protocol: "http:", host: "127.0.0.1:9999" } },
        undefined,
        undefined,
        class {},
        { get: () => null, define: () => {} },
        {},
        { getItem: () => null, setItem: () => {} },
      ) as {
        createMindClient: (opts: { baseUrl: string }) => {
          show: (ref: string, params?: Record<string, unknown>) => Promise<unknown>;
          attachments: { ticket: (id: string, opts?: Record<string, unknown>) => Promise<unknown> };
        };
      };
      const cli = createMindClient({ baseUrl: "" });
      await cli.show("sea_dive_1", { full: true, includeDescendantSeabed: true });
      await cli.attachments.ticket("att_dive_1", { includeDescendantSeabed: true });
      await cli.attachments.ticket("att_plain_1");
      expect(recordedUrls[0]).toContain("/v1/show?");
      expect(recordedUrls[0]).toContain("include_descendant_seabed=true");
      expect(new URL(recordedUrls[1]!).pathname + new URL(recordedUrls[1]!).search).toBe(
        "/v1/attachments/att_dive_1/ticket?include_descendant_seabed=true",
      );
      expect(new URL(recordedUrls[2]!).pathname + new URL(recordedUrls[2]!).search).toBe(
        "/v1/attachments/att_plain_1/ticket",
      );

      // P1-9(b) & P1-10: Execute Studio app.js helpers in isolated VM
      const appJsSrc = fs.readFileSync(
        path.resolve("src/ui/shell/app.js"),
        "utf8",
      );
      const extractFn = (name: string) => {
        const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
        const m = re.exec(appJsSrc);
        if (!m) throw new Error(`Function ${name} not found in app.js`);
        const start = m.index;
        let parenDepth = 0;
        let i = appJsSrc.indexOf("(", start);
        for (; i < appJsSrc.length; i += 1) {
          if (appJsSrc[i] === "(") parenDepth += 1;
          else if (appJsSrc[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) break;
          }
        }
        let depth = 0;
        i = appJsSrc.indexOf("{", i);
        for (; i < appJsSrc.length; i += 1) {
          if (appJsSrc[i] === "{") depth += 1;
          else if (appJsSrc[i] === "}") {
            depth -= 1;
            if (depth === 0) return appJsSrc.slice(start, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };

      const ticketCalls: Array<{ id: string; opts: unknown }> = [];
      const showCalls: Array<{ ref: string; params: unknown }> = [];
      let nextShowResponse: Record<string, unknown> | Error = {
        refType: "entry",
        content: "descendant seabed content",
        attachments: [{ id: "att_dive_2", filename: "log.txt", mime: "text/plain", bytes: 12, caption: "log", previewMode: "download" }],
        entry: {
          kind: "seabed",
          realmPath: "/child",
          objectIds: [],
          objectRefs: [],
          resourceTags: [],
          seabed: { id: "sea_dive_2", kind: "artifact", status: "evidence", redactedAt: null },
        },
      };
      let closeModalCount = 0;
      let renderCount = 0;
      const vmState: Record<string, unknown> = {
        attachmentTicketSeq: 0,
        attachmentLoadingIds: new Set<string>(),
        attachmentPreview: { entryId: "sea_dive_2" },
        modal: "attachment-preview",
        openEntry: null,
        focusedEntry: null,
        focusedEntryId: null,
        selectedChain: null,
        serverChangeGen: 1,
        focusedRevalidateSeq: 0,
      };
      const vmClient = {
        show: async (ref: string, params: unknown) => {
          showCalls.push({ ref, params });
          if (nextShowResponse instanceof Error) throw nextShowResponse;
          return nextShowResponse;
        },
        chain: async () => null,
        attachments: {
          ticket: async (id: string, opts: unknown) => {
            ticketCalls.push({ id, opts });
            return {
              url: "/_meru/content/" + id + "?t=ok",
              mime: "text/plain",
              filename: "log.txt",
              bytes: 12,
              previewMode: "download",
            };
          },
        },
      };
      const vmRunner = new Function(
        "state",
        "client",
        "closeModal",
        "closePopover",
        "renderModalLayer",
        "render",
        "showToast",
        "st",
        "isSafeAttachmentUrl",
        "triggerAttachmentDownload",
        "entryObjectLinkSignature",
        "entryAttachmentsSignature",
        "document",
        "requestAnimationFrame",
        [
          extractFn("invalidateAttachmentPreview"),
          extractFn("closeAttachmentPreviewIfStale"),
          extractFn("requestAttachmentTicket"),
          extractFn("openAttachmentByClick"),
          extractFn("fetchFlatEntry"),
          extractFn("revalidateFocusedEntryOnWsChange"),
          "return { fetchFlatEntry, openAttachmentByClick, revalidateFocusedEntryOnWsChange };",
        ].join("\n"),
      );
      const {
        fetchFlatEntry: vmFetchFlat,
        openAttachmentByClick: vmOpenAtt,
        revalidateFocusedEntryOnWsChange: vmRevalFocused,
      } = vmRunner(
        vmState,
        vmClient,
        () => {
          closeModalCount += 1;
          vmState.modal = null;
          vmState.attachmentPreview = null;
        },
        () => {},
        () => {},
        () => {
          renderCount += 1;
        },
        () => {},
        (k: string) => k,
        (u: string) => typeof u === "string" && u.startsWith("/_meru/content/"),
        () => {},
        () => "",
        (e: { attachments?: Array<{ id: string }> }) =>
          (e?.attachments ?? []).map((a) => a.id).join(","),
        { querySelectorAll: () => [], activeElement: null },
        () => {},
      ) as {
        fetchFlatEntry: (id: string, opts?: Record<string, unknown>) => Promise<{ flat: Record<string, unknown> }>;
        openAttachmentByClick: (att: Record<string, unknown>, entryId: string) => Promise<void>;
        revalidateFocusedEntryOnWsChange: (id: string) => Promise<void>;
      };

      // P1-9: fetchFlatEntry carries include_descendant_seabed=true AND preserves flag onto flat -> openAttachmentByClick passes it to attachments.ticket!
      const fetchedDive = await vmFetchFlat("sea_dive_2", { includeDescendantSeabed: true });
      expect(showCalls[0]!.params).toEqual({ full: true, include_descendant_seabed: "true" });
      expect(fetchedDive.flat.includeDescendantSeabed).toBe(true);
      vmState.focusedEntry = fetchedDive.flat;
      vmState.focusedEntryId = "sea_dive_2";
      await vmOpenAtt({ id: "att_dive_2", filename: "log.txt", mime: "text/plain", bytes: 12 }, "sea_dive_2");
      expect(ticketCalls[0]).toEqual({
        id: "att_dive_2",
        opts: { includeDescendantSeabed: true },
      });

      // P1-10: WS redaction while reader is closed (openEntry === null, focusedEntry active) strips attachments & closes modal!
      vmState.modal = "attachment-preview";
      vmState.attachmentPreview = { entryId: "sea_dive_2" };
      nextShowResponse = {
        refType: "entry",
        content: "[REDACTED]",
        attachments: [],
        entry: {
          kind: "seabed",
          realmPath: "/child",
          objectIds: [],
          objectRefs: [],
          resourceTags: [],
          seabed: {
            id: "sea_dive_2",
            kind: "artifact",
            status: "retracted",
            redactedAt: "2026-12-08T12:00:00Z",
          },
        },
      };
      await vmRevalFocused("sea_dive_2");
      expect(closeModalCount).toBe(1);
      expect(vmState.modal).toBeNull();
      expect((vmState.focusedEntry as { attachments: unknown[]; redactedAt: string }).attachments).toEqual([]);
      expect((vmState.focusedEntry as { redactedAt: string }).redactedAt).toBe("2026-12-08T12:00:00Z");
      expect(renderCount).toBeGreaterThan(0);

      // P1-10: 404 on focusedEntry revalidation clears focusedEntry cleanly!
      const err404 = Object.assign(new Error("Not found"), { status: 404 });
      nextShowResponse = err404;
      await vmRevalFocused("sea_dive_2");
      expect(vmState.focusedEntry).toBeNull();
      expect(vmState.focusedEntryId).toBeNull();
    }

    // ---- P2-2: whoami reports files: 0 when FrozenDriveAdapter is active despite legacy drive_files rows ----
    {
      const homeP22 = makeTempDir("meru-v090-r2-p22-");
      const srv = await startMindServer({
        homeDir: homeP22,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      srv.engine.db.upsertDriveFileMeta({
        realmId: root.id,
        relPath: "legacy-notes.md",
        sha256: sha256Buf("legacy drive content"),
        version: 1,
        updatedBy: "alice",
        updatedAt: new Date().toISOString(),
      });
      // Confirm legacy row exists in SQLite
      expect(srv.engine.db.listDriveFilesMeta([root.id]).length).toBe(1);
      const tok = srv.createToken({
        actorId: "alice",
        actorKind: "human",
        boundRealmId: root.id,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });
      const who = await surf.whoami();
      expect(who.corpus.files).toBe(0);
    }
  });

  it("11. Studio topbar scope breadcrumb renders clickable visible realm segments and omits buttons for invisible ancestors", () => {
    const shellJs = fs.readFileSync(
      path.resolve("src/ui/shell/app.js"),
      "utf8",
    );
    const fnStart = shellJs.indexOf("function buildTopbarScopeCrumb()");
    const fnEnd = shellJs.indexOf("function buildTopbar()", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const fnSource = shellJs.slice(fnStart, fnEnd);

    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<() => void>>();
      const classes = new Set<string>();
      const el = {
        tagName: tag.toUpperCase(),
        type: "",
        title: "",
        textContent: "",
        dataset: {} as Record<string, string>,
        children: [] as unknown[],
        get className() {
          return Array.from(classes).join(" ");
        },
        set className(v: string) {
          classes.clear();
          for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
        },
        classList: {
          add: (...cs: string[]) => cs.forEach((c) => classes.add(c)),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        appendChild: (child: unknown) => {
          el.children.push(child);
          return child;
        },
        addEventListener: (ev: string, fn: () => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        click: () => {
          for (const fn of listeners.get("click") ?? []) fn();
        },
      };
      return el;
    };

    const selectedRealms: string[] = [];
    const vmState = {
      realms: [
        { path: "/" },
        { path: "/ops" },
        { path: "/ops/billing" },
      ],
      activeRealmPath: "/ops/billing",
      openEntry: null as unknown,
      selectedObject: null as unknown,
      actorActivity: { open: false },
      canvasSearch: { active: false },
    };
    const sandbox = {
      document: { createElement: makeEl },
      state: vmState,
      getOrgName: () => "Acme",
      st: (k: string) => (k === "rootRealm" ? "Root" : k),
      selectRealm: (p: string) => {
        selectedRealms.push(p);
      },
    };
    const buildCrumb = vm.runInNewContext(
      `${fnSource}\nbuildTopbarScopeCrumb;`,
      sandbox,
    ) as () => ReturnType<typeof makeEl>;

    // 1. Nested visible path /ops/billing -> 3 clickable buttons (/, /ops, /ops/billing)
    const nav1 = buildCrumb();
    const btns1 = (nav1.children as Array<ReturnType<typeof makeEl>>).filter(
      (c) => c.tagName === "BUTTON",
    );
    expect(btns1.map((b) => [b.textContent, b.dataset.realmPath])).toEqual([
      ["Acme", "/"],
      ["ops", "/ops"],
      ["billing", "/ops/billing"],
    ]);
    expect(btns1[2]!.getAttribute("aria-current")).toBe("page");
    btns1[1]!.click();
    btns1[0]!.click();
    expect(selectedRealms).toEqual(["/ops", "/"]);

    // 2. Scoped token where / and /ops are invisible -> only /ops/billing is clickable (zero-oracle)
    vmState.realms = [{ path: "/ops/billing" }];
    vmState.openEntry = { id: "rec_1" };
    const nav2 = buildCrumb();
    const btns2 = (nav2.children as Array<ReturnType<typeof makeEl>>).filter(
      (c) => c.tagName === "BUTTON",
    );
    const texts2 = (nav2.children as Array<ReturnType<typeof makeEl>>).filter(
      (c) => c.className.includes("scope-crumb-text"),
    );
    expect(btns2.map((b) => [b.textContent, b.dataset.realmPath])).toEqual([
      ["billing", "/ops/billing"],
    ]);
    expect(btns2[0]!.getAttribute("aria-current")).toBeNull();
    expect(texts2.map((t) => t.textContent)).toEqual(["Acme", "ops"]);

    // 3. Root realm "/" -> single clickable button ("Root" -> "/") and plain-text org name (no duplicate "/" tab stop)
    vmState.realms = [{ path: "/" }, { path: "/ops" }];
    vmState.activeRealmPath = "/";
    vmState.openEntry = null;
    const nav3 = buildCrumb();
    const btns3 = (nav3.children as Array<ReturnType<typeof makeEl>>).filter(
      (c) => c.tagName === "BUTTON",
    );
    const texts3 = (nav3.children as Array<ReturnType<typeof makeEl>>).filter(
      (c) => c.className.includes("scope-crumb-text"),
    );
    expect(btns3.map((b) => [b.textContent, b.dataset.realmPath])).toEqual([
      ["Root", "/"],
    ]);
    expect(btns3[0]!.getAttribute("aria-current")).toBe("page");
    expect(texts3.map((t) => t.textContent)).toEqual(["Acme"]);
  });

  it("12. Blind QA Round 3 structural regressions (P0-1..2, P1-1..7, P2-1)", async () => {
    // ---- P0-1: Atomic SQLite fencing BEFORE semantic retry cleanup deletes files ----
    {
      const homeP01 = makeTempDir("meru-v090-r3-p01-");
      const eng = await createMindEngine({ homeDir: homeP01, enableVector: false });
      openEngines.push(eng);
      const { org, rootRealm } = eng.ledger.createOrg({
        name: "FenceOrg",
        isPersonalRoot: true,
        policy: "open",
      });
      const surf = new LocalMindSurface({
        engine: eng,
        principal: {
          tokenId: null,
          orgId: org.id,
          actor: { id: "alice", kind: "human" },
          boundRealmId: rootRealm.id,
          boundSource: "explicit",
          authKind: "local",
        },
        ownsEngine: false,
      });

      // (a) Claiming an unconsumed pending upload sets expires_at to epoch 0 & fences out consumePendingUploadCas
      const bufA = Buffer.from("fence-unconsumed-payload");
      const upA = await surf.createUploadTicket({
        filename: "fence-a.txt",
        mime: "text/plain",
        bytes: bufA.byteLength,
        sha256: sha256Buf(bufA),
      });
      expect(eng.db.claimPendingUploadForCleanup(upA.uploadId)).toBe(true);
      const claimedRow = eng.db.getPendingUpload(upA.uploadId)!;
      expect(claimedRow.expiresAt).toBe("1970-01-01T00:00:00.000Z");
      expect(claimedRow.filename).toBe("[CLEANUP]");
      expect(
        eng.db.consumePendingUploadCas({
          uploadId: upA.uploadId,
          orgId: org.id,
          actorId: "alice",
          boundRealmId: rootRealm.id,
          consumedAt: new Date().toISOString(),
          consumedEntryId: "rec_never",
          nowIso: new Date().toISOString(),
        }),
      ).toBe(false);

      // (b) Committed row CANNOT be claimed by cleanup; stale pre-commit snapshot MUST NOT delete committed bytes!
      const bufB = Buffer.from("committed-bytes-must-survive");
      const upB = await surf.createUploadTicket({
        filename: "committed-b.txt",
        mime: "text/plain",
        bytes: bufB.byteLength,
        sha256: sha256Buf(bufB),
      });
      const preCommitSnapshot = eng.db.getPendingUpload(upB.uploadId)!;
      expect(preCommitSnapshot.consumedAt).toBeNull();
      await eng.attachmentStorage.stageLocalStream!({
        tmpKey: preCommitSnapshot.tmpKey,
        source: PassThrough.from(bufB),
        expectBytes: bufB.byteLength,
        expectSha256: preCommitSnapshot.declaredSha256,
      });
      const writeRes = await surf.write({
        in: "/",
        kind: "finding",
        title: "Committed attachment survival",
        body: "Committed blob must survive racing cleanup",
        attachments: [{ uploadId: upB.uploadId, caption: "Surviving blob" }],
      });
      const committedAtt = eng.db.listEntryBlobsByEntryId(writeRes.record.id)[0]!;
      const committedPath = path.join(
        homeP01,
        "attachments",
        "blobs",
        committedAtt.storageKey,
      );
      expect(fs.existsSync(committedPath)).toBe(true);
      expect(eng.db.claimPendingUploadForCleanup(upB.uploadId)).toBe(false);

      // Simulate a stale cleanup worker calling cleanupRedundantRetryUploads with pre-commit row snapshot
      await (
        eng.ledger as unknown as {
          cleanupRedundantRetryUploads: (rows: unknown[]) => Promise<void>;
        }
      ).cleanupRedundantRetryUploads([preCommitSnapshot]);
      expect(fs.existsSync(committedPath)).toBe(true);
      expect(fs.readFileSync(committedPath).equals(bufB)).toBe(true);
    }

    // ---- P0-2: Domain-separated attachment hashes close /v1/import/verify cross-realm hash oracle ----
    {
      const homeP02 = makeTempDir("meru-v090-r3-p02-");
      const srv = await startMindServer({
        homeDir: homeP02,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      srv.engine.ledger.setOrgPolicy({
        orgId: srv.orgId,
        policy: "tree",
        actor: { id: "admin", kind: "human" },
      });
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const ops = srv.engine.ledger.createRealm({
        orgId: srv.orgId,
        parentId: root.id,
        slug: "ops",
        name: "Ops",
        actor: { id: "admin", kind: "human" },
      });
      const alpha = srv.engine.ledger.createRealm({
        orgId: srv.orgId,
        parentId: ops.id,
        slug: "alpha",
        name: "Alpha",
        actor: { id: "admin", kind: "human" },
      });
      const beta = srv.engine.ledger.createRealm({
        orgId: srv.orgId,
        parentId: ops.id,
        slug: "beta",
        name: "Beta",
        actor: { id: "admin", kind: "human" },
      });

      const tokAlpha = srv.createToken({
        actorId: "alice",
        actorKind: "human",
        boundRealmId: alpha.id,
      });
      const tokBeta = srv.createToken({
        actorId: "bob",
        actorKind: "human",
        boundRealmId: beta.id,
      });
      const surfAlpha = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tokAlpha.token,
      });
      const surfBeta = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tokBeta.token,
      });

      const secretAttBytes = Buffer.from("confidential-alpha-diagram-bytes-p02");
      const attSha = sha256Buf(secretAttBytes);
      const upAlpha = await surfAlpha.createUploadTicket({
        filename: "alpha-plan.txt",
        mime: "text/plain",
        bytes: secretAttBytes.byteLength,
        sha256: attSha,
      });
      expect(
        (
          await rawHttpRequest({
            url: upAlpha.uploadUrl,
            method: "PUT",
            headers: upAlpha.headers,
            body: secretAttBytes,
          })
        ).status,
      ).toBe(200);
      const alphaRec = await surfAlpha.write({
        in: "/ops/alpha",
        kind: "finding",
        title: "Alpha secret attachment",
        body: "Alpha body text",
        attachments: [{ uploadId: upAlpha.uploadId, caption: "Alpha diagram" }],
      });
      await srv.engine.ledger.redact({
        actor: { id: "alice", kind: "human" },
        entryId: alphaRec.record.id,
        reason: "scrub-alpha",
      });

      // Blocklist stores domain-separated `att:<sha256>`, NEVER raw attachment sha256
      const blocklistHashes = srv.engine.db
        .listRedactedBlocklist(srv.orgId)
        .map((r) => r.contentSha256);
      expect(blocklistHashes).toContain(attachmentBlocklistKey(attSha));
      expect(blocklistHashes).not.toContain(attSha);

      // Cross-realm /v1/import/verify with raw attSha OR crafted `att:<sha>` MUST NOT leak via skippedRedactedCount!
      const verifyRes = await rawHttpRequest({
        url: `${srv.url}/v1/import/verify`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokBeta.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          items: [
            {
              sourceRef: "probe-raw-rec.md",
              target: "record",
              expectedRealmRef: "/ops/beta",
              contentSha256: attSha,
              byteLength: secretAttBytes.byteLength,
            },
            {
              sourceRef: "probe-prefixed-rec.md",
              target: "record",
              expectedRealmRef: "/ops/beta",
              contentSha256: attachmentBlocklistKey(attSha),
              byteLength: secretAttBytes.byteLength,
            },
            {
              sourceRef: "probe-rawfield-rec.md",
              target: "record",
              expectedRealmRef: "/ops/beta",
              contentSha256: sha256Buf("benign"),
              rawContentSha256: attachmentBlocklistKey(attSha),
              byteLength: 6,
            },
            {
              sourceRef: "probe-prefixed-sea.md",
              target: "seabed",
              expectedRealmRef: "/ops/beta",
              contentSha256: attachmentBlocklistKey(attSha),
              byteLength: secretAttBytes.byteLength,
            },
          ],
        }),
      });
      expect(verifyRes.status).toBe(200);
      const verifyBody = JSON.parse(verifyRes.body.toString("utf8")) as {
        skippedRedactedCount: number;
        missingCount: number;
      };
      expect(verifyBody.skippedRedactedCount).toBe(0);
      expect(verifyBody.missingCount).toBe(4);

      // Re-uploading the ACTUAL redacted attachment bytes STILL fails with 403 redacted_blocklist!
      const upBeta = await surfBeta.createUploadTicket({
        filename: "reupload.txt",
        mime: "text/plain",
        bytes: secretAttBytes.byteLength,
        sha256: attSha,
      });
      expect(
        (
          await rawHttpRequest({
            url: upBeta.uploadUrl,
            method: "PUT",
            headers: upBeta.headers,
            body: secretAttBytes,
          })
        ).status,
      ).toBe(200);
      const reuploadWrite = await rawHttpRequest({
        url: `${srv.url}/v1/write`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokBeta.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops/beta",
          kind: "finding",
          title: "Attempt reupload",
          body: "With verified redacted bytes",
          attachments: [{ uploadId: upBeta.uploadId, caption: "Reuploaded" }],
        }),
      });
      expect(reuploadWrite.status).toBe(403);
      expect(reuploadWrite.body.toString("utf8")).toContain("human-redacted");
    }

    // ---- P1-1: Stable automatic replay identity for attachment writes when occurredAt is omitted ----
    {
      const homeP11 = makeTempDir("meru-v090-r3-p11-");
      const eng = await createMindEngine({ homeDir: homeP11, enableVector: false });
      openEngines.push(eng);
      const { org, rootRealm } = eng.ledger.createOrg({
        name: "ReplayOrg",
        isPersonalRoot: true,
        policy: "open",
      });
      const actor = { id: "worker-1", kind: "agent" as const };
      const surf = new LocalMindSurface({
        engine: eng,
        principal: {
          tokenId: null,
          orgId: org.id,
          actor,
          boundRealmId: rootRealm.id,
          boundSource: "explicit",
          authKind: "local",
        },
        ownsEngine: false,
      });
      const payload = Buffer.from("minute-boundary-stable-attachment");
      const up = await surf.createUploadTicket({
        filename: "stable.txt",
        mime: "text/plain",
        bytes: payload.byteLength,
        sha256: sha256Buf(payload),
      });
      const pending = eng.db.getPendingUpload(up.uploadId)!;
      await eng.attachmentStorage.stageLocalStream!({
        tmpKey: pending.tmpKey,
        source: PassThrough.from(payload),
        expectBytes: payload.byteLength,
        expectSha256: pending.declaredSha256,
      });
      const realms = eng.db.listRealms();
      const mounts = eng.db.listMounts();
      const scope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: rootRealm.id,
        orgPolicy: "open",
        includeDescendantSeabed: false,
      });

      // First write at 10:00:59Z with occurredAt omitted and NO explicitIdempotencyKey
      const rec1 = await writeEverydayConclusion({
        db: eng.db,
        ledger: eng.ledger,
        realms,
        mounts,
        scope,
        actor,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Minute boundary attachment",
        body: "Stable auto-idempotency without occurredAt",
        attachments: [{ uploadId: up.uploadId, caption: "Stable evidence" }],
        now: new Date("2026-12-08T10:00:59.000Z"),
      });

      // Exact replay across minute boundary (10:05:00Z) MUST return rec1!
      const rec2 = await writeEverydayConclusion({
        db: eng.db,
        ledger: eng.ledger,
        realms,
        mounts,
        scope,
        actor,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Minute boundary attachment",
        body: "Stable auto-idempotency without occurredAt",
        attachments: [{ uploadId: up.uploadId, caption: "Stable evidence" }],
        now: new Date("2026-12-08T10:05:00.000Z"),
      });
      expect(rec2.id).toBe(rec1.id);

      // Exact replay AFTER 24h+ sweepAttachments GC deletes consumed pending_uploads row MUST STILL succeed!
      await sweepAttachments(
        eng.db,
        eng.attachmentStorage,
        Date.now() + 26 * 60 * 60 * 1000,
      );
      expect(eng.db.getPendingUpload(up.uploadId)).toBeNull();
      const rec3 = await writeEverydayConclusion({
        db: eng.db,
        ledger: eng.ledger,
        realms,
        mounts,
        scope,
        actor,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Minute boundary attachment",
        body: "Stable auto-idempotency without occurredAt",
        attachments: [{ uploadId: up.uploadId, caption: "Stable evidence" }],
        now: new Date("2026-12-10T12:00:00.000Z"),
      });
      expect(rec3.id).toBe(rec1.id);
    }

    // ---- P1-2: Workspace-marker archived-realm replays succeed while non-replay writes fail CONFLICT ----
    {
      const homeP12 = makeTempDir("meru-v090-r3-p12-");
      const eng = await createMindEngine({ homeDir: homeP12, enableVector: false });
      openEngines.push(eng);
      const { org, rootRealm } = eng.ledger.createOrg({
        name: "MarkerArchiveOrg",
        isPersonalRoot: true,
        policy: "open",
      });
      const ops = eng.ledger.createRealm({
        orgId: org.id,
        parentId: rootRealm.id,
        slug: "ops",
        name: "Ops",
        actor: { id: "admin", kind: "human" },
      });
      const billing = eng.ledger.createRealm({
        orgId: org.id,
        parentId: ops.id,
        slug: "billing",
        name: "Billing",
        actor: { id: "admin", kind: "human" },
      });
      const unboundSurf = new LocalMindSurface({
        engine: eng,
        principal: {
          tokenId: null,
          orgId: org.id,
          actor: { id: "worker-m", kind: "agent" },
          boundRealmId: rootRealm.id,
          boundSource: "open-default:/",
          authKind: "local",
        },
        defaultWorkspaceHint: "/ops/billing",
        ownsEngine: false,
      });

      const markerBytes = Buffer.from("workspace-marker-replay-bytes");
      const upAuto = await unboundSurf.createUploadTicket({
        filename: "marker-auto.txt",
        mime: "text/plain",
        bytes: markerBytes.byteLength,
        sha256: sha256Buf(markerBytes),
      });
      const pAuto = eng.db.getPendingUpload(upAuto.uploadId)!;
      await eng.attachmentStorage.stageLocalStream!({
        tmpKey: pAuto.tmpKey,
        source: PassThrough.from(markerBytes),
        expectBytes: markerBytes.byteLength,
        expectSha256: pAuto.declaredSha256,
      });
      const wAuto1 = await unboundSurf.write({
        kind: "finding",
        title: "Marker auto replay",
        body: "Routed via workspace marker",
        attachments: [{ uploadId: upAuto.uploadId, caption: "Auto file" }],
      });
      expect(wAuto1.routedBy).toBe("workspace_marker");
      expect(wAuto1.record.realmId).toBe(billing.id);

      const wExplicit1 = await unboundSurf.write({
        kind: "decision",
        title: "Marker explicit replay",
        body: "Explicit key routed via workspace marker",
        idempotencyKey: "marker-write-key-1",
      });
      expect(wExplicit1.routedBy).toBe("workspace_marker");

      const rSea1 = await unboundSurf.rawAdd({
        kind: "artifact",
        text: "Marker seabed replay",
        idempotencyKey: "marker-sea-key-1",
      });
      expect(rSea1.realmId).toBe(billing.id);

      // Archive /ops/billing!
      eng.ledger.archiveRealm({
        orgId: org.id,
        realmId: billing.id,
        actor: { id: "admin", kind: "human" },
      });

      // Replays through archived workspace-marker realm MUST all succeed!
      const wAuto2 = await unboundSurf.write({
        kind: "finding",
        title: "Marker auto replay",
        body: "Routed via workspace marker",
        attachments: [{ uploadId: upAuto.uploadId, caption: "Auto file" }],
      });
      expect(wAuto2.record.id).toBe(wAuto1.record.id);

      const wExplicit2 = await unboundSurf.write({
        kind: "decision",
        title: "Marker explicit replay",
        body: "Explicit key routed via workspace marker",
        idempotencyKey: "marker-write-key-1",
      });
      expect(wExplicit2.record.id).toBe(wExplicit1.record.id);

      const rSea2 = await unboundSurf.rawAdd({
        kind: "artifact",
        text: "Marker seabed replay",
        idempotencyKey: "marker-sea-key-1",
      });
      expect(rSea2.id).toBe(rSea1.id);

      // Brand-new non-replay writes through archived workspace-marker realm MUST still fail with CONFLICT realm_archived!
      await expect(
        unboundSurf.write({
          kind: "finding",
          title: "Brand new write after archive",
          body: "Should be blocked",
          idempotencyKey: "marker-write-new-key",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "realm_archived" },
      });

      await expect(
        unboundSurf.rawAdd({
          kind: "artifact",
          text: "Brand new seabed after archive",
          idempotencyKey: "marker-sea-new-key",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "realm_archived" },
      });
    }

    // ---- P1-3 & P1-4: Unified content hostname classifier + complete content header boundary (HTTP + WS) ----
    {
      const homeP13 = makeTempDir("meru-v090-r3-p13-");
      const srv = await startMindServer({
        homeDir: homeP13,
        host: "0.0.0.0",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: "https://mind.example.com",
        contentBaseUrl: "https://content.example.com",
      });
      openServers.push(srv);
      const localBase = `http://127.0.0.1:${srv.port}`;
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "host-tester",
        actorKind: "human",
        boundRealmId: root.id,
      });

      // Content hostname arriving with an unexpected port (:9999) MUST NOT fall through to app routes!
      const whoamiWrongPort = await rawHttpRequest({
        url: `${localBase}/v1/whoami`,
        headers: {
          Host: "content.example.com:9999",
          Authorization: `Bearer ${tok.token}`,
        },
      });
      expect(whoamiWrongPort.status).toBe(404);
      assertMandatoryContentSecurityHeaders(whoamiWrongPort.headers, {
        expectAllowScripts: false,
      });

      const healthWrongPort = await rawHttpRequest({
        url: `${localBase}/v1/health`,
        headers: { Host: "content.example.com:9999" },
      });
      expect(healthWrongPort.status).toBe(404);
      assertMandatoryContentSecurityHeaders(healthWrongPort.headers, {
        expectAllowScripts: false,
      });

      const contentWrongPort = await rawHttpRequest({
        url: `${localBase}/_meru/content/att_fake?t=1`,
        headers: { Host: "content.example.com:9999" },
      });
      expect(contentWrongPort.status).toBe(404);
      assertMandatoryContentSecurityHeaders(contentWrongPort.headers, {
        expectAllowScripts: false,
      });

      // Normalized path traversal leaving `/_meru/content/` MUST return 400 + mandatory sandbox headers!
      for (const hostHeader of ["mind.example.com", "content.example.com"]) {
        const travRaw = await new Promise<string>((resolve, reject) => {
          const sock = net.createConnection({ host: "127.0.0.1", port: srv.port }, () => {
            sock.write(
              [
                "GET /_meru/content/../v1/whoami HTTP/1.1",
                `Host: ${hostHeader}`,
                `Authorization: Bearer ${tok.token}`,
                "Connection: close",
                "\r\n",
              ].join("\r\n"),
            );
          });
          let out = "";
          sock.on("data", (d) => {
            out += d.toString("utf8");
          });
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });
        expect(travRaw.startsWith("HTTP/1.1 400")).toBe(true);
        const low = travRaw.toLowerCase();
        expect(low).toContain("content-security-policy: sandbox;");
        expect(low).toContain("x-content-type-options: nosniff");
        expect(low).toContain("referrer-policy: no-referrer");
        expect(low).not.toContain("host-tester");
      }

      // WebSocket upgrades on content hostname (BOTH exact port AND unexpected port :9999) + `/_meru/content/*`
      // MUST return 404 WITH mandatory CSP sandbox + nosniff + no-referrer + Cache-Control!
      const wsCases = [
        { path: "/v1/ws", host: "content.example.com", origin: "https://content.example.com" },
        { path: "/v1/ws", host: "content.example.com:9999", origin: "https://content.example.com:9999" },
        { path: "/_meru/content/att_x", host: "mind.example.com", origin: "https://mind.example.com" },
      ];
      for (const tc of wsCases) {
        const wsRaw = await new Promise<string>((resolve, reject) => {
          const sock = net.createConnection({ host: "127.0.0.1", port: srv.port }, () => {
            const key = crypto.randomBytes(16).toString("base64");
            sock.write(
              [
                `GET ${tc.path} HTTP/1.1`,
                `Host: ${tc.host}`,
                `Origin: ${tc.origin}`,
                "Upgrade: websocket",
                "Connection: Upgrade",
                `Sec-WebSocket-Key: ${key}`,
                "Sec-WebSocket-Version: 13",
                "\r\n",
              ].join("\r\n"),
            );
          });
          let out = "";
          sock.on("data", (d) => {
            out += d.toString("utf8");
          });
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });
        expect(wsRaw.startsWith("HTTP/1.1 404 Not Found")).toBe(true);
        const low = wsRaw.toLowerCase();
        expect(low).toContain("content-security-policy: sandbox; default-src 'none'");
        expect(low).toContain("x-content-type-options: nosniff");
        expect(low).toContain("referrer-policy: no-referrer");
        expect(low).toContain("cache-control: private, no-store");
      }
    }

    // ---- P1-5: Persisted redacted-blob sweep cursor eliminates cross-run starvation ----
    {
      const homeP15 = makeTempDir("meru-v090-r3-p15-");
      const eng = await createMindEngine({ homeDir: homeP15, enableVector: false });
      openEngines.push(eng);
      const { org } = eng.ledger.createOrg({
        name: "CursorOrg",
        isPersonalRoot: true,
        policy: "tree",
      });
      const baseMs = Date.parse("2026-12-08T11:00:00Z");
      for (let i = 1; i <= 5; i += 1) {
        eng.db.insertEntryBlob({
          id: `att_cur_${i}`,
          orgId: org.id,
          entryId: `rec_cur_${i}`,
          ordinal: 0,
          storageKey: `blob_cur_${i}`,
          filename: "[REDACTED]",
          mime: "text/plain",
          channel: "file",
          bytes: 8,
          sha256: sha256Buf(`cur-${i}`),
          companionText: "[REDACTED]",
          createdBy: "alice",
          createdAt: new Date(baseMs).toISOString(),
          redactedAt: new Date(baseMs + i * 1000).toISOString(),
          purgedAt: null,
        });
      }
      const failKeys = new Set(["blob_cur_1", "blob_cur_2", "blob_cur_3"]);
      const stubStorage: AttachmentStoragePort = {
        kind: "local",
        signUpload: () => ({ method: "PUT", url: "", headers: {} }),
        promote: async () => {},
        signDownload: () => "",
        delete: async (k) => !failKeys.has(k),
        sweepTmp: async () => 0,
        directOrigins: () => [],
      };

      // Run 1 (maxRedactedBatches: 1, batchLimit: 2) processes #1, #2 (both fail), saves cursor at #2
      const r1 = await sweepAttachments(eng.db, stubStorage, baseMs + 60_000, {
        batchLimit: 2,
        maxRedactedBatches: 1,
      });
      expect(r1.redactedFailed).toBe(2);
      expect(r1.redactedPurged).toBe(0);

      // Run 2 resumes after #2 -> processes #3 (fails) and #4 (purged!)
      const r2 = await sweepAttachments(eng.db, stubStorage, baseMs + 120_000, {
        batchLimit: 2,
        maxRedactedBatches: 1,
      });
      expect(r2.redactedFailed).toBe(1);
      expect(r2.redactedPurged).toBe(1);
      expect(eng.db.getEntryBlobById("att_cur_4")?.purgedAt).not.toBeNull();

      // Run 3 resumes after #4 -> processes #5 (purged!) and clears cursor to wrap around
      const r3 = await sweepAttachments(eng.db, stubStorage, baseMs + 180_000, {
        batchLimit: 2,
        maxRedactedBatches: 1,
      });
      expect(r3.redactedFailed).toBe(0);
      expect(r3.redactedPurged).toBe(1);
      expect(eng.db.getEntryBlobById("att_cur_5")?.purgedAt).not.toBeNull();

      // Storage recovers -> subsequent runs wrap back to #1..#3 and purge all remaining rows
      failKeys.clear();
      const r4 = await sweepAttachments(eng.db, stubStorage, baseMs + 240_000, {
        batchLimit: 2,
        maxRedactedBatches: 20,
      });
      expect(r4.redactedFailed).toBe(0);
      expect(r4.redactedPurged).toBe(3);
      for (let i = 1; i <= 5; i += 1) {
        expect(eng.db.getEntryBlobById(`att_cur_${i}`)?.purgedAt).not.toBeNull();
      }
    }

    // ---- P1-6 & P1-7: Studio VM assertions for entryDive=1 URL reload & advanceNavEpoch() preview invalidation ----
    {
      const extractFromPackaged = (name: string): string => {
        const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
        const m = re.exec(DEFAULT_SHELL_JS);
        if (!m) throw new Error(`Function ${name} not found in DEFAULT_SHELL_JS`);
        const start = m.index;
        let parenDepth = 0;
        let i = DEFAULT_SHELL_JS.indexOf("(", start);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "(") parenDepth += 1;
          else if (DEFAULT_SHELL_JS[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) break;
          }
        }
        let depth = 0;
        i = DEFAULT_SHELL_JS.indexOf("{", i);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "{") depth += 1;
          else if (DEFAULT_SHELL_JS[i] === "}") {
            depth -= 1;
            if (depth === 0) return DEFAULT_SHELL_JS.slice(start, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };

      // Verify boot() and applyUrlStateFromLocation() both restore entryDive
      const bootSrc = extractFromPackaged("boot");
      expect(bootSrc).toContain("initialUrl.entryDive || initialUrl.searchSeabed");
      const popstateSrc = extractFromPackaged("applyUrlStateFromLocation");
      expect(popstateSrc).toContain("parsed.entryDive || parsed.searchSeabed");

      let resolveTicket: ((v: unknown) => void) | null = null;
      let closeModalCalls = 0;
      let renderModalCalls = 0;
      let downloadCalls = 0;
      const mockLocation = {
        origin: "http://127.0.0.1:3800",
        pathname: "/ops",
        search: "",
      };
      const vmSandbox: Record<string, unknown> = {
        state: {
          activeRealmPath: "/ops",
          activeTab: "entries",
          unfiledTriageOpen: false,
          selectedObject: null,
          previousObject: null,
          actorActivity: null,
          canvasSearch: { active: false, q: "" },
          openEntry: {
            id: "sea_desc_42",
            includeDescendantSeabed: true,
            redactedAt: null,
            status: "evidence",
          },
          focusedEntry: null,
          readerView: "md",
          navEpoch: 1,
          modal: null as string | null,
          attachmentPreview: null as unknown,
          attachmentLoadingIds: new Set<string>(),
          attachmentTicketSeq: 0,
        },
        window: { location: mockLocation },
        document: {
          activeElement: null,
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        client: {
          attachments: {
            ticket: () =>
              new Promise((resolve) => {
                resolveTicket = resolve;
              }),
          },
        },
        URLSearchParams,
        requestAnimationFrame: (fn: () => void) => fn(),
        st: (k: string) => k,
        showToast: () => {},
        closePopover: () => {},
        stopWorkspaceNavProgress: () => {},
        getEffectiveSearchScope: () => "all",
        renderModalLayer: () => {
          renderModalCalls += 1;
        },
        closeModal: () => {
          closeModalCalls += 1;
          (vmSandbox.state as { modal: string | null; attachmentPreview: unknown }).modal = null;
          (vmSandbox.state as { modal: string | null; attachmentPreview: unknown }).attachmentPreview = null;
        },
        triggerAttachmentDownload: () => {
          downloadCalls += 1;
        },
      };
      const vmCode = [
        extractFromPackaged("isReservedShellPath"),
        extractFromPackaged("normalizeRealmPathname"),
        extractFromPackaged("normalizeTabParam"),
        extractFromPackaged("parseUrlState"),
        extractFromPackaged("buildUrlFromState"),
        extractFromPackaged("advanceNavEpoch"),
        extractFromPackaged("isSafeAttachmentUrl"),
        extractFromPackaged("invalidateAttachmentPreview"),
        extractFromPackaged("requestAttachmentTicket"),
        extractFromPackaged("openAttachmentByClick"),
      ].join("\n\n");
      vm.runInNewContext(vmCode, vmSandbox);

      const buildUrl = vmSandbox.buildUrlFromState as () => string;
      const parseUrl = vmSandbox.parseUrlState as () => {
        entryId: string | null;
        entryDive: boolean;
        searchSeabed: boolean;
      };
      const vmAdvanceNav = vmSandbox.advanceNavEpoch as () => number;
      const vmOpenClick = vmSandbox.openAttachmentByClick as (
        att: { id: string; filename: string; mime: string; bytes: number },
        entryId: string,
      ) => Promise<void>;
      const st = vmSandbox.state as {
        openEntry: { id: string; includeDescendantSeabed?: boolean; redactedAt: null; status: string };
        navEpoch: number;
        modal: string | null;
        attachmentPreview: unknown;
      };

      // P1-6: palette-opened descendant seabed entry outside canvas search persists entryDive=1 and parses back cleanly
      const builtDiveUrl = buildUrl();
      expect(builtDiveUrl).toContain("entry=sea_desc_42");
      expect(builtDiveUrl).toContain("entryDive=1");
      expect(builtDiveUrl).not.toContain("searchSeabed=");
      const qIdx = builtDiveUrl.indexOf("?");
      mockLocation.pathname = builtDiveUrl.slice(0, qIdx);
      mockLocation.search = builtDiveUrl.slice(qIdx);
      const parsedDive = parseUrl();
      expect(parsedDive.entryId).toBe("sea_desc_42");
      expect(parsedDive.entryDive).toBe(true);
      expect(parsedDive.searchSeabed).toBe(false);

      // Ordinary non-dive entry omits entryDive
      st.openEntry = { id: "rec_plain_1", includeDescendantSeabed: false, redactedAt: null, status: "active" };
      expect(buildUrl()).not.toContain("entryDive=");

      // P1-7(a): advanceNavEpoch() immediately closes active attachment-preview modal (including same-entry popstate!)
      st.modal = "attachment-preview";
      st.attachmentPreview = { entryId: "rec_plain_1" };
      vmAdvanceNav();
      expect(closeModalCalls).toBe(1);
      expect(st.modal).toBeNull();
      expect(st.attachmentPreview).toBeNull();

      // P1-7(b): Same-entry popstate (advanceNavEpoch() while openEntry.id stays identical) cancels in-flight ticket!
      const pTicket = vmOpenClick(
        { id: "att_same_1", filename: "shot.png", mime: "image/png", bytes: 42 },
        "rec_plain_1",
      );
      expect(resolveTicket).not.toBeNull();
      vmAdvanceNav();
      resolveTicket!({
        url: "/_meru/content/att_same_1?t=ok",
        mime: "image/png",
        filename: "shot.png",
        bytes: 42,
        previewMode: "image",
      });
      await pTicket;
      expect(st.modal).toBeNull();
      expect(renderModalCalls).toBe(0);
      expect(downloadCalls).toBe(0);
    }

    // ---- P2-1: Strict MIME whitelist normalization ----
    {
      expect(normalizeAttachmentMime("application/x-evil-custom")).toEqual({
        mime: "application/octet-stream",
        channel: "file",
        active: false,
      });
      expect(normalizeAttachmentMime("text/javascript")).toEqual({
        mime: "application/octet-stream",
        channel: "file",
        active: false,
      });
      expect(normalizeAttachmentMime("application/xml")).toEqual({
        mime: "application/octet-stream",
        channel: "file",
        active: false,
      });
      expect(normalizeAttachmentMime("application/pdf; charset=utf-8")).toEqual({
        mime: "application/pdf",
        channel: "file",
        active: false,
      });
      expect(normalizeAttachmentMime("TEXT/HTML; charset=utf-8")).toEqual({
        mime: "text/html",
        channel: "html",
        active: true,
      });

      const homeP21 = makeTempDir("meru-v090-r3-p21-");
      const srv = await startMindServer({
        homeDir: homeP21,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "mime-user",
        actorKind: "human",
        boundRealmId: root.id,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });
      const customBytes = Buffer.from("custom-unlisted-mime-content");
      const up = await surf.createUploadTicket({
        filename: "payload.custom",
        mime: "application/x-evil-custom",
        bytes: customBytes.byteLength,
        sha256: sha256Buf(customBytes),
      });
      expect(
        (
          await rawHttpRequest({
            url: up.uploadUrl,
            method: "PUT",
            headers: up.headers,
            body: customBytes,
          })
        ).status,
      ).toBe(200);
      const rec = await surf.write({
        in: "/",
        kind: "finding",
        title: "Unlisted MIME normalization",
        body: "Must normalize strictly to application/octet-stream",
        attachments: [{ uploadId: up.uploadId, caption: "Custom binary" }],
      });
      const storedAtt = srv.engine.db.listEntryBlobsByEntryId(rec.record.id)[0]!;
      expect(storedAtt.mime).toBe("application/octet-stream");
      expect(storedAtt.channel).toBe("file");
      const dlTicket = await surf.getAttachmentDownloadTicket(storedAtt.id);
      expect(dlTicket.mime).toBe("application/octet-stream");
      expect(dlTicket.previewMode).toBe("download");
      const dlRes = await rawHttpRequest({ url: dlTicket.url });
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers["content-type"]).toBe("application/octet-stream");
      expect(String(dlRes.headers["content-disposition"])).toContain("attachment;");
    }
  });

  it("13. Blind QA Stage 2 Round 1 regressions (P0-1..2, P1-1..6, P2-1)", async () => {
    // ---- P0-1: Crash-durability fsync on staging publish, promote rename, and delete unlink ----
    {
      const rootDir = makeTempDir("meru-v090-s2r1-p01-");
      const adapter = new LocalSignedAttachmentAdapter({ rootDir });
      const syncedPaths: string[] = [];
      const origOpen = fs.promises.open.bind(fs.promises);
      const openSpy = vi
        .spyOn(fs.promises, "open")
        .mockImplementation(async (p, flags, mode) => {
          const fh = await origOpen(p, flags, mode);
          const origSync = fh.sync.bind(fh);
          fh.sync = async () => {
            syncedPaths.push(String(p));
            return origSync();
          };
          return fh;
        });
      try {
        const bytes = Buffer.from("crash-durable-payload-v090");
        const digest = sha256Buf(bytes);
        const src = new PassThrough();
        src.end(bytes);
        await adapter.stageLocalStream({
          tmpKey: "tmp_sync_1",
          source: src,
          expectBytes: bytes.byteLength,
          expectSha256: digest,
        });
        expect(syncedPaths.some((p) => p.includes(".part_tmp_sync_1_"))).toBe(true);
        expect(syncedPaths.some((p) => p === path.join(rootDir, "tmp"))).toBe(true);

        syncedPaths.length = 0;
        await adapter.promote({
          tmpKey: "tmp_sync_1",
          finalKey: "blob_sync_1",
          expectBytes: bytes.byteLength,
          expectSha256: digest,
        });
        expect(syncedPaths.some((p) => p === path.join(rootDir, "blobs"))).toBe(true);
        expect(syncedPaths.some((p) => p === path.join(rootDir, "tmp"))).toBe(true);
        expect(adapter.hasCommittedObject("blob_sync_1", bytes.byteLength)).toBe(true);

        syncedPaths.length = 0;
        const deleted = await adapter.delete("blob_sync_1");
        expect(deleted).toBe(true);
        expect(syncedPaths.some((p) => p === path.join(rootDir, "blobs"))).toBe(true);
        expect(adapter.hasCommittedObject("blob_sync_1", bytes.byteLength)).toBe(false);
      } finally {
        openSpy.mockRestore();
      }
    }

    // ---- P0-2: promote() verifies actual stored SHA-256 and VERIFIED_PROMOTION_PROOF binds sha256 ----
    {
      const homeP02 = makeTempDir("meru-v090-s2r1-p02-");
      const eng = await createMindEngine({ homeDir: homeP02, enableVector: false });
      openEngines.push(eng);
      const { org, rootRealm } = eng.ledger.createOrg({
        name: "DigestCheckOrg",
        isPersonalRoot: true,
        policy: "open",
      });
      const actor = { id: "alice", kind: "human" as const, role: "admin" as const };
      const surface = new LocalMindSurface({
        engine: eng,
        principal: {
          tokenId: null,
          orgId: org.id,
          actor,
          boundRealmId: rootRealm.id,
          boundSource: "test",
          authKind: "local",
        },
        ownsEngine: false,
      });

      const declaredBytes = Buffer.from("AAAA-declared-16");
      const tamperedBytes = Buffer.from("BBBB-tampered-16");
      expect(declaredBytes.byteLength).toBe(tamperedBytes.byteLength);
      const declaredSha = sha256Buf(declaredBytes);
      const tamperedSha = sha256Buf(tamperedBytes);

      const ticket = await surface.createUploadTicket({
        filename: "report.txt",
        mime: "text/plain",
        bytes: declaredBytes.byteLength,
        sha256: declaredSha,
      });
      const pending = eng.db.getPendingUpload(ticket.uploadId)!;

      // Stage DIFFERENT bytes of the exact same byte length via supported local stageLocalStream()
      const tamperedStream = new PassThrough();
      tamperedStream.end(tamperedBytes);
      await eng.attachmentStorage.stageLocalStream!({
        tmpKey: pending.tmpKey,
        source: tamperedStream,
        expectBytes: tamperedBytes.byteLength,
        expectSha256: tamperedSha,
      });

      // Committing through appendRecord / surface.write MUST reject with digest mismatch!
      await expect(
        surface.write({
          in: "/",
          kind: "finding",
          title: "Tampered local digest",
          body: "Should reject mismatched sha256 on promote",
          attachments: [{ uploadId: ticket.uploadId, caption: "Tampered payload" }],
        }),
      ).rejects.toThrow("Uploaded file digest mismatch");

      // Also verify an already-present final blob with mismatched digest fails promote()!
      const adapter = eng.attachmentStorage as LocalSignedAttachmentAdapter;
      const corruptFinalPath = path.join(adapter.getBlobsDir(), "blob_tampered_final");
      fs.writeFileSync(corruptFinalPath, tamperedBytes);
      await expect(
        adapter.promote({
          tmpKey: "tmp_unused",
          finalKey: "blob_tampered_final",
          expectBytes: declaredBytes.byteLength,
          expectSha256: declaredSha,
        }),
      ).rejects.toThrow("Uploaded file digest mismatch");
    }

    // ---- P1-1: Exact automatic attachment write replay succeeds after supersession & upload GC ----
    {
      const homeP11 = makeTempDir("meru-v090-s2r1-p11-");
      const eng = await createMindEngine({ homeDir: homeP11, enableVector: false });
      openEngines.push(eng);
      const { org, rootRealm } = eng.ledger.createOrg({
        name: "ReplaySuperOrg",
        isPersonalRoot: true,
        policy: "open",
      });
      const actor = { id: "alice", kind: "human" as const, role: "admin" as const };
      const surface = new LocalMindSurface({
        engine: eng,
        principal: {
          tokenId: null,
          orgId: org.id,
          actor,
          boundRealmId: rootRealm.id,
          boundSource: "test",
          authKind: "local",
        },
        ownsEngine: false,
      });

      const payloadBytes = Buffer.from("auto-replay-after-supersede");
      const ticket = await surface.createUploadTicket({
        filename: "spec.txt",
        mime: "text/plain",
        bytes: payloadBytes.byteLength,
        sha256: sha256Buf(payloadBytes),
      });
      const pending = eng.db.getPendingUpload(ticket.uploadId)!;
      const src = new PassThrough();
      src.end(payloadBytes);
      await eng.attachmentStorage.stageLocalStream!({
        tmpKey: pending.tmpKey,
        source: src,
        expectBytes: payloadBytes.byteLength,
        expectSha256: sha256Buf(payloadBytes),
      });

      // Automatic idempotency key (no explicit idempotencyKey, occurredAt omitted)
      const firstWrite = await surface.write({
        in: "/",
        kind: "finding",
        title: "Attached spec v1",
        body: "Initial finding with immutable attachment",
        attachments: [{ uploadId: ticket.uploadId, caption: "Spec v1" }],
      });

      // Supersede firstWrite with a newer finding
      const secondWrite = await surface.write({
        in: "/",
        kind: "finding",
        title: "Attached spec v2",
        body: "Supersedes initial finding",
        supersedes: [firstWrite.record.id],
      });
      expect(eng.db.getRecord(firstWrite.record.id)?.status).toBe("superseded");
      expect(secondWrite.record.status).toBe("active");

      // GC consumed pending_uploads row (+48h)
      await sweepAttachments(
        eng.db,
        eng.attachmentStorage,
        Date.now() + 48 * 3600 * 1000,
      );
      expect(eng.db.getPendingUpload(ticket.uploadId)).toBeNull();

      // Exact automatic replay of the original attachment write MUST return firstWrite idempotently!
      const replayWrite = await surface.write({
        in: "/",
        kind: "finding",
        title: "Attached spec v1",
        body: "Initial finding with immutable attachment",
        attachments: [{ uploadId: ticket.uploadId, caption: "Spec v1" }],
      });
      expect(replayWrite.record.id).toBe(firstWrite.record.id);

      // Non-attachment text writes preserve existing post-supersession `:after:` behavior
      const textV1 = await surface.write({
        in: "/",
        kind: "finding",
        title: "Plain text finding",
        body: "Same text can be re-asserted after supersession",
      });
      await surface.write({
        in: "/",
        kind: "finding",
        title: "Plain text finding updated",
        body: "Supersedes plain text finding",
        supersedes: [textV1.record.id],
      });
      const textReassert = await surface.write({
        in: "/",
        kind: "finding",
        title: "Plain text finding",
        body: "Same text can be re-asserted after supersession",
      });
      expect(textReassert.record.id).not.toBe(textV1.record.id);
    }

    // ---- P1-2: Redacted-blob sweep avoids starvation across restarts (bounded desc batch + unbounded startup) ----
    {
      const homeP12 = makeTempDir("meru-v090-s2r1-p12-");
      const eng1 = await createMindEngine({ homeDir: homeP12, enableVector: false });
      const { org } = eng1.ledger.createOrg({
        name: "NoStarveOrg",
        isPersonalRoot: true,
        policy: "tree",
      });
      const baseMs = Date.parse("2026-12-08T10:00:00Z");
      for (let i = 1; i <= 6; i += 1) {
        eng1.db.insertEntryBlob({
          id: `att_ns_${i}`,
          orgId: org.id,
          entryId: `rec_ns_${i}`,
          ordinal: 0,
          storageKey: `blob_ns_${i}`,
          filename: "[REDACTED]",
          mime: "text/plain",
          channel: "file",
          bytes: 12,
          sha256: sha256Buf(`ns-${i}`),
          companionText: "[REDACTED]",
          createdBy: "alice",
          createdAt: new Date(baseMs).toISOString(),
          redactedAt: new Date(baseMs + i * 1000).toISOString(),
          purgedAt: null,
        });
      }
      await eng1.close();

      // Simulate restart: brand-new SqliteDb instance (empty in-memory WeakMap cursor!)
      const eng2 = await createMindEngine({ homeDir: homeP12, enableVector: false });
      const failKeys = new Set([
        "blob_ns_1",
        "blob_ns_2",
        "blob_ns_3",
        "blob_ns_4",
        "blob_ns_5",
      ]);
      const stubStorage: AttachmentStoragePort = {
        kind: "local",
        signUpload: () => ({ method: "PUT", url: "", headers: {} }),
        promote: async () => {},
        signDownload: () => "",
        delete: async (k) => !failKeys.has(k),
        sweepTmp: async () => 0,
        directOrigins: () => [],
      };
      // Bounded sweep (maxRedactedBatches: 2, batchLimit: 2) right after restart MUST purge newest #6 immediately!
      const bounded = await sweepAttachments(
        eng2.db,
        stubStorage,
        baseMs + 60_000,
        { batchLimit: 2, maxRedactedBatches: 2 },
      );
      expect(bounded.redactedPurged).toBe(1);
      expect(eng2.db.getEntryBlobById("att_ns_6")?.purgedAt).not.toBeNull();

      // Add a deletable row in the middle (older than stuck #5, newer than stuck #1..#4) and restart again
      eng2.db.insertEntryBlob({
        id: "att_ns_4b",
        orgId: org.id,
        entryId: "rec_ns_4b",
        ordinal: 0,
        storageKey: "blob_ns_4b",
        filename: "[REDACTED]",
        mime: "text/plain",
        channel: "file",
        bytes: 12,
        sha256: sha256Buf("ns-4b"),
        companionText: "[REDACTED]",
        createdBy: "alice",
        createdAt: new Date(baseMs).toISOString(),
        redactedAt: new Date(baseMs + 4500).toISOString(),
        purgedAt: null,
      });
      await eng2.close();

      // Startup sweep (`maxRedactedBatches: Infinity`) on brand-new DB adapter sweeps ALL rows to completion!
      const eng3 = await createMindEngine({ homeDir: homeP12, enableVector: false });
      openEngines.push(eng3);
      const startupSweep = await sweepAttachments(
        eng3.db,
        stubStorage,
        baseMs + 120_000,
        { batchLimit: 2, maxRedactedBatches: Number.POSITIVE_INFINITY },
      );
      expect(startupSweep.redactedPurged).toBe(1);
      expect(startupSweep.redactedFailed).toBe(5);
      expect(eng3.db.getEntryBlobById("att_ns_4b")?.purgedAt).not.toBeNull();
    }

    // ---- P1-3: Unified HTTP & WS content boundary, query-string safety, and full CSP (with frame-ancestors) ----
    {
      const homeP13 = makeTempDir("meru-v090-s2r1-p13-");
      const srv = await startMindServer({
        homeDir: homeP13,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: "https://mind.example.com",
        contentBaseUrl: "https://content.example.com",
      });
      openServers.push(srv);

      // (a) WS upgrade to traversal normalizing into `/_meru/content/*` MUST reject 404 with FULL CSP (incl. frame-ancestors)
      for (const wsTarget of ["/foo/../_meru/content/bar", "/_meru/content/att_x"]) {
        const wsRaw = await new Promise<string>((resolve, reject) => {
          const sock = net.createConnection(
            { host: "127.0.0.1", port: srv.port },
            () => {
              const key = crypto.randomBytes(16).toString("base64");
              sock.write(
                [
                  `GET ${wsTarget} HTTP/1.1`,
                  "Host: mind.example.com",
                  "Origin: https://mind.example.com",
                  "Upgrade: websocket",
                  "Connection: Upgrade",
                  `Sec-WebSocket-Key: ${key}`,
                  "Sec-WebSocket-Version: 13",
                  "\r\n",
                ].join("\r\n"),
              );
            },
          );
          let out = "";
          sock.on("data", (d) => {
            out += d.toString("utf8");
          });
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });
        expect(wsRaw.startsWith("HTTP/1.1 404 Not Found")).toBe(true);
        const low = wsRaw.toLowerCase();
        expect(low).toContain("content-security-policy: sandbox; default-src 'none'");
        expect(low).toContain("frame-ancestors https://mind.example.com");
        expect(low).toContain("x-content-type-options: nosniff");
        expect(low).toContain("referrer-policy: no-referrer");
        expect(low).toContain("cache-control: private, no-store");
      }

      // (b) App request carrying `/_meru/content/` strictly in QUERY STRING must NOT be misclassified as content path!
      const appQueryRes = await rawHttpRequest({
        url: `http://127.0.0.1:${srv.port}/?next=/_meru/content/foo`,
        headers: { Host: "mind.example.com" },
      });
      expect(appQueryRes.status).toBe(200);
      expect(String(appQueryRes.headers["content-type"] ?? "")).toContain("text/html");
      expect(String(appQueryRes.headers["content-security-policy"] ?? "")).not.toContain(
        "sandbox;",
      );

      // (c) HTTP traversal normalizing to exact `/_meru/content` returns 404 WITH mandatory content sandbox headers
      const normContentRaw = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection(
          { host: "127.0.0.1", port: srv.port },
          () => {
            sock.write(
              [
                "GET /foo/../_meru/content HTTP/1.1",
                "Host: mind.example.com",
                "Connection: close",
                "\r\n",
              ].join("\r\n"),
            );
          },
        );
        let out = "";
        sock.on("data", (d) => {
          out += d.toString("utf8");
        });
        sock.on("end", () => resolve(out));
        sock.on("error", reject);
      });
      expect(normContentRaw.startsWith("HTTP/1.1 404")).toBe(true);
      expect(normContentRaw.toLowerCase()).toContain("frame-ancestors https://mind.example.com");
      expect(normContentRaw.toLowerCase()).toContain("content-security-policy: sandbox;");
    }

    // ---- P1-4: Background selectRealm() preserves unchanged focused-entry attachment preview & in-flight ticket ----
    {
      const extractFromPackaged = (name: string): string => {
        const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
        const m = re.exec(DEFAULT_SHELL_JS);
        if (!m) throw new Error(`Function ${name} not found in DEFAULT_SHELL_JS`);
        const start = m.index;
        let parenDepth = 0;
        let i = DEFAULT_SHELL_JS.indexOf("(", start);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "(") parenDepth += 1;
          else if (DEFAULT_SHELL_JS[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) break;
          }
        }
        let depth = 0;
        i = DEFAULT_SHELL_JS.indexOf("{", i);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "{") depth += 1;
          else if (DEFAULT_SHELL_JS[i] === "}") {
            depth -= 1;
            if (depth === 0) return DEFAULT_SHELL_JS.slice(start, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };

      let fetchedEntry: Record<string, unknown> = {
        id: "rec_focus_1",
        title: "Focused entry",
        body: "Body",
        status: "active",
        redactedAt: null,
        attachments: [
          {
            id: "att_focus_1",
            filename: "diagram.png",
            mime: "image/png",
            bytes: 128,
            caption: "Arch",
            previewMode: "image",
          },
        ],
      };
      let closeModalCalls = 0;
      let renderCalls = 0;
      const vmState: Record<string, unknown> = {
        selectRealmSeq: 0,
        bgRefreshSeq: 0,
        foregroundRealmInFlight: 0,
        activeRealmPath: "/ops",
        activeTab: "entries",
        unfiledTriageOpen: false,
        navEpoch: 1,
        serverChangeGen: 1,
        openEntry: null,
        focusedEntryId: "rec_focus_1",
        focusedEntry: { ...fetchedEntry },
        focusedObjectRef: null,
        selectedChain: null,
        selectedObject: null,
        selectedObjectActivePeers: [],
        previousObject: null,
        actorActivity: null,
        canvasSearch: { active: false },
        inspectorPinned: true,
        inspectorOpen: true,
        modal: "attachment-preview",
        attachmentPreview: { entryId: "rec_focus_1", attachment: { id: "att_focus_1" } },
        attachmentLoadingIds: new Set<string>(["att_focus_1"]),
        attachmentTicketSeq: 7,
        pulseListSeq: 0,
        pumpPulseRefreshSeq: 0,
        realmEntriesRevalidating: false,
        whoami: { noPulse: true },
        realms: [{ path: "/ops" }],
      };
      const vmSandbox: Record<string, unknown> = {
        state: vmState,
        activeCanvasSearchUpdater: null,
        document: {
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        CSS: { escape: (s: string) => s },
        client: {
          brief: async () => ({ refType: "realm", brief: { realm: { path: "/ops" } } }),
          ls: async () => ({ objects: [], items: [] }),
          pulse: { list: async () => null },
        },
        advanceNavEpoch: () => {
          vmState.navEpoch = Number(vmState.navEpoch) + 1;
          return vmState.navEpoch;
        },
        cancelActiveTabInkAnim: () => {},
        expandAncestorsForPath: () => {},
        startWorkspaceNavProgress: () => 1,
        stopWorkspaceNavProgress: () => {},
        closePopover: () => {},
        invalidateSearchGeneration: () => {},
        resetRealmSearch: () => {},
        resetObjectStreamSearch: () => {},
        teardownStudioReader: () => {},
        fetchFlatEntry: async () => ({ flat: { ...fetchedEntry }, chainRes: null }),
        loadRealmEntries: async () => ({ ok: true }),
        cacheObjectScopesFromBriefAndRealm: () => {},
        loadUnfiledEntries: async () => {},
        syncStudioSelfCursor: async () => {},
        applyPulsePayload: () => {},
        syncUrlFromState: () => {},
        replaceSidebarInPlace: () => {},
        render: () => {
          renderCalls += 1;
        },
        renderWithNav: () => {
          renderCalls += 1;
        },
        st: (k: string) => k,
        normalizeTabParam: (t: string) => t,
        closeModal: () => {
          closeModalCalls += 1;
          vmState.modal = null;
          vmState.attachmentPreview = null;
        },
      };
      const vmCode = [
        extractFromPackaged("entryAttachmentsSignature"),
        extractFromPackaged("invalidateAttachmentPreview"),
        extractFromPackaged("closeAttachmentPreviewIfStale"),
        extractFromPackaged("selectRealm"),
      ].join("\n\n");
      vm.runInNewContext(vmCode, vmSandbox);

      const vmSelectRealm = vmSandbox.selectRealm as (
        realmPath: string,
        preferredTab?: string,
        opts?: Record<string, unknown>,
      ) => Promise<void>;

      // 1. Background refresh on unchanged focused entry MUST keep preview open and in-flight ticket intact!
      await vmSelectRealm("/ops", undefined, { background: true, skipUrlSync: true });
      expect(renderCalls).toBe(1);
      expect(closeModalCalls).toBe(0);
      expect(vmState.modal).toBe("attachment-preview");
      expect(vmState.attachmentTicketSeq).toBe(7);
      expect((vmState.attachmentLoadingIds as Set<string>).has("att_focus_1")).toBe(true);

      // 2. Background refresh when focused entry becomes redacted MUST dismiss preview & cancel ticket!
      fetchedEntry = {
        ...fetchedEntry,
        status: "retracted",
        redactedAt: "2026-12-08T12:00:00.000Z",
        attachments: [],
      };
      await vmSelectRealm("/ops", undefined, { background: true, skipUrlSync: true });
      expect(renderCalls).toBe(2);
      expect(closeModalCalls).toBe(1);
      expect(vmState.modal).toBeNull();
      expect(vmState.attachmentTicketSeq).toBe(8);

      // 3. Foreground navigation still invalidates open attachment preview
      vmState.modal = "attachment-preview";
      vmState.attachmentPreview = { entryId: "rec_focus_1" };
      await vmSelectRealm("/ops", undefined, { background: false, skipUrlSync: true });
      expect(renderCalls).toBe(3);
      expect(closeModalCalls).toBe(2);
      expect(vmState.modal).toBeNull();
    }

    // ---- P1-5: MindPulse respects drive.frozen on Cookie cursor metadata resolution ----
    {
      const homeP15 = makeTempDir("meru-v090-s2r1-p15-");
      const srv = await startMindServer({
        homeDir: homeP15,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      expect(srv.engine.drive.frozen).toBe(true);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      srv.engine.db.upsertDriveFileMeta({
        realmId: root.id,
        relPath: "legacy-notes.md",
        sha256: sha256Buf("legacy frozen drive file"),
        version: 1,
        updatedBy: "alice",
        updatedAt: new Date().toISOString(),
      });

      const cookie = await loginCookie(srv, root.id, "cursor-human");
      const postPulse = await rawHttpRequest({
        url: `${srv.url}/v1/pulse`,
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: srv.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "tab-frozen-1",
          realmRef: "/",
          cursorRef: "file:legacy-notes.md",
          cursorSeq: 1,
        }),
      });
      expect(postPulse.status).toBe(200);
      const pulseJson = JSON.parse(postPulse.body.toString("utf8")) as {
        cursor?: { realmPath?: string; targetRef?: string } | null;
      };
      expect(pulseJson.cursor?.realmPath).toBe("/");
      expect(pulseJson.cursor?.targetRef).toBeUndefined();

      const listPulse = await rawHttpRequest({
        url: `${srv.url}/v1/pulse`,
        method: "GET",
        headers: { Cookie: cookie },
      });
      expect(listPulse.status).toBe(200);
      expect(listPulse.body.toString("utf8")).not.toContain("legacy-notes.md");
    }

    // ---- P1-6: POST /v1/admin/backup and local CLI admin backup report attachment backup coverage ----
    {
      const homeP16 = makeTempDir("meru-v090-s2r1-p16-");
      const srv = await startMindServer({
        homeDir: homeP16,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const adminTok = srv.createToken({
        actorId: "backup-admin",
        actorKind: "human",
        actorRole: "admin",
        boundRealmId: root.id,
      });
      const content = Buffer.from("backup-note-attachment-bytes");
      const up = await uploadViaHttp({
        srvUrl: srv.url,
        token: adminTok.token,
        filename: "evidence.txt",
        mime: "text/plain",
        content,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: adminTok.token,
      });
      await surf.write({
        in: "/",
        kind: "finding",
        title: "Backup coverage entry",
        body: "Has one active attachment",
        attachments: [{ uploadId: up.uploadId, caption: "Evidence file" }],
      });

      const backupRes = await fetch(`${srv.url}/v1/admin/backup`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "with-attachments" }),
      });
      expect(backupRes.status).toBe(200);
      const backupJson = (await backupRes.json()) as {
        backedUp: boolean;
        activeAttachmentCount: number;
        attachmentsDir?: string;
        attachmentsNote?: string;
      };
      expect(backupJson.backedUp).toBe(true);
      expect(backupJson.activeAttachmentCount).toBe(1);
      expect(backupJson.attachmentsDir).toBe(
        path.join(path.resolve(homeP16), "attachments", "blobs"),
      );
      expect(backupJson.attachmentsNote).toContain("attachments/blobs");
      expect(backupJson.attachmentsNote).toContain("SQLite snapshot");

      // Close server so local CLI can open the exact same store cleanly
      await srv.close();
      openServers.pop();

      const cliOut = path.join(makeTempDir("meru-v090-s2r1-p16-cli-"), "snap.sqlite");
      const cliRes = await runCli(
        ["admin", "backup", "--out", cliOut, "--json"],
        { MERU_MIND_HOME: homeP16 },
      );
      expect(cliRes.exitCode).toBe(0);
      const cliJson = JSON.parse(cliRes.stdout) as {
        backedUp: boolean;
        activeAttachmentCount: number;
        attachmentsDir?: string;
        attachmentsNote?: string;
      };
      expect(cliJson.backedUp).toBe(true);
      expect(cliJson.activeAttachmentCount).toBe(1);
      expect(cliJson.attachmentsDir).toBe(
        path.join(path.resolve(homeP16), "attachments", "blobs"),
      );
      expect(cliJson.attachmentsNote).toContain("attachments/blobs");
    }

    // ---- P2-1: Packaged Studio root breadcrumb has a single clickable control (no duplicate "/" tab stop) ----
    {
      const fnStart = DEFAULT_SHELL_JS.indexOf("function buildTopbarScopeCrumb()");
      const fnEnd = DEFAULT_SHELL_JS.indexOf("function buildTopbar()", fnStart);
      expect(fnStart).toBeGreaterThan(-1);
      expect(fnEnd).toBeGreaterThan(fnStart);
      const fnSource = DEFAULT_SHELL_JS.slice(fnStart, fnEnd);

      const makeEl = (tag: string) => {
        const attrs = new Map<string, string>();
        const el = {
          tagName: tag.toUpperCase(),
          type: "",
          title: "",
          textContent: "",
          className: "",
          dataset: {} as Record<string, string>,
          children: [] as unknown[],
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          appendChild: (c: unknown) => {
            el.children.push(c);
            return c;
          },
          addEventListener: () => {},
        };
        return el;
      };
      const buildCrumb = vm.runInNewContext(`${fnSource}\nbuildTopbarScopeCrumb;`, {
        document: { createElement: makeEl },
        state: {
          realms: [{ path: "/" }, { path: "/ops" }],
          activeRealmPath: "/",
          openEntry: null,
          selectedObject: null,
          actorActivity: { open: false },
          canvasSearch: { active: false },
        },
        getOrgName: () => "Acme",
        st: (k: string) => (k === "rootRealm" ? "Root" : k),
        selectRealm: () => {},
      }) as () => ReturnType<typeof makeEl>;

      const nav = buildCrumb();
      const btns = (nav.children as Array<ReturnType<typeof makeEl>>).filter(
        (c) => c.tagName === "BUTTON",
      );
      const texts = (nav.children as Array<ReturnType<typeof makeEl>>).filter(
        (c) => c.className.includes("scope-crumb-text"),
      );
      expect(btns.map((b) => [b.textContent, b.dataset.realmPath])).toEqual([
        ["Root", "/"],
      ]);
      expect(btns[0]!.getAttribute("aria-current")).toBe("page");
      expect(texts.map((t) => t.textContent)).toEqual(["Acme"]);
    }
  });

  it("14. Blind QA Stage 2 Round 2 regressions (P0-1, P1-1..5, P2-1..2)", async () => {
    // ---- P0-1 & P1-1: Durable directory fsync on ENOENT delete, fail-closed POSIX fsyncDir, and parent hierarchy sync ----
    {
      const baseHome = makeTempDir("meru-v090-s2r2-p01-");
      const attRoot = path.join(baseHome, "attachments");
      const adapter = new LocalSignedAttachmentAdapter({ rootDir: attRoot });
      const blobsDir = adapter.getBlobsDir();
      const tmpDir = path.join(attRoot, "tmp");

      const syncedDirs: string[] = [];
      let failBlobsSyncWith: NodeJS.ErrnoException | null = null;
      const realOpen = fs.promises.open.bind(fs.promises);
      const openSpy = vi
        .spyOn(fs.promises, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          const resolved = path.resolve(String(filePath));
          const fh = await realOpen(filePath, flags as fs.OpenMode, mode);
          const origSync = fh.sync.bind(fh);
          fh.sync = async () => {
            if (failBlobsSyncWith && resolved === blobsDir) {
              throw failBlobsSyncWith;
            }
            syncedDirs.push(resolved);
            return origSync();
          };
          return fh;
        });

      try {
        // P1-1: First-use stageLocalStream durably syncs full directory hierarchy:
        // tmpDir, blobsDir, rootDir, AND path.dirname(rootDir) (baseHome)
        const payload = Buffer.from("durable-dir-hierarchy-bytes");
        const stream = new PassThrough();
        stream.end(payload);
        await adapter.stageLocalStream({
          tmpKey: "stage_p11_1",
          source: stream,
          expectBytes: payload.byteLength,
          expectSha256: sha256Buf(payload),
        });
        expect(syncedDirs).toContain(tmpDir);
        expect(syncedDirs).toContain(blobsDir);
        expect(syncedDirs).toContain(attRoot);
        expect(syncedDirs).toContain(baseHome);

        // P0-1(a): delete() on already-absent key (ENOENT) MUST still fsync blobsDir & tmpDir before returning true
        syncedDirs.length = 0;
        const okMissing = await adapter.delete("already_absent_concurrent_key");
        expect(okMissing).toBe(true);
        expect(syncedDirs).toContain(blobsDir);
        expect(syncedDirs).toContain(tmpDir);

        // P0-1(b): On POSIX, fsyncDir MUST fail closed (never suppress EPERM/EINVAL/EBADF/EISDIR/EIO)
        // so delete() returns false and SQLite NEVER sets purged_at before deletion is durable!
        for (const errCode of ["EPERM", "EINVAL", "EBADF", "EIO"] as const) {
          const fakeErr = Object.assign(new Error(`Simulated ${errCode}`), {
            code: errCode,
          }) as NodeJS.ErrnoException;
          failBlobsSyncWith = fakeErr;
          const delOk = await adapter.delete("already_absent_concurrent_key");
          expect(delOk, `delete() must return false when blobsDir fsync throws ${errCode}`).toBe(
            false,
          );
        }
        failBlobsSyncWith = null;

        // P0-1(c): Missing directory itself (ENOENT on opening directory) is tolerated
        fs.rmSync(blobsDir, { recursive: true, force: true });
        expect(await adapter.delete("key_after_dir_removed")).toBe(true);
      } finally {
        openSpy.mockRestore();
      }
    }

    // ---- P1-2: Stale background selectRealm focused-entry fetch MUST NOT overwrite newer WS redaction ----
    {
      const extractFromPackaged = (name: string): string => {
        const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
        const m = re.exec(DEFAULT_SHELL_JS);
        if (!m) throw new Error(`Function ${name} not found in DEFAULT_SHELL_JS`);
        const start = m.index;
        let parenDepth = 0;
        let i = DEFAULT_SHELL_JS.indexOf("(", start);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "(") parenDepth += 1;
          else if (DEFAULT_SHELL_JS[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) break;
          }
        }
        let depth = 0;
        i = DEFAULT_SHELL_JS.indexOf("{", i);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "{") depth += 1;
          else if (DEFAULT_SHELL_JS[i] === "}") {
            depth -= 1;
            if (depth === 0) return DEFAULT_SHELL_JS.slice(start, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };

      const activeFocused = {
        id: "rec_race_1",
        title: "Sensitive Diagram",
        body: "Original body",
        status: "active",
        redactedAt: null as string | null,
        updatedAt: "2026-12-08T10:00:00.000Z",
        about: [],
        attachments: [
          {
            id: "att_race_1",
            filename: "secret.png",
            mime: "image/png",
            bytes: 256,
            caption: "Secret chip",
            previewMode: "image",
          },
        ],
      };
      const redactedFocused = {
        ...activeFocused,
        title: "[Redacted]",
        body: "",
        status: "retracted",
        redactedAt: "2026-12-08T10:01:00.000Z",
        updatedAt: "2026-12-08T10:01:00.000Z",
        attachments: [],
      };

      let currentServerEntry = activeFocused;
      let notifyPulseStarted: (() => void) | null = null;
      let releasePulseList: (() => void) | null = null;
      const pulseListStarted = new Promise<void>((resolve) => {
        notifyPulseStarted = resolve;
      });
      const pulseListGate = new Promise<void>((resolve) => {
        releasePulseList = resolve;
      });

      let closeModalCalls = 0;
      const vmState: Record<string, unknown> = {
        selectRealmSeq: 0,
        bgRefreshSeq: 0,
        foregroundRealmInFlight: 0,
        activeRealmPath: "/ops",
        activeTab: "entries",
        unfiledTriageOpen: false,
        navEpoch: 1,
        serverChangeGen: 1,
        focusedRevalidateSeq: 0,
        focusedRevalGen: 0,
        openEntry: null,
        focusedEntryId: "rec_race_1",
        focusedEntry: { ...activeFocused },
        focusedObjectRef: null,
        selectedChain: null,
        selectedObject: null,
        selectedObjectActivePeers: [],
        previousObject: null,
        actorActivity: null,
        canvasSearch: { active: false },
        inspectorPinned: true,
        inspectorOpen: true,
        modal: "attachment-preview",
        attachmentPreview: { entryId: "rec_race_1", attachment: { id: "att_race_1" } },
        attachmentLoadingIds: new Set<string>(),
        attachmentTicketSeq: 1,
        pulseListSeq: 0,
        pumpPulseRefreshSeq: 0,
        realmEntriesRevalidating: false,
        whoami: { noPulse: true },
        realms: [{ path: "/ops" }],
      };
      const vmSandbox: Record<string, unknown> = {
        state: vmState,
        activeCanvasSearchUpdater: null,
        document: {
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        CSS: { escape: (s: string) => s },
        client: {
          brief: async () => ({ refType: "realm", brief: { realm: { path: "/ops" } } }),
          ls: async () => ({ objects: [], items: [] }),
          pulse: {
            list: async () => {
              notifyPulseStarted?.();
              await pulseListGate;
              return null;
            },
          },
        },
        advanceNavEpoch: () => {
          vmState.navEpoch = Number(vmState.navEpoch) + 1;
          return vmState.navEpoch;
        },
        cancelActiveTabInkAnim: () => {},
        expandAncestorsForPath: () => {},
        startWorkspaceNavProgress: () => 1,
        stopWorkspaceNavProgress: () => {},
        closePopover: () => {},
        invalidateSearchGeneration: () => {},
        resetRealmSearch: () => {},
        resetObjectStreamSearch: () => {},
        teardownStudioReader: () => {},
        fetchFlatEntry: async () => ({
          flat: {
            ...currentServerEntry,
            attachments: [...currentServerEntry.attachments],
          },
          chainRes: null,
        }),
        loadRealmEntries: async () => ({ ok: true }),
        cacheObjectScopesFromBriefAndRealm: () => {},
        loadUnfiledEntries: async () => {},
        syncStudioSelfCursor: async () => {},
        applyPulsePayload: () => {},
        syncUrlFromState: () => {},
        replaceSidebarInPlace: () => {},
        render: () => {},
        renderWithNav: () => {},
        st: (k: string) => k,
        normalizeTabParam: (t: string) => t,
        closeModal: () => {
          closeModalCalls += 1;
          vmState.modal = null;
          vmState.attachmentPreview = null;
        },
      };
      const vmCode = [
        extractFromPackaged("entryObjectLinkSignature"),
        extractFromPackaged("entryAttachmentsSignature"),
        extractFromPackaged("invalidateAttachmentPreview"),
        extractFromPackaged("closeAttachmentPreviewIfStale"),
        extractFromPackaged("revalidateFocusedEntryOnWsChange"),
        extractFromPackaged("selectRealm"),
      ].join("\n\n");
      vm.runInNewContext(vmCode, vmSandbox);

      const vmSelectRealm = vmSandbox.selectRealm as (
        realmPath: string,
        preferredTab?: string,
        opts?: Record<string, unknown>,
      ) => Promise<void>;
      const vmRevalidateFocused = vmSandbox.revalidateFocusedEntryOnWsChange as (
        entryId: string,
      ) => Promise<void>;

      // 1. Kick off background selectRealm while entry is still active (with attachment chip)
      const staleBgRefresh = vmSelectRealm("/ops", undefined, {
        background: true,
        skipUrlSync: true,
      });
      await pulseListStarted;

      // 2. While selectRealm awaits client.pulse.list(), WS redaction arrives and revalidates focusedEntry!
      vmState.serverChangeGen = Number(vmState.serverChangeGen) + 1;
      currentServerEntry = redactedFocused;
      await vmRevalidateFocused("rec_race_1");
      expect(closeModalCalls).toBe(1);
      expect(vmState.modal).toBeNull();
      expect((vmState.focusedEntry as typeof redactedFocused).attachments).toEqual([]);
      expect((vmState.focusedEntry as typeof redactedFocused).redactedAt).toBe(
        redactedFocused.redactedAt,
      );

      // 3. Release older background selectRealm — MUST discard stale pre-redaction focusedEntryCheck!
      releasePulseList!();
      await staleBgRefresh;
      const finalFocused = vmState.focusedEntry as typeof redactedFocused;
      expect(finalFocused.status).toBe("retracted");
      expect(finalFocused.redactedAt).toBe(redactedFocused.redactedAt);
      expect(finalFocused.attachments).toEqual([]);
      expect(vmState.modal).toBeNull();
    }

    // ---- P1-3: MindPulse driveFrozen strips restored & projected assetClass: "drive" activity ----
    {
      const homeP13 = makeTempDir("meru-v090-s2r2-p13-");
      const srv = await startMindServer({
        homeDir: homeP13,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "alice",
        actorKind: "human",
        actorRole: "admin",
        boundRealmId: root.id,
      });
      const principal = {
        tokenId: tok.record.id,
        orgId: srv.orgId,
        actor: { id: "alice", kind: "human" as const, role: "admin" as const },
        boundRealmId: root.id,
        boundSource: "token" as const,
        authKind: "bearer" as const,
        writeScope: "self" as const,
      };
      const t0 = Date.now();
      const driveEnabledPulse = new MindPulseStore({ driveFrozen: false });
      driveEnabledPulse.observe({
        db: srv.engine.db,
        principal,
        sessionTag: "sess-drive-mix",
        realmId: root.id,
        actionKind: "write",
        assetClass: "drive",
        activity: "Updated legacy-secret-roadmap.md",
        targetRef: "file:legacy-secret-roadmap.md",
        updateCursor: true,
        nowMs: t0,
      });
      driveEnabledPulse.observe({
        db: srv.engine.db,
        principal,
        sessionTag: "sess-drive-mix",
        realmId: root.id,
        actionKind: "read",
        assetClass: "ledger",
        activity: "Reviewed release checklist",
        nowMs: t0 + 100,
      });

      const snapPath = path.join(homeP13, "pulse-v5-drive.json");
      driveEnabledPulse.saveSnapshot(snapPath, t0 + 200);
      expect(fs.readFileSync(snapPath, "utf8")).toContain("legacy-secret-roadmap.md");

      // Load v5 snapshot into a frozen-Drive MindPulseStore (both with db and without db)
      const frozenWithDb = new MindPulseStore({ driveFrozen: true });
      const restoredCountWithDb = frozenWithDb.loadSnapshot(snapPath, {
        db: srv.engine.db,
        nowMs: t0 + 500,
      });
      expect(restoredCountWithDb).toBe(1);
      const visibleWithDb = frozenWithDb.listVisibleWithNow({
        db: srv.engine.db,
        principal,
        nowMs: t0 + 600,
      });
      const jsonWithDb = JSON.stringify(visibleWithDb);
      expect(jsonWithDb).not.toContain("legacy-secret-roadmap.md");
      expect(jsonWithDb).toContain("Reviewed release checklist");
      expect(visibleWithDb.pulses[0]?.lastWrite ?? null).toBeNull();

      const frozenNoDb = new MindPulseStore({ driveFrozen: true });
      const restoredCountNoDb = frozenNoDb.loadSnapshot(snapPath, t0 + 500);
      expect(restoredCountNoDb).toBe(1);
      const visibleNoDb = frozenNoDb.listVisibleWithNow({
        db: srv.engine.db,
        principal,
        nowMs: t0 + 600,
      });
      const jsonNoDb = JSON.stringify(visibleNoDb);
      expect(jsonNoDb).not.toContain("legacy-secret-roadmap.md");
      expect(jsonNoDb).toContain("Reviewed release checklist");
      expect(visibleNoDb.pulses[0]?.lastWrite ?? null).toBeNull();

      // Direct live observe() of Drive-class activity on frozen server MUST also stay hidden
      frozenWithDb.observe({
        db: srv.engine.db,
        principal,
        sessionTag: "sess-live-frozen",
        realmId: root.id,
        actionKind: "write",
        assetClass: "drive",
        activity: "Wrote live-hidden-drive.md",
        targetRef: "file:live-hidden-drive.md",
        updateCursor: true,
        nowMs: t0 + 700,
      });
      const afterLive = frozenWithDb.listVisibleWithNow({
        db: srv.engine.db,
        principal,
        nowMs: t0 + 800,
      });
      expect(JSON.stringify(afterLive)).not.toContain("live-hidden-drive.md");
    }

    // ---- P1-4: Absolute-form HTTP & WS request targets classified inside content boundary with full CSP ----
    {
      const homeP14 = makeTempDir("meru-v090-s2r2-p14-");
      const srv = await startMindServer({
        homeDir: homeP14,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: "https://mind.example.com",
        contentBaseUrl: "https://content.example.com",
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "p14-tester",
        actorKind: "human",
        boundRealmId: root.id,
      });

      const sendRawTcp = (lines: string[]): Promise<string> =>
        new Promise((resolve, reject) => {
          const sock = net.createConnection(
            { host: "127.0.0.1", port: srv.port },
            () => {
              sock.write(`${lines.join("\r\n")}\r\n\r\n`);
            },
          );
          let out = "";
          sock.on("data", (d) => {
            out += d.toString("utf8");
          });
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });

      // (a) Absolute-form HTTP traversal `/_meru/content/../v1/whoami` MUST NOT fall through to `/v1/whoami`!
      const httpAbsTraversal = await sendRawTcp([
        `GET http://127.0.0.1:${srv.port}/_meru/content/../v1/whoami HTTP/1.1`,
        "Host: mind.example.com",
        `Authorization: Bearer ${tok.token}`,
        "Connection: close",
      ]);
      expect(httpAbsTraversal.startsWith("HTTP/1.1 400")).toBe(true);
      const lowHttp = httpAbsTraversal.toLowerCase();
      expect(lowHttp).toContain("content-security-policy: sandbox; default-src 'none'");
      expect(lowHttp).toContain("frame-ancestors https://mind.example.com");
      expect(lowHttp).toContain("x-content-type-options: nosniff");
      expect(lowHttp).toContain("referrer-policy: no-referrer");
      expect(httpAbsTraversal).not.toContain("p14-tester");

      // (b) Absolute-form targeting configured content authority host while passing app Host header
      const httpAbsContentHost = await sendRawTcp([
        "GET http://content.example.com/v1/whoami HTTP/1.1",
        "Host: mind.example.com",
        `Authorization: Bearer ${tok.token}`,
        "Connection: close",
      ]);
      expect(httpAbsContentHost.startsWith("HTTP/1.1 404")).toBe(true);
      expect(httpAbsContentHost.toLowerCase()).toContain(
        "content-security-policy: sandbox; default-src 'none'",
      );
      expect(httpAbsContentHost.toLowerCase()).toContain(
        "frame-ancestors https://mind.example.com",
      );
      expect(httpAbsContentHost).not.toContain("p14-tester");

      // (c) Absolute-form WebSocket upgrade traversal `/_meru/content/../v1/ws` MUST reject 404 with mandatory CSP
      for (const wsAbsTarget of [
        `http://127.0.0.1:${srv.port}/_meru/content/../v1/ws`,
        "http://content.example.com/v1/ws",
      ]) {
        const key = crypto.randomBytes(16).toString("base64");
        const wsAbsResp = await sendRawTcp([
          `GET ${wsAbsTarget} HTTP/1.1`,
          "Host: mind.example.com",
          "Origin: https://mind.example.com",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
        ]);
        expect(wsAbsResp.startsWith("HTTP/1.1 404 Not Found")).toBe(true);
        const lowWs = wsAbsResp.toLowerCase();
        expect(lowWs).toContain("content-security-policy: sandbox; default-src 'none'");
        expect(lowWs).toContain("frame-ancestors https://mind.example.com");
        expect(lowWs).toContain("x-content-type-options: nosniff");
        expect(lowWs).toContain("referrer-policy: no-referrer");
      }
    }

    // ---- P1-5: Backup docs & admin backup attachmentsNote document race-free snapshot/quiesce & restore check ----
    {
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
      const deployDoc = fs.readFileSync(
        path.join(repoRoot, "docs", "deployment-and-frontend.md"),
        "utf8",
      );
      const readmeEn = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
      const readmeZh = fs.readFileSync(path.join(repoRoot, "README.zh-CN.md"), "utf8");
      for (const docText of [deployDoc, readmeEn, readmeZh]) {
        expect(docText).toContain(
          "SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL",
        );
        expect(docText).toMatch(/APFS|ZFS|LVM|EBS/);
        expect(docText).toMatch(/quiesce|静默/);
      }

      const homeP15 = makeTempDir("meru-v090-s2r2-p15-");
      const srv = await startMindServer({
        homeDir: homeP15,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const adminTok = srv.createToken({
        actorId: "p15-admin",
        actorKind: "human",
        actorRole: "admin",
        boundRealmId: root.id,
      });
      const up = await uploadViaHttp({
        srvUrl: srv.url,
        token: adminTok.token,
        filename: "p15.txt",
        mime: "text/plain",
        content: Buffer.from("p15-backup-guidance-test"),
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: adminTok.token,
      });
      await surf.write({
        in: "/",
        kind: "finding",
        title: "P1-5 backup guidance entry",
        body: "Has attachment",
        attachments: [{ uploadId: up.uploadId, caption: "P15" }],
      });
      const backupRes = await fetch(`${srv.url}/v1/admin/backup`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "p15-check" }),
      });
      expect(backupRes.status).toBe(200);
      const backupJson = (await backupRes.json()) as { attachmentsNote?: string };
      expect(backupJson.attachmentsNote).toContain("atomic filesystem/volume snapshot");
      expect(backupJson.attachmentsNote).toContain("entry_blobs.storage_key");
      expect(backupJson.attachmentsNote).toContain("race");
    }

    // ---- P2-1 & P2-2: HEAD ignores Range (RFC 9110 §14.2) & explicit download=true ticket + Studio download button ----
    {
      const homeP2 = makeTempDir("meru-v090-s2r2-p2-");
      const srv = await startMindServer({
        homeDir: homeP2,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "p2-tester",
        actorKind: "human",
        boundRealmId: root.id,
      });

      const pngBytes = Buffer.from("0123456789ABCDEF");
      const up = await uploadViaHttp({
        srvUrl: srv.url,
        token: tok.token,
        filename: "chart.png",
        mime: "image/png",
        content: pngBytes,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });
      const written = await surf.write({
        in: "/",
        kind: "finding",
        title: "P2 media entry",
        body: "Image for HEAD Range + download disposition test",
        attachments: [{ uploadId: up.uploadId, caption: "Chart" }],
      });
      const attId = srv.engine.db.listEntryBlobsByEntryId(written.record.id)[0]!.id;

      // Default ticket for image -> previewMode: "image" -> Content-Disposition: inline
      const inlineTicket = await surf.getAttachmentDownloadTicket(attId);
      expect(inlineTicket.previewMode).toBe("image");
      const inlineRes = await rawHttpRequest({ url: inlineTicket.url, method: "GET" });
      expect(inlineRes.status).toBe(200);
      expect(String(inlineRes.headers["content-disposition"])).toMatch(/^inline;/);

      // P2-1: HEAD with valid Range AND unsatisfiable Range both return 200 OK full metadata
      for (const rangeHeader of ["bytes=0-3", "bytes=99999-"]) {
        const headRes = await rawHttpRequest({
          url: inlineTicket.url,
          method: "HEAD",
          headers: { Range: rangeHeader },
        });
        expect(headRes.status).toBe(200);
        expect(headRes.headers["content-length"]).toBe(String(pngBytes.byteLength));
        expect(headRes.headers["accept-ranges"]).toBe("bytes");
        expect(headRes.headers["content-range"]).toBeUndefined();
        expect(headRes.body.byteLength).toBe(0);
        assertMandatoryContentSecurityHeaders(headRes.headers, {
          expectAllowScripts: false,
        });
      }

      // P2-2(a): Explicit download=true ticket -> previewMode: "download" -> Content-Disposition: attachment
      const dlTicket = await surf.getAttachmentDownloadTicket(attId, { download: true });
      expect(dlTicket.previewMode).toBe("download");
      const dlRes = await rawHttpRequest({ url: dlTicket.url, method: "GET" });
      expect(dlRes.status).toBe(200);
      expect(String(dlRes.headers["content-disposition"])).toMatch(/^attachment;/);
      expect(String(dlRes.headers["content-disposition"])).toContain("chart.png");
      expect(dlRes.body.equals(pngBytes)).toBe(true);
      assertMandatoryContentSecurityHeaders(dlRes.headers, {
        expectAllowScripts: false,
      });

      // P2-2(b): Packaged client.js forwards download=true query param
      const fetchedUrls: string[] = [];
      const clientFactory = vm.runInNewContext(
        `${CLIENT_JS_SOURCE.replace(/^export\s+/gm, "")}\ncreateMindClient;`,
        {
          fetch: async (url: string) => {
            fetchedUrls.push(url);
            const body = JSON.stringify({
              url: "https://content.example.com/_meru/content/att_1?t=dl",
              previewMode: "download",
              filename: "chart.png",
            });
            return {
              ok: true,
              status: 200,
              headers: new Headers({ "content-type": "application/json" }),
              text: async () => body,
              json: async () => JSON.parse(body),
            };
          },
          URL,
          URLSearchParams,
          encodeURIComponent,
          HTMLElement: class {},
          customElements: { get: () => undefined, define: () => {} },
          window: { location: { origin: "https://mind.example.com" } },
        },
      ) as () => {
        attachments: {
          ticket: (
            id: string,
            opts?: { download?: boolean; includeDescendantSeabed?: boolean },
          ) => Promise<Record<string, unknown>>;
        };
      };
      const uiClient = clientFactory();
      await uiClient.attachments.ticket(attId, {
        download: true,
        includeDescendantSeabed: true,
      });
      expect(fetchedUrls[0]).toContain("download=true");
      expect(fetchedUrls[0]).toContain("include_descendant_seabed=true");

      // P2-2(c): Packaged Studio preview download button is a <button type="button"> that requests a fresh
      // download-disposition ticket on click and triggers download from that URL (never reusing inline URL)
      expect(DEFAULT_SHELL_JS).toContain("async function downloadAttachmentByClick(");
      expect(DEFAULT_SHELL_JS).toContain("download: true,");
      expect(DEFAULT_SHELL_JS).not.toContain('dlLink.dataset.ui = "attachment-preview-download"');

      const extractFromPackaged = (name: string): string => {
        const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
        const m = re.exec(DEFAULT_SHELL_JS);
        if (!m) throw new Error(`Function ${name} not found in DEFAULT_SHELL_JS`);
        const start = m.index;
        let parenDepth = 0;
        let i = DEFAULT_SHELL_JS.indexOf("(", start);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "(") parenDepth += 1;
          else if (DEFAULT_SHELL_JS[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) break;
          }
        }
        let depth = 0;
        i = DEFAULT_SHELL_JS.indexOf("{", i);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "{") depth += 1;
          else if (DEFAULT_SHELL_JS[i] === "}") {
            depth -= 1;
            if (depth === 0) return DEFAULT_SHELL_JS.slice(start, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };

      const ticketCalls: Array<{ id: string; opts: Record<string, unknown> | undefined }> = [];
      const triggeredDownloads: Array<{ url: string; filename: string }> = [];
      const dlVmSandbox: Record<string, unknown> = {
        state: {
          navEpoch: 2,
          attachmentTicketSeq: 0,
          openEntry: { id: "rec_p2", includeDescendantSeabed: true },
          focusedEntry: null,
        },
        client: {
          attachments: {
            ticket: async (id: string, opts?: Record<string, unknown>) => {
              ticketCalls.push({ id, opts });
              return {
                url: "https://content.example.com/_meru/content/att_dl?t=fresh_dl",
                filename: "chart.png",
                previewMode: "download",
              };
            },
          },
        },
        isSafeAttachmentUrl: (u: string) =>
          typeof u === "string" && /^https?:\/\//.test(u),
        triggerAttachmentDownload: (url: string, filename: string) => {
          triggeredDownloads.push({ url, filename });
        },
        showToast: () => {},
        st: (k: string) => k,
      };
      vm.runInNewContext(
        [
          extractFromPackaged("requestAttachmentTicket"),
          extractFromPackaged("downloadAttachmentByClick"),
        ].join("\n\n"),
        dlVmSandbox,
      );
      const vmDownloadClick = dlVmSandbox.downloadAttachmentByClick as (
        att: Record<string, unknown>,
        entryId: string,
        triggerEl?: Record<string, unknown> | null,
        opts?: Record<string, unknown>,
      ) => Promise<void>;
      const fakeBtn = {
        disabled: false,
        classList: { add: () => {}, remove: () => {} },
        setAttribute: () => {},
        removeAttribute: () => {},
      };
      await vmDownloadClick(
        { id: attId, filename: "chart.png" },
        "rec_p2",
        fakeBtn,
        { includeDescendantSeabed: true },
      );
      expect(ticketCalls).toEqual([
        { id: attId, opts: { download: true, includeDescendantSeabed: true } },
      ]);
      expect(triggeredDownloads).toEqual([
        {
          url: "https://content.example.com/_meru/content/att_dl?t=fresh_dl",
          filename: "chart.png",
        },
      ]);
      expect(fakeBtn.disabled).toBe(false);
    }
  });

  it("15. Blind QA Stage 2 Round 3 final polish regressions (P0-1, P1-1..5, P2-1..2)", async () => {
    // ---- P0-1: WAL-safe coordinated/quiesced backup guidance & bytes + SHA-256 restore verification ----
    {
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
      const deployDoc = fs.readFileSync(
        path.join(repoRoot, "docs", "deployment-and-frontend.md"),
        "utf8",
      );
      const readmeEn = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
      const readmeZh = fs.readFileSync(path.join(repoRoot, "README.zh-CN.md"), "utf8");
      for (const docText of [deployDoc, readmeEn, readmeZh]) {
        expect(docText).toContain("mind.sqlite-wal");
        expect(docText).toContain("mind.sqlite-shm");
        expect(docText).toContain("VACUUM INTO");
        expect(docText).toContain(
          "SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL",
        );
        expect(docText).toMatch(/bytes/);
        expect(docText).toMatch(/SHA-256/i);
      }

      const homeP01 = makeTempDir("meru-v090-s2r3-p01-");
      const srv = await startMindServer({
        homeDir: homeP01,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const adminTok = srv.createToken({
        actorId: "s2r3-admin",
        actorKind: "human",
        actorRole: "admin",
        boundRealmId: root.id,
      });
      const up = await uploadViaHttp({
        srvUrl: srv.url,
        token: adminTok.token,
        filename: "wal-note.txt",
        mime: "text/plain",
        content: Buffer.from("wal-safe-backup-check"),
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: adminTok.token,
      });
      await surf.write({
        in: "/",
        kind: "finding",
        title: "P0-1 WAL backup note entry",
        body: "Entry with active attachment",
        attachments: [{ uploadId: up.uploadId, caption: "WAL check" }],
      });

      const httpBackupRes = await fetch(`${srv.url}/v1/admin/backup`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "s2r3-wal-check" }),
      });
      expect(httpBackupRes.status).toBe(200);
      const httpBackupJson = (await httpBackupRes.json()) as { attachmentsNote?: string };
      expect(httpBackupJson.attachmentsNote).toContain("WAL");
      expect(httpBackupJson.attachmentsNote).toContain("mind.sqlite-wal");
      expect(httpBackupJson.attachmentsNote).toContain("VACUUM INTO");
      expect(httpBackupJson.attachmentsNote).toContain(
        "SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL",
      );
      expect(httpBackupJson.attachmentsNote).toContain("SHA-256");

      await srv.close();
      openServers.pop();

      const cliOut = path.join(makeTempDir("meru-v090-s2r3-p01-cli-"), "cli-wal-backup.sqlite");
      const cliRun = await runCli(
        ["admin", "backup", "--out", cliOut, "--json"],
        { MERU_MIND_HOME: homeP01 },
      );
      expect(cliRun.exitCode).toBe(0);
      const cliJson = JSON.parse(cliRun.stdout) as { attachmentsNote?: string };
      expect(cliJson.attachmentsNote).toContain("WAL");
      expect(cliJson.attachmentsNote).toContain("mind.sqlite-wal");
      expect(cliJson.attachmentsNote).toContain("VACUUM INTO");
      expect(cliJson.attachmentsNote).toContain(
        "SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL",
      );
      expect(cliJson.attachmentsNote).toContain("SHA-256");
    }

    // ---- P1-1 & P1-2: Segment-walk content boundary, RFC 9112 §3.2.2 authority precedence, and checkExpectation CSP ----
    {
      const homeNet = makeTempDir("meru-v090-s2r3-net-");
      const srv = await startMindServer({
        homeDir: homeNet,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: "https://mind.example.com",
        contentBaseUrl: "https://content.example.com:8443",
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "s2r3-net-user",
        actorKind: "human",
        boundRealmId: root.id,
      });

      // Stage a real attachment so we can test a valid signed ticket on wrong vs exact absolute-form authority port
      const secretPayload = Buffer.from("TOP_SECRET_ATTACHMENT_BYTES_P11");
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });
      const uploadTicket = await surf.createUploadTicket({
        filename: "p11.txt",
        mime: "text/plain",
        bytes: secretPayload.byteLength,
        sha256: sha256Buf(secretPayload),
      });
      const putUrlObj = new URL(uploadTicket.uploadUrl);
      const putRes = await rawHttpRequest({
        url: `${srv.url}${putUrlObj.pathname}${putUrlObj.search}`,
        method: "PUT",
        headers: {
          Host: "content.example.com:8443",
          ...uploadTicket.headers,
        },
        body: secretPayload,
      });
      expect(putRes.status).toBe(200);
      const written = await surf.write({
        in: "/",
        kind: "finding",
        title: "P1-1 authority precedence",
        body: "Valid attachment for port-precedence test",
        attachments: [{ uploadId: uploadTicket.uploadId, caption: "P1-1" }],
      });
      const attId = srv.engine.db.listEntryBlobsByEntryId(written.record.id)[0]!.id;
      const dlTicket = await surf.getAttachmentDownloadTicket(attId);
      const dlUrlObj = new URL(dlTicket.url);
      const validContentPathAndQuery = `${dlUrlObj.pathname}${dlUrlObj.search}`;

      const sendRawTcp = (lines: string[]): Promise<string> =>
        new Promise((resolve, reject) => {
          const sock = net.createConnection(
            { host: "127.0.0.1", port: srv.port },
            () => {
              sock.write(`${lines.join("\r\n")}\r\n\r\n`);
            },
          );
          let out = "";
          sock.on("data", (d) => {
            out += d.toString("utf8");
          });
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });

      // P1-1(a): HTTP targets that enter `/_meru/content` mid-traversal and pop back out MUST be rejected
      // with 400 + full sandbox CSP + nosniff + no-referrer, NEVER reaching `/v1/whoami`!
      for (const badPath of [
        "/foo/../_meru/content/../v1/whoami",
        "/foo/../_meru/content/../../v1/whoami",
        "/foo/%2e%2e/_meru/content/%2e%2e/%2e%2e/v1/whoami",
        "//_meru/content/../v1/whoami",
      ]) {
        const resp = await sendRawTcp([
          `GET ${badPath} HTTP/1.1`,
          "Host: mind.example.com",
          `Authorization: Bearer ${tok.token}`,
          "Connection: close",
        ]);
        expect(resp.startsWith("HTTP/1.1 400"), `Expected 400 for ${badPath}, got: ${resp.slice(0, 80)}`).toBe(
          true,
        );
        const low = resp.toLowerCase();
        expect(low).toContain("content-security-policy: sandbox; default-src 'none'");
        expect(low).toContain("frame-ancestors https://mind.example.com");
        expect(low).toContain("x-content-type-options: nosniff");
        expect(low).toContain("referrer-policy: no-referrer");
        expect(resp).not.toContain("s2r3-net-user");
      }

      // P1-1(b): WebSocket upgrade targets entering `/_meru/content` mid-traversal MUST reject 404 + full CSP!
      for (const badWsPath of [
        "/foo/../_meru/content/../v1/ws",
        "/foo/../_meru/content/../../v1/ws",
      ]) {
        const key = crypto.randomBytes(16).toString("base64");
        const wsResp = await sendRawTcp([
          `GET ${badWsPath} HTTP/1.1`,
          "Host: mind.example.com",
          "Origin: https://mind.example.com",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
        ]);
        expect(wsResp.startsWith("HTTP/1.1 404 Not Found")).toBe(true);
        const lowWs = wsResp.toLowerCase();
        expect(lowWs).toContain("content-security-policy: sandbox; default-src 'none'");
        expect(lowWs).toContain("frame-ancestors https://mind.example.com");
        expect(lowWs).toContain("x-content-type-options: nosniff");
        expect(lowWs).toContain("referrer-policy: no-referrer");
      }

      // P1-1(c): RFC 9112 §3.2.2 absolute-form authority takes precedence over Host for BOTH host & port!
      // Wrong port `9999` in absolute-form MUST be rejected with 404 + sandbox CSP even when Host has exact `:8443`!
      const wrongAbsPortResp = await sendRawTcp([
        `GET http://content.example.com:9999${validContentPathAndQuery} HTTP/1.1`,
        "Host: content.example.com:8443",
        "Connection: close",
      ]);
      expect(wrongAbsPortResp.startsWith("HTTP/1.1 404")).toBe(true);
      const lowWrongPort = wrongAbsPortResp.toLowerCase();
      expect(lowWrongPort).toContain("content-security-policy: sandbox; default-src 'none'");
      expect(lowWrongPort).toContain("frame-ancestors https://mind.example.com");
      expect(lowWrongPort).toContain("x-content-type-options: nosniff");
      expect(lowWrongPort).toContain("referrer-policy: no-referrer");
      expect(wrongAbsPortResp).not.toContain("TOP_SECRET_ATTACHMENT_BYTES_P11");

      // Exact port `8443` in absolute-form succeeds even when Host header differs
      const exactAbsPortResp = await sendRawTcp([
        `GET http://content.example.com:8443${validContentPathAndQuery} HTTP/1.1`,
        "Host: mind.example.com",
        "Connection: close",
      ]);
      expect(exactAbsPortResp.startsWith("HTTP/1.1 200")).toBe(true);
      expect(exactAbsPortResp).toContain("TOP_SECRET_ATTACHMENT_BYTES_P11");

      // P1-2: Unsupported Expect header on content boundary returns 417 WITH mandatory sandbox CSP!
      for (const expectTarget of [
        `/_meru/content/${attId}`,
        "/foo/../_meru/content/../../v1/whoami",
      ]) {
        const expResp = await sendRawTcp([
          `GET ${expectTarget} HTTP/1.1`,
          "Host: content.example.com:8443",
          "Expect: unknown-expectation",
          "Connection: close",
        ]);
        expect(expResp.startsWith("HTTP/1.1 417")).toBe(true);
        const lowExp = expResp.toLowerCase();
        expect(lowExp).toContain("content-security-policy: sandbox; default-src 'none'");
        expect(lowExp).toContain("frame-ancestors https://mind.example.com");
        expect(lowExp).toContain("x-content-type-options: nosniff");
        expect(lowExp).toContain("referrer-policy: no-referrer");
        expect(lowExp).toContain("cache-control: private, no-store");
      }

      // Non-content route with unsupported Expect returns standard 417 JSON error
      const nonContentExp = await sendRawTcp([
        "GET /v1/health HTTP/1.1",
        "Host: mind.example.com",
        "Expect: unknown-expectation",
        "Connection: close",
      ]);
      expect(nonContentExp.startsWith("HTTP/1.1 417")).toBe(true);
      expect(nonContentExp).toContain('"error":"invalid_input"');
    }

    // ---- P1-3: promote() retry when finalFile already exists syncs BOTH blobsDir AND tmpDir ----
    {
      const baseHome = makeTempDir("meru-v090-s2r3-p13-");
      const attRoot = path.join(baseHome, "attachments");
      const adapter = new LocalSignedAttachmentAdapter({ rootDir: attRoot });
      const blobsDir = adapter.getBlobsDir();
      const tmpDir = path.join(attRoot, "tmp");
      const payload = Buffer.from("promote-retry-sync-both-dirs");
      const digest = sha256Buf(payload);
      const src = new PassThrough();
      src.end(payload);
      await adapter.stageLocalStream({
        tmpKey: "tmp_p13_retry",
        finalKey: "blob_p13_retry",
        source: src,
        expectBytes: payload.byteLength,
        expectSha256: digest,
      });

      const syncedPaths: string[] = [];
      let failNextTmpDirSync = true;
      const realOpen = fs.promises.open.bind(fs.promises);
      const openSpy = vi
        .spyOn(fs.promises, "open")
        .mockImplementation(async (filePath, flags, mode) => {
          const resolved = path.resolve(String(filePath));
          const fh = await realOpen(filePath, flags as fs.OpenMode, mode);
          const origSync = fh.sync.bind(fh);
          fh.sync = async () => {
            if (failNextTmpDirSync && resolved === tmpDir) {
              failNextTmpDirSync = false;
              throw Object.assign(new Error("Simulated tmpDir fsync EIO"), {
                code: "EIO",
              });
            }
            syncedPaths.push(resolved);
            return origSync();
          };
          return fh;
        });

      try {
        // First promote renames tmp -> final, syncs blobsDir, then fails during final tmpDir sync!
        await expect(
          adapter.promote({
            tmpKey: "tmp_p13_retry",
            finalKey: "blob_p13_retry",
            expectBytes: payload.byteLength,
            expectSha256: digest,
          }),
        ).rejects.toThrow("Simulated tmpDir fsync EIO");
        expect(adapter.hasCommittedObject("blob_p13_retry", payload.byteLength)).toBe(true);

        // Retry promote(): finalFile already exists -> MUST sync finalFile, blobsDir, AND tmpDir!
        syncedPaths.length = 0;
        await adapter.promote({
          tmpKey: "tmp_p13_retry",
          finalKey: "blob_p13_retry",
          expectBytes: payload.byteLength,
          expectSha256: digest,
        });
        expect(syncedPaths).toContain(path.join(blobsDir, "blob_p13_retry"));
        expect(syncedPaths).toContain(blobsDir);
        expect(syncedPaths).toContain(tmpDir);
      } finally {
        openSpy.mockRestore();
      }
    }

    // ---- P1-4: stageLocalStream enforces single-use, in-flight mutex, & post-promotion protection ----
    {
      const attRoot = makeTempDir("meru-v090-s2r3-p14-");
      const adapter = new LocalSignedAttachmentAdapter({ rootDir: attRoot });
      const payload = Buffer.from("single-use-local-stage-bytes");
      const digest = sha256Buf(payload);

      // (a) Concurrent in-flight staging on same tmpKey MUST reject CONFLICT immediately
      const slowStream = new PassThrough();
      const firstStage = adapter.stageLocalStream({
        tmpKey: "tmp_p14_single",
        finalKey: "blob_p14_single",
        source: slowStream,
        expectBytes: payload.byteLength,
        expectSha256: digest,
      });
      const dupStream = new PassThrough();
      dupStream.end(payload);
      await expect(
        adapter.stageLocalStream({
          tmpKey: "tmp_p14_single",
          finalKey: "blob_p14_single",
          source: dupStream,
          expectBytes: payload.byteLength,
          expectSha256: digest,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      slowStream.end(payload);
      await firstStage;

      // (b) Promote tmp -> final, then re-staging with same tmpKey + finalKey MUST reject CONFLICT!
      await adapter.promote({
        tmpKey: "tmp_p14_single",
        finalKey: "blob_p14_single",
        expectBytes: payload.byteLength,
        expectSha256: digest,
      });
      const replayAfterPromote = new PassThrough();
      replayAfterPromote.end(payload);
      await expect(
        adapter.stageLocalStream({
          tmpKey: "tmp_p14_single",
          finalKey: "blob_p14_single",
          source: replayAfterPromote,
          expectBytes: payload.byteLength,
          expectSha256: digest,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(adapter.hasStagedObject("tmp_p14_single", payload.byteLength)).toBe(false);

      // (c) Reservation acceptance guard (`canAcceptUpload`) rejects expired/consumed uploadId
      const rejectedStream = new PassThrough();
      rejectedStream.end(payload);
      await expect(
        adapter.stageLocalStream({
          uploadId: "upl_expired_p14",
          tmpKey: "tmp_p14_rejected",
          finalKey: "blob_p14_rejected",
          canAcceptUpload: () => false,
          source: rejectedStream,
          expectBytes: payload.byteLength,
          expectSha256: digest,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }

    // ---- P1-5: Persistent cross-run cursor + unbounded startup traversal for expired pending_uploads ----
    {
      const homeP15 = makeTempDir("meru-v090-s2r3-p15-");
      const eng = await createMindEngine({ homeDir: homeP15, enableVector: false });
      openEngines.push(eng);
      const { org, rootRealm } = eng.ledger.createOrg({
        name: "PendingSweepOrg",
        isPersonalRoot: true,
        policy: "open",
      });

      const baseMs = Date.parse("2026-12-08T12:00:00.000Z");
      const failKeys = new Set<string>();
      const deletedKeys: string[] = [];
      const stubStorage: AttachmentStoragePort = {
        kind: "local",
        signUpload: () => ({ method: "PUT", url: "", headers: {} }),
        promote: async () => {},
        signDownload: () => "",
        delete: async (key: string) => {
          if (failKeys.has(key)) return false;
          deletedKeys.push(key);
          return true;
        },
        sweepTmp: async () => 0,
        directOrigins: () => [],
      };

      const seedExpiredPending = (
        id: string,
        offsetSec: number,
        shouldFail: boolean,
      ) => {
        const expIso = new Date(baseMs + offsetSec * 1000).toISOString();
        const tmpKey = `tmp_${id}`;
        const storageKey = `blob_${id}`;
        if (shouldFail) {
          failKeys.add(tmpKey);
          failKeys.add(storageKey);
        }
        eng.db.insertPendingUpload({
          uploadId: id,
          orgId: org.id,
          actorId: "alice",
          boundRealmId: rootRealm.id,
          tmpKey,
          storageKey,
          filename: `${id}.txt`,
          mime: "text/plain",
          expectedBytes: 10,
          declaredSha256: sha256Buf(id),
          createdAt: new Date(baseMs - 60_000).toISOString(),
          expiresAt: expIso,
          consumedAt: null,
          consumedEntryId: null,
        });
      };

      // 4 failing old rows, 1 clean middle row, 2 failing tail rows, 1 clean newest row
      seedExpiredPending("upl_01_fail", 1, true);
      seedExpiredPending("upl_02_fail", 2, true);
      seedExpiredPending("upl_03_fail", 3, true);
      seedExpiredPending("upl_04_fail", 4, true);
      seedExpiredPending("upl_05_mid_ok", 5, false);
      seedExpiredPending("upl_06_fail", 6, true);
      seedExpiredPending("upl_07_fail", 7, true);
      seedExpiredPending("upl_08_newest_ok", 8, false);

      // Bounded sweep 1 (batchLimit=2, maxPendingBatches=2):
      // DESC batch immediately deletes upl_08_newest_ok (and claims upl_07_fail -> 1970-01-01);
      // forward batch scans [upl_07_fail, upl_01_fail] and persists cursor at upl_01_fail!
      const b1 = await sweepAttachments(eng.db, stubStorage, baseMs + 60_000, {
        batchLimit: 2,
        maxPendingBatches: 2,
      });
      expect(b1.expiredPendingDeleted).toBe(1);
      expect(eng.db.getPendingUpload("upl_08_newest_ok")).toBeNull();
      expect(eng.db.getPendingUpload("upl_05_mid_ok")).not.toBeNull();

      // Forward-only bounded sweeps (maxPendingBatches=1, batchLimit=2) prove persistent cursor
      // advances past failing prefix upl_02..04 without restarting at the oldest failing rows!
      const b2 = await sweepAttachments(eng.db, stubStorage, baseMs + 61_000, {
        batchLimit: 2,
        maxPendingBatches: 1,
      });
      expect(b2.expiredPendingDeleted).toBe(0); // scanned upl_02_fail, upl_03_fail
      expect(eng.db.getPendingUpload("upl_05_mid_ok")).not.toBeNull();

      const b3 = await sweepAttachments(eng.db, stubStorage, baseMs + 62_000, {
        batchLimit: 2,
        maxPendingBatches: 1,
      });
      expect(b3.expiredPendingDeleted).toBe(1); // scanned upl_04_fail, upl_05_mid_ok -> deleted!
      expect(eng.db.getPendingUpload("upl_05_mid_ok")).toBeNull();

      // Add another clean row behind the failing prefix and verify unbounded startup sweep (`Infinity`)
      // clears it in a SINGLE pass past all 6 failing rows!
      seedExpiredPending("upl_09_startup_ok", 9, false);
      const startupRes = await sweepAttachments(eng.db, stubStorage, baseMs + 63_000, {
        batchLimit: 2,
        maxPendingBatches: Number.POSITIVE_INFINITY,
        maxRedactedBatches: Number.POSITIVE_INFINITY,
      });
      expect(startupRes.expiredPendingDeleted).toBe(1);
      expect(eng.db.getPendingUpload("upl_09_startup_ok")).toBeNull();

      // Storage recovers -> bounded sweeps wrap cleanly and drain all 6 remaining reservations
      failKeys.clear();
      let drained = 0;
      for (let step = 0; step < 6; step += 1) {
        const r = await sweepAttachments(
          eng.db,
          stubStorage,
          baseMs + 70_000 + step * 1000,
          { batchLimit: 2, maxPendingBatches: 2 },
        );
        drained += r.expiredPendingDeleted;
      }
      expect(drained).toBe(6);
      expect(eng.db.listExpiredPendingUploads(new Date(baseMs + 90_000).toISOString(), 100)).toEqual(
        [],
      );
      expect(deletedKeys).toContain("blob_upl_05_mid_ok");
      expect(deletedKeys).toContain("blob_upl_09_startup_ok");

      // Also verify real startMindServer startup sweeps past >1,000 failing expired reservations (>10 default batches)
      const homeP15Srv = makeTempDir("meru-v090-s2r3-p15-srv-");
      const seedEng = await createMindEngine({ homeDir: homeP15Srv, enableVector: false });
      const { org: srvOrg, rootRealm: srvRoot } = seedEng.ledger.createOrg({
        name: "StartupSweepOrg",
        isPersonalRoot: true,
        policy: "open",
      });
      const pastStartMs = Date.now() - 48 * 60 * 60 * 1000;
      const failPrefix = new Set<string>();
      seedEng.db.transaction(() => {
        for (let i = 0; i < 1050; i += 1) {
          const id = `upl_fail_${String(i).padStart(4, "0")}`;
          failPrefix.add(`tmp_${id}`);
          failPrefix.add(`blob_${id}`);
          seedEng.db.insertPendingUpload({
            uploadId: id,
            orgId: srvOrg.id,
            actorId: "alice",
            boundRealmId: srvRoot.id,
            tmpKey: `tmp_${id}`,
            storageKey: `blob_${id}`,
            filename: `${id}.txt`,
            mime: "text/plain",
            expectedBytes: 8,
            declaredSha256: sha256Buf(id),
            createdAt: new Date(pastStartMs - 60_000).toISOString(),
            expiresAt: new Date(pastStartMs + i * 1000).toISOString(),
            consumedAt: null,
            consumedEntryId: null,
          });
        }
        seedEng.db.insertPendingUpload({
          uploadId: "upl_tail_clean_1051",
          orgId: srvOrg.id,
          actorId: "alice",
          boundRealmId: srvRoot.id,
          tmpKey: "tmp_tail_clean_1051",
          storageKey: "blob_tail_clean_1051",
          filename: "tail.txt",
          mime: "text/plain",
          expectedBytes: 8,
          declaredSha256: sha256Buf("tail_clean"),
          createdAt: new Date(pastStartMs - 60_000).toISOString(),
          expiresAt: new Date(pastStartMs + 2000 * 1000).toISOString(),
          consumedAt: null,
          consumedEntryId: null,
        });
      });
      await seedEng.close();

      const srvDeleted: string[] = [];
      const startupStub: AttachmentStoragePort = {
        kind: "local",
        signUpload: () => ({ method: "PUT", url: "", headers: {} }),
        promote: async () => {},
        signDownload: () => "",
        delete: async (key: string) => {
          if (failPrefix.has(key)) return false;
          srvDeleted.push(key);
          return true;
        },
        sweepTmp: async () => 0,
        directOrigins: () => [],
      };
      const srv = await startMindServer({
        homeDir: homeP15Srv,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
        attachmentStorage: startupStub,
      });
      openServers.push(srv);
      expect(srv.engine.db.getPendingUpload("upl_tail_clean_1051")).toBeNull();
      expect(srvDeleted).toContain("blob_tail_clean_1051");
      expect(srv.engine.db.getPendingUpload("upl_fail_0000")).not.toBeNull();
    }

    // ---- P2-1: RFC 9110 §§13.1.5 & 14.2 GET Range edge cases (unknown unit & If-Range) ----
    {
      const homeP21 = makeTempDir("meru-v090-s2r3-p21-");
      const srv = await startMindServer({
        homeDir: homeP21,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
        publicBaseUrl: null,
      });
      openServers.push(srv);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const tok = srv.createToken({
        actorId: "p21-user",
        actorKind: "human",
        boundRealmId: root.id,
      });
      const bodyBytes = Buffer.from("0123456789ABCDEF");
      const up = await uploadViaHttp({
        srvUrl: srv.url,
        token: tok.token,
        filename: "range-edge.bin",
        mime: "application/octet-stream",
        content: bodyBytes,
      });
      const surf = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });
      const written = await surf.write({
        in: "/",
        kind: "finding",
        title: "P2-1 Range edge cases",
        body: "Testing RFC 9110 Range unit & If-Range",
        attachments: [{ uploadId: up.uploadId, caption: "Range blob" }],
      });
      const attId = srv.engine.db.listEntryBlobsByEntryId(written.record.id)[0]!.id;
      const ticket = await surf.getAttachmentDownloadTicket(attId);

      // Unknown range unit (`items=0-1`) MUST be ignored and return 200 OK full body
      const unknownUnit = await rawHttpRequest({
        url: ticket.url,
        method: "GET",
        headers: { Range: "items=0-1" },
      });
      expect(unknownUnit.status).toBe(200);
      expect(unknownUnit.headers["content-length"]).toBe(String(bodyBytes.byteLength));
      expect(unknownUnit.headers["content-range"]).toBeUndefined();
      expect(unknownUnit.body.equals(bodyBytes)).toBe(true);
      assertMandatoryContentSecurityHeaders(unknownUnit.headers, {
        expectAllowScripts: false,
      });

      // Valid byte Range WITH If-Range (ETag or HTTP-date) MUST ignore Range and return 200 OK full body
      for (const ifRangeVal of ['"some-etag"', "Wed, 21 Oct 2015 07:28:00 GMT"]) {
        const ifRangeRes = await rawHttpRequest({
          url: ticket.url,
          method: "GET",
          headers: {
            Range: "bytes=0-3",
            "If-Range": ifRangeVal,
          },
        });
        expect(ifRangeRes.status).toBe(200);
        expect(ifRangeRes.headers["content-length"]).toBe(String(bodyBytes.byteLength));
        expect(ifRangeRes.headers["content-range"]).toBeUndefined();
        expect(ifRangeRes.body.equals(bodyBytes)).toBe(true);
        assertMandatoryContentSecurityHeaders(ifRangeRes.headers, {
          expectAllowScripts: false,
        });
      }

      // Sanity: normal bytes=0-3 without If-Range still returns 206; invalid bytes=999- still returns 416
      const ok206 = await rawHttpRequest({
        url: ticket.url,
        method: "GET",
        headers: { Range: "bytes=0-3" },
      });
      expect(ok206.status).toBe(206);
      expect(ok206.body.toString("utf8")).toBe("0123");

      const bad416 = await rawHttpRequest({
        url: ticket.url,
        method: "GET",
        headers: { Range: "bytes=999-" },
      });
      expect(bad416.status).toBe(416);
      expect(bad416.headers["content-range"]).toBe(`bytes */${bodyBytes.byteLength}`);
    }

    // ---- P2-2: Studio HTML sandbox preview modal renders [data-ui="attachment-preview-download"] ----
    {
      const extractFromPackaged = (name: string): string => {
        const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
        const m = re.exec(DEFAULT_SHELL_JS);
        if (!m) throw new Error(`Function ${name} not found in DEFAULT_SHELL_JS`);
        const start = m.index;
        let parenDepth = 0;
        let i = DEFAULT_SHELL_JS.indexOf("(", start);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "(") parenDepth += 1;
          else if (DEFAULT_SHELL_JS[i] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) break;
          }
        }
        let depth = 0;
        i = DEFAULT_SHELL_JS.indexOf("{", i);
        for (; i < DEFAULT_SHELL_JS.length; i += 1) {
          if (DEFAULT_SHELL_JS[i] === "{") depth += 1;
          else if (DEFAULT_SHELL_JS[i] === "}") {
            depth -= 1;
            if (depth === 0) return DEFAULT_SHELL_JS.slice(start, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };

      interface FakeEl {
        tagName: string;
        className: string;
        dataset: Record<string, string>;
        attributes: Record<string, string>;
        children: FakeEl[];
        listeners: Record<string, Array<(ev?: unknown) => void>>;
        textContent: string;
        title: string;
        href: string;
        target: string;
        rel: string;
        src: string;
        type: string;
        disabled: boolean;
        classList: {
          add: (...cls: string[]) => void;
          remove: (...cls: string[]) => void;
        };
        setAttribute: (k: string, v: string) => void;
        removeAttribute: (k: string) => void;
        getAttribute: (k: string) => string | undefined;
        appendChild: (c: FakeEl) => FakeEl;
        addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
      }

      const makeEl = (tag: string): FakeEl => {
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          className: "",
          dataset: {},
          attributes: {},
          children: [],
          listeners: {},
          textContent: "",
          title: "",
          href: "",
          target: "",
          rel: "",
          src: "",
          type: "",
          disabled: false,
          classList: {
            add: (...cls: string[]) => {
              el.className = `${el.className} ${cls.join(" ")}`.trim();
            },
            remove: () => {},
          },
          setAttribute: (k: string, v: string) => {
            el.attributes[k] = v;
          },
          removeAttribute: (k: string) => {
            delete el.attributes[k];
          },
          getAttribute: (k: string) => el.attributes[k],
          appendChild: (c: FakeEl) => {
            el.children.push(c);
            return c;
          },
          addEventListener: (ev: string, fn: (e?: unknown) => void) => {
            (el.listeners[ev] ??= []).push(fn);
          },
        };
        return el;
      };

      const findByDataUi = (root: FakeEl, target: string): FakeEl | null => {
        if (root.dataset.ui === target) return root;
        for (const child of root.children) {
          const hit = findByDataUi(child, target);
          if (hit) return hit;
        }
        return null;
      };

      const ticketCalls: Array<{ id: string; opts: Record<string, unknown> | undefined }> = [];
      const triggeredDownloads: Array<{ url: string; filename: string }> = [];
      const modalSandbox: Record<string, unknown> = {
        document: { createElement: (tag: string) => makeEl(tag) },
        state: {
          navEpoch: 3,
          attachmentTicketSeq: 0,
          modal: "attachment-preview",
          openEntry: { id: "rec_html_1", includeDescendantSeabed: true },
          focusedEntry: null,
          attachmentPreview: {
            entryId: "rec_html_1",
            includeDescendantSeabed: true,
            attachment: {
              id: "att_html_p22",
              filename: "report.html",
              bytes: 2048,
              caption: "Interactive HTML report",
            },
            ticket: {
              url: "https://content.example.com/_meru/content/att_html_p22?t=preview",
              previewMode: "html-sandbox",
              filename: "report.html",
              mime: "text/html",
              bytes: 2048,
            },
          },
        },
        client: {
          attachments: {
            ticket: async (id: string, opts?: Record<string, unknown>) => {
              ticketCalls.push({ id, opts });
              return {
                url: "https://content.example.com/_meru/content/att_html_p22?t=download",
                filename: "report.html",
                previewMode: "download",
              };
            },
          },
        },
        isSafeAttachmentUrl: (u: string) =>
          typeof u === "string" && /^https?:\/\//.test(u),
        formatBytes: (b: number) => `${b} B`,
        iconForAttachment: () => makeEl("svg"),
        ICONS: {
          download: () => makeEl("svg"),
          externalLink: () => makeEl("svg"),
          close: () => makeEl("svg"),
        },
        makeIconBtn: (
          icon: FakeEl,
          label: string,
          onClick: (ev?: unknown) => void,
          extraClass?: string,
        ) => {
          const btn = makeEl("button");
          btn.type = "button";
          btn.title = label;
          btn.className = extraClass || "";
          btn.appendChild(icon);
          btn.addEventListener("click", onClick);
          return btn;
        },
        clearEl: (el: FakeEl) => {
          el.children.length = 0;
        },
        closeModal: () => {},
        triggerAttachmentDownload: (url: string, filename: string) => {
          triggeredDownloads.push({ url, filename });
        },
        showToast: () => {},
        st: (k: string) => k,
      };

      vm.runInNewContext(
        [
          extractFromPackaged("requestAttachmentTicket"),
          extractFromPackaged("downloadAttachmentByClick"),
          extractFromPackaged("renderModal"),
        ].join("\n\n"),
        modalSandbox,
      );

      const modalRoot = (modalSandbox.renderModal as () => FakeEl | null)();
      expect(modalRoot).not.toBeNull();
      const dlBtn = findByDataUi(modalRoot!, "attachment-preview-download");
      const openTab = findByDataUi(modalRoot!, "attachment-preview-open-tab");
      const closeBtn = findByDataUi(modalRoot!, "attachment-preview-close");
      const iframe = findByDataUi(modalRoot!, "attachment-html-iframe");

      expect(dlBtn).not.toBeNull();
      expect(dlBtn!.tagName).toBe("BUTTON");
      expect(openTab).not.toBeNull();
      expect(closeBtn).not.toBeNull();
      expect(iframe).not.toBeNull();
      expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts");

      // Clicking Download inside HTML preview modal requests download=true ticket!
      const clickHandlers = dlBtn!.listeners.click ?? [];
      expect(clickHandlers.length).toBe(1);
      clickHandlers[0]!({ currentTarget: dlBtn });
      await new Promise((r) => setTimeout(r, 20));
      expect(ticketCalls).toEqual([
        {
          id: "att_html_p22",
          opts: { download: true, includeDescendantSeabed: true },
        },
      ]);
      expect(triggeredDownloads).toEqual([
        {
          url: "https://content.example.com/_meru/content/att_html_p22?t=download",
          filename: "report.html",
        },
      ]);
    }
  });
});
