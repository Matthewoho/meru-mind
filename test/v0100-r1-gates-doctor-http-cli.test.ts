import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import * as sqliteVec from "sqlite-vec";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as publicExports from "../src/index.js";
import {
  buildWriteRecordPayload,
  computePayloadHash,
  computeRecordContentSha256,
  createBackupBundle,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  formatLosslessShellArg,
  migrateV18StoreOffline,
  MindError,
  runRealmDoctor,
  startMindServer,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve("dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBob: Actor = { id: "agent-bob", kind: "agent", family: "gemini" };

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
  env.MERU_MIND_ENABLE_VECTOR = "0";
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

async function mintCookieHeader(
  srvUrl: string,
  humanToken: string,
): Promise<string> {
  const mintResp = await fetch(`${srvUrl}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${humanToken}` },
  });
  expect(mintResp.status).toBe(200);
  const { path: authPath } = (await mintResp.json()) as { path: string };
  const authRes = await new Promise<{
    status: number;
    setCookie: string | string[] | undefined;
  }>((resolve, reject) => {
    const req = http.get(
      `${srvUrl}${authPath}`,
      {
        headers: {
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
        },
      },
      (res) => {
        res.resume();
        resolve({
          status: res.statusCode ?? 0,
          setCookie: res.headers["set-cookie"],
        });
      },
    );
    req.on("error", reject);
  });
  expect(authRes.status).toBe(302);
  const rawSetCookie = Array.isArray(authRes.setCookie)
    ? authRes.setCookie[0]
    : authRes.setCookie;
  expect(rawSetCookie).toBeTruthy();
  return rawSetCookie!.split(";")[0]!;
}

async function uploadPendingAttachment(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: Buffer;
}): Promise<{ uploadId: string; sha256: string }> {
  const sha256 = crypto
    .createHash("sha256")
    .update(params.content)
    .digest("hex");
  const initRes = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: params.content.byteLength,
      sha256,
    }),
  });
  expect(initRes.status).toBe(200);
  const ticket = (await initRes.json()) as {
    uploadId: string;
    method: string;
    uploadUrl: string;
    headers: Record<string, string>;
  };
  const putRes = await fetch(ticket.uploadUrl, {
    method: ticket.method,
    headers: ticket.headers,
    body: new Uint8Array(params.content),
  });
  expect(putRes.status).toBe(200);
  return { uploadId: ticket.uploadId, sha256 };
}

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

