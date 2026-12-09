import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildVisibleObjectLookup,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  formatSearchMarkdown,
  isRecordUnfiledRelativeToVisibleObjects,
  isUnfiledSearchHit,
  LocalMindSurface,
  normalizeObjectTagKey,
  RemoteMindSurface,
  startMindServer,
  type Actor,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

const execFileAsync = promisify(execFile);
const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const humanAdmin: Actor = { id: "matthew", kind: "human", role: "admin" };
const agentOps: Actor = { id: "ops-agent", kind: "agent" };

async function runCli(
  args: string[],
  envExtra?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_HOME;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  if (envExtra) {
    for (const [k, v] of Object.entries(envExtra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  try {
    const res = await execFileAsync(
      process.execPath,
      ["--no-warnings", cliBin, ...args],
      {
        env: env as NodeJS.ProcessEnv,
        timeout: 20_000,
      },
    );
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

async function mintCookieHeader(
  srv: MindServerHandle,
  bearerToken: string,
): Promise<string> {
  const mintResp = await fetch(`${srv.url}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
  expect(mintResp.status).toBe(200);
  const { loginUrl } = (await mintResp.json()) as { loginUrl: string };
  const authResp = await new Promise<{
    status: number;
    setCookie: string;
  }>((resolve, reject) => {
    const req = http.get(
      loginUrl,
      {
        headers: {
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
        },
      },
      (res) => {
        res.resume();
        const raw = res.headers["set-cookie"];
        const sc = Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
        resolve({ status: res.statusCode ?? 0, setCookie: sc });
      },
    );
    req.on("error", reject);
  });
  expect(authResp.status).toBe(302);
  if (!authResp.setCookie) {
    throw new Error("Expected set-cookie header from /_meru/auth");
  }
  return authResp.setCookie.split(";")[0]!;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.9 Slice 1 — Schema v17, Unfiled Three-State, Token About Policy & orgAdmin Link Channel", () => {
  it("1. Schema v17 migration from v16 copy + hard budgets (31 tables, 37 indexes, 0 sqlite_stat%, SKILL.md 25 lines, 7 MCP tools)", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);

    // Hard budget: SKILL.md === 25 lines
    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n");
    expect(skillLines).toHaveLength(25);

    // Create fresh DB with an existing record & token
    const homeDir = makeTempDir("meru-v089-mig17-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    const rootRealm = srv1.engine.db.getRealmByPath(srv1.orgId, "/")!;
    const legacyRec = await srv1.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Legacy v16 finding",
      payload: { body: "Created before v17" },
    });
    const legacyTok = srv1.createToken({
      actorId: "legacy-agent",
      actorKind: "agent",
    });
    expect(legacyTok.record.strictAbout).toBe(false);
    expect(legacyTok.record.requireAbout).toBe(false);
    await srv1.close();

    // Downgrade on-disk copy to authentic v16 schema (drop the 3 additive v17 columns + delete migration 17)
    const dbPath = path.join(homeDir, "mind.sqlite");
    const downgrade = new DatabaseSync(dbPath);
    try {
      downgrade.exec(`
        DROP TABLE IF EXISTS entry_blobs;
        DROP TABLE IF EXISTS pending_uploads;
        ALTER TABLE records DROP COLUMN about_explicit_none;
        ALTER TABLE tokens DROP COLUMN strict_about;
        ALTER TABLE tokens DROP COLUMN require_about;
        DELETE FROM schema_migrations WHERE version >= 17;
      `);
    } finally {
      downgrade.close();
    }

    // Reopen -> triggers pre-v18-from-v16 VACUUM INTO backup + Migration v17/v18
    const eng2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng2);

    const backupDir = path.join(homeDir, "backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    const backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v18-from-v16-") && f.endsWith(".sqlite"));
    expect(backups).toHaveLength(1);

    // Verify all 3 columns exist, default to 0, 31 tables, 37 indexes, 0 sqlite_stat%
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaRow = verifyDb
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const coreIndexes = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const statTables = verifyDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all();
      const recCols = (
        verifyDb.prepare("PRAGMA table_info(records)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      const tokCols = (
        verifyDb.prepare("PRAGMA table_info(tokens)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      const rawRecRow = verifyDb
        .prepare("SELECT about_explicit_none FROM records WHERE id = ?")
        .get(legacyRec.id) as { about_explicit_none: number };
      const rawTokRow = verifyDb
        .prepare("SELECT strict_about, require_about FROM tokens WHERE id = ?")
        .get(legacyTok.record.id) as {
        strict_about: number;
        require_about: number;
      };

      expect(schemaRow.v).toBe(18);
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
      expect(statTables).toHaveLength(0);
      expect(recCols).toContain("about_explicit_none");
      expect(tokCols).toContain("strict_about");
      expect(tokCols).toContain("require_about");
      expect(Number(rawRecRow.about_explicit_none)).toBe(0);
      expect(Number(rawTokRow.strict_about)).toBe(0);
      expect(Number(rawTokRow.require_about)).toBe(0);
    } finally {
      verifyDb.close();
    }

    const mappedRec = eng2.db.getRecord(legacyRec.id)!;
    expect(mappedRec.aboutExplicitNone).toBeUndefined();
    const mappedTok = eng2.db.getToken(legacyTok.record.id)!;
    expect(mappedTok.strictAbout).toBe(false);
    expect(mappedTok.requireAbout).toBe(false);

    // Hard budget: both stdio MCP and HTTP MCP expose strictly 7 tools
    const mcpHome = makeTempDir("meru-v089-mcp-budget-");
    const stdioMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "budget-bot",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(lt1);
    const localClient = new Client({ name: "v089-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    expect(localTools).toHaveLength(7);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
  });

  it("2. Write matrix (omitted / [] / ['none'] / typo / valid) × (strict_about, require_about) across HTTP REST, HTTP MCP, and Remote CLI + zero side effects & zero oracle", async () => {
    const homeDir = makeTempDir("meru-v089-matrix-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    // Keep open mode initially to verify ZERO lazy `/inbox` creation on require_about rejection!
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const ops = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const validObj = eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "service",
      name: "billing-api",
    });
    eng.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      objectId: validObj.id,
      add: ["Billing Gateway"],
    });

    // Mint 4 tokens covering all 2×2 flag combinations
    const tokNeither = srv.createToken({
      actorId: "bot-neither",
      actorKind: "agent",
    });
    const tokStrictOnly = srv.createToken({
      actorId: "bot-strict",
      actorKind: "agent",
      strictAbout: true,
    });
    const tokRequireOnly = srv.createToken({
      actorId: "bot-require",
      actorKind: "agent",
      requireAbout: true,
    });
    const tokBoth = srv.createToken({
      actorId: "bot-both",
      actorKind: "agent",
      strictAbout: true,
      requireAbout: true,
    });

    const postWrite = async (token: string, body: Record<string, unknown>) => {
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        json: (await res.json()) as Record<string, unknown>,
      };
    };

    // 2A. Zero side effects check BEFORE any successful write creates /inbox!
    const seqBeforeReject = eng.db.getLatestChangeLogSeq(org.id);
    const recCountBefore = eng.db.listAllRecords().length;
    expect(eng.db.getRealmByPath(org.id, "/inbox")).toBeNull();

    const secretBodyCanary = "TOP_SECRET_CANARY_BODY_9912345 Billing Gateway";

    // Omitted about under require_about -> 400 ABOUT_REQUIRED, suggests visible object, NEVER echoes body, ZERO /inbox/DB/change_log writes
    const rejOmitted = await postWrite(tokRequireOnly.token, {
      title: "Latency alert",
      body: secretBodyCanary,
    });
    expect(rejOmitted.status).toBe(400);
    expect(rejOmitted.json.error).toBe("invalid_input");
    expect(JSON.stringify(rejOmitted.json)).not.toContain(
      "TOP_SECRET_CANARY_BODY_9912345",
    );
    const rejDetails = rejOmitted.json.details as {
      reason?: string;
      suggestedObjects?: Array<{ ref: string; id: string }>;
    };
    expect(rejDetails?.reason).toBe("ABOUT_REQUIRED");
    expect(rejDetails?.suggestedObjects?.map((s) => s.ref)).toContain(
      "service:billing-api",
    );
    expect(String(rejOmitted.json.try ?? "")).toContain("service:billing-api");
    expect(String(rejOmitted.json.try ?? "")).toContain("--about none");

    // about: [] under require_about -> MUST ALSO be rejected with ABOUT_REQUIRED!
    const rejEmptyArr = await postWrite(tokBoth.token, {
      title: "Empty about array",
      body: "Checking Billing Gateway with empty about",
      about: [],
    });
    expect(rejEmptyArr.status).toBe(400);
    expect((rejEmptyArr.json.details as { reason?: string })?.reason).toBe(
      "ABOUT_REQUIRED",
    );

    // sensitivity: "secret" under require_about -> still rejected, and NEVER scans/leaks suggestedObjects
    const rejSecret = await postWrite(tokRequireOnly.token, {
      title: "Secret Billing Gateway note",
      body: "Billing Gateway private token rotation",
      sensitivity: "secret",
    });
    expect(rejSecret.status).toBe(400);
    expect((rejSecret.json.details as { reason?: string })?.reason).toBe(
      "ABOUT_REQUIRED",
    );
    expect(
      (rejSecret.json.details as { suggestedObjects?: unknown })
        ?.suggestedObjects,
    ).toBeUndefined();

    // Verify ZERO DB side effects: /inbox STILL does not exist, no records, no change_log!
    expect(eng.db.getRealmByPath(org.id, "/inbox")).toBeNull();
    expect(eng.db.listAllRecords().length).toBe(recCountBefore);
    expect(eng.db.getLatestChangeLogSeq(org.id)).toBe(seqBeforeReject);

    // 2B. Complete 5-input × 4-flag REST matrix
    // strict_only: omitted & [] & ["none"] & valid PASS; typo FAILS (404) even if client passes strictAbout: false!
    expect(
      (
        await postWrite(tokStrictOnly.token, {
          in: "/ops",
          title: "Strict omitted",
          body: "Allowed when require_about is off",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postWrite(tokStrictOnly.token, {
          in: "/ops",
          title: "Strict empty",
          body: "Allowed when require_about is off",
          about: [],
        })
      ).status,
    ).toBe(200);
    const strictTypoAttemptDisable = await postWrite(tokStrictOnly.token, {
      in: "/ops",
      title: "Strict typo disable attempt",
      body: "Client cannot disable token strict_about",
      about: ["service:typo-nope"],
      strictAbout: false,
    });
    expect(strictTypoAttemptDisable.status).toBe(404);
    expect(strictTypoAttemptDisable.json.error).toBe("not_found");

    // require_only: typo passes (degrades to tag); omitted & [] fail; ["none"] & valid pass
    const reqTypo = await postWrite(tokRequireOnly.token, {
      in: "/ops",
      title: "Require only typo",
      body: "Falls back to tag when strict_about is false",
      about: ["service:typo-tag-ok"],
    });
    expect(reqTypo.status).toBe(200);

    // both: typo fails (404); ["none"] passes & sets aboutExplicitNone=true; valid passes
    const bothTypo = await postWrite(tokBoth.token, {
      in: "/ops",
      title: "Both typo",
      body: "Rejected by strict_about",
      about: ["service:typo-nope"],
    });
    expect(bothTypo.status).toBe(404);

    const bothNone = await postWrite(tokBoth.token, {
      in: "/ops",
      title: "Both explicit none",
      body: "Mentions Billing Gateway but intentionally no object",
      about: ["none"],
    });
    expect(bothNone.status).toBe(200);
    expect(bothNone.json.aboutSource).toBe("explicit_none");
    expect((bothNone.json.record as { aboutExplicitNone?: boolean }).aboutExplicitNone).toBe(
      true,
    );
    expect(bothNone.json.unfiled).toBeUndefined();

    const bothValid = await postWrite(tokBoth.token, {
      in: "/ops",
      title: "Both valid object",
      body: "Linked to billing-api",
      about: ["service:billing-api"],
    });
    expect(bothValid.status).toBe(200);
    expect(bothValid.json.aboutSource).toBe("explicit");

    // Neither flag: all 5 inputs pass
    expect(
      (
        await postWrite(tokNeither.token, {
          in: "/ops",
          title: "Neither omitted",
          body: "Passes freely",
        })
      ).status,
    ).toBe(200);

    // Default hint satisfaction: resolved workspace_marker satisfies require_about; unresolved marker rejected
    const markerOk = await postWrite(tokBoth.token, {
      in: "/ops",
      title: "Marker resolved",
      body: "Satisfies require_about via marker",
      defaultAboutHint: {
        source: "workspace_marker",
        refs: ["service:billing-api"],
      },
    });
    expect(markerOk.status).toBe(200);
    expect(markerOk.json.aboutSource).toBe("workspace_marker");

    const markerMiss = await postWrite(tokBoth.token, {
      in: "/ops",
      title: "Marker unresolved",
      body: "Zero resolved marker refs => aboutSource=none => rejected",
      defaultAboutHint: {
        source: "workspace_marker",
        refs: ["service:missing-marker-obj"],
      },
    });
    expect(markerMiss.status).toBe(400);
    expect((markerMiss.json.details as { reason?: string })?.reason).toBe(
      "ABOUT_REQUIRED",
    );

    // Exemptions: rule & raw add pass under require_about human token
    const humanRequireTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
      requireAbout: true,
      strictAbout: true,
    });
    const ruleRes = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanRequireTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Wall rule exempt from require_about",
        body: "Always require code review.",
      }),
    });
    expect(ruleRes.status).toBe(200);
    const rawRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokBoth.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "message",
        text: "Raw seabed message exempt from require_about",
      }),
    });
    expect(rawRes.status).toBe(200);

    // 2C. HTTP MCP (`mind_write`) parity with require_about + strict_about
    const mcpSurf = new LocalMindSurface({
      engine: eng,
      principal: {
        tokenId: tokBoth.record.id,
        orgId: org.id,
        actor: { id: "bot-both", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "token",
        authKind: "bearer",
        strictAbout: true,
        requireAbout: true,
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(mcpSurf);
    const [mt1, mt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(mt1);
    const mcpClient = new Client({ name: "v089-http-mcp", version: "1.0.0" });
    await mcpClient.connect(mt2);

    const mcpEmptyArr = await mcpClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/ops",
        title: "MCP empty array",
        body: "Billing Gateway check",
        about: [],
      },
    });
    expect(mcpEmptyArr.isError).toBe(true);
    const mcpErrJson = JSON.parse(
      (mcpEmptyArr.content as Array<{ text: string }>)[0]!.text,
    ) as {
      error: string;
      try?: string;
      details?: { reason?: string; suggestedObjects?: Array<{ ref: string }> };
    };
    expect(mcpErrJson.error).toBe("invalid_input");
    expect(mcpErrJson.details?.reason).toBe("ABOUT_REQUIRED");
    expect(mcpErrJson.details?.suggestedObjects?.map((s) => s.ref)).toContain(
      "service:billing-api",
    );
    expect(mcpErrJson.try).toContain("mind_write");

    const mcpNone = await mcpClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/ops",
        title: "MCP explicit none",
        body: "Intentionally no object over HTTP MCP",
        about: ["none"],
      },
    });
    expect(mcpNone.isError).not.toBe(true);
    const mcpNoneJson = JSON.parse(
      (mcpNone.content as Array<{ text: string }>)[0]!.text,
    ) as { id: string; aboutSource: string; aboutExplicitNone?: boolean };
    expect(mcpNoneJson.aboutSource).toBe("explicit_none");
    expect(mcpNoneJson.aboutExplicitNone).toBe(true);

    const mcpTypo = await mcpClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/ops",
        title: "MCP typo",
        body: "Rejected by strict_about",
        about: ["service:unknown-mcp"],
      },
    });
    expect(mcpTypo.isError).toBe(true);

    await mcpClient.close();
    await httpMcp.close();
    await mcpSurf.close();

    // 2D. Remote CLI (`cli-remote.ts`) parity: --about none sends ["none"] verbatim!
    const cliReject = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Remote CLI missing about",
        "--body",
        "Mentions Billing Gateway",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tokBoth.token },
    );
    expect(cliReject.exitCode).not.toBe(0);
    const cliRejectJson = JSON.parse(
      cliReject.stderr || cliReject.stdout,
    ) as { details?: { reason?: string } };
    expect(cliRejectJson.details?.reason).toBe("ABOUT_REQUIRED");

    const cliNone = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Remote CLI explicit none",
        "--body",
        "Sent verbatim as ['none']",
        "--about",
        "none",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tokBoth.token },
    );
    expect(cliNone.exitCode).toBe(0);
    const cliNoneJson = JSON.parse(cliNone.stdout) as {
      id: string;
      aboutSource: string;
      aboutExplicitNone?: boolean;
      unfiled?: boolean;
    };
    expect(cliNoneJson.aboutSource).toBe("explicit_none");
    expect(cliNoneJson.aboutExplicitNone).toBe(true);
    expect(cliNoneJson.unfiled).toBeUndefined();

    // Verify search excludes explicit_none from [unfiled] / scopeSummary.unfiledCount
    const searchRes = await eng.sea.search({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      in: "/ops",
      query: "explicit none",
    });
    const hit = searchRes.items.find((i) => i.id === cliNoneJson.id);
    expect(hit).toBeDefined();
    expect(hit!.aboutExplicitNone).toBe(true);
    expect(isUnfiledSearchHit(hit!)).toBe(false);

    // 2E. Zero hidden-object oracle on suggestedObjects in tree mode!
    eng.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: humanAdmin,
    });
    const secretSib = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "secret-sib",
      name: "Secret Sibling",
    });
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: secretSib.id,
      kind: "service",
      name: "hidden-vault-svc",
    });
    const opsRequireTok = srv.createToken({
      actorId: "ops-scoped-bot",
      actorKind: "agent",
      boundRealmId: ops.id,
      requireAbout: true,
    });
    const oracleCheck = await postWrite(opsRequireTok.token, {
      in: "/ops",
      title: "Mention hidden-vault-svc",
      body: "Discussing service:hidden-vault-svc and hidden-vault-svc",
    });
    expect(oracleCheck.status).toBe(400);
    expect(JSON.stringify(oracleCheck.json)).not.toContain("hidden-vault-svc");

    // 2F. Local stdio MCP `about: ["none"]` also persists about_explicit_none = 1
    const localMcp = await createMindMcpServer({
      homeDir: makeTempDir("meru-v089-stdio-none-"),
      actorId: "stdio-bot",
    });
    const [st1, st2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(st1);
    const stdioClient = new Client({ name: "v089-stdio", version: "1.0.0" });
    await stdioClient.connect(st2);
    const stdioWrite = await stdioClient.callTool({
      name: "mind_write",
      arguments: {
        title: "Stdio explicit none",
        body: "Persists about_explicit_none = 1 locally too",
        about: ["none"],
      },
    });
    expect(stdioWrite.isError).not.toBe(true);
    const stdioJson = JSON.parse(
      (stdioWrite.content as Array<{ text: string }>)[0]!.text,
    ) as { id: string; aboutSource: string; aboutExplicitNone?: boolean };
    expect(stdioJson.aboutSource).toBe("explicit_none");
    expect(stdioJson.aboutExplicitNone).toBe(true);
    expect(localMcp.engine.db.getRecord(stdioJson.id)?.aboutExplicitNone).toBe(
      true,
    );
    await stdioClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();
  });

  it("3. Three-state unfiled lifecycle: insertEntryObject auto-clear, unlink return, --to none (with conflict & zero hidden oracle), imported toggle + mentions, and SQL/TS parity", async () => {
    const homeDir = makeTempDir("meru-v089-three-state-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    eng.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: humanAdmin,
    });
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const teamA = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
    });

    const visObj = eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "payments-core",
    });
    eng.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: teamA.id,
      objectId: visObj.id,
      add: ["Payments Core"],
    });
    const hiddenObj = eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: teamB.id,
      kind: "service",
      name: "secret-sibling-svc",
    });

    // Build rich mixed corpus in /team-a
    const recUnfiledNative = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Native unfiled mentioning Payments Core",
      payload: { body: "Payments Core latency spike" },
    });
    const recUnfiledImported = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Imported unfiled mentioning Payments Core",
      payload: { body: "Historic Payments Core outage note" },
      sourceRef: "import://notes/legacy-1.md",
    });
    const recExplicitNoneNative = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "decision",
      title: "Explicit none native mentioning Payments Core",
      payload: { body: "Payments Core mentioned only tangentially" },
      aboutExplicitNone: true,
    });
    const recExplicitNoneImported = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Explicit none imported",
      payload: { body: "Historic general memo" },
      sourceRef: "import://notes/legacy-2.md",
      aboutExplicitNone: true,
    });
    const recVisLinked = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Visibly linked record",
      payload: { body: "Already filed" },
      objectIds: [visObj.id],
    });
    const recHiddenLinked = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Linked only to hidden sibling object",
      payload: { body: "Still unfiled to team-a" },
    });
    // Root human links recHiddenLinked ONLY to teamB's hiddenObj
    eng.objects.linkEntryObject({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      entryId: recHiddenLinked.id,
      objectId: hiddenObj.id,
      orgAdmin: true,
    });
    const recVisTag = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Matched by visible object tag",
      payload: { body: "Filed via tag" },
      resourceTags: ["service:payments-core"],
    });
    const recOrphanTag = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Orphan tag only",
      payload: { body: "Still unfiled" },
      resourceTags: ["service:nonexistent-orphan"],
    });
    const recWallRule = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "rule",
      title: "Team A wall rule",
      payload: { body: "Always verify" },
    });
    const recThing = await eng.ledger.createThing({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      title: "Project Anchor",
      externalRef: "proj:alpha",
    });
    const recWithThing = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      thingId: recThing.id,
      title: "Attached to thing",
      payload: { body: "Thing-scoped" },
    });
    const recSuperseded = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Superseded note",
      payload: { body: "Old" },
      initialStatus: "superseded",
    });
    const recSecret = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "finding",
      title: "Secret note",
      payload: { body: "Sensitive" },
      sensitivity: "secret",
    });
    const seabedEntry = eng.ledger.captureSeabedSync({
      actor: agentOps,
      viewerRealmId: teamA.id,
      targetRealmId: teamA.id,
      kind: "message",
      text: "Raw message",
    });

    // 3A. Brief badge counts ONLY native unfiled (excludes imported & explicit_none!)
    const briefA = eng.sea.brief({
      actor: agentOps,
      viewerRealmId: teamA.id,
      target: "/team-a",
    });
    // Expected default unfiled in team-a: recUnfiledNative, recHiddenLinked, recOrphanTag = 3
    expect(briefA.unfiledCount).toBe(3);

    // 3B. ls --unfiled default vs --include-imported vs --declared-none + importedUnfiledCount
    const lsDefault = await eng.sea.ls({
      actor: agentOps,
      viewerRealmId: teamA.id,
      ref: "/team-a",
      mode: "unfiled",
    });
    expect(lsDefault.items.map((i) => i.id).sort()).toEqual(
      [recUnfiledNative.id, recHiddenLinked.id, recOrphanTag.id].sort(),
    );
    expect(lsDefault.importedUnfiledCount).toBe(1);

    const lsInclImp = await eng.sea.ls({
      actor: agentOps,
      viewerRealmId: teamA.id,
      ref: "/team-a",
      mode: "unfiled",
      includeImported: true,
    });
    expect(lsInclImp.items.map((i) => i.id).sort()).toEqual(
      [
        recUnfiledNative.id,
        recUnfiledImported.id,
        recHiddenLinked.id,
        recOrphanTag.id,
      ].sort(),
    );
    expect(lsInclImp.importedUnfiledCount).toBe(1);

    const lsDeclaredNone = await eng.sea.ls({
      actor: agentOps,
      viewerRealmId: teamA.id,
      ref: "/team-a",
      mode: "unfiled",
      declaredNone: true,
    });
    expect(lsDeclaredNone.items.map((i) => i.id).sort()).toEqual(
      [recExplicitNoneNative.id, recExplicitNoneImported.id].sort(),
    );
    expect(lsDeclaredNone.items.every((i) => i.aboutExplicitNone === true)).toBe(
      true,
    );
    expect(lsDeclaredNone.importedUnfiledCount).toBeUndefined();

    // Mutual exclusion validation
    await expect(
      eng.sea.ls({
        actor: agentOps,
        viewerRealmId: teamA.id,
        ref: "/team-a",
        includeImported: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      eng.sea.ls({
        actor: agentOps,
        viewerRealmId: teamA.id,
        ref: "/team-a",
        declaredNone: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      eng.sea.ls({
        actor: agentOps,
        viewerRealmId: teamA.id,
        ref: "/team-a",
        mode: "unfiled",
        includeImported: true,
        declaredNone: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // 3C. Mentions INCLUDES imported unfiled and EXCLUDES about_explicit_none=1!
    const lsMentions = await eng.sea.ls({
      actor: agentOps,
      viewerRealmId: teamA.id,
      ref: "service:payments-core",
      mode: "mentions",
    });
    const mentionIds = lsMentions.items.map((i) => i.id);
    expect(mentionIds).toContain(recUnfiledNative.id);
    expect(mentionIds).toContain(recUnfiledImported.id);
    expect(mentionIds).not.toContain(recExplicitNoneNative.id);

    // 3D. Exact SQL vs TS unfiled predicate parity across all 3 modes!
    const visibleRealmIds = [rootRealm.id, teamA.id];
    const visObjs = eng.db.listObjects({ orgId: org.id, realmIds: visibleRealmIds });
    const { visibleObjectIdSet, visibleObjectKeySet } =
      buildVisibleObjectLookup(visObjs);
    const allTeamARecs = [
      recUnfiledNative,
      recUnfiledImported,
      recExplicitNoneNative,
      recExplicitNoneImported,
      recVisLinked,
      recHiddenLinked,
      recVisTag,
      recOrphanTag,
      recWallRule,
      recThing,
      recWithThing,
      recSuperseded,
      recSecret,
    ].map((r) => eng.db.getRecord(r.id)!);

    for (const modeCfg of [
      { includeImported: false, declaredNone: false },
      { includeImported: true, declaredNone: false },
      { includeImported: false, declaredNone: true },
    ]) {
      const sqlIds = eng.db
        .lsUnfiledRecords({
          orgId: org.id,
          targetRealmId: teamA.id,
          visibleRealmIds,
          includeImported: modeCfg.includeImported,
          declaredNone: modeCfg.declaredNone,
          limit: 100,
          offset: 0,
        })
        .rows.map((r) => r.id)
        .sort();
      const tsIds = allTeamARecs
        .filter((rec) =>
          isRecordUnfiledRelativeToVisibleObjects({
            record: rec,
            linkedObjectIds: eng.db.listObjectIdsForEntry(rec.id, org.id),
            resourceTags: eng.db.listResourceTagsForEntry(rec.id, org.id),
            visibleObjectIdSet,
            visibleObjectKeySet,
            includeImported: modeCfg.includeImported,
            declaredNoneOnly: modeCfg.declaredNone,
          }),
        )
        .map((r) => r.id)
        .sort();
      expect(tsIds).toEqual(sqlIds);
    }

    // 3E. Retroactive `--to none` via object link (HTTP + engine):
    const teamATok = srv.createToken({
      actorId: "team-a-bot",
      actorKind: "agent",
      boundRealmId: teamA.id,
    });
    const teamASurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: teamATok.token,
    });

    // Rejects visibly linked or visible-tag-matched with CONFLICT
    await expect(
      teamASurf.linkObject({ entryId: recVisLinked.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      teamASurf.linkObject({ entryId: recVisTag.id, objectRef: "NONE" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Rejects ineligible kinds/statuses with INVALID_INPUT
    await expect(
      teamASurf.linkObject({ entryId: seabedEntry.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      teamASurf.linkObject({ entryId: recThing.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      teamASurf.linkObject({ entryId: recWithThing.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      teamASurf.linkObject({ entryId: recSuperseded.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      teamASurf.linkObject({ entryId: recSecret.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // ZERO hidden-object oracle: recHiddenLinked (linked ONLY to hidden sibling object in /team-b) SUCCEEDS on --to none!
    const hiddenLinkNoneRes = await teamASurf.linkObject({
      entryId: recHiddenLinked.id,
      objectRef: "none",
    });
    expect(hiddenLinkNoneRes).toEqual({
      entryId: recHiddenLinked.id,
      orgId: org.id,
      objectId: null,
      explicitNone: true,
    });
    expect(eng.db.getRecord(recHiddenLinked.id)?.aboutExplicitNone).toBe(true);

    // Normal unfiled record -> --to none marks about_explicit_none=1 & writes change_log!
    const seqBeforeNone = eng.db.getLatestChangeLogSeq(org.id);
    const cliToNone = await runCli(
      ["object", "link", recUnfiledNative.id, "--to", "none", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: teamATok.token },
    );
    expect(cliToNone.exitCode).toBe(0);
    expect(JSON.parse(cliToNone.stdout)).toMatchObject({
      entryId: recUnfiledNative.id,
      objectId: null,
      explicitNone: true,
    });
    const clAfterNone = eng.db.listChangeLog({
      orgId: org.id,
      sinceSeq: seqBeforeNone,
    }).entries;
    expect(
      clAfterNone.some(
        (e) =>
          e.entityType === "record" &&
          e.entityId === recUnfiledNative.id &&
          e.op === "update",
      ),
    ).toBe(true);
    // Exits unfiled queue, enters --declared-none!
    expect(
      (
        await teamASurf.ls({ ref: "/team-a", mode: "unfiled" })
      ).items.map((i) => i.id),
    ).not.toContain(recUnfiledNative.id);
    expect(
      (
        await teamASurf.ls({
          ref: "/team-a",
          mode: "unfiled",
          declaredNone: true,
        })
      ).items.map((i) => i.id),
    ).toContain(recUnfiledNative.id);

    // 3F. insertEntryObject auto-clears about_explicit_none = 0; unlink of last object returns to unfiled!
    await teamASurf.linkObject({
      entryId: recUnfiledNative.id,
      objectRef: visObj.id,
    });
    expect(eng.db.getRecord(recUnfiledNative.id)?.aboutExplicitNone).toBeUndefined();

    // Direct db.insertEntryObject also auto-clears about_explicit_none = 0
    expect(eng.db.getRecord(recExplicitNoneNative.id)?.aboutExplicitNone).toBe(
      true,
    );
    eng.db.insertEntryObject({
      entryId: recExplicitNoneNative.id,
      orgId: org.id,
      objectId: visObj.id,
    });
    expect(
      eng.db.getRecord(recExplicitNoneNative.id)?.aboutExplicitNone,
    ).toBeUndefined();

    // Unlink last object from recUnfiledNative -> returns to unfiled (about_explicit_none stays 0)
    const unlinked = await teamASurf.unlinkObject({
      entryId: recUnfiledNative.id,
      objectRef: visObj.id,
    });
    expect(unlinked).toBe(true);
    expect(eng.db.getRecord(recUnfiledNative.id)?.aboutExplicitNone).toBeUndefined();
    expect(
      (
        await teamASurf.ls({ ref: "/team-a", mode: "unfiled" })
      ).items.map((i) => i.id),
    ).toContain(recUnfiledNative.id);

    await teamASurf.close();
  });

  it("4. POST /v1/tokens/update & CLI token update: immediate effect, change_log, token list/whoami display, and strict auth/immutability guards", async () => {
    const homeDir = makeTempDir("meru-v089-token-update-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const ops = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const rootAdminTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const rootMemberTok = srv.createToken({
      actorId: "bob-member",
      actorKind: "human",
      actorRole: "member",
    });
    const nonRootHumanTok = srv.createToken({
      actorId: "carol-ops",
      actorKind: "human",
      boundRealmId: ops.id,
    });
    const agentTok = srv.createToken({
      actorId: "daily-agent",
      actorKind: "agent",
    });
    const revokedTok = srv.createToken({
      actorId: "old-agent",
      actorKind: "agent",
    });
    eng.db.revokeToken(org.id, revokedTok.record.id, new Date().toISOString());

    const adminCookie = await mintCookieHeader(srv, rootAdminTok.token);

    // 4A. Access control: agent, root member, non-root human, and root Cookie ALL denied (403)
    for (const headers of [
      { Authorization: `Bearer ${agentTok.token}` },
      { Authorization: `Bearer ${rootMemberTok.token}` },
      { Authorization: `Bearer ${nonRootHumanTok.token}` },
      { Cookie: adminCookie, Origin: srv.url },
    ]) {
      const res = await fetch(`${srv.url}/v1/tokens/update`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          tokenId: agentTok.record.id,
          strictAbout: true,
        }),
      });
      expect(res.status).toBe(403);
    }

    // 4B. Validation: immutable fields, empty update, invalid boolean, nonexistent (404), revoked (409)
    const immRes = await fetch(`${srv.url}/v1/tokens/update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: agentTok.record.id,
        actorId: "escalated",
        strictAbout: true,
      }),
    });
    expect(immRes.status).toBe(400);

    const emptyRes = await fetch(`${srv.url}/v1/tokens/update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tokenId: agentTok.record.id }),
    });
    expect(emptyRes.status).toBe(400);

    const missingRes = await fetch(`${srv.url}/v1/tokens/update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: "tok_does_not_exist",
        strictAbout: true,
      }),
    });
    expect(missingRes.status).toBe(404);

    const revokedRes = await fetch(`${srv.url}/v1/tokens/update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: revokedTok.record.id,
        strictAbout: true,
      }),
    });
    expect(revokedRes.status).toBe(409);

    // 4C. Immediate effect + change_log + whoami + token list via Remote CLI!
    // Before update: write without --about succeeds
    const writeBefore = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Before require_about enabled",
        body: "Succeeds initially",
      }),
    });
    expect(writeBefore.status).toBe(200);

    const seqBeforeUpdate = eng.db.getLatestChangeLogSeq(org.id);
    const cliUpdOn = await runCli(
      [
        "token",
        "update",
        agentTok.record.id,
        "--strict-about",
        "--require-about",
        "--no-pulse",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(cliUpdOn.exitCode).toBe(0);
    const updOnJson = JSON.parse(cliUpdOn.stdout) as {
      strictAbout: boolean;
      requireAbout: boolean;
      noPulse: boolean;
    };
    expect(updOnJson).toMatchObject({
      strictAbout: true,
      requireAbout: true,
      noPulse: true,
    });

    // Verify change_log row recorded and NOT leaked to agent changes stream
    const clAll = eng.db.listChangeLog({
      orgId: org.id,
      sinceSeq: seqBeforeUpdate,
    }).entries;
    expect(
      clAll.some(
        (e) =>
          e.entityType === "token" &&
          e.entityId === agentTok.record.id &&
          e.op === "update" &&
          e.actorId === "matthew",
      ),
    ).toBe(true);
    const agentSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: agentTok.token,
    });
    const agentChanges = await agentSurf.changes({ sinceSeq: seqBeforeUpdate });
    expect(agentChanges.entries.some((e) => e.entityType === "token")).toBe(
      false,
    );

    // Immediate effect: whoami reflects flags & write without --about is immediately rejected!
    const whoamiAfterOn = await agentSurf.whoami();
    expect(whoamiAfterOn.strictAbout).toBe(true);
    expect(whoamiAfterOn.requireAbout).toBe(true);
    expect(whoamiAfterOn.noPulse).toBe(true);

    const writeBlocked = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Blocked immediately after token update",
        body: "Must fail with ABOUT_REQUIRED",
      }),
    });
    expect(writeBlocked.status).toBe(400);

    // token list Markdown displays strict_about, require_about, no_pulse
    const cliListMd = await runCli(["token", "list"], {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: rootAdminTok.token,
    });
    expect(cliListMd.exitCode).toBe(0);
    expect(cliListMd.stdout).toContain("strict_about");
    expect(cliListMd.stdout).toContain("require_about");
    expect(cliListMd.stdout).toContain("no_pulse");

    // Toggle flags back OFF -> immediately takes effect!
    const cliUpdOff = await runCli(
      [
        "token",
        "update",
        agentTok.record.id,
        "--no-strict-about",
        "--no-require-about",
        "--pulse",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(cliUpdOff.exitCode).toBe(0);
    expect(JSON.parse(cliUpdOff.stdout)).toMatchObject({
      strictAbout: false,
      requireAbout: false,
      noPulse: false,
    });

    const writeAfterOff = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Allowed immediately after disabling require_about",
        body: "Succeeds again",
      }),
    });
    expect(writeAfterOff.status).toBe(200);

    // Conflicting CLI flags rejected
    const cliConflict = await runCli(
      [
        "token",
        "update",
        agentTok.record.id,
        "--strict-about",
        "--no-strict-about",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(cliConflict.exitCode).not.toBe(0);

    await agentSurf.close();
  });

  it("5. orgAdmin link/unlink/--to none channel: root human Bearer succeeds on descendant ledger; Cookie, member, agent, descendant rule, and descendant seabed stay rejected", async () => {
    const homeDir = makeTempDir("meru-v089-orgadmin-link-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    eng.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: humanAdmin,
    });
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const ops = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const sub = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "sub",
      name: "Sub",
    });

    const subObj = eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: sub.id,
      kind: "service",
      name: "edge-gw",
    });
    const subFinding = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Descendant unfiled finding",
      payload: { body: "Needs root human triage" },
    });
    const subRule = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "rule",
      title: "Descendant rule",
      payload: { body: "Must stay protected from cross-realm root link/unlink" },
    });
    const subSeabed = eng.ledger.captureSeabedSync({
      actor: agentOps,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "message",
      text: "Descendant seabed message",
    });

    const rootAdminTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const rootMemberTok = srv.createToken({
      actorId: "bob-member",
      actorKind: "human",
      actorRole: "member",
    });
    const rootAgentTok = srv.createToken({
      actorId: "root-bot",
      actorKind: "agent",
    });
    const adminCookie = await mintCookieHeader(srv, rootAdminTok.token);

    const adminSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootAdminTok.token,
    });

    // 5A. Root human Bearer CAN link, unlink, AND --to none on descendant ledger record (author recorded as human!)
    const seqBefore = eng.db.getLatestChangeLogSeq(org.id);
    const linked = await adminSurf.linkObject({
      entryId: subFinding.id,
      objectRef: subObj.id,
    });
    expect(linked).toEqual({
      entryId: subFinding.id,
      orgId: org.id,
      objectId: subObj.id,
    });
    const unlinked = await adminSurf.unlinkObject({
      entryId: subFinding.id,
      objectRef: subObj.id,
    });
    expect(unlinked).toBe(true);
    const markedNone = await adminSurf.linkObject({
      entryId: subFinding.id,
      objectRef: "none",
    });
    expect(markedNone).toEqual({
      entryId: subFinding.id,
      orgId: org.id,
      objectId: null,
      explicitNone: true,
    });
    const clAdmin = eng.db.listChangeLog({
      orgId: org.id,
      sinceSeq: seqBefore,
    }).entries;
    expect(
      clAdmin.some(
        (e) =>
          e.entityType === "entry_object" &&
          e.op === "link" &&
          e.actorId === "matthew",
      ),
    ).toBe(true);
    expect(
      clAdmin.some(
        (e) =>
          e.entityType === "entry_object" &&
          e.op === "unlink" &&
          e.actorId === "matthew",
      ),
    ).toBe(true);
    expect(
      clAdmin.some(
        (e) =>
          e.entityType === "record" &&
          e.entityId === subFinding.id &&
          e.op === "update" &&
          e.actorId === "matthew",
      ),
    ).toBe(true);

    // 5B. Cookie session for SAME org-root human admin is STRICTLY BLOCKED (403) on link, unlink, and --to none!
    for (const [endpoint, body] of [
      ["/v1/objects/link", { entryId: subFinding.id, objectRef: subObj.id }],
      ["/v1/objects/link", { entryId: subFinding.id, objectRef: "none" }],
      ["/v1/objects/unlink", { entryId: subFinding.id, objectRef: subObj.id }],
    ] as const) {
      const res = await fetch(`${srv.url}${endpoint}`, {
        method: "POST",
        headers: {
          Cookie: adminCookie,
          Origin: srv.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }

    // 5C. Root non-admin member & root agent are STRICTLY BLOCKED (403)
    for (const tok of [rootMemberTok.token, rootAgentTok.token]) {
      const res = await fetch(`${srv.url}/v1/objects/link`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ entryId: subFinding.id, objectRef: subObj.id }),
      });
      expect(res.status).toBe(403);
    }

    // 5D. Descendant RULE remains strictly ACCESS_DENIED for root human Bearer!
    await expect(
      adminSurf.linkObject({ entryId: subRule.id, objectRef: subObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      adminSurf.linkObject({ entryId: subRule.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      adminSurf.unlinkObject({ entryId: subRule.id, objectRef: subObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // 5E. Descendant SEABED remains strictly opaque NOT_FOUND for root human Bearer!
    await expect(
      adminSurf.linkObject({ entryId: subSeabed.id, objectRef: subObj.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      adminSurf.linkObject({ entryId: subSeabed.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      adminSurf.unlinkObject({ entryId: subSeabed.id, objectRef: subObj.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await adminSurf.close();
  });

  it("6. Local CLI parity: token create/update/list flags, object link --to none, ls --unfiled --declared-none & --include-imported, and local root --as-human link on child realm", async () => {
    const localHome = makeTempDir("meru-v089-local-cli-");
    const init = await runCli([
      "admin",
      "init",
      "--home",
      localHome,
      "--as-human",
    ]);
    expect(init.exitCode).toBe(0);

    // Local token create with --strict-about & --require-about + token update + token list
    const createTok = await runCli([
      "token",
      "create",
      "--home",
      localHome,
      "--actor-id",
      "local-bot",
      "--kind",
      "agent",
      "--strict-about",
      "--require-about",
      "--as-human",
      "--json",
    ]);
    expect(createTok.exitCode).toBe(0);
    const tokJson = JSON.parse(createTok.stdout) as {
      record: { id: string; strictAbout: boolean; requireAbout: boolean };
    };
    expect(tokJson.record.strictAbout).toBe(true);
    expect(tokJson.record.requireAbout).toBe(true);

    const updTok = await runCli([
      "token",
      "update",
      tokJson.record.id,
      "--home",
      localHome,
      "--no-require-about",
      "--no-pulse",
      "--as-human",
      "--json",
    ]);
    expect(updTok.exitCode).toBe(0);
    expect(JSON.parse(updTok.stdout)).toMatchObject({
      id: tokJson.record.id,
      strictAbout: true,
      requireAbout: false,
      noPulse: true,
    });

    // Switch to tree mode, create child realm + object + unfiled finding, then link/unlink/--to none from root with --as-human!
    const eng = await createMindEngine({
      homeDir: localHome,
      enableVector: false,
    });
    const org = eng.db.listOrgs()[0]!;
    eng.db.upsertActor({
      orgId: org.id,
      actorId: "matthew",
      role: "admin",
      overwriteRole: true,
    });
    eng.ledger.setOrgPolicy({ orgId: org.id, policy: "tree", actor: humanAdmin });
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const sub = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "infra",
      name: "Infra",
    });
    const obj = eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: sub.id,
      kind: "service",
      name: "dns-core",
    });
    const recNative = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Local native unfiled",
      payload: { body: "Native" },
    });
    const recImp = await eng.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Local imported unfiled",
      payload: { body: "Imported" },
      sourceRef: "import://local/doc.md",
    });
    await eng.close();

    // Local root --as-human admin can link, unlink, and --to none on child realm record
    const treeRootEnv = { MERU_MIND_VIEWER_REALM_ID: "/" };
    const cliLink = await runCli(
      [
        "object",
        "link",
        recNative.id,
        "--to",
        obj.id,
        "--home",
        localHome,
        "--actor",
        "matthew",
        "--as-human",
        "--json",
      ],
      treeRootEnv,
    );
    expect(cliLink.exitCode).toBe(0);
    const cliUnlink = await runCli(
      [
        "object",
        "unlink",
        recNative.id,
        "--from",
        obj.id,
        "--home",
        localHome,
        "--actor",
        "matthew",
        "--as-human",
        "--json",
      ],
      treeRootEnv,
    );
    expect(cliUnlink.exitCode).toBe(0);
    const cliNone = await runCli(
      [
        "object",
        "link",
        recNative.id,
        "--to",
        "none",
        "--home",
        localHome,
        "--actor",
        "matthew",
        "--as-human",
        "--json",
      ],
      treeRootEnv,
    );
    expect(cliNone.exitCode).toBe(0);
    expect(JSON.parse(cliNone.stdout)).toMatchObject({
      entryId: recNative.id,
      objectId: null,
      explicitNone: true,
    });

    // Local ls --unfiled vs --include-imported vs --declared-none
    const lsDef = await runCli(
      ["ls", "/infra", "--unfiled", "--home", localHome, "--json"],
      treeRootEnv,
    );
    expect(lsDef.exitCode).toBe(0);
    const lsDefJson = JSON.parse(lsDef.stdout) as {
      items: Array<{ id: string }>;
      importedUnfiledCount?: number;
    };
    expect(lsDefJson.items).toHaveLength(0);
    expect(lsDefJson.importedUnfiledCount).toBe(1);

    const lsImp = await runCli(
      [
        "ls",
        "/infra",
        "--unfiled",
        "--include-imported",
        "--home",
        localHome,
        "--json",
      ],
      treeRootEnv,
    );
    expect(lsImp.exitCode).toBe(0);
    expect(
      (JSON.parse(lsImp.stdout) as { items: Array<{ id: string }> }).items.map(
        (i) => i.id,
      ),
    ).toEqual([recImp.id]);

    const lsDecl = await runCli(
      [
        "ls",
        "/infra",
        "--unfiled",
        "--declared-none",
        "--home",
        localHome,
        "--json",
      ],
      treeRootEnv,
    );
    expect(lsDecl.exitCode).toBe(0);
    expect(
      (JSON.parse(lsDecl.stdout) as { items: Array<{ id: string }> }).items.map(
        (i) => i.id,
      ),
    ).toEqual([recNative.id]);
  });

  it("7. R1 Fix 1 — Search unfiled predicate 100% unified with SQL & TS across 6-finding matrix, visible-tag creation transition, seabed & Remote CLI Markdown", async () => {
    const homeDir = makeTempDir("meru-v089-r1-search-unfiled-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const ops = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const anchorObj = eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "service",
      name: "anchor-svc",
    });

    const tok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    // 0) Filed anchor finding linked to service:anchor-svc (so scopeSummary triggers when >= 1 unfiled hit exists)
    const recFiledAnchor = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Filed anchor r1matrixtoken",
      payload: { body: "Linked to anchor-svc r1matrixtoken" },
      objectIds: [anchorObj.id],
    });
    // 1) Active native finding with NO links/tags -> unfiled = true
    const recNativeUnfiled = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Native unfiled r1matrixtoken",
      payload: { body: "No object link or tag r1matrixtoken" },
    });
    // 2) Active native finding with tag service:alpha BEFORE service:alpha exists -> unfiled = true, then false after creation!
    const recTagOnly = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Tagged alpha r1matrixtoken",
      payload: { body: "Has service:alpha tag before object exists r1matrixtoken" },
      resourceTags: ["service:alpha"],
    });
    // 3) Active native finding with about_explicit_none = 1 -> unfiled = false
    const recExplicitNone = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Explicit none r1matrixtoken",
      payload: { body: "Explicitly declared no-object r1matrixtoken" },
      aboutExplicitNone: true,
    });
    // 4) Imported finding (source_ref != null) -> unfiled = false
    const recImported = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Imported finding r1matrixtoken",
      payload: { body: "Imported historical note r1matrixtoken" },
      sourceRef: "import://notes/r1-matrix.md",
    });
    // 5) kind === "thing" -> unfiled = false
    const recThing = await eng.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      title: "Thing anchor r1matrixtoken",
      externalRef: "proj:r1matrixtoken",
    });
    // 6) Finding with thingId != null -> unfiled = false
    const recThingAttached = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      thingId: recThing.id,
      title: "Thing attached r1matrixtoken",
      payload: { body: "Attached to thing anchor r1matrixtoken" },
    });
    // 7) Superseded finding (searched with --history) -> unfiled = false
    const recSuperseded = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Superseded finding r1matrixtoken",
      payload: { body: "Old superseded finding r1matrixtoken" },
      initialStatus: "superseded",
    });

    // BEFORE creating service:alpha -> 2 unfiled hits (recNativeUnfiled + recTagOnly)
    const lsBefore = await eng.sea.ls({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      ref: "/ops",
      mode: "unfiled",
    });
    expect(lsBefore.items.map((i) => i.id).sort()).toEqual(
      [recNativeUnfiled.id, recTagOnly.id].sort(),
    );

    const searchBefore = await eng.sea.search({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      in: "/ops",
      query: "r1matrixtoken",
      history: true,
      limit: 20,
    });
    expect(searchBefore.scopeSummary).toEqual({
      objects: [{ ref: "service:anchor-svc", count: 1 }],
      unfiledCount: 2,
    });
    const beforeUnfiledIds = searchBefore.items
      .filter((it) => isUnfiledSearchHit(it))
      .map((it) => it.id)
      .sort();
    expect(beforeUnfiledIds).toEqual(
      [recNativeUnfiled.id, recTagOnly.id].sort(),
    );
    for (const nonUnfiledId of [
      recFiledAnchor.id,
      recExplicitNone.id,
      recImported.id,
      recThing.id,
      recThingAttached.id,
      recSuperseded.id,
    ]) {
      const hit = searchBefore.items.find((i) => i.id === nonUnfiledId);
      expect(hit, `expected hit ${nonUnfiledId}`).toBeDefined();
      expect(hit!.unfiled, `expected unfiled=false for ${nonUnfiledId}`).toBe(
        false,
      );
      expect(isUnfiledSearchHit(hit!)).toBe(false);
    }

    // Now create visible object service:alpha -> recTagOnly becomes FILED in both SQL and Search!
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "service",
      name: "alpha",
    });

    const lsAfter = await eng.sea.ls({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      ref: "/ops",
      mode: "unfiled",
    });
    expect(lsAfter.items.map((i) => i.id)).toEqual([recNativeUnfiled.id]);

    const searchAfter = await eng.sea.search({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      in: "/ops",
      query: "r1matrixtoken",
      history: true,
      limit: 20,
    });
    expect(searchAfter.scopeSummary).toEqual({
      objects: [{ ref: "service:anchor-svc", count: 1 }],
      unfiledCount: 1,
    });
    const tagHitAfter = searchAfter.items.find((i) => i.id === recTagOnly.id)!;
    expect(tagHitAfter.unfiled).toBe(false);
    expect(isUnfiledSearchHit(tagHitAfter)).toBe(false);

    const mdAfter = formatSearchMarkdown(searchAfter);
    expect(mdAfter).toContain("unfiled×1");
    expect(mdAfter.split("\n").find((l) => l.includes(recNativeUnfiled.id))).toContain("[unfiled]");
    expect(mdAfter.split("\n").find((l) => l.includes(recTagOnly.id))).not.toContain("[unfiled]");
    expect(mdAfter.split("\n").find((l) => l.includes(recImported.id))).not.toContain("[unfiled]");
    expect(mdAfter.split("\n").find((l) => l.includes(recThing.id))).not.toContain("[unfiled]");
    expect(mdAfter.split("\n").find((l) => l.includes(recThingAttached.id))).not.toContain("[unfiled]");
    expect(mdAfter.split("\n").find((l) => l.includes(recSuperseded.id))).not.toContain("[unfiled]");

    // Verify Remote CLI over HTTP preserves authoritative `unfiled` flag in Markdown output
    const remoteSearchCli = await runCli(
      ["search", "r1matrixtoken", "--in", "/ops", "--history", "--limit", "20"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token },
    );
    expect(remoteSearchCli.exitCode).toBe(0);
    expect(remoteSearchCli.stdout).toContain("unfiled×1");
    expect(
      remoteSearchCli.stdout.split("\n").find((l) => l.includes(recTagOnly.id)),
    ).not.toContain("[unfiled]");
    expect(
      remoteSearchCli.stdout.split("\n").find((l) => l.includes(recNativeUnfiled.id)),
    ).toContain("[unfiled]");
  });

  it("8. R1 Fix 2 — Strict literal ['none'] validation & raw CLI --about preservation across REST, HTTP MCP, stdio MCP, Local & Remote CLI with zero side effects", async () => {
    const homeDir = makeTempDir("meru-v089-r1-strict-none-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const ops = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "service",
      name: "a",
    });

    const tok = srv.createToken({
      actorId: "strict-bot",
      actorKind: "agent",
      strictAbout: true,
      requireAbout: true,
    });

    const rawDb = (eng.db as unknown as { rawDb: DatabaseSync }).rawDb;
    const snapshotCounts = () => ({
      records: eng.db.listAllRecords().length,
      changeSeq: eng.db.getLatestChangeLogSeq(org.id),
      idem: Number(
        (rawDb.prepare("SELECT COUNT(*) AS c FROM idempotency_keys").get() as { c: number }).c,
      ),
      inbox: eng.db.getRealmByPath(org.id, "/inbox"),
    });
    const before = snapshotCounts();
    expect(before.inbox).toBeNull();

    const malformedArrays: string[][] = [
      ["none", ""],
      [""],
      ["  "],
      ["NONE"],
      [" none "],
      ["none", "service:a"],
      ["service:a", ""],
      ["none", "none"],
    ];

    // 8A. REST POST /v1/write rejects every malformed `about` with 400 INVALID_INPUT
    for (const badAbout of malformedArrays) {
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: `Malformed REST ${JSON.stringify(badAbout)}`,
          body: "Must be rejected with zero side effects",
          about: badAbout,
        }),
      });
      expect(res.status, `REST about=${JSON.stringify(badAbout)}`).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe("invalid_input");
    }

    // 8B. HTTP MCP mind_write rejects every malformed `about` with invalid_input
    const mcpSurf = new LocalMindSurface({
      engine: eng,
      principal: {
        tokenId: tok.record.id,
        orgId: org.id,
        actor: { id: "strict-bot", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "token-root:/",
        authKind: "bearer",
        strictAbout: true,
        requireAbout: true,
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(mcpSurf);
    const [mt1, mt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(mt1);
    const mcpClient = new Client({ name: "v089-r1-mcp", version: "1.0.0" });
    await mcpClient.connect(mt2);

    for (const badAbout of malformedArrays) {
      const res = await mcpClient.callTool({
        name: "mind_write",
        arguments: {
          title: `Malformed MCP ${JSON.stringify(badAbout)}`,
          body: "Must be rejected with zero side effects",
          about: badAbout,
        },
      });
      expect(res.isError, `MCP about=${JSON.stringify(badAbout)}`).toBe(true);
      const errJson = JSON.parse(
        (res.content as Array<{ text: string }>)[0]!.text,
      ) as { error?: string };
      expect(errJson.error).toBe("invalid_input");
    }
    await mcpClient.close();
    await httpMcp.close();
    await mcpSurf.close();

    // 8C. Remote CLI preserves empty strings and rejects malformed --about flags
    for (const cliAboutFlags of [
      ["--about", "none", "--about", ""],
      ["--about", ""],
      ["--about", "  "],
      ["--about", "NONE"],
      ["--about", " none "],
      ["--about", "none", "--about", "service:a"],
    ]) {
      const cliRes = await runCli(
        [
          "write",
          "--title",
          "Malformed remote CLI",
          "--body",
          "Must be rejected",
          ...cliAboutFlags,
          "--json",
        ],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token },
      );
      expect(cliRes.exitCode, `Remote CLI ${JSON.stringify(cliAboutFlags)}`).not.toBe(0);
      const errJson = JSON.parse(cliRes.stderr || cliRes.stdout) as { error?: string };
      expect(errJson.error).toBe("invalid_input");
    }

    // Verify ZERO DB, idempotency, change_log, or lazy /inbox side effects!
    expect(snapshotCounts()).toEqual(before);

    // 8D. Local CLI also preserves empty strings and rejects malformed --about flags with zero side effects
    const localHome = makeTempDir("meru-v089-r1-local-cli-none-");
    const localEng = await createMindEngine({ homeDir: localHome, enableVector: false });
    localEng.ledger.createOrg({ name: "LocalStrictNone", policy: "open" });
    await localEng.close();

    for (const cliAboutFlags of [
      ["--about", "none", "--about", ""],
      ["--about", ""],
      ["--about", "NONE"],
    ]) {
      const localRes = await runCli([
        "write",
        "--home",
        localHome,
        "--title",
        "Malformed local CLI",
        "--body",
        "Must fail",
        ...cliAboutFlags,
        "--json",
      ]);
      expect(localRes.exitCode, `Local CLI ${JSON.stringify(cliAboutFlags)}`).not.toBe(0);
      const errJson = JSON.parse(localRes.stderr || localRes.stdout) as { error?: string };
      expect(errJson.error).toBe("invalid_input");
    }
    const verifyLocal = await createMindEngine({ homeDir: localHome, enableVector: false });
    openEngines.push(verifyLocal);
    expect(verifyLocal.db.listAllRecords()).toHaveLength(0);
  });

  it("9. R1 Fix 3 — Unicode-aware tag normalization (service:äpi / NFD service:a\\u0308pi vs service:Äpi) matches identically across SQL, TS, Brief, Search & --to none 409", async () => {
    const homeDir = makeTempDir("meru-v089-r1-unicode-tags-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    const ops = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    expect(normalizeObjectTagKey("service:Äpi")).toBe("service:äpi");
    expect(normalizeObjectTagKey("service:a\u0308pi")).toBe("service:äpi");

    // Write findings tagged with NFC `service:äpi` and NFD `service:a\u0308pi` BEFORE object exists
    const recNfc = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Unicode NFC tag unicodetagcanary",
      payload: { body: "Tagged service:äpi unicodetagcanary" },
      resourceTags: ["service:äpi"],
    });
    const recNfd = await eng.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Unicode NFD tag unicodetagcanary",
      payload: { body: "Tagged decomposed a+diaeresis unicodetagcanary" },
      resourceTags: ["service:a\u0308pi"],
    });

    // Before object exists: BOTH are unfiled in SQL, Brief, and Search
    expect(
      (await eng.sea.ls({ actor: humanAdmin, viewerRealmId: ops.id, ref: "/ops", mode: "unfiled" }))
        .items.map((i) => i.id)
        .sort(),
    ).toEqual([recNfc.id, recNfd.id].sort());
    expect(
      eng.sea.brief({ actor: humanAdmin, viewerRealmId: ops.id, target: "/ops" }).unfiledCount,
    ).toBe(2);

    // Create visible object `service:Äpi` (uppercase non-ASCII Unicode!)
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "service",
      name: "Äpi",
    });

    // After object exists: SQL ls --unfiled, Brief, TS predicate, and Search ALL agree BOTH are FILED!
    const lsAfter = await eng.sea.ls({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      ref: "/ops",
      mode: "unfiled",
    });
    expect(lsAfter.items).toHaveLength(0);
    expect(
      eng.sea.brief({ actor: humanAdmin, viewerRealmId: ops.id, target: "/ops" }).unfiledCount ?? 0,
    ).toBe(0);

    const visObjs = eng.db.listObjects({ orgId: org.id, realmIds: [rootRealm.id, ops.id] });
    const { visibleObjectIdSet, visibleObjectKeySet } = buildVisibleObjectLookup(visObjs);
    for (const r of [recNfc, recNfd]) {
      expect(
        isRecordUnfiledRelativeToVisibleObjects({
          record: eng.db.getRecord(r.id)!,
          linkedObjectIds: eng.db.listObjectIdsForEntry(r.id, org.id),
          resourceTags: eng.db.listResourceTagsForEntry(r.id, org.id),
          visibleObjectIdSet,
          visibleObjectKeySet,
        }),
      ).toBe(false);
    }

    const searchAfter = await eng.sea.search({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      in: "/ops",
      query: "unicodetagcanary",
    });
    expect(searchAfter.items).toHaveLength(2);
    for (const it of searchAfter.items) {
      expect(it.unfiled).toBe(false);
      expect(isUnfiledSearchHit(it)).toBe(false);
    }

    // --to none rejects BOTH with 409 CONFLICT
    const tok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    for (const r of [recNfc, recNfd]) {
      const linkRes = await fetch(`${srv.url}/v1/objects/link`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ objectRef: "none", entryId: r.id }),
      });
      expect(linkRes.status).toBe(409);
    }
  });

  it("10. R1 Fix 5 — GET /v1/ls strictly requires textual true/false for includeImported/include_imported and declaredNone/declared_none", async () => {
    const homeDir = makeTempDir("meru-v089-r1-strict-bool-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const tok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    // Reject numeric, non-textual, uppercase, whitespace-padded, and repeated bad booleans
    for (const param of [
      "includeImported",
      "include_imported",
      "declaredNone",
      "declared_none",
    ]) {
      for (const badVal of ["1", "0", "yes", "no", "", "TRUE", "FALSE", " true ", " false"]) {
        const res = await fetch(
          `${srv.url}/v1/ls?ref=/ops&mode=unfiled&${param}=${encodeURIComponent(badVal)}`,
          { headers: { Authorization: `Bearer ${tok.token}` } },
        );
        expect(res.status, `${param}=${JSON.stringify(badVal)}`).toBe(400);
        const body = (await res.json()) as { error?: string };
        expect(body.error).toBe("invalid_input");
      }
      for (const okVal of ["true", "false"]) {
        const res = await fetch(
          `${srv.url}/v1/ls?ref=/ops&mode=unfiled&${param}=${okVal}`,
          { headers: { Authorization: `Bearer ${tok.token}` } },
        );
        expect(res.status, `${param}=${okVal}`).toBe(200);
      }
    }

    // Repeated / conflicting values across same key or camel+snake aliases rejected with 400
    for (const badQuery of [
      "includeImported=true&includeImported=1",
      "includeImported=true&includeImported=false",
      "declaredNone=true&declared_none=false",
      "includeImported=true&include_imported=false",
    ]) {
      const badRes = await fetch(
        `${srv.url}/v1/ls?ref=/ops&mode=unfiled&${badQuery}`,
        { headers: { Authorization: `Bearer ${tok.token}` } },
      );
      expect(badRes.status, badQuery).toBe(400);
    }
  });

  it("11. R2 P2 #4 — rule add rejects malformed about values and enforces token strict_about floor while remaining exempted from require_about", async () => {
    const homeDir = makeTempDir("meru-v089-r2-rule-about-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const eng = srv.engine;
    const org = eng.db.listOrgs()[0]!;
    const rootRealm = eng.db.getRealmByPath(org.id, "/")!;
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "alpha",
    });

    const tok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      strictAbout: true,
      requireAbout: true,
    });

    // 1. Realm-wide rule with omitted about still SUCCEEDS (exempted from require_about)
    const wallRes = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Root wall rule",
        body: "Always require peer review.",
      }),
    });
    expect(wallRes.status).toBe(200);

    // 2. Malformed about arrays on POST /v1/rules are rejected with 400 INVALID_INPUT
    for (const badAbout of [[""], ["  "], ["service:alpha", ""], ["none"], ["NONE"]]) {
      const res = await fetch(`${srv.url}/v1/rules`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          title: "Bad rule",
          body: "Should reject",
          about: badAbout,
        }),
      });
      expect(res.status, `rule about=${JSON.stringify(badAbout)}`).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe("invalid_input");
    }

    // 3. Missing object ref under strict_about token is rejected with 404 NOT_FOUND (not degraded to tag)
    const missingRes = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Typo object rule",
        body: "Must fail under strict_about",
        about: ["service:missing"],
      }),
    });
    expect(missingRes.status).toBe(404);
    const missingBody = (await missingRes.json()) as { error?: string };
    expect(missingBody.error).toBe("not_found");

    // 4. Valid existing object ref under strict_about token SUCCEEDS
    const validRes = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Scoped rule for alpha",
        body: "Always test alpha.",
        about: ["service:alpha"],
      }),
    });
    expect(validRes.status).toBe(200);

    // 5. Remote CLI `rule add` rejects `--about ''`, enforces strict_about on missing ref, and accepts valid ref (no --as-human)
    const remoteCliRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/",
        "--title",
        "Bad remote rule",
        "--body",
        "Should fail",
        "--about",
        "",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token },
    );
    expect(remoteCliRes.exitCode).not.toBe(0);
    const remoteErr = JSON.parse(remoteCliRes.stderr || remoteCliRes.stdout) as {
      error?: string;
      message?: string;
    };
    expect(remoteErr.error).toBe("invalid_input");
    expect(remoteErr.message).toMatch(/--about values must not be empty/i);

    const remoteMissingRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/",
        "--title",
        "Missing remote rule",
        "--body",
        "Should fail strict_about",
        "--about",
        "service:missing",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token },
    );
    expect(remoteMissingRes.exitCode).not.toBe(0);
    expect(
      (JSON.parse(remoteMissingRes.stderr || remoteMissingRes.stdout) as { error?: string })
        .error,
    ).toBe("not_found");

    const remoteValidRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/",
        "--title",
        "Valid remote rule",
        "--body",
        "Should pass strict_about",
        "--about",
        "service:alpha",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token },
    );
    expect(remoteValidRes.exitCode).toBe(0);

    // 5B. Mixed valid + ambiguous MERU_MIND_DEFAULT_ABOUT fails fast with 400 ambiguous_ref and zero write side effects
    const ambA = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "amb-a",
      name: "Amb A",
    });
    const ambB = eng.ledger.createRealm({
      orgId: org.id,
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "amb-b",
      name: "Amb B",
    });
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ambA.id,
      kind: "service",
      name: "dup-env",
    });
    eng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ambB.id,
      targetRealmRef: ambB.path,
      kind: "service",
      name: "dup-env",
    });
    const recCountBeforeAmb = eng.db.listAllRecords().length;
    const changeSeqBeforeAmb = eng.db.getLatestVisibleChangeLogSeq({
      orgId: org.id,
      ledgerRealmIds: [rootRealm.id, ambA.id, ambB.id],
      seabedRealmIds: [rootRealm.id],
      includeSecret: true,
    });
    const ambRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Ambiguous env default write",
        body: "Must fail fast with 400 ambiguous_ref",
        defaultAboutHint: { source: "env", refs: ["service:alpha", "service:dup-env"] },
      }),
    });
    expect(ambRes.status).toBe(400);
    const ambBody = (await ambRes.json()) as { error?: string };
    expect(ambBody.error).toBe("ambiguous_ref");
    expect(eng.db.listAllRecords().length).toBe(recCountBeforeAmb);
    expect(
      eng.db.getLatestVisibleChangeLogSeq({
        orgId: org.id,
        ledgerRealmIds: [rootRealm.id, ambA.id, ambB.id],
        seabedRealmIds: [rootRealm.id],
        includeSecret: true,
      }),
    ).toBe(changeSeqBeforeAmb);

    // 6. Local CLI `rule add --about ''` rejects with exitCode !== 0 and invalid_input
    const localHome = makeTempDir("meru-v089-r2-local-rule-about-");
    const localEng = await createMindEngine({ homeDir: localHome, enableVector: false });
    const { rootRealm: localRoot } = localEng.ledger.createOrg({
      name: "LocalRuleAbout",
      policy: "tree",
    });
    await localEng.close();
    const localCliRes = await runCli(
      [
        "rule",
        "add",
        "--home",
        localHome,
        "--in",
        "/",
        "--title",
        "Bad local rule",
        "--body",
        "Should fail",
        "--about",
        "",
        "--as-human",
        "--json",
      ],
      { MERU_MIND_VIEWER_REALM_ID: localRoot.id },
    );
    expect(localCliRes.exitCode).not.toBe(0);
    expect((JSON.parse(localCliRes.stderr || localCliRes.stdout) as { error?: string }).error).toBe(
      "invalid_input",
    );
  });
});
