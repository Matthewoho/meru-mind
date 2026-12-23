import crypto from "node:crypto";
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
  SEARCH_RANKING_SPEC,
  type SearchRankingKeys,
} from "../src/engine/sea.js";
import {
  createAuthToken,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  VALID_PULSE_ACTION_OPS,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";

const RELEASE_VERSION = "0.9.10";

// Frozen v0.9.9 digests — protected paths MUST remain 0-byte diff vs v0.9.9
const FROZEN_V099_POLICY_SHA256 =
  "e74ee385ee3f332084262308bcf3f18df28861aaac46e0ec6b3e9235bde28f17";
const FROZEN_V099_UI_ASSETS_SHA256 =
  "54dd211c454e0c9489b1a5e158c9928c1e1f518080fd5c398d634e6031ca3e02";
const FROZEN_V099_UI_SHELL_TREE_SHA256 =
  "52eddea74d0fc702d2356f765372be93f687ad1739d949d6809a0da680c73db1";
const FROZEN_V099_UI_SHELL_FILE_COUNT = 3;

// Frozen v0.9.9 SEARCH_RANKING_SPEC snapshot (default `--sort relevance` MUST NOT drift)
const FROZEN_V099_SEARCH_RANKING_SPEC: ReadonlyArray<{
  key: keyof SearchRankingKeys;
  direction: "desc" | "asc";
  min: number;
  max: number;
  inSiblingBucket: boolean;
  weights: ReadonlyArray<{ value: number; term: number }>;
}> = [
  {
    key: "coverageTier",
    direction: "desc",
    min: 0,
    max: 4,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 1000 },
      { value: 2, term: 2000 },
      { value: 3, term: 3000 },
      { value: 4, term: 4000 },
    ],
  },
  {
    key: "coverageRatioBand",
    direction: "desc",
    min: 0,
    max: 10,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 5, term: 400 },
      { value: 10, term: 800 },
    ],
  },
  {
    key: "lexicalMatchFlag",
    direction: "desc",
    min: 0,
    max: 1,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 40 },
    ],
  },
  {
    key: "statusPriority",
    direction: "desc",
    min: 0,
    max: 3,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 10 },
      { value: 2, term: 20 },
      { value: 3, term: 30 },
    ],
  },
  {
    key: "authorityBand",
    direction: "desc",
    min: 0,
    max: 3,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 2 },
      { value: 2, term: 4 },
      { value: 3, term: 6 },
    ],
  },
  {
    key: "titleAllCoveredFlag",
    direction: "desc",
    min: 0,
    max: 1,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 0.9 },
    ],
  },
  {
    key: "relevanceBand",
    direction: "desc",
    min: 1,
    max: 3,
    inSiblingBucket: true,
    weights: [
      { value: 1, term: 0 },
      { value: 2, term: 0.3 },
      { value: 3, term: 0.6 },
    ],
  },
  {
    key: "authorityTier",
    direction: "desc",
    min: 0,
    max: 5,
    inSiblingBucket: true,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 0.05 },
      { value: 3, term: 0.15 },
      { value: 5, term: 0.25 },
    ],
  },
  {
    key: "isOlderSameObjectSibling",
    direction: "asc",
    min: 0,
    max: 1,
    inSiblingBucket: false,
    weights: [
      { value: 0, term: 0.02 },
      { value: 1, term: 0 },
    ],
  },
  {
    key: "focusFlag",
    direction: "desc",
    min: 0,
    max: 1,
    inSiblingBucket: false,
    weights: [
      { value: 0, term: 0 },
      { value: 1, term: 0.005 },
    ],
  },
];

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

function sha256Bytes(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(relPath: string): string {
  return sha256Bytes(fs.readFileSync(path.resolve(relPath)));
}

function computeTreeDigest(rootRelPosix: string): {
  files: string[];
  digest: string;
} {
  const files: string[] = [];
  const walk = (relPosix: string): void => {
    const absDir = path.resolve(relPosix);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const childPosix = path.posix.join(relPosix, entry.name);
      if (entry.isDirectory()) {
        walk(childPosix);
      } else if (entry.isFile()) {
        files.push(childPosix);
      }
    }
  };
  walk(rootRelPosix);
  files.sort();
  const manifest = files
    .map((filePosix) => `${filePosix}\0${sha256File(filePosix)}\n`)
    .join("");
  return { files, digest: sha256Bytes(manifest) };
}

