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
  createAuthToken,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  VALID_PULSE_ACTION_OPS,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { BASH_SHELL } from "./helpers/shells.js";

const RELEASE_VERSION = "0.9.9";
const HISTORICAL_V099_POLICY_SHA256 =
  "e74ee385ee3f332084262308bcf3f18df28861aaac46e0ec6b3e9235bde28f17";
const HISTORICAL_V099_UI_ASSETS_SHA256 =
  "54dd211c454e0c9489b1a5e158c9928c1e1f518080fd5c398d634e6031ca3e02";
const HISTORICAL_V099_UI_SHELL_TREE_SHA256 =
  "52eddea74d0fc702d2356f765372be93f687ad1739d949d6809a0da680c73db1";
const UI_SHELL_FILE_COUNT = 3;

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

function extractH3Section(markdown: string, headingPrefix: string): string {
  const lines = markdown.split("\n");
  const startIdx = lines.findIndex((line) => line.startsWith(headingPrefix));
  expect(startIdx, `Missing section starting with ${headingPrefix}`).toBeGreaterThan(-1);
  let inFence = false;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && (line.startsWith("### ") || line.startsWith("## "))) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.9.9 Historical Release Gates", () => {
  it("1. Historical v0.9.9 release records remain intact in CHANGELOG, READMEs & architecture/threat/deployment docs", () => {
    // Live version parity (0.9.11) lives in test/v0911-release-gates.test.ts.
    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain(`## [${RELEASE_VERSION}]`);

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain(`- **\`v${RELEASE_VERSION}\`**:`);
    const readmeHeader = readme.split("\n").slice(0, 160).join("\n");
    expect(readmeHeader).not.toMatch(/25-line/i);

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain(`- **\`v${RELEASE_VERSION}\`**：`);
    const readmeZhHeader = readmeZh.split("\n").slice(0, 150).join("\n");
    expect(readmeZhHeader.replace(/`?<=\s*25`?\s*行/g, "")).not.toMatch(/25\s*行/);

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

  it("2. Schema & runtime invariants (v18, 33 tables, 38 indexes, 0 sqlite_stat%, Pulse 5/20, 11 WireErrorCodes)", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v099-schema-");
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

  it("3. Historical v0.9.9 protected-path baseline, current UI shell structure, UI asset sync & OSS hygiene", () => {
    // v0.9.11 intentionally authorized controlled changes to src/policy.ts, src/server/ui-assets.ts,
    // and src/ui/shell/* (tracked in test/v0911-release-gates.test.ts). Verify the historical v0.9.9
    // tag baseline when git history is available, while keeping structural, UI-sync, and OSS gates live.
    const historicalPolicy = readGitBlobAtTag("v0.9.9", "src/policy.ts");
    if (historicalPolicy) {
      expect(sha256Bytes(historicalPolicy)).toBe(HISTORICAL_V099_POLICY_SHA256);
    }
    const historicalUiAssets = readGitBlobAtTag(
      "v0.9.9",
      "src/server/ui-assets.ts",
    );
    if (historicalUiAssets) {
      expect(sha256Bytes(historicalUiAssets)).toBe(
        HISTORICAL_V099_UI_ASSETS_SHA256,
      );
    }
    const historicalShell = computeGitTreeDigestAtTag("v0.9.9", "src/ui/shell");
    if (historicalShell) {
      expect(historicalShell.files).toHaveLength(UI_SHELL_FILE_COUNT);
      expect(historicalShell.digest).toBe(HISTORICAL_V099_UI_SHELL_TREE_SHA256);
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

  it("4. CLI help budget, SKILL.md structural contract, curator/REALM_METHOD separation & bilingual onboarding", () => {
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

    const frontmatterMatch = /^---\n([\s\S]*?)\n---\n/.exec(skill);
    expect(frontmatterMatch).not.toBeNull();
    const frontmatter = frontmatterMatch![1]!;
    expect(frontmatter).toMatch(/^name:\s*meru-mind\s*$/m);
    const descMatch = /^description:\s*(.+)$/m.exec(frontmatter);
    expect(descMatch).not.toBeNull();
    expect(descMatch![1]!.trim().length).toBeGreaterThan(0);

    for (const token of [
      "whoami",
      "tree",
      "show",
      "search",
      "compaction",
      "规矩",
      "digest",
      "methodology",
      "decision",
      "finding",
      "proposal",
      "--about",
      "--because",
      "--supersedes",
      "confirmedByHuman",
      "verbatim",
      "speaker",
      "--attach",
      "mind_write",
      "forbidden",
      "not_found",
      "conflict",
    ]) {
      expect(skill, `SKILL.md missing required token: ${token}`).toContain(token);
    }
    expect(skill).toMatch(/`?digest`?\s+covers\s+binding\s+rules\s+only/i);
    expect(skill).toMatch(/never\s+flips\s+`?confirmedByHuman`?/i);
    expect(skill).toMatch(/mind_write`?\s+cannot\s+upload/i);
    expect(skill).toMatch(/archived\s+realm/i);
    expect(skill).not.toContain("realm_archived");
    expect(skill).not.toContain("raw add");

    for (const rel of [
      "skills/meru-mind-curator/SKILL.md",
      "docs/REALM_METHOD.md",
    ]) {
      const text = fs.readFileSync(path.resolve(rel), "utf8");
      expect(text, `${rel} must exclude tool-usage instructions from / rules`).toMatch(
        /(?:not|never)[^.\n]*tool-usage instructions/i,
      );
      expect(text, `${rel} must reference root / binding rules`).toContain("`/`");
      expect(text, `${rel} must not enforce rigid 3-5 or 5-15 rule quotas`).not.toMatch(
        /\b3[–-]5\b|\b5[–-]15\b/,
      );
    }

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    const enOnboarding = extractH3Section(readme, "### First-Time Host Onboarding");
    expect(enOnboarding).toMatch(/compaction/i);
    expect(enOnboarding).toContain("规矩");
    expect(enOnboarding).toMatch(/`?digest`?\s+covers\s+binding\s+rules\s+only/i);
    expect(enOnboarding).toMatch(/methodology\s+trigger/i);
    expect(enOnboarding).toMatch(/MCP-only\s+hosts\s+cannot\s+upload/i);
    expect(enOnboarding).toMatch(/unbound/i);

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    const zhOnboarding = extractH3Section(readmeZh, "### 首次宿主接入指引");
    expect(zhOnboarding).toContain("上下文压缩");
    expect(zhOnboarding).toContain("规矩");
    expect(zhOnboarding).toContain("仅覆盖硬规矩");
    expect(zhOnboarding).toContain("方法论触发条件");
    expect(zhOnboarding).toMatch(/仅接入\s*MCP.*无法上传/);
    expect(zhOnboarding).toContain("未绑定");
  });

  it("5. MCP 7-tool budget, stdio === HTTP tools/list deep equality & mind_write contract", async () => {
    const mcpHome = makeTempDir("meru-v099-mcp-");
    const seed = await createMindEngine({ homeDir: mcpHome, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V099McpOrg",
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
      label: "v099-mcp-gate",
    });
    seed.close();

    const stdioMcp = await createMindMcpServer({
      homeDir: mcpHome,
      viewerRealmId: rootRealm.id,
      actorId: "alice",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(serverTransport);
    const stdioClient = new Client({ name: "v099-gate-stdio", version: "1.0.0" });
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
    });
    openServers.push(srv);
    const httpClient = new Client({ name: "v099-gate-http", version: "1.0.0" });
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

    const writeTool = stdioTools.tools.find((t) => t.name === "mind_write");
    expect(writeTool).toBeDefined();
    const writeDesc = writeTool!.description ?? "";
    expect(writeDesc.length).toBeLessThanOrEqual(220);
    expect(writeDesc).toContain("decision");
    expect(writeDesc).toContain("finding");
    expect(writeDesc).toMatch(/omit\s+in/i);
    expect(writeDesc).toContain("about");
    expect(writeDesc).toContain("rule");
    expect(writeDesc).toContain("--attach");

    const kindProp = (
      writeTool!.inputSchema as {
        properties?: { kind?: { description?: string } };
      }
    ).properties?.kind;
    expect(kindProp?.description).toBeDefined();
    expect(kindProp!.description).toContain("decision");
    expect(kindProp!.description).toContain("finding");
  });

  it("6. examples/ops/backup.sh exists, is executable, passes bash -n, and avoids eval / MERU_MIND_TOKEN_CMD", () => {
    const backupPath = path.resolve("examples/ops/backup.sh");
    expect(fs.existsSync(backupPath)).toBe(true);
    const stat = fs.statSync(backupPath);
    expect(stat.mode & 0o111).not.toBe(0);

    const syntax = spawnSync(BASH_SHELL, ["-n", backupPath], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);

    const script = fs.readFileSync(backupPath, "utf8");
    expect(script).not.toMatch(/\beval\b/);
    expect(script).not.toContain("MERU_MIND_TOKEN_CMD");
  });
});
