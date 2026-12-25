import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthToken,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  VALID_PULSE_ACTION_OPS,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";

const RELEASE_VERSION = "0.10.1";

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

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

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.1 Canonical Release Gates", () => {
  it("1. Version parity (0.10.1) across package.json, src/version.ts, Compose, READMEs, CHANGELOG, ARCHITECTURE, THREAT_MODEL, deployment docs & CLI", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe(RELEASE_VERSION);
    expect(MERU_MIND_VERSION).toBe(RELEASE_VERSION);

    const versionTs = fs.readFileSync(path.resolve("src/version.ts"), "utf8");
    expect(versionTs).toContain(`return "${RELEASE_VERSION}"`);

    const expectedComposeImage = `ghcr.io/matthewoho/meru-mind:\${MERU_MIND_TAG:-v${RELEASE_VERSION}}`;
    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
    ]) {
      const content = fs.readFileSync(path.resolve(rel), "utf8");
      expect(content, `${rel} must pin ${expectedComposeImage}`).toContain(
        expectedComposeImage,
      );
    }

    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain(`## [${RELEASE_VERSION}]`);

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain(`Known Limitations (\`v${RELEASE_VERSION}\`)`);
    expect(readme).toContain(
      `Shipped Capabilities (\`v0.2.0\` → \`v${RELEASE_VERSION}\`)`,
    );
    expect(readme).toContain(`- **\`v${RELEASE_VERSION}\`**:`);
    // Entry-surface sync gate: top-level Quick Start & onboarding docs must expose `grep`
    // and progressive-disclosure layering (not only bottom changelog entries).
    const readmeTopHalf = readme.slice(0, Math.floor(readme.length * 0.7));
    expect(readmeTopHalf).toContain("node dist/cli.js grep");
    expect(readmeTopHalf).toContain("progressive disclosure");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain(`已知局限（\`v${RELEASE_VERSION}\`）`);
    expect(readmeZh).toContain(
      `已交付能力演进（\`v0.2.0\` → \`v${RELEASE_VERSION}\`）`,
    );
    expect(readmeZh).toContain(`- **\`v${RELEASE_VERSION}\`**：`);
    const readmeZhTopHalf = readmeZh.slice(0, Math.floor(readmeZh.length * 0.7));
    expect(readmeZhTopHalf).toContain("node dist/cli.js grep");
    expect(readmeZhTopHalf).toContain("渐进式披露");

    const realmMethod = fs.readFileSync(
      path.resolve("docs/REALM_METHOD.md"),
      "utf8",
    );
    expect(realmMethod).toContain("Progressive Disclosure & Entry-Surface Sync");

    const deployDoc = fs.readFileSync(
      path.resolve("docs/deployment-and-frontend.md"),
      "utf8",
    );
    expect(deployDoc).toContain('grep "smoke|health"');

    for (const rel of [
      "docs/deployment-and-frontend.md",
      "ARCHITECTURE.md",
      "THREAT_MODEL.md",
    ]) {
      expect(
        fs.readFileSync(path.resolve(rel), "utf8"),
        `${rel} must mention ${RELEASE_VERSION}`,
      ).toContain(RELEASE_VERSION);
    }

    const cliVer = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "--version"],
      { encoding: "utf8" },
    );
    expect(cliVer.status, cliVer.stderr).toBe(0);
    expect(cliVer.stdout.trim()).toBe(RELEASE_VERSION);
  });

  it("2. Zero-migration Schema v19 invariants (34 core tables, 39 core indexes, 0 sqlite_stat%, 11 WireErrorCodes, Pulse 5/20)", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v0101-schema-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    await engine.close();

    const db = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const verRow = db
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      expect(verRow.v).toBe(19);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'",
        )
        .all() as Array<{ name: string }>;
      expect(tables).toHaveLength(34);

      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL",
        )
        .all() as Array<{ name: string }>;
      expect(indexes).toHaveLength(39);

      const stats = db
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
        .all();
      expect(stats).toHaveLength(0);
    } finally {
      db.close();
    }

    const typesTs = fs.readFileSync(path.resolve("src/types.ts"), "utf8");
    const wireMatch = /export type WireErrorCode\s*=\s*([\s\S]*?);/.exec(
      typesTs,
    );
    expect(wireMatch).not.toBeNull();
    const wireCodes = Array.from(
      wireMatch![1]!.matchAll(/"([a-z0-9_]+)"/g),
      (m) => m[1]!,
    );
    expect(wireCodes).toHaveLength(11);
    expect(new Set(wireCodes).size).toBe(11);
  });

  it("3. MCP 7-tool budget (<=6000 wire JSON, <=220/desc, stdio/HTTP deep equality), TOP_LEVEL_HELP <= 30 lines, SKILL.md <= 25 lines", async () => {
    const skillText = fs.readFileSync(
      path.resolve("skills/meru-mind/SKILL.md"),
      "utf8",
    );
    expect(skillText.trimEnd().split("\n").length).toBeLessThanOrEqual(25);
    expect(skillText).toContain("grep");

    const helpRun = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "--help"],
      { encoding: "utf8" },
    );
    expect(helpRun.status, helpRun.stderr).toBe(0);
    const helpLines = helpRun.stdout.trimEnd().split("\n");
    expect(helpLines.length).toBeLessThanOrEqual(30);
    expect(helpRun.stdout).toContain("grep");

    const homeDir = makeTempDir("meru-v0101-mcp-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0101McpOrg",
      policy: "tree",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-v0101-gate",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "v0101-gate",
      createdBy: "alice",
    });
    await seed.close();

    const stdioMcp = await createMindMcpServer({
      homeDir,
      viewerRealmId: rootRealm.id,
      actorId: "agent-v0101-gate",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(serverTransport);
    const stdioClient = new Client({
      name: "v0101-stdio-gate",
      version: "1.0.0",
    });
    await stdioClient.connect(clientTransport);
    const stdioTools = await stdioClient.listTools();
    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const httpClient = new Client({ name: "v0101-http-gate", version: "1.0.0" });
    const httpTransport = new StreamableHTTPClientTransport(
      new URL(`${srv.url}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${tok.token}` } } },
    );
    await httpClient.connect(httpTransport);

    try {
      const httpTools = await httpClient.listTools();
      expect(stdioTools.tools).toHaveLength(7);
      expect(httpTools.tools).toHaveLength(7);
      expect(httpTools.tools).toEqual(stdioTools.tools);

      const wireJson = JSON.stringify(stdioTools);
      expect(wireJson.length).toBeLessThanOrEqual(6000);
      for (const tool of stdioTools.tools) {
        expect((tool.description ?? "").length).toBeLessThanOrEqual(220);
      }
      const searchTool = stdioTools.tools.find((t) => t.name === "mind_search");
      expect(searchTool).toBeDefined();
      expect(JSON.stringify(searchTool!.inputSchema)).toContain('"grep"');
    } finally {
      await httpClient.close().catch(() => {});
    }
  });
});