describe("v0.10.0 Cycle 1 R1 Blind-QA Remediation (B2: Gates, Doctor, HTTP & CLI)", () => {
  it("1. [B-P0-1] Everyday write --retires rejects rule targets for Cookie, Bearer human admin, and direct ledger while keeping hidden rules opaque NOT_FOUND", async () => {
    const homeDir = makeTempDir("meru-r1-b-p0-1-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    srv.engine.db.updateOrgPolicy(srv.orgId, "tree");
    const alpha = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: srv.orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: srv.orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    const alphaRule = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "rule",
      title: "Alpha rule must use rule governance",
      payload: buildWriteRecordPayload("Only rule governance can change rules."),
    });
    const betaRule = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "rule",
      title: "Hidden beta rule",
      payload: buildWriteRecordPayload("Invisible to alpha callers."),
    });

    const rootHumanTok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const alphaHumanTok = srv.createToken({
      actorId: "alpha-human",
      actorKind: "human",
      boundRealmId: alpha.id,
      writeScope: "subtree",
    });
    const alphaCookieHeader = await mintCookieHeader(
      srv.url,
      alphaHumanTok.token,
    );

    // 1a. Cookie-authenticated human POST /v1/write with retires:[alphaRule.id] -> 403
    const cookieRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Cookie: alphaCookieHeader,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "finding",
        retires: [alphaRule.id],
        title: "Cookie tries retiring rule",
        body: "Must be blocked.",
      }),
    });
    expect(cookieRes.status).toBe(403);
    expect(srv.engine.db.getRecord(alphaRule.id)?.status).toBe("active");

    // 1b. Bearer human POST /v1/write with retires:[alphaRule.id] -> 403
    const bearerRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "finding",
        retires: [alphaRule.id],
        title: "Bearer human tries retiring rule",
        body: "Must be blocked.",
      }),
    });
    expect(bearerRes.status).toBe(403);
    expect(srv.engine.db.getRecord(alphaRule.id)?.status).toBe("active");

    // 1c. Direct ledger.appendRecord throws ACCESS_DENIED with rule_retire_requires_governance
    let caught: unknown;
    try {
      await srv.engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        targetRealmId: alpha.id,
        kind: "finding",
        retiresIds: [alphaRule.id],
        title: "Direct ledger tries retiring rule",
        payload: buildWriteRecordPayload("Must reject."),
        writeScope: "subtree",
        orgRuleAdmin: true,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MindError);
    expect((caught as MindError).code).toBe("ACCESS_DENIED");
    expect((caught as MindError).details).toMatchObject({
      reason: "rule_retire_requires_governance",
      targetId: alphaRule.id,
    });
    expect(srv.engine.db.getRecord(alphaRule.id)?.status).toBe("active");
    void rootHumanTok;

    // 1d. Hidden sibling rule returns opaque 404 (not 403)
    const hiddenRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alphaHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/alpha",
        kind: "finding",
        retires: [betaRule.id],
        title: "Probe hidden rule",
        body: "Must be opaque 404.",
      }),
    });
    expect(hiddenRes.status).toBe(404);
  });

  it("2. [B-P0-2] Zero cross-realm/hidden successor leak on redacted/retracted or fallback non-active predecessors", async () => {
    const homeDir = makeTempDir("meru-r1-b-p0-2-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "P02LeakOrg",
      policy: "tree",
    });
    const alpha = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    const baseRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Base internal finding",
      payload: buildWriteRecordPayload("Public/internal finding."),
    });
    const secretSuccessor = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      supersedesId: baseRec.id,
      sensitivity: "secret",
      title: "Secret successor finding",
      payload: buildWriteRecordPayload("Secret successor."),
    });
    const hiddenBetaRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: beta.id,
      kind: "finding",
      title: "Hidden sibling beta successor",
      payload: buildWriteRecordPayload("Invisible to alpha viewers."),
    });

    // Redact baseRec so status='retracted' AND superseded_by_id=secretSuccessor.id
    eng.ledger.redact({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: baseRec.id,
      reason: "scrubbed",
    });

    // Caller attempts to supersede retracted baseRec -> MUST NOT leak secretSuccessor.id
    let redactedErr: unknown;
    try {
      await eng.ledger.appendRecord({
        actor: agentBob,
        viewerRealmId: alpha.id,
        kind: "finding",
        supersedesId: baseRec.id,
        title: "Attempt supersede retracted",
        payload: buildWriteRecordPayload("Must not leak successor."),
      });
    } catch (err) {
      redactedErr = err;
    }
    expect(redactedErr).toBeInstanceOf(MindError);
    expect((redactedErr as MindError).code).toBe("CONFLICT");
    expect((redactedErr as MindError).message).toBe(
      `Record "${baseRec.id}" is already retracted`,
    );
    expect((redactedErr as MindError).message).not.toContain(secretSuccessor.id);
    expect((redactedErr as MindError).message).not.toContain("supersededBy=");

    // Fallback non-redacted branch: simulate record in /alpha carrying a hidden /beta superseded_by_id
    const fallbackRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Fallback non-active predecessor",
      payload: buildWriteRecordPayload("Will have hidden cross-realm superseded_by_id."),
    });
    const rawDb = (
      eng.db as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).db;
    rawDb
      .prepare(`UPDATE records SET superseded_by_id = ? WHERE id = ?`)
      .run(hiddenBetaRec.id, fallbackRec.id);

    // /alpha caller cannot see /beta -> fallback CONFLICT omits supersededBy completely!
    let alphaFallbackErr: unknown;
    try {
      await eng.ledger.appendRecord({
        actor: agentBob,
        viewerRealmId: alpha.id,
        kind: "finding",
        supersedesId: fallbackRec.id,
        title: "Alpha hits fallback",
        payload: buildWriteRecordPayload("Must not leak hidden beta successor."),
      });
    } catch (err) {
      alphaFallbackErr = err;
    }
    expect(alphaFallbackErr).toBeInstanceOf(MindError);
    expect((alphaFallbackErr as MindError).code).toBe("CONFLICT");
    expect((alphaFallbackErr as MindError).message).not.toContain(
      hiddenBetaRec.id,
    );
    expect((alphaFallbackErr as MindError).message).not.toContain(
      "supersededBy=",
    );

    // Visible same-realm successor in /alpha IS returned in fallback branch
    const visibleAlphaRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Visible alpha successor",
      payload: buildWriteRecordPayload("Visible to alpha callers."),
    });
    rawDb
      .prepare(`UPDATE records SET superseded_by_id = ? WHERE id = ?`)
      .run(visibleAlphaRec.id, fallbackRec.id);
    let visibleFallbackErr: unknown;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        kind: "finding",
        supersedesId: fallbackRec.id,
        title: "Alpha hits fallback with visible successor",
        payload: buildWriteRecordPayload("Visible successor ok for alpha."),
      });
    } catch (err) {
      visibleFallbackErr = err;
    }
    expect(visibleFallbackErr).toBeInstanceOf(MindError);
    expect((visibleFallbackErr as MindError).code).toBe("CONFLICT");
    expect((visibleFallbackErr as MindError).message).toContain(
      visibleAlphaRec.id,
    );
  });

  it("3. [B-P1-1] Direct LedgerEngine.appendRecord enforces decision appliesWhen and receipt anchor invariants", async () => {
    const homeDir = makeTempDir("meru-r1-b-p1-1-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "P11DirectGatesOrg",
      policy: "open",
    });
    const svcObj = eng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      realmId: rootRealm.id,
      kind: "service",
      name: "billing",
    });
    const baseFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Baseline finding",
      payload: buildWriteRecordPayload("Anchor reference."),
    });

    // Missing appliesWhen on direct decision -> rejected
    await expect(
      eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "decision",
        title: "Direct decision without appliesWhen",
        payload: buildWriteRecordPayload("Must fail."),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "applies_when_required" },
    });

    // appliesWhen copying title -> rejected
    await expect(
      eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "decision",
        appliesWhen: "Direct decision copying title",
        title: "Direct decision copying title",
        payload: buildWriteRecordPayload("Must fail."),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "invalid_applies_when" },
    });

    // Non-decision passing appliesWhen -> rejected
    await expect(
      eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        appliesWhen: "Not allowed on findings",
        title: "Finding with appliesWhen",
        payload: buildWriteRecordPayload("Must fail."),
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // R2-P1-2: Public SDK appendRecord / appendRecordSync have ZERO bypass flag even if untyped callers pass allowLegacyWithoutAppliesWhen
    expect("INTERNAL_LEGACY_IMPORT_ALLOW_NULL_APPLIES_WHEN" in publicExports).toBe(
      false,
    );
    await expect(
      eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "decision",
        allowLegacyWithoutAppliesWhen: true,
        title: "Direct decision trying removed bypass flag",
        payload: buildWriteRecordPayload("Must still be rejected."),
      } as Parameters<typeof eng.ledger.appendRecord>[0]),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "applies_when_required" },
    });
    expect(() =>
      eng.ledger.appendRecordSync({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "decision",
        allowLegacyWithoutAppliesWhen: true,
        title: "Sync decision trying removed bypass flag",
        payload: buildWriteRecordPayload("Must still be rejected."),
      } as Parameters<typeof eng.ledger.appendRecordSync>[0]),
    ).toThrowError(/appliesWhen|applies_when|when/i);

    // Internal importer path CAN still ingest historical conditionless decisions via package-private Symbol
    const legacyBody1 = "Legacy migration fixture without appliesWhen.";
    const importedRes = eng.importer.ingestBatch({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      input: {
        items: [
          {
            sourceRef: "legacy:decisions/cond-less-1",
            target: "record",
            realmPath: "/",
            kind: "decision",
            title: "Imported legacy decision",
            body: legacyBody1,
            contentSha256: crypto
              .createHash("sha256")
              .update(legacyBody1, "utf8")
              .digest("hex"),
          },
        ],
      },
    });
    expect(importedRes.created).toBe(1);
    const importedDecId = importedRes.items[0]?.entryId;
    expect(importedDecId).toBeTruthy();
    const legacyDec = eng.db.getRecord(importedDecId!);
    expect(legacyDec?.kind).toBe("decision");
    expect(legacyDec?.appliesWhen ?? null).toBeNull();

    // Receipt without any anchor (or whitespace-only / bogus / non-thing / redacted / secret / hidden thingId) -> rejected
    const visibleThing = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "thing",
      title: "Visible legacy thing",
      payload: buildWriteRecordPayload("Valid legacy thing anchor."),
    });
    const redactedThing = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "thing",
      title: "Redacted legacy thing",
      payload: buildWriteRecordPayload("Will be redacted."),
    });
    eng.ledger.redact({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: redactedThing.id,
      reason: "scrubbed",
    });
    const secretThing = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "thing",
      sensitivity: "secret",
      title: "Secret legacy thing",
      payload: buildWriteRecordPayload("Secret thing."),
    });

    for (const badThingId of [
      "   ",
      "rec_does_not_exist_12345",
      baseFinding.id,
      redactedThing.id,
      secretThing.id,
    ]) {
      await expect(
        eng.ledger.appendRecord({
          actor: humanAlice,
          viewerRealmId: rootRealm.id,
          kind: "receipt",
          thingId: badThingId,
          title: `Unanchored receipt (${badThingId.trim() || "blank"})`,
          payload: buildWriteRecordPayload("Must fail."),
        }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { reason: "receipt_anchor_required" },
      });
    }

    // Hidden sibling-realm thingId in tree policy -> rejected with receipt_anchor_required (zero oracle)
    eng.db.updateOrgPolicy(rootRealm.orgId, "tree");
    const alpha = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "alpha-rcpt",
      name: "Alpha Receipt",
    });
    const beta = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "beta-rcpt",
      name: "Beta Receipt",
    });
    const betaThing = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "thing",
      title: "Hidden beta thing",
      payload: buildWriteRecordPayload("Invisible to alpha callers."),
    });
    await expect(
      eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        targetRealmId: alpha.id,
        kind: "receipt",
        thingId: betaThing.id,
        title: "Alpha receipt probing hidden beta thing",
        payload: buildWriteRecordPayload("Must fail with receipt_anchor_required."),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "receipt_anchor_required" },
    });
    eng.db.updateOrgPolicy(rootRealm.orgId, "open");

    // Receipt with refs / objectIds / resourceTags / valid visible thingId -> succeeds
    const rRef = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      refs: [baseFinding.id],
      title: "Receipt anchored by ref",
      payload: buildWriteRecordPayload("Anchored."),
    });
    const rObj = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      objectIds: [svcObj.id],
      title: "Receipt anchored by objectId",
      payload: buildWriteRecordPayload("Anchored."),
    });
    const rTag = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      resourceTags: ["service:billing"],
      title: "Receipt anchored by resourceTag",
      payload: buildWriteRecordPayload("Anchored."),
    });
    const rThing = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      thingId: visibleThing.id,
      title: "Receipt anchored by valid legacy thingId",
      payload: buildWriteRecordPayload("Anchored by real thing."),
    });
    expect(rRef.kind).toBe("receipt");
    expect(rObj.kind).toBe("receipt");
    expect(rTag.kind).toBe("receipt");
    expect(rThing.kind).toBe("receipt");
  });

  it("4. [B-P1-2] Semantic attachment retry binds normalized retires list and rejects mismatched retires with 409 CONFLICT", async () => {
    const homeDir = makeTempDir("meru-r1-b-p1-2-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    const targetA = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Retire target A",
      payload: buildWriteRecordPayload("Target A."),
    });
    const targetB = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Retire target B",
      payload: buildWriteRecordPayload("Target B."),
    });

    const bytes = Buffer.from("# Evidence\nSame attachment bytes.\n", "utf8");
    const idemKey = "r1-sem-retry-retires-key";

    const up1 = await uploadPendingAttachment({
      srvUrl: srv.url,
      token: tok.token,
      filename: "evidence.md",
      mime: "text/markdown",
      content: bytes,
    });
    const firstWrite = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Retiring A with evidence",
        body: "Retires targetA.",
        retires: [targetA.id],
        idempotencyKey: idemKey,
        attachments: [{ uploadId: up1.uploadId, caption: "Evidence report" }],
      }),
    });
    expect(firstWrite.status).toBe(200);
    const firstJson = (await firstWrite.json()) as { record: { id: string } };
    expect(srv.engine.db.getRecord(targetA.id)?.status).toBe("retired");
    expect(srv.engine.db.getRecord(targetB.id)?.status).toBe("active");

    // Semantic retry with fresh upload of identical bytes + SAME retires -> 200 idempotent replay
    const up2 = await uploadPendingAttachment({
      srvUrl: srv.url,
      token: tok.token,
      filename: "evidence.md",
      mime: "text/markdown",
      content: bytes,
    });
    const sameRetry = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Retiring A with evidence",
        body: "Retires targetA.",
        retires: [targetA.id],
        idempotencyKey: idemKey,
        attachments: [{ uploadId: up2.uploadId, caption: "Evidence report" }],
      }),
    });
    expect(sameRetry.status).toBe(200);
    const sameJson = (await sameRetry.json()) as { record: { id: string } };
    expect(sameJson.record.id).toBe(firstJson.record.id);

    // Semantic retry with fresh upload of identical bytes + DIFFERENT retires:[targetB.id] -> 409 CONFLICT
    const up3 = await uploadPendingAttachment({
      srvUrl: srv.url,
      token: tok.token,
      filename: "evidence.md",
      mime: "text/markdown",
      content: bytes,
    });
    const diffRetry = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Retiring A with evidence",
        body: "Retires targetA.",
        retires: [targetB.id],
        idempotencyKey: idemKey,
        attachments: [{ uploadId: up3.uploadId, caption: "Evidence report" }],
      }),
    });
    expect(diffRetry.status).toBe(409);
    expect(srv.engine.db.getRecord(targetB.id)?.status).toBe("active");

    // Semantic retry with fresh upload of identical bytes + OMITTED retires -> 409 CONFLICT
    const up4 = await uploadPendingAttachment({
      srvUrl: srv.url,
      token: tok.token,
      filename: "evidence.md",
      mime: "text/markdown",
      content: bytes,
    });
    const emptyRetry = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Retiring A with evidence",
        body: "Retires targetA.",
        idempotencyKey: idemKey,
        attachments: [{ uploadId: up4.uploadId, caption: "Evidence report" }],
      }),
    });
    expect(emptyRetry.status).toBe(409);
  });

  it("5. [B-P1-3 & B-P1-4] admin reclassify rejects thing, enforces/clears appliesWhen & receipt anchor, restores appliesWhen on undo, and recovers undo manifest after --undo-out failure", async () => {
    const homeDir = makeTempDir("meru-r1-reclassify-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "P13ReclassifyOrg",
      policy: "open",
    });
    const svc = eng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      realmId: rootRealm.id,
      kind: "service",
      name: "cache",
    });

    const thingRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "thing",
      title: "Thing record",
      payload: buildWriteRecordPayload("Thing."),
    });
    const unanchoredFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Unanchored finding",
      payload: buildWriteRecordPayload("Has no refs/objects/tags."),
    });
    const anchoredFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      objectIds: [svc.id],
      title: "Anchored cache policy finding",
      payload: buildWriteRecordPayload("Should be promoted to decision."),
    });

    const thingHash = computeRecordContentSha256(
      thingRec.title,
      thingRec.payload,
    );
    const unanchoredHash = computeRecordContentSha256(
      unanchoredFinding.title,
      unanchoredFinding.payload,
    );
    const anchoredHash = computeRecordContentSha256(
      anchoredFinding.title,
      anchoredFinding.payload,
    );

    // 5a. Reject thing as expectedKind and targetKind
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: thingRec.id,
            expectedKind: "thing",
            expectedContentHash: thingHash,
            targetKind: "finding",
            reason: "Must reject thing source",
          },
        ],
      }),
    ).toThrowError(/thing/i);

    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: anchoredFinding.id,
            expectedKind: "finding",
            expectedContentHash: anchoredHash,
            targetKind: "thing",
            reason: "Must reject thing target",
          },
        ],
      }),
    ).toThrowError(/thing/i);

    // 5b. Reject reclassify to receipt when record has zero anchors
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: unanchoredFinding.id,
            expectedKind: "finding",
            expectedContentHash: unanchoredHash,
            targetKind: "receipt",
            reason: "No anchor",
          },
        ],
      }),
    ).toThrowError(/anchor/i);
    expect(eng.db.getRecord(unanchoredFinding.id)?.kind).toBe("finding");

    // 5c. Reject reclassify to decision when appliesWhen is missing
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: anchoredFinding.id,
            expectedKind: "finding",
            expectedContentHash: anchoredHash,
            targetKind: "decision",
            reason: "Missing appliesWhen",
          },
        ],
      }),
    ).toThrowError(/appliesWhen/);
    expect(eng.db.getRecord(anchoredFinding.id)?.kind).toBe("finding");

    // 5d. Reclassify finding -> decision WITH appliesWhen succeeds atomically
    const toDec = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: anchoredFinding.id,
          expectedKind: "finding",
          expectedContentHash: anchoredHash,
          targetKind: "decision",
          appliesWhen: "When configuring Redis cache eviction",
          reason: "Promote to standing decision",
        },
      ],
    });
    expect(toDec.changedCount).toBe(1);
    expect(toDec.changes[0]).toMatchObject({
      fromKind: "finding",
      toKind: "decision",
      fromAppliesWhen: null,
      toAppliesWhen: "When configuring Redis cache eviction",
    });
    expect(eng.db.getRecord(anchoredFinding.id)?.kind).toBe("decision");
    expect(eng.db.getRecord(anchoredFinding.id)?.appliesWhen).toBe(
      "When configuring Redis cache eviction",
    );

    // 5e. Reclassify decision -> receipt clears appliesWhen cleanly and records previous appliesWhen in undoManifest
    const toReceipt = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: anchoredFinding.id,
          expectedKind: "decision",
          expectedContentHash: anchoredHash,
          targetKind: "receipt",
          reason: "Demote to execution receipt",
        },
      ],
    });
    expect(toReceipt.changes[0]).toMatchObject({
      fromKind: "decision",
      toKind: "receipt",
      fromAppliesWhen: "When configuring Redis cache eviction",
      toAppliesWhen: null,
    });
    expect(toReceipt.undoManifest[0]?.appliesWhen).toBe(
      "When configuring Redis cache eviction",
    );
    expect(eng.db.getRecord(anchoredFinding.id)?.kind).toBe("receipt");
    expect(eng.db.getRecord(anchoredFinding.id)?.appliesWhen ?? null).toBeNull();

    // 5f. Applying undoManifest restores BOTH kind='decision' AND appliesWhen!
    const undoRes = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: toReceipt.undoManifest,
    });
    expect(undoRes.changedCount).toBe(1);
    expect(eng.db.getRecord(anchoredFinding.id)?.kind).toBe("decision");
    expect(eng.db.getRecord(anchoredFinding.id)?.appliesWhen).toBe(
      "When configuring Redis cache eviction",
    );

    await eng.close();
    openEngines.pop();

    // 5g. CLI B-P1-4 undo recovery after unwritable --undo-out failure
    const workDir = makeTempDir("meru-r1-reclassify-cli-");
    const manifestPath = path.join(workDir, "reclassify.jsonl");
    const blockingDirAsUndoTarget = path.join(workDir, "existing-dir-blocks-rename");
    fs.mkdirSync(blockingDirAsUndoTarget, { recursive: true });
    const recoveredUndoPath = path.join(workDir, "recovered.undo.jsonl");

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        id: anchoredFinding.id,
        expectedKind: "decision",
        expectedContentHash: anchoredHash,
        targetKind: "finding",
        reason: "CLI recovery test",
      }) + "\n",
      "utf8",
    );

    // Run 1: --undo-out points to an existing directory -> atomic rename fails AFTER DB commit, cleaning up temp file
    const failedUndoCli = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      manifestPath,
      "--undo-out",
      blockingDirAsUndoTarget,
      "--as-human",
      "--json",
    ]);
    expect(failedUndoCli.exitCode).not.toBe(0);
    const leftoverTemps = fs
      .readdirSync(workDir)
      .filter((name) => name.endsWith(".tmp"));
    expect(leftoverTemps).toEqual([]);

    // Run 2: Replay the EXACT same manifest with a writable --undo-out -> idempotentReplay recovers stored undoManifest!
    const replayCli = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      manifestPath,
      "--undo-out",
      recoveredUndoPath,
      "--as-human",
      "--json",
    ]);
    expect(replayCli.exitCode, replayCli.stderr).toBe(0);
    const replayJson = JSON.parse(replayCli.stdout) as {
      idempotentReplay?: boolean;
      changedCount: number;
      undoManifest: Array<{ appliesWhen?: string }>;
    };
    expect(replayJson.idempotentReplay).toBe(true);
    expect(replayJson.changedCount).toBe(1);
    expect(replayJson.undoManifest[0]?.appliesWhen).toBe(
      "When configuring Redis cache eviction",
    );
    expect(fs.existsSync(recoveredUndoPath)).toBe(true);

    // Run 3: Apply the recovered undo manifest -> restores kind='decision' AND appliesWhen!
    const applyUndoCli = await runCli([
      "admin",
      "reclassify",
      "--home",
      homeDir,
      "--manifest",
      recoveredUndoPath,
      "--as-human",
      "--json",
    ]);
    expect(applyUndoCli.exitCode, applyUndoCli.stderr).toBe(0);

    const engCheck = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engCheck);
    expect(engCheck.db.getRecord(anchoredFinding.id)?.kind).toBe("decision");
    expect(engCheck.db.getRecord(anchoredFinding.id)?.appliesWhen).toBe(
      "When configuring Redis cache eviction",
    );
  });

  it("6. [B-P1-7, C2-P1-7, B-P2-3] Doctor dimension-aware vector coverage, zero hidden-object-link oracle on decision_on_inactive_object, and empty-string body_text exclusion", async () => {
    const homeDir = makeTempDir("meru-r1-doctor-");
    const eng = await createMindEngine({ homeDir, enableVector: true });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "R1DoctorOrg",
      policy: "tree",
    });
    const alpha = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    const alphaInactiveObj = eng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      realmId: alpha.id,
      kind: "service",
      name: "old-alpha",
    });
    eng.objects.setObjectState({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      objectId: alphaInactiveObj.id,
      state: "inactive",
      label: "retired",
    });
    const betaActiveObj = eng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: beta.id,
      realmId: beta.id,
      kind: "service",
      name: "active-beta",
    });

    // Decision 1: linked ONLY to alphaInactiveObj -> SHOULD be flagged
    const solelyInactiveDec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When inspecting old-alpha",
      title: "Decision solely on inactive alpha object",
      payload: buildWriteRecordPayload("Only linked to inactive."),
      objectIds: [alphaInactiveObj.id],
    });
    // Decision 2: linked to alphaInactiveObj AND hidden betaActiveObj -> MUST STILL be flagged for /alpha viewer
    // (zero cross-realm existence oracle), while root viewer (who sees active betaActiveObj) excludes it!
    const mixedHiddenDec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "decision",
      appliesWhen: "When inspecting mixed alpha-beta services",
      title: "Decision linked to inactive alpha and hidden active beta",
      payload: buildWriteRecordPayload("Also linked to active beta object."),
      objectIds: [alphaInactiveObj.id],
    });
    eng.db.insertEntryObject({
      orgId: org.id,
      entryId: mixedHiddenDec.id,
      objectId: betaActiveObj.id,
      createdAt: new Date().toISOString(),
    });

    // B-P2-3: Insert one attachment with body_text = "" (backfilled empty text file) and one with body_text = NULL
    const nowIso = new Date().toISOString();
    eng.db.insertEntryBlob({
      id: "att_empty_stamped",
      orgId: org.id,
      entryId: solelyInactiveDec.id,
      ordinal: 0,
      storageKey: "blobs/empty.md",
      filename: "empty.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 0,
      sha256: "e".repeat(64),
      companionText: "Empty markdown file already stamped",
      bodyText: "",
      createdBy: humanAlice.id,
      createdAt: nowIso,
      redactedAt: null,
      purgedAt: null,
    });
    eng.db.insertEntryBlob({
      id: "att_null_missing",
      orgId: org.id,
      entryId: solelyInactiveDec.id,
      ordinal: 1,
      storageKey: "blobs/unindexed.md",
      filename: "unindexed.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 12,
      sha256: "a".repeat(64),
      companionText: "Unindexed markdown file",
      bodyText: null,
      createdBy: humanAlice.id,
      createdAt: nowIso,
      redactedAt: null,
      purgedAt: null,
    });

    // B-P1-7: Insert 4-dim vectors under model "shared-model" for both records
    const vec4 = new Float32Array([0.5, 0.5, 0.5, 0.5]);
    eng.db.upsertVectorItem({
      itemId: solelyInactiveDec.id,
      sourceType: "record",
      orgId: org.id,
      realmId: alpha.id,
      status: "active",
      model: "shared-model",
      embedding: vec4,
    });
    eng.db.upsertVectorItem({
      itemId: mixedHiddenDec.id,
      sourceType: "record",
      orgId: org.id,
      realmId: alpha.id,
      status: "active",
      model: "shared-model",
      embedding: vec4,
    });

    const alphaTree = eng.sea.tree({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      includeObjects: true,
      depth: "all",
    });

    // Run Doctor scoped to /alpha with embedderDimensions=8 (wrong dims vs stored 4-dim vectors!)
    const reportMismatchDims = runRealmDoctor(alphaTree, undefined, undefined, {
      db: eng.db,
      realms: eng.db.listRealms(),
      mounts: eng.db.listMounts(),
      actor: humanAlice,
      viewerRealmId: alpha.id,
      visibleRealmIds: [alpha.id],
      visibleSeabedRealmIds: [alpha.id],
      embedderConfigured: true,
      embedderModel: "shared-model",
      embedderDimensions: 8,
      includeBackupFreshness: false,
    });

    // C2-P1-7 zero-oracle check: adding a hidden sibling object link in /beta MUST NOT suppress
    // /alpha viewer's warning; summary honestly states "linked solely to inactive visible object(s)"!
    expect(
      reportMismatchDims.sensing!.decisionOnInactiveObject
        .map((i) => i.decisionId)
        .sort(),
    ).toEqual([solelyInactiveDec.id, mixedHiddenDec.id].sort());
    const inactiveFinding = reportMismatchDims.findings.find(
      (f) => f.code === "decision_on_inactive_object",
    );
    expect(inactiveFinding?.summary).toContain(
      "linked solely to inactive visible object(s)",
    );

    // Root viewer (who CAN see both alphaInactiveObj and betaActiveObj) flags ONLY solelyInactiveDec!
    const rootTree = eng.sea.tree({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      includeObjects: true,
      depth: "all",
    });
    const reportRoot = runRealmDoctor(rootTree, undefined, undefined, {
      db: eng.db,
      realms: eng.db.listRealms(),
      mounts: eng.db.listMounts(),
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      visibleRealmIds: [rootRealm.id, alpha.id, beta.id],
      visibleSeabedRealmIds: [rootRealm.id, alpha.id, beta.id],
      includeBackupFreshness: false,
    });
    expect(
      reportRoot.sensing!.decisionOnInactiveObject.map((i) => i.decisionId),
    ).toEqual([solelyInactiveDec.id]);

    // B-P2-3 check: ONLY the NULL attachment is counted (1, NOT 2!)
    expect(
      reportMismatchDims.sensing!.indexCoverageGaps.attachmentsMissingBodyText,
    ).toBe(1);

    // B-P1-7 check: 4-dim vectors under same model name are NOT counted as indexed when active dims=8!
    expect(reportMismatchDims.sensing!.indexCoverageGaps.vectorEligible).toBe(2);
    expect(reportMismatchDims.sensing!.indexCoverageGaps.vectorIndexed).toBe(0);
    expect(reportMismatchDims.sensing!.indexCoverageGaps.vectorUnindexed).toBe(2);

    // When embedderDimensions=4 matches stored vectors, both are counted as validly indexed!
    const reportMatchDims = runRealmDoctor(alphaTree, undefined, undefined, {
      db: eng.db,
      realms: eng.db.listRealms(),
      mounts: eng.db.listMounts(),
      actor: humanAlice,
      viewerRealmId: alpha.id,
      visibleRealmIds: [alpha.id],
      visibleSeabedRealmIds: [alpha.id],
      embedderConfigured: true,
      embedderModel: "shared-model",
      embedderDimensions: 4,
      includeBackupFreshness: false,
    });
    expect(reportMatchDims.sensing!.indexCoverageGaps.vectorIndexed).toBe(2);
    expect(reportMatchDims.sensing!.indexCoverageGaps.vectorUnindexed).toBe(0);
  });

  it("7. [B-P2-4] Lifecycle retry hints preserve --when, receipt anchor, and independent --retires targets", async () => {
    const homeDir = makeTempDir("meru-r1-retry-hints-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "P24RetryHintsOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const decV1 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When tuning TLS ciphers",
      title: "TLS policy v1",
      payload: buildWriteRecordPayload("v1"),
    });
    const decV2 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "When tuning TLS ciphers",
      supersedesId: decV1.id,
      title: "TLS policy v2",
      payload: buildWriteRecordPayload("v2"),
    });
    const otherActive = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Independent active finding",
      payload: buildWriteRecordPayload("Other target."),
    });

    // 7a. Stale retirement with kind=decision preserves --when and independent --retires
    let decStaleRetireErr: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "decision",
        appliesWhen: "When rotating ingress certs",
        retiresIds: [decV1.id, otherActive.id],
        title: "New ingress policy",
        payload: buildWriteRecordPayload("Retires stale decV1 + otherActive."),
      });
    } catch (err) {
      decStaleRetireErr = err as MindError;
    }
    expect(decStaleRetireErr?.code).toBe("CONFLICT");
    const decTry = String(decStaleRetireErr?.details?.try ?? "");
    expect(decTry).toContain("--when 'When rotating ingress certs'");
    expect(decTry).toContain(`--retires ${decV2.id}`);
    expect(decTry).toContain(`--retires ${otherActive.id}`);

    // 7b. Stale retirement with kind=receipt preserves --because anchor and --retires head
    let receiptStaleRetireErr: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "receipt",
        refs: [otherActive.id],
        retiresIds: [decV1.id],
        title: "Cleanup receipt",
        payload: buildWriteRecordPayload("Retiring stale decV1."),
      });
    } catch (err) {
      receiptStaleRetireErr = err as MindError;
    }
    expect(receiptStaleRetireErr?.code).toBe("CONFLICT");
    const recTry = String(receiptStaleRetireErr?.details?.try ?? "");
    expect(recTry).toContain(`--because ${otherActive.id}`);
    expect(recTry).toContain(`--retires ${decV2.id}`);

    // 7c. Contagion supersede (finding superseding active decision) preserves independent --retires in BOTH alternatives!
    let contagionErr: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "finding",
        supersedesId: decV2.id,
        retiresIds: [otherActive.id],
        title: "Finding accidentally superseding decision while retiring otherActive",
        payload: buildWriteRecordPayload("Must preserve independent --retires."),
      });
    } catch (err) {
      contagionErr = err as MindError;
    }
    expect(contagionErr?.code).toBe("INVALID_INPUT");
    const contagionTry = String(contagionErr?.details?.try ?? "");
    const parts = contagionTry.split(" | ");
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain(`--retires ${otherActive.id}`);
    expect(parts[1]).toContain(`--retires ${otherActive.id}`);
  });

  it("8. [B-P1-9 & A-P0-1] admin restore-verify --home never migrates a v18 store, skips when daemon is running, and local admin backup --bundle rejects destinations inside homeDir", async () => {
    const workDir = makeTempDir("meru-r1-restore-verify-guard-");
    const srcHome = path.join(workDir, "src-home");
    const v18Home = path.join(workDir, "v18-home");
    const bundleDir = path.join(workDir, "snap.mmb");

    // Seed valid v19 source store and create a verified bundle
    const srcEng = await createMindEngine({ homeDir: srcHome, enableVector: false });
    openEngines.push(srcEng);
    srcEng.ledger.createOrg({ name: "RestoreVerifyOrg", policy: "open" });
    createBackupBundle({ db: srcEng.db, homeDir: srcHome, destDir: bundleDir });
    await srcEng.close();
    openEngines.pop();

    // Create a second store downgraded to schema v18
    const v18Eng = await createMindEngine({ homeDir: v18Home, enableVector: false });
    openEngines.push(v18Eng);
    v18Eng.ledger.createOrg({ name: "V18StoreOrg", policy: "open" });
    await v18Eng.close();
    openEngines.pop();
    const rawV18 = new DatabaseSync(path.join(v18Home, "mind.sqlite"));
    rawV18.exec(`DELETE FROM schema_migrations WHERE version > 18;`);
    rawV18.exec(`DELETE FROM meta WHERE key = 'last_restore_verified_at';`);
    rawV18.close();

    // 8a. CLI admin restore-verify --home <v18Home> MUST succeed WITHOUT migrating v18Home!
    const v18Verify = await runCli([
      "--home",
      v18Home,
      "admin",
      "restore-verify",
      "--bundle",
      bundleDir,
      "--json",
    ]);
    expect(v18Verify.exitCode, v18Verify.stderr).toBe(0);
    const v18Json = JSON.parse(v18Verify.stdout) as {
      verified: boolean;
      metaRecorded?: boolean;
      metaSkipReason?: string;
      storeSchemaVersion?: number;
    };
    expect(v18Json.verified).toBe(true);
    expect(v18Json.metaRecorded).toBe(false);
    expect(v18Json.metaSkipReason).toBe("schema_version_mismatch");
    expect(v18Json.storeSchemaVersion).toBe(18);

    // Inspect v18Home directly: schema_migrations MUST still be v18 and meta untouched!
    const checkV18 = new DatabaseSync(path.join(v18Home, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const maxRow = checkV18
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(maxRow.v).toBe(18);
      const metaRow = checkV18
        .prepare(`SELECT value FROM meta WHERE key = 'last_restore_verified_at'`)
        .get();
      expect(metaRow).toBeUndefined();
    } finally {
      checkV18.close();
    }

    // 8b. When a live daemon holds serve.lock on srcHome, restore-verify skips meta write cleanly
    const srv = await startMindServer({
      homeDir: srcHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const runningVerify = await runCli([
      "--home",
      srcHome,
      "admin",
      "restore-verify",
      "--bundle",
      bundleDir,
      "--json",
    ]);
    expect(runningVerify.exitCode, runningVerify.stderr).toBe(0);
    const runningJson = JSON.parse(runningVerify.stdout) as {
      verified: boolean;
      metaRecorded?: boolean;
      metaSkipReason?: string;
    };
    expect(runningJson.verified).toBe(true);
    expect(runningJson.metaRecorded).toBe(false);
    expect(runningJson.metaSkipReason).toBe("daemon_running");

    await srv.close();
    openServers.pop();

    // 8c. Offline restore-verify against matching v19 srcHome records meta accurately!
    const offlineVerify = await runCli([
      "--home",
      srcHome,
      "admin",
      "restore-verify",
      "--bundle",
      bundleDir,
      "--json",
    ]);
    expect(offlineVerify.exitCode, offlineVerify.stderr).toBe(0);
    const offlineJson = JSON.parse(offlineVerify.stdout) as {
      verified: boolean;
      verifiedAt: string;
      metaRecorded?: boolean;
    };
    expect(offlineJson.verified).toBe(true);
    expect(offlineJson.metaRecorded).toBe(true);
    const checkV19 = new DatabaseSync(path.join(srcHome, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const maxRow = checkV19
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(maxRow.v).toBe(CURRENT_SCHEMA_VERSION);
      const metaRow = checkV19
        .prepare(`SELECT value FROM meta WHERE key = 'last_restore_verified_at'`)
        .get() as { value: string } | undefined;
      expect(metaRow?.value).toBe(offlineJson.verifiedAt);
    } finally {
      checkV19.close();
    }

    // 8d. A-P0-1 CLI bundle guard: reject --out inside or equal to homeDir, and reject self-overwrite mind.sqlite
    const insideBundle = await runCli([
      "--home",
      srcHome,
      "admin",
      "backup",
      "--out",
      path.join(srcHome, "backups", "recursive.mmb"),
      "--bundle",
      "--json",
    ]);
    expect(insideBundle.exitCode).not.toBe(0);
    expect(insideBundle.stderr || insideBundle.stdout).toContain("invalid_input");

    const sameDirBundle = await runCli([
      "--home",
      srcHome,
      "admin",
      "backup",
      "--out",
      srcHome,
      "--bundle",
      "--json",
    ]);
    expect(sameDirBundle.exitCode).not.toBe(0);

    const selfSqlite = await runCli([
      "--home",
      srcHome,
      "admin",
      "backup",
      "--out",
      path.join(srcHome, "mind.sqlite"),
      "--json",
    ]);
    expect(selfSqlite.exitCode).not.toBe(0);
    expect(selfSqlite.stderr || selfSqlite.stdout).toContain("invalid_input");
  });

  it("9. [A-P2-4] HTTP POST /v1/admin/backup/verify-complete enforces root-admin Bearer auth, validates fields, updates meta & clears Doctor staleness", async () => {
    const homeDir = makeTempDir("meru-r1-verify-complete-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const subRealm = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: srv.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const rootAdminTok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const subHumanTok = srv.createToken({
      actorId: "ops-human",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: subRealm.id,
      writeScope: "subtree",
    });
    const agentTok = srv.createToken({
      actorId: agentBob.id,
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const cookieHeader = await mintCookieHeader(srv.url, rootAdminTok.token);

    const nowIso = new Date().toISOString();
    const validSha = "a1b2c3d4".repeat(8);

    // Initially Doctor reports backup_freshness with restoreVerifyStale=true
    const docBefore = await fetch(`${srv.url}/v1/admin/doctor`, {
      headers: { Authorization: `Bearer ${rootAdminTok.token}` },
    });
    expect(docBefore.status).toBe(200);
    const docBeforeJson = (await docBefore.json()) as {
      sensing?: { backupFreshness?: { restoreVerifyStale: boolean } };
    };
    expect(docBeforeJson.sensing?.backupFreshness?.restoreVerifyStale).toBe(true);

    // Reject agent Bearer (403), realm-scoped human Bearer (403), and Cookie session (403)
    for (const headers of [
      {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      {
        Authorization: `Bearer ${subHumanTok.token}`,
        "Content-Type": "application/json",
      },
      {
        Cookie: cookieHeader,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
    ] as Array<Record<string, string>>) {
      const denied = await fetch(`${srv.url}/v1/admin/backup/verify-complete`, {
        method: "POST",
        headers,
        body: JSON.stringify({ verifiedAt: nowIso }),
      });
      expect(denied.status).toBe(403);
    }

    // Reject invalid bodies (bare date, malformed sha, empty bundleId)
    for (const badBody of [
      { verifiedAt: "2026-12-22" },
      { verifiedAt: "not-a-timestamp" },
      { verifiedAt: nowIso, bundleSha256: "short-hex" },
      { verifiedAt: nowIso, bundleId: "   " },
    ]) {
      const badRes = await fetch(`${srv.url}/v1/admin/backup/verify-complete`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rootAdminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }

    // Valid root-admin Bearer POST succeeds and clears Doctor restoreVerifyStale
    const okRes = await fetch(`${srv.url}/v1/admin/backup/verify-complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        verifiedAt: nowIso,
        bundleId: "mind-auto-20261222T171210Z.mmb",
        bundleSha256: validSha.toUpperCase(),
      }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      recorded: boolean;
      ignoredStale: boolean;
      lastRestoreVerifiedAt: string;
      bundleSha256: string | null;
      bundleId: string | null;
    };
    expect(okJson).toEqual({
      ok: true,
      recorded: true,
      ignoredStale: false,
      lastRestoreVerifiedAt: nowIso,
      bundleSha256: validSha,
      bundleId: "mind-auto-20261222T171210Z.mmb",
    });
    expect(srv.engine.db.getMeta("last_restore_verified_at")).toBe(nowIso);
    expect(srv.engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(
      validSha,
    );

    // R2-P2-2: Delayed older timestamp is ignored monotonically (never rolls back timestamp or digest)
    const olderIso = new Date(Date.parse(nowIso) - 30_000).toISOString();
    const staleRes = await fetch(`${srv.url}/v1/admin/backup/verify-complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        verifiedAt: olderIso,
        bundleId: "stale-bundle.mmb",
        bundleSha256: "f".repeat(64),
      }),
    });
    expect(staleRes.status).toBe(200);
    expect(await staleRes.json()).toEqual({
      ok: true,
      recorded: false,
      ignoredStale: true,
      lastRestoreVerifiedAt: nowIso,
      bundleId: "mind-auto-20261222T171210Z.mmb",
      bundleSha256: validSha,
    });
    expect(srv.engine.db.getMeta("last_restore_verified_at")).toBe(nowIso);
    expect(srv.engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(
      validSha,
    );

    // R2-P2-2: Newer completion WITHOUT bundleSha256 clears the old digest atomically (zero stale pairing)
    const newerIso = new Date(Date.parse(nowIso) + 30_000).toISOString();
    const noShaRes = await fetch(`${srv.url}/v1/admin/backup/verify-complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        verifiedAt: newerIso,
        bundleId: "mind-auto-no-sha.mmb",
      }),
    });
    expect(noShaRes.status).toBe(200);
    expect(await noShaRes.json()).toEqual({
      ok: true,
      recorded: true,
      ignoredStale: false,
      lastRestoreVerifiedAt: newerIso,
      bundleId: "mind-auto-no-sha.mmb",
      bundleSha256: null,
    });
    expect(srv.engine.db.getMeta("last_restore_verified_at")).toBe(newerIso);
    expect(
      srv.engine.db.getMeta("last_restore_verified_bundle_sha256"),
    ).toBeNull();

    const docAfter = await fetch(`${srv.url}/v1/admin/doctor`, {
      headers: { Authorization: `Bearer ${rootAdminTok.token}` },
    });
    expect(docAfter.status).toBe(200);
    const docAfterJson = (await docAfter.json()) as {
      sensing?: {
        backupFreshness?: {
          restoreVerifyStale: boolean;
          lastRestoreVerifiedAt: string | null;
        };
      };
    };
    expect(docAfterJson.sensing?.backupFreshness?.restoreVerifyStale).toBe(false);
    expect(docAfterJson.sensing?.backupFreshness?.lastRestoreVerifiedAt).toBe(
      newerIso,
    );
  });

  it("10. [A-P1-13 & B-P2-7] Background vec_pending worker stops on terminal items, POST /v1/admin/sync-embeddings supports retryFailed, and local & remote CLI enforce 1..512 batch-size + --retry-failed", async () => {
    const homeDir = makeTempDir("meru-r1-vec-worker-cli-");
    let failMode = true;
    let embedCalls = 0;

    const toggleEmbedder: EmbedderPort = {
      configured: true,
      modelId: "toggle-embed-v1",
      dimensions: 4,
      async embed(_text: string): Promise<Float32Array | null> {
        embedCalls += 1;
        if (failMode) return null;
        return new Float32Array([0.5, 0.5, 0.5, 0.5]);
      },
    };

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: toggleEmbedder,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const rootAdminTok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    const rec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Terminal embedding item",
      payload: buildWriteRecordPayload("Will fail 3 times then recover."),
    });

    // Force the pending row into terminal state (attempts=3) directly via sync-embeddings calls
    const rawDb = (
      srv.engine.db as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).db;
    // Wait briefly for initial background tick triggered by onChangeCommitted
    await new Promise((r) => setTimeout(r, 150));
    rawDb
      .prepare(
        `UPDATE vec_pending SET attempts = 3, retry_after = NULL, last_error = 'terminal test' WHERE item_id = ?`,
      )
      .run(rec.id);

    // Run one explicit sync tick -> observes retryableRemaining=0, terminalFailed=1
    const preRetry = await fetch(`${srv.url}/v1/admin/sync-embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(preRetry.status).toBe(200);
    const preRetryJson = (await preRetry.json()) as {
      remaining: number;
      retryableRemaining: number;
      terminalFailed: number;
    };
    expect(preRetryJson.remaining).toBe(1);
    expect(preRetryJson.retryableRemaining).toBe(0);
    expect(preRetryJson.terminalFailed).toBe(1);

    // Confirm background worker does NOT spin on terminal items!
    const callsAfterTerminal = embedCalls;
    await new Promise((r) => setTimeout(r, 400));
    expect(embedCalls).toBe(callsAfterTerminal);

    // Reject non-boolean retryFailed -> 400
    const badRetryFlag = await fetch(`${srv.url}/v1/admin/sync-embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ retryFailed: "yes" }),
    });
    expect(badRetryFlag.status).toBe(400);

    // B-P2-7: Remote CLI rejects --batch-size 513
    const remoteOverMax = await runCli(
      ["admin", "sync-embeddings", "--batch-size", "513", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(remoteOverMax.exitCode).not.toBe(0);
    expect(remoteOverMax.stderr || remoteOverMax.stdout).toContain(
      "invalid_input",
    );

    // Flip embedder to healthy and recover terminal item via remote CLI --retry-failed!
    failMode = false;
    const remoteRetryCli = await runCli(
      ["admin", "sync-embeddings", "--retry-failed", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(remoteRetryCli.exitCode, remoteRetryCli.stderr).toBe(0);
    const remoteRetryJson = JSON.parse(remoteRetryCli.stdout) as {
      indexed: number;
      remaining: number;
      terminalFailed: number;
    };
    expect(remoteRetryJson.indexed).toBe(1);
    expect(remoteRetryJson.remaining).toBe(0);
    expect(remoteRetryJson.terminalFailed).toBe(0);

    await srv.close();
    openServers.pop();

    // B-P2-7: Local CLI rejects --batch-size 513 and accepts --retry-failed!
    const localOverMax = await runCli([
      "--home",
      homeDir,
      "admin",
      "sync-embeddings",
      "--batch-size",
      "513",
      "--json",
    ]);
    expect(localOverMax.exitCode).not.toBe(0);
    expect(localOverMax.stderr || localOverMax.stdout).toContain("invalid_input");

    const localRetryOk = await runCli([
      "--home",
      homeDir,
      "admin",
      "sync-embeddings",
      "--batch-size",
      "64",
      "--retry-failed",
      "--json",
    ]);
    expect(localRetryOk.exitCode, localRetryOk.stderr).toBe(0);
  });

  it("11. [R2-P0-3] Redacted, retracted, secret, and cross-realm successor/retirer IDs never leak in previewRuleAdd, appendRecord, or --retires conflicts", async () => {
    const homeDir = makeTempDir("meru-r2-p0-3-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "R2P03FailClosedOrg",
      policy: "tree",
    });
    const alpha = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const beta = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    // 11a. previewRuleAdd: superseded rule whose successor was REDACTED must NOT leak redacted successor ID
    const ruleV1 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "rule",
      title: "Rule v1",
      payload: buildWriteRecordPayload("Initial alpha rule."),
    });
    const ruleV2 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      targetRealmId: alpha.id,
      kind: "rule",
      supersedesId: ruleV1.id,
      title: "Rule v2 (will be redacted)",
      payload: buildWriteRecordPayload("Replacement rule to be redacted."),
    });
    eng.ledger.redact({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: ruleV2.id,
      reason: "redacted successor",
    });
    let previewErr: MindError | undefined;
    try {
      eng.ledger.previewAddRule({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        targetRealmId: alpha.id,
        title: "Rule v3",
        body: "Should conflict without leaking redacted ruleV2.",
        supersedesIds: [ruleV1.id],
      });
    } catch (err) {
      previewErr = err as MindError;
    }
    expect(previewErr).toBeInstanceOf(MindError);
    expect(previewErr?.code).toBe("CONFLICT");
    expect(previewErr?.message).not.toContain(ruleV2.id);
    expect(previewErr?.message).not.toContain("supersededBy=");

    // 11b. appendRecord fallback branch: redacted successor ID must NOT leak
    const fallbackRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Fallback record with redacted successor",
      payload: buildWriteRecordPayload("Has dangling redacted superseded_by_id."),
    });
    const redactedSucc = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Redacted successor",
      payload: buildWriteRecordPayload("Will be redacted."),
    });
    eng.ledger.redact({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: redactedSucc.id,
      reason: "scrubbed",
    });
    const rawDb = (
      eng.db as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).db;
    rawDb
      .prepare(`UPDATE records SET superseded_by_id = ? WHERE id = ?`)
      .run(redactedSucc.id, fallbackRec.id);
    let fallbackErr: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        kind: "finding",
        supersedesId: fallbackRec.id,
        title: "Supersede fallback",
        payload: buildWriteRecordPayload("Must not leak redactedSucc."),
      });
    } catch (err) {
      fallbackErr = err as MindError;
    }
    expect(fallbackErr?.code).toBe("CONFLICT");
    expect(fallbackErr?.message).not.toContain(redactedSucc.id);
    expect(fallbackErr?.message).not.toContain("supersededBy=");

    // 11c. retired record whose retirer was REDACTED: neither --supersedes nor --retires may leak redacted retirer ID
    const targetRetired = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      title: "Target retired by soon-to-be-redacted record",
      payload: buildWriteRecordPayload("Target."),
    });
    const retirerRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alpha.id,
      kind: "finding",
      retiresIds: [targetRetired.id],
      title: "Retirer record",
      payload: buildWriteRecordPayload("Retires targetRetired."),
    });
    // First confirm visible active retirer IS returned before redaction
    let visibleRetireErr: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        kind: "finding",
        retiresIds: [targetRetired.id],
        title: "Duplicate retire while retirer active",
        payload: buildWriteRecordPayload("Visible retirer expected."),
      });
    } catch (err) {
      visibleRetireErr = err as MindError;
    }
    expect(visibleRetireErr?.code).toBe("CONFLICT");
    expect(visibleRetireErr?.details?.retiredById).toBe(retirerRec.id);

    // Now redact retirerRec -> both --supersedes AND --retires must omit retiredBy / retiredById!
    eng.ledger.redact({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: retirerRec.id,
      reason: "scrubbed retirer",
    });
    for (const op of ["supersedes", "retires"] as const) {
      let errCaught: MindError | undefined;
      try {
        await eng.ledger.appendRecord({
          actor: humanAlice,
          viewerRealmId: alpha.id,
          kind: "finding",
          ...(op === "supersedes"
            ? { supersedesId: targetRetired.id }
            : { retiresIds: [targetRetired.id] }),
          title: `Try ${op} on retired target with redacted retirer`,
          payload: buildWriteRecordPayload("Must not leak redacted retirer."),
        });
      } catch (err) {
        errCaught = err as MindError;
      }
      expect(errCaught?.code).toBe("CONFLICT");
      expect(errCaught?.message).not.toContain(retirerRec.id);
      expect(errCaught?.message).not.toContain("retiredBy=");
      expect(errCaught?.details?.retiredById).toBeUndefined();
    }

    // 11d. Cross-realm hidden retirer ID also never leaks
    const betaRetirer = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: beta.id,
      targetRealmId: beta.id,
      kind: "finding",
      title: "Hidden beta retirer",
      payload: buildWriteRecordPayload("Invisible to alpha."),
    });
    rawDb
      .prepare(`UPDATE records SET retired_by_id = ? WHERE id = ?`)
      .run(betaRetirer.id, targetRetired.id);
    let crossRealmErr: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: alpha.id,
        kind: "finding",
        retiresIds: [targetRetired.id],
        title: "Probe hidden beta retirer",
        payload: buildWriteRecordPayload("Must not leak betaRetirer."),
      });
    } catch (err) {
      crossRealmErr = err as MindError;
    }
    expect(crossRealmErr?.code).toBe("CONFLICT");
    expect(crossRealmErr?.message).not.toContain(betaRetirer.id);
    expect(crossRealmErr?.details?.retiredById).toBeUndefined();
  });

  it("12. [R2-P1-3] Reordered and duplicated --retires [B, A, B] replays automatic idempotency cleanly", async () => {
    const homeDir = makeTempDir("meru-r2-p1-3-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    const targetA = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Auto-idem retire target A",
      payload: buildWriteRecordPayload("A"),
    });
    const targetB = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Auto-idem retire target B",
      payload: buildWriteRecordPayload("B"),
    });

    const fixedOccurredAt = "2026-12-22T18:00:00.000Z";
    const first = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Retire A and B together",
        body: "Both findings superseded by decommissioning.",
        retires: [targetA.id, targetB.id],
        occurredAt: fixedOccurredAt,
      }),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { record: { id: string } };

    // Replay with REORDERED + DUPLICATED retires and NO explicit idempotencyKey -> automatic idempotent hit!
    const second = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Retire A and B together",
        body: "Both findings superseded by decommissioning.",
        retires: [targetB.id, targetA.id, targetB.id],
        occurredAt: fixedOccurredAt,
      }),
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as { record: { id: string } };
    expect(secondJson.record.id).toBe(firstJson.record.id);
    expect(srv.engine.db.getRecord(targetA.id)?.status).toBe("retired");
    expect(srv.engine.db.getRecord(targetB.id)?.status).toBe("retired");
  });

  it("13. [R2-P1-11] Manual POST /v1/admin/sync-embeddings schedules deferred background worker wake-up after transient outage", async () => {
    const homeDir = makeTempDir("meru-r2-p1-11-");
    let failMode = true;
    const toggleEmbedder: EmbedderPort = {
      configured: true,
      modelId: "r2-p1-11-embed",
      dimensions: 4,
      async embed(_text: string): Promise<Float32Array | null> {
        if (failMode) {
          throw new Error("ECONNREFUSED transient embedder outage");
        }
        return new Float32Array([0.5, 0.5, 0.5, 0.5]);
      },
    };

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: toggleEmbedder,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const rootAdminTok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    const rec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Manual retry wakes worker",
      payload: buildWriteRecordPayload("Must be drained by deferred worker after manual retry."),
    });
    await new Promise((r) => setTimeout(r, 150));

    // Park item in terminal failed state (attempts=3) and run one sync so worker stops cleanly
    const rawDb = (
      srv.engine.db as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).db;
    rawDb
      .prepare(
        `UPDATE vec_pending SET attempts = 3, retry_after = NULL, last_error = 'terminal' WHERE item_id = ?`,
      )
      .run(rec.id);

    const terminalRes = await fetch(`${srv.url}/v1/admin/sync-embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootAdminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(terminalRes.status).toBe(200);
    const terminalJson = (await terminalRes.json()) as {
      retryableRemaining: number;
      terminalFailed: number;
    };
    expect(terminalJson.retryableRemaining).toBe(0);
    expect(terminalJson.terminalFailed).toBe(1);

    // Intercept setTimeout during manual --retry-failed to verify a deferred worker timer is scheduled
    // AND execute that exact scheduled callback after recovery (without waiting 15s in CI).
    const origSetTimeout = globalThis.setTimeout;
    const capturedWorkerTimers: Array<{ fn: () => void; delay: number }> = [];
    const wrappedSetTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number" && delay >= 4_000 && args.length === 0) {
        capturedWorkerTimers.push({ fn: fn as () => void, delay });
      }
      return origSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout;
    globalThis.setTimeout = wrappedSetTimeout;
    try {
      // Trigger manual retryFailed while embedder is STILL transiently down
      const manualRes = await fetch(`${srv.url}/v1/admin/sync-embeddings`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rootAdminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ retryFailed: true }),
      });
      expect(manualRes.status).toBe(200);
      const manualJson = (await manualRes.json()) as {
        failed: number;
        indexed: number;
        retryableRemaining: number;
        nextRetryAt: string | null;
      };
      expect(manualJson.failed).toBe(1);
      expect(manualJson.indexed).toBe(0);
      expect(manualJson.retryableRemaining).toBe(1);
      expect(manualJson.nextRetryAt).toBeTruthy();
      expect(capturedWorkerTimers.length).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // Flip embedder healthy, make retry_after due, and fire the EXACT deferred worker callback scheduled by manual sync!
    failMode = false;
    rawDb
      .prepare(`UPDATE vec_pending SET retry_after = ? WHERE item_id = ?`)
      .run(new Date(Date.now() - 1_000).toISOString(), rec.id);
    capturedWorkerTimers[capturedWorkerTimers.length - 1]!.fn();

    // Poll briefly for background worker drain to finish (zero new DB writes!)
    const deadline = Date.now() + 3_000;
    while (
      Date.now() < deadline &&
      srv.engine.db.countPendingVectors() > 0
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(srv.engine.db.countPendingVectors()).toBe(0);
  });

  it("14. [R2-P1-13 & R2-P1-14] Reclassify verifies batch-receipt inverse undo for legacy conditionless decisions, blocks invalidated replays, and scans appliesWhen for secrets", async () => {
    const homeDir = makeTempDir("meru-r2-p1-13-14-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "R2ReclassifyOrg",
      policy: "open",
    });

    // Seed a legacy conditionless decision via importer
    const legacyDecBody = "Predates v0.10.0 appliesWhen gate.";
    const imp = eng.importer.ingestBatch({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      input: {
        items: [
          {
            sourceRef: "legacy:dec/no-cond",
            target: "record",
            realmPath: "/",
            kind: "decision",
            title: "Legacy conditionless decision",
            body: legacyDecBody,
            contentSha256: crypto
              .createHash("sha256")
              .update(legacyDecBody, "utf8")
              .digest("hex"),
          },
        ],
      },
    });
    const legacyId = imp.items[0]!.entryId!;
    const legacyRec = eng.db.getRecord(legacyId)!;
    const legacyHash = computeRecordContentSha256(
      legacyRec.title,
      legacyRec.payload,
    );
    expect(legacyRec.kind).toBe("decision");
    expect(legacyRec.appliesWhen ?? null).toBeNull();

    // Also seed a normal finding and a normal decision WITH appliesWhen
    const normalFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Normal finding",
      payload: buildWriteRecordPayload("Must never become conditionless decision."),
    });
    const normalFindingHash = computeRecordContentSha256(
      normalFinding.title,
      normalFinding.payload,
    );
    const normalDec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When deploying API gateways",
      title: "Normal decision with condition",
      payload: buildWriteRecordPayload("Has appliesWhen."),
    });
    const normalDecHash = computeRecordContentSha256(
      normalDec.title,
      normalDec.payload,
    );

    // 14a. R2-P1-14: Reclassify rejects accidental secret in appliesWhen on non-secret record before mutation!
    const syntheticGhToken = `${"ghp_"}${"1234567890".repeat(3)}abcdef`;
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: normalFinding.id,
            expectedKind: "finding",
            expectedContentHash: normalFindingHash,
            targetKind: "decision",
            appliesWhen: `When authenticating with ${syntheticGhToken}`,
            reason: "Accidental token in appliesWhen",
          },
        ],
      }),
    ).toThrowError(/secret|credential/i);
    expect(eng.db.getRecord(normalFinding.id)?.kind).toBe("finding");

    // 14b. Reclassify legacy conditionless decision -> finding emits undoBatchHash on undoManifest
    const demoteLegacy = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "decision",
          expectedContentHash: legacyHash,
          targetKind: "finding",
          reason: "Reclassify legacy decision to finding",
        },
      ],
    });
    expect(demoteLegacy.changedCount).toBe(1);
    expect(demoteLegacy.changes[0]?.fromAppliesWhen ?? null).toBeNull();
    expect(demoteLegacy.undoManifest[0]?.appliesWhen).toBeUndefined();
    expect(demoteLegacy.undoManifest[0]?.undoBatchHash).toMatch(/^[0-9a-f]{64}$/);
    expect(eng.db.getRecord(legacyId)?.kind).toBe("finding");

    // 14c. Ordinary promotion WITHOUT appliesWhen fails; forged/unknown undoBatchHash rejects with strict CONFLICT!
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: normalFinding.id,
            expectedKind: "finding",
            expectedContentHash: normalFindingHash,
            targetKind: "decision",
            reason: "Promotion without appliesWhen must fail",
          },
        ],
      }),
    ).toThrowError(/appliesWhen/);
    let crossRecordUndoErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: normalFinding.id,
            expectedKind: "finding",
            expectedContentHash: normalFindingHash,
            targetKind: "decision",
            undoBatchHash: demoteLegacy.undoManifest[0]!.undoBatchHash,
            reason: "Cross-record forged undoBatchHash must fail",
          },
        ],
      });
    } catch (err) {
      crossRecordUndoErr = err as MindError;
    }
    expect(crossRecordUndoErr).toBeInstanceOf(MindError);
    expect(crossRecordUndoErr?.code).toBe("CONFLICT");
    expect(crossRecordUndoErr?.details?.reason).toBe("undo_mismatch");

    let unknownUndoErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: legacyId,
            expectedKind: "finding",
            expectedContentHash: legacyHash,
            targetKind: "decision",
            undoBatchHash: "0".repeat(64),
            reason: "Unknown undoBatchHash must fail",
          },
        ],
      });
    } catch (err) {
      unknownUndoErr = err as MindError;
    }
    expect(unknownUndoErr).toBeInstanceOf(MindError);
    expect(unknownUndoErr?.code).toBe("CONFLICT");
    expect(unknownUndoErr?.details?.reason).toBe("undo_receipt_invalid");

    // 14d. Verified undoManifest restores legacy conditionless decision with appliesWhen=null cleanly!
    const undoLegacy = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: demoteLegacy.undoManifest,
    });
    expect(undoLegacy.changedCount).toBe(1);
    expect(eng.db.getRecord(legacyId)?.kind).toBe("decision");
    expect(eng.db.getRecord(legacyId)?.appliesWhen ?? null).toBeNull();

    // 14e. Normal decision (had appliesWhen) demoted -> cannot strip appliesWhen using its undoBatchHash,
    // and after redaction invalidates the batch receipt, neither idempotent replay nor null-undo succeeds!
    const demoteNormal = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: normalDec.id,
          expectedKind: "decision",
          expectedContentHash: normalDecHash,
          targetKind: "finding",
          reason: "Demote normal decision",
        },
      ],
    });
    const normalBatchHash = demoteNormal.undoManifest[0]!.undoBatchHash!;
    expect(() =>
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: normalDec.id,
            expectedKind: "finding",
            expectedContentHash: normalDecHash,
            targetKind: "decision",
            appliesWhen: null,
            undoBatchHash: normalBatchHash,
            reason: "Attempt stripping appliesWhen from non-legacy decision",
          },
        ],
      }),
    ).toThrowError(/appliesWhen/);

    // Redact normalDec -> scrubs receipt and marks invalidatedByRedaction=true -> replay MUST fail cleanly!
    eng.ledger.redact({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: normalDec.id,
      reason: "scrubbed after reclassify",
    });
    let invalidatedErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: normalDec.id,
            expectedKind: "decision",
            expectedContentHash: normalDecHash,
            targetKind: "finding",
            reason: "Demote normal decision",
          },
        ],
      });
    } catch (err) {
      invalidatedErr = err as MindError;
    }
    expect(invalidatedErr).toBeInstanceOf(MindError);
    expect(invalidatedErr?.code).toBe("CONFLICT");
    expect(invalidatedErr?.details?.reason).toBe(
      "reclassify_receipt_invalidated",
    );
  });

  it("15. [R2-P2-2 & R2-P2-5] Online CLI admin restore-verify records verification over HTTP, handles HTTP failures non-fatally, and Doctor hint shows offline + online commands", async () => {
    const workDir = makeTempDir("meru-r2-restore-online-");
    const homeDir = path.join(workDir, "home");
    const bundleDir = path.join(workDir, "snap.mmb");

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const rootAdminTok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const agentTok = srv.createToken({
      actorId: agentBob.id,
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    // Create backup bundle + mark fresh last_backup_at so Doctor reports !backupStale && restoreVerifyStale
    createBackupBundle({
      db: srv.engine.db,
      homeDir,
      destDir: bundleDir,
    });
    srv.engine.db.setMeta("last_backup_at", new Date().toISOString());

    // R2-P2-5: Doctor hint includes BOTH --home <store_dir> (offline) AND MERU_MIND_URL/TOKEN (online)
    const docBefore = await fetch(`${srv.url}/v1/admin/doctor`, {
      headers: { Authorization: `Bearer ${rootAdminTok.token}` },
    });
    expect(docBefore.status).toBe(200);
    const docBeforeJson = (await docBefore.json()) as {
      findings: Array<{ code: string; try?: string }>;
      sensing?: {
        backupFreshness?: { backupStale: boolean; restoreVerifyStale: boolean };
      };
    };
    expect(docBeforeJson.sensing?.backupFreshness?.backupStale).toBe(false);
    expect(docBeforeJson.sensing?.backupFreshness?.restoreVerifyStale).toBe(true);
    const bfFinding = docBeforeJson.findings.find(
      (f) => f.code === "backup_freshness",
    );
    expect(bfFinding?.try).toContain(
      "meru-mind admin restore-verify --bundle ./backups/mind.mmb --home <store_dir> (offline)",
    );
    expect(bfFinding?.try).toContain(
      "MERU_MIND_URL=<url> MERU_MIND_TOKEN=<token> meru-mind admin restore-verify --bundle ./backups/mind.mmb (online)",
    );

    // Non-admin token -> local verification still exits 0, reports non-fatal http_403
    const deniedOnline = await runCli(
      ["admin", "restore-verify", "--bundle", bundleDir, "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTok.token },
    );
    expect(deniedOnline.exitCode, deniedOnline.stderr).toBe(0);
    const deniedJson = JSON.parse(deniedOnline.stdout) as {
      verified: boolean;
      metaRecorded: boolean;
      metaRecordMode: string;
      metaSkipReason: string;
    };
    expect(deniedJson.verified).toBe(true);
    expect(deniedJson.metaRecorded).toBe(false);
    expect(deniedJson.metaRecordMode).toBe("http");
    expect(deniedJson.metaSkipReason).toBe("http_403");

    // Root admin token -> online admin restore-verify posts to /v1/admin/backup/verify-complete and clears Doctor staleness!
    const okOnline = await runCli(
      ["admin", "restore-verify", "--bundle", bundleDir, "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(okOnline.exitCode, okOnline.stderr).toBe(0);
    const okOnlineJson = JSON.parse(okOnline.stdout) as {
      verified: boolean;
      verifiedAt: string;
      metaRecorded: boolean;
      metaRecordMode: string;
      lastRestoreVerifiedAt: string;
    };
    expect(okOnlineJson.verified).toBe(true);
    expect(okOnlineJson.metaRecorded).toBe(true);
    expect(okOnlineJson.metaRecordMode).toBe("http");
    expect(okOnlineJson.lastRestoreVerifiedAt).toBe(okOnlineJson.verifiedAt);
    expect(srv.engine.db.getMeta("last_restore_verified_at")).toBe(
      okOnlineJson.verifiedAt,
    );
    expect(
      srv.engine.db.getMeta("last_restore_verified_bundle_sha256"),
    ).toMatch(/^[0-9a-f]{64}$/);

    const docAfter = await fetch(`${srv.url}/v1/admin/doctor`, {
      headers: { Authorization: `Bearer ${rootAdminTok.token}` },
    });
    const docAfterJson = (await docAfter.json()) as {
      sensing?: { backupFreshness?: { restoreVerifyStale: boolean } };
    };
    expect(docAfterJson.sensing?.backupFreshness?.restoreVerifyStale).toBe(false);
  });

  it("16. [R2-P2-3] Uploading a whitespace-only .txt or empty .md stamps body_text='' immediately with zero Doctor gaps", async () => {
    const homeDir = makeTempDir("meru-r2-p2-3-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });

    const blankTxt = await uploadPendingAttachment({
      srvUrl: srv.url,
      token: tok.token,
      filename: "blank-notes.txt",
      mime: "text/plain",
      content: Buffer.from("   \n\t  \r\n", "utf8"),
    });
    const emptyMd = await uploadPendingAttachment({
      srvUrl: srv.url,
      token: tok.token,
      filename: "empty-doc.md",
      mime: "text/markdown",
      content: Buffer.alloc(0),
    });

    const writeRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Entry with blank text attachments",
        body: "Verifies empty-text sentinel on upload promotion.",
        attachments: [
          { uploadId: blankTxt.uploadId, caption: "Whitespace-only txt" },
          { uploadId: emptyMd.uploadId, caption: "Zero-byte markdown" },
        ],
      }),
    });
    expect(writeRes.status).toBe(200);
    const writeJson = (await writeRes.json()) as { record: { id: string } };

    // Verify DB rows have body_text = "" (NOT NULL!)
    const blobs = srv.engine.db.listEntryBlobsByEntryId(writeJson.record.id);
    expect(blobs).toHaveLength(2);
    for (const blob of blobs) {
      expect(blob.bodyText).toBe("");
    }

    // Doctor immediately reports 0 attachmentsMissingBodyText without any backfill!
    const docRes = await fetch(`${srv.url}/v1/admin/doctor`, {
      headers: { Authorization: `Bearer ${tok.token}` },
    });
    expect(docRes.status).toBe(200);
    const docJson = (await docRes.json()) as {
      sensing?: {
        indexCoverageGaps?: { attachmentsMissingBodyText: number };
      };
    };
    expect(
      docJson.sensing?.indexCoverageGaps?.attachmentsMissingBodyText,
    ).toBe(0);
  });

  it("17. [R2-P2-4] Mixed --supersedes and --retires conflict hints preserve all targets and explicitly flag overlaps", async () => {
    const homeDir = makeTempDir("meru-r2-p2-4-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "R2P24MixedHintsOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const fA1 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Finding A v1",
      payload: buildWriteRecordPayload("A v1"),
    });
    const fA2 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      supersedesId: fA1.id,
      title: "Finding A v2",
      payload: buildWriteRecordPayload("A v2"),
    });
    const fB1 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Finding B v1",
      payload: buildWriteRecordPayload("B v1"),
    });
    const fB2 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      supersedesId: fB1.id,
      title: "Finding B v2",
      payload: buildWriteRecordPayload("B v2"),
    });
    const fC = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Finding C active",
      payload: buildWriteRecordPayload("C active"),
    });

    // 17a. Stale supersede with additional active supersede + independent retire -> preserves ALL THREE!
    let err1: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "finding",
        supersedesIds: [fA1.id, fC.id],
        retiresIds: [fB2.id],
        title: "Mixed stale supersede + active supersede + retire",
        payload: buildWriteRecordPayload("Must preserve all targets."),
      });
    } catch (err) {
      err1 = err as MindError;
    }
    expect(err1?.code).toBe("CONFLICT");
    const try1 = String(err1?.details?.try ?? "");
    expect(try1).toContain(`--supersedes ${fA2.id}`);
    expect(try1).toContain(`--supersedes ${fC.id}`);
    expect(try1).toContain(`--retires ${fB2.id}`);

    // 17b. Active supersede + stale retire -> preserves BOTH --supersedes AND updated --retires!
    let err2: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "finding",
        supersedesIds: [fC.id],
        retiresIds: [fB1.id],
        title: "Mixed active supersede + stale retire",
        payload: buildWriteRecordPayload("Must preserve both."),
      });
    } catch (err) {
      err2 = err as MindError;
    }
    expect(err2?.code).toBe("CONFLICT");
    const try2 = String(err2?.details?.try ?? "");
    expect(try2).toContain(`--supersedes ${fC.id}`);
    expect(try2).toContain(`--retires ${fB2.id}`);

    // 17c. Overlap via stale supersede (--supersedes fA1 --retires fA2 where fA1 -> fA2) -> explicitly flags overlap!
    let err3: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "finding",
        supersedesIds: [fA1.id],
        retiresIds: [fA2.id],
        title: "Overlap on stale supersede",
        payload: buildWriteRecordPayload("Must flag overlap."),
      });
    } catch (err) {
      err3 = err as MindError;
    }
    expect(err3?.code).toBe("CONFLICT");
    const try3 = String(err3?.details?.try ?? "");
    expect(try3).toContain("overlap");
    expect(try3).toContain(fA1.id);
    expect(try3).toContain(fA2.id);
    expect(try3).toContain(`meru-mind show ${fA2.id}`);

    // 17d. Overlap via stale retire (--supersedes fA2 --retires fA1 where fA1 -> fA2) -> explicitly flags overlap!
    let err4: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "finding",
        supersedesIds: [fA2.id],
        retiresIds: [fA1.id],
        title: "Overlap on stale retire",
        payload: buildWriteRecordPayload("Must flag overlap."),
      });
    } catch (err) {
      err4 = err as MindError;
    }
    expect(err4?.code).toBe("CONFLICT");
    const try4 = String(err4?.details?.try ?? "");
    expect(try4).toContain("overlap");
    expect(try4).toContain(fA1.id);
    expect(try4).toContain(fA2.id);
    expect(try4).toContain(`meru-mind show ${fA2.id}`);
  });

  it("18. [C2 Class 1] POST /v1/admin/backup (bundle-v1 & sqlite) on fresh store without backups/ creates & fsyncs <home> without pre-writer mkdirSync bypass", async () => {
    // Source-level guard: POST /v1/admin/backup must NOT pre-create backupDir via fs.mkdirSync
    const httpSrc = fs.readFileSync(
      path.resolve("src/server/http-server.ts"),
      "utf8",
    );
    const backupHandlerStart = httpSrc.indexOf(
      'if (method === "POST" && pathname === "/v1/admin/backup")',
    );
    const backupHandlerEnd = httpSrc.indexOf(
      'if (method === "POST" && pathname === "/v1/admin/backup/verify-complete")',
      backupHandlerStart,
    );
    expect(backupHandlerStart).toBeGreaterThan(-1);
    expect(backupHandlerEnd).toBeGreaterThan(backupHandlerStart);
    const backupHandlerBlock = httpSrc.slice(
      backupHandlerStart,
      backupHandlerEnd,
    );
    expect(backupHandlerBlock).not.toContain("fs.mkdirSync(backupDir");

    // Runtime check for BOTH bundle-v1 and sqlite on fresh stores where <home>/backups does NOT exist yet
    for (const format of ["bundle-v1", "sqlite"] as const) {
      const homeDir = makeTempDir(`meru-c2-backup-${format}-`);
      const srv = await startMindServer({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
        accessLog: false,
      });
      openServers.push(srv);
      const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const adminTok = srv.createToken({
        actorId: humanAlice.id,
        actorKind: "human",
        actorRole: "admin",
        boundRealmId: rootRealm.id,
      });

      const backupsDir = path.join(path.resolve(homeDir), "backups");
      expect(fs.existsSync(backupsDir)).toBe(false);

      const fdToPath = new Map<number, string>();
      const fsyncedPaths = new Set<string>();
      const origOpenSync = fs.openSync;
      const origFsyncSync = fs.fsyncSync;
      const origCloseSync = fs.closeSync;
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
        p: fs.PathLike,
        flags: fs.OpenMode,
        mode?: fs.Mode,
      ) => {
        const fd =
          mode !== undefined
            ? origOpenSync(p, flags, mode)
            : origOpenSync(p, flags);
        fdToPath.set(fd, path.resolve(String(p)));
        return fd;
      }) as typeof fs.openSync);
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = fdToPath.get(fd);
        if (p) fsyncedPaths.add(p);
        return origFsyncSync(fd);
      });
      const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
        fdToPath.delete(fd);
        return origCloseSync(fd);
      });

      try {
        const resp = await fetch(`${srv.url}/v1/admin/backup`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminTok.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            format,
            name: format === "bundle-v1" ? "fresh-check.mmb" : "fresh-check.sqlite",
          }),
        });
        expect(resp.status).toBe(200);
        const body = (await resp.json()) as { backedUp: boolean };
        expect(body.backedUp).toBe(true);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
        closeSpy.mockRestore();
      }

      expect(fs.existsSync(backupsDir)).toBe(true);
      const realHomeDir = fs.realpathSync(homeDir);
      const realBackupsDir = fs.realpathSync(backupsDir);
      expect(
        fsyncedPaths.has(realHomeDir),
        `${format}: expected <home> (${realHomeDir}) to be fsynced`,
      ).toBe(true);
      expect(
        fsyncedPaths.has(realBackupsDir),
        `${format}: expected <home>/backups (${realBackupsDir}) to be fsynced`,
      ).toBe(true);
      if (format === "bundle-v1") {
        expect(fs.statSync(backupsDir).mode & 0o077).toBe(0);
      }
    }
  });

  it("19. [C2 Class 1] Offline CLI `meru-mind admin migrate --home <v18> --into <v19>` migrates cleanly in JSON & Markdown without mutating v18 source", async () => {
    expect(typeof publicExports.migrateV18StoreOffline).toBe("function");
    expect(publicExports.migrateV18StoreOffline).toBe(migrateV18StoreOffline);

    const workDir = makeTempDir("meru-c2-cli-migrate-");
    const v18Home = path.join(workDir, "v18-src");
    fs.mkdirSync(v18Home, { recursive: true });

    // Seed a real store and downgrade it to v18 with a legacy vec_items virtual table
    const seed = await createMindEngine({
      homeDir: v18Home,
      vectorDimensions: 4,
      enableVector: true,
    });
    const { rootRealm } = seed.ledger.createOrg({
      name: "CliMigrateV18Org",
      policy: "open",
    });
    const seededRec = await seed.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Pre-migration v18 finding",
      payload: buildWriteRecordPayload("Must arrive intact in v19 target store."),
    });
    await seed.close();

    fs.mkdirSync(path.join(v18Home, "attachments", "blobs"), { recursive: true });
    fs.writeFileSync(
      path.join(v18Home, "attachments", "blobs", "sample.bin"),
      "sample-payload",
      { mode: 0o600 },
    );

    const v18DbPath = path.join(v18Home, "mind.sqlite");
    const rawV18 = new DatabaseSync(v18DbPath, { allowExtension: true });
    sqliteVec.load(rawV18);
    try {
      rawV18.exec(`
        DROP TABLE IF EXISTS vec_embeddings;
        DROP INDEX IF EXISTS idx_seabed_live_ls;
        ALTER TABLE records DROP COLUMN applies_when;
        ALTER TABLE records DROP COLUMN retired_by_id;
        ALTER TABLE seabed_entries DROP COLUMN archived_at;
        ALTER TABLE entry_blobs DROP COLUMN body_text;
        ALTER TABLE vec_pending DROP COLUMN attempts;
        ALTER TABLE vec_pending DROP COLUMN retry_after;
        ALTER TABLE vec_pending DROP COLUMN last_error;
        CREATE INDEX idx_seabed_live_ls ON seabed_entries(
          realm_id, (occurred_at IS NULL), occurred_at DESC, created_at DESC, id DESC, kind, org_id, sensitivity, redacted_at
        ) WHERE redacted_at IS NULL AND sensitivity != 'secret';
        DELETE FROM vec_pending;
        DELETE FROM schema_migrations WHERE version >= 19;
        CREATE VIRTUAL TABLE vec_items USING vec0(
          item_id TEXT PRIMARY KEY,
          realm_id TEXT PARTITION KEY,
          status TEXT,
          source_type TEXT,
          embedding FLOAT[4]
        );
      `);
    } finally {
      rawV18.close();
    }

    // 1. JSON mode end-to-end (even with unrelated MERU_MIND_URL set, must stay strictly offline!)
    const v19JsonDir = path.join(workDir, "v19-json");
    const jsonRes = await runCli(
      ["admin", "migrate", "--home", v18Home, "--into", v19JsonDir, "--json"],
      { MERU_MIND_URL: "http://127.0.0.1:9" },
    );
    expect(jsonRes.exitCode, jsonRes.stderr).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      sourceSchemaVersion: number;
      targetSchemaVersion: number;
      hadLegacyVecItems: boolean;
      canonicalRowCounts: { records: number };
      copiedAssetDirs: string[];
      copiedAssetFiles: number;
    };
    expect(parsed.sourceSchemaVersion).toBe(18);
    expect(parsed.targetSchemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(parsed.hadLegacyVecItems).toBe(true);
    expect(parsed.canonicalRowCounts.records).toBeGreaterThanOrEqual(1);
    expect(parsed.copiedAssetDirs).toContain("attachments");
    expect(parsed.copiedAssetFiles).toBe(1);

    // Source v18 store MUST remain untouched at schema v18
    const srcCheck = new DatabaseSync(v18DbPath, { readOnly: true });
    try {
      const row = srcCheck
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(Number(row.v)).toBe(18);
    } finally {
      srcCheck.close();
    }

    // Target v19 store opens cleanly without sqlite-vec and retains seeded record + attachment
    const openedV19 = await createMindEngine({
      homeDir: v19JsonDir,
      enableVector: false,
    });
    openEngines.push(openedV19);
    expect(openedV19.db.getRecord(seededRec.id)?.title).toBe(
      "Pre-migration v18 finding",
    );
    expect(
      fs.readFileSync(
        path.join(v19JsonDir, "attachments", "blobs", "sample.bin"),
        "utf8",
      ),
    ).toBe("sample-payload");

    // 2. Markdown mode end-to-end
    const v19MdDir = path.join(workDir, "v19-md");
    const mdRes = await runCli([
      "admin",
      "migrate",
      "--home",
      v18Home,
      "--into",
      v19MdDir,
    ]);
    expect(mdRes.exitCode, mdRes.stderr).toBe(0);
    expect(mdRes.stdout).toContain("Offline v18->v19 Migration Completed");
    expect(fs.existsSync(path.join(v19MdDir, "mind.sqlite"))).toBe(true);

    // 3. TOP_LEVEL_HELP remains <= 30 lines, while `admin --help` documents `admin migrate`
    const topHelp = await runCli(["--help"]);
    expect(topHelp.exitCode).toBe(0);
    expect(topHelp.stdout.trim().split("\n").length).toBeLessThanOrEqual(30);
    const adminHelp = await runCli(["admin", "--help"]);
    expect(adminHelp.exitCode).toBe(0);
    expect(adminHelp.stdout).toContain("admin migrate --home");
  });

  it("20. [C2 Class 1] `admin restore-verify` consumes verified res.bundleId & res.bundleSha256 directly without post-verification manifest.json re-read", async () => {
    // Source-level guard: admin restore-verify block must NOT re-read manifest.json after verifyBackupBundle
    const cliSrc = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const rvStart = cliSrc.indexOf('if (cmd === "admin" && sub === "restore-verify")');
    const rvEnd = cliSrc.indexOf('if (cmd === "object" && sub === "create")', rvStart);
    expect(rvStart).toBeGreaterThan(-1);
    expect(rvEnd).toBeGreaterThan(rvStart);
    const rvBlock = cliSrc.slice(rvStart, rvEnd);
    expect(rvBlock).not.toContain("manifest.json");
    expect(rvBlock).toContain("bundleId: res.bundleId");
    expect(rvBlock).toContain("bundleSha256: res.bundleSha256");

    // Runtime check for BOTH offline (--home) and online (MERU_MIND_URL + MERU_MIND_TOKEN)
    const homeDir = makeTempDir("meru-c2-rv-direct-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    const { rootRealm } = eng.ledger.createOrg({
      name: "C2RestoreVerifyOrg",
      policy: "open",
    });
    await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Verified bundle record",
      payload: buildWriteRecordPayload("Must carry exact bundleId & bundleSha256."),
    });
    const bundleDir = path.join(makeTempDir("meru-c2-rv-out-"), "c2-direct.mmb");
    const created = createBackupBundle({
      db: eng.db,
      homeDir,
      destDir: bundleDir,
    });
    await eng.close();

    // Offline restore-verify records exact res.bundleId & res.bundleSha256
    const offlineRv = await runCli([
      "admin",
      "restore-verify",
      "--bundle",
      bundleDir,
      "--home",
      homeDir,
      "--json",
    ]);
    expect(offlineRv.exitCode, offlineRv.stderr).toBe(0);
    const offlineJson = JSON.parse(offlineRv.stdout) as {
      verified: boolean;
      bundleId: string;
      bundleSha256: string;
      metaRecorded: boolean;
    };
    expect(offlineJson.verified).toBe(true);
    expect(offlineJson.bundleId).toBe("c2-direct.mmb");
    expect(offlineJson.bundleSha256).toBe(created.database.sha256);
    expect(offlineJson.metaRecorded).toBe(true);
    {
      const roCheck = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
        readOnly: true,
      });
      try {
        const metaRow = roCheck
          .prepare(`SELECT value FROM meta WHERE key = 'last_restore_verified'`)
          .get() as { value: string } | undefined;
        const parsedMeta = JSON.parse(metaRow?.value ?? "{}") as {
          bundleId?: string;
          bundleSha256?: string;
        };
        expect(parsedMeta.bundleId).toBe("c2-direct.mmb");
        expect(parsedMeta.bundleSha256).toBe(created.database.sha256);
      } finally {
        roCheck.close();
      }
    }

    // Online restore-verify against live daemon records exact res.bundleId & res.bundleSha256 via HTTP
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const rootAdminTok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const onlineRv = await runCli(
      ["admin", "restore-verify", "--bundle", bundleDir, "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootAdminTok.token },
    );
    expect(onlineRv.exitCode, onlineRv.stderr).toBe(0);
    const onlineJson = JSON.parse(onlineRv.stdout) as {
      verified: boolean;
      bundleId: string;
      bundleSha256: string;
      metaRecorded: boolean;
      metaRecordMode: string;
    };
    expect(onlineJson.verified).toBe(true);
    expect(onlineJson.bundleId).toBe("c2-direct.mmb");
    expect(onlineJson.bundleSha256).toBe(created.database.sha256);
    expect(onlineJson.metaRecorded).toBe(true);
    expect(onlineJson.metaRecordMode).toBe("http");
    const recordedOnline = JSON.parse(
      srv.engine.db.getMeta("last_restore_verified") ?? "{}",
    ) as { bundleId?: string; bundleSha256?: string };
    expect(recordedOnline.bundleId).toBe("c2-direct.mmb");
    expect(recordedOnline.bundleSha256).toBe(created.database.sha256);
    expect(srv.engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(
      created.database.sha256,
    );
  });

  it("21. [C2 Class 4] Direct ledger writes normalize padded thingId before persisting & hashing while preserving legacy padded idempotency replay", async () => {
    const homeDir = makeTempDir("meru-c2-thingid-norm-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "C2ThingIdNormOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const thingRec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "thing",
      title: "Thing anchor 1",
      payload: buildWriteRecordPayload("Anchor target"),
    });

    // 1. Direct receipt with padded thingId persists exact trimmed thing_id and is queryable by exact thing_id
    const paddedThingId = `  ${thingRec.id}  `;
    const receipt = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "receipt",
      thingId: paddedThingId,
      title: "Receipt anchored with padded thingId",
      payload: buildWriteRecordPayload("Must persist trimmed thingId."),
      idempotencyKey: "idem-c2-normalized-thingid",
    });
    expect(receipt.thingId).toBe(thingRec.id);

    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const storedRow = rawDb
        .prepare(`SELECT thing_id FROM records WHERE id = ?`)
        .get(receipt.id) as { thing_id: string | null } | undefined;
      expect(storedRow?.thing_id).toBe(thingRec.id);

      const queried = rawDb
        .prepare(`SELECT id FROM records WHERE kind = 'receipt' AND thing_id = ?`)
        .all(thingRec.id) as Array<{ id: string }>;
      expect(queried.map((r) => r.id)).toContain(receipt.id);
    } finally {
      rawDb.close();
    }

    // Replaying with EITHER padded OR trimmed thingId hits the normalized idempotency hash
    const replayPadded = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "receipt",
      thingId: paddedThingId,
      title: "Receipt anchored with padded thingId",
      payload: buildWriteRecordPayload("Must persist trimmed thingId."),
      idempotencyKey: "idem-c2-normalized-thingid",
    });
    expect(replayPadded.id).toBe(receipt.id);
    expect(replayPadded.thingId).toBe(thingRec.id);

    const replayTrimmed = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "receipt",
      thingId: thingRec.id,
      title: "Receipt anchored with padded thingId",
      payload: buildWriteRecordPayload("Must persist trimmed thingId."),
      idempotencyKey: "idem-c2-normalized-thingid",
    });
    expect(replayTrimmed.id).toBe(receipt.id);
    expect(replayTrimmed.thingId).toBe(thingRec.id);

    // 2. Direct kind=thing with padded custom thingId also persists trimmed thing_id
    const customThing = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "thing",
      thingId: "  thing-custom-trimmed  ",
      title: "Custom thing ID",
      payload: buildWriteRecordPayload("Custom thing."),
    });
    expect(customThing.thingId).toBe("thing-custom-trimmed");

    // 3. Legacy pre-Cycle-2 padded record + unnormalized idempotency hash still replays cleanly!
    const legacyId = "rec_legacy_padded_thing_1";
    const legacyNow = new Date().toISOString();
    const legacyPayload = buildWriteRecordPayload("Historical pre-Cycle-2 receipt.");
    eng.db.insertRecord({
      id: legacyId,
      orgId: rootRealm.orgId,
      realmId: ops.id,
      thingId: paddedThingId,
      kind: "receipt",
      extKind: null,
      status: "active",
      supersedesId: null,
      supersedesIds: [],
      supersededById: null,
      authorId: humanAlice.id,
      authorKind: humanAlice.kind,
      authorFamily: null,
      confirmedByHuman: true,
      title: "Legacy padded receipt",
      payload: legacyPayload,
      refs: [],
      externalRef: null,
      sourceRef: null,
      occurredAt: legacyNow,
      originSessionId: null,
      sensitivity: "internal",
      redactedAt: null,
      redactedBy: null,
      redactedReason: null,
      createdAt: legacyNow,
    });
    const legacyUnnormalizedHash = computePayloadHash({
      targetTable: "records",
      targetRealmId: ops.id,
      thingId: paddedThingId,
      kind: "receipt",
      extKind: null,
      title: "Legacy padded receipt",
      payload: legacyPayload,
      refs: [],
      supersedesId: null,
      occurredAt: null,
      originSessionId: null,
      sensitivity: "internal",
    });
    eng.db.insertIdempotencyKey({
      orgId: rootRealm.orgId,
      key: "idem-legacy-padded-thing",
      targetTable: "records",
      targetId: legacyId,
      realmId: ops.id,
      payloadHash: legacyUnnormalizedHash,
      createdAt: legacyNow,
    });

    // Replay with the original padded thingId -> succeeds via legacy hash fallback
    const legacyReplayPadded = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "receipt",
      thingId: paddedThingId,
      title: "Legacy padded receipt",
      payload: legacyPayload,
      idempotencyKey: "idem-legacy-padded-thing",
    });
    expect(legacyReplayPadded.id).toBe(legacyId);

    // Replay with trimmed thingId -> also succeeds cleanly against legacy padded row
    const legacyReplayTrimmed = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "receipt",
      thingId: thingRec.id,
      title: "Legacy padded receipt",
      payload: legacyPayload,
      idempotencyKey: "idem-legacy-padded-thing",
    });
    expect(legacyReplayTrimmed.id).toBe(legacyId);

    // Mutated payload under the same legacy key MUST still reject with IDEMPOTENCY_MISMATCH
    await expect(
      eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "receipt",
        thingId: paddedThingId,
        title: "Tampered title on legacy key",
        payload: legacyPayload,
        idempotencyKey: "idem-legacy-padded-thing",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
  });

  it("22. [C2 Class 4] Tab-containing --when in mixed lifecycle conflict hints preserves literal tabs losslessly via formatLosslessShellArg", async () => {
    const homeDir = makeTempDir("meru-c2-tab-when-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { rootRealm } = eng.ledger.createOrg({
      name: "C2TabWhenOrg",
      policy: "open",
    });
    const ops = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: rootRealm.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const d1 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "initial deploy",
      title: "Deploy strategy v1",
      payload: buildWriteRecordPayload("v1"),
    });
    const d2 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "decision",
      appliesWhen: "revised deploy",
      supersedesId: d1.id,
      title: "Deploy strategy v2",
      payload: buildWriteRecordPayload("v2"),
    });

    const f1 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      title: "Finding v1",
      payload: buildWriteRecordPayload("f1"),
    });
    const f2 = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "finding",
      supersedesId: f1.id,
      title: "Finding v2",
      payload: buildWriteRecordPayload("f2"),
    });

    const tabWhen = "deploy\tprod";
    const expectedQuotedWhen = formatLosslessShellArg(tabWhen);
    expect(expectedQuotedWhen).toBe("$'deploy\\tprod'");

    // Stale supersede conflict on decision with tab-containing --when
    let errSup: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "decision",
        appliesWhen: tabWhen,
        supersedesIds: [d1.id],
        title: "Deploy strategy v3",
        payload: buildWriteRecordPayload("v3"),
      });
    } catch (err) {
      errSup = err as MindError;
    }
    expect(errSup?.code).toBe("CONFLICT");
    const trySup = String(errSup?.details?.try ?? "");
    expect(trySup).toContain(`--when ${expectedQuotedWhen}`);
    expect(trySup).toContain(`--supersedes ${d2.id}`);
    expect(trySup).not.toContain("--when 'deploy prod'");

    // Stale retire conflict on decision with tab-containing --when
    let errRet: MindError | undefined;
    try {
      await eng.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "decision",
        appliesWhen: tabWhen,
        retiresIds: [f1.id],
        title: "Deploy strategy retiring stale finding",
        payload: buildWriteRecordPayload("retires f1"),
      });
    } catch (err) {
      errRet = err as MindError;
    }
    expect(errRet?.code).toBe("CONFLICT");
    const tryRet = String(errRet?.details?.try ?? "");
    expect(tryRet).toContain(`--when ${expectedQuotedWhen}`);
    expect(tryRet).toContain(`--retires ${f2.id}`);
    expect(tryRet).not.toContain("--when 'deploy prod'");
  });

  it("23. [C2-P1-5] reclassifyRecords enforces archived-realm write freeze for archived realms and descendants before mutating any record", async () => {
    const homeDir = makeTempDir("meru-c2-p1-5-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "C2P15ArchiveOrg",
      policy: "open",
    });
    const activeRealm = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "active-work",
      name: "Active Work",
    });
    const frozenParent = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "frozen-parent",
      name: "Frozen Parent",
    });
    const frozenChild = eng.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: frozenParent.id,
      slug: "frozen-child",
      name: "Frozen Child",
    });

    const activeFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: activeRealm.id,
      targetRealmId: activeRealm.id,
      kind: "finding",
      title: "Active realm finding",
      payload: buildWriteRecordPayload("Must remain untouched when batch aborts."),
    });
    const parentFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: frozenParent.id,
      targetRealmId: frozenParent.id,
      kind: "finding",
      title: "Directly archived realm finding",
      payload: buildWriteRecordPayload("Lives in frozenParent."),
    });
    const childFinding = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: frozenChild.id,
      targetRealmId: frozenChild.id,
      kind: "finding",
      title: "Descendant of archived realm finding",
      payload: buildWriteRecordPayload("Lives in frozenChild."),
    });

    // Archive frozenParent (which effectively freezes both frozenParent and frozenChild)
    eng.ledger.archiveRealm({
      actor: humanAlice,
      orgId: org.id,
      realmId: frozenParent.id,
    });

    const activeHash = computeRecordContentSha256(activeFinding.title, activeFinding.payload);
    const parentHash = computeRecordContentSha256(parentFinding.title, parentFinding.payload);
    const childHash = computeRecordContentSha256(childFinding.title, childFinding.payload);

    // 23a. Directly archived realm record -> CONFLICT realm_archived
    let directErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: parentFinding.id,
            expectedKind: "finding",
            expectedContentHash: parentHash,
            targetKind: "decision",
            appliesWhen: "When attempting write in archived realm",
            reason: "Must fail due to archive freeze",
          },
        ],
      });
    } catch (err) {
      directErr = err as MindError;
    }
    expect(directErr).toBeInstanceOf(MindError);
    expect(directErr?.code).toBe("CONFLICT");
    expect(directErr?.details).toMatchObject({
      reason: "realm_archived",
      realmId: frozenParent.id,
    });
    expect(eng.db.getRecord(parentFinding.id)?.kind).toBe("finding");

    // 23b. Mixed batch with active item first + descendant-of-archived item second -> atomic abort!
    let childErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: activeFinding.id,
            expectedKind: "finding",
            expectedContentHash: activeHash,
            targetKind: "decision",
            appliesWhen: "When active item shares batch with archived child",
            reason: "Active item in mixed batch",
          },
          {
            id: childFinding.id,
            expectedKind: "finding",
            expectedContentHash: childHash,
            targetKind: "decision",
            appliesWhen: "When attempting write in descendant of archived realm",
            reason: "Archived descendant item",
          },
        ],
      });
    } catch (err) {
      childErr = err as MindError;
    }
    expect(childErr).toBeInstanceOf(MindError);
    expect(childErr?.code).toBe("CONFLICT");
    expect(childErr?.details).toMatchObject({
      reason: "realm_archived",
      realmId: frozenChild.id,
    });
    // Zero partial mutations: activeFinding MUST still be "finding"!
    expect(eng.db.getRecord(activeFinding.id)?.kind).toBe("finding");
    expect(eng.db.getRecord(childFinding.id)?.kind).toBe("finding");
  });

  it("24. [C2-P1-6] Stale reclassify undo rejects with CONFLICT undo_stale_applies_when when live condition changed A -> finding -> B", async () => {
    const homeDir = makeTempDir("meru-c2-p1-6-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "C2P16UndoCasOrg",
      policy: "open",
    });

    const rec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Cache invalidation policy",
      payload: buildWriteRecordPayload("Initial finding payload."),
    });
    const recHash = computeRecordContentSha256(rec.title, rec.payload);

    // Step 1: Promote finding -> decision with Condition A (capture undoManifest1: decision -> finding)
    const batchA = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: rec.id,
          expectedKind: "finding",
          expectedContentHash: recHash,
          targetKind: "decision",
          appliesWhen: "When Condition A holds for cache invalidation",
          reason: "Promote with Condition A",
        },
      ],
    });
    expect(batchA.changedCount).toBe(1);
    const staleUndoA = batchA.undoManifest;
    expect(staleUndoA[0]?.targetKind).toBe("finding");
    expect(staleUndoA[0]?.undoBatchHash).toMatch(/^[0-9a-f]{64}$/);

    // Step 2: Demote decision -> finding
    const batchDemote = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: rec.id,
          expectedKind: "decision",
          expectedContentHash: recHash,
          targetKind: "finding",
          reason: "Demote back to finding",
        },
      ],
    });
    expect(batchDemote.changedCount).toBe(1);

    // Step 3: Re-promote finding -> decision with Condition B
    const batchB = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: rec.id,
          expectedKind: "finding",
          expectedContentHash: recHash,
          targetKind: "decision",
          appliesWhen: "When Condition B replaces Condition A",
          reason: "Promote with Condition B",
        },
      ],
    });
    expect(batchB.changedCount).toBe(1);
    expect(eng.db.getRecord(rec.id)?.appliesWhen).toBe(
      "When Condition B replaces Condition A",
    );

    // Step 4: Applying STALE undoManifest1 (even though targetKind='finding'!) MUST reject with undo_stale_applies_when!
    let staleErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: staleUndoA,
      });
    } catch (err) {
      staleErr = err as MindError;
    }
    expect(staleErr).toBeInstanceOf(MindError);
    expect(staleErr?.code).toBe("CONFLICT");
    expect(staleErr?.details).toMatchObject({
      reason: "undo_stale_applies_when",
      recordId: rec.id,
    });
    // Record remains untouched with Condition B!
    expect(eng.db.getRecord(rec.id)?.kind).toBe("decision");
    expect(eng.db.getRecord(rec.id)?.appliesWhen).toBe(
      "When Condition B replaces Condition A",
    );

    // Step 5: Applying fresh batchB.undoManifest succeeds cleanly!
    const freshUndoB = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: batchB.undoManifest,
    });
    expect(freshUndoB.changedCount).toBe(1);
    expect(eng.db.getRecord(rec.id)?.kind).toBe("finding");
    expect(eng.db.getRecord(rec.id)?.appliesWhen ?? null).toBeNull();
  });

  it("25. [C2-P1-8] Remote & Local CLI search use 3-state --include-descendant-seabed (omitted discovers descendant seabed, =false excludes it and emits --include-descendant-seabed=false in next-page Markdown)", async () => {
    const homeDir = makeTempDir("meru-c2-p1-8-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    srv.engine.db.updateOrgPolicy(srv.orgId, "tree");
    const opsRealm = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: srv.orgId,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
    });

    const sentinel = "quantumseabedbeacon9941";
    await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: `Root finding one ${sentinel}`,
      payload: buildWriteRecordPayload(`Root record 1 mentions ${sentinel}.`),
    });
    await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: `Root finding two ${sentinel}`,
      payload: buildWriteRecordPayload(`Root record 2 mentions ${sentinel}.`),
    });
    const childSea = await srv.engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "evidence",
      text: `Descendant seabed evidence ${sentinel} in ops`,
    });

    const tok = srv.createToken({
      actorId: humanAlice.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const remoteEnv = {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: tok.token,
    };

    // 25a. Remote CLI omitting --include-descendant-seabed MUST discover child seabed by default!
    const defaultRemote = await runCli(["search", sentinel, "--json"], remoteEnv);
    expect(defaultRemote.exitCode, defaultRemote.stderr).toBe(0);
    const defaultJson = JSON.parse(defaultRemote.stdout) as {
      items: Array<{ id: string }>;
    };
    expect(defaultJson.items.map((i) => i.id)).toContain(childSea.id);

    const defaultRemoteMd = await runCli(
      ["search", sentinel, "--limit", "1"],
      remoteEnv,
    );
    expect(defaultRemoteMd.exitCode, defaultRemoteMd.stderr).toBe(0);
    expect(defaultRemoteMd.stdout).toContain("--cursor");
    expect(defaultRemoteMd.stdout).not.toContain("--include-descendant-seabed");

    // 25b. Remote CLI with --include-descendant-seabed=false excludes child seabed!
    const falseRemoteJson = await runCli(
      ["search", sentinel, "--include-descendant-seabed=false", "--json"],
      remoteEnv,
    );
    expect(falseRemoteJson.exitCode, falseRemoteJson.stderr).toBe(0);
    const falseJson = JSON.parse(falseRemoteJson.stdout) as {
      items: Array<{ id: string }>;
    };
    expect(falseJson.items.map((i) => i.id)).not.toContain(childSea.id);
    expect(falseJson.items.length).toBe(2);

    // 25c. Remote CLI Markdown with --include-descendant-seabed=false & --limit 1 emits --include-descendant-seabed=false on next-page command!
    const falseRemoteMd = await runCli(
      ["search", sentinel, "--include-descendant-seabed=false", "--limit", "1"],
      remoteEnv,
    );
    expect(falseRemoteMd.exitCode, falseRemoteMd.stderr).toBe(0);
    expect(falseRemoteMd.stdout).toContain("--include-descendant-seabed=false");
    expect(falseRemoteMd.stdout).toContain("--cursor");

    // 25d. Remote CLI Markdown with --include-descendant-seabed=true & --limit 1 emits --include-descendant-seabed (not =false)!
    const trueRemoteMd = await runCli(
      ["search", sentinel, "--include-descendant-seabed=true", "--limit", "1"],
      remoteEnv,
    );
    expect(trueRemoteMd.exitCode, trueRemoteMd.stderr).toBe(0);
    expect(trueRemoteMd.stdout).toContain("--include-descendant-seabed ");
    expect(trueRemoteMd.stdout).not.toContain("--include-descendant-seabed=false");

    // 25e. Invalid boolean value rejected cleanly on BOTH Remote CLI and Local CLI!
    const badRemote = await runCli(
      ["search", sentinel, "--include-descendant-seabed=maybe"],
      remoteEnv,
    );
    expect(badRemote.exitCode).not.toBe(0);
    expect(badRemote.stderr + badRemote.stdout).toContain(
      "Flag --include-descendant-seabed expects true or false",
    );

    await srv.close();
    openServers.pop();

    const localEnv = {
      MERU_MIND_HOME: homeDir,
      MERU_MIND_VIEWER_REALM_ID: rootRealm.id,
    };
    const defaultLocal = await runCli(["search", sentinel, "--json"], localEnv);
    expect(defaultLocal.exitCode, defaultLocal.stderr).toBe(0);
    expect(
      (JSON.parse(defaultLocal.stdout) as { items: Array<{ id: string }> }).items.map(
        (i) => i.id,
      ),
    ).toContain(childSea.id);

    const falseLocalMd = await runCli(
      ["search", sentinel, "--include-descendant-seabed=false", "--limit", "1"],
      localEnv,
    );
    expect(falseLocalMd.exitCode, falseLocalMd.stderr).toBe(0);
    expect(falseLocalMd.stdout).toContain("--include-descendant-seabed=false");

    const badLocal = await runCli(
      ["search", sentinel, "--include-descendant-seabed=maybe"],
      localEnv,
    );
    expect(badLocal.exitCode).not.toBe(0);
    expect(badLocal.stderr + badLocal.stdout).toContain(
      "Flag --include-descendant-seabed expects true or false",
    );
  });

  it("26. [C2-R2-P1-4] Receipt-backed reclassify undo restores exact original appliesWhen from receipt and rejects mismatched appliesWhen", async () => {
    const homeDir = makeTempDir("meru-c2-r2-p1-4-");
    const eng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng);
    const { org, rootRealm } = eng.ledger.createOrg({
      name: "C2R2P14UndoExactAppliesWhenOrg",
      policy: "open",
    });

    // 26a. Decision with Condition A -> demote to finding -> undo supplying Condition B MUST be rejected!
    const dec = await eng.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "Condition A",
      title: "Primary retry policy",
      payload: buildWriteRecordPayload("Use bounded exponential backoff."),
    });
    const decHash = computeRecordContentSha256(dec.title, dec.payload);

    const demoteA = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: dec.id,
          expectedKind: "decision",
          expectedContentHash: decHash,
          targetKind: "finding",
          reason: "Demote decision A to finding",
        },
      ],
    });
    expect(demoteA.changedCount).toBe(1);
    expect(eng.db.getRecord(dec.id)?.kind).toBe("finding");
    expect(eng.db.getRecord(dec.id)?.appliesWhen ?? null).toBeNull();
    const undoHashA = demoteA.undoManifest[0]!.undoBatchHash!;

    let mismatchErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: dec.id,
            expectedKind: "finding",
            expectedContentHash: decHash,
            targetKind: "decision",
            appliesWhen: "Condition B",
            undoBatchHash: undoHashA,
            reason: "Tampered undo supplying Condition B",
          },
        ],
      });
    } catch (err) {
      mismatchErr = err as MindError;
    }
    expect(mismatchErr).toBeInstanceOf(MindError);
    expect(mismatchErr?.code).toBe("CONFLICT");
    expect(mismatchErr?.details).toMatchObject({
      reason: "undo_applies_when_mismatch",
      recordId: dec.id,
      undoBatchHash: undoHashA,
    });
    // Record remains untouched!
    expect(eng.db.getRecord(dec.id)?.kind).toBe("finding");
    expect(eng.db.getRecord(dec.id)?.appliesWhen ?? null).toBeNull();

    // 26b. Undo manifest OMITTING appliesWhen restores "Condition A" directly from receipt!
    const undoOmitted = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: dec.id,
          expectedKind: "finding",
          expectedContentHash: decHash,
          targetKind: "decision",
          undoBatchHash: undoHashA,
          reason: "Undo omitting appliesWhen restores from receipt",
        },
      ],
    });
    expect(undoOmitted.changedCount).toBe(1);
    expect(eng.db.getRecord(dec.id)?.kind).toBe("decision");
    expect(eng.db.getRecord(dec.id)?.appliesWhen).toBe("Condition A");

    // Re-demote and verify supplying exact "Condition A" ALSO restores cleanly!
    const demoteA2 = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: dec.id,
          expectedKind: "decision",
          expectedContentHash: decHash,
          targetKind: "finding",
          reason: "Demote decision A second time",
        },
      ],
    });
    const undoExact = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: demoteA2.undoManifest,
    });
    expect(undoExact.changedCount).toBe(1);
    expect(eng.db.getRecord(dec.id)?.kind).toBe("decision");
    expect(eng.db.getRecord(dec.id)?.appliesWhen).toBe("Condition A");

    // 26c. Legacy decision (appliesWhen: null) -> finding -> undo supplying "Condition B" MUST be rejected,
    //      while omitting appliesWhen restores null cleanly!
    const legacyDecBody = "Predates appliesWhen gate.";
    const impLegacy = eng.importer.ingestBatch({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      input: {
        items: [
          {
            sourceRef: "legacy:dec/undo-exact-1",
            target: "record",
            realmPath: "/",
            kind: "decision",
            title: "Legacy conditionless decision",
            body: legacyDecBody,
            contentSha256: crypto
              .createHash("sha256")
              .update(legacyDecBody, "utf8")
              .digest("hex"),
          },
        ],
      },
    });
    const legacyId = impLegacy.items[0]!.entryId!;
    const legacyRec = eng.db.getRecord(legacyId)!;
    expect(legacyRec.kind).toBe("decision");
    expect(legacyRec.appliesWhen ?? null).toBeNull();
    const legacyHash = computeRecordContentSha256(
      legacyRec.title,
      legacyRec.payload,
    );

    const demoteLegacy = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "decision",
          expectedContentHash: legacyHash,
          targetKind: "finding",
          reason: "Demote legacy conditionless decision",
        },
      ],
    });
    const legacyUndoHash = demoteLegacy.undoManifest[0]!.undoBatchHash!;

    let legacyMismatchErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: legacyId,
            expectedKind: "finding",
            expectedContentHash: legacyHash,
            targetKind: "decision",
            appliesWhen: "Condition B",
            undoBatchHash: legacyUndoHash,
            reason: "Inject Condition B during legacy null undo",
          },
        ],
      });
    } catch (err) {
      legacyMismatchErr = err as MindError;
    }
    expect(legacyMismatchErr).toBeInstanceOf(MindError);
    expect(legacyMismatchErr?.code).toBe("CONFLICT");
    expect(legacyMismatchErr?.details).toMatchObject({
      reason: "undo_applies_when_mismatch",
      recordId: legacyId,
      undoBatchHash: legacyUndoHash,
    });
    expect(eng.db.getRecord(legacyId)?.kind).toBe("finding");

    // Omitting appliesWhen restores legacy decision with appliesWhen = null cleanly!
    const undoLegacyClean = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "finding",
          expectedContentHash: legacyHash,
          targetKind: "decision",
          undoBatchHash: legacyUndoHash,
          reason: "Restore legacy null appliesWhen from receipt",
        },
      ],
    });
    expect(undoLegacyClean.changedCount).toBe(1);
    expect(eng.db.getRecord(legacyId)?.kind).toBe("decision");
    expect(eng.db.getRecord(legacyId)?.appliesWhen ?? null).toBeNull();

    // Option A exact-undo checks:
    // 1) Leading/trailing whitespace diff on appliesWhen rejected with CONFLICT undo_applies_when_mismatch
    const promoteFinding = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "decision",
          expectedContentHash: legacyHash,
          targetKind: "finding",
          reason: "Demote again for exact-match undo check",
        },
      ],
    });
    const exactUndoHash = promoteFinding.undoManifest[0]!.undoBatchHash!;
    const promoteBack = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "finding",
          expectedContentHash: legacyHash,
          targetKind: "decision",
          appliesWhen: "During rollout",
          reason: "Promote with appliesWhen",
        },
      ],
    });
    const demoteAgain = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "decision",
          expectedContentHash: legacyHash,
          targetKind: "finding",
          reason: "Demote with appliesWhen='During rollout'",
        },
      ],
    });
    expect(exactUndoHash).toBeTruthy();
    expect(promoteBack.changedCount).toBe(1);
    const paddedUndoHash = demoteAgain.undoManifest[0]!.undoBatchHash!;
    let wsErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: legacyId,
            expectedKind: "finding",
            expectedContentHash: legacyHash,
            targetKind: "decision",
            appliesWhen: " During rollout ",
            undoBatchHash: paddedUndoHash,
            reason: "Whitespace-padded appliesWhen must be rejected",
          },
        ],
      });
    } catch (err) {
      wsErr = err as MindError;
    }
    expect(wsErr?.code).toBe("CONFLICT");
    expect(wsErr?.details?.reason).toBe("undo_applies_when_mismatch");

    // 2) Non-decision undo supplying non-null appliesWhen returns CONFLICT undo_applies_when_mismatch (not INVALID_INPUT)
    const findingToDec = eng.ledger.reclassifyRecords({
      actor: humanAlice,
      orgId: org.id,
      items: [
        {
          id: legacyId,
          expectedKind: "finding",
          expectedContentHash: legacyHash,
          targetKind: "decision",
          appliesWhen: "During rollout",
          reason: "Re-promote to test non-decision undo mismatch",
        },
      ],
    });
    const nonDecUndoHash = findingToDec.undoManifest[0]!.undoBatchHash!;
    let nonDecErr: MindError | undefined;
    try {
      eng.ledger.reclassifyRecords({
        actor: humanAlice,
        orgId: org.id,
        items: [
          {
            id: legacyId,
            expectedKind: "decision",
            expectedContentHash: legacyHash,
            targetKind: "finding",
            appliesWhen: "Unexpected non-null",
            undoBatchHash: nonDecUndoHash,
            reason: "Non-decision undo with non-null appliesWhen",
          },
        ],
      });
    } catch (err) {
      nonDecErr = err as MindError;
    }
    expect(nonDecErr?.code).toBe("CONFLICT");
    expect(nonDecErr?.details?.reason).toBe("undo_applies_when_mismatch");
  });
});
