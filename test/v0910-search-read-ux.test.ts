import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  ChangeWakeBus,
  compareByteOrder,
  createAuthToken,
  createMindEngine,
  formatApplicableGuidanceFooter,
  formatSearchMarkdown,
  formatShowMarkdown,
  MindError,
  MindPump,
  parseStrictSqlCompatibleIsoMs,
  RemoteMindSurface,
  resolveAccessScope,
  RULE_SUBTYPE_METHODOLOGY,
  startMindServer,
  type Actor,
  type ApplicableGuidance,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
  type Principal,
  type RecordKind,
} from "../src/index.js";
import { registerMeruIsoMsFunction } from "../src/adapters/sqlite-db.js";
import {
  createVisibilityHelpers,
  filterVisibleChangeFrames,
} from "../src/engine/visibility.js";
import { createMindMcpServer } from "../src/mcp.js";
import { attachPumpWebSocketServer } from "../src/server/ws-pump.js";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

const HUMAN_ACTOR: Actor = { id: "alice", kind: "human" };
const AGENT_ACTOR: Actor = { id: "agent-qa", kind: "agent", family: "codex" };

const VALID_METHODOLOGY_BODY = [
  "## When to use",
  "When executing a staging or production rollout.",
  "## Steps",
  "1. Check git commit and artifact digest.",
  "2. Verify readback after deployment.",
  "## Definition of Done",
  "Verified live status and recorded execution finding.",
  "## Controlled References",
  "runbooks/release.md",
].join("\n");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];
const openRawServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const baseTmp = (() => {
    try {
      return fs.realpathSync(os.tmpdir());
    } catch {
      return os.tmpdir();
    }
  })();
  const dir = fs.mkdtempSync(path.join(baseTmp, prefix));
  tempDirs.push(dir);
  return dir;
}

async function addRecord(
  engine: MindEngine,
  params: {
    targetRealmId: string;
    viewerRealmId: string;
    kind: RecordKind;
    extKind?: string | null;
    title: string;
    body: string;
    actor?: Actor;
    occurredAt?: string | null;
    idempotencyKey?: string;
    objectIds?: string[];
  },
) {
  return engine.ledger.appendRecord({
    actor: params.actor ?? AGENT_ACTOR,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    kind: params.kind,
    ...(params.kind === "decision"
      ? { appliesWhen: "When this policy applies" }
      : {}),
    extKind: params.extKind,
    title: params.title,
    payload: { body: params.body },
    occurredAt: params.occurredAt,
    idempotencyKey: params.idempotencyKey,
    objectIds: params.objectIds,
  });
}

async function runCli(
  args: string[],
  opts?: {
    homeDir?: string;
    url?: string;
    token?: string;
    env?: Record<string, string | undefined>;
  },
): Promise<{ status: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_HOME;
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_ORG_ID;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_ORIGIN_SESSION_ID;
  if (opts?.homeDir) env.MERU_MIND_HOME = opts.homeDir;
  if (opts?.url) env.MERU_MIND_URL = opts.url;
  if (opts?.token) env.MERU_MIND_TOKEN = opts.token;
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_BIN, ...args],
      { encoding: "utf8", env, maxBuffer: 10 * 1024 * 1024 },
    );
    return { status: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      status: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

function parseMcpText(res: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = res.content as Array<{ type: string; text?: string }>;
  return content[0]?.text ?? "";
}

async function openStdioMcp(params: {
  homeDir: string;
  viewerRealmId: string;
  actorId?: string;
}) {
  const mcp = await createMindMcpServer({
    homeDir: params.homeDir,
    viewerRealmId: params.viewerRealmId,
    actorId: params.actorId ?? "agent-mcp",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await mcp.server.connect(serverTransport);
  const client = new Client({ name: "v0910-stdio", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await mcp.server.close();
      await mcp.engine.close();
    },
  };
}

async function openHttpMcp(url: string, token: string) {
  const client = new Client({ name: "v0910-http", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}

function stripGeneratedAt(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripGeneratedAt);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "generatedAt") {
        out[k] = "<GENERATED_AT>";
      } else {
        out[k] = stripGeneratedAt(v);
      }
    }
    return out;
  }
  return value;
}

function stripGeneratedAtMarkdown(md: string): string {
  return md.replace(
    /Generated:\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
    "Generated: <GENERATED_AT>",
  );
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openRawServers.length > 0) {
    const rawSrv = openRawServers.pop()!;
    rawSrv.closeAllConnections?.();
    await new Promise<void>((resolve) => rawSrv.close(() => resolve()));
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// ============================================================================
// Group 1: S01 / S02 — changes --since & Global Strict Int Validation
// ============================================================================

describe("S01 / S02 — Topic 1 changes --since & Global Strict Int Validation", () => {
  it("S01/S02: HTTP GET /v1/changes?since=<ISO>, non-strict ints across CLI/HTTP/Header/SeaEngine/MindPump & MCP stdio/HTTP", async () => {
    const homeDir = makeTempDir("meru-v0910-s01-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "S01Org",
      policy: "open",
    });
    const opsRealm = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: HUMAN_ACTOR,
    });
    const rec = await addRecord(seed, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "S01 seed record",
      body: "Seed content for strict int validation.",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-s01",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "s01-token",
    });

    // Direct SeaEngine.changes() strict integer rejections
    const badEngineInts = [1.5, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1];
    for (const bad of badEngineInts) {
      expect(() =>
        seed.sea.changes({
          actor: AGENT_ACTOR,
          viewerRealmId: rootRealm.id,
          sinceSeq: bad,
        }),
      ).toThrow(MindError);
      expect(() =>
        seed.sea.changes({
          actor: AGENT_ACTOR,
          viewerRealmId: rootRealm.id,
          sinceSeq: 0,
          generation: bad,
        }),
      ).toThrow(MindError);
    }

    // Direct MindPump.readBatch() strict integer rejections
    const principal: Principal = {
      orgId: org.id,
      actor: AGENT_ACTOR,
      actorRole: "member",
      boundRealmId: rootRealm.id,
      authKind: "bearer",
      tokenId: tok.record.id,
      writeScope: "self",
      noPulse: false,
      strictAbout: false,
      requireAbout: false,
    };
    const pump = new MindPump(seed.db, new ChangeWakeBus(), principal);
    for (const bad of badEngineInts) {
      expect(() => pump.readBatch({ sinceSeq: bad })).toThrow(MindError);
      expect(() => pump.readBatch({ sinceSeq: 0, generation: bad })).toThrow(
        MindError,
      );
    }
    await seed.close();

    // Local CLI: ISO timestamp on changes --since -> INVALID_INPUT with positional ls & search hints
    const localIsoRes = await runCli(
      [
        "changes",
        "--since",
        "2026-12-17T00:00:00Z",
        "--in",
        "/ops",
        "--about",
        "service:api",
        "--json",
      ],
      { homeDir },
    );
    expect(localIsoRes.status).not.toBe(0);
    const localIsoErr = JSON.parse(localIsoRes.stderr) as {
      error: string;
      try?: string;
    };
    expect(localIsoErr.error).toBe("invalid_input");
    expect(localIsoErr.try).toContain("meru-mind ls /ops --only entries");
    expect(localIsoErr.try).not.toContain("ls --in");
    expect(localIsoErr.try).toContain('meru-mind search "<query>" --in /ops');
    expect(localIsoErr.try).toContain("--since 2026-12-17T00:00:00.000Z");

    // Local CLI: non-strict ints across changes, tree, ls, show, search + duplicate --since
    const badRawInts = [
      "1.5",
      "1e3",
      "42abc",
      "-1",
      "+1",
      "",
      "9007199254740992",
    ];
    for (const bad of badRawInts) {
      expect(
        (await runCli(["changes", "--since", bad, "--json"], { homeDir })).status,
        `local changes --since ${bad}`,
      ).not.toBe(0);
      expect(
        (await runCli(["ls", "/ops", "--limit", bad, "--json"], { homeDir })).status,
        `local ls --limit ${bad}`,
      ).not.toBe(0);
      expect(
        (await runCli(["search", "S01", "--limit", bad, "--json"], { homeDir })).status,
        `local search --limit ${bad}`,
      ).not.toBe(0);
      expect(
        (await runCli(["tree", "/ops", "--depth", bad, "--json"], { homeDir })).status,
        `local tree --depth ${bad}`,
      ).not.toBe(0);
      expect(
        (await runCli(["show", rec.id, "--chars", bad, "--json"], { homeDir })).status,
        `local show --chars ${bad}`,
      ).not.toBe(0);
    }
    expect(
      (await runCli(["changes", "--since", "1", "--since", "2", "--json"], { homeDir }))
        .status,
    ).not.toBe(0);

    // MCP stdio: mind_changes with ISO string, float, negative, overflow -> custom Zod error + integer schema
    const stdioMcp = await openStdioMcp({
      homeDir,
      viewerRealmId: rootRealm.id,
    });
    try {
      const listed = await stdioMcp.client.listTools();
      const changesTool = listed.tools.find((t) => t.name === "mind_changes")!;
      expect(
        (
          changesTool.inputSchema as {
            properties?: { since?: { type?: string } };
          }
        ).properties?.since?.type,
      ).toBe("integer");

      const isoCall = await stdioMcp.client.callTool({
        name: "mind_changes",
        arguments: { since: "2026-12-17T00:00:00Z" } as Record<string, unknown>,
      });
      expect(isoCall.isError).toBe(true);
      const isoText = parseMcpText(isoCall);
      expect(isoText).toContain("invalid_input");
      expect(isoText).toContain("mind_ls");
      expect(isoText).toContain("mind_search");

      for (const badNum of [1.5, -1, 9007199254740992]) {
        const res = await stdioMcp.client.callTool({
          name: "mind_changes",
          arguments: { since: badNum },
        });
        expect(res.isError, `stdio mind_changes since=${badNum}`).toBe(true);
        expect(parseMcpText(res)).toContain("invalid_input");
      }
    } finally {
      await stdioMcp.close();
    }

    // Start HTTP server for HTTP REST, X-Meru-Last-Read-Seq, Remote CLI & HTTP MCP checks
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const authHeaders = { Authorization: `Bearer ${tok.token}` };

    // HTTP GET /v1/changes?since=2026-12-17T00:00:00Z -> 400 invalid_input + actionable try (positional ls, NOT --in)
    const httpIsoResp = await fetch(
      `${srv.url}/v1/changes?since=2026-12-17T00:00:00Z&in=/ops&about=service:api`,
      { headers: authHeaders },
    );
    expect(httpIsoResp.status).toBe(400);
    const httpIsoBody = (await httpIsoResp.json()) as {
      error: string;
      try?: string;
      sinceSeq?: number;
    };
    expect(httpIsoBody.error).toBe("invalid_input");
    expect(httpIsoBody.sinceSeq).toBeUndefined();
    expect(httpIsoBody.try).toContain("meru-mind ls /ops --only entries");
    expect(httpIsoBody.try).not.toContain("ls --in");
    expect(httpIsoBody.try).toContain('meru-mind search "<query>" --in /ops');

    // Duplicate ?since=1&since=2 -> 400
    const dupSinceResp = await fetch(`${srv.url}/v1/changes?since=1&since=2`, {
      headers: authHeaders,
    });
    expect(dupSinceResp.status).toBe(400);
    expect(((await dupSinceResp.json()) as { error: string }).error).toBe(
      "invalid_input",
    );

    // Non-strict ints across HTTP endpoints (/v1/changes, /v1/search, /v1/ls, /v1/tree, /v1/show)
    for (const bad of badRawInts) {
      const q = encodeURIComponent(bad);
      const urls = [
        `${srv.url}/v1/changes?since=${q}`,
        `${srv.url}/v1/changes?generation=${q}`,
        `${srv.url}/v1/changes?limit=${q}`,
        `${srv.url}/v1/changes?wait=${q}`,
        `${srv.url}/v1/search?query=S01&limit=${q}`,
        `${srv.url}/v1/ls?ref=/ops&limit=${q}`,
        `${srv.url}/v1/tree?ref=/ops&depth=${q}`,
        `${srv.url}/v1/tree?ref=/ops&limit=${q}`,
        `${srv.url}/v1/show?ref=${rec.id}&chars=${q}`,
        `${srv.url}/v1/show?ref=${rec.id}&context=${q}`,
      ];
      for (const u of urls) {
        const r = await fetch(u, { headers: authHeaders });
        expect(r.status, `HTTP expected 400 for ${u}`).toBe(400);
        const body = (await r.json()) as { error: string };
        expect(body.error).toBe("invalid_input");
      }

      // X-Meru-Last-Read-Seq header strict int validation
      const hResp = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          "X-Meru-Last-Read-Seq": bad,
        },
        body: JSON.stringify({
          in: "/ops",
          title: "Bad header seq",
          body: "Should fail before write",
        }),
      });
      expect(
        hResp.status,
        `X-Meru-Last-Read-Seq="${bad}" must return 400`,
      ).toBe(400);
      expect(((await hResp.json()) as { error: string }).error).toBe(
        "invalid_input",
      );
    }

    // Remote CLI strict ints + ISO redirect + duplicate --since
    const remoteIsoRes = await runCli(
      ["changes", "--since", "2026-12-17T00:00:00Z", "--in", "/ops", "--json"],
      { url: srv.url, token: tok.token },
    );
    expect(remoteIsoRes.status).not.toBe(0);
    const remoteIsoErr = JSON.parse(remoteIsoRes.stderr) as {
      error: string;
      try?: string;
    };
    expect(remoteIsoErr.error).toBe("invalid_input");
    expect(remoteIsoErr.try).toContain("meru-mind ls /ops --only entries");
    expect(remoteIsoErr.try).not.toContain("ls --in");
    expect(remoteIsoErr.try).toContain('meru-mind search "<query>" --in /ops');

    for (const bad of ["1.5", "1e3", "42abc", "-1", "+1", "", "9007199254740992"]) {
      expect(
        (
          await runCli(["changes", "--since", bad, "--json"], {
            url: srv.url,
            token: tok.token,
          })
        ).status,
        `remote changes --since ${bad}`,
      ).not.toBe(0);
      expect(
        (
          await runCli(["search", "S01", "--limit", bad, "--json"], {
            url: srv.url,
            token: tok.token,
          })
        ).status,
        `remote search --limit ${bad}`,
      ).not.toBe(0);
    }
    expect(
      (
        await runCli(["changes", "--since", "1", "--since", "2", "--json"], {
          url: srv.url,
          token: tok.token,
        })
      ).status,
    ).not.toBe(0);

    // HTTP MCP: mind_changes with ISO string -> custom Zod error + integer schema
    const httpMcp = await openHttpMcp(srv.url, tok.token);
    try {
      const listed = await httpMcp.client.listTools();
      const changesTool = listed.tools.find((t) => t.name === "mind_changes")!;
      expect(
        (
          changesTool.inputSchema as {
            properties?: { since?: { type?: string } };
          }
        ).properties?.since?.type,
      ).toBe("integer");

      const isoCall = await httpMcp.client.callTool({
        name: "mind_changes",
        arguments: { since: "2026-12-17T00:00:00Z" } as Record<string, unknown>,
      });
      expect(isoCall.isError).toBe(true);
      const isoText = parseMcpText(isoCall);
      expect(isoText).toContain("invalid_input");
      expect(isoText).toContain("mind_ls");
      expect(isoText).toContain("mind_search");
    } finally {
      await httpMcp.close();
    }
  });
});

// ============================================================================
// Group 2: S03 — ISO Timezone Comparison & write --occurred-at Validation
// ============================================================================

