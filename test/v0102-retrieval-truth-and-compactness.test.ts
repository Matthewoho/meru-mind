import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRecordFtsBody,
  compileAliasMatcher,
  createAuthToken,
  createMindEngine,
  CURRENT_FTS_BODY_VERSION,
  formatGrepMarkdown,
  formatObjectCreateMarkdown,
  formatSearchMarkdown,
  formatShowMarkdown,
  LocalMindSurface,
  matchesCompiledAlias,
  MAX_CJK_SPAN_SCANNED_CHARS,
  MAX_MATCHED_TERMS,
  META_KEY_FTS_BODY_VERSION,
  MindError,
  normalizeForFts,
  RULE_SUBTYPE_METHODOLOGY,
  runRealmDoctor,
  SqliteDb,
  startMindServer,
  validateObjectCreateBaseInputs,
  type Actor,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { formatWriteResultMarkdown } from "../src/format/markdown.js";
import { createMindMcpServer } from "../src/mcp.js";
import { BASH_SHELL } from "./helpers/shells.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

const HUMAN_ADMIN: Actor = { id: "alice", kind: "human", role: "admin" };
const AGENT_USER: Actor = { id: "agent-v0102", kind: "agent", role: "member" };
const AGENT_OTHER: Actor = { id: "agent-other", kind: "agent", role: "member" };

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

