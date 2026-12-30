import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  formatShowMarkdown,
  startMindServer,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

class KeywordEmbedder implements EmbedderPort {
  readonly dimensions = 4;
  readonly configured = true;
  readonly modelId = "test-kw-4d";

  async embed(text: string): Promise<Float32Array | null> {
    const lower = text.toLowerCase();
    const v = new Float32Array([
      lower.includes("phoenix") ? 1 : 0,
      lower.includes("hardfacts") ? 1 : 0,
      lower.includes("oracle") ? 1 : 0,
      lower.includes("baseline") ? 1 : 0.01,
    ]);
    let norm = 0;
    for (let i = 0; i < v.length; i += 1) norm += v[i]! * v[i]!;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i += 1) v[i] = v[i]! / norm;
    return v;
  }
}

async function runCli(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_HOME;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_REQUIRE_ABOUT;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", CLI_PATH, ...args],
      { env },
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
    await openServers.pop()!.close();
  }
  while (openEngines.length > 0) {
    openEngines.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.chmodSync(dir, 0o755);
      for (const f of collectFilesRecursive(dir)) {
        try {
          fs.chmodSync(path.dirname(f), 0o755);
          fs.chmodSync(f, 0o644);
        } catch {
          // ignore
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentAlpha: Actor = { id: "agent-alpha", kind: "agent" };
const agentBeta: Actor = { id: "agent-beta", kind: "agent" };

describe("v0.10.3 Commit 1 (P0): Full-Layer Distillation Closure, Finding Freshness & Option 2B Duplicate Guard", () => {
  it("P0-1a: enforces full-layer source closure across brief (self/ancestor/child), show, cat, search (relevance/recent/vector/stats/resultsCapped), changes, and exportSlice", async () => {
    const homeDir = makeTempDir("meru-v0103-p01a-");
    const engine = await createMindEngine({
      homeDir,
      embedder: new KeywordEmbedder(),
      vectorDimensions: 4,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ClosureOrg",
      policy: "tree",
    });
    const sibA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sib-a",
      name: "Sibling A",
    });
    const subA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: sibA.id,
      slug: "sub-a",
      name: "Sub A",
    });
    const sibB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sib-b",
      name: "Sibling B",
    });
    const cleanRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "clean-control",
      name: "Clean Control",
    });

    // Temporarily mount sibB onto sibA so cards on sibA and subA can legitimately cite sibB's record
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      targetRealmId: sibB.id,
      scope: "all",
    });

    const aRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      kind: "decision",
      appliesWhen: "When A makes decisions",
      title: "Visible A baseline",
    });
    const bRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: sibB.id,
      kind: "decision",
      appliesWhen: "When B makes private decisions",
      title: "Private B phoenix source",
    });

    const realmCardA = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "PHOENIX_CARD_REALM_LEAK_TOKEN_901 summary of B",
      sourceIds: [aRec.id, bRec.id],
    });
    const periodDayA = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      layer: "slice_day",
      periodKey: "2026-12-28",
      narrativeMd: "PHOENIX_PERIOD_DAY_LEAK_TOKEN_902 daily summary",
      sourceIds: [aRec.id, bRec.id],
    });
    const childCardSubA = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      targetRealmId: subA.id,
      writeScope: "subtree",
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "PHOENIX_CHILD_CARD_LEAK_TOKEN_903 child summary",
      sourceIds: [aRec.id, bRec.id],
    });

    // Also create a card whose sourceIds are visible ONLY, yet hardFacts.activeDecisionIds cites bRec!
    const hardFactsOnlyCard = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      layer: "slice_week",
      periodKey: "2026-W52",
      narrativeMd: "HARDFACTS_ONLY_LEAK_TOKEN_904 week summary",
      sourceIds: [aRec.id],
    });
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    const hfRow = rawDb
      .prepare(`SELECT hard_facts_json FROM distillations WHERE id = ?`)
      .get(hardFactsOnlyCard.id) as { hard_facts_json: string };
    const patchedHf = JSON.parse(hfRow.hard_facts_json) as Record<string, unknown>;
    patchedHf.activeDecisionIds = [aRec.id, bRec.id];
    rawDb
      .prepare(`UPDATE distillations SET hard_facts_json = ? WHERE id = ?`)
      .run(JSON.stringify(patchedHf), hardFactsOnlyCard.id);
    rawDb.close();

    // Index vectors for ALL distillations before unmounting sibB
    await engine.sea.syncEmbeddings();

    // Unmount sibB -> sibB is now completely invisible to sibA and subA!
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: sibA.id,
      targetRealmId: sibB.id,
    });

    // 1. brief(sibA): realmCard is null, childSummaries[subA].latestCardSummary is null, zero prose leak
    const briefA = engine.sea.brief({
      actor: agentAlpha,
      viewerRealmId: sibA.id,
    });
    expect(briefA.middleMind.realmCard).toBeNull();
    const subASummary = briefA.middleMind.childSummaries.items.find(
      (c) => c.realmId === subA.id,
    );
    expect(subASummary).toBeDefined();
    expect(subASummary!.latestCardSummary).toBeNull();
    const briefAJson = JSON.stringify(briefA);
    expect(briefAJson).not.toContain("PHOENIX_CARD_REALM_LEAK_TOKEN_901");
    expect(briefAJson).not.toContain("PHOENIX_CHILD_CARD_LEAK_TOKEN_903");
    expect(briefAJson).not.toContain(realmCardA.id);
    expect(briefAJson).not.toContain(childCardSubA.id);

    // 2. brief(subA): ancestorSummaries for sibA falls back cleanly with zero prose leak
    const briefSubA = engine.sea.brief({
      actor: agentAlpha,
      viewerRealmId: subA.id,
    });
    const ancA = briefSubA.middleMind.ancestorSummaries.find(
      (a) => a.realmId === sibA.id,
    );
    expect(ancA?.summary).toContain('Ancestor realm "Sibling A"');
    expect(JSON.stringify(briefSubA)).not.toContain(
      "PHOENIX_CARD_REALM_LEAK_TOKEN_901",
    );

    // 3. Direct show, cat, and recall(id) MUST fail closed for ALL 4 cards (including hardFacts-only leak!)
    for (const hiddenId of [
      realmCardA.id,
      periodDayA.id,
      childCardSubA.id,
      hardFactsOnlyCard.id,
    ]) {
      await expect(
        engine.sea.show({
          actor: agentAlpha,
          viewerRealmId: sibA.id,
          ref: hiddenId,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        engine.sea.cat({
          actor: agentAlpha,
          viewerRealmId: sibA.id,
          target: hiddenId,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      const byId = await engine.sea.recall({
        actor: agentAlpha,
        viewerRealmId: sibA.id,
        id: hiddenId,
      });
      expect(byId.items).toHaveLength(0);
    }

    // 4. Search (relevance + hybrid vector + recent): zero hits, zero counts, zero resultsCapped, zero matchedTerms oracle!
    for (const query of [
      "PHOENIX_CARD_REALM_LEAK_TOKEN_901",
      "PHOENIX_PERIOD_DAY_LEAK_TOKEN_902",
      "PHOENIX_CHILD_CARD_LEAK_TOKEN_903",
      "HARDFACTS_ONLY_LEAK_TOKEN_904",
      "phoenix",
    ]) {
      const relRes = await engine.sea.search({
        actor: agentAlpha,
        viewerRealmId: sibA.id,
        query,
      });
      expect(relRes.items).toHaveLength(0);
      expect(relRes.totalMatched).toBe(0);
      expect(relRes.resultsCapped).toBeFalsy();
      expect(relRes.matchedTerms ?? []).toHaveLength(0);

      const recentRes = await engine.sea.search({
        actor: agentAlpha,
        viewerRealmId: sibA.id,
        query,
        sort: "recent",
      });
      expect(recentRes.items).toHaveLength(0);
      expect(recentRes.totalMatched).toBe(0);
      expect(recentRes.resultsCapped).toBeFalsy();
    }

    // 5. Zero term-stats / absentTerms oracle when a realm contains ONLY a hidden distillation
    const hiddenOnlyRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden-only-dist",
      name: "Hidden Only Dist",
    });
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: hiddenOnlyRealm.id,
      targetRealmId: sibB.id,
      scope: "all",
    });
    await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: hiddenOnlyRealm.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "UNIQUE_STATS_ORACLE_TOKEN_7788",
      sourceIds: [bRec.id],
    });
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: hiddenOnlyRealm.id,
      targetRealmId: sibB.id,
    });
    const oracleSearch = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: hiddenOnlyRealm.id,
      query: "UNIQUE_STATS_ORACLE_TOKEN_7788",
    });
    const controlSearch = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: cleanRealm.id,
      query: "UNIQUE_STATS_ORACLE_TOKEN_7788",
    });
    expect(oracleSearch.items).toEqual([]);
    expect(oracleSearch.totalMatched).toBe(0);
    expect(oracleSearch.absentTerms).toEqual(controlSearch.absentTerms);
    expect(oracleSearch.matchedTerms).toEqual(controlSearch.matchedTerms);
    expect(oracleSearch.resultsCapped).toEqual(controlSearch.resultsCapped);

    // 6. changes() excludes hidden distillation frames
    const changesA = engine.sea.changes({
      actor: agentAlpha,
      viewerRealmId: sibA.id,
      sinceSeq: 0,
      limit: 100,
    });
    const changeDistIds = changesA.entries
      .filter((e) => e.entityType === "distillation")
      .map((e) => e.entityId);
    expect(changeDistIds).not.toContain(realmCardA.id);
    expect(changeDistIds).not.toContain(periodDayA.id);
    expect(changeDistIds).not.toContain(childCardSubA.id);
    expect(changeDistIds).not.toContain(hardFactsOnlyCard.id);

    // 7. exportSlice excludes all hidden distillation prose and IDs
    const sliceDir = makeTempDir("meru-v0103-p01a-slice-");
    await engine.slice.exportSlice({
      actor: agentAlpha,
      viewerRealmId: sibA.id,
      outDir: sliceDir,
    });
    const sliceBlob = collectFilesRecursive(sliceDir)
      .map((p) => fs.readFileSync(p, "utf8"))
      .join("\n");
    for (const forbidden of [
      "PHOENIX_CARD_REALM_LEAK_TOKEN_901",
      "PHOENIX_PERIOD_DAY_LEAK_TOKEN_902",
      "PHOENIX_CHILD_CARD_LEAK_TOKEN_903",
      "HARDFACTS_ONLY_LEAK_TOKEN_904",
      realmCardA.id,
      childCardSubA.id,
    ]) {
      expect(sliceBlob).not.toContain(forbidden);
    }

    // 8. Positive control: root `/` (which CAN see both sibA and sibB) STILL sees realmCardA!
    const rootShow = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: realmCardA.id,
    });
    expect(rootShow.refType).toBe("entry");
  });

  it("P0-1b: validates drive:// sources (visible allowed, ledger-only/deleted blocked), nested distillations (hidden/retracted/cyclic blocked), and empty-source cards for mounted readers", async () => {
    const homeDir = makeTempDir("meru-v0103-p01b-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "NestedDriveOrg",
      policy: "tree",
    });
    const branchA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "branch-a",
      name: "Branch A",
    });
    const sharedChild = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: branchA.id,
      slug: "shared-child",
      name: "Shared Child",
    });
    const branchB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "branch-b",
      name: "Branch B",
    });

    // --- Part 1: Valid visible `drive://` source allowed, ledger-only mount blocked, deleted drive file blocked ---
    const writtenDrive = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      relPath: "specs/runbook.md",
      content: "# Runbook\nAlways drain traffic first.",
      expectedVersion: 0,
    });
    const driveRef = `drive://${branchA.id}/${writtenDrive.meta.relPath}@v${writtenDrive.meta.version}`;
    const driveCard = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "DRIVE_BACKED_CARD_TOKEN_441 summarizes runbook.",
      sourceIds: [driveRef],
    });

    // branchA (has drive access) sees the card across show, brief, search, and rebuild (0 mismatches!)
    const showDriveOwn = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: branchA.id,
      ref: driveCard.id,
    });
    expect(showDriveOwn.refType).toBe("entry");
    const briefDriveOwn = engine.sea.brief({
      actor: agentAlpha,
      viewerRealmId: branchA.id,
    });
    expect(briefDriveOwn.middleMind.realmCard?.id).toBe(driveCard.id);
    const searchDriveOwn = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: branchA.id,
      query: "DRIVE_BACKED_CARD_TOKEN_441",
    });
    expect(searchDriveOwn.items.map((i) => i.id)).toEqual([driveCard.id]);
    const rebuilt = await engine.sea.rebuild({ restoreDrive: false });
    expect(rebuilt.distillationMismatches).toEqual([]);

    // branchB mounts branchA with `ledger`-only (NO drive access) -> MUST NOT see drive-backed card!
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: branchB.id,
      targetRealmId: branchA.id,
      scope: "ledger",
    });
    await expect(
      engine.sea.show({
        actor: agentBeta,
        viewerRealmId: branchB.id,
        ref: driveCard.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const searchDriveLedgerOnly = await engine.sea.search({
      actor: agentBeta,
      viewerRealmId: branchB.id,
      query: "DRIVE_BACKED_CARD_TOKEN_441",
    });
    expect(searchDriveLedgerOnly.items).toHaveLength(0);

    // Upgrade mount to `all` (grants drive access) -> branchB CAN now see drive-backed card!
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: branchB.id,
      targetRealmId: branchA.id,
    });
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: branchB.id,
      targetRealmId: branchA.id,
      scope: "all",
    });
    const showDriveAll = await engine.sea.show({
      actor: agentBeta,
      viewerRealmId: branchB.id,
      ref: driveCard.id,
    });
    expect(showDriveAll.refType).toBe("entry");

    // --- Part 2: Nested distillation closure + transitive redact + cycle guard ---
    const bPrivateRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: branchB.id,
      kind: "decision",
      appliesWhen: "When B deploys",
      title: "B private rollout",
    });
    const aRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      kind: "decision",
      appliesWhen: "When A deploys",
      title: "A rollout",
    });
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      targetRealmId: branchB.id,
      scope: "all",
    });
    const innerDist = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "slice_day",
      periodKey: "2026-12-27",
      narrativeMd: "NESTED_INNER_TOKEN_551",
      sourceIds: [aRec.id, bPrivateRec.id],
    });
    const outerDist = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "slice_week",
      periodKey: "2026-W52",
      narrativeMd: "NESTED_OUTER_TOKEN_552 rolls up inner.",
      sourceIds: [innerDist.id],
    });

    // While branchB is mounted, branchA sees outerDist
    const outerVisibleBefore = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: branchA.id,
      ref: outerDist.id,
    });
    expect(outerVisibleBefore.refType).toBe("entry");

    // Unmount branchB -> BOTH innerDist AND outerDist become completely invisible to branchA!
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      targetRealmId: branchB.id,
    });
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: branchA.id,
        ref: outerDist.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const outerSearchAfter = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: branchA.id,
      query: "NESTED_OUTER_TOKEN_552",
    });
    expect(outerSearchAfter.items).toHaveLength(0);

    // Transitive cascade retraction on nested distillation
    const recToRedact = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      kind: "finding",
      title: "Finding slated for redaction",
    });
    const innerForRedact = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "slice_day",
      periodKey: "2026-12-26",
      narrativeMd: "INNER_REDACT_CANARY_661",
      sourceIds: [recToRedact.id],
    });
    const outerForRedact = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "slice_week",
      periodKey: "2026-W51",
      narrativeMd: "OUTER_REDACT_CANARY_662",
      sourceIds: [innerForRedact.id],
    });
    const redactRes = engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      entryId: recToRedact.id,
      reason: "Test transitive distillation retraction",
    });
    expect(redactRes.retractedDistillationIds).toContain(innerForRedact.id);
    expect(redactRes.retractedDistillationIds).toContain(outerForRedact.id);
    expect(engine.db.getDistillation(outerForRedact.id)?.status).toBe(
      "retracted",
    );
    expect(engine.db.getDistillation(outerForRedact.id)?.narrativeMd).toBe(
      "[REDACTED]",
    );

    // Corrupted distillation cycle MUST fail closed without stack overflow
    const cyc1 = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "slice_shift",
      periodKey: "cyc-1",
      narrativeMd: "CYCLE_CARD_1_TOKEN",
      sourceIds: [aRec.id],
    });
    const cyc2 = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: branchA.id,
      layer: "slice_shift",
      periodKey: "cyc-2",
      narrativeMd: "CYCLE_CARD_2_TOKEN",
      sourceIds: [cyc1.id],
    });
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    rawDb
      .prepare(`UPDATE distillations SET source_ids_json = ? WHERE id = ?`)
      .run(JSON.stringify([cyc2.id]), cyc1.id);
    rawDb.close();
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: branchA.id,
        ref: cyc1.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // --- Part 3: Empty-source card allowed for same-realm, hidden from mounted reader ---
    const emptyChildCard = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: sharedChild.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "EMPTY_SOURCE_SHARED_CHILD_TOKEN_771",
    });
    expect(emptyChildCard.sourceIds).toEqual([]);

    // Same-realm reader sees legitimately empty realm card
    const ownEmptyShow = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: sharedChild.id,
      ref: emptyChildCard.id,
    });
    expect(ownEmptyShow.refType).toBe("entry");

    // Mount sharedChild (whose parent branchA is hidden from a fresh sibling branchC) onto branchC
    const branchC = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "branch-c",
      name: "Branch C",
    });
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: branchC.id,
      targetRealmId: sharedChild.id,
      scope: "all",
    });
    // Mounted reader CANNOT see empty-source card (unverifiable provenance across hidden ancestor!)
    await expect(
      engine.sea.show({
        actor: agentBeta,
        viewerRealmId: branchC.id,
        ref: emptyChildCard.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const mountedEmptySearch = await engine.sea.search({
      actor: agentBeta,
      viewerRealmId: branchC.id,
      query: "EMPTY_SOURCE_SHARED_CHILD_TOKEN_771",
    });
    expect(mountedEmptySearch.items).toHaveLength(0);

    // Deleting drive file from drive_files fails closed for driveCard even for branchA!
    const rawDb2 = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    rawDb2
      .prepare(`DELETE FROM drive_files WHERE realm_id = ? AND rel_path = ?`)
      .run(branchA.id, "specs/runbook.md");
    rawDb2.close();
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: branchA.id,
        ref: driveCard.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("P0-2: card_object freshness handles finding lifecycle (<50 exact +N, 51->52 honest capped soft_stale without fake +N, superseded/retired/redacted hard_stale, legacy cards)", async () => {
    const homeDir = makeTempDir("meru-v0103-p02-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "FindingFreshnessOrg",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
    });

    // --- Part 1: Small object (< 50 findings): exact +N soft_stale + supersede/retire/redact hard_stale ---
    const smallObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "checkout-api",
    });
    const f1 = await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Latency spike on region us-east",
      payload: { body: "p99 rose to 420ms." },
      objectIds: [smallObj.id],
    });
    const f2 = await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Connection pool saturation at 200 conns",
      payload: { body: "Pool maxed out." },
      objectIds: [smallObj.id],
    });

    const card1 = await engine.sea.settle({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      layer: "card_object",
      about: "service:checkout-api",
      narrativeMd: "CHECKOUT_STALE_SENTINEL_111 initial card",
    });

    // Fresh immediately after settle
    const showFresh = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:checkout-api",
    });
    expect(showFresh.refType).toBe("object");
    if (showFresh.refType !== "object") throw new Error("expected object");
    expect(showFresh.card.cardFreshness?.status).toBe("fresh");

    // Hidden sibling adds a finding with same tag -> MUST remain fresh!
    await engine.ledger.appendRecord({
      actor: agentBeta,
      viewerRealmId: teamB.id,
      kind: "finding",
      title: "Sibling private finding",
      payload: { body: "Invisible to team-a." },
      resourceTags: ["service:checkout-api"],
    });
    const showAfterSibling = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:checkout-api",
    });
    if (showAfterSibling.refType !== "object") throw new Error("expected object");
    expect(showAfterSibling.card.cardFreshness?.status).toBe("fresh");

    // Add 3rd finding (< 50 snapshot -> exact delta +1!) -> soft_stale
    const f3 = await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Cache miss rate jumped 15%",
      payload: { body: "Redis evictions observed." },
      objectIds: [smallObj.id],
    });
    const showSoftExact = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:checkout-api",
    });
    if (showSoftExact.refType !== "object") throw new Error("expected object");
    expect(showSoftExact.card.cardFreshness?.status).toBe("soft_stale");
    expect(showSoftExact.card.cardFreshness?.summaryLine).toBe(
      "其后新增：发现 +1",
    );
    expect(showSoftExact.card.cardFreshness?.addedFindingIds).toEqual([f3.id]);
    expect(showSoftExact.card.cardFreshness?.reasons).toContainEqual(
      expect.objectContaining({ kind: "finding_added", count: 1 }),
    );
    expect(showSoftExact.card.narrativeCard?.safeNarrativeMd).toContain(
      "CHECKOUT_STALE_SENTINEL_111",
    );

    // Supersede cited finding f1 -> hard_stale & narrative suppressed everywhere!
    const f1v2 = await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Latency spike resolved after pool resize",
      payload: { body: "p99 back to 45ms." },
      supersedesId: f1.id,
      objectIds: [smallObj.id],
    });
    const showSuperseded = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:checkout-api",
    });
    if (showSuperseded.refType !== "object") throw new Error("expected object");
    expect(showSuperseded.card.cardFreshness?.status).toBe("hard_stale");
    expect(showSuperseded.card.cardFreshness?.removedFindingIds).toEqual([f1.id]);
    expect(showSuperseded.card.cardFreshness?.summaryLine).toContain(
      `发现 ${f1.id} 已被 ${f1v2.id} 取代`,
    );
    expect(showSuperseded.card.narrativeCard?.narrativeMd).toBeNull();
    expect(showSuperseded.card.narrativeCard?.safeNarrativeMd).toBeNull();
    expect(JSON.stringify(showSuperseded)).not.toContain(
      "CHECKOUT_STALE_SENTINEL_111",
    );
    expect(formatShowMarkdown(showSuperseded)).not.toContain(
      "CHECKOUT_STALE_SENTINEL_111",
    );
    const showDistSup = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: card1.id,
    });
    expect(JSON.stringify(showDistSup)).not.toContain(
      "CHECKOUT_STALE_SENTINEL_111",
    );

    // Re-settle -> fresh; then retire cited finding f2 -> hard_stale (finding_retired) & body suppressed!
    await engine.sea.settle({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      layer: "card_object",
      about: "service:checkout-api",
      narrativeMd: "CHECKOUT_STALE_SENTINEL_222 v2 card",
    });
    const retireFinding = await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Connection pool redesigned, retiring old finding",
      payload: { body: "Old saturation finding retired." },
      retiresIds: [f2.id],
      objectIds: [smallObj.id],
    });
    const showRetired = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:checkout-api",
    });
    if (showRetired.refType !== "object") throw new Error("expected object");
    expect(showRetired.card.cardFreshness?.status).toBe("hard_stale");
    expect(showRetired.card.cardFreshness?.removedFindingIds).toEqual([f2.id]);
    expect(showRetired.card.cardFreshness?.reasons).toContainEqual(
      expect.objectContaining({
        kind: "finding_retired",
        entryId: f2.id,
        replacedById: retireFinding.id,
      }),
    );
    expect(JSON.stringify(showRetired)).not.toContain(
      "CHECKOUT_STALE_SENTINEL_222",
    );

    // Re-settle -> fresh; then redact cited finding f3 -> cascade retract + body-free hard_stale!
    const card3 = await engine.sea.settle({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      layer: "card_object",
      about: "service:checkout-api",
      narrativeMd: "CHECKOUT_STALE_SENTINEL_333 v3 card",
    });
    const redactRes = engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      entryId: f3.id,
      reason: "PII found in finding f3",
    });
    expect(redactRes.retractedDistillationIds).toContain(card3.id);
    const showRedacted = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:checkout-api",
    });
    if (showRedacted.refType !== "object") throw new Error("expected object");
    expect(showRedacted.card.narrativeCard).toBeUndefined();
    expect(showRedacted.card.cardFreshness?.status).toBe("hard_stale");
    expect(showRedacted.card.cardFreshness?.removedFindingIds).toEqual([f3.id]);
    expect(showRedacted.card.cardFreshness?.reasons).toContainEqual(
      expect.objectContaining({ kind: "finding_removed", entryId: f3.id }),
    );
    expect(JSON.stringify(showRedacted)).not.toContain(
      "CHECKOUT_STALE_SENTINEL_333",
    );

    // --- Part 2: 51 findings at settle -> fresh; 52nd finding -> honest soft_stale (NO fake +N!) ---
    const bigObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "high-volume-svc",
    });
    for (let i = 1; i <= 51; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      await engine.ledger.appendRecord({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        kind: "finding",
        title: `Finding #${i}`,
        payload: { body: `Observation ${i}` },
        occurredAt: ts,
        objectIds: [bigObj.id],
      });
    }
    const bigCard = await engine.sea.settle({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      layer: "card_object",
      about: "service:high-volume-svc",
      narrativeMd: "High-volume service overview after 51 findings.",
    });
    // Internal count map MUST be stripped from returned card hardFacts
    expect(bigCard.hardFacts).not.toHaveProperty("activeFindingCountByRealm");

    // Immediately after settle with 51 findings -> MUST be fresh (no false positive from 51st pre-existing finding!)
    const bigFresh = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:high-volume-svc",
    });
    if (bigFresh.refType !== "object") throw new Error("expected object");
    expect(bigFresh.card.cardFreshness?.status).toBe("fresh");

    // Add 52nd finding (backdated occurredAt so it wouldn't even enter top-50 window by occurredAt alone!)
    await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Finding #52 backdated",
      payload: { body: "Arrived after settle with older occurredAt." },
      occurredAt: "2026-11-01T00:00:00.000Z",
      objectIds: [bigObj.id],
    });
    const bigAfter52 = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:high-volume-svc",
    });
    if (bigAfter52.refType !== "object") throw new Error("expected object");
    expect(bigAfter52.card.cardFreshness?.status).toBe("soft_stale");
    expect(bigAfter52.card.cardFreshness?.summaryLine).toBe("其后新增：有新发现");
    // Mathematically honest: count MUST NOT be fabricated when snapshot was capped at 50!
    const findReason52 = bigAfter52.card.cardFreshness?.reasons.find(
      (r) => r.kind === "finding_added",
    );
    expect(findReason52).toBeDefined();
    expect(findReason52?.count).toBeUndefined();

    // --- Part 3: Legacy pre-v0.10.3 card_object without recentFindingIds / activeFindingCountByRealm ---
    const legacyObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "legacy-fresh-svc",
    });
    const legF1 = await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Legacy finding 1",
      objectIds: [legacyObj.id],
    });
    const legCard = await engine.sea.settle({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      layer: "card_object",
      about: "service:legacy-fresh-svc",
      narrativeMd: "LEGACY_FINDING_CARD_BODY_444",
    });
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    const legRow = rawDb
      .prepare(`SELECT hard_facts_json FROM distillations WHERE id = ?`)
      .get(legCard.id) as { hard_facts_json: string };
    const legHf = JSON.parse(legRow.hard_facts_json) as Record<string, unknown>;
    delete legHf.recentFindingIds;
    delete legHf.activeFindingCountByRealm;
    rawDb
      .prepare(`UPDATE distillations SET hard_facts_json = ? WHERE id = ?`)
      .run(JSON.stringify(legHf), legCard.id);
    rawDb.close();

    // New finding flips legacy card to soft_stale
    await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Legacy finding 2",
      objectIds: [legacyObj.id],
    });
    const legSoft = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:legacy-fresh-svc",
    });
    if (legSoft.refType !== "object") throw new Error("expected object");
    expect(legSoft.card.cardFreshness?.status).toBe("soft_stale");

    // Superseding cited finding legF1 flips legacy card to hard_stale & suppresses body
    await engine.ledger.appendRecord({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Legacy finding 1 v2",
      supersedesId: legF1.id,
      objectIds: [legacyObj.id],
    });
    const legHard = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:legacy-fresh-svc",
    });
    if (legHard.refType !== "object") throw new Error("expected object");
    expect(legHard.card.cardFreshness?.status).toBe("hard_stale");
    expect(JSON.stringify(legHard)).not.toContain("LEGACY_FINDING_CARD_BODY_444");
  });

  it("P0-3 (Option 2B): blocks agent duplicate object create even with explicit --in, allows human explicit --in, and preserves zero-oracle on invisible siblings", async () => {
    const homeDir = makeTempDir("meru-v0103-p03-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db
      .listRealms()
      .find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: org.id,
      policy: "tree",
    });

    const teamA = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamASub = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: teamA.id,
      slug: "sub",
      name: "Sub",
    });
    const teamB = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "team-b",
      name: "Team B",
    });

    const canonicalObj = srv.engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamASub.id,
      targetRealmRef: teamASub.path,
      kind: "service",
      name: "billing-core",
    });

    const agentTeamATok = srv.createToken({
      actorId: "agent-team-a",
      actorKind: "agent",
      boundRealmId: teamA.id,
      writeScope: "subtree",
    });
    const humanTeamATok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      boundRealmId: teamA.id,
      writeScope: "subtree",
    });
    const agentTeamBTok = srv.createToken({
      actorId: "agent-team-b",
      actorKind: "agent",
      boundRealmId: teamB.id,
      writeScope: "self",
    });

    const countBefore = srv.engine.db.listObjects({ orgId: org.id }).length;

    // 1. Agent with explicit `--in /team-a` -> MUST REJECT with CONFLICT & NO `--in <realm>` bypass hint!
    const agentExplicit = await runCli(
      [
        "object",
        "create",
        "--in",
        "/team-a",
        "--kind",
        "service",
        "--name",
        "billing-core",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTeamATok.token },
    );
    expect(agentExplicit.exitCode).not.toBe(0);
    const agentExplicitErr = JSON.parse(
      agentExplicit.stderr || agentExplicit.stdout,
    ) as {
      error: string;
      message: string;
      candidates?: string[];
      try?: string;
      details?: {
        reason?: string;
        existingObjectId?: string;
        existingRealmPath?: string;
      };
    };
    expect(agentExplicitErr.error).toBe("conflict");
    expect(agentExplicitErr.details).toEqual({
      reason: "object_exists_in_other_realm",
      existingObjectId: canonicalObj.id,
      existingRealmPath: "/team-a/sub",
    });
    expect(agentExplicitErr.candidates).toEqual([
      "/team-a/sub/service:billing-core",
    ]);
    expect(agentExplicitErr.try).toBe(
      "meru-mind show /team-a/sub/service:billing-core",
    );
    expect(agentExplicitErr.message).toContain(
      "/team-a/sub/service:billing-core",
    );
    expect(agentExplicitErr.message).not.toContain("--in <realm>");
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(
      countBefore,
    );

    // 2. Case-insensitive duplicate with explicit `--in /team-a` -> ALSO blocked for agent!
    const agentCaseInsensitive = await runCli(
      [
        "object",
        "create",
        "--in",
        "/team-a",
        "--kind",
        "service",
        "--name",
        "BILLING-CORE",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTeamATok.token },
    );
    expect(agentCaseInsensitive.exitCode).not.toBe(0);
    expect(
      JSON.parse(agentCaseInsensitive.stderr || agentCaseInsensitive.stdout),
    ).toMatchObject({
      error: "conflict",
      details: { reason: "object_exists_in_other_realm" },
    });

    // 3. Human actor omitting `--in` STILL gets CONFLICT (intentional `--in` required)
    const humanOmittedIn = await runCli(
      [
        "object",
        "create",
        "--kind",
        "service",
        "--name",
        "billing-core",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanTeamATok.token },
    );
    expect(humanOmittedIn.exitCode).not.toBe(0);
    expect(
      JSON.parse(humanOmittedIn.stderr || humanOmittedIn.stdout),
    ).toMatchObject({
      error: "conflict",
      details: { reason: "object_exists_in_other_realm" },
    });

    // 4. Human actor with explicit `--in /team-a` SUCCEEDS!
    const humanExplicit = await runCli(
      [
        "object",
        "create",
        "--in",
        "/team-a",
        "--kind",
        "service",
        "--name",
        "billing-core",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: humanTeamATok.token },
    );
    expect(humanExplicit.exitCode, humanExplicit.stderr).toBe(0);
    expect(srv.engine.db.listObjects({ orgId: org.id }).length).toBe(
      countBefore + 1,
    );

    // 5. Agent in invisible sibling `/team-b` SUCCEEDS with ZERO existence oracle (both with and without `--in`)!
    const siblingAgentCreate = await runCli(
      [
        "object",
        "create",
        "--in",
        "/team-b",
        "--kind",
        "service",
        "--name",
        "billing-core",
        "--json",
      ],
      { MERU_MIND_URL: srv.url, MERU_MIND_TOKEN: agentTeamBTok.token },
    );
    expect(siblingAgentCreate.exitCode, siblingAgentCreate.stderr).toBe(0);
    expect(siblingAgentCreate.stdout).not.toContain("/team-a");
    expect(siblingAgentCreate.stderr).not.toContain("/team-a");
    const createdSibling = JSON.parse(siblingAgentCreate.stdout) as {
      id: string;
      realmId: string;
    };
    expect(createdSibling.realmId).toBe(teamB.id);
    expect(createdSibling.id).not.toBe(canonicalObj.id);
  });

  it("P0-1c: MindPulse cookie/declared cursor rejects dist_ refs whose sources fail full closure or cite confidential records", async () => {
    const homeDir = makeTempDir("meru-v0103-p01c-pulse-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db
      .listRealms()
      .find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: org.id,
      policy: "tree",
    });

    const teamA = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "team-a",
      name: "Team A",
    });
    const confRec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "decision",
      appliesWhen: "When confidential",
      title: "Confidential decision",
      sensitivity: "confidential",
    });
    const confCard = await srv.engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "Summary of confidential decision",
      sourceIds: [confRec.id],
    });
    const teamClean = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "team-clean",
      name: "Team Clean",
    });
    const pubRec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamClean.id,
      kind: "decision",
      appliesWhen: "When public",
      title: "Internal decision",
      sensitivity: "internal",
    });
    const pubCard = await srv.engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: teamClean.id,
      layer: "slice_day",
      periodKey: "2026-12-28",
      narrativeMd: "Summary of internal decision",
      sourceIds: [pubRec.id],
    });

    const { MindPulseStore } = await import("../src/server/pulse.js");
    const pulseStore = new MindPulseStore();

    // Confidential-citing distillation cookie cursor MUST be dropped (targetRef omitted)
    const confDeclared = pulseStore.declare({
      db: srv.engine.db,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: teamA.id,
        boundSource: "cookie",
        authKind: "cookie",
        writeScope: "self",
      },
      sessionId: "pulse-conf-dist",
      realmRef: "/team-a",
      cursorRef: confCard.id,
    });
    expect(confDeclared.cursor?.targetRef).toBeUndefined();

    // Public-source distillation cookie cursor IS accepted
    const pubDeclared = pulseStore.declare({
      db: srv.engine.db,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: humanAlice,
        boundRealmId: teamClean.id,
        boundSource: "cookie",
        authKind: "cookie",
        writeScope: "self",
      },
      sessionId: "pulse-pub-dist",
      realmRef: "/team-clean",
      cursorRef: pubCard.id,
    });
    expect(pubDeclared.cursor?.targetRef).toBe(pubCard.id);
  });

  it("R1 P0-1: Pulse read projection re-validates dist_ cursor/trail/lastWrite for narrow readers and after mount revocation", async () => {
    const homeDir = makeTempDir("meru-v0103-r1-p01-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db
      .listRealms()
      .find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: org.id,
      policy: "tree",
    });

    const realmA = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "alpha",
      name: "Alpha",
    });
    const realmB = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "beta",
      name: "Beta",
    });

    const bRec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Beta private signal",
      payload: { body: "Restricted to beta subtree." },
    });
    const rootCardCitingB = await srv.engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: root.id,
      layer: "slice_day",
      periodKey: "2026-12-28",
      narrativeMd: "Root rollup citing beta record.",
      sourceIds: [bRec.id],
    });

    const rootTok = srv.createToken({
      boundRealmId: root.id,
      actorId: "human-root",
      actorKind: "human",
      role: "admin",
      writeScope: "self",
    });
    const aTok = srv.createToken({
      boundRealmId: realmA.id,
      actorId: "agent-a",
      actorKind: "agent",
      role: "member",
      writeScope: "self",
    });

    // 1. Root Bearer `show` of rootCardCitingB puts dist_ in cursor & trail; `/a` gets 404 on show AND zero dist_ in /v1/pulse!
    const rootShow = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(rootCardCitingB.id)}`,
      { headers: { Authorization: `Bearer ${rootTok.token}` } },
    );
    expect(rootShow.status).toBe(200);

    const aShowHidden = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(rootCardCitingB.id)}`,
      { headers: { Authorization: `Bearer ${aTok.token}` } },
    );
    expect(aShowHidden.status).toBe(404);

    // Also register a root Cookie cursor pointing at rootCardCitingB
    const rootCookieDecl = srv.pulseStore.declare({
      db: srv.engine.db,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: { id: "human-root", kind: "human", role: "admin" },
        boundRealmId: root.id,
        boundSource: "cookie",
        authKind: "cookie",
        writeScope: "subtree",
      },
      sessionId: "root-cookie-dist",
      realmRef: "/",
      cursorRef: rootCardCitingB.id,
    });
    expect(rootCookieDecl.cursor?.targetRef).toBe(rootCardCitingB.id);

    // Narrow `/a` reader fetches `/v1/pulse` -> MUST NOT see rootCardCitingB.id anywhere (cursor.targetRef, trail, lastWrite)
    const aPulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${aTok.token}` },
    });
    expect(aPulseRes.status).toBe(200);
    const aPulseJson = (await aPulseRes.json()) as {
      pulses: Array<{ cursor?: { targetRef?: string } | null }>;
    };
    expect(JSON.stringify(aPulseJson)).not.toContain(rootCardCitingB.id);
    for (const p of aPulseJson.pulses) {
      expect(p.cursor?.targetRef).not.toBe(rootCardCitingB.id);
    }

    // 2. Mount `/beta` onto `/alpha`, register `/alpha` Cookie cursor on rootCardCitingB, then revoke mount -> cursor.targetRef immediately suppressed!
    srv.engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmId: realmB.id,
      scope: "all",
    });
    const aCookieBefore = srv.pulseStore.declare({
      db: srv.engine.db,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: { id: "human-a", kind: "human", role: "member" },
        boundRealmId: realmA.id,
        boundSource: "cookie",
        authKind: "cookie",
        writeScope: "self",
      },
      sessionId: "a-cookie-mounted-dist",
      realmRef: "/",
      cursorRef: rootCardCitingB.id,
    });
    expect(aCookieBefore.cursor?.targetRef).toBe(rootCardCitingB.id);

    // Revoke mount
    srv.engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmId: realmB.id,
    });
    const aPulseAfterUnmount = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${aTok.token}` },
    });
    expect(aPulseAfterUnmount.status).toBe(200);
    const aPulseAfterJson = await aPulseAfterUnmount.json();
    expect(JSON.stringify(aPulseAfterJson)).not.toContain(rootCardCitingB.id);
  });

  it("R1 P0-2: redact() transitively retracts and wipes distillations citing redacted source ONLY in hardFacts", async () => {
    const homeDir = makeTempDir("meru-v0103-r1-p02-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "HardFactsCascadeOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "branch-a",
      name: "Branch A",
    });

    const decisionD = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "decision",
      appliesWhen: "When selecting cache engine",
      title: "Secret Decision D",
      payload: { body: "Decision D rationale." },
    });
    const findingF = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Finding F",
      payload: { body: "Finding F observation." },
    });

    // Settle sliceA with sourceIds=[findingF.id] ONLY; settle puts decisionD.id into hardFacts.activeDecisionIds
    const sliceA = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      layer: "slice_day",
      periodKey: "2026-12-28",
      narrativeMd: "SLICE_A_HARDFACT_SECRET_BODY",
      sourceIds: [findingF.id],
    });
    expect(sliceA.sourceIds).toEqual([findingF.id]);
    expect(sliceA.hardFacts.activeDecisionIds).toContain(decisionD.id);

    // Settle sliceB citing sliceA
    const sliceB = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      layer: "slice_week",
      periodKey: "2026-W52",
      narrativeMd: "SLICE_B_TRANSITIVE_SECRET_BODY",
      sourceIds: [sliceA.id],
    });

    // Redact decisionD -> MUST cascade retract BOTH sliceA and sliceB!
    const redactRes = engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      entryId: decisionD.id,
      reason: "Redact decision D referenced only via hardFacts",
    });
    expect(redactRes.retractedDistillationIds).toHaveLength(2);
    expect(redactRes.retractedDistillationIds).toEqual(
      expect.arrayContaining([sliceA.id, sliceB.id]),
    );

    const rowA = engine.db.getDistillation(sliceA.id);
    const rowB = engine.db.getDistillation(sliceB.id);
    expect(rowA?.status).toBe("retracted");
    expect(rowA?.narrativeMd).toBe("[REDACTED]");
    expect(rowA?.hardFacts.activeDecisionIds).not.toContain(decisionD.id);
    expect(rowB?.status).toBe("retracted");
    expect(rowB?.narrativeMd).toBe("[REDACTED]");

    const searchAfter = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      query: "SLICE_A_HARDFACT_SECRET_BODY SLICE_B_TRANSITIVE_SECRET_BODY",
    });
    expect(searchAfter.items).toHaveLength(0);
  });

  it("R1 P0-3: nonexistent and malformed Drive revisions (@v999, @v0, @v-1, @vabc, @v01) fail settle and show", async () => {
    const homeDir = makeTempDir("meru-v0103-r1-p03-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DriveRevisionOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "docs",
      name: "Docs",
    });

    const v1 = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      relPath: "revision-fixture.md",
      content: "# Fixture v1\nInitial content.",
      message: "initial",
    });
    expect(v1.meta.version).toBe(1);

    // Nonexistent & malformed revisions MUST fail settle
    for (const badSuffix of ["@v999", "@v2", "@v0", "@v-1", "@vabc", "@v01", "@v"]) {
      const badRef = `drive://${realmA.id}/revision-fixture.md${badSuffix}`;
      await expect(
        engine.sea.settle({
          actor: humanAlice,
          viewerRealmId: realmA.id,
          layer: "slice_day",
          periodKey: `bad-${badSuffix}`,
          narrativeMd: "Should fail",
          sourceIds: [badRef],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }

    // Direct show of nonexistent revision MUST also fail
    await expect(
      engine.sea.show({
        actor: humanAlice,
        viewerRealmId: realmA.id,
        ref: `drive://${realmA.id}/revision-fixture.md@v999`,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      engine.sea.show({
        actor: humanAlice,
        viewerRealmId: realmA.id,
        ref: `drive://${realmA.id}/revision-fixture.md@v0`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });

    // Valid @v1 and unversioned drive:// succeed
    const goodCard = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      layer: "slice_day",
      periodKey: "good-v1",
      narrativeMd: "Valid v1 revision summary.",
      sourceIds: [`drive://${realmA.id}/revision-fixture.md@v1`],
    });
    const showGood = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      ref: goodCard.id,
    });
    expect(showGood.refType).toBe("entry");

    // Read-side check: tamper existing distillation's source_ids_json to @v999 -> show MUST fail closed (404)!
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    rawDb
      .prepare(`UPDATE distillations SET source_ids_json = ? WHERE id = ?`)
      .run(
        JSON.stringify([`drive://${realmA.id}/revision-fixture.md@v999`]),
        goodCard.id,
      );
    rawDb.close();
    await expect(
      engine.sea.show({
        actor: humanAlice,
        viewerRealmId: realmA.id,
        ref: goodCard.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Updating file to v2 allows both @v1 and @v2, still rejects @v3
    const v2 = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      relPath: "revision-fixture.md",
      content: "# Fixture v2\nUpdated content.",
      expectedVersion: 1,
      message: "v2",
    });
    expect(v2.meta.version).toBe(2);
    const v2Card = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      layer: "slice_day",
      periodKey: "good-v1-v2",
      narrativeMd: "Cites v1 and v2.",
      sourceIds: [
        `drive://${realmA.id}/revision-fixture.md@v1`,
        `drive://${realmA.id}/revision-fixture.md@v2`,
      ],
    });
    const showV2Card = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      ref: v2Card.id,
    });
    expect(showV2Card.refType).toBe("entry");
    await expect(
      engine.sea.settle({
        actor: humanAlice,
        viewerRealmId: realmA.id,
        layer: "slice_day",
        periodKey: "bad-v3",
        narrativeMd: "Should reject v3",
        sourceIds: [`drive://${realmA.id}/revision-fixture.md@v3`],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("R1 P0-4: Option 2B catches Unicode case-folded duplicates (Éclair vs éclair / NFD) while preserving zero-oracle", async () => {
    const homeDir = makeTempDir("meru-v0103-r1-p04-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "UnicodeDupOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "a",
      name: "A",
    });
    const realmASub = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: realmA.id,
      slug: "sub",
      name: "Sub",
    });
    const realmB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "b",
      name: "B",
    });

    // Create `service:Éclair` in `/a/sub`
    const eclairObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmASub.id,
      targetRealmRef: "/a/sub",
      kind: "service",
      name: "Éclair",
    });

    // Same-realm Unicode duplicate in `/a/sub` MUST be rejected
    expect(() =>
      engine.objects.createObject({
        actor: humanAlice,
        viewerRealmId: realmASub.id,
        targetRealmRef: "/a/sub",
        kind: "service",
        name: "éclair",
      }),
    ).toThrow(/already exists/i);

    // Agent bound to `/a` with explicit `--in /a` creating `service:éclair` (NFC) or `e\u0301clair` (NFD) MUST be blocked by Option 2B!
    for (const dupName of ["éclair", "e\u0301clair"]) {
      let caught: unknown;
      try {
        engine.objects.createObject({
          actor: agentAlpha,
          viewerRealmId: realmA.id,
          targetRealmRef: "/a",
          kind: "service",
          name: dupName,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({
        code: "CONFLICT",
        details: {
          reason: "object_exists_in_other_realm",
          existingObjectId: eclairObj.id,
        },
      });
    }

    // `show service:éclair` from `/a` MUST remain unambiguous (resolves to `/a/sub`'s `service:Éclair`)
    const shown = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: realmA.id,
      ref: "service:éclair",
    });
    expect(shown.refType).toBe("object");
    if (shown.refType === "object") {
      expect(shown.card.object?.id).toBe(eclairObj.id);
    }

    // Zero-oracle: agent in invisible sibling `/b` CAN still create `service:éclair` without learning `/a/sub`'s object exists
    const bEclair = engine.objects.createObject({
      actor: agentBeta,
      viewerRealmId: realmB.id,
      targetRealmRef: "/b",
      kind: "service",
      name: "éclair",
    });
    expect(bEclair.realmId).toBe(realmB.id);
  });

  it("R1 P0-5: full-50 card_object detects same-millisecond finding swap (retire 51st + write backdated finding) via activeFindingDigestByRealm", async () => {
    const homeDir = makeTempDir("meru-v0103-r1-p05-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SameMsSwapOrg",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
    });

    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "same-ms-svc",
    });

    // Write 51 active findings with distinct occurredAt so #1 is the oldest (51st, outside top-50)
    const findings: Array<{ id: string }> = [];
    for (let i = 1; i <= 51; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      const rec = await engine.ledger.appendRecord({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        kind: "finding",
        title: `Finding #${i}`,
        payload: { body: `Observation ${i}` },
        occurredAt: ts,
        objectIds: [svc.id],
      });
      findings.push(rec);
    }
    const oldest51st = findings[0]!;

    // Freeze Date.now() / new Date() to the exact same millisecond (strictly after initial 51 findings) across settle + retire + write!
    const frozenMs = Date.now() + 10_000;
    const RealDate = Date;
    class FrozenDate extends RealDate {
      constructor(...args: ConstructorParameters<typeof Date>) {
        if (args.length === 0) {
          super(frozenMs);
        } else {
          // @ts-expect-error forward Date constructor overloads
          super(...args);
        }
      }
      static override now(): number {
        return frozenMs;
      }
    }

    globalThis.Date = FrozenDate as DateConstructor;
    let card: Awaited<ReturnType<typeof engine.sea.settle>>;
    try {
      card = await engine.sea.settle({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        layer: "card_object",
        about: "service:same-ms-svc",
        narrativeMd: "Settled at exact frozen millisecond.",
      });
      // Internal digest map MUST be stripped from returned card hardFacts
      expect(card.hardFacts).not.toHaveProperty("activeFindingDigestByRealm");
      expect(card.hardFacts).not.toHaveProperty("activeFindingCountByRealm");

      // Fresh immediately after settle
      const freshShow = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        ref: "service:same-ms-svc",
      });
      if (freshShow.refType !== "object") throw new Error("expected object");
      expect(freshShow.card.cardFreshness?.status).toBe("fresh");

      // Hidden sibling adding a finding at the same ms MUST NOT affect freshness
      await engine.ledger.appendRecord({
        actor: agentBeta,
        viewerRealmId: teamB.id,
        kind: "finding",
        title: "Sibling hidden finding",
        payload: { body: "Invisible" },
        resourceTags: ["service:same-ms-svc"],
      });
      const stillFresh = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        ref: "service:same-ms-svc",
      });
      if (stillFresh.refType !== "object") throw new Error("expected object");
      expect(stillFresh.card.cardFreshness?.status).toBe("fresh");

      // Same-millisecond swap: retire the uncited 51st finding AND write a new older-occurredAt finding!
      // Active finding count stays 51, top-50 IDs stay identical, createdAt === snapshotCreatedAt!
      await engine.ledger.appendRecord({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        kind: "finding",
        title: "Replacement backdated finding in same millisecond",
        payload: { body: "Retires 51st and adds older occurredAt finding." },
        occurredAt: "2026-11-01T00:00:00.000Z",
        retiresIds: [oldest51st.id],
        objectIds: [svc.id],
      });
    } finally {
      globalThis.Date = RealDate;
    }

    const afterSwap = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:same-ms-svc",
    });
    if (afterSwap.refType !== "object") throw new Error("expected object");
    expect(afterSwap.card.cardFreshness?.status).toBe("soft_stale");
    expect(afterSwap.card.cardFreshness?.summaryLine).toBe("其后新增：有新发现");
    const reason = afterSwap.card.cardFreshness?.reasons.find(
      (r) => r.kind === "finding_added",
    );
    expect(reason).toBeDefined();
    expect(reason?.count).toBeUndefined();
  });

  it("R2-1 (P0): Pulse scrubs/suppresses hidden nested dist_ IDs across detail.periodKey, detail.ref, summary, targetRef, and cursor", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-1-pulse-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const root = srv.engine.db
      .listRealms()
      .find((r) => r.orgId === org.id && r.parentId === null)!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId: org.id,
      policy: "tree",
    });
    const realmA = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "alpha",
      name: "Alpha",
    });
    const realmB = srv.engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: root.id,
      slug: "beta",
      name: "Beta",
    });

    const bRec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Beta hidden finding",
      payload: { body: "Restricted to /beta." },
    });
    const aRec = await srv.engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Alpha public finding",
      payload: { body: "Visible everywhere." },
    });

    const hiddenInnerDist = await srv.engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: root.id,
      layer: "slice_day",
      periodKey: "2026-12-28",
      narrativeMd: "Hidden inner distillation citing /beta.",
      sourceIds: [bRec.id],
    });
    // Outer distillation whose periodKey IS the hidden inner dist_ ID!
    const outerDistWithHiddenPeriodKey = await srv.engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: root.id,
      layer: "slice_week",
      periodKey: hiddenInnerDist.id,
      narrativeMd: "Nested outer summary referencing hidden inner dist.",
      sourceIds: [aRec.id],
    });

    const rootTok = srv.createToken({
      boundRealmId: root.id,
      actorId: "human-root",
      actorKind: "human",
      role: "admin",
      writeScope: "self",
    });
    const aTok = srv.createToken({
      boundRealmId: realmA.id,
      actorId: "agent-a",
      actorKind: "agent",
      role: "member",
      writeScope: "self",
    });

    // Root reads outerDistWithHiddenPeriodKey (populates trail with detail.periodKey = hiddenInnerDist.id & summary = "reading distillation (dist_...)")
    // AND settles another card with periodKey = hiddenInnerDist.id (populates lastWrite with detail.periodKey = hiddenInnerDist.id)
    const rootShow = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(outerDistWithHiddenPeriodKey.id)}`,
      { headers: { Authorization: `Bearer ${rootTok.token}` } },
    );
    expect(rootShow.status).toBe(200);

    const rootSettle = await fetch(`${srv.url}/v1/settle`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        layer: "slice_month",
        periodKey: hiddenInnerDist.id,
        narrativeMd: "Monthly rollup with hidden dist periodKey.",
        sourceIds: [aRec.id],
      }),
    });
    expect(rootSettle.status).toBe(200);

    // Positive control: Root sees the activity in /v1/pulse
    const rootPulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${rootTok.token}` },
    });
    expect(rootPulseRes.status).toBe(200);
    const rootPulseJson = await rootPulseRes.json();
    expect(JSON.stringify(rootPulseJson)).toContain(hiddenInnerDist.id);

    // Narrow `/alpha` reader MUST see ZERO occurrences of hiddenInnerDist.id anywhere in /v1/pulse
    // (cursor, trail, lastWrite, detail.periodKey, summary, activity, focus, note)!
    const aPulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${aTok.token}` },
    });
    expect(aPulseRes.status).toBe(200);
    const aPulseJson = await aPulseRes.json();
    expect(JSON.stringify(aPulseJson)).not.toContain(hiddenInnerDist.id);
  });

  it("R2-2 (P0): legitimate Drive filename containing literal @v (runbook@variant.md) passes settle/show/cat while malformed @v suffixes stay rejected", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-2-drive-at-v-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DriveLiteralAtVOrg",
      policy: "tree",
    });
    const docs = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "docs",
      name: "Docs",
    });

    const literalFile = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: docs.id,
      relPath: "runbook@variant.md",
      content: "# Runbook Variant\nDrain traffic before switching.",
      message: "initial literal @v filename",
    });
    expect(literalFile.meta.version).toBe(1);

    const fixtureFile = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: docs.id,
      relPath: "revision-fixture.md",
      content: "# Revision Fixture v1",
      message: "initial fixture",
    });
    expect(fixtureFile.meta.version).toBe(1);

    // 1. Unpinned literal `drive://<realmId>/runbook@variant.md` passes settle, show, and cat!
    const literalUri = `drive://${docs.id}/runbook@variant.md`;
    const cardUnpinned = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: docs.id,
      layer: "slice_day",
      periodKey: "2026-12-28-literal",
      narrativeMd: "Summary of runbook@variant.md.",
      sourceIds: [literalUri],
    });
    const showCard = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: docs.id,
      ref: cardUnpinned.id,
    });
    expect(showCard.refType).toBe("entry");

    const showLiteralFile = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: docs.id,
      ref: literalUri,
    });
    expect(showLiteralFile.refType).toBe("file");
    if (showLiteralFile.refType === "file") {
      expect(showLiteralFile.file.relPath).toBe("runbook@variant.md");
    }

    const catLiteralFile = await engine.sea.cat({
      actor: agentAlpha,
      viewerRealmId: docs.id,
      target: literalUri,
    });
    expect(catLiteralFile.kind).toBe("drive");

    // 2. Explicitly versioned `drive://<realmId>/runbook@variant.md@v1` also succeeds!
    const cardPinnedV1 = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: docs.id,
      layer: "slice_day",
      periodKey: "2026-12-28-literal-v1",
      narrativeMd: "Summary of runbook@variant.md@v1.",
      sourceIds: [`${literalUri}@v1`],
    });
    expect(
      (
        await engine.sea.show({
          actor: agentAlpha,
          viewerRealmId: docs.id,
          ref: cardPinnedV1.id,
        })
      ).refType,
    ).toBe("entry");

    // 3. Nonexistent & malformed version suffixes on BOTH files remain strictly rejected!
    for (const badRef of [
      `${literalUri}@v999`,
      `${literalUri}@v0`,
      `${literalUri}@vabc`,
      `drive://${docs.id}/revision-fixture.md@v999`,
      `drive://${docs.id}/revision-fixture.md@v0`,
      `drive://${docs.id}/revision-fixture.md@vabc`,
    ]) {
      await expect(
        engine.sea.settle({
          actor: humanAlice,
          viewerRealmId: docs.id,
          layer: "slice_day",
          periodKey: `bad-${badRef}`,
          narrativeMd: "Should reject",
          sourceIds: [badRef],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: docs.id,
        ref: `drive://${docs.id}/revision-fixture.md@v0`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REF" });
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: docs.id,
        ref: `drive://${docs.id}/revision-fixture.md@v999`,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("R2-3 (P0): redacting @v1 Drive revision after @v2 write cascade-retracts @v1 cards and fails closure on show/search/settle while @v2 stays valid", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-3-drive-redact-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DriveRedactRevOrg",
      policy: "tree",
    });
    const docs = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "docs",
      name: "Docs",
    });

    const v1 = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: docs.id,
      relPath: "secret-draft.md",
      content: "# Secret Draft v1\nREDACTED_V1_CANARY_8811",
      message: "v1",
    });
    const v1Uri = `drive://${docs.id}/secret-draft.md@v1`;
    const v2 = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: docs.id,
      relPath: "secret-draft.md",
      content: "# Clean Final v2\nPublic approved text.",
      expectedVersion: 1,
      message: "v2",
    });
    expect(v2.meta.version).toBe(2);
    const v2Uri = `drive://${docs.id}/secret-draft.md@v2`;

    // Settle one card pinned to @v1, one card pinned to @v2, and one unpinned card
    const v1Card = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: docs.id,
      layer: "slice_day",
      periodKey: "2026-12-28-v1",
      narrativeMd: "V1_CARD_CANARY_9911 summary of v1 draft.",
      sourceIds: [v1Uri],
    });
    const v2Card = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: docs.id,
      layer: "slice_day",
      periodKey: "2026-12-28-v2",
      narrativeMd: "V2_CARD_CLEAN_9922 summary of clean v2.",
      sourceIds: [v2Uri],
    });

    // Redact v1 seabed artifact while file is already at v2
    const redactRes = engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: docs.id,
      entryId: v1.artifactId,
      reason: "Withdraw leaked v1 revision",
    });
    expect(redactRes.deletedBlobSha256).toBe(v1.meta.sha256);
    expect(redactRes.retractedDistillationIds).toContain(v1Card.id);
    expect(redactRes.retractedDistillationIds).not.toContain(v2Card.id);

    // v1Card is retracted and absent from show and search
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: docs.id,
        ref: v1Card.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const searchV1 = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: docs.id,
      query: "V1_CARD_CANARY_9911",
    });
    expect(searchV1.items).toHaveLength(0);

    // Defense-in-depth: even if an active DB row cites redacted @v1, closure rejects it in show & search!
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    rawDb
      .prepare(
        `UPDATE distillations SET status = 'active', narrative_md = 'UNRETRACTED_V1_CANARY_9933' WHERE id = ?`,
      )
      .run(v1Card.id);
    rawDb.close();
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: docs.id,
        ref: v1Card.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Direct show/cat/settle on redacted @v1 MUST fail closed with NOT_FOUND
    await expect(
      engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: docs.id,
        ref: v1Uri,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      engine.sea.cat({
        actor: agentAlpha,
        viewerRealmId: docs.id,
        target: v1Uri,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      engine.sea.settle({
        actor: humanAlice,
        viewerRealmId: docs.id,
        layer: "slice_week",
        periodKey: "2026-W52-v1",
        narrativeMd: "Should fail because v1 was redacted",
        sourceIds: [v1Uri],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Positive control: clean @v2 card and @v2 ref remain completely valid!
    const showV2Card = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: docs.id,
      ref: v2Card.id,
    });
    expect(showV2Card.refType).toBe("entry");
    const showV2Ref = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: docs.id,
      ref: v2Uri,
    });
    expect(showV2Ref.refType).toBe("file");
  });

  it("R2-4 (P0): settle excludes confidential records from hardFacts (participants & activeRecordCount) and exportSlice fails closed on legacy confidential metadata", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-4-export-hardfacts-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ExportHardFactsOrg",
      policy: "tree",
    });
    const team = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
    });

    const qaActor: Actor = { id: "qa-agent", kind: "agent" };
    const confAuthor: Actor = {
      id: "confidential-participant-qa",
      kind: "human",
    };

    const recInternal = await engine.ledger.appendRecord({
      actor: qaActor,
      viewerRealmId: team.id,
      kind: "finding",
      title: "Internal finding",
      payload: { body: "Safe internal observation." },
      sensitivity: "internal",
    });
    await engine.ledger.appendRecord({
      actor: confAuthor,
      viewerRealmId: team.id,
      kind: "finding",
      title: "Confidential finding",
      payload: { body: "Restricted confidential note." },
      sensitivity: "confidential",
    });

    // Settle card citing ONLY recInternal -> hardFacts MUST NOT leak confidential-participant-qa or count=2!
    const card = await engine.sea.settle({
      actor: qaActor,
      viewerRealmId: team.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      narrativeMd: "Clean realm card summarizing internal finding only.",
      sourceIds: [recInternal.id],
    });
    expect(card.hardFacts.participants).toEqual(["qa-agent"]);
    expect(card.hardFacts.activeRecordCount).toBe(1);
    expect(card.hardFacts).not.toHaveProperty("hardFactsExcludedSensitivities");

    // exportSlice succeeds with clean card and ZERO confidential author/count leakage
    const sliceDir1 = makeTempDir("meru-v0103-r2-4-slice1-");
    await engine.slice.exportSlice({
      actor: qaActor,
      viewerRealmId: team.id,
      outDir: sliceDir1,
    });
    const slice1Blob = collectFilesRecursive(sliceDir1)
      .map((p) => fs.readFileSync(p, "utf8"))
      .join("\n");
    expect(slice1Blob).not.toContain("confidential-participant-qa");
    const brief1 = JSON.parse(
      fs.readFileSync(path.join(sliceDir1, "brief.json"), "utf8"),
    ) as {
      middleMind: {
        realmCard: {
          id: string;
          hardFacts: { participants: string[]; activeRecordCount: number };
        } | null;
      };
    };
    expect(brief1.middleMind.realmCard?.id).toBe(card.id);
    expect(brief1.middleMind.realmCard?.hardFacts.participants).toEqual([
      "qa-agent",
    ]);
    expect(brief1.middleMind.realmCard?.hardFacts.activeRecordCount).toBe(1);

    // Legacy pre-fix card (missing hardFactsExcludedSensitivities and carrying confidential participant) MUST fail closed in exportSlice!
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    const legacyHf = {
      realmId: team.id,
      layer: "card_realm",
      periodKey: "2026-12-28",
      activeRecordCount: 2,
      seabedEntryCount: 0,
      countsByKind: { finding: 2 },
      activeDecisionIds: [],
      activeRuleIds: [],
      activeThingIds: [],
      participants: ["confidential-participant-qa", "qa-agent"],
      settledBy: "qa-agent",
      computedAt: new Date().toISOString(),
    };
    rawDb
      .prepare(`UPDATE distillations SET hard_facts_json = ? WHERE id = ?`)
      .run(JSON.stringify(legacyHf), card.id);
    rawDb.close();

    const sliceDir2 = makeTempDir("meru-v0103-r2-4-slice2-");
    await engine.slice.exportSlice({
      actor: qaActor,
      viewerRealmId: team.id,
      outDir: sliceDir2,
    });
    const slice2Blob = collectFilesRecursive(sliceDir2)
      .map((p) => fs.readFileSync(p, "utf8"))
      .join("\n");
    expect(slice2Blob).not.toContain("confidential-participant-qa");
    const brief2 = JSON.parse(
      fs.readFileSync(path.join(sliceDir2, "brief.json"), "utf8"),
    ) as { middleMind: { realmCard: unknown } };
    expect(brief2.middleMind.realmCard).toBeNull();
  });

  it("R2-5 (P0): adding a hidden distillation (lexical + vector) NEVER invalidates a narrow reader's preexisting search cursor", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-5-cursor-iso-");
    const engine = await createMindEngine({
      homeDir,
      embedder: new KeywordEmbedder(),
      vectorDimensions: 4,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "CursorIsolationOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "a",
      name: "Realm A",
    });
    const realmB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "b",
      name: "Realm B",
    });

    // Seed 3 visible records in `/a` so `/a` gets paginated results + nextCursor
    for (let i = 1; i <= 3; i += 1) {
      await engine.ledger.appendRecord({
        actor: agentAlpha,
        viewerRealmId: realmA.id,
        kind: "finding",
        title: `Cursor baseline item ${i}`,
        payload: { body: `Shared phoenix baseline observation #${i}.` },
      });
    }
    const bRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Hidden beta finding",
      payload: { body: "Restricted beta phoenix note." },
    });
    await engine.sea.syncEmbeddings();

    // Narrow reader `/a` gets page 1 + nextCursor
    const page1 = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: realmA.id,
      query: "phoenix baseline",
      limit: 1,
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();

    // Root inserts a HIDDEN distillation in `/` citing `/b` (and indexes its vector!)
    await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      layer: "slice_day",
      periodKey: "2026-12-28-hidden",
      narrativeMd: "Hidden root rollup mentioning phoenix baseline from beta.",
      sourceIds: [bRec.id],
    });
    await engine.sea.syncEmbeddings();

    // Narrow reader `/a` resumes with preexisting nextCursor -> MUST SUCCEED (zero cursor_stale oracle!)
    const page2 = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: realmA.id,
      query: "phoenix baseline",
      limit: 1,
      cursor: page1.nextCursor!,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);
    expect(page2.nextCursor).toBeTruthy();

    // Positive control: inserting a VISIBLE distillation in `/` (citing only `/`) PROPERLY invalidates `/a`'s cursor!
    const rootRec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Public root note",
      payload: { body: "Visible root note." },
    });
    // Take a fresh cursor after rootRec so only the visible distillation changes next
    const freshPage1 = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: realmA.id,
      query: "phoenix baseline",
      limit: 1,
    });
    expect(freshPage1.nextCursor).toBeTruthy();
    await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      layer: "slice_day",
      periodKey: "2026-12-28-visible",
      narrativeMd: "Visible root rollup mentioning phoenix baseline.",
      sourceIds: [rootRec.id],
    });
    await expect(
      engine.sea.search({
        actor: agentAlpha,
        viewerRealmId: realmA.id,
        query: "phoenix baseline",
        limit: 1,
        cursor: freshPage1.nextCursor!,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "cursor_stale" },
    });
  });

  it("R2-6 (P1): search --in <subrealm> preserves visible cards inside <subrealm> that cite readable cross-realm sources", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-6-in-scope-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SearchInCrossRealmOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "a",
      name: "Realm A",
    });
    const realmB = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "b",
      name: "Realm B",
    });

    const recB = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Realm B shared evidence",
      payload: { body: "Evidence stored in /b." },
    });
    // Mount `/b` onto `/a` temporarily so a card in `/a` can cite `/b`'s record, then unmount `/b`
    // so `/a` cannot see `/b` while root `/` can see BOTH `/a` and `/b`!
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmId: realmB.id,
      scope: "all",
    });
    const cardInA = await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      layer: "slice_day",
      periodKey: "2026-12-28",
      narrativeMd: "CROSS_REALM_CARD_TOKEN_6622 settled in /a citing /b.",
      sourceIds: [recB.id],
    });
    engine.ledger.unmountRealm({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmId: realmB.id,
    });

    // Root (can read both /a and /b): show succeeds AND search --in /a (relevance & recent) FINDS cardInA!
    const rootShow = await engine.sea.show({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      ref: cardInA.id,
    });
    expect(rootShow.refType).toBe("entry");

    const rootSearchInA = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      in: "/a",
      query: "CROSS_REALM_CARD_TOKEN_6622",
    });
    expect(rootSearchInA.items.map((x) => x.id)).toContain(cardInA.id);
    expect(rootSearchInA.items[0]?.sourceRefs).toContain(recB.id);

    const rootSearchRecentInA = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      in: "/a",
      query: "CROSS_REALM_CARD_TOKEN_6622",
      sort: "recent",
    });
    expect(rootSearchRecentInA.items.map((x) => x.id)).toContain(cardInA.id);

    // Narrow reader bound to `/a` (cannot read `/b`) STILL cannot see cardInA via search --in /a or show!
    const narrowSearchInA = await engine.sea.search({
      actor: agentAlpha,
      viewerRealmId: realmA.id,
      in: "/a",
      query: "CROSS_REALM_CARD_TOKEN_6622",
    });
    expect(narrowSearchInA.items).toHaveLength(0);
  });

  it("R2-7 (P1): full-50 card_object deletion-only below cited window emits finding_removed (soft_stale) instead of finding_added", async () => {
    const homeDir = makeTempDir("meru-v0103-r2-7-delete-only-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "CappedDeleteOnlyOrg",
      policy: "tree",
    });
    const teamA = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });

    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "delete-only-svc",
    });

    // Write 51 active findings; #1 is oldest (51st, outside top-50 cited window)
    const findings: Array<{ id: string }> = [];
    for (let i = 1; i <= 51; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      const rec = await engine.ledger.appendRecord({
        actor: agentAlpha,
        viewerRealmId: teamA.id,
        kind: "finding",
        title: `Finding #${i}`,
        payload: { body: `Observation ${i}` },
        occurredAt: ts,
        objectIds: [svc.id],
      });
      findings.push(rec);
    }
    const oldest51st = findings[0]!;

    await engine.sea.settle({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      layer: "card_object",
      about: "service:delete-only-svc",
      narrativeMd: "Settled over 51 active findings.",
    });

    // Retire ONLY the 51st unreferenced finding via a receipt (no new finding added; active findings drop 51 -> 50)
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "receipt",
      title: "Retire obsolete historical finding #1",
      payload: { body: "Historical finding no longer relevant." },
      objectIds: [svc.id],
      retiresIds: [oldest51st.id],
    });

    const afterRetire = await engine.sea.show({
      actor: agentAlpha,
      viewerRealmId: teamA.id,
      ref: "service:delete-only-svc",
    });
    if (afterRetire.refType !== "object") throw new Error("expected object");
    expect(afterRetire.card.cardFreshness?.status).toBe("soft_stale");
    expect(afterRetire.card.cardFreshness?.summaryLine).toBe(
      "其后变动：有历史发现移除/退役",
    );
    expect(
      afterRetire.card.cardFreshness?.reasons.some(
        (r) => r.kind === "finding_added",
      ),
    ).toBe(false);
    expect(
      afterRetire.card.cardFreshness?.reasons.find(
        (r) => r.kind === "finding_removed",
      ),
    ).toEqual({
      kind: "finding_removed",
      message: "其后变动：有历史发现移除/退役",
    });
  });

  it("R3-1 (P0): normalizes settle sourceIds (whitespace/NFD) and cascades redact cleanly across both canonical and legacy dirty rows + nested cards with zero v2 leak", async () => {
    const homeDir = makeTempDir("meru-v0103-r3-p0-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R3RedactNormOrg",
      policy: "tree",
    });

    const mkRealm = (slug: string) =>
      engine.ledger.createRealm({
        actor: humanAlice,
        orgId: org.id,
        parentId: rootRealm.id,
        slug,
        name: slug,
      });

    // Helper: runs the full Opus R3 P0 table scenario in an isolated realm
    const runScenario = async (opts: {
      slug: string;
      filename: string;
      buildSourceRef: (realmId: string) => string;
      legacyDirtyRawInsert?: boolean;
      expectPinned?: boolean;
    }) => {
      const realm = mkRealm(opts.slug);
      const token = `R3_P0_LEAK_TOKEN_${opts.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      const nestedToken = `R3_P0_NESTED_LEAK_${opts.slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      const secretV1Body = `CONFIDENTIAL_V1_BODY_${opts.slug}`;

      // 1. Write v1 of Drive file
      const v1 = await engine.ledger.writeDriveFile({
        actor: humanAlice,
        viewerRealmId: realm.id,
        relPath: opts.filename,
        content: secretV1Body,
        expectedVersion: 0,
        message: `v1-${opts.slug}`,
      });
      expect(v1.meta.version).toBe(1);

      const rawRef = opts.buildSourceRef(realm.id);
      const expectedCanonicalRef = rawRef.trim().normalize("NFC");
      let primaryCardId: string;
      let nestedCardId: string;

      if (opts.legacyDirtyRawInsert) {
        // Directly seed a pre-fix legacy dirty DB row containing unnormalized `\n` or NFD
        const now = new Date().toISOString();
        primaryCardId = `dist_legacy_${opts.slug.replace(/[^a-z0-9]/g, "_")}`;
        nestedCardId = `dist_legacy_nested_${opts.slug.replace(/[^a-z0-9]/g, "_")}`;
        engine.db.insertDistillation({
          id: primaryCardId,
          realmId: realm.id,
          layer: "card_realm",
          periodKey: "2026-12-29",
          status: "active",
          hardFacts: {
            realmId: realm.id,
            layer: "card_realm",
            periodKey: "2026-12-29",
            activeRecordCount: 0,
            seabedEntryCount: 1,
            countsByKind: {},
            activeDecisionIds: [],
            activeRuleIds: [],
            activeThingIds: [],
            participants: ["alice"],
            hardFactsExcludedSensitivities: ["secret", "confidential"],
            settledBy: "alice",
            computedAt: now,
          },
          narrativeMd: `${token} summarizing legacy dirty drive source`,
          sourceIds: [rawRef],
          createdAt: now,
        });
        engine.db.upsertFtsItem({
          itemId: primaryCardId,
          orgId: org.id,
          sourceType: "distillation",
          realmId: realm.id,
          status: "active",
          kind: "card_realm",
          occurredAt: now,
          title: "card_realm:2026-12-29",
          body: `${token} summarizing legacy dirty drive source`,
        });

        // Also seed a nested distillation citing the legacy dirty card (with trailing newline too!)
        engine.db.insertDistillation({
          id: nestedCardId,
          realmId: realm.id,
          layer: "slice_day",
          periodKey: "2026-12-29",
          status: "active",
          hardFacts: {
            realmId: realm.id,
            layer: "slice_day",
            periodKey: "2026-12-29",
            activeRecordCount: 0,
            seabedEntryCount: 1,
            countsByKind: {},
            activeDecisionIds: [],
            activeRuleIds: [],
            activeThingIds: [],
            participants: ["alice"],
            hardFactsExcludedSensitivities: ["secret", "confidential"],
            settledBy: "alice",
            computedAt: now,
          },
          narrativeMd: `${nestedToken} rollup of legacy dirty card`,
          sourceIds: [`${primaryCardId}\n`],
          createdAt: now,
        });
        engine.db.upsertFtsItem({
          itemId: nestedCardId,
          orgId: org.id,
          sourceType: "distillation",
          realmId: realm.id,
          status: "active",
          kind: "slice_day",
          occurredAt: now,
          title: "slice_day:2026-12-29",
          body: `${nestedToken} rollup of legacy dirty card`,
        });

        // Verify dirty raw bytes were actually seeded into SQLite before redact
        expect(engine.db.getDistillation(primaryCardId)?.sourceIds).toEqual([
          rawRef,
        ]);
      } else {
        // Normal settle(): pass BOTH dirty form and canonical duplicate to verify canonical storage + dedup
        const settled = await engine.sea.settle({
          actor: humanAlice,
          viewerRealmId: realm.id,
          layer: "card_realm",
          periodKey: "2026-12-29",
          narrativeMd: `${token} summarizing drive source`,
          sourceIds: [rawRef, `  ${expectedCanonicalRef}  `],
        });
        primaryCardId = settled.id;
        // Persisted sourceIds MUST be canonical trimmed NFC and deduplicated
        expect(engine.db.getDistillation(primaryCardId)?.sourceIds).toEqual([
          expectedCanonicalRef,
        ]);

        // Nested card citing primaryCardId
        const nested = await engine.sea.settle({
          actor: humanAlice,
          viewerRealmId: realm.id,
          layer: "slice_day",
          periodKey: "2026-12-29",
          narrativeMd: `${nestedToken} rollup of primary card`,
          sourceIds: [primaryCardId],
        });
        nestedCardId = nested.id;
      }

      // 2. Human redacts v1 artifact -> BOTH primary and nested cards MUST cascade-retract & wipe!
      const redactRes = engine.ledger.redact({
        actor: humanAlice,
        viewerRealmId: realm.id,
        entryId: v1.artifactId,
        reason: `R3 P0 redaction (${opts.slug})`,
      });
      expect(redactRes.retractedDistillationIds).toContain(primaryCardId);
      expect(redactRes.retractedDistillationIds).toContain(nestedCardId);

      for (const distId of [primaryCardId, nestedCardId]) {
        const stored = engine.db.getDistillation(distId);
        expect(stored?.status).toBe("retracted");
        expect(stored?.narrativeMd).toBe("[REDACTED]");
      }

      // Blocklist lookup normalizes NFC and NFD consistently
      expect(
        engine.db.isSourceRefRedacted(
          org.id,
          `drive://${realm.id}/${opts.filename.normalize("NFD")}@v1\n`,
        ),
      ).toBe(true);
      expect(
        engine.db.isSourceRefRedacted(
          org.id,
          `drive://${realm.id}/${opts.filename.normalize("NFC")}@v1`,
        ),
      ).toBe(true);

      // 3. Overwrite same Drive file with clean v2 content
      const v2 = await engine.ledger.writeDriveFile({
        actor: humanAlice,
        viewerRealmId: realm.id,
        relPath: opts.filename,
        content: `CLEAN_V2_BODY_${opts.slug}`,
        expectedVersion: 1,
        message: `v2-${opts.slug}`,
      });
      expect(v2.meta.version).toBe(2);

      // 4. Verify ZERO leak across brief, exportSlice, show, and search as agent
      const briefRes = engine.sea.brief({
        actor: agentAlpha,
        viewerRealmId: realm.id,
      });
      expect(briefRes.middleMind.realmCard).toBeNull();
      const briefStr = JSON.stringify(briefRes);
      expect(briefStr).not.toContain(token);
      expect(briefStr).not.toContain(nestedToken);
      expect(briefStr).not.toContain(primaryCardId);
      expect(briefStr).not.toContain(nestedCardId);

      const sliceDir = makeTempDir(`meru-v0103-r3-p0-slice-${opts.slug}-`);
      await engine.slice.exportSlice({
        actor: agentAlpha,
        viewerRealmId: realm.id,
        outDir: sliceDir,
      });
      const sliceText = collectFilesRecursive(sliceDir)
        .map((p) => fs.readFileSync(p, "utf8"))
        .join("\n");
      expect(sliceText).not.toContain(token);
      expect(sliceText).not.toContain(nestedToken);
      expect(sliceText).not.toContain(primaryCardId);
      expect(sliceText).not.toContain(nestedCardId);

      for (const distId of [primaryCardId, nestedCardId]) {
        await expect(
          engine.sea.show({
            actor: agentAlpha,
            viewerRealmId: realm.id,
            ref: distId,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }

      for (const q of [token, nestedToken]) {
        const searchRes = await engine.sea.search({
          actor: agentAlpha,
          viewerRealmId: realm.id,
          query: q,
        });
        expect(searchRes.items).toHaveLength(0);
        expect(searchRes.totalMatched).toBe(0);
      }

      // Pinned @v1 drive ref remains blocked even after v2 is written
      if (opts.expectPinned) {
        await expect(
          engine.sea.show({
            actor: agentAlpha,
            viewerRealmId: realm.id,
            ref: `drive://${realm.id}/${opts.filename}@v1`,
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
    };

    const eNfc = "\u00e9.md"; // é.md (NFC)
    const eNfd = "e\u0301.md"; // é.md (NFD)
    expect(eNfc).not.toBe(eNfd);
    expect(eNfd.normalize("NFC")).toBe(eNfc);

    // Opus R3 P0 table — normal settle() paths
    await runScenario({
      slug: "ascii-ctrl",
      filename: "ascii.md",
      buildSourceRef: (r) => `drive://${r}/ascii.md`,
    });
    await runScenario({
      slug: "trailing-nl",
      filename: eNfc,
      buildSourceRef: (r) => `drive://${r}/${eNfc}\n`,
    });
    await runScenario({
      slug: "nfd-unpinned",
      filename: eNfc,
      buildSourceRef: (r) => `drive://${r}/${eNfd}`,
    });
    await runScenario({
      slug: "nfd-pinned-v1",
      filename: eNfc,
      buildSourceRef: (r) => `drive://${r}/${eNfd}@v1`,
      expectPinned: true,
    });

    // Legacy pre-fix dirty DB rows directly seeded via db.insertDistillation
    await runScenario({
      slug: "legacy-dirty-nl",
      filename: eNfc,
      buildSourceRef: (r) => `drive://${r}/${eNfc}\n`,
      legacyDirtyRawInsert: true,
    });
    await runScenario({
      slug: "legacy-dirty-nfd-unpinned",
      filename: eNfc,
      buildSourceRef: (r) => `drive://${r}/${eNfd}`,
      legacyDirtyRawInsert: true,
    });
    await runScenario({
      slug: "legacy-dirty-nfd-pinned",
      filename: eNfc,
      buildSourceRef: (r) => `drive://${r}/${eNfd}@v1`,
      legacyDirtyRawInsert: true,
      expectPinned: true,
    });
  });

  it("R3-2 (P1): resolves NFD-stored Drive filenames (both new writes and pre-existing legacy drive_files rows) across show, cat, and settle with NFC/NFD refs", async () => {
    const homeDir = makeTempDir("meru-v0103-r3-p1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R3DriveNfdOrg",
      policy: "tree",
    });
    const normalRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "normal-nfd",
      name: "Normal NFD Write",
    });
    const legacyRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "legacy-nfd",
      name: "Legacy NFD Row",
    });

    const cafeNfc = "caf\u00e9.md";
    const cafeNfd = "cafe\u0301.md";
    expect(cafeNfc).not.toBe(cafeNfd);
    expect(cafeNfd.normalize("NFC")).toBe(cafeNfc);

    // --- Part A: New write using NFD filename normalizes to canonical NFC ---
    const written = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: normalRealm.id,
      relPath: cafeNfd,
      content: "# Café Menu v1\nSingle-origin espresso.",
      expectedVersion: 0,
    });
    expect(written.meta.relPath).toBe(cafeNfc);
    expect(written.meta.version).toBe(1);

    const normalRefs = [
      `drive://${normalRealm.id}/${cafeNfc}`,
      `drive://${normalRealm.id}/${cafeNfd}`,
      `drive://${normalRealm.id}/${cafeNfc}@v1`,
      `drive://${normalRealm.id}/${cafeNfd}@v1`,
    ];
    for (let i = 0; i < normalRefs.length; i += 1) {
      const ref = normalRefs[i]!;
      const shown = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: normalRealm.id,
        ref,
      });
      expect(shown.refType).toBe("file");
      if (shown.refType !== "file") throw new Error("expected file");
      expect(shown.file.content).toContain("Single-origin espresso.");

      const catted = await engine.sea.cat({
        actor: agentAlpha,
        viewerRealmId: normalRealm.id,
        target: ref,
      });
      expect(catted.kind).toBe("drive");
      if (catted.kind !== "drive") throw new Error("expected drive");
      expect(catted.file.content).toContain("Single-origin espresso.");

      const card = await engine.sea.settle({
        actor: humanAlice,
        viewerRealmId: normalRealm.id,
        layer: "slice_day",
        periodKey: `2026-12-2${i + 1}`,
        narrativeMd: `Normal NFD card ${i} citing ${cafeNfc}`,
        sourceIds: [ref],
      });
      expect(engine.db.getDistillation(card.id)?.sourceIds).toEqual([
        ref.normalize("NFC"),
      ]);
      const cardShown = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: normalRealm.id,
        ref: card.id,
      });
      expect(cardShown.refType).toBe("entry");
    }

    // --- Part B: Pre-existing legacy NFD row in drive_files + on-disk NFD file ---
    const legacyContent = "# Legacy Café Notes\nBrewed on macOS NFD.";
    const legacySha = crypto
      .createHash("sha256")
      .update(legacyContent, "utf8")
      .digest("hex");
    const legacyNow = new Date().toISOString();
    engine.blobs.put(legacyContent);

    // Write physical NFD file + meta directly to disk (simulating pre-v0.10.3 Drive state)
    const legacyFilePath = path.join(
      homeDir,
      "drive",
      "realms",
      legacyRealm.id,
      cafeNfd,
    );
    const legacyMetaPath = path.join(
      homeDir,
      "drive",
      ".meta",
      legacyRealm.id,
      `${cafeNfd}.json`,
    );
    fs.mkdirSync(path.dirname(legacyFilePath), { recursive: true });
    fs.mkdirSync(path.dirname(legacyMetaPath), { recursive: true });
    fs.writeFileSync(legacyFilePath, legacyContent, "utf8");
    fs.writeFileSync(
      legacyMetaPath,
      JSON.stringify(
        {
          version: 1,
          sha256: legacySha,
          updatedBy: "alice",
          updatedAt: legacyNow,
        },
        null,
        2,
      ),
      "utf8",
    );

    // Seed raw NFD row into SQLite drive_files bypassing upsertDriveFileMeta
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    rawDb
      .prepare(
        `INSERT INTO drive_files (realm_id, rel_path, sha256, version, updated_by, updated_at)
         VALUES (?, ?, ?, 1, 'alice', ?)`,
      )
      .run(legacyRealm.id, cafeNfd, legacySha, legacyNow);
    const seededCheck = rawDb
      .prepare(`SELECT rel_path FROM drive_files WHERE realm_id = ?`)
      .get(legacyRealm.id) as { rel_path: string };
    rawDb.close();
    expect(seededCheck.rel_path).toBe(cafeNfd);
    expect(seededCheck.rel_path).not.toBe(cafeNfc);

    // Verify show, cat, and settle ALL succeed with both NFC and NFD (with and without @v1)
    const legacyRefs = [
      `drive://${legacyRealm.id}/${cafeNfc}`,
      `drive://${legacyRealm.id}/${cafeNfd}`,
      `drive://${legacyRealm.id}/${cafeNfc}@v1`,
      `drive://${legacyRealm.id}/${cafeNfd}@v1`,
    ];
    for (let i = 0; i < legacyRefs.length; i += 1) {
      const ref = legacyRefs[i]!;
      const shown = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: legacyRealm.id,
        ref,
      });
      expect(shown.refType).toBe("file");
      if (shown.refType !== "file") throw new Error("expected file");
      expect(shown.file.content).toContain("Brewed on macOS NFD.");

      const catted = await engine.sea.cat({
        actor: agentAlpha,
        viewerRealmId: legacyRealm.id,
        target: ref,
      });
      expect(catted.kind).toBe("drive");
      if (catted.kind !== "drive") throw new Error("expected drive");
      expect(catted.file.content).toContain("Brewed on macOS NFD.");

      const card = await engine.sea.settle({
        actor: humanAlice,
        viewerRealmId: legacyRealm.id,
        layer: "slice_day",
        periodKey: `2026-12-1${i + 1}`,
        narrativeMd: `Legacy NFD card ${i} citing ${cafeNfc}`,
        sourceIds: [ref],
      });
      expect(engine.db.getDistillation(card.id)?.sourceIds).toEqual([
        ref.normalize("NFC"),
      ]);
      const cardShown = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: legacyRealm.id,
        ref: card.id,
      });
      expect(cardShown.refType).toBe("entry");
    }

    // Also verify canonical file:/ ref works for both NFC and NFD against legacy NFD row
    for (const fileRef of [
      `file:/legacy-nfd/${cafeNfc}`,
      `file:/legacy-nfd/${cafeNfd}`,
    ]) {
      const shownFile = await engine.sea.show({
        actor: agentAlpha,
        viewerRealmId: legacyRealm.id,
        ref: fileRef,
      });
      expect(shownFile.refType).toBe("file");
      if (shownFile.refType !== "file") throw new Error("expected file");
      expect(shownFile.file.content).toContain("Brewed on macOS NFD.");
    }

    // rebuild() reports 0 distillation mismatches for cards referencing legacy NFD Drive files
    const rebuilt = await engine.sea.rebuild({ restoreDrive: false });
    expect(rebuilt.distillationMismatches).toEqual([]);

    // Updating the legacy NFD file to v2 upgrades cleanly to a single canonical NFC row (no duplicate rows)
    const upgraded = await engine.ledger.writeDriveFile({
      actor: humanAlice,
      viewerRealmId: legacyRealm.id,
      relPath: cafeNfc,
      content: "# Legacy Café Notes v2\nUpgraded cleanly.",
      expectedVersion: 1,
    });
    expect(upgraded.meta.version).toBe(2);
    expect(upgraded.meta.relPath).toBe(cafeNfc);
    const driveRowsAfter = engine.db.listDriveFilesMeta([legacyRealm.id]);
    expect(driveRowsAfter).toHaveLength(1);
    expect(driveRowsAfter[0]?.relPath).toBe(cafeNfc);
    expect(driveRowsAfter[0]?.version).toBe(2);
  });
});
