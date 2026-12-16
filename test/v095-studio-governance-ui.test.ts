import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

interface FakeClassList {
  add: (...tokens: string[]) => void;
  remove: (...tokens: string[]) => void;
  toggle: (token: string, force?: boolean) => boolean;
  contains: (token: string) => boolean;
}

interface FakeEl {
  tagName: string;
  nodeType: number;
  className: string;
  classList: FakeClassList;
  dataset: Record<string, string>;
  attrs: Map<string, string>;
  style: Record<string, string>;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  childNodes: FakeEl[];
  parentNode: FakeEl | null;
  type?: string;
  title?: string;
  hidden?: boolean;
  disabled?: boolean;
  tabIndex?: number;
  _text: string;
  textContent: string;
  readonly children: FakeEl[];
  readonly firstChild: FakeEl | null;
  appendChild: (child: FakeEl) => FakeEl;
  removeChild: (child: FakeEl) => FakeEl;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (type: string, fn: (ev: unknown) => void) => void;
  click: () => void;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  _syncRulesPanel?: (animate?: boolean) => void;
}

function makeFakeEl(tag: string): FakeEl {
  const classes = new Set<string>();
  const syncClass = (el: FakeEl) => {
    el._syncingClass = true;
    el._className = Array.from(classes).join(" ");
    el._syncingClass = false;
  };
  const el: FakeEl & { _className?: string; _syncingClass?: boolean } = {
    tagName: tag.toUpperCase(),
    nodeType: tag === "#text" ? 3 : 1,
    _className: "",
    _syncingClass: false,
    get className() {
      return this._className || "";
    },
    set className(val: string) {
      this._className = String(val || "");
      classes.clear();
      for (const tok of this._className.split(/\s+/).filter(Boolean)) {
        classes.add(tok);
      }
    },
    classList: {
      add(...tokens: string[]) {
        for (const t of tokens) if (t) classes.add(t);
        syncClass(el);
      },
      remove(...tokens: string[]) {
        for (const t of tokens) classes.delete(t);
        syncClass(el);
      },
      toggle(token: string, force?: boolean) {
        const next = force !== undefined ? Boolean(force) : !classes.has(token);
        if (next) classes.add(token);
        else classes.delete(token);
        syncClass(el);
        return next;
      },
      contains(token: string) {
        return classes.has(token);
      },
    },
    dataset: {},
    attrs: new Map<string, string>(),
    style: {},
    listeners: new Map(),
    childNodes: [],
    parentNode: null,
    _text: "",
    get textContent(): string {
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    },
    set textContent(v: string) {
      this.childNodes.length = 0;
      this._text = String(v ?? "");
    },
    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    },
    get firstChild() {
      return this.childNodes[0] ?? null;
    },
    appendChild(child: FakeEl) {
      if (child.parentNode) {
        const idx = child.parentNode.childNodes.indexOf(child);
        if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    removeChild(child: FakeEl) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    setAttribute(k: string, v: string) {
      const val = String(v);
      this.attrs.set(k, val);
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    },
    getAttribute(k: string) {
      if (this.attrs.has(k)) return this.attrs.get(k) ?? null;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        return camel in this.dataset ? this.dataset[camel]! : null;
      }
      return null;
    },
    removeAttribute(k: string) {
      this.attrs.delete(k);
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    click() {
      for (const fn of this.listeners.get("click") ?? []) {
        fn({
          type: "click",
          target: this,
          currentTarget: this,
          preventDefault() {},
          stopPropagation() {},
        });
      }
    },
    querySelector(sel: string) {
      return this.querySelectorAll(sel)[0] ?? null;
    },
    querySelectorAll(sel: string) {
      const out: FakeEl[] = [];
      const matchesOne = (node: FakeEl, s: string): boolean => {
        if (node.nodeType !== 1) return false;
        const parts = s.trim().split(/\s+/);
        const last = parts[parts.length - 1]!;
        let rem = last;
        const tagMatch = /^[a-z][a-z0-9-]*/i.exec(rem);
        if (tagMatch) {
          if (node.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
          rem = rem.slice(tagMatch[0].length);
        }
        const classRe = /\.([a-z0-9_-]+)/gi;
        let cm: RegExpExecArray | null;
        while ((cm = classRe.exec(rem)) !== null) {
          if (!node.classList.contains(cm[1]!)) return false;
        }
        const attrRe = /\[([a-z0-9_-]+)(?:=["']([^"']*)["'])?\]/gi;
        let am: RegExpExecArray | null;
        while ((am = attrRe.exec(rem)) !== null) {
          const val = node.getAttribute(am[1]!);
          if (am[2] !== undefined) {
            if (val !== am[2]) return false;
          } else if (val === null) {
            return false;
          }
        }
        return true;
      };
      const walk = (root: FakeEl) => {
        for (const c of root.childNodes) {
          if (matchesOne(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function createFakeDoc() {
  const documentElement = makeFakeEl("html");
  const body = makeFakeEl("body");
  return {
    documentElement,
    body,
    createElement: (tag: string) => makeFakeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeFakeEl(tag),
    createTextNode: (txt: string) => {
      const n = makeFakeEl("#text");
      n._text = String(txt ?? "");
      return n;
    },
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };
}

let cachedShellSf: ts.SourceFile | null = null;

function extractBlock(source: string, anchor: string): string {
  if (!cachedShellSf || cachedShellSf.text !== source) {
    cachedShellSf = ts.createSourceFile(
      "app.js",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
  }
  for (const stmt of cachedShellSf.statements) {
    const txt = stmt.getText(cachedShellSf);
    if (txt.startsWith(anchor)) {
      return txt;
    }
  }
  throw new Error(`Top-level statement not found for anchor: ${anchor}`);
}

describe("v0.9.5 Slice 2b — Studio Governance Inventory Bar, Dual Tabs, kindMeta Hardening & v0.9.5 Release Parity", () => {
  it("1. Enforces v0.9.5 release parity, UI asset sync, OSS hygiene, zero emojis, SmoothSlots boundary & CSS contracts", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("0.9.8");
    expect(MERU_MIND_VERSION).toBe("0.9.8");
    expect(fs.readFileSync(path.resolve("src/version.ts"), "utf8")).toContain('return "0.9.8"');

    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
      "docs/deployment-and-frontend.md",
    ]) {
      const content = fs.readFileSync(path.resolve(rel), "utf8");
      expect(content).toContain("ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.8}");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.5");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.4");
    }

    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## [0.9.8] - 2026-12-16");
    expect(changelog).toContain("## [0.9.7] - 2026-12-15");
    expect(changelog).toContain("## [0.9.6] - 2026-12-14");
    expect(changelog).toContain("## [0.9.5] - 2026-12-11");
    expect(changelog.indexOf("## [0.9.6] - 2026-12-14")).toBeLessThan(
      changelog.indexOf("## [0.9.5] - 2026-12-11"),
    );
    expect(changelog.indexOf("## [0.9.5] - 2026-12-11")).toBeLessThan(
      changelog.indexOf("## [0.9.4] - 2026-12-10"),
    );

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
    expect(readme).toContain("- **`v0.9.5`**:");
    expect(readme).toContain("- **`v0.9.6`**:");
    expect(readme).toContain("- **`v0.9.7`**:");
    expect(readme).toContain("- **`v0.9.8`**:");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("已知局限（`v0.9.8`）");
    expect(readmeZh).toContain("已交付能力演进（`v0.2.0` → `v0.9.8`）");
    expect(readmeZh).toContain("- **`v0.9.5`**：");
    expect(readmeZh).toContain("- **`v0.9.6`**：");
    expect(readmeZh).toContain("- **`v0.9.7`**：");
    expect(readmeZh).toContain("- **`v0.9.8`**：");

    expect(fs.readFileSync(path.resolve("ARCHITECTURE.md"), "utf8")).toContain("(`v0.9.5`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.9.5`)");

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n").length;
    expect(skillLines).toBe(25);

    const { stdout: uiCheck } = await execFileAsync(process.execPath, [
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiCheck).toContain("in sync");

    const { stdout: ossCheck } = await execFileAsync(process.execPath, [
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossCheck).toContain("PASSED");

    // Zero emojis and zero raw HTML sinks in Studio shell JS
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_JS).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(/);

    // Preserve SmoothSlots v0.9.4 boundary
    const entriesSrc = extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection(");
    const rulesSrc = extractBlock(DEFAULT_SHELL_JS, "function buildRulesSection(");
    expect(entriesSrc).not.toContain("createSmoothSlotController(sec");
    expect(entriesSrc).toContain("createSmoothSlotController(listWrap");
    expect(rulesSrc).not.toContain("createSmoothSlotController");

    // CSS tokens & states for governance bar, over-budget warning, segmented tabs & methodology icon
    for (const cssMarker of [
      ".rules-whisper-banner.is-over-budget",
      ".governance-digest-chip",
      ".governance-tabs",
      ".governance-tab-btn",
      ".governance-tab-btn:focus-visible",
      ".signal-pill.is-over-budget",
      ".studio-entry-icon.kind-methodology",
    ]) {
      expect(DEFAULT_SHELL_CSS).toContain(cssMarker);
    }
  });

  it("2. Hardens kindMeta/recordKindMeta: methodologies get linear compass icon & label while forged finding extKind:'methodology' stays finding", () => {
    const doc = createFakeDoc();
    const state: Record<string, unknown> = { lang: "zh-CN", focusedEntryId: null };
    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      'const RULE_SUBTYPE_METHODOLOGY = "methodology";',
      extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
      extractBlock(DEFAULT_SHELL_JS, "function isBindingRule("),
      extractBlock(DEFAULT_SHELL_JS, "function isMethodologyRule("),
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function kindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function recordKindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function statusMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function buildStudioEntryRow("),
      "({ kindMeta, recordKindMeta, buildStudioEntryRow })",
    ].join("\n\n");

    const api = vm.runInNewContext(bundle, {
      document: doc,
      state,
      applyHighlightRanges: (t: string) => doc.createTextNode(t),
      getEntryObjectChips: () => [],
      formatAuthorName: (a: string) => a || "",
      formatRelativeTime: () => "today",
      buildAttachmentCountBadge: () => null,
      openEntryInCenter: async () => {},
      focusEntryInList: async () => {},
    }) as {
      kindMeta: (a: unknown, b?: unknown, c?: unknown) => { key: string; label: string; icon: (s?: number) => FakeEl };
      recordKindMeta: (item: unknown, fallback?: string) => { key: string; label: string; icon: (s?: number) => FakeEl };
      buildStudioEntryRow: (item: Record<string, unknown>) => FakeEl;
    };

    // Real methodology via extKind
    const m1 = api.recordKindMeta({ kind: "rule", extKind: "methodology" });
    expect(m1.key).toBe("methodology");
    expect(m1.label).toBe("方法论");
    expect(m1.icon(14).tagName).toBe("SVG");

    // Real methodology via guidanceKind
    const m2 = api.recordKindMeta({ kind: "rule", guidanceKind: "methodology" });
    expect(m2.key).toBe("methodology");
    expect(m2.label).toBe("方法论");

    // Guidance-only methodology item (no kind)
    const m3 = api.recordKindMeta({ guidanceKind: "methodology" });
    expect(m3.key).toBe("methodology");

    // Binding rules (null extKind + unknown legacy extKind fail-closed, including capital-M "Methodology")
    expect(api.recordKindMeta({ kind: "rule", extKind: null }).key).toBe("rule");
    expect(api.recordKindMeta({ kind: "rule", extKind: "legacy_unknown" }).key).toBe("rule");
    // P2-3 R1 regression: case-sensitive subtype classification + server guidanceKind:"binding" authority
    expect(
      api.recordKindMeta({ kind: "rule", extKind: "Methodology", guidanceKind: "binding" }).key,
    ).toBe("rule");
    expect(
      api.recordKindMeta({ kind: "rule", extKind: "Methodology" }).key,
    ).toBe("rule");
    expect(
      api.recordKindMeta({ kind: "rule", extKind: "methodology", guidanceKind: "binding" }).key,
    ).toBe("rule");
    expect(api.kindMeta("rule", "Methodology", "binding").key).toBe("rule");
    expect(api.kindMeta("rule", "Methodology").key).toBe("rule");

    // CRITICAL ANTI-FORGERY GUARD: finding/decision with extKind:"methodology" MUST NEVER resolve to rule or methodology!
    const forgedFinding = api.recordKindMeta({ kind: "finding", extKind: "methodology" });
    expect(forgedFinding.key).toBe("finding");
    expect(forgedFinding.label).toBe("发现");

    const doubleForgedFinding = api.recordKindMeta({
      kind: "finding",
      extKind: "methodology",
      guidanceKind: "methodology",
    });
    expect(doubleForgedFinding.key).toBe("finding");
    expect(doubleForgedFinding.label).toBe("发现");

    expect(api.recordKindMeta({ kind: "decision", extKind: "methodology" }).key).toBe("decision");

    // R2 P2-3 regression: real record objects MUST match `kind` case-sensitively (no `.toLowerCase()`),
    // while bare string mode stays compatible
    expect(api.kindMeta({ kind: "Finding" }).key).toBe("other");
    expect(api.recordKindMeta({ kind: "Finding" }).key).toBe("other");
    expect(api.kindMeta({ kind: "Decision" }).key).toBe("other");
    expect(api.kindMeta({ kind: " finding " }).key).toBe("other");
    expect(api.kindMeta({ kind: "finding" }).key).toBe("finding");
    expect(api.recordKindMeta({ kind: "finding" }).key).toBe("finding");
    expect(api.kindMeta("Finding").key).toBe("finding");

    // Tuple & string call forms
    expect(api.kindMeta("rule", "methodology").key).toBe("methodology");
    expect(api.kindMeta("finding", "methodology").key).toBe("finding");
    expect(api.kindMeta("methodology").key).toBe("methodology");

    // English labels
    state.lang = "en";
    expect(api.recordKindMeta({ kind: "rule", extKind: "methodology" }).label).toBe("Methodology");
    expect(api.recordKindMeta({ kind: "finding", extKind: "methodology" }).label).toBe("Finding");

    // Studio row uses recordKindMeta cleanly
    state.lang = "zh-CN";
    const methRow = api.buildStudioEntryRow({
      id: "rec_m1",
      kind: "rule",
      extKind: "methodology",
      title: "当发布生产 → 常规发版步骤",
      status: "active",
    });
    expect(methRow.querySelector(".studio-entry-icon.kind-methodology")).not.toBeNull();
    expect(methRow.querySelector(".studio-entry-icon")!.title).toBe("方法论");

    const forgedRow = api.buildStudioEntryRow({
      id: "rec_f1",
      kind: "finding",
      extKind: "methodology",
      title: "普通发现伪造 extKind",
      status: "active",
    });
    expect(forgedRow.querySelector(".studio-entry-icon.kind-finding")).not.toBeNull();
    expect(forgedRow.querySelector(".studio-entry-icon.kind-methodology")).toBeNull();
    expect(forgedRow.querySelector(".studio-entry-icon")!.title).toBe("发现");
  });

  it("3. Realm Governance Inventory Bar & [硬规矩 | 方法论] Dual Tabs use server-authoritative governanceStats, show overBudget warning, and never inline methodology body", () => {
    const doc = createFakeDoc();
    let fullRenderCalls = 0;
    const openedEntries: string[] = [];

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      activeRealmPath: "/ops",
      focusedEntryId: null,
      rulesBannerExpanded: false,
      realmGuidanceTab: "binding",
      realmMethodologies: [
        {
          id: "rec_meth_1",
          realmPath: "/ops",
          title: "当排查线上告警 → 四步定位法",
          source: "realm",
          sourceRef: "/ops",
          // Decoy body that must NEVER be rendered in list DOM
          body: "SECRET_BODY_MUST_NOT_INLINE_IN_REALM_LIST",
        },
        {
          id: "rec_meth_2",
          realmPath: "/",
          title: "当思考架构问题 → 上层抽象法",
          source: "realm",
          sourceRef: "/",
          body: "ANOTHER_SECRET_BODY",
        },
      ],
      realmGovernanceStats: {
        bindingCount: 5,
        ownBindingCount: 2,
        inheritedBindingCount: 3,
        objectScopedBindingCount: 1,
        ownLimit: 7,
        effectiveLimit: 8,
        titleCodePoints: 495,
        titleLimit: 480,
        methodologyCount: 2,
        pendingProposalsCount: 3,
        staleProposalsCount: 1,
        overBudget: true,
        warnings: ['Realm "/ops" binding rule titles total 495 chars (budget limit 480).'],
      },
      brief: {
        realm: { path: "/ops" },
        applicableGuidance: {
          version: 1,
          status: "complete",
          digest: "g1:a1b2c3d4e5f600112233445566778899aabbccddeeff00112233445566778899",
        },
        governanceStats: {
          bindingCount: 5,
          ownBindingCount: 2,
          inheritedBindingCount: 3,
          objectScopedBindingCount: 1,
          ownLimit: 7,
          effectiveLimit: 8,
          titleCodePoints: 495,
          titleLimit: 480,
          methodologyCount: 2,
          pendingProposalsCount: 3,
          staleProposalsCount: 1,
          overBudget: true,
          warnings: ['Realm "/ops" binding rule titles total 495 chars (budget limit 480).'],
        },
        middleMind: {
          realmRules: [
            { id: "rec_r_root", realmPath: "/", inherited: true, title: "根域铁律：生产逐项授权" },
            { id: "rec_r_own", realmPath: "/ops", inherited: false, title: "本域铁律：发布前必跑回读" },
          ],
          scopedObjectRules: [
            {
              id: "rec_r_obj",
              realmPath: "/ops",
              inherited: false,
              title: "网关变更必验白名单",
              objectRefs: ["service:gateway"],
            },
          ],
        },
      },
    };

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function clearEl("),
      extractBlock(DEFAULT_SHELL_JS, "function fmtNum("),
      extractBlock(DEFAULT_SHELL_JS, "function buildRulesWhisperBanner("),
      extractBlock(DEFAULT_SHELL_JS, "function buildRulesSection("),
      "({ buildRulesWhisperBanner, buildRulesSection })",
    ].join("\n\n");

    const api = vm.runInNewContext(bundle, {
      document: doc,
      state,
      openEntryInCenter: async (id: string) => {
        openedEntries.push(id);
      },
      makeIconBtn: () => makeFakeEl("button"),
      copyText: () => {},
      render: () => {
        fullRenderCalls += 1;
      },
    }) as {
      buildRulesWhisperBanner: (rules: unknown[]) => FakeEl | null;
      buildRulesSection: (rules: unknown[]) => FakeEl;
    };

    // Pass only 2 items in `rules` arg while governanceStats says bindingCount: 5 -> MUST use authoritative 5, NEVER items.length!
    const banner = api.buildRulesWhisperBanner([
      { id: "rec_r_root", inherited: true, title: "根域铁律：生产逐项授权" },
      { id: "rec_r_own", inherited: false, title: "本域铁律：发布前必跑回读" },
    ])!;
    expect(banner).not.toBeNull();
    expect(banner.classList.contains("is-over-budget")).toBe(true);
    expect(banner.dataset.overBudget).toBe("true");
    expect(banner.querySelector('[data-ui="governance-inventory-summary"]')!.textContent).toBe(
      "硬规矩 5 · 方法论 2 · 待收口提案 3（1 条过期）",
    );
    const digEl = banner.querySelector('[data-ui="governance-digest"]')!;
    expect(digEl.textContent).toBe("g1:a1b2c3d4e5f6");
    expect(digEl.dataset.digest).toBe("g1:a1b2c3d4e5f600112233445566778899aabbccddeeff00112233445566778899");

    const toggleBtn = banner.querySelector(".rules-whisper-toggle")!;
    expect(toggleBtn.title).toContain("495 chars (budget limit 480)");

    // Expand banner in-place -> zero full render
    toggleBtn.click();
    expect(fullRenderCalls).toBe(0);
    const tabs = banner.querySelector('[data-ui="governance-tabs"]')!;
    expect(tabs).not.toBeNull();
    const bindingBtn = tabs.querySelector('[data-tab="binding"]')!;
    const methBtn = tabs.querySelector('[data-tab="methodology"]')!;
    expect(bindingBtn.getAttribute("aria-selected")).toBe("true");
    expect(bindingBtn.textContent).toBe("硬规矩 (5)");
    expect(methBtn.getAttribute("aria-selected")).toBe("false");
    expect(methBtn.textContent).toBe("方法论 (2)");

    // Binding tab shows inherited, own, and object-scoped groups
    expect(banner.querySelector('[data-rule-group="inherited"]')).not.toBeNull();
    expect(banner.querySelector('[data-rule-group="own"]')).not.toBeNull();
    expect(banner.querySelector('[data-rule-group="scoped"]')).not.toBeNull();

    // Switch to Methodologies tab in-place -> zero full render, ONLY trigger titles + source pills, ZERO body text
    methBtn.click();
    expect(fullRenderCalls).toBe(0);
    expect(state.realmGuidanceTab).toBe("methodology");
    expect(methBtn.getAttribute("aria-selected")).toBe("true");
    expect(bindingBtn.getAttribute("aria-selected")).toBe("false");
    const methRows = banner.querySelectorAll('[data-ui="methodology-row"]');
    expect(methRows).toHaveLength(2);
    expect(methRows[0]!.textContent).toContain("当排查线上告警 → 四步定位法");
    expect(methRows[0]!.textContent).toContain("/ops");
    expect(banner.textContent).not.toContain("SECRET_BODY_MUST_NOT_INLINE");
    expect(banner.textContent).not.toContain("ANOTHER_SECRET_BODY");

    // Clicking a methodology row opens Reader with exact ID
    methRows[0]!.click();
    expect(openedEntries).toEqual(["rec_meth_1"]);

    // Rules section tab mirrors dual tabs cleanly
    const sec = api.buildRulesSection([]);
    expect(sec.querySelector('[data-ui="realm-rules-inventory-bar"]')!.classList.contains("is-over-budget")).toBe(true);
    expect(sec.querySelectorAll('[data-ui="methodology-row"]')).toHaveLength(2);
    expect(sec.textContent).not.toContain("SECRET_BODY_MUST_NOT_INLINE");
  });

  it("4. Object Page Governance Inventory Bar & [硬规矩 | 方法论] Dual Tabs render server-backed counts, preserve <meru-markdown>, and open methodology playbooks", () => {
    const doc = createFakeDoc();
    let fullRenderCalls = 0;
    const openedCalls: Array<{ id: string; opts: unknown }> = [];

    const card = {
      ref: "service:demo-api",
      kind: "service",
      name: "demo-api",
      realmPath: "/ops",
      object: { id: "obj_1", state: "active", scope: "Core API service" },
      rules: [
        { id: "rec_wall_1", title: "根域硬规矩", scopeSource: "realm", sourceRef: "/" },
        { id: "rec_obj_1", title: "对象硬规矩", scopeSource: "object", sourceRef: "service:demo-api" },
        { id: "rec_with_1", title: "关联对象硬规矩", scopeSource: "with", sourceRef: "service:db" },
      ],
      methodologies: [
        {
          id: "rec_obj_meth_1",
          realmPath: "/ops",
          title: "当变更 demo-api → 灰度回读 SOP",
          source: "object",
          sourceRef: "service:demo-api",
          body: "OBJECT_METHODOLOGY_BODY_MUST_NOT_APPEAR_IN_PANEL",
        },
      ],
      applicableGuidance: {
        version: 1,
        status: "complete",
        digest: "g1:001122334455",
      },
      governanceStats: {
        bindingCount: 3,
        ownBindingCount: 1,
        inheritedBindingCount: 0,
        objectScopedBindingCount: 2,
        ownLimit: 7,
        effectiveLimit: 8,
        titleCodePoints: 50,
        titleLimit: 480,
        methodologyCount: 1,
        pendingProposalsCount: 2,
        staleProposalsCount: 1,
        overBudget: true,
        warnings: ['Object "service:demo-api" exceeded custom budget warning.'],
      },
      activeDecisions: { items: [], totalCount: 0 },
      recentProposals: { items: [], totalCount: 0, olderCount: 0, windowDays: 30 },
      narrativeCard: {
        id: "dist_1",
        periodKey: "2026-12",
        narrativeMd: "Narrative markdown stays mounted",
        freshness: { status: "fresh", reasons: [] },
      },
      cardFreshness: { status: "fresh", reasons: [] },
      children: [],
      coOccurring: [],
      unfiledMentionsCount: 0,
    };

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      activeRealmPath: "/ops",
      realms: [{ path: "/ops", name: "Ops" }],
      selectedObject: card,
      objectMethodologies: card.methodologies,
      objectGovernanceStats: card.governanceStats,
      objectRulesExpanded: false,
      objectGuidanceTab: "binding",
      objectPeersExpanded: false,
      objectDecisionsExpanded: false,
      objectMentionsExpanded: false,
      objectMentionsLoading: false,
      objectMentionsItems: [],
      objectStaleCardExpanded: false,
      objectStaleCardLoading: false,
      objectEntries: [],
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectLoadError: null,
      objectRevalidating: false,
      objectEntriesHasMore: false,
      objectEntryKindFilter: "all",
      objectShowHistory: false,
      objectStreamSearchOpen: false,
      objectStreamSearchQuery: "",
      objectStreamSearch: { status: "idle", items: [], error: null },
      navEpoch: 1,
      serverChangeGen: 1,
      navProgressActive: false,
      inspectorOpen: false,
    };

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function kindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function clearEl("),
      extractBlock(DEFAULT_SHELL_JS, "function fmtNum("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectSignalBarEl("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      "({ buildObjectPage })",
    ].join("\n\n");

    const api = vm.runInNewContext(bundle, {
      document: doc,
      window: { location: { origin: "http://127.0.0.1:3800" } },
      state,
      activeObjectStreamSearchUpdater: null,
      activeObjectNarrativeMarkdownEl: null,
      teardownObjectNarrativeMarkdown: () => {},
      iconForObjectKind: () => makeFakeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      formatRelativeTime: () => "today",
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      getObjectActivePeers: () => [],
      buildObjectPeersPanelEl: () => null,
      buildObjectBriefSummaryRow: () => makeFakeEl("div"),
      buildStudioEntryRow: () => makeFakeEl("div"),
      makeIconBtn: (_ico: FakeEl, _t: string, onClick: () => void, cls = "") => {
        const b = makeFakeEl("button");
        b.className = cls;
        b.addEventListener("click", onClick);
        return b;
      },
      isImeComposingEvent: () => false,
      meetsAutoSearchMinQuery: () => true,
      isSearchServerStale: () => false,
      isObjectStreamSearchStale: () => false,
      openEntryInCenter: async (id: string, opts: unknown) => {
        openedCalls.push({ id, opts });
      },
      selectRealm: async () => {},
      selectObjectByRef: async () => {},
      openWriteModal: () => {},
      loadObjectMentions: async () => {},
      showToast: () => {},
      render: () => {
        fullRenderCalls += 1;
      },
    }) as { buildObjectPage: () => FakeEl };

    const page = api.buildObjectPage();
    doc.body.appendChild(page);
    const mdBefore = page.querySelector('[data-ui="object-narrative-markdown"]');

    const govBtn = page.querySelector('[data-ui="signal-rules-btn"]')!;
    expect(govBtn).not.toBeNull();
    expect(govBtn.classList.contains("is-over-budget")).toBe(true);
    expect(govBtn.title).toContain("exceeded custom budget warning");
    expect(govBtn.querySelector('[data-ui="governance-inventory-summary"]')!.textContent).toBe(
      "硬规矩 3 · 方法论 1 · 待收口提案 2（1 条过期）",
    );

    // Expand panel in-place -> zero full render, preserves <meru-markdown>
    govBtn.click();
    expect(fullRenderCalls).toBe(0);
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(mdBefore);

    const panel = page.querySelector('[data-ui="object-rules-panel"]')!;
    expect(panel).not.toBeNull();
    expect(panel.querySelector('[data-ui="governance-digest"]')!.textContent).toBe("g1:001122334455");
    expect(panel.querySelector('[data-rule-group="realm"]')).not.toBeNull();
    expect(panel.querySelector('[data-rule-group="object"]')).not.toBeNull();
    expect(panel.querySelector('[data-rule-group="with"]')).not.toBeNull();

    // Switch to Methodologies tab in-place
    const methTab = panel.querySelector('[data-tab="methodology"]')!;
    methTab.click();
    expect(fullRenderCalls).toBe(0);
    expect(state.objectGuidanceTab).toBe("methodology");
    const mRows = panel.querySelectorAll('[data-ui="methodology-row"]');
    expect(mRows).toHaveLength(1);
    expect(mRows[0]!.textContent).toContain("当变更 demo-api → 灰度回读 SOP");
    expect(mRows[0]!.textContent).toContain("service:demo-api");
    expect(panel.textContent).not.toContain("OBJECT_METHODOLOGY_BODY_MUST_NOT_APPEAR_IN_PANEL");

    // Clicking methodology row opens reader with { fromObject: true }
    mRows[0]!.click();
    expect(openedCalls).toEqual([{ id: "rec_obj_meth_1", opts: { fromObject: true } }]);

    // Methodology-only object (0 binding rules, 1 methodology) still renders button & expands cleanly
    card.rules = [];
    card.governanceStats.bindingCount = 0;
    card.governanceStats.overBudget = false;
    state.objectRulesExpanded = true;
    const methOnlyPage = api.buildObjectPage();
    expect(methOnlyPage.querySelector('[data-ui="signal-rules-btn"]')).not.toBeNull();
    expect(methOnlyPage.querySelector('[data-ui="object-rules-panel"]')).not.toBeNull();
  });

  it("5. Synchronously clears realmMethodologies/objectMethodologies and resets tabs to 'binding' on realm and object switches", async () => {
    const doc = createFakeDoc();
    let resolveRealmBrief!: (val: unknown) => void;
    let resolveObjectShow!: (val: unknown) => void;

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      activeRealmPath: "/alpha",
      activeTab: "entries",
      selectRealmSeq: 0,
      bgRefreshSeq: 0,
      foregroundRealmInFlight: 0,
      navEpoch: 1,
      serverChangeGen: 1,
      objectMetaReqSeq: 0,
      pulseListSeq: 0,
      pulseApplySeq: 0,
      pumpPulseRefreshSeq: 0,
      pulseAppliedRefreshSeq: 0,
      focusedRevalGen: 0,
      unfiledReqSeq: 0,
      objectEntriesReqSeq: 0,
      objectMentionsReqSeq: 0,
      rulesBannerExpanded: true,
      realmGuidanceTab: "methodology",
      realmMethodologies: [{ id: "rec_stale_alpha", realmPath: "/alpha", title: "Alpha-only methodology" }],
      realmGovernanceStats: {
        bindingCount: 2,
        methodologyCount: 1,
        pendingProposalsCount: 0,
        staleProposalsCount: 0,
        overBudget: false,
        warnings: [],
      },
      brief: {
        realm: { path: "/alpha" },
        governanceStats: { bindingCount: 2, methodologyCount: 1, pendingProposalsCount: 0, staleProposalsCount: 0, overBudget: false, warnings: [] },
        middleMind: {
          rules: { items: [{ id: "r_a", title: "Alpha rule" }] },
          methodologies: [{ id: "rec_stale_alpha", realmPath: "/alpha", title: "Alpha-only methodology" }],
        },
      },
      selectedObject: {
        ref: "service:alpha",
        methodologies: [{ id: "rec_obj_stale", title: "Stale object methodology" }],
      },
      objectMethodologies: [{ id: "rec_obj_stale", title: "Stale object methodology" }],
      objectGovernanceStats: { bindingCount: 1, methodologyCount: 1, pendingProposalsCount: 0, staleProposalsCount: 0, overBudget: false, warnings: [] },
      objectGuidanceTab: "methodology",
      objectRulesExpanded: true,
      objectScopeCache: new Map(),
      objectAliasesCache: new Map(),
      visibleObjects: [],
      canvasSearch: { active: false },
      realmSearch: { status: "idle", items: [], highlights: {} },
      objectStreamSearch: { status: "idle", items: [], highlights: {} },
      whoami: { noPulse: true },
      inspectorPinned: false,
      unfiledTriageOpen: false,
      realmEntries: [],
      realmObjects: [],
      inboxEntries: [],
      objectEntries: [],
    };

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function clearEl("),
      extractBlock(DEFAULT_SHELL_JS, "function fmtNum("),
      extractBlock(DEFAULT_SHELL_JS, "function buildRulesWhisperBanner("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectRealm("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef("),
      "({ buildRulesWhisperBanner, selectRealm, selectObjectByRef })",
    ].join("\n\n");

    const api = vm.runInNewContext(bundle, {
      document: doc,
      state,
      activeCanvasSearchUpdater: null,
      activeRealmSearchUpdater: null,
      activeObjectStreamSearchUpdater: null,
      advanceNavEpoch: () => ++(state.navEpoch as number),
      cancelActiveTabInkAnim: () => {},
      startWorkspaceNavProgress: () => null,
      stopWorkspaceNavProgress: () => {},
      expandAncestorsForPath: () => {},
      closePopover: () => {},
      invalidateSearchGeneration: () => {},
      resetRealmSearch: () => {},
      resetObjectStreamSearch: () => {},
      teardownStudioReader: () => {},
      teardownObjectNarrativeMarkdown: () => {},
      normalizeTabParam: (t: string) => t,
      cacheObjectScopesFromBriefAndRealm: () => {},
      revealObjectInSidebar: () => {},
      applyPulsePayload: () => {},
      updatePresencePanel: () => {},
      syncUrlFromState: () => {},
      syncStudioSelfCursor: async () => {},
      loadRealmEntries: async () => ({ ok: true }),
      loadObjectEntries: async () => ({ ok: true, stale: false, deferred: true, items: [], total: 0 }),
      render: () => {},
      renderWithNav: () => {},
      showToast: () => {},
      client: {
        brief: () => new Promise((res) => { resolveRealmBrief = res; }),
        ls: async () => ({ objects: [], items: [] }),
        show: () => new Promise((res) => { resolveObjectShow = res; }),
        pulse: { list: async () => ({ pulses: [] }) },
      },
      Promise, Map, Set, Math, Array, Date, String, Boolean, Number,
    }) as {
      buildRulesWhisperBanner: (r: unknown[]) => FakeEl | null;
      selectRealm: (p: string) => Promise<void>;
      selectObjectByRef: (ref: string) => Promise<boolean>;
    };

    // 1. Start realm switch /alpha -> /beta (do NOT resolve network yet!)
    const realmSwitchPromise = api.selectRealm("/beta");

    // Synchronously cleared BEFORE network resolves -> zero stale flash!
    expect(state.activeRealmPath).toBe("/beta");
    expect(state.realmMethodologies).toEqual([]);
    expect(state.realmGovernanceStats).toBeNull();
    expect(state.realmGuidanceTab).toBe("binding");
    expect(state.rulesBannerExpanded).toBe(false);
    expect(state.objectMethodologies).toEqual([]);
    expect(state.objectGovernanceStats).toBeNull();
    expect(state.objectGuidanceTab).toBe("binding");
    expect(state.objectRulesExpanded).toBe(false);
    // Mid-flight render MUST NOT flash /alpha's stale banner!
    expect(api.buildRulesWhisperBanner([])).toBeNull();

    // Resolve /beta brief with 0 methodologies and 1 binding rule
    resolveRealmBrief({
      refType: "realm",
      brief: {
        realm: { path: "/beta" },
        governanceStats: {
          bindingCount: 1,
          methodologyCount: 0,
          pendingProposalsCount: 0,
          staleProposalsCount: 0,
          overBudget: false,
          warnings: [],
        },
        middleMind: {
          rules: { items: [{ id: "r_beta", title: "Beta rule" }] },
          methodologies: [],
        },
      },
    });
    await realmSwitchPromise;
    expect(state.realmMethodologies).toEqual([]);
    expect((state.realmGovernanceStats as { bindingCount: number }).bindingCount).toBe(1);

    // 2. Object switch: seed object A with methodology + methodology tab active -> switch to object B with 0 methodologies
    state.selectedObject = { ref: "service:obj-a" };
    state.objectMethodologies = [{ id: "rec_m_a", title: "Obj A methodology" }];
    state.objectGovernanceStats = { bindingCount: 1, methodologyCount: 1, pendingProposalsCount: 0, staleProposalsCount: 0, overBudget: false, warnings: [] };
    state.objectGuidanceTab = "methodology";
    state.objectRulesExpanded = true;

    const objSwitchPromise = api.selectObjectByRef("service:obj-b");
    resolveObjectShow({
      refType: "object",
      card: {
        ref: "service:obj-b",
        kind: "service",
        name: "obj-b",
        realmPath: "/beta",
        rules: [{ id: "r_beta", title: "Beta rule", scopeSource: "realm", sourceRef: "/beta" }],
        methodologies: [],
        governanceStats: {
          bindingCount: 1,
          methodologyCount: 0,
          pendingProposalsCount: 0,
          staleProposalsCount: 0,
          overBudget: false,
          warnings: [],
        },
      },
    });
    await objSwitchPromise;

    expect(state.objectMethodologies).toEqual([]);
    expect((state.objectGovernanceStats as { methodologyCount: number }).methodologyCount).toBe(0);
    expect(state.objectGuidanceTab).toBe("binding");
    expect(state.objectRulesExpanded).toBe(false);
  });

  it("6. Cycle-2 R3 P2-4 regression: Object Page renders body-free hard_stale status notice when narrativeCard is absent (cascade-retracted card_object) with zero retracted body or dead expand button", () => {
    const doc = createFakeDoc();
    const card: Record<string, unknown> = {
      ref: "service:retracted-api",
      kind: "service",
      name: "retracted-api",
      realmPath: "/ops",
      object: {
        id: "obj_retracted_api",
        kind: "service",
        name: "retracted-api",
        scope: "Retracted summary card test object",
        state: "active",
      },
      rules: [],
      methodologies: [],
      governanceStats: {
        bindingCount: 0,
        ownBindingCount: 0,
        inheritedBindingCount: 0,
        objectScopedBindingCount: 0,
        ownLimit: 7,
        effectiveLimit: 8,
        titleCodePoints: 0,
        titleLimit: 480,
        methodologyCount: 0,
        pendingProposalsCount: 0,
        staleProposalsCount: 0,
        overBudget: false,
        warnings: [],
      },
      applicableGuidance: { version: 1, status: "complete", digest: "g1:0000000000000000000000000000000000000000000000000000000000000000" },
      narrativeCard: undefined,
      cardFreshness: {
        status: "hard_stale",
        reasons: [{ kind: "rule_removed", entryId: "rec_redacted_rule_99" }],
        removedRuleIds: ["rec_redacted_rule_99"],
        summaryLine: "Rule rec_redacted_rule_99 is no longer active",
      },
      activeDecisions: [],
      activeDecisionsTotal: 0,
      recentProposals: [],
      recentProposalsTotal: 0,
      olderProposalsCount: 0,
      children: [],
      coOccurring: [],
    };

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      activeRealmPath: "/ops",
      selectedObject: card,
      objectMethodologies: [],
      objectGovernanceStats: card.governanceStats,
      objectRulesExpanded: false,
      objectGuidanceTab: "binding",
      objectDecisionsExpanded: false,
      objectMentionsExpanded: false,
      objectMentionsLoading: false,
      objectMentionsItems: [],
      objectStaleCardExpanded: false,
      objectStaleCardLoading: false,
      objectEntries: [],
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectLoadError: null,
      objectRevalidating: false,
      objectEntriesHasMore: false,
      objectEntryKindFilter: "all",
      objectShowHistory: false,
      objectStreamSearchOpen: false,
      objectStreamSearchQuery: "",
      objectStreamSearch: { status: "idle", items: [], error: null },
      navEpoch: 1,
      serverChangeGen: 1,
      navProgressActive: false,
      inspectorOpen: false,
    };

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function kindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function clearEl("),
      extractBlock(DEFAULT_SHELL_JS, "function fmtNum("),
      extractBlock(DEFAULT_SHELL_JS, "function formatFreshnessSummary("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectSignalBarEl("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      "({ buildObjectPage })",
    ].join("\n\n");

    const api = vm.runInNewContext(bundle, {
      document: doc,
      window: { location: { origin: "http://127.0.0.1:3800" } },
      state,
      activeObjectStreamSearchUpdater: null,
      activeObjectNarrativeMarkdownEl: null,
      teardownObjectNarrativeMarkdown: () => {},
      iconForObjectKind: () => makeFakeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      formatRelativeTime: () => "today",
      canCookieWriteInRealm: () => true,
      getObjectActivePeers: () => [],
      buildObjectPeersPanelEl: () => null,
      buildObjectBriefSummaryRow: () => makeFakeEl("div"),
      buildStudioEntryRow: () => makeFakeEl("div"),
      makeIconBtn: () => makeFakeEl("button"),
      isImeComposingEvent: () => false,
      meetsAutoSearchMinQuery: () => true,
      isSearchServerStale: () => false,
      isObjectStreamSearchStale: () => false,
      openEntryInCenter: async () => {},
      selectRealm: async () => {},
      selectObjectByRef: async () => {},
      openWriteModal: () => {},
      loadObjectMentions: async () => {},
      showToast: () => {},
      render: () => {},
    }) as { buildObjectPage: () => FakeEl };

    // 1. ZH-CN with `rule_removed` reason -> body-free hard_stale section + banner, ZERO body, ZERO expand button
    const zhPage = api.buildObjectPage();
    const zhSec = zhPage.querySelector('[data-section="object-narrative-card"]')!;
    expect(zhSec).not.toBeNull();
    expect(zhSec.dataset.freshness).toBe("hard_stale");
    expect(zhSec.dataset.retracted).toBe("true");
    const zhBadge = zhSec.querySelector('[data-ui="card-freshness-badge"]')!;
    expect(zhBadge.textContent).toBe("摘要已过时");
    const zhBanner = zhSec.querySelector('[data-ui="hard-stale-banner"]')!;
    expect(zhBanner).not.toBeNull();
    expect(zhBanner.dataset.retracted).toBe("true");
    expect(zhBanner.textContent).toContain("rec_redacted_rule_99");
    expect(zhBanner.textContent).toContain("settle");
    expect(zhSec.querySelector('[data-ui="object-narrative-body"]')).toBeNull();
    expect(zhSec.querySelector('[data-ui="object-narrative-markdown"]')).toBeNull();
    expect(zhSec.querySelector('[data-ui="hard-stale-expand-btn"]')).toBeNull();
    expect(zhSec.textContent).not.toContain("[REDACTED]");

    // 2. EN with empty reasons & no summaryLine -> calm localized retracted fallback notice
    state.lang = "en";
    card.cardFreshness = { status: "hard_stale", reasons: [], summaryLine: null };
    const enPage = api.buildObjectPage();
    const enSec = enPage.querySelector('[data-section="object-narrative-card"]')!;
    expect(enSec).not.toBeNull();
    const enBanner = enSec.querySelector('[data-ui="hard-stale-banner"]')!;
    expect(enBanner.textContent.toLowerCase()).toContain("rule");
    expect(enBanner.textContent.toLowerCase()).toContain("re-settle");
    expect(enSec.querySelector('[data-ui="hard-stale-expand-btn"]')).toBeNull();
    expect(enSec.querySelector('[data-ui="object-narrative-body"]')).toBeNull();
  });
});
