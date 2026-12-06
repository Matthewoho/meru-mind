import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthToken,
  createMindEngine,
  discoverWorkspaceAboutMarker,
  formatLsMarkdown,
  formatShowMarkdown,
  LocalMindSurface,
  MindError,
  startMindServer,
  type Actor,
  type MindEngine,
  type RunningMindServer,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";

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
  opts?: { cwd?: string; env?: Record<string, string | undefined> },
): Record<string, unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const stdout = execFileSync(
    process.execPath,
    [cliBin, "--home", homeDir, ...args, "--json"],
    {
      cwd: opts?.cwd,
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(stdout) as Record<string, unknown>;
}

function runCliExpectFail(
  homeDir: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined> },
): { status: number; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  try {
    execFileSync(
      process.execPath,
      [cliBin, "--home", homeDir, ...args, "--json"],
      {
        cwd: opts?.cwd,
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    throw new Error(`Expected CLI failure for: ${args.join(" ")}`);
  } catch (err: unknown) {
    const e = err as { status?: number; stderr?: string | Buffer };
    return { status: e.status ?? 1, stderr: String(e.stderr ?? "") };
  }
}

async function runRemoteCliJson(
  url: string,
  token: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined> },
): Promise<Record<string, unknown>> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_DEFAULT_ABOUT;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliBin, "--url", url, "--token", token, ...args, "--json"],
    { cwd: opts?.cwd, env, encoding: "utf8" },
  );
  return JSON.parse(stdout) as Record<string, unknown>;
}

const humanAlice: Actor = { id: "alice", kind: "human" };