describe("S03 — ISO Timezone Comparison & write --occurred-at Validation", () => {
  it("S03: timezone-aware since/until across ls/search/HTTP/MCP, reversed/invalid ranges & strict write --occurred-at", async () => {
    const homeDir = makeTempDir("meru-v0910-s03-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "S03Org",
      policy: "open",
    });
    const opsRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: HUMAN_ACTOR,
    });

    // Record A: 2026-12-17T00:00:00+08:00 === 2026-12-16T16:00:00.000Z
    const recA = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "TZPROBE_A offset plus08",
      body: "tzprobe marker at 2026-12-17T00:00:00+08:00",
      occurredAt: "2026-12-17T00:00:00+08:00",
      idempotencyKey: "s03-idem-a",
    });
    // Preserved verbatim on write + idempotent replay unchanged!
    expect(recA.occurredAt).toBe("2026-12-17T00:00:00+08:00");
    const recAReplay = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "TZPROBE_A offset plus08",
      body: "tzprobe marker at 2026-12-17T00:00:00+08:00",
      occurredAt: "2026-12-17T00:00:00+08:00",
      idempotencyKey: "s03-idem-a",
    });
    expect(recAReplay.id).toBe(recA.id);

    // Record B: 2026-12-16T17:00:00.000Z (1h AFTER A, even though lexicographically "2026-12-16" < "2026-12-17"!)
    const recB = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "TZPROBE_B utc later",
      body: "tzprobe marker at 2026-12-16T17:00:00.000Z",
      occurredAt: "2026-12-16T17:00:00.000Z",
    });

    // Record C: 2026-12-16T15:00:00.000Z (1h BEFORE A — must be excluded by --since 2026-12-17T00:00:00+08:00)
    const recC = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "TZPROBE_C utc earlier",
      body: "tzprobe marker at 2026-12-16T15:00:00.000Z",
      occurredAt: "2026-12-16T15:00:00.000Z",
    });

    // Invalid occurredAt writes rejected at engine level
    for (const badOcc of ["TBD", "2026-02-31", "not-a-date"]) {
      await expect(
        addRecord(engine, {
          targetRealmId: opsRealm.id,
          viewerRealmId: rootRealm.id,
          kind: "finding",
          title: "Bad occurredAt",
          body: "Must fail",
          occurredAt: badOcc,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    // Engine ls --since 2026-12-17T00:00:00+08:00 returns BOTH A and B (NOT C)
    const lsSince = await engine.sea.ls({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      ref: "/ops",
      only: "entries",
      since: "2026-12-17T00:00:00+08:00",
    });
    const lsIds = lsSince.items.map((e) => e.id);
    expect(lsIds).toContain(recA.id);
    expect(lsIds).toContain(recB.id);
    expect(lsIds).not.toContain(recC.id);

    // Engine search (relevance AND recent) --since 2026-12-17T00:00:00+08:00 returns BOTH A and B (NOT C)
    for (const sort of ["relevance", "recent"] as const) {
      const sRes = await engine.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "tzprobe",
        in: "/ops",
        since: "2026-12-17T00:00:00+08:00",
        sort,
      });
      const ids = sRes.items.map((i) => i.id);
      expect(ids, `search sort=${sort} must include A`).toContain(recA.id);
      expect(ids, `search sort=${sort} must include B`).toContain(recB.id);
      expect(ids, `search sort=${sort} must exclude C`).not.toContain(recC.id);
    }

    // Reversed range & invalid ISO bounds rejected on ls & search
    for (const pair of [
      { since: "2026-12-18T00:00:00Z", until: "2026-12-17T00:00:00Z" },
      { since: "2026-02-31", until: undefined },
      { since: "TBD", until: undefined },
      { since: undefined, until: "2026-02-31" },
      { since: undefined, until: "TBD" },
    ]) {
      await expect(
        engine.sea.ls({
          actor: AGENT_ACTOR,
          viewerRealmId: rootRealm.id,
          ref: "/ops",
          since: pair.since,
          until: pair.until,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(
        engine.sea.search({
          actor: AGENT_ACTOR,
          viewerRealmId: rootRealm.id,
          query: "tzprobe",
          since: pair.since,
          until: pair.until,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    const tok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "agent-s03",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "s03-token",
    });
    await engine.close();

    // CLI write --occurred-at TBD / 2026-02-31 rejected; valid +08:00 preserved
    for (const bad of ["TBD", "2026-02-31"]) {
      const cliBad = await runCli(
        [
          "write",
          "--in",
          "/ops",
          "--title",
          "Invalid date",
          "--body",
          "body",
          "--occurred-at",
          bad,
          "--json",
        ],
        { homeDir },
      );
      expect(cliBad.status).not.toBe(0);
      expect(JSON.parse(cliBad.stderr).error).toBe("invalid_input");
    }

    // HTTP & MCP parity for timezone comparison & reversed/invalid range rejections
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const headers = { Authorization: `Bearer ${tok.token}` };
    const httpLs = await fetch(
      `${srv.url}/v1/ls?ref=/ops&only=entries&since=${encodeURIComponent("2026-12-17T00:00:00+08:00")}`,
      { headers },
    );
    expect(httpLs.status).toBe(200);
    const httpLsJson = (await httpLs.json()) as {
      items: Array<{ id: string }>;
    };
    const httpLsIds = httpLsJson.items.map((e) => e.id);
    expect(httpLsIds).toContain(recA.id);
    expect(httpLsIds).toContain(recB.id);
    expect(httpLsIds).not.toContain(recC.id);

    const httpRev = await fetch(
      `${srv.url}/v1/search?query=tzprobe&since=2026-12-18&until=2026-12-17`,
      { headers },
    );
    expect(httpRev.status).toBe(400);
    expect(((await httpRev.json()) as { error: string }).error).toBe(
      "invalid_input",
    );

    const httpBadDate = await fetch(
      `${srv.url}/v1/ls?ref=/ops&since=2026-02-31`,
      { headers },
    );
    expect(httpBadDate.status).toBe(400);

    const httpMcp = await openHttpMcp(srv.url, tok.token);
    try {
      const mcpSearch = await httpMcp.client.callTool({
        name: "mind_search",
        arguments: {
          query: "tzprobe",
          in: "/ops",
          since: "2026-12-17T00:00:00+08:00",
        },
      });
      expect(mcpSearch.isError).toBeFalsy();
      const mcpSearchJson = JSON.parse(parseMcpText(mcpSearch)) as {
        items: Array<{ id: string }>;
      };
      expect(mcpSearchJson.items.map((i) => i.id)).toContain(recA.id);
      expect(mcpSearchJson.items.map((i) => i.id)).toContain(recB.id);
      expect(mcpSearchJson.items.map((i) => i.id)).not.toContain(recC.id);

      const mcpRev = await httpMcp.client.callTool({
        name: "mind_ls",
        arguments: { ref: "/ops", since: "2026-12-20", until: "2026-12-19" },
      });
      expect(mcpRev.isError).toBe(true);
      expect(JSON.parse(parseMcpText(mcpRev)).error).toBe("invalid_input");

      const mcpBadOcc = await httpMcp.client.callTool({
        name: "mind_write",
        arguments: {
          in: "/ops",
          title: "Bad MCP date",
          body: "Should fail",
          occurred_at: "2026-02-31",
        },
      });
      expect(mcpBadOcc.isError).toBe(true);
      expect(JSON.parse(parseMcpText(mcpBadOcc)).error).toBe("invalid_input");
    } finally {
      await httpMcp.close();
    }
  });
});

// ============================================================================
// Group 3: S04 / S05 / S06 / S07 / S08 / S16 — --sort recent & Default Freeze
// ============================================================================

describe("S04–S08 / S16 — Topic 2a --sort recent & Default Freeze", () => {
  it("S04: 600+ old high-TF matching records vs 1 newest low-TF record -> --sort recent puts newest #1", async () => {
    const homeDir = makeTempDir("meru-v0910-s04-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "S04Org",
      policy: "open",
    });

    for (let i = 0; i < 610; i += 1) {
      const day = String((i % 28) + 1).padStart(2, "0");
      const month = String((Math.floor(i / 28) % 12) + 1).padStart(2, "0");
      await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Old quantumflux quantumflux report ${i}`,
        body: "quantumflux ".repeat(12) + `historical entry ${i}`,
        occurredAt: `2025-${month}-${day}T10:00:00.000Z`,
      });
    }

    const newest = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Latest operational note",
      body: "Single mention of quantumflux in a very long context block ".padEnd(
        400,
        " filler",
      ),
      occurredAt: "2026-12-17T12:00:00.000Z",
    });

    const relRes = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "quantumflux",
      limit: 5,
    });
    expect(relRes.items[0]?.id).not.toBe(newest.id);

    const recentRes = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "quantumflux",
      sort: "recent",
      limit: 5,
    });
    expect(recentRes.sort).toBe("recent");
    expect(recentRes.items[0]?.id).toBe(newest.id);
    expect(recentRes.resultsCapped).toBe(true);
  });

  it("S05 & S06: 505 newer JS-rejected FTS false positives find real match (#1); 1010 all-rejected -> totalMatched=0, resultsCapped=true", async () => {
    const homeDir = makeTempDir("meru-v0910-s0506-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "S0506Org",
      policy: "open",
    });

    // S05: 505 newer docs containing super-identifier "agent-worker-bridge" (FTS hits "agent"+"worker", JS rejects!)
    // + 1 older real match containing exact identifier "agent-worker".
    const realMatch = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "Roll out agent-worker cleanly",
      body: "Confirmed agent-worker concurrency limits.",
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    for (let i = 0; i < 505; i += 1) {
      const sec = String(i % 60).padStart(2, "0");
      const min = String(Math.floor(i / 60) % 60).padStart(2, "0");
      await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Noise bridge ${i}`,
        body: `Telemetry from agent-worker-bridge instance ${i}.`,
        occurredAt: `2026-12-17T01:${min}:${sec}.000Z`,
      });
    }

    const s05 = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "agent-worker",
      sort: "recent",
      limit: 5,
    });
    expect(s05.items.map((i) => i.id)).toEqual([realMatch.id]);
    expect(s05.totalMatched).toBe(1);

    // S06: add 505 MORE newer false positives (total 1010 newer false positives ahead of realMatch,
    // pushing realMatch past the 1,000 SQL scan cap so all 1,000 scanned candidates are rejected by JS!).
    for (let i = 505; i < 1010; i += 1) {
      const sec = String(i % 60).padStart(2, "0");
      const min = String(Math.floor(i / 60) % 60).padStart(2, "0");
      await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Newer noise bridge ${i}`,
        body: `Newer telemetry from agent-worker-bridge instance ${i}.`,
        occurredAt: `2026-12-17T02:${min}:${sec}.000Z`,
      });
    }

    const s06 = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "agent-worker",
      sort: "recent",
      limit: 5,
    });
    expect(s06.items).toHaveLength(0);
    expect(s06.totalMatched).toBe(0);
    expect(s06.resultsCapped).toBe(true);
    expect(s06.message).toMatch(/within the 1000 most recent scanned candidates/i);
    expect(s06.message).not.toMatch(/No verified lexical matches found in searched scope/i);
  });

  it("CJK & coverageTier >= 2 noise guard + 0-hit filtered guidance message", async () => {
    const homeDir = makeTempDir("meru-v0910-cov-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "CovOrg",
      policy: "open",
    });

    // 3-concept Latin query: "app.northstar.media EdgeOne EO"
    const undatedGiant = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Undated giant architecture report",
      body: "Comprehensive review of app.northstar.media on EdgeOne (EO) migration.",
      occurredAt: null,
    });
    const recentTwoOfThree = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "Cut over app.northstar.media to EdgeOne",
      body: "Decided to route app.northstar.media via EdgeOne POPs.",
      occurredAt: "2026-12-16T10:00:00.000Z",
    });
    const newestTier1Noise = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Unrelated EdgeOne billing alert",
      body: "Checked EdgeOne invoice only.",
      occurredAt: "2026-12-17T10:00:00.000Z",
    });

    const latinRes = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "app.northstar.media EdgeOne EO",
      sort: "recent",
    });
    const latinIds = latinRes.items.map((i) => i.id);
    expect(latinIds).not.toContain(newestTier1Noise.id);
    expect(latinIds[0]).toBe(recentTwoOfThree.id);
    expect(latinIds[1]).toBe(undatedGiant.id);

    // CJK 6-char query: single-bigram recent noise is Tier-1 and filtered out
    const cjkReal = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "防范分布式缓存雪崩预案",
      body: "针对分布式缓存雪崩配置随机过期与互斥锁。",
      occurredAt: "2026-12-15T08:00:00.000Z",
    });
    const cjkWeakNoise = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "雪崩效应科普",
      body: "仅提及雪崩两个字，不含其他词。",
      occurredAt: "2026-12-17T09:00:00.000Z",
    });

    const cjkRes = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "分布式缓存雪崩",
      sort: "recent",
    });
    expect(cjkRes.items.map((i) => i.id)).toEqual([cjkReal.id]);
    expect(cjkRes.items.map((i) => i.id)).not.toContain(cjkWeakNoise.id);

    // 0-hit filtered case: ONLY Tier-1 weak noise matches exist -> helpful message mentioning count + drop --sort recent
    await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Only alpha term",
      body: "Contains zqxalpha only.",
      occurredAt: "2026-12-17T11:00:00.000Z",
    });
    const zeroFiltered = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "zqxalpha zqxbeta zqxgamma",
      sort: "recent",
    });
    expect(zeroFiltered.items).toHaveLength(0);
    expect(zeroFiltered.totalMatched).toBe(0);
    expect(zeroFiltered.message).toMatch(/1 partial match\(es\) were filtered/i);
    expect(zeroFiltered.message).toContain("Drop --sort recent");
  });

  it("S07: mixed record/seabed/distillation with tied timestamps & undated entries matches brute-force oracle with zero duplicates/skips", async () => {
    const homeDir = makeTempDir("meru-v0910-s07-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "S07Org",
      policy: "open",
    });

    const r1 = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "OracleTie record 1",
      body: "oracletie token",
      occurredAt: "2026-12-17T08:00:00+08:00", // === 2026-12-17T00:00:00.000Z
    });
    const r2 = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "OracleTie record 2",
      body: "oracletie token",
      occurredAt: "2026-12-17T00:00:00.000Z", // exact tie with r1!
    });
    const rUndated1 = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "OracleTie undated 1",
      body: "oracletie token",
      occurredAt: null,
    });
    const rUndated2 = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "OracleTie undated 2",
      body: "oracletie token",
      occurredAt: null,
    });
    const s1 = await engine.ledger.captureSeabed({
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "message",
      text: "oracletie seabed raw entry at tied timestamp",
      occurredAt: "2026-12-17T00:00:00.000Z", // exact tie with r1 & r2!
      actor: AGENT_ACTOR,
    });
    const sUndated = await engine.ledger.captureSeabed({
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "message",
      text: "oracletie undated seabed raw entry",
      occurredAt: null,
      actor: AGENT_ACTOR,
    });
    const dist = await engine.sea.settle({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      layer: "slice_day",
      in: "/",
      periodKey: "2026-12-17",
      narrativeMd: "Daily digest mentioning oracletie across systems.",
      sourceIds: [r1.id],
    });

    // Force identical created_at on r1, r2, s1 so id COLLATE BINARY DESC tie-breaker is exercised directly!
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    const fixedCreated = "2026-12-17T05:00:00.000Z";
    rawDb
      .prepare("UPDATE records SET created_at = ? WHERE id IN (?, ?)")
      .run(fixedCreated, r1.id, r2.id);
    rawDb
      .prepare("UPDATE seabed_entries SET created_at = ? WHERE id = ?")
      .run(fixedCreated, s1.id);
    rawDb
      .prepare("UPDATE records SET created_at = ? WHERE id IN (?, ?)")
      .run("2026-12-17T04:00:00.000Z", rUndated1.id, rUndated2.id);
    rawDb
      .prepare("UPDATE seabed_entries SET created_at = ? WHERE id = ?")
      .run("2026-12-17T04:00:00.000Z", sUndated.id);
    rawDb.close();

    // Independent brute-force oracle over all 7 matching entries
    const oracleRows = [
      { id: r1.id, occurredAt: r1.occurredAt, createdAt: fixedCreated },
      { id: r2.id, occurredAt: r2.occurredAt, createdAt: fixedCreated },
      { id: s1.id, occurredAt: s1.occurredAt, createdAt: fixedCreated },
      { id: dist.id, occurredAt: dist.createdAt, createdAt: dist.createdAt },
      {
        id: rUndated1.id,
        occurredAt: null,
        createdAt: "2026-12-17T04:00:00.000Z",
      },
      {
        id: rUndated2.id,
        occurredAt: null,
        createdAt: "2026-12-17T04:00:00.000Z",
      },
      {
        id: sUndated.id,
        occurredAt: null,
        createdAt: "2026-12-17T04:00:00.000Z",
      },
    ];
    oracleRows.sort((a, b) => {
      const aOcc = parseStrictSqlCompatibleIsoMs(a.occurredAt);
      const bOcc = parseStrictSqlCompatibleIsoMs(b.occurredAt);
      if ((aOcc === null) !== (bOcc === null)) return aOcc === null ? 1 : -1;
      if (aOcc !== null && bOcc !== null && aOcc !== bOcc) return bOcc - aOcc;
      const aCr = parseStrictSqlCompatibleIsoMs(a.createdAt);
      const bCr = parseStrictSqlCompatibleIsoMs(b.createdAt);
      if ((aCr === null) !== (bCr === null)) return aCr === null ? 1 : -1;
      if (aCr !== null && bCr !== null && aCr !== bCr) return bCr - aCr;
      return compareByteOrder(b.id, a.id);
    });
    const expectedIds = oracleRows.map((x) => x.id);

    // Paginate limit=2 via nextCursor until exhausted
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      const page = await engine.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "oracletie",
        sort: "recent",
        limit: 2,
        cursor,
      });
      pages += 1;
      for (const item of page.items) {
        collectedIds.push(item.id);
      }
      if (!page.nextCursor) break;
      expect(page.nextCursor).toMatch(/^r1:\d+:[0-9a-f]{16}$/);
      cursor = page.nextCursor;
      expect(pages).toBeLessThan(10);
    }

    expect(new Set(collectedIds).size).toBe(collectedIds.length);
    expect(collectedIds).toEqual(expectedIds);
  });

  it("S08, Embedder Independence, S16 & Default Freeze", async () => {
    const homeDir = makeTempDir("meru-v0910-s08-");
    let embedCalls = 0;
    const mockEmbedder: EmbedderPort = {
      configured: true,
      dimensions: 4,
      embed: async () => {
        embedCalls += 1;
        return new Float32Array([1, 0, 0, 0]);
      },
      embedBatch: async (texts) => {
        embedCalls += texts.length;
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };

    const engineWithVec = await createMindEngine({
      homeDir,
      enableVector: true,
      embedder: mockEmbedder,
    });
    const { rootRealm } = engineWithVec.ledger.createOrg({
      name: "S08Org",
      policy: "open",
    });
    for (let i = 0; i < 4; i += 1) {
      await addRecord(engineWithVec, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `CursorBound entry ${i}`,
        body: `cursorbound sample body ${i}`,
        occurredAt: `2026-12-1${i}T12:00:00.000Z`,
      });
    }

    // Reset embed counter and verify --sort recent NEVER calls embedder
    embedCalls = 0;
    const page1WithEmb = await engineWithVec.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "cursorbound",
      sort: "recent",
      limit: 2,
    });
    expect(embedCalls).toBe(0);
    expect(page1WithEmb.vectorUsed).toBe(false);
    expect(page1WithEmb.nextCursor).toMatch(/^r1:2:[0-9a-f]{16}$/);

    // S08: r1:... cursor rejected under default relevance
    await expect(
      engineWithVec.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "cursorbound",
        cursor: page1WithEmb.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // S08: numeric cursor rejected under --sort recent
    await expect(
      engineWithVec.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "cursorbound",
        sort: "recent",
        cursor: "2",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // S08: query-mismatched r1:... cursor rejected under --sort recent
    await expect(
      engineWithVec.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "cursorbound different",
        sort: "recent",
        cursor: page1WithEmb.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      engineWithVec.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "cursorbound",
        history: true,
        sort: "recent",
        cursor: page1WithEmb.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // S08: Markdown next-page command puts --sort recent BEFORE --
    const md = formatSearchMarkdown(page1WithEmb);
    const nextIdx = md.indexOf("--sort recent");
    const sepIdx = md.indexOf(" -- ");
    expect(nextIdx).toBeGreaterThan(-1);
    expect(sepIdx).toBeGreaterThan(nextIdx);

    // Default freeze: unspecified sort === explicit sort: "relevance"
    const implicitRel = await engineWithVec.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "cursorbound",
      limit: 2,
    });
    const explicitRel = await engineWithVec.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "cursorbound",
      sort: "relevance",
      limit: 2,
    });
    expect(implicitRel.sort).toBeUndefined();
    expect(explicitRel.sort).toBeUndefined();
    expect(explicitRel.items).toEqual(implicitRel.items);
    expect(explicitRel.nextCursor).toBe(implicitRel.nextCursor);
    expect(explicitRel.totalMatched).toBe(implicitRel.totalMatched);

    await engineWithVec.close();

    // Reopen WITHOUT embedder and verify byte-identical --sort recent results
    const engineNoVec = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engineNoVec);
    const page1NoEmb = await engineNoVec.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "cursorbound",
      sort: "recent",
      limit: 2,
    });
    expect(page1NoEmb.vectorUsed).toBe(false);
    expect(JSON.stringify(page1NoEmb)).toBe(JSON.stringify(page1WithEmb));

    // S16: mock older HTTP server omitting `sort: "recent"` causes RemoteMindSurface.search({ sort: "recent" }) to throw INVALID_INPUT
    const mockOldServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/v1/whoami") {
        res.end(
          JSON.stringify({
            version: "0.9.9",
            org: { id: "org_old", name: "OldOrg", policy: "open" },
            actor: { id: "agent", kind: "agent" },
            bound: {
              realmId: "realm_root",
              realmPath: "/",
              realmName: "Root",
              source: "token",
            },
            write: { scope: "self", canWrite: true },
            visibleCounts: { realms: 1, objects: 0, records: 1, seabed: 0 },
            latestSeq: 1,
            generation: 1,
            nextStep: "meru-mind tree",
          }),
        );
        return;
      }
      if (url.pathname === "/v1/search") {
        // Older v0.9.9 server ignores ?sort=recent and omits `sort` from response!
        res.end(
          JSON.stringify({
            viewerRealmId: "realm_root",
            items: [],
            totalMatched: 0,
            omittedCount: 0,
            vectorUsed: false,
            nextCursor: null,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", message: "Not found" }));
    });
    openRawServers.push(mockOldServer);
    await new Promise<void>((resolve) =>
      mockOldServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = mockOldServer.address() as { port: number };
    const remoteSurface = await RemoteMindSurface.connect({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: "mm_dummy_token",
    });

    await expect(
      remoteSurface.search({ query: "hello", sort: "recent" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // Default relevance succeeds against older server
    const oldRel = await remoteSurface.search({ query: "hello" });
    expect(oldRel.items).toEqual([]);
  });
});

// ============================================================================
// Group 4: S09 / S10 — Topic 3 CLI --if-rules-changed <digest>
// ============================================================================

describe("S09 / S10 — Topic 3 CLI --if-rules-changed <digest>", () => {
  it("S09/S10: folds matching 12/64-hex (case-insensitive) binding rules, preserves methodologies, rejects >8/malformed pre-connect, guards last-rule-deleted & keeps primary/JSON complete", async () => {
    const homeDir = makeTempDir("meru-v0910-s09-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "S09Org",
      policy: "open",
    });
    const opsRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: HUMAN_ACTOR,
    });
    const obj = engine.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "gateway",
    });
    const rule1 = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Never skip staging smoke check",
      body: "Always run smoke check before prod.",
      actor: HUMAN_ACTOR,
    });
    const meth1 = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: "Release Playbook Trigger Alpha",
      body: VALID_METHODOLOGY_BODY,
      actor: HUMAN_ACTOR,
    });
    const entry = await addRecord(engine, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Gateway latency baseline",
      body: "Baseline latency measured for gateway service.",
      objectIds: [obj.id],
    });
    const tok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "agent-s09",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "s09-token",
    });
    await engine.close();

    // Fetch exact full digest via --json
    const showJsonRes = await runCli(["show", entry.id, "--json"], { homeDir });
    expect(showJsonRes.status, showJsonRes.stderr).toBe(0);
    const showPayload = JSON.parse(showJsonRes.stdout) as {
      applicableGuidance: ApplicableGuidance;
    };
    const fullDigest = showPayload.applicableGuidance.digest!;
    expect(fullDigest).toMatch(/^g1:[0-9a-f]{64}$/);
    const shortDigest = fullDigest.slice(0, 15);
    const upperShortDigest = shortDigest.toUpperCase();

    // Matching 12-hex, uppercase 12-hex, and 64-hex fold `[rule]` lines across show/ls/search/write while preserving `> 方法论`
    for (const digestArg of [shortDigest, upperShortDigest, fullDigest]) {
      const showFold = await runCli(
        ["show", entry.id, "--if-rules-changed", digestArg],
        { homeDir },
      );
      expect(showFold.status, showFold.stderr).toBe(0);
      expect(showFold.stdout).toContain("未变，已折叠");
      expect(showFold.stdout).not.toContain(`- [rule] \`${rule1.id}\``);
      expect(showFold.stdout).toContain("> 方法论");
      expect(showFold.stdout).toContain(meth1.id);
      expect(showFold.stdout).toContain("Release Playbook Trigger Alpha");
    }

    // Repeatable --if-rules-changed (8 digests where 8th matches) folds on ls & search & write
    const eightArgs = [
      "--if-rules-changed",
      "g1:000000000001",
      "--if-rules-changed",
      "g1:000000000002",
      "--if-rules-changed",
      "g1:000000000003",
      "--if-rules-changed",
      "g1:000000000004",
      "--if-rules-changed",
      "g1:000000000005",
      "--if-rules-changed",
      "g1:000000000006",
      "--if-rules-changed",
      "g1:000000000007",
      "--if-rules-changed",
      shortDigest,
    ];
    for (const cmdArgs of [
      ["ls", "/ops", ...eightArgs],
      ["search", "Gateway", "--in", "/ops", ...eightArgs],
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Folded write check",
        "--body",
        "Verifying folded footer on write.",
        ...eightArgs,
      ],
    ]) {
      const r = await runCli(cmdArgs, { homeDir });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("未变，已折叠");
      expect(r.stdout).not.toContain(`> - [rule] \`${rule1.id}\``);
      expect(r.stdout).toContain("> 方法论");
      expect(r.stdout).toContain(meth1.id);
    }

    // Adding a NEW methodology while binding digest is unchanged MUST still show new methodology verbatim!
    const engine2 = await createMindEngine({ homeDir, enableVector: false });
    const meth2 = await addRecord(engine2, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: "Incident Triage Trigger Beta",
      body: VALID_METHODOLOGY_BODY,
      actor: HUMAN_ACTOR,
    });
    await engine2.close();

    const showAfterNewMeth = await runCli(
      ["show", entry.id, "--if-rules-changed", shortDigest],
      { homeDir },
    );
    expect(showAfterNewMeth.status).toBe(0);
    expect(showAfterNewMeth.stdout).toContain("未变，已折叠");
    expect(showAfterNewMeth.stdout).toContain(meth2.id);
    expect(showAfterNewMeth.stdout).toContain("Incident Triage Trigger Beta");

    // show <realm> and show <object> accept --if-rules-changed without error and NEVER fold primary ## Rules
    const showRealm = await runCli(
      ["show", "/ops", "--if-rules-changed", shortDigest],
      { homeDir },
    );
    expect(showRealm.status, showRealm.stderr).toBe(0);
    expect(showRealm.stdout).toContain("Never skip staging smoke check");
    expect(showRealm.stdout).not.toContain("未变，已折叠");

    const showObj = await runCli(
      ["show", "service:gateway", "--if-rules-changed", shortDigest],
      { homeDir },
    );
    expect(showObj.status, showObj.stderr).toBe(0);
    expect(showObj.stdout).toContain("Never skip staging smoke check");
    expect(showObj.stdout).not.toContain("未变，已折叠");

    // --json always stays complete even when --if-rules-changed matches
    const jsonWithFlag = await runCli(
      ["show", entry.id, "--if-rules-changed", shortDigest, "--json"],
      { homeDir },
    );
    expect(jsonWithFlag.status).toBe(0);
    const parsedJson = JSON.parse(jsonWithFlag.stdout) as {
      applicableGuidance: ApplicableGuidance;
    };
    expect(parsedJson.applicableGuidance.binding).toHaveLength(1);
    expect(parsedJson.applicableGuidance.binding[0]?.id).toBe(rule1.id);

    // >8 digests, malformed digests, or bare boolean fail BEFORE connect/upload/write!
    let spyRequests = 0;
    const spyServer = http.createServer((_req, res) => {
      spyRequests += 1;
      res.statusCode = 500;
      res.end("must never be called");
    });
    openRawServers.push(spyServer);
    await new Promise<void>((resolve) =>
      spyServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const spyPort = (spyServer.address() as { port: number }).port;
    const dummyAttach = path.join(makeTempDir("meru-v0910-att-"), "note.txt");
    fs.writeFileSync(dummyAttach, "hello", "utf8");

    const invalidIfRulesCases: string[][] = [
      [
        "--if-rules-changed",
        "g1:000000000001",
        "--if-rules-changed",
        "g1:000000000002",
        "--if-rules-changed",
        "g1:000000000003",
        "--if-rules-changed",
        "g1:000000000004",
        "--if-rules-changed",
        "g1:000000000005",
        "--if-rules-changed",
        "g1:000000000006",
        "--if-rules-changed",
        "g1:000000000007",
        "--if-rules-changed",
        "g1:000000000008",
        "--if-rules-changed",
        "g1:000000000009",
      ],
      ["--if-rules-changed", "g1:zz"],
      ["--if-rules-changed", "g1:0123456789abc"], // 13 hex
      ["--if-rules-changed", "g2:0123456789ab"], // wrong prefix
      ["--if-rules-changed"], // bare boolean at end of argv
    ];
    for (const badFlags of invalidIfRulesCases) {
      const remoteFail = await runCli(
        [
          "write",
          "--json",
          "--in",
          "/ops",
          "--title",
          "Must not send",
          "--body",
          "body",
          "--attach",
          dummyAttach,
          ...badFlags,
        ],
        { url: `http://127.0.0.1:${spyPort}`, token: tok.token },
      );
      expect(
        remoteFail.status,
        `remote rejected ${badFlags.join(" ")}`,
      ).not.toBe(0);
      expect(spyRequests).toBe(0);
    }

    // partial / unavailable / withheld / omittedScopes NEVER fold!
    const baseRule = {
      id: rule1.id,
      title: rule1.title,
      sourceRef: "/ops",
      origin: "realm" as const,
    };
    const nonFoldableCases: ApplicableGuidance[] = [
      {
        version: 1,
        status: "partial",
        digest: fullDigest,
        scopeLabel: "/ops",
        binding: [baseRule],
        bindingCount: 1,
        methodologies: [],
        methodologyCount: 0,
      },
      {
        version: 1,
        status: "unavailable",
        digest: null,
        scopeLabel: "/ops",
        binding: [],
        bindingCount: 0,
        methodologies: [],
        methodologyCount: 0,
        retryRef: "/ops",
      },
      {
        version: 1,
        status: "withheld",
        digest: null,
        scopeLabel: "/ops",
        binding: [],
        bindingCount: 0,
        methodologies: [],
        methodologyCount: 0,
      },
      {
        version: 1,
        status: "complete",
        digest: fullDigest,
        scopeLabel: "/ops",
        binding: [baseRule],
        bindingCount: 1,
        methodologies: [],
        methodologyCount: 0,
        omittedScopes: ["/other"],
      },
    ];
    for (const g of nonFoldableCases) {
      const rendered = formatApplicableGuidanceFooter(g, {
        ifRulesChangedDigests: [shortDigest],
      });
      expect(rendered).toBeTruthy();
      expect(rendered!).not.toContain("未变，已折叠");
      if (g.binding.length > 0) {
        expect(rendered!).toContain(`- [rule] \`${rule1.id}\``);
      }
    }

    // Last-rule-deleted guard: redact the sole binding rule and both methodologies -> empty complete guidance!
    // Caller passing old non-empty digest MUST see `硬规矩 0 · digest ... (changed)` instead of silent omission!
    const engine3 = await createMindEngine({ homeDir, enableVector: false });
    for (const id of [rule1.id, meth1.id, meth2.id]) {
      engine3.ledger.redact({
        entryId: id,
        reason: "Cleanup for last-rule-deleted test",
        actor: HUMAN_ACTOR,
        viewerRealmId: rootRealm.id,
      });
    }
    await engine3.close();

    const afterDelete = await runCli(
      ["show", entry.id, "--if-rules-changed", shortDigest],
      { homeDir },
    );
    expect(afterDelete.status, afterDelete.stderr).toBe(0);
    expect(afterDelete.stdout).toMatch(
      /> 规矩 .* · 硬规矩 0 · digest g1:[0-9a-f]{12} \(changed\)/,
    );

    // Passing the NEW empty-set digest omits the footer cleanly
    const newDigestMatch = /digest (g1:[0-9a-f]{12})/.exec(afterDelete.stdout);
    expect(newDigestMatch).not.toBeNull();
    const afterDeleteMatchingEmpty = await runCli(
      ["show", entry.id, "--if-rules-changed", newDigestMatch![1]!],
      { homeDir },
    );
    expect(afterDeleteMatchingEmpty.status).toBe(0);
    expect(afterDeleteMatchingEmpty.stdout).not.toContain("> 规矩");
  });
});

