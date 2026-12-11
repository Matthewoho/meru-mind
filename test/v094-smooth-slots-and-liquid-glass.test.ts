import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DEFAULT_SHELL_CSS, DEFAULT_SHELL_HTML, DEFAULT_SHELL_JS } from "../src/index.js";

interface FakeEl {
  tagName: string;
  className: string;
  id: string;
  type: string;
  value: string;
  placeholder: string;
  title: string;
  hidden: boolean;
  checked: boolean;
  disabled: boolean;
  inert: boolean;
  tabIndex: number;
  textContent: string;
  scrollTop: number;
  _rectLeft: number;
  _rectTop: number;
  _rectWidth: number;
  _rectHeight: number;
  _offsetWidth: number;
  _offsetHeight: number;
  _onMeasure?: () => void;
  parentNode: FakeEl | null;
  parentElement: FakeEl | null;
  childNodes: FakeEl[];
  children: FakeEl[];
  firstChild: FakeEl | null;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Map<string, Array<(ev?: unknown) => void>>;
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
    getPropertyValue: (k: string) => string;
  };
  classList: {
    add: (...c: string[]) => void;
    remove: (...c: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
    contains: (c: string) => boolean;
  };
  offsetWidth: number;
  offsetHeight: number;
  isConnected: boolean;
  width?: number;
  height?: number;
  getContext?: (kind: string) => unknown;
  appendChild: (child: FakeEl) => FakeEl;
  insertBefore: (child: FakeEl, ref: FakeEl | null) => FakeEl;
  removeChild: (child: FakeEl) => FakeEl;
  cloneNode: (deep?: boolean) => FakeEl;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  removeEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (ev: { type: string; preventDefault?: () => void; stopPropagation?: () => void; key?: string }) => void;
  click: () => void;
  focus: () => void;
  contains: (other: FakeEl | null) => boolean;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  closest: (sel: string) => FakeEl | null;
  getBoundingClientRect: () => { top: number; height: number; bottom: number; left: number; width: number; right: number };
}

