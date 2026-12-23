import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWriteRecordPayload,
  computeRecordContentSha256,
  createMindEngine,
  formatBriefMarkdown,
  formatDoctorMarkdown,
  formatShowMarkdown,
  LocalMindSurface,
  MindError,
  runRealmDoctor,
  startMindServer,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { formatWriteResultMarkdown } from "../src/format/markdown.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli.js");
const MCP_PATH = path.resolve("dist/mcp.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBob: Actor = { id: "agent-bob", kind: "agent", family: "gemini" };

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_HOME;
  env.MERU_MIND_ENABLE_VECTOR = "0";
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_PATH, ...args],
      { env },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

async function callHttpMcpTool(
  srvUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const initRes = await fetch(`${srvUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "v0100-wave4-http-mcp", version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id");
  const toolHeaders: Record<string, string> = { ...headers };
  if (sessionId) toolHeaders["mcp-session-id"] = sessionId;

  const callRes = await fetch(`${srvUrl}/mcp`, {
    method: "POST",
    headers: toolHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(callRes.status).toBe(200);
  const raw = await callRes.text();
  let jsonRpc: {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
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
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

class StubEmbedder implements EmbedderPort {
  readonly configured = true;
  readonly modelId = "stub-embed-v1";
  constructor(readonly dimensions = 4) {}
  async embed(_text: string): Promise<Float32Array | null> {
    return new Float32Array([0.5, 0.5, 0.5, 0.5]);
  }
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.0 Wave 4 — Engine Governance Gates, --retires, admin reclassify, Bidirectional Lineage & 5 Doctor Sensing Signals", () => {
  it("1. Decision --when / applies_when hard gate across CLI (local + remote + --from-now-on), HTTP POST /v1/write, stdio MCP & HTTP MCP + Brief/Show rendering", async () => {
    const homeDir = makeTempDir("meru-w4-when-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const ops = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Include: ops. Exclude: sales.",
    });
    const agentTok = srv.createToken({
      actorId: "w4-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
    });

    // 1a. Remote CLI: missing --when on kind=decision is rejected with two-path try:
    const missingCli = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "decision",
        "--title",
        "Use blue-green deploys",
        "--body",
        "Zero-downtime deploy choice.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(missingCli.exitCode).not.toBe(0);
    const missingCliErr = JSON.parse(missingCli.stderr || missingCli.stdout) as {
      error: string;
      try?: string;
      details?: Record<string, unknown>;
    };
    expect(missingCliErr.error).toBe("invalid_input");
    expect(missingCliErr.details?.reason).toBe("applies_when_required");
    expect(missingCliErr.try).toContain("--kind receipt --because");
    expect(missingCliErr.try).toContain("--kind decision --when");

    // 1b. HTTP POST /v1/write: missing appliesWhen, multiline, === title, >160 code points, non-decision appliesWhen
    const httpPost = async (body: Record<string, unknown>) => {
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        json: (await res.json()) as Record<string, unknown>,
      };
    };

    const httpMissing = await httpPost({
      in: "/ops",
      kind: "decision",
      title: "Use blue-green deploys",
      body: "Missing appliesWhen.",
    });
    expect(httpMissing.status).toBe(400);
    expect(httpMissing.json.error).toBe("invalid_input");
    expect(String(httpMissing.json.try)).toContain("--kind receipt --because");
    expect(String(httpMissing.json.try)).toContain("--kind decision --when");

    const httpMultiline = await httpPost({
      in: "/ops",
      kind: "decision",
      appliesWhen: "Line one\nLine two",
      title: "Use blue-green deploys",
      body: "Multiline appliesWhen must fail.",
    });
    expect(httpMultiline.status).toBe(400);
    expect(
      (httpMultiline.json.details as Record<string, unknown>)?.reason,
    ).toBe("invalid_applies_when");

    const httpSameAsTitle = await httpPost({
      in: "/ops",
      kind: "decision",
      appliesWhen: "  use   BLUE-GREEN   deploys ",
      title: "Use blue-green deploys",
      body: "Copying the title must fail.",
    });
    expect(httpSameAsTitle.status).toBe(400);
    expect(
      (httpSameAsTitle.json.details as Record<string, unknown>)?.reason,
    ).toBe("invalid_applies_when");

    // 161 Unicode code points (emoji astral code points count as 1 each) -> REJECTED; 160 -> ACCEPTED
    const cp161 = "🚀".repeat(161);
    const httpTooLong = await httpPost({
      in: "/ops",
      kind: "decision",
      appliesWhen: cp161,
      title: "Unicode length boundary test",
      body: "161 code points must fail.",
    });
    expect(httpTooLong.status).toBe(400);

    const cp160 = "🚀".repeat(160);
    const httpExact160 = await httpPost({
      in: "/ops",
      kind: "decision",
      appliesWhen: cp160,
      title: "Unicode 160 boundary decision",
      body: "160 code points must succeed.",
    });
    expect(httpExact160.status).toBe(200);

    // Non-decision with appliesWhen rejected
    const httpNonDec = await httpPost({
      in: "/ops",
      kind: "finding",
      appliesWhen: "Whenever inspecting latency",
      title: "Finding cannot take appliesWhen",
      body: "Must be rejected.",
    });
    expect(httpNonDec.status).toBe(400);
    expect(httpNonDec.json.error).toBe("invalid_input");

    // 1c. HTTP MCP mind_write: missing applies_when -> two-path MCP try; valid applies_when -> stored
    const mcpMissing = await callHttpMcpTool(
      srv.url,
      agentTok.token,
      "mind_write",
      {
        in: "/ops",
        kind: "decision",
        title: "MCP blue-green choice",
        body: "Missing applies_when over MCP.",
      },
    );
    expect(mcpMissing.isError).toBe(true);
    expect(mcpMissing.payload.error).toBe("invalid_input");
    expect(String(mcpMissing.payload.try)).toContain('kind: "receipt"');
    expect(String(mcpMissing.payload.try)).toContain(
      'kind: "decision", applies_when:',
    );

    const mcpOk = await callHttpMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      kind: "decision",
      applies_when: "When deploying production HTTP services",
      title: "MCP blue-green choice",
      body: "Use blue-green cutovers for zero downtime.",
    });
    expect(mcpOk.isError).toBe(false);
    const mcpDecId = String(mcpOk.payload.id);
    expect(srv.engine.db.getRecord(mcpDecId)?.appliesWhen).toBe(
      "When deploying production HTTP services",
    );

    // 1d. Remote CLI `--from-now-on` alias works, and passing BOTH `--when` & `--from-now-on` fails
    const aliasBothErr = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "decision",
        "--when",
        "Condition A",
        "--from-now-on",
        "Condition B",
        "--title",
        "Conflicting flags",
        "--body",
        "Cannot combine both.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(aliasBothErr.exitCode).not.toBe(0);

    const aliasOk = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "decision",
        "--from-now-on",
        "When rotating TLS certificates in /ops",
        "--title",
        "Automate ACME renewals",
        "--body",
        "All certs renew via ACME.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(aliasOk.exitCode).toBe(0);
    const aliasRecId = (JSON.parse(aliasOk.stdout) as { id: string }).id;
    expect(srv.engine.db.getRecord(aliasRecId)?.appliesWhen).toBe(
      "When rotating TLS certificates in /ops",
    );

    // 1e. Show & Brief render appliesWhen cleanly in both JSON and Markdown
    const showRes = await srv.engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: mcpDecId,
    });
    expect(showRes.refType).toBe("entry");
    if (showRes.refType === "entry" && showRes.entry.kind === "record") {
      expect(showRes.entry.record.appliesWhen).toBe(
        "When deploying production HTTP services",
      );
    }
    const showMd = formatShowMarkdown(showRes);
    expect(showMd).toContain(
      "- **Applies When**: When deploying production HTTP services",
    );

    const brief = srv.engine.sea.brief({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      target: "/ops",
    });
    const briefDec = brief.upperLedger.activeDecisions.items.find(
      (d) => d.id === mcpDecId,
    );
    expect(briefDec?.appliesWhen).toBe(
      "When deploying production HTTP services",
    );
    const briefMd = formatBriefMarkdown(brief);
    expect(briefMd).toContain(
      "[when: When deploying production HTTP services]",
    );

    // 1f. Local CLI + stdio MCP also enforce the exact same decision --when gate
    await srv.close();
    openServers.pop();

    const localMissing = await runCli([
      "write",
      "--home",
      homeDir,
      "--in",
      "/ops",
      "--kind",
      "decision",
      "--title",
      "Local missing when",
      "--body",
      "Must fail locally too.",
      "--json",
    ]);
    expect(localMissing.exitCode).not.toBe(0);
    expect(JSON.parse(localMissing.stderr || localMissing.stdout).error).toBe(
      "invalid_input",
    );

    const stdioClient = new Client({
      name: "w4-stdio-when-test",
      version: "1.0.0",
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--no-warnings", MCP_PATH],
      env: {
        ...process.env,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_ENABLE_VECTOR: "0",
      },
    });
    await stdioClient.connect(transport);
    try {
      const stdioReject = await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: "/ops",
          kind: "decision",
          title: "Stdio missing applies_when",
          body: "Must fail.",
        },
      });
      expect(stdioReject.isError).toBe(true);
      const rejectPayload = JSON.parse(
        (stdioReject.content as Array<{ text?: string }>)[0]?.text ?? "{}",
      ) as { error: string; try?: string };
      expect(rejectPayload.error).toBe("invalid_input");
      expect(rejectPayload.try).toContain('kind: "receipt"');
      expect(rejectPayload.try).toContain('applies_when:');

      const stdioOk = await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: "/ops",
          kind: "decision",
          applies_when: "When writing stdio MCP integration checks",
          title: "Stdio valid decision",
          body: "Accepted with applies_when.",
        },
      });
      expect(stdioOk.isError).toBeFalsy();
      const okPayload = JSON.parse(
        (stdioOk.content as Array<{ text?: string }>)[0]?.text ?? "{}",
      ) as { id: string };
      expect(okPayload.id).toMatch(/^rec_/);
    } finally {
      await stdioClient.close();
    }
  });

  it("2. Receipt anchor contract (--because or --about required, --about none rejected) + 100 receipts keep Brief activeDecisions/recentFindings/recentConclusions unchanged while updating 7d receipt summary", async () => {
    const homeDir = makeTempDir("meru-w4-receipts-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "Wave4ReceiptOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Include: ops. Exclude: none.",
    });
    const surf = new LocalMindSurface({
      engine: eng,
      principal: {
        orgId: rootRealm.orgId,
        actor: agentBob,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
    });
    await surf.createObject({
      in: "/ops",
      kind: "service",
      name: "release-runner",
    });

    const planDec = await surf.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When releasing weekly ops builds",
      title: "Weekly release train on Thursdays",
      body: "Ship weekly releases on Thursday morning.",
      about: ["service:release-runner"],
    });
    const baselineFinding = await surf.write({
      in: "/ops",
      kind: "finding",
      title: "Baseline p99 latency 42ms",
      body: "Measured under load test.",
      about: ["service:release-runner"],
    });

    // Unanchored receipt -> REJECTED (both omitted and explicit `--about none`!)
    await expect(
      surf.write({
        in: "/ops",
        kind: "receipt",
        title: "Unanchored receipt",
        body: "No because and no about.",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: expect.objectContaining({ reason: "receipt_anchor_required" }),
    });

    await expect(
      surf.write({
        in: "/ops",
        kind: "receipt",
        title: "About-none receipt",
        body: "Explicit --about none does not anchor a receipt.",
        about: ["none"],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: expect.objectContaining({ reason: "receipt_anchor_required" }),
    });

    // Capture Brief baseline BEFORE writing 100 receipts
    const briefBefore = eng.sea.brief({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      target: "/ops",
    });
    expect(briefBefore.upperLedger.recentReceiptsSummary).toEqual({
      count7d: 0,
      totalCount: 0,
    });
    expect(formatBriefMarkdown(briefBefore)).not.toContain(
      "Recent receipts (7d):",
    );

    const beforeDecisions = JSON.stringify(
      briefBefore.upperLedger.activeDecisions,
    );
    const beforeFindings = JSON.stringify(
      briefBefore.upperLedger.recentFindings,
    );
    const beforeConclusions = JSON.stringify(briefBefore.recentConclusions);

    // Write 100 anchored receipts: 90 within last 7 days (half via --because, half via --about) + 10 backdated > 7d
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 20 * 86_400_000).toISOString();
    const recentIso = new Date(nowMs - 2 * 3_600_000).toISOString();

    for (let i = 0; i < 100; i++) {
      const isOld = i < 10;
      const useBecause = i % 2 === 0;
      await surf.write({
        in: "/ops",
        kind: "receipt",
        title: `Deploy check #${i + 1}`,
        body: `Verified release step ${i + 1} completed cleanly.`,
        occurredAt: isOld ? oldIso : recentIso,
        ...(useBecause
          ? { because: [planDec.record.id], about: ["none"] }
          : { about: ["service:release-runner"] }),
      });
    }

    const briefAfter = eng.sea.brief({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      target: "/ops",
    });

    // 100 receipts MUST leave activeDecisions, recentFindings, and recentConclusions 100% unchanged!
    expect(JSON.stringify(briefAfter.upperLedger.activeDecisions)).toBe(
      beforeDecisions,
    );
    expect(JSON.stringify(briefAfter.upperLedger.recentFindings)).toBe(
      beforeFindings,
    );
    expect(JSON.stringify(briefAfter.recentConclusions)).toBe(
      beforeConclusions,
    );
    expect(briefAfter.upperLedger.recentFindings?.items[0]?.id).toBe(
      baselineFinding.record.id,
    );

    // 7d receipt summary counts ONLY the 90 recent receipts in count7d and all 100 in totalCount
    expect(briefAfter.upperLedger.recentReceiptsSummary).toEqual({
      count7d: 90,
      totalCount: 100,
    });
    const briefAfterMd = formatBriefMarkdown(briefAfter);
    expect(briefAfterMd).toContain(
      "Recent receipts (7d): 90 (total: 100) — `meru-mind ls /ops --kind receipt`",
    );
  });

  it("3. Human-authored decision protection: agent cannot --supersedes or --retires human decision (ACCESS_DENIED + proposal try), while agent can mutate agent decisions and human can mutate human decisions", async () => {
    const homeDir = makeTempDir("meru-w4-human-protect-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const ops = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Include: ops. Exclude: none.",
    });
    const humanTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: ops.id,
      writeScope: "subtree",
    });
    const agentTok = srv.createToken({
      actorId: "worker-bot",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
    });

    // Human creates two standing decisions
    const humanDec1Res = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "decision",
        appliesWhen: "When selecting primary relational database",
        title: "Standardize on SQLite WAL for local stores",
        body: "Keep local state single-file.",
      }),
    });
    expect(humanDec1Res.status).toBe(200);
    const humanDec1Json = (await humanDec1Res.json()) as {
      id?: string;
      record?: { id: string };
    };
    const humanDec1Id = humanDec1Json.id ?? humanDec1Json.record!.id;
    expect(srv.engine.db.getRecord(humanDec1Id)?.confirmedByHuman).toBe(true);

    const humanDec2Res = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "decision",
        appliesWhen: "When scheduling prod backups",
        title: "Run nightly bundle backups at 02:00 UTC",
        body: "Nightly backup schedule.",
      }),
    });
    expect(humanDec2Res.status).toBe(200);
    const humanDec2Json = (await humanDec2Res.json()) as {
      id?: string;
      record?: { id: string };
    };
    const humanDec2Id = humanDec2Json.id ?? humanDec2Json.record!.id;

    // Agent creates two agent-authored decisions
    const agentDec1Mcp = await callHttpMcpTool(
      srv.url,
      agentTok.token,
      "mind_write",
      {
        in: "/ops",
        kind: "decision",
        applies_when: "When tuning local retry backoff",
        title: "Start retry backoff at 250ms",
        body: "Initial agent tuning.",
      },
    );
    expect(agentDec1Mcp.isError).toBe(false);
    const agentDec1Id = String(agentDec1Mcp.payload.id);
    expect(srv.engine.db.getRecord(agentDec1Id)?.confirmedByHuman).toBe(false);

    const agentDec2Mcp = await callHttpMcpTool(
      srv.url,
      agentTok.token,
      "mind_write",
      {
        in: "/ops",
        kind: "decision",
        applies_when: "When running temporary migration scripts",
        title: "Keep temporary migration log in /tmp",
        body: "Temporary agent choice.",
      },
    );
    expect(agentDec2Mcp.isError).toBe(false);
    const agentDec2Id = String(agentDec2Mcp.payload.id);

    // 3a. Agent attempting `--supersedes` on human decision -> ACCESS_DENIED (`forbidden`) over CLI & MCP
    const agentSupHumanCli = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "decision",
        "--when",
        "When selecting primary database",
        "--supersedes",
        humanDec1Id,
        "--title",
        "Switch away from SQLite",
        "--body",
        "Agent attempt to overwrite human decision.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(agentSupHumanCli.exitCode).not.toBe(0);
    const supHumanErr = JSON.parse(
      agentSupHumanCli.stderr || agentSupHumanCli.stdout,
    ) as {
      error: string;
      try?: string;
      details?: Record<string, unknown>;
    };
    expect(supHumanErr.error).toBe("forbidden");
    expect(supHumanErr.details?.reason).toBe("human_decision_protected");
    expect(supHumanErr.details?.targetId).toBe(humanDec1Id);
    expect(supHumanErr.try).toContain(`--kind proposal --because ${humanDec1Id}`);
    expect(srv.engine.db.getRecord(humanDec1Id)?.status).toBe("active");

    // 3b. Agent attempting `--retires` on human decision -> ACCESS_DENIED (`forbidden`) over MCP
    const agentRetireHumanMcp = await callHttpMcpTool(
      srv.url,
      agentTok.token,
      "mind_write",
      {
        in: "/ops",
        kind: "finding",
        retires: [humanDec2Id],
        title: "Try retiring human backup decision",
        body: "Must be blocked.",
      },
    );
    expect(agentRetireHumanMcp.isError).toBe(true);
    expect(agentRetireHumanMcp.payload.error).toBe("forbidden");
    expect(
      (agentRetireHumanMcp.payload.details as Record<string, unknown>)?.reason,
    ).toBe("human_decision_protected");
    expect(String(agentRetireHumanMcp.payload.try)).toContain(
      'kind: "proposal"',
    );
    expect(String(agentRetireHumanMcp.payload.try)).toContain(humanDec2Id);
    expect(srv.engine.db.getRecord(humanDec2Id)?.status).toBe("active");

    // 3c. Agent CAN supersede agentDec1 AND retire agentDec2!
    const agentSupAgent = await callHttpMcpTool(
      srv.url,
      agentTok.token,
      "mind_write",
      {
        in: "/ops",
        kind: "decision",
        applies_when: "When tuning local retry backoff",
        supersedes: [agentDec1Id],
        title: "Start retry backoff at 500ms",
        body: "Updated agent tuning.",
      },
    );
    expect(agentSupAgent.isError).toBe(false);
    expect(srv.engine.db.getRecord(agentDec1Id)?.status).toBe("superseded");

    const agentRetireAgent = await callHttpMcpTool(
      srv.url,
      agentTok.token,
      "mind_write",
      {
        in: "/ops",
        kind: "finding",
        retires: [agentDec2Id],
        title: "Migration finished; temporary policy retired",
        body: "No longer needed.",
      },
    );
    expect(agentRetireAgent.isError).toBe(false);
    expect(srv.engine.db.getRecord(agentDec2Id)?.status).toBe("retired");

    // 3d. Human CAN supersede humanDec1 AND retire humanDec2!
    const humanSup = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "decision",
        "--when",
        "When selecting primary database in /ops",
        "--supersedes",
        humanDec1Id,
        "--title",
        "Use SQLite WAL with 5s busy_timeout",
        "--body",
        "Human refinement.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanTok.token },
    );
    expect(humanSup.exitCode).toBe(0);
    expect(srv.engine.db.getRecord(humanDec1Id)?.status).toBe("superseded");

    const humanRetire = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "finding",
        "--retires",
        humanDec2Id,
        "--title",
        "Retired nightly 02:00 UTC schedule",
        "--body",
        "Replaced by continuous snapshots.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanTok.token },
    );
    expect(humanRetire.exitCode).toBe(0);
    expect(srv.engine.db.getRecord(humanDec2Id)?.status).toBe("retired");
  });

  it("4. Contagion try: fix (finding/receipt superseding decision emits two-path hint) + already-superseded visible currentHeadId (zero cross-realm oracle!) + already-retired retiredById", async () => {
    const homeDir = makeTempDir("meru-w4-contagion-head-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
      scope: "Include: alpha. Exclude: beta.",
    });
    const beta = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
      scope: "Include: beta. Exclude: alpha.",
    });

    const decV1 = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When configuring alpha caches",
      title: "Alpha cache TTL 60s",
      payload: buildWriteRecordPayload("Initial cache TTL."),
    });

    const alphaAgentTok = srv.createToken({
      actorId: "alpha-agent",
      actorKind: "agent",
      boundRealmId: alpha.id,
      writeScope: "self",
    });

    // 4a. Receipt trying to --supersedes a decision emits two-path try: (NEVER single-path `--kind decision`!)
    const receiptSupCli = await runCli(
      [
        "write",
        "--in",
        "/alpha",
        "--kind",
        "receipt",
        "--supersedes",
        decV1.id,
        "--because",
        decV1.id,
        "--title",
        "Cache TTL rollout completed",
        "--body",
        "Applied 60s TTL to all nodes.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: alphaAgentTok.token },
    );
    expect(receiptSupCli.exitCode).not.toBe(0);
    const receiptSupErr = JSON.parse(
      receiptSupCli.stderr || receiptSupCli.stdout,
    ) as { error: string; try?: string };
    expect(receiptSupErr.error).toBe("invalid_input");
    expect(receiptSupErr.try).toContain("Execution result/evidence ->");
    expect(receiptSupErr.try).toContain(`--kind receipt --because ${decV1.id}`);
    expect(receiptSupErr.try).toContain("Change standing choice ->");
    expect(receiptSupErr.try).toContain(
      `--kind decision --when "<when it applies>" --supersedes ${decV1.id}`,
    );

    // 4b. Supersede decV1 -> decV2 (same realm /alpha) and then try superseding stale decV1 -> returns currentHeadId = decV2.id!
    const decV2 = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When configuring alpha caches",
      supersedesId: decV1.id,
      title: "Alpha cache TTL 120s",
      payload: buildWriteRecordPayload("Raised cache TTL to 120s."),
    });
    const staleVisibleRes = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "decision",
        applies_when: "When configuring alpha caches",
        supersedes: [decV1.id],
        title: "Alpha cache TTL 180s",
        body: "Attempt against stale decV1.",
      },
    );
    expect(staleVisibleRes.isError).toBe(true);
    expect(staleVisibleRes.payload.error).toBe("conflict");
    expect(
      (staleVisibleRes.payload.details as Record<string, unknown>)?.reason,
    ).toBe("already_superseded");
    expect(
      (staleVisibleRes.payload.details as Record<string, unknown>)
        ?.currentHeadId,
    ).toBe(decV2.id);
    expect(String(staleVisibleRes.payload.try)).toContain(decV2.id);

    // 4c. Cross-realm zero oracle: supersede decV2 with a record in /beta while org is open, then switch org to tree mode.
    // Now /alpha agent CANNOT see /beta, so retrying `--supersedes decV2` MUST NOT leak decV3InBeta.id!
    const decV3InBeta = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "decision",
      appliesWhen: "When configuring cross-realm caches",
      supersedesId: decV2.id,
      title: "Beta private cache head",
      payload: buildWriteRecordPayload("Must never leak to /alpha in tree mode."),
    });
    srv.engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      policy: "tree",
    });

    const staleHiddenHeadRes = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "decision",
        applies_when: "When configuring alpha caches",
        supersedes: [decV2.id],
        title: "Alpha attempt on cross-realm head",
        body: "Must not leak beta head ID.",
      },
    );
    expect(staleHiddenHeadRes.isError).toBe(true);
    expect(staleHiddenHeadRes.payload.error).toBe("conflict");
    expect(JSON.stringify(staleHiddenHeadRes.payload)).not.toContain(
      decV3InBeta.id,
    );
    expect(
      (staleHiddenHeadRes.payload.details as Record<string, unknown>)
        ?.currentHeadId,
    ).toBeUndefined();

    // 4d. Already-retired conflict clearly reports `already_retired` + visible `retiredById`
    const retTarget = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Retirable finding",
      payload: buildWriteRecordPayload("Will be retired."),
    });
    const closureRec = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      retiresIds: [retTarget.id],
      title: "Closure note",
      payload: buildWriteRecordPayload("Retires retTarget."),
    });

    const supRetiredRes = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "finding",
        supersedes: [retTarget.id],
        title: "Try superseding retired finding",
        body: "Should report already_retired with visible retiredById.",
      },
    );
    expect(supRetiredRes.isError).toBe(true);
    expect(supRetiredRes.payload.error).toBe("conflict");
    expect(String(supRetiredRes.payload.message)).toContain("already retired");
    expect(
      (supRetiredRes.payload.details as Record<string, unknown>)?.reason,
    ).toBe("already_retired");
    expect(
      (supRetiredRes.payload.details as Record<string, unknown>)?.retiredById,
    ).toBe(closureRec.id);
  });

  it("5. Exact-object open-proposal write echo returns ALL active proposals on linked object (even with unrelated titles, capped at 5 + exact totalCount), excludes settled proposals, renders Markdown tip, and suppresses on secret", async () => {
    const homeDir = makeTempDir("meru-w4-open-props-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "Wave4OpenPropsOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Include: ops. Exclude: none.",
    });
    const surf = new LocalMindSurface({
      engine: eng,
      principal: {
        orgId: rootRealm.orgId,
        actor: agentBob,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
    });
    await surf.createObject({
      in: "/ops",
      kind: "service",
      name: "billing-api",
    });

    // Create 6 active proposals on service:billing-api with completely unrelated titles
    const proposalIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const p = await surf.write({
        in: "/ops",
        kind: "proposal",
        title: `Unrelated proposal alpha-${i}`,
        body: `Proposal body ${i} for billing-api.`,
        about: ["service:billing-api"],
      });
      proposalIds.push(p.record.id);
    }

    // Write a decision on service:billing-api without settling any proposal -> returns cap 5 + totalCount 6
    const decRes = await surf.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When configuring billing-api rate limits",
      title: "Enforce 100 RPS per tenant",
      body: "Protects downstream ledger.",
      about: ["service:billing-api"],
    });
    expect(decRes.openProposalsOnObject).toBeDefined();
    expect(decRes.openProposalsOnObject!.totalCount).toBe(6);
    expect(decRes.openProposalsOnObject!.items).toHaveLength(5);

    const writeMd = formatWriteResultMarkdown({
      title: "Conclusion Recorded",
      payloadOut: { id: decRes.record.id, kind: "decision" },
      echo: {
        openProposalsOnObject: decRes.openProposalsOnObject,
      },
    });
    expect(writeMd).toContain("Open proposals on linked object(s) (showing 5 of 6):");
    expect(writeMd).toContain(`--supersedes ${decRes.record.id} --supersedes`);
    expect(writeMd).toContain("--retires");

    // Write a finding that retires proposalIds[0] and supersedes proposalIds[1] -> excludes both (remaining = 4)
    const findingRes = await surf.write({
      in: "/ops",
      kind: "finding",
      title: "Settled two billing proposals",
      body: "Closed first two proposals.",
      about: ["service:billing-api"],
      retires: [proposalIds[0]!],
      supersedes: [proposalIds[1]!],
    });
    expect(findingRes.openProposalsOnObject).toBeDefined();
    expect(findingRes.openProposalsOnObject!.totalCount).toBe(4);
    expect(findingRes.openProposalsOnObject!.items).toHaveLength(4);
    const returnedIds = new Set(
      findingRes.openProposalsOnObject!.items.map((x) => x.id),
    );
    expect(returnedIds.has(proposalIds[0]!)).toBe(false);
    expect(returnedIds.has(proposalIds[1]!)).toBe(false);

    // Secret writes MUST suppress openProposalsOnObject echo
    const secretRes = await surf.write({
      in: "/ops",
      kind: "finding",
      sensitivity: "secret",
      title: "Secret billing note",
      body: "No external echo on secret writes.",
      about: ["service:billing-api"],
    });
    expect(secretRes.openProposalsOnObject).toBeUndefined();
  });

  it("6. --retires full lifecycle: atomic retired status + retired_by_id, CAS race protection, overlap/rule/visibility checks, exits Brief & default search, appears in --history & refStatuses", async () => {
    const homeDir = makeTempDir("meru-w4-retires-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: srv.orgId,
      policy: "tree",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
      scope: "Include: alpha. Exclude: beta.",
    });
    const beta = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
      scope: "Include: beta. Exclude: alpha.",
    });

    const alphaAgentTok = srv.createToken({
      actorId: "alpha-bot",
      actorKind: "agent",
      boundRealmId: alpha.id,
      writeScope: "self",
    });
    const humanAlphaTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      writeScope: "self",
    });

    // Seed agent decision in /alpha, rule in /alpha, hidden finding in /beta
    const alphaDec = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When configuring ephemeral alpha workers",
      title: "UniqueRetireNeedleAlphaDecision",
      payload: buildWriteRecordPayload("Active alpha worker decision."),
    });
    const alphaRule = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Alpha safety rule",
      payload: buildWriteRecordPayload("Human-only rule."),
    });
    const betaHidden = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: beta.id,
      kind: "finding",
      title: "Hidden beta finding",
      payload: buildWriteRecordPayload("Invisible to /alpha."),
    });

    // Citing record that references alphaDec via --because
    const citingFinding = await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Finding citing alphaDec",
      payload: buildWriteRecordPayload("Depends on alphaDec."),
      refs: [alphaDec.id],
    });

    // 6a. Overlap between --supersedes and --retires rejected
    const overlapRes = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "decision",
        applies_when: "When testing overlap",
        supersedes: [alphaDec.id],
        retires: [alphaDec.id],
        title: "Overlap attempt",
        body: "Must reject.",
      },
    );
    expect(overlapRes.isError).toBe(true);
    expect(overlapRes.payload.error).toBe("invalid_input");

    // 6b. Agent cannot retire a rule -> forbidden
    const retireRuleAgent = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "finding",
        retires: [alphaRule.id],
        title: "Agent tries retiring rule",
        body: "Must be forbidden.",
      },
    );
    expect(retireRuleAgent.isError).toBe(true);
    expect(retireRuleAgent.payload.error).toBe("forbidden");
    expect(srv.engine.db.getRecord(alphaRule.id)?.status).toBe("active");

    // 6c. Invisible target in /beta returns opaque NOT_FOUND identical to nonexistent ID
    const retireHidden = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "finding",
        retires: [betaHidden.id],
        title: "Retire hidden",
        body: "Must be opaque not_found.",
      },
    );
    const retireFake = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "finding",
        retires: ["rec_0000000000000000"],
        title: "Retire nonexistent",
        body: "Must match hidden error.",
      },
    );
    expect(retireHidden.payload.error).toBe("not_found");
    expect(
      JSON.stringify(retireHidden.payload).replaceAll(betaHidden.id, "<ID>"),
    ).toBe(
      JSON.stringify(retireFake.payload).replaceAll(
        "rec_0000000000000000",
        "<ID>",
      ),
    );

    // 6d. Agent retires alphaDec via CLI `--retires` -> atomic status='retired', retired_by_id, change_log op='retire'
    const retireCli = await runCli(
      [
        "write",
        "--in",
        "/alpha",
        "--kind",
        "finding",
        "--retires",
        alphaDec.id,
        "--title",
        "Ephemeral alpha workers decommissioned",
        "--body",
        "Workloads migrated; retiring old decision.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: alphaAgentTok.token },
    );
    expect(retireCli.exitCode).toBe(0);
    const retireOut = JSON.parse(retireCli.stdout) as {
      id: string;
      retiredIds?: string[];
    };
    expect(retireOut.retiredIds).toEqual([alphaDec.id]);

    const retiredRow = srv.engine.db.getRecord(alphaDec.id)!;
    expect(retiredRow.status).toBe("retired");
    expect(retiredRow.retiredById).toBe(retireOut.id);

    // Low-level DB CAS race guard: second call to markRecordRetired returns false!
    expect(srv.engine.db.markRecordRetired(alphaDec.id, "rec_racer")).toBe(
      false,
    );

    // Second retire attempt via API returns CONFLICT (`already_retired`)
    const secondRetire = await callHttpMcpTool(
      srv.url,
      alphaAgentTok.token,
      "mind_write",
      {
        in: "/alpha",
        kind: "finding",
        retires: [alphaDec.id],
        title: "Duplicate retire",
        body: "Must fail with conflict.",
      },
    );
    expect(secondRetire.isError).toBe(true);
    expect(secondRetire.payload.error).toBe("conflict");

    // 6e. Exits Brief, default ls, & default search (when active matches exist), appears in `--history` search & ls, and `refStatuses` shows `retired` + `retiredById`
    await srv.engine.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Active companion for UniqueRetireNeedleAlphaDecision",
      payload: buildWriteRecordPayload("Active record on the same topic."),
    });
    const briefAfter = srv.engine.sea.brief({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      target: "/alpha",
    });
    expect(
      briefAfter.upperLedger.activeDecisions.items.some(
        (d) => d.id === alphaDec.id,
      ),
    ).toBe(false);

    const defaultLs = await srv.engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/alpha",
    });
    expect(defaultLs.items.some((i) => i.id === alphaDec.id)).toBe(false);
    const historyLs = await srv.engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/alpha",
      history: true,
    });
    expect(historyLs.items.find((i) => i.id === alphaDec.id)?.status).toBe(
      "retired",
    );

    const defaultSearch = await srv.engine.sea.recall({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      query: "UniqueRetireNeedleAlphaDecision",
      includeHistory: false,
    });
    expect(defaultSearch.items.some((i) => i.id === alphaDec.id)).toBe(false);

    const historySearch = await srv.engine.sea.recall({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      query: "UniqueRetireNeedleAlphaDecision",
      includeHistory: true,
    });
    const histHit = historySearch.items.find((i) => i.id === alphaDec.id);
    expect(histHit?.status).toBe("retired");

    const showCiting = await srv.engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: citingFinding.id,
    });
    expect(showCiting.refType).toBe("entry");
    if (showCiting.refType === "entry" && showCiting.entry.kind === "record") {
      expect(showCiting.entry.refStatuses).toEqual([
        expect.objectContaining({
          id: alphaDec.id,
          status: "retired",
          retiredById: retireOut.id,
        }),
      ]);
    }
    const showRetiredMd = formatShowMarkdown(
      await srv.engine.sea.show({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        ref: alphaDec.id,
      }),
    );
    expect(showRetiredMd).toContain(`- **Retired By**: \`${retireOut.id}\``);

    // 6f. Everyday write --retires MUST block retiring rules even for humans (rule governance workflow required)
    const humanRetireRule = await runCli(
      [
        "write",
        "--in",
        "/alpha",
        "--kind",
        "finding",
        "--retires",
        alphaRule.id,
        "--title",
        "Retired obsolete alpha rule",
        "--body",
        "Human attempting rule retire via everyday write must be blocked.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanAlphaTok.token },
    );
    expect(humanRetireRule.exitCode).not.toBe(0);
    expect(srv.engine.db.getRecord(alphaRule.id)?.status).toBe("active");
  });

  it("7. Human-only reversible admin reclassify: --dry-run, content-hash CAS mismatch, rule rejection, supersede-edge safety, batch reclassify + undo.jsonl round-trip & idempotency replay safety", async () => {
    const homeDir = makeTempDir("meru-w4-reclassify-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "Wave4ReclassifyOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Include: ops. Exclude: none.",
    });
    const surf = new LocalMindSurface({
      engine: eng,
      principal: {
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
    });
    const deployObjRes = await surf.createObject({
      in: "/ops",
      kind: "service",
      name: "deploy",
    });
    const deployObjId = deployObjRes.object.id;

    // Record 1: Written with explicit idempotencyKey so we can test replay safety AFTER reclassify!
    const idemKey = "w4-reclassify-idem-key-001";
    const dec1Res = await surf.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When checking deploy receipts",
      title: "Deployed v1.2.3 to prod",
      body: "Actually an execution receipt misfiled as a decision.",
      about: ["service:deploy"],
      idempotencyKey: idemKey,
    });
    const dec1 = eng.db.getRecord(dec1Res.record.id)!;
    const dec1Hash = computeRecordContentSha256(dec1.title, dec1.payload);

    // Chain: decA -> decB (decB supersedes decA). Reclassifying ONLY decB to `receipt` breaks edge (receipt cannot supersede decision)!
    const decA = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When configuring retries",
      objectIds: [deployObjId],
      title: "Retry policy A",
      payload: buildWriteRecordPayload("Initial policy."),
    });
    const decB = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When configuring retries",
      objectIds: [deployObjId],
      supersedesId: decA.id,
      title: "Retry policy B",
      payload: buildWriteRecordPayload("Follow-up policy."),
    });
    const decAHash = computeRecordContentSha256(decA.title, decA.payload);
    const decBHash = computeRecordContentSha256(decB.title, decB.payload);

    const ruleRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Never reclassify rules",
      payload: buildWriteRecordPayload("Rule body."),
    });
    const ruleHash = computeRecordContentSha256(ruleRec.title, ruleRec.payload);

    // 7a. Non-human actor rejected
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: agentBob,
        orgId: org.id,
        items: [
          {
            id: dec1.id,
            expectedKind: "decision",
            expectedContentHash: dec1Hash,
            targetKind: "receipt",
            reason: "Agent must be blocked",
          },
        ],
      }),
    ).toThrowError(MindError);

    // 7b. Rule source or target rejected
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: ruleRec.id,
            expectedKind: "rule",
            expectedContentHash: ruleHash,
            targetKind: "decision",
            reason: "Must reject rule source",
          },
        ],
      }),
    ).toThrowError(/non-rule/);
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: dec1.id,
            expectedKind: "decision",
            expectedContentHash: dec1Hash,
            targetKind: "rule",
            reason: "Must reject rule target",
          },
        ],
      }),
    ).toThrowError(/rules cannot be reclassified/);

    // 7c. Content-hash CAS mismatch rejected
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: dec1.id,
            expectedKind: "decision",
            expectedContentHash: "0".repeat(64),
            targetKind: "receipt",
            reason: "Wrong hash",
          },
        ],
      }),
    ).toThrowError(/content hash mismatch/i);

    // 7d. Broken supersede edge rejected when only decB is reclassified (receipt cannot supersede decision)
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: decB.id,
            expectedKind: "decision",
            expectedContentHash: decBHash,
            targetKind: "receipt",
            reason: "Breaks supersede edge",
          },
        ],
      }),
    ).toThrowError(/breaks supersede edge/i);

    // 7e. Reclassifying BOTH decA and decB together to `receipt` IS valid (receipt -> receipt edge holds!)
    const batchPairDry = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      dryRun: true,
      items: [
        {
          id: decA.id,
          expectedKind: "decision",
          expectedContentHash: decAHash,
          targetKind: "receipt",
          reason: "Batch dry run pair",
        },
        {
          id: decB.id,
          expectedKind: "decision",
          expectedContentHash: decBHash,
          targetKind: "receipt",
          reason: "Batch dry run pair",
        },
      ],
    });
    expect(batchPairDry.dryRun).toBe(true);
    expect(batchPairDry.changedCount).toBe(0);
    expect(batchPairDry.changes).toHaveLength(2);
    expect(eng.db.getRecord(decA.id)?.kind).toBe("decision");

    // Close engine before running local CLI `admin reclassify`
    await eng.close();
    openEngines.pop();

    const manifestPath = path.join(homeDir, "reclassify.jsonl");
    const undoPath = path.join(homeDir, "reclassify.undo.jsonl");
    fs.writeFileSync(
      manifestPath,
      [
        JSON.stringify({
          id: dec1.id,
          expectedKind: "decision",
          expectedContentHash: dec1Hash,
          targetKind: "receipt",
          reason: "Misfiled deploy log",
        }),
        JSON.stringify({
          id: decA.id,
          expectedKind: "decision",
          expectedContentHash: decAHash,
          targetKind: "receipt",
          reason: "Co-reclassify chain A",
        }),
        JSON.stringify({
          id: decB.id,
          expectedKind: "decision",
          expectedContentHash: decBHash,
          targetKind: "receipt",
          reason: "Co-reclassify chain B",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Non-human CLI rejected
    const cliNonHuman = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      manifestPath,
      "--dry-run",
      "--json",
    ]);
    expect(cliNonHuman.exitCode).not.toBe(0);
    expect(JSON.parse(cliNonHuman.stderr || cliNonHuman.stdout).error).toBe(
      "forbidden",
    );

    // Dry run CLI writes ZERO undo file and mutates ZERO records
    const cliDry = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      manifestPath,
      "--undo-out",
      undoPath,
      "--dry-run",
      "--as-human",
      "--json",
    ]);
    expect(cliDry.exitCode).toBe(0);
    expect(fs.existsSync(undoPath)).toBe(false);

    // Real CLI execution updates records.kind & fts_docs.kind and writes undo.jsonl
    const cliApply = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      manifestPath,
      "--undo-out",
      undoPath,
      "--as-human",
      "--json",
    ]);
    expect(cliApply.exitCode).toBe(0);
    const applyJson = JSON.parse(cliApply.stdout) as {
      changedCount: number;
      undoOutPath: string;
    };
    expect(applyJson.changedCount).toBe(3);
    expect(fs.existsSync(undoPath)).toBe(true);

    // Reopen engine to verify DB, FTS kind, AND idempotency-key replay safety (ZERO duplicate rows!)
    const eng2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng2);
    expect(eng2.db.getRecord(dec1.id)?.kind).toBe("receipt");
    expect(eng2.db.getRecord(decA.id)?.kind).toBe("receipt");
    expect(eng2.db.getRecord(decB.id)?.kind).toBe("receipt");

    const ftsReceiptHits = await eng2.sea.recall({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      query: "Deployed v1.2.3",
      kind: "receipt",
    });
    expect(ftsReceiptHits.items.some((i) => i.id === dec1.id)).toBe(true);

    const surf2 = new LocalMindSurface({
      engine: eng2,
      principal: {
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
    });
    const beforeCount = eng2.db.listRecords({
      orgId: org.id,
      realmIds: [ops.id],
      limit: 100,
    }).total;
    // Exact original write replay with same idempotencyKey -> returns existing reclassified record, ZERO duplicate rows!
    const exactReplay = await surf2.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When checking deploy receipts",
      title: "Deployed v1.2.3 to prod",
      body: "Actually an execution receipt misfiled as a decision.",
      about: ["service:deploy"],
      idempotencyKey: idemKey,
    });
    expect(exactReplay.record.id).toBe(dec1.id);
    expect(exactReplay.record.kind).toBe("receipt");
    expect(
      eng2.db.listRecords({ orgId: org.id, realmIds: [ops.id], limit: 100 })
        .total,
    ).toBe(beforeCount);

    // Mutated payload with same idempotencyKey -> IDEMPOTENCY_MISMATCH, ZERO duplicate rows!
    await expect(
      surf2.write({
        in: "/ops",
        kind: "decision",
        appliesWhen: "When checking deploy receipts",
        title: "Different title under same key",
        body: "Must reject.",
        about: ["service:deploy"],
        idempotencyKey: idemKey,
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
    expect(
      eng2.db.listRecords({ orgId: org.id, realmIds: [ops.id], limit: 100 })
        .total,
    ).toBe(beforeCount);

    await eng2.close();
    openEngines.pop();

    // Replay undo.jsonl -> exact round-trip restores all 3 back to `decision` with `appliesWhen` intact!
    const cliUndo = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      undoPath,
      "--as-human",
      "--json",
    ]);
    expect(cliUndo.exitCode).toBe(0);
    const eng3 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng3);
    const restoredDec1 = eng3.db.getRecord(dec1.id)!;
    expect(restoredDec1.kind).toBe("decision");
    expect(restoredDec1.appliesWhen).toBe("When checking deploy receipts");
    expect(eng3.db.getRecord(decA.id)?.kind).toBe("decision");
    expect(eng3.db.getRecord(decB.id)?.kind).toBe("decision");
  });

  it("8. Bidirectional lineage on show rec_...: caller-scoped referencedBy (receipts/findings, cap 20, active default, +superseded/+retired on --history, suppressed on secret & cursor > 0 even with --full, zero hidden-realm leak)", async () => {
    const homeDir = makeTempDir("meru-w4-lineage-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "Wave4LineageOrg",
      policy: "tree",
    });
    const alpha = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
      scope: "Include: alpha. Exclude: beta.",
    });
    const beta = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
      scope: "Include: beta. Exclude: alpha.",
    });

    // Long body so show() paginates with cursor > 0
    const longBody = "Anchor decision body line.\n".repeat(400);
    const anchorDec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When evaluating alpha rollout plans",
      title: "Alpha rollout plan",
      payload: buildWriteRecordPayload(longBody),
    });

    // Create 22 active referencing records in /alpha (mix of receipt & finding) -> cap 20, total 22
    for (let i = 1; i <= 22; i++) {
      await eng.ledger.appendRecord({
        actor: agentBob,
        viewerRealmId: alpha.id,
        kind: i % 2 === 0 ? "receipt" : "finding",
        title: `Downstream ref #${i}`,
        payload: buildWriteRecordPayload(`Cites anchorDec (${i}).`),
        refs: [anchorDec.id],
      });
    }

    // Create 1 superseded referencing finding and 1 retired referencing receipt in /alpha
    const supRef = await eng.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Superseded downstream finding",
      payload: buildWriteRecordPayload("Will be superseded."),
      refs: [anchorDec.id],
    });
    await eng.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      supersedesId: supRef.id,
      title: "Replacement without anchor ref",
      payload: buildWriteRecordPayload("Supersedes supRef."),
    });

    const retRef = await eng.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "receipt",
      title: "Retired downstream receipt",
      payload: buildWriteRecordPayload("Will be retired."),
      refs: [anchorDec.id],
    });
    await eng.ledger.appendRecord({
      actor: agentBob,
      viewerRealmId: alpha.id,
      kind: "finding",
      retiresIds: [retRef.id],
      title: "Retires receipt",
      payload: buildWriteRecordPayload("Closes retRef."),
    });

    // Create a HIDDEN citing record in sibling /beta (via open policy temporarily, then back to tree)
    eng.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      policy: "open",
    });
    const hiddenBetaRef = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: beta.id,
      kind: "finding",
      title: "Secret sibling beta reference",
      payload: buildWriteRecordPayload("Must never count for /alpha viewer!"),
      refs: [anchorDec.id],
    });
    eng.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      policy: "tree",
    });

    // Default show from /alpha: sees 20 of 22 active (NOT superseded, NOT retired, NOT hidden /beta!)
    const showDefault = await eng.sea.show({
      actor: agentBob,
      viewerRealmId: alpha.id,
      ref: anchorDec.id,
    });
    expect(showDefault.refType).toBe("entry");
    if (showDefault.refType === "entry" && showDefault.entry.kind === "record") {
      expect(showDefault.entry.referencedByTotal).toBe(22);
      expect(showDefault.entry.referencedBy).toHaveLength(20);
      expect(
        showDefault.entry.referencedBy?.some((r) => r.id === hiddenBetaRef.id),
      ).toBe(false);
    }
    const defaultMd = formatShowMarkdown(showDefault);
    expect(defaultMd).toContain("### Referenced By (22) (showing 20 of 22)");

    // With history: true from /alpha: sees 22 active + 1 superseded + 1 retired = 24 total (still ZERO hidden /beta!)
    const showHistory = await eng.sea.show({
      actor: agentBob,
      viewerRealmId: alpha.id,
      ref: anchorDec.id,
      history: true,
    });
    expect(showHistory.refType).toBe("entry");
    if (showHistory.refType === "entry" && showHistory.entry.kind === "record") {
      expect(showHistory.entry.referencedByTotal).toBe(24);
      expect(showHistory.entry.referencedBy).toHaveLength(20);
    }

    // Root viewer sees all 22 active + 1 hidden /beta = 23 active
    const showRoot = await eng.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: anchorDec.id,
    });
    expect(showRoot.refType).toBe("entry");
    if (showRoot.refType === "entry" && showRoot.entry.kind === "record") {
      expect(showRoot.entry.referencedByTotal).toBe(23);
    }

    // Continuation cursor > 0 (even with full: true!) MUST suppress referencedBy / referencedByTotal
    const showCont = await eng.sea.show({
      actor: agentBob,
      viewerRealmId: alpha.id,
      ref: anchorDec.id,
      cursor: "500",
      full: true,
    });
    expect(showCont.refType).toBe("entry");
    if (showCont.refType === "entry" && showCont.entry.kind === "record") {
      expect(showCont.entry.referencedBy).toBeUndefined();
      expect(showCont.entry.referencedByTotal).toBeUndefined();
    }

    // Secret anchor record MUST suppress referencedBy even if referenced
    const secretAnchor = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      sensitivity: "secret",
      title: "Secret anchor",
      payload: buildWriteRecordPayload("Top secret."),
    });
    await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Public ref to secret",
      payload: buildWriteRecordPayload("Points at secret anchor."),
      refs: [secretAnchor.id],
    });
    const showSecret = await eng.sea.show({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      ref: secretAnchor.id,
    });
    expect(showSecret.refType).toBe("entry");
    if (showSecret.refType === "entry" && showSecret.entry.kind === "record") {
      expect(showSecret.entry.referencedBy).toBeUndefined();
      expect(showSecret.entry.referencedByTotal).toBeUndefined();
    }
  });

  it("9. admin doctor 5 deterministic sensing signals trigger accurately on synthetic faults, render crisply in Markdown, and clear when resolved", async () => {
    const homeDir = makeTempDir("meru-w4-doctor-");
    const embedder = new StubEmbedder(4);
    const eng = await createMindEngine({
      homeDir,
      enableVector: true,
      vectorDimensions: 4,
      embedder,
    });
    openEngines.push(eng);

    const { org, rootRealm } = eng.ledger.createOrg({
      name: "Wave4DoctorOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Include: ops. Exclude: none.",
    });

    // Create an object and mark it inactive
    const legacySvc = eng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      realmId: ops.id,
      kind: "service",
      name: "legacy-worker",
    });
    eng.objects.setObjectState({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: legacySvc.id,
      state: "inactive",
      label: "decommissioned",
    });

    // Signal 1 setup: active decision citing a retired finding
    const citedFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Old benchmark",
      payload: buildWriteRecordPayload("Benchmark that gets retired."),
    });
    const staleCiteDec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When sizing worker queues",
      title: "Use 4 queues based on benchmark",
      payload: buildWriteRecordPayload("Cites old benchmark."),
      refs: [citedFinding.id],
    });
    await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      retiresIds: [citedFinding.id],
      title: "Retired old benchmark",
      payload: buildWriteRecordPayload("No longer valid."),
    });

    // Signal 2 & 3 setup: active decision linked ONLY to inactive service:legacy-worker AND missing appliesWhen, cited twice
    const legacyDec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When configuring legacy worker polling",
      title: "Legacy worker poll interval 5s",
      payload: buildWriteRecordPayload("Legacy decision without appliesWhen."),
      objectIds: [legacySvc.id],
    });
    // Simulate a pre-v0.10.0 legacy decision row whose applies_when column is NULL
    const rawDb = (
      eng.db as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }
    ).db;
    rawDb
      .prepare("UPDATE records SET applies_when = NULL WHERE id = ?")
      .run(legacyDec.id);
    for (let i = 0; i < 2; i++) {
      await eng.ledger.appendRecord({
        actor: agentBob,
        viewerRealmId: ops.id,
        kind: "finding",
        title: `Ref to legacy decision #${i + 1}`,
        payload: buildWriteRecordPayload("Cites legacyDec."),
        refs: [legacyDec.id],
      });
    }

    // Signal 4 setup: (a) .md attachment with body_text = NULL, (b) active record missing fts_docs row, (c) pending vector item
    eng.db.insertEntryBlob({
      id: "att_missing_body_md",
      orgId: org.id,
      entryId: staleCiteDec.id,
      ordinal: 0,
      storageKey: "blobs/runbook.md",
      filename: "runbook.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 42,
      sha256: "a".repeat(64),
      companionText: "Runbook markdown missing extracted body_text",
      bodyText: null,
      createdBy: humanAlice.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    // Delete FTS row for staleCiteDec directly via raw SQLite to simulate FTS drift
    rawDb.prepare("DELETE FROM fts_docs WHERE item_id = ?").run(staleCiteDec.id);

    // Signal 5 setup: stale backup (> 24h) and missing restore-verify (null)
    const nowMs = Date.now();
    eng.db.setMeta(
      "last_backup_at",
      new Date(nowMs - 48 * 3_600_000).toISOString(),
    );

    const runDoctorNow = async () => {
      const treeRes = await eng.sea.tree({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        includeObjects: true,
        depth: "all",
      });
      return runRealmDoctor(treeRes, undefined, undefined, {
        db: eng.db,
        realms: eng.db.listRealms(),
        mounts: eng.db.listMounts(),
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        embedderConfigured: true,
        embedderModel: embedder.modelId,
        nowMs,
      });
    };

    const faultyReport = await runDoctorNow();
    expect(faultyReport.healthy).toBe(false);
    expect(faultyReport.sensing).toBeDefined();

    // Verify all 5 sensing signals fired!
    const s = faultyReport.sensing!;
    expect(s.decisionStaleCitations).toEqual([
      expect.objectContaining({
        decisionId: staleCiteDec.id,
        citedId: citedFinding.id,
        citedStatus: "retired",
      }),
    ]);
    expect(s.decisionOnInactiveObject).toEqual([
      expect.objectContaining({
        decisionId: legacyDec.id,
        inactiveObjectRefs: ["service:legacy-worker"],
      }),
    ]);
    expect(s.decisionMissingAppliesWhen).toEqual([
      expect.objectContaining({
        realmPath: "/ops",
        totalCount: 1,
        topDecisions: [
          expect.objectContaining({
            id: legacyDec.id,
            refCount: 2,
          }),
        ],
      }),
    ]);
    expect(s.indexCoverageGaps.attachmentsMissingBodyText).toBe(1);
    expect(s.indexCoverageGaps.recordsMissingFts).toBe(1);
    expect(s.indexCoverageGaps.vectorUnindexed).toBeGreaterThan(0);
    expect(s.backupFreshness?.backupStale).toBe(true);
    expect(s.backupFreshness?.restoreVerifyStale).toBe(true);

    const findingCodes = new Set(faultyReport.findings.map((f) => f.code));
    expect(findingCodes.has("decision_stale_citations")).toBe(true);
    expect(findingCodes.has("decision_on_inactive_object")).toBe(true);
    expect(findingCodes.has("decision_missing_applies_when")).toBe(true);
    expect(findingCodes.has("index_coverage_gaps")).toBe(true);
    expect(findingCodes.has("backup_freshness")).toBe(true);

    const md = formatDoctorMarkdown(faultyReport);
    expect(md).toContain("## Decision Stale Citations (1)");
    expect(md).toContain("## Decisions on Inactive Objects (1)");
    expect(md).toContain("## Decisions Missing Applies-When (1)");
    expect(md).toContain("## Index Coverage");
    expect(md).toContain("## Backup Freshness");

    // Resolve ALL 5 faults and confirm every sensing signal clears cleanly!
    // 1 & 2 & 3: Retire both staleCiteDec and legacyDec
    await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      retiresIds: [staleCiteDec.id, legacyDec.id],
      title: "Retired stale and legacy decisions",
      payload: buildWriteRecordPayload("Cleanup complete."),
    });
    // 4: Redact the orphaned body_text-null attachment (or populate body_text), rebuild FTS, and sync vectors
    rawDb
      .prepare("UPDATE entry_blobs SET body_text = ? WHERE id = ?")
      .run("Extracted runbook markdown content.", "att_missing_body_md");
    await eng.sea.rebuild();
    await eng.sea.syncEmbeddings({ batchSize: 100 });
    // 5: Record fresh backup (<24h) and fresh restore-verify (<30d)
    eng.db.setMeta("last_backup_at", new Date(nowMs - 60_000).toISOString());
    eng.db.setMeta(
      "last_restore_verified_at",
      new Date(nowMs - 3_600_000).toISOString(),
    );

    const cleanReport = await runDoctorNow();
    expect(cleanReport.sensing!.decisionStaleCitations).toHaveLength(0);
    expect(cleanReport.sensing!.decisionOnInactiveObject).toHaveLength(0);
    expect(cleanReport.sensing!.decisionMissingAppliesWhen).toHaveLength(0);
    expect(cleanReport.sensing!.indexCoverageGaps.attachmentsMissingBodyText).toBe(0);
    expect(cleanReport.sensing!.indexCoverageGaps.recordsMissingFts).toBe(0);
    expect(cleanReport.sensing!.indexCoverageGaps.vectorPending).toBe(0);
    expect(cleanReport.sensing!.indexCoverageGaps.vectorUnindexed).toBe(0);
    expect(cleanReport.sensing!.backupFreshness?.backupStale).toBe(false);
    expect(cleanReport.sensing!.backupFreshness?.restoreVerifyStale).toBe(false);
    const cleanCodes = new Set(cleanReport.findings.map((f) => f.code));
    expect(cleanCodes.has("decision_stale_citations")).toBe(false);
    expect(cleanCodes.has("decision_on_inactive_object")).toBe(false);
    expect(cleanCodes.has("decision_missing_applies_when")).toBe(false);
    expect(cleanCodes.has("index_coverage_gaps")).toBe(false);
    expect(cleanCodes.has("backup_freshness")).toBe(false);
  });
});
