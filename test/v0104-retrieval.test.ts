import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMindEngine,
  type Actor,
  type MindEngine,
} from "../src/index.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const HUMAN_ADMIN: Actor = { kind: "human", id: "matthew", role: "admin" };
const AGENT_USER: Actor = { kind: "agent", id: "agent-v0104-tester" };

afterEach(async () => {
  while (openEngines.length > 0) {
    try {
      await openEngines.pop()!.close();
    } catch {
      // ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("v0.10.4 Track 2: P0 Object-Link Recall vs Scoring Decoupling", () => {
  it("moves oldest bound record beyond newest-200 cap (`billing-center 南京 提交`, 206 bound, 421 FTS hits) to #1 without double-calling listObjectIdsByEntryIds", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p0-repro-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P0ObjectOrg",
      policy: "tree",
    });

    const svc = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "billing-center",
    });

    // Oldest bound record (#206 by recency): body contains `南京` + `提交`, NO text mention of `billing-center`!
    const target = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "历史审计基线核对",
      payload: { body: "南京 环境 提交 记录已全部核对完毕。" },
      objectIds: [svc.id],
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    // 205 newer bound records: each matches `南京` only (so 2/3 concepts with object link)
    for (let i = 0; i < 205; i += 1) {
      const m = String(2 + Math.floor(i / 28)).padStart(2, "0");
      const d = String(1 + (i % 28)).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `日常巡检记录 ${i}`,
        payload: { body: `南京 节点巡检正常 ${i}` },
        objectIds: [svc.id],
        occurredAt: `2026-${m}-${d}T08:00:00.000Z`,
      });
    }

    // 215 newer UNBOUND records: each matches BOTH `南京` and `提交` (same 2/3 concepts as uncredited target, newer timestamps)
    for (let i = 0; i < 215; i += 1) {
      const m = String(10 + Math.floor(i / 110)).padStart(2, "0");
      const d = String(1 + (i % 28)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `通用流水更新 ${i}`,
        payload: { body: `南京 常规 提交 状态记录 ${i}` },
        occurredAt: `2026-${m}-${d}T12:00:${sec}.000Z`,
      });
    }

    // Default v0.10.4 P0: target receives object-link credit beyond newest-200 cap -> #1,
    // and listObjectIdsByEntryIds is called ONCE (preloaded map reused by Step B).
    const listObjSpy = vi.spyOn(engine.db, "listObjectIdsByEntryIds");
    const resFixed = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "billing-center 南京 提交",
      limit: 200,
    });
    expect(resFixed.totalMatched).toBe(421);
    expect(resFixed.items[0]!.id).toBe(target.id);
    expect(resFixed.resultsCapped).toBe(true);
    const bcMatched = resFixed.matchedTerms?.find(
      (m) => m.term.toLowerCase() === "billing-center",
    );
    expect(bcMatched?.atLeast).toBe(true);
    expect(listObjSpy).toHaveBeenCalledTimes(1);
    listObjSpy.mockRestore();

    // Also applies cleanly in `--sort recent` mode
    const resRecent = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "billing-center 南京 提交",
      sort: "recent",
      limit: 200,
    });
    expect(resRecent.resultsCapped).toBe(true);
    expect(resRecent.items.length).toBeGreaterThan(0);
  });

  it("never grants object-link scoring credit for ambiguous aliases shared by two visible objects", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p0-ambig-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P0AmbigOrg",
      policy: "tree",
    });

    const svcA = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "pay-cn",
      aliases: ["收银台"],
    });
    engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "pay-global",
      aliases: ["收银台"],
    });

    const boundOnly = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "南京基线排查",
      payload: { body: "南京 节点核对完成。" },
      objectIds: [svcA.id],
      occurredAt: "2026-01-01T00:00:00.000Z",
    });
    const textMatch = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "收银台南京排查",
      payload: { body: "收银台 南京 节点核对完成。" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "收银台 南京",
      limit: 10,
    });
    expect(res.aliasHints?.some((h) => h.ambiguous)).toBe(true);
    expect(res.items[0]!.id).toBe(textMatch.id);
    // boundOnly only matches `南京` (never gets credit for ambiguous `收银台`), so its score is strictly lower
    const boundItem = res.items.find((it) => it.id === boundOnly.id);
    expect(boundItem).toBeDefined();
    expect(boundItem!.score).toBeLessThan(res.items[0]!.score);
  });
});