function matchesSimpleSelector(el: FakeEl, sel: string): boolean {
  for (const part of sel.split(",").map((s) => s.trim()).filter(Boolean)) {
    let ok = true;
    const tokens = part.match(/(\.[a-zA-Z0-9_-]+|\[[a-zA-Z0-9_-]+="[^"]*"\]|^[a-zA-Z0-9_-]+)/g) || [];
    if (tokens.length === 0) continue;
    for (const tok of tokens) {
      if (tok.startsWith(".")) {
        if (!el.classList.contains(tok.slice(1))) { ok = false; break; }
      } else if (tok.startsWith("[")) {
        const m = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(tok);
        if (!m || el.getAttribute(m[1]!) !== m[2]!) { ok = false; break; }
      } else {
        if (el.tagName.toLowerCase() !== tok.toLowerCase()) { ok = false; break; }
      }
    }
    if (ok) return true;
  }
  return false;
}

function makeFakeEl(tagName = "div"): FakeEl {
  const attrs: Record<string, string> = {};
  const dataset: Record<string, string> = {};
  const classes = new Set<string>();
  const styleProps: Record<string, string> = {};
  const listeners = new Map<string, Array<(ev?: unknown) => void>>();

  const style = new Proxy(styleProps as FakeEl["style"], {
    get(target, prop) {
      if (prop === "setProperty") return (k: string, v: string) => { styleProps[k] = String(v); };
      if (prop === "removeProperty") return (k: string) => { delete styleProps[k]; };
      if (prop === "getPropertyValue") return (k: string) => styleProps[k] || "";
      return target[prop as string] ?? "";
    },
    set(target, prop, value) {
      target[prop as string] = String(value);
      return true;
    },
  });

  const el: FakeEl = {
    tagName: tagName.toUpperCase(),
    get className() { return Array.from(classes).join(" "); },
    set className(v: string) {
      classes.clear();
      for (const tok of String(v || "").split(/\s+/).filter(Boolean)) classes.add(tok);
    },
    id: "",
    type: "",
    value: "",
    placeholder: "",
    title: "",
    hidden: false,
    checked: false,
    disabled: false,
    inert: false,
    tabIndex: -1,
    textContent: "",
    scrollTop: 0,
    _rectLeft: 0,
    _rectTop: 0,
    _rectWidth: 400,
    _rectHeight: 0,
    _offsetWidth: 100,
    _offsetHeight: 40,
    parentNode: null,
    get parentElement() { return this.parentNode; },
    childNodes: [],
    get children() { return this.childNodes; },
    get firstChild() { return this.childNodes[0] || null; },
    dataset: new Proxy(dataset, {
      set(target, prop, value) {
        const key = String(prop);
        target[key] = String(value);
        attrs["data-" + key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())] = String(value);
        return true;
      },
      get(target, prop) { return target[String(prop)]; },
      deleteProperty(target, prop) {
        const key = String(prop);
        delete target[key];
        delete attrs["data-" + key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())];
        return true;
      },
    }),
    attrs,
    listeners,
    style,
    classList: {
      add(...cs: string[]) { for (const c of cs) if (c) classes.add(c); },
      remove(...cs: string[]) { for (const c of cs) classes.delete(c); },
      toggle(c: string, force?: boolean) {
        const on = force === undefined ? !classes.has(c) : Boolean(force);
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains(c: string) { return classes.has(c); },
    },
    get offsetWidth() { return this._offsetWidth; },
    set offsetWidth(v: number) { this._offsetWidth = v; },
    get offsetHeight() { return this._offsetHeight; },
    set offsetHeight(v: number) { this._offsetHeight = v; },
    isConnected: true,
    appendChild(child: FakeEl) {
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
      if (!this.childNodes.includes(child)) this.childNodes.push(child);
      child.parentNode = this;
      return child;
    },
    insertBefore(child: FakeEl, ref: FakeEl | null) {
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
      const existing = this.childNodes.indexOf(child);
      if (existing >= 0) this.childNodes.splice(existing, 1);
      if (!ref) {
        this.childNodes.push(child);
      } else {
        const idx = this.childNodes.indexOf(ref);
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
      }
      child.parentNode = this;
      return child;
    },
    removeChild(child: FakeEl) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
      if (child.parentNode === this) child.parentNode = null;
      return child;
    },
    cloneNode(deep = false) {
      const clone = makeFakeEl(this.tagName.toLowerCase());
      clone.className = this.className;
      clone.textContent = this.textContent;
      clone.id = this.id;
      clone.tabIndex = this.tabIndex;
      for (const [k, v] of Object.entries(styleProps)) clone.style.setProperty(k, v);
      for (const [k, v] of Object.entries(attrs)) clone.setAttribute(k, v);
      if (deep) {
        for (const ch of this.childNodes) clone.appendChild(ch.cloneNode(true));
      }
      return clone;
    },
    setAttribute(k: string, v: string) {
      attrs[k] = String(v);
      if (k === "inert") this.inert = true;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        dataset[camel] = String(v);
      }
    },
    getAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k]! : null;
    },
    removeAttribute(k: string) {
      delete attrs[k];
      if (k === "inert") this.inert = false;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        delete dataset[camel];
      }
    },
    addEventListener(ev: string, fn: (e?: unknown) => void) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev)!.push(fn);
    },
    removeEventListener(ev: string, fn: (e?: unknown) => void) {
      const arr = listeners.get(ev);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev: { type: string; preventDefault?: () => void; stopPropagation?: () => void; key?: string }) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
    },
    click() {
      let cur: FakeEl | null = this;
      while (cur) {
        if (cur.inert || cur.getAttribute("inert") !== null) return;
        cur = cur.parentNode;
      }
      const ev = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of [...(listeners.get("click") || [])]) fn(ev);
    },
    focus() {},
    contains(other: FakeEl | null) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    querySelector(sel: string) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel: string) {
      const out: FakeEl[] = [];
      const walk = (n: FakeEl) => {
        for (const ch of n.childNodes) {
          if (matchesSimpleSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    closest(sel: string) {
      let cur: FakeEl | null = this;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    getBoundingClientRect() {
      if (typeof this._onMeasure === "function") this._onMeasure();
      return {
        top: this._rectTop,
        height: this._rectHeight,
        bottom: this._rectTop + this._rectHeight,
        left: this._rectLeft,
        width: this._rectWidth,
        right: this._rectLeft + this._rectWidth,
      };
    },
  };
  return el;
}

function extractBlock(source: string, anchor: string): string {
  const start = source.indexOf(anchor);
  if (start < 0) throw new Error(`Anchor not found: ${anchor}`);
  let searchFrom = start + anchor.length;
  if (anchor.endsWith("(")) {
    let parenDepth = 1;
    while (searchFrom < source.length && parenDepth > 0) {
      const ch = source[searchFrom++];
      if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth--;
    }
  }
  const braceStart = source.indexOf("{", searchFrom);
  if (braceStart < 0) throw new Error(`Opening brace not found for: ${anchor}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let esc = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1] || "";
    if (inLineComment) { if (ch === "\n") inLineComment = false; continue; }
    if (inBlockComment) { if (ch === "*" && next === "/") { inBlockComment = false; i++; } continue; }
    if (esc) { esc = false; continue; }
    if (inSingle) { if (ch === "\\") esc = true; else if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === "\\") esc = true; else if (ch === '"') inDouble = false; continue; }
    if (inTemplate) { if (ch === "\\") esc = true; else if (ch === "`") inTemplate = false; continue; }
    if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inTemplate = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for: ${anchor}`);
}

function extractStatement(source: string, anchor: string): string {
  const start = source.indexOf(anchor);
  if (start < 0) throw new Error(`Anchor not found: ${anchor}`);
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let esc = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1] || "";
    if (inLineComment) { if (ch === "\n") inLineComment = false; continue; }
    if (inBlockComment) { if (ch === "*" && next === "/") { inBlockComment = false; i++; } continue; }
    if (esc) { esc = false; continue; }
    if (inSingle) { if (ch === "\\") esc = true; else if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === "\\") esc = true; else if (ch === '"') inDouble = false; continue; }
    if (inTemplate) { if (ch === "\\") esc = true; else if (ch === "`") inTemplate = false; continue; }
    if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inTemplate = true; continue; }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    else if (ch === ";" && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated statement for: ${anchor}`);
}

describe("v0.9.4 — Pure SmoothSlots & Hardened Obsidian Liquid Glass", () => {
  it("1. SmoothSlots 5-step commit, mid-enter freeze stripping & --meru-stale-start, empty-slot hold release, append scroll preservation & private applySlotEnter", () => {
    const smoothSrc = extractStatement(DEFAULT_SHELL_JS, "const SmoothSlots =");
    const createCtrlSrc = extractBlock(DEFAULT_SHELL_JS, "function createSmoothSlotController(");

    // applySlotEnter must be private inside SmoothSlots (zero external calls)
    const outsideSmooth = DEFAULT_SHELL_JS.replace(smoothSrc, "");
    expect(outsideSmooth).not.toMatch(/applySlotEnter\s*\(/);

    let cssCeiling = "0.8";
    let reducedMotion = false;
    let computedOpacity = "0.72";
    const docEl = makeFakeEl("html");
    const ctx: Record<string, unknown> = {
      document: { createElement: (t: string) => makeFakeEl(t), documentElement: docEl },
      window: {
        matchMedia: () => ({ matches: reducedMotion }),
        getComputedStyle: (el: FakeEl) =>
          el === docEl
            ? { getPropertyValue: (k: string) => (k === "--meru-slot-enter-from" ? cssCeiling : "") }
            : { opacity: computedOpacity },
      },
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      WeakMap, Map, Set, Math, Number, String, Boolean, Array,
    };
    vm.runInNewContext(`${smoothSrc}\n${createCtrlSrc}\nglobalThis.__S = SmoothSlots;\nglobalThis.__C = createSmoothSlotController;`, ctx);

    const SmoothSlots = ctx.__S as { activeCount: () => number; pruneDisconnected: () => void; failClosedAll: () => void };
    const createCtrl = ctx.__C as (el: FakeEl, o?: { onRelease?: () => void }) => {
      freeze: () => FakeEl | null;
      commit: (nodes: FakeEl[], o?: { mode?: string; scrollEl?: FakeEl; enterTarget?: FakeEl; prevScrollTop?: number }) => void;
    };

    const slotEl = makeFakeEl("div");
    slotEl.style.minHeight = "260px";
    const scrollEl = makeFakeEl("div");
    scrollEl.scrollTop = 240;
    scrollEl._rectTop = 100;
    slotEl._rectTop = 50;

    let footerMountedAtRelease = false;
    let minHeightBeforeRelease = "";
    const ctrl = createCtrl(slotEl, {
      onRelease: () => {
        minHeightBeforeRelease = slotEl.style.minHeight;
        footerMountedAtRelease = slotEl.childNodes.some((n) => n.dataset.ui === "footer");
        slotEl.style.minHeight = "";
      },
    });

    const oldRow = makeFakeEl("div");
    oldRow.dataset.ui = "studio-entry-row";
    oldRow.dataset.entryId = "rec_1";
    oldRow.dataset.listEntryId = "rec_1";
    oldRow.id = "row-1";
    oldRow.tabIndex = 0;
    oldRow.classList.add("meru-slot-enter", "meru-panel-enter");
    oldRow.style.setProperty("--meru-slot-from", "0.72");
    const oldBtn = makeFakeEl("button");
    oldRow.appendChild(oldBtn);
    let clicks = 0;
    oldRow.addEventListener("click", () => { clicks++; });
    slotEl.appendChild(oldRow);

    // Mid-enter freeze strips enter classes/--meru-slot-from and records --meru-stale-start from live opacity
    const stale = ctrl.freeze();
    expect(stale).not.toBeNull();
    expect(SmoothSlots.activeCount()).toBe(1);
    expect(stale!.style.getPropertyValue("--meru-stale-start")).toBe("0.72");
    const frozenRow = stale!.childNodes[0]!;
    expect(frozenRow.classList.contains("meru-slot-enter")).toBe(false);
    expect(frozenRow.classList.contains("meru-panel-enter")).toBe(false);
    expect(frozenRow.style.getPropertyValue("--meru-slot-from")).toBe("");
    expect(frozenRow.getAttribute("data-ui")).toBeNull();
    expect(frozenRow.getAttribute("data-stale-ui")).toBe("studio-entry-row");
    expect(frozenRow.getAttribute("data-entry-id")).toBeNull();
    expect(frozenRow.getAttribute("data-list-entry-id")).toBeNull();
    expect(frozenRow.id).toBe("");
    expect(frozenRow.tabIndex).toBe(-1);
    expect(frozenRow.childNodes[0]!.disabled).toBe(true);
    frozenRow.click();
    expect(clicks).toBe(0);

    const listEl = makeFakeEl("div");
    const footEl = makeFakeEl("div");
    footEl.dataset.ui = "footer";
    let hadEnterAtMeasure = true;
    slotEl._onMeasure = () => {
      expect(SmoothSlots.activeCount()).toBe(0);
      expect(slotEl.style.minHeight).toBe("");
      hadEnterAtMeasure = listEl.classList.contains("meru-slot-enter");
    };
    ctrl.commit([listEl, footEl], { mode: "replace", scrollEl, enterTarget: listEl });
    expect(minHeightBeforeRelease).toBe("260px");
    expect(footerMountedAtRelease).toBe(true);
    expect(hadEnterAtMeasure).toBe(false);
    expect(scrollEl.scrollTop).toBe(190);
    expect(listEl.classList.contains("meru-slot-enter")).toBe(true);
    expect(listEl.style.getPropertyValue("--meru-slot-from")).toBe("0.72");

    // Empty-slot freeze() with onRelease still registers so failClosedAll() clears minHeight/aria-busy
    const emptySlot = makeFakeEl("div");
    emptySlot.style.minHeight = "180px";
    emptySlot.setAttribute("aria-busy", "true");
    let emptyReleased = false;
    const emptyCtrl = createCtrl(emptySlot, {
      onRelease: () => {
        emptyReleased = true;
        emptySlot.style.minHeight = "";
        emptySlot.removeAttribute("aria-busy");
      },
    });
    expect(emptyCtrl.freeze()).toBeNull();
    expect(SmoothSlots.activeCount()).toBe(1);
    SmoothSlots.failClosedAll();
    expect(emptyReleased).toBe(true);
    expect(emptySlot.style.minHeight).toBe("");
    expect(emptySlot.getAttribute("aria-busy")).toBeNull();
    expect(SmoothSlots.activeCount()).toBe(0);

    // Second replace strips residual enter class before measuring
    const listEl2 = makeFakeEl("div");
    slotEl.classList.add("meru-slot-enter");
    listEl2.classList.add("meru-slot-enter");
    let residualEnterAtSecondMeasure = true;
    slotEl._onMeasure = () => {
      residualEnterAtSecondMeasure =
        slotEl.classList.contains("meru-slot-enter") || listEl2.classList.contains("meru-slot-enter");
    };
    ctrl.commit([listEl2], { mode: "replace", scrollEl, enterTarget: listEl2 });
    expect(residualEnterAtSecondMeasure).toBe(false);

    // Append mode preserves scrollTop with zero enter class
    scrollEl.scrollTop = 410;
    const listEl3 = makeFakeEl("div");
    ctrl.commit([listEl3], { mode: "append", scrollEl, enterTarget: listEl3, prevScrollTop: 410 });
    expect(scrollEl.scrollTop).toBe(410);
    expect(listEl3.classList.contains("meru-slot-enter")).toBe(false);

    // CSS ceiling >= 0.98 & reduced motion skip enter animation
    cssCeiling = "0.99";
    const listEl4 = makeFakeEl("div");
    ctrl.commit([listEl4], { mode: "replace", scrollEl, enterTarget: listEl4 });
    expect(listEl4.classList.contains("meru-slot-enter")).toBe(false);

    cssCeiling = "0.8";
    reducedMotion = true;
    const listEl5 = makeFakeEl("div");
    ctrl.commit([listEl5], { mode: "replace", scrollEl, enterTarget: listEl5 });
    expect(listEl5.classList.contains("meru-slot-enter")).toBe(false);

    // 100 detached re-renders -> pruneDisconnected leaves activeCount === 0
    for (let i = 0; i < 100; i++) {
      const s = makeFakeEl("div");
      s.appendChild(makeFakeEl("div"));
      createCtrl(s).freeze();
      s.isConnected = false;
      SmoothSlots.pruneDisconnected();
    }
    expect(SmoothSlots.activeCount()).toBe(0);
  });

  it("2. Shell-level 4-slot scope boundary, failClosedAll() lifecycle hooks, CSS motion contracts & zero Stage-2 concurrency rewrite", () => {
    expect(DEFAULT_SHELL_CSS).toContain("--meru-slot-enter-from: 0.8;");
    expect(DEFAULT_SHELL_CSS).toContain("opacity: var(--meru-stale-start, 1);");
    expect(DEFAULT_SHELL_CSS).toContain(".actor-history-body-slot > .meru-slot-stale");
    expect(DEFAULT_SHELL_CSS).toContain("meruDelayedReveal 1ms step-end 220ms both !important");
    expect(DEFAULT_SHELL_CSS).toContain(
      'html[data-surface="liquid-glass"] [data-lg-host="1"]:not([data-lg-ready="1"]) > .lg-canvas-layer',
    );

    // Only the 4 approved slots wire SmoothSlots; Rules, Inbox, and Entries empty-state must NOT wrap sec
    const rulesSrc = extractBlock(DEFAULT_SHELL_JS, "function buildRulesSection(");
    const inboxSrc = extractBlock(DEFAULT_SHELL_JS, "function buildInboxTriageSection(");
    expect(rulesSrc).not.toContain("createSmoothSlotController");
    expect(inboxSrc).not.toContain("createSmoothSlotController");

    const entriesSrc = extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection(");
    const objectsSrc = extractBlock(DEFAULT_SHELL_JS, "function buildObjectsSection(");
    const objPageSrc = extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage(");
    const actorSrc = extractBlock(DEFAULT_SHELL_JS, "function populateActorHistorySection(");
    expect(entriesSrc).not.toContain("createSmoothSlotController(sec");
    expect(entriesSrc).toContain("createSmoothSlotController(listWrap");
    expect(objectsSrc).toContain("createSmoothSlotController(listWrap");
    expect(objPageSrc).toContain("createSmoothSlotController(streamWrap");
    expect(actorSrc).toContain("createSmoothSlotController(histBody");

    // 4 lifecycle hooks call SmoothSlots.failClosedAll() (advanceNavEpoch, serverChangeGen, refreshAll foreground, Sign Out)
    const failClosedCalls = DEFAULT_SHELL_JS.match(/SmoothSlots\.failClosedAll\s*\(\)/g) || [];
    expect(failClosedCalls.length).toBeGreaterThanOrEqual(4);

    // Option A slimming: zero Stage-2 global concurrency rewrite
    expect(DEFAULT_SHELL_JS).not.toContain("const READ_CHANNELS =");
    expect(DEFAULT_SHELL_JS).not.toContain("function cancelReads(");
    expect(DEFAULT_SHELL_JS).not.toContain("function markReadsDirty(");
  });

  it("3. Realm Entries scoped search + old /v1/ls 503 race preserves active search loading/aria-busy and re-renders settled search", async () => {
    const smoothSrc = extractStatement(DEFAULT_SHELL_JS, "const SmoothSlots =");
    const createCtrlSrc = extractBlock(DEFAULT_SHELL_JS, "function createSmoothSlotController(");
    const entriesSrc = extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection(");

    let resolveEntriesLoad!: (v: { ok: boolean }) => void;
    const state: Record<string, unknown> = {
      activeRealmPath: "/eng",
      entryKindFilter: "all",
      entrySearchFilter: "",
      showLedgerHistory: false,
      navEpoch: 1,
      serverChangeGen: 1,
      realmSyncedChangeGen: 1,
      realmEntries: [{ id: "rec_1", kind: "finding", title: "Alpha" }],
      realmEntriesLoading: false,
      realmEntriesRevalidating: false,
      realmEntriesError: null,
      realmEntriesHasMore: false,
      realmEntriesTotal: 1,
      realmSearch: { status: "idle", seq: 0, items: [], highlights: {}, error: null, executedQuery: "" },
    };

    const wsScroll = makeFakeEl("div");
    const docEl = makeFakeEl("html");
    const ctx: Record<string, unknown> = {
      state,
      realmSearchDebounceTimer: null,
      activeRealmSearchUpdater: null,
      document: {
        createElement: (t: string) => makeFakeEl(t),
        documentElement: docEl,
        querySelector: () => null,
      },
      window: {
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ getPropertyValue: () => "0.8", opacity: "1" }),
      },
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      st: (k: string) => k,
      fmtNum: (n: number) => String(n),
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      kindMeta: (k: string) => ({ icon: () => makeFakeEl("svg"), label: k }),
      makeIconBtn: (_i: unknown, _t: string, onClick: () => void, cls?: string) => {
        const b = makeFakeEl("button");
        if (cls) b.className = cls;
        b.addEventListener("click", onClick);
        return b;
      },
      buildStudioEntryRow: (item: { id: string; title?: string }) => {
        const r = makeFakeEl("div");
        r.dataset.ui = "studio-entry-row";
        r.dataset.entryId = item.id;
        r.textContent = item.title || item.id;
        return r;
      },
      getWorkspaceScrollEl: () => wsScroll,
      buildRulesWhisperBanner: () => null,
      getFilteredRealmEntries: () => state.realmEntries,
      isSearchServerStale: () => false,
      isRealmSearchStale: () => false,
      meetsAutoSearchMinQuery: (q: string) => q.length >= 2,
      isImeComposingEvent: () => false,
      cancelPendingRealmSearchTimer: () => {},
      resetRealmSearch: () => {},
      runRealmEntriesSearch: () => {
        const rs = state.realmSearch as Record<string, unknown>;
        rs.seq = Number(rs.seq || 0) + 1;
        rs.status = "loading";
        rs.executedQuery = state.entrySearchFilter;
        (ctx.activeRealmSearchUpdater as (o: unknown) => void)?.({ delayedLoading: true });
      },
      loadRealmEntries: () =>
        new Promise<{ ok: boolean }>((res) => {
          resolveEntriesLoad = res;
        }),
      WeakMap, Map, Set, Math, Number, String, Boolean, Array, Promise,
    };

    const isRuleAssetSrc = extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset(");
    vm.runInNewContext(`${isRuleAssetSrc}\n${smoothSrc}\n${createCtrlSrc}\n${entriesSrc}\nglobalThis.__build = buildEntriesSection;`, ctx);
    const sec = (ctx.__build as (rules: unknown[], rc: Record<string, number>) => FakeEl)([], {
      directConclusions: 1,
      subtreeConclusions: 1,
      childRealmsCount: 0,
    });
    const listWrap = sec.childNodes[sec.childNodes.length - 1]!;
    const kindFindingBtn = sec.querySelector('.kind-filter-btn[data-kind="finding"]')!;
    const searchInp = sec.querySelector('[data-ui="realm-entries-search-input"]')!;

    // 1. Trigger kind filter -> starts /v1/ls
    kindFindingBtn.click();
    expect(state.realmEntriesLoading).toBe(true);

    // 2. While /v1/ls is in flight, user types scoped search -> search enters loading
    searchInp.value = "gateway";
    searchInp.dispatchEvent({ type: "input" });
    expect((state.realmSearch as Record<string, unknown>).status).toBe("loading");
    expect(listWrap.getAttribute("aria-busy")).toBe("true");
    expect(listWrap.querySelector('[data-ui="realm-search-loading"]')).not.toBeNull();

    // 3. Old /v1/ls fails with 503 -> must NOT wipe active search loading or aria-busy
    state.realmEntriesLoading = false;
    state.realmEntriesError = "503 Service Unavailable";
    resolveEntriesLoad({ ok: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(listWrap.getAttribute("aria-busy")).toBe("true");
    expect(listWrap.querySelector('[data-ui="realm-search-loading"]')).not.toBeNull();

    // 4. Settled search (status: "done") with residual stale/busy + late /v1/ls 503 -> re-renders settled search rows & clears stale/busy
    state.entrySearchFilter = "gateway";
    state.entryKindFilter = "finding";
    state.realmEntriesError = null;
    state.realmSearch = {
      status: "done",
      seq: 2,
      items: [{ id: "rec_hit", kind: "finding", title: "Settled Hit" }],
      highlights: {},
      error: null,
      executedQuery: "gateway",
    };
    const sec2 = (ctx.__build as (rules: unknown[], rc: Record<string, number>) => FakeEl)([], {
      directConclusions: 1,
      subtreeConclusions: 1,
      childRealmsCount: 0,
    });
    const listWrap2 = sec2.childNodes[sec2.childNodes.length - 1]!;
    const kindDecisionBtn = sec2.querySelector('.kind-filter-btn[data-kind="decision"]')!;
    // Simulate search entering loading (items cleared while loading -> stale + aria-busy active), then settling to "done" BEFORE old /v1/ls 503 returns
    ctx.runRealmEntriesSearch = () => {
      const rs = state.realmSearch as Record<string, unknown>;
      rs.status = "loading";
      rs.items = [];
      (ctx.activeRealmSearchUpdater as (o: unknown) => void)?.({ delayedLoading: true });
    };
    kindDecisionBtn.click();
    expect(listWrap2.getAttribute("aria-busy")).toBe("true");
    expect(listWrap2.querySelector('[data-meru-stale="1"]')).not.toBeNull();

    // Search finishes & settles to "done" with rec_hit (without clearing stale yet), then old /v1/ls fails with 503
    (state.realmSearch as Record<string, unknown>).status = "done";
    (state.realmSearch as Record<string, unknown>).items = [{ id: "rec_hit", kind: "finding", title: "Settled Hit" }];
    state.realmEntriesLoading = false;
    state.realmEntriesError = "503 Service Unavailable";
    resolveEntriesLoad({ ok: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(listWrap2.querySelector('[data-meru-stale="1"]')).toBeNull();
    expect(listWrap2.getAttribute("aria-busy")).toBeNull();
    expect(listWrap2.querySelector('[data-entry-id="rec_hit"]')).not.toBeNull();

    // 5. Rules-only realm (1 rule, 0 entries, 0 subtree) preserves BOTH rules-whisper-banner and empty-entries
    const bannerEl = makeFakeEl("div");
    bannerEl.dataset.ui = "rules-whisper-banner";
    ctx.buildRulesWhisperBanner = () => bannerEl;
    state.entrySearchFilter = "";
    state.entryKindFilter = "all";
    state.realmEntries = [];
    state.realmEntriesLoading = false;
    state.realmEntriesError = null;
    const rulesOnlySec = (ctx.__build as (rules: unknown[], rc: Record<string, number>) => FakeEl)(
      [{ id: "rule_1", kind: "rule", title: "Root Rule" }],
      { directConclusions: 0, subtreeConclusions: 0, childRealmsCount: 0 },
    );
    expect(rulesOnlySec.querySelector('[data-ui="rules-whisper-banner"]')).not.toBeNull();
    expect(rulesOnlySec.querySelector('[data-ui="empty-entries"]')).not.toBeNull();
  });

  it("4. Actor Load More unrelated re-render during loading-more preserves pendingAppendScroll, then consumes it on settle", () => {
    const smoothSrc = extractStatement(DEFAULT_SHELL_JS, "const SmoothSlots =");
    const createCtrlSrc = extractBlock(DEFAULT_SHELL_JS, "function createSmoothSlotController(");
    const actorSrc = extractBlock(DEFAULT_SHELL_JS, "function populateActorHistorySection(");

    const scrollEl = makeFakeEl("div");
    scrollEl.scrollTop = 320;
    const state: Record<string, unknown> = {
      actorActivity: {
        actorId: "actor_1",
        status: "loading-more",
        items: [{ id: "rec_1", kind: "finding", title: "Row 1", createdAt: "2026-12-10T00:00:00Z" }],
        hasMore: true,
        error: null,
        kindFilter: "all",
        appendSeq: 1,
        pendingAppendScroll: { seq: 1, scrollTop: 320 },
        pendingFilterAnimate: false,
        pendingDelayedLoading: false,
      },
    };
    const docEl = makeFakeEl("html");
    const ctx: Record<string, unknown> = {
      state,
      ACTOR_ACTIVITY_PAGE_SIZE: 25,
      document: {
        createElement: (t: string) => makeFakeEl(t),
        documentElement: docEl,
        activeElement: null,
        querySelector: () => scrollEl,
      },
      window: {
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ getPropertyValue: () => "0.8", opacity: "1" }),
      },
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      st: (k: string) => k,
      fmtNum: (n: number) => String(n),
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeFakeEl("svg") }),
      fmtRelTime: () => "just now",
      fmtTime: () => "10:00",
      formatTime: () => "10:00",
      fmtShortTime: () => "10:00",
      pulseRawKindLabel: (k: string) => k,
      formatCompactActionTime: () => "10:00",
      formatStamp: () => "2026-12-10 10:00",
      captureActorHistoryFocus: () => null,
      restoreActorHistoryFocus: () => {},
      getFilteredActorActivityItems: () => (state.actorActivity as { items: unknown[] }).items,
      groupActorHistoryByDay: (items: unknown[]) => [{ label: "Today", items }],
      formatActorDayBucketLabel: (k: string) => k || "Today",
      buildActorHistoryRow: (item: { id: string; title: string }) => {
        const r = makeFakeEl("div");
        r.dataset.ui = "actor-history-row";
        r.textContent = item.title;
        return r;
      },
      requestActorActivitySync: () => Promise.resolve(),
      WeakMap, Map, Set, Math, Number, String, Boolean, Array,
    };

    vm.runInNewContext(`${smoothSrc}\n${createCtrlSrc}\n${actorSrc}\nglobalThis.__pop = populateActorHistorySection;`, ctx);
    const histSec = makeFakeEl("section");
    const aa = state.actorActivity as Record<string, unknown>;

    // Unrelated re-render while status === "loading-more" must NOT wipe pendingAppendScroll
    (ctx.__pop as (s: FakeEl, a: Record<string, unknown>) => void)(histSec, aa);
    expect(aa.pendingAppendScroll).toEqual({ seq: 1, scrollTop: 320 });

    // Now Load More settles: scrollTop drifts to 100 before commit, commit restores 320 in append mode and nulls pendingAppendScroll
    aa.status = "done";
    (aa.items as unknown[]).push({ id: "rec_2", kind: "finding", title: "Row 2", createdAt: "2026-12-10T00:01:00Z" });
    scrollEl.scrollTop = 100;
    (ctx.__pop as (s: FakeEl, a: Record<string, unknown>) => void)(histSec, aa);

    expect(aa.pendingAppendScroll).toBeNull();
    expect(scrollEl.scrollTop).toBe(320);
    const histBody = histSec.querySelector(".actor-history-body-slot")!;
    expect(histBody.classList.contains("meru-slot-enter")).toBe(false);
  });

  it("5. Liquid Glass full lifecycle: enable->disable->enable, contextlost->restored (zero leaked listeners & canvas clear), drawImage throw fail-closed, Popover fixedBackdrop enter & untransformed geometry", () => {
    const lgClassSrc = extractBlock(DEFAULT_SHELL_JS, "class MeruLiquidGlassRuntime");
    expect(lgClassSrc).not.toContain("fillText");
    expect(lgClassSrc).not.toContain(".presence-pane");
    expect(lgClassSrc).toContain("webglcontextlost");
    expect(lgClassSrc).toContain("webglcontextrestored");
    expect(lgClassSrc).toContain("deleteTexture");
    expect(lgClassSrc).toContain("deleteBuffer");
    expect(lgClassSrc).toContain("deleteProgram");
    expect(lgClassSrc).toContain("deleteShader");

    const deleted: string[] = [];
    const backOps: string[] = [];
    const offscreens: FakeEl[] = [];
    let contextLostFlag = false;
    let drawImageShouldThrow = false;
    let pendingGlErr = 0;
    let errOnTexImage2D = 0;
    let errOnDrawArrays = 0;
    let rafCallback: (() => void) | null = null;
    let rafCalls = 0;
    let hiddenFlag = false;
    let reducedFlag = false;

    const fakeGl = {
      NO_ERROR: 0,
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
      ARRAY_BUFFER: 5, STATIC_DRAW: 6, FLOAT: 7, TEXTURE0: 8, TEXTURE_2D: 9,
      TEXTURE_MIN_FILTER: 10, TEXTURE_MAG_FILTER: 11, TEXTURE_WRAP_S: 12, TEXTURE_WRAP_T: 13,
      LINEAR: 14, CLAMP_TO_EDGE: 15, RGBA: 16, UNSIGNED_BYTE: 17, COLOR_BUFFER_BIT: 18, TRIANGLES: 19,
      isContextLost: () => contextLostFlag,
      getError: () => {
        const e = pendingGlErr;
        pendingGlErr = 0;
        return e;
      },
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      useProgram: () => {},
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: () => {},
      getAttribLocation: () => 0,
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      getUniformLocation: () => ({}),
      createTexture: () => ({}),
      bindTexture: () => {},
      texParameteri: () => {},
      activeTexture: () => {},
      texImage2D: () => {
        if (errOnTexImage2D) pendingGlErr = errOnTexImage2D;
      },
      viewport: () => {},
      clearColor: () => {},
      clear: () => {},
      uniform1i: () => {},
      uniform1f: () => {},
      uniform2f: () => {},
      uniform4f: () => {},
      drawArrays: () => {
        if (errOnDrawArrays) pendingGlErr = errOnDrawArrays;
      },
      deleteTexture: () => deleted.push("texture"),
      deleteBuffer: () => deleted.push("buffer"),
      deleteProgram: () => deleted.push("program"),
      deleteShader: () => deleted.push("shader"),
    };
    const fakeBackCtx = {
      save: () => {}, restore: () => {}, scale: () => {}, fillRect: () => {},
      beginPath: () => {},
      rect: () => backOps.push("rect"),
      fill: () => backOps.push("fill"),
      stroke: () => {},
      fillStyle: "", strokeStyle: "", lineWidth: 0,
    };
    const fakeHostCtx2d = {
      clearRect: () => {},
      drawImage: () => {
        if (drawImageShouldThrow) throw new Error("GPU copy failed");
      },
    };

    const bodyEl = makeFakeEl("body");
    const popoverEl = makeFakeEl("div");
    popoverEl.className = "floating-popover meru-popover-enter";
    // Simulate scale(0.96) transform in getBoundingClientRect vs untransformed style/offset
    popoverEl.style.left = "120px";
    popoverEl.style.top = "80px";
    popoverEl._offsetWidth = 240;
    popoverEl._offsetHeight = 160;
    popoverEl._rectLeft = 125;
    popoverEl._rectTop = 84;
    popoverEl._rectWidth = 230;
    popoverEl._rectHeight = 152;
    bodyEl.appendChild(popoverEl);

    const staleRow = makeFakeEl("div");
    staleRow.className = "studio-entry-row";
    const staleWrap = makeFakeEl("div");
    staleWrap.dataset.meruStale = "1";
    staleWrap.appendChild(staleRow);

    const visibleRow = makeFakeEl("div");
    visibleRow.className = "studio-entry-row";
    visibleRow._rectHeight = 40;

    const ctx: Record<string, unknown> = {
      LG_VERT_SRC: "",
      LG_FRAG_SRC: "",
      LG_SURFACE_SPECS: [
        {
          selector: ".floating-popover",
          fixedBackdrop: true,
          pad: 0,
          radius: 12,
          bezel: 14,
          refract: 0.14,
          dispersion: 0.04,
          frost: 2,
          tintDark: [0.06, 0.07, 0.09, 0.8],
          tintLight: [1, 1, 1, 0.8],
        },
      ],
      Float32Array, Set, Map, Math, Number, parseFloat,
      prefersReducedMotion: () => reducedFlag,
      requestAnimationFrame: (cb: () => void) => { rafCallback = cb; return ++rafCalls; },
      cancelAnimationFrame: () => { rafCallback = null; },
      MutationObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({
        display: "block", visibility: "visible", opacity: "1",
        backgroundColor: "rgb(10, 12, 16)", borderTopLeftRadius: "12px",
        borderTopWidth: "0px", borderTopColor: "transparent",
      }),
      window: {
        innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1,
        addEventListener: () => {}, removeEventListener: () => {},
      },
      document: {
        get hidden() { return hiddenFlag; },
        body: bodyEl,
        documentElement: Object.assign(makeFakeEl("html"), { dataset: { theme: "dark" } }),
        addEventListener: () => {}, removeEventListener: () => {},
        querySelectorAll: (sel: string) => (sel === ".floating-popover" ? [popoverEl] : [staleRow, visibleRow]),
        createElement: (tag: string) => {
          const el = makeFakeEl(tag);
          if (tag === "canvas") {
            el.getContext = (kind: string) => {
              if (kind === "webgl2") { offscreens.push(el); return fakeGl; }
              return el.classList.contains("lg-canvas-layer") ? fakeHostCtx2d : fakeBackCtx;
            };
          }
          return el;
        },
      },
    };

    vm.runInNewContext(`${lgClassSrc}\nglobalThis.__rt = new MeruLiquidGlassRuntime();`, ctx);
    const rt = ctx.__rt as {
      enable: () => void;
      disable: () => void;
      hosts: Map<FakeEl, { canvas: FakeEl }>;
      _onPointer: (e: { clientX: number; clientY: number }) => void;
      contextLost: boolean;
      supported: boolean | null;
    };

    // 1. enable() + first frame renders Popover sibling canvas with meru-popover-enter & untransformed geometry
    rt.enable();
    expect(rt.supported).toBe(true);
    expect(rafCallback).not.toBeNull();
    rafCallback!();
    const rec = rt.hosts.get(popoverEl)!;
    expect(rec).toBeDefined();
    expect(rec.canvas.classList.contains("meru-popover-enter")).toBe(true);
    expect(rec.canvas.style.left).toBe("120px");
    expect(rec.canvas.style.top).toBe("80px");
    expect(rec.canvas.style.width).toBe("240px");
    expect(rec.canvas.style.height).toBe("160px");
    expect(popoverEl.getAttribute("data-lg-ready")).toBe("1");
    expect(backOps).toEqual(["rect", "fill"]);

    // 2. pointermove idle under reduced-motion or hidden
    const rafBefore = rafCalls;
    reducedFlag = true;
    rt._onPointer({ clientX: 50, clientY: 50 });
    reducedFlag = false;
    hiddenFlag = true;
    rt._onPointer({ clientX: 60, clientY: 60 });
    hiddenFlag = false;
    expect(rafCalls).toBe(rafBefore);

    // 3. webglcontextlost clears host canvas + hides it + strips data-lg-ready
    const firstOffscreen = offscreens[0]!;
    contextLostFlag = true;
    let prevented = false;
    firstOffscreen.dispatchEvent({ type: "webglcontextlost", preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(rt.contextLost).toBe(true);
    expect(popoverEl.getAttribute("data-lg-ready")).toBeNull();
    expect(rec.canvas.width).toBe(0);
    expect(rec.canvas.height).toBe(0);
    expect(rec.canvas.style.visibility).toBe("hidden");

    // 4. webglcontextrestored detaches old offscreen listeners, re-inits fresh GL, and recovers data-lg-ready on next frame
    contextLostFlag = false;
    firstOffscreen.dispatchEvent({ type: "webglcontextrestored" });
    expect((firstOffscreen.listeners.get("webglcontextlost") || []).length).toBe(0);
    expect((firstOffscreen.listeners.get("webglcontextrestored") || []).length).toBe(0);
    expect(offscreens.length).toBe(2);
    expect(rafCallback).not.toBeNull();
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBe("1");
    expect(rec.canvas.style.visibility).toBe("");

    // 5. drawImage() throw fails closed atomically (strips data-lg-ready & clears/hides canvas)
    drawImageShouldThrow = true;
    rt._onPointer({ clientX: 150, clientY: 100 });
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBeNull();
    expect(rec.canvas.width).toBe(0);
    expect(rec.canvas.style.visibility).toBe("hidden");
    drawImageShouldThrow = false;

    // Recover before testing silent WebGL getError() paths
    rt._onPointer({ clientX: 160, clientY: 100 });
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBe("1");
    expect(rec.canvas.style.visibility).toBe("");

    // 5b. Silent WebGL INVALID_OPERATION (0x0502) after texImage2D (no JS throw, isContextLost() === false) fails closed
    errOnTexImage2D = 0x0502;
    (rt as unknown as { markDirty: (b: boolean) => void }).markDirty(true);
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBeNull();
    expect(rec.canvas.width).toBe(0);
    expect(rec.canvas.height).toBe(0);
    expect(rec.canvas.style.visibility).toBe("hidden");
    errOnTexImage2D = 0;

    // Recover after NO_ERROR
    (rt as unknown as { markDirty: (b: boolean) => void }).markDirty(true);
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBe("1");
    expect(rec.canvas.style.visibility).toBe("");

    // 5c. Silent WebGL INVALID_OPERATION (0x0502) after drawArrays (no JS throw, isContextLost() === false) fails closed
    errOnDrawArrays = 0x0502;
    rt._onPointer({ clientX: 170, clientY: 100 });
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBeNull();
    expect(rec.canvas.width).toBe(0);
    expect(rec.canvas.height).toBe(0);
    expect(rec.canvas.style.visibility).toBe("hidden");
    errOnDrawArrays = 0;

    // Recover after NO_ERROR
    rt._onPointer({ clientX: 180, clientY: 100 });
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBe("1");
    expect(rec.canvas.style.visibility).toBe("");

    // 6. disable() -> enable() releases GL resources and re-enables cleanly
    rt.disable();
    expect(deleted).toEqual(expect.arrayContaining(["texture", "buffer", "program", "shader"]));
    expect(rt.supported).toBeNull();
    expect(rt.hosts.size).toBe(0);

    rt.enable();
    expect(rt.supported).toBe(true);
    rafCallback!();
    expect(popoverEl.getAttribute("data-lg-ready")).toBe("1");
  });

  it("6. Accessibility: stable surface-toggle aria-label + aria-pressed, and createChoiceGroup roving tabIndex + arrow-key navigation", () => {
    expect(DEFAULT_SHELL_JS).toContain('surfaceBtn.setAttribute("aria-label", st("surfaceLiquidGlass"))');
    expect(DEFAULT_SHELL_JS).toContain('btn.setAttribute("aria-label", st("surfaceLiquidGlass"))');

    const cgSrc = extractBlock(DEFAULT_SHELL_JS, "function createChoiceGroup(");
    const selected: string[] = [];
    const ctx: Record<string, unknown> = {
      document: { createElement: (t: string) => makeFakeEl(t) },
    };
    vm.runInNewContext(`${cgSrc}\nglobalThis.__cg = createChoiceGroup;`, ctx);
    const group = (ctx.__cg as (opts: unknown) => FakeEl)({
      ariaLabel: "Surface",
      activeKey: "standard",
      options: [
        { key: "standard", label: "Standard" },
        { key: "liquid-glass", label: "Liquid Glass" },
      ],
      onChange: (v: string) => selected.push(v),
    });

    const [btnStd, btnLg] = group.childNodes;
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(btnStd!.getAttribute("role")).toBe("radio");
    expect(btnStd!.tabIndex).toBe(0);
    expect(btnLg!.tabIndex).toBe(-1);

    for (const fn of btnStd!.listeners.get("keydown") || []) {
      fn({ key: "ArrowRight", preventDefault() {} });
    }
    expect(selected).toEqual(["liquid-glass"]);
    expect(btnStd!.tabIndex).toBe(-1);
    expect(btnLg!.tabIndex).toBe(0);
    expect(btnLg!.getAttribute("aria-checked")).toBe("true");
  });

  it("7. Liquid Glass is the default surface (HTML + savedSurface + getCurrentSurface) while explicit switch to standard persists", () => {
    expect(DEFAULT_SHELL_HTML).toContain('data-surface="liquid-glass"');

    const surfaceIdx = DEFAULT_SHELL_JS.indexOf('uiId: "settings-surface-choice"');
    expect(surfaceIdx).toBeGreaterThan(-1);
    const surfaceBlock = DEFAULT_SHELL_JS.slice(surfaceIdx, surfaceIdx + 360);
    expect(surfaceBlock.indexOf('key: "liquid-glass"')).toBeLessThan(surfaceBlock.indexOf('key: "standard"'));

    const savedKeyStmt = extractStatement(DEFAULT_SHELL_JS, "const SURFACE_STORAGE_KEY =");
    const savedSurfaceStmt = extractStatement(DEFAULT_SHELL_JS, "const savedSurface =");
    const getCurSrc = extractBlock(DEFAULT_SHELL_JS, "function getCurrentSurface(");
    const applySurfSrc = extractBlock(DEFAULT_SHELL_JS, "function applySurface(");

    // 1. Empty localStorage -> defaults to liquid-glass
    const store = new Map<string, string>();
    const docEl = makeFakeEl("html");
    let lgEnabled = 0;
    let lgDisabled = 0;
    const ctx: Record<string, unknown> = {
      localStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => store.set(k, String(v)),
      },
      document: {
        documentElement: docEl,
        querySelector: () => null,
      },
      liquidGlassRuntime: {
        enable: () => { lgEnabled++; },
        disable: () => { lgDisabled++; },
      },
      st: (k: string) => k,
    };
    vm.runInNewContext(
      `${savedKeyStmt}\n${savedSurfaceStmt}\ndocument.documentElement.dataset.surface = savedSurface;\n${getCurSrc}\n${applySurfSrc}\nglobalThis.__saved = savedSurface;\nglobalThis.__get = getCurrentSurface;\nglobalThis.__apply = applySurface;`,
      ctx,
    );
    expect(ctx.__saved).toBe("liquid-glass");
    expect((ctx.__get as () => string)()).toBe("liquid-glass");
    expect(docEl.dataset.surface).toBe("liquid-glass");

    // 2. Explicit switch to standard persists in localStorage and disables runtime
    (ctx.__apply as (s: string) => void)("standard");
    expect(store.get("meru-studio-surface")).toBe("standard");
    expect(docEl.dataset.surface).toBe("standard");
    expect((ctx.__get as () => string)()).toBe("standard");
    expect(lgDisabled).toBe(1);

    // 3. Reloading with "standard" in localStorage stays "standard"
    const docEl2 = makeFakeEl("html");
    const ctx2: Record<string, unknown> = {
      localStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => store.set(k, String(v)),
      },
      document: { documentElement: docEl2, querySelector: () => null },
    };
    vm.runInNewContext(
      `${savedKeyStmt}\n${savedSurfaceStmt}\ndocument.documentElement.dataset.surface = savedSurface;\n${getCurSrc}\nglobalThis.__saved = savedSurface;\nglobalThis.__get = getCurrentSurface;`,
      ctx2,
    );
    expect(ctx2.__saved).toBe("standard");
    expect((ctx2.__get as () => string)()).toBe("standard");

    // 4. Switching back to liquid-glass re-enables runtime
    (ctx.__apply as (s: string) => void)("liquid-glass");
    expect(store.get("meru-studio-surface")).toBe("liquid-glass");
    expect(lgEnabled).toBe(1);

    // 5. Cold-start auto-enable hook actually invokes liquidGlassRuntime.enable() when localStorage is empty
    const coldStartIdx = DEFAULT_SHELL_JS.indexOf("const liquidGlassRuntime =");
    const bootIdx = DEFAULT_SHELL_JS.indexOf("void boot();", coldStartIdx);
    expect(coldStartIdx).toBeGreaterThan(-1);
    expect(bootIdx).toBeGreaterThan(coldStartIdx);
    const coldStartSnippet = DEFAULT_SHELL_JS.slice(coldStartIdx, bootIdx);
    let coldEnabled = 0;
    const coldDocEl = makeFakeEl("html");
    const coldCtx: Record<string, unknown> = {
      window: {},
      document: { documentElement: coldDocEl },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 1; },
      MeruLiquidGlassRuntime: class {
        enable() { coldEnabled += 1; }
      },
    };
    vm.runInNewContext(
      `${savedKeyStmt}\n${savedSurfaceStmt}\ndocument.documentElement.dataset.surface = savedSurface;\n${getCurSrc}\n${coldStartSnippet}`,
      coldCtx,
    );
    expect(coldEnabled).toBe(1);
  });

  it("8. Object Stream settled search + late /v1/ls 503 re-renders settled search rows and clears stale/busy", async () => {
    const smoothSrc = extractStatement(DEFAULT_SHELL_JS, "const SmoothSlots =");
    const createCtrlSrc = extractBlock(DEFAULT_SHELL_JS, "function createSmoothSlotController(");
    const objPageSrc = extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage(");

    let resolveObjLoad!: (v: { ok: boolean }) => void;
    const state: Record<string, unknown> = {
      navEpoch: 1,
      serverChangeGen: 1,
      selectedObject: {
        ref: "service:api",
        kind: "service",
        name: "api",
        realmPath: "/eng",
        state: "active",
        summary: "API service",
        entryCount: 1,
        entries: [{ id: "rec_1", kind: "finding", title: "Initial" }],
      },
      objectEntryKindFilter: "all",
      objectShowHistory: false,
      objectStreamSearchOpen: true,
      objectStreamSearchQuery: "timeout",
      objectEntries: [{ id: "rec_1", kind: "finding", title: "Initial" }],
      objectEntriesLoadedRef: "service:api",
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectLoadError: null,
      objectRevalidating: false,
      objectEntriesHasMore: false,
      objectStreamSearch: {
        status: "done",
        seq: 2,
        items: [{ id: "rec_obj_hit", kind: "finding", title: "Timeout Finding" }],
        highlights: {},
        error: null,
        executedQuery: "timeout",
        hasMore: false,
      },
      realms: [{ path: "/eng", name: "eng" }],
    };

    const docEl = makeFakeEl("html");
    const bodyEl = makeFakeEl("body");
    const ctx: Record<string, unknown> = {
      state,
      objectStreamSearchDebounceTimer: null,
      activeObjectStreamSearchUpdater: null,
      activeObjectNarrativeMarkdownEl: null,
      teardownObjectNarrativeMarkdown: () => {},
      document: {
        createElement: (t: string) => makeFakeEl(t),
        documentElement: docEl,
        body: bodyEl,
        querySelector: () => null,
      },
      window: {
        location: { origin: "http://127.0.0.1:3800" },
        matchMedia: () => ({ matches: false }),
        getComputedStyle: () => ({ getPropertyValue: () => "0.8", opacity: "1" }),
      },
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      prefersReducedMotion: () => false,
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      st: (k: string) => k,
      fmtNum: (n: number) => String(n),
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      kindMeta: (k: string) => ({ key: k, icon: () => makeFakeEl("svg"), label: k }),
      iconForObjectKind: () => makeFakeEl("svg"),
      objectKindIcon: () => makeFakeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      formatRelativeTime: () => "today",
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      getObjectActivePeers: () => [],
      buildObjectSignalBarEl: () => null,
      buildObjectPeersDrawer: () => null,
      buildObjectBriefSummaryRow: (item: { title: string }) => {
        const r = makeFakeEl("div");
        r.textContent = item.title;
        return r;
      },
      render: () => {},
      makeIconBtn: (_i: unknown, _t: string, onClick: () => void, cls?: string) => {
        const b = makeFakeEl("button");
        if (cls) b.className = cls;
        b.addEventListener("click", onClick);
        return b;
      },
      buildStudioEntryRow: (item: { id: string; title?: string }) => {
        const r = makeFakeEl("div");
        r.dataset.ui = "studio-entry-row";
        r.dataset.entryId = item.id;
        r.textContent = item.title || item.id;
        return r;
      },
      renderMarkdownSafe: (s: string) => { const d = makeFakeEl("div"); d.textContent = s; return d; },
      isReducedMotionEnabled: () => false,
      isSearchServerStale: () => false,
      isObjectStreamSearchStale: () => false,
      meetsAutoSearchMinQuery: (q: string) => q.length >= 2,
      isImeComposingEvent: () => false,
      cancelPendingObjectStreamSearchTimer: () => {},
      resetObjectStreamSearch: () => {},
      runObjectStreamSearch: () => {
        const os = state.objectStreamSearch as Record<string, unknown>;
        os.status = "loading";
        os.items = [];
        (ctx.activeObjectStreamSearchUpdater as (o: unknown) => void)?.({ delayedLoading: true });
      },
      loadObjectEntries: () =>
        new Promise<{ ok: boolean }>((res) => {
          resolveObjLoad = res;
        }),
      WeakMap, Map, Set, Math, Number, String, Boolean, Array, Promise,
    };

    vm.runInNewContext(`${smoothSrc}\n${createCtrlSrc}\n${objPageSrc}\nglobalThis.__buildObj = buildObjectPage;`, ctx);
    const page = (ctx.__buildObj as () => FakeEl)();
    bodyEl.appendChild(page);
    const streamWrap = page.querySelector('[data-ui="object-stream-wrap"]')!;
    const findingBtn = page.querySelector('[data-ui="object-kind-filter-group"]')!.querySelector('button[data-kind="finding"]')!;

    // Trigger kind filter -> starts /v1/ls while search enters loading (leaving stale + aria-busy)
    findingBtn.click();
    expect(streamWrap.getAttribute("aria-busy")).toBe("true");
    expect(streamWrap.querySelector('[data-meru-stale="1"]')).not.toBeNull();

    // Search settles to "done" with rec_obj_hit BEFORE old /v1/ls returns 503 -> settleObjectSearchIfIdle re-renders settled search row & clears stale/busy
    (state.objectStreamSearch as Record<string, unknown>).status = "done";
    (state.objectStreamSearch as Record<string, unknown>).items = [{ id: "rec_obj_hit", kind: "finding", title: "Timeout Finding" }];
    state.objectEntriesLoading = false;
    state.objectEntriesError = "503 Service Unavailable";
    resolveObjLoad({ ok: false });
    await new Promise((r) => setTimeout(r, 0));

    expect(streamWrap.querySelector('[data-meru-stale="1"]')).toBeNull();
    expect(streamWrap.getAttribute("aria-busy")).toBeNull();
    expect(streamWrap.querySelector('[data-entry-id="rec_obj_hit"]')).not.toBeNull();
  });

  it("9. Liquid Glass distinguishes permanent no-WebGL2 vs transient _initGL() GL error (bounded 2 retries, cold-start & contextrestored recovery)", () => {
    const lgClassSrc = extractBlock(DEFAULT_SHELL_JS, "class MeruLiquidGlassRuntime");

    const makeHarness = (opts: { noWebgl2?: boolean; failInitErrors?: number }) => {
      let remainingInitErrors = opts.failInitErrors ?? 0;
      let rafCallback: (() => void) | null = null;
      let rafCalls = 0;
      let winListeners = 0;
      const offscreens: FakeEl[] = [];
      const bodyEl = makeFakeEl("body");
      const panelEl = makeFakeEl("div");
      panelEl.className = "modal-panel";
      panelEl._rectWidth = 320;
      panelEl._rectHeight = 200;
      bodyEl.appendChild(panelEl);

      const fakeGl = {
        NO_ERROR: 0,
        VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
        ARRAY_BUFFER: 5, STATIC_DRAW: 6, FLOAT: 7, TEXTURE0: 8, TEXTURE_2D: 9,
        TEXTURE_MIN_FILTER: 10, TEXTURE_MAG_FILTER: 11, TEXTURE_WRAP_S: 12, TEXTURE_WRAP_T: 13,
        LINEAR: 14, CLAMP_TO_EDGE: 15, RGBA: 16, UNSIGNED_BYTE: 17, COLOR_BUFFER_BIT: 18, TRIANGLES: 19,
        isContextLost: () => false,
        getError: () => {
          if (remainingInitErrors > 0) {
            remainingInitErrors -= 1;
            return 0x0502;
          }
          return 0;
        },
        createShader: () => ({}), shaderSource: () => {}, compileShader: () => {},
        getShaderParameter: () => true, createProgram: () => ({}), attachShader: () => {},
        linkProgram: () => {}, getProgramParameter: () => true, useProgram: () => {},
        createBuffer: () => ({}), bindBuffer: () => {}, bufferData: () => {},
        getAttribLocation: () => 0, enableVertexAttribArray: () => {}, vertexAttribPointer: () => {},
        getUniformLocation: () => ({}), createTexture: () => ({}), bindTexture: () => {},
        texParameteri: () => {}, activeTexture: () => {}, texImage2D: () => {},
        viewport: () => {}, clearColor: () => {}, clear: () => {},
        uniform1i: () => {}, uniform1f: () => {}, uniform2f: () => {}, uniform4f: () => {},
        drawArrays: () => {},
        deleteTexture: () => {}, deleteBuffer: () => {}, deleteProgram: () => {}, deleteShader: () => {},
      };
      const fake2d = {
        save: () => {}, restore: () => {}, scale: () => {}, fillRect: () => {},
        beginPath: () => {}, rect: () => {}, fill: () => {}, stroke: () => {},
        clearRect: () => {}, drawImage: () => {},
        fillStyle: "", strokeStyle: "", lineWidth: 0,
      };
      const ctx: Record<string, unknown> = {
        LG_VERT_SRC: "",
        LG_FRAG_SRC: "",
        LG_SURFACE_SPECS: [
          {
            selector: ".modal-panel",
            fixedBackdrop: false,
            pad: 0, radius: 12, bezel: 14, refract: 0.14, dispersion: 0.04, frost: 2,
            tintDark: [0.06, 0.07, 0.09, 0.8], tintLight: [1, 1, 1, 0.8],
          },
        ],
        Float32Array, Set, Map, Math, Number, parseFloat,
        prefersReducedMotion: () => false,
        requestAnimationFrame: (cb: () => void) => { rafCallback = cb; return ++rafCalls; },
        cancelAnimationFrame: () => { rafCallback = null; },
        MutationObserver: class { observe() {} disconnect() {} },
        getComputedStyle: () => ({
          display: "block", visibility: "visible", opacity: "1",
          backgroundColor: "rgb(10, 12, 16)", borderTopLeftRadius: "12px",
          borderTopWidth: "0px", borderTopColor: "transparent",
        }),
        window: {
          innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1,
          addEventListener: () => { winListeners += 1; },
          removeEventListener: () => { winListeners -= 1; },
        },
        document: {
          hidden: false,
          body: bodyEl,
          documentElement: Object.assign(makeFakeEl("html"), { dataset: { theme: "dark" } }),
          addEventListener: () => {}, removeEventListener: () => {},
          querySelectorAll: (sel: string) => (sel === ".modal-panel" ? [panelEl] : []),
          createElement: (tag: string) => {
            const el = makeFakeEl(tag);
            if (tag === "canvas") {
              el.getContext = (kind: string) => {
                if (kind === "webgl2") {
                  if (opts.noWebgl2) return null;
                  offscreens.push(el);
                  return fakeGl;
                }
                return fake2d;
              };
            }
            return el;
          },
        },
      };
      vm.runInNewContext(`${lgClassSrc}\nglobalThis.__rt = new MeruLiquidGlassRuntime();`, ctx);
      return {
        rt: ctx.__rt as { enable: () => void; supported: boolean | null; hosts: Map<FakeEl, { canvas: FakeEl }>; initRetryCount: number },
        panelEl,
        offscreens,
        getRafCalls: () => rafCalls,
        getWinListeners: () => winListeners,
        setRemainingInitErrors: (n: number) => { remainingInitErrors = n; },
        runNextFrame: () => {
          const cb = rafCallback;
          rafCallback = null;
          if (cb) cb();
        },
      };
    };

    // 1. Permanent no-WebGL2 -> supported === false immediately, zero listeners, zero rAF
    const noGl = makeHarness({ noWebgl2: true });
    noGl.rt.enable();
    expect(noGl.rt.supported).toBe(false);
    expect(noGl.getWinListeners()).toBe(0);
    expect(noGl.getRafCalls()).toBe(0);

    // 2. Cold-start one-shot _initGL() GL error 0x0502 -> fails closed (supported === null, no data-lg-ready), next frame retries & succeeds
    const transient = makeHarness({ failInitErrors: 1 });
    transient.rt.enable();
    expect(transient.rt.supported).toBeNull();
    expect(transient.panelEl.getAttribute("data-lg-ready")).toBeNull();
    expect(transient.getRafCalls()).toBe(1);
    transient.runNextFrame();
    expect(transient.rt.supported).toBe(true);
    expect(transient.rt.initRetryCount).toBe(0);
    expect(transient.panelEl.getAttribute("data-lg-ready")).toBe("1");
    expect(transient.rt.hosts.get(transient.panelEl)!.canvas.style.visibility).toBe("");

    // 3. webglcontextrestored with one-shot _initGL() GL error 0x0502 -> fails closed, next frame retries & recovers data-lg-ready="1"
    const activeOffscreen = transient.offscreens[transient.offscreens.length - 1]!;
    activeOffscreen.dispatchEvent({ type: "webglcontextlost", preventDefault: () => {} });
    expect(transient.panelEl.getAttribute("data-lg-ready")).toBeNull();
    transient.setRemainingInitErrors(1);
    activeOffscreen.dispatchEvent({ type: "webglcontextrestored" });
    expect(transient.rt.supported).toBeNull();
    expect(transient.panelEl.getAttribute("data-lg-ready")).toBeNull();
    transient.runNextFrame();
    expect(transient.rt.supported).toBe(true);
    expect(transient.panelEl.getAttribute("data-lg-ready")).toBe("1");

    // 4. Persistent _initGL() GL error > 2 retries -> supported === false and stops scheduling rAF
    const broken = makeHarness({ failInitErrors: 99 });
    broken.rt.enable(); // attempt 1 -> initRetryCount = 1, supported = null, schedules rAF #1
    expect(broken.rt.supported).toBeNull();
    broken.runNextFrame(); // attempt 2 -> initRetryCount = 2, supported = null, schedules rAF #2
    expect(broken.rt.supported).toBeNull();
    broken.runNextFrame(); // attempt 3 -> initRetryCount = 3 > 2, supported = false, no more rAF
    expect(broken.rt.supported).toBe(false);
    const rafAfterStop = broken.getRafCalls();
    broken.runNextFrame();
    expect(broken.getRafCalls()).toBe(rafAfterStop);
  });
});