// ============================================================================
// Group 5: S11 / S12 / S13 + Differential Test A — Flags & Unlinked Mentions
// ============================================================================

describe("S11 / S12 / S13 + Differential Test A — Topic 4 Flag Validation & Unlinked Body Mentions", () => {
  it("S11: remote CLI rejects unknown flags (incl. write --refs --attach & tree --all) BEFORE connect/upload/write", async () => {
    let requestCount = 0;
    const countingServer = http.createServer((_req, res) => {
      requestCount += 1;
      res.statusCode = 500;
      res.end("should never be contacted");
    });
    openRawServers.push(countingServer);
    await new Promise<void>((resolve) =>
      countingServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (countingServer.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    const token = "mm_test_token_s11";

    const attachFile = path.join(makeTempDir("meru-v0910-s11-"), "report.md");
    fs.writeFileSync(attachFile, "# Report\n", "utf8");

    const refsWrite = await runCli(
      [
        "write",
        "--json",
        "--in",
        "/ops",
        "--title",
        "Bad refs",
        "--body",
        "body",
        "--refs",
        "rec_0123456789abcdef",
        "--attach",
        attachFile,
      ],
      { url, token },
    );
    expect(refsWrite.status).not.toBe(0);
    const refsErr = JSON.parse(refsWrite.stderr) as {
      error: string;
      try?: string;
    };
    expect(refsErr.error).toBe("unknown_flag");
    expect(refsErr.try).toContain("--because");
    expect(requestCount).toBe(0);

    // All 7 everyday verbs reject unknown flags on remote CLI (and tree --all fails loudly)
    const remoteRejectCases: Array<{ args: string[]; expectedError: string }> = [
      { args: ["whoami", "--json", "--bogus=1"], expectedError: "unknown_flag" },
      { args: ["tree", "--json", "--bogus=1"], expectedError: "unknown_flag" },
      { args: ["tree", "--json", "--all"], expectedError: "invalid_input" },
      { args: ["ls", "--json", "--bogus=1"], expectedError: "unknown_flag" },
      { args: ["show", "/", "--json", "--limit", "5"], expectedError: "unknown_flag" },
      { args: ["search", "x", "--json", "--bogus=1"], expectedError: "unknown_flag" },
      { args: ["changes", "--json", "--bogus=1"], expectedError: "unknown_flag" },
      {
        args: ["write", "--json", "--title", "T", "--body", "B", "--bogus=1"],
        expectedError: "unknown_flag",
      },
    ];
    for (const c of remoteRejectCases) {
      const r = await runCli(c.args, { url, token });
      expect(r.status, `remote ${c.args.join(" ")} must fail`).not.toBe(0);
      const parsed = JSON.parse(r.stderr) as { error: string; try?: string };
      expect(parsed.error, `remote ${c.args.join(" ")}`).toBe(c.expectedError);
      if (c.args[0] === "show") {
        expect(parsed.try).toContain("--chars");
      }
    }
    expect(requestCount).toBe(0);
  });

  it("S12: MCP stdio/HTTP mind_write rejects unknown key refs pre-handler (0 writes); REST POST /v1/write rejects refs & bad because while ignoring body originSessionId", async () => {
    const homeDir = makeTempDir("meru-v0910-s12-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "S12Org",
      policy: "open",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-s12",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "s12-token",
    });
    await seed.close();

    // stdio MCP rejects `refs` pre-handler
    const stdioMcp = await openStdioMcp({
      homeDir,
      viewerRealmId: rootRealm.id,
    });
    try {
      const res = await stdioMcp.client.callTool({
        name: "mind_write",
        arguments: {
          in: "/",
          title: "S12_STDIO_BAD_REFS",
          body: "Should not be stored.",
          refs: ["rec_0123456789abcdef"],
        } as Record<string, unknown>,
      });
      expect(res.isError).toBe(true);
      const text = parseMcpText(res);
      expect(text).toContain("invalid_input");
      expect(text).toContain("refs");
      expect(text).toContain("because");
    } finally {
      await stdioMcp.close();
    }

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    // HTTP MCP rejects `refs` pre-handler
    const httpMcp = await openHttpMcp(srv.url, tok.token);
    try {
      const res = await httpMcp.client.callTool({
        name: "mind_write",
        arguments: {
          in: "/",
          title: "S12_HTTP_BAD_REFS",
          body: "Should not be stored.",
          refs: ["rec_0123456789abcdef"],
        } as Record<string, unknown>,
      });
      expect(res.isError).toBe(true);
      const text = parseMcpText(res);
      expect(text).toContain("invalid_input");
      expect(text).toContain("refs");
      expect(text).toContain("because");
    } finally {
      await httpMcp.close();
    }

    // REST POST /v1/write rejects explicit `refs` and invalid `because`
    const headers = {
      Authorization: `Bearer ${tok.token}`,
      "Content-Type": "application/json",
    };
    const restRefs = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        in: "/",
        title: "S12_REST_BAD_REFS",
        body: "Should fail",
        refs: ["rec_0123456789abcdef"],
      }),
    });
    expect(restRefs.status).toBe(400);
    const restRefsJson = (await restRefs.json()) as {
      error: string;
      message: string;
    };
    expect(restRefsJson.error).toBe("invalid_input");
    expect(restRefsJson.message).toContain("because");

    for (const badBecause of ["rec_0123456789abcdef", [123]]) {
      const r = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          in: "/",
          title: "S12_REST_BAD_BECAUSE",
          body: "Should fail",
          because: badBecause,
        }),
      });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBe(
        "invalid_input",
      );
    }

    // Verify 0 bad records were written!
    const lsCheck = await fetch(`${srv.url}/v1/ls?ref=/&only=entries`, {
      headers: { Authorization: `Bearer ${tok.token}` },
    });
    expect(lsCheck.status).toBe(200);
    const lsBody = (await lsCheck.json()) as { items: unknown[] };
    expect(lsBody.items).toHaveLength(0);

    // REST POST /v1/write still ignores body `originSessionId` per v0.9.8!
    const restIgnoreOrigin = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        in: "/",
        title: "S12_IGNORE_BODY_ORIGIN",
        body: "Body originSessionId ignored.",
        originSessionId: "forged-body-session-id",
      }),
    });
    expect(restIgnoreOrigin.status).toBe(200);
    const okJson = (await restIgnoreOrigin.json()) as {
      record: { originSessionHash?: string | null };
    };
    expect(okJson.record.originSessionHash ?? null).toBeNull();
  });

  it("S13 + Differential Zero-DB-Probe Test A: byte-identical unlinkedBodyMentions across 3 DBs, secret omission & remote write Markdown parity", async () => {
    // 6 valid unique IDs (inline prose, inline backticks, fenced code) + non-matching edge forms
    const id1 = "rec_0123456789abcdef";
    const id2 = "sea_fedcba9876543210";
    const id3 = "rec_1111222233334444";
    const id4 = "rec_5555666677778888";
    const id5 = "sea_9999aaaabbbbcccc";
    const id6 = "rec_ddddeeeeffff0001";
    const bodyText = [
      `Follow-up referencing ${id1} and inline \`${id2}\`.`,
      "Non-matches that MUST be ignored: rec_0123456789abcdef-x, rec_0123456789abcdef0 (17 hex), xrec_0123456789abcdef.",
      "```",
      `Code block refs: ${id3}, ${id4}, ${id5}, ${id6}, duplicate ${id1}`,
      "```",
    ].join("\n");

    const runAgainstDb = async (
      mode: "none" | "hidden" | "visible",
    ): Promise<unknown> => {
      const homeDir = makeTempDir(`meru-v0910-diffa-${mode}-`);
      const engine = await createMindEngine({ homeDir, enableVector: false });
      const { org, rootRealm } = engine.ledger.createOrg({
        name: `DiffA-${mode}`,
        policy: "tree",
      });
      const teamA = engine.ledger.createRealm({
        orgId: org.id,
        parentId: rootRealm.id,
        slug: "team-a",
        name: "Team A",
        actor: HUMAN_ACTOR,
      });
      const teamB = engine.ledger.createRealm({
        orgId: org.id,
        parentId: rootRealm.id,
        slug: "team-b",
        name: "Team B",
        actor: HUMAN_ACTOR,
      });

      if (mode === "hidden" || mode === "visible") {
        // Insert an actual row with exact id1 in either hidden sibling (teamB) or visible (teamA)
        const targetRealmId = mode === "hidden" ? teamB.id : teamA.id;
        const seeded = await addRecord(engine, {
          targetRealmId,
          viewerRealmId: targetRealmId,
          kind: "finding",
          title: `Seeded ${mode}`,
          body: "Seeded body",
        });
        await engine.close();
        const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
        rawDb
          .prepare("UPDATE records SET id = ? WHERE id = ?")
          .run(id1, seeded.id);
        rawDb.close();
      } else {
        await engine.close();
      }

      const cliRes = await runCli(
        [
          "write",
          "--in",
          "/team-a",
          "--title",
          "Differential probe check",
          "--body",
          bodyText,
          "--json",
        ],
        { homeDir, env: { MERU_MIND_VIEWER_REALM_ID: "/team-a" } },
      );
      expect(cliRes.status, cliRes.stderr).toBe(0);
      return JSON.parse(cliRes.stdout).unlinkedBodyMentions;
    };

    const mentionsNone = await runAgainstDb("none");
    const mentionsHidden = await runAgainstDb("hidden");
    const mentionsVisible = await runAgainstDb("visible");

    // Byte-identical across all 3 DB states (zero existence oracle!)
    expect(JSON.stringify(mentionsNone)).toBe(JSON.stringify(mentionsHidden));
    expect(JSON.stringify(mentionsNone)).toBe(JSON.stringify(mentionsVisible));
    expect(mentionsNone).toEqual({
      ids: [id1, id2, id3, id4, id5],
      total: 6,
      verified: false,
      truncated: true,
    });

    // Secret omission, Markdown single-Tip / omitted-from-fenced-JSON, and remote CLI write Markdown parity
    const homeDir = makeTempDir("meru-v0910-s13-remote-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "S13RemoteOrg",
      policy: "open",
    });
    const opsRealm = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: HUMAN_ACTOR,
    });
    seed.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "checkout-api",
    });
    await addRecord(seed, {
      targetRealmId: opsRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "Checkout API timeout tuning",
      body: "Set checkout-api upstream timeout to 15s.",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-s13",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "s13-token",
    });
    await seed.close();

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    // sensitivity: "secret" omits unlinkedBodyMentions completely
    const secretWrite = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Secret mention test",
        "--body",
        `Secret referencing ${id1}`,
        "--sensitivity",
        "secret",
        "--json",
      ],
      { url: srv.url, token: tok.token },
    );
    expect(secretWrite.status, secretWrite.stderr).toBe(0);
    expect(JSON.parse(secretWrite.stdout).unlinkedBodyMentions).toBeUndefined();

    const secretMd = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Secret mention md",
        "--body",
        `Secret referencing ${id1}`,
        "--sensitivity",
        "secret",
      ],
      { url: srv.url, token: tok.token },
    );
    expect(secretMd.status).toBe(0);
    expect(secretMd.stdout).not.toContain("Tip: body mentions");

    // Remote CLI write Markdown parity: renders Tip once, omits unlinkedBodyMentions from fenced JSON,
    // and includes suggestedObjects, relatedActive, and unlinkedBodyMentions; second write with unknown tag shows createObjectHint.
    const remoteMd1 = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Checkout API timeout update",
        "--body",
        `Updated checkout-api timeout based on ${id1} and ${id2}.`,
      ],
      { url: srv.url, token: tok.token },
    );
    expect(remoteMd1.status, remoteMd1.stderr).toBe(0);
    const fencedJsonMatch = /```json\n([\s\S]*?)\n```/.exec(remoteMd1.stdout);
    expect(fencedJsonMatch).not.toBeNull();
    const fencedParsed = JSON.parse(fencedJsonMatch![1]!) as Record<
      string,
      unknown
    >;
    expect(fencedParsed).not.toHaveProperty("unlinkedBodyMentions");
    expect(remoteMd1.stdout.match(/Tip: body mentions/g)?.length ?? 0).toBe(1);
    expect(remoteMd1.stdout).toContain("Unfiled entry — suggested objects to link:");
    expect(remoteMd1.stdout).toContain("service:checkout-api");
    expect(remoteMd1.stdout).toContain("Related active entries");

    const remoteMd2 = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Brand new resource write",
        "--body",
        `Mentions ${id1}.`,
        "--about",
        "service:brand-new-svc",
      ],
      { url: srv.url, token: tok.token },
    );
    expect(remoteMd2.status, remoteMd2.stderr).toBe(0);
    expect(remoteMd2.stdout).toContain(
      "Tip: no visible object matched that tag; create one with",
    );
    expect(remoteMd2.stdout).toContain("Tip: body mentions");

    // --json preserves unlinkedBodyMentions
    const remoteJson = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "JSON mention check",
        "--body",
        `Mentions ${id1} only.`,
        "--json",
      ],
      { url: srv.url, token: tok.token },
    );
    expect(remoteJson.status).toBe(0);
    expect(JSON.parse(remoteJson.stdout).unlinkedBodyMentions).toEqual({
      ids: [id1],
      total: 1,
      verified: false,
    });
  });
});