function runCli(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve("dist/cli.js"), ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function runVerbatimRetireCommand(
  retireCommand: string,
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const quoteSh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const shellCmd = retireCommand.replace(
    /^meru-mind\b/,
    `${quoteSh(process.execPath)} ${quoteSh(path.resolve("dist/cli.js"))}`,
  );
  return new Promise((resolve) => {
    const child = spawn(BASH_SHELL, ["-c", shellCmd], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function uploadAttachment(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: string | Buffer;
}): Promise<{ uploadId: string }> {
  const buf =
    typeof params.content === "string"
      ? Buffer.from(params.content, "utf8")
      : params.content;
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const resp = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: buf.byteLength,
      sha256,
    }),
  });
  if (resp.status !== 200) {
    throw new Error(`Upload ticket failed (${resp.status}): ${await resp.text()}`);
  }
  const ticket = (await resp.json()) as {
    uploadId: string;
    uploadUrl: string;
    headers: Record<string, string>;
  };
  const putUrl = new URL(ticket.uploadUrl, `${params.srvUrl}/`).toString();
  const putResp = await fetch(putUrl, {
    method: "PUT",
    headers: ticket.headers,
    body: new Uint8Array(buf),
  });
  if (putResp.status !== 200) {
    throw new Error(`Upload PUT failed (${putResp.status}): ${await putResp.text()}`);
  }
  return { uploadId: ticket.uploadId };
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

describe("v0.10.2 Wave A — Retrieval Truth, Compactness, Exact-ID Seabed, Primary Digest & Visible Alias Bridging", () => {
  it("Feature 1: Partial-supersede 24h sibling echo, safe --retires hint, retired-ID filtering on unlinkedBodyMentions, and doctor partial_supersede_suspects lifecycle", async () => {
    const homeDir = makeTempDir("meru-v0102-f1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "V0102F1Org",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      scope: "Operations and incident decisions",
    });
    const secretSib = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "secret-sib",
      name: "Secret Sib",
    });

    const apiObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "service",
      name: "checkout-api",
    });
    const hiddenObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: secretSib.id,
      kind: "service",
      name: "hidden-sib-svc",
    });
    // Hidden sibling active record must NEVER surface in ops echo or ops doctor
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: secretSib.id,
      kind: "finding",
      title: "Secret sibling checkout note",
      payload: { body: "Must never leak to ops." },
      objectIds: [hiddenObj.id],
    });

    const opsSurface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: AGENT_USER,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    // 3-step chain on service:checkout-api within 24h: A -> X -> B (--supersedes X)
    const recA = await opsSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Initial timeout hypothesis for checkout-api",
      body: "Suspected upstream TLS handshake stall on checkout-api.",
      about: ["service:checkout-api"],
    });
    const recX = await opsSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Intermediate retry tuning for checkout-api",
      body: "Temporarily raised retry budget to 3 attempts.",
      about: ["service:checkout-api"],
    });
    const recB = await opsSurface.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When configuring checkout-api upstream timeouts",
      title: "Final root cause and timeout cap for checkout-api",
      body: "Connection pool exhaustion caused stalls; cap timeout at 4s.",
      about: ["service:checkout-api"],
      supersedes: [recX.record.id],
    });

    // 1. B's write echo relatedActive lists A (even though B passed --supersedes X!)
    expect(recB.relatedActive?.map((r) => r.id)).toContain(recA.record.id);
    expect(recB.relatedActive?.map((r) => r.id)).not.toContain(recX.record.id);
    expect(recB.relatedActive?.map((r) => r.id)).not.toContain(recB.record.id);

    // 2. Write Markdown recommends --retires + --because <B.id> (NOT --supersedes)
    const mdB = formatWriteResultMarkdown({
      title: "Record Written",
      payloadOut: { id: recB.record.id, realmPath: "/ops" },
      echo: { relatedActive: recB.relatedActive },
    });
    expect(mdB).toContain(
      `--kind receipt --about service:checkout-api --retires ${recA.record.id} --because ${recB.record.id}`,
    );
    expect(mdB).not.toContain(`--supersedes ${recA.record.id}`);

    // 3. Citing A via --because suppresses A from relatedActive on a sibling supersede write
    const recY = await opsSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Secondary telemetry probe for checkout-api",
      body: "Measured queue depth during peak traffic.",
      about: ["service:checkout-api"],
    });
    const recC = await opsSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Confirmed queue metrics for checkout-api",
      body: "Finalized telemetry threshold.",
      about: ["service:checkout-api"],
      supersedes: [recY.record.id],
      because: [recA.record.id],
    });
    expect(recC.relatedActive?.map((r) => r.id) ?? []).not.toContain(
      recA.record.id,
    );

    // 4. admin doctor reports partial_supersede_suspects (severity: "info", healthy: true, lists B/X/A)
    const runOpsDoctor = () => {
      const opsTree = engine.sea.tree({
        actor: AGENT_USER,
        viewerRealmId: ops.id,
        includeObjects: true,
        depth: "all",
      });
      return runRealmDoctor(opsTree, undefined, undefined, {
        db: engine.db,
        realms: engine.db.listRealms(),
        mounts: engine.db.listMounts(),
        actor: AGENT_USER,
        viewerRealmId: ops.id,
        visibleRealmIds: [ops.id],
        visibleSeabedRealmIds: [ops.id],
        includeBackupFreshness: false,
      });
    };
    const docBefore = runOpsDoctor();
    expect(docBefore.healthy).toBe(true);
    const partialFinding = docBefore.findings.find(
      (f) => f.code === "partial_supersede_suspects",
    );
    expect(partialFinding).toBeDefined();
    expect(partialFinding!.severity).toBe("info");
    expect(docBefore.sensing?.partialSupersedeSuspects.totalCount).toBeGreaterThanOrEqual(
      1,
    );
    const matchingSuspect =
      docBefore.sensing?.partialSupersedeSuspects.items.find(
        (it) =>
          it.successorId === recB.record.id &&
          it.supersededId === recX.record.id &&
          it.suspectId === recA.record.id,
      );
    expect(matchingSuspect).toBeDefined();
    expect(matchingSuspect!.objectIds).toEqual([apiObj.id]);

    // 5. Retiring A with A's ID mentioned in the body produces ZERO unlinkedBodyMentions warning for A
    const retireA = await opsSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Retire initial timeout hypothesis",
      body: `Closing ${recA.record.id} after root cause confirmation in ${recB.record.id}.`,
      about: ["service:checkout-api"],
      retires: [recA.record.id],
      because: [recB.record.id],
    });
    expect(retireA.unlinkedBodyMentions).toBeUndefined();

    // Once A is retired, A no longer appears in partial_supersede_suspects!
    const docAfterRetireA = runOpsDoctor();
    expect(
      docAfterRetireA.sensing?.partialSupersedeSuspects.items.some(
        (it) => it.suspectId === recA.record.id,
      ),
    ).toBe(false);

    await opsSurface.close();
  });

  it("Feature 2: Exact-ID show sea_<id> & show att_<id> tri-state includeDescendantSeabed across Local Surface, HTTP, MCP, and CLI + strict security isolation", async () => {
    const homeDir = makeTempDir("meru-v0102-f2-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const engine = srv.engine;
    const org1 = engine.db.listOrgs()[0]!;
    engine.ledger.setOrgPolicy({
      orgId: org1.id,
      policy: "tree",
      actor: HUMAN_ADMIN,
    });
    const root1 = engine.db.getRealmByPath(org1.id, "/")!;
    const parent = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org1.id,
      parentId: root1.id,
      slug: "parent",
      name: "Parent",
    });
    const child = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org1.id,
      parentId: parent.id,
      slug: "child",
      name: "Child",
    });
    const sibling = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org1.id,
      parentId: root1.id,
      slug: "sibling",
      name: "Sibling",
    });
    const mountedLedgerOnly = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org1.id,
      parentId: root1.id,
      slug: "mounted-ro",
      name: "Mounted Ledger Only",
    });
    engine.ledger.mountRealm({
      actor: HUMAN_ADMIN,
      viewerRealmId: parent.id,
      targetRealmId: mountedLedgerOnly.id,
      scope: "ledger",
    });

    // Cross-org setup
    const { rootRealm: org2Root } = engine.ledger.createOrg({
      name: "OtherOrgF2",
      policy: "tree",
    });

    const parentObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: parent.id,
      targetRealmRef: "/parent",
      kind: "service",
      name: "gateway",
    });

    const parentTok = createAuthToken({
      db: engine.db,
      orgId: org1.id,
      actorId: AGENT_USER.id,
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: parent.id,
      createdBy: HUMAN_ADMIN.id,
      label: "f2-parent",
    });
    const childTok = createAuthToken({
      db: engine.db,
      orgId: org1.id,
      actorId: "agent-child",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: child.id,
      createdBy: HUMAN_ADMIN.id,
      label: "f2-child",
    });
    const sibTok = createAuthToken({
      db: engine.db,
      orgId: org1.id,
      actorId: AGENT_OTHER.id,
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: sibling.id,
      createdBy: HUMAN_ADMIN.id,
      label: "f2-sib",
    });
    const mountedTok = createAuthToken({
      db: engine.db,
      orgId: org1.id,
      actorId: "agent-mounted",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: mountedLedgerOnly.id,
      createdBy: HUMAN_ADMIN.id,
      label: "f2-mounted",
    });

    const captureWithAtt = async (
      token: string,
      realmPath: string,
      text: string,
      filename: string,
      opts?: { sensitivity?: "secret" | "internal"; objectIds?: string[] },
    ) => {
      const up =
        opts?.sensitivity === "secret"
          ? null
          : await uploadAttachment({
              srvUrl: srv.url,
              token,
              filename,
              mime: "text/plain",
              content: `attachment-body-${filename}`,
            });
      const resp = await fetch(`${srv.url}/v1/raw`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: realmPath,
          kind: "evidence",
          text,
          ...(opts?.sensitivity ? { sensitivity: opts.sensitivity } : {}),
          ...(up
            ? {
                attachments: [
                  { uploadId: up.uploadId, caption: `caption-${filename}` },
                ],
              }
            : {}),
        }),
      });
      expect(resp.status).toBe(200);
      const sea = (await resp.json()) as { id: string };
      if (opts?.objectIds) {
        for (const oid of opts.objectIds) {
          engine.db.insertEntryObject({
            orgId: org1.id,
            entryId: sea.id,
            objectId: oid,
            linkedAt: new Date().toISOString(),
            linkedBy: HUMAN_ADMIN.id,
          });
        }
      }
      const att = engine.db.listEntryBlobsByEntryId(sea.id)[0] ?? null;
      return { seaId: sea.id, attId: att?.id ?? null };
    };

    const childNormal = await captureWithAtt(
      childTok.token,
      "/parent/child",
      "Authorized child seabed log CHILD_SEA_VISIBLE_01",
      "child-evidence.txt",
      { objectIds: [parentObj.id] },
    );
    const childSecret = await captureWithAtt(
      childTok.token,
      "/parent/child",
      "Secret child seabed log",
      "child-secret.txt",
      { sensitivity: "secret" },
    );
    const childRedacted = await captureWithAtt(
      childTok.token,
      "/parent/child",
      "Soon redacted child seabed log",
      "child-redacted.txt",
    );
    engine.ledger.redact({
      actor: HUMAN_ADMIN,
      entryId: childRedacted.seaId,
      reason: "test-redaction",
    });
    const sibEntry = await captureWithAtt(
      sibTok.token,
      "/sibling",
      "Sibling realm seabed log",
      "sibling-evidence.txt",
    );
    const mountedEntry = await captureWithAtt(
      mountedTok.token,
      "/mounted-ro",
      "Ledger-only mount seabed log",
      "mounted-evidence.txt",
    );
    const org2Sea = await engine.ledger.captureSeabed({
      actor: AGENT_OTHER,
      viewerRealmId: org2Root.id,
      kind: "evidence",
      text: "Cross-org seabed log",
    });
    const org2AttId = "att_v0102_cross_org_01";
    engine.db.insertEntryBlob({
      id: org2AttId,
      orgId: org2Root.orgId,
      entryId: org2Sea.id,
      ordinal: 0,
      storageKey: "blobs/cross-org.txt",
      filename: "org2-evidence.txt",
      mime: "text/plain",
      channel: "file",
      bytes: 16,
      sha256: "e".repeat(64),
      companionText: "cross-org",
      bodyText: "cross-org",
      createdBy: AGENT_OTHER.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    const org2Entry = { seaId: org2Sea.id, attId: org2AttId };

    const parentSurface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: parentTok.record.id,
        orgId: org1.id,
        actor: AGENT_USER,
        boundRealmId: parent.id,
        boundSource: "token",
        authKind: "bearer",
      },
      ownsEngine: false,
    });

    // 1) Default (omitted) opens authorized child sea_ & att_ across Local Surface, HTTP, MCP, and CLI
    const childAttId = childNormal.attId!;
    const localSea = await parentSurface.show({ ref: childNormal.seaId });
    expect(localSea.refType).toBe("entry");
    const localAtt = await parentSurface.show({ ref: childAttId });
    expect(localAtt.refType).toBe("attachment");

    const authHeaders = { Authorization: `Bearer ${parentTok.token}` };
    const httpSeaDefault = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(childNormal.seaId)}`,
      { headers: authHeaders },
    );
    expect(httpSeaDefault.status).toBe(200);
    const httpAttDefault = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(childAttId)}`,
      { headers: authHeaders },
    );
    expect(httpAttDefault.status).toBe(200);
    const httpTicketDefault = await fetch(
      `${srv.url}/v1/attachments/${encodeURIComponent(childAttId)}/ticket`,
      { headers: authHeaders },
    );
    expect(httpTicketDefault.status).toBe(200);

    // MCP HTTP mind_show default opens child sea_ and att_, explicit false returns NOT_FOUND
    const mcpClient = new Client({ name: "v0102-f2-mcp", version: "1.0.0" });
    const mcpTransport = new StreamableHTTPClientTransport(
      new URL(`${srv.url}/mcp`),
      { requestInit: { headers: authHeaders } },
    );
    await mcpClient.connect(mcpTransport);
    try {
      const mcpSeaOk = await mcpClient.callTool({
        name: "mind_show",
        arguments: { ref: childNormal.seaId },
      });
      expect(mcpSeaOk.isError).not.toBe(true);
      expect(JSON.stringify(mcpSeaOk.content)).toContain("CHILD_SEA_VISIBLE_01");

      const mcpAttOk = await mcpClient.callTool({
        name: "mind_show",
        arguments: { ref: childAttId },
      });
      expect(mcpAttOk.isError).not.toBe(true);
      expect(JSON.stringify(mcpAttOk.content)).toContain("child-evidence.txt");

      const mcpSeaFalse = await mcpClient.callTool({
        name: "mind_show",
        arguments: { ref: childNormal.seaId, include_descendant_seabed: false },
      });
      expect(mcpSeaFalse.isError).toBe(true);
      expect(JSON.stringify(mcpSeaFalse.content)).toContain("not_found");

      const mcpAttFalse = await mcpClient.callTool({
        name: "mind_show",
        arguments: { ref: childAttId, include_descendant_seabed: false },
      });
      expect(mcpAttFalse.isError).toBe(true);
      expect(JSON.stringify(mcpAttFalse.content)).toContain("not_found");
    } finally {
      await mcpClient.close();
    }

    // Remote CLI show default succeeds; --no-include-descendant-seabed fails closed with NOT_FOUND
    const cliEnv = {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: parentTok.token,
    };
    const cliSeaOk = await runCli(["show", childNormal.seaId], cliEnv);
    expect(cliSeaOk.exitCode, cliSeaOk.stderr).toBe(0);
    expect(cliSeaOk.stdout).toContain("CHILD_SEA_VISIBLE_01");

    const cliAttOk = await runCli(["show", childAttId], cliEnv);
    expect(cliAttOk.exitCode, cliAttOk.stderr).toBe(0);
    expect(cliAttOk.stdout).toContain("child-evidence.txt");

    const cliSeaDenied = await runCli(
      ["show", childNormal.seaId, "--no-include-descendant-seabed"],
      cliEnv,
    );
    expect(cliSeaDenied.exitCode).not.toBe(0);
    expect(cliSeaDenied.stderr + cliSeaDenied.stdout).toContain("not_found");

    const cliAttDenied = await runCli(
      ["show", childAttId, "--no-include-descendant-seabed"],
      cliEnv,
    );
    expect(cliAttDenied.exitCode).not.toBe(0);
    expect(cliAttDenied.stderr + cliAttDenied.stdout).toContain("not_found");

    // 2) Explicit false refuses across Local Surface & HTTP
    await expect(
      parentSurface.show({ ref: childNormal.seaId, includeDescendantSeabed: false }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      parentSurface.show({ ref: childAttId, includeDescendantSeabed: false }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      (
        await fetch(
          `${srv.url}/v1/show?ref=${encodeURIComponent(childNormal.seaId)}&include_descendant_seabed=false`,
          { headers: authHeaders },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `${srv.url}/v1/attachments/${encodeURIComponent(childAttId)}/ticket?include_descendant_seabed=false`,
          { headers: authHeaders },
        )
      ).status,
    ).toBe(404);

    // 3) Security isolation: sibling, ledger-only @mount, secret, redacted, cross-org ALL return opaque NOT_FOUND
    for (const pair of [sibEntry, mountedEntry, childSecret, childRedacted, org2Entry]) {
      const refs = pair.attId ? [pair.seaId, pair.attId] : [pair.seaId];
      for (const ref of refs) {
        await expect(parentSurface.show({ ref })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        const httpResp = await fetch(
          `${srv.url}/v1/show?ref=${encodeURIComponent(ref)}`,
          { headers: authHeaders },
        );
        expect(httpResp.status, `Expected 404 for ${ref}`).toBe(404);
      }
      if (pair.attId) {
        const ticketResp = await fetch(
          `${srv.url}/v1/attachments/${encodeURIComponent(pair.attId)}/ticket`,
          { headers: authHeaders },
        );
        expect(ticketResp.status, `Expected 404 ticket for ${pair.attId}`).toBe(404);
      }
    }

    // 4) show <realm> and show <object> STILL exclude descendant seabed by default!
    const showRealm = await parentSurface.show({ ref: "/parent" });
    expect(showRealm.refType).toBe("realm");
    if (showRealm.refType !== "realm") throw new Error("Expected realm");
    expect(
      showRealm.brief.surface.recentMessages.items.some(
        (m) => m.id === childNormal.seaId,
      ),
    ).toBe(false);

    const showObj = await parentSurface.show({ ref: "service:gateway" });
    expect(showObj.refType).toBe("object");
    if (showObj.refType !== "object") throw new Error("Expected object");
    expect(showObj.card.counts.total).toBe(0);
    expect(showObj.card.counts.raw ?? 0).toBe(0);
    expect(
      showObj.card.recentEntries.some((e) => e.id === childNormal.seaId),
    ).toBe(false);

    await parentSurface.close();
  });

  it("Feature 3: Primary-scope-invariant digest across search/grep/ls/show <realm>, fromHitObject: true preservation under --if-rules-changed", async () => {
    const homeDir = makeTempDir("meru-v0102-f3-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "V0102F3Org",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      scope: "Operations and incident decisions",
    });
    const objA = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "service",
      name: "alpha-svc",
    });
    const objB = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "service",
      name: "beta-svc",
    });

    const realmWallRule = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Ops global wall rule: freeze after 17:00",
      payload: { body: "No routine deploys after 17:00 CST." },
    });
    const methRule = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: "When rolling back -> run rollback checklist",
      payload: {
        body: [
          "## When to use",
          "Before rolling back any production service in /ops.",
          "## Steps",
          "1. Capture live revision diff. 2. Route traffic back cleanly.",
          "## Definition of Done",
          "Live readback confirms 100% healthy traffic.",
          "## Controlled Entry",
          "ops-rollback-runner",
        ].join("\n"),
      },
    });
    const objARule = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Alpha-svc hard rule: require canary",
      payload: { body: "Alpha-svc must pass 5% canary before 100% traffic." },
      objectIds: [objA.id],
    });
    const objBRule = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Beta-svc hard rule: drain queue first",
      payload: { body: "Beta-svc must drain Redis queue prior to restart." },
      objectIds: [objB.id],
    });

    await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "ALPHA_NEEDLE_F3 finding",
      payload: { body: "ALPHA_NEEDLE_F3 latency spike on alpha-svc." },
      objectIds: [objA.id],
    });
    await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "BETA_NEEDLE_F3 finding",
      payload: { body: "BETA_NEEDLE_F3 queue backlog on beta-svc." },
      objectIds: [objB.id],
    });

    const showOps = engine.sea.brief({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      target: "/ops",
    });
    const primaryDigest = showOps.applicableGuidance!.digest!;
    expect(primaryDigest).toMatch(/^g1:[0-9a-f]{64}$/);

    const searchA = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      in: "/ops",
      query: "ALPHA_NEEDLE_F3",
    });
    const searchB = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      in: "/ops",
      query: "BETA_NEEDLE_F3",
    });
    const grepA = await engine.sea.grep({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      in: "/ops",
      pattern: "ALPHA_NEEDLE_F3",
    });
    const grepB = await engine.sea.grep({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      in: "/ops",
      pattern: "BETA_NEEDLE_F3",
    });
    const lsOps = await engine.sea.ls({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      ref: "/ops",
    });

    // All 5 queries share the EXACT SAME primary-scope-invariant digest as show /ops!
    expect(searchA.applicableGuidance?.digest).toBe(primaryDigest);
    expect(searchB.applicableGuidance?.digest).toBe(primaryDigest);
    expect(grepA.applicableGuidance?.digest).toBe(primaryDigest);
    expect(grepB.applicableGuidance?.digest).toBe(primaryDigest);
    expect(lsOps.applicableGuidance?.digest).toBe(primaryDigest);

    // Extra hit-attached object rules carry fromHitObject: true while realm wall rule does not
    const hitRuleA = searchA.applicableGuidance?.binding.find(
      (r) => r.id === objARule.id,
    );
    const primaryRuleInA = searchA.applicableGuidance?.binding.find(
      (r) => r.id === realmWallRule.id,
    );
    expect(hitRuleA?.fromHitObject).toBe(true);
    expect(primaryRuleInA?.fromHitObject).toBeUndefined();
    expect(
      searchB.applicableGuidance?.binding.find((r) => r.id === objBRule.id)
        ?.fromHitObject,
    ).toBe(true);

    // Passing --if-rules-changed <primaryDigest> folds primary wall rule while KEEPING fromHitObject rule AND methodology trigger visible!
    const foldedMd = formatSearchMarkdown(searchA, {
      ifRulesChangedDigests: [primaryDigest],
    });
    expect(foldedMd).toContain("未变，已折叠");
    expect(foldedMd).not.toContain(realmWallRule.title);
    expect(foldedMd).toContain(objARule.id);
    expect(foldedMd).toContain(objARule.title);
    expect(foldedMd).toContain(methRule.id);
    expect(foldedMd).toContain(methRule.title);

    const foldedGrepMd = formatGrepMarkdown(grepA, {
      ifRulesChangedDigests: [primaryDigest],
    });
    expect(foldedGrepMd).toContain("未变，已折叠");
    expect(foldedGrepMd).not.toContain(realmWallRule.title);
    expect(foldedGrepMd).toContain(objARule.id);
    expect(foldedGrepMd).toContain(methRule.id);
  });

  it("Feature 4: Factual matchedTerms + absentTerms, ZERO strong/weak_only labels across JSON/Markdown/MCP, and strict visible-scope anti-oracle", async () => {
    const homeDir = makeTempDir("meru-v0102-f4-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "V0102F4Org",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
    });

    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Team A visible deployment note",
      payload: { body: "VIS_ALPHA_TOKEN present in team A." },
    });
    // Secret record in teamA containing SECRET_ONLY_TOKEN
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamA.id,
      kind: "finding",
      sensitivity: "secret",
      title: "Team A secret credential note",
      payload: { body: "SECRET_ONLY_TOKEN must never enter matchedTerms." },
    });
    // Invisible sibling record in teamB containing SIBLING_ONLY_TOKEN
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamB.id,
      kind: "finding",
      title: "Team B hidden note",
      payload: { body: "SIBLING_ONLY_TOKEN exists only in team B." },
    });

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: teamA.id,
      query: "VIS_ALPHA_TOKEN SIBLING_ONLY_TOKEN SECRET_ONLY_TOKEN",
    });

    // Zero subjective strong/weak_only fields on JSON result or items
    expect("evidenceState" in res).toBe(false);
    expect("strongCount" in res).toBe(false);
    expect("weakCount" in res).toBe(false);
    for (const item of res.items) {
      expect("strength" in item).toBe(false);
    }
    // Anti-oracle: sibling-only and secret-only terms MUST land in absentTerms, NEVER matchedTerms!
    expect(res.matchedTerms).toEqual([{ term: "VIS_ALPHA_TOKEN", docCount: 1 }]);
    expect(res.absentTerms).toEqual([
      "SIBLING_ONLY_TOKEN",
      "SECRET_ONLY_TOKEN",
    ]);

    const md = formatSearchMarkdown(res);
    expect(md).toContain(
      "> Terms: matched `VIS_ALPHA_TOKEN` (1) · absent in indexed text: `SIBLING_ONLY_TOKEN`, `SECRET_ONLY_TOKEN`",
    );
    expect(md).not.toContain("[weak]");
    expect(md).not.toContain("No strong matches found");
    expect(md).not.toContain("weak_only");

    // MCP mind_search parity: zero evidenceState/strongCount/weakCount/strength
    await engine.close();
    openEngines.pop();

    const stdioMcp = await createMindMcpServer({
      homeDir,
      viewerRealmId: teamA.id,
      actorId: AGENT_USER.id,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(st);
    const mcpClient = new Client({ name: "v0102-f4-mcp", version: "1.0.0" });
    await mcpClient.connect(ct);
    try {
      const mcpOut = await mcpClient.callTool({
        name: "mind_search",
        arguments: {
          query: "VIS_ALPHA_TOKEN SIBLING_ONLY_TOKEN SECRET_ONLY_TOKEN",
        },
      });
      expect(mcpOut.isError).not.toBe(true);
      const rawText = (mcpOut.content as Array<{ text: string }>)[0]!.text;
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      expect("evidenceState" in parsed).toBe(false);
      expect("strongCount" in parsed).toBe(false);
      expect("weakCount" in parsed).toBe(false);
      expect(parsed.matchedTerms).toEqual([
        { term: "VIS_ALPHA_TOKEN", docCount: 1 },
      ]);
      expect(parsed.absentTerms).toEqual([
        "SIBLING_ONLY_TOKEN",
        "SECRET_ONLY_TOKEN",
      ]);
    } finally {
      await mcpClient.close();
      await stdioMcp.server.close();
      await stdioMcp.engine.close();
    }
  });

  it("Feature 5: Option 1A compactness — show <object> 1-line inherited wall rules vs full object rules; search omits redundant active & matching --in and snippets on ranks 6-10", async () => {
    const homeDir = makeTempDir("meru-v0102-f5-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "V0102F5Org",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      scope: "Operations and incident decisions",
    });
    const sub = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: ops.id,
      slug: "sub",
      name: "Sub",
    });
    const svcObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "compact-svc",
    });

    const wallRule = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Inherited wall rule title",
      payload: {
        body: "INHERITED_WALL_BODY_SHOULD_BE_OMITTED_ON_OBJECT_SHOW_991",
      },
    });
    const objRule = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "rule",
      title: "Direct object rule title",
      payload: {
        body: "DIRECT_OBJECT_RULE_FULL_BODY_MUST_APPEAR_992",
      },
      objectIds: [svcObj.id],
    });

    // 1. show <object>: inherited wall rule is 1-line summary (body omitted), direct object rule has FULL body!
    const showObj = await engine.sea.show({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      ref: "service:compact-svc",
    });
    const showObjMd = formatShowMarkdown(showObj);
    expect(showObjMd).toContain(`- [rule] \`${wallRule.id}\` Inherited wall rule title (/ops)`);
    expect(showObjMd).not.toContain(
      "INHERITED_WALL_BODY_SHOULD_BE_OMITTED_ON_OBJECT_SHOW_991",
    );
    expect(showObjMd).toContain(`\`${objRule.id}\` **Direct object rule title**`);
    expect(showObjMd).toContain("DIRECT_OBJECT_RULE_FULL_BODY_MUST_APPEAR_992");

    // 2. search Markdown: default limit=10, omits redundant `active` & matching `--in`, keeps snippets ranks 1-5, omits snippets ranks 6-10
    for (let i = 1; i <= 10; i += 1) {
      const targetRealm = i === 1 ? sub.id : ops.id;
      await engine.ledger.appendRecord({
        actor: AGENT_USER,
        viewerRealmId: targetRealm,
        kind: "finding",
        title: `COMPACT_ROW_TOK item ${String(i).padStart(2, "0")}`,
        payload: {
          body: `COMPACT_ROW_TOK UNIQUE_SNIPPET_MARKER_${String(i).padStart(2, "0")} details for entry ${i}.`,
        },
        occurredAt: `2026-12-${String(20 - i).padStart(2, "0")}T10:00:00.000Z`,
      });
    }

    const searchRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      in: "/ops",
      query: "COMPACT_ROW_TOK",
    });
    expect(searchRes.items).toHaveLength(10);

    const searchMd = formatSearchMarkdown(searchRes);
    const hitLines = searchMd
      .split("\n")
      .filter((l) => /^\d+\. /.test(l));
    expect(hitLines).toHaveLength(10);

    // Every active hit omits redundant "active, @"
    for (const line of hitLines) {
      expect(line).not.toContain("(active,");
    }
    // Hits in matching --in `/ops` omit `in \`/ops\``, while child `/ops/sub` hit keeps `in \`/ops/sub\``
    const opsHitLines = hitLines.filter((l) => !l.includes("/ops/sub"));
    expect(opsHitLines.length).toBe(9);
    for (const line of opsHitLines) {
      expect(line).not.toContain(" in `/ops`");
    }
    expect(hitLines.some((l) => l.includes(" in `/ops/sub`"))).toBe(true);

    // Ranks 1-5 retain snippets; ranks 6-10 omit snippets!
    for (let idx = 0; idx < 5; idx += 1) {
      expect(hitLines[idx]).toContain(" — ");
      expect(hitLines[idx]).toContain("UNIQUE_SNIPPET_MARKER_");
    }
    for (let idx = 5; idx < 10; idx += 1) {
      expect(hitLines[idx]).not.toContain(" — ");
      expect(hitLines[idx]).not.toContain("UNIQUE_SNIPPET_MARKER_");
    }
    // 1-line [rule] title still preserved in guidance footer
    expect(searchMd).toContain(`> - [rule] \`${wallRule.id}\` Inherited wall rule title`);
  });

  it("Feature 6: Visible object_aliases bridging in search, non-expanding aliasHints tip in grep, anti-oracle & ambiguity, ASCII boundary, object create --alias (CLI/HTTP/Surface), and alias-first --about hint", async () => {
    const homeDir = makeTempDir("meru-v0102-f6-");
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
    engine.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: HUMAN_ADMIN,
    });
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const engRealm = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Engineering",
    });
    const hiddenSib = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden-sib",
      name: "Hidden Sibling",
    });

    const engTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: AGENT_USER.id,
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: engRealm.id,
      createdBy: HUMAN_ADMIN.id,
      label: "f6-eng",
    });
    const engSurface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: engTok.record.id,
        orgId: org.id,
        actor: AGENT_USER,
        boundRealmId: engRealm.id,
        boundSource: "token",
        authKind: "bearer",
      },
      ownsEngine: false,
    });

    // 1. object create --alias (CLI + HTTP + Surface) creates object + explicit aliases atomically and rejects /path aliases
    const cliEnv = {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: engTok.token,
    };
    const cliCreate = await runCli(
      [
        "object",
        "create",
        "--in",
        "/eng",
        "--kind",
        "person",
        "--name",
        "andy-hu",
        "--alias",
        "老胡",
        "--alias",
        "Lao Hu",
        "--json",
      ],
      cliEnv,
    );
    expect(cliCreate.exitCode, cliCreate.stderr).toBe(0);
    const createdAndy = JSON.parse(cliCreate.stdout) as {
      id?: string;
      object?: { id: string; aliases?: string[] };
      aliases?: string[];
    };
    const andyId = createdAndy.object?.id ?? createdAndy.id!;
    const andyAliases = createdAndy.object?.aliases ?? createdAndy.aliases;
    expect(andyId).toMatch(/^obj_/);
    expect(andyAliases).toEqual(expect.arrayContaining(["老胡", "Lao Hu"]));

    // Rejects /path alias atomically (object NOT created)
    const cliBadAlias = await runCli(
      [
        "object",
        "create",
        "--in",
        "/eng",
        "--kind",
        "service",
        "--name",
        "bad-path-obj",
        "--alias",
        "/forbidden/path",
      ],
      cliEnv,
    );
    expect(cliBadAlias.exitCode).not.toBe(0);
    expect(
      engine.db
        .listObjects({ orgId: org.id, realmIds: [engRealm.id] })
        .some((o) => o.name === "bad-path-obj"),
    ).toBe(false);

    // HTTP POST /v1/objects with aliases (Latin aliases require >= 3 chars; also test 2-char "tv" boundary directly)
    const httpCreate = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/eng",
        kind: "service",
        name: "media-box",
        aliases: ["act"],
      }),
    });
    expect(httpCreate.status).toBe(200);
    const createdMedia = (await httpCreate.json()) as {
      object: { id: string; aliases?: string[] };
      created: boolean;
    };
    expect(createdMedia.created).toBe(true);
    expect(createdMedia.object.aliases).toContain("act");
    // Also insert a 2-char explicit alias "tv" to verify ASCII word-boundary guard on short aliases too
    engine.db.upsertObjectAlias({
      orgId: org.id,
      objectId: createdMedia.object.id,
      alias: "tv",
      aliasNorm: "tv",
      isName: false,
      isExplicit: true,
    });

    // Surface createObject with aliases (two visible objects sharing ambiguous alias "双胞胎" + 1 hidden 3rd object)
    await engSurface.createObject({
      in: "/eng",
      kind: "service",
      name: "twin-alpha",
      aliases: ["双胞胎"],
    });
    await engSurface.createObject({
      in: "/eng",
      kind: "service",
      name: "twin-beta",
      aliases: ["双胞胎"],
    });

    // Hidden sibling objects: one sharing "双胞胎", one sharing "老胡" (must NOT make 老胡 ambiguous!), and one with unique hidden alias "密探别名"
    engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: hiddenSib.id,
      kind: "service",
      name: "twin-secret",
      aliases: ["双胞胎"],
    });
    engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: hiddenSib.id,
      kind: "person",
      name: "hidden-hu",
      aliases: ["老胡"],
    });
    const hiddenSpy = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: hiddenSib.id,
      kind: "person",
      name: "secret-spy",
      aliases: ["密探别名"],
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: hiddenSib.id,
      kind: "finding",
      title: "Hidden spy note",
      payload: { body: "secret-spy report" },
      objectIds: [hiddenSpy.id],
    });

    // Seed 2 entries for person:andy-hu:
    // (a) mentions canonical slug `andy-hu` in body, NOT linked via objectIds
    const textOnlyAndy = await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: engRealm.id,
      kind: "finding",
      title: "Release incident log",
      payload: { body: "andy-hu reported yesterday's 昨天发版报错 on staging." },
    });
    // (b) linked via entry_objects to person:andy-hu, WITHOUT mentioning "老胡" OR "andy-hu" in body!
    const linkedOnlyAndy = await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: engRealm.id,
      kind: "finding",
      title: "Staging rollback postmortem",
      payload: { body: "昨天发版报错根因是镜像标签未同步。" },
      objectIds: [andyId],
    });
    // Entry with "activity" (contains substring "tv" inside a word — must NOT match short alias "tv")
    const activityRec = await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: engRealm.id,
      kind: "finding",
      title: "User activity telemetry",
      payload: { body: "Measured weekly activity spikes." },
    });
    await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: engRealm.id,
      kind: "finding",
      title: "Media box firmware update",
      payload: { body: "Updated media-box firmware." },
      objectIds: [createdMedia.object.id],
    });

    // 2. search "老胡" and search "老胡昨天发版报错" find BOTH andy-hu entries & emit resolved aliasHints (hidden sibling 老胡 causes ZERO ambiguity!)
    const searchAliasOnly = await engSurface.search({ query: "老胡" });
    expect(searchAliasOnly.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([textOnlyAndy.id, linkedOnlyAndy.id]),
    );
    expect(searchAliasOnly.aliasHints).toEqual([
      expect.objectContaining({
        alias: "老胡",
        ambiguous: false,
        objectId: andyId,
        objectRef: "person:andy-hu",
        canonicalName: "andy-hu",
      }),
    ]);
    expect(formatSearchMarkdown(searchAliasOnly)).toContain(
      '> Alias: "老胡" → `person:andy-hu` (/eng)',
    );

    const searchSentence = await engSurface.search({ query: "老胡昨天发版报错" });
    expect(searchSentence.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([textOnlyAndy.id, linkedOnlyAndy.id]),
    );
    expect(searchSentence.aliasHints?.[0]).toMatchObject({
      alias: "老胡",
      ambiguous: false,
      objectRef: "person:andy-hu",
    });

    // 3. Anti-oracle: invisible sibling alias "密探别名" NEVER matches, NEVER expands, NEVER emits aliasHints!
    const searchHiddenAlias = await engSurface.search({ query: "密探别名" });
    expect(searchHiddenAlias.items).toHaveLength(0);
    expect(searchHiddenAlias.aliasHints).toBeUndefined();

    // 4. Ambiguity: "双胞胎" matches twin-alpha & twin-beta ONLY (NOT hidden twin-secret) and does NOT auto-expand
    const searchAmbig = await engSurface.search({ query: "双胞胎" });
    expect(searchAmbig.aliasHints).toHaveLength(1);
    expect(searchAmbig.aliasHints![0]).toMatchObject({
      alias: "双胞胎",
      ambiguous: true,
    });
    const ambigHint = searchAmbig.aliasHints![0]!;
    if (!ambigHint.ambiguous) throw new Error("Expected ambiguous hint");
    expect(ambigHint.candidates.map((c) => c.objectRef)).toEqual([
      "service:twin-alpha",
      "service:twin-beta",
    ]);
    expect(
      ambigHint.candidates.some((c) => c.objectRef.includes("twin-secret")),
    ).toBe(false);

    // 5. ASCII boundary: "activity" MUST NOT falsely match short alias "tv"
    const searchActivity = await engSurface.search({ query: "activity" });
    expect(searchActivity.items.map((i) => i.id)).toEqual([activityRec.id]);
    expect(searchActivity.aliasHints).toBeUndefined();

    // 6. grep stays strictly literal: grep "老胡" returns 0 hits (scanComplete: true) while emitting aliasHints tip for person:andy-hu!
    const grepLiteral = await engSurface.grep({ pattern: "老胡" });
    expect(grepLiteral.items).toHaveLength(0);
    expect(grepLiteral.scanComplete).toBe(true);
    expect(grepLiteral.aliasHints).toEqual([
      expect.objectContaining({
        alias: "老胡",
        ambiguous: false,
        objectRef: "person:andy-hu",
      }),
    ]);
    const grepMd = formatGrepMarkdown(grepLiteral);
    expect(grepMd).toContain('> Alias tip: "老胡" → `person:andy-hu`');
    expect(grepMd).toContain("grep does not auto-expand aliases");

    // grep on hidden sibling alias emits ZERO aliasHints!
    const grepHidden = await engSurface.grep({ pattern: "密探别名" });
    expect(grepHidden.items).toHaveLength(0);
    expect(grepHidden.aliasHints).toBeUndefined();

    // 7. Unknown --about error try: hint recommends object alias BEFORE object create
    let caughtAboutErr: unknown;
    try {
      await engSurface.write({
        in: "/eng",
        title: "Unknown about strict test",
        body: "Testing alias-first hint.",
        about: ["person:brand-new-nick"],
        strictAbout: true,
      });
    } catch (err) {
      caughtAboutErr = err;
    }
    expect(caughtAboutErr).toBeInstanceOf(MindError);
    const tryHint = (caughtAboutErr as MindError).details?.try as string;
    expect(tryHint).toBeDefined();
    const aliasPos = tryHint.indexOf("meru-mind object alias");
    const createPos = tryHint.indexOf("meru-mind object create");
    expect(aliasPos).toBeGreaterThan(-1);
    expect(createPos).toBeGreaterThan(aliasPos);
    expect(tryHint).toContain("--add brand-new-nick");

    await engSurface.close();
  });

  it("R1 Hardening: sanitized matchedTerms anti-oracle, accurate union/identifier/CJK docCounts, unambiguous alias expansion, and cursor staleness on alias change", async () => {
    const homeDir = makeTempDir("meru-v0102-r1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "V0102R1Org",
      policy: "tree",
    });
    const pub = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "public",
      name: "Public",
    });
    const restricted = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "restricted",
      name: "Restricted",
    });
    const child = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "child",
      name: "Child",
    });

    // 1. P0 Anti-oracle: hidden ref ID stored in a visible ancestor record's payload.sourceId
    // MUST NOT leak via matchedTerms in either relevance or recent mode!
    const hiddenRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: restricted.id,
      kind: "finding",
      title: "Private restricted finding",
      payload: { body: "Restricted details." },
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "General release summary",
      payload: { body: "Approved release summary.", sourceId: hiddenRec.id },
    });

    for (const sort of ["relevance", "recent"] as const) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: hiddenRec.id,
        sort,
      });
      expect(res.items).toHaveLength(0);
      expect(res.matchedTerms).toBeUndefined();
      expect(res.absentTerms).toEqual([hiddenRec.id]);
    }

    // 2. Accurate CJK non-fused span splitting ("上海" + "杭州" != "上海杭州"),
    // alias distinct union count ("Orbit Desk" = 2), and identifier recent-mode count ("agent-worker" = 1)
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "上海",
      payload: { body: "上海" },
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "杭州",
      payload: { body: "杭州" },
    });
    const shhz = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      query: "上海杭州",
    });
    expect(shhz.matchedTerms).toEqual([
      { term: "上海", docCount: 1 },
      { term: "杭州", docCount: 1 },
    ]);

    const orbitObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "orbitdesk",
      aliases: ["Orbit Desk"],
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Orbit Desk review",
      payload: { body: "Orbit Desk review" },
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Operator approved rollout",
      payload: { body: "Operator approved rollout" },
      objectIds: [orbitObj.id],
    });
    const orbitRes = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      query: "Orbit Desk",
    });
    expect(orbitRes.items).toHaveLength(2);
    expect(orbitRes.matchedTerms).toEqual([{ term: "Orbit Desk", docCount: 2 }]);

    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "agent worker accepted",
      payload: { body: "agent worker accepted" },
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "agent-worker established",
      payload: { body: "agent-worker established" },
    });
    const awRel = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      query: "agent-worker",
      sort: "relevance",
    });
    const awRec = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      query: "agent-worker",
      sort: "recent",
    });
    expect(awRel.matchedTerms).toEqual([{ term: "agent-worker", docCount: 1 }]);
    expect(awRec.matchedTerms).toEqual([{ term: "agent-worker", docCount: 1 }]);

    // 3. Unambiguous alias expansion: shared/ambiguous otherAlias ("Shared Desk") MUST NOT
    // leak into FTS expansion for unique alias ("Team Blue")
    const alphaObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "alpha",
      aliases: ["Team Blue", "Shared Desk"],
    });
    const otherObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "other",
      aliases: ["Shared Desk"],
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Shared Desk status",
      payload: { body: "Shared Desk status" },
      objectIds: [otherObj.id],
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "General review confirmed",
      payload: { body: "General review confirmed" },
      objectIds: [alphaObj.id],
    });
    const teamBlueRes = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      query: "Team Blue",
    });
    expect(teamBlueRes.items.map((x) => x.title)).toEqual([
      "General review confirmed",
    ]);

    // 4. Cursor staleness: adding an alias affecting the query MUST invalidate existing s2:/r1: cursors with CONFLICT
    const rolloutObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "rollout-orchestrator",
    });
    for (let i = 0; i < 3; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: child.id,
        kind: "finding",
        title: `canary review ${i}`,
        payload: { body: `canary review ${i}` },
        occurredAt: "2026-10-12T00:00:00.000Z",
      });
    }
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: child.id,
      kind: "finding",
      title: "rollout-orchestrator handshake",
      payload: { body: "rollout-orchestrator handshake" },
      occurredAt: "2026-10-13T00:00:00.000Z",
    });
    const page1Rel = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      in: "/child",
      query: "canary",
      limit: 1,
      sort: "relevance",
    });
    const page1Rec = await engine.sea.search({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      in: "/child",
      query: "canary",
      limit: 1,
      sort: "recent",
    });
    expect(page1Rel.nextCursor).toBeTruthy();
    expect(page1Rec.nextCursor).toBeTruthy();

    engine.objects.updateObjectAliases({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      objectId: rolloutObj.id,
      add: ["canary"],
    });

    await expect(
      engine.sea.search({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        in: "/child",
        query: "canary",
        limit: 1,
        sort: "relevance",
        cursor: page1Rel.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      engine.sea.search({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        in: "/child",
        query: "canary",
        limit: 1,
        sort: "recent",
        cursor: page1Rec.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("v0.10.2 Blind QA Opus 5.6 Regression Suite (All 13 Findings: P0-1, P1-1..P1-8, P2-1..P2-4)", () => {
  it("P0-1: Zero-oracle anti-leak on sanitized drive://<restricted>/... sourceRef for CJK queries (relevance & recent)", async () => {
    const homeDir = makeTempDir("meru-v0102-p01-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P01Org",
      policy: "tree",
    });
    const restricted = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "restricted",
      name: "Restricted",
    });
    const pub = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "public",
      name: "Public",
    });

    const rootSurface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: HUMAN_ADMIN,
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    const body = "Quarterly corporate summary without sensitive codenames.";
    const sha = crypto.createHash("sha256").update(body).digest("hex");
    const imp = await rootSurface.importBatch({
      items: [
        {
          target: "record",
          sourceRef: `drive://${restricted.id}/并购计划-falcon.md`,
          realmRef: "/",
          title: "Quarterly briefing",
          body,
          contentSha256: sha,
        },
      ],
    });
    expect(imp.created).toBe(1);

    for (const q of ["并购计划", "收购计划"]) {
      for (const sort of ["relevance", "recent"] as const) {
        const res = await engine.sea.search({
          actor: AGENT_USER,
          viewerRealmId: pub.id,
          query: q,
          sort,
        });
        expect(res.items, `${q} (${sort})`).toEqual([]);
        expect(res.matchedTerms, `${q} (${sort})`).toBeUndefined();
        expect(res.absentTerms, `${q} (${sort})`).toEqual([q]);
      }
    }
  });

  it("P1-1: Long 5600-char record with terms at start and end marks BOTH matched (relevance & recent)", async () => {
    const homeDir = makeTempDir("meru-v0102-p11-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P11Org",
      policy: "tree",
    });
    const longBody =
      "rollback procedure initiated for cluster alpha. " +
      "filler-text ".repeat(480) +
      "final verification completed on kubernetes control plane.";
    expect(longBody.length).toBeGreaterThan(5600);

    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Cluster runbook log",
      payload: { body: longBody },
    });

    for (const sort of ["relevance", "recent"] as const) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "rollback kubernetes",
        sort,
      });
      expect(res.items.length, sort).toBe(1);
      expect(res.absentTerms, sort).toBeUndefined();
      expect(res.matchedTerms, sort).toEqual([
        { term: "kubernetes", docCount: 1 },
        { term: "rollback", docCount: 1 },
      ]);
    }
  });

  it("P1-2: Disjoint CJK spans across documents never fuse into a phantom full span (relevance & recent)", async () => {
    const homeDir = makeTempDir("meru-v0102-p12-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P12Org",
      policy: "tree",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "支付网关切换",
      payload: { body: "完成支付网关切换并观察延迟指标。" },
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "网关超时排查",
      payload: { body: "记录网关超时排查的根因与修复过程。" },
    });

    for (const sort of ["relevance", "recent"] as const) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "支付网关超时",
        sort,
      });
      const terms = (res.matchedTerms ?? []).map((t) => `${t.term}:${t.docCount}`);
      expect(terms, sort).toContain("支付网关:1");
      expect(terms, sort).toContain("网关超时:1");
      expect(
        (res.matchedTerms ?? []).some((t) => t.term === "支付网关超时"),
        sort,
      ).toBe(false);
    }
  });

  it("P1-3: Explicit alias colliding with another object's canonical name is marked ambiguous and never hijacks search or grep", async () => {
    const homeDir = makeTempDir("meru-v0102-p13-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P13Org",
      policy: "tree",
    });
    const cobaltObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "cobalt",
    });
    const azureVaultObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "azure-vault",
      aliases: ["cobalt"],
    });

    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Cobalt release checklist",
      payload: { body: "Primary cobalt release verification notes." },
      objectIds: [cobaltObj.id],
    });
    const vaultRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Key rotation schedule",
      payload: { body: "Unrelated vault notes with no mention of the alias." },
      objectIds: [azureVaultObj.id],
    });

    const searchRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "cobalt",
    });
    expect(searchRes.aliasHints).toHaveLength(1);
    expect(searchRes.aliasHints![0]!.ambiguous).toBe(true);
    if (searchRes.aliasHints![0]!.ambiguous) {
      const refs = searchRes.aliasHints![0]!.candidates.map((c) => c.objectRef).sort();
      expect(refs).toEqual(["project:azure-vault", "project:cobalt"]);
    }
    // Must NOT hijack project:cobalt by expanding into project:azure-vault's unrelated record
    expect(searchRes.items.map((i) => i.id)).not.toContain(vaultRec.id);

    const grepRes = await engine.sea.grep({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      pattern: "cobalt",
    });
    expect(grepRes.aliasHints).toHaveLength(1);
    expect(grepRes.aliasHints![0]!.ambiguous).toBe(true);
    if (grepRes.aliasHints![0]!.ambiguous) {
      const refs = grepRes.aliasHints![0]!.candidates.map((c) => c.objectRef).sort();
      expect(refs).toEqual(["project:azure-vault", "project:cobalt"]);
    }
  });

  it("P1-4: Alias inside hyphen/underscore/colon compound identifiers emits zero aliasHints and never segments _gateway, while standalone matches", async () => {
    const homeDir = makeTempDir("meru-v0102-p14-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P14Org",
      policy: "tree",
    });
    const payHub = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "payment-hub",
      aliases: ["api"],
    });
    const hubRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Settlement clearing queue",
      payload: { body: "Clearing ledger reconciliation confirmed." },
      objectIds: [payHub.id],
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Ingress routing note",
      payload: {
        body: "Configured api-gateway and api_gateway plus service:api-gateway routes.",
      },
    });

    for (const q of ["api-gateway", "service:api-gateway", "api_gateway"]) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: q,
      });
      expect(res.aliasHints, q).toBeUndefined();
      expect(res.items.map((i) => i.id), q).not.toContain(hubRec.id);
      const matchedList = (res.matchedTerms ?? []).map((t) => t.term);
      expect(matchedList, q).not.toContain("_gateway");
      expect(res.absentTerms ?? [], q).not.toContain("_gateway");
    }

    const standalone = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "api",
    });
    expect(standalone.aliasHints).toHaveLength(1);
    expect(standalone.aliasHints![0]!.ambiguous).toBe(false);
    if (!standalone.aliasHints![0]!.ambiguous) {
      expect(standalone.aliasHints![0]!.objectRef).toBe("service:payment-hub");
    }
    expect(standalone.items.map((i) => i.id)).toContain(hubRec.id);
  });

  it("P1-5: Permission-validated retireCommand omits human-decision & ancestor-realm traps, adds --about under requireAbout, and executes verbatim via CLI", async () => {
    const homeDir = makeTempDir("meru-v0102-p15-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    srv.engine.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: HUMAN_ADMIN,
    });
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const ops = srv.engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const cicd = srv.engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: ops.id,
      slug: "cicd",
      name: "CICD",
    });

    const billingObj = srv.engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "billing-api",
    });

    const opsAgentTok = createAuthToken({
      db: srv.engine.db,
      orgId: org.id,
      actorId: "agent-ops",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
      createdBy: "alice",
    });
    const cicdAgentTok = createAuthToken({
      db: srv.engine.db,
      orgId: org.id,
      actorId: "agent-cicd",
      actorKind: "agent",
      boundRealmId: cicd.id,
      writeScope: "self",
      createdBy: "alice",
    });
    const reqAboutTok = createAuthToken({
      db: srv.engine.db,
      orgId: org.id,
      actorId: "agent-req-about",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
      requireAbout: true,
      strictAbout: true,
      createdBy: "alice",
    });

    // --- Case 1: Human-authored decision + agent write ---
    const humanDec = await srv.engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When choosing billing-api retry backoff",
      title: "Billing-api exponential backoff policy",
      payload: { body: "Human decision: use exponential backoff." },
      objectIds: [billingObj.id],
    });
    const opsAgentSurface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: opsAgentTok.record.id,
        orgId: org.id,
        actor: { id: "agent-ops", kind: "agent", role: "member" },
        boundRealmId: ops.id,
        boundSource: "token",
        authKind: "bearer",
        writeScope: "self",
      },
      ownsEngine: false,
    });
    const w1 = await opsAgentSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Observed billing-api backoff jitter",
      body: "Measured jitter on billing-api retry loop.",
      about: ["service:billing-api"],
    });
    const humanEntryEcho = w1.relatedActive?.find((r) => r.id === humanDec.id);
    expect(humanEntryEcho).toBeDefined();
    expect(humanEntryEcho!.retireCommand).toBeUndefined();
    const mdHumanOnly = formatWriteResultMarkdown({
      title: "Written",
      payloadOut: { id: w1.record.id, realmPath: "/ops" },
      echo: { relatedActive: w1.relatedActive },
    });
    expect(mdHumanOnly).toContain("Related active entries (context only):");
    expect(mdHumanOnly).not.toContain("--retires");

    // Now write a second agent finding on the same object -> retireCommand must skip humanDec and pick agent finding w1!
    const w2 = await opsAgentSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Updated billing-api backoff telemetry",
      body: "Confirmed jitter fix on billing-api.",
      about: ["service:billing-api"],
    });
    const w2Human = w2.relatedActive?.find((r) => r.id === humanDec.id);
    const w2Agent = w2.relatedActive?.find((r) => r.id === w1.record.id);
    expect(w2Human?.retireCommand).toBeUndefined();
    expect(w2Agent?.retireCommand).toBeTruthy();
    const mdPickAgent = formatWriteResultMarkdown({
      title: "Written",
      payloadOut: { id: w2.record.id, realmPath: "/ops" },
      echo: { relatedActive: w2.relatedActive },
    });
    expect(mdPickAgent).toContain(w2Agent!.retireCommand!);
    expect(mdPickAgent).not.toContain(`--retires ${humanDec.id}`);

    // Execute the emitted retireCommand verbatim via CLI -> MUST succeed (exit 0) and retire w1!
    const run1 = await runVerbatimRetireCommand(w2Agent!.retireCommand!, {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: opsAgentTok.token,
    });
    expect(run1.exitCode, run1.stderr).toBe(0);
    expect(srv.engine.db.getRecord(w1.record.id)?.status).toBe("retired");

    // --- Case 2: Sub-realm /ops/cicd agent with lexical related active entry in ancestor /ops ---
    const ancestorOpsFinding = await srv.engine.ledger.appendRecord({
      actor: { id: "agent-ops", kind: "agent", role: "member" },
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Pipeline artifact cache eviction threshold",
      payload: { body: "Ancestor ops note on pipeline artifact cache eviction." },
    });
    const cicdSurface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: cicdAgentTok.record.id,
        orgId: org.id,
        actor: { id: "agent-cicd", kind: "agent", role: "member" },
        boundRealmId: cicd.id,
        boundSource: "token",
        authKind: "bearer",
        writeScope: "self",
      },
      ownsEngine: false,
    });
    const wCicd = await cicdSurface.write({
      in: "/ops/cicd",
      kind: "finding",
      title: "Pipeline artifact cache eviction metrics",
      body: "Measured runner cache eviction rate in cicd.",
    });
    const ancEcho = wCicd.relatedActive?.find(
      (r) => r.id === ancestorOpsFinding.id,
    );
    expect(ancEcho).toBeDefined();
    expect(ancEcho!.retireCommand).toBeUndefined();
    const mdCicd = formatWriteResultMarkdown({
      title: "Written",
      payloadOut: { id: wCicd.record.id, realmPath: "/ops/cicd" },
      echo: { relatedActive: wCicd.relatedActive },
    });
    expect(mdCicd).toContain("Related active entries (context only):");
    expect(mdCicd).not.toContain("--retires");

    // --- Case 3: requireAbout + strictAbout token (both with linked object AND with --about none) ---
    const reqAboutSurface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: reqAboutTok.record.id,
        orgId: org.id,
        actor: { id: "agent-req-about", kind: "agent", role: "member" },
        boundRealmId: ops.id,
        boundSource: "token",
        authKind: "bearer",
        writeScope: "self",
        requireAbout: true,
        strictAbout: true,
      },
      ownsEngine: false,
    });
    // 3a: with linked object (service:billing-api) -> emits --about service:billing-api and runs verbatim!
    const wReqObj = await reqAboutSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Billing-api backoff final check",
      body: "Verified final billing-api backoff stability.",
      about: ["service:billing-api"],
    });
    const targetWithObj = wReqObj.relatedActive?.find(
      (r) => r.id === w2.record.id,
    );
    expect(targetWithObj?.retireCommand).toContain("--about service:billing-api");
    const runReqObj = await runVerbatimRetireCommand(
      targetWithObj!.retireCommand!,
      {
        MERU_MIND_URL: srv.url,
        MERU_MIND_TOKEN: reqAboutTok.token,
      },
    );
    expect(runReqObj.exitCode, runReqObj.stderr).toBe(0);
    expect(srv.engine.db.getRecord(w2.record.id)?.status).toBe("retired");

    // 3b: without any linked object (--about none) -> emits --about none and runs verbatim!
    const wNoObj1 = await reqAboutSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Standalone incident triage checklist",
      body: "Initial standalone incident triage checklist.",
      about: ["none"],
    });
    const wNoObj2 = await reqAboutSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Standalone incident triage checklist v2",
      body: "Revised standalone incident triage checklist.",
      about: ["none"],
    });
    const targetNoObj = wNoObj2.relatedActive?.find(
      (r) => r.id === wNoObj1.record.id,
    );
    expect(targetNoObj?.retireCommand).toContain("--about none");
    const runReqNone = await runVerbatimRetireCommand(
      targetNoObj!.retireCommand!,
      {
        MERU_MIND_URL: srv.url,
        MERU_MIND_TOKEN: reqAboutTok.token,
      },
    );
    expect(runReqNone.exitCode, runReqNone.stderr).toBe(0);
    expect(srv.engine.db.getRecord(wNoObj1.record.id)?.status).toBe("retired");
  });

  it("P1-6: Multi-session write echo ranks same-session sibling A ahead of newer entries from Sessions 2-4", async () => {
    const homeDir = makeTempDir("meru-v0102-p16-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P16Org",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "order-engine",
    });

    const surface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: AGENT_USER,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const recX = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Session 1 hypothesis X",
      body: "Initial hypothesis X on order-engine.",
      about: ["service:order-engine"],
      originSessionId: "session-alpha-1",
    });
    await sleep(10);
    const recA = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Session 1 sibling finding A",
      body: "Companion note A from session 1.",
      about: ["service:order-engine"],
      originSessionId: "session-alpha-1",
    });
    for (const n of [2, 3, 4]) {
      await sleep(10);
      await surface.write({
        in: "/ops",
        kind: "finding",
        title: `Session ${n} newer note`,
        body: `Newer concurrent note from session ${n}.`,
        about: ["service:order-engine"],
        originSessionId: `session-other-${n}`,
      });
    }
    await sleep(10);
    const recB = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Session 1 superseding conclusion B",
      body: "Final conclusion B superseding X.",
      about: ["service:order-engine"],
      supersedes: [recX.record.id],
      originSessionId: "session-alpha-1",
    });

    expect(recB.relatedActive).toBeDefined();
    expect(recB.relatedActive!.length).toBeGreaterThanOrEqual(1);
    expect(recB.relatedActive![0]!.id).toBe(recA.record.id);
  });

  it("P1-7: Object with 201 linked entries returns newest 200 on alias search, sets resultsCapped & matchedTerms with atLeast: true (never absent)", async () => {
    const homeDir = makeTempDir("meru-v0102-p17-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P17Org",
      policy: "tree",
    });
    const obj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "ledger-core",
      aliases: ["AuroraPay"],
    });

    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    let oldestId = "";
    let newestId = "";
    for (let i = 1; i <= 201; i += 1) {
      const rec = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Settlement batch #${String(i).padStart(3, "0")}`,
        payload: { body: `Batch run ${i} completed without literal alias text.` },
        objectIds: [obj.id],
        occurredAt: new Date(baseMs + i * 60_000).toISOString(),
      });
      if (i === 1) oldestId = rec.id;
      if (i === 201) newestId = rec.id;
    }

    for (const sort of ["relevance", "recent"] as const) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "AuroraPay",
        sort,
        limit: 200,
      });
      expect(res.resultsCapped, sort).toBe(true);
      expect(res.totalMatched, sort).toBe(200);
      expect(res.items.length, sort).toBe(200);
      const returnedIds = new Set(res.items.map((x) => x.id));
      expect(returnedIds.has(newestId), sort).toBe(true);
      expect(returnedIds.has(oldestId), sort).toBe(false);
      expect(res.absentTerms, sort).toBeUndefined();
      expect(res.matchedTerms, sort).toEqual([
        { term: "AuroraPay", docCount: 200, atLeast: true },
      ]);
    }
  });

  it("P1-8: runRealmDoctor with active supersedes makes 0 calls to db.listRecordIdsRetiredBy", async () => {
    const homeDir = makeTempDir("meru-v0102-p18-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P18Org",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const obj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "worker-pool",
    });

    const recA = await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Worker pool old hypothesis A",
      payload: { body: "Old hypothesis A." },
      objectIds: [obj.id],
    });
    const recX = await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Worker pool note X",
      payload: { body: "Note X." },
      objectIds: [obj.id],
    });
    const recB = await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Worker pool conclusion B",
      payload: { body: "Supersedes X." },
      objectIds: [obj.id],
      supersedesIds: [recX.id],
    });
    await engine.ledger.appendRecord({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      kind: "finding",
      title: `Retire ${recA.id} (replaced by ${recB.id})`,
      payload: { body: `Superseded by ${recB.id}.` },
      objectIds: [obj.id],
      retiresIds: [recA.id],
      refs: [recB.id],
    });

    const spy = vi.spyOn(engine.db, "listRecordIdsRetiredBy");
    const tree = engine.sea.tree({
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      includeObjects: true,
      depth: "all",
    });
    const report = runRealmDoctor(tree, undefined, undefined, {
      db: engine.db,
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      actor: AGENT_USER,
      viewerRealmId: ops.id,
      visibleRealmIds: [ops.id],
      visibleSeabedRealmIds: [ops.id],
      includeBackupFreshness: false,
    });
    expect(spy).toHaveBeenCalledTimes(0);
    expect(report.sensing?.partialSupersedeSuspects.totalCount).toBe(0);
    spy.mockRestore();
  });

  it("P2-1 & P2-2: object create --alias --if-not-exists reports drift.aliases.missing (+ Markdown), and failure try hints preserve --alias", async () => {
    const homeDir = makeTempDir("meru-v0102-p21-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P21Org",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    // P2-1: existing object with alias "PayOne" -> repeat with --if-not-exists & aliases ["PayOne", "PayTwo"]
    const first = engine.objects.createObjectWithStatus({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "pay-hub",
      aliases: ["PayOne"],
      ifNotExists: true,
    });
    expect(first.created).toBe(true);
    expect(first.drift).toBeUndefined();

    const second = engine.objects.createObjectWithStatus({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "pay-hub",
      aliases: ["PayOne", "PayTwo"],
      ifNotExists: true,
    });
    expect(second.created).toBe(false);
    expect(second.drift?.aliases).toEqual({ missing: ["PayTwo"] });

    const md = formatObjectCreateMarkdown(second);
    expect(md).toContain("Drift (aliases)");
    expect(md).toContain("`PayTwo`");
    expect(md).toContain(
      `meru-mind object alias ${second.object.id} --add PayTwo`,
    );

    // P2-2a: explicit_realm_required preserves --alias in try hint
    try {
      engine.objects.createObjectWithStatus({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "service",
        name: "gateway-x",
        aliases: ["GWX", "Edge Gateway"],
      });
      throw new Error("Expected explicit_realm_required");
    } catch (err) {
      expect(err).toBeInstanceOf(MindError);
      const mErr = err as MindError;
      expect(mErr.details?.reason).toBe("explicit_realm_required");
      expect(String(mErr.details?.try ?? "")).toContain("--alias GWX");
      expect(String(mErr.details?.try ?? "")).toContain("--alias 'Edge Gateway'");
    }

    // P2-2b: empty_realm_ref preserves --alias in validateObjectCreateBaseInputs AND CLI
    try {
      validateObjectCreateBaseInputs({
        kind: "service",
        name: "gateway-x",
        targetRealmRef: "   ",
        ifNotExists: true,
        aliases: ["GWX"],
      });
      throw new Error("Expected empty_realm_ref");
    } catch (err) {
      expect(err).toBeInstanceOf(MindError);
      const mErr = err as MindError;
      expect(mErr.details?.reason).toBe("empty_realm_ref");
      expect(String(mErr.details?.try ?? "")).toContain("--alias GWX");
      expect(String(mErr.details?.try ?? "")).toContain("--if-not-exists");
    }

    const cliEmptyIn = await runCli(
      [
        "object",
        "create",
        "--in",
        "   ",
        "--kind",
        "service",
        "--name",
        "gateway-x",
        "--alias",
        "GWX",
        "--if-not-exists",
      ],
      { MERU_MIND_HOME: homeDir },
    );
    expect(cliEmptyIn.exitCode).not.toBe(0);
    expect(`${cliEmptyIn.stdout}\n${cliEmptyIn.stderr}`).toContain("--alias GWX");
  });

  it("P2-3: 700 docs matching api-core reports matchedTerms docCount=500 with atLeast: true and Markdown renders ≥500", async () => {
    const homeDir = makeTempDir("meru-v0102-p23-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P23Org",
      policy: "tree",
    });
    const baseMs = Date.parse("2026-02-01T00:00:00.000Z");
    for (let i = 1; i <= 700; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `api-core probe #${i}`,
        payload: { body: `api-core latency sample ${i}` },
        occurredAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }

    for (const sort of ["relevance", "recent"] as const) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "api-core",
        sort,
      });
      expect(res.matchedTerms, sort).toEqual([
        { term: "api-core", docCount: 500, atLeast: true },
      ]);
      const md = formatSearchMarkdown(res);
      expect(md, sort).toContain("`api-core` (≥500)");
    }
  });

  it("P2-4: Running emitted retireCommand twice is idempotent, closing title includes retired target ID, and closing record is excluded from subsequent relatedActive (object & lexical)", async () => {
    const homeDir = makeTempDir("meru-v0102-p24-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    srv.engine.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: HUMAN_ADMIN,
    });
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const ops = srv.engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    srv.engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "edge-proxy",
    });
    const tok = createAuthToken({
      db: srv.engine.db,
      orgId: org.id,
      actorId: "agent-p24",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
      createdBy: "alice",
    });
    const surface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: tok.record.id,
        orgId: org.id,
        actor: { id: "agent-p24", kind: "agent", role: "member" },
        boundRealmId: ops.id,
        boundSource: "token",
        authKind: "bearer",
        writeScope: "self",
      },
      ownsEngine: false,
    });

    // 1. Object-linked path
    const oldObjRec = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Edge-proxy keepalive draft",
      body: "Initial keepalive timeout note.",
      about: ["service:edge-proxy"],
    });
    const newObjRec = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Edge-proxy keepalive final",
      body: "Confirmed keepalive timeout setting.",
      about: ["service:edge-proxy"],
    });
    const retireCmd = newObjRec.relatedActive?.find(
      (r) => r.id === oldObjRec.record.id,
    )?.retireCommand;
    expect(retireCmd).toBeTruthy();
    expect(retireCmd).toContain(
      `Retire ${oldObjRec.record.id} (replaced by ${newObjRec.record.id})`,
    );

    // Run emitted retire command TWICE verbatim via CLI
    const env = { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token };
    const exec1 = await runVerbatimRetireCommand(`${retireCmd!} --json`, env);
    expect(exec1.exitCode, exec1.stderr).toBe(0);
    const closing1 = JSON.parse(exec1.stdout) as {
      id: string;
      kind: string;
      title: string;
    };
    expect(closing1.kind).toBe("receipt");
    expect(closing1.title).toContain(oldObjRec.record.id);

    const exec2 = await runVerbatimRetireCommand(`${retireCmd!} --json`, env);
    expect(exec2.exitCode, exec2.stderr).toBe(0);
    const closing2 = JSON.parse(exec2.stdout) as { id: string; kind: string };
    expect(closing2.id).toBe(closing1.id);
    expect(closing2.kind).toBe("receipt");

    // Subsequent object-linked write MUST NOT surface closing1 in relatedActive
    const nextObjRec = await surface.write({
      in: "/ops",
      kind: "finding",
      title: `Retire ${oldObjRec.record.id} follow-up verification`,
      body: "Follow-up verification on edge-proxy.",
      about: ["service:edge-proxy"],
    });
    expect(
      (nextObjRec.relatedActive ?? []).map((r) => r.id),
    ).not.toContain(closing1.id);

    // 2. Lexical-fallback path (no linked object) MUST ALSO exclude closing records
    const lexOld = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Quorum rebalance window alpha",
      body: "Initial quorum rebalance note.",
    });
    const lexNew = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Quorum rebalance window final",
      body: "Updated quorum rebalance note.",
    });
    const lexRetireCmd = lexNew.relatedActive?.find(
      (r) => r.id === lexOld.record.id,
    )?.retireCommand;
    expect(lexRetireCmd).toBeTruthy();
    expect(lexRetireCmd).toContain("--kind receipt");
    const lexExec = await runVerbatimRetireCommand(`${lexRetireCmd!} --json`, env);
    expect(lexExec.exitCode, lexExec.stderr).toBe(0);
    const lexClosing = JSON.parse(lexExec.stdout) as {
      id: string;
      kind: string;
    };
    expect(lexClosing.kind).toBe("receipt");

    const lexNext = await surface.write({
      in: "/ops",
      kind: "finding",
      title: `Retire ${lexOld.record.id} (replaced by ${lexNew.record.id}) notes`,
      body: "Subsequent unfiled note with lexical overlap to closing record.",
    });
    expect(
      (lexNext.relatedActive ?? []).map((r) => r.id),
    ).not.toContain(lexClosing.id);
  });
});

