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

const RELEASE_VERSION = "0.10.2";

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

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.2 Canonical Release Gates", () => {
  it("1. Version parity (0.10.2) across package.json, src/version.ts, Compose, CHANGELOG, READMEs, deployment/architecture/threat docs & CLI", () => {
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

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain(`已知局限（\`v${RELEASE_VERSION}\`）`);
    expect(readmeZh).toContain(
      `已交付能力演进（\`v0.2.0\` → \`v${RELEASE_VERSION}\`）`,
    );
    expect(readmeZh).toContain(`- **\`v${RELEASE_VERSION}\`**：`);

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

    const homeDir = makeTempDir("meru-v0102-schema-");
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

  it("3. SKILL.md <= 25 lines, TOP_LEVEL_HELP <= 30 lines, zero stale evidenceState/weak_only/strongCount/weakCount/弱线索 in SKILL.md and src/ (incl. ui-shell.generated.ts), UI sync & OSS check", () => {
    const staleRe = /\b(?:evidenceState|strongCount|weakCount|weak_only)\b|弱线索/;

    const skillText = fs.readFileSync(
      path.resolve("skills/meru-mind/SKILL.md"),
      "utf8",
    );
    expect(skillText.trimEnd().split("\n").length).toBeLessThanOrEqual(25);
    expect(skillText).not.toMatch(staleRe);
    expect(skillText).toContain("matchedTerms");
    expect(skillText).toContain("absentTerms");
    expect(skillText).toContain("extra hit-object rules");

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const helpRun = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "--help"],
      { encoding: "utf8" },
    );
    expect(helpRun.status, helpRun.stderr).toBe(0);
    expect(helpRun.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    // Every file under src/ (including src/server/ui-shell.generated.ts!) must contain 0 stale hits
    const srcFiles = collectSourceFiles(path.resolve("src"));
    const staleHits: string[] = [];
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, "utf8");
      if (staleRe.test(content)) {
        staleHits.push(path.relative(process.cwd(), file));
      }
    }
    expect(staleHits).toEqual([]);

    const uiSync = spawnSync(
      process.execPath,
      [path.resolve("scripts/generate-ui-assets.mjs"), "--check"],
      { encoding: "utf8" },
    );
    expect(uiSync.status, uiSync.stderr || uiSync.stdout).toBe(0);

    const oss = spawnSync(
      process.execPath,
      [path.resolve("scripts/check-oss.mjs")],
      { encoding: "utf8" },
    );
    expect(oss.status, oss.stderr || oss.stdout).toBe(0);
  });

  it("4. MCP strictly 7 tools, wire JSON <= 6000 chars, every tool desc <= 220 chars, and stdio === HTTP parity", async () => {
    const homeDir = makeTempDir("meru-v0102-mcp-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0102McpOrg",
      policy: "tree",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-v0102-gate",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "v0102-gate",
      createdBy: "alice",
    });
    await seed.close();

    const stdioMcp = await createMindMcpServer({
      homeDir,
      viewerRealmId: rootRealm.id,
      actorId: "agent-v0102-gate",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(serverTransport);
    const stdioClient = new Client({
      name: "v0102-stdio-gate",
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

    const httpClient = new Client({ name: "v0102-http-gate", version: "1.0.0" });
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
        const desc = tool.description ?? "";
        expect(desc.length, `${tool.name} desc > 220`).toBeLessThanOrEqual(220);
        expect(desc.length, `${tool.name} desc empty`).toBeGreaterThan(0);
      }
    } finally {
      await httpClient.close().catch(() => {});
    }
  });
});