// ============================================================================
// Group 6: S14 / S15 + Differential Test B + Q10 — Caller-Scoped mountedRealms
// ============================================================================

describe("S14 / S15 + Differential Test B + Q10 — Topic 5 mountedRealms", () => {
  it("Q10 Deterministic Gate: /platform sees mounted /shared-runbooks without inheriting rules; /platform/checkout omits mountedRealms; /finance stays invisible", async () => {
    const homeDir = makeTempDir("meru-v0910-q10-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "Q10Org",
      policy: "tree",
    });

    const platform = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "platform",
      name: "Platform",
      actor: HUMAN_ACTOR,
    });
    const checkout = engine.ledger.createRealm({
      orgId: org.id,
      parentId: platform.id,
      slug: "checkout",
      name: "Checkout",
      actor: HUMAN_ACTOR,
    });
    const sharedRunbooks = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "shared-runbooks",
      name: "Shared Runbooks",
      actor: HUMAN_ACTOR,
    });
    const finance = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "finance",
      name: "Finance",
      actor: HUMAN_ACTOR,
    });

    const platformRule = await addRecord(engine, {
      targetRealmId: platform.id,
      viewerRealmId: platform.id,
      kind: "rule",
      title: "Platform canary required",
      body: "Always run canary on platform.",
      actor: HUMAN_ACTOR,
    });
    const mountedRule = await addRecord(engine, {
      targetRealmId: sharedRunbooks.id,
      viewerRealmId: sharedRunbooks.id,
      kind: "rule",
      title: "Mounted runbook rule MUST NOT inherit",
      body: "Applies inside shared-runbooks only.",
      actor: HUMAN_ACTOR,
    });
    await addRecord(engine, {
      targetRealmId: finance.id,
      viewerRealmId: finance.id,
      kind: "finding",
      title: "Finance confidential payroll",
      body: "Must never leak to platform.",
    });

    engine.ledger.mountRealm({
      viewerRealmId: platform.id,
      targetRealmId: sharedRunbooks.id,
      scope: "ledger",
      actor: HUMAN_ACTOR,
    });

    // /platform viewing show /platform
    const platformShow = await engine.sea.show({
      actor: AGENT_ACTOR,
      viewerRealmId: platform.id,
      ref: "/platform",
    });
    expect(platformShow.refType).toBe("realm");
    if (platformShow.refType !== "realm") throw new Error("unreachable");

    expect(platformShow.brief.middleMind.mountedRealms).toEqual([
      { realmPath: "/shared-runbooks", visibleScopes: ["ledger"] },
    ]);
    // Mounted rules do NOT enter /platform's middleMind.rules or applicableGuidance
    expect(
      platformShow.brief.middleMind.rules.items.map((r) => r.id),
    ).toEqual([platformRule.id]);
    expect(
      platformShow.brief.middleMind.rules.items.map((r) => r.id),
    ).not.toContain(mountedRule.id);
    expect(
      (platformShow.applicableGuidance?.binding ?? []).map((r) => r.id),
    ).toEqual([platformRule.id]);

    const platformMd = formatShowMarkdown(platformShow);
    expect(platformMd).toContain("## Mounted Realms (1)");
    expect(platformMd).toContain(
      "Mounted realms are readable as listed; their rules are not inherited here.",
    );
    expect(platformMd).toContain(
      "- `/shared-runbooks` · ledger · `meru-mind show /shared-runbooks`",
    );
    expect(platformMd).not.toContain("finance");

    // /platform/checkout viewing show /platform omits mountedRealms completely!
    const checkoutShowPlatform = await engine.sea.show({
      actor: AGENT_ACTOR,
      viewerRealmId: checkout.id,
      ref: "/platform",
    });
    expect(checkoutShowPlatform.refType).toBe("realm");
    if (checkoutShowPlatform.refType !== "realm") throw new Error("unreachable");
    expect(checkoutShowPlatform.brief.middleMind.mountedRealms).toBeUndefined();
    const checkoutMd = formatShowMarkdown(checkoutShowPlatform);
    expect(checkoutMd).not.toContain("## Mounted Realms");
    expect(checkoutMd).not.toContain("shared-runbooks");
    expect(checkoutMd).not.toContain("finance");

    // /finance stays invisible to both
    await expect(
      engine.sea.show({
        actor: AGENT_ACTOR,
        viewerRealmId: platform.id,
        ref: "/finance",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      engine.sea.show({
        actor: AGENT_ACTOR,
        viewerRealmId: checkout.id,
        ref: "/finance",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("S14 & S15: hidden ancestor @mounted/<alias>, slug collision disambiguation, drive-only mount, archived mount (hidden archived ancestor), drive-only viewer guard & parent->descendant seabed guard", async () => {
    const homeDir = makeTempDir("meru-v0910-s1415-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "S1415Org",
      policy: "tree",
    });

    const team = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
      actor: HUMAN_ACTOR,
    });
    const teamChild = engine.ledger.createRealm({
      orgId: org.id,
      parentId: team.id,
      slug: "sub",
      name: "Team Sub",
      actor: HUMAN_ACTOR,
    });
    const hiddenA = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "secret-alpha",
      name: "Secret Alpha",
      actor: HUMAN_ACTOR,
    });
    const hiddenB = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "secret-beta",
      name: "Secret Beta",
      actor: HUMAN_ACTOR,
    });
    const runbooksA = engine.ledger.createRealm({
      orgId: org.id,
      parentId: hiddenA.id,
      slug: "runbooks",
      name: "Runbooks A",
      actor: HUMAN_ACTOR,
    });
    const runbooksB = engine.ledger.createRealm({
      orgId: org.id,
      parentId: hiddenB.id,
      slug: "runbooks",
      name: "Runbooks B",
      actor: HUMAN_ACTOR,
    });
    const assetsOnly = engine.ledger.createRealm({
      orgId: org.id,
      parentId: hiddenA.id,
      slug: "assets",
      name: "Drive Assets",
      actor: HUMAN_ACTOR,
    });

    // Archive hiddenB so runbooksB is effectively archived via a HIDDEN ancestor!
    engine.ledger.archiveRealm({
      orgId: org.id,
      realmId: hiddenB.id,
      actor: HUMAN_ACTOR,
    });

    // Mounts on /team:
    // 1. runbooksA (hidden ancestor, slug collision #1, ledger)
    // 2. runbooksB (hidden archived ancestor, slug collision #2, ledger)
    // 3. assetsOnly (hidden ancestor, drive-only)
    // 4. S15: parent -> descendant `all` mount on /team/sub!
    engine.ledger.mountRealm({
      viewerRealmId: team.id,
      targetRealmId: runbooksA.id,
      scope: "ledger",
      actor: HUMAN_ACTOR,
    });
    engine.ledger.mountRealm({
      viewerRealmId: team.id,
      targetRealmId: runbooksB.id,
      scope: "ledger",
      actor: HUMAN_ACTOR,
    });
    engine.ledger.mountRealm({
      viewerRealmId: team.id,
      targetRealmId: assetsOnly.id,
      scope: "drive",
      actor: HUMAN_ACTOR,
    });
    engine.ledger.mountRealm({
      viewerRealmId: team.id,
      targetRealmId: teamChild.id,
      scope: "all",
      actor: HUMAN_ACTOR,
    });

    // Show /team with includeDescendantSeabed: false
    const showNoDive = await engine.sea.show({
      actor: AGENT_ACTOR,
      viewerRealmId: team.id,
      ref: "/team",
      includeDescendantSeabed: false,
    });
    expect(showNoDive.refType).toBe("realm");
    if (showNoDive.refType !== "realm") throw new Error("unreachable");
    const mountsNoDive = showNoDive.brief.middleMind.mountedRealms ?? [];
    expect(mountsNoDive).toHaveLength(4);

    // Zero leak of hidden ancestor names
    const mdNoDive = formatShowMarkdown(showNoDive);
    expect(mdNoDive).not.toContain("secret-alpha");
    expect(mdNoDive).not.toContain("secret-beta");

    // Slug collision disambiguation for both @mounted/runbooks~...
    const runbookMounts = mountsNoDive.filter((m) =>
      m.realmPath.startsWith("@mounted/runbooks"),
    );
    expect(runbookMounts).toHaveLength(2);
    expect(new Set(runbookMounts.map((m) => m.realmPath)).size).toBe(2);
    // Exactly one of the two runbooks mounts (runbooksB) is archived via its hidden archived ancestor!
    expect(runbookMounts.filter((m) => m.archived === true)).toHaveLength(1);
    expect(mdNoDive).toContain("[archived]");

    // Drive-only mount: visibleScopes: ["drive"], Markdown uses `meru-mind ls ... --only files`
    const driveMount = mountsNoDive.find(
      (m) => m.realmPath === "@mounted/assets",
    );
    expect(driveMount).toEqual({
      realmPath: "@mounted/assets",
      visibleScopes: ["drive"],
    });
    expect(mdNoDive).toContain(
      "- `@mounted/assets` · drive · `meru-mind ls @mounted/assets --only files`",
    );

    // S15 (no dive): parent->descendant `all` mount MUST NOT include "seabed"
    const subMountNoDive = mountsNoDive.find(
      (m) => m.realmPath === "/team/sub",
    );
    expect(subMountNoDive).toEqual({
      realmPath: "/team/sub",
      visibleScopes: ["ledger", "drive"],
    });

    // S15 (with dive): includeDescendantSeabed: true reports ["ledger", "drive", "seabed"]!
    const showWithDive = await engine.sea.show({
      actor: AGENT_ACTOR,
      viewerRealmId: team.id,
      ref: "/team",
      includeDescendantSeabed: true,
    });
    expect(showWithDive.refType).toBe("realm");
    if (showWithDive.refType !== "realm") throw new Error("unreachable");
    const subMountWithDive = (
      showWithDive.brief.middleMind.mountedRealms ?? []
    ).find((m) => m.realmPath === "/team/sub");
    expect(subMountWithDive).toEqual({
      realmPath: "/team/sub",
      visibleScopes: ["ledger", "drive", "seabed"],
    });

    // S14 drive-only viewer guard (`canSeeSelfLedger`):
    // Create `/drive-viewer` that has ONLY a `drive` mount on `/team` (and ledger mount on `/team/sub` so `/team`'s mount target IS readable by `/drive-viewer`).
    // Viewing `brief({ viewerRealmId: driveViewer.id, targetRealmId: team.id })` MUST omit `mountedRealms` because viewer cannot read `/team`'s ledger!
    const driveViewer = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "drive-viewer",
      name: "Drive Viewer",
      actor: HUMAN_ACTOR,
    });
    engine.ledger.mountRealm({
      viewerRealmId: driveViewer.id,
      targetRealmId: team.id,
      scope: "drive",
      actor: HUMAN_ACTOR,
    });
    engine.ledger.mountRealm({
      viewerRealmId: driveViewer.id,
      targetRealmId: teamChild.id,
      scope: "ledger",
      actor: HUMAN_ACTOR,
    });
    const driveViewerBrief = engine.sea.brief({
      actor: AGENT_ACTOR,
      viewerRealmId: driveViewer.id,
      target: team.id,
    });
    expect(driveViewerBrief.middleMind.mountedRealms).toBeUndefined();
  });

  it("Differential Zero-Mount-Leak Test B: DB2 adding invisible mount target + hidden ancestor produces byte-identical Markdown, REST JSON, stdio MCP & HTTP MCP outputs", async () => {
    const home1 = makeTempDir("meru-v0910-diffb-1-");
    const home2 = makeTempDir("meru-v0910-diffb-2-");

    // Build DB1
    const e1 = await createMindEngine({ homeDir: home1, enableVector: false });
    const { org, rootRealm } = e1.ledger.createOrg({
      name: "DiffBOrg",
      policy: "tree",
    });
    const platform = e1.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "platform",
      name: "Platform",
      actor: HUMAN_ACTOR,
    });
    const sub = e1.ledger.createRealm({
      orgId: org.id,
      parentId: platform.id,
      slug: "sub",
      name: "Sub",
      actor: HUMAN_ACTOR,
    });
    const shared = e1.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "shared",
      name: "Shared",
      actor: HUMAN_ACTOR,
    });
    e1.ledger.mountRealm({
      viewerRealmId: platform.id,
      targetRealmId: shared.id,
      scope: "ledger",
      actor: HUMAN_ACTOR,
    });
    const tok = createAuthToken({
      db: e1.db,
      orgId: org.id,
      actorId: "agent-diffb",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: platform.id,
      createdBy: "alice",
      label: "diffb-token",
    });
    await e1.close();

    // Clone DB1 SQLite files identically into DB2, then add invisible hidden ancestor + invisible mount on /platform/sub!
    for (const file of fs.readdirSync(home1)) {
      const src = path.join(home1, file);
      if (fs.statSync(src).isFile()) {
        fs.copyFileSync(src, path.join(home2, file));
      }
    }

    const e2 = await createMindEngine({ homeDir: home2, enableVector: false });
    const hiddenRoot = e2.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden-vault",
      name: "Hidden Vault",
      actor: HUMAN_ACTOR,
    });
    const hiddenTarget = e2.ledger.createRealm({
      orgId: org.id,
      parentId: hiddenRoot.id,
      slug: "secret-secrets",
      name: "Secret Secrets",
      actor: HUMAN_ACTOR,
    });
    // Mount on /platform/sub -> /hidden-vault/secret-secrets (invisible to /platform viewer!)
    e2.ledger.mountRealm({
      viewerRealmId: sub.id,
      targetRealmId: hiddenTarget.id,
      scope: "all",
      actor: HUMAN_ACTOR,
    });
    await e2.close();

    const collectAllFourSurfaces = async (
      homeDir: string,
      ref: string,
    ): Promise<{
      markdown: string;
      restJson: string;
      stdioMcpJson: string;
      httpMcpJson: string;
    }> => {
      // 1. CLI Markdown
      const cliMd = await runCli(["show", ref], {
        homeDir,
        env: { MERU_MIND_VIEWER_REALM_ID: platform.id },
      });
      expect(cliMd.status, cliMd.stderr).toBe(0);
      const markdown = stripGeneratedAtMarkdown(cliMd.stdout);

      // 2. stdio MCP
      const stdio = await openStdioMcp({
        homeDir,
        viewerRealmId: platform.id,
        actorId: "agent-diffb",
      });
      let stdioMcpJson: string;
      try {
        const res = await stdio.client.callTool({
          name: "mind_show",
          arguments: { ref },
        });
        expect(res.isError).toBeFalsy();
        stdioMcpJson = JSON.stringify(
          stripGeneratedAt(JSON.parse(parseMcpText(res))),
        );
      } finally {
        await stdio.close();
      }

      // 3. HTTP REST + 4. HTTP MCP
      const srv = await startMindServer({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
      });
      let restJson: string;
      let httpMcpJson: string;
      try {
        const restResp = await fetch(
          `${srv.url}/v1/show?ref=${encodeURIComponent(ref)}`,
          { headers: { Authorization: `Bearer ${tok.token}` } },
        );
        expect(restResp.status).toBe(200);
        restJson = JSON.stringify(stripGeneratedAt(await restResp.json()));

        const httpMcp = await openHttpMcp(srv.url, tok.token);
        try {
          const res = await httpMcp.client.callTool({
            name: "mind_show",
            arguments: { ref },
          });
          expect(res.isError).toBeFalsy();
          httpMcpJson = JSON.stringify(
            stripGeneratedAt(JSON.parse(parseMcpText(res))),
          );
        } finally {
          await httpMcp.close();
        }
      } finally {
        await srv.close();
      }

      return { markdown, restJson, stdioMcpJson, httpMcpJson };
    };

    for (const ref of ["/platform", "/platform/sub"]) {
      const out1 = await collectAllFourSurfaces(home1, ref);
      const out2 = await collectAllFourSurfaces(home2, ref);

      expect(out2.markdown, `Markdown parity for ${ref}`).toBe(out1.markdown);
      expect(out2.restJson, `REST JSON parity for ${ref}`).toBe(out1.restJson);
      expect(out2.stdioMcpJson, `stdio MCP parity for ${ref}`).toBe(
        out1.stdioMcpJson,
      );
      expect(out2.httpMcpJson, `HTTP MCP parity for ${ref}`).toBe(
        out1.httpMcpJson,
      );
    }
  });
});

