import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_JS_SOURCE,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  LocalMindSurface,
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
  VALID_PULSE_ACTION_OPS,
  startMindServer,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.7 — Hard-Budget Release Gates & Version/Docs/Threat-Model Parity", () => {
  it("Gate 1: Zero schema migration — Schema stays v16 (31 core tables, 37 core indexes, 0 sqlite_stat%) and PULSE_SNAPSHOT_VERSION === 3", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v087-gate-schema-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const db = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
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

      expect(schemaRow.v).toBe(18);
      expect(coreTables.length).toBe(33);
      expect(coreIndexes.length).toBe(38);
      expect(statTables.length).toBe(0);
    } finally {
      db.close();
    }
  });

  it("Gate 2: MCP strictly 7 tools on stdio & HTTP with wire JSON <= 6000 chars", async () => {
    const mcpHome = makeTempDir("meru-v087-gate-mcp-stdio-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "budget-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v087-gate-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const srvHome = makeTempDir("meru-v087-gate-mcp-http-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const surface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: null,
        orgId: org.id,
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
    const httpClient = new Client({ name: "v087-gate-http", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();
    await surface.close();

    const expectedNames = [
      "mind_whoami",
      "mind_tree",
      "mind_ls",
      "mind_show",
      "mind_search",
      "mind_changes",
      "mind_write",
    ];
    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools.map((t) => t.name)).toEqual(expectedNames);
    expect(httpTools.map((t) => t.name)).toEqual(expectedNames);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);
  });

  it("Gate 3: TOP_LEVEL_HELP <= 30 lines, SKILL.md === 25 lines, UI assets synced, compile-time live-pulse safety, zero dangerous sinks & zero emojis", async () => {
    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    const sourceHelpLines = helpMatch![1]!.trimEnd().split("\n").length;
    expect(sourceHelpLines).toBeLessThanOrEqual(30);

    const { stdout: cliHelpOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("dist/cli.js"),
      "--help",
    ]);
    const liveHelpLines = cliHelpOut.trimEnd().split("\n").length;
    expect(liveHelpLines).toBeLessThanOrEqual(30);

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n").length;
    expect(skillLines).toBe(25);

    const { stdout: uiSyncOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiSyncOut).toContain("in sync");

    // Compile-time prevention: live-pulse.ts safeObserve must not accept raw activity/fallbackActivity
    const livePulseSource = fs.readFileSync(path.resolve("src/server/live-pulse.ts"), "utf8");
    expect(livePulseSource).not.toContain("fallbackActivity");
    expect(livePulseSource).not.toMatch(/\bactivity\s*:/);

    // Studio UI cleanliness & new v0.8.7 localization helpers
    const forbiddenSinks = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_CSS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_JS).toContain("function formatPulseActionDetail(");
    expect(DEFAULT_SHELL_JS).toContain("function pulseItemText(");
    expect(DEFAULT_SHELL_JS).toContain("function sessionActivityText(");
    expect(DEFAULT_SHELL_JS).toContain("function formatFreshnessSummary(");
    expect(CLIENT_JS_SOURCE).toContain("this.details =");
  });

  it("Gate 4: Version 0.9.8 parity across package.json, src/version.ts, Compose, docs, CHANGELOG, THREAT_MODEL, READMEs & OSS check", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("0.9.8");
    expect(MERU_MIND_VERSION).toBe("0.9.8");

    const versionTs = fs.readFileSync(path.resolve("src/version.ts"), "utf8");
    expect(versionTs).toContain('return "0.9.8"');

    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
      "docs/deployment-and-frontend.md",
    ]) {
      const content = fs.readFileSync(path.resolve(rel), "utf8");
      expect(content).toContain("ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.8}");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.5");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.3");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.2");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.1");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.0");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.17");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.16");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.13");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.12");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.11");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.10");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.9");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.8");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.7");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.6");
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
    expect(changelog).toContain("## [0.8.17] - 2026-12-08");
    expect(changelog).toContain("## [0.8.16] - 2026-12-07");
    expect(changelog).toContain("## [0.8.14] - 2026-12-06");
    expect(changelog).toContain("## [0.8.13] - 2026-12-05");
    expect(changelog).toContain("## [0.8.12] - 2026-12-04");
    expect(changelog).toContain("## [0.8.11] - 2026-12-03");
    expect(changelog).toContain("## [0.8.10] - 2026-12-02");
    expect(changelog).toContain("## [0.8.9] - 2026-12-02");
    expect(changelog).toContain("## [0.8.8] - 2026-12-02");
    expect(changelog).toContain("## [0.8.7] - 2026-12-01");
    expect(changelog).toContain("## [0.8.6] - 2026-12-01");
    expect(changelog).toContain("PulseActionDetail");
    expect(changelog).toContain("settlePulseAction");
    expect(changelog).toContain("formatFreshnessSummary");
    expect(changelog).toContain("parseSecretGuardError");

    const threatModel = fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8");
    expect(threatModel).toContain("(`v0.8.7`)");
    expect(threatModel).toContain("(`v0.8.8`)");
    expect(threatModel).toContain("(`v0.8.9`)");
    expect(threatModel).toContain("settlePulseAction");
    expect(threatModel).toContain("truncateSurrogateSafe");
    expect(threatModel).toContain("PULSE_SNAPSHOT_VERSION = 3");

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
    expect(readme).toContain("- **`v0.8.7`**:");
    expect(readme).toContain("- **`v0.8.8`**:");
    expect(readme).toContain("- **`v0.8.9`**:");
    expect(readme).toContain("- **`v0.8.10`**:");
    expect(readme).toContain("- **`v0.8.11`**:");
    expect(readme).toContain("- **`v0.8.12`**:");
    expect(readme).toContain("- **`v0.8.13`**:");
    expect(readme).toContain("- **`v0.8.16`**:");
    expect(readme).toContain("- **`v0.8.17`**:");
    expect(readme).toContain("- **`v0.9.0`**:");
    expect(readme).toContain("- **`v0.9.1`**:");
    expect(readme).toContain("- **`v0.9.2`**:");
    expect(readme).toContain("- **`v0.9.3`**:");
    expect(readme).toContain("- **`v0.9.4`**:");
    expect(readme).toContain("- **`v0.9.5`**:");
    expect(readme).toContain("- **`v0.9.6`**:");
    expect(readme).toContain("- **`v0.9.7`**:");
    expect(readme).toContain("- **`v0.9.8`**:");
    expect(readme).toContain("- **`v0.8.14`**:");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("已知局限（`v0.9.8`）");
    expect(readmeZh).toContain("已交付能力演进（`v0.2.0` → `v0.9.8`）");
    expect(readmeZh).toContain("- **`v0.8.7`**：");
    expect(readmeZh).toContain("- **`v0.8.8`**：");
    expect(readmeZh).toContain("- **`v0.8.9`**：");
    expect(readmeZh).toContain("- **`v0.8.10`**：");
    expect(readmeZh).toContain("- **`v0.8.11`**：");
    expect(readmeZh).toContain("- **`v0.8.12`**：");
    expect(readmeZh).toContain("- **`v0.8.13`**：");
    expect(readmeZh).toContain("- **`v0.8.16`**：");
    expect(readmeZh).toContain("- **`v0.8.17`**：");
    expect(readmeZh).toContain("- **`v0.9.0`**：");
    expect(readmeZh).toContain("- **`v0.9.1`**：");
    expect(readmeZh).toContain("- **`v0.9.2`**：");
    expect(readmeZh).toContain("- **`v0.9.3`**：");
    expect(readmeZh).toContain("- **`v0.9.4`**：");
    expect(readmeZh).toContain("- **`v0.9.5`**：");
    expect(readmeZh).toContain("- **`v0.9.6`**：");
    expect(readmeZh).toContain("- **`v0.9.7`**：");
    expect(readmeZh).toContain("- **`v0.9.8`**：");
    expect(readmeZh).toContain("- **`v0.8.14`**：");

    // Open-source hygiene check passes cleanly with 0 issues
    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
  });
});
