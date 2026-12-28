import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWriteEcho,
  collectDoctorGovernanceContext,
  computeGuidanceDigest,
  createMindEngine,
  createSurfaceMcpServer,
  createVisibilityHelpers,
  CURRENT_SCHEMA_VERSION,
  formatApplicableGuidanceFooter,
  formatBriefMarkdown,
  formatDoctorMarkdown,
  formatLsMarkdown,
  formatSearchMarkdown,
  formatShortGuidanceDigest,
  formatShowMarkdown,
  LocalMindSurface,
  MindError,
  RemoteMindSurface,
  resolveAccessScope,
  restoreWritablePermissions,
  runRealmDoctor,
  SqliteDb,
  startMindServer,
  type Actor,
  type ApplicableGuidance,
  type BriefOutput,
  type DoctorReport,
  type LedgerRecord,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_BIN = path.join(REPO_ROOT, "dist", "cli.js");

const METHODOLOGY_CANARY = "CANARY-METH-SECRET-STEP-9917";
const METHODOLOGY_BODY_WITH_CANARY = [
  "## 何时用",
  "准备线上常规发布并需要人工审批构建号时使用。",
  "## 步骤",
  `1. 核对镜像摘要并记录校验串 ${METHODOLOGY_CANARY}。`,
  "2. 提交待审批生产构建。",
  "## 完成定义",
  "构建号已回读且状态为待审批。",
  "## 受控入口",
  "受控发布入口：release-pilot",
].join("\n");

