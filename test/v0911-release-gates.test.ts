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
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  VALID_PULSE_ACTION_OPS,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { buildUiCsp, STRICT_UI_CSP } from "../src/server/ui-router.js";

const RELEASE_VERSION = "0.9.11";

// Frozen SEARCH_RANKING_SPEC snapshot (default `--sort relevance` MUST NOT drift)
const FROZEN_SEARCH_RANKING_SPEC: ReadonlyArray<{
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

function collectTsFiles(rootRelPosix: string): string[] {
  const out: string[] = [];
  const walk = (relPosix: string): void => {
    const absDir = path.resolve(relPosix);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const childPosix = path.posix.join(relPosix, entry.name);
      if (entry.isDirectory()) {
        walk(childPosix);
      } else if (entry.isFile() && childPosix.endsWith(".ts")) {
        out.push(childPosix);
      }
    }
  };
  walk(rootRelPosix);
  out.sort();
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

describe("v0.9.11 Canonical Release Gates", () => {
  it("1. Version parity (0.9.11) across package.json, src/version.ts, Compose, READMEs, CHANGELOG, ARCHITECTURE, THREAT_MODEL, deployment docs & CLI", () => {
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
    expect(readme).toContain("orgRuleAdmin");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain(`已知局限（\`v${RELEASE_VERSION}\`）`);
    expect(readmeZh).toContain(
      `已交付能力演进（\`v0.2.0\` → \`v${RELEASE_VERSION}\`）`,
    );
    expect(readmeZh).toContain(`- **\`v${RELEASE_VERSION}\`**：`);
    expect(readmeZh).toContain("orgRuleAdmin");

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

  it("2. Schema v18 (33 tables, 38 indexes, 0 migrations beyond v18, 0 sqlite_stat%), exact 11 WireErrorCodes, Pulse 5/20 & frozen SEARCH_RANKING_SPEC", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v0911-schema-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    await engine.close();

    const db = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const verRow = db
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      expect(verRow.v).toBe(18);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'",
        )
        .all() as Array<{ name: string }>;
      expect(tables).toHaveLength(33);

      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL",
        )
        .all() as Array<{ name: string }>;
      expect(indexes).toHaveLength(38);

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
    expect(wireCodes).not.toContain("realm_archived");

    expect(SEARCH_RANKING_SPEC).toHaveLength(FROZEN_SEARCH_RANKING_SPEC.length);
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
    for (let i = 0; i < FROZEN_SEARCH_RANKING_SPEC.length; i += 1) {
      const expected = FROZEN_SEARCH_RANKING_SPEC[i]!;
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

  it("3. MCP exact 7 tools (<= 6000 chars, stdio === HTTP, descriptions <= 220), TOP_LEVEL_HELP <= 30 & SKILL.md <= 25", async () => {
    const mcpHome = makeTempDir("meru-v0911-mcp-");
    const seed = await createMindEngine({ homeDir: mcpHome, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0911McpOrg",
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
      label: "v0911-mcp-gate",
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
      name: "v0911-gate-stdio",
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
    const httpClient = new Client({ name: "v0911-gate-http", version: "1.0.0" });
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
      expect(
        desc.length,
        `${tool.name} description exceeds 220 chars`,
      ).toBeLessThanOrEqual(220);
      expect(desc.length, `${tool.name} description is empty`).toBeGreaterThan(
        0,
      );
    }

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
  });

  it("4. Static Gate — Single Rule-Governance Assertion Boundary (zero direct assetKind: 'rule' write-access calls outside policy.ts & objects.ts)", () => {
    const allowedFiles = new Set(["src/policy.ts", "src/engine/objects.ts"]);
    const callRe =
      /\b(assertWriteAccess|assertWritePermission|resolveWriteAccess)\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
    const violations: string[] = [];

    for (const relPosix of collectTsFiles("src")) {
      if (allowedFiles.has(relPosix)) continue;
      const source = fs.readFileSync(path.resolve(relPosix), "utf8");
      for (const m of source.matchAll(callRe)) {
        const argBlock = m[2] ?? "";
        if (
          /assetKind\s*:\s*["']rule["']/.test(argBlock) ||
          /assetKind\s*:\s*[^,\n}]*["']rule["']/.test(argBlock)
        ) {
          const line = source.slice(0, m.index ?? 0).split("\n").length;
          violations.push(`${relPosix}:${line} (${m[1]})`);
        }
      }
    }

    expect(
      violations,
      `All rule-governance write checks MUST go through assertRuleGovernanceWrite/assertRuleGovernancePermission in src/policy.ts. Found: ${violations.join(", ")}`,
    ).toEqual([]);

    // Confirm the dedicated choke-point helpers exist in src/policy.ts and are wired into ledger & surface-local.
    const policySource = fs.readFileSync(path.resolve("src/policy.ts"), "utf8");
    expect(policySource).toContain("export function assertRuleGovernanceWrite(");
    expect(policySource).toContain(
      "export function assertRuleGovernancePermission(",
    );
    expect(policySource).toContain(
      "export function resolveRuleGovernanceWriteAccess(",
    );

    const ledgerSource = fs.readFileSync(
      path.resolve("src/engine/ledger.ts"),
      "utf8",
    );
    expect(ledgerSource).toContain("assertRuleGovernanceWrite(");
    expect(ledgerSource).toContain("assertRuleGovernancePermission(");

    const surfaceSource = fs.readFileSync(
      path.resolve("src/surface-local.ts"),
      "utf8",
    );
    expect(surfaceSource).toContain("assertRuleGovernancePermission(");
    expect(surfaceSource).toContain("resolveRuleGovernanceWriteAccess(");
  });

  it("5. Static Gate — Studio XSS/CSP/Emoji Hygiene (strict script-src 'self', zero innerHTML/eval sinks, zero UI emojis)", () => {
    const uiRouterSource = fs.readFileSync(
      path.resolve("src/server/ui-router.ts"),
      "utf8",
    );
    expect(uiRouterSource).toContain("script-src 'self'");
    expect(STRICT_UI_CSP).toContain("script-src 'self'");
    expect(STRICT_UI_CSP).not.toMatch(/script-src[^;]*(?:unsafe-inline|unsafe-eval)/i);

    const extendedCsp = buildUiCsp(["https://cdn.example.com"]);
    expect(extendedCsp).toContain("script-src 'self'");
    expect(extendedCsp).not.toMatch(/script-src[^;]*(?:unsafe-inline|unsafe-eval)/i);

    const forbiddenSinkRe =
      /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(|\bnew\s+Function\s*\(/g;
    const emojiPresentationRe = /\p{Emoji_Presentation}/gu;
    const emojiVariationRe = /.\uFE0F/gu;

    for (const rel of [
      "src/ui/shell/app.js",
      "src/ui/shell/styles.css",
      "src/ui/shell/index.html",
      "src/server/ui-assets.ts",
    ]) {
      const content = fs.readFileSync(path.resolve(rel), "utf8");
      const sinkHits = Array.from(content.matchAll(forbiddenSinkRe), (m) => {
        const line = content.slice(0, m.index ?? 0).split("\n").length;
        return `${rel}:${line}:${m[0]}`;
      });
      expect(sinkHits, `Forbidden DOM/eval sink found in ${rel}`).toEqual([]);

      const emojiHits = [
        ...Array.from(content.matchAll(emojiPresentationRe), (m) => {
          const line = content.slice(0, m.index ?? 0).split("\n").length;
          return `${rel}:${line}:${m[0]}`;
        }),
        ...Array.from(content.matchAll(emojiVariationRe), (m) => {
          const line = content.slice(0, m.index ?? 0).split("\n").length;
          return `${rel}:${line}:${m[0]}`;
        }),
      ];
      expect(emojiHits, `UI emoji found in ${rel}`).toEqual([]);
    }
  });

  it("6. UI generated assets in sync (generate-ui-assets --check) & OSS hygiene (check-oss.mjs)", () => {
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
});
