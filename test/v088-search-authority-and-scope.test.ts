import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { marked } from "marked";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  formatSearchMarkdown,
  isUnfiledSearchHit,
  LocalMindSurface,
  parseSearchQuery,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type Principal,
} from "../src/index.js";
import {
  buildSiblingBucketKey,
  compareRankedCandidatesNonRecency,
  computeRankedCandidateDisplayScore,
  normalizeExactTitle,
  SEARCH_RANKING_SPEC,
  type SearchRankingKeys,
} from "../src/engine/sea.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentWorker: Actor = { id: "worker-1", kind: "agent" };

afterEach(async () => {
  while (openEngines.length > 0) {
    const eng = openEngines.pop()!;
    await eng.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function extractBlock(source: string, anchor: string): string {
  const start = source.indexOf(anchor);
  if (start < 0) throw new Error(`Anchor not found: ${anchor}`);
  const openBrace = source.indexOf("{", start);
  if (openBrace < 0) throw new Error(`No opening brace for ${anchor}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        let end = i + 1;
        if (source[end] === ";") end += 1;
        return source.slice(start, end);
      }
    }
  }
  throw new Error(`Unclosed block for ${anchor}`);
}

interface FakeEl {
  tagName: string;
  className: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  children: FakeEl[];
  parent: FakeEl | null;
  listeners: Record<string, Array<(ev?: unknown) => unknown>>;
  title: string;
  type?: string;
  _textContent: string;
  textContent: string;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeEl) => FakeEl;
  addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
}

function createFakeDom(): {
  createElement: (tag: string) => FakeEl;
  createElementNS: (_ns: string, tag: string) => FakeEl;
  createDocumentFragment: () => FakeEl;
  createTextNode: (t: string) => FakeEl;
} {
  const matchesSel = (el: FakeEl, sel: string): boolean => {
    const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(sel);
    if (attrMatch) {
      const attr = attrMatch[1]!;
      const val = attrMatch[2]!;
      if (attr.startsWith("data-")) {
        const camel = attr
          .slice(5)
          .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
        return el.dataset[camel] === val || el.attrs[attr] === val;
      }
      return el.attrs[attr] === val;
    }
    if (sel.startsWith(".")) {
      return el.className.split(/\s+/).includes(sel.slice(1));
    }
    return el.tagName.toLowerCase() === sel.toLowerCase();
  };

  const makeEl = (tag: string): FakeEl => {
    const el: FakeEl = {
      tagName: tag.toLowerCase(),
      className: "",
      dataset: {},
      attrs: {},
      children: [],
      parent: null,
      listeners: {},
      title: "",
      _textContent: "",
      get textContent(): string {
        if (this.children.length === 0) return this._textContent;
        return this._textContent + this.children.map((c) => c.textContent).join("");
      },
      set textContent(v: string) {
        this._textContent = String(v ?? "");
        this.children = [];
      },
      setAttribute(k: string, v: string) {
        this.attrs[k] = String(v);
        if (k.startsWith("data-")) {
          const camel = k
            .slice(5)
            .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
          this.dataset[camel] = String(v);
        }
      },
      getAttribute(k: string) {
        return this.attrs[k] ?? null;
      },
      appendChild(child: FakeEl) {
        child.parent = this;
        this.children.push(child);
        return child;
      },
      addEventListener(ev: string, fn: (e?: unknown) => unknown) {
        this.listeners[ev] = this.listeners[ev] ?? [];
        this.listeners[ev]!.push(fn);
      },
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const ch of node.children) {
            if (matchesSel(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  };

  return {
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl("#fragment"),
    createTextNode: (t: string) => {
      const n = makeEl("#text");
      n._textContent = t;
      return n;
    },
  };
}

describe("v0.8.8 — Normative Search Authority, CJK Seam Fix, Supplement Pool & Scope Hints", () => {
  it("1. Normative authority ranking: current rule (1 mention) > dated decision > dated finding > undated high-TF draft finding, with monotonic display score", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t1-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "AuthRankOrg",
      policy: "open",
    });
    const devops = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "devops",
      name: "DevOps",
    });

    // Undated high-TF imported draft finding (repeats terms heavily)
    const undatedDraft = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "finding",
      title: "历史草稿清单",
      payload: {
        body: "发生产 发生产 发生产 怎么发生产 发生 生产 发生产流程草稿 发生产步骤 发生产检查清单",
      },
      occurredAt: null,
    });

    // Older dated finding mentioning the same terms once
    const datedFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "finding",
      title: "一次故障排查笔记",
      payload: { body: "某次排查中记录了发生产时的日志延迟情况。" },
      occurredAt: "2026-08-15T10:00:00.000Z",
    });

    // Current dated decision mentioning the terms once
    const currentDecision = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "主干变更门禁拍板",
      payload: { body: "发生产前必须完成测试环境冒烟与回读。" },
      occurredAt: "2026-10-10T10:00:00.000Z",
    });

    // Current rule mentioning the terms once
    const currentRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "rule",
      title: "生产变更强制审批",
      payload: { body: "任何发生产操作都必须经审批并保留回滚方案。" },
      occurredAt: "2026-11-20T10:00:00.000Z",
    });

    // A) With rule + decision + dated finding + undated high-TF draft
    const resAll = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "怎么发生产",
      limit: 10,
    });
    expect(resAll.items.map((i) => i.id)).toEqual([
      currentRule.id,
      currentDecision.id,
      datedFinding.id,
      undatedDraft.id,
    ]);
    // Strictly monotonic scores & Math.floor(score / 1000) === coverageTier (3)
    for (let i = 0; i < resAll.items.length; i += 1) {
      expect(Math.floor(resAll.items[i]!.score / 1000)).toBe(3);
      if (i > 0) {
        expect(resAll.items[i - 1]!.score).toBeGreaterThan(resAll.items[i]!.score);
      }
    }

    // B) Without rule (decision vs dated finding vs undated high-TF draft): dated decision is #1
    const resNoRule = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "怎么发生产",
      kind: "decision,finding",
      limit: 10,
    });
    expect(resNoRule.items.map((i) => i.id)).toEqual([
      currentDecision.id,
      datedFinding.id,
      undatedDraft.id,
    ]);
  });

  it("2. Scope ambiguity: multi-object + unfiled page populates scopeSummary & Markdown Scope line; --about suppresses both; realm-wide rule is NOT unfiled", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t2-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ScopeHintOrg",
      policy: "open",
    });
    const devops = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "devops",
      name: "DevOps",
    });

    const objDevops = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "project",
      name: "release-ops",
    });
    const objBilling = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "service",
      name: "billing-center",
    });
    const objExtra = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "service",
      name: "notify-worker",
    });

    // Realm-wide rule with 0 objects (must NOT be counted as unfiled or marked [unfiled])
    const realmRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "rule",
      title: "发布冻结红线",
      payload: { body: "所有服务在发布窗口内遵守灰度回滚规范。" },
      occurredAt: "2026-11-29T08:00:00.000Z",
    });

    // 2 entries on project:release-ops (1 also linked to 3 objects to verify +N cap in Markdown)
    const rDevops1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "常规发布流水线约定",
      payload: { body: "灰度回滚规范与发布窗口统一收敛到 CI 流水线。" },
      occurredAt: "2026-11-25T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objDevops.id,
      entryId: rDevops1.id,
    });
    const rDevops2 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "finding",
      title: "发布审批耗时基线",
      payload: { body: "记录发布窗口和灰度回滚演练耗时。" },
      occurredAt: "2026-11-20T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objDevops.id,
      entryId: rDevops2.id,
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objBilling.id,
      entryId: rDevops2.id,
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objExtra.id,
      entryId: rDevops2.id,
    });

    // 1 unfiled non-rule finding
    const unfiledDraft = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "finding",
      title: "零散发布备忘",
      payload: { body: "旧版灰度回滚脚本与发布窗口注意事项。" },
      occurredAt: null,
    });

    // Without --about: scopeSummary populated, realmRule NOT counted as unfiled
    const broad = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "灰度回滚",
      limit: 10,
    });
    expect(broad.scopeSummary).toEqual({
      objects: [
        { ref: "project:release-ops", count: 2 },
        { ref: "service:billing-center", count: 1 },
        { ref: "service:notify-worker", count: 1 },
      ],
      unfiledCount: 1,
    });

    const ruleHit = broad.items.find((i) => i.id === realmRule.id)!;
    expect(ruleHit.objectRefs).toBeUndefined();
    const multiObjHit = broad.items.find((i) => i.id === rDevops2.id)!;
    expect(multiObjHit.objectRefs?.length).toBe(3);
    const unfiledHit = broad.items.find((i) => i.id === unfiledDraft.id)!;
    expect(unfiledHit.objectRefs).toBeUndefined();

    const md = formatSearchMarkdown(broad);
    const lines = md.split("\n");
    expect(lines[0]).toMatch(/^# Search "灰度回滚"/);
    expect(lines).toContain("> Terms: matched `灰度回滚` (4)");
    expect(lines).toContain(
      "Scope: hits span `project:release-ops`×2, `service:billing-center`×1, `service:notify-worker`×1, unfiled×1 — no single hit is universal; narrow with --about <ref>",
    );
    // Rule line has no [unfiled]
    const ruleLine = lines.find((l) => l.includes(realmRule.id))!;
    expect(ruleLine).not.toContain("[unfiled]");
    expect(ruleLine).not.toContain(" about ");
    // Multi-object hit formats first 2 refs + "+1"
    const multiLine = lines.find((l) => l.includes(rDevops2.id))!;
    expect(multiLine).toContain(" about ");
    expect(multiLine).toContain(" +1 ");
    // Unfiled non-rule finding shows [unfiled]
    const unfiledLine = lines.find((l) => l.includes(unfiledDraft.id))!;
    expect(unfiledLine).toContain("[unfiled]");

    // With --about: scopeSummary AND Scope: line MUST NOT appear
    const narrowed = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "灰度回滚",
      about: "project:release-ops",
      limit: 10,
    });
    expect(narrowed.scopeSummary).toBeUndefined();
    expect(narrowed.items.length).toBe(2);
    const narrowedMd = formatSearchMarkdown(narrowed);
    expect(narrowedMd).not.toContain("Scope: hits span");

    // Single-scope page (2 hits linked solely to 1 object, 0 unfiled) -> no scopeSummary
    const rDevopsOnly = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "finding",
      title: "CI 流水线提速结论",
      payload: { body: "流水线构建缓存命中率提升至 92%。" },
      occurredAt: "2026-11-26T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objDevops.id,
      entryId: rDevopsOnly.id,
    });
    const singleScope = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "流水线",
      limit: 10,
    });
    expect(singleScope.items.length).toBe(2);
    expect(singleScope.scopeSummary).toBeUndefined();
  });

  it("3. Exact title search of undated old draft stays #1 with coverageTier === 4 and Tier 4 cross-kind score parity", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t3-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "Tier4ParityOrg",
      policy: "open",
    });

    const oldDraft = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "13 ENG-78 生产发布流水线重构草稿",
      payload: { body: "旧草稿正文记录了发布流水线草案。" },
      occurredAt: null,
    });

    const newerRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "生产发布变更红线",
      payload: {
        body: "13 ENG-78 生产发布流水线重构草稿 仅供参考，正式发布以规则为准。",
      },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });

    const res = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "13 ENG-78 生产发布流水线重构草稿",
      limit: 5,
    });
    expect(res.items[0]?.id).toBe(oldDraft.id);
    expect(Math.floor(res.items[0]!.score / 1000)).toBe(4);
    expect(Math.floor(res.items[1]!.score / 1000)).toBe(3);

    // Tier 4 score parity across kinds: authorityBand === 0 and authorityTier === 0 when coverageTier === 4
    const ruleExactTitle = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "canary-tier4-parity-token",
      payload: { body: "short" },
      occurredAt: "2026-11-28T00:00:00.000Z",
    });
    const findingExactTitle = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "canary-tier4-parity-token",
      payload: { body: "short" },
      occurredAt: null,
    });
    const parityRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "canary-tier4-parity-token",
      limit: 5,
    });
    expect(parityRes.items.length).toBe(2);
    expect(parityRes.items[0]!.score).toBe(parityRes.items[1]!.score);
    expect(new Set(parityRes.items.map((i) => i.id))).toEqual(
      new Set([ruleExactTitle.id, findingExactTitle.id]),
    );
    expect(newerRule.id).toBeTruthy();
  });

  it("4. Technical identifier search (automaticTrafficControl): pure finding corpus ranks exact explanation #1; authorityBand beats non-exact title match while title match beats body-only within same band", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t4-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "IdentOrg",
      policy: "open",
    });

    const deepFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Cloud Run 流量控制机制说明",
      payload: {
        body: "automaticTrafficControl 控制部署后自动切流。automaticTrafficControl 开启时自动分配 100% 流量，automaticTrafficControl 关闭时需要手动切流。",
      },
      occurredAt: "2026-11-15T10:00:00.000Z",
    });
    const briefFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "发布排查记录",
      payload: {
        body:
          "本次排查覆盖网关超时、容器探针、构建缓存、镜像拉取、环境变量注入、日志采集、指标上报、限流阈值、熔断恢复、灰度观测以及一次顺带提到的 automaticTrafficControl 参数配置检查，其余各项均保持默认设置。",
      },
      occurredAt: "2026-11-16T10:00:00.000Z",
    });

    // 4a. Pure finding corpus: high-TF detailed explanation ranks #1
    const pureRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "automaticTrafficControl",
      limit: 5,
    });
    expect(pureRes.items[0]?.id).toBe(deepFinding.id);
    expect(pureRes.items[1]?.id).toBe(briefFinding.id);

    // 4b. With an incidental dated decision mentioning automaticTrafficControl in body (same Tier 3):
    //     explicitly assert the accepted normative trade-off (decision authorityBand=2 > finding authorityBand=1).
    const incidentalDecision = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "基础设施部署策略拍板",
      payload: {
        body: "统一使用标准 runner 部署服务；默认保留 automaticTrafficControl 字段检查以防意外切流。",
      },
      occurredAt: "2026-11-20T10:00:00.000Z",
    });
    const mixedRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "automaticTrafficControl",
      limit: 5,
    });
    expect(mixedRes.items[0]?.id).toBe(incidentalDecision.id);
    expect(mixedRes.items[1]?.id).toBe(deepFinding.id);

    // 4c. Finding with non-exact title match stays in Tier 3 (titleAllCoveredFlag=1):
    //     authorityBand beats non-exact title match (decision #1), while titleFinding (#2) beats body-only deepFinding (#3)
    const titleFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "automaticTrafficControl 字段语义详解",
      payload: { body: "详解 automaticTrafficControl 开关的切流影响。" },
      occurredAt: "2026-11-10T10:00:00.000Z",
    });
    const titleRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "automaticTrafficControl",
      limit: 5,
    });
    expect(titleRes.items.slice(0, 3).map((i) => i.id)).toEqual([
      incidentalDecision.id,
      titleFinding.id,
      deepFinding.id,
    ]);
    expect(Math.floor(titleRes.items[1]!.score / 1000)).toBe(3);
  });

  it("5. Weak-match rule (coverageTier === 1) NEVER outranks full-match finding (coverageTier === 3)", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t5-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "CoverageBoundaryOrg",
      policy: "open",
    });

    const weakRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "通用运维准则",
      payload: { body: "变更前确认 canary 指标稳定。" },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    const fullFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "专题复盘摘要",
      payload: {
        body: "canary rollout rollback telemetry 四个环节均需在压测集群验证完毕。",
      },
      occurredAt: null,
    });

    const res = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "canary rollout rollback telemetry",
      limit: 5,
    });
    expect(res.items[0]?.id).toBe(fullFinding.id);
    expect(Math.floor(res.items[0]!.score / 1000)).toBe(3);
    // Partial Tier 1 rule is preserved after full-match Tier 3 hits (never silently dropped)
    expect("evidenceState" in res).toBe(false);
    expect("strongCount" in res).toBe(false);
    expect("weakCount" in res).toBe(false);
    expect(res.absentTerms).toBeUndefined();
    const weakHit = res.items.find((i) => i.id === weakRule.id);
    expect(weakHit).toBeDefined();
    expect("strength" in weakHit!).toBe(false);
    expect(res.items.findIndex((i) => i.id === weakRule.id)).toBeGreaterThan(
      res.items.findIndex((i) => i.id === fullFinding.id),
    );
  });

  it("6. Capped candidate pool (520 high-TF findings + 1 low-TF rule, limit 4): authoritative supplement pool recovers the rule and ranks it #1", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t6-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "CapSupplementOrg",
      policy: "open",
    });

    // 1 long low-TF rule older than all 520 findings (outside top-500 main scan cutoff;
    // must still be rescued via the authority supplement pool and rank #1!)
    const filler = Array.from({ length: 120 }, (_, idx) => `背景说明段落${idx}`).join(" ");
    const lowTfRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "正式变更守则",
      payload: {
        body: `${filler} 所有上线任务必须完成一次发布检查后方可放行。`,
      },
      occurredAt: "2025-01-01T10:00:00.000Z",
    });

    // Create 520 newer findings so SEARCH_CANDIDATE_POOL_CAP=500 is strictly exceeded
    for (let i = 0; i < 520; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `高频草稿记录 #${i}`,
        payload: {
          body: "发布检查 发布检查 发布检查 发布检查 发布检查 发布检查 发布检查 发布检查 发布检查 发布检查",
        },
        occurredAt: `2026-11-29T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }

    const res = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "发布检查",
      limit: 4,
    });
    expect(res.totalMatched).toBe(501);
    expect(res.resultsCapped).toBe(true);
    expect(res.walkableCount).toBe(501);
    expect(res.candidateBound).toBe(521);
    expect(res.items.length).toBe(4);
    expect(res.items[0]?.id).toBe(lowTfRule.id);

    // Explicit --kind finding MUST NOT leak the rule through the supplement pool
    const findingsOnly = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "发布检查",
      kind: "finding",
      limit: 4,
    });
    expect(findingsOnly.items.every((i) => i.kind === "finding")).toBe(true);
    expect(findingsOnly.items.some((i) => i.id === lowTfRule.id)).toBe(false);
  }, 20_000);

  it("7. CJK stopword seam bigram fix: 怎么发生产 -> [发生, 生产] with zero seam garbage, preserving fallback protection", () => {
    const p1 = parseSearchQuery("怎么发生产");
    expect(p1.concepts).toHaveLength(1);
    expect(p1.concepts[0]!.terms).toEqual(["发生", "生产"]);
    expect(p1.concepts[0]!.terms).not.toContain("么发");
    expect(p1.concepts[0]!.terms).not.toContain("怎么");

    // Overlapping stopword bigrams (为什 + 什么, 查一 + 一下) leave zero seam garbage
    const p2 = parseSearchQuery("为什么发生产");
    expect(p2.concepts).toHaveLength(1);
    expect(p2.concepts[0]!.terms).toEqual(["发生", "生产"]);
    expect(p2.concepts[0]!.terms).not.toContain("么发");

    const p3 = parseSearchQuery("查一下发布");
    expect(p3.concepts).toHaveLength(1);
    expect(p3.concepts[0]!.terms).toEqual(["发布"]);
    expect(p3.concepts[0]!.terms).not.toContain("下发");

    const p4 = parseSearchQuery("现在上线东京生产了吗");
    expect(p4.concepts).toHaveLength(1);
    expect(p4.concepts[0]!.terms).toEqual(["上线", "线东", "东京", "京生", "生产"]);
    expect(p4.concepts[0]!.terms).not.toContain("在上");
    expect(p4.concepts[0]!.terms).not.toContain("产了");

    // Pure-stopword query still falls back safely instead of returning null
    const pAllStop = parseSearchQuery("为什么没有");
    expect(pAllStop.concepts.length).toBeGreaterThan(0);
    expect(pAllStop.ftsOrExpression).not.toBeNull();
  });

  it("8. Visibility & security (tree mode): hidden sibling objects NEVER leak into objectRefs or scopeSummary; cross-realm name collisions disambiguate only visible realms", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t8-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "TreeVisOrg",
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
    const teamASub = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: teamA.id,
      slug: "sub",
      name: "Team A Sub",
    });

    // Visible object in /team-a, same-named visible object in /team-a/sub, and hidden object in /team-b
    const visObjA = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      targetRealmRef: teamA.path,
      kind: "service",
      name: "gateway",
    });
    const visObjASub = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamASub.id,
      targetRealmRef: teamASub.path,
      kind: "service",
      name: "gateway",
    });
    const hiddenObjB = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamB.id,
      kind: "service",
      name: "secret-payments",
    });

    // Entry in /team-a linked to visible object in /team-a
    const recVisA = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "网关路由规则 A",
      payload: { body: "canary-vis-token 在 team-a 网关启用。" },
      occurredAt: "2026-11-28T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      objectId: visObjA.id,
      entryId: recVisA.id,
    });

    // Entry in /team-a/sub linked to visible same-named object in /team-a/sub
    const recVisSub = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamASub.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "子域网关路由规则",
      payload: { body: "canary-vis-token 在 sub 网关启用。" },
      occurredAt: "2026-11-27T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: teamASub.id,
      objectId: visObjASub.id,
      entryId: recVisSub.id,
    });

    // Entry in ancestor / linked ONLY to hidden sibling object in /team-b (created & linked by root human)
    const recHiddenLink = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "跨团队协作记录",
      payload: { body: "canary-vis-token 关联了一个隐藏兄弟域对象。" },
      occurredAt: "2026-11-26T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: recHiddenLink.id,
      objectId: hiddenObjB.id,
    });

    // Viewer bound to /team-a sees /team-a & /team-a/sub, NEVER /team-b
    const res = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      query: "canary-vis-token",
      limit: 10,
    });
    expect(JSON.stringify(res)).not.toContain("secret-payments");
    expect(JSON.stringify(res)).not.toContain(hiddenObjB.id);

    // Cross-realm visible collision disambiguates with sanitized realm path
    const hitA = res.items.find((i) => i.id === recVisA.id)!;
    const hitSub = res.items.find((i) => i.id === recVisSub.id)!;
    expect(hitA.objectRefs?.map((o) => o.ref)).toEqual(["/team-a/service:gateway"]);
    expect(hitSub.objectRefs?.map((o) => o.ref)).toEqual(["/team-a/sub/service:gateway"]);

    // Entry linked only to hidden object has NO objectRefs and counts as unfiled (zero oracle)
    const hitHidden = res.items.find((i) => i.id === recHiddenLink.id)!;
    expect(hitHidden.objectRefs).toBeUndefined();
    expect(res.scopeSummary).toEqual({
      objects: [
        { ref: "/team-a/service:gateway", count: 1 },
        { ref: "/team-a/sub/service:gateway", count: 1 },
      ],
      unfiledCount: 1,
    });
    const md = formatSearchMarkdown(res);
    expect(md).not.toContain("secret-payments");
    expect(md.split("\n").find((l) => l.includes(recHiddenLink.id))).toContain("[unfiled]");
  });

  it("9. SQL statement count & Pass-2 deduplication: single-concept CJK runs 1 FTS query (not 2), uncapped search avoids duplicate object/inactive SQL", async () => {
    const homeDir = makeTempDir("meru-v088-t9-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SqlCountOrg",
      policy: "open",
    });
    const devops = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "devops",
      name: "DevOps",
    });
    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "service",
      name: "deploy-runner",
    });
    const rec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "rule",
      title: "生产部署规范",
      payload: { body: "发生产前必须完成测试回读验证。" },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: svc.id,
      entryId: rec.id,
    });

    const rawDb = (engine.db as unknown as { db: DatabaseSync }).db;
    const sqlLog: string[] = [];
    const origPrepare = rawDb.prepare.bind(rawDb);
    rawDb.prepare = function patchedPrepare(sql: string) {
      sqlLog.push(sql);
      return origPrepare(sql);
    };

    try {
      const surface = new LocalMindSurface({
        engine,
        principal: {
          tokenId: null,
          orgId: org.id,
          actor: agentWorker,
          boundRealmId: rootRealm.id,
          boundSource: "test",
          authKind: "local",
        } satisfies Principal,
        ownsEngine: false,
      });

      sqlLog.length = 0;
      const res = await surface.search({ query: "怎么发生产", limit: 10 });
      expect(res.items.length).toBe(1);
      expect(res.items[0]?.objectRefs?.map((o) => o.ref)).toEqual([
        "service:deploy-runner",
      ]);

      // 1) Single-concept multi-bigram CJK query executes 2 FTS statements:
      //    1 batched visible-scope IDF term-stats query + 1 single-pass FTS search (Pass 2 deduplicated, uncapped -> 0 supplement)
      const ftsQueries = sqlLog.filter((s) => s.includes("fts_index MATCH"));
      expect(ftsQueries).toHaveLength(2);

      // 2) entry_objects lookup executes at most ONCE (no duplicate listObjectIdsByEntryIds in annotateRecallPage)
      const entryObjQueries = sqlLog.filter((s) =>
        s.includes("FROM entry_objects"),
      );
      expect(entryObjQueries).toHaveLength(1);

      // 3) listObjects already served preloadedInactiveObjects, so separate state != 'active' query is skipped (0 calls)
      const inactiveObjQueries = sqlLog.filter((s) =>
        s.includes("state != 'active'"),
      );
      expect(inactiveObjQueries).toHaveLength(0);

      await surface.close();
    } finally {
      rawDb.prepare = origPrepare;
    }
  });

  it("10. Realistic dogfood corpus replay: both current-workflow-present ranking AND scope-ambiguous multi-decision output", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t10-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "DogfoodReplayOrg",
      policy: "open",
    });
    const devops = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "devops",
      name: "DevOps",
    });

    const objDevops = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "project",
      name: "release-platform",
    });
    const objBilling = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "service",
      name: "billing-center",
    });

    // Undated imported high-TF draft finding (modeled on real dogfood failure mode)
    const oldDraft = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "finding",
      title: "13 ENG-78 发布平台生产部署方案草稿",
      payload: {
        body: "怎么发生产 怎么发布生产 发生故障如何处理 发生产流程 发生产审批 发生产镜像 发生产切流 发生产检查清单",
      },
      occurredAt: null,
    });

    // 2026-09-29 rollout kick-off decision on project:release-platform
    const septDecision = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "生产常规发布流程启动拍板",
      payload: {
        body: "2026-09-29 启动生产发布审批试点，所有发生产任务统一走手动触发器。",
      },
      occurredAt: "2026-09-29T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objDevops.id,
      entryId: septDecision.id,
    });

    // 2026-10-18 billing-center specific production release decision
    const billingDecision = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "计费中心生产发布双人复核约定",
      payload: {
        body: "计费中心发生产必须经过财务告警核对与金丝雀观察。",
      },
      occurredAt: "2026-10-18T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objBilling.id,
      entryId: billingDecision.id,
    });

    // 2026-11-29 release window rule on project:release-platform
    const windowRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "rule",
      title: "生产发布窗口",
      payload: {
        body: "工作日下午 17:00 后禁止常规发生产，紧急修复需走变更审批。",
      },
      occurredAt: "2026-11-29T09:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objDevops.id,
      entryId: windowRule.id,
    });

    // Case A: Scope-ambiguous multi-decision corpus (no single end-to-end workflow rule yet)
    const ambigRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "怎么发生产",
      limit: 10,
    });
    // Rule #1, dated decisions #2/#3, undated high-TF draft pushed to the bottom (#4)
    expect(ambigRes.items[0]?.id).toBe(windowRule.id);
    expect(ambigRes.items[ambigRes.items.length - 1]?.id).toBe(oldDraft.id);
    expect(ambigRes.scopeSummary).toEqual({
      objects: [
        { ref: "project:release-platform", count: 2 },
        { ref: "service:billing-center", count: 1 },
      ],
      unfiledCount: 1,
    });
    const ambigMd = formatSearchMarkdown(ambigRes);
    expect(ambigMd).toContain(
      "Scope: hits span `project:release-platform`×2, `service:billing-center`×1, unfiled×1 — no single hit is universal; narrow with --about <ref>",
    );
    expect(ambigMd).toContain("about `project:release-platform`");
    expect(ambigMd).toContain("about `service:billing-center`");
    expect(ambigMd).toContain("[unfiled]");

    // Case B: Add current end-to-end release workflow rule -> both active rules rank ahead of decisions & draft
    const workflowRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: devops.id,
      kind: "rule",
      title: "生产常规发布标准流程",
      payload: {
        body: "发生产前确认镜像 tag、提交审批单、触发生产构建并在上线后回读流量与健康状态。",
      },
      occurredAt: "2026-12-01T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: devops.id,
      objectId: objDevops.id,
      entryId: workflowRule.id,
    });

    const withWorkflowRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: devops.id,
      query: "怎么发生产",
      limit: 10,
    });
    const top2Ids = new Set(withWorkflowRes.items.slice(0, 2).map((i) => i.id));
    expect(top2Ids).toEqual(new Set([windowRule.id, workflowRule.id]));
    expect(withWorkflowRes.items[withWorkflowRes.items.length - 1]?.id).toBe(
      oldDraft.id,
    );
  });

  it("11. Studio VM/DOM: renders search-scope-banner, up to 2 entry-object-chip badges, searchUndated, and instant ZH <-> EN switch with zero emojis & zero unsafe DOM sinks", () => {
    const fakeDom = createFakeDom();
    let fetchCalls = 0;

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      "const OBJECT_TAG_CHIP_RE = /^[a-z][a-z0-9_-]*:[^\\s]+$/i;",
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function kindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function formatStamp("),
      extractBlock(DEFAULT_SHELL_JS, "function getEntryObjectChips("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSearchScopeSummary("),
      extractBlock(DEFAULT_SHELL_JS, "function renderSearchEntryResults("),
      "({ formatSearchScopeSummary, renderSearchEntryResults, st })",
    ].join("\n\n");

    const state: Record<string, unknown> = { lang: "zh-CN" };
    const api = vm.runInNewContext(bundle, {
      state,
      document: fakeDom,
      fetch: () => {
        fetchCalls += 1;
        throw new Error("unexpected network fetch during language toggle");
      },
      applyHighlightRanges: (text: string) => fakeDom.createTextNode(text),
    }) as {
      formatSearchScopeSummary: (s: unknown) => string;
      renderSearchEntryResults: (
        body: FakeEl,
        searchResults: unknown,
        onSelectEntry: (id: string) => void,
      ) => boolean;
      st: (key: string, ...args: unknown[]) => string;
    };

    const sampleSearchResults = {
      query: "怎么发生产",
      scopeSummary: {
        objects: [
          { ref: "project:release-ops", count: 2 },
          { ref: "service:billing-center", count: 1 },
        ],
        unfiledCount: 1,
      },
      items: [
        {
          id: "rec_rule_1",
          kind: "rule",
          title: "生产发布窗口",
          realmPath: "/ops/devops",
          occurredAt: "2026-11-29T09:00:00.000Z",
          snippet: "工作日下午 17:00 后禁止常规发生产。",
          objectRefs: [
            { id: "obj_1", ref: "project:release-ops", kind: "project", name: "release-ops", realmPath: "/ops/devops" },
            { id: "obj_2", ref: "service:billing-center", kind: "service", name: "billing-center", realmPath: "/ops/devops" },
            { id: "obj_3", ref: "service:extra-hidden-third", kind: "service", name: "extra-hidden-third", realmPath: "/ops/devops" },
          ],
        },
        {
          id: "rec_draft_2",
          kind: "finding",
          title: "13 ENG-78 草稿",
          realmPath: "/ops/devops",
          occurredAt: null,
          snippet: "未标日期的历史草稿。",
        },
      ],
    };

    // ZH-CN render
    const zhBody = fakeDom.createElement("div");
    const clicked: string[] = [];
    const renderedZh = api.renderSearchEntryResults(zhBody, sampleSearchResults, (id) =>
      clicked.push(id),
    );
    expect(renderedZh).toBe(true);

    const zhBanner = zhBody.querySelector('[data-ui="search-scope-banner"]');
    expect(zhBanner).not.toBeNull();
    expect(zhBanner!.textContent).toContain("命中跨越多个适用范围：");
    expect(zhBanner!.textContent).toContain("project:release-ops×2");
    expect(zhBanner!.textContent).toContain("service:billing-center×1");
    expect(zhBanner!.textContent).toContain("未归位×1");

    // First hit has 3 objectRefs -> capped at 2 entry-object-chip elements
    const zhRows = zhBody.querySelectorAll(".search-result-row");
    expect(zhRows).toHaveLength(2);
    const zhChips0 = zhRows[0]!.querySelectorAll('[data-ui="entry-object-chip"]');
    expect(zhChips0).toHaveLength(2);
    expect(zhChips0.map((c) => c.textContent)).toEqual([
      "project:release-ops",
      "service:billing-center",
    ]);
    expect(zhRows[0]!.querySelector('[data-ui="search-result-meta"]')!.textContent).toContain(
      "2026-11-29",
    );
    expect(zhRows[1]!.querySelector('[data-ui="search-result-meta"]')!.textContent).toContain(
      "未标日期",
    );
    expect(zhRows[1]!.querySelectorAll('[data-ui="entry-object-chip"]')).toHaveLength(0);

    // Instant ZH -> EN toggle without refetching
    state.lang = "en";
    const enBody = fakeDom.createElement("div");
    api.renderSearchEntryResults(enBody, sampleSearchResults, (id) => clicked.push(id));
    expect(fetchCalls).toBe(0);

    const enBanner = enBody.querySelector('[data-ui="search-scope-banner"]');
    expect(enBanner).not.toBeNull();
    expect(enBanner!.textContent).toBe(
      "Results span multiple scopes: project:release-ops×2, service:billing-center×1, unfiled×1 — narrow with an object filter",
    );
    expect(enBanner!.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    const enRows = enBody.querySelectorAll(".search-result-row");
    expect(enRows[1]!.querySelector('[data-ui="search-result-meta"]')!.textContent).toContain(
      "undated",
    );
    expect(enRows[1]!.querySelector('[data-ui="search-result-meta"]')!.textContent).not.toMatch(
      /[\u4e00-\u9fff]/,
    );

    // No scopeSummary -> banner omitted
    const singleBody = fakeDom.createElement("div");
    api.renderSearchEntryResults(
      singleBody,
      { query: "x", items: [sampleSearchResults.items[0]] },
      () => {},
    );
    expect(singleBody.querySelector('[data-ui="search-scope-banner"]')).toBeNull();

    // Zero emojis and zero unsafe DOM sinks in Studio shell assets
    const forbiddenSinks = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_CSS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });

  it("12. Cursor pagination stability: zero duplicates/skips across 121-item traversal vs single-shot AND clean termination at 501-item capped pool boundary (zero infinite loop)", async () => {
    // Part A: 120 findings + 1 low-TF rule (121 hits) — paginated limit=4 MUST match single-shot limit=121 bit-for-bit
    const engineA = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t12a-"),
      enableVector: false,
    });
    openEngines.push(engineA);
    const { rootRealm: rootA } = engineA.ledger.createOrg({
      name: "PaginationExactOrg",
      policy: "open",
    });

    for (let i = 0; i < 120; i += 1) {
      await engineA.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootA.id,
        kind: "finding",
        title: `分页测试记录 #${i}`,
        payload: {
          body: "稳定分页 稳定分页 稳定分页 稳定分页 稳定分页 稳定分页",
        },
        occurredAt: i % 2 === 0 ? `2026-11-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z` : null,
      });
    }
    const fillerA = Array.from({ length: 80 }, (_, idx) => `背景段落${idx}`).join(" ");
    const lowTfRuleA = await engineA.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootA.id,
      kind: "rule",
      title: "稳定分页总则",
      payload: { body: `${fillerA} 系统必须保证稳定分页无重复无漏项。` },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });

    const singleShot = await engineA.sea.search({
      actor: agentWorker,
      viewerRealmId: rootA.id,
      query: "稳定分页",
      limit: 121,
    });
    const singleIds = singleShot.items.map((it) => it.id);
    expect(singleIds).toHaveLength(121);
    expect(new Set(singleIds).size).toBe(121);
    expect(singleIds[0]).toBe(lowTfRuleA.id);
    expect(singleShot.nextCursor).toBeNull();

    const paginatedIds: string[] = [];
    let cursor: string | undefined = undefined;
    let pageCount = 0;
    let lastNextCursor: string | null = null;
    while (pageCount < 100) {
      pageCount += 1;
      const pageRes = await engineA.sea.search({
        actor: agentWorker,
        viewerRealmId: rootA.id,
        query: "稳定分页",
        limit: 4,
        cursor,
      });
      paginatedIds.push(...pageRes.items.map((it) => it.id));
      lastNextCursor = pageRes.nextCursor;
      if (pageRes.nextCursor === null) break;
      cursor = pageRes.nextCursor;
    }

    expect(pageCount).toBe(31); // ceil(121 / 4) === 31 pages
    expect(lastNextCursor).toBeNull();
    expect(paginatedIds).toHaveLength(121);
    expect(new Set(paginatedIds).size).toBe(121);
    expect(paginatedIds[0]).toBe(lowTfRuleA.id);
    expect(paginatedIds).toEqual(singleIds);

    // Part B: 520 findings + 1 low-TF rule (totalMatched=521, capped ranked pool=501) —
    // paginating across the ranked pool boundary terminates cleanly with nextCursor === null & 0 duplicates
    const engineB = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t12b-"),
      enableVector: false,
    });
    openEngines.push(engineB);
    const { rootRealm: rootB } = engineB.ledger.createOrg({
      name: "PaginationCapOrg",
      policy: "open",
    });

    const fillerB = Array.from({ length: 120 }, (_, idx) => `冗余背景段${idx}`).join(" ");
    const lowTfRuleB = await engineB.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootB.id,
      kind: "rule",
      title: "截断边界守则",
      payload: { body: `${fillerB} 所有长列表必须遵守边界分页安全终止规范。` },
      occurredAt: "2025-01-01T10:00:00.000Z",
    });
    for (let i = 0; i < 520; i += 1) {
      await engineB.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: rootB.id,
        kind: "finding",
        title: `截断边界记录 #${i}`,
        payload: {
          body: "边界分页 边界分页 边界分页 边界分页 边界分页 边界分页 边界分页 边界分页",
        },
        occurredAt: `2026-11-29T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }

    // Page 1 verifies verified walkable totalMatched=501, candidateBound=521, and rule #1
    const firstCapPage = await engineB.sea.search({
      actor: agentWorker,
      viewerRealmId: rootB.id,
      query: "边界分页",
      limit: 4,
    });
    expect(firstCapPage.totalMatched).toBe(501);
    expect(firstCapPage.resultsCapped).toBe(true);
    expect(firstCapPage.walkableCount).toBe(501);
    expect(firstCapPage.candidateBound).toBe(521);
    expect(firstCapPage.items[0]?.id).toBe(lowTfRuleB.id);
    expect(firstCapPage.nextCursor).toMatch(/^s2:4:lexical:[0-9a-f]{16}$/);

    // Walk across the entire 501-item ranked pool boundary using real issued bound s2 cursors
    const cursorOffset = (cur: string) => Number(cur.split(":")[1]!);
    const boundaryIds: string[] = [];
    let bCursor: string | undefined = undefined;
    let bSteps = 0;
    let bLastCursor: string | null = null;
    while (bSteps < 10) {
      bSteps += 1;
      const p = await engineB.sea.search({
        actor: agentWorker,
        viewerRealmId: rootB.id,
        query: "边界分页",
        limit: 200,
        ...(bCursor ? { cursor: bCursor } : {}),
      });
      expect(p.totalMatched).toBe(501);
      expect(p.candidateBound).toBe(521);
      boundaryIds.push(...p.items.map((it) => it.id));
      bLastCursor = p.nextCursor;
      if (p.nextCursor === null) break;
      if (bCursor) {
        expect(cursorOffset(p.nextCursor)).toBeGreaterThan(cursorOffset(bCursor));
      }
      bCursor = p.nextCursor;
    }

    expect(bSteps).toBe(3);
    expect(bLastCursor).toBeNull();
    expect(boundaryIds).toHaveLength(501);
    expect(new Set(boundaryIds).size).toBe(501);
    expect(boundaryIds[0]).toBe(lowTfRuleB.id);

    // Forging an edited offset (A-P2-2) onto an issued cursor MUST be rejected cleanly
    const tamperedCursor = firstCapPage.nextCursor!.replace(/^s2:4:/, "s2:501:");
    await expect(
      engineB.sea.search({
        actor: agentWorker,
        viewerRealmId: rootB.id,
        query: "边界分页",
        limit: 10,
        cursor: tamperedCursor,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  }, 25_000);

  it("13. P1 #1 regression — colloquial draft title (dated & undated) NEVER hijacks Tier 4 over official rule", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t13-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "ColloquialDraftOrg",
      policy: "open",
    });

    const repeatSpam = Array.from({ length: 24 }, () => "发生产 怎么发生产").join(" ");
    const undatedColloquial = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "怎么发生产：试点手记",
      payload: { body: repeatSpam },
      occurredAt: null,
    });
    const datedColloquial = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "怎么发生产：试点手记",
      payload: { body: `${repeatSpam} 补充复盘记录` },
      occurredAt: "2026-11-28T10:00:00.000Z",
    });
    const officialRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "生产部署审批规范",
      payload: { body: "发生产前应完成审批和回滚计划。" },
      occurredAt: "2026-11-20T10:00:00.000Z",
    });

    for (const q of ["怎么发生产", "为什么发生产"]) {
      const res = await engine.sea.search({
        actor: agentWorker,
        viewerRealmId: rootRealm.id,
        query: q,
        limit: 10,
      });
      expect(res.items.map((i) => i.id), `query=${q}`).toEqual([
        officialRule.id,
        datedColloquial.id,
        undatedColloquial.id,
      ]);
      // All three stay in Tier 3; authorityBand strictly separates rule (3) > dated finding (1) > undated finding (0)
      expect(Math.floor(res.items[0]!.score / 1000)).toBe(3);
      expect(Math.floor(res.items[1]!.score / 1000)).toBe(3);
      expect(Math.floor(res.items[2]!.score / 1000)).toBe(3);
    }
  });

  it("14. P1 #2 regression & strict exact-title boundaries: exact record title beats suffixed follow-up, 1-char mismatch stays Tier 3, undated title match loses to dated body match, seabed synthetic title never enters Tier 4", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t14-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "ExactTitleBoundaryOrg",
      policy: "open",
    });

    const repeatOrig = Array.from({ length: 24 }, () => "蓝绿切换演练草稿").join(" ");
    const exactDraft = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "蓝绿切换演练草稿",
      payload: { body: "初版演练草稿内容。" },
      occurredAt: null,
    });
    const suffixedFollowup = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "蓝绿切换演练草稿：后续评审纪要",
      payload: { body: repeatOrig },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });

    // 14a. Exact title query: literal exact-title undated record enters Tier 4 and beats dated suffixed follow-up (Tier 3)
    const exactRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "蓝绿切换演练草稿",
      limit: 5,
    });
    expect(exactRes.items.map((i) => i.id)).toEqual([
      exactDraft.id,
      suffixedFollowup.id,
    ]);
    expect(Math.floor(exactRes.items[0]!.score / 1000)).toBe(4);
    expect(Math.floor(exactRes.items[1]!.score / 1000)).toBe(3);

    // 14b. 1-char mismatch ("蓝绿切换演练草") MUST NOT enter Tier 4
    const mismatchRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "蓝绿切换演练草",
      limit: 5,
    });
    for (const it of mismatchRes.items) {
      expect(Math.floor(it.score / 1000)).toBeLessThan(4);
    }
    expect(Math.floor(mismatchRes.items[0]!.score / 1000)).toBe(3);

    // 14c. Undated title-matched finding loses to dated body-matched finding (authorityBand 0 vs 1)
    const undatedTitleFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "熔断降级阈值：历史备忘",
      payload: { body: "熔断降级阈值 熔断降级阈值 熔断降级阈值" },
      occurredAt: null,
    });
    const datedBodyFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "线上稳定性复盘",
      payload: { body: "复盘确认了核心接口的熔断降级阈值配置。" },
      occurredAt: "2026-11-25T10:00:00.000Z",
    });
    const bandRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "熔断降级阈值",
      limit: 5,
    });
    expect(bandRes.items.map((i) => i.id)).toEqual([
      datedBodyFinding.id,
      undatedTitleFinding.id,
    ]);
    expect(Math.floor(bandRes.items[0]!.score / 1000)).toBe(3);
    expect(Math.floor(bandRes.items[1]!.score / 1000)).toBe(3);

    // 14d. Seabed raw entry whose synthetic title ("evidence:canary-synth-topic") matches query verbatim NEVER enters Tier 4
    const seabedExact = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      topicId: "canary-synth-topic",
      text: "Raw log referencing evidence:canary-synth-topic directly.",
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    expect(normalizeExactTitle(`evidence:${seabedExact.topicId}`)).toBe(
      normalizeExactTitle("evidence:canary-synth-topic"),
    );
    const seabedRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "evidence:canary-synth-topic",
      limit: 5,
    });
    const seaHit = seabedRes.items.find((i) => i.id === seabedExact.id)!;
    expect(seaHit).toBeDefined();
    expect(Math.floor(seaHit.score / 1000)).toBeLessThan(4);

    // 14e. Superseded record with exact title NEVER hijacks Tier 4 over its active successor under --history
    const oldExact = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "旧版发版方案",
      payload: { body: "旧版方案正文" },
      occurredAt: "2026-10-01T10:00:00.000Z",
    });
    const activeReplacement = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "旧版发版方案（已被新版替代）",
      payload: { body: "取代旧版发版方案后的现行流程" },
      supersedesId: oldExact.id,
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    const histRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: rootRealm.id,
      query: "旧版发版方案",
      history: true,
      limit: 5,
    });
    expect(histRes.items[0]?.id).toBe(activeReplacement.id);
    const oldHit = histRes.items.find((i) => i.id === oldExact.id)!;
    expect(Math.floor(oldHit.score / 1000)).toBeLessThan(4);
  });

  it("15. Declarative ranking table property test: comparator sign === display score sign & floor(score/1000) === coverageTier across all 10 non-recency dimensions", () => {
    // 15a. Verify sibling bucket key includes every dimension strictly preceding isOlderSameObjectSibling
    const siblingIdx = SEARCH_RANKING_SPEC.findIndex(
      (d) => d.key === "isOlderSameObjectSibling",
    );
    expect(siblingIdx).toBe(8);
    expect(SEARCH_RANKING_SPEC.map((d) => d.key)).toEqual([
      "coverageTier",
      "coverageRatioBand",
      "lexicalMatchFlag",
      "statusPriority",
      "authorityBand",
      "titleAllCoveredFlag",
      "relevanceBand",
      "authorityTier",
      "isOlderSameObjectSibling",
      "focusFlag",
    ]);
    for (let i = 0; i < SEARCH_RANKING_SPEC.length; i += 1) {
      expect(SEARCH_RANKING_SPEC[i]!.inSiblingBucket).toBe(i < siblingIdx);
    }

    // 15b. Adversarial extremal boundary tests for EVERY dimension i (min-above vs max-below)
    for (let i = 0; i < SEARCH_RANKING_SPEC.length; i += 1) {
      const dim = SEARCH_RANKING_SPEC[i]!;
      const higher: Record<string, number> = {};
      const lower: Record<string, number> = {};
      for (let j = 0; j < SEARCH_RANKING_SPEC.length; j += 1) {
        const d = SEARCH_RANKING_SPEC[j]!;
        if (j < i) {
          higher[d.key] = d.min;
          lower[d.key] = d.min;
        } else if (j === i) {
          // Smallest 1-step advantage on dimension i
          if (d.direction === "desc") {
            higher[d.key] = d.min + 1;
            lower[d.key] = d.min;
          } else {
            higher[d.key] = d.min;
            lower[d.key] = d.min + 1;
          }
        } else {
          // Worst possible values on all lower dimensions for `higher`, best possible for `lower`
          if (d.direction === "desc") {
            higher[d.key] = d.min;
            lower[d.key] = d.max;
          } else {
            higher[d.key] = d.max;
            lower[d.key] = d.min;
          }
        }
      }
      const a = higher as unknown as SearchRankingKeys;
      const b = lower as unknown as SearchRankingKeys;
      const cmp = compareRankedCandidatesNonRecency(a, b);
      const sa = computeRankedCandidateDisplayScore(a);
      const sb = computeRankedCandidateDisplayScore(b);
      expect(cmp, `dim=${dim.key}`).toBeLessThan(0);
      expect(sa, `dim=${dim.key} score overflow`).toBeGreaterThan(sb);
      expect(Math.sign(cmp)).toBe(Math.sign(sb - sa));
      expect(Math.floor(sa / 1000)).toBe(a.coverageTier);
      expect(Math.floor(sb / 1000)).toBe(b.coverageTier);
      if (i < siblingIdx) {
        expect(buildSiblingBucketKey(a)).not.toBe(buildSiblingBucketKey(b));
      } else {
        expect(buildSiblingBucketKey(a)).toBe(buildSiblingBucketKey(b));
      }
    }

    // 15c. Deterministic PRNG sweep over 2,000 random candidate pairs across full domain
    let seed = 0x5eed_0886;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const randomCandidate = (): SearchRankingKeys => {
      const obj: Record<string, number> = {};
      for (const d of SEARCH_RANKING_SPEC) {
        const span = d.max - d.min + 1;
        obj[d.key] = d.min + Math.floor(nextRand() * span);
      }
      return obj as unknown as SearchRankingKeys;
    };

    for (let t = 0; t < 2000; t += 1) {
      const a = randomCandidate();
      const b = randomCandidate();
      const cmp = compareRankedCandidatesNonRecency(a, b);
      const sa = computeRankedCandidateDisplayScore(a);
      const sb = computeRankedCandidateDisplayScore(b);
      expect(Math.floor(sa / 1000)).toBe(a.coverageTier);
      expect(Math.floor(sb / 1000)).toBe(b.coverageTier);
      expect(Math.sign(cmp)).toBe(Math.sign(sb - sa));
    }
  });

  it("16. P2 #1 regression — raw/seabed hit linked only to hidden sibling object in tree mode shows [unfiled] and counts in scopeSummary/Scope line without leaking hidden object", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t16-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "RawUnfiledTreeOrg",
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

    const svcRelease = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "service",
      name: "release-control",
    });
    const hiddenObjB = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: teamB.id,
      kind: "service",
      name: "hidden-ledger-vault",
    });

    const teamAFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      kind: "finding",
      title: "发布控制面观察记录",
      payload: { body: "canary-raw-unfiled-token 在 release-control 已验证。" },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: teamA.id,
      entryId: teamAFinding.id,
      objectId: svcRelease.id,
    });

    // Root raw evidence visible to /team-a (ancestor seabed), linked ONLY to hidden object under unmounted /team-b
    const rootRaw = await engine.ledger.captureSeabed({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      kind: "evidence",
      topicId: "ops-audit",
      text: "canary-raw-unfiled-token 原始审计日志证据。",
      objectIds: [hiddenObjB.id],
      occurredAt: "2026-11-28T10:00:00.000Z",
    });

    const res = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: teamA.id,
      query: "canary-raw-unfiled-token",
      limit: 10,
    });
    expect(JSON.stringify(res)).not.toContain("hidden-ledger-vault");
    expect(JSON.stringify(res)).not.toContain(hiddenObjB.id);
    expect(res.items).toHaveLength(2);

    const rawHit = res.items.find((i) => i.id === rootRaw.id)!;
    expect(rawHit).toBeDefined();
    expect(rawHit.sourceType).toBe("seabed");
    expect(rawHit.objectRefs).toBeUndefined();
    expect(isUnfiledSearchHit(rawHit)).toBe(true);

    expect(res.scopeSummary).toEqual({
      objects: [{ ref: "service:release-control", count: 1 }],
      unfiledCount: 1,
    });

    const md = formatSearchMarkdown(res);
    expect(md).not.toContain("hidden-ledger-vault");
    expect(md).toContain(
      "Scope: hits span `service:release-control`×1, unfiled×1 — no single hit is universal; narrow with --about <ref>",
    );
    const rawLine = md.split("\n").find((l) => l.includes(rootRaw.id))!;
    expect(rawLine).toContain("[unfiled]");
  });

  it("17. End-to-end NFKC search alignment: fullwidth Latin/spaces match ASCII in both directions across FTS indexing, query parsing, JS scoring & Tier 4 exact title", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t17-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "NfkcSearchOrg",
      policy: "open",
    });
    const realmFw = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "fw-title",
      name: "Fullwidth Title Realm",
    });
    const realmAscii = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ascii-title",
      name: "ASCII Title Realm",
    });
    const realmBody = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "fw-body",
      name: "Fullwidth Body Realm",
    });

    // 17a. Fullwidth title + multiple spaces searched with ASCII query -> Tier 4 #1
    const fwRecord = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmFw.id,
      kind: "finding",
      title: "ＡＵＤＩＴ   ＴＩＴＬＥ",
      payload: { body: "Normalization record." },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    const resAsciiQuery = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: realmFw.id,
      in: "/fw-title",
      query: "audit title",
      limit: 5,
    });
    expect(resAsciiQuery.items[0]?.id).toBe(fwRecord.id);
    expect(resAsciiQuery.items[0]?.title).toBe("ＡＵＤＩＴ   ＴＩＴＬＥ");
    expect(Math.floor(resAsciiQuery.items[0]!.score / 1000)).toBe(4);

    // 17b. Reverse direction: ASCII title searched with fullwidth Latin + multiple spaces -> Tier 4 #1
    const asciiRecord = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmAscii.id,
      kind: "finding",
      title: "Audit Title",
      payload: { body: "ASCII record." },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });
    const resFwQuery = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: realmAscii.id,
      in: "/ascii-title",
      query: "ＡＵＤＩＴ   ＴＩＴＬＥ",
      limit: 5,
    });
    expect(resFwQuery.items[0]?.id).toBe(asciiRecord.id);
    expect(resFwQuery.items[0]?.title).toBe("Audit Title");
    expect(Math.floor(resFwQuery.items[0]!.score / 1000)).toBe(4);

    // 17c. Fullwidth body term (including long body > 2000 chars with ligature) searched with ASCII & vice versa -> Tier 3
    const longPrefix = "ﬁ ".repeat(1100); // > 2000 chars, NFKC expands 'ﬁ' (1 char) -> 'fi' (2 chars)
    const fwBodyRecord = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmBody.id,
      kind: "finding",
      title: "Circuit threshold note",
      payload: { body: `${longPrefix}Configured ＢＲＥＡＫＥＲ threshold at 50 percent.` },
      occurredAt: "2026-11-28T10:00:00.000Z",
    });
    const asciiBodyRecord = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: realmBody.id,
      kind: "finding",
      title: "Fallback note",
      payload: { body: "Configured breaker limit on edge node." },
      occurredAt: "2026-11-29T10:00:00.000Z",
    });

    const bodyAsciiRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: realmBody.id,
      in: "/fw-body",
      query: "breaker",
      limit: 5,
    });
    expect(new Set(bodyAsciiRes.items.map((i) => i.id))).toEqual(
      new Set([fwBodyRecord.id, asciiBodyRecord.id]),
    );
    for (const it of bodyAsciiRes.items) {
      expect(Math.floor(it.score / 1000)).toBe(3);
    }

    const bodyFwRes = await engine.sea.search({
      actor: agentWorker,
      viewerRealmId: realmBody.id,
      in: "/fw-body",
      query: "ＢＲＥＡＫＥＲ",
      limit: 5,
    });
    expect(new Set(bodyFwRes.items.map((i) => i.id))).toEqual(
      new Set([fwBodyRecord.id, asciiBodyRecord.id]),
    );
    for (const it of bodyFwRes.items) {
      expect(Math.floor(it.score / 1000)).toBe(3);
    }
  });

  it("18. Cycle-2 capped search 3-state honesty, vector Top-K cap without fabricated candidateBound, and lossless search replay via marked-rendered fenced sh block", async () => {
    // 18a. 3-state empty/cursor honesty (uncapped empty vs capped empty vs cursor past end)
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t18-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "Cycle2HonestyOrg",
      policy: "tree",
    });
    const capRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "cap",
      name: "Cap",
    });

    // State 1: uncapped empty
    const emptyUncapped = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      query: "nonexistentneedle999",
      in: "/cap",
    });
    expect(emptyUncapped.totalMatched).toBe(0);
    expect(emptyUncapped.resultsCapped).toBeUndefined();
    expect(emptyUncapped.message).toContain(
      "No matching entries found in searched scope",
    );
    const emptyUncappedMd = formatSearchMarkdown(emptyUncapped);
    expect(emptyUncappedMd).toContain("_(no matches)_");

    // State 2: capped empty (500 JS-rejected `agent-worker-bridge` + 1 real `agent-worker`)
    const realObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      kind: "service",
      name: "real-worker",
    });
    // Insert older real target BEFORE the 500 newer noise rows so it genuinely sits past the 500 scan cap
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      kind: "finding",
      title: "Real agent-worker target beyond scan cap",
      objectIds: [realObj.id],
      occurredAt: "2025-01-01T00:00:00.000Z",
    });
    for (let i = 0; i < 500; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: capRealm.id,
        kind: "finding",
        title: `Noise ${i} agent-worker-bridge`,
        occurredAt: `2026-11-29T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }

    const cappedEmpty = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      query: "agent-worker",
      in: "/cap",
    });
    expect(cappedEmpty.totalMatched).toBe(0);
    expect(cappedEmpty.resultsCapped).toBe(true);
    expect(cappedEmpty.walkableCount).toBe(0);
    expect(cappedEmpty.candidateBound).toBe(1);
    expect(cappedEmpty.message).toContain(
      "No verified matches within the scanned candidates in searched scope",
    );
    expect(cappedEmpty.message).not.toContain("No matching entries found");
    const cappedEmptyMd = formatSearchMarkdown(cappedEmpty);
    expect(cappedEmptyMd).toContain("_(no verified matches within scan cap)_");
    expect(cappedEmptyMd).not.toContain("_(no matches)_");
    expect(cappedEmptyMd).toContain("candidate bound: 1");

    // Narrowing with --about finds the real entry, and bound s2 cursor past end reports State 3
    const narrowedHit = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      query: "agent-worker",
      in: "/cap",
      about: "service:real-worker",
    });
    expect(narrowedHit.totalMatched).toBe(1);
    expect(narrowedHit.items).toHaveLength(1);

    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      kind: "finding",
      title: "Second real agent-worker target for cursor pagination",
      objectIds: [realObj.id],
    });
    const narrowedPage1 = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      query: "agent-worker",
      in: "/cap",
      about: "service:real-worker",
      limit: 1,
    });
    expect(narrowedPage1.nextCursor).toMatch(/^s2:1:lexical:[0-9a-f]{16}$/);
    const narrowedPage2 = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: capRealm.id,
      query: "agent-worker",
      in: "/cap",
      about: "service:real-worker",
      limit: 1,
      cursor: narrowedPage1.nextCursor!,
    });
    expect(narrowedPage2.totalMatched).toBe(2);
    expect(narrowedPage2.items).toHaveLength(1);
    expect(narrowedPage2.nextCursor).toBeNull();

    // Tampering cursor offset (s2:1:... -> s2:5:...) MUST be rejected by A-P2-2 offset binding
    const pastBoundCursor = narrowedPage1.nextCursor!.replace(
      /^s2:1:/,
      "s2:5:",
    );
    await expect(
      engine.sea.search({
        actor: humanAlice,
        viewerRealmId: capRealm.id,
        query: "agent-worker",
        in: "/cap",
        about: "service:real-worker",
        limit: 1,
        cursor: pastBoundCursor,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 18b. Vector Top-K capping (501 vectors) sets resultsCapped=true, OMITS candidateBound, and renders honest footer
    const uniformEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };
    const vecEngine = await createMindEngine({
      homeDir: makeTempDir("meru-v088-t18-vec-"),
      embedder: uniformEmbedder,
      vectorDimensions: 4,
    });
    openEngines.push(vecEngine);
    const { rootRealm: vecRoot } = vecEngine.ledger.createOrg({
      name: "VecCapOrg",
      policy: "open",
    });
    for (let i = 0; i < 501; i += 1) {
      await vecEngine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: vecRoot.id,
        kind: "finding",
        title: `Semantic document number ${i}`,
      });
    }
    let syncRes = await vecEngine.sea.syncEmbeddings({ batchSize: 200 });
    while (syncRes.remaining > 0) {
      syncRes = await vecEngine.sea.syncEmbeddings({ batchSize: 200 });
    }
    const vecRes = await vecEngine.sea.search({
      actor: humanAlice,
      viewerRealmId: vecRoot.id,
      query: "unrelatedsemanticprobe",
      limit: 5,
    });
    expect(vecRes.vectorUsed).toBe(true);
    expect(vecRes.totalMatched).toBe(500);
    expect(vecRes.resultsCapped).toBe(true);
    expect(vecRes.walkableCount).toBe(500);
    expect(vecRes.candidateBound).toBeUndefined();
    expect("candidateBound" in vecRes).toBe(false);
    const vecMd = formatSearchMarkdown(vecRes);
    expect(vecMd).toContain(
      "Results capped at 500 walkable match(es) (additional unverified candidates may exist beyond scan cap); narrow with --in, --about, or --kind.",
    );
    expect(vecMd).not.toContain("candidate bound:");

    // 18c. Lossless Search Replay: exact inSelector & aboutSelector, marked HTML rendering, dynamic fence, NUL/surrogate guard, bash + zsh replay
    const replayRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "replay",
      name: "Replay",
    });
    const viewerMountRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "viewer-mnt",
      name: "ViewerMnt",
    });
    engine.ledger.mountRealm({
      actor: humanAlice,
      viewerRealmId: viewerMountRealm.id,
      targetRealmId: replayRealm.id,
      scope: "all",
    });

    // Helper: render Markdown through real `marked` and decode the `<code class="language-sh">` command text
    const extractMarkedShellCmd = (md: string): string => {
      const html = marked.parse(md, { async: false }) as string;
      const m = /<pre><code class="language-sh">([\s\S]*?)<\/code><\/pre>/.exec(html);
      expect(m, `Expected fenced sh block in HTML:\n${html}`).not.toBeNull();
      return m![1]!
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trimEnd();
    };

    const parseShellArgv = (shell: "bash" | "zsh", cmd: string): string[] => {
      const invoked = cmd.replace(
        /^meru-mind\b/,
        `node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' --`,
      );
      const run = spawnSync(shell, ["-c", invoked], { encoding: "utf8" });
      expect(run.status, `${shell} failed on: ${cmd}\n${run.stderr}`).toBe(0);
      return JSON.parse(run.stdout) as string[];
    };

    // Case 1 (Sol Finding 5): `thing:Billing` with sibling lowercase `thing:billing` object
    const lowerObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "thing",
      name: "billing",
    });
    expect(lowerObj.id).toBeTruthy();
    const upperThing = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "thing",
      title: "Upper Billing Anchor",
      externalRef: "Billing",
    });
    const bill1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "finding",
      title: "needle a'b billing finding one",
      thingId: upperThing.id,
    });
    const bill2 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "finding",
      title: "needle a'b billing finding two",
      thingId: upperThing.id,
    });

    const billPage1 = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      in: replayRealm.id,
      about: "thing:Billing",
      query: "needle a'b",
      limit: 1,
    });
    expect(billPage1.totalMatched).toBe(2);
    expect(billPage1.in).toBe("/replay");
    expect(billPage1.inSelector).toBe(replayRealm.id);
    expect(billPage1.about).toBe("thing:billing");
    expect(billPage1.aboutSelector).toBe("thing:Billing");
    expect(billPage1.nextCursor).toMatch(/^s2:1:lexical:[0-9a-f]{16}$/);

    const billMd = formatSearchMarkdown(billPage1);
    const billCmd = extractMarkedShellCmd(billMd);
    expect(billCmd).toContain(`--in ${replayRealm.id}`);
    expect(billCmd).toContain("--about thing:Billing");
    expect(billCmd).toContain("-- 'needle a'\\''b'");

    for (const sh of ["bash", "zsh"] as const) {
      const argv = parseShellArgv(sh, billCmd);
      expect(argv).toEqual([
        "search",
        "--in",
        replayRealm.id,
        "--about",
        "thing:Billing",
        "--limit",
        "1",
        "--cursor",
        billPage1.nextCursor!,
        "--",
        "needle a'b",
      ]);
      const page2 = await engine.sea.search({
        actor: humanAlice,
        viewerRealmId: replayRealm.id,
        in: argv[2],
        about: argv[4],
        limit: Number(argv[6]),
        cursor: argv[8],
        query: argv[10]!,
      });
      expect(page2.totalMatched).toBe(2);
      expect(page2.items).toHaveLength(1);
      expect(page2.items[0]!.id).not.toBe(billPage1.items[0]!.id);
      expect([bill1.id, bill2.id]).toContain(page2.items[0]!.id);
    }

    // Case 2: `@obj/<encoded-id>`, ZWSP tag `--about`, and hostile Markdown queries (`*demo*`, triple backticks)
    const legacyObjId = "legacy/obj%id";
    engine.db.rawDb
      .prepare(
        `INSERT INTO objects (id, org_id, parent_object_id, realm_id, kind, name, scope, created_at)
         VALUES (?, ?, NULL, ?, 'service', 'legacy-enc', NULL, ?)`,
      )
      .run(legacyObjId, org.id, replayRealm.id, "2026-12-10T00:00:00.000Z");
    const enc1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "finding",
      title: "First *demo* ```fence``` entry",
      objectIds: [legacyObjId],
    });
    const enc2 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "finding",
      title: "Second *demo* ```fence``` entry",
      objectIds: [legacyObjId],
    });
    const encodedSelector = `@obj/${encodeURIComponent(legacyObjId)}`;
    const encPage1 = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      about: encodedSelector,
      query: "*demo* ```fence```",
      limit: 1,
    });
    expect(encPage1.totalMatched).toBe(2);
    expect(encPage1.aboutSelector).toBe(encodedSelector);
    expect(encPage1.nextCursor).toMatch(/^s2:1:lexical:[0-9a-f]{16}$/);
    const encMd = formatSearchMarkdown(encPage1);
    expect(encMd).toContain("````sh\n");
    const encCmd = extractMarkedShellCmd(encMd);
    for (const sh of ["bash", "zsh"] as const) {
      const argv = parseShellArgv(sh, encCmd);
      expect(argv).toEqual([
        "search",
        "--about",
        encodedSelector,
        "--limit",
        "1",
        "--cursor",
        encPage1.nextCursor!,
        "--",
        "*demo* ```fence```",
      ]);
      const page2 = await engine.sea.search({
        actor: humanAlice,
        viewerRealmId: replayRealm.id,
        about: argv[2],
        limit: Number(argv[4]),
        cursor: argv[6],
        query: argv[8]!,
      });
      expect(page2.totalMatched).toBe(2);
      expect([enc1.id, enc2.id]).toContain(page2.items[0]!.id);
      expect(page2.items[0]!.id).not.toBe(encPage1.items[0]!.id);
    }

    // Case 3: ZWSP in `--about` tag is preserved losslessly across marked + bash/zsh replay
    const zwTag = "tag:Alpha\u200bWidget";
    const zwRec1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "finding",
      title: "ZW tag replay item one",
      resourceTags: [zwTag],
    });
    const zwRec2 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      kind: "finding",
      title: "ZW tag replay item two",
      resourceTags: [zwTag],
    });
    const zwTagPage1 = await engine.sea.search({
      actor: humanAlice,
      viewerRealmId: replayRealm.id,
      about: zwTag,
      query: "ZW tag replay",
      limit: 1,
    });
    expect(zwTagPage1.totalMatched).toBe(2);
    const zwTagCmd = extractMarkedShellCmd(formatSearchMarkdown(zwTagPage1));
    expect(zwTagCmd).toContain("$'tag:Alpha\\xe2\\x80\\x8bWidget'");
    for (const sh of ["bash", "zsh"] as const) {
      const argv = parseShellArgv(sh, zwTagCmd);
      expect(argv[2]).toBe(zwTag);
      const page2 = await engine.sea.search({
        actor: humanAlice,
        viewerRealmId: replayRealm.id,
        about: argv[2],
        limit: Number(argv[4]),
        cursor: argv[6],
        query: argv[8]!,
      });
      expect(page2.totalMatched).toBe(2);
      expect([zwRec1.id, zwRec2.id]).toContain(page2.items[0]!.id);
      expect(page2.items[0]!.id).not.toBe(zwTagPage1.items[0]!.id);
    }

    // Case 4: Non-representable NUL or lone UTF-16 surrogate omits shell fence and emits explicit API/MCP note
    for (const badInput of [
      { label: "NUL query", patch: { query: "bad\u0000query" } },
      { label: "lone high surrogate", patch: { query: "bad\uD800query" } },
      { label: "lone low surrogate", patch: { aboutSelector: "tag:bad\uDC00tag" } },
    ]) {
      const unrepMd = formatSearchMarkdown({
        ...billPage1,
        ...badInput.patch,
        omittedCount: 1,
        nextCursor: "1",
      });
      expect(unrepMd, badInput.label).toContain(
        "... and 1 more (next cursor: `1`; CLI replay unavailable for NUL or lone-surrogate input; pass cursor via API/MCP; inspect: `meru-mind show <id>`)",
      );
      expect(unrepMd, badInput.label).not.toContain("```sh");
    }
  }, 30_000);
});
