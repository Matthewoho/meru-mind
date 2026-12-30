import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import v8 from "node:v8";
import { Worker } from "node:worker_threads";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RE2JS } from "re2js";
import {
  anyTextMatchesGrep,
  closeGrepWorker,
  createAuthToken,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  formatGrepMarkdown,
  getDefaultGrepExecutor,
  LocalMindSurface,
  MERU_MIND_VERSION,
  MindError,
  parseGrepPatterns,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  startMindServer,
  VALID_PULSE_ACTION_OPS,
  type Actor,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import {
  grepResultHasSeabedMatch,
  matchBlocksToDescriptor,
} from "../src/engine/grep.js";
import { compileGrepRegexPlan } from "../src/engine/grep-regex.js";
import { createMindMcpServer } from "../src/mcp.js";
import { BASH_SHELL } from "./helpers/shells.js";

const execFileAsync = promisify(execFile);
const RELEASE_VERSION = "0.10.4";
const CLI_BIN = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

const HUMAN_ACTOR: Actor = { id: "alice", kind: "human" };
const AGENT_ACTOR: Actor = { id: "agent-v0104", kind: "agent", family: "codex" };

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

afterEach(async () => {
  while (openRawServers.length > 0) {
    const raw = openRawServers.pop()!;
    await new Promise<void>((resolve) => raw.close(() => resolve()));
  }
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  await closeGrepWorker();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.4 Canonical Release Gates", () => {
  it("1. Version parity (0.10.4), exact re2js@2.13.1 pin, dist/engine/grep-worker.mjs artifact & doc/deploy alignment", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { version: string; dependencies: Record<string, string> };
    expect(pkg.version).toBe(RELEASE_VERSION);
    expect(pkg.dependencies.re2js).toBe("2.13.1");
    expect(MERU_MIND_VERSION).toBe(RELEASE_VERSION);

    const versionTs = fs.readFileSync(path.resolve("src/version.ts"), "utf8");
    expect(versionTs).toContain(`return "${RELEASE_VERSION}"`);

    // Worker artifact emitted in dist/ and Dockerfile copies full dist/
    expect(
      fs.existsSync(path.resolve("dist/engine/grep-worker.mjs")),
      "dist/engine/grep-worker.mjs must exist after pnpm build",
    ).toBe(true);
    const dockerfile = fs.readFileSync(
      path.resolve("deploy/Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain("COPY --from=builder /app/dist ./dist");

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
    expect(changelog).toContain("re2-v1");
    expect(changelog).toContain("grep-worker.mjs");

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
      "openspec/specs/recall-and-redaction/spec.md",
    ]) {
      expect(
        fs.readFileSync(path.resolve(rel), "utf8"),
        `${rel} must mention ${RELEASE_VERSION}`,
      ).toContain(RELEASE_VERSION);
    }

    const cliVer = spawnSync(process.execPath, [CLI_BIN, "--version"], {
      encoding: "utf8",
    });
    expect(cliVer.status, cliVer.stderr).toBe(0);
    expect(cliVer.stdout.trim()).toBe(RELEASE_VERSION);
  });

  it("2. Hard invariants: Schema v19 (34 tables, 39 indexes, 0 sqlite_stat%), WireErrorCode = 11, Pulse 5/20", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v0104-schema-");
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

  it("3. Disclosure budgets: SKILL.md <= 25 lines, TOP_LEVEL_HELP <= 30 lines, grep --help ASCII \\b line, UI sync & OSS hygiene", () => {
    const emojiPresentationRe = /\p{Emoji_Presentation}/u;
    const emojiVariationRe = /.\uFE0F/u;

    const skillText = fs.readFileSync(
      path.resolve("skills/meru-mind/SKILL.md"),
      "utf8",
    );
    const skillLines = skillText.trimEnd().split("\n");
    expect(skillLines.length).toBeLessThanOrEqual(25);
    expect(skillText).not.toMatch(emojiPresentationRe);
    expect(skillText).not.toMatch(emojiVariationRe);
    expect(skillText).toContain("foo.*(bar|baz)");
    expect(skillText).toContain("-F");
    expect(skillText).toContain("INVALID_INPUT");

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const helpRun = spawnSync(process.execPath, [CLI_BIN, "--help"], {
      encoding: "utf8",
    });
    expect(helpRun.status, helpRun.stderr).toBe(0);
    expect(helpRun.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const grepHelp = spawnSync(process.execPath, [CLI_BIN, "grep", "--help"], {
      encoding: "utf8",
    });
    expect(grepHelp.status, grepHelp.stderr).toBe(0);
    expect(grepHelp.stdout).toContain(
      "\\b and \\B use ASCII word boundaries. For Chinese text, search without \\b.",
    );
    expect(grepHelp.stdout).toContain("foo.*(bar|baz)");
    expect(grepHelp.stdout).toContain("-s, --case-sensitive");
    expect(grepHelp.stdout).toContain("-F, --literal");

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

  it("4. MCP strictly 7 tools, wire JSON <= 6000 chars, each desc <= 220 chars, stdio === HTTP parity & mode=grep end-to-end", async () => {
    const homeDir = makeTempDir("meru-v0104-mcp-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0104McpOrg",
      policy: "tree",
    });
    await seed.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "MCP regex probe",
      payload: { body: "cc-connect 已在网关侧彻底停用\na|b literal pipe line" },
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-v0104-mcp",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "v0104-mcp",
      createdBy: "alice",
    });
    await seed.close();

    const stdioMcp = await createMindMcpServer({
      homeDir,
      viewerRealmId: rootRealm.id,
      actorId: "agent-v0104-mcp",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(serverTransport);
    const stdioClient = new Client({
      name: "v0104-stdio-gate",
      version: "1.0.0",
    });
    await stdioClient.connect(clientTransport);
    const stdioTools = await stdioClient.listTools();
    const stdioGrep = await stdioClient.callTool({
      name: "mind_search",
      arguments: {
        mode: "grep",
        query: "cc-connect.*(关掉|停用)",
      },
    });
    const stdioGrepJson = JSON.parse(
      ((stdioGrep.content as Array<{ text: string }>)[0]!).text,
    ) as { dialect: string; totalMatched: number };
    expect(stdioGrepJson.dialect).toBe("re2-v1");
    expect(stdioGrepJson.totalMatched).toBe(1);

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

    const httpClient = new Client({ name: "v0104-http-gate", version: "1.0.0" });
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

      const searchTool = stdioTools.tools.find((t) => t.name === "mind_search");
      expect(searchTool?.description).toBe(
        "[read] Search visible memory (FTS5) or line regex (mode=grep, foo.*(bar|baz), literal=true for fixed text). Optional in, about, sort (relevance|recent), context (0-2 for grep).",
      );

      const wireJson = JSON.stringify(stdioTools);
      expect(wireJson.length).toBeLessThanOrEqual(6000);
      for (const tool of stdioTools.tools) {
        const desc = tool.description ?? "";
        expect(desc.length, `${tool.name} desc > 220`).toBeLessThanOrEqual(220);
        expect(desc.length, `${tool.name} desc empty`).toBeGreaterThan(0);
      }

      const httpRegex = await httpClient.callTool({
        name: "mind_search",
        arguments: { mode: "grep", query: "cc-connect.*(关掉|停用)" },
      });
      const httpRegexJson = JSON.parse(
        ((httpRegex.content as Array<{ text: string }>)[0]!).text,
      ) as { dialect: string; totalMatched: number };
      expect(httpRegexJson.dialect).toBe("re2-v1");
      expect(httpRegexJson.totalMatched).toBe(1);

      const httpFixed = await httpClient.callTool({
        name: "mind_search",
        arguments: { mode: "grep", query: "a|b", literal: true },
      });
      const httpFixedJson = JSON.parse(
        ((httpFixed.content as Array<{ text: string }>)[0]!).text,
      ) as { dialect: string; totalMatched: number };
      expect(httpFixedJson.dialect).toBe("fixed-v1");
      expect(httpFixedJson.totalMatched).toBe(1);
    } finally {
      await httpClient.close().catch(() => {});
    }
  });

  it("5. End-to-end SeaEngine.grep(): lazy Worker skip on safe pure literal, regex execution, two-window long-span excerpt, escaped aliasHints, off-page seabed tracking & invalid regex rejection", async () => {
    await closeGrepWorker();
    const spawnBefore = getDefaultGrepExecutor().getStats().spawnCount;

    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-e2e-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "V0104E2EOrg",
      policy: "open",
    });

    // Visible object with regex-metachar alias to verify regex-escaped aliasTip command
    engine.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "edge.gw[0]",
      aliases: ["cc-connect"],
    });

    // Long-span record (>200 chars between head and tail) + literal pipe + case variants
    const longSpanBody = `前置记录：cc-connect 路由通道调整${"甲".repeat(200)}最终确认关闭旧入口，完毕`;
    const mainRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When deprecating legacy cc-connect webhook",
      title: "cc-connect legacy route shutdown",
      payload: {
        body: `${longSpanBody}\nExact pipe a|b token\nRedis uppercase line`,
      },
      occurredAt: "2026-12-28T10:00:00.000Z",
    });

    // Push seabed off page 1 using 4 findings
    for (let i = 0; i < 4; i += 1) {
      await engine.ledger.appendRecord({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: `SEABED_PUSH_${i} conclusion`,
        payload: { body: `SEABED_PUSH token in finding ${i}` },
        occurredAt: `2026-12-2${i}T10:00:00.000Z`,
      });
    }
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "message",
      text: "SEABED_PUSH token inside raw seabed message",
      occurredAt: "2026-12-01T10:00:00.000Z",
    });

    // (a) Safe pure-literal regex MUST NOT spawn the Worker!
    const pureLitRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "cc-connect",
    });
    expect(pureLitRes.dialect).toBe("re2-v1");
    expect(pureLitRes.totalMatched).toBe(1);
    expect(getDefaultGrepExecutor().getStats().spawnCount).toBe(spawnBefore);

    // (b) Non-trivial regex spawns 1 lazy Worker, slices long span with two-window head+tail (<= 160 cp),
    //     and emits provable aliasHints with regex-escaped suggestion in Markdown!
    const regexRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "cc-connect.*(关闭|停用)",
    });
    expect(regexRes.dialect).toBe("re2-v1");
    expect(regexRes.totalMatched).toBe(1);
    expect(regexRes.items[0]!.id).toBe(mainRec.id);
    expect(getDefaultGrepExecutor().getStats().spawnCount).toBe(
      spawnBefore + 1,
    );
    const spanLine = regexRes.items[0]!.lines[0]!.text;
    expect(Array.from(spanLine).length).toBeLessThanOrEqual(160);
    expect(spanLine).toContain("cc-connect");
    expect(spanLine).toContain("关闭");
    expect(spanLine).toContain(" … ");
    expect(regexRes.aliasHints?.some((h) => !h.ambiguous && h.alias === "cc-connect")).toBe(true);

    const md = formatGrepMarkdown(regexRes);
    expect(md).toContain("[regex]");
    expect(md).toContain("grep does not auto-expand aliases");
    expect(md).toContain("edge\\.gw\\[0\\]");

    // Wildcarded alias pattern MUST NOT emit aliasHints
    const wildcardAliasRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "cc.conne?t",
    });
    expect(wildcardAliasRes.aliasHints).toBeUndefined();

    // (c) `\|` matches literal pipe ONLY (NOT OR!)
    const pipeRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "a\\|b",
    });
    expect(pipeRes.items.map((i) => i.id)).toEqual([mainRec.id]);
    const pipeMiss = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "onlyA\\|missingB",
    });
    expect(pipeMiss.totalMatched).toBe(0);

    // (d) Leading (?i) / (?-i) & conflict with explicit -s
    const csInlineHit = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "(?-i)Redis",
    });
    expect(csInlineHit.caseSensitive).toBe(true);
    expect(csInlineHit.totalMatched).toBe(1);
    const csInlineMiss = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "(?-i)redis",
    });
    expect(csInlineMiss.totalMatched).toBe(0);

    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "(?i)Redis",
        caseSensitive: true,
        caseSensitiveExplicit: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Invalid/too-broad regex throws INVALID_INPUT with -F recovery hint (never silent fallback)
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "[a-z]+",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { try: expect.stringContaining("-F") },
    });

    // (e) Off-page seabed tracking & full-scan countsByKind
    const page1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "SEABED_PUSH.*token",
      limit: 2,
    });
    expect(page1.items).toHaveLength(2);
    expect(page1.items.every((i) => i.sourceType === "record")).toBe(true);
    expect(page1.totalMatched).toBe(5);
    expect(page1.countsByKind).toEqual({ finding: 4, message: 1 });
    expect(grepResultHasSeabedMatch(page1)).toBe(true);
  });

  it("6. Deep-pagination Option B secondary hydration, g2: cursor enforcement, g1: rejection & S0==S1 drift retry/cursor_stale", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-hydration-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "V0104HydrationOrg",
      policy: "open",
    });

    for (let i = 0; i < 30; i += 1) {
      await engine.ledger.appendRecord({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: `DEEP_PAGE item ${String(i).padStart(2, "0")}`,
        payload: {
          body: `line0\nDEEP_HYDRATE_${String(i).padStart(2, "0")} regex target\nline2`,
        },
        occurredAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T10:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    // Legacy g1: cursor MUST be rejected cleanly with INVALID_INPUT + cursor_stale
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "DEEP_HYDRATE_\\d{2}",
        cursor: "g1:5:0123456789abcdef",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "cursor_stale" },
    });

    // Walk deep pages with limit=5 and verify Option B hydrates only final-page <=5 items on page 6
    let cursor: string | undefined;
    const seen = new Set<string>();
    let pageCount = 0;
    const origGetRecsByIds = engine.db.getRecordsByIds.bind(engine.db);
    let lastPageFinalHydrateSize = 0;

    while (true) {
      const sizesThisCall: number[] = [];
      engine.db.getRecordsByIds = (ids) => {
        sizesThisCall.push(ids.length);
        return origGetRecsByIds(ids);
      };
      const page = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "DEEP_HYDRATE_\\d{2}",
        context: 1,
        limit: 5,
        cursor,
      });
      engine.db.getRecordsByIds = origGetRecsByIds;

      pageCount += 1;
      expect(page.totalMatched).toBe(30);
      expect(page.items).toHaveLength(5);
      for (const it of page.items) {
        expect(seen.has(it.id)).toBe(false);
        seen.add(it.id);
        expect(it.lines[0]!.contextBefore).toEqual(["line0"]);
        expect(it.lines[0]!.contextAfter).toEqual(["line2"]);
      }
      lastPageFinalHydrateSize = sizesThisCall[sizesThisCall.length - 1]!;
      if (!page.nextCursor) break;
      expect(page.nextCursor).toMatch(/^g2:\d+:[0-9a-f]{16}$/);

      // Dialect mismatch on g2: cursor MUST throw cursor_scope_mismatch
      if (pageCount === 1) {
        await expect(
          engine.sea.grep({
            actor: AGENT_ACTOR,
            viewerRealmId: rootRealm.id,
            pattern: "DEEP_HYDRATE_\\d{2}",
            literal: true,
            context: 1,
            limit: 5,
            cursor: page.nextCursor,
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          details: { reason: "cursor_scope_mismatch" },
        });
      }
      cursor = page.nextCursor;
    }
    expect(pageCount).toBe(6);
    expect(seen.size).toBe(30);
    // Final-page hydration batch reads ONLY the 5 final-page records, not all 30!
    expect(lastPageFinalHydrateSize).toBe(5);

    // S0 == S1 drift: mutating mid-scan retries page 1 once cleanly, and throws cursor_stale with cursor
    const page1Before = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "DEEP_HYDRATE_\\d{2}",
      limit: 5,
    });

    let injectedDrift = false;
    const origGetRecsForDrift = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      const out = origGetRecsForDrift(ids);
      if (!injectedDrift) {
        injectedDrift = true;
        // Schedule a real committed write between scan batch and S1 final transaction
        setImmediate(() => {
          void engine.ledger.appendRecord({
            actor: AGENT_ACTOR,
            viewerRealmId: rootRealm.id,
            targetRealmId: rootRealm.id,
            kind: "finding",
            title: "DRIFT_INJECTED finding",
            payload: { body: "DEEP_HYDRATE_99 drifted item" },
            occurredAt: "2026-12-30T12:00:00.000Z",
          });
        });
      }
      return out;
    };
    try {
      const retried = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "DEEP_HYDRATE_\\d{2}",
        limit: 5,
      });
      expect(injectedDrift).toBe(true);
      // Retried cleanly and observed the newly committed 31st matching record!
      expect(retried.totalMatched).toBe(31);
      expect(retried.items[0]!.title).toBe("DRIFT_INJECTED finding");
    } finally {
      engine.db.getRecordsByIds = origGetRecsForDrift;
    }

    // Cursor page after DB drift MUST fail with cursor_stale
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "DEEP_HYDRATE_\\d{2}",
        limit: 5,
        cursor: page1Before.nextCursor!,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "cursor_stale" },
    });
  });

  it("7. HTTP /v1/grep, RemoteMindSurface old-server dialect guard (fail-closed UNAVAILABLE), CLI -s/-F/(?-i)/\\|/exit-0 & hidden-realm zero-diff", async () => {
    const homeDir = makeTempDir("meru-v0104-http-cli-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V0104TreeOrg",
      policy: "tree",
    });
    const alpha = seed.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = seed.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });
    await seed.ledger.appendRecord({
      actor: HUMAN_ACTOR,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "finding",
      title: "Alpha Redis gateway",
      payload: { body: "Redis-Prod pipe a|b and cc-connect 停用" },
      occurredAt: "2026-12-20T10:00:00.000Z",
    });
    const tokAlpha = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-alpha",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: alpha.id,
      label: "alpha",
      createdBy: "alice",
    });

    // Capture baseline in /alpha BEFORE populating hidden sibling /beta
    const beforeHidden = await seed.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alpha.id,
      pattern: "cc-connect.*(关掉|停用)|Redis-Prod",
      limit: 10,
    });

    // Populate hidden sibling /beta with matching record, seabed, and colliding alias
    seed.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: beta.id,
      kind: "service",
      name: "hidden-beta-svc",
      aliases: ["cc-connect"],
    });
    await seed.ledger.appendRecord({
      actor: HUMAN_ACTOR,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "decision",
      appliesWhen: "Hidden beta policy",
      title: "Hidden Beta Redis-Prod",
      payload: { body: "cc-connect 关掉 in hidden sibling beta" },
      occurredAt: "2026-12-25T10:00:00.000Z",
    });
    await seed.ledger.captureSeabed({
      actor: HUMAN_ACTOR,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "message",
      text: "Redis-Prod hidden seabed message",
      occurredAt: "2026-12-26T10:00:00.000Z",
    });

    // Hidden-realm differential ZERO-DIFF proof
    const afterHidden = await seed.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alpha.id,
      pattern: "cc-connect.*(关掉|停用)|Redis-Prod",
      limit: 10,
    });
    expect(afterHidden).toEqual(beforeHidden);
    expect(afterHidden.aliasHints).toBeUndefined();
    expect(grepResultHasSeabedMatch(afterHidden)).toBe(false);
    await seed.close();

    // Real HTTP server + RemoteMindSurface end-to-end
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const remote = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tokAlpha.token,
    });
    const remoteRegex = await remote.grep({
      pattern: "cc-connect.*停用",
    });
    expect(remoteRegex.dialect).toBe("re2-v1");
    expect(remoteRegex.totalMatched).toBe(1);

    const remoteCsHit = await remote.grep({
      pattern: "Redis-Prod",
      caseSensitive: true,
    });
    expect(remoteCsHit.totalMatched).toBe(1);
    const remoteCsMiss = await remote.grep({
      pattern: "redis-prod",
      caseSensitive: true,
    });
    expect(remoteCsMiss.totalMatched).toBe(0);

    await expect(
      remote.grep({
        pattern: "(?i)Redis-Prod",
        caseSensitive: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // CLI subprocess tests against remote server (verifying -s, -F, (?-i), \|, invalid regex, clean exit 0)
    const cliEnv = {
      ...process.env,
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: tokAlpha.token,
    };
    const cliRegex = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_BIN, "grep", "cc-connect.*(关掉|停用)", "--json"],
      { env: cliEnv, timeout: 10_000 },
    );
    const cliRegexOut = JSON.parse(cliRegex.stdout) as {
      dialect: string;
      totalMatched: number;
    };
    expect(cliRegexOut.dialect).toBe("re2-v1");
    expect(cliRegexOut.totalMatched).toBe(1);

    const cliShortS = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_BIN, "grep", "-s", "redis-prod", "--json"],
      { env: cliEnv, timeout: 10_000 },
    );
    expect(JSON.parse(cliShortS.stdout).totalMatched).toBe(0);

    const cliFixed = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_BIN, "grep", "-F", "a|b", "--json"],
      { env: cliEnv, timeout: 10_000 },
    );
    expect(JSON.parse(cliFixed.stdout).dialect).toBe("fixed-v1");
    expect(JSON.parse(cliFixed.stdout).totalMatched).toBe(1);

    let conflictErr: { code?: number | string; stderr?: string } | null = null;
    try {
      await execFileAsync(
        process.execPath,
        ["--no-warnings", CLI_BIN, "grep", "-s", "(?i)Redis-Prod"],
        { env: cliEnv, timeout: 10_000 },
      );
    } catch (err) {
      conflictErr = err as { code?: number | string; stderr?: string };
    }
    expect(conflictErr).not.toBeNull();
    expect(conflictErr!.code).toBe(1);
    expect(conflictErr!.stderr ?? "").toContain("Conflicting case-sensitivity");

    // Local standalone CLI regex grep exits cleanly with code 0 (Worker .unref() + closeGrepWorker())
    await srv.close();
    openServers.pop();
    const localCli = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        CLI_BIN,
        "--home",
        homeDir,
        "grep",
        "cc-connect.*(关掉|停用)",
        "--json",
      ],
      {
        env: {
          ...process.env,
          MERU_MIND_URL: "",
          MERU_MIND_TOKEN: "",
          MERU_MIND_VIEWER_REALM_ID: alpha.id,
        },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(localCli.status, localCli.stderr).toBe(0);
    const localOut = JSON.parse(localCli.stdout) as {
      dialect: string;
      totalMatched: number;
    };
    expect(localOut.dialect).toBe("re2-v1");
    expect(localOut.totalMatched).toBe(1);

    // Mock legacy pre-v0.10.4 server lacking `dialect` field:
    // RemoteMindSurface MUST fail closed with UNAVAILABLE on default regex, while allowing literal: true
    const legacyServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/whoami") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: "0.10.3",
            org: { id: "org_legacy", name: "LegacyOrg", policy: "open" },
            bound: {
              realmId: "realm_root",
              realmPath: "/",
              source: "token",
            },
            actor: { id: "agent-legacy", kind: "agent" },
            write: { scope: "self" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1/grep") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            mode: "grep",
            pattern: url.searchParams.get("pattern") ?? "",
            patterns: [url.searchParams.get("pattern") ?? ""],
            literal: url.searchParams.get("literal") === "true",
            caseSensitive: url.searchParams.get("case_sensitive") === "true",
            sort: "relevance",
            context: 0,
            limit: 20,
            items: [],
            totalMatched: 0,
            omittedCount: 0,
            scannedEntries: 1,
            scanComplete: true,
            attachmentCoverage: "extracted-text-only",
            nextCursor: null,
            message: "No literal matches across 1 active visible entries.",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openRawServers.push(legacyServer);
    await new Promise<void>((resolve) =>
      legacyServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = legacyServer.address() as { port: number };
    const legacySurface = await RemoteMindSurface.connect({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: "legacy-token",
    });

    await expect(
      legacySurface.grep({ pattern: "foo.*bar" }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      details: { reason: "unsupported_grep_dialect" },
    });

    // Explicit literal: true (-F) succeeds against legacy server AND backfills dialect: "fixed-v1"
    const legacyLit = await legacySurface.grep({
      pattern: "foo.*bar",
      literal: true,
    });
    expect(legacyLit.mode).toBe("grep");
    expect(legacyLit.literal).toBe(true);
    expect(legacyLit.dialect).toBe("fixed-v1");

    // Legacy server omitting dialect AND failing to echo literal: true MUST fail closed with UNAVAILABLE
    const lyingLegacyServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/whoami") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: "0.10.3",
            org: { id: "org_legacy2", name: "LegacyOrg2", policy: "open" },
            bound: { realmId: "realm_root", realmPath: "/", source: "token" },
            actor: { id: "agent-legacy2", kind: "agent" },
            write: { scope: "self" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1/grep") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            mode: "grep",
            pattern: url.searchParams.get("pattern") ?? "",
            patterns: [url.searchParams.get("pattern") ?? ""],
            literal: false,
            caseSensitive: false,
            sort: "relevance",
            context: 0,
            limit: 20,
            items: [],
            totalMatched: 0,
            omittedCount: 0,
            scannedEntries: 1,
            scanComplete: true,
            attachmentCoverage: "extracted-text-only",
            nextCursor: null,
            message: "ok",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openRawServers.push(lyingLegacyServer);
    await new Promise<void>((resolve) =>
      lyingLegacyServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const lyingAddr = lyingLegacyServer.address() as { port: number };
    const lyingSurface = await RemoteMindSurface.connect({
      baseUrl: `http://127.0.0.1:${lyingAddr.port}`,
      token: "legacy-token-2",
    });
    await expect(
      lyingSurface.grep({ pattern: "foo.*bar", literal: true }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      details: { reason: "unsupported_grep_dialect" },
    });
  });

  it("8. Sol R1 P1-1: Multiline title `foo\\nbar` splits consistently across prefilter, Worker & hydration (0 cross-line hits, both ^foo$ and ^bar$ match)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1-1-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P11TitleOrg",
      policy: "open",
    });

    const rec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "foo\nbar",
      payload: { body: "unrelated body content" },
    });

    for (const crossLinePat of [
      "^foo.bar$",
      "^foo\\sbar$",
      "^foo[^x]bar$",
      "^foo bar$",
      "foo bar",
    ]) {
      const res = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: crossLinePat,
      });
      expect(res.totalMatched, `cross-line pattern "${crossLinePat}"`).toBe(0);
    }

    const line1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "^foo$",
    });
    expect(line1.totalMatched).toBe(1);
    expect(line1.items[0]!.id).toBe(rec.id);
    expect(line1.items[0]!.lines[0]).toMatchObject({
      source: "title",
      line: 1,
      text: "foo",
    });

    const line2 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "^bar$",
    });
    expect(line2.totalMatched).toBe(1);
    expect(line2.items[0]!.id).toBe(rec.id);
    expect(line2.items[0]!.lines[0]).toMatchObject({
      source: "title",
      line: 2,
      text: "bar",
    });
  });

  it("9. Sol R1 P1-2: updateEntryBlobBodyText bumps lexical rev AND lineHash catches equal-length attachment mutation before S1", async () => {
    const homeDir = makeTempDir("meru-v0104-p1-2-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P12AttDriftOrg",
      policy: "open",
    });

    const rec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Attachment host",
      payload: { body: "body without pattern" },
    });
    engine.db.insertEntryBlob({
      id: "att_p12_probe",
      orgId: org.id,
      entryId: rec.id,
      ordinal: 0,
      storageKey: "blobs/p12.txt",
      filename: "p12.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 10,
      sha256: "a".repeat(64),
      companionText: "probe attachment",
      bodyText: "fixture-12",
      createdBy: AGENT_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    // Layer 1: updateEntryBlobBodyText() atomically bumps lexical rev mid-scan -> retries & returns 0 hits (never stale "abcdefghij")
    const exec = getDefaultGrepExecutor();
    const origRunBatch = exec.runBatch.bind(exec);
    let mutatedViaApi = false;
    const runBatchSpy = vi
      .spyOn(exec, "runBatch")
      .mockImplementation(async (plan, items, opts) => {
        const out = await origRunBatch(plan, items, opts);
        if (!mutatedViaApi) {
          mutatedViaApi = true;
          expect(
            engine.db.updateEntryBlobBodyText("att_p12_probe", "abcdefghij"),
          ).toBe(true);
        }
        return out;
      });
    try {
      const res = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "fixture-[0-9]{2}",
      });
      expect(mutatedViaApi).toBe(true);
      expect(res.totalMatched).toBe(0);
      expect(res.items).toHaveLength(0);
    } finally {
      runBatchSpy.mockRestore();
    }

    // Layer 2 (defense in depth): even if raw SQLite mutates body_text to equal-length "abcdefghij"
    // WITHOUT bumping scopedRevLex (so S0 === S1!), descriptor `lineHash` mismatch still catches it!
    expect(
      engine.db.updateEntryBlobBodyText("att_p12_probe", "fixture-12"),
    ).toBe(true);
    const rawSqlite = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    let mutatedOutOfBand = false;
    const runBatchSpy2 = vi
      .spyOn(exec, "runBatch")
      .mockImplementation(async (plan, items, opts) => {
        const out = await origRunBatch(plan, items, opts);
        if (!mutatedOutOfBand) {
          mutatedOutOfBand = true;
          rawSqlite
            .prepare("UPDATE entry_blobs SET body_text = ? WHERE id = ?")
            .run("abcdefghij", "att_p12_probe");
        }
        return out;
      });
    try {
      const res2 = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "fixture-[0-9]{2}",
      });
      expect(mutatedOutOfBand).toBe(true);
      expect(res2.totalMatched).toBe(0);
      expect(res2.items).toHaveLength(0);
    } finally {
      runBatchSpy2.mockRestore();
      rawSqlite.close();
    }
  });

  it("10. Sol R1 P1-3: Worker batch enforces <= 512 KiB AND <= 4,096 lines + 128 KiB CJK single line keeps main-thread 1ms timer lag < 15ms", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1-3-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P13BudgetOrg",
      policy: "open",
    });

    // (a) 128 KiB CJK single line + 1ms timer lag probe
    const cjk128kLine = `${"中".repeat(131_072)}needle-42`;
    const cjkRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "128K CJK single line",
      payload: { body: cjk128kLine },
    });

    // Warm up Worker once before measuring timer jitter
    await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "warm-[0-9]{2}",
    });

    const lagSamples: number[] = [];
    let maxLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const delta = now - lastTick;
      lagSamples.push(delta);
      if (delta > maxLagMs) maxLagMs = delta;
      lastTick = now;
    }, 1);
    let cjkRes: Awaited<ReturnType<MindEngine["sea"]["grep"]>>;
    try {
      cjkRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "needle-[0-9]{2}",
      });
    } finally {
      clearInterval(timer);
    }
    expect(cjkRes.totalMatched).toBe(1);
    expect(cjkRes.items[0]!.id).toBe(cjkRec.id);
    expect(cjkRes.items[0]!.lines[0]!.text).toContain("needle-42");
    expect(Array.from(cjkRes.items[0]!.lines[0]!.text).length).toBeLessThanOrEqual(
      160,
    );
    const sortedLags = [...lagSamples].sort((a, b) => a - b);
    const p95LagMs =
      sortedLags.length > 0
        ? sortedLags[Math.min(sortedLags.length - 1, Math.floor(sortedLags.length * 0.95))]!
        : 0;
    expect(p95LagMs).toBeLessThan(15);
    expect(maxLagMs).toBeLessThan(process.env.CI ? 50 : 15);

    // (b) 10,000 empty lines + dense 9,000 lines verify Worker batch line cap <= 4,096 & byte cap <= 512 KiB
    const empty10kBody = `${"\n".repeat(10_000)}empty10k-hit-77`;
    const dense9kLines = Array.from(
      { length: 9_000 },
      (_, idx) => `row-${String(idx).padStart(4, "0")}-${"x".repeat(40)}`,
    );
    dense9kLines[8_999] = "dense9k-hit-88";
    const empty10kRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "10k empty lines",
      payload: { body: empty10kBody },
    });
    const dense9kRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "9k dense lines",
      payload: { body: dense9kLines.join("\n") },
    });

    const exec = getDefaultGrepExecutor();
    const origRunBatch = exec.runBatch.bind(exec);
    const batchLineCounts: number[] = [];
    const batchByteSizes: number[] = [];
    const spy = vi
      .spyOn(exec, "runBatch")
      .mockImplementation((plan, items, opts) => {
        let lines = 0;
        let bytes = 0;
        for (const it of items) {
          lines += it.lines.length;
          for (const ln of it.lines) bytes += Buffer.byteLength(ln, "utf8");
        }
        batchLineCounts.push(lines);
        batchByteSizes.push(bytes);
        return origRunBatch(plan, items, opts);
      });
    try {
      const splitRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "(?:empty10k|dense9k)-hit-[0-9]{2}",
      });
      expect(splitRes.totalMatched).toBe(2);
      const hitEmpty = splitRes.items.find((i) => i.id === empty10kRec.id);
      const hitDense = splitRes.items.find((i) => i.id === dense9kRec.id);
      expect(hitEmpty?.lines[0]?.line).toBe(10_001);
      expect(hitDense?.lines[0]?.line).toBe(9_000);
      expect(batchLineCounts.length).toBeGreaterThanOrEqual(3);
      for (const cnt of batchLineCounts) {
        expect(cnt).toBeLessThanOrEqual(4096);
      }
      for (const b of batchByteSizes) {
        expect(b).toBeLessThanOrEqual(512 * 1024);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("11. Sol R1 P1-4: Pre-aborted AbortSignal fails uniformly with UNAVAILABLE/aborted across literal, pure-literal, prefilter-eliminated regex, Worker regex, and LocalMindSurface", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1-4-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P14AbortOrg",
      policy: "open",
    });

    await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Abort target record",
      payload: { body: "abort-probe-42 present here" },
    });

    const ac = new AbortController();
    ac.abort();

    // (a) fixed-v1 literal
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "abort-probe-42",
        literal: true,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", details: { reason: "aborted" } });

    // (b) re2-v1 pure-literal fast path
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "abort-probe-42",
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", details: { reason: "aborted" } });

    // (c) prefilter-eliminated regex
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "NEVER_IN_CORPUS.*[0-9]{2}",
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", details: { reason: "aborted" } });

    // (d) Worker regex
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "abort-probe-[0-9]{2}",
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", details: { reason: "aborted" } });

    // (e) LocalMindSurface.grep()
    const surface = new LocalMindSurface({
      engine,
      principal: {
        orgId: org.id,
        boundRealmId: rootRealm.id,
        boundRealmPath: rootRealm.path,
        boundSource: "default",
        actor: AGENT_ACTOR,
        writeScope: "self",
      },
    });
    try {
      await expect(
        surface.grep({
          pattern: "abort-probe-42",
          literal: true,
          signal: ac.signal,
        }),
      ).rejects.toMatchObject({
        code: "UNAVAILABLE",
        details: { reason: "aborted" },
      });
    } finally {
      await surface.close();
    }
  });

  it("12. Sol R1 P1-5: Exact Unicode UTF-16 spans on e\\u0301ab ([2,4)) & Hangul Jamo 각ab ([3,5)), plus fixed-v1 Greek final sigma AΣ! with combining-mark line", async () => {
    const parsedAb = parseGrepPatterns("ab");
    expect(parsedAb.canUseExactLiteralFastPath).toBe(true);

    const descE = matchBlocksToDescriptor({
      blocks: [{ source: "body", lines: ["e\u0301ab"] }],
      parsed: parsedAb,
    });
    expect(descE).not.toBeNull();
    expect(descE!.top2LineDescriptors[0]!.origStart).toBe(2);
    expect(descE!.top2LineDescriptors[0]!.origEnd).toBe(4);

    const jamoLine = "\u1100\u1161\u11A8ab";
    const descJamo = matchBlocksToDescriptor({
      blocks: [{ source: "body", lines: [jamoLine] }],
      parsed: parsedAb,
    });
    expect(descJamo).not.toBeNull();
    expect(descJamo!.top2LineDescriptors[0]!.origStart).toBe(3);
    expect(descJamo!.top2LineDescriptors[0]!.origEnd).toBe(5);

    // fixed-v1 whole-line case context on Greek `AΣ!\n` + long combining-mark line
    const greekWithLongCombining = `AΣ!\na${"\u0301".repeat(300)}`;
    const parsedGreek = parseGrepPatterns("aς", { literal: true });
    expect(anyTextMatchesGrep([greekWithLongCombining], parsedGreek)).toBe(true);

    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1-5-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P15GreekOrg",
      policy: "open",
    });
    const greekRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Greek final sigma probe",
      payload: { body: greekWithLongCombining },
    });
    const greekHit = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "aς",
      literal: true,
    });
    expect(greekHit.totalMatched).toBe(1);
    expect(greekHit.items[0]!.id).toBe(greekRec.id);
    expect(greekHit.items[0]!.lines[0]!.line).toBe(1);
  });

  it("13. Sol R1 P1-6: Shared Page-1 retry budget caps LocalMindSurface.grep() at <= 2 total scans on mid-scan open -> tree policy switch", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1-6-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P16RetryOrg",
      policy: "open",
    });
    const alpha = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });
    const alphaRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "finding",
      title: "Alpha hit",
      payload: { body: "policy-flip-11 in alpha" },
    });
    await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "finding",
      title: "Beta hit",
      payload: { body: "policy-flip-22 in beta" },
    });

    const surface = new LocalMindSurface({
      engine,
      principal: {
        orgId: org.id,
        boundRealmId: alpha.id,
        boundRealmPath: alpha.path,
        boundSource: "token",
        actor: AGENT_ACTOR,
        writeScope: "self",
      },
    });

    const exec = getDefaultGrepExecutor();
    const origRunBatch = exec.runBatch.bind(exec);
    let flipped = false;
    const batchSpy = vi
      .spyOn(exec, "runBatch")
      .mockImplementation(async (plan, items, opts) => {
        const res = await origRunBatch(plan, items, opts);
        if (!flipped) {
          flipped = true;
          engine.ledger.setOrgPolicy({
            actor: { id: "alice", kind: "human", role: "admin" },
            orgId: org.id,
            policy: "tree",
          });
        }
        return res;
      });
    const scanIdsSpy = vi.spyOn(engine.db, "listRecordIdsForScan");
    try {
      const res = await surface.grep({
        pattern: "policy-flip-[0-9]{2}",
      });
      expect(flipped).toBe(true);
      // Returned cleanly under the new `tree` policy (alpha only, beta excluded)
      expect(res.items.map((i) => i.id)).toEqual([alphaRec.id]);
      expect(res.totalMatched).toBe(1);
      // Total scan attempts across LocalMindSurface + SeaEngine MUST be <= 2 (1 initial + 1 retry)
      // (2 phases per attempt: non-receipt + receipt -> <= 4 listRecordIdsForScan calls, never 6!)
      expect(scanIdsSpy.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      batchSpy.mockRestore();
      scanIdsSpy.mockRestore();
      await surface.close();
    }
  });

  it("14. Sol R1 P2-1 & P2-2: All-branch AST budget check runs before ANY RE2JS.compile(), uniform -F try hints, descriptor-specific attachment hydration & tail batch shrinking", async () => {
    // P2-1a: `ok|(?:abc{64}){16}` rejects BEFORE compiling branch 0 (0 RE2JS.compile calls)
    const compileSpy = vi.spyOn(RE2JS, "compile");
    try {
      expect(() => compileGrepRegexPlan("ok|(?:abc{64}){16}")).toThrow(
        MindError,
      );
      expect(compileSpy).toHaveBeenCalledTimes(0);
    } finally {
      compileSpy.mockRestore();
    }

    // P2-1b: Uniform -F recovery guidance across invalid regex cases
    for (const bad of ["ok|(?:abc{64}){16}", "foo(?i)bar", "a{65}bb"]) {
      let err: unknown;
      try {
        compileGrepRegexPlan(bad);
      } catch (e) {
        err = e;
      }
      expect(err, `bad regex "${bad}"`).toBeInstanceOf(MindError);
      expect((err as MindError).code).toBe("INVALID_INPUT");
      expect(String((err as MindError).details?.try ?? "")).toContain("-F");
    }

    // P2-2: Final-page secondary hydration fetches ONLY descriptor-referenced attachmentIds & shrinks tail batch
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p2-2-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P22HydrateOrg",
      policy: "open",
    });

    const attHost = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Multi-attachment entry",
      payload: { body: "plain record body" },
    });
    engine.db.insertEntryBlob({
      id: "att_p22_hit",
      orgId: org.id,
      entryId: attHost.id,
      ordinal: 0,
      storageKey: "blobs/hit.txt",
      filename: "hit.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 16,
      sha256: "b".repeat(64),
      companionText: "matched doc",
      bodyText: "ATT_TARGET_99",
      createdBy: AGENT_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    engine.db.insertEntryBlob({
      id: "att_p22_unrelated",
      orgId: org.id,
      entryId: attHost.id,
      ordinal: 1,
      storageKey: "blobs/noise.txt",
      filename: "noise.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 4096,
      sha256: "c".repeat(64),
      companionText: "unmatched doc",
      bodyText: "Z".repeat(4096),
      createdBy: AGENT_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    const blobCalls: Array<{
      includeBodyText?: boolean;
      attachmentIds?: string[];
    }> = [];
    const origBlobs = engine.db.listEntryBlobsByEntryIds.bind(engine.db);
    const blobSpy = vi
      .spyOn(engine.db, "listEntryBlobsByEntryIds")
      .mockImplementation((ids, opts) => {
        if (typeof opts === "object" && opts !== null) {
          blobCalls.push({
            includeBodyText: opts.includeBodyText,
            attachmentIds: opts.attachmentIds,
          });
        }
        return origBlobs(ids, opts);
      });
    try {
      const hitRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "ATT_TARGET_[0-9]{2}",
      });
      expect(hitRes.totalMatched).toBe(1);
      const finalHydrateBlobCall = blobCalls.find(
        (c) => c.attachmentIds !== undefined,
      );
      expect(finalHydrateBlobCall).toEqual({
        includeBodyText: true,
        attachmentIds: ["att_p22_hit"],
      });
    } finally {
      blobSpy.mockRestore();
    }

    // Tail batch shrinking near 48 KiB serialized-lines page cap
    for (let i = 0; i < 60; i += 1) {
      const pad = "a".repeat(130);
      await engine.ledger.appendRecord({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: `Budget item ${i}`,
        payload: {
          body: `ctx0 ${pad}\nBUDGET_LINE_${String(i).padStart(2, "0")} ${pad}\nctx2 ${pad}\nBUDGET_LINE_${String(i).padStart(2, "0")} second ${pad}\nctx4 ${pad}`,
        },
      });
    }
    const hydratedBatchSizes: number[] = [];
    const origGetRecs = engine.db.getRecordsByIds.bind(engine.db);
    const recSpy = vi
      .spyOn(engine.db, "getRecordsByIds")
      .mockImplementation((ids) => {
        hydratedBatchSizes.push(ids.length);
        return origGetRecs(ids);
      });
    try {
      const budgetRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "BUDGET_LINE_[0-9]{2}",
        context: 2,
        limit: 100,
      });
      expect(budgetRes.totalMatched).toBe(60);
      expect(budgetRes.items.length).toBeLessThan(60);
      // Skip initial scan chunk(s) (size 61); final-page hydration batches start after scan
      const s1Batches = hydratedBatchSizes.slice(1);
      const s1HydratedTotal = s1Batches.reduce((sum, n) => sum + n, 0);
      // Dynamic shrinking keeps total hydrated items tightly bounded near returned page size
      expect(s1HydratedTotal).toBeLessThanOrEqual(budgetRes.items.length + 5);
    } finally {
      recSpy.mockRestore();
    }
  });

  it("15. Official Task-Governance Template (`examples/task-governance/linear-1-1-n.sh`) passes local, idempotent re-run, remote mode, and space-in-path under BASH_SHELL", async () => {
    const scriptPath = path.resolve(
      "examples/task-governance/linear-1-1-n.sh",
    );
    const readmePath = path.resolve("examples/task-governance/README.md");
    expect(fs.existsSync(scriptPath)).toBe(true);
    expect(fs.existsSync(readmePath)).toBe(true);

    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { files: string[] };
    expect(pkg.files).toContain("examples/task-governance");

    const bashBin = BASH_SHELL;

    // (1) Local first run
    const homeDir = makeTempDir("meru-v0104-task-gov-");
    const localEnv = {
      ...process.env,
      MERU_MIND_BIN: process.execPath,
      MERU_MIND_ARGS: "--no-warnings",
      MERU_MIND_ENTRY: CLI_BIN,
      MERU_MIND_HOME: homeDir,
      MERU_MIND_URL: "",
      MERU_MIND_TOKEN: "",
    };

    const run1 = spawnSync(bashBin, [scriptPath], {
      env: localEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run1.status, run1.stderr || run1.stdout).toBe(0);
    expect(run1.stdout).toContain("Task-governance 1+1+N template ready");

    // Sol R3 P2-4: Printed `Verify with:` line in node mode MUST preserve bin + args + entry
    // with POSIX single-quote escaping and execute verbatim with exit 0!
    const verifyLineMatch = run1.stdout.match(/^Verify with:\s+(.+)$/m);
    expect(verifyLineMatch, run1.stdout).not.toBeNull();
    const verifyRun = spawnSync(bashBin, ["-c", verifyLineMatch![1]!], {
      env: localEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(verifyRun.status, verifyRun.stderr || verifyRun.stdout).toBe(0);
    expect(verifyRun.stdout).toContain("Team ENG");

    // Verify ONLY /engineering and /product realms were created (no unmapped /ops realm!)
    const treeCheck = spawnSync(
      process.execPath,
      ["--no-warnings", CLI_BIN, "--home", homeDir, "tree", "/", "--depth", "1", "--no-objects", "--json"],
      { env: localEnv, encoding: "utf8", timeout: 10_000 },
    );
    expect(treeCheck.status, treeCheck.stderr).toBe(0);
    const treeJson = JSON.parse(treeCheck.stdout) as {
      realms: Array<{ path: string }>;
    };
    expect(treeJson.realms.map((r) => r.path).sort()).toEqual([
      "/",
      "/engineering",
      "/product",
    ]);

    const verify11N = (
      cliArgsPrefix: string[],
      envVars: NodeJS.ProcessEnv,
    ) => {
      const engLs = spawnSync(
        process.execPath,
        [
          ...cliArgsPrefix,
          "ls",
          "/engineering",
          "--only",
          "entries",
          "--kind",
          "decision",
          "--about",
          "/tool:linear",
          "--json",
        ],
        { env: envVars, encoding: "utf8", timeout: 10_000 },
      );
      expect(engLs.status, engLs.stderr).toBe(0);
      const engJson = JSON.parse(engLs.stdout) as {
        items: Array<{ title: string; kind: string }>;
        applicableGuidance?: {
          binding?: Array<{ title: string }>;
          methodologies?: Array<{ title: string }>;
        };
      };
      expect(engJson.items).toHaveLength(1);
      expect(engJson.items[0]!.title).toContain("Team ENG");
      expect(
        engJson.applicableGuidance?.binding?.filter((r) =>
          r.title.includes("/tool:linear"),
        ),
      ).toHaveLength(1);
      expect(
        engJson.applicableGuidance?.methodologies?.filter((m) =>
          m.title.includes("Linear ticket creation"),
        ),
      ).toHaveLength(1);

      const prodLs = spawnSync(
        process.execPath,
        [
          ...cliArgsPrefix,
          "ls",
          "/product",
          "--only",
          "entries",
          "--kind",
          "decision",
          "--about",
          "/tool:linear",
          "--json",
        ],
        { env: envVars, encoding: "utf8", timeout: 10_000 },
      );
      expect(prodLs.status, prodLs.stderr).toBe(0);
      const prodJson = JSON.parse(prodLs.stdout) as {
        items: Array<{ title: string }>;
      };
      expect(prodJson.items).toHaveLength(1);
      expect(prodJson.items[0]!.title).toContain(
        "No Linear mapping — do not file tickets",
      );
    };

    verify11N(["--no-warnings", CLI_BIN, "--home", homeDir], localEnv);

    // (2) Local second re-run (idempotent exit 0, ZERO duplicate realms/rules/methodologies/decisions)
    const run2 = spawnSync(bashBin, [scriptPath], {
      env: localEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run2.status, run2.stderr || run2.stdout).toBe(0);
    verify11N(["--no-warnings", CLI_BIN, "--home", homeDir], localEnv);

    // (3) Remote mode against a live HTTP server (proves macOS Bash 3.2 empty HUMAN_FLAGS safety + remote idempotency!)
    const remoteHome = makeTempDir("meru-v0104-task-gov-remote-");
    const remoteSeed = await createMindEngine({
      homeDir: remoteHome,
      enableVector: false,
    });
    const { org: remoteOrg, rootRealm: remoteRoot } = remoteSeed.ledger.createOrg({
      name: "RemoteGovOrg",
      policy: "open",
    });
    const adminTok = createAuthToken({
      db: remoteSeed.db,
      orgId: remoteOrg.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: remoteRoot.id,
      label: "remote-gov-admin",
      createdBy: "alice",
    });
    // Pre-create /engineering only to also prove partial-failure resumability in remote mode!
    remoteSeed.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: remoteOrg.id,
      parentId: remoteRoot.id,
      slug: "engineering",
      name: "Engineering",
      scope: "Existing engineering realm prior to template run.",
    });
    await remoteSeed.close();

    const srv = await startMindServer({
      homeDir: remoteHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const remoteEnv = {
      ...process.env,
      MERU_MIND_BIN: process.execPath,
      MERU_MIND_ARGS: "--no-warnings",
      MERU_MIND_ENTRY: CLI_BIN,
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: adminTok.token,
      MERU_MIND_HOME: "",
    };

    const remoteRun1 = await execFileAsync(bashBin, [scriptPath], {
      env: remoteEnv,
      timeout: 30_000,
    });
    expect(remoteRun1.stdout).toContain("Task-governance 1+1+N template ready");

    // Remote second re-run must also exit 0 with zero duplicates
    const remoteRun2 = await execFileAsync(bashBin, [scriptPath], {
      env: remoteEnv,
      timeout: 30_000,
    });
    expect(remoteRun2.stdout).toContain("Task-governance 1+1+N template ready");

    const engRemoteLs = await execFileAsync(
      process.execPath,
      [
        "--no-warnings",
        CLI_BIN,
        "ls",
        "/engineering",
        "--only",
        "entries",
        "--kind",
        "decision",
        "--about",
        "/tool:linear",
        "--json",
      ],
      { env: remoteEnv, timeout: 10_000 },
    );
    const engRemoteJson = JSON.parse(engRemoteLs.stdout) as {
      items: Array<{ title: string }>;
      applicableGuidance?: {
        binding?: Array<{ title: string }>;
        methodologies?: Array<{ title: string }>;
      };
    };
    expect(engRemoteJson.items).toHaveLength(1);
    expect(engRemoteJson.applicableGuidance?.binding).toHaveLength(1);
    expect(engRemoteJson.applicableGuidance?.methodologies).toHaveLength(1);

    // (4) Space-containing executable path in MERU_MIND_BIN (no word splitting!)
    const spaceRoot = makeTempDir("meru-v0104-space-");
    const spaceBinDir = path.join(spaceRoot, "meru review bin");
    fs.mkdirSync(spaceBinDir, { recursive: true });
    const spaceWrapper = path.join(spaceBinDir, "meru-mind");
    fs.writeFileSync(
      spaceWrapper,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(CLI_BIN)} "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    const spaceStore = makeTempDir("meru-v0104-space-store-");
    const spaceEnv = {
      ...process.env,
      MERU_MIND_BIN: spaceWrapper,
      MERU_MIND_ARGS: "",
      MERU_MIND_ENTRY: "",
      MERU_MIND_HOME: spaceStore,
      MERU_MIND_URL: "",
      MERU_MIND_TOKEN: "",
    };
    const spaceRun = spawnSync(bashBin, [scriptPath], {
      env: spaceEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(spaceRun.status, spaceRun.stderr || spaceRun.stdout).toBe(0);
    const spaceVerifyMatch = spaceRun.stdout.match(/^Verify with:\s+(.+)$/m);
    expect(spaceVerifyMatch, spaceRun.stdout).not.toBeNull();
    const spaceVerifyRun = spawnSync(bashBin, ["-c", spaceVerifyMatch![1]!], {
      env: spaceEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(
      spaceVerifyRun.status,
      spaceVerifyRun.stderr || spaceVerifyRun.stdout,
    ).toBe(0);
    expect(spaceVerifyRun.stdout).toContain("Team ENG");
    verify11N(["--no-warnings", CLI_BIN, "--home", spaceStore], spaceEnv);
  }, 120_000);

  it("16. Sol R2 P1-1 & P1-2 E2E: 600,008-byte line at line 10,002 streams within 512 KiB IPC cap, and Kirat Rai excerpt keeps exact 'ab' across regex & literal paths", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-r2-p1-1-2-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "R2P112Org",
      policy: "open",
    });

    // Sol R2 P1-1 exact repro: line 10,002 has 600,000 'x' + 'needle42' (600,008 bytes)
    const oversizedBody = `${"\n".repeat(10_001)}${"x".repeat(600_000)}needle42`;
    const oversizedRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Oversized single line at 10002",
      payload: { body: oversizedBody },
    });

    // Sol R2 P1-2 exact repro: Kirat Rai composition line
    const kiratLine = `${"\u{16D67}\u{16D67}".repeat(100)}ab${"z".repeat(500)}`;
    const kiratRec = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Kirat Rai offset probe",
      payload: { body: kiratLine },
    });

    const postSizes: number[] = [];
    const postLineCounts: number[] = [];
    const origPostMessage = Worker.prototype.postMessage;
    const postSpy = vi
      .spyOn(Worker.prototype, "postMessage")
      .mockImplementation(function (this: Worker, value: unknown, transferList?: never) {
        const msg = value as { items?: Array<{ lines: string[] }> };
        postSizes.push(v8.serialize(value).byteLength);
        postLineCounts.push(
          Array.isArray(msg.items)
            ? msg.items.reduce((sum, it) => sum + it.lines.length, 0)
            : 0,
        );
        return origPostMessage.call(this, value, transferList);
      });

    try {
      const p11Res = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "needle[0-9]{2}$",
      });
      expect(p11Res.totalMatched).toBe(1);
      expect(p11Res.items[0]!.id).toBe(oversizedRec.id);
      expect(p11Res.items[0]!.lines[0]!.line).toBe(10_002);
      expect(p11Res.items[0]!.lines[0]!.text).toContain("needle42");
      expect(postSizes.length).toBeGreaterThanOrEqual(4);
      for (const sz of postSizes) {
        expect(sz).toBeLessThanOrEqual(524_288);
      }
      for (const cnt of postLineCounts) {
        expect(cnt).toBeLessThanOrEqual(4096);
      }
    } finally {
      postSpy.mockRestore();
    }

    // P1-2: Pure-literal descriptor & SeaEngine.grep (both regex `ab[z]` and pure-literal `ab`)
    const litDesc = matchBlocksToDescriptor({
      blocks: [{ source: "body", lines: [kiratLine] }],
      parsed: parseGrepPatterns("ab"),
    });
    expect(litDesc).not.toBeNull();
    expect(litDesc!.top2LineDescriptors[0]!.origStart).toBe(400);
    expect(litDesc!.top2LineDescriptors[0]!.origEnd).toBe(402);

    const kiratRegexRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ab[z]",
    });
    expect(kiratRegexRes.totalMatched).toBe(1);
    expect(kiratRegexRes.items[0]!.id).toBe(kiratRec.id);
    expect(kiratRegexRes.items[0]!.lines[0]!.text).toContain("abz");

    const kiratLitRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ab",
      literal: true,
    });
    expect(kiratLitRes.totalMatched).toBe(1);
    expect(kiratLitRes.items[0]!.id).toBe(kiratRec.id);
    expect(kiratLitRes.items[0]!.lines[0]!.text).toContain("ab");
  });

  it("17. Sol R2 P1-3: Separate POST /mcp notifications/cancelled cancels same-principal in-flight grep, isolates cross-principal/cross-session, and cleans up registry to 0", async () => {
    const homeDir = makeTempDir("meru-v0104-r2-p1-3-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "R2McpCancelOrg",
      policy: "open",
    });
    await seed.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Cancel probe target",
      payload: { body: "cancel-target-42 present in corpus" },
    });
    const tokA = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-alpha",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "mcp-cancel-a",
      createdBy: "alice",
    });
    const tokB = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-beta",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "mcp-cancel-b",
      createdBy: "alice",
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
    expect(srv.getInFlightMcpRequestCount()).toBe(0);

    // Suspend the Worker regex batch until signal aborts so we can send separate POST notifications/cancelled deterministically
    let capturedSignal: AbortSignal | undefined;
    let resolveInFlightReady!: () => void;
    const inFlightReady = new Promise<void>((r) => {
      resolveInFlightReady = r;
    });
    const exec = getDefaultGrepExecutor();
    const batchSpy = vi
      .spyOn(exec, "runBatch")
      .mockImplementation((_plan, _items, opts) => {
        capturedSignal = opts?.signal;
        resolveInFlightReady();
        return new Promise((_resolve, reject) => {
          const onAbort = () =>
            reject(
              new MindError("UNAVAILABLE", "Grep regex execution was cancelled", {
                reason: "aborted",
              }),
            );
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      });

    try {
      const sessionA = "sess-alpha-1";
      // POST #1: authenticated tools/call (mind_search mode=grep) with id=777
      const post1Promise = fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokA.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionA,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 777,
          method: "tools/call",
          params: {
            name: "mind_search",
            arguments: { mode: "grep", query: "cancel-target-[0-9]{2}" },
          },
        }),
      });

      await inFlightReady;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);
      expect(srv.getInFlightMcpRequestCount()).toBe(1);

      // POST #2a (Cross-principal attack): Principal B sends notifications/cancelled with Principal A's requestId & session -> MUST NOT cancel!
      const crossPrincipalRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokB.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionA,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 777, reason: "cross-principal-attempt" },
        }),
      });
      expect(crossPrincipalRes.status).toBe(202);
      expect(capturedSignal!.aborted).toBe(false);
      expect(srv.getInFlightMcpRequestCount()).toBe(1);

      // POST #2b (Cross-session with same token): Different Mcp-Session-Id -> MUST NOT cancel!
      const crossSessionRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokA.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": "sess-alpha-other",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 777, reason: "wrong-session" },
        }),
      });
      expect(crossSessionRes.status).toBe(202);
      expect(capturedSignal!.aborted).toBe(false);

      // POST #2c (Legitimate same-principal + same-session cancellation): MUST abort POST #1 immediately!
      const cancelRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokA.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionA,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 777, reason: "user_cancelled" },
        }),
      });
      expect(cancelRes.status).toBe(202);
      expect(capturedSignal!.aborted).toBe(true);

      const parseSseMcpTextError = (sseBody: string): { error?: string; message?: string } => {
        const dataLine = sseBody
          .split("\n")
          .find((l) => l.startsWith("data: "));
        expect(dataLine).toBeDefined();
        const rpc = JSON.parse(dataLine!.slice("data: ".length)) as {
          result?: { isError?: boolean; content?: Array<{ text: string }> };
        };
        expect(rpc.result?.isError).toBe(true);
        return JSON.parse(rpc.result!.content![0]!.text) as {
          error?: string;
          message?: string;
        };
      };

      const post1Res = await post1Promise;
      const post1Err = parseSseMcpTextError(await post1Res.text());
      expect(post1Err.error).toBe("unavailable");
      expect(post1Err.message).toContain("Grep regex execution was cancelled");
      // Registry map MUST be completely drained back to 0 after completion
      expect(srv.getInFlightMcpRequestCount()).toBe(0);

      // Also verify stateless 2-POST cancellation WITHOUT Mcp-Session-Id header AND via JSON-RPC batch array!
      capturedSignal = undefined;
      const inFlightReady2 = new Promise<void>((r) => {
        resolveInFlightReady = r;
      });
      const postBatchPromise = fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokA.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: "batch-req-888",
            method: "tools/call",
            params: {
              name: "mind_search",
              arguments: { mode: "grep", query: "cancel-target-[0-9]{2}" },
            },
          },
        ]),
      });
      await inFlightReady2;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);
      expect(srv.getInFlightMcpRequestCount()).toBe(1);

      const batchCancelRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokA.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: "batch-req-888", reason: "batch_cancel" },
          },
        ]),
      });
      expect(batchCancelRes.status).toBe(202);
      expect(capturedSignal!.aborted).toBe(true);
      const postBatchErr = parseSseMcpTextError(await (await postBatchPromise).text());
      expect(postBatchErr.error).toBe("unavailable");
      expect(srv.getInFlightMcpRequestCount()).toBe(0);
    } finally {
      batchSpy.mockRestore();
    }
  });

  it("18. Sol R2 P2-1: 60 slow-NFKC hits (~9,000 chars + combining mark) hydrate in <= 6 total getRecordsByIds queries (NOT 123)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-r2-p2-1-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "R2SlowHydrateOrg",
      policy: "open",
    });

    const slowPrefix = `e\u0301${"a".repeat(9_000)} `;
    for (let i = 0; i < 60; i += 1) {
      await engine.ledger.appendRecord({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: `Slow NFKC hit ${i}`,
        payload: { body: `${slowPrefix}SLOW_HYDRATE_${String(i).padStart(2, "0")}` },
      });
    }

    const querySizes: number[] = [];
    const origGetRecs = engine.db.getRecordsByIds.bind(engine.db);
    const recSpy = vi
      .spyOn(engine.db, "getRecordsByIds")
      .mockImplementation((ids) => {
        querySizes.push(ids.length);
        return origGetRecs(ids);
      });

    try {
      const res = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "SLOW_HYDRATE_[0-9]{2}",
        limit: 100,
      });
      expect(res.totalMatched).toBe(60);
      expect(res.items).toHaveLength(60);
      for (const item of res.items) {
        expect(item.lines[0]!.text).toMatch(/SLOW_HYDRATE_\d{2}/);
      }
      // 1 scan query (60 rows) + 3 final-page hydration batch queries (20 + 20 + 20 = 60 rows) = 4 total (<= 6, NEVER 123!)
      expect(querySizes.length).toBeLessThanOrEqual(6);
      const finalHydrateQueries = querySizes.slice(1);
      expect(finalHydrateQueries.length).toBe(3);
      expect(finalHydrateQueries.reduce((a, b) => a + b, 0)).toBe(60);
    } finally {
      recSpy.mockRestore();
    }
  });

  it("19. Sol R2 P2-3: RemoteMindSurface.grep rejects non-boolean literal ('false') and contradictory dialect/literal responses fail-closed", async () => {
    let mockResponse: Record<string, unknown> = {};
    const mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/whoami") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: "0.10.4",
            org: { id: "org_p23", name: "P23Org", policy: "open" },
            bound: { realmId: "realm_root", realmPath: "/", source: "token" },
            actor: { id: "agent-p23", kind: "agent" },
            write: { scope: "self" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1/grep") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            mode: "grep",
            pattern: url.searchParams.get("pattern") ?? "",
            patterns: [url.searchParams.get("pattern") ?? ""],
            caseSensitive: false,
            sort: "relevance",
            context: 0,
            limit: 20,
            items: [],
            totalMatched: 0,
            omittedCount: 0,
            scannedEntries: 1,
            scanComplete: true,
            attachmentCoverage: "extracted-text-only",
            nextCursor: null,
            message: "ok",
            ...mockResponse,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    openRawServers.push(mockServer);
    await new Promise<void>((resolve) =>
      mockServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = mockServer.address() as { port: number };
    const surf = await RemoteMindSurface.connect({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: "p23-token",
    });

    // (a) Non-boolean `literal: "false"` MUST throw INVALID_INPUT before any backfill can occur
    mockResponse = { literal: true };
    await expect(
      surf.grep({
        pattern: "foo.*bar",
        literal: "false" as unknown as boolean,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // (b) Contradictory { dialect: "fixed-v1", literal: false } MUST fail closed with UNAVAILABLE
    mockResponse = { dialect: "fixed-v1", literal: false };
    await expect(
      surf.grep({ pattern: "foo.*bar", literal: true }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      details: { reason: "unsupported_grep_dialect" },
    });

    // (c) Contradictory { dialect: "re2-v1", literal: true } MUST fail closed with UNAVAILABLE
    mockResponse = { dialect: "re2-v1", literal: true };
    await expect(
      surf.grep({ pattern: "foo.*bar" }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      details: { reason: "unsupported_grep_dialect" },
    });

    // (d) Sol R3 P2-3: Non-boolean remote response `literal` (e.g. "false", null, 0) MUST fail closed
    for (const badLiteral of ["false", "true", 0, null]) {
      mockResponse = { dialect: "re2-v1", literal: badLiteral };
      await expect(
        surf.grep({ pattern: "foo.*bar" }),
      ).rejects.toMatchObject({
        code: "UNAVAILABLE",
        details: { reason: "unsupported_grep_dialect" },
      });
    }

    // (e) Valid regex responses (omitted optional `literal` OR boolean `literal: false`) still succeed
    mockResponse = { dialect: "re2-v1" };
    const omittedOk = await surf.grep({ pattern: "foo.*bar" });
    expect(omittedOk.dialect).toBe("re2-v1");

    mockResponse = { dialect: "re2-v1", literal: false };
    const boolFalseOk = await surf.grep({ pattern: "foo.*bar" });
    expect(boolFalseOk.dialect).toBe("re2-v1");
    expect(boolFalseOk.literal).toBe(false);
  });

  it("20. Sol R3 P1-1 & P1-2 E2E: 100x2x2570-char SeaEngine.grep stays <= 524,288 serialized IPC bytes, and 2M-char + trailing emoji stays bounded in heap", async () => {
    // (a) Sol R3 P1-1 exact repro: 100 records x (2570 ASCII title + 2570 ASCII body = 200 lines, 514,000 raw bytes)
    const ipcEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-r3-p1-1-"),
      enableVector: false,
    });
    openEngines.push(ipcEngine);
    const { rootRealm: ipcRoot } = ipcEngine.ledger.createOrg({
      name: "R3IpcOrg",
      policy: "open",
    });

    const pad2550 = "a".repeat(2_550);
    for (let i = 0; i < 100; i += 1) {
      const tag = `IPC_HIT_${String(i).padStart(3, "0")}`;
      const titleLine = `${tag} ${pad2550}`.slice(0, 2_570);
      const bodyLine = `${tag} ${pad2550}`.slice(0, 2_570);
      await ipcEngine.ledger.appendRecord({
        actor: AGENT_ACTOR,
        viewerRealmId: ipcRoot.id,
        targetRealmId: ipcRoot.id,
        kind: "finding",
        title: titleLine,
        payload: { body: bodyLine },
      });
    }

    const postSerializedBytes: number[] = [];
    const postLineCounts: number[] = [];
    const origPostMessage = Worker.prototype.postMessage;
    const postSpy = vi
      .spyOn(Worker.prototype, "postMessage")
      .mockImplementation(function (this: Worker, value: unknown, transferList?: never) {
        const msg = value as { items?: Array<{ lines: string[] }> };
        postSerializedBytes.push(v8.serialize(value).byteLength);
        postLineCounts.push(
          Array.isArray(msg.items)
            ? msg.items.reduce((sum, it) => sum + it.lines.length, 0)
            : 0,
        );
        return origPostMessage.call(this, value, transferList);
      });

    try {
      const res = await ipcEngine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: ipcRoot.id,
        pattern: "IPC_HIT_[0-9]{3}",
        limit: 100,
      });
      expect(res.totalMatched).toBe(100);
      expect(postSerializedBytes.length).toBeGreaterThanOrEqual(2);
      for (const bytes of postSerializedBytes) {
        expect(bytes).toBeLessThanOrEqual(524_288);
      }
      for (const lines of postLineCounts) {
        expect(lines).toBeLessThanOrEqual(4096);
      }
    } finally {
      postSpy.mockRestore();
    }

    // (b) Sol R3 P1-2 exact repro: 2,000,000 'x' + 1 emoji in SeaEngine.grep (regex & literal) with bounded heap
    const memEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-r3-p1-2-"),
      enableVector: false,
    });
    openEngines.push(memEngine);
    const { rootRealm: memRoot } = memEngine.ledger.createOrg({
      name: "R3MemOrg",
      policy: "open",
    });

    await memEngine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: memRoot.id,
      targetRealmId: memRoot.id,
      kind: "finding",
      title: "Trailing emoji 2M line",
      payload: { body: `needle42${"x".repeat(2_000_000)}😀` },
    });
    await memEngine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: memRoot.id,
      targetRealmId: memRoot.id,
      kind: "finding",
      title: "Interior emoji 2M line",
      payload: { body: `${"x".repeat(2_000_000)}😀needle99` },
    });

    const heapBefore = process.memoryUsage().heapUsed;
    let peakDelta = 0;
    const sampleHeap = () => {
      const d = process.memoryUsage().heapUsed - heapBefore;
      if (d > peakDelta) peakDelta = d;
    };

    const regexRes = await memEngine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: memRoot.id,
      pattern: "needle[0-9]{2}",
    });
    sampleHeap();
    expect(regexRes.totalMatched).toBe(2);
    const regexTexts = regexRes.items.map((it) => it.lines[0]!.text).join(" ");
    expect(regexTexts).toContain("needle42");
    expect(regexTexts).toContain("needle99");

    const litRes = await memEngine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: memRoot.id,
      pattern: "needle42",
      literal: true,
    });
    sampleHeap();
    expect(litRes.totalMatched).toBe(1);
    expect(litRes.items[0]!.lines[0]!.text).toContain("needle42");

    // Peak heap delta stays far below R3's 462 MiB regression (< 64 MiB)
    expect(peakDelta).toBeLessThan(64 * 1024 * 1024);
  });

  it("21. Sol R3 P1-3: Typed MCP ID isolation (19 vs '19'), JSON-RPC 2.0 validation before cancel (jsonrpc 1.0 -> 400 zero cancel), and default mind_search cancellation", async () => {
    const homeDir = makeTempDir("meru-v0104-r3-p1-3-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "R3McpCancelOrg",
      policy: "open",
    });
    await seed.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Typed cancel target",
      payload: { body: "typed-cancel-19 and search-cancel-alpha present" },
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-r3-mcp",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "r3-mcp-tok",
      createdBy: "alice",
    });
    await seed.close();

    // Pluggable slow embedder so ONLY the explicit search query `"search-cancel-alpha"`
    // suspends cleanly in-flight while background vec_pending indexing returns immediately
    // (avoiding hanging `srv.close()` during afterEach on slower CI runners).
    const pendingEmbedResolvers: Array<(vec: Float32Array | null) => void> = [];
    let notifyEmbedderStarted: (() => void) | null = null;
    const drainPendingEmbedders = () => {
      while (pendingEmbedResolvers.length > 0) {
        pendingEmbedResolvers.pop()!(null);
      }
    };
    const stubEmbedder = {
      dimensions: 4,
      configured: true,
      modelId: "stub-r3-cancel",
      isAvailable: () => true,
      embed: async (text: string) => {
        if (!text.includes("search-cancel-alpha")) return null;
        return new Promise<Float32Array | null>((resolve) => {
          pendingEmbedResolvers.push(resolve);
          notifyEmbedderStarted?.();
        });
      },
    };

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: stubEmbedder,
      accessLog: false,
    });
    openServers.push(srv);
    expect(srv.getInFlightMcpRequestCount()).toBe(0);

    const parseSseMcpRpc = (sseBody: string) => {
      const dataLine = sseBody
        .split("\n")
        .find((l) => l.startsWith("data: "));
      expect(dataLine, sseBody).toBeDefined();
      return JSON.parse(dataLine!.slice("data: ".length)) as {
        id?: string | number;
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
    };

    const sessionId = "r3-typed-sess";
    const mcpHeaders = {
      Authorization: `Bearer ${tok.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": sessionId,
    };

    // (a) Concurrent numeric 19 and string "19" in same principal + same session:
    // cancelling "19" MUST abort ONLY string "19" and leave numeric 19 alive!
    const exec = getDefaultGrepExecutor();
    const suspended: Array<{
      signal: AbortSignal | undefined;
      resolve: (res: []) => void;
    }> = [];
    let bothStarted!: () => void;
    const bothStartedPromise = new Promise<void>((r) => {
      bothStarted = r;
    });
    const batchSpy = vi
      .spyOn(exec, "runBatch")
      .mockImplementation((_plan, _items, opts) => {
        return new Promise((resolve, reject) => {
          const entry = {
            signal: opts?.signal,
            resolve: () => resolve([]),
          };
          suspended.push(entry);
          const onAbort = () =>
            reject(
              new MindError("UNAVAILABLE", "Grep regex execution was cancelled", {
                reason: "aborted",
              }),
            );
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          if (suspended.length === 2) bothStarted();
        });
      });

    try {
      const numReqPromise = fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 19,
          method: "tools/call",
          params: {
            name: "mind_search",
            arguments: { mode: "grep", query: "typed-cancel-[0-9]{2}" },
          },
        }),
      });
      const strReqPromise = fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "19",
          method: "tools/call",
          params: {
            name: "mind_search",
            arguments: { mode: "grep", query: "typed-cancel-[0-9]{2}" },
          },
        }),
      });

      await bothStartedPromise;
      expect(srv.getInFlightMcpRequestCount()).toBe(2);

      // (b) Invalid jsonrpc: "1.0" notification MUST return HTTP 400 and cancel NEITHER request!
      const badVersionRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "1.0",
          method: "notifications/cancelled",
          params: { requestId: 19, reason: "invalid-version" },
        }),
      });
      expect(badVersionRes.status).toBe(400);
      expect(suspended[0]!.signal?.aborted).toBe(false);
      expect(suspended[1]!.signal?.aborted).toBe(false);

      // Mixed batch containing 1 valid cancel + 1 invalid jsonrpc 1.0 message -> HTTP 400, ZERO cancels!
      const badBatchRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: 19, reason: "invalid-batch" },
          },
          {
            jsonrpc: "1.0",
            method: "notifications/initialized",
          },
        ]),
      });
      expect(badBatchRes.status).toBe(400);
      expect(suspended[0]!.signal?.aborted).toBe(false);
      expect(suspended[1]!.signal?.aborted).toBe(false);

      // Cancel ONLY string "19" -> exactly 1 of the 2 signals aborts, numeric 19 stays alive!
      const cancelStrRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "19", reason: "cancel-string-only" },
        }),
      });
      expect(cancelStrRes.status).toBe(202);

      const abortedCount = suspended.filter((s) => s.signal?.aborted).length;
      expect(abortedCount).toBe(1);

      const strRpc = parseSseMcpRpc(await (await strReqPromise).text());
      expect(strRpc.id).toBe("19");
      expect(strRpc.result?.isError).toBe(true);
      expect(strRpc.result!.content![0]!.text).toContain("unavailable");

      // Numeric 19 is STILL alive in flight -> release it and verify clean non-error completion!
      expect(srv.getInFlightMcpRequestCount()).toBe(1);
      for (const s of suspended) {
        if (!s.signal?.aborted) s.resolve([]);
      }
      const numRpc = parseSseMcpRpc(await (await numReqPromise).text());
      expect(numRpc.id).toBe(19);
      expect(numRpc.result?.isError).not.toBe(true);
      expect(srv.getInFlightMcpRequestCount()).toBe(0);
    } finally {
      batchSpy.mockRestore();
    }

    // (c) Default `mind_search` (non-grep search mode) respects valid `notifications/cancelled`!
    const embedStarted = new Promise<void>((resolve) => {
      notifyEmbedderStarted = resolve;
    });
    const searchPostPromise = fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "search-req-42",
        method: "tools/call",
        params: {
          name: "mind_search",
          arguments: { query: "search-cancel-alpha" },
        },
      }),
    });

    await embedStarted;
    expect(srv.getInFlightMcpRequestCount()).toBe(1);

    const cancelSearchRes = await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "search-req-42", reason: "cancel-default-search" },
      }),
    });
    expect(cancelSearchRes.status).toBe(202);

    const searchRpc = parseSseMcpRpc(await (await searchPostPromise).text());
    expect(searchRpc.id).toBe("search-req-42");
    expect(searchRpc.result?.isError).toBe(true);
    const searchErr = JSON.parse(searchRpc.result!.content![0]!.text) as {
      error?: string;
      message?: string;
    };
    expect(searchErr.error).toBe("unavailable");
    expect(searchErr.message).toContain("Search cancelled");
    expect(srv.getInFlightMcpRequestCount()).toBe(0);
    // Clean up any suspended embedder promises before server teardown
    drainPendingEmbedders();

    // Also verify default FTS `mind_search` (no embedder) receives AbortSignal and cancels cleanly
    let capturedFtsSignal: AbortSignal | undefined;
    let notifyFtsStarted!: () => void;
    const ftsStarted = new Promise<void>((resolve) => {
      notifyFtsStarted = resolve;
    });
    const searchSpy = vi
      .spyOn(LocalMindSurface.prototype, "search")
      .mockImplementation((params) => {
        capturedFtsSignal = params.signal;
        notifyFtsStarted();
        return new Promise((_resolve, reject) => {
          const onAbort = () =>
            reject(
              new MindError("UNAVAILABLE", "Search cancelled", {
                reason: "aborted",
              }),
            );
          if (params.signal?.aborted) {
            onAbort();
            return;
          }
          params.signal?.addEventListener("abort", onAbort, { once: true });
        });
      });

    try {
      const ftsPostPromise = fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "fts-cancel-99",
          method: "tools/call",
          params: {
            name: "mind_search",
            arguments: { query: "search-cancel-alpha", sort: "recent" },
          },
        }),
      });
      await ftsStarted;
      expect(capturedFtsSignal).toBeDefined();
      expect(capturedFtsSignal!.aborted).toBe(false);
      expect(srv.getInFlightMcpRequestCount()).toBe(1);

      const ftsCancelRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "fts-cancel-99", reason: "cancel-fts" },
        }),
      });
      expect(ftsCancelRes.status).toBe(202);
      expect(capturedFtsSignal!.aborted).toBe(true);

      const ftsRpc = parseSseMcpRpc(await (await ftsPostPromise).text());
      expect(ftsRpc.id).toBe("fts-cancel-99");
      expect(ftsRpc.result?.isError).toBe(true);
      expect(ftsRpc.result!.content![0]!.text).toContain("Search cancelled");
      expect(srv.getInFlightMcpRequestCount()).toBe(0);
    } finally {
      searchSpy.mockRestore();
    }
  });

  it("22. Sol R3 P2-1: HTTP /v1/grep, local CLI, and remote CLI share canonical pattern validation and shell-safe single-quoted -F hints", async () => {
    const homeDir = makeTempDir("meru-v0104-r3-p2-1-");
    const seed = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "R3HintOrg",
      policy: "open",
    });
    const tok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "agent-r3-hint",
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "r3-hint-tok",
      createdBy: "alice",
    });
    await seed.close();

    // Dedicated unlocked store for local CLI invocation (srv locks `homeDir`)
    const localHomeDir = makeTempDir("meru-v0104-r3-p2-1-local-");
    const localSeed = await createMindEngine({
      homeDir: localHomeDir,
      enableVector: false,
    });
    localSeed.ledger.createOrg({ name: "R3HintLocalOrg", policy: "open" });
    await localSeed.close();

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    // (a) HTTP GET /v1/grep with empty, missing, whitespace, and $HOME multiline patterns
    const httpCases: Array<[string, string | null]> = [
      ["/v1/grep?pattern=", null],
      ["/v1/grep", null],
      ["/v1/grep?pattern=%20%09%20", null],
      ["/v1/grep?pattern=foo%24HOME%0Abar", "'foo$HOME'"],
    ];
    for (const [reqPath, expectedQuoted] of httpCases) {
      const resp = await fetch(`${srv.url}${reqPath}`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(resp.status, reqPath).toBe(400);
      const body = (await resp.json()) as {
        error?: string;
        try?: string;
        details?: { try?: string };
      };
      expect(body.error, reqPath).toBe("invalid_input");
      const tryHint = body.try ?? body.details?.try ?? "";
      expect(tryHint, `${reqPath} missing -F`).toContain("-F");
      expect(tryHint, `${reqPath} missing --literal`).toContain("--literal");
      expect(tryHint, `${reqPath} multiline`).not.toMatch(/[\r\n]/);
      if (expectedQuoted) {
        expect(tryHint, `${reqPath} shell quote`).toContain(expectedQuoted);
        expect(tryHint).not.toContain('"foo$HOME"');
      }
    }

    // (b) Local CLI and Remote CLI on "", " \t ", and "foo$HOME\nbar"
    const cliModes: Array<[string, NodeJS.ProcessEnv, string[]]> = [
      [
        "local",
        {
          ...process.env,
          MERU_MIND_HOME: localHomeDir,
          MERU_MIND_URL: "",
          MERU_MIND_TOKEN: "",
        },
        ["--home", localHomeDir],
      ],
      [
        "remote",
        {
          ...process.env,
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: tok.token,
          MERU_MIND_HOME: "",
        },
        [],
      ],
    ];
    const cliCases: Array<[string, string, string | null]> = [
      ["empty", "", null],
      ["whitespace", " \t ", null],
      ["multiline $HOME", "foo$HOME\nbar", "'foo$HOME'"],
    ];

    for (const [modeName, envVars, extraArgs] of cliModes) {
      for (const [caseName, pat, expectedQuoted] of cliCases) {
        let exitCode = 0;
        let outText = "";
        try {
          const ok = await execFileAsync(
            process.execPath,
            ["--no-warnings", CLI_BIN, ...extraArgs, "grep", pat, "--json"],
            { env: envVars, timeout: 15_000 },
          );
          outText = (ok.stdout || ok.stderr).trim();
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string };
          exitCode = typeof e.code === "number" ? e.code : 1;
          outText = (e.stdout || e.stderr || "").trim();
        }
        expect(exitCode, `${modeName}:${caseName}`).not.toBe(0);
        const parsed = JSON.parse(outText) as {
          error?: string;
          try?: string;
          details?: { try?: string };
        };
        expect(parsed.error, `${modeName}:${caseName}`).toBe("invalid_input");
        const tryHint = parsed.try ?? parsed.details?.try ?? "";
        expect(tryHint, `${modeName}:${caseName} missing -F`).toContain("-F");
        expect(tryHint, `${modeName}:${caseName} missing --literal`).toContain(
          "--literal",
        );
        expect(tryHint).not.toMatch(/[\r\n]/);
        if (expectedQuoted) {
          expect(tryHint, `${modeName}:${caseName} shell quote`).toContain(
            expectedQuoted,
          );
          expect(tryHint).not.toContain('"foo$HOME"');
        }
      }
    }
  });
});
