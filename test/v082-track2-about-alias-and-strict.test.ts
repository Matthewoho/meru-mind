import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  LocalMindSurface,
  RemoteMindSurface,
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

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBot: Actor = { id: "worker-bot", kind: "agent", family: "codex" };

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  homeDir: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined> },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MERU_MIND_HOME: homeDir,
    MERU_MIND_DISABLE_VECTOR: "1",
    ...(opts?.env ?? {}),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  try {
    const res = await execFileAsync(process.execPath, ["--no-warnings", cliBin, ...args], {
      cwd: opts?.cwd,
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

describe("v0.8.2 Track 2 Commit C6: --about same-kind alias & normalized-name resolution + cross-kind suggestions", () => {
  it("T1 C6-1: Unique non-path alias and normalized own-name bind canonical object with 0 resource_tags and echo resolvedViaAlias", async () => {
    const homeDir = makeTempDir("meru-v082-c6-unique-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "AliasOrg",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      scope: "Operations domain",
    });

    const fileHub = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "file-hub-server",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: fileHub.id,
      add: ["Billing Gateway", "fh-svc"],
    });

    const surf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agentBot,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "bearer",
      },
      ownsEngine: false,
    });

    // 1. Explicit non-path alias (case & separator normalized: "Billing Gateway" <-> "billing_gateway")
    const viaAlias = await surf.write({
      in: "/ops",
      title: "Timeout tuning via alias",
      body: "Raised upstream timeout to 30s.",
      about: ["service:billing_gateway"],
      idempotencyKey: "c6-alias-1",
    });
    expect(engine.db.listObjectIdsForEntry(viaAlias.record.id, org.id)).toEqual([
      fileHub.id,
    ]);
    expect(
      engine.db.listResourceTagsForEntry(viaAlias.record.id, org.id),
    ).toEqual([]);
    expect(viaAlias.unfiled).toBeUndefined();
    expect(viaAlias.resolvedViaAlias).toEqual([
      {
        input: "service:billing_gateway",
        canonicalRef: "service:file-hub-server",
        objectId: fileHub.id,
        matchedBy: "alias",
        matchedAlias: "Billing Gateway",
      },
    ]);

    // 2. Normalized own-name hit (service:file_hub_server -> service:file-hub-server)
    const viaNormName = await surf.write({
      in: "/ops",
      title: "Connection pool note via underscore",
      body: "Increased max connections to 64.",
      about: ["service:file_hub_server"],
      idempotencyKey: "c6-norm-1",
    });
    expect(
      engine.db.listObjectIdsForEntry(viaNormName.record.id, org.id),
    ).toEqual([fileHub.id]);
    expect(
      engine.db.listResourceTagsForEntry(viaNormName.record.id, org.id),
    ).toEqual([]);
    expect(viaNormName.unfiled).toBeUndefined();
    expect(viaNormName.resolvedViaAlias).toEqual([
      {
        input: "service:file_hub_server",
        canonicalRef: "service:file-hub-server",
        objectId: fileHub.id,
        matchedBy: "normalized_name",
      },
    ]);

    // 3. Exact match does NOT emit resolvedViaAlias
    const viaExact = await surf.write({
      in: "/ops",
      title: "Exact object write",
      body: "Exact match stays quiet.",
      about: ["service:file-hub-server"],
      idempotencyKey: "c6-exact-1",
    });
    expect(engine.db.listObjectIdsForEntry(viaExact.record.id, org.id)).toEqual(
      [fileHub.id],
    );
    expect(viaExact.resolvedViaAlias).toBeUndefined();

    await surf.close();
  });

  it("T1 C6-2: Inactive object alias hit binds cleanly AND surfaces inactive warning in JSON & CLI Markdown", async () => {
    const homeDir = makeTempDir("meru-v082-c6-inactive-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "InactiveAliasOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
    });
    const legacySvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "legacy-checkout",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: legacySvc.id,
      add: ["old-checkout"],
    });
    engine.objects.setObjectState({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: legacySvc.id,
      state: "inactive",
      label: "deprecated",
      since: "2026-01-15",
    });
    await engine.close();

    // JSON output check via local CLI
    const cliJson = await runCli(homeDir, [
      "write",
      "--in",
      "/ops",
      "--title",
      "Postmortem on legacy checkout",
      "--body",
      "Documented final decommission step.",
      "--about",
      "service:old-checkout",
      "--idempotency-key",
      "c6-inactive-json",
      "--json",
    ]);
    expect(cliJson.exitCode).toBe(0);
    const parsed = JSON.parse(cliJson.stdout) as {
      id: string;
      resolvedViaAlias?: Array<Record<string, unknown>>;
    };
    expect(parsed.resolvedViaAlias).toEqual([
      {
        input: "service:old-checkout",
        canonicalRef: "service:legacy-checkout",
        objectId: legacySvc.id,
        matchedBy: "alias",
        matchedAlias: "old-checkout",
        inactive: true,
        inactiveBadge: "service:legacy-checkout deprecated 2026-01-15",
      },
    ]);

    // Markdown output includes explicit INACTIVE warning
    const cliMd = await runCli(homeDir, [
      "write",
      "--in",
      "/ops",
      "--title",
      "Postmortem on legacy checkout md",
      "--body",
      "Documented archive snapshot.",
      "--about",
      "service:old-checkout",
      "--idempotency-key",
      "c6-inactive-md",
    ]);
    expect(cliMd.exitCode).toBe(0);
    expect(cliMd.stdout).toContain("service:legacy-checkout");
    expect(cliMd.stdout).toContain("INACTIVE");
    expect(cliMd.stdout).toContain("deprecated 2026-01-15");

    // Verify 0 resource_tags written and canonical object linked
    const verifyEng = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(verifyEng);
    expect(verifyEng.db.listObjectIdsForEntry(parsed.id, org.id)).toEqual([
      legacySvc.id,
    ]);
    expect(verifyEng.db.listResourceTagsForEntry(parsed.id, org.id)).toEqual(
      [],
    );
  });

  it("T1 C6-3: Ambiguous visible same-kind alias falls back to resource_tag in non-strict mode and surfaces visible candidates in suggestedObjects", async () => {
    const homeDir = makeTempDir("meru-v082-c6-ambig-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "AmbigAliasOrg",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
    });
    const svcA = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "billing-v1",
    });
    const svcB = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "billing-v2",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: svcA.id,
      add: ["billing-core"],
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: svcB.id,
      add: ["billing-core"],
    });

    const surf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agentBot,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "bearer",
      },
      ownsEngine: false,
    });

    const res = await surf.write({
      in: "/ops",
      title: "Ambiguous alias check",
      body: "No object name mentioned in body text.",
      about: ["service:billing-core"],
      idempotencyKey: "c6-ambig-1",
    });

    // Backward-compatible: succeeds, binds 0 objects, writes resource_tag
    expect(engine.db.listObjectIdsForEntry(res.record.id, org.id)).toEqual([]);
    expect(engine.db.listResourceTagsForEntry(res.record.id, org.id)).toEqual([
      "service:billing-core",
    ]);
    expect(res.resolvedViaAlias).toBeUndefined();
    expect(res.unfiled).toBe(true);
    expect(res.suggestedObjects?.map((s) => s.ref)).toEqual([
      "service:billing-v1",
      "service:billing-v2",
    ]);
    expect(res.suggestedObjects?.every((s) => s.matchedBy === "ambiguous_alias")).toBe(
      true,
    );

    await surf.close();
  });

  it("T1 C6-4: Zero existence oracle (1 hidden vs 0 hidden is byte-for-byte identical) AND 1 visible + 1 hidden binds uniquely", async () => {
    const buildScenario = async (withHiddenAlias: boolean) => {
      const srv = await startMindServer({
        homeDir: makeTempDir(`meru-v082-c6-oracle-${withHiddenAlias}-`),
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
        actor: humanAlice,
      });
      const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
      const ops = engine.ledger.createRealm({
        orgId: org.id,
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        parentId: rootRealm.id,
        slug: "ops",
        name: "Ops",
      });
      const secretTeam = engine.ledger.createRealm({
        orgId: org.id,
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        parentId: rootRealm.id,
        slug: "secret-team",
        name: "Secret Team",
      });

      const visibleObj = engine.objects.createObject({
        actor: humanAlice,
        viewerRealmId: ops.id,
        kind: "service",
        name: "ops-gateway",
      });
      engine.objects.updateObjectAliases({
        actor: humanAlice,
        viewerRealmId: ops.id,
        objectId: visibleObj.id,
        add: ["shared-gw"],
      });

      if (withHiddenAlias) {
        const hiddenObj = engine.objects.createObject({
          actor: humanAlice,
          viewerRealmId: secretTeam.id,
          kind: "service",
          name: "stealth-vault",
        });
        engine.objects.updateObjectAliases({
          actor: humanAlice,
          viewerRealmId: secretTeam.id,
          objectId: hiddenObj.id,
          add: ["phantom-alias", "shared-gw"],
        });
      }

      const opsTok = srv.createToken({
        actorId: "ops-agent",
        actorKind: "agent",
        boundRealmId: ops.id,
      });

      // (a) Probe alias held ONLY by hidden object (or nonexistent)
      const probeRes = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opsTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops",
          title: "Oracle probe",
          body: "Testing hidden alias visibility.",
          about: ["service:phantom-alias"],
          occurredAt: "2026-11-30T00:00:00.000Z",
          idempotencyKey: "oracle-probe-1",
        }),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as Record<string, unknown>;

      // Normalize strictly per-instance random IDs/timestamps before byte-for-byte comparison
      const rec = probeJson.record as Record<string, unknown>;
      const hints = (
        (probeJson.collisionHints as Array<Record<string, unknown>>) ?? []
      ).map((h) => ({
        ...h,
        orgId: "<ORG_ID>",
        realmId: "<REALM_ID>",
        entityId: "<ENTITY_ID>",
        createdAt: "<CREATED_AT>",
      }));
      const normalized = JSON.stringify({
        ...probeJson,
        record: {
          ...rec,
          id: "<REC_ID>",
          orgId: "<ORG_ID>",
          realmId: "<REALM_ID>",
          createdAt: "<CREATED_AT>",
        },
        ...(probeJson.collisionHints ? { collisionHints: hints } : {}),
      });

      // (b) 1 visible + 1 hidden sharing "shared-gw" -> uniquely binds visible ops-gateway!
      const uniqueRes = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opsTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops",
          title: "Shared alias with hidden sibling",
          body: "Should bind strictly to visible ops-gateway.",
          about: ["service:shared-gw"],
          idempotencyKey: "shared-gw-1",
        }),
      });
      expect(uniqueRes.status).toBe(200);
      const uniqueJson = (await uniqueRes.json()) as {
        record: { id: string };
        resolvedViaAlias?: Array<{ objectId: string; canonicalRef: string }>;
      };
      expect(
        engine.db.listObjectIdsForEntry(uniqueJson.record.id, org.id),
      ).toEqual([visibleObj.id]);
      expect(
        engine.db.listResourceTagsForEntry(uniqueJson.record.id, org.id),
      ).toEqual([]);
      expect(uniqueJson.resolvedViaAlias?.[0]?.canonicalRef).toBe(
        "service:ops-gateway",
      );

      return normalized;
    };

    const withoutHidden = await buildScenario(false);
    const withHidden = await buildScenario(true);
    expect(withHidden).toBe(withoutHidden);
  });

  it("T1 C6-5: V8 path aliases (/legacy/svc, /old-path) NEVER match --about; cross-kind refs do NOT bind and DO surface in suggestedObjects", async () => {
    const homeDir = makeTempDir("meru-v082-c6-path-and-xkind-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "PathAndXKindOrg",
      policy: "tree",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const billingSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "billing-api",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: billingSvc.id,
      add: ["/legacy/svc", "/old-path", "pay-gw"],
    });

    const surf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agentBot,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "bearer",
      },
      ownsEngine: false,
    });

    // V8 path alias probes: NONE may bind or suggest via path alias
    for (const badAbout of [
      "service:/legacy/svc",
      "service:legacy/svc",
      "service:legacy-svc",
      "service:/old-path",
      "service:old-path",
      "repo:/old-path",
      "repo:old-path",
    ]) {
      const res = await surf.write({
        in: "/ops",
        title: `Path probe ${badAbout}`,
        body: "Body contains no object words.",
        about: [badAbout],
        idempotencyKey: `path-probe-${badAbout}`,
      });
      expect(engine.db.listObjectIdsForEntry(res.record.id, org.id)).toEqual(
        [],
      );
      expect(res.resolvedViaAlias).toBeUndefined();
      expect(res.suggestedObjects ?? []).toEqual([]);
    }

    // Cross-kind probes: repo:billing-api, repo:billing_api, repo:pay-gw -> DO NOT bind, DO suggest service:billing-api
    for (const xkindAbout of [
      "repo:billing-api",
      "repo:billing_api",
      "repo:pay-gw",
    ]) {
      const res = await surf.write({
        in: "/ops",
        title: `Cross-kind probe ${xkindAbout}`,
        body: "Body has no mention of the service name.",
        about: [xkindAbout],
        idempotencyKey: `xkind-${xkindAbout}`,
      });
      expect(engine.db.listObjectIdsForEntry(res.record.id, org.id)).toEqual(
        [],
      );
      expect(engine.db.listResourceTagsForEntry(res.record.id, org.id)).toEqual(
        [xkindAbout],
      );
      expect(res.resolvedViaAlias).toBeUndefined();
      expect(res.unfiled).toBe(true);
      expect(res.suggestedObjects).toEqual([
        expect.objectContaining({
          id: billingSvc.id,
          ref: "service:billing-api",
          kind: "service",
          name: "billing-api",
          matchedBy: "cross_kind",
        }),
      ]);
    }

    await surf.close();
  });

  it("T1 C6-6: Realm-qualified --about only matches aliases within that realm; .meru-mind-about and MERU_MIND_DEFAULT_ABOUT remain exact-only", async () => {
    const homeDir = makeTempDir("meru-v082-c6-qual-and-default-");
    const engine = await createMindEngine({ homeDir, enableVector: false });

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "QualDefaultOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const eng = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Eng",
    });
    const opsSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "ops-runner",
    });
    const engSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: eng.id,
      kind: "service",
      name: "eng-runner",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: opsSvc.id,
      add: ["shared-runner"],
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: eng.id,
      objectId: engSvc.id,
      add: ["shared-runner", "eng-only-alias"],
    });

    const surf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agentBot,
        boundRealmId: rootRealm.id,
        boundSource: "open-default:/",
        authKind: "local",
      },
      ownsEngine: false,
    });

    // Realm-qualified disambiguates /ops/service:shared-runner -> opsSvc
    const qualHit = await surf.write({
      in: "/ops",
      title: "Qualified alias hit",
      body: "Disambiguated by realm prefix.",
      about: ["/ops/service:shared-runner"],
      idempotencyKey: "qual-hit-1",
    });
    expect(engine.db.listObjectIdsForEntry(qualHit.record.id, org.id)).toEqual([
      opsSvc.id,
    ]);
    expect(
      engine.db.listResourceTagsForEntry(qualHit.record.id, org.id),
    ).toEqual([]);

    // Realm-qualified /ops/service:eng-only-alias MUST NOT match engSvc in /eng
    const qualMiss = await surf.write({
      in: "/ops",
      title: "Qualified alias miss across realms",
      body: "Alias belongs to /eng, not /ops.",
      about: ["/ops/service:eng-only-alias"],
      idempotencyKey: "qual-miss-1",
    });
    expect(engine.db.listObjectIdsForEntry(qualMiss.record.id, org.id)).toEqual(
      [],
    );
    expect(
      engine.db.listResourceTagsForEntry(qualMiss.record.id, org.id),
    ).toEqual(["service:eng-only-alias"]);

    // Default-about via MERU_MIND_DEFAULT_ABOUT MUST remain exact-only (alias & normalized name rejected!)
    await expect(
      surf.write({
        in: "/ops",
        title: "Default env alias rejected",
        body: "Alias must not resolve for MERU_MIND_DEFAULT_ABOUT.",
        defaultAboutHint: { source: "env", refs: ["service:eng-only-alias"] },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      surf.write({
        in: "/ops",
        title: "Default env normalized name rejected",
        body: "Underscore variant must not resolve for MERU_MIND_DEFAULT_ABOUT.",
        defaultAboutHint: { source: "env", refs: ["service:ops_runner"] },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Default-about via .meru-mind-about MUST remain exact-only (ignored cleanly, 0 object links, 0 tags!)
    const markerAliasRes = await surf.write({
      in: "/ops",
      title: "Workspace marker alias ignored",
      body: "Workspace marker stays exact-only.",
      defaultAboutHint: {
        source: "workspace_marker",
        refs: ["service:eng-only-alias", "service:ops_runner"],
      },
      idempotencyKey: "marker-exact-only",
    });
    expect(
      engine.db.listObjectIdsForEntry(markerAliasRes.record.id, org.id),
    ).toEqual([]);
    expect(
      engine.db.listResourceTagsForEntry(markerAliasRes.record.id, org.id),
    ).toEqual([]);
    expect(markerAliasRes.aboutSource).toBe("none");
    expect(markerAliasRes.ignoredDefaultAbout).toEqual([
      { source: "workspace_marker", reason: "unresolved" },
      { source: "workspace_marker", reason: "unresolved" },
    ]);

    await surf.close();
    await engine.close();

    // Also verify real `.meru-mind-about` file on disk via CLI stays exact-only
    const workDir = makeTempDir("meru-v082-c6-marker-cwd-");
    fs.writeFileSync(
      path.join(workDir, ".meru-mind-about"),
      "service:eng-only-alias\nservice:ops_runner\n",
      "utf8",
    );
    const markerCli = await runCli(
      homeDir,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "CLI workspace marker exact-only",
        "--body",
        "Must not bind aliases.",
        "--json",
      ],
      { cwd: workDir },
    );
    expect(markerCli.exitCode).toBe(0);
    const markerOut = JSON.parse(markerCli.stdout) as {
      aboutSource: string;
      ignoredDefaultAbout?: Array<{ source: string; reason: string }>;
    };
    expect(markerOut.aboutSource).toBe("none");
    expect(markerOut.ignoredDefaultAbout).toHaveLength(2);
  });

  it("T1 C6-7: All 4 entrypoints (routing vote, local CLI write, rule add, HTTP POST /v1/write) resolve same-kind alias identically", async () => {
    // 1. Local CLI write + Tier-3 routing vote in open mode (no --in) + local rule add
    const localHome = makeTempDir("meru-v082-c6-4way-local-");
    const localEng = await createMindEngine({
      homeDir: localHome,
      enableVector: false,
    });
    const { org: localOrg, rootRealm: localRoot } = localEng.ledger.createOrg({
      name: "FourWayLocal",
      policy: "open",
    });
    const localOps = localEng.ledger.createRealm({
      orgId: localOrg.id,
      actor: humanAlice,
      viewerRealmId: localRoot.id,
      parentId: localRoot.id,
      slug: "ops",
      name: "Ops",
    });
    const localSvc = localEng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: localOps.id,
      kind: "service",
      name: "deploy-pilot",
    });
    localEng.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: localOps.id,
      objectId: localSvc.id,
      add: ["dp-bot"],
    });
    await localEng.close();

    // Entrypoint 1 & 2: Tier-3 routing vote + Local CLI write (NO --in -> routes via alias owner to /ops!)
    const cliWrite = await runCli(localHome, [
      "write",
      "--title",
      "Routed via alias",
      "--body",
      "No --in supplied; should vote /ops via alias dp-bot.",
      "--about",
      "service:dp-bot",
      "--json",
    ]);
    expect(cliWrite.exitCode).toBe(0);
    const cliWriteJson = JSON.parse(cliWrite.stdout) as {
      id: string;
      realmPath: string;
      routedBy: string;
      resolvedViaAlias?: Array<{ objectId: string; canonicalRef: string }>;
    };
    expect(cliWriteJson.routedBy).toBe("about");
    expect(cliWriteJson.realmPath).toBe("/ops");
    expect(cliWriteJson.resolvedViaAlias?.[0]?.objectId).toBe(localSvc.id);

    // Entrypoint 3: rule add via local CLI
    const cliRule = await runCli(localHome, [
      "rule",
      "add",
      "--in",
      "/ops",
      "--title",
      "Pilot deploy guard",
      "--body",
      "Always verify staging receipt first.",
      "--about",
      "service:dp-bot",
      "--as-human",
      "--json",
    ]);
    expect(cliRule.exitCode).toBe(0);
    const cliRuleJson = JSON.parse(cliRule.stdout) as { id: string };

    const checkLocal = await createMindEngine({
      homeDir: localHome,
      enableVector: false,
    });
    openEngines.push(checkLocal);
    expect(
      checkLocal.db.listObjectIdsForEntry(cliWriteJson.id, localOrg.id),
    ).toEqual([localSvc.id]);
    expect(
      checkLocal.db.listResourceTagsForEntry(cliWriteJson.id, localOrg.id),
    ).toEqual([]);
    expect(
      checkLocal.db.listObjectIdsForEntry(cliRuleJson.id, localOrg.id),
    ).toEqual([localSvc.id]);
    expect(
      checkLocal.db.listResourceTagsForEntry(cliRuleJson.id, localOrg.id),
    ).toEqual([]);

    // Entrypoint 4: HTTP POST /v1/write + HTTP POST /v1/rules + Remote routing vote
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v082-c6-4way-http-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const httpOrg = srv.engine.db.listOrgs()[0]!;
    const httpRoot = srv.engine.db.getRealmByPath(httpOrg.id, "/")!;
    const httpOps = srv.engine.ledger.createRealm({
      orgId: httpOrg.id,
      actor: humanAlice,
      viewerRealmId: httpRoot.id,
      parentId: httpRoot.id,
      slug: "ops",
      name: "Ops",
    });
    const httpSvc = srv.engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: httpOps.id,
      kind: "service",
      name: "deploy-pilot",
    });
    srv.engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: httpOps.id,
      objectId: httpSvc.id,
      add: ["dp-bot"],
    });
    const humanTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: null,
    });
    const remote = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: humanTok.token,
    });

    const httpWrite = await remote.write({
      title: "HTTP alias routed write",
      body: "No in supplied; votes /ops via alias.",
      about: ["service:dp-bot"],
    });
    expect(httpWrite.routedBy).toBe("about");
    expect(httpWrite.record.realmId).toBe(httpOps.id);
    expect(httpWrite.resolvedViaAlias).toEqual([
      {
        input: "service:dp-bot",
        canonicalRef: "service:deploy-pilot",
        objectId: httpSvc.id,
        matchedBy: "alias",
        matchedAlias: "dp-bot",
      },
    ]);
    expect(
      srv.engine.db.listObjectIdsForEntry(httpWrite.record.id, httpOrg.id),
    ).toEqual([httpSvc.id]);
    expect(
      srv.engine.db.listResourceTagsForEntry(httpWrite.record.id, httpOrg.id),
    ).toEqual([]);

    const httpRule = await remote.addRule({
      in: "/ops",
      title: "HTTP rule via alias",
      body: "Rule bound through alias.",
      about: ["service:deploy_pilot"],
    });
    expect(
      srv.engine.db.listObjectIdsForEntry(httpRule.id, httpOrg.id),
    ).toEqual([httpSvc.id]);
    expect(
      srv.engine.db.listResourceTagsForEntry(httpRule.id, httpOrg.id),
    ).toEqual([]);
  });
});