// ============================================================================
// Group 6: R1 Blind-QA Regressions (P1-1..P1-3, P2-1..P2-5)
// ============================================================================

describe("R1 Blind-QA Regressions (P1-1..P1-3, P2-1..P2-5)", () => {
  it("P1-1: hidden mount/unmount and hidden-realm creation never leak via changes, MindPump, changesSinceCard, latestSeq, or topologyVersion", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p1-1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P1-1-Org",
      policy: "tree",
    });
    const team = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
      actor: HUMAN_ACTOR,
    });
    const child = engine.ledger.createRealm({
      orgId: org.id,
      parentId: team.id,
      slug: "child",
      name: "Team Child",
      actor: HUMAN_ACTOR,
    });
    const archivedSib = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "archived-sib",
      name: "Archived Sibling",
      actor: HUMAN_ACTOR,
    });
    engine.ledger.archiveRealm({
      orgId: org.id,
      realmId: archivedSib.id,
      actor: HUMAN_ACTOR,
    });

    // Seed /team and settle its realm card so changesSinceCard is tracked
    const seedRec = await addRecord(engine, {
      viewerRealmId: team.id,
      targetRealmId: team.id,
      kind: "finding",
      title: "Team baseline",
      body: "Baseline note for /team.",
      occurredAt: "2026-12-17T00:00:00Z",
    });
    await engine.sea.settle({
      actor: HUMAN_ACTOR,
      viewerRealmId: team.id,
      targetRealmId: team.id,
      layer: "card_realm",
      periodKey: "current",
      narrative: `Team summary citing ${seedRec.id}.`,
      sourceIds: [seedRec.id],
    });

    const wakeBus = new ChangeWakeBus();
    const childPrincipal: Principal = {
      orgId: org.id,
      actor: AGENT_ACTOR,
      boundRealmId: child.id,
      boundSource: "token",
    };
    const pump = new MindPump(engine.db, wakeBus, childPrincipal);

    const readChildSnapshot = async (sinceSeq: number) => {
      const brief = await engine.sea.brief({
        actor: AGENT_ACTOR,
        viewerRealmId: child.id,
        targetRealmId: team.id,
      });
      const who = engine.sea.whoami({
        actor: AGENT_ACTOR,
        viewerRealmId: child.id,
        boundSource: "token",
      });
      const changes = engine.sea.changes({
        actor: AGENT_ACTOR,
        viewerRealmId: child.id,
        sinceSeq,
      });
      const pumpBatch = pump.readBatch({ sinceSeq, limit: 50 });
      const topoState = pump.getVisibleTopologyState(false);
      return { brief, who, changes, pumpBatch, topoState };
    };

    const base = await readChildSnapshot(0);
    const baselineSeq = base.who.latestSeq;
    const baselineTopo = base.pumpBatch.topologyVersion;
    expect(base.brief.middleMind.mountedRealms).toBeUndefined();
    expect(base.brief.middleMind.realmCardMeta.changesSinceCard).toBe(0);
    expect(base.brief.middleMind.realmCardMeta.currentSeq).toBe(baselineSeq);
    expect(base.topoState.topologyVersion).toBe(baselineTopo);

    // 1. Mount archived sibling onto /team -> invisible to /team/child across EVERY surface/counter
    engine.ledger.mountRealm({
      actor: HUMAN_ACTOR,
      viewerRealmId: team.id,
      targetRealmId: archivedSib.id,
      scope: "ledger",
    });
    const afterMount = await readChildSnapshot(baselineSeq);
    expect(afterMount.brief.middleMind.mountedRealms).toBeUndefined();
    expect(afterMount.brief.middleMind.realmCardMeta.changesSinceCard).toBe(0);
    expect(afterMount.brief.middleMind.realmCardMeta.currentSeq).toBe(baselineSeq);
    expect(afterMount.who.latestSeq).toBe(baselineSeq);
    expect(afterMount.changes.entries).toEqual([]);
    expect(afterMount.changes.latestSeq).toBe(baselineSeq);
    expect(afterMount.pumpBatch.frames).toEqual([]);
    expect(afterMount.pumpBatch.latestSeq).toBe(baselineSeq);
    expect(afterMount.pumpBatch.topologyVersion).toBe(baselineTopo);
    expect(afterMount.topoState.topologyVersion).toBe(baselineTopo);

    // 2. Unmount archived sibling from /team -> NEVER exposes viewerId->targetId or advances seq/counters
    expect(
      engine.ledger.unmountRealm({
        actor: HUMAN_ACTOR,
        viewerRealmId: team.id,
        targetRealmId: archivedSib.id,
      }),
    ).toBe(true);
    const afterUnmount = await readChildSnapshot(baselineSeq);
    expect(afterUnmount.brief.middleMind.realmCardMeta.changesSinceCard).toBe(0);
    expect(afterUnmount.brief.middleMind.realmCardMeta.currentSeq).toBe(baselineSeq);
    expect(afterUnmount.who.latestSeq).toBe(baselineSeq);
    expect(afterUnmount.changes.entries).toEqual([]);
    expect(JSON.stringify(afterUnmount.changes)).not.toContain(archivedSib.id);
    expect(afterUnmount.pumpBatch.frames).toEqual([]);
    expect(JSON.stringify(afterUnmount.pumpBatch)).not.toContain(archivedSib.id);
    expect(afterUnmount.pumpBatch.topologyVersion).toBe(baselineTopo);
    expect(afterUnmount.topoState.topologyVersion).toBe(baselineTopo);

    // 3. Creating a hidden sibling realm MUST NOT advance caller-visible topologyVersion or seq
    engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden-sibling-oracle",
      name: "Hidden Sibling Oracle",
      actor: HUMAN_ACTOR,
    });
    const afterHiddenRealm = await readChildSnapshot(baselineSeq);
    expect(afterHiddenRealm.who.latestSeq).toBe(baselineSeq);
    expect(afterHiddenRealm.brief.middleMind.realmCardMeta.currentSeq).toBe(baselineSeq);
    expect(afterHiddenRealm.changes.entries).toEqual([]);
    expect(afterHiddenRealm.pumpBatch.frames).toEqual([]);
    expect(afterHiddenRealm.pumpBatch.topologyVersion).toBe(baselineTopo);
    expect(afterHiddenRealm.topoState.topologyVersion).toBe(baselineTopo);

    // 4. Positive control: creating a visible descendant realm DOES advance topologyVersion & emit frame
    const leaf = engine.ledger.createRealm({
      orgId: org.id,
      parentId: child.id,
      slug: "leaf",
      name: "Visible Leaf",
      actor: HUMAN_ACTOR,
    });
    const afterVisibleRealm = await readChildSnapshot(baselineSeq);
    expect(afterVisibleRealm.pumpBatch.topologyVersion).toBeGreaterThan(
      baselineTopo,
    );
    expect(
      afterVisibleRealm.pumpBatch.frames.some((f) => f.entityId === leaf.id),
    ).toBe(true);
    expect(afterVisibleRealm.who.latestSeq).toBeGreaterThan(baselineSeq);
  });

  it("P1-2: --sort recent display scores remain invariant under cross-org corpus mutations", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p1-2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const orgA = engine.ledger.createOrg({ name: "OrgA-Recent", policy: "tree" });
    const orgB = engine.ledger.createOrg({ name: "OrgB-Corpus", policy: "tree" });

    await addRecord(engine, {
      viewerRealmId: orgA.rootRealm.id,
      targetRealmId: orgA.rootRealm.id,
      kind: "finding",
      title: "Nebula quorum incident one",
      body: "nebula quorum alpha telemetry captured on node one.",
      occurredAt: "2026-12-17T01:00:00Z",
    });
    await addRecord(engine, {
      viewerRealmId: orgA.rootRealm.id,
      targetRealmId: orgA.rootRealm.id,
      kind: "finding",
      title: "Nebula quorum incident two",
      body: "nebula quorum beta telemetry captured on node two.",
      occurredAt: "2026-12-17T02:00:00Z",
    });

    const before = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: orgA.rootRealm.id,
      query: "nebula quorum",
      sort: "recent",
      limit: 10,
    });
    expect(before.items).toHaveLength(2);

    // Flood Org B with 80 records heavily skewing global FTS5 IDF for "nebula"
    for (let i = 0; i < 80; i += 1) {
      await addRecord(engine, {
        viewerRealmId: orgB.rootRealm.id,
        targetRealmId: orgB.rootRealm.id,
        kind: "finding",
        title: `OrgB nebula filler ${i}`,
        body: `nebula nebula nebula corpus skew payload ${i}`,
        occurredAt: `2026-12-17T03:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      });
    }

    const after = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: orgA.rootRealm.id,
      query: "nebula quorum",
      sort: "recent",
      limit: 10,
    });
    expect(after.totalMatched).toBe(before.totalMatched);
    expect(after.items.map((x) => x.id)).toEqual(before.items.map((x) => x.id));
    expect(after.items.map((x) => x.score)).toEqual(
      before.items.map((x) => x.score),
    );
  });

  it("P1-3: SQL meru_iso_ms and JS parseStrictSqlCompatibleIsoMs have 0/500+ disagreements including sub-ms rounding and year-9999 rollover", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p1-3-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P1-3-Iso",
      policy: "open",
    });

    // Exact reported repro: 2026-12-17T00:00:01.0004999999999999Z
    const trickyIso = "2026-12-17T00:00:01.0004999999999999Z";
    const expectedMs = Date.UTC(2026, 11, 17, 0, 0, 1, 0);
    expect(parseStrictSqlCompatibleIsoMs(trickyIso)).toBe(expectedMs);

    const rec = await addRecord(engine, {
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Sub-ms iso precision probe",
      body: "submsprobe exact boundary hit",
      occurredAt: trickyIso,
    });
    expect(rec.occurredAt).toBe(trickyIso);

    const boundIso = "2026-12-17T00:00:01.000Z";
    const lsOut = await engine.sea.ls({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      only: "entries",
      since: boundIso,
      until: boundIso,
    });
    expect(lsOut.items.map((e) => e.id)).toContain(rec.id);

    const relOut = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "submsprobe",
      sort: "relevance",
      since: boundIso,
      until: boundIso,
    });
    expect(relOut.items.map((i) => i.id)).toContain(rec.id);

    const recentOut = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "submsprobe",
      sort: "recent",
      since: boundIso,
      until: boundIso,
    });
    expect(recentOut.items.map((i) => i.id)).toContain(rec.id);

    // Year-9999 UTC rollover & year-0000 UTC underflow must both be rejected (null)
    expect(parseStrictSqlCompatibleIsoMs("9999-12-31T23:59:59-01:00")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("0000-01-01T00:00:00+01:00")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("9999-12-31T23:59:59.999Z")).toBe(
      Date.UTC(9999, 11, 31, 23, 59, 59, 999),
    );
    await expect(
      addRecord(engine, {
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Rollover reject",
        body: "Should fail validation",
        occurredAt: "9999-12-31T23:59:59-01:00",
      }),
    ).rejects.toThrow(MindError);

    // 500+ tricky ISO differential test: SQL meru_iso_ms vs JS parseStrictSqlCompatibleIsoMs
    const memDb = new DatabaseSync(":memory:");
    try {
      registerMeruIsoMsFunction(memDb);
      const stmt = memDb.prepare("SELECT meru_iso_ms(?) AS ms");
      const dates = [
        "0000-01-01",
        "0001-01-01",
        "1970-01-01",
        "2024-02-29",
        "2026-02-29",
        "2026-02-31",
        "2026-12-17",
        "9999-12-31",
        "2026/12/17",
        "not-a-date",
      ];
      const times = [
        "",
        "T00:00:00",
        " 12:34:56",
        "T23:59:59",
        "T00:00:01.0004999999999999",
        "T00:00:01.0005000000000000",
        "T20:02:02.0035",
        "T20:02:02.99999999999999999999",
        "T24:00:00",
      ];
      const tzs = ["", "Z", "z", "+00:00", "+08:00", "-01:00", "+14:00", "-14:00", "+15:00", "+0800"];

      let count = 0;
      const disagreements: Array<{ input: string; sql: unknown; js: number | null }> = [];
      for (const d of dates) {
        for (const t of times) {
          for (const tz of tzs) {
            if (t === "" && tz !== "" && tz !== "Z") continue;
            const input = `${d}${t}${tz}`;
            count += 1;
            const row = stmt.get(input) as { ms: number | null };
            const sqlVal = row.ms === null ? null : Number(row.ms);
            const jsVal = parseStrictSqlCompatibleIsoMs(input);
            if (sqlVal !== jsVal) {
              disagreements.push({ input, sql: sqlVal, js: jsVal });
            }
          }
        }
      }
      expect(count).toBeGreaterThanOrEqual(500);
      expect(disagreements).toEqual([]);
    } finally {
      memDb.close();
    }
  });

  it("P2-1: rejects untrimmed HTTP ?since=+1, invalid WS hello sequences before welcome, and malformed X-Meru-Latest-Seq headers", async () => {
    // 1. HTTP ?since=+1 / %201 / 1%20 / generation=+1 / limit=+1 / wait=+0 -> 400 invalid_input
    const homeDir = makeTempDir("meru-v0910-r1-p2-1-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const tok = srv.createToken({ actorId: "alice", actorKind: "human" });

    for (const qs of [
      "since=+1",
      "since=%201",
      "since=1%20",
      "generation=+1",
      "limit=+1",
      "wait=+0",
    ]) {
      const resp = await fetch(`${srv.url}/v1/changes?${qs}`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(resp.status, `/v1/changes?${qs}`).toBe(400);
      const body = (await resp.json()) as { error?: string };
      expect(body.error, `/v1/changes?${qs}`).toBe("invalid_input");
    }

    // 2. WebSocket hello rejects non-integer (1.5), negative (-1), and string sequences BEFORE welcome
    const encodeMaskedClientText = (obj: unknown): Buffer => {
      const payload = Buffer.from(JSON.stringify(obj), "utf8");
      const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) {
        masked[i] = payload[i]! ^ mask[i % 4]!;
      }
      if (payload.length < 126) {
        return Buffer.concat([
          Buffer.from([0x81, 0x80 | payload.length]),
          mask,
          masked,
        ]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 0x80 | 126;
      hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, mask, masked]);
    };

    const parseServerFrames = (chunks: Buffer[]) => {
      const all = Buffer.concat(chunks);
      const sep = all.indexOf("\r\n\r\n");
      if (sep < 0) return { texts: [] as Array<Record<string, unknown>>, closeCodes: [] as number[] };
      let off = sep + 4;
      const texts: Array<Record<string, unknown>> = [];
      const closeCodes: number[] = [];
      while (off + 2 <= all.length) {
        const opcode = all[off]! & 0x0f;
        let len = all[off + 1]! & 0x7f;
        off += 2;
        if (len === 126) {
          if (off + 2 > all.length) break;
          len = all.readUInt16BE(off);
          off += 2;
        }
        if (off + len > all.length) break;
        const payload = all.subarray(off, off + len);
        if (opcode === 0x1) {
          texts.push(JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
        } else if (opcode === 0x8 && payload.length >= 2) {
          closeCodes.push(payload.readUInt16BE(0));
        }
        off += len;
      }
      return { texts, closeCodes };
    };

    const wsHome = makeTempDir("meru-v0910-r1-p2-1-ws-");
    const wsEng = await createMindEngine({ homeDir: wsHome, enableVector: false });
    openEngines.push(wsEng);
    const { org: wsOrg, rootRealm: wsRoot } = wsEng.ledger.createOrg({
      name: "WsSeqOrg",
      policy: "tree",
    });
    const wakeBus = new ChangeWakeBus();
    const fakeHttpServer = new EventEmitter();
    const detachWs = attachPumpWebSocketServer({
      httpServer: fakeHttpServer as unknown as http.Server,
      db: wsEng.db,
      wakeBus,
      orgId: wsOrg.id,
      authenticateCookie: () => ({
        orgId: wsOrg.id,
        actor: HUMAN_ACTOR,
        boundRealmId: wsRoot.id,
        boundSource: "token",
        authKind: "cookie",
      }),
    });

    try {
      for (const badHello of [
        { type: "hello", sinceSeq: 1.5 },
        { type: "hello", sinceSeq: -1 },
        { type: "hello", sinceSeq: "1" },
        { type: "hello", sinceSeq: 0, generation: 1.5 },
        { type: "hello", sinceSeq: 0, generation: -1 },
      ]) {
        const receivedChunks: Buffer[] = [];
        class FakeWsSocket extends EventEmitter {
          destroyed = false;
          writable = true;
          writableLength = 0;
          write(chunk: string | Buffer, cb?: () => void) {
            receivedChunks.push(
              typeof chunk === "string"
                ? Buffer.from(chunk, "utf8")
                : Buffer.from(chunk),
            );
            if (cb) cb();
            return true;
          }
          end(chunk?: string | Buffer) {
            if (chunk) this.write(chunk);
            this.writable = false;
            return this;
          }
          destroy() {
            this.destroyed = true;
            this.writable = false;
            this.emit("close");
            return this;
          }
        }
        const sock = new FakeWsSocket();
        fakeHttpServer.emit(
          "upgrade",
          {
            url: "/v1/ws",
            headers: {
              host: "127.0.0.1:3800",
              origin: "http://127.0.0.1:3800",
              "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
            },
          },
          sock,
          Buffer.alloc(0),
        );
        sock.emit("data", encodeMaskedClientText(badHello));
        await new Promise((r) => setTimeout(r, 20));
        const { texts, closeCodes } = parseServerFrames(receivedChunks);
        expect(
          texts.some((m) => m.type === "welcome"),
          `WS hello ${JSON.stringify(badHello)} must NOT emit welcome`,
        ).toBe(false);
        expect(
          texts.some((m) => m.type === "error" && m.error === "invalid_input"),
          `WS hello ${JSON.stringify(badHello)} must emit invalid_input error frame`,
        ).toBe(true);
        expect(
          closeCodes,
          `WS hello ${JSON.stringify(badHello)} must close with 1008`,
        ).toContain(1008);
        sock.destroy();
      }
    } finally {
      detachWs();
    }

    // 3. RemoteMindSurface ignores malformed X-Meru-Latest-Seq: 500junk instead of coercing to 500
    let seenWriteHeader: string | undefined;
    let seenWriteBodySeq: unknown;
    const mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/whoami") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-Meru-Latest-Seq": "500junk",
        });
        res.end(
          JSON.stringify({
            org: { id: "org_mock", name: "Mock", policy: "open" },
            actor: { id: "alice", kind: "human" },
            bound: {
              realmId: "realm_root",
              realmPath: "/",
              realmName: "Root",
              source: "token",
            },
            read: { policy: "open", ledgerRealms: 1, driveRealms: 1, seabedRealms: 1 },
            write: { scope: "self", allowed: "/", canWriteRules: true, canRedact: true },
            counts: { realms: 1, rules: 0, conclusions: 0, raw: 0, objects: 0, files: 0 },
            latestSeq: 0,
            schemaVersion: 18,
            engineVersion: "0.9.10",
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/write") {
        seenWriteHeader = req.headers["x-meru-last-read-seq"] as string | undefined;
        let bodyText = "";
        req.on("data", (chunk) => {
          bodyText += String(chunk);
        });
        req.on("end", () => {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          seenWriteBodySeq = parsed.lastReadSeq;
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-Meru-Latest-Seq": "42",
          });
          res.end(
            JSON.stringify({
              record: {
                id: "rec_0000000000000001",
                orgId: "org_mock",
                realmId: "realm_root",
                kind: "finding",
                title: "ok",
                payload: { body: "ok" },
                status: "active",
                sensitivity: "internal",
                authorId: "alice",
                authorKind: "human",
                createdAt: "2026-12-17T00:00:00Z",
                occurredAt: "2026-12-17T00:00:00Z",
                redactedAt: null,
              },
              realmPath: "/",
              routedBy: "explicit_in",
              aboutSource: "none",
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    openRawServers.push(mockServer);
    await new Promise<void>((resolve) =>
      mockServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const mockPort = (mockServer.address() as { port: number }).port;
    const remote = await RemoteMindSurface.connect({
      baseUrl: `http://127.0.0.1:${mockPort}`,
      token: "mock-token",
    });
    await remote.write({ in: "/", title: "Test", body: "Check seq" });
    expect(seenWriteHeader).toBeUndefined();
    expect(seenWriteBodySeq).toBeUndefined();

    // Valid numeric header "42" returned from write #1 DOES update lastReadSeq for write #2
    await remote.write({ in: "/", title: "Test 2", body: "Check seq 2" });
    expect(seenWriteHeader).toBe("42");
    expect(seenWriteBodySeq).toBe(42);
  });

  it("P2-2: r1 recent cursor is bound to effective candidate scope and rejects narrowed scopeCeiling", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p2-2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2-2-ScopeCursor",
      policy: "tree",
    });
    const team = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
      actor: HUMAN_ACTOR,
    });
    const subA = engine.ledger.createRealm({
      orgId: org.id,
      parentId: team.id,
      slug: "sub-a",
      name: "Sub A",
      actor: HUMAN_ACTOR,
    });
    const subB = engine.ledger.createRealm({
      orgId: org.id,
      parentId: team.id,
      slug: "sub-b",
      name: "Sub B",
      actor: HUMAN_ACTOR,
    });

    await addRecord(engine, {
      viewerRealmId: subA.id,
      targetRealmId: subA.id,
      kind: "finding",
      title: "Scope cursor hit A",
      body: "scopecursorprobe newer hit in sub-a",
      occurredAt: "2026-12-17T05:00:00Z",
    });
    const recB = await addRecord(engine, {
      viewerRealmId: subB.id,
      targetRealmId: subB.id,
      kind: "finding",
      title: "Scope cursor hit B",
      body: "scopecursorprobe older hit in sub-b",
      occurredAt: "2026-12-17T04:00:00Z",
    });

    const page1 = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: team.id,
      query: "scopecursorprobe",
      sort: "recent",
      limit: 1,
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toMatch(/^r1:1:[0-9a-f]{16}$/);

    // Narrow scopeCeiling to exclude subA while keeping viewerRealmId=team.id and query identical
    const baseScope = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: team.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const narrowedCeiling = {
      ...baseScope,
      readableLedgerIds: baseScope.readableLedgerIds.filter((id) => id !== subA.id),
      readableSeabedIds: baseScope.readableSeabedIds.filter((id) => id !== subA.id),
      readableDriveIds: baseScope.readableDriveIds.filter((id) => id !== subA.id),
    };

    await expect(
      engine.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: team.id,
        scopeCeiling: narrowedCeiling,
        query: "scopecursorprobe",
        sort: "recent",
        limit: 1,
        cursor: page1.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Without cursor under narrowedCeiling, the match in subB is returned cleanly
    const freshNarrow = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: team.id,
      scopeCeiling: narrowedCeiling,
      query: "scopecursorprobe",
      sort: "recent",
      limit: 1,
    });
    expect(freshNarrow.items.map((i) => i.id)).toEqual([recB.id]);
  });

  it("P2-3: deleting the last binding rule with a remaining methodology emits (changed) and (unchanged) while preserving methodology verbatim", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p2-3-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2-3-Guidance",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: HUMAN_ACTOR,
    });

    const bindingRule = await addRecord(engine, {
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "rule",
      title: "Temporary binding rule",
      body: "Always verify checksum before deploy.",
      actor: HUMAN_ACTOR,
    });
    const methRule = await addRecord(engine, {
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: "Release playbook",
      body: VALID_METHODOLOGY_BODY,
      actor: HUMAN_ACTOR,
    });

    // Capture non-empty digest before deleting the last binding rule
    const beforeShow = await engine.sea.show({
      actor: AGENT_ACTOR,
      viewerRealmId: ops.id,
      ref: "/ops",
    });
    expect(beforeShow.refType).toBe("realm");
    if (beforeShow.refType !== "realm") throw new Error("unreachable");
    const oldDigest = beforeShow.brief.applicableGuidance!.digest!;
    expect(beforeShow.brief.applicableGuidance!.bindingCount).toBe(1);
    expect(beforeShow.brief.applicableGuidance!.methodologyCount).toBe(1);

    // Retract the last binding rule while the methodology remains active
    engine.ledger.redact({
      actor: HUMAN_ACTOR,
      entryId: bindingRule.id,
      reason: "Retire last binding rule",
    });

    const afterShow = await engine.sea.show({
      actor: AGENT_ACTOR,
      viewerRealmId: ops.id,
      ref: "/ops",
    });
    expect(afterShow.refType).toBe("realm");
    if (afterShow.refType !== "realm") throw new Error("unreachable");
    const emptyDigest = afterShow.brief.applicableGuidance!.digest!;
    expect(emptyDigest).not.toBe(oldDigest);
    expect(afterShow.brief.applicableGuidance!.bindingCount).toBe(0);
    expect(afterShow.brief.applicableGuidance!.methodologyCount).toBe(1);

    // Formatter unit assertions
    const changedFooter = formatApplicableGuidanceFooter(
      afterShow.brief.applicableGuidance,
      { ifRulesChangedDigests: [oldDigest] },
    )!;
    expect(changedFooter).toContain("硬规矩 0");
    expect(changedFooter).toContain("(changed)");
    expect(changedFooter).toContain(`\`${methRule.id}\` Release playbook`);

    const unchangedFooter = formatApplicableGuidanceFooter(
      afterShow.brief.applicableGuidance,
      { ifRulesChangedDigests: [emptyDigest] },
    )!;
    expect(unchangedFooter).toContain("硬规矩 0");
    expect(unchangedFooter).toContain("(unchanged)");
    expect(unchangedFooter).not.toContain("已折叠");
    expect(unchangedFooter).toContain(`\`${methRule.id}\` Release playbook`);

    // Close engine before running local CLI and starting server on the same DB
    await engine.close();
    const idx = openEngines.indexOf(engine);
    if (idx !== -1) openEngines.splice(idx, 1);

    // Local CLI verification (`ls` emits the `> 规矩` guidance footer)
    const localChanged = await runCli(
      ["ls", "/ops", "--if-rules-changed", oldDigest],
      { homeDir },
    );
    expect(localChanged.status, localChanged.stderr).toBe(0);
    expect(localChanged.stdout).toContain("硬规矩 0");
    expect(localChanged.stdout).toContain("(changed)");
    expect(localChanged.stdout).toContain(`\`${methRule.id}\` Release playbook`);

    const localUnchanged = await runCli(
      ["ls", "/ops", "--if-rules-changed", emptyDigest],
      { homeDir },
    );
    expect(localUnchanged.status, localUnchanged.stderr).toBe(0);
    expect(localUnchanged.stdout).toContain("硬规矩 0");
    expect(localUnchanged.stdout).toContain("(unchanged)");
    expect(localUnchanged.stdout).not.toContain("已折叠");
    expect(localUnchanged.stdout).toContain(`\`${methRule.id}\` Release playbook`);

    // Remote CLI verification
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const tok = srv.createToken({ actorId: "agent-qa", actorKind: "agent" });

    const remoteChanged = await runCli(
      [
        "ls",
        "/ops",
        "--if-rules-changed",
        oldDigest,
        "--url",
        srv.url,
        "--token",
        tok.token,
      ],
      { homeDir: makeTempDir("meru-v0910-r1-p2-3-empty-") },
    );
    expect(remoteChanged.status, remoteChanged.stderr).toBe(0);
    expect(remoteChanged.stdout).toContain("硬规矩 0");
    expect(remoteChanged.stdout).toContain("(changed)");
    expect(remoteChanged.stdout).toContain(`\`${methRule.id}\` Release playbook`);

    const remoteUnchanged = await runCli(
      [
        "ls",
        "/ops",
        "--if-rules-changed",
        emptyDigest,
        "--url",
        srv.url,
        "--token",
        tok.token,
      ],
      { homeDir: makeTempDir("meru-v0910-r1-p2-3-empty2-") },
    );
    expect(remoteUnchanged.status, remoteUnchanged.stderr).toBe(0);
    expect(remoteUnchanged.stdout).toContain("硬规矩 0");
    expect(remoteUnchanged.stdout).toContain("(unchanged)");
    expect(remoteUnchanged.stdout).not.toContain("已折叠");
    expect(remoteUnchanged.stdout).toContain(`\`${methRule.id}\` Release playbook`);
  });

  it("P2-4: non-string REST occurredAt (e.g. 123) returns HTTP 400 invalid_input with zero writes", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p2-4-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const tok = srv.createToken({ actorId: "alice", actorKind: "human" });
    const countBefore = srv.engine.db.listAllRecords().length;

    const writeResp = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Non-string occurredAt",
        body: "Must return 400 not 500",
        occurredAt: 123,
      }),
    });
    expect(writeResp.status).toBe(400);
    const writeErr = (await writeResp.json()) as { error?: string; message?: string };
    expect(writeErr.error).toBe("invalid_input");
    expect(writeErr.message).not.toContain("trim is not a function");
    expect(srv.engine.db.listAllRecords().length).toBe(countBefore);

    const rawResp = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        text: "Raw non-string occurredAt",
        occurredAt: 123,
      }),
    });
    expect(rawResp.status).toBe(400);
    const rawErr = (await rawResp.json()) as { error?: string };
    expect(rawErr.error).toBe("invalid_input");
  });

  it("P2-5: prototype-named CLI flags (--__proto__=qa, --constructor=1, --toString=1) fail cleanly with structured UNKNOWN_FLAG and zero network calls", async () => {
    const homeDir = makeTempDir("meru-v0910-r1-p2-5-");
    let requestCount = 0;
    const counterServer = http.createServer((_req, res) => {
      requestCount += 1;
      res.writeHead(500);
      res.end("should not be reached");
    });
    openRawServers.push(counterServer);
    await new Promise<void>((resolve) =>
      counterServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (counterServer.address() as { port: number }).port;

    for (const badFlag of ["--__proto__=qa", "--constructor=1", "--toString=1"]) {
      // Local CLI (JSON + text)
      const localJson = await runCli(["whoami", badFlag, "--json"], { homeDir });
      expect(localJson.status).toBe(1);
      const localPayload = JSON.parse(localJson.stderr) as { error?: string; message?: string };
      expect(localPayload.error).toBe("unknown_flag");
      expect(localJson.stderr).not.toContain("arr.push");

      const localText = await runCli(["whoami", badFlag], { homeDir });
      expect(localText.status).toBe(1);
      expect(localText.stderr).toContain("unknown_flag");
      expect(localText.stderr).not.toContain("arr.push");

      // Remote CLI (zero network calls!)
      const remoteJson = await runCli(
        [
          "whoami",
          badFlag,
          "--json",
          "--url",
          `http://127.0.0.1:${port}`,
          "--token",
          "fake-token",
        ],
        { homeDir },
      );
      expect(remoteJson.status).toBe(1);
      const remotePayload = JSON.parse(remoteJson.stderr) as { error?: string };
      expect(remotePayload.error).toBe("unknown_flag");
      expect(remoteJson.stderr).not.toContain("arr.push");
    }

    expect(requestCount).toBe(0);
  });
});