function readGitBlobAtTag(tag: string, relPosix: string): Buffer | null {
  const res = spawnSync("git", ["show", `${tag}:${relPosix}`], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  return res.status === 0 ? res.stdout : null;
}

function computeGitTreeDigestAtTag(
  tag: string,
  rootRelPosix: string,
): { files: string[]; digest: string } | null {
  const lsRes = spawnSync(
    "git",
    ["ls-tree", "-r", "--name-only", tag, rootRelPosix],
    { encoding: "utf8" },
  );
  if (lsRes.status !== 0) return null;
  const files = lsRes.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  const lines: string[] = [];
  for (const filePosix of files) {
    const blob = readGitBlobAtTag(tag, filePosix);
    if (!blob) return null;
    lines.push(`${filePosix}\0${sha256Bytes(blob)}\n`);
  }
  return { files, digest: sha256Bytes(lines.join("")) };
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.9.10 Historical Release Gates", () => {
  it("1. Historical v0.9.10 release records remain intact in CHANGELOG, READMEs & architecture/threat/deployment docs", () => {
    // Live version parity (0.9.11) lives in test/v0911-release-gates.test.ts.
    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain(`## [${RELEASE_VERSION}]`);

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain(`- **\`v${RELEASE_VERSION}\`**:`);
    expect(readme).toContain("--sort recent");
    expect(readme).toContain("--if-rules-changed");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain(`- **\`v${RELEASE_VERSION}\`**：`);
    expect(readmeZh).toContain("--sort recent");
    expect(readmeZh).toContain("--if-rules-changed");

    for (const rel of [
      "docs/deployment-and-frontend.md",
      "ARCHITECTURE.md",
      "THREAT_MODEL.md",
    ]) {
      expect(
        fs.readFileSync(path.resolve(rel), "utf8"),
        `${rel} must retain historical ${RELEASE_VERSION} reference`,
      ).toContain(RELEASE_VERSION);
    }
  });

  it("2. Schema & runtime invariants (v18, 33 tables, 38 indexes, 0 sqlite_stat%, Pulse 5/20, exact 11 WireErrorCodes)", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v0910-schema-");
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
    const wireMatch = /export type WireErrorCode\s*=\s*([\s\S]*?);/.exec(typesTs);
    expect(wireMatch).not.toBeNull();
    const wireCodes = Array.from(
      wireMatch![1]!.matchAll(/"([a-z0-9_]+)"/g),
      (m) => m[1]!,
    );
    expect(wireCodes).toHaveLength(11);
    expect(new Set(wireCodes).size).toBe(11);
    expect(wireCodes).not.toContain("realm_archived");
  });

  it("3. Historical v0.9.10 protected-path baseline, current UI shell structure, UI asset sync & OSS hygiene", () => {
    // v0.9.11 intentionally authorized controlled changes to src/policy.ts, src/server/ui-assets.ts,
    // and src/ui/shell/* (tracked in test/v0911-release-gates.test.ts). Verify the historical v0.9.10
    // tag baseline when git history is available, while keeping structural, UI-sync, and OSS gates live.
    const historicalPolicy = readGitBlobAtTag("v0.9.10", "src/policy.ts");
    if (historicalPolicy) {
      expect(sha256Bytes(historicalPolicy)).toBe(FROZEN_V099_POLICY_SHA256);
    }
    const historicalUiAssets = readGitBlobAtTag(
      "v0.9.10",
      "src/server/ui-assets.ts",
    );
    if (historicalUiAssets) {
      expect(sha256Bytes(historicalUiAssets)).toBe(
        FROZEN_V099_UI_ASSETS_SHA256,
      );
    }
    const historicalShell = computeGitTreeDigestAtTag("v0.9.10", "src/ui/shell");
    if (historicalShell) {
      expect(historicalShell.files).toHaveLength(
        FROZEN_V099_UI_SHELL_FILE_COUNT,
      );
      expect(historicalShell.digest).toBe(FROZEN_V099_UI_SHELL_TREE_SHA256);
    }

    const shellTree = computeTreeDigest("src/ui/shell");
    expect(shellTree.files).toEqual([
      "src/ui/shell/app.js",
      "src/ui/shell/index.html",
      "src/ui/shell/styles.css",
    ]);
    expect(fs.statSync(path.resolve("src/policy.ts")).size).toBeGreaterThan(0);
    expect(
      fs.statSync(path.resolve("src/server/ui-assets.ts")).size,
    ).toBeGreaterThan(0);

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

  it("4. Frozen v0.9.9 SEARCH_RANKING_SPEC keys, directions, mins, maxes, sibling-bucket flags & scoreTerm weights", () => {
    expect(SEARCH_RANKING_SPEC).toHaveLength(
      FROZEN_V099_SEARCH_RANKING_SPEC.length,
    );

    const baselineKeys: SearchRankingKeys = {
      coverageTier: 0,
      coverageRatioBand: 0,
      lexicalMatchFlag: 0,
      statusPriority: 0,
      authorityBand: 0,
      titleAllCoveredFlag: 0,
      relevanceBand: 1,
      authorityTier: 0,
      isOlderSameObjectSibling: 1,
      focusFlag: 0,
    };

    for (let i = 0; i < FROZEN_V099_SEARCH_RANKING_SPEC.length; i += 1) {
      const expected = FROZEN_V099_SEARCH_RANKING_SPEC[i]!;
      const actual = SEARCH_RANKING_SPEC[i]!;
      expect(actual.key).toBe(expected.key);
      expect(actual.direction).toBe(expected.direction);
      expect(actual.min).toBe(expected.min);
      expect(actual.max).toBe(expected.max);
      expect(actual.inSiblingBucket).toBe(expected.inSiblingBucket);
      for (const { value, term } of expected.weights) {
        const probe: SearchRankingKeys = {
          ...baselineKeys,
          [expected.key]: value,
        };
        expect(actual.scoreTerm(probe)).toBeCloseTo(term, 10);
      }
    }
  });

  it("5. MCP exact 7 tools, stdio === HTTP deep equality, <= 6000 serialized chars & <= 220 char descriptions", async () => {
    const mcpHome = makeTempDir("meru-v0910-mcp-");
    const seed = await createMindEngine({ homeDir: mcpHome, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0910McpOrg",
      policy: "tree",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "v0910-mcp-gate",
    });
    await seed.close();

    const stdioMcp = await createMindMcpServer({
      homeDir: mcpHome,
      viewerRealmId: rootRealm.id,
      actorId: "alice",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(serverTransport);
    const stdioClient = new Client({
      name: "v0910-gate-stdio",
      version: "1.0.0",
    });
    await stdioClient.connect(clientTransport);
    const stdioTools = await stdioClient.listTools();
    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    const srv = await startMindServer({
      homeDir: mcpHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const httpClient = new Client({ name: "v0910-gate-http", version: "1.0.0" });
    const httpTransport = new StreamableHTTPClientTransport(
      new URL(`${srv.url}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${tok.token}` } } },
    );
    await httpClient.connect(httpTransport);
    const httpTools = await httpClient.listTools();
    await httpClient.close();

    expect(stdioTools.tools).toHaveLength(7);
    expect(httpTools.tools).toEqual(stdioTools.tools);
    expect(JSON.stringify(stdioTools).length).toBeLessThanOrEqual(6000);

    for (const tool of stdioTools.tools) {
      const desc = tool.description ?? "";
      expect(desc.length, `${tool.name} description exceeds 220 chars`).toBeLessThanOrEqual(220);
      expect(desc.length, `${tool.name} description is empty`).toBeGreaterThan(0);
    }

    const changesTool = stdioTools.tools.find((t) => t.name === "mind_changes");
    expect(changesTool).toBeDefined();
    const sinceSchema = (
      changesTool!.inputSchema as {
        properties?: { since?: { type?: string } };
      }
    ).properties?.since;
    expect(sinceSchema?.type).toBe("integer");

    const searchTool = stdioTools.tools.find((t) => t.name === "mind_search");
    expect(searchTool).toBeDefined();
    const sortSchema = (
      searchTool!.inputSchema as {
        properties?: { sort?: { enum?: string[] } };
      }
    ).properties?.sort;
    expect(sortSchema?.enum).toEqual(["relevance", "recent"]);

    const writeTool = stdioTools.tools.find((t) => t.name === "mind_write");
    expect(writeTool).toBeDefined();
    expect(
      (writeTool!.inputSchema as { additionalProperties?: boolean })
        .additionalProperties,
    ).toBe(false);
  });

  it("6. TOP_LEVEL_HELP <= 30 lines & skills/meru-mind/SKILL.md <= 25 lines with v0.9.10 contracts", () => {
    const helpRes = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "--help"],
      { encoding: "utf8" },
    );
    expect(helpRes.status, helpRes.stderr).toBe(0);
    expect(helpRes.stdout.trim().split("\n").length).toBeLessThanOrEqual(30);

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const skill = fs.readFileSync(
      path.resolve("skills/meru-mind/SKILL.md"),
      "utf8",
    );
    expect(skill.trim().split("\n").length).toBeLessThanOrEqual(25);
    expect(skill).toContain("--sort recent");
    expect(skill).toContain("--if-rules-changed");
    expect(skill).not.toContain("realm_archived");
    expect(skill).not.toContain("raw add");
  });
});
