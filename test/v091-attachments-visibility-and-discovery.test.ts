import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Lexer, marked } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_JS_SOURCE,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  formatBriefMarkdown,
  formatCatMarkdown,
  formatLsMarkdown,
  formatRecallMarkdown,
  formatReplayMarkdown,
  formatSearchMarkdown,
  formatShowMarkdown,
  LocalMindSurface,
  MERU_MIND_VERSION,
  parseRefSyntax,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const openEngines: MindEngine[] = [];

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBot: Actor = { id: "worker-bot", kind: "agent", family: "codex" };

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
}): Promise<{
  isError: boolean;
  rawText: string;
  payload: Record<string, unknown>;
}> {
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
        clientInfo: { name: "v091-http-mcp-test", version: "1.0.0" },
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
    rawText: text,
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

async function uploadAttachmentHttp(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: Buffer | string;
}): Promise<string> {
  const buf = Buffer.isBuffer(params.content)
    ? params.content
    : Buffer.from(params.content, "utf8");
  const sha = sha256Buf(buf);
  const initRes = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: buf.length,
      sha256: sha,
    }),
  });
  expect(initRes.status).toBe(200);
  const initJson = (await initRes.json()) as {
    uploadId: string;
    uploadUrl: string;
  };
  const putRes = await fetch(initJson.uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": params.mime,
      "Content-Length": String(buf.length),
    },
    body: new Uint8Array(buf),
  });
  expect(putRes.status).toBe(200);
  return initJson.uploadId;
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