// ============================================================================
// Group 7: R2 Blind-QA Regressions (P1, P2-1, P2-2)
// ============================================================================

describe("R2 Blind-QA Regressions (P1, P2-1, P2-2)", () => {
  it("R2 P1: seeded delimiter-bearing mount ID (Team.v2_1->Leaf.v2_1 -> Hidden.v2_1) stays invisible across scope update, delete/unmount, changes, MindPump, live WS, whoami, and topologyVersion", async () => {
    const homeDir = makeTempDir("meru-v0910-r2-p1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R2-P1-Org",
      policy: "tree",
    });
    const team = engine.ledger.createRealm({
      id: "Team.v2_1",
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
      actor: HUMAN_ACTOR,
    });
    const leaf = engine.ledger.createRealm({
      id: "Leaf.v2_1",
      orgId: org.id,
      parentId: team.id,
      slug: "leaf",
      name: "Leaf",
      actor: HUMAN_ACTOR,
    });
    const hidden = engine.ledger.createRealm({
      id: "Hidden.v2_1",
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden",
      name: "Hidden",
      actor: HUMAN_ACTOR,
    });

    const wakeBus = new ChangeWakeBus();
    const unsubCommit = engine.db.onChangeCommitted((events) => {
      wakeBus.notify(events);
    });

    const leafPrincipal: Principal = {
      orgId: org.id,
      actor: AGENT_ACTOR,
      boundRealmId: leaf.id,
      boundSource: "token",
    };
    const rootPrincipal: Principal = {
      orgId: org.id,
      actor: HUMAN_ACTOR,
      boundRealmId: rootRealm.id,
      boundSource: "token",
    };
    const leafPump = new MindPump(engine.db, wakeBus, leafPrincipal);
    const rootPump = new MindPump(engine.db, wakeBus, rootPrincipal);

    const leafBaselineChanges = engine.sea.changes({
      actor: AGENT_ACTOR,
      viewerRealmId: leaf.id,
      sinceSeq: 0,
    });
    const leafBaselineSeq = leafBaselineChanges.latestSeq;
    const leafBaselinePump = leafPump.readBatch({ sinceSeq: leafBaselineSeq });
    const leafBaselineTopo = leafBaselinePump.topologyVersion;
    const leafBaselineWhoami = engine.sea.whoami({
      actor: AGENT_ACTOR,
      viewerRealmId: leaf.id,
      boundSource: "token",
      storePath: homeDir,
    });
    expect(leafBaselinePump.frames).toEqual([]);
    expect(leafBaselineTopo).toBe(2_000_003);

    // Attach a live WebSocket client bound to Leaf.v2_1
    const encodeMaskedClientText = (obj: unknown): Buffer => {
      const payload = Buffer.from(JSON.stringify(obj), "utf8");
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) {
        masked[i] = payload[i]! ^ mask[i % 4]!;
      }
      if (payload.length < 126) {
        return Buffer.concat([
          Buffer.from([0x81, 0x80 | payload.length]),
          mask,
          masked,
        ]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 0x80 | 126;
      hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, mask, masked]);
    };
    const parseWsTexts = (chunks: Buffer[]): Array<Record<string, unknown>> => {
      const all = Buffer.concat(chunks);
      const sep = all.indexOf("\r\n\r\n");
      if (sep < 0) return [];
      let off = sep + 4;
      const texts: Array<Record<string, unknown>> = [];
      while (off + 2 <= all.length) {
        const opcode = all[off]! & 0x0f;
        let len = all[off + 1]! & 0x7f;
        off += 2;
        if (len === 126) {
          if (off + 2 > all.length) break;
          len = all.readUInt16BE(off);
          off += 2;
        }
        if (off + len > all.length) break;
        const payload = all.subarray(off, off + len);
        if (opcode === 0x1) {
          texts.push(JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
        }
        off += len;
      }
      return texts;
    };

    const wsChunks: Buffer[] = [];
    class FakeWsSocket extends EventEmitter {
      destroyed = false;
      writable = true;
      writableLength = 0;
      write(chunk: string | Buffer, cb?: () => void) {
        wsChunks.push(
          typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk),
        );
        if (cb) cb();
        return true;
      }
      end(chunk?: string | Buffer) {
        if (chunk) this.write(chunk);
        this.writable = false;
        return this;
      }
      destroy() {
        this.destroyed = true;
        this.writable = false;
        this.emit("close");
        return this;
      }
    }

    const fakeHttpServer = new EventEmitter();
    const detachWs = attachPumpWebSocketServer({
      httpServer: fakeHttpServer as unknown as http.Server,
      db: engine.db,
      wakeBus,
      orgId: org.id,
      authenticateCookie: () => leafPrincipal,
    });
    const wsSock = new FakeWsSocket();

    try {
      fakeHttpServer.emit(
        "upgrade",
        {
          url: "/v1/ws",
          headers: {
            host: "127.0.0.1:3800",
            origin: "http://127.0.0.1:3800",
            "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
          },
        },
        wsSock,
        Buffer.alloc(0),
      );
      wsSock.emit(
        "data",
        encodeMaskedClientText({ type: "hello", sinceSeq: leafBaselineSeq }),
      );
      await new Promise((r) => setTimeout(r, 25));
      const welcomeMsgs = parseWsTexts(wsChunks);
      expect(welcomeMsgs.some((m) => m.type === "welcome")).toBe(true);
      expect(
        welcomeMsgs.find((m) => m.type === "welcome")?.topologyVersion,
      ).toBe(leafBaselineTopo);

      // Seed legacy delimiter-bearing mount ID "Team.v2_1->Leaf.v2_1" targeting Hidden.v2_1
      const forgedMountId = `${team.id}->${leaf.id}`;
      engine.db.insertMount({
        id: forgedMountId,
        viewerRealmId: team.id,
        targetRealmId: hidden.id,
        scope: "ledger",
        mountedBy: HUMAN_ACTOR.id,
        createdAt: new Date().toISOString(),
      });

      // Normal scope update reuses the seeded delimiter-bearing mount ID and appends mount_realm
      const updatedMount = engine.ledger.mountRealm({
        actor: HUMAN_ACTOR,
        viewerRealmId: team.id,
        targetRealmId: hidden.id,
        scope: "all",
      });
      expect(updatedMount.id).toBe(forgedMountId);
      await new Promise((r) => setTimeout(r, 25));

      const assertLeafZeroLeak = (label: string) => {
        const ch = engine.sea.changes({
          actor: AGENT_ACTOR,
          viewerRealmId: leaf.id,
          sinceSeq: leafBaselineSeq,
        });
        expect(ch.entries, `${label}: changes entries`).toEqual([]);
        expect(ch.latestSeq, `${label}: changes latestSeq`).toBe(leafBaselineSeq);

        const fullHistory = engine.sea.changes({
          actor: AGENT_ACTOR,
          viewerRealmId: leaf.id,
          sinceSeq: 0,
        });
        expect(
          fullHistory.entries.filter((e) => e.entityType === "mount"),
          `${label}: full history mount entries`,
        ).toEqual([]);

        const pumpBatch = leafPump.readBatch({ sinceSeq: leafBaselineSeq });
        expect(pumpBatch.frames, `${label}: MindPump frames`).toEqual([]);
        expect(pumpBatch.topologyVersion, `${label}: MindPump topologyVersion`).toBe(
          leafBaselineTopo,
        );

        const whoami = engine.sea.whoami({
          actor: AGENT_ACTOR,
          viewerRealmId: leaf.id,
          boundSource: "token",
          storePath: homeDir,
        });
        expect(whoami.latestSeq, `${label}: whoami.latestSeq`).toBe(
          leafBaselineWhoami.latestSeq,
        );

        const wsFrames = parseWsTexts(wsChunks).filter((m) => m.type === "frames");
        expect(wsFrames, `${label}: live WS frames`).toEqual([]);
      };

      assertLeafZeroLeak("after scope update with forged mount ID");

      // Direct JS filterVisibleChangeFrames check on mount_realm + unknown op with forged -> ID
      const realms = engine.db.listRealms();
      const mounts = engine.db.listMounts();
      const leafScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: leaf.id,
        orgPolicy: "tree",
        includeDescendantSeabed: false,
      });
      const leafVis = createVisibilityHelpers({
        db: engine.db,
        realms,
        mounts,
        actor: AGENT_ACTOR,
        viewerRealmId: leaf.id,
        scope: leafScope,
        ledgerRealmIds: leafScope.readableLedgerIds,
        seabedRealmIds: leafScope.readableSeabedIds,
        includeDescendantSeabed: false,
      });
      const jsFilteredActive = filterVisibleChangeFrames({
        db: engine.db,
        frames: [
          {
            seq: 999,
            generation: 1,
            realmId: team.id,
            entityType: "mount",
            entityId: forgedMountId,
            op: "mount_realm",
            assetClass: "ledger",
            actorId: HUMAN_ACTOR.id,
            createdAt: new Date().toISOString(),
          },
          {
            seq: 1000,
            generation: 1,
            realmId: team.id,
            entityType: "mount",
            entityId: forgedMountId,
            op: "unexpected_mount_op",
            assetClass: "ledger",
            actorId: HUMAN_ACTOR.id,
            createdAt: new Date().toISOString(),
          },
        ],
        vis: leafVis,
        scope: leafScope,
        ledgerRealmIds: leafScope.readableLedgerIds,
        seabedRealmIds: leafScope.readableSeabedIds,
        driveRealmIds: leafScope.readableDriveIds,
      });
      expect(jsFilteredActive).toEqual([]);

      // Unmount (deletes mount row and appends unmount_realm) — historical mount_realm MUST remain hidden
      const rootBeforeUnmount = engine.sea.changes({
        actor: HUMAN_ACTOR,
        viewerRealmId: rootRealm.id,
        sinceSeq: 0,
      });
      const unmounted = engine.ledger.unmountRealm({
        actor: HUMAN_ACTOR,
        viewerRealmId: team.id,
        targetRealmId: hidden.id,
      });
      expect(unmounted).toBe(true);
      await new Promise((r) => setTimeout(r, 25));

      assertLeafZeroLeak("after unmount of forged mount ID");

      // Also verify JS filterVisibleChangeFrames STILL drops mount_realm after mount deletion
      const jsFilteredDeleted = filterVisibleChangeFrames({
        db: engine.db,
        frames: [
          {
            seq: 999,
            generation: 1,
            realmId: team.id,
            entityType: "mount",
            entityId: forgedMountId,
            op: "mount_realm",
            assetClass: "ledger",
            actorId: HUMAN_ACTOR.id,
            createdAt: new Date().toISOString(),
          },
        ],
        vis: leafVis,
        scope: leafScope,
        ledgerRealmIds: leafScope.readableLedgerIds,
        seabedRealmIds: leafScope.readableSeabedIds,
        driveRealmIds: leafScope.readableDriveIds,
      });
      expect(jsFilteredDeleted).toEqual([]);

      // Verify SQL fallback path (simulating missing meta index inside readTransaction) ALSO gives leafBaselineTopo
      const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
      try {
        rawDb.prepare(`DELETE FROM meta WHERE key = 'topo_idx_v1_gen'`).run();
      } finally {
        rawDb.close();
      }
      const fallbackTopo = engine.db.readTransaction(() =>
        engine.db.getVisibleTopologyVersion({
          orgId: org.id,
          ledgerRealmIds: leafScope.readableLedgerIds,
          seabedRealmIds: leafScope.readableSeabedIds,
          driveRealmIds: leafScope.readableDriveIds,
        }),
      );
      expect(fallbackTopo).toBe(leafBaselineTopo);

      // Independent viewer (Root) with access to both Team.v2_1 and Hidden.v2_1 DOES receive unmount_realm
      const rootAfterUnmount = engine.sea.changes({
        actor: HUMAN_ACTOR,
        viewerRealmId: rootRealm.id,
        sinceSeq: rootBeforeUnmount.latestSeq,
      });
      expect(
        rootAfterUnmount.entries.some(
          (e) =>
            e.entityType === "mount" &&
            e.op === "unmount_realm" &&
            e.entityId === `${team.id}->${hidden.id}`,
        ),
      ).toBe(true);
      const rootPumpAfter = rootPump.readBatch({
        sinceSeq: rootBeforeUnmount.latestSeq,
      });
      expect(
        rootPumpAfter.frames.some(
          (f) => f.entityType === "mount" && f.op === "unmount_realm",
        ),
      ).toBe(true);
    } finally {
      wsSock.destroy();
      detachWs();
      unsubCommit();
    }
  });

  it("R2 P2-1: RemoteMindSurface rejects padded/malformed x-meru-latest-seq headers and preserves peer collision hints", async () => {
    // 1. Mocked fetchImpl returning padded/malformed x-meru-latest-seq values must NOT advance lastReadSeq
    const badHeaders = [
      " 500",
      "500 ",
      " 500 ",
      "\t500",
      "+500",
      "500junk",
      "",
      "-1",
      "9007199254740992",
    ];
    for (const rawHeader of badHeaders) {
      let seenWriteHeader: string | undefined;
      let seenWriteBodySeq: unknown;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        if (url.pathname === "/v1/whoami") {
          return {
            ok: true,
            status: 200,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === "x-meru-latest-seq" ? rawHeader : null,
            },
            text: async () =>
              JSON.stringify({
                org: { id: "org_mock", name: "Mock", policy: "open" },
                actor: { id: "alice", kind: "human" },
                bound: {
                  realmId: "realm_root",
                  realmPath: "/",
                  realmName: "Root",
                  source: "token",
                },
                read: { policy: "open", ledgerRealms: 1, driveRealms: 1, seabedRealms: 1 },
                write: { scope: "self", allowed: "/", canWriteRules: true, canRedact: true },
                counts: { realms: 1, rules: 0, conclusions: 0, raw: 0, objects: 0, files: 0 },
                latestSeq: 0,
                schemaVersion: 18,
                engineVersion: "0.9.10",
              }),
          } as unknown as Response;
        }
        const headersObj = (init?.headers ?? {}) as Record<string, string>;
        seenWriteHeader = headersObj["X-Meru-Last-Read-Seq"];
        seenWriteBodySeq = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>).lastReadSeq
          : undefined;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              record: {
                id: "rec_0000000000000001",
                orgId: "org_mock",
                realmId: "realm_root",
                kind: "finding",
                title: "ok",
                payload: { body: "ok" },
                status: "active",
                sensitivity: "internal",
                authorId: "alice",
                authorKind: "human",
                createdAt: "2026-12-17T00:00:00Z",
                occurredAt: "2026-12-17T00:00:00Z",
                redactedAt: null,
              },
              realmPath: "/",
              routedBy: "explicit_in",
              aboutSource: "none",
            }),
        } as unknown as Response;
      };

      const remote = await RemoteMindSurface.connect({
        baseUrl: "http://127.0.0.1:19999",
        token: "mock-token",
        fetchImpl: mockFetch,
      });
      await remote.write({ in: "/", title: "Probe", body: "Check padded seq" });
      expect(
        seenWriteHeader,
        `X-Meru-Latest-Seq=${JSON.stringify(rawHeader)} must not set X-Meru-Last-Read-Seq`,
      ).toBeUndefined();
      expect(
        seenWriteBodySeq,
        `X-Meru-Latest-Seq=${JSON.stringify(rawHeader)} must not set body.lastReadSeq`,
      ).toBeUndefined();
    }

    // 2. Real server end-to-end collision lookback: padded " 500" must NOT hide older peer change
    const homeDir = makeTempDir("meru-v0910-r2-p2-1-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const tokA = srv.createToken({ actorId: "agent-a", actorKind: "agent" });
    const tokB = srv.createToken({ actorId: "agent-b", actorKind: "agent" });
    const orgs = srv.engine.db.listOrgs();
    const root = srv.engine.db.getRealmByPath(orgs[0]!.id, "/")!;

    // Seed initial write by agent-a, then peer write by agent-b aged > 10m ago so only seq-based lookback finds it
    await addRecord(srv.engine, {
      actor: { id: "agent-a", kind: "agent", family: "codex" },
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Agent A baseline",
      body: "Initial record by agent A",
    });
    const baselineSeq = srv.engine.db.getLatestChangeLogSeq(orgs[0]!.id);
    const peerRec = await addRecord(srv.engine, {
      actor: { id: "agent-b", kind: "agent", family: "codex" },
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Peer concurrent note",
      body: "Peer record that collision lookback must surface",
    });
    const oldIso = new Date(Date.now() - 30 * 60_000).toISOString();
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawDb
        .prepare(`UPDATE change_log SET created_at = ? WHERE entity_id = ?`)
        .run(oldIso, peerRec.id);
    } finally {
      rawDb.close();
    }

    // Wrap real fetch: on /v1/whoami return valid baselineSeq in JSON, then on /v1/tree inject padded " 500" header
    const paddedHeaderFetch: typeof fetch = async (input, init) => {
      const resp = await fetch(input, init);
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/v1/whoami") {
        const body = (await resp.json()) as Record<string, unknown>;
        body.latestSeq = baselineSeq;
        return {
          ok: resp.ok,
          status: resp.status,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === "x-meru-latest-seq"
                ? String(baselineSeq)
                : resp.headers.get(name),
          },
          text: async () => JSON.stringify(body),
        } as unknown as Response;
      }
      if (url.pathname === "/v1/tree") {
        const text = await resp.text();
        return {
          ok: resp.ok,
          status: resp.status,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === "x-meru-latest-seq"
                ? " 500"
                : resp.headers.get(name),
          },
          text: async () => text,
        } as unknown as Response;
      }
      return resp;
    };

    const remoteA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokA.token,
      fetchImpl: paddedHeaderFetch,
    });
    // Trigger mocked padded header " 500"
    await remoteA.tree();
    // Write must STILL use baselineSeq and surface agent-b's aged peer change!
    const writeRes = await remoteA.write({
      in: "/",
      title: "Agent A follow-up",
      body: "Collision hint for peerRec must still be present",
    });
    expect(
      (writeRes.collisionHints ?? []).some((h) => h.entityId === peerRec.id),
      "padded x-meru-latest-seq must not advance cursor or hide peer collision hint",
    ).toBe(true);
    void tokB;
  });

  it("R2 P2-2: cold getVisibleTopologyVersion uses meta PK index (0 change_log scan), stays O(1) at 20k records, and computes once per MindPump.readBatch & SeaEngine.changes", async () => {
    const homeDir = makeTempDir("meru-v0910-r2-p2-2-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "R2-P2-2-TopoPerf",
      policy: "tree",
    });
    const team = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
      actor: HUMAN_ACTOR,
    });
    const hidden = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden",
      name: "Hidden",
      actor: HUMAN_ACTOR,
    });

    const teamScope = resolveAccessScope({
      realms: seed.db.listRealms(),
      mounts: seed.db.listMounts(),
      viewerRealmId: team.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const baselineTopo = seed.db.getVisibleTopologyVersion({
      orgId: org.id,
      ledgerRealmIds: teamScope.readableLedgerIds,
      seabedRealmIds: teamScope.readableSeabedIds,
      driveRealmIds: teamScope.readableDriveIds,
    });
    await seed.close();

    // Bulk-insert 20,000 ordinary hidden record frames into change_log (zero sqlite_stat%!)
    const dbFile = path.join(homeDir, "mind.sqlite");
    const rawDb = new DatabaseSync(dbFile);
    try {
      rawDb.exec("BEGIN IMMEDIATE;");
      const ins = rawDb.prepare(
        `INSERT INTO change_log (generation, org_id, realm_id, entity_type, entity_id, op, asset_class, actor_id, created_at)
         VALUES (1, ?, ?, 'record', ?, 'create', 'ledger', 'agent-bulk', '2026-12-17T00:00:00.000Z')`,
      );
      for (let i = 0; i < 20_000; i += 1) {
        ins.run(org.id, hidden.id, `rec_bulk_${i}`);
      }
      rawDb.exec("COMMIT;");
      const stats = rawDb
        .prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`)
        .all();
      expect(stats).toEqual([]);
    } finally {
      rawDb.close();
    }

    // Reopen cold and inspect EXPLAIN QUERY PLAN for getVisibleTopologyVersion
    const cold = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(cold);

    const capturedPlans: Array<{ sql: string; plan: string[] }> = [];
    const probeRawDb = new DatabaseSync(dbFile);
    const origPrepare = DatabaseSync.prototype.prepare;
    let inHook = false;
    DatabaseSync.prototype.prepare = function patchedPrepare(
      this: DatabaseSync,
      sql: string,
    ) {
      const stmt = origPrepare.call(this, sql);
      if (this === probeRawDb || inHook) return stmt;
      const trimmed = sql.trimStart();
      if (!/^SELECT\b/i.test(trimmed)) return stmt;
      const origAll = stmt.all.bind(stmt);
      const origGet = stmt.get.bind(stmt);
      const recordPlan = (args: SQLInputValue[]) => {
        inHook = true;
        try {
          const rows = origPrepare
            .call(probeRawDb, `EXPLAIN QUERY PLAN ${sql}`)
            .all(...args) as Array<{ detail: string }>;
          capturedPlans.push({
            sql: trimmed.replace(/\s+/g, " "),
            plan: rows.map((r) => String(r.detail)),
          });
        } finally {
          inHook = false;
        }
      };
      stmt.all = ((...args: SQLInputValue[]) => {
        recordPlan(args);
        return origAll(...args);
      }) as typeof stmt.all;
      stmt.get = ((...args: SQLInputValue[]) => {
        recordPlan(args);
        return origGet(...args);
      }) as typeof stmt.get;
      return stmt;
    };

    let coldTopo = -1;
    try {
      coldTopo = cold.db.getVisibleTopologyVersion({
        orgId: org.id,
        ledgerRealmIds: teamScope.readableLedgerIds,
        seabedRealmIds: teamScope.readableSeabedIds,
        driveRealmIds: teamScope.readableDriveIds,
      });
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
      probeRawDb.close();
    }

    expect(coldTopo).toBe(baselineTopo);
    const changeLogQueries = capturedPlans.filter((q) =>
      q.sql.includes("FROM change_log"),
    );
    expect(
      changeLogQueries.every(
        (q) =>
          q.sql.includes("MAX(seq)") &&
          q.plan.length === 1 &&
          q.plan[0] === "SEARCH change_log",
      ),
      `getVisibleTopologyVersion may only run the O(1) MAX(seq) head check on change_log (never a scan/walk), saw: ${JSON.stringify(capturedPlans)}`,
    ).toBe(true);
    const metaRangePlan = capturedPlans.find((q) =>
      q.sql.includes("FROM meta WHERE key >= ? AND key < ?"),
    );
    expect(metaRangePlan).toBeDefined();
    expect(
      metaRangePlan!.plan.some((d) =>
        /SEARCH meta USING INDEX sqlite_autoindex_meta_1 \(key>\? AND key<\?\)/.test(
          d,
        ),
      ),
      `Expected meta PK index range scan, got: ${JSON.stringify(metaRangePlan!.plan)}`,
    ).toBe(true);

    // O(1) latency check over 100 calls against 20k-record change_log
    const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      expect(
        cold.db.getVisibleTopologyVersion({
          orgId: org.id,
          ledgerRealmIds: teamScope.readableLedgerIds,
          seabedRealmIds: teamScope.readableSeabedIds,
          driveRealmIds: teamScope.readableDriveIds,
        }),
      ).toBe(baselineTopo);
    }
    const avgMs = (performance.now() - t0) / 100;
    expect(avgMs).toBeLessThan(2);

    // Single topologyVersion compute per MindPump.readBatch() & SeaEngine.changes()
    let topoCalls = 0;
    const origGetVisTopo = cold.db.getVisibleTopologyVersion.bind(cold.db);
    cold.db.getVisibleTopologyVersion = ((p) => {
      topoCalls += 1;
      return origGetVisTopo(p);
    }) as typeof cold.db.getVisibleTopologyVersion;

    try {
      const pump = new MindPump(cold.db, new ChangeWakeBus(), {
        orgId: org.id,
        actor: AGENT_ACTOR,
        boundRealmId: team.id,
        boundSource: "token",
      });
      topoCalls = 0;
      const batch = pump.readBatch({ sinceSeq: 0, limit: 10 });
      expect(batch.topologyVersion).toBe(baselineTopo);
      expect(topoCalls).toBe(1);

      topoCalls = 0;
      const changes = cold.sea.changes({
        actor: AGENT_ACTOR,
        viewerRealmId: team.id,
        sinceSeq: 0,
        limit: 10,
      });
      expect(changes.entries.length).toBeGreaterThan(0);
      expect(topoCalls).toBe(1);
    } finally {
      cold.db.getVisibleTopologyVersion = origGetVisTopo;
    }

    // Pre-v0.9.10 upgrade backfill: wipe topo_idx/topo_ev keys while closed, reopen cold -> auto-backfilled!
    await cold.close();
    const idx = openEngines.indexOf(cold);
    if (idx !== -1) openEngines.splice(idx, 1);

    const preUpgradeRaw = new DatabaseSync(dbFile);
    try {
      preUpgradeRaw
        .prepare(`DELETE FROM meta WHERE key = 'topo_idx_v1_gen' OR (key >= 'topo_ev:' AND key < 'topo_ev;')`)
        .run();
    } finally {
      preUpgradeRaw.close();
    }

    const upgraded = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(upgraded);
    expect(upgraded.db.getMeta("topo_idx_v1_gen")).toBe("1");
    expect(
      upgraded.db.getVisibleTopologyVersion({
        orgId: org.id,
        ledgerRealmIds: teamScope.readableLedgerIds,
        seabedRealmIds: teamScope.readableSeabedIds,
        driveRealmIds: teamScope.readableDriveIds,
      }),
    ).toBe(baselineTopo);

    // resetChangeLog clears stale topo_ev rows and resets topologyVersion cleanly
    const resetRes = upgraded.db.resetChangeLog();
    expect(resetRes.generation).toBe(2);
    expect(upgraded.db.getMeta("topo_idx_v1_gen")).toBe("2");
    expect(upgraded.db.getMeta("topo_idx_v1_covered_seq")).toBe("0");
    const afterResetTopo = upgraded.db.getVisibleTopologyVersion({
      orgId: org.id,
      ledgerRealmIds: teamScope.readableLedgerIds,
      seabedRealmIds: teamScope.readableSeabedIds,
      driveRealmIds: teamScope.readableDriveIds,
    });
    expect(afterResetTopo).toBe(teamScope.readableLedgerIds.length);
  });

  it("R3 P2: same-schema rollback to v0.9.9 writing topology events catches up on re-upgrade and inside query_only / readTransaction", async () => {
    const homeDir = makeTempDir("meru-v0910-r3-p2-");
    const engine1 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine1);
    const { org, rootRealm } = engine1.ledger.createOrg({
      name: "R3RollbackOrg",
      policy: "tree",
    });
    const team = engine1.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      name: "Team",
      slug: "team",
    });
    const realms = engine1.db.listRealms();
    const mounts = engine1.db.listMounts();
    const teamScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: team.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const beforeTopo = engine1.db.getVisibleTopologyVersion({
      orgId: org.id,
      ledgerRealmIds: teamScope.readableLedgerIds,
      seabedRealmIds: teamScope.readableSeabedIds,
      driveRealmIds: teamScope.readableDriveIds,
    });
    const beforeHeadSeq = Number(engine1.db.getMeta("topo_idx_v1_covered_seq"));
    expect(beforeHeadSeq).toBeGreaterThan(0);
    expect(Math.floor(beforeTopo / 1_000_000)).toBe(beforeHeadSeq);

    await engine1.close();
    const idx1 = openEngines.indexOf(engine1);
    if (idx1 !== -1) openEngines.splice(idx1, 1);

    // Simulate a same-schema rollback to v0.9.9: the v0.9.9 binary writes an
    // org_policy_change frame into change_log (same generation=1) WITHOUT
    // touching v0.9.10's topo_ev:* or topo_idx_v1_covered_seq meta keys.
    const dbFile = path.join(homeDir, "mind.sqlite");
    const v099Sim = new DatabaseSync(dbFile);
    let rolledBackPolicySeq = 0;
    try {
      v099Sim
        .prepare(`UPDATE orgs SET policy = 'open' WHERE id = ?`)
        .run(org.id);
      const ins = v099Sim
        .prepare(
          `INSERT INTO change_log (generation, org_id, realm_id, asset_class, entity_type, entity_id, op, actor_id, created_at)
           VALUES (1, ?, '__org__', 'ledger', 'org', ?, 'org_policy_change', 'alice', ?)`,
        )
        .run(org.id, org.id, new Date().toISOString());
      rolledBackPolicySeq = Number(ins.lastInsertRowid);
      expect(rolledBackPolicySeq).toBeGreaterThan(beforeHeadSeq);
      // Confirm stale v0.9.10 markers remain intact exactly as after a v0.9.9 rollback
      const genRow = v099Sim
        .prepare(`SELECT value FROM meta WHERE key = 'topo_idx_v1_gen'`)
        .get() as { value: string };
      const covRow = v099Sim
        .prepare(`SELECT value FROM meta WHERE key = 'topo_idx_v1_covered_seq'`)
        .get() as { value: string };
      expect(genRow.value).toBe("1");
      expect(Number(covRow.value)).toBe(beforeHeadSeq);
    } finally {
      v099Sim.close();
    }

    // 1. Even inside a readTransaction on a DB with a stale covered_seq (no write allowed),
    //    getVisibleTopologyVersion merges the bounded tail delta without throwing!
    const reopened = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(reopened);

    // Startup initSchema MUST have caught up topo_idx_v1_covered_seq atomically
    expect(reopened.db.getMeta("topo_idx_v1_gen")).toBe("1");
    expect(Number(reopened.db.getMeta("topo_idx_v1_covered_seq"))).toBe(
      rolledBackPolicySeq,
    );

    const openScope = resolveAccessScope({
      realms: reopened.db.listRealms(),
      mounts: reopened.db.listMounts(),
      viewerRealmId: team.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const pump = new MindPump(reopened.db, new ChangeWakeBus(), {
      orgId: org.id,
      actor: AGENT_ACTOR,
      boundRealmId: team.id,
      boundSource: "token",
    });
    const batch = pump.readBatch({ sinceSeq: beforeHeadSeq, limit: 10 });
    expect(batch.frames.some((f) => f.op === "org_policy_change" && f.seq === rolledBackPolicySeq)).toBe(true);
    expect(Math.floor(batch.topologyVersion / 1_000_000)).toBe(
      rolledBackPolicySeq,
    );

    // 2. Also verify readTransaction / query_only tail-delta merge when covered_seq lags behind
    const rawCheck = new DatabaseSync(dbFile);
    let tailPolicySeq = 0;
    try {
      const ins2 = rawCheck
        .prepare(
          `INSERT INTO change_log (generation, org_id, realm_id, asset_class, entity_type, entity_id, op, actor_id, created_at)
           VALUES (1, ?, '__org__', 'ledger', 'org', ?, 'org_policy_change', 'alice', ?)`,
        )
        .run(org.id, org.id, new Date().toISOString());
      tailPolicySeq = Number(ins2.lastInsertRowid);
    } finally {
      rawCheck.close();
    }

    const readTxTopo = reopened.db.readTransaction(() =>
      reopened.db.getVisibleTopologyVersion({
        orgId: org.id,
        ledgerRealmIds: openScope.readableLedgerIds,
        seabedRealmIds: openScope.readableSeabedIds,
        driveRealmIds: openScope.readableDriveIds,
      }),
    );
    expect(Math.floor(readTxTopo / 1_000_000)).toBe(tailPolicySeq);
    // And covered_seq stayed untouched during readTransaction, then catches up on next normal call
    expect(Number(reopened.db.getMeta("topo_idx_v1_covered_seq"))).toBe(
      rolledBackPolicySeq,
    );
    const caughtUpTopo = reopened.db.getVisibleTopologyVersion({
      orgId: org.id,
      ledgerRealmIds: openScope.readableLedgerIds,
      seabedRealmIds: openScope.readableSeabedIds,
      driveRealmIds: openScope.readableDriveIds,
    });
    expect(Math.floor(caughtUpTopo / 1_000_000)).toBe(tailPolicySeq);
    expect(Number(reopened.db.getMeta("topo_idx_v1_covered_seq"))).toBe(
      tailPolicySeq,
    );
  });
});
