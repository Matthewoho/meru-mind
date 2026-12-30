import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWriteRecordPayload,
  createMindEngine,
  formatCreateObjectHint,
  formatSurfaceErrorText,
  MindError,
  startMindServer,
  toSurfaceError,
  type Actor,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";

import { BASH_SHELL, REPLAY_SHELLS } from "./helpers/shells.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_HOME;
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_PATH, ...args],
      { env },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

async function callMcpTool(
  srvUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const initRes = await fetch(`${srvUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "v0813-test", version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id");
  const toolHeaders: Record<string, string> = { ...headers };
  if (sessionId) toolHeaders["mcp-session-id"] = sessionId;

  const callRes = await fetch(`${srvUrl}/mcp`, {
    method: "POST",
    headers: toolHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(callRes.status).toBe(200);
  const raw = await callRes.text();
  let jsonRpc: { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  if (raw.trim().startsWith("{")) {
    jsonRpc = JSON.parse(raw);
  } else {
    const dataLine = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("data:"))
      .pop();
    expect(dataLine).toBeTruthy();
    jsonRpc = JSON.parse(dataLine!.slice("data:".length).trim());
  }
  const text = jsonRpc.result?.content?.[0]?.text ?? "{}";
  return {
    isError: Boolean(jsonRpc.result?.isError),
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
  while (openEngines.length > 0) {
    openEngines.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const humanAdmin: Actor = { id: "alice", kind: "human", role: "admin" };

describe("v0.8.13 — Object Shadow Guard, Explicit-Realm AMBIGUOUS_REF Ranking & Non-Mutating Hints", () => {
  it("1. Replays the OPS-55 shadow-duplicate incident chain across HTTP & remote CLI (guard -> explicit --in -> AMBIGUOUS_REF explicit ranking vs non-guessing)", async () => {
    const homeDir = makeTempDir("meru-v0813-replay-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const acme = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "acme",
      name: "Acme",
    });
    const sla = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: acme.id,
      slug: "ops",
      name: "Ops",
    });

    // Existing canonical object `/acme/ops/issue:OPS-55`
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: acme.id,
      targetRealmRef: sla.path,
      kind: "issue",
      name: "OPS-55",
      writeScope: "subtree",
    });

    const agentTok = srv.createToken({
      actorId: "daily-agent-acme",
      actorKind: "agent",
      boundRealmId: acme.id,
      writeScope: "subtree",
      strictAbout: true,
    });
    const humanTok = srv.createToken({
      actorId: "admin-acme",
      actorKind: "human",
      boundRealmId: acme.id,
      writeScope: "subtree",
      strictAbout: true,
    });

    const beforeCount = srv.engine.db.listObjects({ orgId: org.id }).length;

    // Step A: Agent omitting `--in` on `object create` MUST reject with CONFLICT (no shadow duplicate created,
    // and error message MUST NOT instruct agent to bypass via `--in`)
    const shadowAttempt = await runCli(
      ["object", "create", "--kind", "issue", "--name", "OPS-55", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(shadowAttempt.exitCode).not.toBe(0);
    const shadowErr = JSON.parse(shadowAttempt.stderr || shadowAttempt.stdout) as {
      error: string;
      message: string;
      candidates?: string[];
      try?: string;
    };
    expect(shadowErr.error).toBe("conflict");
    expect(shadowErr.message).toContain("/acme/ops");
    expect(shadowErr.message).toContain("/acme/ops/issue:OPS-55");
    expect(shadowErr.message).not.toContain("--in <realm>");
    expect(shadowErr.candidates).toEqual(["/acme/ops/issue:OPS-55"]);
    expect(shadowErr.try).toBe("meru-mind show /acme/ops/issue:OPS-55");
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(beforeCount);

    // Step B1 (v0.10.3 Option 2B): Agent passing explicit `--in /acme` is ALSO blocked with CONFLICT!
    const agentExplicitCreate = await runCli(
      ["object", "create", "--in", "/acme", "--kind", "issue", "--name", "OPS-55", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(agentExplicitCreate.exitCode).not.toBe(0);
    const agentExplicitErr = JSON.parse(
      agentExplicitCreate.stderr || agentExplicitCreate.stdout,
    ) as {
      error: string;
      message: string;
      candidates?: string[];
      try?: string;
    };
    expect(agentExplicitErr.error).toBe("conflict");
    expect(agentExplicitErr.message).toContain("/acme/ops/issue:OPS-55");
    expect(agentExplicitErr.message).not.toContain("--in <realm>");
    expect(agentExplicitErr.candidates).toEqual(["/acme/ops/issue:OPS-55"]);
    expect(agentExplicitErr.try).toBe("meru-mind show /acme/ops/issue:OPS-55");
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(beforeCount);

    // Step B2: Human actor passing explicit `--in /acme` STILL succeeds for intentional separate realm-local object
    const humanExplicitCreate = await runCli(
      ["object", "create", "--in", "/acme", "--kind", "issue", "--name", "OPS-55", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanTok.token },
    );
    expect(humanExplicitCreate.exitCode).toBe(0);
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(beforeCount + 1);

    // Step C: `write --in /acme/ops --about issue:OPS-55` -> AMBIGUOUS_REF with `/acme/ops/issue:OPS-55` ranked FIRST!
    const ambWithIn = await runCli(
      [
        "write",
        "--in",
        "/acme/ops",
        "--title",
        "OPS-55 audit",
        "--body",
        "All checks green.",
        "--about",
        "issue:OPS-55",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(ambWithIn.exitCode).not.toBe(0);
    const ambWithInErr = JSON.parse(ambWithIn.stderr || ambWithIn.stdout) as {
      error: string;
      candidates?: string[];
      try?: string;
    };
    expect(ambWithInErr.error).toBe("ambiguous_ref");
    expect(ambWithInErr.candidates).toEqual([
      "/acme/ops/issue:OPS-55",
      "/acme/issue:OPS-55",
    ]);
    expect(ambWithInErr.try).toBe(
      'meru-mind write --in /acme/ops --title "<title>" --body "<body>" --about /acme/ops/issue:OPS-55',
    );

    // Step D: `write --about issue:OPS-55` WITHOUT `--in` (token bound to `/acme`) MUST NOT reuse bound realm as explicitInRealm!
    const ambNoIn = await runCli(
      [
        "write",
        "--title",
        "OPS-55 without in",
        "--body",
        "Should not guess root shadow.",
        "--about",
        "issue:OPS-55",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(ambNoIn.exitCode).not.toBe(0);
    const ambNoInErr = JSON.parse(ambNoIn.stderr || ambNoIn.stdout) as {
      error: string;
      candidates?: string[];
      try?: string;
    };
    expect(ambNoInErr.error).toBe("ambiguous_ref");
    expect(ambNoInErr.try).toBe(
      'meru-mind write --in <realm> --title "<title>" --body "<body>" --about <candidate>',
    );
    expect(ambNoInErr.try).not.toContain("/acme/issue:OPS-55");

    // Step E: Active candidate ranks before inactive when `--in` has no match
    const rootShadow = srv.engine.db
      .listObjects({ orgId: org.id, realmIds: [acme.id] })
      .find((o) => o.name === "OPS-55")!;
    srv.engine.objects.setObjectState({
      actor: humanAdmin,
      viewerRealmId: acme.id,
      objectId: rootShadow.id,
      state: "inactive",
      label: "deprecated",
    });
    const ambActiveFirst = await runCli(
      [
        "write",
        "--title",
        "OPS-55 active check",
        "--body",
        "Active object should sort before inactive.",
        "--about",
        "issue:OPS-55",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    const ambActiveErr = JSON.parse(ambActiveFirst.stderr || ambActiveFirst.stdout) as {
      candidates?: string[];
      try?: string;
    };
    expect(ambActiveErr.candidates).toEqual([
      "/acme/ops/issue:OPS-55",
      "/acme/issue:OPS-55",
    ]);
    expect(ambActiveErr.try).toContain("--about <candidate>");
  });

  it("2. Tree-mode zero-existence-oracle: hidden sibling object NEVER blocks omitted-`--in` create and NEVER alters strict-about NOT_FOUND bytes", async () => {
    const homeDir = makeTempDir("meru-v0813-oracle-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm: root } = engine.ledger.createOrg({
      name: "OracleOrg",
      policy: "tree",
    });

    const teamA = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "team-b",
      name: "Team B",
    });

    // Hidden object in /team-b (invisible to /team-a)
    engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: teamB.id,
      targetRealmRef: teamB.path,
      kind: "service",
      name: "secret-billing",
    });

    // Omitted `--in` object create in /team-a MUST succeed (zero sibling oracle!)
    const agentA: Actor = { id: "agent-a", kind: "agent" };
    const createdInA = engine.objects.createObjectWithStatus({
      actor: agentA,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "secret-billing",
    });
    expect(createdInA.created).toBe(true);
    expect(createdInA.object.realmId).toBe(teamA.id);

    // Byte-for-byte parity on strict-about NOT_FOUND whether hidden sibling has exact/near-name objects or not
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0813-oracle-http-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const hOrg = srv.engine.db.listOrgs()[0]!;
    const hRoot = srv.engine.db.listRealms().find((r) => r.orgId === hOrg.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: hOrg.id, policy: "tree" });
    const hA = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: hOrg.id,
      parentId: hRoot.id,
      slug: "team-a",
      name: "Team A",
    });
    const hB = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: hOrg.id,
      parentId: hRoot.id,
      slug: "team-b",
      name: "Team B",
    });
    const tokA = srv.createToken({
      actorId: "agent-a",
      actorKind: "agent",
      boundRealmId: hA.id,
      strictAbout: true,
    });

    const beforeHiddenRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokA.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/team-a",
        title: "Probe before hidden",
        body: "Zero oracle test",
        about: ["service:hidden-twin"],
      }),
    });
    expect(beforeHiddenRes.status).toBe(404);
    const beforeBodyText = await beforeHiddenRes.text();

    // Now create BOTH exact and near-name objects in hidden /team-b
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: hB.id,
      targetRealmRef: hB.path,
      kind: "service",
      name: "hidden-twin",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: hB.id,
      targetRealmRef: hB.path,
      kind: "service",
      name: "twin-hidden-v2",
    });

    const afterHiddenRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokA.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/team-a",
        title: "Probe after hidden",
        body: "Zero oracle test",
        about: ["service:hidden-twin"],
      }),
    });
    expect(afterHiddenRes.status).toBe(404);
    const afterBodyText = await afterHiddenRes.text();
    expect(afterBodyText).toBe(beforeBodyText);
  });

  it("3. strict-about NOT_FOUND near-name ranking, numeric-run collision guard (OPS-55 != OPS-56/OPS-5), non-mutating try, CLI create: line & MCP parity", async () => {
    const homeDir = makeTempDir("meru-v0813-strict-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const tickets = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "tickets",
      name: "Tickets",
    });

    const pgObj = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "cloud-postgres",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: pgObj.id,
      add: ["/legacy/cloud-pg", "Cloud Postgres Primary"],
      orgAdmin: true,
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "search-router",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: tickets.path,
      kind: "issue",
      name: "OPS-56",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: tickets.path,
      kind: "issue",
      name: "OPS-5",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: tickets.path,
      kind: "issue",
      name: "OPS-550",
    });

    const agentTok = srv.createToken({
      actorId: "strict-agent",
      actorKind: "agent",
      boundRealmId: root.id,
      strictAbout: true,
    });

    // A. Same-kind token-subset near-match: `service:postgres-cloud` -> `service:cloud-postgres`
    const nearCliText = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Postgres latency",
        "--body",
        "CPU spike on primary.",
        "--about",
        "service:postgres-cloud",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(nearCliText.exitCode).not.toBe(0);
    expect(nearCliText.stderr).toContain("candidates: service:cloud-postgres");
    expect(nearCliText.stderr).toContain(
      'try: meru-mind write --in /ops --title "<title>" --body "<body>" --about service:cloud-postgres',
    );
    expect(nearCliText.stderr).toContain(
      "create: meru-mind object create --in <realm> --kind service --name postgres-cloud",
    );

    // B. Same-kind superstring/token-subset: `service:search-router-sync-worker` -> `service:search-router`
    const srRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Indexing p95",
        body: "Latency audit",
        about: ["service:search-router-sync-worker"],
      }),
    });
    expect(srRes.status).toBe(404);
    const srErr = (await srRes.json()) as {
      candidates?: string[];
      try?: string;
      details?: { createObjectHint?: string };
    };
    expect(srErr.candidates).toEqual(["service:search-router"]);
    expect(srErr.try).toBe(
      'meru-mind write --in /ops --title "<title>" --body "<body>" --about service:search-router',
    );
    expect(srErr.details?.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind service --name search-router-sync-worker",
    );

    // C. Same-kind spaceless substring >= 4 chars: `service:cloudpostg` -> `service:cloud-postgres`
    const subRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Substring check",
        body: "Matches spaceless substring",
        about: ["service:cloudpostg"],
      }),
    });
    const subErr = (await subRes.json()) as { candidates?: string[] };
    expect(subErr.candidates).toEqual(["service:cloud-postgres"]);

    // D. Cross-kind exact match ranks BEFORE same-kind near-name matches
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "db",
      name: "cloud-postgres-replica",
    });
    const crossVsNear = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Cross-kind priority",
        body: "db:cloud-postgres should rank exact service:cloud-postgres before near db:cloud-postgres-replica",
        about: ["db:cloud-postgres"],
      }),
    });
    const crossVsNearErr = (await crossVsNear.json()) as { candidates?: string[] };
    expect(crossVsNearErr.candidates).toEqual([
      "service:cloud-postgres",
      "db:cloud-postgres-replica",
    ]);

    // E. T1 Negative control: `issue:OPS-55` MUST NOT match `OPS-56`, `OPS-5`, or `OPS-550`!
    const ops55Res = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/tickets",
        title: "OPS-55 probe",
        body: "Must not match OPS-56/OPS-5/OPS-550",
        about: ["issue:OPS-55"],
      }),
    });
    expect(ops55Res.status).toBe(404);
    const ops55Err = (await ops55Res.json()) as {
      candidates?: string[];
      try?: string;
      details?: { createObjectHint?: string };
    };
    expect(ops55Err.candidates).toBeUndefined();
    expect(ops55Err.try).toBe(
      'meru-mind ls /tickets --only objects — if an existing object matches, add an alias: meru-mind object alias <existing-object> --add OPS-55 ; otherwise create: meru-mind object create --in <realm> --kind issue --name OPS-55 --alias "<common-name>"',
    );
    expect(ops55Err.details?.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind issue --name OPS-55",
    );

    // F. MCP surface parity over real HTTP `/mcp`
    const mcpWithCand = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      title: "MCP near-match",
      body: "Testing MCP try hint with candidate.",
      about: ["service:postgres-cloud"],
    });
    expect(mcpWithCand.isError).toBe(true);
    expect(mcpWithCand.payload.error).toBe("not_found");
    expect(mcpWithCand.payload.candidates).toEqual(["service:cloud-postgres"]);
    expect(mcpWithCand.payload.try).toBe(
      'mind_write({ in: "/ops", title: "<title>", body: "<body>", about: ["service:cloud-postgres"] })',
    );
    expect(mcpWithCand.payload.details).toBeUndefined();

    const mcpNoCand = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/tickets",
      title: "MCP no-match",
      body: "Testing MCP try hint without candidate.",
      about: ["issue:OPS-55"],
    });
    expect(mcpNoCand.isError).toBe(true);
    expect(mcpNoCand.payload.error).toBe("not_found");
    expect(mcpNoCand.payload.try).toBe('mind_ls({ ref: "/tickets", only: "objects" })');
    expect(mcpNoCand.payload.details).toBeUndefined();

    // G. Shared create-hint formatter always quotes shell metacharacters and includes `--in <realm>`
    expect(formatCreateObjectHint("service", "x;whoami$(id)")).toBe(
      "meru-mind object create --in <realm> --kind service --name 'x;whoami$(id)'",
    );
    // Tag-only object target on `object set` (surface-local.ts:313) also emits `--in <realm>`
    await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Tag only entry",
      payload: buildWriteRecordPayload("Only tagged, no object row."),
      resourceTags: ["service:tag-only-target"],
    });
    const missingObjRes = await runCli(
      ["object", "set", "service:tag-only-target", "--state", "active", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(missingObjRes.exitCode).not.toBe(0);
    const missingObjErr = JSON.parse(missingObjRes.stderr || missingObjRes.stdout) as {
      try?: string;
    };
    expect(missingObjErr.try).toBe(
      "meru-mind object create --in <realm> --kind service --name tag-only-target",
    );

    // H. Edge-case regressions:
    //    (1) Candidate name containing `--supersedes` MUST NOT hijack MCP NOT_FOUND into supersede hint
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "repo",
      name: "pkg--supersedes",
    });
    const mcpFlagName = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      title: "Flag-like object name",
      body: "Must not route into supersedes MCP template.",
      about: ["service:pkg--supersedes"],
    });
    expect(mcpFlagName.isError).toBe(true);
    expect(mcpFlagName.payload.error).toBe("not_found");
    expect(mcpFlagName.payload.try).toBe(
      'mind_write({ in: "/ops", title: "<title>", body: "<body>", about: ["repo:pkg--supersedes"] })',
    );

    //    (2) 2-char CJK near-name matches (`service:发布` -> `service:发布网关`)
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "发布网关",
    });
    const cjkNearRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "CJK near match",
        body: "2-char CJK token should suggest 发布网关.",
        about: ["service:发布"],
      }),
    });
    const cjkNearErr = (await cjkNearRes.json()) as { candidates?: string[] };
    expect(cjkNearErr.candidates).toEqual(["service:发布网关"]);
  });

  it("4. Ambiguous same-kind alias in same explicit realm uses <candidate>, plus object ls|list & supersede kind mismatch hints (CLI + HTTP + MCP)", async () => {
    const homeDir = makeTempDir("meru-v0813-hints-");
    const localHomeDir = makeTempDir("meru-v0813-hints-local-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });

    // Two objects in SAME realm `/ops` sharing alias `"core-billing"` -> explicit `--in /ops` does NOT uniquely disambiguate!
    const b1 = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "billing-v1",
    });
    const b2 = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "billing-v2",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: b1.id,
      add: ["core-billing"],
      orgAdmin: true,
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: b2.id,
      add: ["core-billing"],
      orgAdmin: true,
    });

    const agentTok = srv.createToken({
      actorId: "hint-agent",
      actorKind: "agent",
      boundRealmId: root.id,
      strictAbout: true,
    });

    const sameRealmAliasAmb = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      title: "Ambiguous same-realm alias",
      body: "Should not guess between v1 and v2.",
      about: ["service:core-billing"],
    });
    expect(sameRealmAliasAmb.isError).toBe(true);
    expect(sameRealmAliasAmb.payload.error).toBe("ambiguous_ref");
    expect(sameRealmAliasAmb.payload.try).toBe(
      'mind_write({ in: "/ops", title: "<title>", body: "<body>", about: ["<candidate>"] })',
    );

    // `object ls` and `object list` on BOTH local CLI (unlocked dir) and remote CLI
    for (const sub of ["ls", "list"]) {
      const localRes = await runCli(["object", sub, "--json"], { MERU_MIND_HOME: localHomeDir });
      expect(localRes.exitCode).not.toBe(0);
      const localErr = JSON.parse(localRes.stderr || localRes.stdout) as {
        error: string;
        try?: string;
      };
      expect(localErr.error).toBe("unknown_command");
      expect(localErr.try).toBe("meru-mind ls <realm> --only objects");

      const remoteRes = await runCli(["object", sub, "--json"], {
        MERU_MIND_URL: srv.url,
        MERU_MIND_TOKEN: agentTok.token,
      });
      expect(remoteRes.exitCode).not.toBe(0);
      const remoteErr = JSON.parse(remoteRes.stderr || remoteRes.stdout) as {
        error: string;
        try?: string;
      };
      expect(remoteErr.error).toBe("unknown_command");
      expect(remoteErr.try).toBe("meru-mind ls <realm> --only objects");
    }

    // Other unknown object subcommand still points to `meru-mind object --help`
    const bogusRes = await runCli(["object", "bogus", "--json"], {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: agentTok.token,
    });
    expect(JSON.parse(bogusRes.stderr || bogusRes.stdout).try).toBe("meru-mind object --help");

    // `meru-mind object --help` mentions `List objects: meru-mind ls <realm> --only objects`
    const objHelp = await runCli(["object", "--help"]);
    expect(objHelp.exitCode).toBe(0);
    expect(objHelp.stdout).toContain("List objects: meru-mind ls <realm> --only objects");

    // Supersede kind mismatch: `finding` trying to supersede `decision` (CLI + HTTP + MCP)
    const dec = await srv.engine.ledger.appendRecord({
      actor: { id: "ops-agent", kind: "agent" },
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Freeze deploy window",
      payload: buildWriteRecordPayload("Hold deploys until 18:00."),
    });
    const rule = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Always require dual review",
      payload: buildWriteRecordPayload("No solo deploys."),
    });

    const supCli = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "finding",
        "--supersedes",
        dec.id,
        "--title",
        "Window lifted",
        "--body",
        "All checks passed.",
        "--about",
        "none",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(supCli.exitCode).not.toBe(0);
    const supCliErr = JSON.parse(supCli.stderr || supCli.stdout) as {
      error: string;
      try?: string;
    };
    expect(supCliErr.error).toBe("invalid_input");
    expect(supCliErr.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops --kind receipt --because ${dec.id} --about none --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops --kind decision --when "<when it applies>" --supersedes ${dec.id} --about none --title "<title>" --body "<body>"`,
    );

    const supMcp = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      kind: "finding",
      supersedes: [dec.id],
      title: "Window lifted via MCP",
      body: "All checks passed.",
      about: ["none"],
    });
    expect(supMcp.isError).toBe(true);
    expect(supMcp.payload.error).toBe("invalid_input");
    expect(supMcp.payload.try).toBe(
      `Execution result/evidence -> mind_write({ in: "/ops", kind: "receipt", because: ["${dec.id}"], title: "<title>", body: "<body>", about: ["none"] }) | Change standing choice -> mind_write({ in: "/ops", kind: "decision", applies_when: "<when it applies>", supersedes: ["${dec.id}"], about: ["none"], title: "<title>", body: "<body>" })`,
    );

    // Superseding a `rule` with `finding`: CLI/HTTP strips `--as-human` on remote; MCP explains human-only rule add
    const supRuleHttp = await runCli(
      [
        "write",
        "--in",
        "/ops",
        "--kind",
        "finding",
        "--supersedes",
        rule.id,
        "--title",
        "Try replacing rule",
        "--body",
        "Must reject.",
        "--about",
        "none",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    const supRuleErr = JSON.parse(supRuleHttp.stderr || supRuleHttp.stdout) as {
      error: string;
      try?: string;
    };
    expect(supRuleErr.error).toBe("invalid_input");
    expect(supRuleErr.try).toContain("Rules can only be superseded by rules");
    expect(supRuleErr.try).toContain(`--supersedes ${rule.id}`);
    expect(supRuleErr.try).not.toContain("--as-human");

    const supRuleMcp = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      kind: "finding",
      supersedes: [rule.id],
      title: "Try replacing rule via MCP",
      body: "Must reject.",
      about: ["none"],
    });
    expect(supRuleMcp.isError).toBe(true);
    expect(supRuleMcp.payload.error).toBe("invalid_input");
    expect(String(supRuleMcp.payload.try)).toContain("cannot be written over MCP");
    expect(String(supRuleMcp.payload.try)).toContain(`--supersedes ${rule.id}`);

    // Superseding a `thing` with `finding`: never emits invalid `--kind thing`
    const thing = await srv.engine.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      title: "Payments Gateway Thing",
      externalRef: "service:thing-anchor",
    });
    const supThingMcp = await callMcpTool(srv.url, agentTok.token, "mind_write", {
      in: "/ops",
      kind: "finding",
      supersedes: [thing.id],
      title: "Try superseding thing",
      body: "Must not emit invalid kind thing.",
      about: ["none"],
    });
    expect(supThingMcp.isError).toBe(true);
    expect(supThingMcp.payload.error).toBe("invalid_input");
    expect(String(supThingMcp.payload.try)).toContain("Thing records cannot be superseded");
    expect(String(supThingMcp.payload.try)).not.toContain('kind: "thing"');

    // Inverse rule supersede: `rule add --supersedes <finding>` MUST NOT suggest `rule add --supersedes <finding>`!
    const findingRec = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Observation note",
      payload: buildWriteRecordPayload("Just a finding."),
    });
    const humanTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: ops.id,
    });
    const invRuleRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops",
        "--supersedes",
        findingRec.id,
        "--title",
        "Rule trying to supersede finding",
        "--body",
        "Must explain dropping --supersedes or writing a finding.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanTok.token },
    );
    expect(invRuleRes.exitCode).not.toBe(0);
    const invRuleErr = JSON.parse(invRuleRes.stderr || invRuleRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(invRuleErr.error).toBe("invalid_input");
    expect(invRuleErr.try).toContain("Rules can only supersede other rules");
    expect(invRuleErr.try).toContain(`meru-mind write --in /ops --kind finding --supersedes ${findingRec.id}`);
    expect(invRuleErr.try).not.toContain(`rule add --in /ops --supersedes ${findingRec.id}`);

    // R2 blind-audit regressions:
    // (1) Giving `issue:OPS-56` a numberless alias `"SLA"` MUST NOT bypass numeric conflict guard for `issue:OPS-55`
    const sla56Obj = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "issue",
      name: "OPS-56",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: sla56Obj.id,
      add: ["SLA"],
      orgAdmin: true,
    });
    const sla55AliasProbe = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "OPS-55 alias guard",
        body: "Must not suggest OPS-56 via its numberless SLA alias.",
        about: ["issue:OPS-55"],
      }),
    });
    const sla55AliasErr = (await sla55AliasProbe.json()) as { candidates?: string[] };
    expect(sla55AliasErr.candidates).toBeUndefined();

    // (2) Qualifying >=4-char compact substring with short split tokens (`ab-cd` -> `abcd-gateway`)
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "abcd-gateway",
    });
    const abcdRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Compact 4-char substring",
        body: "ab-cd compacts to abcd (len 4) and matches abcd-gateway.",
        about: ["service:ab-cd"],
      }),
    });
    const abcdErr = (await abcdRes.json()) as { candidates?: string[] };
    expect(abcdErr.candidates).toEqual(["service:abcd-gateway"]);

    // (3) Stdio MCP formatter NEVER substitutes boundRealmPath into ambiguous `<candidate>` retry
    const stdioAmbTree = toSurfaceError(
      new MindError("AMBIGUOUS_REF", 'Object "service:shared" exists in 2 visible realms', {
        candidates: ["/ops/alpha/service:shared", "/ops/service:shared"],
        try: 'meru-mind write --in <realm> --title "<title>" --body "<body>" --about <candidate>',
      }),
      { surface: "mcp", boundRealmPath: "/ops", orgPolicy: "tree" },
    );
    expect(stdioAmbTree.try).toBe(
      'mind_write({ title: "<title>", body: "<body>", about: ["<candidate>"] })',
    );
    expect(stdioAmbTree.try).not.toContain('in: "/ops"');

    // Direct unit check on `formatSurfaceErrorText` rendering `create:` line for CLI only
    const cliFormatted = formatSurfaceErrorText(
      toSurfaceError(
        new MindError("NOT_FOUND", 'Object "service:foo" was not found in visible scope', {
          try: "meru-mind ls <realm> --only objects",
          createObjectHint: "meru-mind object create --in <realm> --kind service --name foo",
        }),
        { surface: "cli" },
      ),
    );
    expect(cliFormatted).toContain("try: meru-mind ls <realm> --only objects");
    expect(cliFormatted).toContain(
      "create: meru-mind object create --in <realm> --kind service --name foo",
    );
  });

  it("5. R2 blind-audit security & tree-mode regressions: read-only @mounted returns forbidden before ambiguity, subtree supersede preserves --in, and stdio MCP hidden realm-ID is opaque", async () => {
    const homeDir = makeTempDir("meru-v0813-r2-tree-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });
    const hiddenParent = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "hidden-secret",
      name: "Hidden Secret",
    });
    const mountedLeaf = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: hiddenParent.id,
      slug: "mounted-leaf",
      name: "Mounted Leaf",
    });
    srv.engine.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: mountedLeaf.id,
    });

    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "shared",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: mountedLeaf.id,
      targetRealmRef: mountedLeaf.path,
      kind: "service",
      name: "shared",
    });

    const opsSubtreeTok = srv.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      strictAbout: true,
    });

    // A. Read-only mount `@mounted/mounted-leaf` MUST reject with `forbidden` upfront (NOT unusable `ambiguous_ref` retry!)
    const mountRest = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsSubtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "@mounted/mounted-leaf",
        title: "Write into read-only mount",
        body: "Must fail with forbidden upfront.",
        about: ["service:shared"],
      }),
    });
    expect(mountRest.status).toBe(403);
    const mountRestJson = (await mountRest.json()) as { error: string; try?: string };
    expect(mountRestJson.error).toBe("forbidden");
    expect(mountRestJson.try ?? "").not.toContain("@mounted/mounted-leaf");

    const mountMcp = await callMcpTool(srv.url, opsSubtreeTok.token, "mind_write", {
      in: "@mounted/mounted-leaf",
      title: "MCP write into read-only mount",
      body: "Must fail with forbidden upfront.",
      about: ["service:shared"],
    });
    expect(mountMcp.isError).toBe(true);
    expect(mountMcp.payload.error).toBe("forbidden");

    // B. Subtree supersede retry preserves `--in /ops/alpha` and retrying with emitted args SUCCEEDS!
    const alphaDec = await srv.engine.ledger.appendRecord({
      actor: { id: "ops-subtree-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Alpha decision",
      payload: buildWriteRecordPayload("Initial alpha decision."),
    });
    const supAlphaErr = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "finding",
        "--supersedes",
        alphaDec.id,
        "--title",
        "Alpha update",
        "--body",
        "Try replacing alpha decision.",
        "--about",
        "none",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsSubtreeTok.token },
    );
    expect(supAlphaErr.exitCode).not.toBe(0);
    const supAlphaJson = JSON.parse(supAlphaErr.stderr || supAlphaErr.stdout) as {
      error: string;
      try?: string;
    };
    expect(supAlphaJson.error).toBe("invalid_input");
    expect(supAlphaJson.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops/alpha --kind receipt --because ${alphaDec.id} --about none --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops/alpha --kind decision --when "<when it applies>" --supersedes ${alphaDec.id} --about none --title "<title>" --body "<body>"`,
    );
    // Following the emitted `--in /ops/alpha --kind decision --when ... --supersedes <id>` succeeds!
    const supAlphaRetry = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When applying alpha updates",
        "--supersedes",
        alphaDec.id,
        "--title",
        "Alpha update",
        "--body",
        "Retry with emitted --in and --kind.",
        "--about",
        "none",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsSubtreeTok.token },
    );
    expect(supAlphaRetry.exitCode).toBe(0);

    // C. Pre-existing P0 fix: stdio MCP hides whether a hidden sibling realm ID exists (indistinguishable from nonexistent ID!)
    await srv.close();
    openServers.pop();
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const stdioClient = new Client({ name: "v0813-stdio-check", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--no-warnings", path.resolve("dist/mcp.js")],
      env: {
        ...process.env,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_ORG_ID: org.id,
        MERU_MIND_VIEWER_REALM_ID: ops.id,
        MERU_MIND_ENABLE_VECTOR: "0",
      },
    });
    await stdioClient.connect(transport);
    try {
      const hiddenIdRes = await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: hiddenParent.id,
          title: "Probe hidden sibling ID",
          body: "Must match missing ID error.",
          about: ["none"],
        },
      });
      const fakeId = "realm_0000000000000000";
      const missingIdRes = await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: fakeId,
          title: "Probe missing ID",
          body: "Must match hidden sibling ID error.",
          about: ["none"],
        },
      });
      const hiddenText = String(
        (hiddenIdRes.content as Array<{ text?: string }>)[0]?.text ?? "",
      );
      const missingText = String(
        (missingIdRes.content as Array<{ text?: string }>)[0]?.text ?? "",
      );
      expect(hiddenIdRes.isError).toBe(true);
      expect(missingIdRes.isError).toBe(true);
      expect(hiddenText.replaceAll(hiddenParent.id, "<ID>")).toBe(
        missingText.replaceAll(fakeId, "<ID>"),
      );
    } finally {
      await stdioClient.close();
    }
  });

  // Current release version parity & SKILL/policy freeze gates live in test/v099-release-gates.test.ts.

  it("7. R3 blind-audit regressions: multi-predecessor & --about supersede retries, rule add ambiguity retry, and archived-realm idempotent replay parity", async () => {
    const homeDir = makeTempDir("meru-v0813-r3-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });
    const hiddenSibling = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "secret-branch",
      name: "Secret Branch",
    });

    // Shared object in /ops and /ops/alpha for rule ambiguity testing
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "shared",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "shared",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "gateway-core",
    });

    const requireAboutSubtreeTok = srv.createToken({
      actorId: "req-about-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      requireAbout: true,
      strictAbout: true,
    });
    const plainSubtreeTok = srv.createToken({
      actorId: "plain-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
    });
    const strictHumanAlphaTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      strictAbout: true,
    });

    // A. `requireAbout` + `about: ["none"]` supersede retry works verbatim on BOTH remote CLI and HTTP MCP
    const decRequire = await srv.engine.ledger.appendRecord({
      actor: { id: "require-about-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Alpha baseline decision",
      payload: buildWriteRecordPayload("Initial decision under requireAbout."),
      aboutExplicitNone: true,
    });
    const reqCliErrRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "finding",
        "--supersedes",
        decRequire.id,
        "--about",
        "none",
        "--title",
        "Wrong kind supersede",
        "--body",
        "Should preserve --about none.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: requireAboutSubtreeTok.token },
    );
    expect(reqCliErrRes.exitCode).not.toBe(0);
    const reqCliErr = JSON.parse(reqCliErrRes.stderr || reqCliErrRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(reqCliErr.error).toBe("invalid_input");
    expect(reqCliErr.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops/alpha --kind receipt --because ${decRequire.id} --about none --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops/alpha --kind decision --when "<when it applies>" --supersedes ${decRequire.id} --about none --title "<title>" --body "<body>"`,
    );

    const reqMcpErr = await callMcpTool(srv.url, requireAboutSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [decRequire.id],
      about: ["none"],
      title: "Wrong kind MCP supersede",
      body: "Should preserve about: ['none'].",
    });
    expect(reqMcpErr.isError).toBe(true);
    expect(reqMcpErr.payload.error).toBe("invalid_input");
    expect(reqMcpErr.payload.try).toBe(
      `Execution result/evidence -> mind_write({ in: "/ops/alpha", kind: "receipt", because: [${JSON.stringify(decRequire.id)}], title: "<title>", body: "<body>", about: ["none"] }) | Change standing choice -> mind_write({ in: "/ops/alpha", kind: "decision", applies_when: "<when it applies>", supersedes: [${JSON.stringify(decRequire.id)}], about: ["none"], title: "<title>", body: "<body>" })`,
    );
    // Replay on HTTP MCP with emitted args -> succeeds!
    const reqMcpRetry = await callMcpTool(srv.url, requireAboutSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When applying alpha baseline policy",
      supersedes: [decRequire.id],
      about: ["none"],
      title: "Replaced decision via MCP",
      body: "Followed emitted retry verbatim.",
    });
    expect(reqMcpRetry.isError).toBe(false);
    expect(srv.engine.db.getRecord(decRequire.id)?.status).toBe("superseded");

    // B. Multi-predecessor `[dec1, dec2]` supersede retry preserves BOTH IDs on CLI & MCP and supersedes BOTH in SQLite
    const dec1 = await srv.engine.ledger.appendRecord({
      actor: { id: "plain-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Decision 1",
      payload: buildWriteRecordPayload("First active decision."),
    });
    const dec2 = await srv.engine.ledger.appendRecord({
      actor: { id: "plain-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Decision 2",
      payload: buildWriteRecordPayload("Second active decision."),
    });
    const sortedPair = [dec1.id, dec2.id].sort();
    const multiCliErrRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "finding",
        "--supersedes",
        dec1.id,
        "--supersedes",
        dec2.id,
        "--title",
        "Consolidate both",
        "--body",
        "Must keep both predecessor IDs.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: plainSubtreeTok.token },
    );
    expect(multiCliErrRes.exitCode).not.toBe(0);
    const multiCliErr = JSON.parse(multiCliErrRes.stderr || multiCliErrRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(multiCliErr.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops/alpha --kind receipt --because ${sortedPair[0]} --because ${sortedPair[1]} --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops/alpha --kind decision --when "<when it applies>" --supersedes ${sortedPair[0]} --supersedes ${sortedPair[1]} --title "<title>" --body "<body>"`,
    );

    const multiMcpErr = await callMcpTool(srv.url, plainSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [dec1.id, dec2.id],
      title: "Consolidate both via MCP",
      body: "Must keep both predecessor IDs in MCP hint.",
    });
    expect(multiMcpErr.isError).toBe(true);
    expect(multiMcpErr.payload.try).toBe(
      `Execution result/evidence -> mind_write({ in: "/ops/alpha", kind: "receipt", because: [${JSON.stringify(sortedPair[0])}, ${JSON.stringify(sortedPair[1])}], title: "<title>", body: "<body>" }) | Change standing choice -> mind_write({ in: "/ops/alpha", kind: "decision", applies_when: "<when it applies>", supersedes: [${JSON.stringify(sortedPair[0])}, ${JSON.stringify(sortedPair[1])}], title: "<title>", body: "<body>" })`,
    );
    // Replay MCP hint -> supersedes BOTH predecessors in SQLite!
    const multiMcpRetry = await callMcpTool(srv.url, plainSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When consolidating alpha decisions",
      supersedes: sortedPair,
      title: "Consolidated decision",
      body: "Replaces both dec1 and dec2.",
    });
    expect(multiMcpRetry.isError).toBe(false);
    expect(srv.engine.db.getRecord(dec1.id)?.status).toBe("superseded");
    expect(srv.engine.db.getRecord(dec2.id)?.status).toBe("superseded");

    // Zero existence oracle when a hidden sibling record ID accompanies an incompatible visible predecessor
    const hiddenRec = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: hiddenSibling.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Hidden sibling decision",
      payload: buildWriteRecordPayload("Must never leak existence via supersede order."),
    });
    const visDec = await srv.engine.ledger.appendRecord({
      actor: { id: "plain-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Visible alpha decision",
      payload: buildWriteRecordPayload("Visible decision."),
    });
    const probeHiddenSup = await callMcpTool(srv.url, plainSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [visDec.id, hiddenRec.id],
      title: "Oracle probe hidden",
      body: "Must match nonexistent ID error.",
    });
    const fakeRecId = "rec_0000000000000000";
    const probeMissingSup = await callMcpTool(srv.url, plainSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [visDec.id, fakeRecId],
      title: "Oracle probe missing",
      body: "Must match hidden ID error.",
    });
    expect(probeHiddenSup.isError).toBe(true);
    expect(probeMissingSup.isError).toBe(true);
    expect(probeHiddenSup.payload.error).toBe("not_found");
    expect(
      JSON.stringify(probeHiddenSup.payload).replaceAll(hiddenRec.id, "<ID>"),
    ).toBe(
      JSON.stringify(probeMissingSup.payload).replaceAll(fakeRecId, "<ID>"),
    );

    // Incompatible mixed pair `[verdict, decision]` emits clear non-looping guidance (no broken command!)
    const visVerdict = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "verdict",
      title: "Alpha verdict",
      payload: buildWriteRecordPayload("Cannot be superseded together with decision."),
    });
    const mixedPairMcp = await callMcpTool(srv.url, plainSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [visDec.id, visVerdict.id],
      title: "Mixed incompatible supersede",
      body: "No single kind can supersede verdict + decision.",
    });
    expect(mixedPairMcp.isError).toBe(true);
    expect(mixedPairMcp.payload.error).toBe("invalid_input");
    expect(String(mixedPairMcp.payload.try)).toContain("incompatible kinds");
    expect(String(mixedPairMcp.payload.try)).not.toContain("mind_write(");

    // C. Rule ambiguity & strict-about near-name retries emit `meru-mind rule add` (NOT `meru-mind write`!)
    const ruleAmbRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--title",
        "Alpha shared rule",
        "--body",
        "Must bind to alpha shared.",
        "--about",
        "service:shared",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleAmbRes.exitCode).not.toBe(0);
    const ruleAmbErr = JSON.parse(ruleAmbRes.stderr || ruleAmbRes.stdout) as {
      error: string;
      candidates?: string[];
      try?: string;
    };
    expect(ruleAmbErr.error).toBe("ambiguous_ref");
    expect(ruleAmbErr.candidates?.[0]).toBe("/ops/alpha/service:shared");
    expect(ruleAmbErr.try).toBe(
      'meru-mind rule add --in /ops/alpha --title "<title>" --body "<body>" --about /ops/alpha/service:shared',
    );
    expect(ruleAmbErr.try).not.toContain("meru-mind write");
    expect(ruleAmbErr.try).not.toContain("--as-human");

    // Following the emitted `meru-mind rule add` retry persists a `rule` (NOT a `finding`)!
    const ruleRetryRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--title",
        "Alpha shared rule",
        "--body",
        "Followed emitted rule add hint.",
        "--about",
        "/ops/alpha/service:shared",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleRetryRes.exitCode).toBe(0);
    const createdRule = JSON.parse(ruleRetryRes.stdout) as { id: string; kind: string };
    expect(createdRule.kind).toBe("rule");
    expect(srv.engine.db.getRecord(createdRule.id)?.kind).toBe("rule");

    // Strict-about near-name miss on `rule add` also emits `meru-mind rule add ... --about service:gateway-core`
    const ruleNearRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--title",
        "Near-name rule",
        "--body",
        "Near-name candidate should keep rule add.",
        "--about",
        "service:gateway",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleNearRes.exitCode).not.toBe(0);
    const ruleNearErr = JSON.parse(ruleNearRes.stderr || ruleNearRes.stdout) as {
      error: string;
      candidates?: string[];
      try?: string;
    };
    expect(ruleNearErr.error).toBe("not_found");
    expect(ruleNearErr.candidates).toEqual(["service:gateway-core"]);
    expect(ruleNearErr.try).toBe(
      'meru-mind rule add --in /ops/alpha --title "<title>" --body "<body>" --about service:gateway-core',
    );

    // D. Archived-realm idempotent replay parity & `--kind rule` precedence (both local CLI & HTTP)
    const archiveSeedRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--title",
        "Idempotent before archive",
        "--body",
        "Must replay cleanly after archive.",
        "--idempotency-key",
        "r3-archive-replay-key",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: plainSubtreeTok.token },
    );
    expect(archiveSeedRes.exitCode).toBe(0);
    const seededRec = JSON.parse(archiveSeedRes.stdout) as { id: string };

    // Archive `/ops/alpha`, then replay via remote CLI -> returns original record!
    srv.engine.ledger.archiveRealm({
      actor: humanAdmin,
      orgId: org.id,
      realmId: alpha.id,
    });
    const seqAfterArchive = srv.engine.db.getLatestChangeLogSeq(org.id);

    const remoteReplayRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--title",
        "Idempotent before archive",
        "--body",
        "Must replay cleanly after archive.",
        "--idempotency-key",
        "r3-archive-replay-key",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: plainSubtreeTok.token },
    );
    expect(remoteReplayRes.exitCode).toBe(0);
    expect((JSON.parse(remoteReplayRes.stdout) as { id: string }).id).toBe(seededRec.id);
    expect(srv.engine.db.getLatestChangeLogSeq(org.id)).toBe(seqAfterArchive);

    // Fresh key after archive -> `conflict` (`realm_archived`)
    const remoteFreshArchived = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--title",
        "Fresh write after archive",
        "--body",
        "Must fail with conflict.",
        "--idempotency-key",
        "r3-archive-fresh-key",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: plainSubtreeTok.token },
    );
    expect(remoteFreshArchived.exitCode).not.toBe(0);
    expect(
      (JSON.parse(remoteFreshArchived.stderr || remoteFreshArchived.stdout) as { error: string })
        .error,
    ).toBe("conflict");

    // Close server and verify Local CLI archived-realm idempotent replay + `--kind rule` precedence!
    await srv.close();
    openServers.pop();

    const localEnv = {
      MERU_MIND_HOME: homeDir,
      MERU_MIND_ORG_ID: org.id,
      MERU_MIND_VIEWER_REALM_ID: alpha.id,
      MERU_MIND_ENABLE_VECTOR: "0",
    };
    const localReplayRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--title",
        "Idempotent before archive",
        "--body",
        "Must replay cleanly after archive.",
        "--idempotency-key",
        "r3-archive-replay-key",
        "--json",
      ],
      localEnv,
    );
    expect(localReplayRes.exitCode).toBe(0);
    expect((JSON.parse(localReplayRes.stdout) as { id: string }).id).toBe(seededRec.id);

    const localRuleKindOnArchived = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "rule",
        "--title",
        "Rule via write on archived",
        "--body",
        "Must keep RULE_REQUIRES_HUMAN precedence.",
        "--json",
      ],
      localEnv,
    );
    expect(localRuleKindOnArchived.exitCode).not.toBe(0);
    const localRuleErr = JSON.parse(
      localRuleKindOnArchived.stderr || localRuleKindOnArchived.stdout,
    ) as { error: string; message: string };
    expect(localRuleErr.error).toBe("forbidden");
    expect(localRuleErr.message).toContain("human-only");

    // Local CLI `rule add` ambiguity preserves `--as-human`
    const localRuleAmbRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--title",
        "Local rule amb",
        "--body",
        "Must keep rule add --as-human.",
        "--about",
        "service:shared",
        "--as-human",
        "--json",
      ],
      localEnv,
    );
    expect(localRuleAmbRes.exitCode).not.toBe(0);
    const localRuleAmbErr = JSON.parse(
      localRuleAmbRes.stderr || localRuleAmbRes.stdout,
    ) as { error: string; try?: string };
    expect(localRuleAmbErr.error).toBe("ambiguous_ref");
    expect(localRuleAmbErr.try).toBe(
      'meru-mind rule add --in /ops/alpha --title "<title>" --body "<body>" --about /ops/alpha/service:shared --as-human',
    );
  });

  it("8. R4 blind-audit regressions: full-intent about-repair retries, default-about vs read-only mount precedence, --as-human value preservation, stale-predecessor conflict order, and local rule add MERU_MIND_STRICT_ABOUT", async () => {
    const homeDir = makeTempDir("meru-v0813-r4-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });
    const externalParent = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ext-parent",
      name: "External Parent",
    });
    const mountedLeaf = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: externalParent.id,
      slug: "mounted-leaf",
      name: "Mounted Leaf",
    });
    srv.engine.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: mountedLeaf.id,
    });

    // Objects for R4 checks
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "shared",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "shared",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "gateway-core",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "person",
      name: "alice",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "--as-human",
    });
    // Ambiguous alias objects for local `rule add` MERU_MIND_STRICT_ABOUT=1 check
    const gw1 = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "edge-east",
    });
    const gw2 = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "edge-west",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: gw1.id,
      add: ["edge-shared"],
      orgAdmin: true,
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: gw2.id,
      add: ["edge-shared"],
      orgAdmin: true,
    });

    const strictSubtreeTok = srv.createToken({
      actorId: "r4-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      strictAbout: true,
    });

    // R4 P1 #1: About-only near-name repair MUST preserve kind, sensitivity, supersedes, appliesWhen, because, occurredAt, and valid --about refs
    const baseDec = await srv.engine.ledger.appendRecord({
      actor: { id: "r4-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Original confidential decision",
      payload: buildWriteRecordPayload("Must be superseded when retry is replayed."),
      sensitivity: "confidential",
    });
    const evRec = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Supporting evidence",
      payload: buildWriteRecordPayload("Cited via --because."),
    });
    const nearCliRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When routing confidential gateway traffic",
        "--sensitivity",
        "confidential",
        "--supersedes",
        baseDec.id,
        "--because",
        evRec.id,
        "--occurred-at",
        "2026-12-01T00:00:00Z",
        "--about",
        "person:alice",
        "--about",
        "service:gateway",
        "--title",
        "Updated confidential decision",
        "--body",
        "Must keep full write intent on retry.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(nearCliRes.exitCode).not.toBe(0);
    const nearCliErr = JSON.parse(nearCliRes.stderr || nearCliRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(nearCliErr.error).toBe("not_found");
    expect(nearCliErr.try).toBe(
      `meru-mind write --in /ops/alpha --kind decision --sensitivity confidential --supersedes ${baseDec.id} --when 'When routing confidential gateway traffic' --because ${evRec.id} --occurred-at 2026-12-01T00:00:00Z --title "<title>" --body "<body>" --about person:alice --about service:gateway-core`,
    );

    const nearMcpRes = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When routing confidential gateway traffic",
      sensitivity: "confidential",
      supersedes: [baseDec.id],
      because: [evRec.id],
      occurred_at: "2026-12-01T00:00:00Z",
      about: ["person:alice", "service:gateway"],
      title: "Updated confidential decision",
      body: "Must keep full write intent on MCP retry.",
    });
    expect(nearMcpRes.isError).toBe(true);
    expect(nearMcpRes.payload.error).toBe("not_found");
    expect(nearMcpRes.payload.try).toBe(
      `mind_write({ in: "/ops/alpha", kind: "decision", applies_when: "When routing confidential gateway traffic", sensitivity: "confidential", supersedes: [${JSON.stringify(baseDec.id)}], because: [${JSON.stringify(evRec.id)}], occurred_at: "2026-12-01T00:00:00Z", title: "<title>", body: "<body>", about: ["person:alice", "service:gateway-core"] })`,
    );
    // Replay the MCP retry -> persists confidential decision AND supersedes baseDec!
    const nearMcpReplay = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When routing confidential gateway traffic",
      sensitivity: "confidential",
      supersedes: [baseDec.id],
      because: [evRec.id],
      occurred_at: "2026-12-01T00:00:00Z",
      about: ["person:alice", "service:gateway-core"],
      title: "Updated confidential decision",
      body: "Replayed with full preserved intent.",
    });
    expect(nearMcpReplay.isError).toBe(false);
    const replayedId = String(nearMcpReplay.payload.id);
    const replayedRow = srv.engine.db.getRecord(replayedId);
    expect(replayedRow?.kind).toBe("decision");
    expect(replayedRow?.sensitivity).toBe("confidential");
    expect(srv.engine.db.getRecord(baseDec.id)?.status).toBe("superseded");

    // R4 P1 #3: Concrete `--about service:--as-human` MUST NOT be corrupted by remote `--as-human` stripping
    const flagNameDec = await srv.engine.ledger.appendRecord({
      actor: { id: "r4-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Flag-like object decision",
      payload: buildWriteRecordPayload("Decision about service:--as-human."),
    });
    const flagNameErrRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "finding",
        "--supersedes",
        flagNameDec.id,
        "--about",
        "service:--as-human",
        "--title",
        "Update flag-like service",
        "--body",
        "Should preserve service:--as-human verbatim.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(flagNameErrRes.exitCode).not.toBe(0);
    const flagNameErr = JSON.parse(flagNameErrRes.stderr || flagNameErrRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(flagNameErr.error).toBe("invalid_input");
    expect(flagNameErr.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops/alpha --kind receipt --because ${flagNameDec.id} --about service:--as-human --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops/alpha --kind decision --when "<when it applies>" --supersedes ${flagNameDec.id} --about service:--as-human --title "<title>" --body "<body>"`,
    );
    // Replay verbatim -> succeeds!
    const flagNameRetry = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When configuring service:--as-human",
        "--supersedes",
        flagNameDec.id,
        "--about",
        "service:--as-human",
        "--title",
        "Update flag-like service",
        "--body",
        "Replayed service:--as-human verbatim.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(flagNameRetry.exitCode).toBe(0);

    // R4 P2 #1: Stale/superseded predecessor in supersede pair returns `conflict` BEFORE kind-change hint
    const activeDec = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Still active decision",
      payload: buildWriteRecordPayload("Active decision paired with stale baseDec."),
    });
    const stalePairMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [baseDec.id, activeDec.id],
      about: ["none"],
      title: "Stale pair",
      body: "baseDec is already superseded; must return conflict, not unusable kind-change hint.",
    });
    expect(stalePairMcp.isError).toBe(true);
    expect(stalePairMcp.payload.error).toBe("conflict");
    expect(String(stalePairMcp.payload.message)).toContain(baseDec.id);

    // R4 P1 #2: Ambiguous `MERU_MIND_DEFAULT_ABOUT=service:shared` targeting read-only `@mounted/mounted-leaf` returns `forbidden` across REST, remote CLI, local CLI, and stdio MCP!
    const restDefaultAboutMount = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${strictSubtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "@mounted/mounted-leaf",
        title: "Mount write with ambiguous defaultAboutHint",
        body: "Must fail with forbidden before default-about ambiguity.",
        defaultAboutHint: { source: "env", refs: ["service:shared"] },
      }),
    });
    expect(restDefaultAboutMount.status).toBe(403);
    expect(((await restDefaultAboutMount.json()) as { error: string }).error).toBe("forbidden");

    const remoteDefaultAboutMount = await runCli(
      [
        "write",
        "--in",
        "@mounted/mounted-leaf",
        "--title",
        "Remote mount write with ambiguous env default about",
        "--body",
        "Must fail with forbidden.",
        "--json",
      ],
      {
        MERU_MIND_URL: srv.url,
        MERU_MIND_TOKEN: strictSubtreeTok.token,
        MERU_MIND_DEFAULT_ABOUT: "service:shared",
      },
    );
    expect(remoteDefaultAboutMount.exitCode).not.toBe(0);
    expect(
      (
        JSON.parse(remoteDefaultAboutMount.stderr || remoteDefaultAboutMount.stdout) as {
          error: string;
        }
      ).error,
    ).toBe("forbidden");

    // Close server to test local CLI & stdio MCP directly
    await srv.close();
    openServers.pop();

    const localDefaultAboutMount = await runCli(
      [
        "write",
        "--in",
        "@mounted/mounted-leaf",
        "--title",
        "Local mount write with ambiguous env default about",
        "--body",
        "Must fail with forbidden.",
        "--json",
      ],
      {
        MERU_MIND_HOME: homeDir,
        MERU_MIND_ORG_ID: org.id,
        MERU_MIND_VIEWER_REALM_ID: ops.id,
        MERU_MIND_ENABLE_VECTOR: "0",
        MERU_MIND_DEFAULT_ABOUT: "service:shared",
      },
    );
    expect(localDefaultAboutMount.exitCode).not.toBe(0);
    expect(
      (
        JSON.parse(localDefaultAboutMount.stderr || localDefaultAboutMount.stdout) as {
          error: string;
        }
      ).error,
    ).toBe("forbidden");

    // Stdio MCP with MERU_MIND_DEFAULT_ABOUT=service:shared targeting read-only mount -> `forbidden`
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const stdioClient = new Client({ name: "v0813-r4-stdio", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--no-warnings", path.resolve("dist/mcp.js")],
      env: {
        ...process.env,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_ORG_ID: org.id,
        MERU_MIND_VIEWER_REALM_ID: ops.id,
        MERU_MIND_ENABLE_VECTOR: "0",
        MERU_MIND_DEFAULT_ABOUT: "service:shared",
      },
    });
    await stdioClient.connect(transport);
    try {
      const mcpMountRes = await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: "@mounted/mounted-leaf",
          title: "Stdio MCP mount write with ambiguous default about",
          body: "Must fail with forbidden.",
        },
      });
      expect(mcpMountRes.isError).toBe(true);
      const mcpMountJson = JSON.parse(
        String((mcpMountRes.content as Array<{ text?: string }>)[0]?.text ?? "{}"),
      ) as { error: string };
      expect(mcpMountJson.error).toBe("forbidden");
    } finally {
      await stdioClient.close();
    }

    // R4 P2 #2: Local `rule add` respects `MERU_MIND_STRICT_ABOUT=1` for BOTH ambiguous alias AND near-name miss
    const localRuleEnv = {
      MERU_MIND_HOME: homeDir,
      MERU_MIND_ORG_ID: org.id,
      MERU_MIND_VIEWER_REALM_ID: alpha.id,
      MERU_MIND_ENABLE_VECTOR: "0",
      MERU_MIND_STRICT_ABOUT: "1",
    };
    const localStrictRuleNear = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--title",
        "Strict local rule near-name",
        "--body",
        "Must fail with not_found + rule add hint.",
        "--about",
        "service:gateway",
        "--as-human",
        "--json",
      ],
      localRuleEnv,
    );
    expect(localStrictRuleNear.exitCode).not.toBe(0);
    const localStrictRuleNearErr = JSON.parse(
      localStrictRuleNear.stderr || localStrictRuleNear.stdout,
    ) as { error: string; candidates?: string[]; try?: string };
    expect(localStrictRuleNearErr.error).toBe("not_found");
    expect(localStrictRuleNearErr.candidates).toEqual(["service:gateway-core"]);
    expect(localStrictRuleNearErr.try).toBe(
      'meru-mind rule add --in /ops/alpha --title "<title>" --body "<body>" --about service:gateway-core --as-human',
    );

    const localStrictRuleAlias = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--title",
        "Strict local rule alias amb",
        "--body",
        "Must fail with ambiguous_ref + rule add hint.",
        "--about",
        "service:edge-shared",
        "--as-human",
        "--json",
      ],
      localRuleEnv,
    );
    expect(localStrictRuleAlias.exitCode).not.toBe(0);
    const localStrictRuleAliasErr = JSON.parse(
      localStrictRuleAlias.stderr || localStrictRuleAlias.stdout,
    ) as { error: string; try?: string };
    expect(localStrictRuleAliasErr.error).toBe("ambiguous_ref");
    expect(localStrictRuleAliasErr.try).toContain("meru-mind rule add --in ");
    expect(localStrictRuleAliasErr.try).toContain("--as-human");
  });

  it("9. R5 blind-audit regressions: explicit --in preserved on same-realm <candidate>, --strict-about preserved on loose-token retries, --occurred-at none / null preserved, and rule add order preserved", async () => {
    const homeDir = makeTempDir("meru-v0813-r5-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });

    const e1 = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "edge-east",
    });
    const e2 = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "edge-west",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: e1.id,
      add: ["edge-dup"],
      orgAdmin: true,
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: e2.id,
      add: ["edge-dup"],
      orgAdmin: true,
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "gateway-core",
    });

    const strictSubtreeTok = srv.createToken({
      actorId: "r5-strict-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      strictAbout: true,
    });
    const looseSubtreeTok = srv.createToken({
      actorId: "r5-loose-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      strictAbout: false,
    });
    const strictHumanAlphaTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      strictAbout: true,
    });

    // R5 P1 #1: Same-realm alias ambiguity preserves explicit `--in /ops/alpha` while keeping `<candidate>`!
    const alphaDec = await srv.engine.ledger.appendRecord({
      actor: { id: "r5-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Alpha decision to supersede",
      payload: buildWriteRecordPayload("Lives in /ops/alpha."),
    });
    const sameRealmAmbCli = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When choosing alpha edge routing",
        "--supersedes",
        alphaDec.id,
        "--about",
        "service:edge-dup",
        "--title",
        "Ambiguous alias in /ops/alpha",
        "--body",
        "Must keep --in /ops/alpha.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(sameRealmAmbCli.exitCode).not.toBe(0);
    const sameRealmAmbCliErr = JSON.parse(sameRealmAmbCli.stderr || sameRealmAmbCli.stdout) as {
      error: string;
      try?: string;
    };
    expect(sameRealmAmbCliErr.error).toBe("ambiguous_ref");
    expect(sameRealmAmbCliErr.try).toBe(
      `meru-mind write --in /ops/alpha --kind decision --supersedes ${alphaDec.id} --when 'When choosing alpha edge routing' --title "<title>" --body "<body>" --about <candidate>`,
    );

    const sameRealmAmbMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When choosing alpha edge routing",
      supersedes: [alphaDec.id],
      about: ["service:edge-dup"],
      title: "Ambiguous alias in /ops/alpha via MCP",
      body: "Must keep in: '/ops/alpha'.",
    });
    expect(sameRealmAmbMcp.isError).toBe(true);
    expect(sameRealmAmbMcp.payload.try).toBe(
      `mind_write({ in: "/ops/alpha", kind: "decision", applies_when: "When choosing alpha edge routing", supersedes: [${JSON.stringify(alphaDec.id)}], title: "<title>", body: "<body>", about: ["<candidate>"] })`,
    );

    // R5 P1 #2: Loose token + caller `--strict-about` preserves `--strict-about` on repair retry!
    const looseStrictRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When enforcing strict about checks",
        "--supersedes",
        alphaDec.id,
        "--about",
        "service:gateway",
        "--about",
        "service:totally-missing-svc",
        "--strict-about",
        "--title",
        "Strict loose-token write",
        "--body",
        "Must preserve --strict-about so 2nd miss is still rejected.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: looseSubtreeTok.token },
    );
    expect(looseStrictRes.exitCode).not.toBe(0);
    const looseStrictErr = JSON.parse(looseStrictRes.stderr || looseStrictRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(looseStrictErr.error).toBe("not_found");
    expect(looseStrictErr.try).toBe(
      `meru-mind write --in /ops/alpha --kind decision --supersedes ${alphaDec.id} --when 'When enforcing strict about checks' --title "<title>" --body "<body>" --about service:gateway-core --about service:totally-missing-svc --strict-about`,
    );
    // Replaying with preserved `--strict-about` rejects the 2nd unresolved ref and leaves alphaDec active!
    const looseStrictReplay = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When enforcing strict about checks",
        "--supersedes",
        alphaDec.id,
        "--title",
        "Strict loose-token write",
        "--body",
        "Replayed with --strict-about.",
        "--about",
        "service:gateway-core",
        "--about",
        "service:totally-missing-svc",
        "--strict-about",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: looseSubtreeTok.token },
    );
    expect(looseStrictReplay.exitCode).not.toBe(0);
    expect(srv.engine.db.getRecord(alphaDec.id)?.status).toBe("active");

    // R5 P2 #1: Explicit unknown occurrence time (`--occurred-at none` / `occurred_at: null`) preserved and stores NULL in SQLite!
    const nullOccCli = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--occurred-at",
        "none",
        "--about",
        "service:gateway",
        "--title",
        "Unknown time CLI",
        "--body",
        "Must keep --occurred-at none.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(nullOccCli.exitCode).not.toBe(0);
    const nullOccCliErr = JSON.parse(nullOccCli.stderr || nullOccCli.stdout) as { try?: string };
    expect(nullOccCliErr.try).toBe(
      'meru-mind write --in /ops/alpha --occurred-at none --title "<title>" --body "<body>" --about service:gateway-core',
    );
    const nullOccCliReplay = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--occurred-at",
        "none",
        "--title",
        "Unknown time CLI",
        "--body",
        "Replayed with --occurred-at none.",
        "--about",
        "service:gateway-core",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(nullOccCliReplay.exitCode).toBe(0);
    const cliNullRecId = (JSON.parse(nullOccCliReplay.stdout) as { id: string }).id;
    expect(srv.engine.db.getRecord(cliNullRecId)?.occurredAt).toBeNull();

    const nullOccMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      occurred_at: null,
      about: ["service:gateway"],
      title: "Unknown time MCP",
      body: "Must keep occurred_at: null.",
    });
    expect(nullOccMcp.isError).toBe(true);
    expect(nullOccMcp.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", occurred_at: null, title: "<title>", body: "<body>", about: ["service:gateway-core"] })',
    );
    const nullOccMcpReplay = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      occurred_at: null,
      about: ["service:gateway-core"],
      title: "Unknown time MCP",
      body: "Replayed with occurred_at: null.",
    });
    expect(nullOccMcpReplay.isError).toBe(false);
    expect(srv.engine.db.getRecord(String(nullOccMcpReplay.payload.id))?.occurredAt).toBeNull();

    // Also preserve `--occurred-at none` / `occurred_at: null` on supersede kind-mismatch retries!
    const nullSupMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [alphaDec.id],
      occurred_at: null,
      about: ["none"],
      title: "Unknown time supersede",
      body: "Must keep occurred_at: null on supersede retry.",
    });
    expect(nullSupMcp.isError).toBe(true);
    expect(nullSupMcp.payload.try).toBe(
      `Execution result/evidence -> mind_write({ in: "/ops/alpha", kind: "receipt", because: [${JSON.stringify(alphaDec.id)}], occurred_at: null, title: "<title>", body: "<body>", about: ["none"] }) | Change standing choice -> mind_write({ in: "/ops/alpha", kind: "decision", applies_when: "<when it applies>", supersedes: [${JSON.stringify(alphaDec.id)}], occurred_at: null, about: ["none"], title: "<title>", body: "<body>" })`,
    );

    // R5 P2 #2: `rule add` repairs preserve caller predecessor & evidence order (primary supersedes_id + refs[])!
    const ruleA = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Rule A",
      payload: buildWriteRecordPayload("Rule A."),
    });
    const ruleB = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Rule B",
      payload: buildWriteRecordPayload("Rule B."),
    });
    const evA = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Ev A",
      payload: buildWriteRecordPayload("Ev A."),
    });
    const evB = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Ev B",
      payload: buildWriteRecordPayload("Ev B."),
    });
    // Deliberately pass lexicographically descending order so `.sort()` would invert it!
    const orderedSup = [ruleA.id, ruleB.id].sort().reverse();
    const orderedEv = [evA.id, evB.id].sort().reverse();
    const ruleOrderRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--supersedes",
        orderedSup[0]!,
        "--supersedes",
        orderedSup[1]!,
        "--because",
        orderedEv[0]!,
        "--because",
        orderedEv[1]!,
        "--about",
        "service:gateway",
        "--title",
        "Ordered rule repair",
        "--body",
        "Must preserve exact predecessor and because order.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleOrderRes.exitCode).not.toBe(0);
    const ruleOrderErr = JSON.parse(ruleOrderRes.stderr || ruleOrderRes.stdout) as {
      try?: string;
    };
    expect(ruleOrderErr.try).toBe(
      `meru-mind rule add --in /ops/alpha --supersedes ${orderedSup[0]} --supersedes ${orderedSup[1]} --because ${orderedEv[0]} --because ${orderedEv[1]} --title "<title>" --body "<body>" --about service:gateway-core`,
    );
    // Replay in emitted order -> primary supersedesId and refs order match SQLite!
    const ruleOrderReplay = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--supersedes",
        orderedSup[0]!,
        "--supersedes",
        orderedSup[1]!,
        "--because",
        orderedEv[0]!,
        "--because",
        orderedEv[1]!,
        "--title",
        "Ordered rule repair",
        "--body",
        "Replayed preserving exact order.",
        "--about",
        "service:gateway-core",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleOrderReplay.exitCode).toBe(0);
    const createdOrderedRuleId = (JSON.parse(ruleOrderReplay.stdout) as { id: string }).id;
    const storedRule = srv.engine.db.getRecord(createdOrderedRuleId);
    expect(storedRule?.supersedesId).toBe(orderedSup[0]);
    expect(storedRule?.supersedesIds).toEqual(orderedSup);
    expect(storedRule?.refs).toEqual(orderedEv);
  });

  it("10. R6 blind-audit regressions: explicit idempotencyKey preserved across about-repair & supersede retries (zero duplicate rows or conflict) and ordered numeric-run guard", async () => {
    const homeDir = makeTempDir("meru-v0813-r6-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });

    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "gateway-core",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "ops-12-34-primary",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "ops-12-primary",
    });

    const strictSubtreeTok = srv.createToken({
      actorId: "r6-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      strictAbout: true,
    });

    // R6 P1-A: HTTP MCP about-repair preserves explicit `idempotency_key`; replaying + re-submitting returns SAME record ID!
    const idemAboutErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When writing keyed gateway decisions",
      idempotency_key: "r6-about-idem-key",
      about: ["service:gateway"],
      title: "Keyed about repair",
      body: "Must preserve idempotency_key on MCP about repair.",
    });
    expect(idemAboutErr.isError).toBe(true);
    expect(idemAboutErr.payload.error).toBe("not_found");
    expect(idemAboutErr.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", kind: "decision", applies_when: "When writing keyed gateway decisions", idempotency_key: "r6-about-idem-key", title: "<title>", body: "<body>", about: ["service:gateway-core"] })',
    );
    const firstKeyedWrite = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When writing keyed gateway decisions",
      idempotency_key: "r6-about-idem-key",
      about: ["service:gateway-core"],
      title: "Keyed about repair",
      body: "Replayed with preserved idempotency_key.",
    });
    expect(firstKeyedWrite.isError).toBe(false);
    const secondKeyedWrite = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When writing keyed gateway decisions",
      idempotency_key: "r6-about-idem-key",
      about: ["service:gateway-core"],
      title: "Keyed about repair",
      body: "Replayed with preserved idempotency_key.",
    });
    expect(secondKeyedWrite.isError).toBe(false);
    expect(secondKeyedWrite.payload.id).toBe(firstKeyedWrite.payload.id);

    // R6 P1-B: Remote CLI supersede retry preserves explicit `--idempotency-key`; replaying + re-submitting returns SAME record ID (no conflict)!
    const baseDec = await srv.engine.ledger.appendRecord({
      actor: { id: "r6-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Base decision for keyed supersede",
      payload: buildWriteRecordPayload("Initial decision."),
    });
    const supIdemErrRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "finding",
        "--supersedes",
        baseDec.id,
        "--idempotency-key",
        "r6-sup-idem-key",
        "--about",
        "none",
        "--title",
        "Keyed supersede",
        "--body",
        "Must keep --idempotency-key on supersede retry.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(supIdemErrRes.exitCode).not.toBe(0);
    const supIdemErr = JSON.parse(supIdemErrRes.stderr || supIdemErrRes.stdout) as {
      error: string;
      try?: string;
    };
    expect(supIdemErr.error).toBe("invalid_input");
    expect(supIdemErr.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops/alpha --kind receipt --because ${baseDec.id} --idempotency-key r6-sup-idem-key --about none --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops/alpha --kind decision --when "<when it applies>" --supersedes ${baseDec.id} --idempotency-key r6-sup-idem-key --about none --title "<title>" --body "<body>"`,
    );
    // Replay emitted CLI retry, then re-submit identical keyed request -> both succeed with same record ID!
    const supReplay1 = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When superseding with an explicit idempotency key",
        "--supersedes",
        baseDec.id,
        "--idempotency-key",
        "r6-sup-idem-key",
        "--about",
        "none",
        "--title",
        "Keyed supersede",
        "--body",
        "Replayed with preserved idempotency key.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(supReplay1.exitCode).toBe(0);
    const supReplay2 = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When superseding with an explicit idempotency key",
        "--supersedes",
        baseDec.id,
        "--idempotency-key",
        "r6-sup-idem-key",
        "--about",
        "none",
        "--title",
        "Keyed supersede",
        "--body",
        "Replayed with preserved idempotency key.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(supReplay2.exitCode).toBe(0);
    expect((JSON.parse(supReplay2.stdout) as { id: string }).id).toBe(
      (JSON.parse(supReplay1.stdout) as { id: string }).id,
    );
    expect(srv.engine.db.getRecord(baseDec.id)?.status).toBe("superseded");

    // Verify auto-generated keys are NEVER echoed when caller omits idempotency_key
    const autoNoKeyErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "finding",
      supersedes: [String(firstKeyedWrite.payload.id)],
      about: ["none"],
      title: "Unkeyed supersede",
      body: "Must never leak auto:v1 key.",
    });
    expect(autoNoKeyErr.isError).toBe(true);
    expect(String(autoNoKeyErr.payload.try)).not.toContain("idempotency_key");
    expect(String(autoNoKeyErr.payload.try)).not.toContain("auto:v1:");

    // R6 P2 #1: Ordered & repetition-sensitive numeric-run guard
    const reorderedNumErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:ops-34-12"],
      title: "Reordered numeric runs",
      body: "ops-34-12 must NOT suggest ops-12-34-primary.",
    });
    expect(reorderedNumErr.isError).toBe(true);
    expect(reorderedNumErr.payload.candidates).toBeUndefined();

    const repeatedNumErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:ops-12-12"],
      title: "Repeated numeric runs",
      body: "ops-12-12 must NOT suggest ops-12-primary.",
    });
    expect(repeatedNumErr.isError).toBe(true);
    expect(repeatedNumErr.payload.candidates).toBeUndefined();

    const matchingOrderNumErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:ops-12-34"],
      title: "Matching numeric order",
      body: "ops-12-34 SHOULD suggest ops-12-34-primary.",
    });
    expect(matchingOrderNumErr.isError).toBe(true);
    expect(matchingOrderNumErr.payload.candidates).toEqual(["service:ops-12-34-primary"]);
  });

  it("11. R7 blind-audit regressions: lossless idempotencyKey with spaces/--as-human/newlines across CLI, rule add & HTTP MCP + Unicode decimal digit numeric guard", async () => {
    const homeDir = makeTempDir("meru-v0813-r7-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });

    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "gateway-core",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "ops-٥٦",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "metric-١٢-٣٤-primary",
    });

    const strictSubtreeTok = srv.createToken({
      actorId: "r7-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
      strictAbout: true,
    });
    const strictHumanAlphaTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      strictAbout: true,
    });

    const keyWithFlag = "k --as-human v";
    const ruleKeyWithFlag = "rule --as-human v";
    const keyWithNewlineAndFlag = "k\n --as-human \nv";

    // A. Remote CLI `write` about-repair preserves both `'k --as-human v'` and `$'k\n --as-human \nv'` verbatim
    const aboutFlagKeyRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--idempotency-key",
        keyWithFlag,
        "--about",
        "service:gateway",
        "--title",
        "Key with --as-human",
        "--body",
        "Must keep exact key.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(aboutFlagKeyRes.exitCode).not.toBe(0);
    const aboutFlagKeyErr = JSON.parse(aboutFlagKeyRes.stderr || aboutFlagKeyRes.stdout) as {
      try?: string;
    };
    expect(aboutFlagKeyErr.try).toBe(
      `meru-mind write --in /ops/alpha --idempotency-key 'k --as-human v' --title "<title>" --body "<body>" --about service:gateway-core`,
    );

    // Execute the emitted CLI command via real bash (substituting only <title>/<body> and CLI binary path),
    // then submit the corrected request with the original key -> MUST return same record ID!
    const distCli = path.resolve("dist/cli.js");
    const runEmittedShell = async (
      hint: string,
      title: string,
      body: string,
      token: string,
    ): Promise<{ id: string }> => {
      const cmd = hint
        .replace(/^meru-mind\b/, `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`)
        .replace('"<title>"', JSON.stringify(title))
        .replace('"<body>"', JSON.stringify(body)) + " --json";
      const { stdout } = await execFileAsync(BASH_SHELL, ["-c", cmd], {
        env: {
          ...process.env,
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: token,
        },
      });
      return JSON.parse(stdout) as { id: string };
    };

    const recAboutFlag1 = await runEmittedShell(
      aboutFlagKeyErr.try!,
      "Key with --as-human",
      "Must keep exact key.",
      strictSubtreeTok.token,
    );
    const recAboutFlag2Res = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--idempotency-key",
        keyWithFlag,
        "--about",
        "service:gateway-core",
        "--title",
        "Key with --as-human",
        "--body",
        "Must keep exact key.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(recAboutFlag2Res.exitCode).toBe(0);
    expect((JSON.parse(recAboutFlag2Res.stdout) as { id: string }).id).toBe(recAboutFlag1.id);

    // B. Remote CLI `rule add` about-repair strips trailing `--as-human` while keeping `'rule --as-human v'` inside `--idempotency-key`!
    const ruleFlagKeyRes = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--idempotency-key",
        ruleKeyWithFlag,
        "--about",
        "service:gateway",
        "--title",
        "Rule key with --as-human",
        "--body",
        "Must keep key and strip trailing --as-human.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleFlagKeyRes.exitCode).not.toBe(0);
    const ruleFlagKeyErr = JSON.parse(ruleFlagKeyRes.stderr || ruleFlagKeyRes.stdout) as {
      try?: string;
    };
    expect(ruleFlagKeyErr.try).toBe(
      `meru-mind rule add --in /ops/alpha --idempotency-key 'rule --as-human v' --title "<title>" --body "<body>" --about service:gateway-core`,
    );
    const ruleRec1 = await runEmittedShell(
      ruleFlagKeyErr.try!,
      "Rule key with --as-human",
      "Must keep key and strip trailing --as-human.",
      strictHumanAlphaTok.token,
    );
    const ruleRec2Res = await runCli(
      [
        "rule",
        "add",
        "--in",
        "/ops/alpha",
        "--idempotency-key",
        ruleKeyWithFlag,
        "--about",
        "service:gateway-core",
        "--title",
        "Rule key with --as-human",
        "--body",
        "Must keep key and strip trailing --as-human.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
    );
    expect(ruleRec2Res.exitCode).toBe(0);
    expect((JSON.parse(ruleRec2Res.stdout) as { id: string }).id).toBe(ruleRec1.id);

    // C. Embedded newline + `--as-human` in idempotencyKey round-trips losslessly on BOTH bash CLI (`$'...'`) AND HTTP MCP (`JSON`)!
    const baseDec = await srv.engine.ledger.appendRecord({
      actor: { id: "r7-agent", kind: "agent" },
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Base decision for newline key",
      payload: buildWriteRecordPayload("Initial."),
    });
    const supNlRes = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "finding",
        "--supersedes",
        baseDec.id,
        "--idempotency-key",
        keyWithNewlineAndFlag,
        "--about",
        "none",
        "--title",
        "Supersede newline key",
        "--body",
        "Must keep newline key losslessly.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(supNlRes.exitCode).not.toBe(0);
    const supNlErr = JSON.parse(supNlRes.stderr || supNlRes.stdout) as { try?: string };
    expect(supNlErr.try).toBe(
      `Execution result/evidence -> meru-mind write --in /ops/alpha --kind receipt --because ${baseDec.id} --idempotency-key $'k\\n --as-human \\nv' --about none --title "<title>" --body "<body>" | Change standing choice -> meru-mind write --in /ops/alpha --kind decision --when "<when it applies>" --supersedes ${baseDec.id} --idempotency-key $'k\\n --as-human \\nv' --about none --title "<title>" --body "<body>"`,
    );
    // Execute emitted bash decision-branch command, then re-submit with original raw newline key -> SAME record ID, zero conflict!
    const decisionBranchCmd = supNlErr
      .try!.split(" | ")[1]!
      .replace(/^Change standing choice -> /, "")
      .replace("<when it applies>", "When replaying newline-keyed decisions");
    const supRec1 = await runEmittedShell(
      decisionBranchCmd,
      "Supersede newline key",
      "Must keep newline key losslessly.",
      strictSubtreeTok.token,
    );
    const supRec2Res = await runCli(
      [
        "write",
        "--in",
        "/ops/alpha",
        "--kind",
        "decision",
        "--when",
        "When replaying newline-keyed decisions",
        "--supersedes",
        baseDec.id,
        "--idempotency-key",
        keyWithNewlineAndFlag,
        "--about",
        "none",
        "--title",
        "Supersede newline key",
        "--body",
        "Must keep newline key losslessly.",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
    );
    expect(supRec2Res.exitCode).toBe(0);
    expect((JSON.parse(supRec2Res.stdout) as { id: string }).id).toBe(supRec1.id);

    // HTTP MCP preserves raw embedded newline key losslessly in JSON (`"k\\n --as-human \\nv"`)!
    const mcpNlErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      idempotency_key: keyWithNewlineAndFlag,
      about: ["service:gateway"],
      title: "MCP newline key",
      body: "Must keep newline key in MCP JSON.",
    });
    expect(mcpNlErr.isError).toBe(true);
    expect(mcpNlErr.payload.try).toBe(
      `mind_write({ in: "/ops/alpha", idempotency_key: ${JSON.stringify(keyWithNewlineAndFlag)}, title: "<title>", body: "<body>", about: ["service:gateway-core"] })`,
    );

    // D. R7 P2 #1: Unicode decimal digits (`\p{Nd}+`) obey the same ordered numeric conflict guard!
    const unicodeDiff = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:ops-٥٥"],
      title: "Unicode digit conflict",
      body: "ops-٥٥ must NOT suggest ops-٥٦.",
    });
    expect(unicodeDiff.isError).toBe(true);
    expect(unicodeDiff.payload.candidates).toBeUndefined();

    const unicodeReordered = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:metric-٣٤-١٢"],
      title: "Unicode reordered digits",
      body: "metric-٣٤-١٢ must NOT suggest metric-١٢-٣٤-primary.",
    });
    expect(unicodeReordered.isError).toBe(true);
    expect(unicodeReordered.payload.candidates).toBeUndefined();

    const unicodeMatching = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:metric-١٢-٣٤"],
      title: "Unicode matching digits",
      body: "metric-١٢-٣٤ SHOULD suggest metric-١٢-٣٤-primary.",
    });
    expect(unicodeMatching.isError).toBe(true);
    expect(unicodeMatching.payload.candidates).toEqual(["service:metric-١٢-٣٤-primary"]);

    // E. R8 blind-audit regressions: escaped apostrophe + `--as-human`, literal override phrase,
    //    and UTF-8 C1/bidi control chars (`\u0085`, `\u202e`) across all available replay shells + HTTP MCP!
    const runEmittedWithShell = async (
      shellPath: string,
      hint: string,
      title: string,
      body: string,
      token: string,
    ): Promise<{ id: string }> => {
      const cmd =
        hint
          .replace(
            /^meru-mind\b/,
            `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`,
          )
          .replace('"<title>"', JSON.stringify(title))
          .replace('"<body>"', JSON.stringify(body)) + " --json";
      const { stdout } = await execFileAsync(shellPath, ["-c", cmd], {
        env: {
          ...process.env,
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: token,
        },
      });
      return JSON.parse(stdout) as { id: string };
    };

    const trickyKeys = [
      "k's --as-human v",
      "(or pass --as-human on CLI to explicitly override)",
      "k\u0085a",
      "k\u202e0",
    ];
    for (let idx = 0; idx < trickyKeys.length; idx++) {
      const key = trickyKeys[idx]!;
      const ruleKey = `rule:${key}`;
      const title = `R8 write key #${idx}`;
      const body = `R8 body #${idx}`;
      const ruleTitle = `R8 rule key #${idx}`;
      const ruleBody = `R8 rule body #${idx}`;

      // 1. Remote CLI `write` about-repair -> replay across REPLAY_SHELLS + original key -> SAME ID!
      const wErrRes = await runCli(
        [
          "write",
          "--in",
          "/ops/alpha",
          "--idempotency-key",
          key,
          "--about",
          "service:gateway",
          "--title",
          title,
          "--body",
          body,
          "--json",
        ],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
      );
      expect(wErrRes.exitCode).not.toBe(0);
      const wErr = JSON.parse(wErrRes.stderr || wErrRes.stdout) as { try?: string };
      const replayedWriteIds: string[] = [];
      for (const shellPath of REPLAY_SHELLS) {
        const rec = await runEmittedWithShell(
          shellPath,
          wErr.try!,
          title,
          body,
          strictSubtreeTok.token,
        );
        replayedWriteIds.push(rec.id);
      }
      const origRes = await runCli(
        [
          "write",
          "--in",
          "/ops/alpha",
          "--idempotency-key",
          key,
          "--about",
          "service:gateway-core",
          "--title",
          title,
          "--body",
          body,
          "--json",
        ],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictSubtreeTok.token },
      );
      expect(origRes.exitCode).toBe(0);
      const origWriteId = (JSON.parse(origRes.stdout) as { id: string }).id;
      for (const id of replayedWriteIds) {
        expect(id).toBe(origWriteId);
      }

      // 2. Remote CLI `rule add` about-repair -> strips trailing `--as-human` cleanly, keeps key exact across REPLAY_SHELLS!
      const rErrRes = await runCli(
        [
          "rule",
          "add",
          "--in",
          "/ops/alpha",
          "--idempotency-key",
          ruleKey,
          "--about",
          "service:gateway",
          "--title",
          ruleTitle,
          "--body",
          ruleBody,
          "--json",
        ],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: strictHumanAlphaTok.token },
      );
      expect(rErrRes.exitCode).not.toBe(0);
      const rErr = JSON.parse(rErrRes.stderr || rErrRes.stdout) as { try?: string };
      expect(rErr.try?.endsWith("--as-human")).toBe(false);
      const replayedRuleIds: string[] = [];
      for (const shellPath of REPLAY_SHELLS) {
        const rec = await runEmittedWithShell(
          shellPath,
          rErr.try!,
          ruleTitle,
          ruleBody,
          strictHumanAlphaTok.token,
        );
        replayedRuleIds.push(rec.id);
      }
      for (const id of replayedRuleIds) {
        expect(id).toBe(replayedRuleIds[0]);
      }

      // 3. HTTP MCP preserves exact Unicode key in JSON!
      const mcpErr = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
        in: "/ops/alpha",
        idempotency_key: `mcp:${key}`,
        about: ["service:gateway"],
        title: `MCP ${title}`,
        body,
      });
      expect(mcpErr.isError).toBe(true);
      expect(mcpErr.payload.try).toBe(
        `mind_write({ in: "/ops/alpha", idempotency_key: ${JSON.stringify(`mcp:${key}`)}, title: "<title>", body: "<body>", about: ["service:gateway-core"] })`,
      );
    }

    // F. R9 blind-audit regression: embedded NUL bytes and lone UTF-16 surrogates in idempotencyKey
    //    are rejected upfront with `invalid_input` across REST, HTTP MCP, and `rule add` (zero DB rows, zero broken shell hint!)
    for (const [label, badKey, expectedMsg] of [
      ["NUL byte", "nul\u0000suffix", "NUL"],
      ["lone surrogate", "bad\uD800key", "surrogate"],
    ] as const) {
      const restBadWrite = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${strictSubtreeTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops/alpha",
          idempotencyKey: badKey,
          about: ["service:gateway"],
          title: `Reject ${label}`,
          body: "Must fail before emitting any shell hint.",
        }),
      });
      expect(restBadWrite.status).toBe(400);
      const restBadJson = (await restBadWrite.json()) as {
        error: string;
        message: string;
        try?: string;
      };
      expect(restBadJson.error).toBe("invalid_input");
      expect(restBadJson.message).toContain(expectedMsg);
      expect(restBadJson.try).toBeUndefined();

      const mcpBadWrite = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
        in: "/ops/alpha",
        idempotency_key: badKey,
        about: ["service:gateway"],
        title: `MCP reject ${label}`,
        body: "Must reject upfront.",
      });
      expect(mcpBadWrite.isError).toBe(true);
      expect(mcpBadWrite.payload.error).toBe("invalid_input");
      expect(String(mcpBadWrite.payload.message)).toContain(expectedMsg);

      const restBadRule = await fetch(`${srv.url}/v1/rules`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${strictHumanAlphaTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops/alpha",
          idempotencyKey: badKey,
          about: ["service:gateway"],
          title: `Rule reject ${label}`,
          body: "Must reject upfront.",
        }),
      });
      expect(restBadRule.status).toBe(400);
      const restBadRuleJson = (await restBadRule.json()) as { error: string; message: string };
      expect(restBadRuleJson.error).toBe("invalid_input");
      expect(restBadRuleJson.message).toContain(expectedMsg);
    }

    // G. R10 blind-audit regressions: consistent permission-before-malformed-key & malformed-key-before-hint ordering!
    const extParent = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "r10-ext",
      name: "R10 Ext",
    });
    const mountedLeaf = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: extParent.id,
      slug: "r10-leaf",
      name: "R10 Leaf",
    });
    srv.engine.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmId: mountedLeaf.id,
    });
    srv.engine.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmId: mountedLeaf.id,
    });

    // 1. Direct ledger `appendRecord` and `captureSeabed` on read-only mount return ACCESS_DENIED even with NUL key
    await expect(
      srv.engine.ledger.appendRecord({
        actor: { id: "r7-agent", kind: "agent" },
        viewerRealmId: ops.id,
        targetRealmId: mountedLeaf.id,
        kind: "finding",
        title: "Mount direct append with NUL key",
        payload: buildWriteRecordPayload("Must fail with ACCESS_DENIED."),
        idempotencyKey: "nul\u0000suffix",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      srv.engine.ledger.captureSeabed({
        actor: { id: "r7-agent", kind: "agent" },
        viewerRealmId: ops.id,
        targetRealmId: mountedLeaf.id,
        kind: "message",
        text: "Mount direct seabed with NUL key",
        idempotencyKey: "nul\u0000suffix",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // 2. REST `POST /v1/rules` with `about: ["none"]` + NUL key:
    //    - On read-only mount -> 403 forbidden
    //    - On writable realm -> 400 invalid_input (NUL) with NO `try` hint
    const ruleMountNul = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${strictHumanAlphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "@mounted/r10-leaf",
        about: ["none"],
        idempotencyKey: "nul\u0000suffix",
        title: "Mount rule with about none + NUL",
        body: "Must return 403 forbidden.",
      }),
    });
    expect(ruleMountNul.status).toBe(403);
    expect(((await ruleMountNul.json()) as { error: string }).error).toBe("forbidden");

    const ruleAlphaNoneNul = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${strictHumanAlphaTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops/alpha",
        about: ["none"],
        idempotencyKey: "nul\u0000suffix",
        title: "Writable rule with about none + NUL",
        body: "Must reject NUL without try hint.",
      }),
    });
    expect(ruleAlphaNoneNul.status).toBe(400);
    const ruleAlphaNoneNulJson = (await ruleAlphaNoneNul.json()) as {
      error: string;
      message: string;
      try?: string;
    };
    expect(ruleAlphaNoneNulJson.error).toBe("invalid_input");
    expect(ruleAlphaNoneNulJson.message).toContain("NUL");
    expect(ruleAlphaNoneNulJson.try).toBeUndefined();

    // 3. REST `POST /v1/write` with `kind: "bogus"` + NUL key -> rejects NUL with NO `try` hint
    const writeBogusNul = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${strictSubtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops/alpha",
        kind: "bogus",
        idempotencyKey: "nul\u0000suffix",
        about: ["none"],
        title: "Bogus kind + NUL key",
        body: "Must reject NUL before kind retry hint.",
      }),
    });
    expect(writeBogusNul.status).toBe(400);
    const writeBogusNulJson = (await writeBogusNul.json()) as {
      error: string;
      message: string;
      try?: string;
    };
    expect(writeBogusNulJson.error).toBe("invalid_input");
    expect(writeBogusNulJson.message).toContain("NUL");
    expect(writeBogusNulJson.try).toBeUndefined();

    // H. R11 blind-audit regressions:
    // 1. Duplicate failing `--about` refs are ALL repaired (deduplicated) while preserving kept refs!
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: alpha.path,
      kind: "service",
      name: "kept",
    });
    const dupAboutRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${strictSubtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops/alpha",
        about: ["service:gateway", "service:kept", "SERVICE:GATEWAY"],
        title: "Duplicate missing about (case variant)",
        body: "Both exact and case-variant copies of service:gateway must be repaired.",
      }),
    });
    expect(dupAboutRes.status).toBe(404);
    const dupAboutJson = (await dupAboutRes.json()) as { try?: string };
    expect(dupAboutJson.try).toBe(
      'meru-mind write --in /ops/alpha --title "<title>" --body "<body>" --about service:gateway-core --about service:kept',
    );
    const dupAboutMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:gateway", "service:kept", "SERVICE:GATEWAY"],
      title: "Duplicate missing about MCP (case variant)",
      body: "Both copies repaired.",
    });
    expect(dupAboutMcp.isError).toBe(true);
    expect(dupAboutMcp.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", title: "<title>", body: "<body>", about: ["service:gateway-core", "service:kept"] })',
    );

    // 2. Mounted read-only `POST /v1/raw` with blank/NUL idempotencyKey returns `403 forbidden` BEFORE key validation
    const rawMountBlank = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${strictSubtreeTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "@mounted/r10-leaf",
        kind: "message",
        text: "Mount raw with blank key",
        idempotencyKey: "   ",
      }),
    });
    expect(rawMountBlank.status).toBe(403);
    expect(((await rawMountBlank.json()) as { error: string }).error).toBe("forbidden");

    // 3. Rejected `POST /v1/raw` & local CLI `raw add` (truly unbound token in open org, omitted `in`) create ZERO `/inbox` & ZERO `change_log` rows!
    const rawOpenHome = makeTempDir("meru-v0813-r11-raw-open-");
    const rawSrv = await startMindServer({
      homeDir: rawOpenHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(rawSrv);
    const rawOrg = rawSrv.engine.db.listOrgs()[0]!;
    // Omit `boundRealmId` so token gets `open-default:/` (truly unbound -> omitted `in` exercises Tier-4 lazy `/inbox`)!
    const rawTok = rawSrv.createToken({
      actorId: "raw-agent",
      actorKind: "agent",
    });
    const realmsBefore = rawSrv.engine.db.listRealms().length;
    const seqBefore = rawSrv.engine.db.getLatestChangeLogSeq(rawOrg.id);
    for (const badRawKey of ["nul\u0000suffix", "bad\uD800key", "   "]) {
      const rawBadRes = await fetch(`${rawSrv.url}/v1/raw`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          kind: "message",
          text: "Rejected raw with invalid key",
          idempotencyKey: badRawKey,
        }),
      });
      expect(rawBadRes.status).toBe(400);
      expect(((await rawBadRes.json()) as { error: string }).error).toBe("invalid_input");
      expect(rawSrv.engine.db.listRealms().length).toBe(realmsBefore);
      expect(rawSrv.engine.db.getRealmByPath(rawOrg.id, "/inbox")).toBeNull();
      expect(rawSrv.engine.db.getLatestChangeLogSeq(rawOrg.id)).toBe(seqBefore);
    }

    // Positive control: a valid unbound `POST /v1/raw` DOES lazily create `/inbox` (proves unbound routing was exercised!)
    const rawValidRes = await fetch(`${rawSrv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        kind: "message",
        text: "Valid unbound raw entry",
        idempotencyKey: "valid-raw-inbox-control",
      }),
    });
    expect(rawValidRes.status).toBe(200);
    expect(rawSrv.engine.db.getRealmByPath(rawOrg.id, "/inbox")).not.toBeNull();

    // Local CLI `raw add` in a fresh open org with blank `--idempotency-key` also creates ZERO `/inbox`!
    const rawCliHome = makeTempDir("meru-v0813-r12-raw-cli-");
    const initRawCli = await runCli(["admin", "init", "--policy", "open", "--json"], {
      MERU_MIND_HOME: rawCliHome,
    });
    expect(initRawCli.exitCode).toBe(0);
    const localRawBlank = await runCli(
      [
        "raw",
        "add",
        "--kind",
        "message",
        "--text",
        "Blank key local raw",
        "--idempotency-key",
        "   ",
        "--json",
      ],
      { MERU_MIND_HOME: rawCliHome, MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(localRawBlank.exitCode).not.toBe(0);
    expect(
      (JSON.parse(localRawBlank.stderr || localRawBlank.stdout) as { error: string }).error,
    ).toBe("invalid_input");
    const rawCliTree = await runCli(["tree", "/", "--json"], {
      MERU_MIND_HOME: rawCliHome,
      MERU_MIND_ENABLE_VECTOR: "0",
    });
    expect(rawCliTree.exitCode).toBe(0);
    expect(rawCliTree.stdout).not.toContain("/inbox");

    // I. R13 blind-audit regressions:
    // 1. Unrelated case-sensitive refs (`thing:CaseKey` + `thing:casekey`) are BOTH preserved when repairing case-variant failing refs!
    await srv.engine.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      title: "Upper CaseKey Thing",
      externalRef: "thing:CaseKey",
    });
    await srv.engine.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      title: "Lower casekey Thing",
      externalRef: "thing:casekey",
    });
    const casePreservedMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:gateway", "thing:CaseKey", "thing:casekey", "SERVICE:GATEWAY"],
      title: "Preserve case-sensitive things",
      body: "Must keep both thing:CaseKey and thing:casekey.",
    });
    expect(casePreservedMcp.isError).toBe(true);
    expect(casePreservedMcp.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", title: "<title>", body: "<body>", about: ["service:gateway-core", "thing:CaseKey", "thing:casekey"] })',
    );
    const casePreservedReplay = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:gateway-core", "thing:CaseKey", "thing:casekey"],
      title: "Preserve case-sensitive things",
      body: "Replayed with both case-sensitive refs.",
    });
    expect(casePreservedReplay.isError).toBe(false);
    const storedTags = srv.engine.db.listResourceTagsForEntry(
      String(casePreservedReplay.payload.id),
    );
    expect(storedTags.sort()).toEqual([
      "thing:CaseKey",
      "thing:casekey",
    ]);

    // 2. Local CLI `write --strict-about --as-human --actor alice` preserves `--as-human` & `--actor alice` on repair retry!
    const localHumanHome = makeTempDir("meru-v0813-r13-local-human-");
    expect(
      (await runCli(["admin", "init", "--policy", "open", "--json"], { MERU_MIND_HOME: localHumanHome }))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await runCli(
          ["object", "create", "--in", "/", "--kind", "service", "--name", "gateway-core", "--json"],
          { MERU_MIND_HOME: localHumanHome, MERU_MIND_ENABLE_VECTOR: "0" },
        )
      ).exitCode,
    ).toBe(0);
    const localHumanErrRes = await runCli(
      [
        "write",
        "--in",
        "/",
        "--about",
        "service:gateway",
        "--strict-about",
        "--as-human",
        "--actor",
        "alice",
        "--title",
        "Local human repair",
        "--body",
        "Must keep --as-human and --actor alice.",
        "--json",
      ],
      { MERU_MIND_HOME: localHumanHome, MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(localHumanErrRes.exitCode).not.toBe(0);
    const localHumanErr = JSON.parse(
      localHumanErrRes.stderr || localHumanErrRes.stdout,
    ) as { try?: string };
    expect(localHumanErr.try).toBe(
      'meru-mind write --in / --title "<title>" --body "<body>" --about service:gateway-core --strict-about --actor alice --as-human',
    );
    const localHumanCmd =
      localHumanErr.try!
        .replace(
          /^meru-mind\b/,
          `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`,
        )
        .replace('"<title>"', JSON.stringify("Local human repair"))
        .replace('"<body>"', JSON.stringify("Replayed in bash.")) + " --json";
    const { stdout: localHumanOut } = await execFileAsync(BASH_SHELL, ["-c", localHumanCmd], {
      env: {
        ...process.env,
        MERU_MIND_HOME: localHumanHome,
        MERU_MIND_ENABLE_VECTOR: "0",
      },
    });
    const localHumanRec = JSON.parse(localHumanOut) as {
      authorId: string;
      authorKind: string;
      confirmedByHuman: boolean;
    };
    expect(localHumanRec.authorId).toBe("alice");
    expect(localHumanRec.authorKind).toBe("human");
    expect(localHumanRec.confirmedByHuman).toBe(true);
  }, 90_000);

  it("12. R14 hardening: resolver-guided ref repair (Little/little, U+200B, replacement dedup), cross-command local supersede authorship + --home/--org/--strict-about=false, and MCP zero --as-human", async () => {
    const homeDir = makeTempDir("meru-v0813-r14-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });
    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "ops",
      name: "Ops",
    });
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: ops.id,
      slug: "alpha",
      name: "Alpha",
    });
    const strictSubtreeTok = srv.createToken({
      actorId: "r14-strict",
      actorKind: "agent",
      boundRealmId: alpha.id,
      writeScope: "subtree",
      strictAbout: true,
    });

    // Seed: existing object `thing:little-core`, existing `service:gateway-core`,
    // existing case-sensitive thing `thing:Little`, and existing `thing:Keep\u200BMe`.
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: "/ops/alpha",
      kind: "thing",
      name: "little-core",
    });
    const gwObj = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmRef: "/ops/alpha",
      kind: "service",
      name: "gateway-core",
    });
    await srv.engine.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      title: "Capital Little Thing",
      externalRef: "thing:Little",
    });
    const zwspRef = "thing:Keep\u200BMe";
    await srv.engine.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      title: "ZWSP Thing",
      externalRef: zwspRef,
    });

    // 1a. Existing `thing:Little` + missing `thing:little` MUST keep `thing:Little` verbatim and replace ONLY `thing:little`!
    const littleMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["thing:Little", "thing:little"],
      title: "Preserve Little",
      body: "Only missing thing:little should be replaced.",
    });
    expect(littleMcp.isError).toBe(true);
    expect(littleMcp.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", title: "<title>", body: "<body>", about: ["thing:Little", "thing:little-core"] })',
    );
    const littleReplay = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["thing:Little", "thing:little-core"],
      title: "Preserve Little",
      body: "Replayed with both Little and little-core.",
    });
    expect(littleReplay.isError).toBe(false);
    expect(srv.engine.db.listResourceTagsForEntry(String(littleReplay.payload.id))).toEqual([
      "thing:Little",
    ]);

    // 1b. Valid unrelated `thing:Keep\u200BMe` MUST survive repair losslessly (MCP JSON + REST CLI ANSI-C)!
    const zwspMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: [zwspRef, "service:gateway"],
      title: "Preserve ZWSP",
      body: "Must not strip U+200B from valid unrelated ref.",
    });
    expect(zwspMcp.isError).toBe(true);
    expect(zwspMcp.payload.try).toBe(
      `mind_write({ in: "/ops/alpha", title: "<title>", body: "<body>", about: [${JSON.stringify(zwspRef)}, "service:gateway-core"] })`,
    );

    // 1c. Replacement already present (exact or case-variant) MUST deduplicate to a single canonical ref!
    const dedupExact = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["service:gateway-core", "service:gateway"],
      title: "Dedup exact replacement",
      body: "Should not emit service:gateway-core twice.",
    });
    expect(dedupExact.isError).toBe(true);
    expect(dedupExact.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", title: "<title>", body: "<body>", about: ["service:gateway-core"] })',
    );
    const dedupCase = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      about: ["SERVICE:GATEWAY-CORE", "service:gateway"],
      title: "Dedup case-variant replacement",
      body: "Should collapse case-variant replacement into one canonical ref.",
    });
    expect(dedupCase.isError).toBe(true);
    expect(dedupCase.payload.try).toBe(
      'mind_write({ in: "/ops/alpha", title: "<title>", body: "<body>", about: ["service:gateway-core"] })',
    );
    expect(gwObj.id).toBeTruthy();

    // 2. MCP rule guidance (both direct kind:"rule" and superseding a rule) MUST NEVER emit `--as-human`!
    const directRuleMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "rule",
      title: "Direct rule over MCP",
      body: "Must not emit --as-human.",
    });
    expect(directRuleMcp.isError).toBe(true);
    expect(String(directRuleMcp.payload.try)).not.toContain("--as-human");

    const seededRule = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "rule",
      title: "Existing R14 Rule",
      payload: { body: "Must only be superseded by rules." },
    });
    const supRuleMcp = await callMcpTool(srv.url, strictSubtreeTok.token, "mind_write", {
      in: "/ops/alpha",
      kind: "decision",
      applies_when: "When reviewing R14 rules",
      supersedes: [seededRule.id],
      about: ["none"],
      title: "Supersede rule over MCP",
      body: "Must not emit --as-human.",
    });
    expect(supRuleMcp.isError).toBe(true);
    expect(String(supRuleMcp.payload.try)).not.toContain("--as-human");

    // 3. Cross-command local CLI supersede retries + `--home`, `--org`, `--strict-about=false` in multi-org store!
    const distCli = path.resolve(process.cwd(), "dist/cli.js");
    const multiHome = makeTempDir("meru-v0813-r14-multi-");
    const envClean = { MERU_MIND_ENABLE_VECTOR: "0" };
    expect(
      (await runCli(["admin", "init", "--home", multiHome, "--org", "OrgOne", "--policy", "open", "--json"], envClean))
        .exitCode,
    ).toBe(0);
    const org2Res = await runCli(
      ["org", "create", "--home", multiHome, "--name", "OrgTwo", "--policy", "open", "--json"],
      envClean,
    );
    expect(org2Res.exitCode).toBe(0);
    const org2Id = (JSON.parse(org2Res.stdout) as { org: { id: string } }).org.id;

    // Seed a rule and a finding in OrgTwo via explicit --home & --org
    const seedRuleCli = await runCli(
      [
        "rule",
        "add",
        "--home",
        multiHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--title",
        "OrgTwo Rule",
        "--body",
        "Baseline rule in OrgTwo.",
        "--as-human",
        "--actor",
        "alice",
        "--family",
        "ops",
        "--json",
      ],
      envClean,
    );
    expect(seedRuleCli.exitCode).toBe(0);
    const seedRuleId = (JSON.parse(seedRuleCli.stdout) as { id: string }).id;

    const seedFindingCli = await runCli(
      [
        "write",
        "--home",
        multiHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--title",
        "OrgTwo Finding",
        "--body",
        "Baseline finding in OrgTwo.",
        "--as-human",
        "--actor",
        "alice",
        "--family",
        "ops",
        "--json",
      ],
      envClean,
    );
    expect(seedFindingCli.exitCode).toBe(0);
    const seedFindingId = (JSON.parse(seedFindingCli.stdout) as { id: string }).id;

    // 3a. `write --as-human --actor alice --family ops --home ... --org ...` superseding a rule -> `rule add` preserves all!
    const wToRuleErrRes = await runCli(
      [
        "write",
        "--home",
        multiHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--kind",
        "decision",
        "--when",
        "When evaluating OrgTwo rules",
        "--supersedes",
        seedRuleId,
        "--title",
        "Attempt rule supersede via write",
        "--body",
        "Should suggest rule add with alice/ops/home/org.",
        "--as-human",
        "--actor",
        "alice",
        "--family",
        "ops",
        "--json",
      ],
      envClean,
    );
    expect(wToRuleErrRes.exitCode).not.toBe(0);
    const wToRuleTry = (JSON.parse(wToRuleErrRes.stderr || wToRuleErrRes.stdout) as { try: string }).try;
    const wToRuleCmdRaw = wToRuleTry.slice(wToRuleTry.indexOf("meru-mind rule add"));
    const wToRuleCmd =
      wToRuleCmdRaw
        .replace(
          /^meru-mind\b/,
          `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`,
        )
        .replace('"<title>"', JSON.stringify("Superseded OrgTwo Rule"))
        .replace('"<body>"', JSON.stringify("Replayed rule add via bash.")) + " --json";
    const { stdout: wToRuleOut } = await execFileAsync(BASH_SHELL, ["-c", wToRuleCmd], {
      env: { ...process.env, MERU_MIND_ENABLE_VECTOR: "0" },
    });
    const wToRuleRec = JSON.parse(wToRuleOut) as {
      orgId: string;
      authorId: string;
      authorKind: string;
      authorFamily: string | null;
      confirmedByHuman: boolean;
      supersedesId: string | null;
    };
    expect(wToRuleRec.orgId).toBe(org2Id);
    expect(wToRuleRec.authorId).toBe("alice");
    expect(wToRuleRec.authorKind).toBe("human");
    expect(wToRuleRec.authorFamily).toBe("ops");
    expect(wToRuleRec.confirmedByHuman).toBe(true);
    expect(wToRuleRec.supersedesId).toBe(seedRuleId);

    // 3b. `rule add --as-human --actor alice --family ops --home ... --org ...` superseding a finding -> `write` preserves all!
    const ruleToWErrRes = await runCli(
      [
        "rule",
        "add",
        "--home",
        multiHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--supersedes",
        seedFindingId,
        "--title",
        "Attempt finding supersede via rule add",
        "--body",
        "Should suggest write with alice/ops/as-human/home/org.",
        "--as-human",
        "--actor",
        "alice",
        "--family",
        "ops",
        "--json",
      ],
      envClean,
    );
    expect(ruleToWErrRes.exitCode).not.toBe(0);
    const ruleToWTry = (JSON.parse(ruleToWErrRes.stderr || ruleToWErrRes.stdout) as { try: string }).try;
    const ruleToWCmdRaw = ruleToWTry.slice(ruleToWTry.indexOf("meru-mind write"));
    const ruleToWCmd =
      ruleToWCmdRaw
        .replace(
          /^meru-mind\b/,
          `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`,
        )
        .replace('"<title>"', JSON.stringify("Superseded OrgTwo Finding"))
        .replace('"<body>"', JSON.stringify("Replayed write via bash.")) + " --json";
    const { stdout: ruleToWOut } = await execFileAsync(BASH_SHELL, ["-c", ruleToWCmd], {
      env: { ...process.env, MERU_MIND_ENABLE_VECTOR: "0" },
    });
    const ruleToWRec = JSON.parse(ruleToWOut) as {
      orgId: string;
      authorId: string;
      authorKind: string;
      authorFamily: string | null;
      confirmedByHuman: boolean;
      supersedesId: string | null;
    };
    expect(ruleToWRec.orgId).toBe(org2Id);
    expect(ruleToWRec.authorId).toBe("alice");
    expect(ruleToWRec.authorKind).toBe("human");
    expect(ruleToWRec.authorFamily).toBe("ops");
    expect(ruleToWRec.confirmedByHuman).toBe(true);
    expect(ruleToWRec.supersedesId).toBe(seedFindingId);

    // 3c. Explicit `--strict-about=false` under `MERU_MIND_STRICT_ABOUT=1` MUST survive repair retry!
    const seedDecCli = await runCli(
      [
        "write",
        "--home",
        multiHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--kind",
        "decision",
        "--when",
        "When coordinating OrgTwo decisions",
        "--title",
        "OrgTwo Decision",
        "--body",
        "Baseline decision in OrgTwo.",
        "--json",
      ],
      envClean,
    );
    expect(seedDecCli.exitCode).toBe(0);
    const seedDecId = (JSON.parse(seedDecCli.stdout) as { id: string }).id;
    const strictFalseErrRes = await runCli(
      [
        "write",
        "--home",
        multiHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--kind",
        "finding",
        "--supersedes",
        seedDecId,
        "--about",
        "service:unregistered-tag",
        "--strict-about=false",
        "--title",
        "Supersede decision with loose tag",
        "--body",
        "Must keep --strict-about=false under env MERU_MIND_STRICT_ABOUT=1.",
        "--json",
      ],
      { ...envClean, MERU_MIND_STRICT_ABOUT: "1" },
    );
    expect(strictFalseErrRes.exitCode).not.toBe(0);
    const strictFalseTry = (
      JSON.parse(strictFalseErrRes.stderr || strictFalseErrRes.stdout) as { try: string }
    ).try;
    expect(strictFalseTry).toContain("--strict-about=false");
    const strictFalseDecisionCmdRaw = strictFalseTry
      .split(" | ")[1]!
      .replace(/^Change standing choice -> /, "");
    const strictFalseCmd =
      strictFalseDecisionCmdRaw
        .replace(
          /^meru-mind\b/,
          `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`,
        )
        .replace("<when it applies>", "When applying OrgTwo loose-tag updates")
        .replace('"<title>"', JSON.stringify("Supersede decision with loose tag"))
        .replace('"<body>"', JSON.stringify("Replayed under MERU_MIND_STRICT_ABOUT=1.")) + " --json";
    const { stdout: strictFalseOut } = await execFileAsync(BASH_SHELL, ["-c", strictFalseCmd], {
      env: { ...process.env, MERU_MIND_ENABLE_VECTOR: "0", MERU_MIND_STRICT_ABOUT: "1" },
    });
    const strictFalseRec = JSON.parse(strictFalseOut) as {
      id: string;
      supersedesId: string | null;
    };
    expect(strictFalseRec.supersedesId).toBe(seedDecId);
  });

  it("13. R15 hardening: write->rule add --strict-about=false, trailing-space --home, order-independent ambiguity dedup, stdio MCP idempotency_key & Unicode code-point threshold", async () => {
    const distCli = path.resolve(process.cwd(), "dist/cli.js");
    const envClean = { MERU_MIND_ENABLE_VECTOR: "0" };

    // 1 & 2. Multi-org store whose `--home` directory name ends with a trailing space!
    const parentTmp = makeTempDir("meru-v0813-r15-parent-");
    const trailingSpaceHome = path.join(parentTmp, "store with trailing space ");
    fs.mkdirSync(trailingSpaceHome, { recursive: true });
    expect(
      (
        await runCli(
          ["admin", "init", "--home", trailingSpaceHome, "--org", "OrgA", "--policy", "open", "--json"],
          envClean,
        )
      ).exitCode,
    ).toBe(0);
    const org2Res = await runCli(
      ["org", "create", "--home", trailingSpaceHome, "--name", "OrgB", "--policy", "open", "--json"],
      envClean,
    );
    expect(org2Res.exitCode).toBe(0);
    const org2Id = (JSON.parse(org2Res.stdout) as { org: { id: string } }).org.id;

    const seededRuleRes = await runCli(
      [
        "rule",
        "add",
        "--home",
        trailingSpaceHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--title",
        "Trailing Space Rule",
        "--body",
        "Baseline rule.",
        "--as-human",
        "--actor",
        "alice",
        "--family",
        "ops",
        "--json",
      ],
      envClean,
    );
    expect(seededRuleRes.exitCode).toBe(0);
    const seededRuleId = (JSON.parse(seededRuleRes.stdout) as { id: string }).id;

    // `write --strict-about=false` superseding a rule under `MERU_MIND_STRICT_ABOUT=1` with trailing-space `--home`!
    const wToRuleStrictFalse = await runCli(
      [
        "write",
        "--home",
        trailingSpaceHome,
        "--org",
        org2Id,
        "--in",
        "/",
        "--kind",
        "decision",
        "--when",
        "When superseding rules with loose tags",
        "--supersedes",
        seededRuleId,
        "--about",
        "service:unregistered-r15-tag",
        "--strict-about=false",
        "--title",
        "Supersede rule with loose tag",
        "--body",
        "Must keep --strict-about=false and trailing-space --home.",
        "--as-human",
        "--actor",
        "alice",
        "--family",
        "ops",
        "--json",
      ],
      { ...envClean, MERU_MIND_STRICT_ABOUT: "1" },
    );
    expect(wToRuleStrictFalse.exitCode).not.toBe(0);
    const wToRuleTry = (
      JSON.parse(wToRuleStrictFalse.stderr || wToRuleStrictFalse.stdout) as { try: string }
    ).try;
    expect(wToRuleTry).toContain("--strict-about=false");
    const wToRuleCmd =
      wToRuleTry
        .slice(wToRuleTry.indexOf("meru-mind rule add"))
        .replace(
          /^meru-mind\b/,
          `${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(distCli)}`,
        )
        .replace('"<title>"', JSON.stringify("Superseded Trailing Space Rule"))
        .replace('"<body>"', JSON.stringify("Replayed rule add with trailing space home.")) + " --json";
    const { stdout: wToRuleOut } = await execFileAsync(BASH_SHELL, ["-c", wToRuleCmd], {
      env: { ...process.env, MERU_MIND_ENABLE_VECTOR: "0", MERU_MIND_STRICT_ABOUT: "1" },
    });
    const wToRuleRec = JSON.parse(wToRuleOut) as {
      orgId: string;
      authorId: string;
      authorKind: string;
      authorFamily: string | null;
      confirmedByHuman: boolean;
      supersedesId: string | null;
    };
    expect(wToRuleRec.orgId).toBe(org2Id);
    expect(wToRuleRec.authorId).toBe("alice");
    expect(wToRuleRec.authorKind).toBe("human");
    expect(wToRuleRec.authorFamily).toBe("ops");
    expect(wToRuleRec.confirmedByHuman).toBe(true);
    expect(wToRuleRec.supersedesId).toBe(seededRuleId);

    // 3. Order-independent exact-object AMBIGUOUS_REF deduplication + 5. Unicode code-point threshold
    const homeDir = makeTempDir("meru-v0813-r15-srv-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    const left = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "left",
      name: "Left",
    });
    const right = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "right",
      name: "Right",
    });
    const leftDupe = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: "/left",
      kind: "service",
      name: "dupe",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: "/right",
      kind: "service",
      name: "dupe",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAdmin,
      viewerRealmId: root.id,
      objectId: leftDupe.id,
      add: ["leftdupe"],
      orgAdmin: true,
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: "/left",
      kind: "service",
      name: "x\u{10400}\u{10401}y",
    });
    const tok = srv.createToken({
      actorId: "r15-agent",
      actorKind: "agent",
      boundRealmId: root.id,
      strictAbout: true,
    });

    const ambOrder1 = await callMcpTool(srv.url, tok.token, "mind_write", {
      in: "/left",
      about: ["service:dupe", "service:leftdupe"],
      title: "Ambiguous order 1",
      body: "Must collapse alias to single canonical ref regardless of order.",
    });
    const ambOrder2 = await callMcpTool(srv.url, tok.token, "mind_write", {
      in: "/left",
      about: ["service:leftdupe", "service:dupe"],
      title: "Ambiguous order 2",
      body: "Must collapse alias to single canonical ref regardless of order.",
    });
    expect(ambOrder1.isError).toBe(true);
    expect(ambOrder2.isError).toBe(true);
    expect(ambOrder1.payload.try).toBe(
      'mind_write({ in: "/left", title: "<title>", body: "<body>", about: ["/left/service:dupe"] })',
    );
    expect(ambOrder2.payload.try).toBe(ambOrder1.payload.try);

    // When an active `thing` with `externalRef: "service:leftdupe"` exists, BOTH orders MUST preserve it
    // (active-thing precedence beats alias deduplication) and persist `thingId` on replay!
    const leftDupeThing = await srv.engine.ledger.createThing({
      actor: humanAdmin,
      viewerRealmId: left.id,
      title: "Leftdupe Active Thing",
      externalRef: "service:leftdupe",
    });
    const ambThing1 = await callMcpTool(srv.url, tok.token, "mind_write", {
      in: "/left",
      about: ["service:dupe", "service:leftdupe"],
      title: "Ambiguous + thing order 1",
      body: "Must preserve active thing link in forward order.",
    });
    const ambThing2 = await callMcpTool(srv.url, tok.token, "mind_write", {
      in: "/left",
      about: ["service:leftdupe", "service:dupe"],
      title: "Ambiguous + thing order 2",
      body: "Must preserve active thing link in reverse order.",
    });
    expect(ambThing1.isError).toBe(true);
    expect(ambThing2.isError).toBe(true);
    expect(ambThing1.payload.try).toBe(
      'mind_write({ in: "/left", title: "<title>", body: "<body>", about: ["/left/service:dupe", "service:leftdupe"] })',
    );
    expect(ambThing2.payload.try).toBe(
      'mind_write({ in: "/left", title: "<title>", body: "<body>", about: ["service:leftdupe", "/left/service:dupe"] })',
    );
    const ambThingReplay = await callMcpTool(srv.url, tok.token, "mind_write", {
      in: "/left",
      about: ["/left/service:dupe", "service:leftdupe"],
      title: "Ambiguous + thing replayed",
      body: "Replayed with active thing preserved.",
    });
    expect(ambThingReplay.isError).toBe(false);
    expect(srv.engine.db.getRecord(String(ambThingReplay.payload.id))?.thingId).toBe(
      leftDupeThing.id,
    );

    // 2 astral code points (4 UTF-16 units) MUST NOT trigger 4-code-point substring suggestion!
    const astralMiss = await callMcpTool(srv.url, tok.token, "mind_write", {
      in: "/left",
      about: ["service:\u{10400}\u{10401}"],
      title: "Astral 2 code points",
      body: "Must not match 4-code-point threshold.",
    });
    expect(astralMiss.isError).toBe(true);
    expect(astralMiss.payload.candidates ?? []).toEqual([]);

    // 4. Stdio MCP `mind_write` preserves quoted `--as-human` in `idempotency_key` and strips standalone `--as-human`!
    const stdioHome = makeTempDir("meru-v0813-r15-stdio-");
    expect(
      (await runCli(["admin", "init", "--home", stdioHome, "--policy", "open", "--json"], envClean))
        .exitCode,
    ).toBe(0);
    const stdioSeedRule = await runCli(
      [
        "rule",
        "add",
        "--home",
        stdioHome,
        "--in",
        "/",
        "--title",
        "Stdio Rule",
        "--body",
        "Rule body.",
        "--as-human",
        "--json",
      ],
      envClean,
    );
    expect(stdioSeedRule.exitCode).toBe(0);
    const sRuleId = (JSON.parse(stdioSeedRule.stdout) as { id: string }).id;
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const stdioClient = new Client({ name: "v0813-r15-stdio", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--no-warnings", path.resolve("dist/mcp.js")],
      env: {
        ...process.env,
        MERU_MIND_HOME: stdioHome,
        MERU_MIND_ENABLE_VECTOR: "0",
      },
    });
    await stdioClient.connect(transport);
    try {
      const stdioSup = await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: "/",
          kind: "decision",
          applies_when: "When evaluating stdio rules",
          supersedes: [sRuleId],
          idempotency_key: "r15 --as-human value",
          title: "Try supersede rule",
          body: "Should preserve quoted key and omit standalone --as-human.",
        },
      });
      const text =
        (stdioSup.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      const payload = JSON.parse(text) as { try?: string };
      expect(payload.try).toContain("--idempotency-key 'r15 --as-human value'");
      expect(payload.try?.replace("'r15 --as-human value'", "")).not.toContain("--as-human");
    } finally {
      await stdioClient.close();
    }
  });
});
