import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthToken,
  createMindEngine,
  formatBriefMarkdown,
  formatLsMarkdown,
  formatShowMarkdown,
  MindError,
  startMindServer,
  type Actor,
  type MindEngine,
  type RunningMindServer,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: RunningMindServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCliJson(
  homeDir: string,
  args: string[],
  envExtra?: Record<string, string>,
): unknown {
  const stdout = execFileSync(
    process.execPath,
    [cliBin, "--home", homeDir, ...args, "--json"],
    {
      encoding: "utf8",
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(stdout);
}

function runCliExpectFail(
  homeDir: string,
  args: string[],
  envExtra?: Record<string, string>,
): { status: number; stderr: string } {
  try {
    execFileSync(
      process.execPath,
      [cliBin, "--home", homeDir, ...args, "--json"],
      {
        encoding: "utf8",
        env: { ...process.env, ...envExtra },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    throw new Error(`Expected CLI failure for: ${args.join(" ")}`);
  } catch (err: unknown) {
    const e = err as { status?: number; stderr?: string | Buffer };
    return {
      status: e.status ?? 1,
      stderr: String(e.stderr ?? ""),
    };
  }
}

async function runRemoteCliJson(
  url: string,
  token: string,
  args: string[],
): Promise<unknown> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliBin, "--url", url, "--token", token, ...args, "--json"],
    { encoding: "utf8" },
  );
  return JSON.parse(stdout);
}

async function runRemoteCliExpectFail(
  url: string,
  token: string,
  args: string[],
): Promise<{ status: number; stderr: string }> {
  try {
    await execFileAsync(
      process.execPath,
      [cliBin, "--url", url, "--token", token, ...args, "--json"],
      { encoding: "utf8" },
    );
    throw new Error(`Expected remote CLI failure for: ${args.join(" ")}`);
  } catch (err: unknown) {
    const e = err as { code?: number; stderr?: string };
    return { status: Number(e.code ?? 1), stderr: String(e.stderr ?? "") };
  }
}

function httpGetNoRedirect(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "GET", headers }, (res) => {
      res.resume();
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBot: Actor = { id: "agent-bot", kind: "agent" };

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.0 Slice 2 C1: Migration v15 objects.scope, setObjectScope & object set --scope", () => {
  it("T1 #1: Agent calling setObjectScope is rejected in BOTH tree and open orgs (engine, local CLI, HTTP)", async () => {
    for (const policy of ["tree", "open"] as const) {
      const homeDir = makeTempDir(`meru-v080-c1-t1-${policy}-`);
      const engine = await createMindEngine({ homeDir, enableVector: false });
      openEngines.push(engine);

      const { org, rootRealm } = engine.ledger.createOrg({
        name: `ScopeOrg-${policy}`,
        policy,
      });
      const ops = engine.ledger.createRealm({
        orgId: org.id,
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        parentId: rootRealm.id,
        slug: "ops",
        name: "Operations",
        scope: "Ops realm",
      });
      const obj = engine.objects.createObject({
        actor: agentBot,
        viewerRealmId: ops.id,
        targetRealmRef: ops.path,
        kind: "service",
        name: "billing-api",
      });

      // Engine-level rejection (even in open mode!)
      expect(() =>
        engine.objects.setObjectScope({
          actor: agentBot,
          viewerRealmId: ops.id,
          objectId: obj.id,
          scope: "Hijacked scope",
        }),
      ).toThrowError(MindError);
      try {
        engine.objects.setObjectScope({
          actor: agentBot,
          viewerRealmId: ops.id,
          objectId: obj.id,
          scope: "Hijacked scope",
        });
      } catch (err) {
        expect((err as MindError).code).toBe("ACCESS_DENIED");
      }

      // Close engine so local CLI can open store cleanly
      await engine.close();
      openEngines.pop();

      // Local CLI without --as-human (defaults to agent actor) MUST fail with forbidden
      const cliFail = runCliExpectFail(
        homeDir,
        [
          "object",
          "set",
          "service:billing-api",
          "--scope",
          "Agent CLI attempt",
        ],
        { MERU_MIND_VIEWER_REALM_ID: ops.id },
      );
      expect(cliFail.status).not.toBe(0);
      const parsedErr = JSON.parse(cliFail.stderr) as { error: string };
      expect(parsedErr.error).toBe("forbidden");
    }
  });

  it("T1 #2: Cookie human gets 403 with copyable CLI try on POST /v1/objects/scope; Bearer human succeeds & returns previousScope", async () => {
    const homeDir = makeTempDir("meru-v080-c1-t2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "CookieScopeOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Operations",
    });
    const obj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "payment-api",
    });

    const humanTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      writeScope: "self",
      createdBy: "bootstrap",
    });
    const agentTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "bot-ci",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
      createdBy: "alice",
    });
    await engine.close();

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    // 1. Agent Bearer token gets 403 on open org
    const agentResp = await fetch(`${srv.url}/v1/objects/scope`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "service:payment-api", scope: "Agent edit" }),
    });
    expect(agentResp.status).toBe(403);

    // 2. Mint browser Cookie session for humanAlice -> POST /v1/objects/scope gets 403 + copyable CLI try
    const mint = await fetch(`${srv.url}/v1/ui/login-code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${humanTok.token}` },
    });
    const { path: authPath } = (await mint.json()) as { path: string };
    const authRes = await httpGetNoRedirect(`${srv.url}${authPath}`, {
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    });
    const rawCookie = authRes.headers["set-cookie"];
    const cookiePair = (
      Array.isArray(rawCookie) ? rawCookie[0] : (rawCookie ?? "")
    ).split(";")[0]!;

    const cookieResp = await fetch(`${srv.url}/v1/objects/scope`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ref: "service:payment-api",
        scope: "Cookie attempt",
      }),
    });
    expect(cookieResp.status).toBe(403);
    const cookieBody = (await cookieResp.json()) as {
      error: string;
      try?: string;
    };
    expect(cookieBody.error).toBe("forbidden");
    expect(cookieBody.try).toContain("meru-mind object set service:payment-api --scope");

    // 3. Bearer human succeeds, returns previousScope: null -> first scope -> second scope -> clear via remote CLI
    const set1 = await fetch(`${srv.url}/v1/objects/scope`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ref: obj.id,
        scope: "Payment webhook & ledger gateway",
      }),
    });
    expect(set1.status).toBe(200);
    const body1 = (await set1.json()) as {
      object: { id: string; scope?: string };
      previousScope: string | null;
    };
    expect(body1.previousScope).toBeNull();
    expect(body1.object.scope).toBe("Payment webhook & ledger gateway");

    const set2 = (await runRemoteCliJson(srv.url, humanTok.token, [
      "object",
      "set",
      "service:payment-api",
      "--scope",
      "Core billing checkout service",
    ])) as {
      object: { scope?: string };
      previousScope: string | null;
    };
    expect(set2.previousScope).toBe("Payment webhook & ledger gateway");
    expect(set2.object.scope).toBe("Core billing checkout service");

    // Remote CLI empty string clears scope to null and omits field from JSON
    const cleared = (await runRemoteCliJson(srv.url, humanTok.token, [
      "object",
      "set",
      "service:payment-api",
      "--scope",
      "",
    ])) as {
      object: Record<string, unknown>;
      previousScope: string | null;
    };
    expect(cleared.previousScope).toBe("Core billing checkout service");
    expect("scope" in cleared.object).toBe(false);

    // Invalid body shapes on /v1/objects/scope return 400 invalid_input
    const badBody = await fetch(`${srv.url}/v1/objects/scope`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: obj.id, scope: 12345 }),
    });
    expect(badBody.status).toBe(400);

    const missingScopeField = await fetch(`${srv.url}/v1/objects/scope`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: obj.id }),
    });
    expect(missingScopeField.status).toBe(400);
  });

  it("T1 #3: Validation rejects newlines, control chars, bidi, 281 chars, and secrets; NFC normalizes; empty string clears to NULL with key omitted", async () => {
    const homeDir = makeTempDir("meru-v080-c1-t3-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "ValidationOrg",
      policy: "open",
    });
    const obj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "auth",
    });

    const invalidInputs = [
      "line1\nline2",
      "line1\rline2",
      "trailing\n",
      "has\ttab",
      "has\x00nul",
      "has\x1bescape",
      "has\x7fdel",
      "unicode\u0085nel",
      "unicode\u2028sep",
      "unicode\u2029para",
      "bidi\u202espoof",
      "bidi\u2066isolate",
      "bidi\u200frlm",
      "bidi\u200elrm",
      "bidi\u061calm",
      "a".repeat(281),
      `Uses key ${"sk-" + "proj-"}${"a".repeat(28)}`,
      `Token ${"ghp" + "_"}${"b".repeat(28)}`,
      `Live ${"mm_" + "live_"}${"c".repeat(28)}`,
    ];

    for (const bad of invalidInputs) {
      let caught: unknown;
      try {
        engine.objects.setObjectScope({
          actor: humanAlice,
          viewerRealmId: rootRealm.id,
          objectId: obj.id,
          scope: bad,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MindError);
      expect((caught as MindError).code).toBe("INVALID_INPUT");
    }

    // Realm scope shares the exact same validator (bidi + secret rejected there too!)
    expect(() =>
      engine.ledger.updateRealm({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        realmId: rootRealm.id,
        scope: "bidi\u202erealm",
      }),
    ).toThrowError(MindError);

    // Exactly 280 chars is allowed
    const max280 = "x".repeat(280);
    const res280 = engine.objects.setObjectScope({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      objectId: obj.id,
      scope: max280,
    });
    expect(res280.object.scope).toBe(max280);

    // NFD input is normalized to NFC
    const nfd = "Cafe\u0301 Auth";
    const resNfc = engine.objects.setObjectScope({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      objectId: obj.id,
      scope: `  ${nfd}  `,
    });
    expect(resNfc.object.scope).toBe("Caf\u00e9 Auth");
    expect(resNfc.previousScope).toBe(max280);

    // Empty string clears scope to NULL and omits key from MindObject JSON
    const resClear = engine.objects.setObjectScope({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      objectId: obj.id,
      scope: "",
    });
    expect(resClear.previousScope).toBe("Caf\u00e9 Auth");
    expect("scope" in resClear.object).toBe(false);
    const fetched = engine.db.getObject(obj.id)!;
    expect("scope" in fetched).toBe(false);
  });

  it("T1 #4: --state + --scope mutually exclusive; null scope preserves byte-identical v0.7.0 show output; non-null scope renders in show/ls/brief but NOT tree", async () => {
    const homeDir = makeTempDir("meru-v080-c1-t4-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "RenderOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Operations realm",
    });
    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "checkout",
    });
    const child = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "endpoint",
      name: "charge",
      parentObjectId: svc.id,
    });

    // Baseline show <object> when scope is NULL
    const showBefore = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: "service:checkout",
    });
    expect(showBefore.refType).toBe("object");
    if (showBefore.refType === "object") {
      expect("scope" in showBefore.card.object!).toBe(false);
    }
    const mdBefore = formatShowMarkdown(showBefore);
    expect(mdBefore).not.toContain("Scope:");

    // Set scope -> renders on its own line right below # heading
    engine.objects.setObjectScope({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: svc.id,
      scope: "Checkout payment orchestration API",
    });
    const showAfter = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: "service:checkout",
    });
    const mdAfter = formatShowMarkdown(showAfter);
    const mdAfterLines = mdAfter.split("\n");
    expect(mdAfterLines[0]).toMatch(/^# service:checkout\s+/);
    expect(mdAfterLines[1]).toBe("Scope: Checkout payment orchestration API");

    // ls --only objects surfaces scope
    const lsObjs = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: "/ops",
      only: "objects",
    });
    const checkoutSummary = lsObjs.objects?.find((o) => o.id === svc.id);
    expect(checkoutSummary?.scope).toBe("Checkout payment orchestration API");
    const chargeSummary = lsObjs.objects?.find((o) => o.id === child.id);
    expect("scope" in (chargeSummary ?? {})).toBe(false);
    expect(formatLsMarkdown(lsObjs)).toContain(
      "Checkout payment orchestration API",
    );

    // show /realm (brief) surfaces root-kind-grouped objectIndex with scope
    const brief = engine.sea.brief({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
    });
    expect(brief.objectIndex).toBeDefined();
    expect(brief.objectIndex).toHaveLength(1); // Both checkout & child endpoint:charge share root kind "service"!
    expect(brief.objectIndex![0]!.rootKind).toBe("service");
    expect(brief.objectIndex![0]!.items.map((i) => i.id).sort()).toEqual(
      [svc.id, child.id].sort(),
    );
    expect(
      brief.objectIndex![0]!.items.find((i) => i.id === svc.id)?.scope,
    ).toBe("Checkout payment orchestration API");
    const briefMd = formatBriefMarkdown(brief);
    expect(briefMd).toContain("Checkout payment orchestration API");

    // tree MUST NOT include scope!
    const treeRes = engine.sea.tree({
      actor: humanAlice,
      viewerRealmId: ops.id,
      includeObjects: true,
    });
    expect(JSON.stringify(treeRes)).not.toContain(
      "Checkout payment orchestration API",
    );

    // Clear scope back to NULL -> show <object> markdown is byte-identical to mdBefore!
    engine.objects.setObjectScope({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: svc.id,
      scope: "",
    });
    const showCleared = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: "service:checkout",
    });
    const normSeq = (s: string) =>
      s.replace(/seq=\d+/g, "seq=N").replace(/--since \d+/g, "--since N");
    expect(normSeq(formatShowMarkdown(showCleared))).toBe(normSeq(mdBefore));
    if (showBefore.refType === "object" && showCleared.refType === "object") {
      expect(showCleared.card.latestSeq).toBe(showBefore.card.latestSeq + 2);
    }

    await engine.close();
    openEngines.pop();

    // Local CLI: --state + --scope mutually exclusive -> invalid_input
    const bothFail = runCliExpectFail(
      homeDir,
      [
        "--as-human",
        "object",
        "set",
        "service:checkout",
        "--state",
        "active",
        "--scope",
        "Valid scope",
      ],
      { MERU_MIND_VIEWER_REALM_ID: ops.id },
    );
    expect(bothFail.status).not.toBe(0);
    expect((JSON.parse(bothFail.stderr) as { error: string }).error).toBe(
      "invalid_input",
    );

    // Local CLI: --scope + --label mutually exclusive -> invalid_input
    const scopeLabelFail = runCliExpectFail(
      homeDir,
      [
        "--as-human",
        "object",
        "set",
        "service:checkout",
        "--scope",
        "Valid scope",
        "--label",
        "deprecated",
      ],
      { MERU_MIND_VIEWER_REALM_ID: ops.id },
    );
    expect(scopeLabelFail.status).not.toBe(0);
    expect((JSON.parse(scopeLabelFail.stderr) as { error: string }).error).toBe(
      "invalid_input",
    );

    // Local CLI: object set --scope "" clears cleanly
    const setCli = runCliJson(
      homeDir,
      [
        "--as-human",
        "object",
        "set",
        "service:checkout",
        "--scope",
        "Set via local CLI",
      ],
      { MERU_MIND_VIEWER_REALM_ID: ops.id },
    ) as { object: { scope?: string }; previousScope: string | null };
    expect(setCli.object.scope).toBe("Set via local CLI");
    expect(setCli.previousScope).toBeNull();

    const clearCli = runCliJson(
      homeDir,
      ["--as-human", "object", "set", "service:checkout", "--scope", ""],
      { MERU_MIND_VIEWER_REALM_ID: ops.id },
    ) as { object: Record<string, unknown>; previousScope: string | null };
    expect(clearCli.previousScope).toBe("Set via local CLI");
    expect("scope" in clearCli.object).toBe(false);
  });

  it("Schema v15 invariant: exactly 31 tables, 37 indexes, objects.scope column, pre-v15 VACUUM INTO backup, and /-prefixed alias backfill", async () => {
    const homeDir = makeTempDir("meru-v080-c1-mig15-");
    const eng1 = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = eng1.ledger.createOrg({
      name: "MigOrg",
      policy: "open",
    });
    const obj1 = eng1.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "gateway",
    });
    const obj2 = eng1.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "meru-mind",
    });
    await eng1.close();

    // Simulate a v14 database with pre-v0.8.0 /-prefixed aliases (both is_name=0 and colliding is_name=2)
    const dbPath = path.join(homeDir, "mind.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DELETE FROM schema_migrations WHERE version >= 15;
      INSERT OR REPLACE INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
        VALUES ('${org.id}', '${obj1.id}', '/Ops/Legacy-GW', 'ops legacy gw', 0);
      INSERT OR REPLACE INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
        VALUES ('${org.id}', '${obj2.id}', '/meru/mind', 'meru mind', 2);
    `);
    raw.close();

    // Reopen engine -> triggers pre-v15 backup + Migration v15
    const eng2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng2);

    // Verify pre-migration backup created when upgrading from v14
    const backupDir = path.join(homeDir, "backups");
    expect(fs.existsSync(backupDir)).toBe(true);
    const backups = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("pre-v16-from-v14-") && f.endsWith(".sqlite"));
    expect(backups.length).toBe(1);

    // Verify schema counts: 31 tables, 37 indexes, max migration === 16, objects.scope exists
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const tables = verifyDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as Array<{ name: string }>;
    const indexes = verifyDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as Array<{ name: string }>;
    const maxV = verifyDb
      .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
      .get() as { v: number };
    const cols = verifyDb
      .prepare(`PRAGMA table_info(objects)`)
      .all() as Array<{ name: string }>;
    verifyDb.close();

    expect(tables.length).toBe(31);
    expect(indexes.length).toBe(37);
    expect(maxV.v).toBe(16);
    expect(cols.map((c) => c.name)).toContain("scope");

    // Verify /-prefixed aliases were backfilled to leading-/ lowercase namespace and primary name row preserved!
    const aliases1 = eng2.db.listObjectAliases([obj1.id]);
    expect(
      aliases1.some(
        (a) =>
          a.alias === "/Ops/Legacy-GW" &&
          a.aliasNorm === "/ops/legacy-gw" &&
          !a.isName,
      ),
    ).toBe(true);
    expect(aliases1.some((a) => a.aliasNorm === "ops legacy gw")).toBe(false);
    expect(aliases1.some((a) => a.aliasNorm === "gateway" && a.isName)).toBe(
      true,
    );

    const aliases2 = eng2.db.listObjectAliases([obj2.id]);
    expect(
      aliases2.some(
        (a) =>
          a.alias === "/meru/mind" &&
          a.aliasNorm === "/meru/mind" &&
          !a.isName,
      ),
    ).toBe(true);
    // Primary name row for meru-mind was restored cleanly (is_name=1, alias='meru-mind')!
    expect(
      aliases2.some(
        (a) =>
          a.alias === "meru-mind" &&
          a.aliasNorm === "meru mind" &&
          a.isName &&
          !a.isExplicit,
      ),
    ).toBe(true);
  });

  it("Audit R1 M2: Under policy='tree', human bound to /ops with writeScope='subtree' can write content in /ops/sub but setObjectScope on /ops/sub fails with ACCESS_DENIED (category: 'admin')", async () => {
    const homeDir = makeTempDir("meru-v080-c1-m2-subtree-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SubtreeAdminScopeOrg",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Ops parent",
    });
    const sub = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "sub",
      name: "Ops Sub",
      scope: "Ops child",
    });

    // Positive control: human bound to /ops with writeScope='subtree' CAN do a content write in /ops/sub
    const subObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops/sub",
      kind: "service",
      name: "sub-worker",
      writeScope: "subtree",
    });
    expect(subObj.realmId).toBe(sub.id);

    // Admin write: setObjectScope on /ops/sub from viewer /ops (even with writeScope='subtree') MUST fail with ACCESS_DENIED!
    let caught: unknown;
    try {
      engine.objects.setObjectScope({
        actor: humanAlice,
        viewerRealmId: ops.id,
        objectId: subObj.id,
        scope: "Should be denied across subtree boundary",
        writeScope: "subtree",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MindError);
    expect((caught as MindError).code).toBe("ACCESS_DENIED");
    expect(engine.db.getObject(subObj.id)?.scope ?? null).toBeNull();
  });
});
