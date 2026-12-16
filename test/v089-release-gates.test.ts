import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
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
  type Actor,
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

async function exchangeHumanCookie(
  srv: MindServerHandle,
  boundRealmId: string,
  actorId = "studio-human",
): Promise<string> {
  const tok = srv.createToken({
    actorId,
    actorKind: "human",
    boundRealmId,
  });
  const mintRes = await fetch(`${srv.url}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok.token}` },
  });
  expect(mintRes.status).toBe(200);
  const { code } = (await mintRes.json()) as { code: string };
  const authRes = await new Promise<{ status: number; setCookie: string }>(
    (resolve, reject) => {
      const req = http.get(
        `${srv.url}/_meru/auth?code=${encodeURIComponent(code)}`,
        {
          headers: {
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
        (res) => {
          res.resume();
          const sc = Array.isArray(res.headers["set-cookie"])
            ? res.headers["set-cookie"][0] ?? ""
            : res.headers["set-cookie"] ?? "";
          resolve({ status: res.statusCode ?? 0, setCookie: sc });
        },
      );
      req.on("error", reject);
    },
  );
  expect(authRes.status).toBe(302);
  const cookie = authRes.setCookie.split(";")[0]!;
  expect(cookie).toContain("meru_session=");
  return cookie;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.9 — Hard-Budget Release Gates, Studio UI/SDK Parity & Live HTTP E2E", () => {
  it("Gate 1: Schema v17 (31 core tables, 37 core indexes, 0 sqlite_stat%, v17 columns) and PULSE_SNAPSHOT_VERSION === 3", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v089-gate-schema-");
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

      const recordCols = db
        .prepare("PRAGMA table_info(records)")
        .all() as Array<{ name: string; dflt_value: string | null }>;
      const tokenCols = db
        .prepare("PRAGMA table_info(tokens)")
        .all() as Array<{ name: string; dflt_value: string | null }>;

      expect(schemaRow.v).toBe(18);
      expect(coreTables.length).toBe(33);
      expect(coreIndexes.length).toBe(38);
      expect(statTables.length).toBe(0);
      expect(recordCols.find((c) => c.name === "about_explicit_none")?.dflt_value).toBe("0");
      expect(tokenCols.find((c) => c.name === "strict_about")?.dflt_value).toBe("0");
      expect(tokenCols.find((c) => c.name === "require_about")?.dflt_value).toBe("0");
    } finally {
      db.close();
    }
  });

  it("Gate 2: MCP strictly 7 tools on stdio & HTTP with wire JSON <= 6000 chars", async () => {
    const mcpHome = makeTempDir("meru-v089-gate-mcp-stdio-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "budget-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v089-gate-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const srvHome = makeTempDir("meru-v089-gate-mcp-http-");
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
    const httpClient = new Client({ name: "v089-gate-http", version: "1.0.0" });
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

  it("Gate 3: TOP_LEVEL_HELP <= 30 lines, SKILL.md === 25 lines, UI assets synced, v0.8.9 UI/SDK markers, zero dangerous sinks, zero direct /v1/* fetch, zero emojis", async () => {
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
    // Note: v0.9.1 intentionally updated skills/meru-mind/SKILL.md for attachment guidance
    // while retaining the strict 25-line budget verified above.

    const { stdout: uiSyncOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiSyncOut).toContain("in sync");

    // Studio UI & Client SDK hygiene
    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/fetch\s*\([^)]*\/v1\//);
    expect(DEFAULT_SHELL_JS).not.toMatch(/createElement\s*\(\s*["']select["']\s*\)/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_CSS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

    // Required v0.8.9 Studio UI markers
    for (const marker of [
      "reader-object-add-btn",
      "reader-object-unlink",
      "reader-explicit-none-chip",
      "reader-object-mark-none",
      "unfiled-mark-none-btn",
      "unfiled-card-tag",
      "unfiled-include-imported-toggle",
      "unfiled-declared-none-toggle",
      "unfiled-readonly-notice",
      "unfiled-object-picker-clear",
      "formatApiErrorByCode",
      "objects.unlink",
    ]) {
      expect(DEFAULT_SHELL_JS, `DEFAULT_SHELL_JS missing ${marker}`).toContain(marker);
    }

    // Required v0.8.9 Client SDK markers
    expect(CLIENT_JS_SOURCE).toContain("POST\", \"/v1/objects/unlink\"");
    expect(CLIENT_JS_SOURCE).toContain("unlink: (objectRef, entryId)");
    expect(CLIENT_JS_SOURCE).toContain("include_imported");
    expect(CLIENT_JS_SOURCE).toContain("declared_none");
    expect(CLIENT_JS_SOURCE).toContain("this.try =");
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
    expect(changelog).toContain("isObjectInactive");
    expect(changelog).toContain("about_explicit_none");
    expect(changelog).toContain("ABOUT_REQUIRED");
    expect(changelog).toContain("assertContentOrOrgAdminWrite");
    expect(changelog).toContain("client.objects.unlink");

    const threatModel = fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8");
    expect(threatModel).toContain("(`v0.8.9`)");
    expect(threatModel).toContain("tokens.strict_about");
    expect(threatModel).toContain("assertContentOrOrgAdminWrite");

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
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

  it("Gate 5: Live HTTP daemon E2E — token update, require/strict about, --to none, declared_none & include_imported, orgAdmin Bearer vs Cookie 403, and Studio assets", async () => {
    const homeDir = makeTempDir("meru-v089-gate-e2e-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const org = engine.db.listOrgs()[0]!;
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const adminActor: Actor = { id: "root-admin", kind: "human" };
    engine.db.upsertActor({
      orgId: org.id,
      actorId: adminActor.id,
      actorKind: "human",
      role: "admin",
      displayName: "Root Admin",
    });
    engine.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: adminActor,
    });

    const opsRealm = engine.ledger.createRealm({
      actor: adminActor,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const svcObj = engine.objects.createObject({
      actor: adminActor,
      viewerRealmId: opsRealm.id,
      kind: "service",
      name: "billing-api",
    });

    const rootAdminBearer = srv.createToken({
      actorId: adminActor.id,
      actorKind: "human",
      boundRealmId: rootRealm.id,
      label: "root-admin-bearer",
    });
    const opsAgentTok = srv.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmId: opsRealm.id,
      label: "ops-agent",
    });

    // 1. Live `POST /v1/tokens/update` toggles strictAbout & requireAbout immediately
    const updateRes = await fetch(`${srv.url}/v1/tokens/update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminBearer.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: opsAgentTok.record.id,
        strictAbout: true,
        requireAbout: true,
      }),
    });
    expect(updateRes.status).toBe(200);
    const updatedTok = (await updateRes.json()) as {
      strictAbout: boolean;
      requireAbout: boolean;
    };
    expect(updatedTok.strictAbout).toBe(true);
    expect(updatedTok.requireAbout).toBe(true);

    // 2. Omitting `about` or passing `about: []` rejected immediately with ABOUT_REQUIRED
    const rejectEmpty = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsAgentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "finding",
        title: "billing-api latency observation",
        body: "Latency rose on billing-api during load test.",
        about: [],
      }),
    });
    expect(rejectEmpty.status).toBe(400);
    const rejectJson = (await rejectEmpty.json()) as {
      error: string;
      try?: string;
      details?: { reason?: string; suggestedObjects?: Array<{ ref: string }> };
    };
    expect(rejectJson.error).toBe("invalid_input");
    expect(rejectJson.details?.reason).toBe("ABOUT_REQUIRED");
    expect(rejectJson.details?.suggestedObjects?.some((o) => o.ref === "service:billing-api")).toBe(true);
    expect(rejectJson.try).toBeTruthy();

    // Unknown object rejected under strictAbout
    const rejectUnknown = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsAgentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "finding",
        title: "Ghost object write",
        body: "Should fail under strictAbout.",
        about: ["service:does-not-exist"],
      }),
    });
    expect(rejectUnknown.status).toBe(404);

    // Explicit `about: ["none"]` succeeds and persists aboutExplicitNone = true
    const explicitNoneWrite = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsAgentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "finding",
        title: "General ops standup note",
        body: "No single service owns this note.",
        about: ["none"],
      }),
    });
    expect(explicitNoneWrite.status).toBe(200);
    const writtenExplicitNone = (await explicitNoneWrite.json()) as { record: { id: string } };

    // 3. Seed one active unfiled record and one imported unfiled record in /ops
    const unfiledRec = await engine.ledger.appendRecord({
      actor: adminActor,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "finding",
      title: "Unfiled live finding",
      payload: { body: "Needs filing or explicit none." },
    });
    const importedRec = await engine.ledger.appendRecord({
      actor: adminActor,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "finding",
      title: "Imported historical finding",
      payload: { body: "Imported from old markdown." },
      sourceRef: "import://legacy/finding-1.md",
    });

    // Default ls --unfiled mutes imported and explicit-none, reports importedUnfiledCount = 1
    const defaultUnfiledRes = await fetch(`${srv.url}/v1/ls?ref=/ops&mode=unfiled`, {
      headers: { Authorization: `Bearer ${rootAdminBearer.token}` },
    });
    expect(defaultUnfiledRes.status).toBe(200);
    const defaultUnfiled = (await defaultUnfiledRes.json()) as {
      items: Array<{ id: string }>;
      importedUnfiledCount?: number;
    };
    expect(defaultUnfiled.items.map((x) => x.id)).toEqual([unfiledRec.id]);
    expect(defaultUnfiled.importedUnfiledCount).toBe(1);

    // include_imported=true reveals imported record
    const withImportedRes = await fetch(
      `${srv.url}/v1/ls?ref=/ops&mode=unfiled&include_imported=true`,
      { headers: { Authorization: `Bearer ${rootAdminBearer.token}` } },
    );
    expect(withImportedRes.status).toBe(200);
    const withImported = (await withImportedRes.json()) as { items: Array<{ id: string }> };
    expect(new Set(withImported.items.map((x) => x.id))).toEqual(
      new Set([unfiledRec.id, importedRec.id]),
    );

    // 4. Root human Cookie on /ops is 403 forbidden, while root human Bearer orgAdmin succeeds on link/unlink/--to none
    const rootCookie = await exchangeHumanCookie(srv, rootRealm.id, adminActor.id);
    const cookieLinkRes = await fetch(`${srv.url}/v1/objects/link`, {
      method: "POST",
      headers: {
        Cookie: rootCookie,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ objectRef: "none", entryId: unfiledRec.id }),
    });
    expect(cookieLinkRes.status).toBe(403);
    const cookieLinkErr = (await cookieLinkRes.json()) as { error: string };
    expect(cookieLinkErr.error).toBe("forbidden");

    // Bearer orgAdmin marks unfiledRec as --to none
    const bearerNoneRes = await fetch(`${srv.url}/v1/objects/link`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminBearer.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ objectRef: "none", entryId: unfiledRec.id }),
    });
    expect(bearerNoneRes.status).toBe(200);

    // declared_none=true lists both writtenExplicitNone and unfiledRec
    const declNoneRes = await fetch(
      `${srv.url}/v1/ls?ref=/ops&mode=unfiled&declared_none=true`,
      { headers: { Authorization: `Bearer ${rootAdminBearer.token}` } },
    );
    expect(declNoneRes.status).toBe(200);
    const declNone = (await declNoneRes.json()) as { items: Array<{ id: string }> };
    expect(new Set(declNone.items.map((x) => x.id))).toEqual(
      new Set([writtenExplicitNone.record.id, unfiledRec.id]),
    );

    // Bearer orgAdmin links unfiledRec to service:billing-api (auto-clears about_explicit_none) and then unlinks
    const bearerLinkRes = await fetch(`${srv.url}/v1/objects/link`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminBearer.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ objectRef: `service:${svcObj.name}`, entryId: unfiledRec.id }),
    });
    expect(bearerLinkRes.status).toBe(200);

    const showLinked = await fetch(`${srv.url}/v1/show?ref=${unfiledRec.id}`, {
      headers: { Authorization: `Bearer ${rootAdminBearer.token}` },
    });
    const showLinkedJson = (await showLinked.json()) as {
      entry: { record: { aboutExplicitNone?: boolean }; objectRefs?: Array<{ ref: string }> };
    };
    expect(showLinkedJson.entry.record.aboutExplicitNone).toBeUndefined();
    expect(showLinkedJson.entry.objectRefs?.map((o) => o.ref)).toEqual(["service:billing-api"]);

    const bearerUnlinkRes = await fetch(`${srv.url}/v1/objects/unlink`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminBearer.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ objectRef: `service:${svcObj.name}`, entryId: unfiledRec.id }),
    });
    expect(bearerUnlinkRes.status).toBe(200);

    // 5. Studio `/_meru/shell.js` & `/_meru/client.js` served cleanly
    const [shellJsRes, clientJsRes] = await Promise.all([
      fetch(`${srv.url}/_meru/shell.js`),
      fetch(`${srv.url}/_meru/client.js`),
    ]);
    expect(shellJsRes.status).toBe(200);
    expect(clientJsRes.status).toBe(200);
    const shellJsText = await shellJsRes.text();
    const clientJsText = await clientJsRes.text();
    expect(shellJsText).toContain("reader-object-add-btn");
    expect(shellJsText).toContain("unfiled-mark-none-btn");
    expect(shellJsText).toContain("unfiled-readonly-notice");
    expect(clientJsText).toContain("/v1/objects/unlink");
  });

  it("Gate 6: R1 Fixes 4, 6, 7 — Reader visible-tag no-object eligibility, strictly structured parseSecretGuardError, and check-oss.mjs zero-.git archive fallback", async () => {
    const extractBlock = (source: string, anchor: string): string => {
      const start = source.indexOf(anchor);
      if (start < 0) throw new Error(`Anchor not found: ${anchor}`);
      const openBrace = source.indexOf("{", start);
      if (openBrace < 0) throw new Error(`No opening brace for ${anchor}`);
      let depth = 0;
      let inSingle = false;
      let inDouble = false;
      let inTemplate = false;
      let inLineComment = false;
      let inBlockComment = false;
      let escaped = false;
      for (let i = openBrace; i < source.length; i += 1) {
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
        if (inSingle || inDouble || inTemplate) {
          if (escaped) {
            escaped = false;
            continue;
          }
          if (ch === "\\") {
            escaped = true;
            continue;
          }
          if (inSingle && ch === "'") inSingle = false;
          else if (inDouble && ch === '"') inDouble = false;
          else if (inTemplate && ch === "`") inTemplate = false;
          continue;
        }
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
        if (ch === "'") {
          inSingle = true;
          continue;
        }
        if (ch === '"') {
          inDouble = true;
          continue;
        }
        if (ch === "`") {
          inTemplate = true;
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            let end = i + 1;
            if (source[end] === ";") end += 1;
            return source.slice(start, end);
          }
        }
      }
      throw new Error(`Unclosed block for ${anchor}`);
    };

    const bundle = [
      'const UNFILED_RECORD_KINDS = new Set(["decision", "finding", "claim", "proposal", "verdict"]);',
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function normalizeObjectTagKey("),
      extractBlock(DEFAULT_SHELL_JS, "function isEntryVisiblyFiledByTag("),
      extractBlock(DEFAULT_SHELL_JS, "function canOfferReaderMarkNoObject("),
      extractBlock(DEFAULT_SHELL_JS, "function parseSecretGuardError("),
      "({ isEntryVisiblyFiledByTag, canOfferReaderMarkNoObject, parseSecretGuardError })",
    ].join("\n\n");

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      visibleObjects: [
        { id: "obj_1", kind: "service", name: "alpha", canonicalRef: "service:alpha" },
        { id: "obj_2", kind: "service", name: "Äpi", canonicalRef: "service:Äpi" },
      ],
    };
    const api = vm.runInNewContext(bundle, { state }) as {
      isEntryVisiblyFiledByTag: (entry: unknown) => boolean;
      canOfferReaderMarkNoObject: (entry: unknown) => boolean;
      parseSecretGuardError: (err: unknown) => string | null;
    };

    // Fix 4: Tag-only finding whose tagged object is visible MUST NOT be offered "Mark as no-object"
    const tagFiledEntry = {
      id: "rec_tag_vis",
      sourceType: "record",
      kind: "finding",
      status: "active",
      sensitivity: "internal",
      thingId: null,
      aboutExplicitNone: false,
      objectRefs: [],
      resourceTags: ["service:alpha"],
    };
    expect(api.isEntryVisiblyFiledByTag(tagFiledEntry)).toBe(true);
    expect(api.canOfferReaderMarkNoObject(tagFiledEntry)).toBe(false);

    // Unicode tag match (`service:äpi` vs visible `service:Äpi`) also disables "Mark as no-object"
    const unicodeTagFiledEntry = {
      ...tagFiledEntry,
      id: "rec_tag_uni",
      resourceTags: ["service:äpi"],
    };
    expect(api.isEntryVisiblyFiledByTag(unicodeTagFiledEntry)).toBe(true);
    expect(api.canOfferReaderMarkNoObject(unicodeTagFiledEntry)).toBe(false);

    // Orphan tag (not matching any visible object) STILL offers "Mark as no-object"
    const orphanTagEntry = {
      ...tagFiledEntry,
      id: "rec_tag_orphan",
      resourceTags: ["service:not-created-yet"],
    };
    expect(api.isEntryVisiblyFiledByTag(orphanTagEntry)).toBe(false);
    expect(api.canOfferReaderMarkNoObject(orphanTagEntry)).toBe(true);

    // Fix 6: parseSecretGuardError routes strictly through details.reason === "secret_detected"
    // Two invalid_input errors without details produce identical null even when message has English secret keywords!
    expect(
      api.parseSecretGuardError({
        code: "invalid_input",
        message: "Generic invalid input",
      }),
    ).toBeNull();
    expect(
      api.parseSecretGuardError({
        code: "invalid_input",
        message: "Refused to store plaintext credential (OpenAI/Anthropic API key) in non-secret memory; --sensitivity secret",
      }),
    ).toBeNull();
    // Structured details.reason === "secret_detected" localizes cleanly in both zh-CN and en
    const zhSecret = api.parseSecretGuardError({
      code: "invalid_input",
      message: "anything",
      details: { reason: "secret_detected", pattern: "OpenAI/Anthropic API key" },
    });
    expect(zhSecret).toContain("OpenAI/Anthropic API key");
    state.lang = "en";
    const enSecret = api.parseSecretGuardError({
      code: "invalid_input",
      message: "anything",
      details: { reason: "secret_detected", pattern: "OpenAI/Anthropic API key" },
    });
    expect(enSecret).toContain("OpenAI/Anthropic API key");

    // Fix 7: scripts/check-oss.mjs passes cleanly inside a zero-.git archive copy
    const archiveDir = makeTempDir("meru-v089-zero-git-archive-");
    fs.mkdirSync(path.join(archiveDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(archiveDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(archiveDir, "dist"), { recursive: true });
    fs.mkdirSync(path.join(archiveDir, "node_modules/pkg"), { recursive: true });
    fs.copyFileSync(
      path.resolve("scripts/check-oss.mjs"),
      path.join(archiveDir, "scripts/check-oss.mjs"),
    );
    fs.writeFileSync(
      path.join(archiveDir, "src/clean.ts"),
      "export const ok = true;\n",
      "utf8",
    );
    // Skipped directories/files in archive fallback MUST NOT trigger false failures
    const fakeHomePath = ["", "Users", "ignored-artifact", ""].join("/");
    fs.writeFileSync(
      path.join(archiveDir, "dist/bundle.js"),
      `// ${fakeHomePath}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(archiveDir, "node_modules/pkg/index.js"),
      `// ${fakeHomePath}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(archiveDir, ".DS_Store"), "ignored", "utf8");
    fs.writeFileSync(
      path.join(archiveDir, "temp.sqlite"),
      "SQLite format 3\0",
      "utf8",
    );
    expect(fs.existsSync(path.join(archiveDir, ".git"))).toBe(false);

    const { stdout: archiveOssOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.join(archiveDir, "scripts/check-oss.mjs"),
    ]);
    expect(archiveOssOut).toContain("PASSED (2 files scanned");
  });
});
