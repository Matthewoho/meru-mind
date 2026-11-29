import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthToken,
  createMindEngine,
  formatLsMarkdown,
  formatShowMarkdown,
  isAliasRowMentionEligible,
  LocalMindSurface,
  MindError,
  OPAQUE_REALM_NOT_FOUND,
  startMindServer,
  type Actor,
  type MindEngine,
  type RunningMindServer,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";

const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: RunningMindServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCliExpectFail(
  homeDir: string,
  args: string[],
  envExtra?: Record<string, string>,
): { status: number; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  if (envExtra) Object.assign(env, envExtra);
  try {
    execFileSync(
      process.execPath,
      [cliBin, "--home", homeDir, ...args, "--json"],
      {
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
const humanAttacker: Actor = { id: "mallory", kind: "human" };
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

describe("v0.8.0 Slice 2 C4: V8 isolated path-alias namespace and read-only show/ls fallback", () => {
  it("T1 #18: Hidden-realm zero-oracle — attacker adding /x/y and calling show /x/y gets identical results whether hidden realm /x/y exists or not; visible realm always wins", async () => {
    const homeDir = makeTempDir("meru-v080-c4-t18-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "OracleV8Org",
      policy: "tree",
    });
    const b2 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b2",
      name: "Branch B2",
      scope: "Attacker branch",
    });
    const attackerObj = engine.objects.createObject({
      actor: humanAttacker,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "service",
      name: "attacker-svc",
    });

    // Case A: hidden realm /x/y does NOT exist yet
    const addA = engine.objects.updateObjectAliases({
      actor: humanAttacker,
      viewerRealmId: b2.id,
      objectId: attackerObj.id,
      add: ["/x/y"],
    });
    expect(addA.added).toEqual(["/x/y"]);

    const showWithoutHidden = await engine.sea.show({
      actor: humanAttacker,
      viewerRealmId: b2.id,
      ref: "/x/y",
    });
    expect(showWithoutHidden.refType).toBe("object");
    if (showWithoutHidden.refType === "object") {
      expect(showWithoutHidden.resolvedFrom).toBe("/x/y");
      expect(showWithoutHidden.resolvedAs).toBe("service:attacker-svc");
      expect(showWithoutHidden.card.object?.id).toBe(attackerObj.id);
    }
    const mdA = formatShowMarkdown(showWithoutHidden);
    expect(mdA.split("\n")[0]).toContain("解析为 service:attacker-svc");

    // Case B: now root creates hidden branch /x -> /x/y (invisible to b2!)
    const realmX = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "x",
      name: "Hidden X",
      scope: "Hidden X",
    });
    const realmXY = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: realmX.id,
      slug: "y",
      name: "Hidden XY",
      scope: "Hidden XY",
    });

    // Attacker calls show /x/y -> byte-identical result to Case A!
    const showWithHidden = await engine.sea.show({
      actor: humanAttacker,
      viewerRealmId: b2.id,
      ref: "/x/y",
    });
    const stripSeq = (s: string) =>
      s.replace(/"latestSeq":\d+/g, '"latestSeq":0');
    expect(stripSeq(JSON.stringify(showWithHidden))).toBe(
      stripSeq(JSON.stringify(showWithoutHidden)),
    );

    // Attacker bound to b2 adding another alias matching hidden realm `/x` STILL succeeds (no CONFLICT oracle!)
    const addHiddenMatch = engine.objects.updateObjectAliases({
      actor: humanAttacker,
      viewerRealmId: b2.id,
      objectId: attackerObj.id,
      add: ["/x"],
    });
    expect(addHiddenMatch.added).toEqual(["/x"]);

    // Meanwhile root viewer (who CAN see realm /x/y) gets the REAL realm brief (realm always wins!)
    const showRoot = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/x/y",
    });
    expect(showRoot.refType).toBe("realm");
    if (showRoot.refType === "realm") {
      expect(showRoot.brief.realm.id).toBe(realmXY.id);
    }

    // Even when /x/y is archived, it is still visible to root -> realm STILL wins over path alias!
    engine.ledger.archiveRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      realmId: realmXY.id,
    });
    const showRootArchived = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/x/y",
    });
    expect(showRootArchived.refType).toBe("realm");

    // Root viewer trying to add path alias colliding with VISIBLE realm `/x/y` gets CONFLICT!
    const rootObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "root-svc",
    });
    let conflictErr: unknown;
    try {
      engine.objects.updateObjectAliases({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        objectId: rootObj.id,
        add: ["/x/y"],
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(MindError);
    expect((conflictErr as MindError).code).toBe("CONFLICT");
  });

  it("T1 #19: Zero-match error is byte-identical to v0.7.0 across both CLI and MCP (and identical for hidden vs nonexistent realm)", async () => {
    const homeDir = makeTempDir("meru-v080-c4-t19-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ZeroMatchOrg",
      policy: "tree",
    });
    const b1 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "hidden-b1",
      name: "Hidden B1",
      scope: "Hidden",
    });
    const b2 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b2",
      name: "B2",
      scope: "Viewer",
    });
    expect(b1.path).toBe("/hidden-b1");
    await engine.close();

    // CLI: hidden realm vs nonexistent realm produce byte-identical v0.7.0 opaque error!
    const cliHiddenShow = runCliExpectFail(homeDir, ["show", "/hidden-b1"], {
      MERU_MIND_VIEWER_REALM_ID: b2.id,
    });
    const cliMissingShow = runCliExpectFail(homeDir, ["show", "/no-such-path"], {
      MERU_MIND_VIEWER_REALM_ID: b2.id,
    });
    expect(cliHiddenShow.stderr).toBe(cliMissingShow.stderr);
    const parsedShow = JSON.parse(cliMissingShow.stderr) as {
      error: string;
      message: string;
    };
    expect(parsedShow.error).toBe("not_found");
    expect(parsedShow.message).toBe(OPAQUE_REALM_NOT_FOUND);

    const cliHiddenLs = runCliExpectFail(homeDir, ["ls", "/hidden-b1"], {
      MERU_MIND_VIEWER_REALM_ID: b2.id,
    });
    const cliMissingLs = runCliExpectFail(homeDir, ["ls", "/no-such-path"], {
      MERU_MIND_VIEWER_REALM_ID: b2.id,
    });
    expect(cliHiddenLs.stderr).toBe(cliMissingLs.stderr);
    expect(
      (JSON.parse(cliMissingLs.stderr) as { message: string }).message,
    ).toBe(OPAQUE_REALM_NOT_FOUND);

    // MCP: hidden realm vs nonexistent realm produce byte-identical opaque error!
    const mcpSrv = await createMindMcpServer({
      homeDir,
      orgId: org.id,
      viewerRealmId: b2.id,
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await mcpSrv.server.connect(sT);
    const mcpClient = new Client({ name: "c4-mcp", version: "0.8.0" });
    await mcpClient.connect(cT);

    const mcpShowHid = await mcpClient.callTool({
      name: "mind_show",
      arguments: { ref: "/hidden-b1" },
    });
    const mcpShowMiss = await mcpClient.callTool({
      name: "mind_show",
      arguments: { ref: "/no-such-path" },
    });
    expect(mcpShowHid.isError).toBe(true);
    expect(mcpShowMiss.isError).toBe(true);
    const hidTxt = (mcpShowHid.content as Array<{ text: string }>)[0]!.text;
    const missTxt = (mcpShowMiss.content as Array<{ text: string }>)[0]!.text;
    expect(hidTxt).toBe(missTxt);
    expect((JSON.parse(missTxt) as { error: string; message: string })).toMatchObject({
      error: "not_found",
      message: OPAQUE_REALM_NOT_FOUND,
    });

    const mcpLsHid = await mcpClient.callTool({
      name: "mind_ls",
      arguments: { ref: "/hidden-b1" },
    });
    const mcpLsMiss = await mcpClient.callTool({
      name: "mind_ls",
      arguments: { ref: "/no-such-path" },
    });
    expect((mcpLsHid.content as Array<{ text: string }>)[0]!.text).toBe(
      (mcpLsMiss.content as Array<{ text: string }>)[0]!.text,
    );

    await mcpClient.close();
    await mcpSrv.server.close();
    await mcpSrv.engine.close();
  });

  it("T1 #20: EVERY write verb and non-show/ls read verb refuses path-aliased /legacy/ops with NOT_FOUND (ONLY show & ls positional fallback)", async () => {
    const homeDir = makeTempDir("meru-v080-c4-t20-");
    const docsDir = makeTempDir("meru-v080-c4-t20-docs-");
    fs.writeFileSync(path.join(docsDir, "note.md"), "# Note\nHello\n", "utf8");

    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "WriteGuardV8Org",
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
    const obj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "legacy-ops",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: obj.id,
      add: ["/legacy/ops"],
    });
    const sampleRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Legacy ops finding",
      payload: { body: "Linked to legacy-ops." },
      objectIds: [obj.id],
    });

    // Confirm show & ls DO resolve `/legacy/ops` -> `service:legacy-ops`
    const showRes = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/legacy/ops",
    });
    expect(showRes.refType).toBe("object");
    if (showRes.refType === "object") {
      expect(showRes.resolvedFrom).toBe("/legacy/ops");
      expect(showRes.resolvedAs).toBe("service:legacy-ops");
      expect(showRes.card.object?.id).toBe(obj.id);
    }

    const lsRes = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: "/legacy/ops",
    });
    expect(lsRes.targetType).toBe("object");
    expect(lsRes.resolvedFrom).toBe("/legacy/ops");
    expect(lsRes.resolvedAs).toBe("service:legacy-ops");
    expect(lsRes.items.map((i) => i.id)).toEqual([sampleRec.id]);
    expect(formatLsMarkdown(lsRes).split("\n")[0]).toContain(
      "解析为 service:legacy-ops",
    );

    const surface = new LocalMindSurface({
      engine,
      principal: {
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
    });

    const expectNotFound = async (fn: () => unknown) => {
      let caught: unknown;
      try {
        await fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MindError);
      expect((caught as MindError).code).toBe("NOT_FOUND");
    };

    // EVERY write verb MUST reject `/legacy/ops` with NOT_FOUND!
    await expectNotFound(() =>
      surface.write({ in: "/legacy/ops", title: "T", body: "B" }),
    );
    await expectNotFound(() =>
      surface.addRule({ in: "/legacy/ops", title: "R", body: "B" }),
    );
    await expectNotFound(() =>
      surface.settle({ in: "/legacy/ops", layer: "card_realm" }),
    );
    await expectNotFound(() =>
      surface.move({ entryIds: [sampleRec.id], targetRealmRef: "/legacy/ops" }),
    );
    await expectNotFound(() =>
      surface.rawAdd({ in: "/legacy/ops", kind: "message", text: "hi" }),
    );
    const bodySha256 = crypto
      .createHash("sha256")
      .update("Body", "utf8")
      .digest("hex");
    await expectNotFound(() =>
      surface.importBatch({
        items: [
          {
            sourceRef: "md:note.md",
            target: "record",
            realmRef: "/legacy/ops",
            title: "Note",
            body: "Body",
            contentSha256: bodySha256,
          },
        ],
      }),
    );
    await expectNotFound(() =>
      surface.importBatch({
        defaultRealmRef: "/legacy/ops",
        items: [
          {
            sourceRef: "md:note2.md",
            target: "record",
            title: "Note 2",
            body: "Body",
            contentSha256: bodySha256,
          },
        ],
      }),
    );
    await expectNotFound(() =>
      surface.createRealm({
        parentRef: "/legacy/ops",
        slug: "sub",
        name: "Sub",
        scope: "Sub",
      }),
    );
    await expectNotFound(() =>
      surface.updateRealm({ ref: "/legacy/ops", scope: "Updated" }),
    );
    await expectNotFound(() => surface.archiveRealm({ ref: "/legacy/ops" }));
    await expectNotFound(() => surface.unarchiveRealm({ ref: "/legacy/ops" }));
    await expectNotFound(() =>
      surface.mountRealm({ viewerRef: "/legacy/ops", targetRef: "/ops" }),
    );
    await expectNotFound(() =>
      surface.createObject({
        in: "/legacy/ops",
        kind: "service",
        name: "nested",
      }),
    );

    // Non-show/ls read verbs & non-positional forms MUST also reject `/legacy/ops` with NOT_FOUND!
    await expectNotFound(() => surface.tree({ ref: "/legacy/ops" }));
    await expectNotFound(() =>
      surface.search({ query: "legacy", in: "/legacy/ops" }),
    );
    await expectNotFound(() => surface.changes({ in: "/legacy/ops" }));
    await expectNotFound(() =>
      surface.ls({ ref: "/legacy/ops", mode: "unfiled" }),
    );
    await expectNotFound(() =>
      surface.show({ ref: "/legacy/ops/service:legacy-ops" }),
    );
    await expectNotFound(() =>
      surface.show({ ref: "file:/legacy/ops/sop.md" }),
    );
    await expectNotFound(() => surface.show({ ref: "@mounted/legacy" }));

    await engine.close();
    openEngines.pop();

    // CLI import md --in /legacy/ops also fails with not_found
    const impFail = runCliExpectFail(homeDir, [
      "import",
      "md",
      docsDir,
      "--in",
      "/legacy/ops",
    ]);
    expect(impFail.status).not.toBe(0);
    expect((JSON.parse(impFail.stderr) as { error: string }).error).toBe(
      "not_found",
    );
  });

  it("T1 #21: Disjoint namespace (/ops-ci/cd != /ops/ci-cd; /ops != team:ops), agent & Cookie rejected, multi-match omits hidden objects, & Migration v15 backfill works", async () => {
    const homeDir = makeTempDir("meru-v080-c4-t21-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "NamespaceV8Org",
      policy: "tree",
    });
    const b1 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b1",
      name: "Hidden B1",
      scope: "Hidden",
    });
    const b2 = engine.ledger.createRealm({
      orgId: org.id,
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      parentId: rootRealm.id,
      slug: "b2",
      name: "Visible B2",
      scope: "Visible",
    });

    const ciObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "service",
      name: "ops-ci-cd",
    });
    const teamOps = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "team",
      name: "ops",
    });
    const dupVis1 = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "service",
      name: "dup-vis-1",
    });
    const dupVis2 = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b2.id,
      targetRealmRef: "/b2",
      kind: "service",
      name: "dup-vis-2",
    });
    const dupHidden = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: b1.id,
      targetRealmRef: "/b1",
      kind: "service",
      name: "dup-hidden-secret",
    });

    // 1. Add `/ops/ci-cd` to `service:ops-ci-cd` (human) -> does NOT overwrite primary name row!
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b2.id,
      objectId: ciObj.id,
      add: ["/ops/ci-cd"],
    });
    const ciAliases = engine.db.listObjectAliases([ciObj.id]);
    expect(ciAliases.some((a) => a.aliasNorm === "/ops/ci-cd" && !a.isName)).toBe(true);
    expect(ciAliases.some((a) => a.aliasNorm === "ops ci cd" && a.isName)).toBe(true);

    // `/ops/ci-cd` resolves to ciObj, while `/ops-ci/cd` MUST NOT resolve to ciObj!
    const okCi = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: b2.id,
      ref: "/ops/ci-cd",
    });
    expect(okCi.refType).toBe("object");
    if (okCi.refType === "object") {
      expect(okCi.card.object?.id).toBe(ciObj.id);
    }
    await expect(
      engine.sea.show({
        actor: humanAlice,
        viewerRealmId: b2.id,
        ref: "/ops-ci/cd",
      }),
    ).rejects.toThrowError(OPAQUE_REALM_NOT_FOUND);

    // 2. `/ops` MUST NOT resolve to `team:ops` (is_name=1 never matches path aliases!)
    expect(teamOps.name).toBe("ops");
    await expect(
      engine.sea.show({
        actor: humanAlice,
        viewerRealmId: b2.id,
        ref: "/ops",
      }),
    ).rejects.toThrowError(OPAQUE_REALM_NOT_FOUND);

    // 3. Invalid /-prefixed aliases rejected with INVALID_INPUT
    for (const bad of ["/", "/a//b", "/a/", "/a:b", "/a b"]) {
      let err: unknown;
      try {
        engine.objects.updateObjectAliases({
          actor: humanAlice,
          viewerRealmId: b2.id,
          objectId: ciObj.id,
          add: [bad],
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(MindError);
      expect((err as MindError).code).toBe("INVALID_INPUT");
    }

    // 4. Agent CANNOT add /-prefixed path alias (even though agent CAN add normal text aliases!)
    let agentErr: unknown;
    try {
      engine.objects.updateObjectAliases({
        actor: agentBot,
        viewerRealmId: b2.id,
        objectId: ciObj.id,
        add: ["/hijack/path"],
      });
    } catch (e) {
      agentErr = e;
    }
    expect(agentErr).toBeInstanceOf(MindError);
    expect((agentErr as MindError).code).toBe("ACCESS_DENIED");

    // 5. Multi-match ambiguity: 2 visible + 1 hidden share `/shared/legacy` -> AMBIGUOUS_REF lists ONLY 2 visible!
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b2.id,
      objectId: dupVis1.id,
      add: ["/shared/legacy"],
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b2.id,
      objectId: dupVis2.id,
      add: ["/shared/legacy"],
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b1.id,
      objectId: dupHidden.id,
      add: ["/shared/legacy", "/only-one-vis"],
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b2.id,
      objectId: dupVis1.id,
      add: ["/only-one-vis"],
    });

    // 2 visible + 1 hidden -> AMBIGUOUS_REF with strictly 2 visible candidates (no dup-hidden-secret!)
    let ambErr: unknown;
    try {
      await engine.sea.show({
        actor: humanAlice,
        viewerRealmId: b2.id,
        ref: "/shared/legacy",
      });
    } catch (e) {
      ambErr = e;
    }
    expect(ambErr).toBeInstanceOf(MindError);
    const ambMind = ambErr as MindError;
    expect(ambMind.code).toBe("AMBIGUOUS_REF");
    expect(ambMind.details?.candidates).toEqual([
      "service:dup-vis-1",
      "service:dup-vis-2",
    ]);
    expect(JSON.stringify(ambMind.details)).not.toContain("dup-hidden-secret");

    // 1 visible + 1 hidden -> resolves cleanly to the 1 visible object!
    const singleVis = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: b2.id,
      ref: "/only-one-vis",
    });
    expect(singleVis.refType).toBe("object");
    if (singleVis.refType === "object") {
      expect(singleVis.card.object?.id).toBe(dupVis1.id);
    }

    // Human can remove a path alias cleanly too!
    const remRes = engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: b2.id,
      objectId: dupVis1.id,
      remove: ["/only-one-vis"],
    });
    expect(remRes.removed).toEqual(["/only-one-vis"]);

    // 6. Cookie human rejected with 403 on POST /v1/objects/aliases when adding `/` path alias
    const humanTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: b2.id,
      createdBy: "bootstrap",
    });
    const agentTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: "bot-b2",
      actorKind: "agent",
      boundRealmId: b2.id,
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

    const agentHttp = await fetch(`${srv.url}/v1/objects/aliases`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: ciObj.id, add: ["/agent/squat"] }),
    });
    expect(agentHttp.status).toBe(403);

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

    const cookieHttp = await fetch(`${srv.url}/v1/objects/aliases`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: ciObj.id, add: ["/cookie/squat"] }),
    });
    expect(cookieHttp.status).toBe(403);
    const cookieJson = (await cookieHttp.json()) as {
      error: string;
      try?: string;
    };
    expect(cookieJson.error).toBe("forbidden");
    expect(cookieJson.try).toContain("meru-mind object alias");

    await srv.close();
    openServers.pop();

    // 7. Pre-v0.8.0 Migration v15 backfill makes legacy `/old/v14-path` resolvable via `show`!
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    rawDb.exec(`
      DELETE FROM schema_migrations WHERE version >= 15;
      INSERT OR REPLACE INTO object_aliases (org_id, object_id, alias, alias_norm, is_name)
        VALUES ('${org.id}', '${ciObj.id}', '/Old/V14-Path', 'old v14 path', 0);
    `);
    rawDb.close();

    const engMigrated = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engMigrated);
    const showBackfilled = await engMigrated.sea.show({
      actor: humanAlice,
      viewerRealmId: b2.id,
      ref: "/old/v14-path",
    });
    expect(showBackfilled.refType).toBe("object");
    if (showBackfilled.refType === "object") {
      expect(showBackfilled.card.object?.id).toBe(ciObj.id);
      expect(showBackfilled.resolvedFrom).toBe("/old/v14-path");
    }
  });

  it("Audit R1 P2 (path-alias isolation): /-prefixed path alias NEVER leaks into isAliasRowMentionEligible, ls --mentions, write suggestedObjects, or inactive badges", async () => {
    const homeDir = makeTempDir("meru-v080-c4-p2-isolation-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "PathAliasMentionIsolationOrg",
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
    const billingObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "billing-api",
    });
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: billingObj.id,
      add: ["/ops/legacy-billing"],
    });

    // Direct predicate check
    const aliasRows = engine.db.listObjectAliases([billingObj.id]);
    const pathRow = aliasRows.find((a) => a.aliasNorm === "/ops/legacy-billing")!;
    expect(pathRow).toBeDefined();
    expect(isAliasRowMentionEligible(pathRow)).toBe(false);

    // Write an unfiled finding mentioning ONLY `/ops/legacy-billing` (not `billing-api`)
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
    const writeRes = await surface.write({
      in: "/ops",
      title: "Migration note for /ops/legacy-billing",
      body: "Old route /ops/legacy-billing was retired last quarter.",
      idempotencyKey: "path-alias-no-mention",
    });

    // Write echo MUST NOT suggest service:billing-api via its /-prefixed path alias!
    expect(writeRes.unfiled).toBe(true);
    expect(writeRes.suggestedObjects ?? []).toEqual([]);

    // ls service:billing-api --mentions MUST NOT match via `/ops/legacy-billing`!
    const mentions = await engine.sea.ls({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: "service:billing-api",
      mode: "mentions",
    });
    expect(mentions.items).toEqual([]);

    // show /ops/legacy-billing STILL resolves read-only fallback cleanly!
    const showViaPath = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: ops.id,
      ref: "/ops/legacy-billing",
    });
    expect(showViaPath.refType).toBe("object");
    if (showViaPath.refType === "object") {
      expect(showViaPath.card.object?.id).toBe(billingObj.id);
      expect(showViaPath.card.unfiledMentionsCount).toBeUndefined();
    }
  });

  it("Audit R1 M12b: Under policy='tree', human bound to /ops with writeScope='subtree' can add normal alias in /ops/sub but /-prefixed path alias fails with ACCESS_DENIED (category: 'admin')", async () => {
    const homeDir = makeTempDir("meru-v080-c4-m12b-subtree-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SubtreePathAliasAdminOrg",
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

    const subObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: sub.id,
      targetRealmRef: "/ops/sub",
      kind: "service",
      name: "sub-payments",
    });

    // Positive control: normal content alias add from /ops with writeScope='subtree' succeeds
    const contentAdd = engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: ops.id,
      objectId: subObj.id,
      add: ["Sub Payments"],
      writeScope: "subtree",
    });
    expect(contentAdd.added).toEqual(["Sub Payments"]);

    // Admin write: adding `/sub/legacy` path alias across subtree boundary MUST fail with ACCESS_DENIED!
    let caught: unknown;
    try {
      engine.objects.updateObjectAliases({
        actor: humanAlice,
        viewerRealmId: ops.id,
        objectId: subObj.id,
        add: ["/sub/legacy"],
        writeScope: "subtree",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MindError);
    expect((caught as MindError).code).toBe("ACCESS_DENIED");
    expect(
      engine.db
        .listObjectAliases([subObj.id])
        .some((a) => a.aliasNorm === "/sub/legacy"),
    ).toBe(false);
  });
});