describe("v0.9.1 — Attachment Visibility, Unified attachmentCount & Cold-Start Discoverability", () => {
  it("1. Version 0.9.8 parity, hard budgets (Schema v18, 0-diff policy.ts, TOP_LEVEL_HELP <= 30, SKILL.md 25) & full MCP tools/list deep equality", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    // 1a. Package, src/version.ts, Compose, docs, CHANGELOG, READMEs, THREAT_MODEL, ARCHITECTURE
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe("0.9.8");
    expect(MERU_MIND_VERSION).toBe("0.9.8");
    expect(fs.readFileSync(path.resolve("src/version.ts"), "utf8")).toContain(
      'return "0.9.8"',
    );

    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
      "docs/deployment-and-frontend.md",
    ]) {
      const txt = fs.readFileSync(path.resolve(rel), "utf8");
      expect(txt).toContain(
        "ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.8}",
      );
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.5");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.2");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.1");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.0");
    }

    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## [0.9.8] - 2026-12-16");
    expect(changelog).toContain("## [0.9.7] - 2026-12-15");
    expect(changelog).toContain("## [0.9.6] - 2026-12-14");
    expect(changelog).toContain("## [0.9.5] - 2026-12-11");
    expect(changelog).toContain("## [0.9.4] - 2026-12-10");
    expect(changelog).toContain("## [0.9.3] - 2026-12-10");
    expect(changelog).toContain("## [0.9.2] - 2026-12-09");
    expect(changelog).toContain("## [0.9.1] - 2026-12-09");
    expect(changelog).toContain("## [0.9.0] - 2026-12-08");
    expect(changelog).toContain("attachmentCount");
    expect(changelog).toContain("inspector-attachments");

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
    expect(readme).toContain("- **`v0.9.0`**:");
    expect(readme).toContain("- **`v0.9.1`**:");
    expect(readme).toContain("- **`v0.9.2`**:");
    expect(readme).toContain("- **`v0.9.3`**:");
    expect(readme).toContain("- **`v0.9.4`**:");
    expect(readme).toContain("- **`v0.9.5`**:");
    expect(readme).toContain("- **`v0.9.6`**:");
    expect(readme).toContain("- **`v0.9.7`**:");
    expect(readme).toContain("- **`v0.9.8`**:");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("已知局限（`v0.9.8`）");
    expect(readmeZh).toContain("已交付能力演进（`v0.2.0` → `v0.9.8`）");
    expect(readmeZh).toContain("- **`v0.9.0`**：");
    expect(readmeZh).toContain("- **`v0.9.1`**：");
    expect(readmeZh).toContain("- **`v0.9.2`**：");
    expect(readmeZh).toContain("- **`v0.9.3`**：");
    expect(readmeZh).toContain("- **`v0.9.4`**：");
    expect(readmeZh).toContain("- **`v0.9.5`**：");
    expect(readmeZh).toContain("- **`v0.9.6`**：");
    expect(readmeZh).toContain("- **`v0.9.7`**：");
    expect(readmeZh).toContain("- **`v0.9.8`**：");

    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain(
      "(`v0.9.1`)",
    );
    expect(fs.readFileSync(path.resolve("ARCHITECTURE.md"), "utf8")).toContain(
      "(`v0.9.1`)",
    );

    // 1b. Live server /v1/health + Schema v18 unchanged (33 tables, 38 indexes, 0 sqlite_stat%)
    const homeDir = makeTempDir("meru-v091-budget-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const healthRes = await fetch(`${srv.url}/v1/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      version: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.version).toBe("0.9.8");

    const dbCheck = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const schemaRow = dbCheck
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = dbCheck
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const coreIndexes = dbCheck
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const statTables = dbCheck
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all();
      expect(schemaRow.v).toBe(18);
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
      expect(statTables).toHaveLength(0);
    } finally {
      dbCheck.close();
    }

    // 1c. src/policy.ts 0-byte diff vs v0.9.0 tag
    const hasV090Tag = await execFileAsync("git", [
      "rev-parse",
      "--verify",
      "v0.9.0",
    ]).catch(() => null);
    if (hasV090Tag) {
      const { stdout: policyDiff } = await execFileAsync("git", [
        "diff",
        "v0.9.0",
        "--",
        "src/policy.ts",
      ]);
      expect(policyDiff).toBe("");
    }

    // 1d. CLI --version, TOP_LEVEL_HELP <= 30 lines (source + runtime) & attachment discovery tokens
    const cliVer = await runCli(["--version"]);
    expect(cliVer.exitCode).toBe(0);
    expect(cliVer.stdout.trim()).toContain("0.9.8");

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    const sourceHelpLines = helpMatch![1]!.trimEnd().split("\n");
    expect(sourceHelpLines.length).toBeLessThanOrEqual(30);
    expect(helpMatch![1]).toContain("att_...");
    expect(helpMatch![1]).toContain("--attach");
    expect(helpMatch![1]).toContain("--attach-caption");

    const liveHelp = await runCli(["--help"]);
    expect(liveHelp.exitCode).toBe(0);
    const liveHelpLines = liveHelp.stdout.trimEnd().split("\n");
    expect(liveHelpLines.length).toBeLessThanOrEqual(30);
    expect(liveHelp.stdout).toContain("att_...");
    expect(liveHelp.stdout).toContain("--attach");
    expect(liveHelp.stdout).toContain("--attach-caption");

    // 1e. skills/meru-mind/SKILL.md exact 25 lines with attachment + MCP-vs-CLI guidance
    const skillText = fs.readFileSync(
      path.resolve("skills/meru-mind/SKILL.md"),
      "utf8",
    );
    const skillLines = skillText.trimEnd().split("\n");
    expect(skillLines).toHaveLength(25);
    expect(skillText).toContain("--attach");
    expect(skillText).toContain("--attach-caption");
    expect(skillText).toContain("--because");
    expect(skillText).toContain("MCP `mind_write` cannot upload files");

    // 1f. Stdio vs HTTP MCP tools/list DEEP EQUALITY, 7 tools <= 6000 chars, mind_write exact 10 fields
    const mcpHome = makeTempDir("meru-v091-mcp-eq-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "parity-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v091-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const surface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: null,
        orgId: srv.orgId,
        actor: { id: "parity-agent", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(surface);
    const [rt1, rt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(rt1);
    const httpClient = new Client({ name: "v091-http", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();
    await surface.close();

    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools).toEqual(httpTools);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    const writeTool = localTools.find((t) => t.name === "mind_write")!;
    expect(writeTool.description).toContain("For files use CLI write --attach.");
    const writePropKeys = Object.keys(
      (writeTool.inputSchema as { properties?: Record<string, unknown> })
        .properties ?? {},
    ).sort();
    expect(writePropKeys).toEqual([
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
    ]);

    // 1g. scripts/check-oss.mjs passes cleanly with 0 issues
    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
    expect(ossOut).toContain("0 issues");
  });

  it("2. Cold-start discovery E2E (Local Direct-Engine & Remote HTTP): help texts, invalid-ref att_, default Markdown ## Attachments (2), continuation window omission & --out byte match", async () => {
    // 2a. Subcommand helps & parseRefSyntax invalid-ref messages include att_ / attachment guidance
    const writeHelp = await runCli(["write", "--help"]);
    expect(writeHelp.exitCode).toBe(0);
    expect(writeHelp.stdout).toContain("--attach");
    expect(writeHelp.stdout).toContain("--attach-caption");
    expect(writeHelp.stdout).toContain("Binds to the new entry at write time.");

    const showHelp = await runCli(["show", "--help"]);
    expect(showHelp.exitCode).toBe(0);
    expect(showHelp.stdout).toContain("att_");
    expect(showHelp.stdout).toContain("--out saves bytes");

    const searchHelp = await runCli(["search", "--help"]);
    expect(searchHelp.exitCode).toBe(0);
    expect(searchHelp.stdout).toContain(
      "Search includes attachment filenames and captions",
    );

    const lsHelp = await runCli(["ls", "--help"]);
    expect(lsHelp.exitCode).toBe(0);
    expect(lsHelp.stdout).toContain("legacy Drive files");

    expect(() => parseRefSyntax("bad_ref_xyz")).toThrow(/att_/);
    expect(() => parseRefSyntax("bad ref with spaces")).toThrow(/att_/);

    // Prepare 2 Chinese + special-character attachment files
    const fixturesDir = makeTempDir("meru-v091-files-");
    const htmlFilename = "方案_v1.html";
    const htmlBytes = Buffer.from(
      "<!doctype html><html><body><h1>最终方案 v1</h1><p>架构验收报告</p></body></html>\n",
      "utf8",
    );
    const htmlFilePath = path.join(fixturesDir, htmlFilename);
    fs.writeFileSync(htmlFilePath, htmlBytes);

    const mdFilename = "规范 [draft] `v2`.md";
    const mdBytes = Buffer.from(
      "# 规范草案\n\n- 段落 1\n- 段落 2\n",
      "utf8",
    );
    const mdFilePath = path.join(fixturesDir, mdFilename);
    fs.writeFileSync(mdFilePath, mdBytes);

    const caption1 = "架构评审 HTML 报告\n第二行补充 [重点] | `check` <tag>";
    const caption2 = "规范草案说明\r\n含反斜杠 \\ 和管道 | 与尖括号 <ok>";

    // Long body (> DEFAULT_SHOW_LIMIT = 3500 chars) so default `show` paginates cleanly
    const longBody = Array.from(
      { length: 65 },
      (_, idx) =>
        `Paragraph ${idx + 1}: Long architectural rationale ensuring default show window paginates cleanly with nextCursor.`,
    ).join("\n\n");
    expect(longBody.length).toBeGreaterThan(4500);

    const verifySurfaceRoundTrip = async (
      label: "local" | "remote",
      cliBaseArgs: string[],
      cliEnv: Record<string, string | undefined>,
    ) => {
      // Invalid ref via CLI show returns att_ guidance
      const badRef = await runCli([...cliBaseArgs, "show", "bad_ref_xyz"], cliEnv);
      expect(badRef.exitCode).not.toBe(0);
      expect(`${badRef.stdout}\n${badRef.stderr}`).toContain("att_");

      // Write entry with long body + 2 Chinese/special-char attachments
      const writeRes = await runCli(
        [
          ...cliBaseArgs,
          "write",
          "--in",
          "/",
          "--kind",
          "decision",
          "--title",
          `Cold-start attachment discovery (${label})`,
          "--body",
          longBody,
          "--attach",
          htmlFilePath,
          "--attach-caption",
          caption1,
          "--attach",
          mdFilePath,
          "--attach-caption",
          caption2,
          "--json",
        ],
        cliEnv,
      );
      expect(writeRes.exitCode, writeRes.stderr).toBe(0);
      const writeJson = JSON.parse(writeRes.stdout) as {
        record?: { id: string };
        id?: string;
        attachments?: Array<{ id: string; filename: string }>;
      };
      const recId = writeJson.record?.id ?? writeJson.id!;
      expect(recId).toMatch(/^rec_/);

      // Fetch attachment IDs + nextCursor from JSON first, and also verify default Markdown `show <rec_id>` (NO --json)
      const showJsonRes = await runCli(
        [...cliBaseArgs, "show", recId, "--json"],
        cliEnv,
      );
      expect(showJsonRes.exitCode, showJsonRes.stderr).toBe(0);
      const showJson = JSON.parse(showJsonRes.stdout) as {
        attachments?: Array<{ id: string; filename: string }>;
        window: { nextCursor: string | null };
      };
      expect(showJson.attachments).toHaveLength(2);
      const att1 = showJson.attachments![0]!;
      const att2 = showJson.attachments![1]!;
      expect(att1.id).toMatch(/^att_/);
      expect(att2.id).toMatch(/^att_/);

      // Default `meru-mind show <rec_id>` (Markdown, NO --json) MUST render `## Attachments (2)`
      const showMd = await runCli([...cliBaseArgs, "show", recId], cliEnv);
      expect(showMd.exitCode, showMd.stderr).toBe(0);
      expect(showMd.stdout).toContain("## Attachments (2)");
      expect(showMd.stdout).toContain(`\`${att1.id}\``);
      expect(showMd.stdout).toContain(`\`${att2.id}\``);
      expect(showMd.stdout).toContain(`\`${htmlFilename}\``);
      // Filename containing backticks must be safely double-backtick fenced
      expect(showMd.stdout).toContain("``规范 [draft] `v2`.md``");
      // Captions must be collapsed to single lines with special Markdown chars escaped
      const attLines = showMd.stdout
        .split("\n")
        .filter((l) => l.startsWith(`- \`${att1.id}\``) || l.startsWith(`- \`${att2.id}\``));
      expect(attLines).toHaveLength(2);
      expect(attLines[0]).toContain("架构评审 HTML 报告 第二行补充");
      expect(attLines[0]).toContain("\\[重点\\]");
      expect(attLines[0]).toContain("\\|");
      expect(attLines[0]).toContain("\\`check\\`");
      expect(attLines[0]).toContain("\\<tag\\>");
      expect(attLines[0]).toMatch(/\(\d+(?:\.\d+)? (?:B|KB)\)/);
      expect(attLines[1]).toContain("规范草案说明 含反斜杠 \\\\ 和管道 \\| 与尖括号 \\<ok\\>");

      // Verify paginated continuation window omits `## Attachments`
      expect(showJson.window.nextCursor).toBeTruthy();

      const contMd = await runCli(
        [
          ...cliBaseArgs,
          "show",
          recId,
          "--cursor",
          showJson.window.nextCursor!,
        ],
        cliEnv,
      );
      expect(contMd.exitCode, contMd.stderr).toBe(0);
      expect(contMd.stdout).toContain("(continuation");
      expect(contMd.stdout).not.toContain("## Attachments");

      // Download both attachments via `show <att_id> --out <tmpDest>` and verify exact byte-for-byte match
      const outDir = makeTempDir(`meru-v091-dl-${label}-`);
      const out1 = path.join(outDir, "downloaded-1.html");
      const out2 = path.join(outDir, "downloaded-2.md");
      const dl1 = await runCli(
        [...cliBaseArgs, "show", att1.id, "--out", out1],
        cliEnv,
      );
      expect(dl1.exitCode, dl1.stderr).toBe(0);
      expect(fs.readFileSync(out1).equals(htmlBytes)).toBe(true);

      const dl2 = await runCli(
        [...cliBaseArgs, "show", att2.id, "--out", out2],
        cliEnv,
      );
      expect(dl2.exitCode, dl2.stderr).toBe(0);
      expect(fs.readFileSync(out2).equals(mdBytes)).toBe(true);
    };

    // 2b. Local direct-engine mode
    const localHome = makeTempDir("meru-v091-local-e2e-");
    const initLocal = await runCli([
      "--home",
      localHome,
      "admin",
      "init",
      "--org",
      "LocalE2E",
      "--policy",
      "open",
    ]);
    expect(initLocal.exitCode, initLocal.stderr).toBe(0);
    await verifySurfaceRoundTrip("local", ["--home", localHome], {});

    // 2c. Remote HTTP mode
    const remoteHome = makeTempDir("meru-v091-remote-e2e-");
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
    const tok = srv.createToken({
      actorId: "e2e-remote-agent",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    await verifySurfaceRoundTrip("remote", [], {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: tok.token,
    });
  });

  it("3. Unified attachmentCount across ls, search (all stages), realm brief, object brief, show --history/--context, /v1/entry/:id/chain + redaction, cross-realm isolation, seabed & O(1) batch guard", async () => {
    const homeDir = makeTempDir("meru-v091-counts-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const orgId = srv.orgId;
    engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId,
      policy: "tree",
    });
    expect(engine.db.getOrg(orgId)?.policy).toBe("tree");
    const rootRealm = engine.db.getRealmByPath(orgId, "/")!;
    const alphaRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha Team",
    });
    const alphaSubRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: alphaRealm.id,
      slug: "sub",
      name: "Alpha Sub",
    });
    const betaRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta Sibling",
    });

    const svcObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      targetRealmRef: "/alpha",
      kind: "service",
      name: "payments-api",
    });

    const alphaAgentTok = srv.createToken({
      actorId: "alpha-agent",
      actorKind: "agent",
      boundRealmId: alphaRealm.id,
      writeScope: "subtree",
    });
    const alphaHumanTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
    });
    const betaAgentTok = srv.createToken({
      actorId: "beta-agent",
      actorKind: "agent",
      boundRealmId: betaRealm.id,
    });

    // Helper to write a record over HTTP with optional attachments
    const writeWithAttachments = async (opts: {
      token: string;
      inRealm: string;
      kind: "decision" | "finding" | "proposal";
      title: string;
      body: string;
      about?: string[];
      supersedes?: string[];
      files?: Array<{ filename: string; content: string; caption: string }>;
    }): Promise<string> => {
      const attachments: Array<{ uploadId: string; caption: string }> = [];
      for (const f of opts.files ?? []) {
        const uploadId = await uploadAttachmentHttp({
          srvUrl: srv.url,
          token: opts.token,
          filename: f.filename,
          mime: "text/plain",
          content: f.content,
        });
        attachments.push({ uploadId, caption: f.caption });
      }
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: opts.inRealm,
          kind: opts.kind,
          title: opts.title,
          body: opts.body,
          about: opts.about ?? ["service:payments-api"],
          ...(opts.supersedes ? { supersedes: opts.supersedes } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const data = (await res.json()) as { record: { id: string } };
      return data.record.id;
    };

    // Record A (decision, 2 attachments) -> superseded by Record B (decision, 0 attachments)
    const recA = await writeWithAttachments({
      token: alphaAgentTok.token,
      inRealm: "/alpha",
      kind: "decision",
      title: "Payments sentinel quota v1",
      body: "v091sharedsentinel: initial payments quota with 2 exhibits.",
      files: [
        {
          filename: "exhibit-a1.txt",
          content: "exhibit a1 bytes",
          caption: "first exhibit for A",
        },
        {
          filename: "exhibit-a2.txt",
          content: "exhibit a2 bytes",
          caption: "second exhibit for A",
        },
      ],
    });

    const recB = await writeWithAttachments({
      token: alphaAgentTok.token,
      inRealm: "/alpha",
      kind: "decision",
      title: "Payments sentinel quota v2",
      body: "v091sharedsentinel: updated payments quota superseding v1 without new files.",
      supersedes: [recA],
    });

    // Record C (active decision, 1 attachment)
    const recC = await writeWithAttachments({
      token: alphaAgentTok.token,
      inRealm: "/alpha",
      kind: "decision",
      title: "Payments sentinel circuit breaker",
      body: "v091sharedsentinel: active decision carrying 1 diagram attachment.",
      files: [
        {
          filename: "breaker_spec.txt",
          content: "breaker spec bytes",
          caption: "circuit breaker diagram spec",
        },
      ],
    });

    // Record D (active finding, 0 attachments)
    const recD = await writeWithAttachments({
      token: alphaAgentTok.token,
      inRealm: "/alpha",
      kind: "finding",
      title: "Payments sentinel latency note",
      body: "v091sharedsentinel: plain finding with zero attachments.",
    });

    // Proposal P (active proposal, 1 attachment)
    const recP = await writeWithAttachments({
      token: alphaAgentTok.token,
      inRealm: "/alpha",
      kind: "proposal",
      title: "Payments sentinel burst proposal",
      body: "v091sharedsentinel: proposal with 1 benchmark attachment.",
      files: [
        {
          filename: "burst-bench.txt",
          content: "burst bench bytes",
          caption: "burst benchmark table",
        },
      ],
    });

    // Seabed entry in /alpha/sub with 1 attachment
    const seaUploadId = await uploadAttachmentHttp({
      srvUrl: srv.url,
      token: alphaAgentTok.token,
      filename: "sub-seabed-log.txt",
      mime: "text/plain",
      content: "sub seabed raw trace",
    });
    const rawRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaAgentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha/sub",
        kind: "artifact",
        text: "v091seabedsentinel: child realm seabed evidence with 1 attachment.",
        attachments: [
          { uploadId: seaUploadId, caption: "raw sub-realm evidence trace" },
        ],
      }),
    });
    expect(rawRes.status, await rawRes.clone().text()).toBe(200);
    const seaId = ((await rawRes.json()) as { id: string }).id;
    expect(seaId).toMatch(/^sea_/);

    // 3a. `ls` (JSON & Markdown)
    const lsHist = await engine.sea.ls({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
      history: true,
    });
    const lsById = new Map(lsHist.items.map((i) => [i.id, i]));
    expect(lsById.get(recA)?.attachmentCount).toBe(2);
    expect("attachmentCount" in lsById.get(recB)!).toBe(false);
    expect(lsById.get(recC)?.attachmentCount).toBe(1);
    expect("attachmentCount" in lsById.get(recD)!).toBe(false);
    expect(lsById.get(recP)?.attachmentCount).toBe(1);

    const lineForId = (md: string, id: string): string => {
      const found = md
        .split("\n")
        .find((l) => l.startsWith("- ") && l.includes(`\`${id}\``) && !l.includes(`head:\`${id}\``));
      expect(found, `Expected markdown line for ${id} in:\n${md}`).toBeDefined();
      return found!;
    };

    const lsMd = formatLsMarkdown(lsHist);
    expect(lineForId(lsMd, recA)).toContain("[2 attachments]");
    expect(lineForId(lsMd, recB)).not.toMatch(/\[\d+ attachments?\]/);
    expect(lineForId(lsMd, recC)).toContain("[1 attachment]");
    expect(lineForId(lsMd, recD)).not.toMatch(/\[\d+ attachments?\]/);

    // 3b. `search` across ALL stages: FTS, exact-ID, filter-only (JSON & Markdown)
    const searchFts = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "v091sharedsentinel",
      history: true,
    });
    const ftsById = new Map(searchFts.items.map((i) => [i.id, i]));
    expect(ftsById.get(recA)?.attachmentCount).toBe(2);
    expect("attachmentCount" in ftsById.get(recB)!).toBe(false);
    expect(ftsById.get(recC)?.attachmentCount).toBe(1);
    expect("attachmentCount" in ftsById.get(recD)!).toBe(false);
    const ftsMd = formatSearchMarkdown(searchFts);
    expect(lineForId(ftsMd, recA)).toContain("[2 attachments]");
    expect(lineForId(ftsMd, recC)).toContain("[1 attachment]");
    expect(lineForId(ftsMd, recB)).not.toMatch(/\[\d+ attachments?\]/);
    expect(lineForId(ftsMd, recD)).not.toMatch(/\[\d+ attachments?\]/);

    // Stage 1: Exact-ID lookup (`recall({ id })`) — JSON & Markdown
    const recallExactC = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      id: recC,
    });
    expect(recallExactC.items).toHaveLength(1);
    expect(recallExactC.items[0]?.id).toBe(recC);
    expect(recallExactC.items[0]?.attachmentCount).toBe(1);
    expect(formatRecallMarkdown(recallExactC)).toContain("[1 attachment]");

    const recallExactA = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      id: recA,
    });
    expect(recallExactA.items).toHaveLength(1);
    expect(recallExactA.items[0]?.attachmentCount).toBe(2);
    expect(formatRecallMarkdown(recallExactA)).toContain("[2 attachments]");

    const recallExactB = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      id: recB,
    });
    expect(recallExactB.items).toHaveLength(1);
    expect("attachmentCount" in recallExactB.items[0]!).toBe(false);
    expect(formatRecallMarkdown(recallExactB)).not.toMatch(/\[\d+ attachments?\]/);

    // Attachment-filename & caption FTS search finds owning entry with attachmentCount
    const searchByAttachmentName = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "breaker_spec",
    });
    expect(searchByAttachmentName.items.find((i) => i.id === recC)?.attachmentCount).toBe(1);
    expect(lineForId(formatSearchMarkdown(searchByAttachmentName), recC)).toContain("[1 attachment]");

    const searchByAttachmentCaption = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "circuit breaker diagram spec",
    });
    expect(searchByAttachmentCaption.items.find((i) => i.id === recC)?.attachmentCount).toBe(1);

    // Stage 2: Filter-only stage (`recall({ recordKinds: ["decision"], includeHistory: true })`)
    const recallFilterOnly = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      recordKinds: ["decision"],
      includeHistory: true,
    });
    const filterById = new Map(recallFilterOnly.items.map((i) => [i.id, i]));
    expect(filterById.get(recA)?.attachmentCount).toBe(2);
    expect("attachmentCount" in filterById.get(recB)!).toBe(false);
    expect(filterById.get(recC)?.attachmentCount).toBe(1);
    const filterMd = formatRecallMarkdown(recallFilterOnly);
    expect(lineForId(filterMd, recA)).toContain("[2 attachments]");
    expect(lineForId(filterMd, recC)).toContain("[1 attachment]");
    expect(lineForId(filterMd, recB)).not.toMatch(/\[\d+ attachments?\]/);

    // 3c. `show /alpha` realm brief (JSON & Markdown)
    const realmShow = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
    });
    expect(realmShow.refType).toBe("realm");
    if (realmShow.refType === "realm") {
      const decById = new Map(
        realmShow.brief.upperLedger.activeDecisions.items.map((r) => [r.id, r]),
      );
      expect(decById.get(recC)?.attachmentCount).toBe(1);
      expect("attachmentCount" in decById.get(recB)!).toBe(false);
      const propById = new Map(
        realmShow.brief.upperLedger.recentProposals.items.map((r) => [r.id, r]),
      );
      expect(propById.get(recP)?.attachmentCount).toBe(1);

      const briefMd = formatBriefMarkdown(realmShow.brief);
      expect(lineForId(briefMd, recC)).toContain("[1 attachment]");
      expect(lineForId(briefMd, recP)).toContain("[1 attachment]");
      expect(lineForId(briefMd, recB)).not.toMatch(/\[\d+ attachments?\]/);
      expect(lineForId(briefMd, recD)).not.toMatch(/\[\d+ attachments?\]/);
    }

    // 3d. `show service:payments-api` object brief (JSON & Markdown)
    const objShow = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: `service:${svcObj.name}`,
    });
    expect(objShow.refType).toBe("object");
    if (objShow.refType === "object") {
      const objDecById = new Map(
        objShow.card.activeDecisions.items.map((r) => [r.id, r]),
      );
      expect(objDecById.get(recC)?.attachmentCount).toBe(1);
      expect("attachmentCount" in objDecById.get(recB)!).toBe(false);
      expect(
        objShow.card.recentProposals.items.find((r) => r.id === recP)
          ?.attachmentCount,
      ).toBe(1);
      expect(
        "attachmentCount" in
          objShow.card.recentFindings.items.find((r) => r.id === recD)!,
      ).toBe(false);

      const objMd = formatShowMarkdown(objShow);
      expect(lineForId(objMd, recC)).toContain("[1 attachment]");
      expect(lineForId(objMd, recP)).toContain("[1 attachment]");
      expect(lineForId(objMd, recB)).not.toMatch(/\[\d+ attachments?\]/);
      expect(lineForId(objMd, recD)).not.toMatch(/\[\d+ attachments?\]/);
    }

    // 3e. `show B --history` (CLI Markdown, CLI JSON, HTTP MCP `mind_show`), `show B --context 5`, and `GET /v1/entry/<recB>/chain`
    const cliEnvAlpha = {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: alphaAgentTok.token,
    };
    const showBHistMd = await runCli(
      ["show", recB, "--history"],
      cliEnvAlpha,
    );
    expect(showBHistMd.exitCode, showBHistMd.stderr).toBe(0);
    expect(showBHistMd.stdout).toMatch(
      new RegExp(`${recA}[^\\n]*\\[2 attachments\\]`),
    );
    expect(showBHistMd.stdout).not.toMatch(
      new RegExp(`- \`${recB}\`[^\\n]*attachment`),
    );

    const showBHistJson = await runCli(
      ["show", recB, "--history", "--json"],
      cliEnvAlpha,
    );
    expect(showBHistJson.exitCode, showBHistJson.stderr).toBe(0);
    const parsedBHist = JSON.parse(showBHistJson.stdout) as {
      history: {
        nodes: Array<{ id: string; attachmentCount?: number }>;
      };
    };
    const histNodeA = parsedBHist.history.nodes.find((n) => n.id === recA)!;
    const histNodeB = parsedBHist.history.nodes.find((n) => n.id === recB)!;
    expect(histNodeA.attachmentCount).toBe(2);
    expect("attachmentCount" in histNodeB).toBe(false);

    // `show B --context 5`
    const showBCtx = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: recB,
      context: 5,
    });
    expect(showBCtx.refType).toBe("entry");
    if (showBCtx.refType === "entry") {
      const ctxNodeA = showBCtx.context?.supersedeChain.find(
        (n) => n.id === recA,
      );
      const ctxNodeB = showBCtx.context?.supersedeChain.find(
        (n) => n.id === recB,
      );
      expect(ctxNodeA?.attachmentCount).toBe(2);
      expect("attachmentCount" in ctxNodeB!).toBe(false);
    }

    // MCP `mind_show` with history: true
    const mcpShowB = await callHttpMcpTool({
      srvUrl: srv.url,
      token: alphaAgentTok.token,
      name: "mind_show",
      args: { ref: recB, history: true },
    });
    expect(mcpShowB.isError).toBe(false);
    const mcpHistNodes = (
      mcpShowB.payload.history as {
        nodes: Array<{ id: string; attachmentCount?: number }>;
      }
    ).nodes;
    expect(mcpHistNodes.find((n) => n.id === recA)?.attachmentCount).toBe(2);
    expect(
      "attachmentCount" in mcpHistNodes.find((n) => n.id === recB)!,
    ).toBe(false);

    // HTTP `GET /v1/entry/<recB>/chain`
    const chainRes = await fetch(`${srv.url}/v1/entry/${recB}/chain`, {
      headers: { Authorization: `Bearer ${alphaAgentTok.token}` },
    });
    expect(chainRes.status).toBe(200);
    const chainJson = (await chainRes.json()) as {
      nodes: Array<{ id: string; attachmentCount?: number }>;
    };
    expect(chainJson.nodes.find((n) => n.id === recA)?.attachmentCount).toBe(2);
    expect(
      "attachmentCount" in chainJson.nodes.find((n) => n.id === recB)!,
    ).toBe(false);

    // 3f. Seabed (`sea_`) entry with attachment: gated strictly by `includeDescendantSeabed`
    const lsNoDive = await engine.sea.ls({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
      includeDescendantSeabed: false,
    });
    expect(lsNoDive.items.some((i) => i.id === seaId)).toBe(false);

    const searchNoDive = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "v091seabedsentinel",
      includeDescendantSeabed: false,
    });
    expect(searchNoDive.items.some((i) => i.id === seaId)).toBe(false);

    const lsWithDive = await engine.sea.ls({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha/sub",
      includeDescendantSeabed: true,
    });
    const seaLsItem = lsWithDive.items.find((i) => i.id === seaId);
    expect(seaLsItem?.attachmentCount).toBe(1);
    expect(formatLsMarkdown(lsWithDive)).toMatch(
      new RegExp(`${seaId}[^\\n]*\\[1 attachment\\]`),
    );

    const searchWithDive = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "v091seabedsentinel",
      includeDescendantSeabed: true,
    });
    const seaSearchItem = searchWithDive.items.find((i) => i.id === seaId);
    expect(seaSearchItem?.attachmentCount).toBe(1);
    expect(formatSearchMarkdown(searchWithDive)).toMatch(
      new RegExp(`${seaId}[^\\n]*\\[1 attachment\\]`),
    );

    // 3g. Cross-realm unauthorized viewer (`/beta` in tree mode) NEVER sees A, C, or seaId attachmentCount
    const betaLs = await engine.sea.ls({
      actor: agentBot,
      viewerRealmId: betaRealm.id,
      history: true,
      includeDescendantSeabed: true,
    });
    expect(betaLs.items.some((i) => i.id === recA || i.id === recC || i.id === seaId)).toBe(
      false,
    );
    const betaSearch = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: betaRealm.id,
      query: "v091sharedsentinel",
      history: true,
      includeDescendantSeabed: true,
    });
    expect(betaSearch.items).toHaveLength(0);

    const betaExactRecall = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: betaRealm.id,
      id: recC,
    });
    expect(betaExactRecall.items).toHaveLength(0);

    const betaChainRes = await fetch(`${srv.url}/v1/entry/${recB}/chain`, {
      headers: { Authorization: `Bearer ${betaAgentTok.token}` },
    });
    expect(betaChainRes.status).toBe(404);

    // 3h. Redaction: `redact A` removes `attachmentCount` immediately across ls, search, show --history, and /chain
    const redactRes = await fetch(`${srv.url}/v1/redact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryId: recA,
        reason: "v0.9.1 redaction attachmentCount purge verification",
      }),
    });
    expect(redactRes.status, await redactRes.clone().text()).toBe(200);

    const lsAfterRedact = await engine.sea.ls({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
      history: true,
    });
    const lsAAfter = lsAfterRedact.items.find((i) => i.id === recA);
    expect(lsAAfter?.attachmentCount).toBeUndefined();
    expect(lsAAfter ? "attachmentCount" in lsAAfter : false).toBe(false);

    const recallAfterRedact = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      id: recA,
    });
    for (const hit of recallAfterRedact.items) {
      if (hit.id === recA) {
        expect("attachmentCount" in hit).toBe(false);
      }
    }

    const searchAfterRedact = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "v091sharedsentinel",
      history: true,
    });
    for (const hit of searchAfterRedact.items) {
      if (hit.id === recA) {
        expect("attachmentCount" in hit).toBe(false);
      }
    }

    const showBHistAfter = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: recB,
      history: true,
    });
    expect(showBHistAfter.refType).toBe("entry");
    if (showBHistAfter.refType === "entry") {
      const nodeAAfter = showBHistAfter.history?.nodes.find(
        (n) => n.id === recA,
      );
      expect(nodeAAfter).toBeDefined();
      expect("attachmentCount" in nodeAAfter!).toBe(false);
      expect(formatShowMarkdown(showBHistAfter)).not.toMatch(
        new RegExp(`${recA}[^\\n]*attachment`),
      );
    }

    const chainAfterRes = await fetch(`${srv.url}/v1/entry/${recB}/chain`, {
      headers: { Authorization: `Bearer ${alphaAgentTok.token}` },
    });
    expect(chainAfterRes.status).toBe(200);
    const chainAfterJson = (await chainAfterRes.json()) as {
      nodes: Array<{ id: string; attachmentCount?: number }>;
    };
    const chainNodeAAfter = chainAfterJson.nodes.find((n) => n.id === recA);
    expect(chainNodeAAfter).toBeDefined();
    expect("attachmentCount" in chainNodeAAfter!).toBe(false);

    // 3i. O(1) batch query guard: listing & searching 25 attachment-bearing entries uses batched queries (not 25 N+1 queries)
    const batchRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "batch-guard",
      name: "Batch Guard",
    });
    const batchTok = srv.createToken({
      actorId: "batch-agent",
      actorKind: "agent",
      boundRealmId: batchRealm.id,
    });

    for (let i = 0; i < 25; i++) {
      // Upload 1 attachment and bind immediately (keeping unconsumed quota at 0/20!)
      await writeWithAttachments({
        token: batchTok.token,
        inRealm: "/batch-guard",
        kind: "finding",
        title: `Batch attachment item ${i + 1}`,
        body: `v091batchsentinel entry number ${i + 1} with 1 attachment.`,
        about: ["none"],
        files: [
          {
            filename: `batch-${i + 1}.txt`,
            content: `batch payload ${i + 1}`,
            caption: `batch attachment caption ${i + 1}`,
          },
        ],
      });
    }

    const countSpy = vi.spyOn(engine.db, "countActiveAttachmentsByEntryIds");
    const listBlobSingleSpy = vi.spyOn(engine.db, "listEntryBlobsByEntryId");
    const listBlobsBatchSpy = vi.spyOn(engine.db, "listEntryBlobsByEntryIds");
    try {
      const batchLs = await engine.sea.ls({
        actor: agentBot,
        viewerRealmId: batchRealm.id,
        ref: "/batch-guard",
        limit: 50,
      });
      expect(batchLs.items).toHaveLength(25);
      expect(batchLs.items.every((it) => it.attachmentCount === 1)).toBe(true);
      expect(countSpy).toHaveBeenCalledTimes(1);
      expect(countSpy.mock.calls[0]![1]).toHaveLength(25);
      expect(listBlobSingleSpy).not.toHaveBeenCalled();
      expect(listBlobsBatchSpy).not.toHaveBeenCalled();

      countSpy.mockClear();
      listBlobSingleSpy.mockClear();
      listBlobsBatchSpy.mockClear();

      const batchSearch = await engine.sea.search({
        actor: agentBot,
        viewerRealmId: batchRealm.id,
        query: "v091batchsentinel",
        limit: 50,
      });
      expect(batchSearch.items).toHaveLength(25);
      expect(batchSearch.items.every((it) => it.attachmentCount === 1)).toBe(
        true,
      );
      // Search either reuses preloaded attachment rows (0 calls) or executes a single batched count query (1 call) — NEVER 25 N+1 calls!
      expect(countSpy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(listBlobSingleSpy).not.toHaveBeenCalled();
      expect(listBlobsBatchSpy.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      countSpy.mockRestore();
      listBlobSingleSpy.mockRestore();
      listBlobsBatchSpy.mockRestore();
    }
  });

  it("4. Studio static hygiene, Inspector Attachments section & linear SVG paperclip badges regression gate", async () => {
    // 4a. Generated UI assets in sync
    const { stdout: uiSyncOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiSyncOut).toContain("in sync");

    // 4b. Valid JS syntax
    expect(
      () => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, "")),
    ).not.toThrow();

    // 4c. Required v0.9.1 Studio JS & CSS markers
    for (const marker of [
      "inspector-attachments",
      "buildAttachmentCountBadge",
      "attachment-count-badge",
      "paperclip",
      "attachmentsCountTooltip",
      "att-count-badge",
      "att-count-num",
      "search-result-meta-wrap",
    ]) {
      expect(DEFAULT_SHELL_JS, `DEFAULT_SHELL_JS missing ${marker}`).toContain(
        marker,
      );
    }
    for (const cssMarker of [
      ".att-count-badge",
      ".att-count-num",
      ".search-result-meta-wrap",
      ".reader-attachments-strip.is-inspector",
    ]) {
      expect(
        DEFAULT_SHELL_CSS,
        `DEFAULT_SHELL_CSS missing ${cssMarker}`,
      ).toContain(cssMarker);
    }

    // 4d. Security & UI hygiene gates: zero dangerous sinks, zero direct /v1/* fetch, zero native <select>, zero emojis, zero allow-same-origin
    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/fetch\s*\([^)]*\/v1\//);
    expect(DEFAULT_SHELL_JS).not.toMatch(
      /createElement\s*\(\s*["']select["']\s*\)/,
    );
    expect(DEFAULT_SHELL_JS).not.toMatch(
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u,
    );
    expect(DEFAULT_SHELL_CSS).not.toMatch(
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u,
    );
    expect(DEFAULT_SHELL_JS).not.toContain("allow-same-origin");
    expect(CLIENT_JS_SOURCE).not.toContain("allow-same-origin");

    // 4e. Badge rendering never eagerly fetches attachment tickets
    const badgeFnMatch =
      /function buildAttachmentCountBadge\([\s\S]*?\n\}/.exec(DEFAULT_SHELL_JS);
    expect(badgeFnMatch).not.toBeNull();
    expect(badgeFnMatch![0]).not.toContain("attachments.ticket");
    expect(badgeFnMatch![0]).not.toContain("fetch");
  });

  it("5. Round-1 QA P1/P2 regressions: Studio DOM & chain refresh/failure, brief recentMessages, clipped fenced code block, secret --context & DB-injected blob isolation, hostile attachment Markdown/bidi, thingId & vector-only stages", async () => {
    // ---- Helpers for Studio VM functional testing ----
    function extractBlock(source: string, marker: string): string {
      const start = source.indexOf(marker);
      if (start === -1) throw new Error(`Marker not found: ${marker}`);
      let searchFrom = start + marker.length;
      if (marker.endsWith("(")) {
        let pDepth = 1;
        for (let i = searchFrom; i < source.length; i += 1) {
          const ch = source[i]!;
          if (ch === "(") pDepth += 1;
          else if (ch === ")") {
            pDepth -= 1;
            if (pDepth === 0) {
              searchFrom = i + 1;
              break;
            }
          }
        }
      }
      const braceStart = source.indexOf("{", searchFrom);
      if (braceStart === -1) throw new Error(`Opening brace not found: ${marker}`);
      let depth = 0;
      let inSingle = false;
      let inDouble = false;
      let inTemplate = false;
      let inLineComment = false;
      let inBlockComment = false;
      let escaped = false;
      for (let i = braceStart; i < source.length; i += 1) {
        const ch = source[i]!;
        const next = source[i + 1] ?? "";
        if (inLineComment) {
          if (ch === "\n") inLineComment = false;
          continue;
        }
        if (inBlockComment) {
          if (ch === "*" && next === "/") {
            inBlockComment = false;
            i += 1;
          }
          continue;
        }
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
          escaped = true;
          continue;
        }
        if (!inSingle && !inDouble && !inTemplate) {
          if (ch === "/" && next === "/") {
            inLineComment = true;
            i += 1;
            continue;
          }
          if (ch === "/" && next === "*") {
            inBlockComment = true;
            i += 1;
            continue;
          }
        }
        if (!inDouble && !inTemplate && ch === "'") {
          inSingle = !inSingle;
          continue;
        }
        if (!inSingle && !inTemplate && ch === '"') {
          inDouble = !inDouble;
          continue;
        }
        if (!inSingle && !inDouble && ch === "`") {
          inTemplate = !inTemplate;
          continue;
        }
        if (inSingle || inDouble || inTemplate) continue;
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) return source.slice(start, i + 1);
        }
      }
      throw new Error(`Unclosed block: ${marker}`);
    }

    interface MiniEl {
      tagName: string;
      className: string;
      type: string;
      title: string;
      disabled: boolean;
      hidden: boolean;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      childNodes: MiniEl[];
      parentElement: MiniEl | null;
      _text: string;
      textContent: string;
      readonly childElementCount: number;
      appendChild: (child: MiniEl) => MiniEl;
      removeChild: (child: MiniEl) => MiniEl;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      addEventListener: (_ev: string, _fn: unknown) => void;
      querySelector: (sel: string) => MiniEl | null;
      querySelectorAll: (sel: string) => MiniEl[];
    }

    function createMiniDom() {
      const toCamel = (k: string) =>
        k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      const matchesToken = (el: MiniEl, token: string): boolean => {
        const attrRe = /\[([^=\]]+)(?:="([^"]*)")?\]/g;
        const attrs: Array<{ key: string; val?: string }> = [];
        const base = token.replace(attrRe, (_, k: string, v?: string) => {
          attrs.push({ key: k, val: v });
          return "";
        });
        if (base) {
          if (base.startsWith(".")) {
            const classes = base.slice(1).split(".").filter(Boolean);
            const elClasses = el.className.split(/\s+/).filter(Boolean);
            for (const c of classes) {
              if (!elClasses.includes(c)) return false;
            }
          } else if (base !== "*" && el.tagName.toLowerCase() !== base.toLowerCase()) {
            return false;
          }
        }
        for (const a of attrs) {
          const actual = a.key.startsWith("data-")
            ? (el.dataset[toCamel(a.key.slice(5))] ?? el.attrs[a.key])
            : el.attrs[a.key];
          if (a.val !== undefined) {
            if (actual !== a.val) return false;
          } else if (actual === undefined) {
            return false;
          }
        }
        return true;
      };
      const matchesSelector = (el: MiniEl, sel: string): boolean => {
        const parts = sel.trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0) return false;
        if (!matchesToken(el, parts[parts.length - 1]!)) return false;
        let cur = el.parentElement;
        for (let i = parts.length - 2; i >= 0; i -= 1) {
          let matched = false;
          while (cur) {
            if (matchesToken(cur, parts[i]!)) {
              matched = true;
              cur = cur.parentElement;
              break;
            }
            cur = cur.parentElement;
          }
          if (!matched) return false;
        }
        return true;
      };
      const makeEl = (tag: string): MiniEl => ({
        tagName: tag.toUpperCase(),
        className: "",
        type: "",
        title: "",
        disabled: false,
        hidden: false,
        dataset: {},
        attrs: {},
        childNodes: [],
        parentElement: null,
        _text: "",
        get textContent(): string {
          if (this.childNodes.length === 0) return this._text;
          return this._text + this.childNodes.map((c) => c.textContent).join("");
        },
        set textContent(v: string) {
          this._text = String(v ?? "");
          this.childNodes = [];
        },
        get childElementCount(): number {
          return this.childNodes.length;
        },
        appendChild(child: MiniEl): MiniEl {
          child.parentElement = this;
          this.childNodes.push(child);
          return child;
        },
        removeChild(child: MiniEl): MiniEl {
          const idx = this.childNodes.indexOf(child);
          if (idx >= 0) {
            this.childNodes.splice(idx, 1);
            child.parentElement = null;
          }
          return child;
        },
        setAttribute(k: string, v: string) {
          this.attrs[k] = String(v);
        },
        getAttribute(k: string) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k)
            ? this.attrs[k]!
            : null;
        },
        addEventListener() {},
        querySelector(sel: string): MiniEl | null {
          return this.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel: string): MiniEl[] {
          const out: MiniEl[] = [];
          const walk = (node: MiniEl) => {
            for (const c of node.childNodes) {
              if (matchesSelector(c, sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
      });
      const body = makeEl("body");
      const doc = {
        body,
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        querySelector: (sel: string) => body.querySelector(sel),
        querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      };
      return { doc, body, makeEl };
    }

    // ---- 5a. P1-1 Studio VM functional test: buildInspector DOM + WS/bg chain refresh + 503 failure clearing ----
    const { doc: miniDoc, body: miniBody, makeEl } = createMiniDom();
    const readerHost = makeEl("div");
    readerHost.dataset.ui = "center-doc-reader";
    const readerCanvas = makeEl("div");
    readerCanvas.className = "reader-canvas";
    readerCanvas.dataset.entryId = "rec_b";
    readerHost.appendChild(readerCanvas);
    miniBody.appendChild(readerHost);

    const openEntryB = {
      id: "rec_b",
      kind: "decision",
      sourceType: "record",
      status: "active",
      title: "Payments quota v2",
      body: "Unchanged successor body",
      snippet: "Unchanged successor body",
      realmPath: "/alpha",
      authorId: "worker-bot",
      occurredAt: "2026-12-09T00:00:00.000Z",
      createdAt: "2026-12-09T00:00:00.000Z",
      redactedAt: null,
      updatedAt: null,
      objectIds: [],
      objectRefs: [],
      resourceTags: [],
      refs: [],
      attachments: [
        {
          id: "att_b1",
          filename: "spec-v2.md",
          mime: "text/markdown",
          bytes: 512,
          caption: "Updated spec",
          previewMode: "markdown",
        },
        {
          id: "att_b2",
          filename: "diagram.png",
          mime: "image/png",
          bytes: 2048,
          caption: "Flow diagram",
          previewMode: "image",
        },
      ],
    };

    const initialChain = {
      currentHeadId: "rec_b",
      orphanSuperseded: false,
      nodes: [
        {
          id: "rec_a",
          kind: "decision",
          status: "superseded",
          title: "Payments quota v1",
          redactedAt: null,
          attachmentCount: 2,
        },
        {
          id: "rec_b",
          kind: "decision",
          status: "active",
          title: "Payments quota v2",
          redactedAt: null,
        },
      ],
    };
    const redactedPredChain = {
      currentHeadId: "rec_b",
      orphanSuperseded: false,
      nodes: [
        {
          id: "rec_a",
          kind: "decision",
          status: "retracted",
          title: "[REDACTED]",
          redactedAt: "2026-12-09T01:00:00.000Z",
        },
        {
          id: "rec_b",
          kind: "decision",
          status: "active",
          title: "Payments quota v2",
          redactedAt: null,
        },
      ],
    };

    let currentChainResp: unknown = initialChain;
    let shouldFailShow = false;
    let shouldFailBrief = false;
    let renderCalls = 0;
    let replaceSidebarCalls = 0;

    const vmState: Record<string, unknown> = {
      lang: "en",
      activeRealmPath: "/alpha",
      activeTab: "entries",
      unfiledTriageOpen: false,
      inspectorOpen: true,
      inspectorPinned: true,
      selectedObject: null,
      actorActivity: null,
      canvasSearch: { active: false },
      openEntry: { ...openEntryB },
      focusedEntry: { ...openEntryB },
      focusedEntryId: "rec_b",
      selectedChain: structuredClone(initialChain),
      attachmentLoadingIds: new Set<string>(),
      readerRevalidatingError: null,
      readerRevalidateSeq: 0,
      focusedRevalidateSeq: 0,
      focusedRevalGen: 0,
      selectRealmSeq: 0,
      bgRefreshSeq: 0,
      navEpoch: 0,
      foregroundRealmInFlight: 0,
      serverChangeGen: 1,
      readerSyncedChangeGen: 1,
      realmSyncedChangeGen: 1,
      pulseListSeq: 0,
      pumpPulseRefreshSeq: 0,
      whoami: { actorId: "alice", noPulse: true },
      railCliCommand: null,
      realms: [],
      realmCounts: {},
      realmObjects: [],
      brief: null,
    };

    const vmSandbox: Record<string, unknown> = {
      SVG_NS: "http://www.w3.org/2000/svg",
      OBJECT_TAG_CHIP_RE: /^[a-z][a-z0-9_-]*:[^\s]+$/i,
      CSS: { escape: (s: string) => String(s) },
      document: miniDoc,
      state: vmState,
      client: {
        brief: async () => {
          if (shouldFailBrief) {
            const err = new Error("Brief Service Unavailable") as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          return { refType: "realm", brief: null };
        },
        ls: async () => ({ objects: [], items: [] }),
        pulse: { list: async () => ({ pulses: [] }) },
        show: async () => {
          if (shouldFailShow) {
            const err = new Error("Service Unavailable") as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          return {
            refType: "entry",
            content: openEntryB.body,
            attachments: openEntryB.attachments,
            entry: {
              kind: "record",
              realmPath: "/alpha",
              objectIds: [],
              objectRefs: [],
              resourceTags: [],
              attachments: openEntryB.attachments,
              record: {
                id: openEntryB.id,
                kind: openEntryB.kind,
                status: openEntryB.status,
                title: openEntryB.title,
                authorId: openEntryB.authorId,
                occurredAt: openEntryB.occurredAt,
                createdAt: openEntryB.createdAt,
                redactedAt: null,
                updatedAt: null,
                refs: [],
              },
            },
          };
        },
        chain: async () => structuredClone(currentChainResp),
      },
      render: () => {
        renderCalls += 1;
      },
      renderWithNav: () => {
        renderCalls += 1;
      },
      replaceSidebarInPlace: () => {
        replaceSidebarCalls += 1;
      },
      closeReaderToList: () => {},
      closePopover: () => {},
      renderPopoverLayer: () => {},
      rectOf: () => ({ top: 0, left: 0, bottom: 0, right: 0 }),
      copyText: async () => {},
      openEntryInCenter: async () => {},
      selectObjectByRef: async () => {},
      openAttachmentByClick: async () => {},
      closeAttachmentPreviewIfStale: () => {},
      invalidateAttachmentPreview: () => {},
      startWorkspaceNavProgress: () => null,
      stopWorkspaceNavProgress: () => {},
      expandAncestorsForPath: () => {},
      advanceNavEpoch: () => {},
      cancelActiveTabInkAnim: () => {},
      invalidateSearchGeneration: () => {},
      resetRealmSearch: () => {},
      resetObjectStreamSearch: () => {},
      teardownStudioReader: () => {},
      loadRealmEntries: async () => ({ ok: true }),
      cacheObjectScopesFromBriefAndRealm: () => {},
      loadUnfiledEntries: async () => {},
      syncStudioSelfCursor: async () => {},
      applyPulsePayload: () => {},
      syncUrlFromState: () => {},
      normalizeTabParam: (t: string) => t,
      realmDisplayName: () => "Alpha",
      fmtNum: (n: number) => String(n),
      Date,
      Set,
      Map,
      Array,
      Number,
      String,
      Boolean,
      Object,
      JSON,
      Promise,
      Math,
    };

    const studioBundle = [
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB ="),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS ="),
      extractBlock(DEFAULT_SHELL_JS, "function kindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function statusMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function entryObjectLinkSignature("),
      extractBlock(DEFAULT_SHELL_JS, "function entryAttachmentsSignature("),
      extractBlock(DEFAULT_SHELL_JS, "function entryChainSignature("),
      extractBlock(DEFAULT_SHELL_JS, "function stripChainAttachmentCounts("),
      extractBlock(DEFAULT_SHELL_JS, "function formatBytes("),
      extractBlock(DEFAULT_SHELL_JS, "function iconForAttachment("),
      extractBlock(DEFAULT_SHELL_JS, "function buildAttachmentStrip("),
      extractBlock(DEFAULT_SHELL_JS, "function buildAttachmentCountBadge("),
      extractBlock(DEFAULT_SHELL_JS, "function formatStamp("),
      extractBlock(DEFAULT_SHELL_JS, "function formatAuthorName("),
      extractBlock(DEFAULT_SHELL_JS, "function makeIconBtn("),
      extractBlock(DEFAULT_SHELL_JS, "function buildPropList("),
      extractBlock(DEFAULT_SHELL_JS, "function buildInspector("),
      extractBlock(DEFAULT_SHELL_JS, "async function fetchFlatEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectRealm("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateFocusedEntryOnWsChange("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateOpenEntryOnWsChange("),
    ].join("\n\n");
    vm.runInNewContext(studioBundle, vmSandbox);

    const vmBuildInspector = vmSandbox.buildInspector as () => MiniEl;
    const vmRevalOpen = vmSandbox.revalidateOpenEntryOnWsChange as (id: string) => Promise<void>;
    const vmRevalFocused = vmSandbox.revalidateFocusedEntryOnWsChange as (id: string) => Promise<void>;
    const vmSelectRealm = vmSandbox.selectRealm as (
      realmPath: string,
      preferredTab?: string,
      opts?: Record<string, unknown>,
    ) => Promise<void>;

    // 5a-1: buildInspector attaches [data-ui="inspector-attachments"] when attachments exist, and renders predecessor badge in chain
    const inspWithAtt = vmBuildInspector();
    const attSec = inspWithAtt.querySelector('[data-ui="inspector-attachments"]');
    expect(attSec).not.toBeNull();
    expect(attSec!.querySelectorAll('[data-ui="attachment-chip"]')).toHaveLength(2);
    const initialChainBadges = inspWithAtt.querySelectorAll('[data-ui="attachment-count-badge"]');
    expect(initialChainBadges).toHaveLength(1);
    expect(initialChainBadges[0]!.dataset.count).toBe("2");

    // 5a-2: buildInspector omits [data-ui="inspector-attachments"] when 0 attachments or when redacted
    vmState.openEntry = { ...openEntryB, attachments: [] };
    expect(vmBuildInspector().querySelector('[data-ui="inspector-attachments"]')).toBeNull();
    vmState.openEntry = {
      ...openEntryB,
      status: "retracted",
      redactedAt: "2026-12-09T01:00:00.000Z",
    };
    expect(vmBuildInspector().querySelector('[data-ui="inspector-attachments"]')).toBeNull();

    // Restore openEntryB and test WS refresh when predecessor rec_a is redacted while open rec_b is unchanged
    vmState.openEntry = { ...openEntryB };
    vmState.focusedEntry = { ...openEntryB };
    vmState.selectedChain = structuredClone(initialChain);
    currentChainResp = redactedPredChain;
    renderCalls = 0;
    await vmRevalOpen("rec_b");
    expect(renderCalls).toBe(1);
    expect(
      (vmState.selectedChain as typeof redactedPredChain).nodes.find((n) => n.id === "rec_a")
        ?.status,
    ).toBe("retracted");
    expect(
      "attachmentCount" in
        (vmState.selectedChain as typeof redactedPredChain).nodes.find((n) => n.id === "rec_a")!,
    ).toBe(false);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);

    // 5a-3: Background selectRealm refresh with unchanged open rec_b MUST ALSO update selectedChain & re-render
    vmState.selectedChain = structuredClone(initialChain);
    currentChainResp = redactedPredChain;
    renderCalls = 0;
    replaceSidebarCalls = 0;
    await vmSelectRealm("/alpha", undefined, { background: true, skipUrlSync: true });
    expect(renderCalls).toBe(1);
    expect(replaceSidebarCalls).toBe(0);
    expect(
      "attachmentCount" in
        (vmState.selectedChain as typeof redactedPredChain).nodes.find((n) => n.id === "rec_a")!,
    ).toBe(false);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);

    // 5a-4: WS focused-entry refresh when predecessor rec_a is redacted while focused rec_b is unchanged
    vmState.openEntry = null;
    vmState.focusedEntry = { ...openEntryB };
    vmState.selectedChain = structuredClone(initialChain);
    currentChainResp = redactedPredChain;
    renderCalls = 0;
    await vmRevalFocused("rec_b");
    expect(renderCalls).toBe(1);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);

    // 5a-5: Revalidation failure (503) for a NEW server change generation MUST clear cached attachmentCount from selectedChain.nodes on both WS & bg refresh
    vmState.serverChangeGen = (vmState.serverChangeGen as number) + 1;
    vmState.openEntry = { ...openEntryB };
    vmState.focusedEntry = { ...openEntryB };
    vmState.selectedChain = structuredClone(initialChain);
    shouldFailShow = true;
    renderCalls = 0;
    await vmRevalOpen("rec_b");
    expect(renderCalls).toBe(1);
    expect(
      (vmState.selectedChain as { nodes: Array<Record<string, unknown>> }).nodes.every(
        (n) => !("attachmentCount" in n),
      ),
    ).toBe(true);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);

    // Background selectRealm openEntry 503 failure for a NEW generation also clears cached attachmentCount from selectedChain.nodes
    vmState.serverChangeGen = (vmState.serverChangeGen as number) + 1;
    vmState.openEntry = { ...openEntryB };
    vmState.focusedEntry = { ...openEntryB };
    vmState.readerRevalidatingError = null;
    vmState.selectedChain = structuredClone(initialChain);
    renderCalls = 0;
    await vmSelectRealm("/alpha", undefined, { background: true, skipUrlSync: true });
    expect(renderCalls).toBe(1);
    expect(
      (vmState.selectedChain as { nodes: Array<Record<string, unknown>> }).nodes.every(
        (n) => !("attachmentCount" in n),
      ),
    ).toBe(true);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);

    // 5a-6 (R2 P1-2): When BOTH client.brief() and entry revalidation return 503, selectRealm STILL clears stale chain attachmentCount
    vmState.serverChangeGen = (vmState.serverChangeGen as number) + 1;
    vmState.openEntry = { ...openEntryB };
    vmState.focusedEntry = { ...openEntryB };
    vmState.readerRevalidatingError = null;
    vmState.selectedChain = structuredClone(initialChain);
    shouldFailBrief = true;
    shouldFailShow = true;
    renderCalls = 0;
    await vmSelectRealm("/alpha", undefined, { background: true, skipUrlSync: true });
    expect(renderCalls).toBe(1);
    expect(
      (vmState.selectedChain as { nodes: Array<Record<string, unknown>> }).nodes.every(
        (n) => !("attachmentCount" in n),
      ),
    ).toBe(true);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);
    shouldFailBrief = false;

    // 5a-7 (R2 P1-1): When WS revalidation succeeds for generation G, a subsequent background selectRealm 503 for the SAME generation G MUST NOT erase the verified reader or its attachments
    vmState.serverChangeGen = (vmState.serverChangeGen as number) + 1;
    vmState.openEntry = { ...openEntryB };
    vmState.focusedEntry = { ...openEntryB };
    vmState.readerRevalidatingError = null;
    vmState.selectedChain = structuredClone(initialChain);
    currentChainResp = redactedPredChain;
    shouldFailShow = false;
    await vmRevalOpen("rec_b");
    expect(vmState.readerRevalidatingError).toBeNull();
    expect((vmState.openEntry as typeof openEntryB).body).toBe(openEntryB.body);
    expect((vmState.openEntry as typeof openEntryB).attachments).toHaveLength(2);
    // Now background selectRealm hits 503 for the SAME serverChangeGen
    shouldFailShow = true;
    renderCalls = 0;
    await vmSelectRealm("/alpha", undefined, { background: true, skipUrlSync: true });
    expect(vmState.readerRevalidatingError).toBeNull();
    expect((vmState.openEntry as typeof openEntryB).body).toBe(openEntryB.body);
    expect((vmState.openEntry as typeof openEntryB).attachments).toHaveLength(2);

    // Focused-entry WS 503 failure for a NEW generation also clears cached attachmentCount from selectedChain.nodes
    vmState.serverChangeGen = (vmState.serverChangeGen as number) + 1;
    vmState.openEntry = null;
    vmState.focusedEntry = { ...openEntryB };
    vmState.selectedChain = structuredClone(initialChain);
    renderCalls = 0;
    await vmRevalFocused("rec_b");
    expect(renderCalls).toBe(1);
    expect(
      (vmState.selectedChain as { nodes: Array<Record<string, unknown>> }).nodes.every(
        (n) => !("attachmentCount" in n),
      ),
    ).toBe(true);
    expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);

    // 5a-8 (R3/S2R1 P1): Production-order focused race — WS succeeds & bumps focusedRevalGen,
    // and concurrent selectRealm entry check returns authoritative 403/404 (both with brief=503 AND healthy brief where a retry would 503)
    // -> denial MUST exit retry loop and clear focusedEntry & inspector badges
    for (const briefFails of [true, false]) {
      for (const denialStatus of [403, 404]) {
        vmState.serverChangeGen = (vmState.serverChangeGen as number) + 1;
        vmState.openEntry = null;
        vmState.focusedEntry = { ...openEntryB };
        vmState.focusedEntryId = "rec_b";
        vmState.selectedChain = {
          ...structuredClone(initialChain),
          nodes: [
            { ...initialChain.nodes[0]!, title: "prior chain snapshot" },
            { ...initialChain.nodes[1]! },
          ],
        };
        currentChainResp = initialChain;
        shouldFailShow = false;
        shouldFailBrief = false;
        const origShow = (vmSandbox.client as { show: () => Promise<unknown> }).show;
        const goodShow = await origShow();
        let resolveWs!: (v: unknown) => void;
        let rejectBg!: (e: unknown) => void;
        let showCalls = 0;
        (vmSandbox.client as { show: () => Promise<unknown> }).show = () => {
          showCalls += 1;
          if (showCalls === 1) {
            return new Promise((resolve) => {
              resolveWs = resolve;
            });
          }
          if (showCalls === 2) {
            return new Promise((_resolve, reject) => {
              rejectBg = reject;
            });
          }
          const retryErr = new Error("Retry unavailable") as Error & { status?: number };
          retryErr.status = 503;
          return Promise.reject(retryErr);
        };
        const wsPromise = vmRevalFocused("rec_b");
        shouldFailBrief = briefFails;
        const bgPromise = vmSelectRealm("/alpha", undefined, {
          background: true,
          skipUrlSync: true,
        });
        resolveWs(goodShow);
        await wsPromise;
        expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(1);
        const denialErr = new Error("Access denied") as Error & { status?: number };
        denialErr.status = denialStatus;
        rejectBg(denialErr);
        await bgPromise;
        (vmSandbox.client as { show: () => Promise<unknown> }).show = origShow;
        shouldFailBrief = false;
        expect(showCalls).toBe(2);
        expect(vmState.focusedEntry).toBeNull();
        expect(vmState.focusedEntryId).toBeNull();
        expect(vmState.selectedChain).toBeNull();
        expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-chip"]')).toHaveLength(0);
        expect(vmBuildInspector().querySelectorAll('[data-ui="attachment-count-badge"]')).toHaveLength(0);
      }
    }
    expect(DEFAULT_SHELL_JS).toContain("skipEntryRevalidate: wsEntryRevalidated");

    // ---- 5b–5f: Live server & engine regressions ----
    const homeDir = makeTempDir("meru-v091-r1-qa-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const orgId = srv.orgId;
    const rootRealm = engine.db.getRealmByPath(orgId, "/")!;
    const alphaRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha QA",
    });
    const alphaTok = srv.createToken({
      actorId: "qa-agent",
      actorKind: "agent",
      boundRealmId: alphaRealm.id,
    });
    const humanTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
    });

    // ---- 5b. P1-2: Realm brief surface.recentMessages attachmentCount + formatBriefMarkdown ----
    const msgUp = await uploadAttachmentHttp({
      srvUrl: srv.url,
      token: alphaTok.token,
      filename: "staging-trace.log",
      mime: "text/plain",
      content: "trace payload",
    });
    const msgAttRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "message",
        text: "Staging latency spike trace attached",
        attachments: [{ uploadId: msgUp, caption: "staging trace log" }],
      }),
    });
    expect(msgAttRes.status).toBe(200);
    const msgAttId = ((await msgAttRes.json()) as { id: string }).id;

    const msgPlainRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "message",
        text: "Plain message without attachment",
      }),
    });
    expect(msgPlainRes.status).toBe(200);
    const msgPlainId = ((await msgPlainRes.json()) as { id: string }).id;

    const briefShow = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
    });
    expect(briefShow.refType).toBe("realm");
    if (briefShow.refType === "realm") {
      const attMsg = briefShow.brief.surface.recentMessages.items.find(
        (m) => m.id === msgAttId,
      );
      const plainMsg = briefShow.brief.surface.recentMessages.items.find(
        (m) => m.id === msgPlainId,
      );
      expect(attMsg?.attachmentCount).toBe(1);
      expect(plainMsg).toBeDefined();
      expect("attachmentCount" in plainMsg!).toBe(false);

      const briefMd = formatBriefMarkdown(briefShow.brief);
      expect(briefMd).toContain("## Recent Messages with Attachments (1)");
      expect(briefMd).toMatch(new RegExp(`- \\[raw/message\\] \`${msgAttId}\`[^\\n]*\\[1 attachment\\]`));
      expect(briefMd).not.toContain(msgPlainId);
    }

    // Redacting the attached seabed message removes attachmentCount from brief.surface.recentMessages & Markdown
    const redactMsgRes = await fetch(`${srv.url}/v1/redact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryId: msgAttId,
        reason: "verify brief recentMessages redaction clears attachmentCount",
      }),
    });
    expect(redactMsgRes.status).toBe(200);
    const briefAfterRedact = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
    });
    expect(briefAfterRedact.refType).toBe("realm");
    if (briefAfterRedact.refType === "realm") {
      const redactedMsg = briefAfterRedact.brief.surface.recentMessages.items.find(
        (m) => m.id === msgAttId,
      );
      if (redactedMsg) {
        expect("attachmentCount" in redactedMsg).toBe(false);
      }
      expect(formatBriefMarkdown(briefAfterRedact.brief)).not.toContain(
        "## Recent Messages with Attachments",
      );
    }

    // ---- 5c. P1-3: Clipped fenced code block never swallows ## Attachments (1) (show & cat) ----
    const fenceUp = await uploadAttachmentHttp({
      srvUrl: srv.url,
      token: alphaTok.token,
      filename: "fence-proof.txt",
      mime: "text/plain",
      content: "proof bytes",
    });
    const longFencedBody =
      "```ts\n" +
      Array.from({ length: 120 }, (_, i) => `const line_${i} = "padding_to_exceed_3500_chars_window";`).join("\n") +
      "\n```";
    expect(longFencedBody.length).toBeGreaterThan(4500);
    const fenceWriteRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "finding",
        title: "Long fenced snippet with attachment",
        body: longFencedBody,
        about: ["none"],
        attachments: [{ uploadId: fenceUp, caption: "companion proof" }],
      }),
    });
    expect(fenceWriteRes.status).toBe(200);
    const fenceRecId = ((await fenceWriteRes.json()) as { record: { id: string } }).record.id;

    const showFence = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: fenceRecId,
    });
    expect(showFence.refType).toBe("entry");
    if (showFence.refType === "entry") {
      expect(showFence.window.truncated).toBe(true);
      const showFenceMd = formatShowMarkdown(showFence);
      expect(showFenceMd.indexOf("## Attachments (1)")).toBeGreaterThan(-1);
      expect(showFenceMd.indexOf("## Body")).toBeGreaterThan(-1);
      expect(showFenceMd.indexOf("## Attachments (1)")).toBeLessThan(
        showFenceMd.indexOf("## Body"),
      );
      const showTokens = Lexer.lex(showFenceMd);
      expect(
        showTokens.some(
          (t) => t.type === "heading" && t.depth === 2 && t.text === "Attachments (1)",
        ),
      ).toBe(true);
      const showHtml = await marked.parse(showFenceMd);
      expect(showHtml).toContain("<h2>Attachments (1)</h2>");
    }

    // Also prove formatCatMarkdown puts ## Attachments (1) BEFORE unclosed fence in both record and seabed
    const unclosedUp = await uploadAttachmentHttp({
      srvUrl: srv.url,
      token: alphaTok.token,
      filename: "cat-proof.txt",
      mime: "text/plain",
      content: "cat bytes",
    });
    const unclosedRecRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "finding",
        title: "Unclosed fence record",
        body: "```bash\necho never closed",
        about: ["none"],
        attachments: [{ uploadId: unclosedUp, caption: "cat attachment" }],
      }),
    });
    expect(unclosedRecRes.status).toBe(200);
    const unclosedRecId = ((await unclosedRecRes.json()) as { record: { id: string } }).record.id;
    const catRec = await engine.sea.cat({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      target: unclosedRecId,
    });
    const catRecMd = formatCatMarkdown(catRec);
    expect(catRecMd.indexOf("## Attachments (1)")).toBeLessThan(catRecMd.indexOf("## Body"));
    expect(await marked.parse(catRecMd)).toContain("<h2>Attachments (1)</h2>");

    const unclosedSeaUp = await uploadAttachmentHttp({
      srvUrl: srv.url,
      token: alphaTok.token,
      filename: "cat-sea-proof.txt",
      mime: "text/plain",
      content: "cat sea bytes",
    });
    const unclosedSeaRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "evidence",
        text: "```json\n{\"unclosed\": true",
        attachments: [{ uploadId: unclosedSeaUp, caption: "seabed cat attachment" }],
      }),
    });
    expect(unclosedSeaRes.status).toBe(200);
    const unclosedSeaId = ((await unclosedSeaRes.json()) as { id: string }).id;
    const catSea = await engine.sea.cat({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      target: unclosedSeaId,
    });
    const catSeaMd = formatCatMarkdown(catSea);
    expect(catSeaMd.indexOf("## Attachments (1)")).toBeLessThan(catSeaMd.indexOf("## Content"));
    expect(await marked.parse(catSeaMd)).toContain("<h2>Attachments (1)</h2>");

    // ---- 5d. P1-4: Readable secret anchor with show --context & DB-injected blob non-leakage ----
    const beforeNeighbor = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Neighbor before secret",
      payload: { body: "non-secret neighbor before" },
      occurredAt: "2026-12-09T02:00:00.000Z",
    });
    const secretRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Secret anchor record",
      payload: { body: "secretanchorprobe classified body" },
      sensitivity: "secret",
      occurredAt: "2026-12-09T02:01:00.000Z",
    });
    const otherSecretRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Other secret neighbor",
      payload: { body: "must never appear in before/after timeline" },
      sensitivity: "secret",
      occurredAt: "2026-12-09T02:01:30.000Z",
    });
    const afterNeighbor = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Neighbor after secret",
      payload: { body: "non-secret neighbor after" },
      occurredAt: "2026-12-09T02:02:00.000Z",
    });
    const secretSuccessor = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Public successor superseding secret",
      payload: { body: "supersedes secret record" },
      supersedesId: secretRec.id,
      occurredAt: "2026-12-09T02:03:00.000Z",
    });
    const secretSea = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      kind: "evidence",
      text: "secret seabed anchor text",
      sensitivity: "secret",
      occurredAt: "2026-12-09T02:01:15.000Z",
    });

    // Inject an active entry_blobs row directly into SQLite on the secret record & secret seabed
    engine.db.insertEntryBlob({
      id: "att_secret_injected_rec",
      orgId,
      entryId: secretRec.id,
      ordinal: 0,
      storageKey: "secret-injected-rec-key",
      filename: "leaked-secret.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 42,
      sha256: sha256Buf("secret-rec-blob"),
      companionText: "secret injected blob",
      createdBy: "alice",
      createdAt: "2026-12-09T02:01:05.000Z",
      redactedAt: null,
      purgedAt: null,
    });
    engine.db.insertEntryBlob({
      id: "att_secret_injected_sea",
      orgId,
      entryId: secretSea.id,
      ordinal: 0,
      storageKey: "secret-injected-sea-key",
      filename: "leaked-secret-sea.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 42,
      sha256: sha256Buf("secret-sea-blob"),
      companionText: "secret seabed injected blob",
      createdBy: "alice",
      createdAt: "2026-12-09T02:01:20.000Z",
      redactedAt: null,
      purgedAt: null,
    });

    // show <secret_rec> --context 3 succeeds without TypeError and never leaks attachmentCount
    const showSecretCtx = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      ref: secretRec.id,
      context: 3,
      history: true,
    });
    expect(showSecretCtx.refType).toBe("entry");
    if (showSecretCtx.refType === "entry") {
      expect(showSecretCtx.context?.anchor.id).toBe(secretRec.id);
      expect("attachmentCount" in showSecretCtx.context!.anchor).toBe(false);
      expect(showSecretCtx.context!.before.some((e) => e.id === beforeNeighbor.id)).toBe(true);
      expect(showSecretCtx.context!.after.some((e) => e.id === afterNeighbor.id)).toBe(true);
      expect(
        [...showSecretCtx.context!.before, ...showSecretCtx.context!.after].some(
          (e) => e.id === otherSecretRec.id || e.id === secretSea.id,
        ),
      ).toBe(false);
      const histSecretNode = showSecretCtx.history?.nodes.find((n) => n.id === secretRec.id);
      expect(histSecretNode).toBeDefined();
      expect("attachmentCount" in histSecretNode!).toBe(false);
      expect(formatShowMarkdown(showSecretCtx)).toContain(secretRec.id);
      expect(formatReplayMarkdown(showSecretCtx.context!)).toContain(secretRec.id);
    }

    // show <secret_sea> --context 3 also succeeds cleanly without attachmentCount
    const showSecretSeaCtx = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      ref: secretSea.id,
      context: 3,
    });
    expect(showSecretSeaCtx.refType).toBe("entry");
    if (showSecretSeaCtx.refType === "entry") {
      expect(showSecretSeaCtx.context?.anchor.id).toBe(secretSea.id);
      expect("attachmentCount" in showSecretSeaCtx.context!.anchor).toBe(false);
    }

    // DB-injected blob on secret parent NEVER leaks attachmentCount across ls, search, exact-id recall, brief, history, or /chain
    const lsSecretCheck = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      ref: "/alpha",
      history: true,
    });
    expect(lsSecretCheck.items.some((i) => i.id === secretRec.id || i.id === secretSea.id)).toBe(
      false,
    );

    const searchSecretCheck = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      query: "secretanchorprobe",
      history: true,
    });
    expect(searchSecretCheck.items.some((i) => i.id === secretRec.id)).toBe(false);

    const exactSecretRecall = await engine.sea.recall({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      id: secretRec.id,
    });
    expect(exactSecretRecall.items).toHaveLength(1);
    expect("attachmentCount" in exactSecretRecall.items[0]!).toBe(false);

    const briefSecretCheck = engine.sea.brief({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      target: "/alpha",
    });
    expect(
      [
        ...briefSecretCheck.recentConclusions.items,
        ...(briefSecretCheck.upperLedger.recentFindings?.items ?? []),
        ...briefSecretCheck.surface.recentMessages.items,
      ].some((i) => i.id === secretRec.id || i.id === secretSea.id),
    ).toBe(false);

    const secretChainRes = await fetch(
      `${srv.url}/v1/entry/${secretSuccessor.id}/chain`,
      { headers: { Authorization: `Bearer ${humanTok.token}` } },
    );
    expect(secretChainRes.status).toBe(200);
    const secretChainJson = (await secretChainRes.json()) as {
      nodes: Array<{ id: string; attachmentCount?: number }>;
    };
    const secretChainNode = secretChainJson.nodes.find((n) => n.id === secretRec.id);
    if (secretChainNode) {
      expect("attachmentCount" in secretChainNode).toBe(false);
    }

    // Also query /chain directly from the readable secret record itself and assert its node IS present with NO attachmentCount
    const directSecretChainRes = await fetch(
      `${srv.url}/v1/entry/${secretRec.id}/chain`,
      { headers: { Authorization: `Bearer ${humanTok.token}` } },
    );
    expect(directSecretChainRes.status).toBe(200);
    const directSecretChainJson = (await directSecretChainRes.json()) as {
      nodes: Array<{ id: string; attachmentCount?: number }>;
    };
    const directSecretNode = directSecretChainJson.nodes.find((n) => n.id === secretRec.id);
    expect(directSecretNode).toBeDefined();
    expect("attachmentCount" in directSecretNode!).toBe(false);

    // ---- 5e. P1-5 & P2-1: Direct show att_ hostile filename & hardened short-caption sanitizer ----
    const hostileFilename = "<i data-audit=1>report\u200f.txt";
    const hostileCaption =
      "RLM\u200f LRM\u200e ALM\u061c RLO\u202e LRI\u2066 https://evil.test/x www.evil.test/y user@evil.test *em* _u_ ~~del~~ &amp; <b data-x=1>bold</b>";
    const hostileUp = await uploadAttachmentHttp({
      srvUrl: srv.url,
      token: alphaTok.token,
      filename: hostileFilename,
      mime: "text/plain",
      content: "hostile file bytes",
    });
    const hostileRecRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "finding",
        title: "Hostile attachment metadata audit",
        body: "Normal body text.",
        about: ["none"],
        attachments: [{ uploadId: hostileUp, caption: hostileCaption }],
      }),
    });
    expect(hostileRecRes.status).toBe(200);
    const hostileRecJson = (await hostileRecRes.json()) as {
      record: { id: string };
    };
    const hostileRecId = hostileRecJson.record.id;
    const parentHostileShow = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: hostileRecId,
    });
    expect(parentHostileShow.refType).toBe("entry");
    const hostileAttId =
      parentHostileShow.refType === "entry"
        ? parentHostileShow.attachments![0]!.id
        : "";
    expect(hostileAttId).toMatch(/^att_/);

    // Direct show att_ heading must code-span escape filename and strip bidi
    const directAttShow = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      ref: hostileAttId,
    });
    expect(directAttShow.refType).toBe("attachment");
    const directAttMd = formatShowMarkdown(directAttShow);
    const directAttHeading = directAttMd.split("\n")[0]!;
    expect(directAttHeading).toContain("`<i data-audit=1>report.txt`");
    expect(directAttHeading).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    const directAttHtml = await marked.parse(directAttHeading);
    expect(directAttHtml).toContain("<code>&lt;i data-audit=1&gt;report.txt</code>");
    expect(directAttHtml).not.toContain("<i data-audit=1>");

    // Parent show ## Attachments (1) must strip all bidi marks and neutralize autolinks/emphasis/strikethrough/entities/HTML
    const parentHostileMd = formatShowMarkdown(parentHostileShow);
    const attListLine = parentHostileMd
      .split("\n")
      .find((l) => l.startsWith(`- \`${hostileAttId}\``))!;
    expect(attListLine).toBeTruthy();
    expect(attListLine).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    const attListHtml = await marked.parse(attListLine);
    expect(attListHtml).not.toContain("<a ");
    expect(attListHtml).not.toContain("<em>");
    expect(attListHtml).not.toContain("<del>");
    expect(attListHtml).not.toContain("<i data-audit=1>");
    expect(attListHtml).not.toContain("<b data-x=1>");
    expect(attListHtml).toContain("&amp;amp;");
    expect(attListHtml).toContain("https://evil.test/x");

    // ---- 5f. P2-2: Dedicated thingId search stage & vector-only search stage attachmentCount ----
    const thingRec = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      kind: "thing",
      title: "Attachment rollout tracker",
      payload: { body: "tracking item" },
    });
    const thingWithAtt = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      thingId: thingRec.id,
      title: "Thing finding with attachment",
      payload: { body: "Has checklist attached" },
    });
    const thingWithAttId = thingWithAtt.id;
    engine.db.insertEntryBlob({
      id: "att_thing_stage_1",
      orgId,
      entryId: thingWithAttId,
      ordinal: 0,
      storageKey: "thing-stage-checklist-key",
      filename: "thing-checklist.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 15,
      sha256: sha256Buf("checklist bytes"),
      companionText: "rollout checklist",
      createdBy: agentBot.id,
      createdAt: "2026-12-09T02:10:00.000Z",
      redactedAt: null,
      purgedAt: null,
    });

    const thingPlain = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      thingId: thingRec.id,
      title: "Thing finding without attachment",
      payload: { body: "No attachment here" },
    });

    const recallThing = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      thingId: thingRec.id,
    });
    const thingById = new Map(recallThing.items.map((i) => [i.id, i]));
    expect(thingById.get(thingWithAttId)?.attachmentCount).toBe(1);
    expect("attachmentCount" in thingById.get(thingPlain.id)!).toBe(false);
    const thingMd = formatRecallMarkdown(recallThing);
    expect(thingMd).toMatch(new RegExp(`${thingWithAttId}[^\\n]*\\[1 attachment\\]`));

    // Vector-only search stage (zero lexical overlap between query and document!)
    const vecHome = makeTempDir("meru-v091-vec-stage-");
    const semanticEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      async embed(text: string): Promise<Float32Array | null> {
        const lower = text.toLowerCase();
        if (
          lower.includes("zxqv_semantic_probe") ||
          lower.includes("orbit_attached_memo") ||
          lower.includes("orbit_plain_memo")
        ) {
          return new Float32Array([1, 0, 0, 0]);
        }
        return new Float32Array([0, 1, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return Promise.all(texts.map((t) => this.embed(t)));
      },
    };
    const vecSrv = await startMindServer({
      homeDir: vecHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: semanticEmbedder,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(vecSrv);
    const vecRoot = vecSrv.engine.db.getRealmByPath(vecSrv.orgId, "/")!;
    const vecTok = vecSrv.createToken({
      actorId: "vec-agent",
      actorKind: "agent",
      boundRealmId: vecRoot.id,
    });

    const vecUp = await uploadAttachmentHttp({
      srvUrl: vecSrv.url,
      token: vecTok.token,
      filename: "orbit-chart.txt",
      mime: "text/plain",
      content: "orbit bytes",
    });
    const vecAttRes = await fetch(`${vecSrv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${vecTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "orbit_attached_memo",
        body: "Pure semantic payload with zero lexical overlap.",
        about: ["none"],
        attachments: [{ uploadId: vecUp, caption: "orbit chart" }],
      }),
    });
    expect(vecAttRes.status).toBe(200);
    const vecAttRecId = ((await vecAttRes.json()) as { record: { id: string } }).record.id;

    const vecPlainRec = await vecSrv.engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "orbit_plain_memo",
      payload: { body: "Pure semantic payload without attachment." },
    });

    await vecSrv.engine.sea.syncEmbeddings();

    const vecSearchRes = await vecSrv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: vecRoot.id,
      query: "zxqv_semantic_probe",
    });
    expect(vecSearchRes.vectorUsed).toBe(true);
    const vecHitAtt = vecSearchRes.items.find((i) => i.id === vecAttRecId);
    const vecHitPlain = vecSearchRes.items.find((i) => i.id === vecPlainRec.id);
    expect(vecHitAtt).toBeDefined();
    expect(vecHitAtt!.matchedBy).toEqual(["vector"]);
    expect(vecHitAtt!.attachmentCount).toBe(1);
    expect(vecHitPlain).toBeDefined();
    expect(vecHitPlain!.matchedBy).toEqual(["vector"]);
    expect("attachmentCount" in vecHitPlain!).toBe(false);
    expect(formatSearchMarkdown(vecSearchRes)).toMatch(
      new RegExp(`${vecAttRecId}[^\\n]*\\[1 attachment\\]`),
    );
  });
});
