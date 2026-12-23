import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInactiveBadgeResolver,
  createMindEngine,
  formatLsMarkdown,
  formatSearchMarkdown,
  isObjectInactive,
  type Actor,
  type MindEngine,
  type MindObject,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

const humanAdmin: Actor = { id: "matthew", kind: "human", role: "admin" };
const agentReader: Actor = { id: "ops-reader", kind: "agent" };

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  args: string[],
  envExtra?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.MERU_MIND_URL;
  delete env.MERU_MIND_TOKEN;
  delete env.MERU_MIND_HOME;
  delete env.MERU_MIND_VIEWER_REALM_ID;
  delete env.MERU_MIND_STRICT_ABOUT;
  delete env.MERU_MIND_DEFAULT_ABOUT;
  if (envExtra) {
    for (const [k, v] of Object.entries(envExtra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  try {
    const res = await execFileAsync(
      process.execPath,
      ["--no-warnings", cliBin, ...args],
      {
        env: env as NodeJS.ProcessEnv,
        timeout: 20_000,
      },
    );
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.10 P0 — Active objects must never emit inactive badges & fast-path stays zero-overhead", () => {
  it("1. Multi-realm (>= 2 readable realms) + tagged records + all active objects: search & ls emit ZERO inactive badges (JSON & Markdown) and trigger 0 alias queries; marking 1 inactive badges ONLY that object", async () => {
    const homeDir = makeTempDir("meru-v0810-multirealm-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "Acme",
      policy: "open",
    });
    const opsRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: humanAdmin,
    });
    const opsSubRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: opsRealm.id,
      slug: "sub",
      name: "Ops Sub",
      actor: humanAdmin,
    });

    // Create active objects across multiple realms (mapObject omits `state`, i.e. state === undefined)
    const apiGateway = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: opsRealm.id,
      targetRealmRef: opsRealm.path,
      kind: "service",
      name: "api-gateway",
    });
    const billingApi = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: opsSubRealm.id,
      targetRealmRef: opsSubRealm.path,
      kind: "service",
      name: "billing-api",
    });
    const legacyGateway = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: opsRealm.id,
      targetRealmRef: opsRealm.path,
      kind: "service",
      name: "legacy-gateway",
    });

    // Confirm SqliteDb representation omits `state` on active objects
    expect(apiGateway.state).toBeUndefined();
    expect(billingApi.state).toBeUndefined();
    expect(legacyGateway.state).toBeUndefined();

    // Record A: linked to active object + tagged (covers sea.ts:3115 multi-realm preloaded path in search & ls)
    const linkedTaggedRec = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: opsRealm.id,
      realmId: opsRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Production rollout protocol for api-gateway",
      payload: {
        body: "Always deploy api-gateway through Cloud Build manual trigger.",
      },
      objectIds: [apiGateway.id],
      resourceTags: ["env:prod", "service:api-gateway"],
      occurredAt: "2026-12-01T10:00:00Z",
    });

    // Record B: unlinked but tagged & mentions active object billing-api
    // (covers sea.ts:1417 because visibleObjects.length === 0 -> preloadedInactiveObjects === undefined -> anyCandidateHasTags === true)
    const unlinkedTaggedRec = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: opsSubRealm.id,
      realmId: opsSubRealm.id,
      kind: "finding",
      title: "UniqueTagOnlyProbe: billing-api latency spike checklist",
      payload: {
        body: "Check billing-api pool saturation before scaling workers.",
      },
      resourceTags: ["service:billing-api", "tier:critical"],
      occurredAt: "2026-12-01T11:00:00Z",
    });

    // Record C: linked to legacy-gateway (currently active; will be flipped to inactive in reverse check)
    const legacyRec = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: opsRealm.id,
      realmId: opsRealm.id,
      kind: "finding",
      title: "Routing note for legacy-gateway and api-gateway",
      payload: {
        body: "Both legacy-gateway and api-gateway handle rollout traffic.",
      },
      objectIds: [legacyGateway.id, apiGateway.id],
      resourceTags: ["env:prod"],
      occurredAt: "2026-12-01T12:00:00Z",
    });

    // Spy on alias-resolution DB methods to prove 0-overhead fast path when all objects are active
    const listAliasesSpy = vi.spyOn(engine.db, "listObjectAliases");
    const countOwnersSpy = vi.spyOn(engine.db, "countVisibleAliasOwners");

    // (a) Multi-realm search hitting linked+tagged records (sea.ts:3115 path)
    const searchAll = await engine.sea.search({
      actor: agentReader,
      viewerRealmId: rootRealm.id,
      query: "rollout",
    });
    expect(searchAll.items.length).toBeGreaterThanOrEqual(2);
    expect(searchAll.items.map((i) => i.id)).toContain(linkedTaggedRec.id);
    expect(searchAll.items.map((i) => i.id)).toContain(legacyRec.id);
    for (const item of searchAll.items) {
      expect(item.inactive).toBeUndefined();
      expect("inactive" in item).toBe(false);
    }
    const searchAllMd = formatSearchMarkdown(searchAll);
    expect(searchAllMd).not.toContain("⚠");
    expect(searchAllMd).not.toContain("inactive");

    // (b) Multi-realm search hitting ONLY unlinked tagged record (sea.ts:1417 path)
    const searchTagPath = await engine.sea.search({
      actor: agentReader,
      viewerRealmId: rootRealm.id,
      query: "UniqueTagOnlyProbe",
    });
    expect(searchTagPath.items).toHaveLength(1);
    expect(searchTagPath.items[0]!.id).toBe(unlinkedTaggedRec.id);
    expect(searchTagPath.items[0]!.inactive).toBeUndefined();
    expect("inactive" in searchTagPath.items[0]!).toBe(false);
    const searchTagMd = formatSearchMarkdown(searchTagPath);
    expect(searchTagMd).not.toContain("⚠");
    expect(searchTagMd).not.toContain("inactive");

    // (c) Multi-realm ls (sea.ts:3115 path via hydrateLsPage)
    const lsOps = await engine.sea.ls({
      actor: agentReader,
      viewerRealmId: rootRealm.id,
      ref: "/ops",
    });
    expect(lsOps.items.length).toBeGreaterThanOrEqual(2);
    for (const item of lsOps.items) {
      expect(item.inactive).toBeUndefined();
      expect("inactive" in item).toBe(false);
    }
    const lsOpsMd = formatLsMarkdown(lsOps);
    expect(lsOpsMd).not.toContain("⚠");
    expect(lsOpsMd).not.toContain("inactive");

    // Fast-path assertion: 0 alias queries when all visible objects are active
    expect(listAliasesSpy).toHaveBeenCalledTimes(0);
    expect(countOwnersSpy).toHaveBeenCalledTimes(0);

    // (c2) CLI Markdown & JSON verification while ALL objects are active
    const cliAllActiveSearchMd = await runCli(["search", "rollout"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliAllActiveSearchMd.exitCode).toBe(0);
    expect(cliAllActiveSearchMd.stdout).not.toContain("⚠");
    expect(cliAllActiveSearchMd.stdout).not.toContain("inactive");

    const cliAllActiveSearchJson = await runCli(["search", "rollout", "--json"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliAllActiveSearchJson.exitCode).toBe(0);
    const parsedAllActiveSearch = JSON.parse(cliAllActiveSearchJson.stdout) as {
      items: Array<{ id: string; inactive?: string[] }>;
    };
    expect(parsedAllActiveSearch.items.length).toBeGreaterThanOrEqual(2);
    for (const item of parsedAllActiveSearch.items) {
      expect(item.inactive).toBeUndefined();
    }

    const cliAllActiveLsMd = await runCli(["ls", "/ops"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliAllActiveLsMd.exitCode).toBe(0);
    expect(cliAllActiveLsMd.stdout).not.toContain("⚠");
    expect(cliAllActiveLsMd.stdout).not.toContain("inactive");

    const cliAllActiveLsJson = await runCli(["ls", "/ops", "--json"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliAllActiveLsJson.exitCode).toBe(0);
    const parsedAllActiveLs = JSON.parse(cliAllActiveLsJson.stdout) as {
      items: Array<{ id: string; inactive?: string[] }>;
    };
    expect(parsedAllActiveLs.items.length).toBeGreaterThanOrEqual(2);
    for (const item of parsedAllActiveLs.items) {
      expect(item.inactive).toBeUndefined();
    }

    // (d) Reverse check: mark ONLY legacy-gateway inactive ("deprecated")
    engine.objects.setObjectState({
      actor: humanAdmin,
      viewerRealmId: opsRealm.id,
      objectId: legacyGateway.id,
      state: "inactive",
      label: "deprecated",
      since: "2026-12-01",
    });

    const searchAfter = await engine.sea.search({
      actor: agentReader,
      viewerRealmId: rootRealm.id,
      query: "rollout",
    });
    const afterLinkedActiveOnly = searchAfter.items.find(
      (i) => i.id === linkedTaggedRec.id,
    );
    const afterLinkedWithLegacy = searchAfter.items.find(
      (i) => i.id === legacyRec.id,
    );
    expect(afterLinkedActiveOnly).toBeDefined();
    expect(afterLinkedActiveOnly!.inactive).toBeUndefined();
    expect(afterLinkedWithLegacy).toBeDefined();
    expect(afterLinkedWithLegacy!.inactive).toEqual([
      "service:legacy-gateway deprecated 2026-12-01",
    ]);

    const searchAfterMd = formatSearchMarkdown(searchAfter);
    expect(searchAfterMd).toContain("⚠ service:legacy-gateway deprecated 2026-12-01");
    expect(searchAfterMd).not.toContain("service:api-gateway inactive");
    expect(searchAfterMd).not.toContain("service:billing-api inactive");

    const lsAfter = await engine.sea.ls({
      actor: agentReader,
      viewerRealmId: rootRealm.id,
      ref: "/ops",
    });
    const lsActiveOnly = lsAfter.items.find((i) => i.id === linkedTaggedRec.id);
    const lsWithLegacy = lsAfter.items.find((i) => i.id === legacyRec.id);
    expect(lsActiveOnly).toBeDefined();
    expect(lsActiveOnly!.inactive).toBeUndefined();
    expect(lsWithLegacy).toBeDefined();
    expect(lsWithLegacy!.inactive).toEqual([
      "service:legacy-gateway deprecated 2026-12-01",
    ]);
    const lsAfterMd = formatLsMarkdown(lsAfter);
    expect(lsAfterMd).toContain("⚠ service:legacy-gateway deprecated 2026-12-01");
    expect(lsAfterMd).not.toContain("service:api-gateway inactive");

    // (e) CLI Markdown & JSON verification on the same multi-realm store
    await engine.close();

    // Reactivate legacy-gateway via a fresh engine? No, verify CLI with 1 inactive object first:
    const cliSearchMd = await runCli(["search", "rollout"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliSearchMd.exitCode).toBe(0);
    expect(cliSearchMd.stdout).toContain("⚠ service:legacy-gateway deprecated 2026-12-01");
    expect(cliSearchMd.stdout).not.toContain("service:api-gateway inactive");

    const cliSearchJson = await runCli(["search", "rollout", "--json"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliSearchJson.exitCode).toBe(0);
    const parsedSearch = JSON.parse(cliSearchJson.stdout) as {
      items: Array<{ id: string; inactive?: string[] }>;
    };
    expect(
      parsedSearch.items.find((i) => i.id === linkedTaggedRec.id)?.inactive,
    ).toBeUndefined();
    expect(
      parsedSearch.items.find((i) => i.id === legacyRec.id)?.inactive,
    ).toEqual(["service:legacy-gateway deprecated 2026-12-01"]);

    const cliLsMd = await runCli(["ls", "/ops"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliLsMd.exitCode).toBe(0);
    expect(cliLsMd.stdout).toContain("⚠ service:legacy-gateway deprecated 2026-12-01");
    expect(cliLsMd.stdout).not.toContain("service:api-gateway inactive");

    const cliLsJson = await runCli(["ls", "/ops", "--json"], {
      MERU_MIND_HOME: homeDir,
    });
    expect(cliLsJson.exitCode).toBe(0);
    const parsedLs = JSON.parse(cliLsJson.stdout) as {
      items: Array<{ id: string; inactive?: string[] }>;
    };
    expect(
      parsedLs.items.find((i) => i.id === linkedTaggedRec.id)?.inactive,
    ).toBeUndefined();
    expect(
      parsedLs.items.find((i) => i.id === legacyRec.id)?.inactive,
    ).toEqual(["service:legacy-gateway deprecated 2026-12-01"]);
  });

  it("2. Single-realm unlinked + tagged record (sea.ts:1417 path where effectivePreloadedInactive === undefined & anyCandidateHasTags === true): search emits ZERO inactive badges and 0 alias queries", async () => {
    const homeDir = makeTempDir("meru-v0810-singlerealm-tag-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "SoloOrg",
      policy: "open",
    });
    const workerObj = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      realmId: rootRealm.id,
      kind: "service",
      name: "queue-worker",
    });
    expect(workerObj.state).toBeUndefined();

    // Unlinked + resourceTags -> enters tagCandidateIds -> anyCandidateHasTags === true -> sea.ts:1417!
    await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      realmId: rootRealm.id,
      kind: "finding",
      title: "SoloTagPathProbe: queue-worker retry limit",
      payload: { body: "queue-worker retries capped at 3." },
      resourceTags: ["service:queue-worker"],
      occurredAt: "2026-12-01T10:00:00Z",
    });

    const listAliasesSpy = vi.spyOn(engine.db, "listObjectAliases");
    const countOwnersSpy = vi.spyOn(engine.db, "countVisibleAliasOwners");

    const res = await engine.sea.search({
      actor: agentReader,
      viewerRealmId: rootRealm.id,
      query: "SoloTagPathProbe",
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.inactive).toBeUndefined();
    expect("inactive" in res.items[0]!).toBe(false);
    const md = formatSearchMarkdown(res);
    expect(md).not.toContain("⚠");
    expect(md).not.toContain("inactive");
    expect(listAliasesSpy).toHaveBeenCalledTimes(0);
    expect(countOwnersSpy).toHaveBeenCalledTimes(0);
  });

  it("3. createInactiveBadgeResolver choke-point filters preloadedInactiveObjects: all-active returns null (0 alias queries); mixed resolves ONLY inactive", async () => {
    const homeDir = makeTempDir("meru-v0810-resolver-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ResolverOrg",
      policy: "open",
    });
    const activeUndefined = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      realmId: rootRealm.id,
      kind: "service",
      name: "edge-proxy",
    });
    const activeExplicit: MindObject = {
      ...engine.objects.createObject({
        actor: humanAdmin,
        viewerRealmId: rootRealm.id,
        realmId: rootRealm.id,
        kind: "service",
        name: "auth-service",
      }),
      state: "active",
    };
    const retiredRaw = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      realmId: rootRealm.id,
      kind: "service",
      name: "old-vault",
    });
    const retired = engine.objects.setObjectState({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      objectId: retiredRaw.id,
      state: "inactive",
      label: "sunset",
    }).object;

    expect(activeUndefined.state).toBeUndefined();
    expect(activeExplicit.state).toBe("active");
    expect(retired.state).toBe("inactive");

    const listAliasesSpy = vi.spyOn(engine.db, "listObjectAliases");
    const countOwnersSpy = vi.spyOn(engine.db, "countVisibleAliasOwners");

    // All-active preloaded array (both undefined and explicit "active") MUST return null with 0 DB alias calls
    const resolverActiveOnly = createInactiveBadgeResolver(
      engine.db,
      org.id,
      [rootRealm.id],
      [activeUndefined, activeExplicit],
    );
    expect(resolverActiveOnly).toBeNull();
    expect(listAliasesSpy).toHaveBeenCalledTimes(0);
    expect(countOwnersSpy).toHaveBeenCalledTimes(0);

    // Mixed preloaded array MUST resolve ONLY the inactive object
    const resolverMixed = createInactiveBadgeResolver(
      engine.db,
      org.id,
      [rootRealm.id],
      [activeUndefined, activeExplicit, retired],
    );
    expect(resolverMixed).not.toBeNull();
    const badges = resolverMixed!.resolveForItem({
      itemId: "rec_test",
      linkedObjectIds: [activeUndefined.id, activeExplicit.id, retired.id],
      text: "edge-proxy auth-service old-vault",
    });
    expect(badges).toEqual(["service:old-vault sunset"]);
  });

  it("4. isObjectInactive unit semantics: undefined -> false, active -> false, inactive -> true", () => {
    expect(isObjectInactive(undefined)).toBe(false);
    expect(isObjectInactive(null)).toBe(false);
    expect(isObjectInactive({})).toBe(false);
    expect(isObjectInactive({ state: undefined })).toBe(false);
    expect(isObjectInactive({ state: "active" })).toBe(false);
    expect(isObjectInactive({ state: "inactive" })).toBe(true);
  });

  it("5. Source-scan CI regression guard: zero bare .state ===/!== active/inactive checks outside allowed definition/validation files", () => {
    const srcRoot = path.resolve(import.meta.dirname, "../src");
    const tsFiles = collectTsFiles(srcRoot);
    expect(tsFiles.length).toBeGreaterThan(10);

    const bareStateCmpRe = /(?:\?\.|\.)state\s*(?:!==|===)\s*["'](?:active|inactive)["']/;
    const paramsStateOnlyRe = /\bparams\.state\s*(?:!==|===)\s*["'](?:active|inactive)["']/g;

    const violations: string[] = [];
    for (const filePath of tsFiles) {
      const rel = path.relative(path.resolve(import.meta.dirname, ".."), filePath);
      // Excluded: storage representation definition, predicate definition, generated UI bundle
      if (
        rel === "src/adapters/sqlite-db.ts" ||
        rel === "src/types.ts" ||
        rel.endsWith(".generated.ts")
      ) {
        continue;
      }

      const content = fs.readFileSync(filePath, "utf8");
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!bareStateCmpRe.test(line)) continue;
        // In src/engine/objects.ts, allow input parameter validation (`params.state`) only
        if (rel === "src/engine/objects.ts") {
          const stripped = line.replace(paramsStateOnlyRe, "");
          if (!bareStateCmpRe.test(stripped)) continue;
        }
        violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }

    expect(
      violations,
      `Found bare object .state comparisons in src/**/*.ts — use isObjectInactive() from src/types.ts instead:\n${violations.join("\n")}`,
    ).toEqual([]);
  });
});