describe("v0.10.2 Blind QA Opus 5.6 Round 2 Regression Suite (All 6 Findings: R2-1..R2-6)", () => {
  const runShellCleanEnv = (
    cmd: string,
    extraEnv: Record<string, string>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    const quoteSh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const shellCmd = cmd.replace(
      /^meru-mind\b/,
      `${quoteSh(process.execPath)} ${quoteSh(path.resolve("dist/cli.js"))}`,
    );
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        k === "MERU_MIND_HOME" ||
        k === "MERU_MIND_URL" ||
        k === "MERU_MIND_TOKEN" ||
        k === "MERU_MIND_ORG" ||
        k === "MERU_MIND_ACTOR" ||
        k === "MERU_MIND_VIEWER_REALM_ID"
      ) {
        continue;
      }
      cleanEnv[k] = v;
    }
    Object.assign(cleanEnv, extraEnv);
    return new Promise((resolve) => {
      const child = spawn(BASH_SHELL, ["-c", shellCmd], {
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("close", (code) => {
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
    });
  };

  it("R2-1 [P0]: Strip internal meru-mind refs from RECORD_PAYLOAD_REF_KEYS in buildRecordFtsBody (zero BM25/score/cap differential oracle)", async () => {
    // Unit verification of buildRecordFtsBody: strips internal refs, preserves external URLs & body
    const ftsText = buildRecordFtsBody({
      body: "Quarterly corporate summary",
      sourceRef: "drive://realm_secret/并购计划-falcon.md",
      sourceId: "rec_hidden123",
      proposalId: "sea_hidden456",
      ruleId: "dist_hidden789",
    });
    expect(ftsText).toContain("Quarterly corporate summary");
    expect(ftsText).not.toContain("falcon");
    expect(ftsText).not.toContain("并购计划");
    expect(ftsText).not.toContain("rec_hidden123");
    expect(ftsText).not.toContain("sea_hidden456");
    expect(ftsText).not.toContain("dist_hidden789");

    const extFtsText = buildRecordFtsBody({
      body: "External spec link",
      sourceRef: "https://docs.example.com/specs/ext-merlin-guide",
      sourceId: "jira-1234",
    });
    expect(extFtsText).toContain("ext-merlin-guide");
    expect(extFtsText).toContain("jira-1234");

    // 1 & 2: Multi-term English + CJK + sourceId differential anti-oracle
    const homeDir = makeTempDir("meru-v0102-r2-p0-diff-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R2P0DiffOrg",
      policy: "tree",
    });
    const restricted = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "restricted",
      name: "Restricted",
    });
    const pub = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "public",
      name: "Public",
    });

    const hiddenRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: restricted.id,
      kind: "finding",
      title: "Hidden restricted acquisition note",
      payload: { body: "Restricted falcon memo." },
    });

    // Root visible finding carrying hidden drive:// sourceRef AND hidden sourceId
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Quarterly corporate summary 季度财务汇总",
      payload: {
        body: "Quarterly corporate summary covering Q4 revenue and 季度营收复盘.",
        sourceRef: `drive://${restricted.id}/并购计划-falcon.md`,
        sourceId: hiddenRec.id,
      },
    });
    // External URL in sourceRef MUST still remain searchable
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "External handbook reference",
      payload: {
        body: "See linked external handbook.",
        sourceRef: "https://docs.example.com/specs/ext-merlin-guide",
      },
    });

    const extRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: pub.id,
      query: "ext-merlin-guide",
      sort: "relevance",
    });
    expect(extRes.items.length).toBe(1);

    for (const sort of ["relevance", "recent"] as const) {
      // 1) English multi-term: "quarterly falcon" vs "quarterly osprey"
      const rFalcon = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "quarterly falcon",
        sort,
      });
      const rOsprey = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "quarterly osprey",
        sort,
      });
      expect(rFalcon.items, `en-items-${sort}`).toEqual(rOsprey.items);
      expect(rFalcon.matchedTerms, `en-matched-${sort}`).toEqual(
        rOsprey.matchedTerms,
      );
      expect(rFalcon.resultsCapped, `en-capped-${sort}`).toEqual(
        rOsprey.resultsCapped,
      );
      expect(rFalcon.candidateBound, `en-bound-${sort}`).toEqual(
        rOsprey.candidateBound,
      );
      expect(rFalcon.absentTerms, `en-absent-falcon-${sort}`).toEqual([
        "falcon",
      ]);
      expect(rOsprey.absentTerms, `en-absent-osprey-${sort}`).toEqual([
        "osprey",
      ]);

      // 1b) Hidden sourceId differential: `quarterly ${hiddenRec.id}` vs `quarterly rec_0000000000000000`
      const rHidId = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: `quarterly ${hiddenRec.id}`,
        sort,
      });
      const rFakeId = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "quarterly rec_0000000000000000",
        sort,
      });
      expect(rHidId.items, `sid-items-${sort}`).toEqual(rFakeId.items);
      expect(rHidId.matchedTerms, `sid-matched-${sort}`).toEqual(
        rFakeId.matchedTerms,
      );
      expect(rHidId.resultsCapped, `sid-capped-${sort}`).toEqual(
        rFakeId.resultsCapped,
      );
      expect(rHidId.candidateBound, `sid-bound-${sort}`).toEqual(
        rFakeId.candidateBound,
      );
      expect(rHidId.absentTerms, `sid-absent-hid-${sort}`).toEqual([
        hiddenRec.id,
      ]);
      expect(rFakeId.absentTerms, `sid-absent-fake-${sort}`).toEqual([
        "rec_0000000000000000",
      ]);

      // 2) CJK multi-term: "季度 并购计划" vs "季度 不存在词"
      const rCjkReal = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "季度 并购计划",
        sort,
      });
      const rCjkFake = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "季度 不存在词",
        sort,
      });
      expect(rCjkReal.items, `cjk-items-${sort}`).toEqual(rCjkFake.items);
      expect(rCjkReal.matchedTerms, `cjk-matched-${sort}`).toEqual(
        rCjkFake.matchedTerms,
      );
      expect(rCjkReal.resultsCapped, `cjk-capped-${sort}`).toEqual(
        rCjkFake.resultsCapped,
      );
      expect(rCjkReal.candidateBound, `cjk-bound-${sort}`).toEqual(
        rCjkFake.candidateBound,
      );
      expect(rCjkReal.absentTerms, `cjk-absent-real-${sort}`).toEqual([
        "并购计划",
      ]);
      expect(rCjkFake.absentTerms, `cjk-absent-fake-${sort}`).toEqual([
        "不存在词",
      ]);
    }

    // 3) Capped 620 visible records sharing hidden drive:// sourceRef -> zero scan-cap oracle
    const capHome = makeTempDir("meru-v0102-r2-p0-cap-");
    const capEngine = await createMindEngine({
      homeDir: capHome,
      enableVector: false,
    });
    openEngines.push(capEngine);

    const { org: capOrg, rootRealm: capRoot } = capEngine.ledger.createOrg({
      name: "R2P0CapOrg",
      policy: "tree",
    });
    const capRestricted = capEngine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: capOrg.id,
      parentId: capRoot.id,
      slug: "restricted",
      name: "Restricted",
    });
    const capPub = capEngine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: capOrg.id,
      parentId: capRoot.id,
      slug: "public",
      name: "Public",
    });
    const baseMs = Date.parse("2026-03-01T00:00:00.000Z");
    for (let i = 1; i <= 620; i += 1) {
      await capEngine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: capRoot.id,
        kind: "finding",
        title: `Routine operational note #${i}`,
        payload: {
          body: `Standard public operations log entry ${i}.`,
          sourceRef: `drive://${capRestricted.id}/并购计划-falcon.md`,
        },
        occurredAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }

    for (const sort of ["relevance", "recent"] as const) {
      const capFalcon = await capEngine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: capPub.id,
        query: "falcon",
        sort,
      });
      const capOsprey = await capEngine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: capPub.id,
        query: "osprey",
        sort,
      });
      expect(capFalcon.items, `cap-items-falcon-${sort}`).toEqual([]);
      expect(capOsprey.items, `cap-items-osprey-${sort}`).toEqual([]);
      expect(Boolean(capFalcon.resultsCapped), `cap-flag-falcon-${sort}`).toBe(
        false,
      );
      expect(Boolean(capOsprey.resultsCapped), `cap-flag-osprey-${sort}`).toBe(
        false,
      );
      expect(capFalcon.candidateBound, `cap-bound-falcon-${sort}`).toBeUndefined();
      expect(capOsprey.candidateBound, `cap-bound-osprey-${sort}`).toBeUndefined();
      expect(capFalcon.matchedTerms, `cap-matched-falcon-${sort}`).toBeUndefined();
      expect(capOsprey.matchedTerms, `cap-matched-osprey-${sort}`).toBeUndefined();
      expect(capFalcon.absentTerms, `cap-absent-falcon-${sort}`).toEqual([
        "falcon",
      ]);
      expect(capOsprey.absentTerms, `cap-absent-osprey-${sort}`).toEqual([
        "osprey",
      ]);
    }
  });

  it("R2-2 [P1]: Decision with --retires A STILL surfaces in subsequent relatedActive (object & lexical), while emitted --kind receipt closing record is excluded", async () => {
    const homeDir = makeTempDir("meru-v0102-r2-retire-kind-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    srv.engine.ledger.setOrgPolicy({
      orgId: org.id,
      policy: "tree",
      actor: HUMAN_ADMIN,
    });
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const ops = srv.engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    srv.engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "billing-gw",
    });
    const tok = createAuthToken({
      db: srv.engine.db,
      orgId: org.id,
      actorId: "agent-r2",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
      createdBy: "alice",
    });
    const surface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: tok.record.id,
        orgId: org.id,
        actor: { id: "agent-r2", kind: "agent", role: "member" },
        boundRealmId: ops.id,
        boundSource: "token",
        authKind: "bearer",
        writeScope: "self",
      },
      ownsEngine: false,
    });

    // 1. Linked-object path: A -> B (decision --retires A) -> C MUST see B in relatedActive!
    const recA = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Billing timeout should be 30s",
      body: "Initial hypothesis for billing gateway timeout.",
      about: ["service:billing-gw"],
    });
    const recB = await surface.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When configuring billing-gw upstream timeout",
      title: "Billing gateway timeout is 60s",
      body: "Confirmed 60s timeout for billing-gw.",
      about: ["service:billing-gw"],
      retires: [recA.record.id],
    });
    expect(srv.engine.db.getRecord(recA.record.id)?.status).toBe("retired");

    const recC = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Billing gateway timeout lowered to 15s",
      body: "Benchmark showed 15s works better.",
      about: ["service:billing-gw"],
    });
    const bEchoObj = recC.relatedActive?.find((r) => r.id === recB.record.id);
    expect(bEchoObj).toBeDefined();
    expect(bEchoObj!.retireCommand).toContain("--kind receipt");

    // Execute emitted --kind receipt retireCommand verbatim via CLI -> retires B & creates receipt
    const env = { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: tok.token };
    const closeObjRun = await runVerbatimRetireCommand(
      `${bEchoObj!.retireCommand!} --json`,
      env,
    );
    expect(closeObjRun.exitCode, closeObjRun.stderr).toBe(0);
    const closeObjReceipt = JSON.parse(closeObjRun.stdout) as {
      id: string;
      kind: string;
    };
    expect(closeObjReceipt.kind).toBe("receipt");
    expect(srv.engine.db.getRecord(recB.record.id)?.status).toBe("retired");

    // Subsequent object-linked write MUST NOT surface the closing receipt
    const recD = await surface.write({
      in: "/ops",
      kind: "finding",
      title: `Retire ${recB.record.id} billing gateway timeout follow-up`,
      body: "Follow-up after retiring B.",
      about: ["service:billing-gw"],
    });
    expect((recD.relatedActive ?? []).map((r) => r.id)).not.toContain(
      closeObjReceipt.id,
    );

    // 2. Unlinked lexical path: A2 -> B2 (decision --retires A2) -> C2 MUST see B2 in relatedActive!
    const lexA = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Shard rebalance timeout should be 30s",
      body: "Initial shard rebalance timeout note.",
    });
    const lexB = await surface.write({
      in: "/ops",
      kind: "decision",
      appliesWhen: "When scheduling shard rebalance jobs",
      title: "Shard rebalance timeout is 60s",
      body: "Confirmed 60s shard rebalance timeout.",
      retires: [lexA.record.id],
    });
    const lexC = await surface.write({
      in: "/ops",
      kind: "finding",
      title: "Shard rebalance timeout lowered to 15s",
      body: "Observed 15s is sufficient for shard rebalance.",
    });
    const bEchoLex = lexC.relatedActive?.find((r) => r.id === lexB.record.id);
    expect(bEchoLex).toBeDefined();
    expect(bEchoLex!.retireCommand).toContain("--kind receipt");

    const closeLexRun = await runVerbatimRetireCommand(
      `${bEchoLex!.retireCommand!} --json`,
      env,
    );
    expect(closeLexRun.exitCode, closeLexRun.stderr).toBe(0);
    const closeLexReceipt = JSON.parse(closeLexRun.stdout) as {
      id: string;
      kind: string;
    };
    expect(closeLexReceipt.kind).toBe("receipt");
    expect(srv.engine.db.getRecord(lexB.record.id)?.status).toBe("retired");

    const lexD = await surface.write({
      in: "/ops",
      kind: "finding",
      title: `Retire ${lexB.record.id} (replaced by ${lexC.record.id}) audit`,
      body: "Post-retire check with lexical overlap to closing receipt.",
    });
    expect((lexD.relatedActive ?? []).map((r) => r.id)).not.toContain(
      closeLexReceipt.id,
    );
  });

  it("R2-3 [P1]: Local CLI retireCommand preserves --as-human, --home, and --org and executes verbatim with exit 0", async () => {
    const extractRetireCmd = (stdout: string): string => {
      const m = stdout.match(/`(meru-mind write [^\n`]+--retires [^\n`]+)`/);
      expect(m, `Expected retireCommand in stdout:\n${stdout}`).toBeTruthy();
      return m![1]!;
    };

    // Case 1: --as-human retiring a human-authored decision
    const humanHome = makeTempDir("meru-v0102-r2-cli-human-");
    expect(
      (
        await runCli(["admin", "init", "--policy", "open", "--json"], {
          MERU_MIND_HOME: humanHome,
        })
      ).exitCode,
    ).toBe(0);
    const humanDecWrite = await runCli(
      [
        "write",
        "--in",
        "/",
        "--kind",
        "decision",
        "--when",
        "When configuring checkout retries",
        "--title",
        "Checkout retry cap is 3",
        "--body",
        "Human-authored decision on retry cap.",
        "--as-human",
        "--actor",
        "alice",
        "--json",
      ],
      { MERU_MIND_HOME: humanHome },
    );
    expect(humanDecWrite.exitCode, humanDecWrite.stderr).toBe(0);
    const humanDecId = (JSON.parse(humanDecWrite.stdout) as { id: string }).id;

    const humanFollowup = await runCli(
      [
        "write",
        "--in",
        "/",
        "--kind",
        "finding",
        "--title",
        "Checkout retry cap updated to 5",
        "--body",
        "New telemetry suggests 5 retries.",
        "--as-human",
        "--actor",
        "alice",
      ],
      { MERU_MIND_HOME: humanHome },
    );
    expect(humanFollowup.exitCode, humanFollowup.stderr).toBe(0);
    const humanRetireCmd = extractRetireCmd(humanFollowup.stdout);
    expect(humanRetireCmd).toContain("--kind receipt");
    expect(humanRetireCmd).toContain("--as-human");
    expect(humanRetireCmd).toContain("--actor alice");

    const humanExec = await runShellCleanEnv(humanRetireCmd, {
      MERU_MIND_HOME: humanHome,
      MERU_MIND_ENABLE_VECTOR: "0",
    });
    expect(humanExec.exitCode, humanExec.stderr).toBe(0);
    const verifyHumanEngine = await createMindEngine({
      homeDir: humanHome,
      enableVector: false,
    });
    openEngines.push(verifyHumanEngine);
    expect(verifyHumanEngine.db.getRecord(humanDecId)?.status).toBe("retired");

    // Case 2: --home <customDir> (executed verbatim with MERU_MIND_HOME UNSET!)
    const customHome = makeTempDir("meru-v0102-r2-cli-home-");
    expect(
      (
        await runShellCleanEnv(
          `meru-mind admin init --policy open --home '${customHome}' --json`,
          { MERU_MIND_ENABLE_VECTOR: "0" },
        )
      ).exitCode,
    ).toBe(0);
    const homeRec1Res = await runShellCleanEnv(
      `meru-mind write --in / --kind finding --title "Cache TTL draft note" --body "Initial cache TTL." --home '${customHome}' --json`,
      { MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(homeRec1Res.exitCode, homeRec1Res.stderr).toBe(0);
    const homeRec1Id = (JSON.parse(homeRec1Res.stdout) as { id: string }).id;

    const homeRec2Res = await runShellCleanEnv(
      `meru-mind write --in / --kind finding --title "Cache TTL final note" --body "Updated cache TTL." --home '${customHome}'`,
      { MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(homeRec2Res.exitCode, homeRec2Res.stderr).toBe(0);
    const homeRetireCmd = extractRetireCmd(homeRec2Res.stdout);
    expect(homeRetireCmd).toContain("--home");

    const homeExec = await runShellCleanEnv(homeRetireCmd, {
      MERU_MIND_ENABLE_VECTOR: "0",
    });
    expect(homeExec.exitCode, homeExec.stderr).toBe(0);
    const verifyHomeEngine = await createMindEngine({
      homeDir: customHome,
      enableVector: false,
    });
    openEngines.push(verifyHomeEngine);
    expect(verifyHomeEngine.db.getRecord(homeRec1Id)?.status).toBe("retired");

    // Case 3: --org <secondOrg> with 2 orgs in the same homeDir
    const multiOrgHome = makeTempDir("meru-v0102-r2-cli-org-");
    expect(
      (
        await runCli(["admin", "init", "--policy", "open", "--json"], {
          MERU_MIND_HOME: multiOrgHome,
        })
      ).exitCode,
    ).toBe(0);
    const secondOrgCreate = await runCli(
      [
        "org",
        "create",
        "--name",
        "SecondOrg",
        "--policy",
        "open",
        "--as-human",
        "--json",
      ],
      { MERU_MIND_HOME: multiOrgHome },
    );
    expect(secondOrgCreate.exitCode, secondOrgCreate.stderr).toBe(0);
    const secondOrgId = (
      JSON.parse(secondOrgCreate.stdout) as { org: { id: string } }
    ).org.id;

    const orgRec1Res = await runCli(
      [
        "write",
        "--in",
        "/",
        "--org",
        secondOrgId,
        "--kind",
        "finding",
        "--title",
        "Queue prefetch limit draft",
        "--body",
        "Initial prefetch limit.",
        "--json",
      ],
      { MERU_MIND_HOME: multiOrgHome },
    );
    expect(orgRec1Res.exitCode, orgRec1Res.stderr).toBe(0);
    const orgRec1Id = (JSON.parse(orgRec1Res.stdout) as { id: string }).id;

    const orgRec2Res = await runCli(
      [
        "write",
        "--in",
        "/",
        "--org",
        secondOrgId,
        "--kind",
        "finding",
        "--title",
        "Queue prefetch limit final",
        "--body",
        "Final prefetch limit.",
      ],
      { MERU_MIND_HOME: multiOrgHome },
    );
    expect(orgRec2Res.exitCode, orgRec2Res.stderr).toBe(0);
    const orgRetireCmd = extractRetireCmd(orgRec2Res.stdout);
    expect(orgRetireCmd).toContain(`--org ${secondOrgId}`);

    const orgExec = await runShellCleanEnv(orgRetireCmd, {
      MERU_MIND_HOME: multiOrgHome,
      MERU_MIND_ENABLE_VECTOR: "0",
    });
    expect(orgExec.exitCode, orgExec.stderr).toBe(0);
    const verifyOrgEngine = await createMindEngine({
      homeDir: multiOrgHome,
      enableVector: false,
    });
    openEngines.push(verifyOrgEngine);
    expect(verifyOrgEngine.db.getRecord(orgRec1Id)?.status).toBe("retired");
  });

  it("R2-4 [P2]: Symbol-edged alias boundaries reject embedded forms (.net, @bob, #ops, abc++, crm-) while preserving standalone & CJK matches across search & grep", async () => {
    const homeDir = makeTempDir("meru-v0102-r2-sym-alias-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "R2SymAliasOrg",
      policy: "tree",
    });

    const objs = [
      { kind: "service", name: "dotnet-runtime", alias: ".net" },
      { kind: "person", name: "bob-chen", alias: "@bob" },
      { kind: "channel", name: "ops-alerts", alias: "#ops" },
      { kind: "service", name: "cpp-toolchain", alias: "abc++" },
      { kind: "service", name: "crm-suite", alias: "crm-" },
      { kind: "person", name: "hu-lead", alias: "老胡" },
    ];
    for (const o of objs) {
      engine.objects.createObject({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        targetRealmRef: "/",
        kind: o.kind,
        name: o.name,
        aliases: [o.alias],
      });
    }

    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Runtime & channel notes",
      payload: {
        body: "Discussed dotnet-runtime, bob-chen, ops-alerts, cpp-toolchain, crm-suite, and hu-lead.",
      },
    });

    // Embedded symbol-edged false positives MUST NOT trigger aliasHints in search OR grep
    const rejectedQueries = [
      "example.net",
      "x@bob",
      "dev#ops",
      "abc++17",
      "crm-lead",
    ];
    for (const q of rejectedQueries) {
      const sRes = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: q,
        sort: "relevance",
      });
      expect(sRes.aliasHints ?? [], `search reject "${q}"`).toEqual([]);

      const gRes = await engine.sea.grep({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        pattern: q,
        literal: true,
      });
      expect(gRes.aliasHints ?? [], `grep reject "${q}"`).toEqual([]);
    }

    // Standalone & CJK-adjacent queries MUST still resolve aliasHints in search AND grep
    const acceptedCases: Array<{ q: string; expectedAlias: string }> = [
      { q: "升级 .net 运行时", expectedAlias: ".net" },
      { q: "问下@bob", expectedAlias: "@bob" },
      { q: "查看 #ops 频道", expectedAlias: "#ops" },
      { q: "use abc++ compiler", expectedAlias: "abc++" },
      { q: "use crm- tool", expectedAlias: "crm-" },
      { q: "老胡昨天", expectedAlias: "老胡" },
    ];
    for (const { q, expectedAlias } of acceptedCases) {
      const sRes = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: q,
        sort: "relevance",
      });
      expect(
        (sRes.aliasHints ?? []).some(
          (h) => !h.ambiguous && h.alias === expectedAlias,
        ),
        `search accept "${q}"`,
      ).toBe(true);

      const gRes = await engine.sea.grep({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        pattern: q,
        literal: true,
      });
      expect(
        (gRes.aliasHints ?? []).some(
          (h) => !h.ambiguous && h.alias === expectedAlias,
        ),
        `grep accept "${q}"`,
      ).toBe(true);
    }

    // Direct compileAliasMatcher check for both-ends-symbol alias (`@bob+`)
    const bothSym = compileAliasMatcher("@bob+");
    expect(matchesCompiledAlias("x@bob+", "x@bob+", bothSym)).toBe(false);
    expect(matchesCompiledAlias("@bob+1", "@bob+1", bothSym)).toBe(false);
    expect(matchesCompiledAlias("ping @bob+ now", "ping @bob+ now", bothSym)).toBe(
      true,
    );
  });

  it("R2-5 [P2]: formatObjectCreateMarkdown alias-drift command uses unambiguous object.id + local flags and executes verbatim even under duplicate kind:name", async () => {
    const customHome = makeTempDir("meru-v0102-r2-obj-drift-");
    expect(
      (
        await runShellCleanEnv(
          `meru-mind admin init --policy open --home '${customHome}' --json`,
          { MERU_MIND_ENABLE_VECTOR: "0" },
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await runShellCleanEnv(
          `meru-mind realm create --parent / --slug ops --name Ops --scope "Ops realm" --as-human --home '${customHome}' --json`,
          { MERU_MIND_ENABLE_VECTOR: "0" },
        )
      ).exitCode,
    ).toBe(0);

    // Create service:pay-hub in BOTH `/` AND `/ops` so bare `service:pay-hub` is ambiguous!
    const rootObjRes = await runShellCleanEnv(
      `meru-mind object create --in / --kind service --name pay-hub --home '${customHome}' --json`,
      { MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(rootObjRes.exitCode, rootObjRes.stderr).toBe(0);
    const rootObjId = (JSON.parse(rootObjRes.stdout) as { id: string }).id;

    const opsObjRes = await runShellCleanEnv(
      `meru-mind object create --in /ops --kind service --name pay-hub --alias PayOne --as-human --home '${customHome}' --json`,
      { MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(opsObjRes.exitCode, opsObjRes.stderr).toBe(0);
    const opsObjId = (JSON.parse(opsObjRes.stdout) as { id: string }).id;
    expect(opsObjId).not.toBe(rootObjId);

    // Re-run with --if-not-exists and new alias PayThree -> extract emitted command & execute verbatim
    const driftRes = await runShellCleanEnv(
      `meru-mind object create --in /ops --kind service --name pay-hub --alias PayThree --if-not-exists --home '${customHome}'`,
      { MERU_MIND_ENABLE_VECTOR: "0" },
    );
    expect(driftRes.exitCode, driftRes.stderr).toBe(0);
    const m = driftRes.stdout.match(
      /Add them with `(meru-mind object alias [^\n`]+)`/,
    );
    expect(m, `Expected drift alias command in:\n${driftRes.stdout}`).toBeTruthy();
    const aliasCmd = m![1]!;
    expect(aliasCmd).toContain(opsObjId);
    expect(aliasCmd).toContain("--add PayThree");
    expect(aliasCmd).toContain("--home");

    const execAlias = await runShellCleanEnv(aliasCmd, {
      MERU_MIND_ENABLE_VECTOR: "0",
    });
    expect(execAlias.exitCode, execAlias.stderr).toBe(0);

    const verifyEngine = await createMindEngine({
      homeDir: customHome,
      enableVector: false,
    });
    openEngines.push(verifyEngine);
    const opsAliases = verifyEngine.db
      .listObjectAliases([opsObjId])
      .map((a) => a.alias);
    const rootAliases = verifyEngine.db
      .listObjectAliases([rootObjId])
      .map((a) => a.alias);
    expect(opsAliases).toContain("PayThree");
    expect(rootAliases).not.toContain("PayThree");
  });

  it("R2-6 [P2]: Linear-time 4000-char unpunctuated CJK search stays <1.5s, caps matchedTerms at MAX_MATCHED_TERMS with matchedTermsOmittedCount, and renders (+N more)", async () => {
    const homeDir = makeTempDir("meru-v0102-r2-cjk-perf-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "R2CjkPerfOrg",
      policy: "tree",
    });

    // Build a 4000-char unpunctuated CJK query of 1000 distinct 4-char tokens
    const tokens: string[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const a = String.fromCharCode(0x4e00 + ((i * 7 + 1) % 3000));
      const b = String.fromCharCode(0x4e00 + ((i * 11 + 2) % 3000));
      const c = String.fromCharCode(0x4e00 + ((i * 13 + 3) % 3000));
      const d = String.fromCharCode(0x4e00 + ((i * 17 + 4) % 3000));
      tokens.push(`${a}${b}${c}${d}`);
    }
    const longQuery = tokens.join("");
    expect(longQuery.length).toBe(4000);

    // Seed 220 docs (~1.7K chars each) matching >30 distinct 4-char spans in the first 128 chars
    for (let i = 0; i < 220; i += 1) {
      const parts: string[] = [];
      for (let k = 0; k < 32; k += 1) {
        if (i % (k + 2) === 0) parts.push(tokens[k]!);
      }
      while (parts.join("，").length < 1700) {
        parts.push(
          `系统日志常规数据${tokens[(i * 13 + parts.length * 7) % 1000]!}`,
        );
      }
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `压测文档 ${i}`,
        payload: { body: parts.join("，").slice(0, 1700) },
      });
    }

    for (const sort of ["relevance", "recent"] as const) {
      const t0 = performance.now();
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: longQuery,
        sort,
      });
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs, `elapsedMs (${sort})`).toBeLessThan(1500);
      expect(res.matchedTerms, `matchedTerms (${sort})`).toBeDefined();
      expect(res.matchedTerms!.length, `cap (${sort})`).toBe(MAX_MATCHED_TERMS);
      expect(res.matchedTerms!.length).toBeLessThanOrEqual(30);
      expect(res.matchedTermsOmittedCount, `omitted (${sort})`).toBeGreaterThan(
        0,
      );
      const md = formatSearchMarkdown(res);
      expect(md, `md omitted suffix (${sort})`).toContain(
        `(+${res.matchedTermsOmittedCount} more)`,
      );
    }

    // Exact full-run match on a >128-char CJK run MUST still match the full run!
    const exact150 = Array.from({ length: 150 }, (_, i) =>
      String.fromCharCode(0x6000 + ((i * 5 + 3) % 400)),
    ).join("");
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "超长精确匹配记录",
      payload: { body: `正文包含完整长串：${exact150}。` },
    });
    const exactRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: exact150,
      sort: "relevance",
    });
    expect(exactRes.matchedTerms).toEqual([{ term: exact150, docCount: 1 }]);
    expect(exactRes.matchedTermsOmittedCount).toBeUndefined();
  });
});

describe("v0.10.2 Blind QA Opus 5.6 Round 3 Regression Suite (All 5 Findings: R3-1..R3-5)", () => {
  it("R3-1 [P1-1]: Pre-v0.10.2 legacy DB auto-scrubs internal refs on writable open via meta.fts_body_version = 2 (readonly safe, vec_embeddings preserved, zero score differential, rebuild stamps version)", async () => {
    const homeDir = makeTempDir("meru-v0102-r3-p1-autoscrub-");
    const dbPath = path.join(homeDir, "mind.sqlite");
    const seed = await createMindEngine({ homeDir, enableVector: false });

    const { org, rootRealm } = seed.ledger.createOrg({
      name: "R3P1ScrubOrg",
      policy: "tree",
    });
    const restricted = seed.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "restricted",
      name: "Restricted",
    });
    const pub = seed.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "public",
      name: "Public",
    });

    const poisonedIds: string[] = [];
    const allRecIds: string[] = [];
    for (let i = 1; i <= 40; i += 1) {
      const hasHiddenRef = i <= 8;
      const rec = await seed.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Quarterly report #${i}`,
        payload: {
          body: `Quarterly corporate summary batch entry ${i}.`,
          ...(hasHiddenRef
            ? {
                sourceRef: `drive://${restricted.id}/并购计划-falcon.md`,
              }
            : {}),
        },
      });
      if (i === 1) {
        const attText = "Attached quarterly appendix token QUARTZ_ATT_KEEP";
        const attBuf = Buffer.from(attText, "utf8");
        seed.db.insertEntryBlob({
          id: "att_r3_p1_appendix",
          orgId: org.id,
          entryId: rec.id,
          ordinal: 0,
          storageKey: "r3_p1_appendix.md",
          filename: "appendix-q4.md",
          mime: "text/markdown",
          channel: "file",
          bytes: attBuf.byteLength,
          sha256: crypto.createHash("sha256").update(attBuf).digest("hex"),
          companionText: "Q4 appendix notes",
          bodyText: attText,
          createdBy: HUMAN_ADMIN.id,
          createdAt: "2026-12-26T00:00:00.000Z",
          redactedAt: null,
          purgedAt: null,
        });
      }
      allRecIds.push(rec.id);
      if (hasHiddenRef) poisonedIds.push(rec.id);
    }

    // Seed vec_embeddings rows for ALL 40 records to prove auto-scrub preserves them verbatim
    const nowIso = "2026-12-26T00:00:00.000Z";
    const dummyVec = new Float32Array(seed.db.vectorDimensions);
    dummyVec[0] = 1;
    for (const rid of allRecIds) {
      seed.db.upsertVectorItem({
        itemId: rid,
        sourceType: "record",
        realmId: rootRealm.id,
        status: "active",
        model: "test-embed-v1",
        contentSha256: `sha-${rid}`,
        embedding: dummyVec,
        chunkNo: 0,
        indexedAt: nowIso,
      });
    }
    await seed.close();

    // Simulate pre-v0.10.2 DB: poison fts_index for the 8 hidden-sourceRef rows and delete meta.fts_body_version
    const raw = new DatabaseSync(dbPath);
    try {
      const delFtsStmt = raw.prepare(`DELETE FROM fts_index WHERE rowid = ?`);
      delFtsStmt.setReadBigInts(true);
      const insFtsStmt = raw.prepare(
        `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
      );
      insFtsStmt.setReadBigInts(true);
      const delMetaStmt = raw.prepare(`DELETE FROM meta WHERE key = ?`);
      delMetaStmt.setReadBigInts(true);
      for (const pid of poisonedIds) {
        const recRow = raw
          .prepare(`SELECT title, payload_json FROM records WHERE id = ?`)
          .get(pid) as { title: string; payload_json: string };
        const docRow = raw
          .prepare(`SELECT docid FROM fts_docs WHERE item_id = ?`)
          .get(pid) as { docid: number };
        const parsed = JSON.parse(recRow.payload_json) as Record<string, unknown>;
        const legacyUnscrubbedBody = Object.entries(parsed)
          .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
          .join("\n");
        delFtsStmt.run(docRow.docid);
        insFtsStmt.run(
          docRow.docid,
          normalizeForFts(recRow.title),
          normalizeForFts(legacyUnscrubbedBody),
        );
      }
      delMetaStmt.run(META_KEY_FTS_BODY_VERSION);

      // Confirm legacy poison is really present in fts_index before opening v0.10.2
      const poisonedHits = raw
        .prepare(`SELECT COUNT(*) AS c FROM fts_index WHERE fts_index MATCH 'falcon'`)
        .get() as { c: number };
      expect(poisonedHits.c).toBe(8);
    } finally {
      raw.close();
    }

    // 1) Read-only open MUST NOT throw SQLITE_READONLY and MUST NOT mutate DB/meta
    const roDb = new SqliteDb({
      dbPath,
      enableVector: false,
      readonly: true,
    });
    try {
      expect(roDb.getMeta(META_KEY_FTS_BODY_VERSION)).toBeNull();
    } finally {
      roDb.close();
    }

    // 2) Writable open via createMindEngine auto-scrubs ONLY the 8 internal-ref rows, preserves vec_embeddings
    const upgraded = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(upgraded);
    expect(upgraded.db.getMeta(META_KEY_FTS_BODY_VERSION)).toBe(
      CURRENT_FTS_BODY_VERSION,
    );

    const checkRaw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const vecRows = checkRaw
        .prepare(`SELECT item_id, content_sha256, indexed_at FROM vec_embeddings ORDER BY item_id ASC`)
        .all() as Array<{
        item_id: string;
        content_sha256: string;
        indexed_at: string;
      }>;
      expect(vecRows).toHaveLength(40);
      for (const vr of vecRows) {
        expect(vr.content_sha256).toBe(`sha-${vr.item_id}`);
        expect(vr.indexed_at).toBe(nowIso);
      }
      const postFalconHits = checkRaw
        .prepare(`SELECT COUNT(*) AS c FROM fts_index WHERE fts_index MATCH 'falcon'`)
        .get() as { c: number };
      expect(postFalconHits.c).toBe(0);
    } finally {
      checkRaw.close();
    }

    // Attachment on scrubbed record #1 remains searchable
    const attRes = await upgraded.sea.search({
      actor: AGENT_USER,
      viewerRealmId: pub.id,
      query: "QUARTZ_ATT_KEEP",
    });
    expect(attRes.items).toHaveLength(1);
    expect(attRes.items[0]!.id).toBe(allRecIds[0]);

    // Zero BM25/score/item differential between hidden-ref token "falcon" and nonexistent "osprey"
    for (const sort of ["relevance", "recent"] as const) {
      const rFalcon = await upgraded.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "quarterly falcon",
        sort,
      });
      const rOsprey = await upgraded.sea.search({
        actor: AGENT_USER,
        viewerRealmId: pub.id,
        query: "quarterly osprey",
        sort,
      });
      expect(rFalcon.items, `items-${sort}`).toEqual(rOsprey.items);
      expect(
        rFalcon.items.map((x) => x.score),
        `scores-${sort}`,
      ).toEqual(rOsprey.items.map((x) => x.score));
      expect(rFalcon.matchedTerms, `matched-${sort}`).toEqual(
        rOsprey.matchedTerms,
      );
      expect(rFalcon.resultsCapped, `capped-${sort}`).toEqual(
        rOsprey.resultsCapped,
      );
      expect(rFalcon.absentTerms, `absent-falcon-${sort}`).toEqual(["falcon"]);
      expect(rOsprey.absentTerms, `absent-osprey-${sort}`).toEqual(["osprey"]);
    }

    // rebuild() also stamps meta.fts_body_version = "2"
    upgraded.db.setMeta(META_KEY_FTS_BODY_VERSION, "1");
    await upgraded.sea.rebuild({ restoreDrive: false });
    expect(upgraded.db.getMeta(META_KEY_FTS_BODY_VERSION)).toBe(
      CURRENT_FTS_BODY_VERSION,
    );

    // Docs must have 0 occurrences of nonexistent admin rebuild+fts command and document auto-scrub + real rebuild command
    const staleRebuildSubcmd = ["rebuild", "fts"].join("-");
    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    const deployDoc = fs.readFileSync(
      path.resolve("docs/deployment-and-frontend.md"),
      "utf8",
    );
    expect(changelog).not.toContain(staleRebuildSubcmd);
    expect(deployDoc).not.toContain(staleRebuildSubcmd);
    expect(changelog).toContain("admin rebuild --no-restore-drive");
    expect(changelog).toContain("fts_body_version");
    expect(deployDoc).toContain("admin rebuild --no-restore-drive");
    expect(deployDoc).toContain("fts_body_version");
  });

  it("R3-2 [P2-1]: Batched multi-run CJK probe & BMP+surrogate fast path keep 650-doc 4k+𠮷 / 4k-natural / 8k-natural well under 1.5s", async () => {
    const homeDir = makeTempDir("meru-v0102-r3-p2-cjk-batch-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "R3P2CjkBatchOrg",
      policy: "tree",
    });

    const vocab = [
      "系统", "配置", "部署", "网关", "熔断", "阈值", "限流", "监控",
      "告警", "日志", "数据库", "缓存", "队列", "调度", "权限", "审计",
      "备份", "恢复", "架构", "性能", "延迟", "吞吐", "可用性", "容灾",
      "集群", "节点", "容器", "镜像", "发布", "回滚", "灰度", "金丝雀",
      "探针", "指标", "追踪", "链路", "事务", "索引", "分片", "副本",
    ];
    const stops = [
      "的", "了", "在", "是", "和", "什么", "没有", "可以", "应该", "需要",
      "还是", "或者", "以及", "已经", "现在", "关于", "相关", "一下", "如何", "怎么",
    ];
    for (let i = 0; i < 650; i += 1) {
      let body = "";
      for (let j = 0; body.length < 1700; j += 1) {
        body +=
          vocab[(i * 7 + j * 13) % vocab.length]! +
          stops[(i + j) % stops.length]!;
      }
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `运维记录 ${i} 系统网关熔断阈值`,
        payload: { body: body.slice(0, 1700) },
      });
    }

    // 1) 4,000-char random Han + 1 non-BMP surrogate `𠮷`
    let qSurrogate = "系统网关";
    for (let i = 0; i < 1995; i += 1) {
      qSurrogate += String.fromCharCode(0x4e00 + ((i * 7 + 1) % 3000));
    }
    qSurrogate += "𠮷";
    for (let i = 0; i < 1999; i += 1) {
      qSurrogate += String.fromCharCode(0x4e00 + ((i * 11 + 3) % 3000));
    }

    // 2) 4,000-char natural Chinese with stopwords
    let qNatural4k = "";
    for (let i = 0; qNatural4k.length < 4000; i += 1) {
      qNatural4k +=
        vocab[(i * 3) % vocab.length]! +
        String.fromCharCode(0x4e00 + ((i * 17) % 2500)) +
        stops[i % stops.length]!;
    }
    qNatural4k = qNatural4k.slice(0, 4000);

    // 3) 8,000-char natural Chinese with stopwords
    let qNatural8k = "";
    for (let i = 0; qNatural8k.length < 8000; i += 1) {
      qNatural8k +=
        vocab[(i * 5) % vocab.length]! +
        String.fromCharCode(0x4e00 + ((i * 19) % 2500)) +
        stops[i % stops.length]!;
    }
    qNatural8k = qNatural8k.slice(0, 8000);

    for (const [label, q] of [
      ["4k+surrogate", qSurrogate],
      ["4k-natural", qNatural4k],
      ["8k-natural", qNatural8k],
    ] as const) {
      for (const sort of ["relevance", "recent"] as const) {
        const t0 = performance.now();
        const res = await engine.sea.search({
          actor: AGENT_USER,
          viewerRealmId: rootRealm.id,
          query: q,
          sort,
        });
        const elapsedMs = performance.now() - t0;
        expect(elapsedMs, `${label} (${sort})`).toBeLessThan(1500);
        expect(res.termsTruncated, `${label} truncated (${sort})`).toBe(true);
        expect(formatSearchMarkdown(res), `${label} md (${sort})`).toContain(
          "long CJK query truncated",
        );
      }
    }

    // Normal multi-run natural Chinese query stays untruncated and accurate across both sorts
    for (const sort of ["relevance", "recent"] as const) {
      const normalRes = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "关于系统网关以及熔断阈值的监控告警或者不存在词",
        sort,
      });
      expect(normalRes.termsTruncated, `normal trunc (${sort})`).toBeUndefined();
      expect(normalRes.absentTerms, `normal absent (${sort})`).toEqual([
        "不存在词",
      ]);
      const matchedNames = (normalRes.matchedTerms ?? []).map((m) => m.term);
      expect(matchedNames, `normal matched (${sort})`).toContain("系统网关");
      expect(matchedNames, `normal matched (${sort})`).toContain("熔断阈值");
    }
  });

  it("R3-3 [P2-2]: Truthful absent wording reports 'absent in indexed text' in SearchResult.message and formatSearchMarkdown", async () => {
    const homeDir = makeTempDir("meru-v0102-r3-p2-absent-wording-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "R3P2AbsentWordingOrg",
      policy: "tree",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Quarterly report alpha",
      payload: {
        body: "Quarterly report covering alpha rollout.",
        sourceId: "rec_internal_only_999",
      },
    });

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "quarterly rec_internal_only_999",
    });
    expect(res.absentTerms).toEqual(["rec_internal_only_999"]);
    expect(res.message).toContain(
      "; absent in indexed text (use grep to check raw refs): rec_internal_only_999",
    );
    expect(res.message).not.toContain("absent in visible scope");

    const md = formatSearchMarkdown(res);
    expect(md).toContain(
      "absent in indexed text: `rec_internal_only_999`",
    );
    expect(md).not.toContain("· absent: ");
  });

  it("R3-4 [P2-3]: Overlapping 4x128-char CJK windows (covering up to 464 code points) catch spans past char 128 without boundary drops and record truncation past 464", async () => {
    expect(MAX_CJK_SPAN_SCANNED_CHARS).toBe(464);

    const homeDir = makeTempDir("meru-v0102-r3-p2-cjk-windows-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "R3P2CjkWindowsOrg",
      policy: "tree",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "网关保护参数",
      payload: {
        body: "线上网关配置了熔断阈值、灰度金丝雀以及网关限流保护。",
      },
    });

    // Generate unique CJK characters from U+5000.. that never collide with our target words
    const targetChars = new Set(Array.from("线上网关配置了熔断阈值灰度金丝雀以及限流保护参数"));
    const makeUniqueFiller = (count: number, startCode = 0x5000): string => {
      const out: string[] = [];
      let code = startCode;
      while (out.length < count) {
        const ch = String.fromCharCode(code);
        code += 1;
        if (!targetChars.has(ch)) out.push(ch);
      }
      return out.join("");
    };

    // 1) Opus 5.6 exact repro: 150 unique Han chars + "熔断阈值"
    const q150 = `${makeUniqueFiller(150, 0x5100)}熔断阈值`;
    for (const sort of ["relevance", "recent"] as const) {
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: q150,
        sort,
      });
      expect(res.matchedTerms, `q150 matched (${sort})`).toEqual([
        { term: "熔断阈值", docCount: 1 },
      ]);
      expect(res.termsTruncated, `q150 trunc (${sort})`).toBeUndefined();
    }

    // 2) Boundary-straddling span across index 128 (chars 126..130)
    const qBoundary = `${makeUniqueFiller(126, 0x5300)}灰度金丝雀${makeUniqueFiller(10, 0x5400)}`;
    const resBoundary = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: qBoundary,
    });
    expect(resBoundary.matchedTerms).toEqual([
      { term: "灰度金丝雀", docCount: 1 },
    ]);
    expect(resBoundary.termsTruncated).toBeUndefined();

    // 3) Span near upper edge of 4th window (char 450..453 <= 464)
    const q450 = `${makeUniqueFiller(450, 0x5500)}熔断阈值`;
    const res450 = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: q450,
    });
    expect(res450.matchedTerms).toEqual([{ term: "熔断阈值", docCount: 1 }]);
    expect(res450.termsTruncated).toBeUndefined();

    // 4) Run > 464 code points: span at char 10 matches, span at char 480 is NOT falsely absent, termsTruncated === true
    const q500 = `${makeUniqueFiller(10, 0x5800)}网关限流${makeUniqueFiller(466, 0x5900)}熔断阈值`;
    expect(Array.from(q500).length).toBe(484);
    const res500 = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: q500,
    });
    expect(res500.matchedTerms).toEqual([{ term: "网关限流", docCount: 1 }]);
    expect(res500.termsTruncated).toBe(true);
    expect((res500.absentTerms ?? []).some((t) => t.includes("熔断阈值"))).toBe(
      false,
    );
    expect(formatSearchMarkdown(res500)).toContain("long CJK query truncated");
  });

  it("R3-5 [P2-4]: Full URLs and scheme-stripped host/path queries match across '://' boundary while 'api/v1' still rejects 'prefix/api/v1' and 'prefix／api/v1'", async () => {
    const homeDir = makeTempDir("meru-v0102-r3-p2-url-boundary-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "R3P2UrlBoundaryOrg",
      policy: "tree",
    });
    const urlRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "External Merlin handbook",
      payload: {
        body: "Read https://docs.example.com/ext-merlin-guide before upgrading.",
      },
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Prefixed path routing note",
      payload: {
        body: "Legacy routes live under prefix/api/v1 and fullwidth prefix／api/v1.",
      },
    });

    for (const sort of ["relevance", "recent"] as const) {
      // 1) Full URL query matches cleanly as a single concept
      const fullUrlRes = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "https://docs.example.com/ext-merlin-guide",
        sort,
      });
      expect(fullUrlRes.items.map((i) => i.id), `fullUrl-${sort}`).toEqual([
        urlRec.id,
      ]);
      expect(fullUrlRes.matchedTerms, `fullUrl-matched-${sort}`).toEqual([
        { term: "https://docs.example.com/ext-merlin-guide", docCount: 1 },
      ]);
      expect(fullUrlRes.absentTerms, `fullUrl-absent-${sort}`).toBeUndefined();

      // 2) Scheme-stripped host/path query matches immediately after `://`
      const strippedUrlRes = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "docs.example.com/ext-merlin-guide",
        sort,
      });
      expect(
        strippedUrlRes.items.map((i) => i.id),
        `strippedUrl-${sort}`,
      ).toEqual([urlRec.id]);
      expect(strippedUrlRes.matchedTerms, `strippedUrl-matched-${sort}`).toEqual([
        { term: "docs.example.com/ext-merlin-guide", docCount: 1 },
      ]);
      expect(
        strippedUrlRes.absentTerms,
        `strippedUrl-absent-${sort}`,
      ).toBeUndefined();

      // 3) Relative `api/v1` MUST STILL NOT match `prefix/api/v1` or `prefix／api/v1`
      const prefixRes = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "api/v1",
        sort,
      });
      expect(prefixRes.items, `prefix-items-${sort}`).toEqual([]);
      expect(prefixRes.absentTerms, `prefix-absent-${sort}`).toEqual([
        "api/v1",
      ]);
    }
  });
});