describe("v0.10.4 Track 2: P1a 2-Round Actual-Unique-ID Rare-Term Budget Recovery", () => {
  it("recovers overlapping 4 x df=26 budget in Round 2 to rescue `高危` (df=27)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1a-overlap-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1aOverlapOrg",
      policy: "tree",
    });

    // Oldest target: matches `高危` + `生产`
    const target = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "历史审计记录",
      payload: { body: "生产 存在 高危 接口暴露需要立即处理。" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    // 26 more docs with `高危` (total df(高危) = 27)
    for (let i = 0; i < 26; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `风控记录 ${i}`,
        payload: { body: `普通 高危 风险排查项 ${i}` },
        occurredAt: `2026-01-${String(2 + (i % 27)).padStart(2, "0")}T01:00:00.000Z`,
      });
    }

    // 26 docs containing ALL 4 clean rare bigrams (`赤橙`, `黄绿`, `青蓝`, `紫白`) -> sum(df)=104, unique=26!
    for (let i = 0; i < 26; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `标签批次 ${i}`,
        payload: { body: `赤橙 黄绿 青蓝 紫白 巡检样本 ${i}` },
        occurredAt: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T01:00:00.000Z`,
      });
    }

    // 550 newer noise docs matching `生产` (forces 500-row FTS truncation)
    for (let i = 0; i < 550; i += 1) {
      const m = String(6 + Math.floor(i / 100)).padStart(2, "0");
      const d = String(1 + (i % 28)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `常规日报 ${i}`,
        payload: { body: `生产 日常状态正常 ${i}` },
        occurredAt: `2026-${m}-${d}T10:00:${sec}.000Z`,
      });
    }

    const ftsSpy = vi.spyOn(engine.db, "searchFtsUnified");
    const resR = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "生产 赤橙 黄绿 青蓝 紫白 高危",
      limit: 50,
    });
    // Round 2 recovered remaining unique budget (128 - 26 = 102) and pulled `高危`!
    const round2Call = ftsSpy.mock.calls.find(
      ([args]) =>
        args.perBucketLimit === 102 && args.ftsExpression.includes("高危"),
    );
    expect(round2Call).toBeDefined();
    expect(resR.items.some((it) => it.id === target.id)).toBe(true);
    ftsSpy.mockRestore();
  });

  it("rescues seam-flagged rare term `补账` (df=2) in Round 2 while keeping seam penalty in JS ranking", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1a-seam-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1aSeamOrg",
      policy: "tree",
    });

    // Target (oldest): body contains `补账` (df=2) + `生产`
    const target = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "历史工单记录",
      payload: { body: "生产 异常已完成 补账 处理。" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "另一条记录",
      payload: { body: "手工 补账 说明。" },
      occurredAt: "2026-01-02T00:00:00.000Z",
    });

    // 12 docs with `单补` and 12 docs with `账生` so `补账` (df=2) is seam-flagged
    for (let i = 0; i < 12; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `邻词样本A ${i}`,
        payload: { body: `单补 校验样本 ${i}` },
        occurredAt: `2026-02-${String(1 + i).padStart(2, "0")}T00:00:00.000Z`,
      });
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `邻词样本B ${i}`,
        payload: { body: `账生 校验样本 ${i}` },
        occurredAt: `2026-03-${String(1 + i).padStart(2, "0")}T00:00:00.000Z`,
      });
    }

    // 550 newer noise docs matching `生产`
    for (let i = 0; i < 550; i += 1) {
      const m = String(6 + Math.floor(i / 100)).padStart(2, "0");
      const d = String(1 + (i % 28)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `常规日报 ${i}`,
        payload: { body: `生产 巡检正常 ${i}` },
        occurredAt: `2026-${m}-${d}T10:00:${sec}.000Z`,
      });
    }

    const ftsSpy = vi.spyOn(engine.db, "searchFtsUnified");
    const resR = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "订单补账生产",
      limit: 50,
    });
    expect(
      ftsSpy.mock.calls.some(
        ([args]) =>
          (args.perBucketLimit ?? 0) < 128 &&
          args.ftsExpression.includes("补账"),
      ),
    ).toBe(true);
    expect(resR.items.some((it) => it.id === target.id)).toBe(true);
    ftsSpy.mockRestore();
  });

  it("enforces strict global <= 128 unique rare-ID cap shared across non-CJK (A1) and CJK (B)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-p1a-globalcap-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1aGlobalCapOrg",
      policy: "tree",
    });

    // 3 disjoint non-CJK rare terms (3 x 30 = 90 docs)
    for (const tok of ["alpha01", "beta02", "gamma03"]) {
      for (let i = 0; i < 30; i += 1) {
        await engine.ledger.appendRecord({
          actor: HUMAN_ADMIN,
          viewerRealmId: rootRealm.id,
          kind: "finding",
          title: `doc ${tok} ${i}`,
          payload: { body: `payload ${tok} item ${i}` },
          occurredAt: `2026-01-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
        });
      }
    }
    // 3 disjoint CJK rare terms (3 x 30 = 90 docs) + 1 tiny df=5 term (`紫白`)
    for (const bg of ["赤橙", "黄绿", "青蓝"]) {
      for (let i = 0; i < 30; i += 1) {
        await engine.ledger.appendRecord({
          actor: HUMAN_ADMIN,
          viewerRealmId: rootRealm.id,
          kind: "finding",
          title: `中文记录 ${bg} ${i}`,
          payload: { body: `内容包含 ${bg} 数据 ${i}` },
          occurredAt: `2026-02-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
        });
      }
    }
    for (let i = 0; i < 5; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `微小稀有 ${i}`,
        payload: { body: `包含 紫白 标记 ${i}` },
        occurredAt: `2026-02-28T00:0${i}:00.000Z`,
      });
    }
    // 550 newer noise docs matching `production`
    for (let i = 0; i < 550; i += 1) {
      const m = String(6 + Math.floor(i / 100)).padStart(2, "0");
      const d = String(1 + (i % 28)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `noise ${i}`,
        payload: { body: `production heartbeat ok ${i}` },
        occurredAt: `2026-${m}-${d}T10:00:${sec}.000Z`,
      });
    }

    const origSearchFts = engine.db.searchFtsUnified.bind(engine.db);
    const rareFetchedIds = new Set<string>();
    const ftsSpy = vi
      .spyOn(engine.db, "searchFtsUnified")
      .mockImplementation((args) => {
        const out = origSearchFts(args);
        if (
          (args.perBucketLimit ?? 0) <= 128 &&
          !args.ftsExpression.includes("{title}") &&
          !args.ftsExpression.includes(" AND ")
        ) {
          for (const row of out.rows) rareFetchedIds.add(row.itemId);
        }
        return out;
      });

    await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "production alpha01 beta02 gamma03 赤橙 黄绿 青蓝 紫白",
      limit: 10,
    });
    // Strict global <= 128 unique IDs across Round 1 + Round 2: 5 (紫白) + 4 x 30 = 125 <= 128
    expect(rareFetchedIds.size).toBeLessThanOrEqual(128);
    expect(rareFetchedIds.size).toBe(125);
    ftsSpy.mockRestore();
  });
});

describe("v0.10.4 Track 2: Pass D Retention & Hidden-Realm Zero-Diff Isolation", () => {
  it("retains uncapped Pass D single-term recall when broadest FTS pass is truncated", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0104-passd-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "PassDRetainOrg",
      policy: "tree",
    });

    // 40 `沙箱` + 50 `南京` + 60 `缓存` = 150 <= 500 (Pass D uncapped!)
    const oldSingleA = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "历史沙箱单条记录",
      payload: { body: "旧环境 沙箱 隔离说明。" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });
    for (let i = 0; i < 39; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `记录A ${i}`,
        payload: { body: `普通 沙箱 配置 ${i}` },
        occurredAt: `2026-02-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
      });
    }
    for (let i = 0; i < 50; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `记录B ${i}`,
        payload: { body: `普通 南京 机房 ${i}` },
        occurredAt: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
      });
    }
    for (let i = 0; i < 60; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `记录C ${i}`,
        payload: { body: `普通 缓存 集群 ${i}` },
        occurredAt: `2026-04-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
      });
    }
    // 550 newer `登录` noise docs so broadest Pass 1 is truncated
    for (let i = 0; i < 550; i += 1) {
      const m = String(6 + Math.floor(i / 100)).padStart(2, "0");
      const d = String(1 + (i % 28)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `高频噪声 ${i}`,
        payload: { body: `用户 登录 成功 ${i}` },
        occurredAt: `2026-${m}-${d}T10:00:${sec}.000Z`,
      });
    }

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "沙箱南京缓存登录",
      limit: 200,
    });
    expect(res.items.some((it) => it.id === oldSingleA.id)).toBe(true);
  });

  it("maintains strict zero-diff hidden-realm differential isolation across P0 and P1a (relevance & recent)", async () => {
    const buildOrg = async (withHiddenSibling: boolean) => {
      const engine = await createMindEngine({
        homeDir: makeTempDir("meru-v0104-diff-"),
        enableVector: false,
      });
      openEngines.push(engine);
      const { org, rootRealm } = engine.ledger.createOrg({
        name: "DiffIsolationOrg",
        policy: "tree",
      });
      const alpha = engine.ledger.createRealm({
        actor: HUMAN_ADMIN,
        orgId: org.id,
        parentId: rootRealm.id,
        slug: "alpha",
        name: "Alpha",
      });
      const svcAlpha = engine.objects.createObject({
        actor: HUMAN_ADMIN,
        viewerRealmId: alpha.id,
        kind: "service",
        name: "alpha-gw",
        aliases: ["网关"],
      });

      // Deterministic visible corpus in /alpha
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: alpha.id,
        kind: "finding",
        title: "网关南京缓存基线",
        payload: { body: "沙箱 南京 缓存 异常基线排查完成。" },
        objectIds: [svcAlpha.id],
        occurredAt: "2026-01-05T00:00:00.000Z",
      });
      for (let i = 0; i < 45; i += 1) {
        await engine.ledger.appendRecord({
          actor: HUMAN_ADMIN,
          viewerRealmId: alpha.id,
          kind: "finding",
          title: `可见记录 ${i}`,
          payload: {
            body:
              i % 3 === 0
                ? `沙箱 记录 ${i}`
                : i % 3 === 1
                  ? `南京 记录 ${i}`
                  : `缓存 记录 ${i}`,
          },
          objectIds: i < 20 ? [svcAlpha.id] : [],
          occurredAt: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T00:00:00.000Z`,
        });
      }

      if (withHiddenSibling) {
        const secretBeta = engine.ledger.createRealm({
          actor: HUMAN_ADMIN,
          orgId: org.id,
          parentId: rootRealm.id,
          slug: "secret-beta",
          name: "Secret Beta",
        });
        // Conflicting alias object in hidden sibling realm (must NEVER trigger ambiguity or affect alpha!)
        const hiddenSvc = engine.objects.createObject({
          actor: HUMAN_ADMIN,
          viewerRealmId: secretBeta.id,
          kind: "service",
          name: "beta-gw",
          aliases: ["网关"],
        });
        // 550 hidden sibling records hitting EVERY query term (must NEVER affect alpha DF, capping, rare packing, or ranks!)
        for (let i = 0; i < 550; i += 1) {
          const m = String(6 + Math.floor(i / 100)).padStart(2, "0");
          const d = String(1 + (i % 28)).padStart(2, "0");
          const sec = String(i % 60).padStart(2, "0");
          await engine.ledger.appendRecord({
            actor: HUMAN_ADMIN,
            viewerRealmId: secretBeta.id,
            kind: "finding",
            title: `隐藏机密 ${i}`,
            payload: { body: `网关 alpha-gw 沙箱 南京 缓存 绝密数据 ${i}` },
            objectIds: [hiddenSvc.id],
            occurredAt: `2026-${m}-${d}T12:00:${sec}.000Z`,
          });
        }
      }

      return { engine, alphaId: alpha.id };
    };

    const envClean = await buildOrg(false);
    const envWithHidden = await buildOrg(true);

    const normalizeRes = (
      res: Awaited<ReturnType<MindEngine["sea"]["search"]>>,
    ) => ({
      items: res.items.map((it) => ({
        title: it.title,
        score: it.score,
        matchedBy: it.matchedBy,
        snippet: it.snippet,
        objectRefs: (it.objectRefs ?? []).map((o) => ({
          kind: o.kind,
          name: o.name,
          realmPath: o.realmPath,
          ref: o.ref,
        })),
      })),
      totalMatched: res.totalMatched,
      resultsCapped: Boolean(res.resultsCapped),
      matchedTerms: res.matchedTerms ?? [],
      absentTerms: res.absentTerms ?? [],
      aliasHints: (res.aliasHints ?? []).map((h) =>
        h.ambiguous
          ? { ambiguous: true, alias: h.alias, candidates: h.candidates }
          : {
              ambiguous: false,
              alias: h.alias,
              objectRef: h.objectRef,
              canonicalName: h.canonicalName,
            },
      ),
      hasNextCursor: Boolean(res.nextCursor),
    });

    for (const sort of ["relevance", "recent"] as const) {
      const q = "网关 沙箱 南京 缓存";
      const r1 = await envClean.engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: envClean.alphaId,
        query: q,
        sort,
        limit: 10,
      });
      const r2 = await envWithHidden.engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: envWithHidden.alphaId,
        query: q,
        sort,
        limit: 10,
      });
      expect(normalizeRes(r2), `sort=${sort}`).toEqual(normalizeRes(r1));
    }
  });
});