afterEach(async () => {
  delete process.env.MERU_MIND_DEFAULT_ABOUT;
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

describe("v0.8.0 Slice 2 C3: Default about (MERU_MIND_DEFAULT_ABOUT & .meru-mind-about) and unified buildWriteEcho()", () => {
  it("T1 #12: Strict precedence explicit > env > marker (never merges); --about none and MCP about:[] exit hatch yield aboutSource=none; bad env throws naming MERU_MIND_DEFAULT_ABOUT", async () => {
    const homeDir = makeTempDir("meru-v080-c3-t12-home-");
    const wsDir = makeTempDir("meru-v080-c3-t12-ws-");

    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "PrecOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Ops",
    });
    const objExplicit = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "explicit-svc",
    });
    const objEnv = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "env-svc",
    });
    const objMarker = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "marker-svc",
    });
    await engine.close();

    // Put .meru-mind-about in workspace
    fs.writeFileSync(
      path.join(wsDir, ".meru-mind-about"),
      "# default workspace object\nservice:marker-svc\n",
      "utf8",
    );

    // 1. Explicit wins over BOTH env and marker (no merge!)
    const wExplicit = runCliJson(
      homeDir,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Explicit wins",
        "--body",
        "Explicit body",
        "--about",
        "service:explicit-svc",
      ],
      {
        cwd: wsDir,
        env: { MERU_MIND_DEFAULT_ABOUT: "service:env-svc" },
      },
    );
    expect(wExplicit.aboutSource).toBe("explicit");
    expect(wExplicit.unfiled).toBeUndefined();

    // 2. Env wins over marker (no merge!)
    const wEnv = runCliJson(
      homeDir,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Env wins",
        "--body",
        "Env body",
      ],
      {
        cwd: wsDir,
        env: { MERU_MIND_DEFAULT_ABOUT: "service:env-svc" },
      },
    );
    expect(wEnv.aboutSource).toBe("env");
    expect(wEnv.unfiled).toBeUndefined();

    // 3. Marker applies when explicit & env are absent (and participates in Tier-3 routing to /ops!)
    const wMarker = runCliJson(
      homeDir,
      ["write", "--title", "Marker wins", "--body", "Marker body"],
      { cwd: wsDir },
    );
    expect(wMarker.aboutSource).toBe("workspace_marker");
    expect(wMarker.routedBy).toBe("about");
    expect(wMarker.realmPath).toBe("/ops");
    expect(wMarker.unfiled).toBeUndefined();

    // 4. Exit hatch: CLI `--about none` ignores BOTH env and marker -> aboutSource: "explicit_none" & not unfiled (v0.8.9)
    const wNone = runCliJson(
      homeDir,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Opt out",
        "--body",
        "Unrelated note",
        "--about",
        "none",
      ],
      {
        cwd: wsDir,
        env: { MERU_MIND_DEFAULT_ABOUT: "service:env-svc" },
      },
    );
    expect(wNone.aboutSource).toBe("explicit_none");
    expect(wNone.aboutExplicitNone).toBe(true);
    expect(wNone.unfiled).toBeUndefined();

    // Verify exact DB links (no accidental merges!)
    const verifyEng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(verifyEng);
    expect(verifyEng.db.listObjectIdsForEntry(String(wExplicit.id), org.id)).toEqual([
      objExplicit.id,
    ]);
    expect(verifyEng.db.listObjectIdsForEntry(String(wEnv.id), org.id)).toEqual([
      objEnv.id,
    ]);
    expect(verifyEng.db.listObjectIdsForEntry(String(wMarker.id), org.id)).toEqual([
      objMarker.id,
    ]);
    expect(verifyEng.db.listObjectIdsForEntry(String(wNone.id), org.id)).toEqual([]);
    await verifyEng.close();
    openEngines.pop();

    // 5. Env unresolved -> fails naming MERU_MIND_DEFAULT_ABOUT
    const badEnvMissing = runCliExpectFail(
      homeDir,
      ["write", "--in", "/ops", "--title", "Fail env", "--body", "Body"],
      {
        cwd: wsDir,
        env: { MERU_MIND_DEFAULT_ABOUT: "service:does-not-exist" },
      },
    );
    expect(badEnvMissing.status).not.toBe(0);
    expect(badEnvMissing.stderr).toContain("MERU_MIND_DEFAULT_ABOUT");

    // 6. Env obj_ syntax -> fails naming MERU_MIND_DEFAULT_ABOUT
    const badEnvObjId = runCliExpectFail(
      homeDir,
      ["write", "--in", "/ops", "--title", "Fail env obj", "--body", "Body"],
      {
        cwd: wsDir,
        env: { MERU_MIND_DEFAULT_ABOUT: objEnv.id },
      },
    );
    expect(badEnvObjId.status).not.toBe(0);
    expect(badEnvObjId.stderr).toContain("MERU_MIND_DEFAULT_ABOUT");

    // 7. MCP `about: []` exit hatch yields `aboutSource: "none"` even when defaultAboutHint is set!
    const mcpSrv = await createMindMcpServer({
      homeDir,
      orgId: org.id,
      viewerRealmId: ops.id,
      defaultAboutHint: { source: "env", refs: ["service:env-svc"] },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await mcpSrv.server.connect(sT);
    const mcpClient = new Client({ name: "c3-mcp", version: "0.8.0" });
    await mcpClient.connect(cT);
    const mcpRes = await mcpClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/ops",
        title: "MCP opt out",
        body: "Empty about array",
        about: [],
      },
    });
    expect(mcpRes.isError).not.toBe(true);
    const mcpBody = JSON.parse(
      (mcpRes.content as Array<{ text: string }>)[0]!.text,
    ) as Record<string, unknown>;
    expect(mcpBody.aboutSource).toBe("none");
    expect(mcpBody.unfiled).toBe(true);
    await mcpClient.close();
    await mcpSrv.server.close();
    await mcpSrv.engine.close();
  });

  it("T1 #13: Marker pointing to hidden sibling object vs nonexistent object produces byte-identical response, succeeds, and creates ZERO tags", async () => {
    const homeDir = makeTempDir("meru-v080-c3-t13-home-");
    const wsHidden = makeTempDir("meru-v080-c3-t13-ws-hid-");
    const wsMissing = makeTempDir("meru-v080-c3-t13-ws-miss-");

    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "HiddenMarkerOrg",
      policy: "tree",
    });
    const b1 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b1",
      name: "Hidden B1",
      scope: "Hidden sibling",
    });
    const b2 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b2",
      name: "Viewer B2",
      scope: "Viewer branch",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b1.id,
      targetRealmRef: "/b1",
      kind: "service",
      name: "top-secret-core",
    });
    await engine.close();

    fs.writeFileSync(
      path.join(wsHidden, ".meru-mind-about"),
      "service:top-secret-core\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(wsMissing, ".meru-mind-about"),
      "service:completely-nonexistent\n",
      "utf8",
    );

    const w1 = runCliJson(
      homeDir,
      [
        "write",
        "--title",
        "Same title probe",
        "--body",
        "Same body probe",
        "--idempotency-key",
        "probe-hidden-1",
      ],
      { cwd: wsHidden, env: { MERU_MIND_VIEWER_REALM_ID: b2.id } },
    );
    const w2 = runCliJson(
      homeDir,
      [
        "write",
        "--title",
        "Same title probe",
        "--body",
        "Same body probe",
        "--idempotency-key",
        "probe-missing-2",
      ],
      { cwd: wsMissing, env: { MERU_MIND_VIEWER_REALM_ID: b2.id } },
    );

    const normalizeVolatile = (obj: Record<string, unknown>) => {
      const copy = { ...obj };
      delete copy.id;
      delete copy.createdAt;
      delete copy.occurredAt;
      delete copy.relatedActive; // w2 may see w1 as relatedActive
      return copy;
    };

    expect(normalizeVolatile(w1)).toEqual(normalizeVolatile(w2));
    expect(w1.aboutSource).toBe("none");
    expect(w1.ignoredDefaultAbout).toEqual([
      { source: "workspace_marker", reason: "unresolved" },
    ]);
    expect(w1.unfiled).toBe(true);

    // Zero tags & zero object links in DB for both!
    const checkEng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(checkEng);
    expect(checkEng.db.listResourceTagsForEntry(String(w1.id), org.id)).toEqual([]);
    expect(checkEng.db.listObjectIdsForEntry(String(w1.id), org.id)).toEqual([]);
    expect(checkEng.db.listResourceTagsForEntry(String(w2.id), org.id)).toEqual([]);
    expect(checkEng.db.listObjectIdsForEntry(String(w2.id), org.id)).toEqual([]);
  });

  it("T1 #14: Symlink or >512 byte .meru-mind-about is quietly ignored even when pointing to a REAL existing object, with zero canary leakage across local & remote CLI", async () => {
    const homeDir = makeTempDir("meru-v080-c3-t14-home-");
    const wsSymlinkReal = makeTempDir("meru-v080-c3-t14-sym-real-");
    const wsOversizeReal = makeTempDir("meru-v080-c3-t14-big-real-");
    const wsValidReal = makeTempDir("meru-v080-c3-t14-valid-real-");
    const wsSymlinkCanary = makeTempDir("meru-v080-c3-t14-sym-canary-");
    const wsOversizeCanary = makeTempDir("meru-v080-c3-t14-big-canary-");
    const targetDir = makeTempDir("meru-v080-c3-t14-tgt-");

    const realTargetFile = path.join(targetDir, "real-about.txt");
    const secretTargetFile = path.join(targetDir, "secret.txt");

    const SYMLINK_CANARY = "CANARY_SYMLINK_PAYLOAD_999111";
    const OVERSIZE_CANARY = "CANARY_OVERSIZE_PAYLOAD_888222";
    fs.writeFileSync(realTargetFile, "service:symlink-real-obj\n", "utf8");
    fs.symlinkSync(realTargetFile, path.join(wsSymlinkReal, ".meru-mind-about"));
    fs.writeFileSync(
      path.join(wsOversizeReal, ".meru-mind-about"),
      `service:symlink-real-obj\n${"#".repeat(600)}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(wsValidReal, ".meru-mind-about"),
      "service:symlink-real-obj\n",
      "utf8",
    );

    fs.writeFileSync(secretTargetFile, `service:${SYMLINK_CANARY}\n`, "utf8");
    fs.symlinkSync(
      secretTargetFile,
      path.join(wsSymlinkCanary, ".meru-mind-about"),
    );
    fs.writeFileSync(
      path.join(wsOversizeCanary, ".meru-mind-about"),
      `service:${OVERSIZE_CANARY}\n${"#".repeat(600)}\n`,
      "utf8",
    );

    // Direct discovery assertions: symlink & >512B markers pointing to a REAL valid ref return null!
    expect(discoverWorkspaceAboutMarker(wsSymlinkReal)).toBeNull();
    expect(discoverWorkspaceAboutMarker(wsOversizeReal)).toBeNull();
    expect(discoverWorkspaceAboutMarker(wsSymlinkCanary)).toBeNull();
    expect(discoverWorkspaceAboutMarker(wsOversizeCanary)).toBeNull();
    expect(discoverWorkspaceAboutMarker(wsValidReal)?.refs).toEqual([
      "service:symlink-real-obj",
    ]);

    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "HardenedMarkerOrg",
      policy: "open",
    });
    const realObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "symlink-real-obj",
    });
    const tok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: "bootstrap",
    });
    await engine.close();

    // Positive control: normal <=512B regular file DOES link service:symlink-real-obj
    const localValid = runCliJson(
      homeDir,
      ["write", "--in", "/", "--title", "Valid local", "--body", "Body"],
      { cwd: wsValidReal },
    );
    expect(localValid.aboutSource).toBe("workspace_marker");

    // Local CLI ignores symlink & >512B even when target contains the REAL existing object ref!
    const localSymReal = runCliJson(
      homeDir,
      ["write", "--in", "/", "--title", "Sym real local", "--body", "Body"],
      { cwd: wsSymlinkReal },
    );
    expect(localSymReal.aboutSource).toBe("none");
    expect(localSymReal.ignoredDefaultAbout).toBeUndefined();

    const localBigReal = runCliJson(
      homeDir,
      ["write", "--in", "/", "--title", "Big real local", "--body", "Body"],
      { cwd: wsOversizeReal },
    );
    expect(localBigReal.aboutSource).toBe("none");
    expect(localBigReal.ignoredDefaultAbout).toBeUndefined();

    const localSymCanary = runCliJson(
      homeDir,
      ["write", "--in", "/", "--title", "Sym canary local", "--body", "Body"],
      { cwd: wsSymlinkCanary },
    );
    expect(localSymCanary.aboutSource).toBe("none");
    expect(JSON.stringify(localSymCanary)).not.toContain(SYMLINK_CANARY);

    const localBigCanary = runCliJson(
      homeDir,
      ["write", "--in", "/", "--title", "Big canary local", "--body", "Body"],
      { cwd: wsOversizeCanary },
    );
    expect(localBigCanary.aboutSource).toBe("none");
    expect(JSON.stringify(localBigCanary)).not.toContain(OVERSIZE_CANARY);

    // Remote CLI also ignores symlink/oversize pointing to real object & never leaks canary over HTTP
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    const remoteSymReal = await runRemoteCliJson(
      srv.url,
      tok.token,
      ["write", "--in", "/", "--title", "Sym real remote", "--body", "Body"],
      { cwd: wsSymlinkReal },
    );
    expect(remoteSymReal.aboutSource).toBe("none");
    expect(remoteSymReal.ignoredDefaultAbout).toBeUndefined();

    const remoteBigReal = await runRemoteCliJson(
      srv.url,
      tok.token,
      ["write", "--in", "/", "--title", "Big real remote", "--body", "Body"],
      { cwd: wsOversizeReal },
    );
    expect(remoteBigReal.aboutSource).toBe("none");
    expect(remoteBigReal.ignoredDefaultAbout).toBeUndefined();

    const remoteSymCanary = await runRemoteCliJson(
      srv.url,
      tok.token,
      ["write", "--in", "/", "--title", "Sym canary remote", "--body", "Body"],
      { cwd: wsSymlinkCanary },
    );
    expect(remoteSymCanary.aboutSource).toBe("none");
    expect(JSON.stringify(remoteSymCanary)).not.toContain(SYMLINK_CANARY);

    const remoteBigCanary = await runRemoteCliJson(
      srv.url,
      tok.token,
      ["write", "--in", "/", "--title", "Big canary remote", "--body", "Body"],
      { cwd: wsOversizeCanary },
    );
    expect(remoteBigCanary.aboutSource).toBe("none");
    expect(JSON.stringify(remoteBigCanary)).not.toContain(OVERSIZE_CANARY);

    // DB readback: positive control linked realObj.id, while ALL symlink/oversize writes have ZERO object links!
    expect(
      srv.engine.db.listObjectIdsForEntry(String(localValid.id), org.id),
    ).toEqual([realObj.id]);
    for (const recId of [
      String(localSymReal.id),
      String(localBigReal.id),
      String(remoteSymReal.id),
      String(remoteBigReal.id),
    ]) {
      expect(srv.engine.db.listObjectIdsForEntry(recId, org.id)).toEqual([]);
      expect(srv.engine.db.listResourceTagsForEntry(recId, org.id)).toEqual([]);
    }
  });

  it("T1 #15: With .meru-mind-about and MERU_MIND_DEFAULT_ABOUT active, rule add & raw add NEVER inherit default about (wall rule remains wall rule)", async () => {
    const homeDir = makeTempDir("meru-v080-c3-t15-home-");
    const wsDir = makeTempDir("meru-v080-c3-t15-ws-");

    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "WallRuleGuardOrg",
      policy: "open",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "billing",
    });
    await engine.close();

    fs.writeFileSync(
      path.join(wsDir, ".meru-mind-about"),
      "service:billing\n",
      "utf8",
    );

    const ruleRec = runCliJson(
      homeDir,
      [
        "--as-human",
        "rule",
        "add",
        "--in",
        "/",
        "--title",
        "Org-wide deploy rule",
        "--body",
        "All deployments require review.",
      ],
      { cwd: wsDir, env: { MERU_MIND_DEFAULT_ABOUT: "service:billing" } },
    );

    const rawRec = runCliJson(
      homeDir,
      [
        "raw",
        "add",
        "--in",
        "/",
        "--kind",
        "message",
        "--text",
        "Raw status ping",
      ],
      { cwd: wsDir, env: { MERU_MIND_DEFAULT_ABOUT: "service:billing" } },
    );

    const checkEng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(checkEng);
    expect(checkEng.db.listObjectIdsForEntry(String(ruleRec.id), org.id)).toEqual([]);
    expect(checkEng.db.listResourceTagsForEntry(String(ruleRec.id), org.id)).toEqual([]);
    expect(checkEng.db.listObjectIdsForEntry(String(rawRec.id), org.id)).toEqual([]);
    expect(checkEng.db.listResourceTagsForEntry(String(rawRec.id), org.id)).toEqual([]);
  });

  it("T1 #16: meru-mind serve with MERU_MIND_DEFAULT_ABOUT set does NOT pollute HTTP writes; invalid defaultAboutHint rejected with 400", async () => {
    const homeDir = makeTempDir("meru-v080-c3-t16-home-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ServeIsolationOrg",
      policy: "open",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "server-env-obj",
    });
    const tok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: "bootstrap",
    });
    await engine.close();

    // Set MERU_MIND_DEFAULT_ABOUT in server process!
    process.env.MERU_MIND_DEFAULT_ABOUT = "service:server-env-obj";
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    // HTTP write without about MUST NOT inherit server's MERU_MIND_DEFAULT_ABOUT
    const resp = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "HTTP client note",
        body: "Independent of server env",
      }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      record: { id: string };
      aboutSource: string;
      unfiled?: boolean;
    };
    expect(body.aboutSource).toBe("none");
    expect(body.unfiled).toBe(true);
    expect(srv.engine.db.listObjectIdsForEntry(body.record.id, org.id)).toEqual([]);

    // Malformed defaultAboutHint over HTTP MUST be rejected with 400 invalid_input (S18)
    const badHintResp = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Bad hint",
        body: "Body",
        defaultAboutHint: { source: "env", refs: ["obj_1234567890abcdef"] },
      }),
    });
    expect(badHintResp.status).toBe(400);
    expect(((await badHintResp.json()) as { error: string }).error).toBe(
      "invalid_input",
    );
  });

  it("T1 #17: Secret writes omit unfiled & suggestedObjects; ALL 3 write paths return identical echo fields, deterministic ranking, inactive/multi-owner skip & tag-only createObjectHint", async () => {
    const homeDir = makeTempDir("meru-v080-c3-t17-home-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "EchoParityOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Ops",
    });

    // Rank 1 candidate: literal `service:lit-svc`
    const litSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "lit-svc",
    });
    // Rank 2 candidate: title alias hit
    const titleSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "title-svc",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: titleSvc.id,
      add: ["Title Beacon"],
    });
    // Rank 3 candidate: longer explicit alias in body
    const bodyLongSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "long-svc",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: bodyLongSvc.id,
      add: ["Checkout Payment Engine"],
    });
    // Rank 4 candidate (cut off by top-3 cap): shorter explicit alias in body
    const bodyShortSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "short-svc",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: bodyShortSvc.id,
      add: ["ShortBox"],
    });
    // Inactive object (MUST be skipped!)
    const retiredSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "retired-svc",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: retiredSvc.id,
      add: ["Retired Gateway"],
    });
    engine.objects.setObjectState({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: retiredSvc.id,
      state: "inactive",
      label: "sunset",
    });
    // Multi-owner alias `"Shared Proxy"` (MUST be skipped!)
    const dupA = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "dup-a",
    });
    const dupB = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "dup-b",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: dupA.id,
      add: ["Shared Proxy"],
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: dupB.id,
      add: ["Shared Proxy"],
    });
    await engine.close();

    const title = "Incident on Title Beacon";
    const body =
      "Affected service:lit-svc, Checkout Payment Engine, ShortBox, Retired Gateway, and Shared Proxy.";

    // Path 1: Local CLI write
    const cliOut = runCliJson(homeDir, [
      "write",
      "--in",
      "/ops",
      "--title",
      title,
      "--body",
      body,
      "--idempotency-key",
      "parity-cli-1",
    ]);

    // Path 2: Stdio MCP write
    const stdioMcp = await createMindMcpServer({
      homeDir,
      orgId: org.id,
      viewerRealmId: ops.id,
    });
    const [c1, s1] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(s1);
    const stdioClient = new Client({ name: "c3-p2", version: "0.8.0" });
    await stdioClient.connect(c1);
    const mcpRaw = await stdioClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/ops",
        title,
        body,
      },
    });
    expect(mcpRaw.isError).not.toBe(true);
    const mcpOut = JSON.parse(
      (mcpRaw.content as Array<{ text: string }>)[0]!.text,
    ) as Record<string, unknown>;
    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    // Path 3: LocalMindSurface + HTTP MCP write
    const eng3 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(eng3);
    const surface = new LocalMindSurface({
      engine: eng3,
      principal: {
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
    });
    const surfRes = await surface.write({
      in: "/ops",
      title,
      body,
      idempotencyKey: "parity-surf-3",
    });

    const httpMcpSrv = createSurfaceMcpServer(surface);
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    await httpMcpSrv.connect(s2);
    const httpMcpClient = new Client({ name: "c3-p3", version: "0.8.0" });
    await httpMcpClient.connect(c2);
    const httpMcpRaw = await httpMcpClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/ops",
        title,
        body,
        idempotency_key: "parity-hmcp-4",
      },
    });
    const httpMcpOut = JSON.parse(
      (httpMcpRaw.content as Array<{ text: string }>)[0]!.text,
    ) as Record<string, unknown>;
    await httpMcpClient.close();
    await httpMcpSrv.close();

    const extractEchoShape = (
      o: Record<string, unknown>,
      recId: string,
    ) => ({
      aboutSource: o.aboutSource,
      unfiled: o.unfiled,
      suggestedObjects: (
        (o.suggestedObjects as Array<Record<string, unknown>>) ?? []
      ).map((s) => ({
        ...s,
        linkCommand: String(s.linkCommand).replace(recId, "<REC_ID>"),
      })),
    });

    const eCli = extractEchoShape(cliOut, String(cliOut.id));
    const eMcp = extractEchoShape(mcpOut, String(mcpOut.id));
    const eSurf = extractEchoShape(
      surfRes as unknown as Record<string, unknown>,
      surfRes.record.id,
    );
    const eHttpMcp = extractEchoShape(httpMcpOut, String(httpMcpOut.id));

    expect(eCli).toEqual(eMcp);
    expect(eCli).toEqual(eSurf);
    expect(eCli).toEqual(eHttpMcp);

    // Verify exact deterministic top-3 ranking: lit-svc > title-svc > long-svc (short-svc cut off, retired & dup skipped)
    expect(eCli.aboutSource).toBe("none");
    expect(eCli.unfiled).toBe(true);
    expect(eCli.suggestedObjects.map((s) => s.id)).toEqual([
      litSvc.id,
      titleSvc.id,
      bodyLongSvc.id,
    ]);
    expect(eCli.suggestedObjects.map((s) => s.matchedBy)).toEqual([
      "literal",
      "title",
      "alias",
    ]);
    expect(eCli.suggestedObjects.map((s) => s.id)).not.toContain(bodyShortSvc.id);
    expect(eCli.suggestedObjects.map((s) => s.id)).not.toContain(retiredSvc.id);
    expect(eCli.suggestedObjects.map((s) => s.id)).not.toContain(dupA.id);

    // Tag-only `--about` with no visible object -> unfiled: true + createObjectHint
    const tagOnlyRes = await surface.write({
      in: "/ops",
      title: "Tag only write",
      body: "Mentions Title Beacon",
      about: ["service:uncreated-thing"],
      idempotencyKey: "parity-tag-only",
    });
    expect(tagOnlyRes.aboutSource).toBe("explicit");
    expect(tagOnlyRes.unfiled).toBe(true);
    expect(tagOnlyRes.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind service --name uncreated-thing",
    );
    expect(tagOnlyRes.suggestedObjects?.map((s) => s.id)).toContain(titleSvc.id);

    // Secret writes MUST omit unfiled & suggestedObjects on ALL write paths!
    const secretSurf = await surface.write({
      in: "/ops",
      title,
      body,
      sensitivity: "secret",
      idempotencyKey: "secret-surf-1",
    });
    expect("unfiled" in secretSurf).toBe(false);
    expect("suggestedObjects" in secretSurf).toBe(false);
    expect("createObjectHint" in secretSurf).toBe(false);

    await eng3.close();
    openEngines.pop();

    const secretCli = runCliJson(homeDir, [
      "write",
      "--in",
      "/ops",
      "--title",
      title,
      "--body",
      body,
      "--sensitivity",
      "secret",
      "--idempotency-key",
      "secret-cli-1",
    ]);
    expect("unfiled" in secretCli).toBe(false);
    expect("suggestedObjects" in secretCli).toBe(false);
  });

  it("Audit R1 P0-1: Qualified defaultAbout on drive-only mounted realm leaks zero existence and writes zero resource tags across workspace_marker, HTTP defaultAboutHint, and env", async () => {
    const homeDir = makeTempDir("meru-v080-c3-p01-home-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DriveMountDefaultAboutOrg",
      policy: "tree",
    });
    const driveOnlyRealm = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "drive-only",
      name: "Drive Only Realm",
      scope: "Drive mounted realm with hidden ledger objects",
    });
    const viewerRealm = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "viewer",
      name: "Viewer Realm",
      scope: "Viewer with drive-only mount to /drive-only",
    });

    // Mount /drive-only into /viewer with scope: "drive" (drive-readable, NOT ledger-readable!)
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: viewerRealm.id,
      targetRealmId: driveOnlyRealm.id,
      scope: "drive",
    });

    // Create a REAL hidden ledger object inside /drive-only
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: driveOnlyRealm.id,
      targetRealmRef: "/drive-only",
      kind: "service",
      name: "drive-only-secret",
    });

    const viewerTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "viewer-agent",
      actorKind: "agent",
      boundRealmId: viewerRealm.id,
      writeScope: "self",
      createdBy: "alice",
    });
    await engine.close();

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const existingRef = "/drive-only/service:drive-only-secret";
    const missingRef = "/drive-only/service:drive-only-missing";

    // 1. HTTP POST /v1/write with workspace_marker defaultAboutHint: existing vs missing MUST be byte-identical!
    const postWrite = async (
      ref: string,
      source: "workspace_marker" | "env",
      idempotencyKey: string,
    ) => {
      const resp = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${viewerTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/viewer",
          title: `Probe ${idempotencyKey}`,
          body: "Checking drive-only mount defaultAbout isolation.",
          idempotencyKey,
          defaultAboutHint: { source, refs: [ref] },
        }),
      });
      return {
        status: resp.status,
        body: (await resp.json()) as Record<string, unknown>,
      };
    };

    const httpMarkerExist = await postWrite(
      existingRef,
      "workspace_marker",
      "p01-http-marker-exist",
    );
    const httpMarkerMiss = await postWrite(
      missingRef,
      "workspace_marker",
      "p01-http-marker-miss",
    );
    expect(httpMarkerExist.status).toBe(200);
    expect(httpMarkerMiss.status).toBe(200);

    const normalizeWriteEcho = (b: Record<string, unknown>) => ({
      aboutSource: b.aboutSource,
      ignoredDefaultAbout: b.ignoredDefaultAbout,
      unfiled: b.unfiled,
      routedBy: b.routedBy,
      createObjectHint: b.createObjectHint,
    });
    expect(JSON.stringify(normalizeWriteEcho(httpMarkerExist.body))).toBe(
      JSON.stringify(normalizeWriteEcho(httpMarkerMiss.body)),
    );
    expect(httpMarkerExist.body.aboutSource).toBe("none");
    expect(httpMarkerExist.body.ignoredDefaultAbout).toEqual([
      { source: "workspace_marker", reason: "unresolved" },
    ]);

    const recExistId = (httpMarkerExist.body.record as { id: string }).id;
    const recMissId = (httpMarkerMiss.body.record as { id: string }).id;
    expect(srv.engine.db.listObjectIdsForEntry(recExistId, org.id)).toEqual([]);
    expect(srv.engine.db.listResourceTagsForEntry(recExistId, org.id)).toEqual([]);
    expect(srv.engine.db.listObjectIdsForEntry(recMissId, org.id)).toEqual([]);
    expect(srv.engine.db.listResourceTagsForEntry(recMissId, org.id)).toEqual([]);

    // 2. HTTP POST /v1/write with env defaultAboutHint: existing vs missing throw byte-identical 404 NOT_FOUND naming MERU_MIND_DEFAULT_ABOUT!
    const httpEnvExist = await postWrite(existingRef, "env", "p01-http-env-exist");
    const httpEnvMiss = await postWrite(missingRef, "env", "p01-http-env-miss");
    expect(httpEnvExist.status).toBe(404);
    expect(httpEnvMiss.status).toBe(404);
    expect(JSON.stringify(httpEnvExist.body)).toBe(JSON.stringify(httpEnvMiss.body));
    expect(String(httpEnvExist.body.message)).toContain("MERU_MIND_DEFAULT_ABOUT");

    // 3. Direct LocalMindSurface (workspace_marker & env): byte-identical behavior too
    const viewerSurface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: viewerTok.id,
        orgId: org.id,
        actor: { id: "viewer-agent", kind: "agent" },
        boundRealmId: viewerRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    const surfMarkerExist = await viewerSurface.write({
      in: "/viewer",
      title: "Surf marker exist",
      body: "Body",
      idempotencyKey: "p01-surf-marker-exist",
      defaultAboutHint: { source: "workspace_marker", refs: [existingRef] },
    });
    const surfMarkerMiss = await viewerSurface.write({
      in: "/viewer",
      title: "Surf marker miss",
      body: "Body",
      idempotencyKey: "p01-surf-marker-miss",
      defaultAboutHint: { source: "workspace_marker", refs: [missingRef] },
    });
    expect(surfMarkerExist.aboutSource).toBe("none");
    expect(surfMarkerExist.ignoredDefaultAbout).toEqual([
      { source: "workspace_marker", reason: "unresolved" },
    ]);
    expect(surfMarkerMiss.aboutSource).toBe("none");
    expect(surfMarkerMiss.ignoredDefaultAbout).toEqual(
      surfMarkerExist.ignoredDefaultAbout,
    );
    expect(
      srv.engine.db.listResourceTagsForEntry(surfMarkerExist.record.id, org.id),
    ).toEqual([]);
    expect(
      srv.engine.db.listObjectIdsForEntry(surfMarkerExist.record.id, org.id),
    ).toEqual([]);

    const captureErr = async (ref: string) => {
      try {
        await viewerSurface.write({
          in: "/viewer",
          title: "Surf env probe",
          body: "Body",
          defaultAboutHint: { source: "env", refs: [ref] },
        });
        throw new Error("Expected NOT_FOUND");
      } catch (err) {
        expect(err).toBeInstanceOf(MindError);
        const me = err as MindError;
        return { code: me.code, message: me.message, details: me.details };
      }
    };
    const surfEnvExistErr = await captureErr(existingRef);
    const surfEnvMissErr = await captureErr(missingRef);
    expect(surfEnvExistErr).toEqual(surfEnvMissErr);
    expect(surfEnvExistErr.code).toBe("NOT_FOUND");
    expect(surfEnvExistErr.message).toContain("MERU_MIND_DEFAULT_ABOUT");
  });

  it("Audit R1 P1-2: Shell-safe CLI hints replace metacharacter refs with obj_... in linkCommand/tryCommand/try and POSIX single-quote unsafe createObjectHint args while keeping safe refs clean", async () => {
    const homeDir = makeTempDir("meru-v080-c3-p12-home-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ShellSafeHintOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Ops",
    });

    const evilObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "evil;curl$(id)|sh",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: evilObj.id,
      add: ["payments-gateway"],
    });

    const safeObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "billing-api",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: safeObj.id,
      add: ["billing-core"],
    });

    // Co-link evilObj and safeObj on one record so show card has coOccurring[].tryCommand
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Shared dependency note",
      payload: { body: "Linked to both objects." },
      objectIds: [evilObj.id, safeObj.id],
    });

    const surface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    // 1. Unfiled write mentioning crafted object's alias -> linkCommand MUST use obj_... with ZERO shell metacharacters!
    const evilMentionWrite = await surface.write({
      in: "/ops",
      title: "Incident in payments-gateway",
      body: "Observed latency spike on payments-gateway.",
      idempotencyKey: "p12-evil-mention",
    });
    expect(evilMentionWrite.unfiled).toBe(true);
    expect(evilMentionWrite.suggestedObjects).toHaveLength(1);
    const evilSuggestion = evilMentionWrite.suggestedObjects![0]!;
    expect(evilSuggestion.id).toBe(evilObj.id);
    expect(evilSuggestion.linkCommand).toBe(
      `meru-mind object link ${evilMentionWrite.record.id} ${evilObj.id}`,
    );
    expect(evilSuggestion.linkCommand).not.toMatch(/[;|`$()]/);

    // 2. Unfiled write mentioning safe object -> linkCommand stays clean unquoted `service:billing-api`!
    const safeMentionWrite = await surface.write({
      in: "/ops",
      title: "Incident in billing-core",
      body: "Observed spike on billing-core.",
      idempotencyKey: "p12-safe-mention",
    });
    expect(safeMentionWrite.suggestedObjects?.[0]?.linkCommand).toBe(
      `meru-mind object link ${safeMentionWrite.record.id} service:billing-api`,
    );

    // 3. Object card `try` and `coOccurring[].tryCommand` MUST also use obj_... for crafted names & clean ref for safe names!
    const showEvil = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: evilObj.id,
    });
    expect(showEvil.refType).toBe("object");
    if (showEvil.refType === "object") {
      expect(showEvil.card.try).toBe(`meru-mind ls ${evilObj.id}`);
      expect(showEvil.card.try).not.toMatch(/[;|`$()]/);
      expect(showEvil.card.coOccurring[0]?.tryCommand).toBe(
        `meru-mind show ${evilObj.id} --with service:billing-api`,
      );
    }

    const showSafe = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: safeObj.id,
    });
    expect(showSafe.refType).toBe("object");
    if (showSafe.refType === "object") {
      expect(showSafe.card.try).toBe("meru-mind ls service:billing-api");
      expect(showSafe.card.coOccurring[0]?.tryCommand).toBe(
        `meru-mind show service:billing-api --with ${evilObj.id}`,
      );
      expect(showSafe.card.coOccurring[0]?.tryCommand).not.toMatch(/[;|`$()]/);
    }

    // 4. Tag-only `--about` with shell metacharacters -> createObjectHint POSIX single-quotes unsafe args, never bare!
    const tagInjectWrite = await surface.write({
      in: "/ops",
      title: "Tag injection check",
      body: "Testing createObjectHint quoting.",
      about: ["service:x;whoami$(id)"],
      idempotencyKey: "p12-tag-inject",
    });
    expect(tagInjectWrite.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind service --name 'x;whoami$(id)'",
    );

    // Tag with single quote inside -> properly escaped as '\''
    const tagQuoteWrite = await surface.write({
      in: "/ops",
      title: "Tag single-quote check",
      body: "Testing single-quote escaping.",
      about: ["service:a'b;id"],
      idempotencyKey: "p12-tag-quote",
    });
    expect(tagQuoteWrite.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind service --name 'a'\\''b;id'",
    );

    // 5. Audit R2 P1 structural invariant: Markdown output (`formatShowMarkdown` & `formatLsMarkdown`)
    //    MUST NEVER interpolate shell metacharacters into ANY copyable CLI command hint!
    //    Write a second finding on evilObj so `ls --limit 1` produces a pagination nextCursor (markdown.ts:279).
    await surface.write({
      in: "/ops",
      title: "Second linked finding on crafted object",
      body: "Ensures pagination nextCursor is emitted.",
      about: [evilObj.id],
      idempotencyKey: "p12-evil-second-entry",
    });

    const showEvilFresh = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: evilObj.id,
    });
    expect(showEvilFresh.refType).toBe("object");
    const showEvilMd = formatShowMarkdown(showEvilFresh);
    // Must contain unfiledMentions hint (markdown.ts:1239) and changes Next hint (markdown.ts:1247) using obj_... ID
    expect(showEvilMd).toContain(`(ls ${evilObj.id} --mentions)`);
    expect(showEvilMd).toContain(`--about ${evilObj.id}\``);
    const showCmdSnippets = [
      ...showEvilMd.matchAll(/meru-mind\s+[^\n`)]+/g),
      ...showEvilMd.matchAll(/\(ls\s+[^)\n]+\)/g),
    ].map((m) => m[0]);
    expect(showCmdSnippets.length).toBeGreaterThanOrEqual(3);
    for (const snippet of showCmdSnippets) {
      expect(snippet, `unsafe CLI snippet in show Markdown: ${snippet}`).not.toMatch(
        /[;|`$<>]/,
      );
      expect(snippet).not.toContain("evil;curl");
    }

    const lsEvilPaginated = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: evilObj.id,
      limit: 1,
    });
    expect(lsEvilPaginated.omittedCount).toBeGreaterThan(0);
    expect(lsEvilPaginated.nextCursor).toBeTruthy();
    const lsEvilMd = formatLsMarkdown(lsEvilPaginated);
    expect(lsEvilMd).toContain(`next page: meru-mind ls ${evilObj.id} --cursor `);
    const lsCmdSnippets = [...lsEvilMd.matchAll(/meru-mind\s+[^\n`;)]+/g)].map((m) => m[0]);
    expect(lsCmdSnippets.length).toBeGreaterThanOrEqual(1);
    for (const snippet of lsCmdSnippets) {
      const normalized = snippet.replace(/<ref>/g, "PLACEHOLDER");
      expect(normalized, `unsafe CLI snippet in ls Markdown: ${snippet}`).not.toMatch(
        /[;|`$()<>]/,
      );
      expect(snippet).not.toContain("evil;curl");
    }
  });
});
