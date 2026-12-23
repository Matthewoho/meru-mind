import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertWriteAccess,
  createMindEngine,
  isOrgRootHumanAdmin,
  LocalMindSurface,
  MindError,
  RemoteMindSurface,
  resolveWriteAccess,
  startMindServer,
  type Actor,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const cliBin = path.resolve("dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

const rootAdminActor: Actor = { id: "alice-admin", kind: "human" };
const rootMemberActor: Actor = { id: "bob-member", kind: "human" };
const rootAgentActor: Actor = { id: "root-bot", kind: "agent", family: "codex" };

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  homeDir: string,
  args: string[],
  envExtra?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MERU_MIND_HOME: homeDir,
    MERU_MIND_DISABLE_VECTOR: "1",
    ...(envExtra ?? {}),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  try {
    const res = await execFileAsync(process.execPath, ["--no-warnings", cliBin, ...args], {
      env,
      timeout: 30_000,
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

async function exchangeTokenForCookie(
  srv: MindServerHandle,
  bearerToken: string,
): Promise<string> {
  const mintRes = await fetch(`${srv.url}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearerToken}` },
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
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.2 Track 3 Commit C8: policy.ts root human org-admin symmetry (orgAdmin) + human fallback on normal alias add & set --state", () => {
  it("T1 C8-1: Pure policy.ts invariants — 5-condition orgAdmin rule, default false, rule/content/agent/non-root denied, archive freeze enforced", async () => {
    const homeDir = makeTempDir("meru-v082-c8-policy-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "PolicySymmetryOrg",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const sub = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "sub",
      name: "Ops Sub",
    });
    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();

    // 1. All 5 conditions met -> "write"
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "admin",
        orgAdmin: true,
      }),
    ).toBe("write");

    // 2. Default orgAdmin omitted or false -> "none" (e.g. Cookie, member, unverified caller)
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "admin",
      }),
    ).toBe("none");
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "admin",
        orgAdmin: false,
      }),
    ).toBe("none");

    // 3. category: "content" stays strictly "none" even with orgAdmin: true
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "content",
        writeScope: "subtree",
        orgAdmin: true,
      }),
    ).toBe("none");

    // 4. assetKind: "rule" stays strictly "none" even with orgAdmin: true
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgAdmin: true,
      }),
    ).toBe("none");

    // 4b. v0.9.11 orthogonal orgRuleAdmin matrix:
    //     - root human + rule + admin + strict descendant + orgRuleAdmin: true -> "write"
    //     - agent, non-root viewer, @mount, or non-rule assetKind -> strictly "none"
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("write");
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAgentActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: ops.id,
        targetRealmId: sub.id,
        assetKind: "rule",
        orgPolicy: "tree",
        writeScope: "subtree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "content",
        orgRuleAdmin: true,
      }),
    ).toBe("none");
    const siblingRealm = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "sibling",
      name: "Sibling",
    });
    const otherOrg = engine.ledger.createOrg({
      name: "OtherOrgForMount",
      policy: "tree",
    });
    const realmsWithSibling = engine.db.listRealms();
    const mountCases = [
      ...mounts,
      {
        id: "mnt_ops_sibling",
        orgId: org.id,
        viewerRealmId: ops.id,
        targetRealmId: siblingRealm.id,
        scope: "all" as const,
        createdAt: new Date().toISOString(),
        createdBy: rootAdminActor.id,
      },
      {
        id: "mnt_root_cross_org",
        orgId: org.id,
        viewerRealmId: rootRealm.id,
        targetRealmId: otherOrg.rootRealm.id,
        scope: "all" as const,
        createdAt: new Date().toISOString(),
        createdBy: rootAdminActor.id,
      },
    ];
    expect(
      resolveWriteAccess({
        realms: realmsWithSibling,
        mounts: mountCases,
        actor: rootAdminActor,
        viewerRealmId: ops.id,
        targetRealmId: siblingRealm.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");
    expect(
      resolveWriteAccess({
        realms: realmsWithSibling,
        mounts: mountCases,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: otherOrg.rootRealm.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");

    // 5. actor.kind === "agent" stays strictly "none" even if caller passed orgAdmin: true
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAgentActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "admin",
        orgAdmin: true,
      }),
    ).toBe("none");

    // 6. Non-root viewer (/ops) stays strictly "none" even if caller passed orgAdmin: true + writeScope: "subtree"
    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: ops.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        writeScope: "subtree",
        category: "admin",
        orgAdmin: true,
      }),
    ).toBe("none");

    // 7. Archive freeze still throws CONFLICT(reason: "realm_archived") when orgAdmin: true grants write
    engine.ledger.archiveRealm({
      actor: rootAdminActor,
      orgId: org.id,
      realmId: sub.id,
    });
    const archivedRealms = engine.db.listRealms();
    let archiveErr: unknown;
    try {
      assertWriteAccess({
        realms: archivedRealms,
        mounts,
        actor: rootAdminActor,
        viewerRealmId: rootRealm.id,
        targetRealmId: sub.id,
        assetKind: "ledger",
        orgPolicy: "tree",
        category: "admin",
        orgAdmin: true,
      });
    } catch (err) {
      archiveErr = err;
    }
    expect(archiveErr).toBeInstanceOf(MindError);
    expect((archiveErr as MindError).code).toBe("CONFLICT");
    expect((archiveErr as MindError).details?.reason).toBe("realm_archived");
  });

  it("T1 C8-2: Root human Bearer (role: admin) succeeds on all 7 child-realm object admin ops while content & rule writes stay DENIED", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c8-root-admin-"),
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
      actor: rootAdminActor,
    });
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const sub = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "sub",
      name: "Ops Sub",
    });

    // Seed objects & a record + rule inside /ops/sub
    const parentObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      kind: "system",
      name: "core-platform",
    });
    const targetObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      kind: "service",
      name: "billing-worker",
    });
    const deletableObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      kind: "service",
      name: "temp-worker",
    });
    const subFinding = await engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Child finding",
      payload: { body: "Child realm finding." },
    });
    const subRule = await engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "rule",
      title: "Child billing invariant",
      payload: { body: "Active rule on billing-worker." },
      objectIds: [targetObj.id],
    });

    const adminTok = srv.createToken({
      actorId: "alice-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const adminSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });

    // 1. object set --scope succeeds
    const scopeRes = await adminSurf.setObjectScope({
      ref: targetObj.id,
      scope: "Processes asynchronous invoice settlement webhooks.",
    });
    expect(scopeRes.object.scope).toBe(
      "Processes asynchronous invoice settlement webhooks.",
    );

    // 2. normal object alias --add succeeds (inverted cliff closed!)
    const normalAliasRes = await adminSurf.updateObjectAliases({
      ref: targetObj.id,
      add: ["Billing Worker"],
    });
    expect(normalAliasRes.added).toEqual(["Billing Worker"]);

    // 3. path object alias --add succeeds
    const pathAliasRes = await adminSurf.updateObjectAliases({
      ref: targetObj.id,
      add: ["/legacy/billing-worker"],
    });
    expect(pathAliasRes.added).toEqual(["/legacy/billing-worker"]);

    // 4. object alias --remove succeeds
    const removeAliasRes = await adminSurf.updateObjectAliases({
      ref: targetObj.id,
      remove: ["Billing Worker"],
    });
    expect(removeAliasRes.removed).toEqual(["Billing Worker"]);

    // 5. object set --state succeeds (even with active rule bound to targetObj!)
    const inactiveRes = await adminSurf.setObjectState({
      ref: targetObj.id,
      state: "inactive",
      label: "deprecated",
      since: "2026-11-30",
    });
    expect(inactiveRes.object.state).toBe("inactive");
    const reactivatedRes = await adminSurf.setObjectState({
      ref: targetObj.id,
      state: "active",
    });
    expect(reactivatedRes.object.state).toBeUndefined();

    // 6. object move succeeds
    const movedRes = await adminSurf.moveObject({
      ref: targetObj.id,
      parentRef: parentObj.id,
    });
    expect(movedRes.parentObjectId).toBe(parentObj.id);
    const unparentedRes = await adminSurf.moveObject({
      ref: targetObj.id,
      parentRef: null,
    });
    expect(unparentedRes.parentObjectId).toBeNull();

    // 7. object delete succeeds
    const deleted = await adminSurf.deleteObject({ ref: deletableObj.id });
    expect(deleted).toBe(true);
    expect(engine.db.getObject(deletableObj.id)).toBeNull();

    // Unchanged security boundaries for root human admin on child realm:
    // - content writes (write --in child, object create --in child) STAY DENIED!
    // - (v0.8.9 enables root human Bearer orgAdmin channel for non-rule ledger link/unlink to triage unfiled records)
    await expect(
      adminSurf.write({
        in: "/ops/sub",
        title: "Root admin content write blocked",
        body: "Content writes in child remain denied for root.",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    await expect(
      adminSurf.createObject({
        in: "/ops/sub",
        kind: "service",
        name: "blocked-create",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // v0.8.9: root human Bearer CAN link/unlink non-rule ledger entries in descendant realms via orgAdmin channel
    const childLink = await adminSurf.linkObject({
      entryId: subFinding.id,
      objectRef: targetObj.id,
    });
    expect(childLink.objectId).toBe(targetObj.id);
    const childUnlink = await adminSurf.unlinkObject({
      entryId: subFinding.id,
      objectRef: targetObj.id,
    });
    expect(childUnlink).toBe(true);

    // - v0.9.11: root human Bearer admin governs descendant rules via orthogonal orgRuleAdmin
    const childRule = await adminSurf.addRule({
      in: "/ops/sub",
      title: "Root admin descendant rule",
      body: "Governed via orthogonal orgRuleAdmin channel.",
    });
    expect(childRule.realmId).toBe(sub.id);
    expect(childRule.kind).toBe("rule");
    expect(childRule.confirmedByHuman).toBe(true);

    // - descendant rule object unlink STILL DENIED!
    await expect(
      adminSurf.unlinkObject({
        entryId: subRule.id,
        objectRef: targetObj.id,
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("T1 C8-3: Root member (role !== admin), root agent, non-root subtree human (M2/M12b), and root Cookie are ALL DENIED", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c8-denied-matrix-"),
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
      actor: rootAdminActor,
    });
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const sub = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "sub",
      name: "Ops Sub",
    });

    const parentObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      kind: "system",
      name: "parent-sys",
    });
    const targetObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      kind: "service",
      name: "guarded-svc",
    });
    engine.objects.updateObjectAliases({
      actor: rootAdminActor,
      viewerRealmId: sub.id,
      objectId: targetObj.id,
      add: ["existing-alias"],
    });

    // Tokens:
    const rootAdminTok = srv.createToken({
      actorId: "alice-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const rootMemberTok = srv.createToken({
      actorId: "bob-member",
      actorKind: "human",
      actorRole: "member",
      boundRealmId: rootRealm.id,
    });
    const rootAgentTok = srv.createToken({
      actorId: "root-bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const opsSubtreeHumanTok = srv.createToken({
      actorId: "ops-lead",
      actorKind: "human",
      boundRealmId: ops.id,
      writeScope: "subtree",
    });

    // Verify predicate directly on principals
    expect(
      isOrgRootHumanAdmin(engine.db, {
        orgId: org.id,
        actor: rootAdminActor,
        boundRealmId: rootRealm.id,
        authKind: "bearer",
      }),
    ).toBe(true);
    expect(
      isOrgRootHumanAdmin(engine.db, {
        orgId: org.id,
        actor: rootAdminActor,
        boundRealmId: rootRealm.id,
        authKind: "cookie",
      }),
    ).toBe(false);
    expect(
      isOrgRootHumanAdmin(engine.db, {
        orgId: org.id,
        actor: rootMemberActor,
        boundRealmId: rootRealm.id,
        authKind: "bearer",
      }),
    ).toBe(false);
    expect(
      isOrgRootHumanAdmin(engine.db, {
        orgId: org.id,
        actor: rootAgentActor,
        boundRealmId: rootRealm.id,
        authKind: "bearer",
      }),
    ).toBe(false);
    expect(
      isOrgRootHumanAdmin(engine.db, {
        orgId: org.id,
        actor: { id: "ops-lead", kind: "human" },
        boundRealmId: ops.id,
        authKind: "bearer",
      }),
    ).toBe(false);

    // 1. Root human with role: "member" DENIED on all 7 ops
    const memberSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootMemberTok.token,
    });
    await expect(
      memberSurf.setObjectScope({ ref: targetObj.id, scope: "Blocked" }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      memberSurf.setObjectState({
        ref: targetObj.id,
        state: "inactive",
        label: "retired",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      memberSurf.updateObjectAliases({
        ref: targetObj.id,
        add: ["member-alias"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      memberSurf.updateObjectAliases({
        ref: targetObj.id,
        add: ["/legacy/member"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      memberSurf.updateObjectAliases({
        ref: targetObj.id,
        remove: ["existing-alias"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      memberSurf.moveObject({ ref: targetObj.id, parentRef: parentObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      memberSurf.deleteObject({ ref: targetObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    const rootEvidence = await engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Root evidence record",
      payload: { body: "Active evidence record so agent setObjectState reaches policy." },
    });

    // 2. Root agent DENIED on all 7 ops
    const agentSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootAgentTok.token,
    });
    await expect(
      agentSurf.setObjectScope({ ref: targetObj.id, scope: "Blocked" }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      agentSurf.setObjectState({
        ref: targetObj.id,
        state: "inactive",
        label: "retired",
        because: rootEvidence.id,
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      agentSurf.updateObjectAliases({
        ref: targetObj.id,
        add: ["agent-alias"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      agentSurf.updateObjectAliases({
        ref: targetObj.id,
        add: ["/legacy/agent"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      agentSurf.updateObjectAliases({
        ref: targetObj.id,
        remove: ["existing-alias"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      agentSurf.moveObject({ ref: targetObj.id, parentRef: parentObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      agentSurf.deleteObject({ ref: targetObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // 3. Non-root subtree human (M2 & M12b) STILL DENIED on admin ops in /ops/sub
    const subtreeHumanSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsSubtreeHumanTok.token,
    });
    await expect(
      subtreeHumanSurf.setObjectScope({ ref: targetObj.id, scope: "M2 blocked" }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      subtreeHumanSurf.updateObjectAliases({
        ref: targetObj.id,
        add: ["/legacy/m12b"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      subtreeHumanSurf.updateObjectAliases({
        ref: targetObj.id,
        remove: ["existing-alias"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      subtreeHumanSurf.moveObject({ ref: targetObj.id, parentRef: parentObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      subtreeHumanSurf.deleteObject({ ref: targetObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // 4. Root admin Cookie DENIED on ALL 7 child-realm object mutations over HTTP!
    const rootCookie = await exchangeTokenForCookie(srv, rootAdminTok.token);
    const postWithCookie = async (endpoint: string, body: unknown) =>
      fetch(`${srv.url}${endpoint}`, {
        method: "POST",
        headers: {
          Cookie: rootCookie,
          Origin: srv.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    for (const [endpoint, body] of [
      ["/v1/objects/scope", { ref: targetObj.id, scope: "Cookie blocked" }],
      [
        "/v1/objects/state",
        { ref: targetObj.id, state: "inactive", label: "retired" },
      ],
      ["/v1/objects/aliases", { ref: targetObj.id, add: ["cookie-alias"] }],
      ["/v1/objects/aliases", { ref: targetObj.id, add: ["/legacy/cookie"] }],
      ["/v1/objects/aliases", { ref: targetObj.id, remove: ["existing-alias"] }],
      ["/v1/objects/move", { ref: targetObj.id, parentRef: parentObj.id }],
      ["/v1/objects/delete", { ref: targetObj.id }],
    ] as const) {
      const res = await postWithCookie(endpoint, body);
      expect(res.status, `Cookie MUST be 403 on ${endpoint}`).toBe(403);
    }

    // Also verify LocalMindSurface Cookie blocks normal alias add & setObjectState at policy layer
    const cookieLocal = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: rootAdminActor,
        boundRealmId: rootRealm.id,
        boundSource: "cookie",
        authKind: "cookie",
      },
      ownsEngine: false,
    });
    await expect(
      cookieLocal.updateObjectAliases({
        ref: targetObj.id,
        add: ["cookie-local-alias"],
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      cookieLocal.setObjectState({
        ref: targetObj.id,
        state: "inactive",
        label: "retired",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await cookieLocal.close();
  });

  it("T1 C8-4: Archived child realm returns CONFLICT (realm_archived) even for root human admin; local CLI enforces actor role === admin without hardcoding true", async () => {
    const homeDir = makeTempDir("meru-v082-c8-archive-and-cli-");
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
      actor: rootAdminActor,
    });
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const archivedSub = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "frozen",
      name: "Frozen Sub",
    });
    const activeSub = engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: rootRealm.id,
      parentId: ops.id,
      slug: "active",
      name: "Active Sub",
    });

    const frozenObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: archivedSub.id,
      kind: "service",
      name: "frozen-svc",
    });
    engine.objects.updateObjectAliases({
      actor: rootAdminActor,
      viewerRealmId: archivedSub.id,
      objectId: frozenObj.id,
      add: ["frozen-alias"],
    });
    const activeObj = engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: activeSub.id,
      kind: "service",
      name: "live-svc",
    });

    // Archive /ops/frozen
    engine.ledger.archiveRealm({
      actor: rootAdminActor,
      orgId: org.id,
      realmId: archivedSub.id,
    });

    const rootAdminTok = srv.createToken({
      actorId: "alice-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    srv.createToken({
      actorId: "bob-member",
      actorKind: "human",
      actorRole: "member",
      boundRealmId: rootRealm.id,
    });
    const adminSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootAdminTok.token,
    });

    // Every object admin mutation on archived /ops/frozen MUST fail with CONFLICT (409 realm_archived)
    for (const [label, op] of [
      [
        "setObjectScope",
        () => adminSurf.setObjectScope({ ref: frozenObj.id, scope: "Blocked" }),
      ],
      [
        "setObjectState",
        () =>
          adminSurf.setObjectState({
            ref: frozenObj.id,
            state: "inactive",
            label: "archived",
          }),
      ],
      [
        "normal alias add",
        () =>
          adminSurf.updateObjectAliases({
            ref: frozenObj.id,
            add: ["blocked-alias"],
          }),
      ],
      [
        "path alias add",
        () =>
          adminSurf.updateObjectAliases({
            ref: frozenObj.id,
            add: ["/legacy/frozen"],
          }),
      ],
      [
        "alias remove",
        () =>
          adminSurf.updateObjectAliases({
            ref: frozenObj.id,
            remove: ["frozen-alias"],
          }),
      ],
      [
        "moveObject",
        () => adminSurf.moveObject({ ref: frozenObj.id, parentRef: null }),
      ],
      [
        "deleteObject",
        () => adminSurf.deleteObject({ ref: frozenObj.id }),
      ],
    ] as const) {
      await expect(op(), `${label} must fail with CONFLICT on archived child realm`).rejects.toMatchObject({
        code: "CONFLICT",
      });
    }

    // Close server so local CLI can open SQLite directly
    await srv.close();
    openServers.pop();

    // Local CLI bound to `/` with --as-human:
    // - bob-member (role: member) MUST be denied on child-realm object set --scope
    const memberCli = await runCli(
      homeDir,
      [
        "object",
        "set",
        activeObj.id,
        "--scope",
        "Member CLI blocked",
        "--actor",
        "bob-member",
        "--as-human",
        "--json",
      ],
      { MERU_MIND_VIEWER_REALM_ID: "/" },
    );
    expect(memberCli.exitCode).not.toBe(0);
    expect(
      (JSON.parse(memberCli.stderr || memberCli.stdout) as { error: string })
        .error,
    ).toBe("forbidden");

    // - alice-admin (role: admin in actors table) SUCCEEDS on child-realm object set --scope, normal alias --add, and set --state!
    const adminScopeCli = await runCli(
      homeDir,
      [
        "object",
        "set",
        activeObj.id,
        "--scope",
        "Verified local root admin scope",
        "--actor",
        "alice-admin",
        "--as-human",
        "--json",
      ],
      { MERU_MIND_VIEWER_REALM_ID: "/" },
    );
    expect(adminScopeCli.exitCode).toBe(0);
    expect(
      (
        JSON.parse(adminScopeCli.stdout) as {
          object: { scope?: string };
        }
      ).object.scope,
    ).toBe("Verified local root admin scope");

    const adminAliasCli = await runCli(
      homeDir,
      [
        "object",
        "alias",
        activeObj.id,
        "--add",
        "Live Service Alias",
        "--actor",
        "alice-admin",
        "--as-human",
        "--json",
      ],
      { MERU_MIND_VIEWER_REALM_ID: "/" },
    );
    expect(adminAliasCli.exitCode).toBe(0);
    expect(
      (JSON.parse(adminAliasCli.stdout) as { added: string[] }).added,
    ).toEqual(["Live Service Alias"]);
  });
});
