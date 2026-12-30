import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  formatCreateObjectHint,
  resolveAccessScope,
  startMindServer,
  type Actor,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import {
  BASH_SHELL,
  findHardcodedShellPathViolations,
  REPLAY_SHELLS,
  resolveReplayShells,
} from "./helpers/shells.js";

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
  envOverrides: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_PATH, ...args],
      {
        env: {
          ...process.env,
          MERU_MIND_ENABLE_VECTOR: "0",
          ...envOverrides,
        },
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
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

const humanAdmin: Actor = { id: "alice", kind: "human", role: "admin" };

describe("v0.8.14 — Non-Leaf Omitted-`--in` Guard, Wire Details Parity & CI Shell Portability", () => {
  it("1. Rejects omitted-`--in` object create on non-leaf realms across remote CLI, HTTP POST /v1/objects, and local CLI with full wire details and non-guessing try:", async () => {
    const homeDir = makeTempDir("meru-v0814-nonleaf-");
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
    const ops = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: acme.id,
      slug: "ops",
      name: "Ops",
    });
    const infra = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: acme.id,
      slug: "infra",
      name: "Infra",
    });
    const parentPlatform = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: acme.id,
      targetRealmRef: acme.path,
      kind: "system",
      name: "platform",
      writeScope: "subtree",
    });

    const acmeAgent = srv.createToken({
      actorId: "acme-agent",
      actorKind: "agent",
      boundRealmId: acme.id,
      writeScope: "subtree",
    });
    const beforeCount = srv.engine.db.listObjects({ orgId: org.id }).length;

    // A. Remote CLI omitting `--in` (with `--parent`, `--if-not-exists`, and leading-`-` name)
    const remoteCliRes = await runCli(
      [
        "object",
        "create",
        "--kind",
        "service",
        "--name=-edge-gw",
        "--parent",
        "system:platform",
        "--if-not-exists",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: acmeAgent.token },
    );
    expect(remoteCliRes.exitCode).not.toBe(0);
    const remoteCliErr = JSON.parse(remoteCliRes.stderr || remoteCliRes.stdout) as {
      error: string;
      message: string;
      candidates?: string[];
      try?: string;
      details?: {
        reason?: string;
        boundRealmPath?: string;
        childRealms?: string[];
        totalChildRealms?: number;
      };
    };
    expect(remoteCliErr.error).toBe("invalid_input");
    expect(remoteCliErr.message).toContain('"/acme"');
    expect(remoteCliErr.message).toContain("/acme/infra, /acme/ops");
    expect(remoteCliErr.candidates).toBeUndefined();
    expect(remoteCliErr.details).toEqual({
      reason: "explicit_realm_required",
      boundRealmPath: "/acme",
      childRealms: [infra.path, ops.path],
      totalChildRealms: 2,
    });
    expect(remoteCliErr.try).toBe(
      `meru-mind object create --in <realm> --kind service --name='-edge-gw' --parent ${parentPlatform.id} --if-not-exists`,
    );
    expect(remoteCliErr.try).not.toContain("/acme");
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(beforeCount);

    // A2. Text-mode remote CLI (no --json) preserves reason, boundRealm, full capped childRealms count, and try:
    const remoteCliTextRes = await runCli(
      ["object", "create", "--kind", "issue", "--name", "OPS-TEXT-1"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: acmeAgent.token },
    );
    expect(remoteCliTextRes.exitCode).not.toBe(0);
    const remoteTextOut = remoteCliTextRes.stderr || remoteCliTextRes.stdout;
    expect(remoteTextOut).toContain("error: invalid_input");
    expect(remoteTextOut).toContain("reason: explicit_realm_required");
    expect(remoteTextOut).toContain("boundRealm: /acme");
    expect(remoteTextOut).toContain("childRealms (2/2): /acme/infra, /acme/ops");
    expect(remoteTextOut).toContain(
      "try: meru-mind object create --in <realm> --kind issue --name OPS-TEXT-1",
    );

    // B. HTTP POST /v1/objects omitting `in` preserves exact wire details
    const httpRes = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${acmeAgent.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "issue", name: "OPS-99" }),
    });
    expect(httpRes.status).toBe(400);
    const httpErr = (await httpRes.json()) as typeof remoteCliErr;
    expect(httpErr.error).toBe("invalid_input");
    expect(httpErr.details).toEqual({
      reason: "explicit_realm_required",
      boundRealmPath: "/acme",
      childRealms: ["/acme/infra", "/acme/ops"],
      totalChildRealms: 2,
    });
    expect(httpErr.try).toBe("meru-mind object create --in <realm> --kind issue --name OPS-99");
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(beforeCount);

    // C. Explicit `--in /acme` (org-level object) and `--in /acme/ops` (child realm) BOTH succeed
    const explicitRoot = await runCli(
      ["object", "create", "--in", "/acme", "--kind", "person", "--name", "sam-lin", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: acmeAgent.token },
    );
    expect(explicitRoot.exitCode).toBe(0);
    const explicitChild = await runCli(
      ["object", "create", "--in", "/acme/ops", "--kind", "issue", "--name", "OPS-99", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: acmeAgent.token },
    );
    expect(explicitChild.exitCode).toBe(0);

    // D. Leaf realm (`/acme/ops`) allows omitting `--in`
    const opsLeafAgent = srv.createToken({
      actorId: "ops-leaf-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
    });
    const leafCreate = await runCli(
      ["object", "create", "--kind", "issue", "--name", "OPS-100", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsLeafAgent.token },
    );
    expect(leafCreate.exitCode).toBe(0);
    expect((JSON.parse(leafCreate.stdout) as { realmId: string }).realmId).toBe(ops.id);

    // E. Local direct-DB CLI on a separate non-leaf store enforces the exact same guard & wire details
    const localHome = makeTempDir("meru-v0814-local-");
    const localEng = await createMindEngine({ homeDir: localHome, enableVector: false });
    const localOrg = localEng.ledger.createOrg({ name: "LocalOrg", policy: "open" });
    localEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: localOrg.org.id,
      parentId: localOrg.rootRealm.id,
      slug: "backend",
      name: "Backend",
    });
    await localEng.close();

    const localFail = await runCli(
      ["object", "create", "--kind", "service", "--name", "search-router", "--json"],
      { MERU_MIND_HOME: localHome, MERU_MIND_URL: undefined, MERU_MIND_TOKEN: undefined },
    );
    expect(localFail.exitCode).not.toBe(0);
    const localErr = JSON.parse(localFail.stderr || localFail.stdout) as typeof remoteCliErr;
    expect(localErr.error).toBe("invalid_input");
    expect(localErr.details).toEqual({
      reason: "explicit_realm_required",
      boundRealmPath: "/",
      childRealms: ["/backend"],
      totalChildRealms: 1,
    });
    expect(localErr.try).toBe(
      "meru-mind object create --in <realm> --kind service --name search-router",
    );

    // E2. Text-mode local CLI (no --json) also preserves structured reason, boundRealm, childRealms count, and try:
    const localFailText = await runCli(
      ["object", "create", "--kind", "service", "--name", "search-router"],
      { MERU_MIND_HOME: localHome, MERU_MIND_URL: undefined, MERU_MIND_TOKEN: undefined },
    );
    expect(localFailText.exitCode).not.toBe(0);
    const localTextOut = localFailText.stderr || localFailText.stdout;
    expect(localTextOut).toContain("reason: explicit_realm_required");
    expect(localTextOut).toContain("boundRealm: /");
    expect(localTextOut).toContain("childRealms (1/1): /backend");
    expect(localTextOut).toContain(
      "try: meru-mind object create --in <realm> --kind service --name search-router",
    );
  });

  it("2. Predicate boundaries: open /inbox exclusion, tree /inbox inclusion, archived children, hidden-child zero oracle, tree self-token on /, and mounted realms", async () => {
    // A. Open org with ONLY `/` + `/inbox` -> `/` behaves as a leaf!
    const openHome = makeTempDir("meru-v0814-open-inbox-");
    const openEng = await createMindEngine({ homeDir: openHome, enableVector: false });
    openEngines.push(openEng);
    const { org: openOrg, rootRealm: openRoot } = openEng.ledger.createOrg({
      name: "SoloOpenOrg",
      policy: "open",
    });
    openEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: openOrg.id,
      parentId: openRoot.id,
      slug: "inbox",
      name: "Inbox",
    });
    const soloObj = openEng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: openRoot.id,
      kind: "service",
      name: "solo-api",
    });
    expect(soloObj.realmId).toBe(openRoot.id);

    // Add a real child `/ops` -> `/` is now non-leaf, AND `/inbox` is excluded from `childRealms`
    const openOps = openEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: openOrg.id,
      parentId: openRoot.id,
      slug: "ops",
      name: "Ops",
    });
    let openNonLeafErr: unknown;
    try {
      openEng.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: openRoot.id,
        kind: "service",
        name: "second-api",
      });
    } catch (err) {
      openNonLeafErr = err;
    }
    expect(openNonLeafErr).toMatchObject({
      code: "INVALID_INPUT",
      details: {
        reason: "explicit_realm_required",
        boundRealmPath: "/",
        childRealms: ["/ops"],
        totalChildRealms: 1,
      },
    });

    // Archive `/ops` -> all non-inbox children are archived, so `/` behaves as leaf again
    openEng.ledger.archiveRealm({
      orgId: openOrg.id,
      realmId: openOps.id,
      actor: humanAdmin,
    });
    const afterArchiveObj = openEng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: openRoot.id,
      kind: "service",
      name: "post-archive-api",
    });
    expect(afterArchiveObj.realmId).toBe(openRoot.id);

    // B. Tree mode:
    //  - `/inbox` is an ordinary realm in tree mode (makes `/` non-leaf!)
    //  - `writeScope: "self"` token bound to `/` STILL triggers the guard (no writability bug!)
    //  - Hidden child realms (outside scopeCeiling) NEVER trigger the guard (zero existence oracle!)
    //  - Mounted realm without direct SQL child does NOT trigger the guard!
    const treeHome = makeTempDir("meru-v0814-tree-predicates-");
    const srv = await startMindServer({
      homeDir: treeHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db.listRealms().find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({ actor: humanAdmin, orgId: org.id, policy: "tree" });

    const treeInbox = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "inbox",
      name: "Tree Inbox",
    });
    const teamA = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "team-b",
      name: "Team B",
    });
    const teamBChild = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: teamB.id,
      slug: "secret-child",
      name: "Secret Child",
    });
    // Mount `/team-b/secret-child` onto leaf `/team-a` (mount MUST NOT make `/team-a` non-leaf)
    srv.engine.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: teamA.id,
      targetRealmId: teamBChild.id,
      alias: "shared-ref",
    });

    // 1) Tree-mode root token (`writeScope: "self"`): MUST reject omitted `--in` and list `/inbox`, `/team-a`, `/team-b`
    const rootSelfTok = srv.createToken({
      actorId: "root-self-agent",
      actorKind: "agent",
      boundRealmId: root.id,
      writeScope: "self",
    });
    const rootSelfHttp = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootSelfTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "service", name: "root-probe" }),
    });
    expect(rootSelfHttp.status).toBe(400);
    const rootSelfErr = (await rootSelfHttp.json()) as {
      error: string;
      details?: { reason?: string; childRealms?: string[]; totalChildRealms?: number };
    };
    expect(rootSelfErr.details).toEqual({
      reason: "explicit_realm_required",
      boundRealmPath: "/",
      childRealms: [treeInbox.path, teamA.path, teamB.path],
      totalChildRealms: 3,
    });

    // 2) Leaf `/team-a` with mounted `/team-b/secret-child`: omitted `--in` MUST succeed (mounts != direct children)
    const teamATok = srv.createToken({
      actorId: "team-a-agent",
      actorKind: "agent",
      boundRealmId: teamA.id,
      writeScope: "self",
    });
    const mountedLeafRes = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teamATok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "service", name: "team-a-svc" }),
    });
    expect(mountedLeafRes.status).toBe(200);

    // 3) Hidden child zero-oracle: complete AccessScope ceiling keeping `/team-b` readable while hiding `/team-b/secret-child`
    const fullTeamBScope = resolveAccessScope({
      realms: srv.engine.db.listRealms(),
      mounts: srv.engine.db.listMounts(),
      orgPolicy: "tree",
      viewerRealmId: teamB.id,
    });
    const hiddenChildCeiling = {
      ...fullTeamBScope,
      descendantIds: fullTeamBScope.descendantIds.filter((id) => id !== teamBChild.id),
      readableLedgerIds: fullTeamBScope.readableLedgerIds.filter((id) => id !== teamBChild.id),
      readableDriveIds: fullTeamBScope.readableDriveIds.filter((id) => id !== teamBChild.id),
      readableSeabedIds: fullTeamBScope.readableSeabedIds.filter((id) => id !== teamBChild.id),
    };
    // Prove the ceiling genuinely keeps `/team-b` readable while selectively hiding `/team-b/secret-child`
    expect(
      srv.engine.objects.resolveRealmRef({
        viewerRealmId: teamB.id,
        ref: teamB.path,
        scopeCeiling: hiddenChildCeiling,
      }).id,
    ).toBe(teamB.id);
    expect(() =>
      srv.engine.objects.resolveRealmRef({
        viewerRealmId: teamB.id,
        ref: teamBChild.path,
        scopeCeiling: hiddenChildCeiling,
      }),
    ).toThrow(/not found/i);

    const ceilingObj = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: teamB.id,
      kind: "service",
      name: "ceiling-leaf-svc",
      scopeCeiling: hiddenChildCeiling,
    });
    expect(ceilingObj.realmId).toBe(teamB.id);

    // 4) Masked-ancestor scopeCeiling: same-realm CONFLICT MUST sanitize targetRealm path (never leak hidden ancestor slug!)
    const secretAncestor = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "masked-ancestor-xyz",
      name: "Masked Ancestor",
    });
    const visibleBound = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: secretAncestor.id,
      slug: "visible-bound",
      name: "Visible Bound",
    });
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: visibleBound.id,
      targetRealmRef: visibleBound.path,
      kind: "service",
      name: "dup-svc",
    });
    const boundBaseScope = resolveAccessScope({
      realms: srv.engine.db.listRealms(),
      mounts: srv.engine.db.listMounts(),
      orgPolicy: "tree",
      viewerRealmId: visibleBound.id,
    });
    const maskedAncestorCeiling = {
      ...boundBaseScope,
      ancestorIds: boundBaseScope.ancestorIds.filter((id) => id !== secretAncestor.id),
      readableLedgerIds: boundBaseScope.readableLedgerIds.filter((id) => id !== secretAncestor.id),
      readableDriveIds: boundBaseScope.readableDriveIds.filter((id) => id !== secretAncestor.id),
      readableSeabedIds: boundBaseScope.readableSeabedIds.filter((id) => id !== secretAncestor.id),
    };
    let conflictMsg = "";
    try {
      srv.engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: visibleBound.id,
        kind: "service",
        name: "dup-svc",
        scopeCeiling: maskedAncestorCeiling,
      });
    } catch (err) {
      conflictMsg = err instanceof Error ? err.message : String(err);
    }
    expect(conflictMsg).toContain("already exists");
    expect(conflictMsg).not.toContain("masked-ancestor-xyz");

    // 5) Archived realm under masked ancestor: assertWriteAccess MUST NOT leak hidden ancestor slug in message or try:
    srv.engine.ledger.archiveRealm({
      orgId: org.id,
      realmId: visibleBound.id,
      actor: humanAdmin,
    });
    let archivedErrObj: { message?: string; details?: { try?: string } } = {};
    try {
      srv.engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: visibleBound.id,
        kind: "service",
        name: "archived-probe-svc",
        scopeCeiling: maskedAncestorCeiling,
      });
    } catch (err) {
      archivedErrObj = err as { message?: string; details?: { try?: string } };
    }
    expect(archivedErrObj.message).toContain("archived");
    expect(archivedErrObj.message).not.toContain("masked-ancestor-xyz");
    expect(archivedErrObj.details?.try).toBe("meru-mind realm unarchive <realm> --as-human");

    // 5b) Archived masked ancestor with custom realm ID equal to its slug:
    //     assertWriteAccess MUST NOT disclose hidden ancestor ID/slug in message, try:, OR details.archivedRealmId!
    const secretArchiveParent = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: root.id,
      slug: "masked-archive-slug",
      name: "Masked Archive Parent",
      id: "masked-archive-slug",
    });
    const secretArchiveChild = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: secretArchiveParent.id,
      slug: "child-under-archived",
      name: "Child Under Archived",
    });
    const archiveChildScope = resolveAccessScope({
      realms: srv.engine.db.listRealms(),
      mounts: srv.engine.db.listMounts(),
      orgPolicy: "tree",
      viewerRealmId: secretArchiveChild.id,
    });
    const archiveMaskedCeiling = {
      ...archiveChildScope,
      ancestorIds: archiveChildScope.ancestorIds.filter((id) => id !== secretArchiveParent.id),
      readableLedgerIds: archiveChildScope.readableLedgerIds.filter((id) => id !== secretArchiveParent.id),
      readableDriveIds: archiveChildScope.readableDriveIds.filter((id) => id !== secretArchiveParent.id),
      readableSeabedIds: archiveChildScope.readableSeabedIds.filter((id) => id !== secretArchiveParent.id),
    };
    srv.engine.ledger.archiveRealm({
      orgId: org.id,
      realmId: secretArchiveParent.id,
      actor: humanAdmin,
    });
    let maskedAncErr: { message?: string; details?: { try?: string; archivedRealmId?: string } } = {};
    try {
      srv.engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: secretArchiveChild.id,
        kind: "service",
        name: "archived-anc-probe",
        scopeCeiling: archiveMaskedCeiling,
      });
    } catch (err) {
      maskedAncErr = err as { message?: string; details?: { try?: string; archivedRealmId?: string } };
    }
    expect(maskedAncErr.message).toContain("archived");
    expect(maskedAncErr.message).not.toContain("masked-archive-slug");
    expect(maskedAncErr.details?.try).toBe("meru-mind realm unarchive <realm> --as-human");
    expect(maskedAncErr.details?.archivedRealmId).toBeUndefined();
    expect(JSON.stringify(maskedAncErr.details)).not.toContain("masked-archive-slug");

    // 6) Unreadable implicit viewerRealm under `scopeCeiling` (e.g. ceiling hides bound parent while exposing child):
    //    MUST fail closed with opaque NOT_FOUND — never disclose `@mounted/<bound-slug>`!
    const parentMaskedCeiling = {
      ...fullTeamBScope,
      readableLedgerIds: [teamBChild.id],
      readableDriveIds: [teamBChild.id],
      readableSeabedIds: [teamBChild.id],
    };
    let unreadableErrMsg = "";
    try {
      srv.engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: teamB.id,
        kind: "service",
        name: "unreadable-parent-probe",
        scopeCeiling: parentMaskedCeiling,
      });
    } catch (err) {
      unreadableErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(unreadableErrMsg).toBe("Realm not found in visible scope");
    expect(unreadableErrMsg).not.toContain("team-b");

    // 7) Explicit child target when bound parent `teamB` is masked by `scopeCeiling` (self writeScope):
    //    ACCESS_DENIED MUST NOT disclose masked `viewerRealmId` in message OR details!
    let maskedViewerDenied: { code?: string; message?: string; details?: Record<string, unknown> } = {};
    try {
      srv.engine.objects.createObject({
        actor: { id: "self-agent", kind: "agent" },
        viewerRealmId: teamB.id,
        targetRealmRef: teamBChild.id,
        writeScope: "self",
        kind: "service",
        name: "masked-viewer-denied",
        scopeCeiling: parentMaskedCeiling,
      });
    } catch (err) {
      maskedViewerDenied = err as { code?: string; message?: string; details?: Record<string, unknown> };
    }
    expect(maskedViewerDenied.code).toBe("ACCESS_DENIED");
    expect(maskedViewerDenied.message).not.toContain(teamB.id);
    expect(maskedViewerDenied.details?.viewerRealmId).toBeUndefined();
    expect(JSON.stringify(maskedViewerDenied.details)).not.toContain(teamB.id);
  });

  it("3. Normalizes empty `--in` (`empty_realm_ref`), preserves precedence + v0.8.13 wire details (`object_exists_in_other_realm`), caps >20 child realms, and removes hardcoded `/ops` from refs hints", async () => {
    const homeDir = makeTempDir("meru-v0814-precedence-");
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

    const opsLeafTok = srv.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "self",
    });
    const rootTok = srv.createToken({
      actorId: "root-agent",
      actorKind: "agent",
      boundRealmId: root.id,
      writeScope: "self",
    });

    // A. Empty `--in ""` / `--in "   "` / HTTP `in: ""` rejected even on a leaf realm (`empty_realm_ref`)
    for (const emptyVal of ["", "   "]) {
      const cliEmpty = await runCli(
        ["object", "create", "--in", emptyVal, "--kind", "service", "--name", "leaf-api", "--json"],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsLeafTok.token },
      );
      expect(cliEmpty.exitCode).not.toBe(0);
      const cliEmptyErr = JSON.parse(cliEmpty.stderr || cliEmpty.stdout) as {
        error: string;
        try?: string;
        details?: { reason?: string };
      };
      expect(cliEmptyErr.error).toBe("invalid_input");
      expect(cliEmptyErr.details).toEqual({ reason: "empty_realm_ref" });
      expect(cliEmptyErr.try).toBe(
        "meru-mind object create --in <realm> --kind service --name leaf-api",
      );

      const httpEmpty = await fetch(`${srv.url}/v1/objects`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opsLeafTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ in: emptyVal, kind: "service", name: "leaf-api" }),
      });
      expect(httpEmpty.status).toBe(400);
      const httpEmptyErr = (await httpEmpty.json()) as {
        error: string;
        details?: { reason?: string };
      };
      expect(httpEmptyErr.details).toEqual({ reason: "empty_realm_ref" });
    }

    // A2. Empty `--in` MUST fail fast with `empty_realm_ref` BEFORE parentRef lookup (even if --parent does not exist!)
    const httpEmptyWithMissingParent = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsLeafTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "   ",
        kind: "service",
        name: "leaf-api",
        parentRef: "service:missing-parent",
      }),
    });
    expect(httpEmptyWithMissingParent.status).toBe(400);
    expect((await httpEmptyWithMissingParent.json()) as { details?: { reason?: string } }).toMatchObject({
      error: "invalid_input",
      details: { reason: "empty_realm_ref" },
    });

    const localEmptyHome = makeTempDir("meru-v0814-local-empty-parent-");
    const localEmptyEng = await createMindEngine({ homeDir: localEmptyHome, enableVector: false });
    localEmptyEng.ledger.createOrg({ name: "EmptyParentOrg", policy: "open" });
    await localEmptyEng.close();
    const localEmptyWithMissingParent = await runCli(
      [
        "object",
        "create",
        "--in",
        "",
        "--kind",
        "service",
        "--name",
        "leaf-api",
        "--parent",
        "service:missing-parent",
        "--json",
      ],
      { MERU_MIND_HOME: localEmptyHome, MERU_MIND_URL: undefined, MERU_MIND_TOKEN: undefined },
    );
    expect(localEmptyWithMissingParent.exitCode).not.toBe(0);
    expect(
      JSON.parse(localEmptyWithMissingParent.stderr || localEmptyWithMissingParent.stdout),
    ).toMatchObject({
      error: "invalid_input",
      details: { reason: "empty_realm_ref" },
    });

    // A3. Local CLI base input validation runs BEFORE session realm resolution (stale MERU_MIND_VIEWER_REALM_ID=/absent)
    const staleBindingEmpty = await runCli(
      [
        "object",
        "create",
        "--in",
        "   ",
        "--kind",
        "service",
        "--name",
        "leaf-api",
        "--parent",
        "service:missing-parent",
        "--json",
      ],
      {
        MERU_MIND_HOME: localEmptyHome,
        MERU_MIND_VIEWER_REALM_ID: "/absent-realm",
        MERU_MIND_URL: undefined,
        MERU_MIND_TOKEN: undefined,
      },
    );
    expect(staleBindingEmpty.exitCode).not.toBe(0);
    expect(
      JSON.parse(staleBindingEmpty.stderr || staleBindingEmpty.stdout),
    ).toMatchObject({
      error: "invalid_input",
      details: { reason: "empty_realm_ref" },
    });

    // A4. Canonical `obj_*` object ID invariant: non-`obj_` and explicitly empty/whitespace IDs
    //     are rejected at creation & DB insert AFTER realm/write-access/parent checks,
    //     while custom `obj_*` IDs work and always emit immutable `--parent obj_*` hints!
    for (const badId of ["custom-parent-id", "", "   ", " obj_padding "]) {
      expect(() =>
        srv.engine.objects.createObject({
          actor: humanAdmin,
          viewerRealmId: ops.id,
          targetRealmRef: ops.path,
          id: badId,
          kind: "service",
          name: "invalid-id-parent",
        }),
      ).toThrow(/Invalid objectId.*obj_/);
    }
    // Precedence: realm lookup, write-access, and parent lookup MUST run before custom ID format check
    expect(() =>
      srv.engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: ops.id,
        targetRealmRef: "/does-not-exist",
        id: "legacy-id",
        kind: "service",
        name: "precedence-missing-realm",
      }),
    ).toThrow(/not found/i);
    const treePrec = srv.engine.ledger.createOrg({
      name: "PrecedenceTreeOrg",
      policy: "tree",
    });
    const treePrecChild = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: treePrec.org.id,
      parentId: treePrec.rootRealm.id,
      slug: "child",
      name: "Child",
    });
    expect(() =>
      srv.engine.objects.createObject({
        actor: { id: "agent-worker", kind: "agent" },
        viewerRealmId: treePrec.rootRealm.id,
        targetRealmRef: treePrecChild.path,
        writeScope: "self",
        id: "legacy-id",
        kind: "service",
        name: "precedence-unwritable",
      }),
    ).toThrow(/Write access denied/i);
    expect(() =>
      srv.engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: ops.id,
        targetRealmRef: ops.path,
        parentObjectId: "obj_missing_parent",
        id: "legacy-id",
        kind: "service",
        name: "precedence-missing-parent",
      }),
    ).toThrow(/not found/i);
    expect(() =>
      srv.engine.db.insertObject({
        id: "custom-raw-id",
        orgId: org.id,
        parentObjectId: null,
        realmId: ops.id,
        kind: "service",
        name: "invalid-db-parent",
        createdAt: new Date().toISOString(),
      }),
    ).toThrow(/Invalid objectId.*obj_/);

    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmRef: ops.path,
      id: "obj_custom_parent_id",
      kind: "service",
      name: "custom-parent",
    });
    const customParentFail = await runCli(
      [
        "object",
        "create",
        "--kind",
        "service",
        "--name",
        "custom-child",
        "--parent",
        "service:custom-parent",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(customParentFail.exitCode).not.toBe(0);
    const customParentErr = JSON.parse(
      customParentFail.stderr || customParentFail.stdout,
    ) as { try?: string };
    expect(customParentErr.try).toBe(
      "meru-mind object create --in <realm> --kind service --name custom-child --parent obj_custom_parent_id",
    );
    // Replay the emitted immutable `--parent obj_*` hint by substituting `/ops` for `<realm>` -> MUST succeed!
    const customParentReplay = await runCli(
      [
        "object",
        "create",
        "--in",
        "/ops",
        "--kind",
        "service",
        "--name",
        "custom-child",
        "--parent",
        "obj_custom_parent_id",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsLeafTok.token },
    );
    expect(customParentReplay.exitCode).toBe(0);
    expect((JSON.parse(customParentReplay.stdout) as { parentObjectId: string }).parentObjectId).toBe(
      "obj_custom_parent_id",
    );

    // A5. Remote CLI validates empty `--in` BEFORE calling `GET /v1/whoami` (even against a 404/closed endpoint!)
    const remoteOfflineEmpty = await runCli(
      [
        "object",
        "create",
        "--in",
        "",
        "--kind",
        "service",
        "--name",
        "blank-remote",
        "--parent",
        "obj_absent",
        "--json",
      ],
      {
        MERU_MIND_URL: "http://127.0.0.1:1",
        MERU_MIND_TOKEN: "invalid-token",
      },
    );
    expect(remoteOfflineEmpty.exitCode).not.toBe(0);
    expect(
      JSON.parse(remoteOfflineEmpty.stderr || remoteOfflineEmpty.stdout),
    ).toMatchObject({
      error: "invalid_input",
      details: { reason: "empty_realm_ref" },
    });

    // A5b. Remote CLI validates empty `--in` BEFORE credential lookup (even with --url and NO token!)
    const remoteNoTokenEmpty = await runCli(
      [
        "--url",
        "http://127.0.0.1:1",
        "object",
        "create",
        "--in",
        "",
        "--kind",
        "service",
        "--name",
        "blank-no-token",
        "--parent",
        "obj_absent",
        "--json",
      ],
      {
        MERU_MIND_URL: undefined,
        MERU_MIND_TOKEN: undefined,
        HOME: makeTempDir("meru-v0814-empty-home-"),
      },
    );
    expect(remoteNoTokenEmpty.exitCode).not.toBe(0);
    expect(
      JSON.parse(remoteNoTokenEmpty.stderr || remoteNoTokenEmpty.stdout),
    ).toMatchObject({
      error: "invalid_input",
      details: { reason: "empty_realm_ref" },
    });

    // A5c. Legacy pre-v0.10.3 Unicode case-folded sibling parents (`ä` vs `Ä`) in same realm:
    //      exact-case lookup resolves `/ops/service:Ä` to `obj_umlaut_upper`, AND hint emits immutable `--parent obj_umlaut_upper`!
    srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmRef: ops.path,
      id: "obj_umlaut_lower",
      kind: "service",
      name: "ä",
    });
    // Seed legacy SQLite ASCII-only LOWER() duplicate directly so read-path exact-case resolution stays verified
    srv.engine.db.insertObject({
      id: "obj_umlaut_upper",
      orgId: org.id,
      parentObjectId: null,
      realmId: ops.id,
      kind: "service",
      name: "Ä",
      createdAt: new Date().toISOString(),
    });
    const umlautFail = await runCli(
      [
        "object",
        "create",
        "--kind",
        "service",
        "--name",
        "umlaut-child",
        "--parent",
        "/ops/service:Ä",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(umlautFail.exitCode).not.toBe(0);
    const umlautHintTry =
      (JSON.parse(umlautFail.stderr || umlautFail.stdout) as { try?: string }).try ?? "";
    expect(umlautHintTry).toBe(
      "meru-mind object create --in <realm> --kind service --name umlaut-child --parent obj_umlaut_upper",
    );
    const umlautReplay = await runCli(
      [
        "object",
        "create",
        "--in",
        "/ops",
        "--kind",
        "service",
        "--name",
        "umlaut-child",
        "--parent",
        "obj_umlaut_upper",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsLeafTok.token },
    );
    expect(umlautReplay.exitCode).toBe(0);
    expect((JSON.parse(umlautReplay.stdout) as { parentObjectId: string }).parentObjectId).toBe(
      "obj_umlaut_upper",
    );

    // A6. Two mounted realms sharing slug + 6-char ID prefix (`realm_shared_1` vs `realm_shared_2`)
    //     MUST disambiguate to distinct `@mounted/...` aliases, AND parent hints emit immutable `obj_*` IDs
    //     so unmounting `shared2` and remounting another realm under the same alias fails closed (`NOT_FOUND`)
    //     instead of silently attaching to a replacement object!
    const mountHome = makeTempDir("meru-v0814-mount-alias-");
    const mountEng = await createMindEngine({ homeDir: mountHome, enableVector: false });
    openEngines.push(mountEng);
    const { org: mOrg, rootRealm: mRoot } = mountEng.ledger.createOrg({
      name: "MountCollisionOrg",
      policy: "tree",
    });
    const branchA = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: mRoot.id,
      slug: "branch-a",
      name: "Branch A",
    });
    const branchB = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: mRoot.id,
      slug: "branch-b",
      name: "Branch B",
    });
    const viewerParent = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: mRoot.id,
      slug: "viewer",
      name: "Viewer",
    });
    const viewerLeaf = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: viewerParent.id,
      slug: "leaf",
      name: "Viewer Leaf",
    });
    const shared1 = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: branchA.id,
      slug: "common",
      name: "Common 1",
      id: "realm_shared_1",
    });
    const shared2 = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: branchB.id,
      slug: "common",
      name: "Common 2",
      id: "realm_shared_2",
    });
    mountEng.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: viewerParent.id,
      targetRealmId: shared1.id,
    });
    mountEng.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: viewerParent.id,
      targetRealmId: shared2.id,
    });
    mountEng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: shared1.id,
      targetRealmRef: shared1.path,
      id: "obj_decoy_mounted_parent",
      kind: "service",
      name: "mounted-parent",
    });
    mountEng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: shared2.id,
      targetRealmRef: shared2.path,
      id: "obj_target_mounted_parent",
      kind: "service",
      name: "mounted-parent",
    });
    let mountHintTry = "";
    try {
      mountEng.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: viewerParent.id,
        parentObjectId: "obj_target_mounted_parent",
        kind: "service",
        name: "mounted-child",
      });
    } catch (err) {
      mountHintTry = ((err as { details?: { try?: string } }).details?.try) ?? "";
    }
    expect(mountHintTry).toBe(
      "meru-mind object create --in <realm> --kind service --name mounted-child --parent obj_target_mounted_parent",
    );
    // Verify distinct `@mounted/common-shared_1` vs `@mounted/common-shared_2` disambiguation
    const viewerScope = resolveAccessScope({
      realms: mountEng.db.listRealms(),
      mounts: mountEng.db.listMounts(),
      orgPolicy: "tree",
      viewerRealmId: viewerParent.id,
    });
    expect(
      mountEng.objects.resolveRealmRef({
        viewerRealmId: viewerParent.id,
        ref: "@mounted/common-shared_2",
        scopeCeiling: viewerScope,
      }).id,
    ).toBe(shared2.id);
    expect(
      mountEng.objects.resolveRealmRef({
        viewerRealmId: viewerParent.id,
        ref: "@mounted/common-shared_1",
        scopeCeiling: viewerScope,
      }).id,
    ).toBe(shared1.id);
    // A6b. Legacy pre-v0.8.14 raw-SQL non-`obj_` parent rows (even in mounted realms with custom non-`realm_` IDs!):
    //   - ALWAYS emit immutable `--parent @obj/<id>` so replay works in Bash & zsh AND fails closed (`NOT_FOUND`)
    //     after unmount + remount (never re-binding to a same-named decoy)!
    const rawSrvDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawSrvDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("legacy-parent", org.id, root.id, "project", "legacy", "2026-01-01T00:00:00.000Z");
    } finally {
      rawSrvDb.close();
    }
    const legacyRootFail = await runCli(
      ["object", "create", "--kind", "project", "--name", "legacy-child", "--parent", "project:legacy", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(legacyRootFail.exitCode).not.toBe(0);
    const legacyRootErr = JSON.parse(legacyRootFail.stderr || legacyRootFail.stdout) as { try?: string };
    expect(legacyRootErr.try).toBe(
      "meru-mind object create --in <realm> --kind project --name legacy-child --parent @obj/legacy-parent",
    );
    const legacyRootReplay = await runCli(
      ["object", "create", "--in", "/", "--kind", "project", "--name", "legacy-child", "--parent", "@obj/legacy-parent", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(legacyRootReplay.exitCode).toBe(0);
    expect((JSON.parse(legacyRootReplay.stdout) as { parentObjectId: string }).parentObjectId).toBe(
      "legacy-parent",
    );

    // A6c. Legacy raw-SQL parent IDs containing spaces (`legacy parent`), leading/trailing spaces
    //      (`" legacy-edge "` distinct from `"legacy-edge"`), or slashes (`legacy/parent`)
    //      round-trip bijectively via percent-encoded `@obj/<encoded>` WITHOUT `.trim()` corruption!
    const rawSpecialDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawSpecialDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("legacy parent", org.id, root.id, "project", "legacy-space-id", "2026-01-01T00:00:00.000Z");
      rawSpecialDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("legacy/parent", org.id, root.id, "project", "legacy-slash-id", "2026-01-01T00:00:00.000Z");
      rawSpecialDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("legacy-edge", org.id, root.id, "project", "legacy-edge-plain", "2026-01-01T00:00:00.000Z");
      rawSpecialDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(" legacy-edge ", org.id, root.id, "project", "legacy-edge-padded", "2026-01-01T00:00:00.000Z");
      rawSpecialDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(" legacy-cross ", org.id, ops.id, "service", "legacy-cross-svc", "2026-01-01T00:00:00.000Z");
      rawSpecialDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("", org.id, ops.id, "service", "legacy-empty-id", "2026-01-01T00:00:00.000Z");
    } finally {
      rawSpecialDb.close();
    }
    for (const [legacyId, objRef, childName, expectedEncoded] of [
      ["legacy parent", "project:legacy-space-id", "legacy-space-child", "'@obj/legacy%20parent'"],
      ["legacy/parent", "project:legacy-slash-id", "legacy-slash-child", "'@obj/legacy%2Fparent'"],
      [" legacy-edge ", "project:legacy-edge-padded", "legacy-edge-child", "'@obj/%20legacy-edge%20'"],
      ["", "service:legacy-empty-id", "legacy-empty-child", "@obj/"],
    ] as const) {
      const failRes = await runCli(
        ["object", "create", "--kind", "project", "--name", childName, "--parent", objRef, "--json"],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
      );
      expect(failRes.exitCode).not.toBe(0);
      const failErr = JSON.parse(failRes.stderr || failRes.stdout) as { try?: string };
      expect(failErr.try).toBe(
        `meru-mind object create --in <realm> --kind project --name ${childName} --parent ${expectedEncoded}`,
      );
      const replayCmd = failErr.try!
        .replace(/^meru-mind\b/, `node --no-warnings ${JSON.stringify(CLI_PATH)}`)
        .replace("--in <realm>", "--in /") + " --json";
      const replayOut = await execFileAsync(BASH_SHELL, ["-c", replayCmd], {
        env: { ...process.env, MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
      });
      expect((JSON.parse(replayOut.stdout) as { parentObjectId: string }).parentObjectId).toBe(
        legacyId,
      );
    }
    // Cross-realm conflict preserves surrounding spaces AND empty `""` in `details.existingObjectId` verbatim!
    for (const [svcName, expectedExistingId] of [
      ["legacy-cross-svc", " legacy-cross "],
      ["legacy-empty-id", ""],
    ] as const) {
      const paddedCrossCli = await runCli(
        ["object", "create", "--kind", "service", "--name", svcName, "--json"],
        { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
      );
      expect(paddedCrossCli.exitCode).not.toBe(0);
      expect(JSON.parse(paddedCrossCli.stderr || paddedCrossCli.stdout)).toMatchObject({
        error: "conflict",
        details: {
          reason: "object_exists_in_other_realm",
          existingObjectId: expectedExistingId,
          existingRealmPath: "/ops",
        },
      });
    }

    // A6e. Four-realm adversarial mounted alias chain (`peer` x2 + `peer-shared_a` + `peer-realm_shared_a`):
    //      fixed-point disambiguation guarantees 100% unique `@mounted/*` paths so `show` opens the exact object!
    const advHome = makeTempDir("meru-v0814-adv-mount-");
    const advEng = await createMindEngine({ homeDir: advHome, enableVector: false });
    openEngines.push(advEng);
    const { org: aOrg, rootRealm: aRoot } = advEng.ledger.createOrg({
      name: "AdvMountOrg",
      policy: "tree",
    });
    const aViewer = advEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: aOrg.id,
      parentId: aRoot.id,
      slug: "viewer",
      name: "Viewer",
    });
    const aBranches = ["b1", "b2", "b3", "b4"].map((slug) =>
      advEng.ledger.createRealm({
        actor: humanAdmin,
        orgId: aOrg.id,
        parentId: aRoot.id,
        slug,
        name: slug,
      }),
    );
    const r1 = advEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: aOrg.id,
      parentId: aBranches[0]!.id,
      slug: "peer",
      name: "P1",
      id: "realm_shared_a",
    });
    const r2 = advEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: aOrg.id,
      parentId: aBranches[1]!.id,
      slug: "peer",
      name: "P2",
      id: "realm_shared_b",
    });
    const r3 = advEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: aOrg.id,
      parentId: aBranches[2]!.id,
      slug: "peer-shared_a",
      name: "P3",
    });
    const r4 = advEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: aOrg.id,
      parentId: aBranches[3]!.id,
      slug: "peer-realm_shared_a",
      name: "P4",
    });
    for (const target of [r1, r2, r3, r4]) {
      advEng.ledger.mountRealm({
        actor: humanAdmin,
        viewerRealmId: aViewer.id,
        targetRealmId: target.id,
      });
    }
    advEng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: r1.id,
      targetRealmRef: r1.path,
      id: "obj_a_first",
      kind: "service",
      name: "collision",
    });
    advEng.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: r4.id,
      targetRealmRef: r4.path,
      id: "obj_z_decoy",
      kind: "service",
      name: "collision",
    });
    let advConflict: {
      details?: { existingObjectId?: string; candidates?: string[]; try?: string };
    } = {};
    try {
      advEng.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: aViewer.id,
        kind: "service",
        name: "collision",
      });
    } catch (err) {
      advConflict = err as typeof advConflict;
    }
    const advCands = advConflict.details?.candidates ?? [];
    expect(advCands).toHaveLength(2);
    expect(new Set(advCands).size).toBe(2);
    const showRef = advConflict.details!.try!.replace(/^meru-mind show /, "");
    const shown = await advEng.sea.show({
      actor: humanAdmin,
      viewerRealmId: aViewer.id,
      ref: showRef,
    });
    expect(shown.refType).toBe("object");
    expect(shown.card?.object?.id).toBe(advConflict.details?.existingObjectId);

    // A6d. CLI error output format obeys parsed flags (`--name '--json'` stays plain text;
    //      `--json=true` emits JSON; `--json=false` emits plain text) on both remote & local CLI!
    const nameIsJsonFlag = await runCli(
      ["object", "create", "--kind", "service", "--name", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(nameIsJsonFlag.exitCode).not.toBe(0);
    expect(nameIsJsonFlag.stderr).toContain("reason: explicit_realm_required");
    expect(() => JSON.parse(nameIsJsonFlag.stderr)).toThrow();

    const jsonEqualsTrue = await runCli(
      ["object", "create", "--kind", "service", "--name", "sample-json-true", "--json=true"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(jsonEqualsTrue.exitCode).not.toBe(0);
    expect(JSON.parse(jsonEqualsTrue.stderr)).toMatchObject({
      error: "invalid_input",
      details: { reason: "explicit_realm_required" },
    });

    const jsonEqualsFalse = await runCli(
      ["object", "create", "--kind", "service", "--name", "sample-json-false", "--json=false"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(jsonEqualsFalse.exitCode).not.toBe(0);
    expect(jsonEqualsFalse.stderr).toContain("reason: explicit_realm_required");
    expect(() => JSON.parse(jsonEqualsFalse.stderr)).toThrow();

    const customMounted = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: branchB.id,
      slug: "legacy-peer",
      name: "Legacy Peer",
      id: "stable-custom-id",
    });
    const customMountedDecoy = mountEng.ledger.createRealm({
      actor: humanAdmin,
      orgId: mOrg.id,
      parentId: branchA.id,
      slug: "legacy-peer",
      name: "Legacy Peer Decoy",
      id: "stable-custom-decoy",
    });
    mountEng.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: viewerParent.id,
      targetRealmId: customMounted.id,
    });
    const rawMountDb = new DatabaseSync(path.join(mountHome, "mind.sqlite"));
    try {
      rawMountDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("legacy-mounted-a", mOrg.id, customMounted.id, "service", "legacy-same", "2026-01-01T00:00:00.000Z");
      rawMountDb
        .prepare(
          "INSERT INTO objects (id, org_id, realm_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("legacy-mounted-b", mOrg.id, customMountedDecoy.id, "service", "legacy-same", "2026-01-01T00:00:00.000Z");
    } finally {
      rawMountDb.close();
    }
    let legacyMountedHint = "";
    try {
      mountEng.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: viewerParent.id,
        parentObjectId: "legacy-mounted-a",
        kind: "service",
        name: "legacy-mounted-child",
      });
    } catch (err) {
      legacyMountedHint = ((err as { details?: { try?: string } }).details?.try) ?? "";
    }
    expect(legacyMountedHint).toBe(
      "meru-mind object create --in <realm> --kind service --name legacy-mounted-child --parent @obj/legacy-mounted-a",
    );
    // Replay via CLI while `customMounted` (`stable-custom-id`) is mounted -> attaches to exact `legacy-mounted-a`!
    const legacyMountReplayOk = await runCli(
      [
        "object",
        "create",
        "--in",
        viewerParent.path,
        "--kind",
        "service",
        "--name",
        "legacy-mounted-child",
        "--parent",
        "@obj/legacy-mounted-a",
        "--json",
      ],
      {
        MERU_MIND_HOME: mountHome,
        MERU_MIND_VIEWER_REALM_ID: viewerParent.id,
        MERU_MIND_URL: undefined,
        MERU_MIND_TOKEN: undefined,
      },
    );
    expect(legacyMountReplayOk.exitCode).toBe(0);
    expect((JSON.parse(legacyMountReplayOk.stdout) as { parentObjectId: string }).parentObjectId).toBe(
      "legacy-mounted-a",
    );

    // Swap mount (`unmount customMounted` + `mount customMountedDecoy` under same `@mounted/legacy-peer` alias)
    // AND unmount `shared2` -> replaying BOTH `--parent obj_target_mounted_parent` AND `--parent @obj/legacy-mounted-a`
    // MUST fail closed (`NOT_FOUND`) instead of attaching to `legacy-mounted-b`!
    mountEng.ledger.unmountRealm({
      actor: humanAdmin,
      viewerRealmId: viewerParent.id,
      targetRealmId: customMounted.id,
    });
    mountEng.ledger.mountRealm({
      actor: humanAdmin,
      viewerRealmId: viewerParent.id,
      targetRealmId: customMountedDecoy.id,
    });
    mountEng.ledger.unmountRealm({
      actor: humanAdmin,
      viewerRealmId: viewerParent.id,
      targetRealmId: shared2.id,
    });
    const legacyMountReplayAfterUnmount = await runCli(
      [
        "object",
        "create",
        "--in",
        viewerParent.path,
        "--kind",
        "service",
        "--name",
        "legacy-mounted-child-2",
        "--parent",
        "@obj/legacy-mounted-a",
        "--json",
      ],
      {
        MERU_MIND_HOME: mountHome,
        MERU_MIND_VIEWER_REALM_ID: viewerParent.id,
        MERU_MIND_URL: undefined,
        MERU_MIND_TOKEN: undefined,
      },
    );
    expect(legacyMountReplayAfterUnmount.exitCode).not.toBe(0);
    expect(
      JSON.parse(legacyMountReplayAfterUnmount.stderr || legacyMountReplayAfterUnmount.stdout),
    ).toMatchObject({ error: "not_found" });
    expect(() =>
      mountEng.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: viewerParent.id,
        targetRealmRef: viewerLeaf.path,
        writeScope: "subtree",
        parentObjectId: "obj_target_mounted_parent",
        kind: "service",
        name: "mounted-child",
      }),
    ).toThrow(/not found/i);
    expect(viewerLeaf.parentId).toBe(viewerParent.id);

    // B. Precedence: existing child object -> CONFLICT (`object_exists_in_other_realm` with full wire details!) BEFORE non-leaf guard
    const childObj = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: ops.id,
      targetRealmRef: ops.path,
      kind: "service",
      name: "billing-core",
    });
    const shadowCli = await runCli(
      ["object", "create", "--kind", "service", "--name", "billing-core", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(shadowCli.exitCode).not.toBe(0);
    const shadowErr = JSON.parse(shadowCli.stderr || shadowCli.stdout) as {
      error: string;
      candidates?: string[];
      try?: string;
      details?: {
        reason?: string;
        existingObjectId?: string;
        existingRealmPath?: string;
      };
    };
    expect(shadowErr.error).toBe("conflict");
    expect(shadowErr.candidates).toEqual(["/ops/service:billing-core"]);
    expect(shadowErr.try).toBe("meru-mind show /ops/service:billing-core");
    expect(shadowErr.details).toEqual({
      reason: "object_exists_in_other_realm",
      existingObjectId: childObj.id,
      existingRealmPath: "/ops",
    });

    // C. Precedence: existing root object + omitted `--in` + `--if-not-exists` returns `{ created: false }` cleanly
    const existingRootObj = srv.engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: root.id,
      targetRealmRef: root.path,
      kind: "person",
      name: "jordan",
    });
    const idemRes = await runCli(
      ["object", "create", "--kind", "person", "--name", "jordan", "--if-not-exists", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: rootTok.token },
    );
    expect(idemRes.exitCode).toBe(0);
    const idemPayload = JSON.parse(idemRes.stdout) as { id: string; created: boolean };
    expect(idemPayload.id).toBe(existingRootObj.id);
    expect(idemPayload.created).toBe(false);

    // D. Invalid object kind/name hints from `refs.ts` use `--in <realm>` (never hardcoded `--in /ops`)
    const badKindRes = await runCli(
      ["object", "create", "--in", "/ops", "--kind", "Bad Kind", "--name", "ok", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsLeafTok.token },
    );
    expect(badKindRes.exitCode).not.toBe(0);
    const badKindErr = JSON.parse(badKindRes.stderr || badKindRes.stdout) as { try?: string };
    expect(badKindErr.try).toBe(formatCreateObjectHint("service", "api-gateway"));
    expect(badKindErr.try).not.toContain("/ops");

    const badNameRes = await runCli(
      ["object", "create", "--in", "/ops", "--kind", "service", "--name", "bad name", "--json"],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: opsLeafTok.token },
    );
    expect(badNameRes.exitCode).not.toBe(0);
    const badNameErr = JSON.parse(badNameRes.stderr || badNameRes.stdout) as { try?: string };
    expect(badNameErr.try).toBe(formatCreateObjectHint("service", "example-name"));
    expect(badNameErr.try).not.toContain("/ops");

    // E. >20 child realms cap: `childRealms` capped at 20, `totalChildRealms` exact, message previews first 5 + `+N more`
    for (let i = 1; i <= 21; i += 1) {
      srv.engine.ledger.createRealm({
        actor: humanAdmin,
        orgId: org.id,
        parentId: root.id,
        slug: `zone-${String(i).padStart(2, "0")}`,
        name: `Zone ${i}`,
      });
    }
    const cappedHttp = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "service", name: "brand-new" }),
    });
    expect(cappedHttp.status).toBe(400);
    const cappedErr = (await cappedHttp.json()) as {
      message: string;
      details?: { childRealms?: string[]; totalChildRealms?: number };
    };
    expect(cappedErr.details?.totalChildRealms).toBe(22);
    expect(cappedErr.details?.childRealms).toHaveLength(20);
    expect(cappedErr.details?.childRealms?.[0]).toBe("/ops");
    expect(cappedErr.message).toContain("+17 more");
  });

  it("4. Portable shell helper resolves bash-only when zsh is absent and fails fast when MERU_REQUIRE_ZSH=1 without zsh", () => {
    expect(BASH_SHELL).toBeTruthy();
    expect(REPLAY_SHELLS.length).toBeGreaterThanOrEqual(1);
    expect(REPLAY_SHELLS[0]).toBe(BASH_SHELL);

    const linuxNoZsh = resolveReplayShells({
      existsSync: (p) => p === BASH_SHELL,
      env: {},
    });
    expect(linuxNoZsh.replayShells).toEqual([BASH_SHELL]);

    expect(() =>
      resolveReplayShells({
        existsSync: (p) => p === BASH_SHELL,
        env: { MERU_REQUIRE_ZSH: "1" },
      }),
    ).toThrow(/MERU_REQUIRE_ZSH=1/);

    const withZsh = resolveReplayShells({
      existsSync: () => true,
      env: { MERU_REQUIRE_ZSH: "1" },
    });
    expect(withZsh.replayShells).toHaveLength(2);

    // Verify shell-path scanner catches /usr/bin/*, /bin/*, and .mjs test files while allowing /usr/bin/env bash
    const scanDir = makeTempDir("meru-v0814-shell-scan-");
    fs.writeFileSync(
      path.join(scanDir, "good-env.test.ts"),
      `export const shebang = "#!/usr/${"bin"}/env ${"bash"}";\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-usr-bin.test.ts"),
      `export const s = "/usr/${"bin"}/${"bash"}";\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-mjs.test.mjs"),
      `export const s = "/${"bin"}/${"zsh"}";\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-jsx.test.jsx"),
      `export const s = "/${"bin"}/${"zsh"}";\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-tsx.test.tsx"),
      `export const s = "/usr/${"bin"}/${"bash"}";\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad.bats"),
      `run /usr/${"bin"}/${"zsh"} -c true\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-utf16le-bom.bats"),
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(`run /usr/local/${"bin"}/${"zsh"} -c true\n`, "utf16le"),
      ]),
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-utf16le-nobom.bats"),
      Buffer.from("中文測試".repeat(1200) + `\nrun /usr/local/${"bin"}/${"zsh"} -c true\n`, "utf16le"),
    );
    const beText = Buffer.from("中文測試".repeat(1200) + `\nrun /usr/local/${"bin"}/${"zsh"} -c true\n`, "utf16le");
    const beSwapped = Buffer.allocUnsafe(beText.length);
    for (let i = 0; i < beText.length; i += 2) {
      beSwapped[i] = beText[i + 1]!;
      beSwapped[i + 1] = beText[i]!;
    }
    fs.writeFileSync(path.join(scanDir, "bad-utf16be-nobom.bats"), beSwapped);
    fs.writeFileSync(
      path.join(scanDir, "bad-utf8-nul.ts"),
      Buffer.from([0x00, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x7a, 0x73, 0x68]),
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-double-slash.sh"),
      `#!/${"bin"}//${"bash"}\necho ok\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "bad-dot-seg.sh"),
      `#!/${"bin"}/./${"zsh"}\necho ok\n`,
    );
    fs.writeFileSync(
      path.join(scanDir, "benign.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    );
    const helpersDir = path.join(scanDir, "helpers");
    fs.mkdirSync(helpersDir, { recursive: true });
    const allowedHelper = path.join(helpersDir, "allowed-helper.ts");
    fs.writeFileSync(allowedHelper, `export const ok = "/${"bin"}/${"zsh"}";\n`);
    // Symlinked directory re-exposing the exempt helper directory MUST be flagged!
    fs.symlinkSync("helpers", path.join(scanDir, "zz-linked-helpers"));
    const externalDir = makeTempDir("meru-v0814-shell-ext-");
    const linkedFileTarget = path.join(externalDir, "linked-shell.test.ts");
    fs.writeFileSync(linkedFileTarget, `export const s = "/${"bin"}/${"zsh"}";\n`);
    fs.symlinkSync(linkedFileTarget, path.join(scanDir, "bad-symlink.test.ts"));
    const linkedSubDir = path.join(externalDir, "sub");
    fs.mkdirSync(linkedSubDir, { recursive: true });
    fs.writeFileSync(path.join(linkedSubDir, "inside-linked-dir.ts"), `export const s = "/usr/${"bin"}/${"bash"}";\n`);
    fs.symlinkSync(linkedSubDir, path.join(scanDir, "linked-dir"));
    fs.symlinkSync(allowedHelper, path.join(scanDir, "bad-disguised-helper-link.ts"));
    // Broken/live symlink whose target itself hardcodes an absolute shell path MUST be flagged!
    fs.symlinkSync(`/usr/local/${"bin"}/${"zsh"}`, path.join(scanDir, "bad-shell-target-link"));
    // Cyclic directory symlink pointing to an ancestor of `allowedHelper` MUST terminate cleanly
    // AND flag the re-exposed helper alias! A cycle in a clean subdir must produce 0 false positives.
    fs.symlinkSync(scanDir, path.join(scanDir, "self-loop"));
    const cleanSub = path.join(scanDir, "clean-sub");
    fs.mkdirSync(cleanSub, { recursive: true });
    fs.symlinkSync(cleanSub, path.join(cleanSub, "clean-loop"));

    expect(findHardcodedShellPathViolations(scanDir, allowedHelper)).toEqual([
      "bad-disguised-helper-link.ts",
      "bad-dot-seg.sh",
      "bad-double-slash.sh",
      "bad-jsx.test.jsx",
      "bad-mjs.test.mjs",
      "bad-shell-target-link",
      "bad-symlink.test.ts",
      "bad-tsx.test.tsx",
      "bad-usr-bin.test.ts",
      "bad-utf16be-nobom.bats",
      "bad-utf16le-bom.bats",
      "bad-utf16le-nobom.bats",
      "bad-utf8-nul.ts",
      "bad.bats",
      path.join("linked-dir", "inside-linked-dir.ts"),
      path.join("self-loop", "helpers", "allowed-helper.ts"),
      path.join("zz-linked-helpers", "allowed-helper.ts"),
    ]);
  });

  it("5. Hook scripts read delayed piped stdin asynchronously without EAGAIN session loss", async () => {
    const homeDir = makeTempDir("meru-v0814-hook-home-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "hook-agent",
      actorKind: "agent",
      boundRealmId: root.id,
      writeScope: "self",
    });
    const cacheHome = makeTempDir("meru-v0814-hook-cache-");
    const workDir = makeTempDir("meru-v0814-hook-work-");
    const expectedSid = "delayed-stdin-session-0814";

    await new Promise<void>((resolve, reject) => {
      const child = spawn(BASH_SHELL, [path.resolve("examples/hooks/heartbeat.sh")], {
        cwd: workDir,
        env: {
          ...process.env,
          XDG_CACHE_HOME: cacheHome,
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: tok.token,
          MERU_MIND_SESSION_ID: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`heartbeat.sh exited with code ${code}`));
      });
      setTimeout(() => {
        child.stdin.end(
          JSON.stringify({
            session_id: expectedSid,
            cwd: workDir,
            tool_name: "Edit",
            tool_input: { file_path: path.join(workDir, "src/delayed.ts") },
          }),
        );
      }, 250);
    });

    const pulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${tok.token}` },
    });
    expect(pulseRes.status).toBe(200);
    const pulseJson = (await pulseRes.json()) as {
      pulses: Array<{ sessionTag?: string | null; keys?: string[] }>;
    };
    const match = pulseJson.pulses.find((p) => p.sessionTag === expectedSid);
    expect(match).toBeDefined();
    expect(match?.keys).toContain("file:delayed.ts");
  });
});
