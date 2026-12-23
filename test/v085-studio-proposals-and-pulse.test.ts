import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_JS_SOURCE,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  RemoteMindSurface,
  startMindServer,
  type MindServerHandle,
  type PulseListResult,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function httpGetNoRedirect(
  urlStr: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
  });
}

async function mintCookieHeader(
  serverUrl: string,
  bearerToken: string,
): Promise<string> {
  const mintResp = await fetch(`${serverUrl}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
  expect(mintResp.status).toBe(200);
  const { loginUrl } = (await mintResp.json()) as { loginUrl: string };
  const authResp = await httpGetNoRedirect(loginUrl, {
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
  });
  expect(authResp.status).toBe(302);
  const rawSetCookie = authResp.headers["set-cookie"];
  const setCookie = Array.isArray(rawSetCookie)
    ? (rawSetCookie[0] ?? "")
    : (rawSetCookie ?? "");
  return setCookie.split(";")[0]!;
}

function extractBlock(src: string, anchor: string): string {
  const start = src.indexOf(anchor);
  expect(start, `expected anchor ${anchor}`).toBeGreaterThanOrEqual(0);
  let scanFrom = start;
  if (anchor.startsWith("function ")) {
    let parenDepth = 0;
    let sawParen = false;
    for (let i = start; i < src.length; i++) {
      const ch = src[i]!;
      if (ch === "(") {
        parenDepth += 1;
        sawParen = true;
      } else if (ch === ")") {
        parenDepth -= 1;
        if (sawParen && parenDepth === 0) {
          scanFrom = i + 1;
          break;
        }
      }
    }
  }
  let braceDepth = 0;
  let bracketDepth = 0;
  let started = false;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = scanFrom; i < src.length; i++) {
    const ch = src[i]!;
    const nextCh = src[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && nextCh === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble)) {
      escaped = true;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "/" && nextCh === "/") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && nextCh === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "{") {
      braceDepth += 1;
      started = true;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (started && braceDepth === 0 && bracketDepth === 0) {
        const next = src[i + 1] === ";" ? i + 2 : i + 1;
        return src.slice(start, next);
      }
    } else if (ch === "[") {
      bracketDepth += 1;
      started = true;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (started && braceDepth === 0 && bracketDepth === 0) {
        const next = src[i + 1] === ";" ? i + 2 : i + 1;
        return src.slice(start, next);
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
  checked?: boolean;
  disabled?: boolean;
  tabIndex?: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  offsetWidth: number;
  _textContent: string;
  textContent: string;
  firstChild: FakeEl | null;
  classList: {
    add: (...cls: string[]) => void;
    remove: (...cls: string[]) => void;
    toggle: (cls: string, force?: boolean) => boolean;
    contains: (cls: string) => boolean;
  };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeEl) => FakeEl;
  removeChild: (child: FakeEl) => FakeEl;
  addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
  click: () => void;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  closest: (sel: string) => FakeEl | null;
  scrollIntoView: (opts?: unknown) => void;
}

function createFakeDom(): {
  document: {
    documentElement: FakeEl;
    createElement: (tag: string) => FakeEl;
    createElementNS: (_ns: string, tag: string) => FakeEl;
    querySelector: (sel: string) => FakeEl | null;
    rootForQuery: FakeEl | null;
  };
  scrolledElements: FakeEl[];
} {
  const scrolledElements: FakeEl[] = [];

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
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
      offsetWidth: 100,
      _textContent: "",
      get textContent(): string {
        if (this.children.length === 0) return this._textContent;
        return this._textContent + this.children.map((c) => c.textContent).join("");
      },
      set textContent(v: string) {
        this._textContent = String(v ?? "");
        this.children = [];
      },
      get firstChild(): FakeEl | null {
        return this.children[0] ?? null;
      },
      classList: {
        add(...cls: string[]) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          el.className = Array.from(set).join(" ");
        },
        remove(...cls: string[]) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          el.className = Array.from(set).join(" ");
        },
        toggle(cls: string, force?: boolean) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          const shouldAdd = force === undefined ? !set.has(cls) : Boolean(force);
          if (shouldAdd) set.add(cls);
          else set.delete(cls);
          el.className = Array.from(set).join(" ");
          return shouldAdd;
        },
        contains(cls: string) {
          return el.className.split(/\s+/).includes(cls);
        },
      },
      setAttribute(k: string, v: string) {
        el.attrs[k] = String(v);
      },
      getAttribute(k: string) {
        return el.attrs[k] ?? null;
      },
      appendChild(child: FakeEl) {
        child.parent = el;
        el.children.push(child);
        return child;
      },
      removeChild(child: FakeEl) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) el.children.splice(idx, 1);
        child.parent = null;
        return child;
      },
      addEventListener(ev: string, fn: (e?: unknown) => unknown) {
        (el.listeners[ev] ??= []).push(fn);
      },
      click() {
        for (const fn of el.listeners.click ?? []) {
          fn({ stopPropagation() {}, preventDefault() {} });
        }
      },
      querySelector(sel: string): FakeEl | null {
        for (const ch of el.children) {
          if (matchesSel(ch, sel)) return ch;
          const nested = ch.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll(sel: string): FakeEl[] {
        const out: FakeEl[] = [];
        for (const ch of el.children) {
          if (matchesSel(ch, sel)) out.push(ch);
          out.push(...ch.querySelectorAll(sel));
        }
        return out;
      },
      closest(sel: string): FakeEl | null {
        let cur: FakeEl | null = el;
        while (cur) {
          if (matchesSel(cur, sel)) return cur;
          cur = cur.parent;
        }
        return null;
      },
      scrollIntoView() {
        scrolledElements.push(el);
      },
    };
    return el;
  };

  const doc = {
    documentElement: makeEl("html"),
    rootForQuery: null as FakeEl | null,
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    querySelector(sel: string) {
      return doc.rootForQuery ? doc.rootForQuery.querySelector(sel) : null;
    },
  };
  doc.documentElement.dataset.theme = "light";
  return { document: doc, scrolledElements };
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.5 C4 & C5 — Studio Recent Proposals, Resolve… Closure, Polish Fixes & MindPulse Labels", () => {
  it("C4.1: Asset sync, zero 待拍板/signal-warn, color-scheme light/dark, compact brief rows, zero unsafe sinks & zero emojis", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(stdout).toContain("in sync");

    // Zero dangerous DOM sinks, zero <select>, zero colorful emojis, valid JS
    const forbiddenSinks = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/createElement\s*\(\s*["']select["']\s*\)/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(() => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, ""))).not.toThrow();

    // Zero "待拍板" or "Pending Decisions" or amber signal-warn pending pill
    expect(DEFAULT_SHELL_JS).not.toContain("待拍板");
    expect(DEFAULT_SHELL_JS).not.toContain("Pending Decisions");
    expect(DEFAULT_SHELL_JS).not.toContain("signal-warn");
    expect(DEFAULT_SHELL_JS).not.toContain("signal-pending-btn");
    expect(DEFAULT_SHELL_CSS).not.toContain(".signal-pill.signal-warn");
    expect(DEFAULT_SHELL_JS).not.toContain("object-brief-row-snippet");
    expect(DEFAULT_SHELL_CSS).not.toContain(".object-brief-row-snippet");

    // Dark-mode native controls fix
    expect(DEFAULT_SHELL_CSS).toMatch(/:root\s*\{[\s\S]*?color-scheme:\s*light;/);
    expect(DEFAULT_SHELL_CSS).toMatch(/html\[data-theme="dark"\]\s*\{[\s\S]*?color-scheme:\s*dark;/);

    // Recent Proposals placed AFTER Active Decisions in buildObjectPage
    const activeIdx = DEFAULT_SHELL_JS.indexOf('sec.dataset.section = "object-active-decisions"');
    const recentIdx = DEFAULT_SHELL_JS.indexOf('sec.dataset.section = "object-recent-proposals"');
    expect(activeIdx).toBeGreaterThan(0);
    expect(recentIdx).toBeGreaterThan(activeIdx);

    // Resolve proposal button & composer supersedes markers present
    expect(DEFAULT_SHELL_JS).toContain("reader-resolve-proposal-btn");
    expect(DEFAULT_SHELL_JS).toContain("composer-supersedes-context");
    expect(DEFAULT_SHELL_JS).toContain("composer-clear-supersedes");
    expect(DEFAULT_SHELL_JS).toContain("object-view-all-proposals-btn");
    expect(DEFAULT_SHELL_JS).toContain("object-stream-kind-filter-chip");
  });

  it("C4.2: VM behavior for Recent Proposals relocation, olderCount stream filter, single-line brief rows, Resolve… eligibility/about extraction & POSIX control-char stripping", async () => {
    const { document, scrolledElements } = createFakeDom();
    const openWriteCalls: Array<Record<string, unknown>> = [];
    const loadObjectEntriesCalls: Array<{ ref: string; reset: boolean; filter: string }> = [];

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      "const OBJECT_TAG_CHIP_RE = /^[a-z][a-z0-9_-]{0,31}:[^\\s]{1,120}$/i;",
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function kindMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function statusMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function makeObjIconSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const OBJECT_KIND_ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "const OBJECT_KIND_MATCH_RULES = ["),
      extractBlock(DEFAULT_SHELL_JS, "function resolveObjectIconKey("),
      extractBlock(DEFAULT_SHELL_JS, "function iconForObjectKind("),
      extractBlock(DEFAULT_SHELL_JS, "const OBJECT_KIND_VOCAB_KEY = {"),
      extractBlock(DEFAULT_SHELL_JS, "function formatCustomKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function objectKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function objectStateLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function getEntryObjectChips("),
      extractBlock(DEFAULT_SHELL_JS, "function formatRelativeTime("),
      extractBlock(DEFAULT_SHELL_JS, "function formatStamp("),
      extractBlock(DEFAULT_SHELL_JS, "function formatAuthorName("),
      extractBlock(DEFAULT_SHELL_JS, "function clearEl("),
      extractBlock(DEFAULT_SHELL_JS, "function makeIconBtn("),
      extractBlock(DEFAULT_SHELL_JS, "function fmtNum("),
      extractBlock(DEFAULT_SHELL_JS, "function looksLikeHtmlDoc("),
      extractBlock(DEFAULT_SHELL_JS, "function isRealmArchivedInTree("),
      extractBlock(DEFAULT_SHELL_JS, "function isPulseRealmWritable("),
      extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
      extractBlock(DEFAULT_SHELL_JS, "function buildCreateObjectCliCommand("),
      extractBlock(DEFAULT_SHELL_JS, "function canResolveProposalEntry("),
      extractBlock(DEFAULT_SHELL_JS, "function extractProposalAboutRefs("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRecordKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRawKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseActionDetail("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseItemText("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionActivityText("),
      extractBlock(DEFAULT_SHELL_JS, "function formatFreshnessSummary("),
      extractBlock(DEFAULT_SHELL_JS, "function buildDocumentReader("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectBriefSummaryRow("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      "({ buildCreateObjectCliCommand, canResolveProposalEntry, extractProposalAboutRefs, buildDocumentReader, buildObjectBriefSummaryRow, buildObjectPage })",
    ].join("\n\n");

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      whoami: {
        org: { policy: "tree" },
        bound: { realmPath: "/ops" },
        actor: { id: "alice", kind: "human" },
      },
      realms: [
        { id: "r_root", path: "/", parentId: null, archivedAt: null },
        { id: "r_ops", path: "/ops", parentId: "r_root", archivedAt: null },
        { id: "r_child", path: "/ops/sub", parentId: "r_ops", archivedAt: null },
      ],
      activeRealmPath: "/ops",
      selectedObject: null,
      selectedObjectActivePeers: [],
      previousObject: null,
      openEntry: null,
      readerView: "md",
      inspectorOpen: false,
      inspectorPinned: false,
      objectRulesExpanded: false,
      objectPeersExpanded: false,
      objectDecisionsExpanded: false,
      objectMentionsExpanded: false,
      objectShowHistory: false,
      objectEntryKindFilter: "all",
      objectEntries: [],
      objectEntriesTotal: 0,
      objectEntriesHasMore: false,
      objectEntriesLoadingMore: false,
      pulses: [],
      selfPulseSessionId: null,
    };

    const api = vm.runInNewContext(bundle, {
      state,
      document,
      window: { innerWidth: 1280 },
      requestAnimationFrame: (fn: () => void) => fn(),
      makeMeruSubLogo: () => document.createElement("svg"),
      teardownObjectNarrativeMarkdown: () => {},
      teardownStudioReader: () => {},
      getObjectActivePeers: () => [],
      getVisibleListEntries: () => [],
      createIconSwitch: () => document.createElement("div"),
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const d = document.createElement("div");
        d.dataset.ui = "studio-entry-row";
        d.textContent = item.title || item.id;
        return d;
      },
      render: () => {},
      syncUrlFromState: () => {},
      selectRealm: () => {},
      selectObjectByRef: () => {},
      openEntryInCenter: () => {},
      closeReaderToList: () => {},
      openWriteModal: (opts: Record<string, unknown>) => {
        openWriteCalls.push(opts);
      },
      loadObjectEntries: async (ref: string, reset: boolean) => {
        loadObjectEntriesCalls.push({
          ref,
          reset,
          filter: String(state.objectEntryKindFilter),
        });
        return { ok: true, stale: false };
      },
      loadObjectMentions: async () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      activeStudioMarkdownEl: null,
      activeObjectNarrativeMarkdownEl: null,
    }) as {
      buildCreateObjectCliCommand: (r: string, k: string, n: string, p?: string) => string;
      canResolveProposalEntry: (e: Record<string, unknown>) => boolean;
      extractProposalAboutRefs: (e: Record<string, unknown>, fallback?: string | null) => string[];
      buildDocumentReader: () => FakeEl;
      buildObjectBriefSummaryRow: (item: Record<string, unknown>, fallback: string) => FakeEl;
      buildObjectPage: () => FakeEl;
    };

    // 1. POSIX shell control-char stripping
    const ctrlCmd = api.buildCreateObjectCliCommand(
      "/ops",
      "service",
      "api\u0000\u001b[31m\u0007\u007f\u0085\u2028\u2029name",
      "project:core\u001f\u009f",
    );
    expect(ctrlCmd).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(ctrlCmd).toContain("--name 'api[31m name'");
    expect(ctrlCmd).toContain("--parent project:core");
    expect(api.buildCreateObjectCliCommand("/ops", "service", "\u0000-leading", "")).toBe(
      "meru-mind object create --in /ops --kind service --name='-leading'",
    );

    // 2. Single-line brief summary row (zero snippet child, crisp icon + title + meta)
    const briefRow = api.buildObjectBriefSummaryRow(
      {
        id: "rec_d1",
        kind: "decision",
        title: "Use PostgreSQL WAL archiving",
        snippet: "Long body snippet that must NOT render in pinned index row",
        occurredAt: "2026-11-30T10:00:00.000Z",
        realmPath: "/ops",
      },
      "decision",
    );
    expect(briefRow.querySelector(".object-brief-row-snippet")).toBeNull();
    expect(briefRow.children.length).toBe(3);
    expect(briefRow.querySelector(".object-brief-row-title")?.textContent).toBe(
      "Use PostgreSQL WAL archiving",
    );
    expect(briefRow.querySelector(".object-brief-row-meta")?.textContent).toContain("/ops");
    expect(briefRow.title).toContain("Use PostgreSQL WAL archiving");

    // 3. Object Page: Active Decisions BEFORE Recent Proposals, zero amber signal pill, +N overflow & olderCount footer
    state.selectedObject = {
      ref: "service:gateway",
      kind: "service",
      name: "gateway",
      realmPath: "/ops",
      rules: [],
      activeDecisions: {
        items: [{ id: "rec_dec1", kind: "decision", title: "Pin TLS 1.3", realmPath: "/ops" }],
        totalCount: 1,
      },
      recentProposals: {
        items: [
          { id: "rec_p1", kind: "proposal", title: "Proposal 1", realmPath: "/ops" },
          { id: "rec_p2", kind: "proposal", title: "Proposal 2", realmPath: "/ops" },
          { id: "rec_p3", kind: "proposal", title: "Proposal 3", realmPath: "/ops" },
          { id: "rec_p4", kind: "proposal", title: "Proposal 4", realmPath: "/ops" },
          { id: "rec_p5", kind: "proposal", title: "Proposal 5", realmPath: "/ops" },
          { id: "rec_p6", kind: "proposal", title: "Proposal 6", realmPath: "/ops" },
        ],
        totalCount: 7,
        olderCount: 4,
        windowDays: 30,
      },
      children: [],
      coOccurring: [],
    };
    const page1 = api.buildObjectPage();
    document.rootForQuery = page1;

    // Signal bar omitted completely when only proposals exist (no rules/peers/mentions)
    expect(page1.querySelector('[data-ui="object-signal-bar"]')).toBeNull();
    expect(page1.querySelector('[data-ui="signal-pending-btn"]')).toBeNull();

    // Section order: object-active-decisions BEFORE object-recent-proposals
    const sections = page1.querySelectorAll("section").map((s) => s.dataset.section);
    const activeSecIdx = sections.indexOf("object-active-decisions");
    const propSecIdx = sections.indexOf("object-recent-proposals");
    expect(activeSecIdx).toBeGreaterThanOrEqual(0);
    expect(propSecIdx).toBeGreaterThan(activeSecIdx);

    const recentSec = page1.querySelector('[data-section="object-recent-proposals"]')!;
    expect(recentSec.querySelector("h2")?.textContent).toBe("近期提议");
    expect(recentSec.querySelectorAll('[data-ui="object-brief-row"]').length).toBe(5);
    expect(recentSec.querySelector('[data-ui="object-recent-proposals-more"]')?.textContent).toContain("+2");
    expect(recentSec.querySelector('[data-ui="object-proposals-older"]')?.textContent).toContain(
      "另有 4 条 30 天前的提议未被取代",
    );

    // Click "查看全部提议" -> filters object entry stream to proposal and scrolls smoothly
    const viewAllBtn = recentSec.querySelector('[data-ui="object-view-all-proposals-btn"]')!;
    expect(viewAllBtn.textContent).toBe("查看全部提议");
    viewAllBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(state.objectEntryKindFilter).toBe("proposal");
    expect(loadObjectEntriesCalls).toEqual([
      { ref: "service:gateway", reset: true, filter: "proposal" },
    ]);
    expect(scrolledElements.some((el) => el.dataset.section === "object-record-stream")).toBe(true);

    // 4. Object Page with totalCount=0 & olderCount=3 still renders calm Recent Proposals footer (EN)
    state.lang = "en";
    state.objectEntryKindFilter = "all";
    state.selectedObject = {
      ref: "service:legacy",
      kind: "service",
      name: "legacy",
      realmPath: "/ops",
      rules: [],
      activeDecisions: { items: [], totalCount: 0 },
      recentProposals: { items: [], totalCount: 0, olderCount: 3, windowDays: 30 },
      children: [],
      coOccurring: [],
    };
    const pageOlderOnly = api.buildObjectPage();
    const olderOnlySec = pageOlderOnly.querySelector('[data-section="object-recent-proposals"]');
    expect(olderOnlySec).not.toBeNull();
    expect(olderOnlySec!.querySelector("h2")?.textContent).toBe("Recent proposals");
    expect(olderOnlySec!.querySelector('[data-ui="object-proposals-older"]')?.textContent).toContain(
      "3 older proposals (>30d) not yet superseded",
    );
    expect(olderOnlySec!.querySelector('[data-ui="object-view-all-proposals-btn"]')?.textContent).toBe(
      "View all proposals",
    );

    // 5. Object Page omits Recent Proposals completely when totalCount=0 & olderCount=0
    state.selectedObject = {
      ref: "service:clean",
      kind: "service",
      name: "clean",
      realmPath: "/ops",
      rules: [],
      activeDecisions: { items: [], totalCount: 0 },
      recentProposals: { items: [], totalCount: 0, olderCount: 0, windowDays: 30 },
      children: [],
      coOccurring: [],
    };
    const pageClean = api.buildObjectPage();
    expect(pageClean.querySelector('[data-section="object-recent-proposals"]')).toBeNull();

    // 6. Center Reader Resolve… button eligibility & Composer pre-fill
    const writableProposal = {
      id: "rec_prop_live",
      kind: "proposal",
      status: "active",
      supersededById: null,
      title: "Migrate queue to NATS",
      realmPath: "/ops",
      body: "Proposal body",
      objectRefs: [{ ref: "service:gateway" }],
    };
    expect(api.canResolveProposalEntry(writableProposal)).toBe(true);
    expect(api.canResolveProposalEntry({ ...writableProposal, supersededById: "rec_dec2" })).toBe(false);
    expect(api.canResolveProposalEntry({ ...writableProposal, status: "superseded" })).toBe(false);
    expect(api.canResolveProposalEntry({ ...writableProposal, kind: "decision" })).toBe(false);
    // Read-only child realm in tree mode MUST hide button (zero 403)
    expect(api.canResolveProposalEntry({ ...writableProposal, realmPath: "/ops/sub" })).toBe(false);

    // Extract about refs falls back to previousObject when entry has none
    expect(api.extractProposalAboutRefs({ id: "rec_p" }, "service:fallback")).toEqual([
      "service:fallback",
    ]);

    state.openEntry = writableProposal;
    state.previousObject = { ref: "service:gateway" };
    state.lang = "zh-CN";
    const readerZh = api.buildDocumentReader();
    const resolveBtnZh = readerZh.querySelector('[data-ui="reader-resolve-proposal-btn"]');
    expect(resolveBtnZh).not.toBeNull();
    expect(resolveBtnZh!.textContent).toBe("写结论…");
    resolveBtnZh!.click();
    expect(openWriteCalls).toEqual([
      {
        realmPath: "/ops",
        kind: "decision",
        supersedes: ["rec_prop_live"],
        supersedesMeta: { id: "rec_prop_live", title: "Migrate queue to NATS" },
        about: ["service:gateway"],
      },
    ]);

    state.lang = "en";
    const readerEn = api.buildDocumentReader();
    expect(readerEn.querySelector('[data-ui="reader-resolve-proposal-btn"]')?.textContent).toBe(
      "Resolve…",
    );

    // Read-only proposal hides button cleanly
    state.openEntry = { ...writableProposal, realmPath: "/ops/sub" };
    const readerReadOnly = api.buildDocumentReader();
    expect(readerReadOnly.querySelector('[data-ui="reader-resolve-proposal-btn"]')).toBeNull();
  });

  it("C4.3: Live HTTP Cookie POST /v1/write settles an active proposal via decision & finding, updates recentProposals, filters ls?kind=proposal & validates supersedes", async () => {
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v085-c4-resolve-http-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "owner",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.createRealm({ parentRef: "/", slug: "ops", name: "Ops", scope: "Ops." });
    await admin.createObject({ in: "/ops", kind: "service", name: "billing" });

    const prop1 = await admin.write({
      in: "/ops",
      kind: "proposal",
      title: "Switch billing webhooks to exponential backoff",
      body: "Proposal to reduce retry storms.",
      about: ["service:billing"],
    });
    const prop2 = await admin.write({
      in: "/ops",
      kind: "proposal",
      title: "Verify billing invoice idempotency key",
      body: "Proposal to check Stripe idempotency.",
      about: ["service:billing"],
    });

    const cookie = await mintCookieHeader(srv.url, rootTok.token);
    const cookieHeaders = {
      Cookie: cookie,
      Origin: srv.url,
      "Content-Type": "application/json",
    };

    // Malformed supersedes rejected cleanly with 400
    const badRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        in: "/ops",
        kind: "decision",
        title: "Invalid supersedes",
        body: "Should fail.",
        supersedes: prop1.record.id,
      }),
    });
    expect(badRes.status).toBe(400);

    // Confirm both proposals appear in recentProposals before resolution
    const beforeCardRes = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent("service:billing")}`,
      { headers: { Cookie: cookie } },
    );
    expect(beforeCardRes.status).toBe(200);
    const beforeCard = (await beforeCardRes.json()) as {
      card: { recentProposals: { totalCount: number; items: Array<{ id: string }> } };
    };
    expect(beforeCard.card.recentProposals.totalCount).toBe(2);

    // Resolve prop1 via decision + about
    const res1 = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        in: "/ops",
        kind: "decision",
        appliesWhen: "When configuring retry backoff for billing webhooks",
        title: "Adopted exponential backoff with jitter for billing webhooks",
        body: "Capped at 5 retries.",
        supersedes: [prop1.record.id],
        about: ["service:billing"],
      }),
    });
    expect(res1.status).toBe(200);

    // Resolve prop2 via finding + about (v0.8.5 finding -> proposal closure)
    const res2 = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: cookieHeaders,
      body: JSON.stringify({
        in: "/ops",
        kind: "finding",
        title: "Idempotency key already enforced by gateway middleware",
        body: "Verified in production trace.",
        supersedes: [prop2.record.id],
        about: ["service:billing"],
      }),
    });
    expect(res2.status).toBe(200);

    // After resolution: recentProposals is empty and activeDecisions holds the new decision
    const afterCardRes = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent("service:billing")}`,
      { headers: { Cookie: cookie } },
    );
    expect(afterCardRes.status).toBe(200);
    const afterCard = (await afterCardRes.json()) as {
      card: {
        recentProposals: { totalCount: number; olderCount: number };
        activeDecisions: { totalCount: number; items: Array<{ title: string }> };
      };
    };
    expect(afterCard.card.recentProposals.totalCount).toBe(0);
    expect(afterCard.card.recentProposals.olderCount).toBe(0);
    expect(afterCard.card.activeDecisions.totalCount).toBe(1);
    expect(afterCard.card.activeDecisions.items[0]?.title).toContain(
      "Adopted exponential backoff",
    );

    // GET /v1/ls?ref=service:billing&kind=proposal&history=true lists both historical proposals
    const lsPropRes = await fetch(
      `${srv.url}/v1/ls?ref=${encodeURIComponent("service:billing")}&kind=proposal&history=true`,
      { headers: { Cookie: cookie } },
    );
    expect(lsPropRes.status).toBe(200);
    const lsProp = (await lsPropRes.json()) as {
      items: Array<{ id: string; kind: string }>;
    };
    expect(lsProp.items.length).toBe(2);
    expect(lsProp.items.every((i) => i.kind === "proposal")).toBe(true);
  });

  it("C5.1 & C5.2: MindPulse actorDisplayName rendering, multi-session count label, primary/secondary popover flip, monitor browser icon & live HTTP displayName propagation", async () => {
    const { document } = createFakeDom();

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      "const ACTOR_SESSION_PAGE_SIZE = 5;",
      "const PULSE_ONLINE_WINDOW_MS = 90_000;",
      "const PULSE_ACTIVE_WINDOW_MS = 15 * 60_000;",
      "const PULSE_TURN_ENDED_WINDOW_MS = 24 * 60 * 60_000;",
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "function realmDisplayName("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseAge("),
      extractBlock(DEFAULT_SHELL_JS, "function formatRelativeTime("),
      extractBlock(DEFAULT_SHELL_JS, "function formatStamp("),
      extractBlock(DEFAULT_SHELL_JS, "function shortSessionHandle("),
      extractBlock(DEFAULT_SHELL_JS, "function isBrowserSession("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionClientBucketKey("),
      extractBlock(DEFAULT_SHELL_JS, "function countSessionClientBuckets("),
      extractBlock(DEFAULT_SHELL_JS, "function formatActorLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionClientName("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionDisplayLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatHumanRealmPath("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseActionMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionKind("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRecordKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRawKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseActionDetail("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseItemText("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionActivityText("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionCardPrimaryTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionPrimaryText("),
      extractBlock(DEFAULT_SHELL_JS, "function dedupTooltipParts("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionTimestamp("),
      extractBlock(DEFAULT_SHELL_JS, "function comparePulsesByActionTime("),
      extractBlock(DEFAULT_SHELL_JS, "function formatCompactActionTime("),
      extractBlock(DEFAULT_SHELL_JS, "function isTurnEndedSession("),
      extractBlock(DEFAULT_SHELL_JS, "function isPassiveMemorySession("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionDotTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function groupDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function groupDotTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function workGroupDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function workGroupDotTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function recomputePulseFreshness("),
      extractBlock(DEFAULT_SHELL_JS, "function recomputeLocalPulseFreshness("),
      extractBlock(DEFAULT_SHELL_JS, "function groupPulsesByActor("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionStateBadge("),
      extractBlock(DEFAULT_SHELL_JS, "function isSameTrailItem("),
      extractBlock(DEFAULT_SHELL_JS, "function buildPopoverTrailList("),
      extractBlock(DEFAULT_SHELL_JS, "function buildPopoverSessionItem("),
      extractBlock(DEFAULT_SHELL_JS, "function buildPresencePane("),
      "({ formatActorLabel, formatSessionDisplayLabel, groupPulsesByActor, getSessionActionKind, pulseActionMeta, getSessionCardPrimaryTitle, buildPopoverSessionItem, buildPresencePane })",
    ].join("\n\n");

    const nowIso = new Date().toISOString();
    const state: Record<string, unknown> = {
      lang: "zh-CN",
      realms: [
        { id: "r_root", path: "/", name: "Workspace Root" },
        { id: "r_ops", path: "/ops", name: "Ops" },
      ],
      activeRealmPath: "/",
      presenceCollapsed: false,
      presenceMode: "people",
      collapsedActorIds: new Set<string>(),
      actorVisibleCounts: new Map<string, number>(),
      presenceHovered: false,
      pendingPulsePatch: null,
      presenceScrollTop: 0,
      popover: null,
      inFlight: [],
      pulses: [
        {
          sessionId: "ps_browser1",
          actorId: "alex_id",
          actorDisplayName: "Alex Rivera",
          actorKind: "human",
          clientHint: "browser",
          realmPath: "/",
          online: true,
          active: true,
          heartbeat: true,
          ageSeconds: 5,
          lastSeenAt: nowIso,
          lastActionAt: nowIso,
          keys: [],
          trail: [],
          note: null,
          activity: null,
        },
        {
          sessionId: "ps_agent1",
          actorId: "bot_worker",
          actorDisplayName: "Release Pilot",
          actorKind: "agent",
          clientHint: "codex",
          realmPath: "/ops",
          online: true,
          active: true,
          heartbeat: true,
          mode: "working",
          state: "working",
          ageSeconds: 3,
          lastSeenAt: nowIso,
          lastActionAt: nowIso,
          note: "Auditing release gates",
          keys: ["service:gateway"],
          trail: [{ kind: "write", summary: "wrote decision: Pin TLS", at: nowIso, realmPath: "/ops" }],
        },
        {
          sessionId: "ps_agent2",
          actorId: "bot_worker",
          actorDisplayName: "Release Pilot",
          actorKind: "agent",
          clientHint: "codex",
          realmPath: "/ops",
          online: true,
          active: true,
          heartbeat: true,
          mode: "observing",
          state: "active",
          ageSeconds: 12,
          lastSeenAt: nowIso,
          lastActionAt: nowIso,
          note: null,
          keys: ["service:billing"],
          trail: [],
        },
      ],
    };

    const api = vm.runInNewContext(bundle, {
      state,
      document,
      makeMeruSubLogo: () => document.createElement("svg"),
      createIconSwitch: () => document.createElement("div"),
      closePopover: () => {},
      updatePresencePanel: () => {},
      applyPulsePayload: () => {},
      renderPopoverLayer: () => {},
      rectOf: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      pointRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      selectRealm: () => {},
    }) as {
      formatActorLabel: (s: Record<string, unknown>) => string;
      formatSessionDisplayLabel: (
        s: Record<string, unknown>,
        buckets?: Map<string, number> | null,
        opts?: { showActor?: boolean },
      ) => string;
      groupPulsesByActor: (pulses: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
      getSessionActionKind: (s: Record<string, unknown>) => string;
      pulseActionMeta: (kind: string) => { kind: string; icon: (sz?: number) => FakeEl };
      getSessionCardPrimaryTitle: (s: Record<string, unknown>) => string;
      buildPopoverSessionItem: (
        s: Record<string, unknown>,
        opts?: { showActor?: boolean; bucketCounts?: Map<string, number> | null },
      ) => FakeEl;
      buildPresencePane: () => FakeEl;
    };

    // 1. formatActorLabel prefers actorDisplayName and falls back cleanly to actorId
    expect(api.formatActorLabel({ actorId: "u1", actorDisplayName: "  Ada Lovelace  " })).toBe(
      "Ada Lovelace",
    );
    expect(api.formatActorLabel({ actorId: "u1", actorDisplayName: "   " })).toBe("u1");
    expect(api.formatActorLabel({ actorId: "u1" })).toBe("u1");

    // 2. groupPulsesByActor keys strictly by actorId while carrying actorDisplayName
    const groups = api.groupPulsesByActor(state.pulses as Array<Record<string, unknown>>);
    expect(groups.length).toBe(2);
    const botGroup = groups.find((g) => g.actorId === "bot_worker")!;
    expect(botGroup.actorDisplayName).toBe("Release Pilot");
    expect((botGroup.sessions as unknown[]).length).toBe(2);

    // 3. Browser session action kind is "browser" with linear monitor SVG (<rect>, ZERO <circle>)
    const browserPulse = (state.pulses as Array<Record<string, unknown>>)[0]!;
    expect(api.getSessionActionKind(browserPulse)).toBe("browser");
    const browserMeta = api.pulseActionMeta("browser");
    const browserSvg = browserMeta.icon(12);
    expect(browserSvg.querySelectorAll("rect").length).toBeGreaterThan(0);
    expect(browserSvg.querySelectorAll("circle").length).toBe(0);

    // 4. Primary title priority order: note -> keys[0] -> trail[0].summary -> activity -> realmPath
    expect(
      api.getSessionCardPrimaryTitle({
        note: "Fix TLS",
        keys: ["service:api"],
        trail: [{ summary: "read /ops" }],
        activity: "browsing",
        realmPath: "/ops",
      }),
    ).toBe("Fix TLS");
    expect(
      api.getSessionCardPrimaryTitle({
        note: null,
        keys: ["service:api"],
        trail: [{ summary: "read /ops" }],
        activity: "browsing",
        realmPath: "/ops",
      }),
    ).toBe("service:api");
    expect(
      api.getSessionCardPrimaryTitle({
        note: null,
        keys: [],
        trail: [{ summary: "wrote decision: Pin TLS" }],
        activity: "browsing",
        realmPath: "/ops",
      }),
    ).toBe("wrote decision: Pin TLS");
    expect(
      api.getSessionCardPrimaryTitle({
        note: null,
        keys: [],
        trail: [],
        activity: "inspecting /ops",
        realmPath: "/ops",
      }),
    ).toBe("inspecting /ops");
    expect(
      api.getSessionCardPrimaryTitle({
        note: null,
        keys: [],
        trail: [],
        activity: null,
        realmPath: "/",
      }),
    ).toBe("Workspace Root");

    // 5. buildPopoverSessionItem flips primary/secondary: active work primary, actorLabel·client secondary
    const agentPulse1 = (state.pulses as Array<Record<string, unknown>>)[1]!;
    const buckets = new Map<string, number>([["bot_worker|codex", 2]]);
    const cardEl = api.buildPopoverSessionItem(agentPulse1, {
      showActor: true,
      bucketCounts: buckets,
    });
    expect(cardEl.querySelector('[data-ui="popover-session-primary"]')?.textContent).toBe(
      "Auditing release gates",
    );
    expect(cardEl.querySelector('[data-ui="popover-session-meta"]')?.textContent).toBe(
      "Release Pilot · codex #agen",
    );
    expect(cardEl.querySelector('[data-ui="popover-session-meta"]')?.title).toContain("@bot_worker");
    // Must not duplicate note in a separate note row
    expect(cardEl.querySelector('[data-ui="popover-session-note"]')).toBeNull();

    // 6. buildPresencePane renders actorDisplayName, clear multi-session count label & monitor icon on browser row
    const paneZh = api.buildPresencePane();
    const botHeader = paneZh.querySelector('[data-actor-id="bot_worker"]')!;
    expect(botHeader.querySelector(".member-name")?.textContent).toBe("Release Pilot");
    expect(botHeader.title).toContain("@bot_worker");
    expect(botHeader.querySelector('[data-ui="actor-session-count"]')?.textContent).toBe("2 个会话");

    const browserRow = paneZh.querySelector('[data-session-id="ps_browser1"]')!;
    expect(browserRow.dataset.actionKind).toBe("browser");
    const actionIconWrap = browserRow.querySelector(".presence-action-icon")!;
    expect(actionIconWrap.querySelectorAll("rect").length).toBeGreaterThan(0);
    expect(actionIconWrap.querySelectorAll("circle").length).toBe(0);

    state.lang = "en";
    const paneEn = api.buildPresencePane();
    const botHeaderEn = paneEn.querySelector('[data-actor-id="bot_worker"]')!;
    expect(botHeaderEn.querySelector('[data-ui="actor-session-count"]')?.textContent).toBe(
      "2 sessions",
    );

    // 7. Live HTTP MindPulse end-to-end: actor displayName propagates through GET /v1/pulse
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v085-c5-pulse-displayname-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const srvOrg = srv.engine.db.listOrgs()[0]!;
    srv.engine.db.upsertActor({
      orgId: srvOrg.id,
      actorId: "ci_pilot",
      role: "admin",
      displayName: "CI Release Pilot",
      createdBy: "system",
    });
    const tok = srv.createToken({
      actorId: "ci_pilot",
      actorKind: "agent",
      role: "admin",
      boundRealmRef: "/",
    });
    const remote = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
      sessionId: "sess-pilot-1",
      pulseNote: "Checking release parity",
    });
    await remote.write({
      in: "/",
      kind: "finding",
      title: "Parity check passed",
      body: "All release checks succeeded.",
      about: [],
    });

    const pulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${tok.token}` },
    });
    expect(pulseRes.status).toBe(200);
    const pulseList = (await pulseRes.json()) as PulseListResult;
    const pilotPulse = pulseList.pulses.find((p) => p.actorId === "ci_pilot");
    expect(pilotPulse).toBeDefined();
    expect(pilotPulse?.actorDisplayName).toBe("CI Release Pilot");
    expect(api.formatActorLabel(pilotPulse as unknown as Record<string, unknown>)).toBe(
      "CI Release Pilot",
    );
  });
});