function snapshotCoreRowCounts(homeDir: string): {
  records: number;
  entryObjects: number;
  resourceTags: number;
  changeLog: number;
  idempotencyKeys: number;
  realms: number;
  latestSeq: number;
} {
  const db = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
    readOnly: true,
  });
  try {
    const count = (table: string) =>
      Number(
        (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number })
          .c,
      );
    const seqRow = db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM change_log")
      .get() as { s: number };
    return {
      records: count("records"),
      entryObjects: count("entry_objects"),
      resourceTags: count("resource_tags"),
      changeLog: count("change_log"),
      idempotencyKeys: count("idempotency_keys"),
      realms: count("realms"),
      latestSeq: Number(seqRow.s),
    };
  } finally {
    db.close();
  }
}

describe("v0.8.2 Track 2 Commit C7: Optional strict mode (--strict-about / strictAbout / MERU_MIND_STRICT_ABOUT)", () => {
  it("T1 C7-1: Strict rejection in open mode (without --in) leaves 0 rows across all tables, NO lazy /inbox created, and unchanged latestSeq (local CLI & HTTP)", async () => {
    // 1. Local CLI in open mode (would normally Tier-4 lazy-create /inbox!)
    const localHome = makeTempDir("meru-v082-c7-open-local-");
    const initEng = await createMindEngine({
      homeDir: localHome,
      enableVector: false,
    });
    const { org: localOrg } = initEng.ledger.createOrg({
      name: "StrictOpenLocal",
      policy: "open",
    });
    expect(initEng.db.getRealmByPath(localOrg.id, "/inbox")).toBeNull();
    await initEng.close();

    const beforeLocal = snapshotCoreRowCounts(localHome);
    const cliReject = await runCli(localHome, [
      "write",
      "--title",
      "Strict miss without --in",
      "--body",
      "Must reject pre-routing without creating /inbox.",
      "--about",
      "service:does-not-exist",
      "--strict-about",
      "--idempotency-key",
      "strict-local-idem-1",
      "--json",
    ]);
    expect(cliReject.exitCode).not.toBe(0);
    const cliErrPayload = JSON.parse(
      cliReject.stderr || cliReject.stdout,
    ) as {
      error: string;
      message: string;
      try?: string;
      details?: { createObjectHint?: string };
    };
    expect(cliErrPayload.error).toBe("not_found");
    expect(cliErrPayload.try).toBe(
      'meru-mind ls <realm> --only objects — if an existing object matches, add an alias: meru-mind object alias <existing-object> --add does-not-exist ; otherwise create: meru-mind object create --in <realm> --kind service --name does-not-exist --alias "<common-name>"',
    );
    expect(cliErrPayload.details?.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind service --name does-not-exist",
    );

    const afterLocal = snapshotCoreRowCounts(localHome);
    expect(afterLocal).toEqual(beforeLocal);

    const verifyLocal = await createMindEngine({
      homeDir: localHome,
      enableVector: false,
    });
    openEngines.push(verifyLocal);
    expect(verifyLocal.db.getRealmByPath(localOrg.id, "/inbox")).toBeNull();

    // 2. HTTP POST /v1/write in open mode (unbound token, no `in` -> would normally lazy-create /inbox!)
    const httpHome = makeTempDir("meru-v082-c7-open-http-");
    const srv = await startMindServer({
      homeDir: httpHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const httpOrg = srv.engine.db.listOrgs()[0]!;
    expect(srv.engine.db.getRealmByPath(httpOrg.id, "/inbox")).toBeNull();
    const tok = srv.createToken({
      actorId: "open-agent",
      actorKind: "agent",
      boundRealmId: null,
    });

    const beforeHttp = snapshotCoreRowCounts(httpHome);
    const httpRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "HTTP strict miss without in",
        body: "Must reject pre-routing with zero side effects.",
        about: ["service:missing-http-svc"],
        strictAbout: true,
        idempotencyKey: "strict-http-idem-1",
      }),
    });
    expect(httpRes.status).toBe(404);
    const httpErr = (await httpRes.json()) as {
      error: string;
      message: string;
      try?: string;
      details?: { createObjectHint?: string };
    };
    expect(httpErr.error).toBe("not_found");
    expect(httpErr.try).toBe(
      'meru-mind ls <realm> --only objects — if an existing object matches, add an alias: meru-mind object alias <existing-object> --add missing-http-svc ; otherwise create: meru-mind object create --in <realm> --kind service --name missing-http-svc --alias "<common-name>"',
    );
    expect(httpErr.details?.createObjectHint).toBe(
      "meru-mind object create --in <realm> --kind service --name missing-http-svc",
    );

    const afterHttp = snapshotCoreRowCounts(httpHome);
    expect(afterHttp).toEqual(beforeHttp);
    expect(srv.engine.db.getRealmByPath(httpOrg.id, "/inbox")).toBeNull();

    // Non-boolean strictAbout rejected cleanly with 400 invalid_input
    const badTypeRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Bad strictAbout type",
        body: "Should reject invalid boolean.",
        strictAbout: "yes",
      }),
    });
    expect(badTypeRes.status).toBe(400);
    const badTypeErr = (await badTypeRes.json()) as { error: string };
    expect(badTypeErr.error).toBe("invalid_input");
  });

  it("T1 C7-2: Hidden object vs nonexistent object produces byte-for-byte identical not_found error (local CLI & HTTP)", async () => {
    const runProbe = async (withHidden: boolean) => {
      const homeDir = makeTempDir(`meru-v082-c7-oracle-${withHidden}-`);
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
        actor: humanAlice,
      });
      const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
      const ops = engine.ledger.createRealm({
        orgId: org.id,
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        parentId: rootRealm.id,
        slug: "ops",
        name: "Ops",
      });
      const secret = engine.ledger.createRealm({
        orgId: org.id,
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        parentId: rootRealm.id,
        slug: "secret",
        name: "Secret",
      });

      if (withHidden) {
        const hiddenObj = engine.objects.createObject({
          actor: humanAlice,
          viewerRealmId: secret.id,
          kind: "service",
          name: "stealth-api",
        });
        engine.objects.updateObjectAliases({
          actor: humanAlice,
          viewerRealmId: secret.id,
          objectId: hiddenObj.id,
          add: ["stealth-gw"],
        });
      }

      const opsTok = srv.createToken({
        actorId: "ops-agent",
        actorKind: "agent",
        boundRealmId: ops.id,
      });

      const httpExactRes = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opsTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops",
          title: "Probe hidden exact",
          body: "Should be byte-identical.",
          about: ["service:stealth-api"],
          strictAbout: true,
        }),
      });
      const httpExactText = await httpExactRes.text();

      const httpAliasRes = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opsTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/ops",
          title: "Probe hidden alias",
          body: "Should be byte-identical.",
          about: ["service:stealth-gw"],
          strictAbout: true,
        }),
      });
      const httpAliasText = await httpAliasRes.text();

      await srv.close();
      openServers.pop();

      const localCliRes = await runCli(
        homeDir,
        [
          "write",
          "--in",
          "/ops",
          "--title",
          "Probe hidden local CLI",
          "--body",
          "Should be byte-identical.",
          "--about",
          "service:stealth-gw",
          "--strict-about",
          "--json",
        ],
        { env: { MERU_MIND_VIEWER_REALM_ID: "/ops" } },
      );

      return {
        httpExactStatus: httpExactRes.status,
        httpExactText,
        httpAliasStatus: httpAliasRes.status,
        httpAliasText,
        localCliExit: localCliRes.exitCode,
        localCliStderr: localCliRes.stderr,
        localCliStdout: localCliRes.stdout,
      };
    };

    const withoutHidden = await runProbe(false);
    const withHidden = await runProbe(true);
    expect(withHidden.httpExactStatus).toBe(404);
    expect(withHidden.httpAliasStatus).toBe(404);
    expect(withHidden.localCliExit).not.toBe(0);
    expect(withHidden).toEqual(withoutHidden);
  });

  it("T1 C7-3: Ambiguous visible alias in strict mode returns ambiguous_ref listing ONLY visible candidates (never hidden), with zero DB side effects and unchanged latestSeq", async () => {
    const homeDir = makeTempDir("meru-v082-c7-ambig-");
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
      actor: humanAlice,
    });
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const secret = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "secret",
      name: "Secret",
    });

    const gwA = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "gw-alpha",
    });
    const gwB = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "gw-beta",
    });
    const gwHidden = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: secret.id,
      kind: "service",
      name: "gw-secret",
    });
    for (const [realmId, objId] of [
      [ops.id, gwA.id],
      [ops.id, gwB.id],
      [secret.id, gwHidden.id],
    ] as const) {
      engine.objects.updateObjectAliases({
        actor: humanAlice,
        viewerRealmId: realmId,
        objectId: objId,
        add: ["core-gw"],
      });
    }

    const opsTok = srv.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
    });

    const before = snapshotCoreRowCounts(homeDir);
    const ambRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Ambiguous strict write",
        body: "Must fail with ambiguous_ref.",
        about: ["service:core-gw"],
        strictAbout: true,
        idempotencyKey: "strict-ambig-1",
      }),
    });
    expect(ambRes.status).toBe(400);
    const ambJson = (await ambRes.json()) as {
      error: string;
      candidates?: string[];
      try?: string;
    };
    expect(ambJson.error).toBe("ambiguous_ref");
    expect(ambJson.candidates).toEqual(["service:gw-alpha", "service:gw-beta"]);
    expect(JSON.stringify(ambJson)).not.toContain("gw-secret");

    // Cross-kind strict rejection includes visible cross-kind candidate (still zero side effects!)
    const xkindRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opsTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        title: "Cross-kind strict write",
        body: "Wrong kind should reject and suggest visible service.",
        about: ["repo:gw-alpha"],
        strictAbout: true,
        idempotencyKey: "strict-xkind-1",
      }),
    });
    expect(xkindRes.status).toBe(404);
    const xkindJson = (await xkindRes.json()) as {
      error: string;
      candidates?: string[];
      try?: string;
    };
    expect(xkindJson.error).toBe("not_found");
    expect(xkindJson.candidates).toEqual(["service:gw-alpha"]);

    const after = snapshotCoreRowCounts(homeDir);
    expect(after).toEqual(before);
  });

  it("T1 C7-4: Valid exact, unique alias, normalized own-name, and --about none (about: []) ALL succeed under strictAbout: true", async () => {
    const homeDir = makeTempDir("meru-v082-c7-valid-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "StrictValidOrg",
      policy: "open",
    });
    const ops = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      kind: "service",
      name: "file-hub-server",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: svc.id,
      add: ["fh-core"],
    });

    const surf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agentBot,
        boundRealmId: ops.id,
        boundSource: "test",
        authKind: "bearer",
      },
      ownsEngine: false,
    });

    // 1. Exact ref
    const r1 = await surf.write({
      in: "/ops",
      title: "Strict exact",
      body: "Exact ref succeeds.",
      about: ["service:file-hub-server"],
      strictAbout: true,
    });
    expect(engine.db.listObjectIdsForEntry(r1.record.id, org.id)).toEqual([
      svc.id,
    ]);

    // 2. Unique explicit alias
    const r2 = await surf.write({
      in: "/ops",
      title: "Strict alias",
      body: "Unique alias succeeds.",
      about: ["service:fh-core"],
      strictAbout: true,
    });
    expect(engine.db.listObjectIdsForEntry(r2.record.id, org.id)).toEqual([
      svc.id,
    ]);

    // 3. Normalized own-name
    const r3 = await surf.write({
      in: "/ops",
      title: "Strict normalized name",
      body: "Normalized own name succeeds.",
      about: ["service:file_hub_server"],
      strictAbout: true,
    });
    expect(engine.db.listObjectIdsForEntry(r3.record.id, org.id)).toEqual([
      svc.id,
    ]);

    // 4. Explicit opt-out: about: [] and --about none
    const r4 = await surf.write({
      in: "/ops",
      title: "Strict opt-out empty array",
      body: "Explicit about: [] succeeds.",
      about: [],
      strictAbout: true,
    });
    expect(r4.aboutSource).toBe("none");

    const r5 = await surf.write({
      in: "/ops",
      title: "Strict opt-out none token",
      body: "Explicit about: ['none'] succeeds.",
      about: ["none"],
      strictAbout: true,
    });
    expect(r5.aboutSource).toBe("explicit_none");
    expect(r5.record.aboutExplicitNone).toBe(true);

    await surf.close();
  });

  it("T1 C7-5: MERU_MIND_STRICT_ABOUT=1 works end-to-end across local CLI, remote CLI, and RemoteMindSurface; TOP_LEVEL_HELP stays <= 30 lines", async () => {
    // 1. Local CLI with MERU_MIND_STRICT_ABOUT=1
    const localHome = makeTempDir("meru-v082-c7-env-local-");
    const localEng = await createMindEngine({
      homeDir: localHome,
      enableVector: false,
    });
    const { org: localOrg, rootRealm: localRoot } = localEng.ledger.createOrg({
      name: "StrictEnvLocal",
      policy: "open",
    });
    const localOps = localEng.ledger.createRealm({
      orgId: localOrg.id,
      actor: humanAlice,
      viewerRealmId: localRoot.id,
      parentId: localRoot.id,
      slug: "ops",
      name: "Ops",
    });
    localEng.objects.createObject({
      actor: humanAlice,
      viewerRealmId: localOps.id,
      kind: "service",
      name: "known-svc",
    });
    await localEng.close();

    const envRejectLocal = await runCli(
      localHome,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Env strict local reject",
        "--body",
        "Must fail via MERU_MIND_STRICT_ABOUT=1.",
        "--about",
        "service:unknown-env-svc",
        "--json",
      ],
      { env: { MERU_MIND_STRICT_ABOUT: "1" } },
    );
    expect(envRejectLocal.exitCode).not.toBe(0);
    expect(
      (JSON.parse(envRejectLocal.stderr || envRejectLocal.stdout) as { error: string })
        .error,
    ).toBe("not_found");

    // Explicit --about none still succeeds under MERU_MIND_STRICT_ABOUT=1
    const envOptOutLocal = await runCli(
      localHome,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Env strict local opt-out",
        "--body",
        "Explicit --about none passes.",
        "--about",
        "none",
        "--json",
      ],
      { env: { MERU_MIND_STRICT_ABOUT: "1" } },
    );
    expect(envOptOutLocal.exitCode).toBe(0);

    // 2. HTTP server + RemoteMindSurface + Remote CLI with MERU_MIND_STRICT_ABOUT=1
    const httpHome = makeTempDir("meru-v082-c7-env-http-");
    const srv = await startMindServer({
      homeDir: httpHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const httpOrg = srv.engine.db.listOrgs()[0]!;
    const httpRoot = srv.engine.db.getRealmByPath(httpOrg.id, "/")!;
    const httpOps = srv.engine.ledger.createRealm({
      orgId: httpOrg.id,
      actor: humanAlice,
      viewerRealmId: httpRoot.id,
      parentId: httpRoot.id,
      slug: "ops",
      name: "Ops",
    });
    const httpSvc = srv.engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: httpOps.id,
      kind: "service",
      name: "remote-svc",
    });
    const tok = srv.createToken({
      actorId: "remote-agent",
      actorKind: "agent",
      boundRealmId: httpOps.id,
    });

    const prevEnv = process.env.MERU_MIND_STRICT_ABOUT;
    try {
      process.env.MERU_MIND_STRICT_ABOUT = "1";
      const remote = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
      });

      await expect(
        remote.write({
          in: "/ops",
          title: "RemoteMindSurface env strict reject",
          body: "Should reject via MERU_MIND_STRICT_ABOUT=1.",
          about: ["service:missing-remote-svc"],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Explicit override strictAbout: false bypasses MERU_MIND_STRICT_ABOUT=1
      const overridden = await remote.write({
        in: "/ops",
        title: "RemoteMindSurface explicit non-strict override",
        body: "Explicit false overrides env var.",
        about: ["service:allowed-when-overridden"],
        strictAbout: false,
      });
      expect(overridden.record.id).toMatch(/^rec_/);

      // Valid ref succeeds under MERU_MIND_STRICT_ABOUT=1
      const okRemote = await remote.write({
        in: "/ops",
        title: "RemoteMindSurface valid strict write",
        body: "Valid object binds cleanly.",
        about: ["service:remote_svc"],
      });
      expect(
        srv.engine.db.listObjectIdsForEntry(okRemote.record.id, httpOrg.id),
      ).toEqual([httpSvc.id]);
    } finally {
      if (prevEnv === undefined) delete process.env.MERU_MIND_STRICT_ABOUT;
      else process.env.MERU_MIND_STRICT_ABOUT = prevEnv;
    }

    // Remote CLI with MERU_MIND_STRICT_ABOUT=1
    const remoteCliReject = await runCli(
      localHome,
      [
        "write",
        "--in",
        "/ops",
        "--title",
        "Remote CLI env strict reject",
        "--body",
        "Should fail over HTTP via MERU_MIND_STRICT_ABOUT=1.",
        "--about",
        "service:missing-remote-cli",
        "--json",
      ],
      {
        env: {
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: tok.token,
          MERU_MIND_STRICT_ABOUT: "1",
        },
      },
    );
    expect(remoteCliReject.exitCode).not.toBe(0);
    expect(
      (
        JSON.parse(remoteCliReject.stderr || remoteCliReject.stdout) as {
          error: string;
        }
      ).error,
    ).toBe("not_found");

    // 3. Help budget check: TOP_LEVEL_HELP <= 30 lines (no --strict-about), write --help includes --strict-about
    const topHelp = await runCli(localHome, ["--help"]);
    expect(topHelp.exitCode).toBe(0);
    expect(topHelp.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);
    expect(topHelp.stdout).not.toContain("--strict-about");

    const writeHelp = await runCli(localHome, ["write", "--help"]);
    expect(writeHelp.exitCode).toBe(0);
    expect(writeHelp.stdout).toContain("--strict-about");
    expect(writeHelp.stdout).toContain("MERU_MIND_STRICT_ABOUT");
  });
});
