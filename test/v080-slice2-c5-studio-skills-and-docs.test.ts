import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_JS_SOURCE,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  LocalMindSurface,
  MERU_MIND_VERSION,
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

describe("v0.8.0 Slice 2 Commit C5: Studio Object Forest, Unfiled Triage, Mentions, Skills & Docs (T1 #22–#25)", () => {
  it("T1 #22: 500-object sidebar populates strictly from tree.objectTree with default-collapsed lazy rendering and scroll preservation", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v080-c5-t22-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const org = engine.db.listOrgs()[0]!;
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const human: Actor = { id: "alice", kind: "human" };
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const kinds = ["service", "project", "repo", "person"];
    for (let i = 0; i < 500; i += 1) {
      engine.objects.createObject({
        actor: human,
        viewerRealmId: ops.id,
        kind: kinds[i % kinds.length]!,
        name: `obj-${String(i).padStart(3, "0")}`,
      });
    }

    const cookie = await exchangeHumanCookie(srv, rootRealm.id, "alice");
    const treeRes = await fetch(`${srv.url}/v1/tree?ref=/&depth=all&objects=true`, {
      headers: { Cookie: cookie },
    });
    expect(treeRes.status).toBe(200);
    const treeJson = (await treeRes.json()) as {
      objects: Array<{ id: string; kind: string; name: string }>;
      objectTree: Array<{ object: { id: string; kind: string; name: string }; children: unknown[] }>;
    };
    expect(treeJson.objects.length).toBe(500);
    expect(treeJson.objectTree.length).toBe(500);

    // Zero unfiled records => show /ops omits unfiledCount so sidebar hides 未归位 N completely
    const briefRes = await fetch(`${srv.url}/v1/show?ref=/ops`, {
      headers: { Cookie: cookie },
    });
    expect(briefRes.status).toBe(200);
    const briefJson = (await briefRes.json()) as { brief: { unfiledCount?: number } };
    expect(briefJson.brief.unfiledCount).toBeUndefined();

    // Static contract on Studio shell: default collapsed Sets, lazy render only when expanded, scroll preserved via replaceSidebarInPlace
    expect(DEFAULT_SHELL_JS).toContain('client.tree({ ref: "/", depth: "all", objects: true })');
    expect(DEFAULT_SHELL_JS).toContain("expandedObjectKinds: new Set()");
    expect(DEFAULT_SHELL_JS).toContain("expandedObjectNodeIds: new Set()");
    expect(DEFAULT_SHELL_JS).toContain("groupObjectForestByKind()");
    expect(DEFAULT_SHELL_JS).toContain("if (isExpanded) {");
    expect(DEFAULT_SHELL_JS).toContain("toggleObjectKindExpanded");
    expect(DEFAULT_SHELL_JS).toContain("toggleObjectNodeExpanded");
    expect(DEFAULT_SHELL_JS).toContain("replaceSidebarInPlace()");
    expect(DEFAULT_SHELL_JS).toContain('unfiledBtn.dataset.ui = "sidebar-unfiled-entry"');
    expect(DEFAULT_SHELL_JS).toContain("if (unfiledCount > 0) {");
  });

  it("T1 #23: Studio Cookie batch link loops single-item POST /v1/objects/link (concurrency <= 4); mixed rule returns 403 while findings succeed", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v080-c5-t23-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const org = engine.db.listOrgs()[0]!;
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const human: Actor = { id: "alice", kind: "human" };
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    engine.objects.createObject({
      actor: human,
      viewerRealmId: ops.id,
      kind: "service",
      name: "billing-api",
    });

    const ruleRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "rule",
      title: "Never bypass production approval",
      payload: { body: "Wall rule must never silently narrow via Cookie." },
    });
    const f1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Webhook retry jitter observation",
      payload: { body: "Unfiled finding 1" },
    });
    const f2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Invoice idempotency key observation",
      payload: { body: "Unfiled finding 2" },
    });

    const cookie = await exchangeHumanCookie(srv, rootRealm.id, "alice");

    // Verify GET /v1/ls?ref=/ops&mode=unfiled returns findings only (never rule)
    const unfiledBefore = await fetch(`${srv.url}/v1/ls?ref=/ops&mode=unfiled`, {
      headers: { Cookie: cookie },
    });
    expect(unfiledBefore.status).toBe(200);
    const unfiledBeforeJson = (await unfiledBefore.json()) as {
      items: Array<{ id: string; kind: string }>;
    };
    const beforeIds = unfiledBeforeJson.items.map((x) => x.id);
    expect(beforeIds).toContain(f1.id);
    expect(beforeIds).toContain(f2.id);
    expect(beforeIds).not.toContain(ruleRec.id);

    // Mixed batch loop via single-item POST /v1/objects/link with Cookie session
    const batch = [ruleRec.id, f1.id, f2.id];
    const results: Array<{ id: string; status: number; body: Record<string, unknown> }> = [];
    for (const entryId of batch) {
      const res = await fetch(`${srv.url}/v1/objects/link`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: srv.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ objectRef: "service:billing-api", entryId }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      results.push({ id: entryId, status: res.status, body });
    }

    const ruleRes = results.find((r) => r.id === ruleRec.id)!;
    expect(ruleRes.status).toBe(403);
    expect(String(ruleRes.body.try ?? "")).toContain("meru-mind object link");

    const f1Res = results.find((r) => r.id === f1.id)!;
    const f2Res = results.find((r) => r.id === f2.id)!;
    expect(f1Res.status).toBe(200);
    expect(f2Res.status).toBe(200);

    // Readback: unfiled queue is now empty, while service:billing-api has both findings (not the rule)
    const unfiledAfter = await fetch(`${srv.url}/v1/ls?ref=/ops&mode=unfiled`, {
      headers: { Cookie: cookie },
    });
    expect(unfiledAfter.status).toBe(200);
    const unfiledAfterJson = (await unfiledAfter.json()) as { items: Array<{ id: string }> };
    expect(unfiledAfterJson.items).toHaveLength(0);

    const objEntries = await fetch(`${srv.url}/v1/ls?ref=service:billing-api`, {
      headers: { Cookie: cookie },
    });
    expect(objEntries.status).toBe(200);
    const objEntriesJson = (await objEntries.json()) as { items: Array<{ id: string }> };
    const linkedIds = objEntriesJson.items.map((x) => x.id);
    expect(linkedIds).toContain(f1.id);
    expect(linkedIds).toContain(f2.id);
    expect(linkedIds).not.toContain(ruleRec.id);

    // Client SDK & Studio shell batch-link contracts
    expect(CLIENT_JS_SOURCE).toContain('apiRequest("POST", "/v1/objects/link", { body: { objectRef, entryId } })');
    expect(CLIENT_JS_SOURCE).toContain('apiRequest("GET", "/v1/ls", { query })');
    expect(DEFAULT_SHELL_JS).toContain("const MAX_CONCURRENCY = 4;");
    expect(DEFAULT_SHELL_JS).toContain("client.objects.link(targetObjectRef, current)");
    expect(DEFAULT_SHELL_JS).not.toContain("/v1/objects/link-batch");
    expect(DEFAULT_SHELL_JS).not.toContain("/v1/objects/bulk");
  });

  it("T1 #24: XSS payload in objects.scope renders inertly via textContent; zero innerHTML, zero <select>, zero emojis, mentions & ⌘K object search wired", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(stdout).toContain("in sync");

    // Syntax + zero dangerous sinks + zero <select> + zero colorful emojis
    expect(() =>
      new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, "")),
    ).not.toThrow();
    expect(() =>
      new vm.Script(CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "")),
    ).not.toThrow();

    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/createElement\s*\(\s*["']select["']\s*\)/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_JS).not.toContain("overview-kpi-grid");

    // Scope uses textContent strictly; mentions pill & panel + ⌘K object search present
    expect(DEFAULT_SHELL_JS).toContain('scopeP.dataset.ui = "object-page-scope"');
    expect(DEFAULT_SHELL_JS).toContain("scopeP.textContent = objScope");
    for (const marker of [
      "signal-mentions-btn",
      "signal-mentions-count",
      "object-mentions-panel",
      "mentions-skipped-aliases",
      "mention-link-btn",
      "mention-link-error",
      "unfiled-triage-view",
      "unfiled-target-picker",
      "unfiled-object-picker",
      "unfiled-batch-link-btn",
      "unfiled-item-error",
      "search-object-row",
      "matchVisibleObjectsForPalette",
    ]) {
      expect(DEFAULT_SHELL_JS).toContain(marker);
    }
    for (const cssCls of [
      ".sidebar-object-forest",
      ".obj-kind-group-btn",
      ".sidebar-unfiled-btn",
      ".object-page-scope",
      ".object-mentions-panel",
      ".unfiled-toolbar",
      ".triage-item-error",
      ".search-group-heading",
    ]) {
      expect(DEFAULT_SHELL_CSS).toContain(cssCls);
    }

    // Live API check: XSS scope payload + unfiled mentions count + mentions list
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v080-c5-t24-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const org = engine.db.listOrgs()[0]!;
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const human: Actor = { id: "alice", kind: "human" };
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const obj = engine.objects.createObject({
      actor: human,
      viewerRealmId: ops.id,
      kind: "service",
      name: "pay-gateway",
    });
    const xssScope = '<img src=x onerror=alert(1)> owns payment webhooks';
    engine.objects.setObjectScope({
      actor: human,
      viewerRealmId: ops.id,
      objectId: obj.id,
      scope: xssScope,
    });
    const mentionRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Latency spike on pay-gateway",
      payload: { body: "Observed p99 latency jump on pay-gateway during peak." },
    });

    const cookie = await exchangeHumanCookie(srv, rootRealm.id, "alice");
    const showRes = await fetch(`${srv.url}/v1/show?ref=service:pay-gateway`, {
      headers: { Cookie: cookie },
    });
    expect(showRes.status).toBe(200);
    const showJson = (await showRes.json()) as {
      card: {
        object: { scope?: string };
        unfiledMentionsCount?: number;
      };
    };
    expect(showJson.card.object.scope).toBe(xssScope);
    expect(showJson.card.unfiledMentionsCount).toBe(1);

    const mentionsRes = await fetch(`${srv.url}/v1/ls?ref=service:pay-gateway&mode=mentions`, {
      headers: { Cookie: cookie },
    });
    expect(mentionsRes.status).toBe(200);
    const mentionsJson = (await mentionsRes.json()) as { items: Array<{ id: string }> };
    expect(mentionsJson.items.map((x) => x.id)).toEqual([mentionRec.id]);
  });

  it("T1 #25: SKILL.md is exact 25 lines, TOP_LEVEL_HELP <= 30, both MCP servers 7 tools <= 6000 wire JSON, Schema v15 (31 tables / 37 indexes), and v0.8.0 parity across docs & compose", async () => {
    // 1. skills/meru-mind/SKILL.md exact 25 lines + Slice 2 coverage
    const skillText = fs.readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8");
    const skillLines = skillText.trimEnd().split("\n");
    expect(skillLines.length).toBe(25);
    expect(skillText).toContain("ls <realm> --unfiled");
    expect(skillText).toContain("--mentions");
    expect(skillText).toContain(".meru-mind-about");
    expect(skillText).toContain("MERU_MIND_DEFAULT_ABOUT");
    expect(skillText).toContain("--about none");
    expect(skillText).toContain("object set --scope");
    expect(skillText).toContain("/old-path");

    // 2. skills/meru-mind-curator/SKILL.md Workflow 3 + docs/REALM_METHOD.md §5
    const curatorText = fs.readFileSync(
      path.resolve("skills/meru-mind-curator/SKILL.md"),
      "utf8",
    );
    expect(curatorText).toContain("## Workflow 3:");
    expect(curatorText).toContain("--unfiled");
    expect(curatorText).toContain("--mentions");
    expect(curatorText).toContain("object link");
    expect(curatorText).toContain("object set");
    expect(curatorText).toContain("--scope");
    expect(curatorText).toContain("object alias");

    const methodText = fs.readFileSync(path.resolve("docs/REALM_METHOD.md"), "utf8");
    expect(methodText).toContain("## 5.");
    expect(methodText).toContain(".meru-mind-about");
    expect(methodText).toContain("MERU_MIND_DEFAULT_ABOUT");
    expect(methodText).toContain("objects.scope");
    expect(methodText).toContain("--unfiled");
    expect(methodText).toContain("--mentions");
    expect(methodText).toContain("/old-path");

    // 3. TOP_LEVEL_HELP <= 30 lines
    const { stdout: helpOut } = await execFileAsync(process.execPath, [
      path.resolve("dist/cli.js"),
      "--help",
    ]);
    const helpLines = helpOut.trimEnd().split("\n");
    expect(helpLines.length).toBeLessThanOrEqual(30);

    // 4. Schema v15 (31 tables, 37 indexes) & BOTH MCP servers strictly 7 tools <= 6000 wire JSON
    const homeDir = makeTempDir("meru-v080-c5-t25-");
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

    const verifyDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const schemaRow = verifyDb
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const tables = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const indexes = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      expect(schemaRow.v).toBe(18);
      expect(tables.length).toBe(33);
      expect(indexes.length).toBe(38);
    } finally {
      verifyDb.close();
    }

    // Local stdio MCP server (use fresh temp dir to avoid serve writer lock)
    const mcpHome = makeTempDir("meru-v080-c5-t25-mcp-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "contract-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "c5-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    // HTTP MCP server
    const surface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: { id: "contract-agent", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(surface);
    const [rt1, rt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(rt1);
    const httpClient = new Client({ name: "c5-http", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();
    await surface.close();

    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools.map((t) => t.name)).toEqual(httpTools.map((t) => t.name));
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    // 5. Version parity across package.json, MERU_MIND_VERSION, compose, docs, README, THREAT_MODEL
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("0.9.6");
    expect(MERU_MIND_VERSION).toBe("0.9.6");
    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
      "docs/deployment-and-frontend.md",
    ]) {
      expect(fs.readFileSync(path.resolve(rel), "utf8")).toContain(
        "ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.6}",
      );
    }
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("Known Limitations (`v0.9.6`)");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.0`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.1`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.2`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.3`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.4`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.5`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.6`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.7`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.8`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.9`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.10`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.11`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.12`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.13`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.16`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.17`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.0`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.1`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.2`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.3`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.4`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.5`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.6`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.14`**:");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("已知局限（`v0.9.6`）");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.0`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.1`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.2`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.3`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.4`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.5`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.6`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.7`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.8`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.9`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.10`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.11`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.12`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.13`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.16`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.17`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.0`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.1`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.2`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.3`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.4`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.5`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.6`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.14`**：");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.0`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.2`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.4`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.5`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.6`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.7`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.8`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.8.9`)");
  });

  it("Audit R1 P1-1: Studio async brief/unfiled/mentions state is strictly keyed by activeRealmPath with realm-switch reset and visible-ID selection pruning", () => {
    // 1. unfiledEntriesRealmPath tracked in state and enforced on render & selection
    expect(DEFAULT_SHELL_JS).toContain("unfiledEntriesRealmPath: null");
    expect(DEFAULT_SHELL_JS).toContain(
      "state.unfiledEntriesRealmPath === state.activeRealmPath",
    );
    expect(DEFAULT_SHELL_JS).toContain(
      "reqToken !== state.unfiledReqSeq || reqRealmPath !== state.activeRealmPath",
    );

    // 2. selectRealm clears unfiled state & bumps reqSeqs immediately on realm switch
    expect(DEFAULT_SHELL_JS).toContain("state.unfiledReqSeq += 1;");
    expect(DEFAULT_SHELL_JS).toContain("state.unfiledEntries = [];");
    expect(DEFAULT_SHELL_JS).toContain("state.unfiledEntriesRealmPath = null;");

    // 3. loadUnfiledEntries prunes stale invisible IDs from unfiledSelectedIds
    expect(DEFAULT_SHELL_JS).toContain(
      "const visibleIds = new Set(state.unfiledEntries.map((x) => x.id));",
    );

    // 4. Both mentions 1-click link AND batch link guard state.brief write-back with originRealmPath
    expect(DEFAULT_SHELL_JS).toContain("const originRealmPath = state.activeRealmPath;");
    expect(DEFAULT_SHELL_JS).toContain(
      'if (freshBrief?.refType === "realm" && state.activeRealmPath === originRealmPath)',
    );
    expect(DEFAULT_SHELL_JS).toContain("if (state.activeRealmPath === originRealmPath) {");
  });
});