const METHODOLOGY_BODY_SIMPLE = [
  "## When to use",
  "When debugging a recurring issue.",
  "## Steps",
  "1. Abstract from instance to class.",
  "2. Find structural root cause.",
  "## Definition of Done",
  "Guardrail added and verified.",
  "## Controlled References",
  "None",
].join("\n");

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
  opts: { env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_HOME;
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_ACTOR_ID;
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return execFileAsync(process.execPath, ["--no-warnings", CLI_BIN, ...args], {
    env,
    cwd: opts.cwd ?? os.tmpdir(),
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function callHttpMcpTool(params: {
  srvUrl: string;
  token: string;
  name: string;
  args: Record<string, unknown>;
}): Promise<{
  isError: boolean;
  rawText: string;
  payload: Record<string, unknown>;
}> {
  const headers = {
    Authorization: `Bearer ${params.token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const initRes = await fetch(`${params.srvUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "v095-s2a-http-mcp", version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id");
  const toolHeaders: Record<string, string> = { ...headers };
  if (sessionId) toolHeaders["mcp-session-id"] = sessionId;

  const callRes = await fetch(`${params.srvUrl}/mcp`, {
    method: "POST",
    headers: toolHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: params.name, arguments: params.args },
    }),
  });
  expect(callRes.status).toBe(200);
  const raw = await callRes.text();
  let jsonRpc: {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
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
    rawText: text,
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    restoreWritablePermissions(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.9.5 Slice 2a — Six-Entry applicableGuidance, Stable Digest, Doctor Inventory & Onboarding", () => {
  it("1. All 6 entry points return consistent applicableGuidance + matching digest across LocalSurface, HTTP REST, CLI, stdio MCP & HTTP MCP (plus empty-org omission & redacted/historical show)", async () => {
    // 1a. Empty org STILL returns applicableGuidance with status="complete" & stable non-null empty digest in JSON,
    //     while keeping empty Markdown output clean (no empty `> 规矩` footer).
    const emptyHome = makeTempDir("meru-v095-s2a-empty-");
    const emptyEngine = await createMindEngine({
      homeDir: emptyHome,
      enableVector: false,
    });
    openEngines.push(emptyEngine);
    const { rootRealm: emptyRoot } = emptyEngine.ledger.createOrg({
      name: "EmptyOrg",
      policy: "open",
    });
    const emptyActor: Actor = { id: "agent-empty", kind: "agent" };
    const emptyDigest = computeGuidanceDigest([]);
    const emptyBrief = emptyEngine.sea.brief({
      actor: emptyActor,
      viewerRealmId: emptyRoot.id,
      target: "/",
    });
    expect(emptyBrief.applicableGuidance).toBeDefined();
    expect(emptyBrief.applicableGuidance!.status).toBe("complete");
    expect(emptyBrief.applicableGuidance!.binding).toEqual([]);
    expect(emptyBrief.applicableGuidance!.bindingCount).toBe(0);
    expect(emptyBrief.applicableGuidance!.methodologies).toEqual([]);
    expect(emptyBrief.applicableGuidance!.methodologyCount).toBe(0);
    expect(emptyBrief.applicableGuidance!.digest).toBe(emptyDigest);
    expect(formatApplicableGuidanceFooter(emptyBrief.applicableGuidance)).toBeNull();
    expect(emptyBrief.governanceStats).toBeDefined();
    expect(emptyBrief.governanceStats!.bindingCount).toBe(0);
    const emptyLs = await emptyEngine.sea.ls({
      actor: emptyActor,
      viewerRealmId: emptyRoot.id,
      ref: "/",
    });
    expect(emptyLs.applicableGuidance).toBeDefined();
    expect(emptyLs.applicableGuidance!.status).toBe("complete");
    expect(emptyLs.applicableGuidance!.digest).toBe(emptyDigest);
    expect(formatLsMarkdown(emptyLs)).not.toContain("> 规矩");

    // 1b. Live server + full 6-entry parity across HTTP REST, HTTP MCP, Remote CLI, LocalSurface, Local CLI & stdio MCP
    const srvHome = makeTempDir("meru-v095-s2a-six-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      actorRole: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });

    await admin.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Operations",
      scope: "Include: ops releases & services. Exclude: marketing.",
    });
    await admin.createObject({
      in: "/ops",
      kind: "service",
      name: "api",
    });

    const rootRule = await admin.addRule({
      in: "/",
      title: "生产变更前必须取得人工批准",
      body: "所有生产环境写入必须先走人工授权流程。",
    });
    const opsRule = await admin.addRule({
      in: "/ops",
      title: "Ops 变更必须同步回读状态",
      body: "变更完成后必须读取实际状态确认生效。",
    });
    const apiRule = await admin.addRule({
      in: "/ops",
      title: "发布 service:api 前必须核对镜像摘要",
      body: "校验不可变 SHA-256 镜像摘要后再触发发布。",
      about: ["service:api"],
    });
    const opsMeth = await admin.addRule({
      in: "/ops",
      subtype: "methodology",
      title: "当准备常规生产发布时 → 生产发布引航",
      body: METHODOLOGY_BODY_WITH_CANARY,
    });
    const apiMeth = await admin.addRule({
      in: "/ops",
      subtype: "methodology",
      title: "When debugging service:api -> API triage checklist",
      body: METHODOLOGY_BODY_SIMPLE,
      about: ["service:api"],
    });

    const unboundRec = await admin.write({
      in: "/ops",
      kind: "finding",
      title: "Ops general note about alpha-token-unbound",
      body: "General ops observation without specific object binding.",
      about: ["none"],
    });
    const apiRecV1 = await admin.write({
      in: "/ops",
      kind: "finding",
      title: "API v1 observation beta-token-api",
      body: "Long API body ".repeat(250),
      about: ["service:api"],
    });
    const apiRecV2 = await admin.write({
      in: "/ops",
      kind: "finding",
      title: "API v2 observation beta-token-api",
      body: "Updated API observation.",
      about: ["service:api"],
      supersedes: [apiRecV1.record.id],
    });
    const redactedRec = await admin.write({
      in: "/ops",
      kind: "finding",
      title: "To be redacted",
      body: "Temporary sensitive content.",
      about: ["service:api"],
    });
    await admin.redact({
      entryId: redactedRec.record.id,
      reason: "test redaction",
    });

    const agentTok = await admin.createToken({
      actorId: "agent-ops",
      actorKind: "agent",
      boundRealmRef: "/ops",
    });
    const agent = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: agentTok.token,
    });

    // --- Target A: Realm /ops (wall rules = [rootRule, opsRule]; unbound meth = [opsMeth]) ---
    const showRealmRes = await agent.show({ ref: "/ops" });
    expect(showRealmRes.refType).toBe("realm");
    if (showRealmRes.refType !== "realm") throw new Error("unreachable");
    const realmG = showRealmRes.applicableGuidance!;
    expect(realmG).toBeDefined();
    expect(showRealmRes.brief.applicableGuidance).toEqual(realmG);
    expect(realmG.status).toBe("complete");
    expect(realmG.digest).toMatch(/^g1:[0-9a-f]{64}$/);
    expect(realmG.binding.map((r) => r.id).sort()).toEqual(
      [rootRule.id, opsRule.id].sort(),
    );
    expect(realmG.methodologies.map((m) => m.id)).toEqual([opsMeth.id]);
    expect(showRealmRes.brief.middleMind.methodologies?.map((m) => m.id).sort()).toEqual(
      [opsMeth.id, apiMeth.id].sort(),
    );
    // NEVER leak methodology body in brief JSON or Markdown
    expect(JSON.stringify(showRealmRes)).not.toContain(METHODOLOGY_CANARY);
    const briefMd = formatShowMarkdown(showRealmRes);
    expect(briefMd).toContain(`digest ${formatShortGuidanceDigest(realmG.digest)}`);
    expect(briefMd).toContain("## Methodologies (2)");
    expect(briefMd).toContain("若当前任务匹配以下任一触发条件");
    expect(briefMd).not.toContain(METHODOLOGY_CANARY);

    // Check digest matches across show <unboundRec>, ls /ops (only unbound entry), search --in /ops (hitting unboundRec), and write --in /ops --about none!
    const showUnbound = await agent.show({ ref: unboundRec.record.id });
    expect(showUnbound.refType).toBe("entry");
    if (showUnbound.refType !== "entry") throw new Error("unreachable");
    expect(showUnbound.applicableGuidance?.digest).toBe(realmG.digest);
    expect(showUnbound.applicableGuidance?.binding.map((r) => r.id).sort()).toEqual(
      [rootRule.id, opsRule.id].sort(),
    );

    const searchUnbound = await agent.search({
      query: "alpha-token-unbound",
      in: "/ops",
    });
    expect(searchUnbound.applicableGuidance?.digest).toBe(realmG.digest);

    const writeUnbound = await agent.write({
      in: "/ops",
      kind: "finding",
      title: "Another unbound ops note",
      body: "Checks write digest matches realm wall.",
      about: ["none"],
    });
    expect(writeUnbound.applicableGuidance?.digest).toBe(realmG.digest);
    expect(writeUnbound.guidanceDigest).toBe(realmG.digest);
    expect(writeUnbound.boundRules?.map((r) => r.id).sort()).toEqual(
      [rootRule.id, opsRule.id].sort(),
    );

    // --- Target B: Object service:api (wall + object rules = [rootRule, opsRule, apiRule]; meths = [opsMeth, apiMeth]) ---
    const showObjRes = await agent.show({ ref: "service:api" });
    expect(showObjRes.refType).toBe("object");
    if (showObjRes.refType !== "object") throw new Error("unreachable");
    const objG = showObjRes.applicableGuidance!;
    expect(objG).toBeDefined();
    expect(showObjRes.card.applicableGuidance).toEqual(objG);
    expect(objG.status).toBe("complete");
    expect(objG.digest).toMatch(/^g1:[0-9a-f]{64}$/);
    expect(objG.digest).not.toBe(realmG.digest); // includes apiRule!
    expect(objG.binding.map((r) => r.id).sort()).toEqual(
      [rootRule.id, opsRule.id, apiRule.id].sort(),
    );
    expect(objG.methodologies.map((m) => m.id).sort()).toEqual(
      [opsMeth.id, apiMeth.id].sort(),
    );
    expect(showObjRes.card.methodologies?.map((m) => m.id).sort()).toEqual(
      [opsMeth.id, apiMeth.id].sort(),
    );
    expect(JSON.stringify(showObjRes)).not.toContain(METHODOLOGY_CANARY);
    const objMd = formatShowMarkdown(showObjRes);
    expect(objMd).toContain(`## 规矩 (3) · digest ${formatShortGuidanceDigest(objG.digest)}`);
    expect(objMd).toContain("## 方法论 (2)");
    expect(objMd).toContain("若当前任务匹配以下任一触发条件");
    expect(objMd).not.toContain(METHODOLOGY_CANARY);

    // show <rec> on active entry, historical (superseded) entry, AND paginated --chars / --cursor continuation window!
    const showApiV2 = await agent.show({ ref: apiRecV2.record.id });
    expect(showApiV2.refType).toBe("entry");
    if (showApiV2.refType !== "entry") throw new Error("unreachable");
    expect(showApiV2.applicableGuidance?.digest).toBe(objG.digest);

    const showHistoricalV1 = await agent.show({
      ref: apiRecV1.record.id,
      chars: 200,
    });
    expect(showHistoricalV1.refType).toBe("entry");
    if (showHistoricalV1.refType !== "entry") throw new Error("unreachable");
    expect(showHistoricalV1.applicableGuidance?.digest).toBe(objG.digest);
    expect(showHistoricalV1.window.nextCursor).toBeTruthy();

    const showHistoricalCont = await agent.show({
      ref: apiRecV1.record.id,
      chars: 200,
      cursor: showHistoricalV1.window.nextCursor!,
    });
    expect(showHistoricalCont.refType).toBe("entry");
    if (showHistoricalCont.refType !== "entry") throw new Error("unreachable");
    expect(showHistoricalCont.applicableGuidance?.digest).toBe(objG.digest);
    const contMd = formatShowMarkdown(showHistoricalCont);
    expect(contMd).toContain(`digest ${formatShortGuidanceDigest(objG.digest)}`);
    expect(contMd).toContain("若当前任务匹配以下任一触发条件");

    // Redacted entry returns status: "withheld", digest: null
    const showRedacted = await agent.show({ ref: redactedRec.record.id });
    expect(showRedacted.refType).toBe("entry");
    if (showRedacted.refType !== "entry") throw new Error("unreachable");
    expect(showRedacted.applicableGuidance?.status).toBe("withheld");
    expect(showRedacted.applicableGuidance?.digest).toBeNull();
    expect(showRedacted.applicableGuidance?.bindingCount).toBe(0);

    // Direct `show <rec_M>` DOES return full methodology body + guidanceKind: "methodology"
    const showMeth = await agent.show({ ref: opsMeth.id });
    expect(showMeth.refType).toBe("entry");
    if (showMeth.refType !== "entry") throw new Error("unreachable");
    expect(showMeth.content).toContain(METHODOLOGY_CANARY);
    expect(
      showMeth.entry.kind === "record" ? showMeth.entry.guidanceKind : null,
    ).toBe("methodology");
    expect(formatShowMarkdown(showMeth)).toContain("[rule/methodology]");

    // ls service:api, search --about service:api, write --about service:api ALL match objG.digest!
    const lsApi = await agent.ls({ ref: "service:api" });
    expect(lsApi.applicableGuidance?.digest).toBe(objG.digest);
    expect(
      lsApi.items.find((i) => i.id === apiRule.id)?.guidanceKind,
    ).toBe("binding");
    expect(
      lsApi.items.find((i) => i.id === apiMeth.id)?.guidanceKind,
    ).toBe("methodology");
    expect(formatLsMarkdown(lsApi)).toContain(
      `digest ${formatShortGuidanceDigest(objG.digest)}`,
    );

    const searchApi = await agent.search({
      query: "beta-token-api",
      about: "service:api",
    });
    expect(searchApi.applicableGuidance?.digest).toBe(objG.digest);
    expect(formatSearchMarkdown(searchApi)).toContain(
      `digest ${formatShortGuidanceDigest(objG.digest)}`,
    );

    // Empty search with explicit --about service:api still delivers objG.digest!
    const searchApiEmpty = await agent.search({
      query: "no-such-phrase-xyz-999",
      about: "service:api",
    });
    expect(searchApiEmpty.items).toHaveLength(0);
    expect(searchApiEmpty.applicableGuidance?.digest).toBe(objG.digest);

    const writeApi = await agent.write({
      in: "/ops",
      kind: "finding",
      title: "API write parity check",
      body: "Verifying write digest parity.",
      about: ["service:api"],
    });
    expect(writeApi.applicableGuidance?.digest).toBe(objG.digest);
    expect(writeApi.guidanceDigest).toBe(objG.digest);

    // --- HTTP MCP (`/mcp`) parity for ALL 6 entry points ---
    const mcpRealm = await callHttpMcpTool({
      srvUrl: srv.url,
      token: agentTok.token,
      name: "mind_show",
      args: { ref: "/ops" },
    });
    expect((mcpRealm.payload.applicableGuidance as ApplicableGuidance).digest).toBe(
      realmG.digest,
    );

    const mcpObj = await callHttpMcpTool({
      srvUrl: srv.url,
      token: agentTok.token,
      name: "mind_show",
      args: { ref: "service:api" },
    });
    expect((mcpObj.payload.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );

    const mcpRec = await callHttpMcpTool({
      srvUrl: srv.url,
      token: agentTok.token,
      name: "mind_show",
      args: { ref: apiRecV2.record.id },
    });
    expect((mcpRec.payload.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );

    const mcpLs = await callHttpMcpTool({
      srvUrl: srv.url,
      token: agentTok.token,
      name: "mind_ls",
      args: { ref: "service:api" },
    });
    expect((mcpLs.payload.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );

    const mcpSearch = await callHttpMcpTool({
      srvUrl: srv.url,
      token: agentTok.token,
      name: "mind_search",
      args: { query: "beta-token-api", about: "service:api" },
    });
    expect((mcpSearch.payload.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );

    const mcpWrite = await callHttpMcpTool({
      srvUrl: srv.url,
      token: agentTok.token,
      name: "mind_write",
      args: {
        in: "/ops",
        kind: "finding",
        title: "HTTP MCP write parity",
        body: "Written via /mcp.",
        about: ["service:api"],
      },
    });
    expect((mcpWrite.payload.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );
    expect(mcpWrite.payload.guidanceDigest).toBe(objG.digest);

    // --- Remote CLI parity (JSON + Markdown) ---
    const remoteCliWriteJson = JSON.parse(
      (
        await runCli(
          [
            "write",
            "--in",
            "/ops",
            "--about",
            "service:api",
            "--title",
            "Remote CLI write parity",
            "--body",
            "Checking remote CLI guidance projection.",
            "--json",
          ],
          { env: { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token } },
        )
      ).stdout,
    ) as { applicableGuidance?: ApplicableGuidance; guidanceDigest?: string };
    expect(remoteCliWriteJson.applicableGuidance?.digest).toBe(objG.digest);
    expect(remoteCliWriteJson.guidanceDigest).toBe(objG.digest);

    const remoteCliWriteMd = (
      await runCli(
        [
          "write",
          "--in",
          "/ops",
          "--about",
          "service:api",
          "--title",
          "Remote CLI write md check",
          "--body",
          "Checking remote CLI markdown footer.",
        ],
        { env: { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token } },
      )
    ).stdout;
    expect(remoteCliWriteMd).toContain(
      `digest ${formatShortGuidanceDigest(objG.digest)}`,
    );
    expect(remoteCliWriteMd).toContain("若当前任务匹配以下任一触发条件");

    await agent.close();
    await admin.close();
    await srv.close();
    openServers.pop();

    // --- After closing server: verify Local CLI + stdio MCP return the EXACT SAME digests on the same SQLite store! ---
    const opsRealmId = (
      JSON.parse(
        (
          await runCli(["show", "/ops", "--json"], {
            env: { MERU_MIND_HOME: srvHome },
          })
        ).stdout,
      ) as { brief: { realm: { id: string } }; applicableGuidance?: ApplicableGuidance }
    );
    expect(opsRealmId.applicableGuidance?.digest).toBe(realmG.digest);

    const localCliWrite = JSON.parse(
      (
        await runCli(
          [
            "write",
            "--in",
            "/ops",
            "--about",
            "service:api",
            "--title",
            "Local CLI write parity",
            "--body",
            "Local CLI check.",
            "--json",
          ],
          { env: { MERU_MIND_HOME: srvHome } },
        )
      ).stdout,
    ) as { applicableGuidance?: ApplicableGuidance; guidanceDigest?: string };
    expect(localCliWrite.applicableGuidance?.digest).toBe(objG.digest);
    expect(localCliWrite.guidanceDigest).toBe(objG.digest);

    const stdioMcp = await createMindMcpServer({
      homeDir: srvHome,
      actorId: "stdio-agent",
      viewerRealmId: opsRealmId.brief.realm.id,
    });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(t1);
    const stdioClient = new Client({ name: "v095-stdio-test", version: "1.0.0" });
    await stdioClient.connect(t2);

    const parseMcpRes = (r: Awaited<ReturnType<typeof stdioClient.callTool>>) =>
      JSON.parse(
        ((r.content as Array<{ text?: string }>)?.[0]?.text ?? "{}"),
      ) as Record<string, unknown>;

    const sShowRealm = parseMcpRes(
      await stdioClient.callTool({ name: "mind_show", arguments: { ref: "/ops" } }),
    );
    expect((sShowRealm.applicableGuidance as ApplicableGuidance).digest).toBe(
      realmG.digest,
    );
    const sShowObj = parseMcpRes(
      await stdioClient.callTool({
        name: "mind_show",
        arguments: { ref: "service:api" },
      }),
    );
    expect((sShowObj.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );
    const sShowRec = parseMcpRes(
      await stdioClient.callTool({
        name: "mind_show",
        arguments: { ref: apiRecV2.record.id },
      }),
    );
    expect((sShowRec.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );
    const sLs = parseMcpRes(
      await stdioClient.callTool({
        name: "mind_ls",
        arguments: { ref: "service:api" },
      }),
    );
    expect((sLs.applicableGuidance as ApplicableGuidance).digest).toBe(objG.digest);
    const sSearch = parseMcpRes(
      await stdioClient.callTool({
        name: "mind_search",
        arguments: { query: "beta-token-api", about: "service:api" },
      }),
    );
    expect((sSearch.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );
    const sWrite = parseMcpRes(
      await stdioClient.callTool({
        name: "mind_write",
        arguments: {
          in: "/ops",
          title: "Stdio MCP write parity",
          body: "Written via stdio MCP.",
          about: ["service:api"],
        },
      }),
    );
    expect((sWrite.applicableGuidance as ApplicableGuidance).digest).toBe(
      objG.digest,
    );
    expect(sWrite.guidanceDigest).toBe(objG.digest);

    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();
  });

  it("2. Digest stability & sensitivity: changes on content/supersede/redact/visible-bind/move; UNCHANGED on methodology add/edit or hidden sibling binding changes (zero hidden-binding oracle)", async () => {
    const homeDir = makeTempDir("meru-v095-s2a-digest-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DigestOrg",
      policy: "tree",
    });
    const human: Actor = { id: "admin", kind: "human" };
    const agentA: Actor = { id: "agent-a", kind: "agent" };

    const realmA = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
      scope: "Team A work",
    });
    const realmB = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
      scope: "Team B work",
    });
    const realmSub = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: realmA.id,
      slug: "sub",
      name: "Team A Sub",
      scope: "Sub-realm",
    });

    const visObjA = engine.objects.createObject({
      actor: human,
      viewerRealmId: realmA.id,
      targetRealmRef: "/team-a",
      kind: "service",
      name: "api",
    });
    const hiddenObjB1 = engine.objects.createObject({
      actor: human,
      viewerRealmId: realmB.id,
      kind: "service",
      name: "secret-b1",
    });
    const hiddenObjB2 = engine.objects.createObject({
      actor: human,
      viewerRealmId: realmB.id,
      kind: "service",
      name: "secret-b2",
    });

    const rootRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Root binding invariant",
      payload: { body: "Always check tests." },
    });
    const aRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: realmA.id,
      kind: "rule",
      title: "Team A binding invariant",
      payload: { body: "Use structured logs." },
    });

    const getDigestForA = () =>
      engine.sea.brief({
        actor: agentA,
        viewerRealmId: realmA.id,
        target: "/team-a",
      }).applicableGuidance!.digest!;

    const d0 = getDigestForA();
    expect(d0).toMatch(/^g1:[0-9a-f]{64}$/);
    expect(formatShortGuidanceDigest(d0)).toMatch(/^g1:[0-9a-f]{12}$/);

    // 2a. Stability across different searches / timestamps
    await engine.ledger.appendRecord({
      actor: agentA,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Alpha note one",
      payload: { body: "alpha-query-one" },
    });
    await engine.ledger.appendRecord({
      actor: agentA,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Beta note two",
      payload: { body: "beta-query-two" },
    });
    const s1 = await engine.sea.search({
      actor: agentA,
      viewerRealmId: realmA.id,
      query: "alpha-query-one",
    });
    const s2 = await engine.sea.search({
      actor: agentA,
      viewerRealmId: realmA.id,
      query: "beta-query-two",
    });
    expect(s1.applicableGuidance?.digest).toBe(d0);
    expect(s2.applicableGuidance?.digest).toBe(d0);

    // 2b. Adding & superseding a methodology MUST NOT change binding digest!
    const methV1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "When debugging -> four-step check v1",
      payload: { body: METHODOLOGY_BODY_SIMPLE },
    });
    expect(getDigestForA()).toBe(d0);

    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "When debugging -> four-step check v2",
      payload: { body: METHODOLOGY_BODY_SIMPLE },
      supersedesIds: [methV1.id],
    });
    expect(getDigestForA()).toBe(d0);

    // 2c. Changing hidden sibling bindings on rootRule MUST NOT change /team-a digest (zero oracle!)
    engine.objects.linkEntryObject({
      actor: human,
      viewerRealmId: rootRealm.id,
      entryId: rootRule.id,
      objectId: hiddenObjB1.id,
    });
    expect(getDigestForA()).toBe(d0);

    engine.objects.linkEntryObject({
      actor: human,
      viewerRealmId: rootRealm.id,
      entryId: rootRule.id,
      objectId: hiddenObjB2.id,
    });
    expect(getDigestForA()).toBe(d0);

    engine.objects.unlinkEntryObject({
      actor: human,
      viewerRealmId: rootRealm.id,
      entryId: rootRule.id,
      objectId: hiddenObjB1.id,
    });
    expect(getDigestForA()).toBe(d0);

    // 2d. Content edit (new head via supersedes) MUST change digest!
    const aRuleV2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: realmA.id,
      kind: "rule",
      title: "Team A binding invariant v2",
      payload: { body: "Use structured JSON logs with trace ID." },
      supersedesIds: [aRule.id],
    });
    const dAfterEdit = getDigestForA();
    expect(dAfterEdit).not.toBe(d0);

    // 2e. Visible object binding change (object link / unlink) MUST change digest!
    const getApiDigestForA = async () => {
      const res = await engine.sea.show({
        actor: agentA,
        viewerRealmId: realmA.id,
        ref: "service:api",
      });
      if (res.refType !== "object") throw new Error("expected object");
      return res.applicableGuidance!.digest!;
    };
    const dApiBeforeLink = await getApiDigestForA();
    expect(dApiBeforeLink).toBe(dAfterEdit); // aRuleV2 is still wall

    engine.objects.linkEntryObject({
      actor: human,
      viewerRealmId: realmA.id,
      entryId: aRuleV2.id,
      objectId: visObjA.id,
    });
    const dApiAfterLink = await getApiDigestForA();
    // Same rule IDs still apply to service:api, but visibleObjectIds on aRuleV2 changed -> digest MUST change!
    expect(dApiAfterLink).not.toBe(dApiBeforeLink);
    // And on /team-a realm wall, aRuleV2 moved from wall to object-scoped -> realm digest MUST change!
    const dRealmAfterLink = getDigestForA();
    expect(dRealmAfterLink).not.toBe(dAfterEdit);

    engine.objects.unlinkEntryObject({
      actor: human,
      viewerRealmId: realmA.id,
      entryId: aRuleV2.id,
      objectId: visObjA.id,
    });
    expect(await getApiDigestForA()).toBe(dApiBeforeLink);
    expect(getDigestForA()).toBe(dAfterEdit);

    // 2f. Realm move MUST change digest (even for /team-a/sub which still inherits the same rule ID, because rule.realmId changed!)
    const dSubBeforeMove = engine.sea.brief({
      actor: agentA,
      viewerRealmId: realmA.id,
      target: "/team-a/sub",
    }).applicableGuidance!.digest!;
    engine.ledger.moveEntries({
      actor: human,
      orgId: org.id,
      entryIds: [aRuleV2.id],
      targetRealmId: realmSub.id,
    });
    const dSubAfterMove = engine.sea.brief({
      actor: agentA,
      viewerRealmId: realmA.id,
      target: "/team-a/sub",
    }).applicableGuidance!.digest!;
    expect(dSubAfterMove).not.toBe(dSubBeforeMove);

    // 2g. Redact MUST change digest!
    await engine.ledger.redact({
      actor: human,
      viewerRealmId: realmSub.id,
      entryId: aRuleV2.id,
      reason: "retire rule",
    });
    const dSubAfterRedact = engine.sea.brief({
      actor: agentA,
      viewerRealmId: realmA.id,
      target: "/team-a/sub",
    }).applicableGuidance!.digest!;
    expect(dSubAfterRedact).not.toBe(dSubAfterMove);
  });

  it("3. Homepage Test Case #3: cross-realm search LAST hit receives its unique binding rule (root deduped once), and >20 unique rules returns status='partial' + omittedScopes with nextCursor intact", async () => {
    const homeDir = makeTempDir("meru-v095-s2a-cross-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "CrossSearchOrg",
      policy: "open",
    });
    const human: Actor = { id: "admin", kind: "human" };
    const agent: Actor = { id: "search-agent", kind: "agent" };

    const rootRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Shared root invariant across all realms",
      payload: { body: "Inherited everywhere once." },
    });

    // Part A: 5 realms with 1 unique rule + 1 matching hit each -> total 6 binding rules <= 20
    const firstFiveRules: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const r = engine.ledger.createRealm({
        actor: human,
        orgId: org.id,
        parentId: rootRealm.id,
        slug: `branch-${String(i).padStart(2, "0")}`,
        name: `Branch ${i}`,
        scope: `Branch ${i} scope`,
      });
      const rule = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: r.id,
        kind: "rule",
        title: `Unique rule for branch-${i}`,
        payload: { body: `Must follow branch-${i} contract.` },
      });
      firstFiveRules.push(rule.id);
      await engine.ledger.appendRecord({
        actor: agent,
        viewerRealmId: r.id,
        kind: "finding",
        title: `SmallCrossToken finding in branch-${i}`,
        payload: { body: `SmallCrossToken details for branch-${i}.` },
        occurredAt: `2026-12-${String(10 - i).padStart(2, "0")}T10:00:00Z`,
      });
    }

    const smallSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "SmallCrossToken",
      limit: 10,
    });
    expect(smallSearch.items).toHaveLength(5);
    const lastHit = smallSearch.items[smallSearch.items.length - 1]!;
    const lastBranchNum = Number(lastHit.realmPath!.replace("/branch-", ""));
    const lastBranchRuleId = firstFiveRules[lastBranchNum - 1]!;

    expect(smallSearch.applicableGuidance).toBeDefined();
    expect(smallSearch.applicableGuidance!.status).toBe("complete");
    expect(smallSearch.applicableGuidance!.omittedScopes).toBeUndefined();
    const smallBindingIds = smallSearch.applicableGuidance!.binding.map((r) => r.id);
    // Root rule appears EXACTLY ONCE
    expect(smallBindingIds.filter((id) => id === rootRule.id)).toHaveLength(1);
    // The LAST hit's unique binding rule IS included!
    expect(smallBindingIds).toContain(lastBranchRuleId);
    for (const rid of firstFiveRules) {
      expect(smallBindingIds).toContain(rid);
    }
    expect(smallSearch.applicableGuidance!.bindingCount).toBe(6);

    // Part B: 25 additional realms each with 1 unique rule + 1 matching hit -> total 26 > 20 cap!
    // Limit=25 leaves 1 more item on page 2 (total 26 hits) so we also verify `nextCursor` stays intact!
    for (let i = 1; i <= 26; i += 1) {
      const r = engine.ledger.createRealm({
        actor: human,
        orgId: org.id,
        parentId: rootRealm.id,
        slug: `mega-${String(i).padStart(2, "0")}`,
        name: `Mega ${i}`,
        scope: `Mega ${i} scope`,
      });
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: r.id,
        kind: "rule",
        title: `Mega unique rule ${i}`,
        payload: { body: `Constraint for mega-${i}.` },
      });
      await engine.ledger.appendRecord({
        actor: agent,
        viewerRealmId: r.id,
        kind: "finding",
        title: `MegaOverflowToken hit ${i}`,
        payload: { body: `MegaOverflowToken payload ${i}.` },
      });
    }

    const overflowSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "MegaOverflowToken",
      limit: 25,
    });
    // Page size & bound s2 nextCursor are intact!
    expect(overflowSearch.items).toHaveLength(25);
    expect(overflowSearch.nextCursor).toMatch(/^s2:25:lexical:[0-9a-f]{16}$/);
    expect(overflowSearch.omittedCount).toBe(1);

    // Status MUST be "partial" (NEVER "complete"!) with omittedScopes pointing to show <realm>
    const og = overflowSearch.applicableGuidance!;
    expect(og).toBeDefined();
    expect(og.status).toBe("partial");
    expect(og.bindingCount).toBe(20);
    expect(og.binding).toHaveLength(20);
    // Primary scope root rule was delivered first
    expect(og.binding[0]!.id).toBe(rootRule.id);
    expect(og.omittedScopes).toBeDefined();
    // 25 hit realms + 1 root = 26 unique rules; 20 delivered -> 6 realms omitted!
    expect(og.omittedScopes!.length).toBe(6);
    for (const os of og.omittedScopes!) {
      expect(os.bindingCount).toBe(1);
      expect(os.try).toBe(`meru-mind show ${os.realm}`);
    }
    const overflowMd = formatSearchMarkdown(overflowSearch);
    expect(overflowMd).toContain("[partial]");
    expect(overflowMd).toContain("其他命中识界（未展开）:");
    expect(overflowMd).toContain(`meru-mind show ${og.omittedScopes![0]!.realm}`);
  });

  it("4. Methodology anti-leak in search/ls + hidden-binding non-promotion + self-contained imperative footer wording", async () => {
    const homeDir = makeTempDir("meru-v095-s2a-antileak-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "AntiLeakOrg",
      policy: "tree",
    });
    const human: Actor = { id: "admin", kind: "human" };
    const agentA: Actor = { id: "agent-a", kind: "agent" };

    const realmA = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
      scope: "Team A",
    });
    const realmB = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
      scope: "Team B",
    });
    const hiddenObjB = engine.objects.createObject({
      actor: human,
      viewerRealmId: realmB.id,
      kind: "service",
      name: "hidden-service-b",
    });

    // Visible methodology with unique canary ONLY inside its body
    const methA = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "当准备线上发布时 → 生产常规发布",
      payload: { body: METHODOLOGY_BODY_WITH_CANARY },
    });
    // Root methodology bound strictly to hidden sibling object in /team-b (MUST NEVER promote to /team-a!)
    const hiddenMeth = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "当处理隐身兄弟服务时 → 隐藏方法论",
      payload: { body: METHODOLOGY_BODY_SIMPLE },
      objectIds: [hiddenObjB.id],
    });

    // Search directly for the canary phrase inside methA's body
    const searchCanary = await engine.sea.search({
      actor: agentA,
      viewerRealmId: realmA.id,
      query: METHODOLOGY_CANARY,
    });
    expect(searchCanary.items.map((i) => i.id)).toContain(methA.id);
    const hit = searchCanary.items.find((i) => i.id === methA.id)!;
    expect(hit.guidanceKind).toBe("methodology");
    expect(hit.snippet).toBe("");
    expect(hit.shownChars).toBe(0);
    // ZERO leakage of the canary in JSON snippets or Markdown!
    expect(JSON.stringify(searchCanary.items)).not.toContain(METHODOLOGY_CANARY);
    const searchMd = formatSearchMarkdown(searchCanary);
    expect(searchMd).toContain("[rule/methodology]");
    expect(searchMd).toContain(`meru-mind show ${methA.id}`);
    expect(searchMd).toContain(
      '若当前任务匹配以下任一触发条件，行动前先执行 `meru-mind show <id>` 或 `mind_show("<id>")` 读取完整步骤并遵循其完成定义',
    );
    // Note: search header & `> Terms:` line echo the caller's query term itself, so check result & footer lines
    const bodyLines = searchMd
      .split("\n")
      .slice(1)
      .filter((l) => !l.startsWith("> Terms:"))
      .join("\n");
    expect(bodyLines).not.toContain(METHODOLOGY_CANARY);

    // ls /team-a ALSO suppresses methodology snippet and excludes hiddenMeth
    const lsA = await engine.sea.ls({
      actor: agentA,
      viewerRealmId: realmA.id,
      ref: "/team-a",
    });
    const lsHit = lsA.items.find((i) => i.id === methA.id)!;
    expect(lsHit.guidanceKind).toBe("methodology");
    expect(lsHit.snippet).toBe("");
    expect(JSON.stringify(lsA)).not.toContain(METHODOLOGY_CANARY);
    expect(JSON.stringify(lsA)).not.toContain(hiddenMeth.id);
    expect(formatLsMarkdown(lsA)).toContain("若当前任务匹配以下任一触发条件");

    // Brief for /team-a excludes hiddenMeth completely
    const briefA = engine.sea.brief({
      actor: agentA,
      viewerRealmId: realmA.id,
      target: "/team-a",
    });
    expect(briefA.middleMind.methodologies?.map((m) => m.id)).toEqual([methA.id]);
    expect(briefA.applicableGuidance?.methodologies.map((m) => m.id)).toEqual([
      methA.id,
    ]);
    expect(JSON.stringify(briefA)).not.toContain(hiddenMeth.id);
    expect(JSON.stringify(briefA)).not.toContain(METHODOLOGY_CANARY);

    // Direct show <methA.id> DOES return full body including canary
    const showMethA = await engine.sea.show({
      actor: agentA,
      viewerRealmId: realmA.id,
      ref: methA.id,
    });
    expect(showMethA.refType).toBe("entry");
    if (showMethA.refType === "entry") {
      expect(showMethA.content).toContain(METHODOLOGY_CANARY);
    }
  });

  it("5. surface-write post-commit collector error returns real committed record.id + status='unavailable' + retryRef (NEVER fakes complete empty rules), and secret writes return withheld", async () => {
    const homeDir = makeTempDir("meru-v095-s2a-write-err-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "WriteErrOrg",
      policy: "open",
    });
    const human: Actor = { id: "admin", kind: "human" };
    const agent: Actor = { id: "worker", kind: "agent" };
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      scope: "Ops",
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Must verify writes",
      payload: { body: "Check result." },
    });

    const surface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agent,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    // 5a. Simulate DB failure during post-commit applicableGuidance collection in LocalMindSurface.write
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const origListObjForEntry = engine.db.listObjectIdsForEntry.bind(engine.db);
    let failNextEcho = true;
    vi.spyOn(engine.db, "listObjectIdsForEntry").mockImplementation(
      (entryId, orgIdArg) => {
        if (failNextEcho) {
          failNextEcho = false;
          throw new Error("simulated post-commit DB failure");
        }
        return origListObjForEntry(entryId, orgIdArg);
      },
    );

    const res = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Committed despite post-echo failure",
      body: "Must persist and report unavailable guidance.",
      about: ["none"],
    });

    // Record was REALLY committed in SQLite!
    expect(res.record.id).toMatch(/^rec_/);
    expect(engine.db.getRecord(res.record.id)?.title).toBe(
      "Committed despite post-echo failure",
    );
    // Guidance MUST explicitly report status="unavailable", digest=null, retryRef=record.id!
    expect(res.applicableGuidance).toBeDefined();
    expect(res.applicableGuidance!.status).toBe("unavailable");
    expect(res.applicableGuidance!.digest).toBeNull();
    expect(res.applicableGuidance!.retryRef).toBe(res.record.id);
    expect(res.guidanceDigest).toBeNull();
    expect(res.boundRules).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();

    const unavailMd = formatApplicableGuidanceFooter(res.applicableGuidance);
    expect(unavailMd).toContain("status=unavailable");
    expect(unavailMd).toContain(`meru-mind show ${res.record.id}`);

    // 5b. Direct buildWriteEcho error also returns status="unavailable"
    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: ops.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const brokenDb = new Proxy(engine.db, {
      get(target, prop, receiver) {
        if (prop === "listObjectIdsForEntry") {
          return () => {
            throw new Error("boom in collector");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const echoErr = await buildWriteEcho({
      db: brokenDb,
      sea: engine.sea,
      realms,
      mounts,
      actor: agent,
      viewerRealmId: ops.id,
      scope,
      newRecord: res.record,
    });
    expect(echoErr.applicableGuidance?.status).toBe("unavailable");
    expect(echoErr.applicableGuidance?.digest).toBeNull();
    expect(echoErr.applicableGuidance?.retryRef).toBe(res.record.id);

    // 5c. Secret write returns boundRules=undefined and applicableGuidance.status="withheld", digest=null
    const secretWrite = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Secret note",
      body: "Classified value.",
      sensitivity: "secret",
    });
    expect(secretWrite.boundRules).toBeUndefined();
    expect(secretWrite.applicableGuidance?.status).toBe("withheld");
    expect(secretWrite.applicableGuidance?.digest).toBeNull();
    expect(secretWrite.guidanceDigest).toBeNull();

    await surface.close();
  });

  it("6. admin doctor reports all 4 new governance codes accurately, counts ONLY binding rules in zero_rules_org, renders inventory table, and preserves remote tree isolation", async () => {
    // 6a. zero_rules_org counts ONLY binding rules (20 findings + 2 methodologies + 0 binding rules STILL triggers zero_rules_org!)
    const zeroHome = makeTempDir("meru-v095-s2a-zero-");
    const zeroEng = await createMindEngine({
      homeDir: zeroHome,
      enableVector: false,
    });
    openEngines.push(zeroEng);
    const { org: zOrg, rootRealm: zRoot } = zeroEng.ledger.createOrg({
      name: "ZeroBindingOrg",
      policy: "open",
    });
    const zHuman: Actor = { id: "admin", kind: "human" };
    const zOps = zeroEng.ledger.createRealm({
      actor: zHuman,
      orgId: zOrg.id,
      parentId: zRoot.id,
      slug: "ops",
      name: "Ops",
      scope: "Ops",
    });
    for (let i = 0; i < 20; i += 1) {
      await zeroEng.ledger.appendRecord({
        actor: zHuman,
        viewerRealmId: zOps.id,
        kind: "finding",
        title: `Finding ${i}`,
        payload: { body: `Body ${i}` },
      });
    }
    await zeroEng.ledger.appendRecord({
      actor: zHuman,
      viewerRealmId: zOps.id,
      kind: "rule",
      extKind: "methodology",
      title: "当排查故障时 → 四步法",
      payload: { body: METHODOLOGY_BODY_SIMPLE },
    });
    const zTree = zeroEng.sea.tree({
      actor: zHuman,
      viewerRealmId: zRoot.id,
      depth: "all",
      includeObjects: true,
    });
    const zScope = resolveAccessScope({
      realms: zeroEng.db.listRealms(),
      mounts: zeroEng.db.listMounts(),
      viewerRealmId: zRoot.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const zGov = collectDoctorGovernanceContext({
      db: zeroEng.db,
      realms: zeroEng.db.listRealms(),
      mounts: zeroEng.db.listMounts(),
      actor: zHuman,
      viewerRealmId: zRoot.id,
      orgId: zOrg.id,
      tree: zTree,
      scope: zScope,
    });
    const zReport = runRealmDoctor(zTree, undefined, zGov);
    expect(zReport.summary.totalDirectRules).toBe(0);
    expect(zReport.findings.some((f) => f.code === "zero_rules_org")).toBe(true);

    // 6b. Root advisory (>4, <=7) is severity="info" (healthy stays true when no warnings)
    const advHome = makeTempDir("meru-v095-s2a-adv-");
    const advEng = await createMindEngine({
      homeDir: advHome,
      enableVector: false,
    });
    openEngines.push(advEng);
    const { org: aOrg, rootRealm: aRoot } = advEng.ledger.createOrg({
      name: "RootAdvisoryOrg",
      policy: "open",
    });
    const aHuman: Actor = { id: "admin", kind: "human" };
    for (let i = 1; i <= 5; i += 1) {
      await advEng.ledger.appendRecord({
        actor: aHuman,
        viewerRealmId: aRoot.id,
        kind: "rule",
        title: `Root rule #${i}`,
        payload: { body: `Short body ${i}` },
      });
    }
    const aTree = advEng.sea.tree({
      actor: aHuman,
      viewerRealmId: aRoot.id,
      depth: "all",
      includeObjects: true,
    });
    const aScope = resolveAccessScope({
      realms: advEng.db.listRealms(),
      mounts: advEng.db.listMounts(),
      viewerRealmId: aRoot.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const aGov = collectDoctorGovernanceContext({
      db: advEng.db,
      realms: advEng.db.listRealms(),
      mounts: advEng.db.listMounts(),
      actor: aHuman,
      viewerRealmId: aRoot.id,
      orgId: aOrg.id,
      tree: aTree,
      scope: aScope,
    });
    const aReport = runRealmDoctor(aTree, undefined, aGov);
    expect(aReport.healthy).toBe(true);
    const advFinding = aReport.findings.find(
      (f) => f.code === "rule_wall_over_budget" && f.realmPath === "/",
    );
    expect(advFinding?.severity).toBe("info");
    expect(advFinding?.metrics.rootUnboundOwn).toBe(5);

    // 6c. Full live server with ALL 4 governance findings + remote CLI `/v1/admin/doctor` + tree visibility isolation
    const srvHome = makeTempDir("meru-v095-s2a-doc-srv-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const adminTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      actorRole: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.createRealm({
      parentRef: "/",
      slug: "eng",
      name: "Engineering",
      scope: "Engineering",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "hidden-branch",
      name: "Hidden Branch",
      scope: "Secret branch",
    });

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const engRealm = srv.engine.db.getRealmByPath(srv.orgId, "/eng")!;
    const hiddenRealm = srv.engine.db.getRealmByPath(
      srv.orgId,
      "/hidden-branch",
    )!;
    const hActor: Actor = { id: "admin", kind: "human" };

    // (1) rule_wall_over_budget: 8 unbound rules on "/" (warn)
    for (let i = 1; i <= 8; i += 1) {
      await srv.engine.ledger.appendRecord({
        actor: hActor,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: `Root wall rule ${i}`,
        payload: { body: `Root wall body ${i}` },
      });
    }

    // (2) rule_text_over_budget: legacy pre-v0.9.5 binding rule > 120 title chars (seeded via SQLite) & methodology > 6000 body chars (in /eng)
    const longBindingRule = await srv.engine.ledger.appendRecord({
      actor: hActor,
      viewerRealmId: engRealm.id,
      kind: "rule",
      title: "Legacy overly long title placeholder",
      payload: { body: "Legacy overly long title." },
    });
    const legacyTitleDb = new DatabaseSync(path.join(srvHome, "mind.sqlite"));
    try {
      legacyTitleDb
        .prepare("UPDATE records SET title = ? WHERE id = ?")
        .run("长".repeat(125), longBindingRule.id);
    } finally {
      legacyTitleDb.close();
    }
    const longMethRule = await srv.engine.ledger.appendRecord({
      actor: hActor,
      viewerRealmId: engRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "当执行超长流程时 → 超长方法论",
      payload: { body: `${METHODOLOGY_BODY_SIMPLE}\n${"详".repeat(6100)}` },
    });

    // (3) stale_proposals: unresolved proposal older than 30 days in /eng + one in /hidden-branch
    const stalePropEng = await srv.engine.ledger.appendRecord({
      actor: hActor,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Old unresolved proposal in /eng",
      payload: { body: "Needs decision." },
      occurredAt: "2025-01-15T00:00:00Z",
    });
    await srv.engine.ledger.appendRecord({
      actor: hActor,
      viewerRealmId: hiddenRealm.id,
      kind: "proposal",
      title: "Old unresolved proposal in /hidden-branch",
      payload: { body: "Must stay invisible to /eng." },
      occurredAt: "2025-01-10T00:00:00Z",
    });

    // (4) methodology_untriggerable: active methodology lacking trigger morphology in /eng
    const untrigMeth = await srv.engine.ledger.appendRecord({
      actor: hActor,
      viewerRealmId: engRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "普通工程发布手册",
      payload: { body: METHODOLOGY_BODY_SIMPLE },
    });

    // Root admin remote CLI `admin doctor --json` & Markdown
    const docJson = JSON.parse(
      (
        await runCli(["admin", "doctor", "--json"], {
          env: { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: adminTok.token },
        })
      ).stdout,
    ) as DoctorReport;

    expect(docJson.healthy).toBe(false);
    expect(docJson.governanceInventory).toBeDefined();
    expect(docJson.governanceInventory!.length).toBeGreaterThanOrEqual(3);

    const wallRoot = docJson.findings.find(
      (f) => f.code === "rule_wall_over_budget" && f.realmPath === "/",
    );
    expect(wallRoot?.severity).toBe("warn");
    expect(wallRoot?.metrics.rootUnboundOwn).toBe(8);

    const wallEng = docJson.findings.find(
      (f) => f.code === "rule_wall_over_budget" && f.realmPath === "/eng",
    );
    expect(wallEng?.severity).toBe("warn"); // inherits 8 + 1 = 9 >= 8!

    const textEng = docJson.findings.find(
      (f) => f.code === "rule_text_over_budget" && f.realmPath === "/eng",
    );
    expect(textEng?.severity).toBe("warn");
    expect(String(textEng?.metrics.ruleIds)).toContain(longBindingRule.id);
    expect(String(textEng?.metrics.ruleIds)).toContain(longMethRule.id);

    const staleEng = docJson.findings.find(
      (f) => f.code === "stale_proposals" && f.realmPath === "/eng",
    );
    expect(staleEng?.severity).toBe("warn");
    expect(staleEng?.metrics.staleProposalsCount).toBe(1);
    expect(staleEng?.metrics.oldestStaleProposalAt).toBe("2025-01-15");
    expect(String(staleEng?.metrics.proposalIds)).toContain(stalePropEng.id);

    const untrigEng = docJson.findings.find(
      (f) => f.code === "methodology_untriggerable" && f.realmPath === "/eng",
    );
    expect(untrigEng?.severity).toBe("warn");
    expect(String(untrigEng?.metrics.ruleIds)).toContain(untrigMeth.id);

    // Check Markdown table formatting & shared governanceStats parity with `show /eng`
    const docMd = formatDoctorMarkdown(docJson);
    expect(docMd).toContain("## Governance Inventory");
    expect(docMd).toContain(
      "| 范围 | 自有墙 | 继承墙 | 去重生效 | 标题字数 | 方法论 | 过期提案 |",
    );

    const showEng = await admin.show({ ref: "/eng" });
    expect(showEng.refType).toBe("realm");
    if (showEng.refType === "realm") {
      const doctorEngRow = docJson.governanceInventory!.find(
        (r) => r.realmPath === "/eng",
      )!;
      expect(showEng.brief.governanceStats).toEqual(doctorEngRow.inventory);
      expect(showEng.brief.governanceStats!.overBudget).toBe(true);
      expect(formatBriefMarkdown(showEng.brief)).toContain("Governance notice:");
    }

    // Sub-realm token bound to /eng MUST NOT see /hidden-branch anywhere in remote `admin doctor`!
    const engTok = await admin.createToken({
      actorId: "eng-lead",
      actorKind: "human",
      boundRealmRef: "/eng",
    });
    const engDocRaw = (
      await runCli(["admin", "doctor", "--json"], {
        env: { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: engTok.token },
      })
    ).stdout;
    expect(engDocRaw).not.toContain("hidden-branch");
    const engDoc = JSON.parse(engDocRaw) as DoctorReport;
    expect(
      engDoc.findings.some(
        (f) => f.code === "stale_proposals" && f.realmPath === "/eng",
      ),
    ).toBe(true);
    expect(
      engDoc.findings.some((f) => f.realmPath === "/hidden-branch"),
    ).toBe(false);

    await admin.close();
  });

  it("7. Hard budget gates: TOP_LEVEL_HELP <= 30 lines, MCP 7 tools <= 6000 & stdio/HTTP deep equality, Schema v18 & README onboarding", async () => {
    // Current release version parity & SKILL/policy freeze gates live in test/v099-release-gates.test.ts.

    // 7b. TOP_LEVEL_HELP <= 30 lines
    const cliSource = fs.readFileSync(
      path.join(REPO_ROOT, "src", "cli.ts"),
      "utf8",
    );
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).toBeTruthy();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    // 7c. MCP strictly 7 tools <= 6000 chars + stdio vs HTTP deep equality
    const mcpHome = makeTempDir("meru-v095-s2a-mcp-gate-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "gate-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v095-local-gate", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const srvHome = makeTempDir("meru-v095-s2a-http-gate-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const surf = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: null,
        orgId: srv.orgId,
        actor: { id: "gate-agent", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(surf);
    const [rt1, rt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(rt1);
    const httpClient = new Client({ name: "v095-http-gate", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    const who = await surf.whoami();
    await httpClient.close();
    await httpMcp.close();
    await surf.close();

    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools).toEqual(httpTools);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    // 7d. Schema v18 invariant (33 core tables, 38 core indexes)
    expect(CURRENT_SCHEMA_VERSION).toBe(19);
    expect(who.schemaVersion).toBe(19);
    const roDb = new DatabaseSync(path.join(srvHome, "mind.sqlite"), {
      readOnly: true,
    });
    const coreTables = (
      roDb
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const coreIndexes = (
      roDb
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    roDb.close();
    expect(coreTables).toHaveLength(34);
    expect(coreIndexes).toHaveLength(39);

    // 7f. README.md and README.zh-CN.md host onboarding guides
    const readmeEn = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const readmeZh = fs.readFileSync(
      path.join(REPO_ROOT, "README.zh-CN.md"),
      "utf8",
    );
    expect(readmeEn).toContain("First-Time Host Onboarding");
    expect(readmeEn).toContain("AGENTS.md");
    expect(readmeEn).toContain("GEMINI.md");
    expect(readmeEn).toContain("CLAUDE.md");
    expect(readmeEn).toContain("context compaction");
    expect(readmeZh).toContain("首次宿主接入指引");
    expect(readmeZh).toContain("AGENTS.md");
    expect(readmeZh).toContain("GEMINI.md");
    expect(readmeZh).toContain("CLAUDE.md");
    expect(readmeZh).toContain("上下文压缩");
  });

  it("8. R1 regressions (P1-3, P1-4, P1-5, P2-2): empty-set 6-entry digest after last-rule redact; cross-realm object write===show; thingId search===show; 23-rule primary cap & expandable omittedScopes; Doctor object-level rule_wall_over_budget", async () => {
    const homeDir = makeTempDir("meru-v095-r1-guidance-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R1GuidanceOrg",
      policy: "open",
    });
    const human: Actor = { id: "human-1", kind: "human" };
    const agent: Actor = { id: "agent-1", kind: "agent" };

    const alpha = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
      scope: "Alpha scope",
    });
    const omega = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "omega",
      name: "Omega",
      scope: "Omega scope",
    });

    const alphaSurf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agent,
        boundRealmId: alpha.id,
        boundSource: "test",
        writeScope: "self",
        authKind: "local",
      },
      ownsEngine: false,
    });

    // --- P1-3: 1 binding rule (D1) -> redact last rule -> ALL 6 entries return status="complete", binding=[], stable non-null D0 !== D1 ---
    const soleObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "service",
      name: "sole-svc",
    });
    const soleRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Last remaining alpha binding rule",
      payload: { body: "Must hold until retracted." },
    });
    const soleRec = await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "SoleLifecycleToken finding",
      payload: { body: "SoleLifecycleToken details." },
      objectIds: [soleObj.id],
    });

    const d1 = engine.sea.brief({
      actor: agent,
      viewerRealmId: alpha.id,
      target: "/alpha",
    }).applicableGuidance!.digest!;
    expect(d1).toMatch(/^g1:[0-9a-f]{64}$/);

    // Redact the last remaining binding rule!
    await engine.ledger.redact({
      actor: human,
      viewerRealmId: alpha.id,
      entryId: soleRule.id,
      reason: "Retract last rule to verify empty-set digest across all 6 entries",
    });

    const expectedD0 = computeGuidanceDigest([]);
    expect(expectedD0).not.toBe(d1);

    const e1Realm = await engine.sea.show({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: "/alpha",
    });
    const e2Obj = await engine.sea.show({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: "service:sole-svc",
    });
    const e3Rec = await engine.sea.show({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: soleRec.id,
    });
    const e4Ls = await engine.sea.ls({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: "/alpha",
    });
    const e5Search = await engine.sea.search({
      actor: agent,
      viewerRealmId: alpha.id,
      query: "SoleLifecycleToken",
      in: "/alpha",
    });
    const e6Write = await alphaSurf.write({
      in: "/alpha",
      kind: "finding",
      title: "Post-retract write",
      body: "Confirm empty guidance digest on write.",
      about: ["service:sole-svc"],
    });

    const sixEmpty = [
      e1Realm.applicableGuidance,
      e2Obj.applicableGuidance,
      e3Rec.applicableGuidance,
      e4Ls.applicableGuidance,
      e5Search.applicableGuidance,
      e6Write.applicableGuidance,
    ];
    for (const g of sixEmpty) {
      expect(g).toBeDefined();
      expect(g!.status).toBe("complete");
      expect(g!.binding).toEqual([]);
      expect(g!.bindingCount).toBe(0);
      expect(g!.methodologies).toEqual([]);
      expect(g!.methodologyCount).toBe(0);
      expect(g!.digest).toBe(expectedD0);
      expect(formatApplicableGuidanceFooter(g)).toBeNull();
    }
    expect(e6Write.guidanceDigest).toBe(expectedD0);

    // --- P1-4a: Write in /alpha bound to /omega/service:api MUST match show <rec> (including /omega's object rule!) ---
    const omegaApi = engine.objects.createObject({
      actor: human,
      viewerRealmId: omega.id,
      kind: "service",
      name: "cross-api",
    });
    const omegaApiRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: omega.id,
      kind: "rule",
      title: "Omega Cross-API Invariant",
      payload: { body: "Cross-API calls require mutual TLS." },
      objectIds: [omegaApi.id],
    });
    const crossWrite = await alphaSurf.write({
      in: "/alpha",
      kind: "finding",
      title: "Cross-realm API write",
      body: "Alpha calls omega cross-api.",
      about: ["service:cross-api"],
    });
    const crossShow = await engine.sea.show({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: crossWrite.record.id,
    });
    expect(crossWrite.applicableGuidance?.binding.map((r) => r.id)).toContain(
      omegaApiRule.id,
    );
    expect(crossWrite.applicableGuidance?.binding.map((r) => r.id)).toEqual(
      crossShow.applicableGuidance?.binding.map((r) => r.id),
    );
    expect(crossWrite.applicableGuidance?.digest).toBe(
      crossShow.applicableGuidance?.digest,
    );

    // --- P1-4b: Record whose rule applies ONLY via thingId resource tag MUST match across show <rec>, search, ls, and write ---
    const tagOnlyRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Zephyr Thing-Tag Invariant",
      payload: { body: "Zephyr workloads must pin image digests." },
      resourceTags: ["service:zephyr-thing"],
    });
    const zephyrThing = await engine.ledger.createThing({
      actor: human,
      viewerRealmId: alpha.id,
      title: "Zephyr Service Thing",
      externalRef: "service:zephyr-thing",
    });
    const thingBoundRec = await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "ThingTagCanary7741 finding",
      payload: { body: "ThingTagCanary7741 linked strictly via thingId." },
      thingId: zephyrThing.id,
    });
    const showThingRec = await engine.sea.show({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: thingBoundRec.id,
    });
    const searchThingRec = await engine.sea.search({
      actor: agent,
      viewerRealmId: alpha.id,
      query: "ThingTagCanary7741",
      in: "/alpha",
    });
    const lsThingRec = await engine.sea.ls({
      actor: agent,
      viewerRealmId: alpha.id,
      ref: "/alpha",
    });
    expect(showThingRec.applicableGuidance?.binding.map((r) => r.id)).toContain(
      tagOnlyRule.id,
    );
    expect(searchThingRec.applicableGuidance?.binding.map((r) => r.id)).toEqual(
      showThingRec.applicableGuidance?.binding.map((r) => r.id),
    );
    // v0.10.2: search digest reflects primary realm scope (invariant across hit lists),
    // while hit-derived object/thing rules remain delivered with `fromHitObject: true`.
    const showAlphaBrief = engine.sea.brief({
      actor: agent,
      viewerRealmId: alpha.id,
      target: "/alpha",
    });
    expect(searchThingRec.applicableGuidance?.digest).toBe(
      showAlphaBrief.applicableGuidance?.digest,
    );
    expect(
      searchThingRec.applicableGuidance?.binding.find(
        (r) => r.id === tagOnlyRule.id,
      )?.fromHitObject,
    ).toBe(true);
    expect(lsThingRec.applicableGuidance?.binding.map((r) => r.id)).toContain(
      tagOnlyRule.id,
    );

    // --- P2-2: 8 binding rules on 1 object (0 realm wall rules on /omega) -> ObjectCard overBudget=true AND admin doctor emits rule_wall_over_budget ---
    const heavyObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: omega.id,
      kind: "service",
      name: "heavy-api",
    });
    for (let i = 1; i <= 8; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: omega.id,
        kind: "rule",
        title: `Heavy API rule ${i}`,
        payload: { body: `Constraint ${i} for heavy-api.` },
        objectIds: [heavyObj.id],
      });
    }
    const heavyCardRes = await engine.sea.show({
      actor: agent,
      viewerRealmId: omega.id,
      ref: "service:heavy-api",
    });
    expect(heavyCardRes.refType).toBe("object");
    if (heavyCardRes.refType !== "object") throw new Error("expected object");
    expect(heavyCardRes.card.governanceStats?.overBudget).toBe(true);
    expect(heavyCardRes.card.governanceStats?.bindingCount).toBe(8);

    const docTree = engine.sea.tree({
      actor: human,
      viewerRealmId: rootRealm.id,
      depth: "all",
      includeObjects: true,
    });
    const docScope = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: rootRealm.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const docGov = collectDoctorGovernanceContext({
      db: engine.db,
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      actor: human,
      viewerRealmId: rootRealm.id,
      orgId: org.id,
      tree: docTree,
      scope: docScope,
    });
    const docReport = runRealmDoctor(docTree, undefined, docGov);
    const heavyFinding = docReport.findings.find(
      (f) =>
        f.code === "rule_wall_over_budget" &&
        f.metrics.objectRef === "service:heavy-api",
    );
    expect(heavyFinding).toBeDefined();
    expect(heavyFinding!.severity).toBe("warn");
    expect(heavyFinding!.realmPath).toBe("/omega");
    expect(heavyFinding!.metrics.bindingCount).toBe(8);
    expect(heavyFinding!.try).toBe("meru-mind show service:heavy-api");

    // --- P1-5a & P1-5b: 23 primary binding rules capped at 20 on search --limit 1 + cross-realm object overflow points to expandable object ref ---
    const root23RuleIds: string[] = [];
    for (let i = 1; i <= 23; i += 1) {
      const r = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: `Root Primary Cap Rule ${String(i).padStart(2, "0")}`,
        payload: { body: `Root primary invariant #${i}.` },
      });
      root23RuleIds.push(r.id);
    }
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "PrimaryCapHitToken one",
      payload: { body: "PrimaryCapHitToken body 1." },
    });
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "PrimaryCapHitToken two",
      payload: { body: "PrimaryCapHitToken body 2." },
    });

    const fullRootBrief = engine.sea.brief({
      actor: agent,
      viewerRealmId: rootRealm.id,
      target: "/",
    });
    // Brief itself is NEVER truncated (23 binding rules)
    expect(fullRootBrief.applicableGuidance!.status).toBe("complete");
    expect(fullRootBrief.applicableGuidance!.binding).toHaveLength(23);

    const cappedPrimarySearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "PrimaryCapHitToken",
      in: "/",
      limit: 1,
    });
    expect(cappedPrimarySearch.items).toHaveLength(1);
    expect(cappedPrimarySearch.nextCursor).toMatch(/^s2:1:lexical:[0-9a-f]{16}$/);
    const pg = cappedPrimarySearch.applicableGuidance!;
    expect(pg.status).toBe("partial");
    expect(pg.binding).toHaveLength(20);
    expect(pg.bindingCount).toBe(20);
    // Digest reflects FULL deduplicated 23-rule set (identical to fullRootBrief!)
    expect(pg.digest).toBe(fullRootBrief.applicableGuidance!.digest);
    expect(pg.omittedScopes).toBeDefined();
    expect(pg.omittedScopes).toHaveLength(1);
    expect(pg.omittedScopes![0]!.realm).toBe("/");
    expect(pg.omittedScopes![0]!.bindingCount).toBe(3);
    expect(pg.omittedScopes![0]!.try).toBe("meru-mind show /");
    expect(pg.omittedScopes![0]!.ruleIds).toHaveLength(3);
    const deliveredPrimarySet = new Set(pg.binding.map((r) => r.id));
    for (const omittedId of pg.omittedScopes![0]!.ruleIds!) {
      expect(deliveredPrimarySet.has(omittedId)).toBe(false);
      expect(root23RuleIds).toContain(omittedId);
    }

    // P1-5b: Hit in /alpha referencing /omega/service:cross-api -> omegaApiRule overflows 20 cap ->
    //        omittedScopes MUST point to expandable `meru-mind show service:cross-api`, NOT `/alpha`!
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "CrossOverflowTargetToken hit",
      payload: { body: "CrossOverflowTargetToken touches omega cross-api." },
      objectIds: [omegaApi.id],
    });
    const crossOverflowSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "CrossOverflowTargetToken",
      limit: 5,
    });
    const cg = crossOverflowSearch.applicableGuidance!;
    expect(cg.status).toBe("partial");
    expect(cg.binding).toHaveLength(20);
    const crossObjOmitted = cg.omittedScopes?.find(
      (s) => s.realm === "service:cross-api",
    );
    expect(crossObjOmitted).toBeDefined();
    expect(crossObjOmitted!.try).toBe("meru-mind show service:cross-api");
    expect(crossObjOmitted!.ruleIds).toContain(omegaApiRule.id);
    // Must NOT misattribute omegaApiRule to /alpha!
    const alphaOmitted = cg.omittedScopes?.find((s) => s.realm === "/alpha");
    expect(alphaOmitted?.ruleIds ?? []).not.toContain(omegaApiRule.id);
  });

  it("9. R2 regressions (P1-3, P2-2): tag-matched omitted rule with ambiguous duplicate objects generates realm-qualified show ref that resolves cleanly; Doctor reports wall-only over-budget objects (0 object-exclusive rules)", async () => {
    const homeDir = makeTempDir("meru-v095-r2-tag-doc-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R2TagDoctorOrg",
      policy: "open",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-r2", kind: "agent" };

    const alpha = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });
    const gamma = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "gamma",
      name: "Gamma",
    });

    // --- P2-2: 8 wall rules on / + object in /gamma with ZERO object-exclusive rules ---
    const wallOnlyObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: gamma.id,
      kind: "service",
      name: "wall-only-svc",
    });
    for (let i = 1; i <= 8; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: `Root Wall Budget Rule ${String(i).padStart(2, "0")}`,
        payload: { body: `Global wall constraint #${i}.` },
      });
    }

    const wallOnlyCard = await engine.sea.show({
      actor: agent,
      viewerRealmId: gamma.id,
      ref: "service:wall-only-svc",
    });
    expect(wallOnlyCard.refType).toBe("object");
    if (wallOnlyCard.refType !== "object") throw new Error("expected object");
    expect(wallOnlyCard.card.governanceStats?.overBudget).toBe(true);
    expect(wallOnlyCard.card.governanceStats?.bindingCount).toBe(8);
    expect(wallOnlyCard.card.governanceStats?.objectScopedBindingCount).toBe(0);

    const docTree = engine.sea.tree({
      actor: human,
      viewerRealmId: rootRealm.id,
      depth: "all",
      includeObjects: true,
    });
    const docScope = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: rootRealm.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const docGov = collectDoctorGovernanceContext({
      db: engine.db,
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      actor: human,
      viewerRealmId: rootRealm.id,
      orgId: org.id,
      tree: docTree,
      scope: docScope,
    });
    const docReport = runRealmDoctor(docTree, undefined, docGov);
    const wallOnlyFinding = docReport.findings.find(
      (f) =>
        f.code === "rule_wall_over_budget" &&
        f.metrics.objectRef === "service:wall-only-svc",
    );
    expect(wallOnlyFinding).toBeDefined();
    expect(wallOnlyFinding!.severity).toBe("warn");
    expect(wallOnlyFinding!.realmPath).toBe("/gamma");
    expect(wallOnlyFinding!.metrics.bindingCount).toBe(8);
    expect(wallOnlyFinding!.metrics.objectScopedBindingCount).toBe(0);
    expect(wallOnlyFinding!.try).toBe("meru-mind show service:wall-only-svc");
    expect(wallOnlyObj.id).toBeTruthy();

    // --- P1-3: Two visible realms (/beta & /gamma) own real objects named `service:dupe`,
    //           while /alpha has a tag-only rule on `service:dupe` that overflows the 20-rule search cap! ---
    engine.objects.createObject({
      actor: human,
      viewerRealmId: beta.id,
      targetRealmRef: "/beta",
      kind: "service",
      name: "dupe",
    });
    engine.objects.createObject({
      actor: human,
      viewerRealmId: gamma.id,
      targetRealmRef: "/gamma",
      kind: "service",
      name: "dupe",
    });

    // Add 12 more wall rules on / so total root wall rules = 20 -> any /alpha tag rule overflows 20-rule cap!
    for (let i = 9; i <= 20; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: `Root Wall Cap Filler ${String(i).padStart(2, "0")}`,
        payload: { body: `Global wall filler #${i}.` },
      });
    }

    const alphaTagRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Alpha Tag-Only Dupe Invariant",
      payload: { body: "Alpha service:dupe must validate tenant header." },
      resourceTags: ["service:dupe"],
    });
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "AlphaDupeTagOverflowCanary9921",
      payload: { body: "AlphaDupeTagOverflowCanary9921 references service:dupe tag." },
      resourceTags: ["service:dupe"],
    });

    const overflowSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "AlphaDupeTagOverflowCanary9921",
      limit: 5,
    });
    const og = overflowSearch.applicableGuidance!;
    expect(og.status).toBe("partial");
    expect(og.binding).toHaveLength(20);
    expect(og.omittedScopes).toBeDefined();

    const alphaTagOmitted = og.omittedScopes!.find((s) =>
      s.ruleIds?.includes(alphaTagRule.id),
    );
    expect(alphaTagOmitted).toBeDefined();
    expect(alphaTagOmitted!.realm).toBe("/alpha/service:dupe");
    expect(alphaTagOmitted!.try).toBe("meru-mind show /alpha/service:dupe");

    // Verify bare `show service:dupe` WOULD fail with AMBIGUOUS_REF, while the generated
    // realm-qualified ref `/alpha/service:dupe` resolves cleanly and returns `alphaTagRule`!
    await expect(
      engine.sea.show({
        actor: agent,
        viewerRealmId: rootRealm.id,
        ref: "service:dupe",
      }),
    ).rejects.toMatchObject({ code: "AMBIGUOUS_REF" });

    const expandedTarget = alphaTagOmitted!.try.replace(/^meru-mind show /, "");
    expect(expandedTarget).toBe("/alpha/service:dupe");
    const expandedShow = await engine.sea.show({
      actor: agent,
      viewerRealmId: rootRealm.id,
      ref: expandedTarget,
    });
    expect(expandedShow.refType).toBe("object");
    if (expandedShow.refType !== "object") throw new Error("expected object");
    expect(expandedShow.card.rules.map((r) => r.id)).toContain(alphaTagRule.id);
    expect(
      expandedShow.applicableGuidance?.binding.map((r) => r.id),
    ).toContain(alphaTagRule.id);
  });

  it("10. Cycle-2 R3 P1-2 regression: EVERY omittedScopes[i].try target executes cleanly via show() and returns the exact omitted rule (repo:org//repo tag, cross-realm /beta rule on /alpha thing, and duplicate /alpha vs /beta service:dupe objects)", async () => {
    const homeDir = makeTempDir("meru-v095-r3-omitted-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R3OmittedGuaranteeOrg",
      policy: "open",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-r3", kind: "agent" };

    const alpha = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    // Seed 20 root wall rules so ANY additional scoped binding rule overflows the 20-rule search cap
    for (let i = 1; i <= 20; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: `Root Cap Rule ${String(i).padStart(2, "0")}`,
        payload: { body: `Root wall cap filler #${i}.` },
      });
    }

    // Helper: execute EVERY omittedScopes[i].try against `engine.sea.show` and prove EVERY ruleId is returned!
    const assertEveryOmittedTryReturnsRules = async (
      omittedScopes: Array<{ realm: string; bindingCount: number; ruleIds?: string[]; try: string }>,
      mustContainRuleIds: string[],
    ) => {
      const recoveredIds = new Set<string>();
      for (const scopeItem of omittedScopes) {
        expect(scopeItem.try.startsWith("meru-mind show ")).toBe(true);
        const rawTarget = scopeItem.try
          .slice("meru-mind show ".length)
          .replace(/^'(.*)'$/, "$1");
        const shown = await engine.sea.show({
          actor: agent,
          viewerRealmId: rootRealm.id,
          ref: rawTarget,
        });
        const returnedIds = new Set<string>();
        if (shown.refType === "entry") {
          returnedIds.add(shown.entry.id);
          for (const b of shown.applicableGuidance?.binding ?? []) {
            returnedIds.add(b.id);
          }
        } else if (shown.refType === "object") {
          for (const r of shown.card.rules) returnedIds.add(r.id);
          for (const b of shown.applicableGuidance?.binding ?? []) {
            returnedIds.add(b.id);
          }
        } else if (shown.refType === "realm") {
          for (const r of shown.brief.middleMind.realmRules) {
            returnedIds.add(r.id);
          }
          for (const b of shown.applicableGuidance?.binding ?? []) {
            returnedIds.add(b.id);
          }
        }
        for (const rid of scopeItem.ruleIds ?? []) {
          expect(
            returnedIds.has(rid),
            `Executing "${scopeItem.try}" (refType=${shown.refType}) MUST return omitted rule ${rid}`,
          ).toBe(true);
          recoveredIds.add(rid);
        }
      }
      for (const expectedId of mustContainRuleIds) {
        expect(recoveredIds.has(expectedId)).toBe(true);
      }
    };

    // Case A: Resource tag `repo:org//repo` (double-slash valid tag!) overflowing 20-rule cap
    const slashTagRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: beta.id,
      kind: "rule",
      title: "Double-slash repo tag rule",
      payload: { body: "Must verify branch protection on repo:org//repo." },
      resourceTags: ["repo:org//repo"],
    });
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: beta.id,
      kind: "finding",
      title: "SlashTagOverflowToken4411",
      payload: { body: "SlashTagOverflowToken4411 touches repo:org//repo." },
      resourceTags: ["repo:org//repo"],
    });

    const slashSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "SlashTagOverflowToken4411",
      limit: 5,
    });
    expect(slashSearch.applicableGuidance?.status).toBe("partial");
    expect(slashSearch.applicableGuidance?.omittedScopes).toBeDefined();
    const slashOmitted = slashSearch.applicableGuidance!.omittedScopes!.find(
      (s) => s.ruleIds?.includes(slashTagRule.id),
    );
    expect(slashOmitted).toBeDefined();
    expect(slashOmitted!.try).toBe(`meru-mind show ${slashTagRule.id}`);
    await assertEveryOmittedTryReturnsRules(
      slashSearch.applicableGuidance!.omittedScopes!,
      [slashTagRule.id],
    );

    // Case B: `/alpha` thing bound to a rule stored in `/beta`, searched via `/beta` record overflowing cap
    const alphaThing = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "thing",
      title: "Alpha Shared Incident Thing",
      payload: { body: "Tracked incident anchor living in /alpha." },
    });
    const betaThingRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: beta.id,
      kind: "rule",
      title: "Beta Cross-Realm Thing Invariant",
      payload: { body: "Beta rule bound to /alpha thing must stay retrievable." },
      thingId: alphaThing.id,
    });
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: beta.id,
      kind: "finding",
      title: "CrossThingOverflowToken5522",
      payload: { body: "CrossThingOverflowToken5522 attached to alphaThing in /beta." },
      thingId: alphaThing.id,
    });

    const crossThingSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "CrossThingOverflowToken5522",
      limit: 5,
    });
    expect(crossThingSearch.applicableGuidance?.status).toBe("partial");
    const thingOmitted =
      crossThingSearch.applicableGuidance!.omittedScopes!.find((s) =>
        s.ruleIds?.includes(betaThingRule.id),
      );
    expect(thingOmitted).toBeDefined();
    expect(thingOmitted!.try).toBe(`meru-mind show ${betaThingRule.id}`);
    await assertEveryOmittedTryReturnsRules(
      crossThingSearch.applicableGuidance!.omittedScopes!,
      [betaThingRule.id],
    );

    // Case C: Duplicate real `service:dupe` objects in `/alpha` and `/beta` overflowing 20-rule cap
    const alphaDupeObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: alpha.id,
      targetRealmRef: "/alpha",
      kind: "service",
      name: "dupe",
    });
    engine.objects.createObject({
      actor: human,
      viewerRealmId: beta.id,
      targetRealmRef: "/beta",
      kind: "service",
      name: "dupe",
    });
    const alphaDupeRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Alpha Real Dupe Object Rule",
      payload: { body: "Must validate alpha service:dupe traffic." },
      objectIds: [alphaDupeObj.id],
    });
    await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "RealDupeObjOverflowToken6633",
      payload: { body: "RealDupeObjOverflowToken6633 linked to alphaDupeObj." },
      objectIds: [alphaDupeObj.id],
    });

    const dupeObjSearch = await engine.sea.search({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "RealDupeObjOverflowToken6633",
      limit: 5,
    });
    expect(dupeObjSearch.applicableGuidance?.status).toBe("partial");
    const dupeOmitted = dupeObjSearch.applicableGuidance!.omittedScopes!.find(
      (s) => s.ruleIds?.includes(alphaDupeRule.id),
    );
    expect(dupeOmitted).toBeDefined();
    expect(dupeOmitted!.realm).toBe("/alpha/service:dupe");
    expect(dupeOmitted!.try).toBe("meru-mind show /alpha/service:dupe");
    await assertEveryOmittedTryReturnsRules(
      dupeObjSearch.applicableGuidance!.omittedScopes!,
      [alphaDupeRule.id],
    );
  });

  it("11. Cycle-2 R4 regressions (P1-1, P2-4, P2-5): Slice export isolates confidential rules/methodologies everywhere, paginates >200 active rules without dropping binding rules, and doctor reports exact oldest stale proposal past 500 recent proposals", async () => {
    const homeDir = makeTempDir("meru-v095-r4-slice-doc-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R4SliceDoctorOrg",
      policy: "open",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-r4", kind: "agent" };

    const alpha = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });
    const gamma = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "gamma",
      name: "Gamma",
    });

    const alphaSvc = engine.objects.createObject({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "service",
      name: "pay-core",
    });

    // --- P1-1: Confidential binding rule & confidential methodology MUST NOT leak into Slice brief.json / BRIEF.md / rules.json / methodologies.json ---
    const internalBinding = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Internal Alpha Binding Rule",
      payload: { body: "Always verify idempotency key on pay-core." },
      sensitivity: "internal",
    });
    const internalMethodology = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      extKind: "methodology",
      title: "When deploying pay-core -> run internal checklist",
      payload: { body: METHODOLOGY_BODY_WITH_CANARY },
      sensitivity: "internal",
    });
    const confBindingWall = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "CONF_BINDING_WALL_CANARY_7711",
      payload: { body: "Confidential wall constraint." },
      sensitivity: "confidential",
    });
    const confBindingObj = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "CONF_BINDING_OBJ_CANARY_7712",
      payload: { body: "Confidential object constraint." },
      objectIds: [alphaSvc.id],
      sensitivity: "confidential",
    });
    const confMethodology = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      extKind: "methodology",
      title: "When handling CONF_METH_CANARY_8822 -> escalate privately",
      payload: { body: METHODOLOGY_BODY_WITH_CANARY },
      sensitivity: "confidential",
    });

    const alphaSliceDir = makeTempDir("meru-v095-r4-slice-alpha-");
    await engine.slice.exportSlice({
      actor: human,
      viewerRealmId: alpha.id,
      outDir: alphaSliceDir,
    });

    const briefJsonRaw = fs.readFileSync(
      path.join(alphaSliceDir, "brief.json"),
      "utf8",
    );
    const briefMdRaw = fs.readFileSync(
      path.join(alphaSliceDir, "BRIEF.md"),
      "utf8",
    );
    const rulesJsonRaw = fs.readFileSync(
      path.join(alphaSliceDir, "self", "rules.json"),
      "utf8",
    );
    const methsJsonRaw = fs.readFileSync(
      path.join(alphaSliceDir, "self", "methodologies.json"),
      "utf8",
    );

    const forbiddenCanaries = [
      "CONF_BINDING_WALL_CANARY_7711",
      "CONF_BINDING_OBJ_CANARY_7712",
      "CONF_METH_CANARY_8822",
      confBindingWall.id,
      confBindingObj.id,
      confMethodology.id,
    ];
    for (const canary of forbiddenCanaries) {
      expect(briefJsonRaw).not.toContain(canary);
      expect(briefMdRaw).not.toContain(canary);
      expect(rulesJsonRaw).not.toContain(canary);
      expect(methsJsonRaw).not.toContain(canary);
    }

    const exportedBrief = JSON.parse(briefJsonRaw) as BriefOutput;
    expect(exportedBrief.middleMind.rules.items.map((r) => r.id)).toEqual([
      internalBinding.id,
    ]);
    expect(exportedBrief.middleMind.realmRules.map((r) => r.id)).toEqual([
      internalBinding.id,
    ]);
    expect(exportedBrief.middleMind.scopedObjectRules).toEqual([]);
    expect(exportedBrief.middleMind.methodologies?.map((m) => m.id)).toEqual([
      internalMethodology.id,
    ]);
    expect(exportedBrief.applicableGuidance?.binding.map((r) => r.id)).toEqual([
      internalBinding.id,
    ]);
    expect(
      exportedBrief.applicableGuidance?.methodologies.map((m) => m.id),
    ).toEqual([internalMethodology.id]);
    expect(exportedBrief.governanceStats?.bindingCount).toBe(1);
    expect(exportedBrief.governanceStats?.objectScopedBindingCount).toBe(0);
    expect(exportedBrief.governanceStats?.methodologyCount).toBe(1);

    // Direct sea.show with excludeSensitivities:["secret","confidential"] on object also excludes confidential rules/methodologies!
    const shownObjSafe = await engine.sea.show({
      actor: human,
      viewerRealmId: alpha.id,
      ref: "service:pay-core",
      excludeSensitivities: ["secret", "confidential"],
    });
    expect(shownObjSafe.refType).toBe("object");
    if (shownObjSafe.refType !== "object") throw new Error("expected object");
    const shownObjStr = JSON.stringify(shownObjSafe);
    for (const canary of forbiddenCanaries) {
      expect(shownObjStr).not.toContain(canary);
    }
    expect(shownObjSafe.card.rules.map((r) => r.id)).toEqual([
      internalBinding.id,
    ]);

    // --- P2-4: Slice export paginates ALL active rules so 205 newer methodologies NEVER crowd out an older binding rule ---
    const oldTs = "2026-01-01T00:00:00.000Z";
    const baseNewMs = Date.parse("2026-06-01T00:00:00.000Z");
    engine.db.transaction(() => {
      engine.db.insertRecord({
        id: "rec_beta_old_binding_0001",
        orgId: org.id,
        realmId: beta.id,
        thingId: null,
        kind: "rule",
        extKind: null,
        title: "OLD_BINDING_RULE_SURVIVOR",
        payload: { body: "Must survive pagination past 205 newer methodologies." },
        refs: [],
        supersedesId: null,
        supersedesIds: [],
        supersededById: null,
        externalRef: null,
        sourceRef: null,
        authorId: human.id,
        authorKind: "human",
        authorFamily: null,
        confirmedByHuman: true,
        aboutExplicitNone: false,
        originSessionId: null,
        status: "active",
        sensitivity: "internal",
        occurredAt: oldTs,
        createdAt: oldTs,
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
      });
      for (let i = 0; i < 205; i += 1) {
        const ts = new Date(baseNewMs + i * 1000).toISOString();
        engine.db.insertRecord({
          id: `rec_beta_meth_${String(i).padStart(4, "0")}`,
          orgId: org.id,
          realmId: beta.id,
          thingId: null,
          kind: "rule",
          extKind: "methodology",
          title: `When running beta workflow ${i} -> follow checklist ${i}`,
          payload: { body: METHODOLOGY_BODY_WITH_CANARY },
          refs: [],
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          externalRef: null,
          sourceRef: null,
          authorId: human.id,
          authorKind: "human",
          authorFamily: null,
          confirmedByHuman: true,
          aboutExplicitNone: false,
          originSessionId: null,
          status: "active",
          sensitivity: "internal",
          occurredAt: ts,
          createdAt: ts,
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
        });
      }
    });

    const betaSliceDir = makeTempDir("meru-v095-r4-slice-beta-");
    await engine.slice.exportSlice({
      actor: human,
      viewerRealmId: beta.id,
      outDir: betaSliceDir,
    });
    const betaRules = JSON.parse(
      fs.readFileSync(path.join(betaSliceDir, "self", "rules.json"), "utf8"),
    ) as LedgerRecord[];
    const betaMethodologies = JSON.parse(
      fs.readFileSync(
        path.join(betaSliceDir, "self", "methodologies.json"),
        "utf8",
      ),
    ) as LedgerRecord[];
    expect(betaRules).toHaveLength(1);
    expect(betaRules[0]!.id).toBe("rec_beta_old_binding_0001");
    expect(betaRules[0]!.title).toBe("OLD_BINDING_RULE_SURVIVOR");
    expect(betaMethodologies).toHaveLength(205);

    // --- P2-5: Doctor direct SQLite stale proposal lookup finds exact oldest stale proposal & ID amidst 505 recent proposals ---
    const nowMs = Date.now();
    const staleDate = new Date(nowMs - 45 * 24 * 60 * 60 * 1000);
    const staleIso = staleDate.toISOString();
    const expectedStaleYmd = staleIso.slice(0, 10);
    const recentBaseMs = nowMs - 2 * 24 * 60 * 60 * 1000;

    engine.db.transaction(() => {
      engine.db.insertRecord({
        id: "rec_gamma_stale_45d_0001",
        orgId: org.id,
        realmId: gamma.id,
        thingId: null,
        kind: "proposal",
        extKind: null,
        title: "Stale 45d proposal buried under 505 recent proposals",
        payload: { body: "Must be located cleanly by admin doctor." },
        refs: [],
        supersedesId: null,
        supersedesIds: [],
        supersededById: null,
        externalRef: null,
        sourceRef: null,
        authorId: agent.id,
        authorKind: "agent",
        authorFamily: null,
        confirmedByHuman: false,
        aboutExplicitNone: false,
        originSessionId: null,
        status: "active",
        sensitivity: "internal",
        occurredAt: staleIso,
        createdAt: staleIso,
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
      });
      for (let i = 0; i < 505; i += 1) {
        const recentIso = new Date(recentBaseMs + i * 1000).toISOString();
        engine.db.insertRecord({
          id: `rec_gamma_recent_${String(i).padStart(4, "0")}`,
          orgId: org.id,
          realmId: gamma.id,
          thingId: null,
          kind: "proposal",
          extKind: null,
          title: `Recent proposal #${i}`,
          payload: { body: `Recent proposal body #${i}` },
          refs: [],
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          externalRef: null,
          sourceRef: null,
          authorId: agent.id,
          authorKind: "agent",
          authorFamily: null,
          confirmedByHuman: false,
          aboutExplicitNone: false,
          originSessionId: null,
          status: "active",
          sensitivity: "internal",
          occurredAt: recentIso,
          createdAt: recentIso,
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
        });
      }
    });

    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: rootRealm.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const docTree = engine.sea.tree({
      actor: human,
      viewerRealmId: rootRealm.id,
      depth: "all",
    });
    const docGov = collectDoctorGovernanceContext({
      db: engine.db,
      realms,
      mounts,
      orgId: org.id,
      actor: human,
      viewerRealmId: rootRealm.id,
      scope,
      tree: docTree,
      nowMs,
    });
    const docReport = runRealmDoctor(docTree, undefined, docGov);

    const gammaRow = docGov.realms.find((r) => r.realmPath === "/gamma");
    expect(gammaRow).toBeDefined();
    expect(gammaRow!.inventory.staleProposalsCount).toBe(1);
    expect(gammaRow!.oldestStaleProposalAt).toBe(expectedStaleYmd);
    expect(gammaRow!.staleProposalIds).toEqual(["rec_gamma_stale_45d_0001"]);

    const gammaStaleFinding = docReport.findings.find(
      (f) => f.code === "stale_proposals" && f.realmPath === "/gamma",
    );
    expect(gammaStaleFinding).toBeDefined();
    expect(gammaStaleFinding!.metrics.staleProposalsCount).toBe(1);
    expect(gammaStaleFinding!.metrics.oldestStaleProposalAt).toBe(
      expectedStaleYmd,
    );
    expect(gammaStaleFinding!.metrics.oldestStaleProposalAt).not.toBe(
      "unknown",
    );
    expect(gammaStaleFinding!.metrics.proposalIds).toBe(
      "rec_gamma_stale_45d_0001",
    );
    expect(gammaStaleFinding!.summary).toContain(expectedStaleYmd);
    expect(gammaStaleFinding!.summary).toContain("rec_gamma_stale_45d_0001");
  });

  it("12. Cycle-2 R5 regressions (P1 & P2-4): VisibilityFilter enforces excludeSensitivities across structured refs, direct sea.show/cat, and Slice export; Slice uses snapshot-consistent single-pass rule export with zero OFFSET drift", async () => {
    const homeDir = makeTempDir("meru-v095-r5-p1-p2-4-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R5SliceAndVisibilityOrg",
      policy: "open",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-r5", kind: "agent" };

    const alpha = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha-r5",
      name: "Alpha R5",
    });
    const beta = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta-r5",
      name: "Beta R5",
    });

    // --- P1: Confidential binding rule + confidential methodology + confidential thing/proposal
    //         cited by an internal finding (refs + thingId) and an internal decision (refs + payload) ---
    const internalBinding = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "Internal binding rule R5",
      payload: { body: "Must stay visible in slice export." },
      sensitivity: "internal",
    });
    const internalMeth = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      extKind: "methodology",
      title: "When debugging R5 -> follow public checklist",
      payload: { body: METHODOLOGY_BODY_SIMPLE },
      sensitivity: "internal",
    });
    const confBinding = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "CONF_R5_BINDING_CANARY_9011",
      payload: { body: "Confidential binding rule body." },
      sensitivity: "confidential",
    });
    const confMeth = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      extKind: "methodology",
      title: "When triaging CONF_R5_METH_CANARY_9012 -> handle privately",
      payload: { body: METHODOLOGY_BODY_WITH_CANARY },
      sensitivity: "confidential",
    });
    const confThing = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "thing",
      title: "CONF_R5_THING_CANARY_9013",
      payload: { body: "Confidential thing." },
      sensitivity: "confidential",
    });
    const confProposal = await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "CONF_R5_PROPOSAL_CANARY_9014",
      payload: { body: "Confidential proposal." },
      sensitivity: "confidential",
    });

    const internalFinding = await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Internal finding citing confidential rule and methodology",
      payload: { body: "Public diagnostic note without sensitive body." },
      refs: [internalBinding.id, confBinding.id, confMeth.id],
      thingId: confThing.id,
      sensitivity: "internal",
    });
    const internalDecision = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Internal decision citing confidential refs",
      payload: {
        body: "Public decision body.",
        proposalId: confProposal.id,
        ruleId: confBinding.id,
      },
      refs: [confBinding.id, confMeth.id, internalBinding.id],
      sensitivity: "internal",
    });
    // Also settle a card_realm while confidential rule exists
    await engine.sea.settle({
      actor: agent,
      viewerRealmId: alpha.id,
      layer: "card_realm",
      periodKey: "2026-12",
      narrativeMd: "Alpha R5 realm card narrative.",
    });

    const alphaSliceDir = makeTempDir("meru-v095-r5-slice-alpha-");
    await engine.slice.exportSlice({
      actor: human,
      viewerRealmId: alpha.id,
      outDir: alphaSliceDir,
    });

    const sliceFilesToAudit = [
      "brief.json",
      "BRIEF.md",
      "self/rules.json",
      "self/methodologies.json",
      "self/decisions.json",
      "self/things.json",
    ];
    const forbiddenConfIds = [
      confBinding.id,
      confMeth.id,
      confThing.id,
      confProposal.id,
      "CONF_R5_BINDING_CANARY_9011",
      "CONF_R5_METH_CANARY_9012",
      "CONF_R5_THING_CANARY_9013",
      "CONF_R5_PROPOSAL_CANARY_9014",
    ];
    for (const relPath of sliceFilesToAudit) {
      const content = fs.readFileSync(path.join(alphaSliceDir, relPath), "utf8");
      for (const forbidden of forbiddenConfIds) {
        expect(
          content,
          `${relPath} must NEVER contain confidential token/ID ${forbidden}`,
        ).not.toContain(forbidden);
      }
    }

    // Internal finding & decision survive export with confidential refs cleanly stripped
    const exportedBrief = JSON.parse(
      fs.readFileSync(path.join(alphaSliceDir, "brief.json"), "utf8"),
    ) as BriefOutput;
    const exportedFinding = exportedBrief.upperLedger.recentFindings.items.find(
      (f) => f.id === internalFinding.id,
    );
    expect(exportedFinding).toBeDefined();
    expect(exportedFinding!.refs).toEqual([internalBinding.id]);
    expect(exportedFinding!.thingId).toBeNull();

    const exportedDecisions = JSON.parse(
      fs.readFileSync(path.join(alphaSliceDir, "self/decisions.json"), "utf8"),
    ) as LedgerRecord[];
    const exportedDecision = exportedDecisions.find(
      (d) => d.id === internalDecision.id,
    );
    expect(exportedDecision).toBeDefined();
    expect(exportedDecision!.refs).toEqual([internalBinding.id]);
    expect(exportedDecision!.payload.proposalId).toBeUndefined();
    expect(exportedDecision!.payload.ruleId).toBeUndefined();

    // Direct sea.show on confidential rule / methodology with explicit excludeSensitivities MUST reject with NOT_FOUND
    for (const confId of [confBinding.id, confMeth.id]) {
      await expect(
        engine.sea.show({
          actor: human,
          viewerRealmId: alpha.id,
          ref: confId,
          excludeSensitivities: ["secret", "confidential"],
        }),
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof MindError && e.code === "NOT_FOUND",
      );
      await expect(
        engine.sea.show({
          actor: human,
          viewerRealmId: alpha.id,
          ref: confId,
          excludeSensitivities: ["confidential"],
        }),
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof MindError && e.code === "NOT_FOUND",
      );
    }

    // Direct sea.show on internal finding with excludeSensitivities:["secret","confidential"] sanitizes refs, thingId & context
    const shownFindingSafe = await engine.sea.show({
      actor: human,
      viewerRealmId: alpha.id,
      ref: internalFinding.id,
      context: 5,
      history: true,
      excludeSensitivities: ["secret", "confidential"],
    });
    expect(shownFindingSafe.refType).toBe("entry");
    const shownFindingStr = JSON.stringify(shownFindingSafe);
    for (const forbidden of forbiddenConfIds) {
      expect(shownFindingStr).not.toContain(forbidden);
    }

    // Scoped VisibilityHelpers.withExcludedSensitivities works directly
    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const alphaScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: alpha.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const baseVis = createVisibilityHelpers({
      db: engine.db,
      realms,
      mounts,
      actor: human,
      viewerRealmId: alpha.id,
      scope: alphaScope,
    });
    expect(baseVis.canSeeRecord(confBinding)).toBe(true);
    const scopedVis = baseVis.withExcludedSensitivities(["confidential"]);
    expect(scopedVis.canSeeRecord(confBinding)).toBe(false);
    expect(scopedVis.canSeeRecord(internalBinding)).toBe(true);
    expect(scopedVis.sanitizeRecord(internalFinding).refs).toEqual([
      internalBinding.id,
    ]);
    expect(scopedVis.sanitizeRecord(internalFinding).thingId).toBeNull();

    // --- P2-4: Single-pass snapshot-consistent Slice rule export (505 methodologies + 1 older binding rule + concurrent writer) ---
    const oldTs = "2026-01-01T00:00:00.000Z";
    const baseNewMs = Date.parse("2026-06-01T00:00:00.000Z");
    engine.db.transaction(() => {
      engine.db.insertRecord({
        id: "rec_beta_r5_old_binding_0001",
        orgId: org.id,
        realmId: beta.id,
        thingId: null,
        kind: "rule",
        extKind: null,
        title: "R5_OLD_BINDING_SURVIVOR",
        payload: { body: "Must survive alongside 505 newer methodologies." },
        refs: [],
        supersedesId: null,
        supersedesIds: [],
        supersededById: null,
        externalRef: null,
        sourceRef: null,
        authorId: human.id,
        authorKind: "human",
        authorFamily: null,
        confirmedByHuman: true,
        aboutExplicitNone: false,
        originSessionId: null,
        status: "active",
        sensitivity: "internal",
        occurredAt: oldTs,
        createdAt: oldTs,
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
      });
      for (let i = 1; i <= 505; i += 1) {
        const ts = new Date(baseNewMs + i * 1000).toISOString();
        engine.db.insertRecord({
          id: `rec_beta_r5_meth_${String(i).padStart(4, "0")}`,
          orgId: org.id,
          realmId: beta.id,
          thingId: null,
          kind: "rule",
          extKind: "methodology",
          title: `When handling R5 case ${i} -> run step ${i}`,
          payload: { body: METHODOLOGY_BODY_SIMPLE },
          refs: [],
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          externalRef: null,
          sourceRef: null,
          authorId: human.id,
          authorKind: "human",
          authorFamily: null,
          confirmedByHuman: true,
          aboutExplicitNone: false,
          originSessionId: null,
          status: "active",
          sensitivity: "internal",
          occurredAt: ts,
          createdAt: ts,
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
        });
      }
    });

    // Single-pass listRecords(limit: null) executes in ONE SQL query (zero repeated COUNT(*)/OFFSET!)
    engine.db.resetQueryCount();
    const singlePassRes = engine.db.listRecords({
      realmIds: [beta.id],
      kinds: ["rule"],
      includeSuperseded: false,
      excludeSensitivities: ["secret", "confidential"],
      limit: null,
    });
    expect(engine.db.getQueryCount()).toBe(1);
    expect(singlePassRes.items.length).toBe(506);
    expect(singlePassRes.total).toBe(506);

    // Simulate a REAL concurrent writer on a second SQLite WAL connection inserting a brand-new
    // methodology mid-export right after brief() runs inside exportSlice's readTransaction!
    const writerDb = new SqliteDb({
      dbPath: path.join(homeDir, "mind.sqlite"),
      enableVector: false,
    });
    try {
      const origBrief = engine.sea.brief.bind(engine.sea);
      let injectedMidExport = false;
      const briefSpy = vi
        .spyOn(engine.sea, "brief")
        .mockImplementation((briefParams) => {
          const res = origBrief(briefParams);
          if (!injectedMidExport) {
            injectedMidExport = true;
            const concurrentTs = new Date(baseNewMs + 9999 * 1000).toISOString();
            writerDb.insertRecord({
              id: "rec_beta_r5_concurrent_new_9999",
              orgId: org.id,
              realmId: beta.id,
              thingId: null,
              kind: "rule",
              extKind: "methodology",
              title: "When concurrent writer commits mid-slice -> stay isolated",
              payload: { body: METHODOLOGY_BODY_SIMPLE },
              refs: [],
              supersedesId: null,
              supersedesIds: [],
              supersededById: null,
              externalRef: null,
              sourceRef: null,
              authorId: human.id,
              authorKind: "human",
              authorFamily: null,
              confirmedByHuman: true,
              aboutExplicitNone: false,
              originSessionId: null,
              status: "active",
              sensitivity: "internal",
              occurredAt: concurrentTs,
              createdAt: concurrentTs,
              redactedAt: null,
              redactedBy: null,
              redactedReason: null,
            });
          }
          return res;
        });

      const betaSliceDir = makeTempDir("meru-v095-r5-slice-beta-");
      try {
        await engine.slice.exportSlice({
          actor: human,
          viewerRealmId: beta.id,
          outDir: betaSliceDir,
        });
      } finally {
        briefSpy.mockRestore();
      }
      expect(injectedMidExport).toBe(true);

      const betaRules = JSON.parse(
        fs.readFileSync(path.join(betaSliceDir, "self/rules.json"), "utf8"),
      ) as LedgerRecord[];
      const betaMeths = JSON.parse(
        fs.readFileSync(
          path.join(betaSliceDir, "self/methodologies.json"),
          "utf8",
        ),
      ) as LedgerRecord[];
      const betaBrief = JSON.parse(
        fs.readFileSync(path.join(betaSliceDir, "brief.json"), "utf8"),
      ) as BriefOutput;

      // Snapshot consistency: rules.json=1, methodologies.json=505 (zero duplicates, matches brief snapshot!)
      expect(betaRules.map((r) => r.id)).toEqual([
        "rec_beta_r5_old_binding_0001",
      ]);
      expect(betaMeths.length).toBe(505);
      expect(new Set(betaMeths.map((m) => m.id)).size).toBe(505);
      expect(betaBrief.governanceStats?.methodologyCount).toBe(505);
      expect(betaBrief.governanceStats?.bindingCount).toBe(1);
      // Concurrent insert committed AFTER the export readTransaction snapshot began is NOT mixed into the old snapshot
      expect(
        betaMeths.some((m) => m.id === "rec_beta_r5_concurrent_new_9999"),
      ).toBe(false);

      // Next export cleanly observes the committed concurrent insert (506 methodologies, still zero duplicates!)
      const betaSliceDir2 = makeTempDir("meru-v095-r5-slice-beta-2-");
      await engine.slice.exportSlice({
        actor: human,
        viewerRealmId: beta.id,
        outDir: betaSliceDir2,
      });
      const betaMeths2 = JSON.parse(
        fs.readFileSync(
          path.join(betaSliceDir2, "self/methodologies.json"),
          "utf8",
        ),
      ) as LedgerRecord[];
      expect(betaMeths2.length).toBe(506);
      expect(new Set(betaMeths2.map((m) => m.id)).size).toBe(506);
      expect(
        betaMeths2.some((m) => m.id === "rec_beta_r5_concurrent_new_9999"),
      ).toBe(true);
    } finally {
      writerDb.close();
    }
  });

  it("Cycle-2 R6 regressions (P1, P2-3, P2-4, P2-5): padded/NFD payload.sourceRef confidential filtering in Slice & show, single-pass listSeabedEntries(limit:null), readTransaction query_only + zero phantom events, and replay authorized secret anchor with explicit excludeSensitivities", async () => {
    const homeDir = makeTempDir("meru-v095-r6-regressions-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R6RegressionsOrg",
      policy: "open",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-r6", kind: "agent" };
    const alpha = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha-r6",
      name: "Alpha R6",
    });

    // --- P1: Confidential reference filtering on whitespace-padded & NFD payload.sourceRef ---
    const confRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "rule",
      title: "CONF_R6_RULE_CANARY_8811",
      payload: { body: "Confidential rule body." },
      sensitivity: "confidential",
    });
    // Case A: Written via appendRecord with padded `payload.sourceRef: " <confId> "`
    const decisionViaWrite = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Decision referencing confidential rule via padded payload.sourceRef",
      payload: {
        body: "Public decision referencing confidential record.",
        sourceRef: ` ${confRule.id} `,
      },
      sensitivity: "internal",
    });
    expect(decisionViaWrite.sourceRef).toBe(confRule.id);
    expect(decisionViaWrite.payload.sourceRef).toBe(confRule.id);

    // Case B: Simulate a pre-existing unnormalized SQLite row with raw whitespace-padded
    //         `payload.sourceRef` AND `refs` to prove read-side visibility filtering ALSO strips it!
    const rawUnnormalizedDecisionId = "rec_r6_preexisting_padded_source_ref";
    const nowIso = new Date().toISOString();
    engine.db.insertRecord({
      id: rawUnnormalizedDecisionId,
      orgId: org.id,
      realmId: alpha.id,
      thingId: null,
      kind: "decision",
      extKind: null,
      title: "Pre-existing decision with unnormalized padded payload.sourceRef",
      payload: {
        body: "Pre-existing row body.",
        sourceRef: `  ${confRule.id}\t `,
      },
      refs: [` ${confRule.id} `],
      supersedesId: null,
      supersedesIds: [],
      supersededById: null,
      externalRef: null,
      sourceRef: ` ${confRule.id} `,
      authorId: human.id,
      authorKind: "human",
      authorFamily: null,
      confirmedByHuman: true,
      aboutExplicitNone: false,
      originSessionId: null,
      status: "active",
      sensitivity: "internal",
      occurredAt: nowIso,
      createdAt: nowIso,
      redactedAt: null,
      redactedBy: null,
      redactedReason: null,
    });

    // Slice export MUST strip confRule.id from brief.json, BRIEF.md, and self/decisions.json!
    const sliceDir = makeTempDir("meru-v095-r6-slice-");
    await engine.slice.exportSlice({
      actor: human,
      viewerRealmId: alpha.id,
      outDir: sliceDir,
    });
    for (const relPath of ["brief.json", "BRIEF.md", "self/decisions.json"]) {
      const text = fs.readFileSync(path.join(sliceDir, relPath), "utf8");
      expect(
        text,
        `${relPath} must never leak confidential sourceRef ${confRule.id}`,
      ).not.toContain(confRule.id);
      expect(text).not.toContain("CONF_R6_RULE_CANARY_8811");
    }
    const exportedDecisions = JSON.parse(
      fs.readFileSync(path.join(sliceDir, "self/decisions.json"), "utf8"),
    ) as LedgerRecord[];
    const expWriteDec = exportedDecisions.find(
      (d) => d.id === decisionViaWrite.id,
    );
    const expLegacyDec = exportedDecisions.find(
      (d) => d.id === rawUnnormalizedDecisionId,
    );
    expect(expWriteDec).toBeDefined();
    expect(expWriteDec!.sourceRef).toBeNull();
    expect(expWriteDec!.payload.sourceRef).toBeUndefined();
    expect(expLegacyDec).toBeDefined();
    expect(expLegacyDec!.sourceRef).toBeNull();
    expect(expLegacyDec!.payload.sourceRef).toBeUndefined();
    expect(expLegacyDec!.refs).toEqual([]);

    // `show` with excludeSensitivities MUST also strip confRule.id from BOTH decisions!
    for (const decId of [decisionViaWrite.id, rawUnnormalizedDecisionId]) {
      const shown = await engine.sea.show({
        actor: human,
        viewerRealmId: alpha.id,
        ref: decId,
        excludeSensitivities: ["confidential"],
      });
      expect(shown.refType).toBe("entry");
      expect(JSON.stringify(shown)).not.toContain(confRule.id);
    }

    // --- P2-3: listSeabedEntries({ limit: null }) fetches all 55 rows in 1 SQL query ---
    const seaRealm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "seabed-r6",
      name: "Seabed R6",
    });
    const seaBaseMs = Date.parse("2026-12-01T00:00:00.000Z");
    engine.db.transaction(() => {
      for (let i = 1; i <= 55; i += 1) {
        const ts = new Date(seaBaseMs + i * 1000).toISOString();
        engine.db.insertSeabedEntry({
          id: `sea_r6_entry_${String(i).padStart(3, "0")}`,
          orgId: org.id,
          realmId: seaRealm.id,
          topicId: null,
          kind: "evidence",
          authorId: agent.id,
          authorKind: "agent",
          authorFamily: null,
          text: `R6 seabed entry ${i}`,
          blobSha256: null,
          sourceRef: null,
          metadata: {},
          occurredAt: ts,
          originSessionId: null,
          sensitivity: "internal",
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
          createdAt: ts,
        });
      }
    });
    engine.db.resetQueryCount();
    const allSeabed = engine.db.listSeabedEntries({
      realmIds: [seaRealm.id],
      limit: null,
    });
    expect(engine.db.getQueryCount()).toBe(1);
    expect(allSeabed.items.length).toBe(55);
    expect(allSeabed.total).toBe(55);

    // Default limit (undefined) still paginates at 50 with accurate total 55
    const defaultSeabed = engine.db.listSeabedEntries({
      realmIds: [seaRealm.id],
    });
    expect(defaultSeabed.items.length).toBe(50);
    expect(defaultSeabed.total).toBe(55);

    // limit: null with explicit offset respects offset while returning full total
    const offsetSeabed = engine.db.listSeabedEntries({
      realmIds: [seaRealm.id],
      limit: null,
      offset: 5,
    });
    expect(offsetSeabed.items.length).toBe(50);
    expect(offsetSeabed.total).toBe(55);

    // --- P2-4: readTransaction blocks writes at SQLite boundary & emits 0 committed events ---
    const beforeSeq = engine.db.listChangeLog({
      orgId: org.id,
      realmIds: [seaRealm.id],
      sinceSeq: 0,
      limit: 500,
    }).entries.length;
    const receivedEvents: Array<{ orgId: string; realmId: string; seq?: number }> =
      [];
    const unsub = engine.db.onChangeCommitted((evs) => {
      receivedEvents.push(...evs);
    });
    try {
      // (a) Direct write + throw inside readTransaction MUST be rejected before commit event
      expect(() =>
        engine.db.readTransaction(() => {
          engine.db.appendChangeLog({
            orgId: org.id,
            realmId: seaRealm.id,
            entityType: "seabed",
            entityId: "sea_r6_illegal_write_throw",
            op: "insert",
            actorId: agent.id,
            createdAt: new Date().toISOString(),
          });
          throw new Error("simulated post-write throw");
        }),
      ).toThrow(/readonly|read-only/i);

      // (b) Direct write caught inside readTransaction (non-throwing body) MUST STILL fail to persist & emit 0 events
      let caughtWriteErr: unknown = null;
      const nonThrowingReadResult = engine.db.readTransaction(() => {
        try {
          engine.db.appendChangeLog({
            orgId: org.id,
            realmId: seaRealm.id,
            entityType: "seabed",
            entityId: "sea_r6_illegal_write_caught",
            op: "insert",
            actorId: agent.id,
            createdAt: new Date().toISOString(),
          });
        } catch (err) {
          caughtWriteErr = err;
        }
        // Nested readTransaction + normal reads still succeed cleanly
        return engine.db.readTransaction(
          () =>
            engine.db.listSeabedEntries({
              realmIds: [seaRealm.id],
              limit: null,
            }).total,
        );
      });
      expect(caughtWriteErr).toBeInstanceOf(Error);
      expect(String(caughtWriteErr)).toMatch(/readonly|read-only/i);
      expect(nonThrowingReadResult).toBe(55);

      // (c) Nested write transaction / dryRunTransaction inside readTransaction MUST fail cleanly
      expect(() =>
        engine.db.readTransaction(() =>
          engine.db.transaction(() => {
            engine.db.appendChangeLog({
              orgId: org.id,
              realmId: seaRealm.id,
              entityType: "seabed",
              entityId: "sea_r6_nested_tx",
              op: "insert",
              actorId: agent.id,
              createdAt: new Date().toISOString(),
            });
          }),
        ),
      ).toThrow(/readTransaction|read-only/i);
      expect(() =>
        engine.db.readTransaction(() =>
          engine.db.dryRunTransaction(() => true),
        ),
      ).toThrow(/readTransaction|read-only/i);

      const afterFailedWrites = engine.db.listChangeLog({
        orgId: org.id,
        realmIds: [seaRealm.id],
        sinceSeq: 0,
        limit: 500,
      }).entries;
      expect(afterFailedWrites.length).toBe(beforeSeq);
      expect(receivedEvents).toEqual([]);

      // (d) Subsequent normal write outside readTransaction MUST succeed & emit committed event
      const committedEntry = engine.db.appendChangeLog({
        orgId: org.id,
        realmId: seaRealm.id,
        entityType: "seabed",
        entityId: "sea_r6_normal_write_after",
        op: "insert",
        actorId: agent.id,
        createdAt: new Date().toISOString(),
      });
      expect(committedEntry.seq).toBeGreaterThan(0);
      expect(receivedEvents.length).toBe(1);
      expect(receivedEvents[0]!.seq).toBe(committedEntry.seq);
    } finally {
      unsub();
    }

    // --- P2-5: Explicit empty/non-secret excludeSensitivities retains authorized secret anchor in replay ---
    const secretAnchor = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Authorized secret anchor for replay R6",
      payload: { body: "Secret anchor payload body." },
      sensitivity: "secret",
    });

    // (a) Omitted excludeSensitivities -> chain length 1
    const replayOmitted = engine.sea.replay({
      actor: human,
      viewerRealmId: alpha.id,
      entryId: secretAnchor.id,
    });
    expect(replayOmitted.supersedeChain.map((n) => n.id)).toEqual([
      secretAnchor.id,
    ]);

    // (b) Explicit empty excludeSensitivities: [] -> chain length 1
    const replayEmpty = engine.sea.replay({
      actor: human,
      viewerRealmId: alpha.id,
      entryId: secretAnchor.id,
      excludeSensitivities: [],
    });
    expect(replayEmpty.supersedeChain.map((n) => n.id)).toEqual([
      secretAnchor.id,
    ]);

    // (c) Explicit non-secret excludeSensitivities: ["confidential"] -> chain length 1
    const replayConfOnly = engine.sea.replay({
      actor: human,
      viewerRealmId: alpha.id,
      entryId: secretAnchor.id,
      excludeSensitivities: ["confidential"],
    });
    expect(replayConfOnly.supersedeChain.map((n) => n.id)).toEqual([
      secretAnchor.id,
    ]);

    // (d) Explicit excludeSensitivities: ["secret"] -> NOT_FOUND on replay AND length 0 on direct traverseSupersedeDag
    expect(() =>
      engine.sea.replay({
        actor: human,
        viewerRealmId: alpha.id,
        entryId: secretAnchor.id,
        excludeSensitivities: ["secret"],
      }),
    ).toThrow(/not found/i);

    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const alphaScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: alpha.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const visExcludeSecret = createVisibilityHelpers({
      db: engine.db,
      realms,
      mounts,
      actor: human,
      viewerRealmId: alpha.id,
      scope: alphaScope,
      excludeSensitivities: ["secret"],
    });
    expect(visExcludeSecret.traverseSupersedeDag(secretAnchor).nodes).toEqual(
      [],
    );

    // (e) Non-anchor secret neighbor in a supersede chain MUST STILL remain hidden!
    const publicBase = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Internal finding superseded by secret revision",
      payload: { body: "Public base." },
      sensitivity: "internal",
    });
    const secretRevision = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Secret successor revision",
      payload: { body: "Secret successor." },
      supersedesId: publicBase.id,
      sensitivity: "secret",
    });
    for (const ex of [undefined, [] as const, ["confidential"] as const]) {
      const rep = engine.sea.replay({
        actor: human,
        viewerRealmId: alpha.id,
        entryId: publicBase.id,
        ...(ex !== undefined ? { excludeSensitivities: [...ex] } : {}),
      });
      expect(rep.supersedeChain.map((n) => n.id)).toEqual([publicBase.id]);
      expect(rep.supersedeChain.map((n) => n.id)).not.toContain(
        secretRevision.id,
      );
    }
  });
});
