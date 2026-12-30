import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  parseSearchQuery,
  type Actor,
  type EmbedderPort,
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
const AGENT_USER: Actor = { kind: "agent", id: "agent-p1-tester" };

class ConstantUnitEmbedder implements EmbedderPort {
  readonly dimensions = 4;
  readonly configured = true;
  readonly modelId = "test-const-4d";

  async embed(_text: string): Promise<Float32Array | null> {
    return new Float32Array([0.5, 0.5, 0.5, 0.5]);
  }
}

afterEach(() => {
  while (openEngines.length > 0) {
    try {
      openEngines.pop()!.close();
    } catch {
      // ignore close errors during cleanup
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

describe("v0.10.3 Commit 2 (P1): Retrieval Precision Fixes & Canonical Name Bridging", () => {
  it("P1-1a (Exp A): contiguous CJK query without spaces (`账单容量水位`) rescues old exact match behind 505 newer `容量` rows as #1", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-expa-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1ExpAOrg",
      policy: "tree",
    });

    const oldTarget = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "账单容量水位",
      payload: { body: "历史基线：账单容量水位达到 85% 须提前扩容。" },
      occurredAt: "2026-01-05T08:00:00.000Z",
    });

    for (let i = 0; i < 505; i += 1) {
      const day = String(1 + (i % 28)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `日常容量巡检记录 ${i}`,
        payload: { body: `普通磁盘容量巡检结果正常 ${i}` },
        occurredAt: `2026-10-${day}T10:00:${sec}.000Z`,
      });
    }

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "账单容量水位",
      limit: 10,
    });
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items[0]!.id).toBe(oldTarget.id);
    expect(res.resultsCapped).toBe(true);
  });

  it("P1-1b (Exp B): rare non-CJK term (`alpha` df=1) survives 500 `beta` + 600 `gamma` rows and ranks cleanly", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-expb-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1ExpBOrg",
      policy: "tree",
    });

    const alphaTarget = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Legacy alpha incident report",
      payload: { body: "Root cause in alpha service verified." },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    for (let i = 0; i < 500; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Routine beta note ${i}`,
        payload: { body: `Standard beta checkpoint ${i}` },
        occurredAt: "2026-11-01T00:00:00.000Z",
      });
    }
    for (let i = 0; i < 600; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Routine gamma note ${i}`,
        payload: { body: `Standard gamma checkpoint ${i}` },
        occurredAt: "2026-11-15T00:00:00.000Z",
      });
    }

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "alpha beta gamma",
      limit: 10,
    });
    expect(res.items[0]!.id).toBe(alphaTarget.id);
    expect(res.resultsCapped).toBe(true);
  });

  it("P1-1c (Spoken-CJK-hijack + selective intersection & entity title): low-df spoken seam bigrams & 505 newer rows NEVER starve `Superset`/`nicky_ye`, `OAuth`/`client`, or `Monta`", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-hijack-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1HijackOrg",
      policy: "tree",
    });

    // Target 1: old Superset + nicky_ye record (df=1 each)
    const supersetTarget = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "SLA-81 Nicky 补充确认：Superset 配 nicky_ye 系历史数分需求（非泄露），换号前须对齐全量只读权限",
      payload: {
        body: "广告数据平台的 Superset 使用 nicky_ye 连接只读库，换只读账号前需确认权限清单。",
      },
      occurredAt: "2026-01-10T08:00:00.000Z",
    });

    // Target 2: old OAuth + client record where both OAuth and client have df > 32
    const oauthTarget = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "东京生产 AlloyDB OAuth 四表对账快照",
      payload: { body: "东京生产 OAuth 动态注册 15 万个 client 均归属公共组。" },
      occurredAt: "2026-01-12T08:00:00.000Z",
    });

    // Target 3: old Monta title record where Monta has df > 32 (50 newer Monta body-only docs)
    const montaTarget = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Monta Prod 迁出零中断域名切法",
      payload: { body: "Monta 正式域名迁移云账号不会中断。" },
      occurredAt: "2026-01-15T08:00:00.000Z",
    });

    // 6 low-df (df=1) spoken seam distractors that previously hijacked all 4 rare-term slots
    const seamDistractors = [
      "老系统库算统计脚本",
      "批处理号连测试机",
      "异常算泄排查草稿",
      "变更前要检查表格",
      "运维要先核对日志",
      "切换号前备份配置",
    ];
    for (let i = 0; i < seamDistractors.length; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `噪音记录 ${i} ${seamDistractors[i]!}`,
        payload: { body: `无关杂项 ${seamDistractors[i]!}` },
        occurredAt: "2026-11-20T00:00:00.000Z",
      });
    }

    // 40 newer OAuth-only & 40 newer client-only & 45 newer Monta-body-only docs (pushing df > 32)
    for (let i = 0; i < 40; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `日常鉴权日志 ${i}`,
        payload: { body: `OAuth token 刷新统计 ${i}` },
        occurredAt: "2026-11-21T00:00:00.000Z",
      });
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `客户端连接统计 ${i}`,
        payload: { body: `grpc client 活跃连接 ${i}` },
        occurredAt: "2026-11-22T00:00:00.000Z",
      });
    }
    for (let i = 0; i < 45; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `普通账号状态巡检 ${i}`,
        payload: { body: `例行回显 Monta 节点状态正常 ${i}` },
        occurredAt: "2026-11-23T00:00:00.000Z",
      });
    }

    // 505 newer ubiquitous filler rows matching common CJK terms across all 3 queries
    for (let i = 0; i < 505; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `日常确认数据账号生产域名巡检 ${i}`,
        payload: {
          body: `广告数据平台账号确认，东京生产动态注册，正式域名云账号状态正常 ${i}`,
        },
        occurredAt: "2026-12-01T00:00:00.000Z",
      });
    }

    const resSuperset = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query:
        "广告数据平台的Superset用nicky_ye账号连库算泄露吗？换只读账号前要先确认啥？",
      limit: 10,
    });
    const idxSuperset = resSuperset.items.findIndex(
      (i) => i.id === supersetTarget.id,
    );
    expect(idxSuperset).toBeGreaterThanOrEqual(0);
    expect(idxSuperset).toBeLessThan(3);

    const resOauth = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "东京生产的OAuth现在一共几个client？动态注册的那15万个都挂在哪个下面？",
      limit: 10,
    });
    const idxOauth = resOauth.items.findIndex((i) => i.id === oauthTarget.id);
    expect(idxOauth).toBeGreaterThanOrEqual(0);
    expect(idxOauth).toBeLessThan(5);

    const resMonta = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query:
        "Monta那个正式域名要挪到另一个云账号,到底会不会断一阵啊,现在还能不能接着往下搞",
      limit: 10,
    });
    const idxMonta = resMonta.items.findIndex((i) => i.id === montaTarget.id);
    expect(idxMonta).toBeGreaterThanOrEqual(0);
    expect(idxMonta).toBeLessThan(5);
  });

  it("P1-1d (Common-bigram combo): `账单容量水位` where ALL 5 bigrams have df > 500 is rescued as #1 via contiguous CJK title-phrase protection", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-titlephrase-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1TitlePhraseOrg",
      policy: "tree",
    });

    const oldComboTarget = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "账单容量水位告警基线",
      payload: { body: "账单容量水位历史阈值复盘。" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    // 520 newer rows where EVERY single bigram (账单, 单容, 容量, 量水, 水位) has df = 521 > 500,
    // separated by punctuation so none contains the contiguous phrase `账单容量水位`.
    for (let i = 0; i < 520; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `常规监控汇总 ${i}`,
        payload: {
          body: `分项统计：账单；单容；容量；量水；水位。编号 ${i}`,
        },
        occurredAt: "2026-12-01T00:00:00.000Z",
      });
    }

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "账单容量水位",
      limit: 10,
    });
    expect(res.items[0]!.id).toBe(oldComboTarget.id);
    expect(res.resultsCapped).toBe(true);
  });

  it("P1-2 (Exp C): 501 FTS hits + 1 alias-only hit keeps `resultsCapped === true` with honest `candidateBound === 502` (never masked by alias padding)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-expc-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1ExpCOrg",
      policy: "tree",
    });

    const svc = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "cap-guard-svc",
      aliases: ["卡点服务"],
    });

    // 1 pure alias-only linked record (NO mention of `卡点服务` or `cap-guard-svc` in text!)
    const aliasOnlyRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "隐式绑定运维记录",
      payload: { body: "纯对象关联内容，正文不含服务别名。" },
      objectIds: [svc.id],
      occurredAt: "2026-12-20T00:00:00.000Z",
    });

    // Seed 500 FTS hits first -> uncapped (500 FTS + 1 alias-only = 501 walkable, 0 unretrieved)
    for (let i = 0; i < 500; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `卡点服务日志 ${i}`,
        payload: { body: `卡点服务日常记录 ${i}` },
        occurredAt: "2026-11-01T00:00:00.000Z",
      });
    }

    const uncappedRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "卡点服务",
      limit: 5,
    });
    expect(uncappedRes.totalMatched).toBe(501);
    expect(uncappedRes.resultsCapped).toBeUndefined();

    // Add 501st FTS hit -> 1 FTS hit is now unretrieved behind the 500 cap!
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "卡点服务日志 500",
      payload: { body: "卡点服务第 501 条记录" },
      occurredAt: "2026-10-01T00:00:00.000Z",
    });

    const cappedRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "卡点服务",
      limit: 200,
    });
    expect(cappedRes.totalMatched).toBe(501);
    expect(cappedRes.resultsCapped).toBe(true);
    expect(cappedRes.walkableCount).toBe(501);
    expect(cappedRes.candidateBound).toBe(502);
    // Walk remaining pages to verify all 501 walkable matches (including the 1 alias-only entry)
    const walkedIds = new Set<string>(cappedRes.items.map((i) => i.id));
    let capCursor = cappedRes.nextCursor ?? undefined;
    while (capCursor) {
      const nextPage = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "卡点服务",
        limit: 200,
        cursor: capCursor,
      });
      expect(nextPage.resultsCapped).toBe(true);
      expect(nextPage.candidateBound).toBe(502);
      for (const it of nextPage.items) walkedIds.add(it.id);
      capCursor = nextPage.nextCursor ?? undefined;
    }
    expect(walkedIds.size).toBe(501);
    expect(walkedIds.has(aliasOnlyRec.id)).toBe(true);
  });

  it("P1-3 (Negation `没有`): `没有回滚` ranks `服务没有回滚` ahead of newer `服务已经回滚`, while `有没有回滚` still masks the question modal", async () => {
    const pNeg = parseSearchQuery("没有回滚");
    expect(pNeg.concepts).toHaveLength(1);
    expect(pNeg.concepts[0]!.terms).toContain("没有");
    expect(pNeg.concepts[0]!.terms).toContain("回滚");

    const pModal = parseSearchQuery("有没有回滚");
    expect(pModal.concepts).toHaveLength(1);
    expect(pModal.concepts[0]!.terms).toEqual(["回滚"]);

    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-negation-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1NegationOrg",
      policy: "tree",
    });

    const notRolledBack = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "发布状态确认：服务没有回滚",
      payload: { body: "生产核查结论：服务没有回滚，继续保持新版本观察。" },
      occurredAt: "2026-12-01T00:00:00.000Z",
    });
    const alreadyRolledBack = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "发布状态确认：服务已经回滚",
      payload: { body: "生产核查结论：服务已经回滚到旧镜像。" },
      occurredAt: "2026-12-20T00:00:00.000Z", // newer!
    });

    const negRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "没有回滚",
      limit: 10,
    });
    expect(negRes.items.map((i) => i.id)).toEqual([
      notRolledBack.id,
      alreadyRolledBack.id,
    ]);
    expect(negRes.items[0]!.score).toBeGreaterThan(negRes.items[1]!.score);

    const modalRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "有没有回滚",
      limit: 10,
    });
    expect(modalRes.items.map((i) => i.id)).toEqual([
      alreadyRolledBack.id,
      notRolledBack.id,
    ]);
    expect(modalRes.absentTerms ?? []).not.toContain("有没有");
  });

  it("P1-4 (CJK seam df=0 cleanup): excludes internal df=0 seam bigrams from scoring dilution while keeping genuinely absent terms honest and reverse-order decoys below forward compounds", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-seam-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1SeamOrg",
      policy: "tree",
    });

    // Docs containing `记得`, `缓存`, `还能`, `几天` separately -> seams `得缓` and `存还` have df=0!
    const target = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "缓存容量评估",
      payload: { body: "当前缓存容量紧张，预计还能支撑几天后必须扩容。" },
      occurredAt: "2026-12-01T00:00:00.000Z",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "会议纪要",
      payload: { body: "我记得上次评审提过容量计划。" },
      occurredAt: "2026-12-02T00:00:00.000Z",
    });

    // Forward vs reverse compound guard (`双站规范` where `站规` has df=0)
    const forwardDoc = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "双站发布规范",
      payload: { body: "双站发布规范必须遵循灰度审批。" },
      occurredAt: "2026-12-01T00:00:00.000Z",
    });
    const reverseDecoy = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "规范指导双站",
      payload: { body: "规范指导双站日常巡检。" },
      occurredAt: "2026-12-20T00:00:00.000Z", // newer!
    });

    // 1. Seam-cleaned query boosts true answer without inflating genuinely absent entities
    const cleanRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "记得缓存还能几天",
      limit: 10,
    });
    const cleanHit = cleanRes.items.find((i) => i.id === target.id);
    expect(cleanHit).toBeDefined();
    expect(Math.floor(cleanHit!.score / 1000)).toBeGreaterThanOrEqual(2);

    // 2. Genuinely absent entity (`ClickHouse` / `eu-central-1` / `量子计算`) MUST stay low-coverage & honest in absentTerms
    const absentRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "ClickHouse 缓存 eu-central-1",
      limit: 10,
    });
    expect(absentRes.absentTerms).toEqual(
      expect.arrayContaining(["ClickHouse", "eu-central-1"]),
    );
    for (const it of absentRes.items) {
      expect(Math.floor(it.score / 1000)).toBeLessThan(2);
    }

    const absentCjkRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "量子计算缓存",
      limit: 10,
    });
    expect(absentCjkRes.absentTerms).toContain("量子计算");
    for (const it of absentCjkRes.items) {
      expect(Math.floor(it.score / 1000)).toBeLessThan(2);
    }

    // 3. Reverse-order decoy MUST stay strictly below forward ordered compound (`双站发布规范` > `规范指导双站`)
    const compRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "双站规范",
      limit: 10,
    });
    expect(compRes.items[0]!.id).toBe(forwardDoc.id);
    expect(Math.floor(compRes.items[0]!.score / 1000)).toBe(3);
    const revHit = compRes.items.find((i) => i.id === reverseDecoy.id);
    expect(revHit).toBeDefined();
    expect(Math.floor(revHit!.score / 1000)).toBeLessThan(3);
  });

  it("P1-5 (Adversarial low-df filler diversity + pagination determinism): `我记得缓存还能撑几天` with 12 rare `我记得` docs surfaces true answer <= #3 with zero cursor dupes/drops", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-diversity-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P1DiversityOrg",
      policy: "tree",
    });

    // True answer (older than all 12 `我记得` docs, matches `缓存` + `还能` + `几天`)
    const trueAnswer = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Redis 缓存水位评估",
      payload: { body: "核心集群缓存还能撑几天：按当前增长预计还能维持 3 天。" },
      occurredAt: "2026-10-01T00:00:00.000Z",
    });

    // 12 newer low-df `我记得` filler docs (matching ONLY `我记` + `记得`, rare df=12 -> higher IDF!)
    const fillerIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const day = String(10 + i).padStart(2, "0");
      const r = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `杂记备忘 ${i}`,
        payload: { body: `我记得上次周会提过普通排期事项 ${i}。` },
        occurredAt: `2026-12-${day}T08:00:00.000Z`,
      });
      fillerIds.push(r.id);
    }

    // 120 background docs mentioning `缓存`, `还能`, `几天` separately so `我记得` has strictly higher IDF
    for (let i = 0; i < 40; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `常规缓存监控 ${i}`,
        payload: { body: `常规缓存命中率指标 ${i}` },
        occurredAt: "2026-09-01T00:00:00.000Z",
      });
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `日常状态跟进 ${i}`,
        payload: { body: `目前还能正常运行 ${i}` },
        occurredAt: "2026-09-02T00:00:00.000Z",
      });
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `排期观察 ${i}`,
        payload: { body: `再观察几天确认稳定性 ${i}` },
        occurredAt: "2026-09-03T00:00:00.000Z",
      });
    }

    // 1. Relevance sort: true answer MUST surface at rank <= #3 (0-indexed <= 2)
    const relFull = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "我记得缓存还能撑几天",
      limit: 200,
    });
    const trueIdx = relFull.items.findIndex((i) => i.id === trueAnswer.id);
    expect(trueIdx).toBeGreaterThanOrEqual(0);
    expect(trueIdx).toBeLessThanOrEqual(2);
    // Deferred `我记得` fillers are ALL backfilled (zero drops!)
    for (const fid of fillerIds) {
      expect(relFull.items.some((i) => i.id === fid)).toBe(true);
    }

    // 2. Cursor pagination determinism (page size 4 vs single-shot limit=200): zero dupes, zero drops, exact order!
    const paginatedIds: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 60; guard += 1) {
      const page = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: "我记得缓存还能撑几天",
        limit: 4,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of page.items) {
        paginatedIds.push(item.id);
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(new Set(paginatedIds).size).toBe(paginatedIds.length);
    expect(paginatedIds).toEqual(relFull.items.map((i) => i.id));

    // 3. `--sort recent` MUST NOT apply diversity reordering (strict recency order preserved)
    const recentRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "我记得缓存还能撑几天",
      sort: "recent",
      limit: 15,
    });
    for (let i = 1; i < recentRes.items.length; i += 1) {
      const prev = recentRes.items[i - 1]!.occurredAt ?? "";
      const curr = recentRes.items[i]!.occurredAt ?? "";
      expect(prev >= curr).toBe(true);
    }
  });

  it("P1-6 (Canonical `is_name=1` bridging + `isIdentifier` boundary + ambiguity + single-word exclusion + literal grep)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-canonical-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P1CanonicalOrg",
      policy: "open",
    });
    const realmA = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "realm-a",
      name: "Realm A",
    });
    const realmB = engine.ledger.createRealm({
      actor: HUMAN_ADMIN,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "realm-b",
      name: "Realm B",
    });

    // Unique multi-token canonical name (NO explicit aliases!)
    const billingObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      kind: "service",
      name: "billing-center",
    });
    // Generic single-word canonical names (MUST stay excluded unless explicitly aliased!)
    const consoleObj = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      kind: "service",
      name: "console",
    });
    // Duplicate visible canonical name across 2 visible realms -> MUST stay ambiguous!
    const dupA = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      targetRealmRef: "/realm-a",
      kind: "service",
      name: "dup-gateway",
    });
    const dupB = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmB.id,
      targetRealmRef: "/realm-b",
      kind: "service",
      name: "dup-gateway",
    });

    // Record bound to service:billing-center WITHOUT mentioning `billing-center` in text
    const silentBoundBilling = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Invoice retry budget updated",
      payload: { body: "Raised settlement retry budget to 5 attempts." },
      objectIds: [billingObj.id],
    });
    // Unbound lookalike mentioning `billing-center-v2` (MUST be rejected lexically!)
    const lookalikeV2 = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Next-gen billing-center-v2 rollout",
      payload: { body: "Deployed billing-center-v2 shadow cluster." },
    });
    // Record bound to single-word `service:console` without text mention
    const silentBoundConsole = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Admin panel sidebar spacing",
      payload: { body: "Adjusted dashboard layout margin." },
      objectIds: [consoleObj.id],
    });
    // Silent bound records for duplicate visible `dup-gateway`
    const dupBoundA = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmA.id,
      kind: "finding",
      title: "Realm A silent route note",
      payload: { body: "Internal routing table refreshed in A." },
      objectIds: [dupA.id],
    });
    const dupBoundB = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: realmB.id,
      kind: "finding",
      title: "Realm B silent route note",
      payload: { body: "Internal routing table refreshed in B." },
      objectIds: [dupB.id],
    });

    // 1. Canonical bridging finds silent bound record AND strictly rejects `billing-center-v2`
    const billingRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "billing-center",
      limit: 10,
    });
    expect(billingRes.items.map((i) => i.id)).toContain(silentBoundBilling.id);
    expect(billingRes.items.map((i) => i.id)).not.toContain(lookalikeV2.id);
    expect(billingRes.aliasHints).toEqual([
      expect.objectContaining({
        alias: "billing-center",
        ambiguous: false,
        objectId: billingObj.id,
        objectRef: "service:billing-center",
        canonicalName: "billing-center",
      }),
    ]);

    // 2. Single-word canonical name `console` stays excluded (no bridging, no aliasHints, zero lexical hits)
    const consoleRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "console",
      limit: 10,
    });
    expect(consoleRes.items.map((i) => i.id)).not.toContain(
      silentBoundConsole.id,
    );
    expect(consoleRes.aliasHints).toBeUndefined();

    // 3. Duplicate visible canonical names across 2 visible realms stay `ambiguous` with realm-qualified hints & ZERO auto-union!
    const dupRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "dup-gateway",
      limit: 10,
    });
    expect(dupRes.aliasHints).toHaveLength(1);
    expect(dupRes.aliasHints![0]!.ambiguous).toBe(true);
    if (dupRes.aliasHints![0]!.ambiguous) {
      const refs = dupRes.aliasHints![0]!.candidates
        .map((c) => c.objectRef)
        .sort();
      expect(refs).toEqual([
        "/realm-a/service:dup-gateway",
        "/realm-b/service:dup-gateway",
      ]);
    }
    expect(dupRes.items.map((i) => i.id)).not.toContain(dupBoundA.id);
    expect(dupRes.items.map((i) => i.id)).not.toContain(dupBoundB.id);

    // 4. `grep` remains strictly literal (never returns silent bound record) while emitting aliasHints tip
    const grepRes = await engine.sea.grep({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      pattern: "billing-center",
    });
    expect(grepRes.items.map((i) => i.id)).not.toContain(silentBoundBilling.id);
    expect(grepRes.items.map((i) => i.id)).toContain(lookalikeV2.id);
    expect(grepRes.scanComplete).toBe(true);
    expect(grepRes.aliasHints).toEqual([
      expect.objectContaining({
        alias: "billing-center",
        ambiguous: false,
        objectRef: "service:billing-center",
      }),
    ]);

    // 5. Vector collision guard: with cosine=1.0 embedder ON, canonical identifier `billing-center`
    //    MUST preserve `isIdentifier: true` + `matchesUnbounded` and STILL reject `billing-center-v2`!
    const vecEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-canonical-vec-"),
      enableVector: true,
      embedder: new ConstantUnitEmbedder(),
    });
    openEngines.push(vecEngine);
    const { rootRealm: vecRoot } = vecEngine.ledger.createOrg({
      name: "P1CanonicalVecOrg",
      policy: "tree",
    });
    const vecBilling = vecEngine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: vecRoot.id,
      kind: "service",
      name: "billing-center",
    });
    const vecSilentBound = await vecEngine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Settlement retry budget",
      payload: { body: "Raised settlement retry budget to 5." },
      objectIds: [vecBilling.id],
    });
    const vecLookalike = await vecEngine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: vecRoot.id,
      kind: "finding",
      title: "Shadow billing-center-v2 cluster",
      payload: { body: "Deployed billing-center-v2 in Tokyo." },
    });
    await vecEngine.sea.syncEmbeddings();

    const vecRes = await vecEngine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: vecRoot.id,
      query: "billing-center",
      limit: 10,
    });
    expect(vecRes.items.map((i) => i.id)).toContain(vecSilentBound.id);
    expect(vecRes.items.map((i) => i.id)).not.toContain(vecLookalike.id);
  });

  it("Visibility isolation (Anti-oracle): hidden sibling objects, aliases, records, and distillations cause ZERO delta in DF, ranking, hints, or caps", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-p1-vis-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P1VisOrg",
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

    const visBilling = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "billing-center",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Team A settlement checkpoint",
      payload: { body: "服务没有回滚，缓存还能撑几天。" },
      objectIds: [visBilling.id],
      occurredAt: "2026-12-10T00:00:00.000Z",
    });
    await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "Team A rollback record",
      payload: { body: "服务已经回滚，记得检查缓存。" },
      occurredAt: "2026-12-12T00:00:00.000Z",
    });

    const queries = [
      "billing-center",
      "没有回滚",
      "记得缓存还能几天",
      "ClickHouse 缓存",
    ];
    const snapshot = async () => {
      const out: Record<string, unknown> = {};
      for (const q of queries) {
        const res = await engine.sea.search({
          actor: AGENT_USER,
          viewerRealmId: teamA.id,
          query: q,
          limit: 20,
        });
        out[q] = {
          items: res.items.map((i) => ({ id: i.id, score: i.score })),
          totalMatched: res.totalMatched,
          resultsCapped: res.resultsCapped,
          candidateBound: res.candidateBound,
          matchedTerms: res.matchedTerms,
          absentTerms: res.absentTerms,
          aliasHints: res.aliasHints,
        };
      }
      return out;
    };

    const before = await snapshot();

    // Populate hidden sibling `/team-b` with colliding canonical object, explicit alias,
    // seam-bridging text (`得缓`, `存还`), `ClickHouse`, and 505 records!
    const hiddenBilling = engine.objects.createObject({
      actor: HUMAN_ADMIN,
      viewerRealmId: teamB.id,
      kind: "service",
      name: "billing-center",
      aliases: ["隐藏计费"],
    });
    for (let i = 0; i < 505; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: teamB.id,
        kind: "finding",
        title: `Hidden team-b billing-center ClickHouse 记得缓存还能几天 ${i}`,
        payload: { body: `隐藏记录：服务没有回滚，记得缓存还能几天，ClickHouse ${i}` },
        objectIds: [hiddenBilling.id],
        occurredAt: "2026-12-25T00:00:00.000Z",
      });
    }

    const after = await snapshot();
    expect(after).toEqual(before);
  });

  it("R1 P1-1: greedy rare-term packing (sum(df)<=128, max 16) preserves 5th+ df=1 terms alongside 505 newer fillers", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-r1-p11-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P11RarePackOrg",
      policy: "tree",
    });

    const rareTerms = [
      "apricot",
      "badger",
      "cicada",
      "daisy",
      "xylophone",
      "zephyr",
    ];
    const rareIds = new Map<string, string>();
    for (let i = 0; i < rareTerms.length; i += 1) {
      const term = rareTerms[i]!;
      const rec = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Old archive record #${i}`,
        payload: { body: `Rare identifier ${term} recorded in archive.` },
        occurredAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      });
      rareIds.set(term, rec.id);
    }

    // Add 505 newer `folio` records to force Pass 2 OR truncation at 500
    for (let i = 0; i < 505; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Recent folio batch ${i}`,
        payload: { body: `Routine folio ledger entry ${i}.` },
        occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
      });
    }

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "apricot badger cicada daisy xylophone zephyr folio",
      limit: 20,
    });
    const hitIds = res.items.map((x) => x.id);
    for (const term of rareTerms) {
      expect(hitIds, `Expected rare df=1 term "${term}" to be recalled`).toContain(
        rareIds.get(term)!,
      );
    }

    // Also verify 5+ df=1 CJK rare terms survive 505 newer CJK fillers
    const rareCjkTerms = ["琥珀", "翡翠", "玛瑙", "琉璃", "玳瑁"];
    const rareCjkIds = new Map<string, string>();
    for (let i = 0; i < rareCjkTerms.length; i += 1) {
      const term = rareCjkTerms[i]!;
      const rec = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `旧样本 ${i}`,
        payload: { body: `罕见矿石代号：${term}，归档完成。` },
        occurredAt: new Date(Date.UTC(2026, 0, 10 + i)).toISOString(),
      });
      rareCjkIds.set(term, rec.id);
    }
    const cjkRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "琥珀 翡翠 玛瑙 琉璃 玳瑁 folio",
      limit: 20,
    });
    const cjkHitIds = cjkRes.items.map((x) => x.id);
    for (const term of rareCjkTerms) {
      expect(
        cjkHitIds,
        `Expected rare df=1 CJK term "${term}" to be recalled`,
      ).toContain(rareCjkIds.get(term)!);
    }
  });

  it("R1 P1-2: body-only contiguous CJK phrase (蓝鸟仓白鹿) survives 505 newer shuffled-bigram fillers", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-r1-p12-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "P12BodyPhraseOrg",
      policy: "tree",
    });

    // Old record with exact contiguous CJK phrase ONLY in body (generic unrelated title!)
    const targetRec = await engine.ledger.appendRecord({
      actor: HUMAN_ADMIN,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "历史巡检归档记录",
      payload: { body: "系统复核确认蓝鸟仓白鹿节点已完成切换。" },
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    // 505 newer filler records containing all bigrams shuffled (`仓白、蓝鸟、白鹿、鸟仓`)
    for (let i = 0; i < 505; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `常规日报 ${i}`,
        payload: { body: `巡检日志 ${i}：仓白、蓝鸟、白鹿、鸟仓状态正常。` },
        occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
      });
    }

    const searchRes = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: "蓝鸟仓白鹿",
      limit: 10,
    });
    expect(searchRes.items.map((x) => x.id)).toContain(targetRec.id);
    expect(searchRes.items[0]?.id).toBe(targetRec.id);
  });

  it("R2-8 (P1): contiguous >=25-char CJK exact phrase in title or body ranks #1 behind 507 newer shuffled-bigram rows", async () => {
    const phrase25 = "苍龙白虎朱雀玄武鱼桥星港霞雁霜松寒山青冥秋水云雨舟";
    expect(Array.from(phrase25)).toHaveLength(25);
    const chars = Array.from(phrase25);
    const bigrams: string[] = [];
    for (let i = 0; i < chars.length - 1; i += 1) {
      bigrams.push(`${chars[i]!}${chars[i + 1]!}`);
    }
    const reversedBigramsText = [...bigrams].reverse().join("、");

    // 1. Title-only exact 25-char phrase behind 507 newer shuffled rows
    {
      const engine = await createMindEngine({
        homeDir: makeTempDir("meru-v0103-r2-8-title-"),
        enableVector: false,
      });
      openEngines.push(engine);
      const { rootRealm } = engine.ledger.createOrg({
        name: "R28Title25Org",
        policy: "tree",
      });
      const exactTitleRec = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `归档标题：${phrase25}`,
        payload: { body: "普通归档正文内容。" },
        occurredAt: "2026-01-01T00:00:00.000Z",
      });
      for (let i = 0; i < 507; i += 1) {
        await engine.ledger.appendRecord({
          actor: HUMAN_ADMIN,
          viewerRealmId: rootRealm.id,
          kind: "finding",
          title: `乱序标题 ${i}`,
          payload: { body: `乱序片段 ${i}：${reversedBigramsText}` },
          occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
        });
      }
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: phrase25,
        limit: 10,
      });
      expect(res.items.map((x) => x.id)).toContain(exactTitleRec.id);
      expect(res.items[0]?.id).toBe(exactTitleRec.id);
    }

    // 2. Body-only exact 25-char phrase behind 507 newer shuffled rows
    {
      const engine = await createMindEngine({
        homeDir: makeTempDir("meru-v0103-r2-8-body-"),
        enableVector: false,
      });
      openEngines.push(engine);
      const { rootRealm } = engine.ledger.createOrg({
        name: "R28Body25Org",
        policy: "tree",
      });
      const exactBodyRec = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: "普通巡检记录",
        payload: { body: `完整长句核验：${phrase25}，校验通过。` },
        occurredAt: "2026-01-01T00:00:00.000Z",
      });
      for (let i = 0; i < 507; i += 1) {
        await engine.ledger.appendRecord({
          actor: HUMAN_ADMIN,
          viewerRealmId: rootRealm.id,
          kind: "finding",
          title: `乱序日志 ${i}`,
          payload: { body: `乱序片段 ${i}：${reversedBigramsText}` },
          occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
        });
      }
      const res = await engine.sea.search({
        actor: AGENT_USER,
        viewerRealmId: rootRealm.id,
        query: phrase25,
        limit: 10,
      });
      expect(res.items.map((x) => x.id)).toContain(exactBodyRec.id);
      expect(res.items[0]?.id).toBe(exactBodyRec.id);
    }
  });

  it("R2-9 (P2): 17 df=1 rare terms pack cleanly inside the 128-row budget with zero starvation of the 17th term", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0103-r2-9-17rare-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "R29Rare17Org",
      policy: "tree",
    });

    const rare17 = [
      "amberwolf",
      "bronzehawk",
      "cedarfox",
      "driftowl",
      "emberelk",
      "frostlynx",
      "granitejay",
      "harboribis",
      "ivorykite",
      "junipercod",
      "kelpmarten",
      "lindennewt",
      "marbleoryx",
      "nectarpuma",
      "obsidianquail",
      "pebbleraven",
      "quartzstoat",
    ];
    expect(rare17).toHaveLength(17);
    const rareIds = new Map<string, string>();
    for (let i = 0; i < rare17.length; i += 1) {
      const term = rare17[i]!;
      const rec = await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Old rare archive #${i + 1}`,
        payload: { body: `Unique df=1 token ${term} archived.` },
        occurredAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      });
      rareIds.set(term, rec.id);
    }

    for (let i = 0; i < 505; i += 1) {
      await engine.ledger.appendRecord({
        actor: HUMAN_ADMIN,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Recent folio batch ${i}`,
        payload: { body: `Routine folio filler record ${i}.` },
        occurredAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
      });
    }

    const res = await engine.sea.search({
      actor: AGENT_USER,
      viewerRealmId: rootRealm.id,
      query: `${rare17.join(" ")} folio`,
      limit: 30,
    });
    const hitIds = res.items.map((x) => x.id);
    for (const term of rare17) {
      expect(hitIds, `Expected 17-term df=1 token "${term}" to be recalled`).toContain(
        rareIds.get(term)!,
      );
    }
  });
});
