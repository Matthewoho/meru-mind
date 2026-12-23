import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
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
import { buildUiCsp, STRICT_UI_CSP } from "../src/server/ui-router.js";
import {
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
} from "../src/server/ui-shell.generated.js";

const RELEASE_VERSION = "0.10.0";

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

function extractBlock(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start === -1) {
    throw new Error(`Signature not found: ${signature}`);
  }
  const parenStart = source.indexOf("(", start);
  let scanFrom = start + signature.length;
  if (parenStart !== -1 && parenStart < scanFrom + 64) {
    let pDepth = 0;
    for (let i = parenStart; i < source.length; i += 1) {
      if (source[i] === "(") pDepth += 1;
      else if (source[i] === ")") {
        pDepth -= 1;
        if (pDepth === 0) {
          scanFrom = i + 1;
          break;
        }
      }
    }
  }
  const braceStart = source.indexOf("{", scanFrom);
  if (braceStart === -1) {
    throw new Error(`Opening brace not found for: ${signature}`);
  }
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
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
  throw new Error(`Unbalanced braces for: ${signature}`);
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.0 Canonical Release Gates", () => {
  it("1. Version parity (0.10.0) across package.json, src/version.ts, Compose, READMEs, CHANGELOG, ARCHITECTURE, THREAT_MODEL, deployment docs & CLI", () => {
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

  it("2. Schema v19 invariants (34 core tables, 39 core indexes, 0 sqlite_stat%, vec_items absent, vec_embeddings present, 11 WireErrorCodes, Pulse 5/20)", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v0100-schema-");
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
      const tableNames = tables.map((t) => t.name);
      expect(tables).toHaveLength(34);
      expect(tableNames).not.toContain("vec_items");
      expect(tableNames).toContain("vec_embeddings");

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

  it("3. MCP exact 7 tools (<= 6000 chars, stdio === HTTP, descriptions <= 220), TOP_LEVEL_HELP <= 30, SKILL.md <= 25 & v0.10.0 CLI help contracts", async () => {
    const mcpHome = makeTempDir("meru-v0100-mcp-");
    const seed = await createMindEngine({ homeDir: mcpHome, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0100McpOrg",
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
      label: "v0100-mcp-gate",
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
      name: "v0100-gate-stdio",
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
    const httpClient = new Client({ name: "v0100-gate-http", version: "1.0.0" });
    const httpTransport = new StreamableHTTPClientTransport(
      new URL(`${srv.url}/mcp`),
      { requestInit: { headers: { Authorization: `Bearer ${tok.token}` } } },
    );
    await httpClient.connect(httpTransport);
    const httpTools = await httpClient.listTools();
    await httpClient.close();

    expect(stdioTools.tools).toHaveLength(7);
    expect(httpTools.tools).toEqual(stdioTools.tools);
    const wireLen = JSON.stringify(stdioTools).length;
    expect(wireLen).toBeLessThanOrEqual(6000);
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

    const writeHelp = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "write", "--help"],
      { encoding: "utf8" },
    );
    expect(writeHelp.status, writeHelp.stderr).toBe(0);
    for (const token of [
      "Kind consequences:",
      "decision",
      "--when",
      "finding",
      "receipt",
      "proposal",
      "--retires",
      "--because",
    ]) {
      expect(writeHelp.stdout).toContain(token);
    }

    const searchHelp = spawnSync(
      process.execPath,
      [path.resolve("dist/cli.js"), "search", "--help"],
      { encoding: "utf8" },
    );
    expect(searchHelp.status, searchHelp.stderr).toBe(0);
    for (const token of [
      "optional local vector",
      "evidenceState",
      "weak_only",
      "absentTerms",
      "llama-server",
    ]) {
      expect(searchHelp.stdout).toContain(token);
    }

    const skill = fs.readFileSync(
      path.resolve("skills/meru-mind/SKILL.md"),
      "utf8",
    );
    expect(skill.trim().split("\n").length).toBeLessThanOrEqual(25);
    for (const token of [
      "--when",
      "receipt",
      "--retires",
      "--because",
      "--about",
      "--supersedes",
      "weak_only",
      "absentTerms",
      "[weak]",
      ".md`/`",
      "human-authored decisions/rules",
      "redact",
    ]) {
      expect(skill, `SKILL.md missing v0.10.0 token: ${token}`).toContain(
        token,
      );
    }
  });

  it("4. Studio UI generated assets sync, OSS hygiene & CSP/XSS/Emoji safety", () => {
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

    expect(STRICT_UI_CSP).toContain("script-src 'self'");
    expect(STRICT_UI_CSP).not.toMatch(
      /script-src[^;]*(?:unsafe-inline|unsafe-eval)/i,
    );
    expect(buildUiCsp(["https://cdn.example.com"])).toContain(
      "script-src 'self'",
    );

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
      expect(Array.from(content.matchAll(forbiddenSinkRe))).toEqual([]);
      expect(Array.from(content.matchAll(emojiPresentationRe))).toEqual([]);
      expect(Array.from(content.matchAll(emojiVariationRe))).toEqual([]);
    }
  });

  it("5. Studio UI bug-fix & v0.10.0 behavioral assertions (cross-realm approval selectRealm, hover-bleed removal, Composer/Reader/Search)", async () => {
    // Bug 2 regression: hover bleed selector removed from styles.css & generated CSS
    const cssSource = fs.readFileSync(
      path.resolve("src/ui/shell/styles.css"),
      "utf8",
    );
    for (const css of [cssSource, DEFAULT_SHELL_CSS]) {
      expect(css).not.toContain(".reader-toolbar-right:hover .meru-icon-switch");
      expect(css).not.toContain(".presence-pane:hover .meru-icon-switch");
      expect(css).toContain(".meru-icon-switch:hover");
      expect(css).toContain(".meru-icon-switch:focus-within");
    }

    // Bug 1 source + VM behavioral regression: cross-realm approval switches realm BEFORE opening Reader
    const refreshFnSrc = extractBlock(
      DEFAULT_SHELL_JS,
      "async function refreshAfterRuleGovernanceCommit(",
    );
    expect(refreshFnSrc).toContain("targetRealmPath");
    expect(refreshFnSrc).toContain("selectRealm(targetRealmPath");
    const commitFnSrc = extractBlock(
      DEFAULT_SHELL_JS,
      "async function commitRuleFromPreview(",
    );
    expect(commitFnSrc).toContain("targetRealmPath: committedRealmPath");

    const callOrder: string[] = [];
    const vmState: Record<string, unknown> = {
      activeRealmPath: "/eng/core",
      navEpoch: 5,
      selectRealmSeq: 2,
      modal: null,
      openEntry: { id: "rec_prop_1", realmPath: "/eng/core" },
      realms: [{ path: "/" }, { path: "/eng/core" }, { path: "/ops" }],
      objectEntries: [],
      selectedObject: null,
      previousObject: { ref: "service:core" },
      actorActivity: null,
      objectSyncedChangeGen: 1,
      objectSyncedRef: "service:core",
      readerSyncedChangeGen: 1,
    };
    const sandbox: Record<string, unknown> = {
      state: vmState,
      refreshAll: async (opts: Record<string, unknown>) => {
        callOrder.push(`refreshAll:skipUrl=${String(opts.skipUrlSync)}`);
      },
      selectRealm: async (realmPath: string) => {
        vmState.selectRealmSeq = (vmState.selectRealmSeq as number) + 1;
        vmState.navEpoch = (vmState.navEpoch as number) + 1;
        vmState.activeRealmPath = realmPath;
        vmState.previousObject = null;
        callOrder.push(`selectRealm:${realmPath}`);
      },
      openEntryInCenter: async (id: string, opts: Record<string, unknown>) => {
        callOrder.push(
          `openEntry:${id}:realm=${String(vmState.activeRealmPath)}:fromObj=${String(opts.fromObject)}`,
        );
      },
      client: { show: async () => null },
      loadObjectEntries: async () => null,
      render: () => {},
    };
    vm.runInNewContext(refreshFnSrc, sandbox);
    await (
      sandbox.refreshAfterRuleGovernanceCommit as (
        opts: Record<string, unknown>,
      ) => Promise<void>
    )({
      createdEntryId: "rec_rule_ops",
      prevObjRef: "service:core",
      proposalId: "rec_prop_1",
      targetRealmPath: "/ops",
      navigateToEntry: true,
    });
    expect(callOrder).toEqual([
      "refreshAll:skipUrl=true",
      "selectRealm:/ops",
      "openEntry:rec_rule_ops:realm=/ops:fromObj=false",
    ]);

    // Bug 1 stale-async guard: rapid user navigation during selectRealm aborts openEntryInCenter
    const staleOrder: string[] = [];
    const staleState: Record<string, unknown> = {
      activeRealmPath: "/eng/core",
      navEpoch: 10,
      selectRealmSeq: 4,
      modal: null,
      openEntry: null,
      realms: [{ path: "/eng/core" }, { path: "/ops" }, { path: "/billing" }],
      objectEntries: [],
      selectedObject: null,
      previousObject: null,
      actorActivity: null,
    };
    const staleSandbox: Record<string, unknown> = {
      state: staleState,
      refreshAll: async () => {
        staleOrder.push("refreshAll");
      },
      selectRealm: async (realmPath: string) => {
        staleState.selectRealmSeq = (staleState.selectRealmSeq as number) + 1;
        staleState.navEpoch = (staleState.navEpoch as number) + 1;
        staleState.activeRealmPath = realmPath;
        staleOrder.push(`selectRealm:${realmPath}`);
        // Simulate rapid user click into /billing before selectRealm resolves
        await Promise.resolve();
        staleState.selectRealmSeq = (staleState.selectRealmSeq as number) + 1;
        staleState.navEpoch = (staleState.navEpoch as number) + 1;
        staleState.activeRealmPath = "/billing";
      },
      openEntryInCenter: async (id: string) => {
        staleOrder.push(`openEntry:${id}`);
      },
      client: { show: async () => null },
      loadObjectEntries: async () => null,
      render: () => {},
    };
    vm.runInNewContext(refreshFnSrc, staleSandbox);
    await (
      staleSandbox.refreshAfterRuleGovernanceCommit as (
        opts: Record<string, unknown>,
      ) => Promise<void>
    )({
      createdEntryId: "rec_rule_ops",
      targetRealmPath: "/ops",
      navigateToEntry: true,
    });
    expect(staleOrder).toEqual(["refreshAll", "selectRealm:/ops"]);

    // v0.10.0 Studio UI tokens present in synced shell JS
    for (const marker of [
      "composer-applies-when-input",
      "composer-receipt-hint",
      "composer-receipt-anchor-input",
      "reader-applies-when",
      "reader-retired-banner",
      "reader-view-retired-by",
      "reader-referenced-by",
      "inspector-referenced-by",
      "search-diagnostic-notice",
      "search-lead-tag",
      "search-historical-tag",
      "search-matched-attachment-body",
      "kindReceipt",
      "statusRetired",
    ]) {
      expect(
        DEFAULT_SHELL_JS,
        `Synced Studio JS missing v0.10.0 marker: ${marker}`,
      ).toContain(marker);
    }
  });

  it("7. SqliteDb.prepare().run() tolerates 64-bit FTS5 shadow last_insert_rowid (>= 2^53) without ERR_OUT_OF_RANGE", async () => {
    const dir = makeTempDir("meru-v0100-bigint-rowid-");
    const engine = await createMindEngine({ homeDir: dir });
    try {
      const dbInternal = (
        engine.db as unknown as {
          db: {
            exec(sql: string): void;
            prepare(sql: string): {
              run(...args: unknown[]): {
                changes: number | bigint;
                lastInsertRowid: number | bigint;
              };
              get(...args: unknown[]): Record<string, unknown> | undefined;
            };
          };
        }
      ).db;
      dbInternal.exec(
        "CREATE TEMP TABLE _t_big_rowid (id INTEGER PRIMARY KEY, val TEXT);",
      );
      dbInternal.exec(
        "CREATE TEMP TABLE _t_other_tbl (id INTEGER PRIMARY KEY, val TEXT);",
      );
      const bigId = 9008023888461824n; // 0x2000c000000000 > Number.MAX_SAFE_INTEGER (FTS5 segment block id)
      const insRes = dbInternal
        .prepare("INSERT INTO _t_big_rowid (id, val) VALUES (?, ?)")
        .run(bigId, "fts5-shadow");
      expect(insRes.changes).toBe(1);
      expect(insRes.lastInsertRowid).toBe(bigId);

      // Connection-wide sqlite3_last_insert_rowid() is still bigId: an unrelated DELETE must not throw ERR_OUT_OF_RANGE.
      const delRes = dbInternal
        .prepare("DELETE FROM _t_other_tbl WHERE id = ?")
        .run(1);
      expect(delRes.changes).toBe(0);
      expect(delRes.lastInsertRowid).toBe(bigId);

      // Subsequent normal SELECTs must still return JS numbers, not BigInts.
      const selRow = dbInternal.prepare("SELECT 42 AS n").get();
      expect(typeof selRow?.n).toBe("number");
      expect(selRow?.n).toBe(42);
    } finally {
      await engine.close();
    }
  });

  it("8. B-P1-5: Studio opens descendant seabed hits returned by default search (palette, canvas, URL) while preserving sibling/mount ACLs", async () => {
    const dir = makeTempDir("meru-v0100-bp15-");
    const seed = await createMindEngine({ homeDir: dir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "Bp15Org",
      policy: "tree",
    });
    const admin = { id: "alice", kind: "human" as const, role: "admin" as const };
    const parent = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "parent",
      name: "Parent",
      actor: admin,
    });
    const child = seed.ledger.createRealm({
      orgId: org.id,
      parentId: parent.id,
      slug: "child",
      name: "Child",
      actor: admin,
    });
    const sibling = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sibling",
      name: "Sibling",
      actor: admin,
    });
    const mountedRo = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "mounted-ro",
      name: "Mounted RO",
      actor: admin,
    });
    seed.ledger.mountRealm({
      actor: admin,
      viewerRealmId: parent.id,
      targetRealmId: mountedRo.id,
      scope: "ledger",
    });

    const childSea = await seed.ledger.captureSeabed({
      actor: admin,
      viewerRealmId: child.id,
      kind: "artifact",
      text: "DESC_SEABED_OPEN_901 child artifact log",
    });
    const siblingSea = await seed.ledger.captureSeabed({
      actor: admin,
      viewerRealmId: sibling.id,
      kind: "artifact",
      text: "DESC_SEABED_OPEN_901 sibling secret log",
    });
    const mountedSea = await seed.ledger.captureSeabed({
      actor: admin,
      viewerRealmId: mountedRo.id,
      kind: "artifact",
      text: "DESC_SEABED_OPEN_901 ledger-only mount log",
    });

    const parentTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: admin.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: parent.id,
      createdBy: admin.id,
      label: "bp15-parent",
    });
    await seed.close();

    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const authHeaders = { Authorization: `Bearer ${parentTok.token}` };

    // Default /v1/search (without include_descendant_seabed) finds active authorized descendant seabed only
    const searchResp = await fetch(
      `${srv.url}/v1/search?query=DESC_SEABED_OPEN_901`,
      { headers: authHeaders },
    );
    expect(searchResp.status).toBe(200);
    const searchData = (await searchResp.json()) as {
      items: Array<{ id: string; sourceType: string; realmPath?: string }>;
    };
    expect(searchData.items.map((it) => it.id)).toEqual([childSea.id]);
    expect(searchData.items[0]!.sourceType).toBe("seabed");

    // Opening that child sea_ with include_descendant_seabed=true succeeds
    const showOk = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(childSea.id)}&full=true&include_descendant_seabed=true`,
      { headers: authHeaders },
    );
    expect(showOk.status).toBe(200);
    const showOkJson = (await showOk.json()) as {
      refType: string;
      entry: { kind: string; seabed: { id: string } };
    };
    expect(showOkJson.refType).toBe("entry");
    expect(showOkJson.entry.kind).toBe("seabed");
    expect(showOkJson.entry.seabed.id).toBe(childSea.id);

    // Sibling and ledger-only @mount seabed remain strictly denied (404) even with include_descendant_seabed=true
    for (const deniedId of [siblingSea.id, mountedSea.id]) {
      const deniedResp = await fetch(
        `${srv.url}/v1/show?ref=${encodeURIComponent(deniedId)}&full=true&include_descendant_seabed=true`,
        { headers: authHeaders },
      );
      expect(deniedResp.status).toBe(404);
    }

    // Studio VM verification: fetchFlatEntry & openEntryInCenter auto-enable include_descendant_seabed=true for sea_ entries
    const fetchFlatSrc = extractBlock(DEFAULT_SHELL_JS, "async function fetchFlatEntry(");
    const openEntrySrc = extractBlock(DEFAULT_SHELL_JS, "async function openEntryInCenter(");
    const showCalls: Array<{ ref: string; params: Record<string, unknown> }> = [];
    const vmState: Record<string, unknown> = {
      navEpoch: 1,
      serverChangeGen: 0,
      openEntry: null,
      focusedEntryId: null,
      focusedEntry: null,
      selectedObject: null,
      previousObject: null,
      selectedChain: null,
      realms: [{ path: "/parent" }, { path: "/parent/child" }],
      inspectorOpen: false,
      readerView: "md",
      savedListScrollTop: 0,
    };
    const sandbox: Record<string, unknown> = {
      state: vmState,
      pendingCursorSyncPromise: null,
      window: { innerWidth: 1440 },
      document: { querySelector: () => null },
      advanceNavEpoch: () => {
        vmState.navEpoch = Number(vmState.navEpoch) + 1;
        return vmState.navEpoch;
      },
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      pickInitialReaderView: () => "md",
      expandAncestorsForPath: () => {},
      syncUrlFromState: () => {},
      render: () => {},
      renderWithNav: () => {},
      syncStudioSelfCursor: async () => {},
      showToast: () => {},
      st: (k: string) => k,
      client: {
        show: async (ref: string, params: Record<string, unknown>) => {
          showCalls.push({ ref, params });
          if (ref.startsWith("sea_")) {
            return {
              refType: "entry",
              content: "Child seabed content",
              attachments: [],
              entry: {
                kind: "seabed",
                realmPath: "/parent/child",
                objectIds: [],
                objectRefs: [],
                resourceTags: [],
                seabed: { id: ref, kind: "artifact", status: "evidence", redactedAt: null },
              },
            };
          }
          return {
            refType: "entry",
            content: "Plain record content",
            attachments: [],
            entry: {
              kind: "record",
              realmPath: "/parent",
              objectIds: [],
              objectRefs: [],
              resourceTags: [],
              record: { id: ref, kind: "finding", title: "Plain", status: "active", redactedAt: null },
            },
          };
        },
        chain: async () => null,
      },
    };
    vm.runInNewContext([fetchFlatSrc, openEntrySrc].join("\n\n"), sandbox);

    const vmOpen = sandbox.openEntryInCenter as (
      id: string,
      opts?: Record<string, unknown>,
    ) => Promise<void>;

    // Even when search toggle state is off (includeDescendantSeabed: false), opening a sea_ hit sends include_descendant_seabed="true"
    await vmOpen(childSea.id, { fromSearch: true, includeDescendantSeabed: false });
    expect(showCalls[0]).toEqual({
      ref: childSea.id,
      params: { full: true, include_descendant_seabed: "true" },
    });
    expect((vmState.openEntry as { id: string; includeDescendantSeabed?: boolean }).id).toBe(childSea.id);
    expect((vmState.openEntry as { includeDescendantSeabed?: boolean }).includeDescendantSeabed).toBe(true);

    // Ordinary rec_ hit with includeDescendantSeabed: false omits include_descendant_seabed
    await vmOpen("rec_plain_901", { fromSearch: true, includeDescendantSeabed: false });
    expect(showCalls[1]).toEqual({
      ref: "rec_plain_901",
      params: { full: true },
    });
    expect((vmState.openEntry as { includeDescendantSeabed?: boolean }).includeDescendantSeabed).toBeUndefined();

    // Source contracts: search result row passes item to onSelectEntry, palette keyboard Enter passes item, URL boot/popstate handles sea_
    expect(extractBlock(DEFAULT_SHELL_JS, "function renderSearchEntryResults(")).toContain(
      "onSelectEntry(item.id, item)",
    );
    expect(DEFAULT_SHELL_JS).toContain("registerOption(row, () => openPaletteEntry(item.id, item))");
    expect(extractBlock(DEFAULT_SHELL_JS, "async function boot(")).toContain(
      'String(initialUrl.entryId || "").startsWith("sea_")',
    );
    expect(extractBlock(DEFAULT_SHELL_JS, "async function applyUrlStateFromLocation(")).toContain(
      'String(parsed.entryId || "").startsWith("sea_")',
    );
  });

  it("9. B-P2-8: Studio Composer appliesWhen counts Unicode code points without UTF-16 maxLength truncation", async () => {
    // Source & CSS contracts: no UTF-16 HTML maxLength cap on appliesWhen input; live code-point counter & error present
    expect(DEFAULT_SHELL_JS).not.toContain("appliesWhenInp.maxLength");
    expect(DEFAULT_SHELL_JS).toContain('appliesWhenCounter.dataset.ui = "composer-applies-when-counter"');
    expect(DEFAULT_SHELL_JS).toContain('appliesWhenErr.dataset.ui = "composer-applies-when-error"');
    expect(DEFAULT_SHELL_JS).toContain("syncAppliesWhenValidation");
    expect(DEFAULT_SHELL_CSS).toContain(".composer-field-counter.is-over-limit");
    expect(DEFAULT_SHELL_CSS).toContain(".composer-single-input.is-invalid");
    expect(DEFAULT_SHELL_CSS).toContain(".composer-field-error");

    // VM test for submitComposer(): 100 & 160 supplementary Unicode code points (200 & 320 UTF-16 code units) succeed; 161 is blocked
    const submitSrc = extractBlock(DEFAULT_SHELL_JS, "async function submitComposer(");
    const writes: Array<Record<string, unknown>> = [];
    const vmState: Record<string, unknown> = {
      writeSubmitting: false,
      writeKind: "decision",
      writeTitle: "Unicode Decision Condition Test",
      writeAppliesWhen: "",
      writeBody: "Body text",
      writeTargetRealmPath: "/",
      activeRealmPath: "/",
      writeSupersedes: [],
      writeAbout: [],
      writeError: null,
      composerSessionSeq: 1,
      modal: "write",
      openEntry: null,
      selectedObject: null,
      previousObject: null,
      actorActivity: null,
    };
    const sandbox: Record<string, unknown> = {
      state: vmState,
      st: (k: string, ...args: unknown[]) => `${k}:${args.join(",")}`,
      renderModalLayer: () => {},
      closeModal: () => {},
      showToast: () => {},
      refreshAll: async () => {},
      openEntryInCenter: async () => {},
      loadObjectEntries: async () => null,
      isRuleComposerOperation: () => false,
      parseSecretGuardError: () => null,
      client: {
        write: async (payload: Record<string, unknown>) => {
          writes.push(payload);
          return { record: { id: "rec_unicode_ok" } };
        },
        show: async () => null,
      },
    };
    vm.runInNewContext(submitSrc, sandbox);
    const vmSubmit = sandbox.submitComposer as () => Promise<void>;

    // 100 supplementary CJK Extension B code points (200 UTF-16 code units)
    const cp100 = "\u{20000}".repeat(100);
    expect(cp100.length).toBe(200);
    expect(Array.from(cp100).length).toBe(100);
    vmState.writeAppliesWhen = cp100;
    vmState.writeTitle = "Unicode 100 CP Decision";
    await vmSubmit();
    expect(vmState.writeError).toBeNull();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.appliesWhen).toBe(cp100);

    // Exactly 160 supplementary code points (320 UTF-16 code units)
    const cp160 = "\u{20000}".repeat(160);
    expect(cp160.length).toBe(320);
    expect(Array.from(cp160).length).toBe(160);
    vmState.writeAppliesWhen = cp160;
    vmState.writeTitle = "Unicode 160 CP Decision";
    await vmSubmit();
    expect(vmState.writeError).toBeNull();
    expect(writes).toHaveLength(2);
    expect(writes[1]!.appliesWhen).toBe(cp160);

    // 161 supplementary code points -> rejected cleanly with code-point count 161, NOT submitted
    const cp161 = "\u{20000}".repeat(161);
    expect(Array.from(cp161).length).toBe(161);
    vmState.writeAppliesWhen = cp161;
    vmState.writeTitle = "Unicode 161 CP Decision";
    await vmSubmit();
    expect(writes).toHaveLength(2);
    expect((vmState.writeError as { text: string }).text).toContain("composerAppliesWhenTooLong:161,160");

    // Backend HTTP /v1/write parity: accepts 160 supplementary code points untruncated, rejects 161
    const dir = makeTempDir("meru-v0100-bp28-");
    const seed = await createMindEngine({ homeDir: dir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({ name: "Bp28Org", policy: "tree" });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: "alice",
      label: "bp28-root",
    });
    await seed.close();

    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const okRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "decision",
        title: "Backend 160 Supplementary CP Decision",
        appliesWhen: cp160,
        body: "Verifying code-point boundary parity.",
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { record: { appliesWhen: string } };
    expect(okJson.record.appliesWhen).toBe(cp160);
    expect(Array.from(okJson.record.appliesWhen).length).toBe(160);

    const errRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "decision",
        title: "Backend 161 Supplementary CP Decision",
        appliesWhen: cp161,
        body: "Should reject 161 code points.",
      }),
    });
    expect(errRes.status).toBe(400);
  });
});
