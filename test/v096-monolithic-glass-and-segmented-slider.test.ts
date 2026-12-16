import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const V095_BASELINE_COMMIT = "85b6004d75ba888191e42c8f229ac26cd8e74a6d";
const BASELINE_POLICY_SHA256 = "e74ee385ee3f332084262308bcf3f18df28861aaac46e0ec6b3e9235bde28f17";
const BASELINE_UI_ASSETS_SHA256 = "54dd211c454e0c9489b1a5e158c9928c1e1f518080fd5c398d634e6031ca3e02";

interface FakeEl {
  tagName: string;
  id: string;
  className: string;
  textContent: string;
  title: string;
  type: string;
  role: string;
  tabIndex: number;
  disabled: boolean;
  hidden: boolean;
  inert: boolean;
  isConnected: boolean;
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  parentNode: FakeEl | null;
  readonly parentElement: FakeEl | null;
  readonly offsetParent: FakeEl | null;
  childNodes: FakeEl[];
  firstChild: FakeEl | null;
  attrs: Record<string, string>;
  dataset: Record<string, string>;
  style: Record<string, string> & { setProperty?: (k: string, v: string) => void };
  listeners: Map<string, Array<(e?: unknown) => void>>;
  capturedPointerIds: number[];
  releasedPointerIds: number[];
  clickCount: number;
  focusCount: number;
  classList: {
    add: (...c: string[]) => void;
    remove: (...c: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
    contains: (c: string) => boolean;
  };
  appendChild: (c: FakeEl) => FakeEl;
  insertBefore: (c: FakeEl, ref: FakeEl | null) => FakeEl;
  removeChild: (c: FakeEl) => FakeEl;
  contains: (node: unknown) => boolean;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  removeEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  dispatchEvent: (ev: Record<string, unknown>) => void;
  setPointerCapture: (id: number) => void;
  releasePointerCapture: (id: number) => void;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  closest: (sel: string) => FakeEl | null;
  click: () => void;
  focus: (opts?: unknown) => void;
}

function matchesSimpleSelector(el: FakeEl, rawSel: string): boolean {
  const parts = rawSel.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.some((p) => {
    const tokens = p.match(/^[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[a-zA-Z0-9_-]+(?:="[^"]*")?\]|:not\([^)]+\)/g);
    if (!tokens || tokens.join("") !== p) return false;
    for (const tok of tokens) {
      if (tok.startsWith(":not(") && tok.endsWith(")")) {
        const inner = tok.slice(5, -1).trim();
        if (matchesSimpleSelector(el, inner)) return false;
      } else if (tok.startsWith(".")) {
        if (!el.classList.contains(tok.slice(1))) return false;
      } else if (tok.startsWith("[")) {
        const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(tok);
        if (!attrMatch) return false;
        const name = attrMatch[1]!;
        let val = el.getAttribute(name);
        if (val === null) {
          if (name === "hidden" && el.hidden) val = "";
          else if (name === "disabled" && el.disabled) val = "";
          else if (name === "inert" && el.inert) val = "";
          else if (name === "tabindex" && typeof el.tabIndex === "number") val = String(el.tabIndex);
        }
        if (val === null) return false;
        if (attrMatch[2] !== undefined && val !== attrMatch[2]) return false;
      } else {
        if (el.tagName !== tok.toUpperCase()) return false;
      }
    }
    return true;
  });
}

function makeFakeEl(tagName = "div", onFocus?: (el: FakeEl) => void): FakeEl {
  const attrs: Record<string, string> = {};
  const dataset: Record<string, string> = {};
  const classes = new Set<string>();
  const style: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
  style.setProperty = (k: string, v: string) => {
    style[k] = String(v);
  };
  const listeners = new Map<string, Array<(e?: unknown) => void>>();

  const el: FakeEl = {
    tagName: tagName.toUpperCase(),
    get id() { return attrs.id || ""; },
    set id(v: string) { attrs.id = String(v); },
    get className() { return Array.from(classes).join(" "); },
    set className(v: string) {
      classes.clear();
      for (const t of String(v || "").split(/\s+/).filter(Boolean)) classes.add(t);
    },
    textContent: "",
    title: "",
    type: "",
    get role() { return attrs.role || ""; },
    set role(v: string) { attrs.role = String(v); },
    tabIndex: 0,
    disabled: false,
    hidden: false,
    inert: false,
    isConnected: true,
    offsetLeft: 0,
    offsetTop: 3,
    offsetWidth: 72,
    offsetHeight: 27,
    parentNode: null,
    get parentElement() { return this.parentNode; },
    get offsetParent() {
      if (this.hidden || this.style.display === "none") return null;
      let p = this.parentNode;
      while (p) {
        if (p.hidden || p.style.display === "none") return null;
        p = p.parentNode;
      }
      return this.parentNode;
    },
    childNodes: [],
    get firstChild() { return this.childNodes[0] || null; },
    attrs,
    dataset: new Proxy(dataset, {
      set(target, prop, value) {
        const k = String(prop);
        target[k] = String(value);
        attrs["data-" + k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())] = String(value);
        return true;
      },
      get(target, prop) { return target[String(prop)]; },
    }),
    style,
    listeners,
    capturedPointerIds: [],
    releasedPointerIds: [],
    clickCount: 0,
    focusCount: 0,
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
    appendChild(child: FakeEl) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    insertBefore(child: FakeEl, ref: FakeEl | null) {
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      return child;
    },
    removeChild(child: FakeEl) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      if (child.parentNode === this) child.parentNode = null;
      return child;
    },
    contains(node: unknown) {
      let cur = node as FakeEl | null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    setAttribute(k: string, v: string) {
      attrs[k] = String(v);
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
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatchEvent(ev: Record<string, unknown>) {
      const eventObj: Record<string, unknown> = {
        ...ev,
        target: ev.target ?? this,
      };
      let stopped = false;
      const origStop = typeof ev.stopPropagation === "function" ? (ev.stopPropagation as () => void) : null;
      eventObj.stopPropagation = () => {
        stopped = true;
        if (origStop) origStop.call(eventObj);
      };
      const evType = String(eventObj.type);
      const shouldBubble = ev.bubbles !== false && evType !== "lostpointercapture";
      let cur: FakeEl | null = this;
      while (cur && !stopped) {
        eventObj.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(evType) || [])]) {
          fn(eventObj);
        }
        if (!shouldBubble) break;
        cur = cur.parentNode;
      }
    },
    setPointerCapture(id: number) { this.capturedPointerIds.push(id); },
    releasePointerCapture(id: number) { this.releasedPointerIds.push(id); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 280, height: 33 }; },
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
    click() {
      this.clickCount += 1;
      for (const fn of [...(listeners.get("click") || [])]) fn({ type: "click", target: this });
    },
    focus() {
      this.focusCount += 1;
      if (onFocus) onFocus(this);
    },
  };
  return el;
}

function extractBlock(source: string, anchor: string): string {
  const start = source.indexOf(anchor);
  if (start < 0) throw new Error(`Anchor not found: ${anchor}`);
  let searchFrom = start + anchor.length;
  // When anchor ends with "(", skip past balanced parameter list "(...)" so destructured params "{ ... }" aren't mistaken for body
  if (anchor.endsWith("(")) {
    let parenDepth = 1;
    for (let i = searchFrom; i < source.length && parenDepth > 0; i++) {
      const ch = source[i]!;
      if (ch === "(") parenDepth++;
      else if (ch === ")") {
        parenDepth--;
        if (parenDepth === 0) searchFrom = i + 1;
      }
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

// ---------------------------------------------------------------------------
// Real CSS parser & cascade resolver (order + specificity + @media + !important)
// ---------------------------------------------------------------------------
interface CssDecl {
  prop: string;
  value: string;
  important: boolean;
}

interface CssRule {
  selector: string;
  decls: CssDecl[];
  media: string[];
  order: number;
}

interface VirtualNode {
  tag: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
}

interface MediaContext {
  viewportWidth: number;
  viewportHeight?: number;
  reducedMotion: boolean;
}

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    if (ch === sep && paren === 0 && bracket === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function parseDeclarations(block: string): CssDecl[] {
  const decls: CssDecl[] = [];
  for (const raw of splitTopLevel(block, ";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon < 0) continue;
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    let value = trimmed.slice(colon + 1).trim();
    let important = false;
    if (/!important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!important\s*$/i, "").trim();
    }
    value = value.replace(/\s+/g, " ");
    if (prop === "border") {
      for (const side of ["border-top", "border-right", "border-bottom", "border-left"]) {
        decls.push({ prop: side, value, important });
      }
    }
    decls.push({ prop, value, important });
  }
  return decls;
}

function parseCssRules(css: string): CssRule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  let order = 0;

  const parseChunk = (src: string, mediaStack: string[]) => {
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i]!)) i++;
      if (i >= src.length) break;

      let header = "";
      let quote: string | null = null;
      while (i < src.length) {
        const ch = src[i]!;
        if (quote) {
          header += ch;
          if (ch === quote && src[i - 1] !== "\\") quote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          header += ch;
          i++;
          continue;
        }
        if (ch === "{" || ch === ";") break;
        header += ch;
        i++;
      }
      if (i >= src.length) break;
      if (src[i] === ";") {
        i++;
        continue;
      }

      // Extract matching { ... } block
      let depth = 0;
      const bodyStart = i + 1;
      let bodyEnd = bodyStart;
      quote = null;
      while (i < src.length) {
        const ch = src[i]!;
        if (quote) {
          if (ch === quote && src[i - 1] !== "\\") quote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          i++;
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            bodyEnd = i;
            i++;
            break;
          }
        }
        i++;
      }

      const trimmedHeader = header.trim();
      const body = src.slice(bodyStart, bodyEnd);
      if (trimmedHeader.startsWith("@media")) {
        const cond = trimmedHeader.slice("@media".length).trim();
        parseChunk(body, [...mediaStack, cond]);
      } else if (trimmedHeader.startsWith("@supports")) {
        parseChunk(body, mediaStack);
      } else if (trimmedHeader.startsWith("@")) {
        // Skip @keyframes, @font-face, etc.
        continue;
      } else {
        const decls = parseDeclarations(body);
        for (const sel of splitTopLevel(trimmedHeader, ",")) {
          const s = sel.trim();
          if (!s) continue;
          rules.push({ selector: s, decls, media: mediaStack, order: order++ });
        }
      }
    }
  };

  parseChunk(clean, []);
  return rules;
}

function matchesMediaCondition(cond: string, ctx: MediaContext): boolean {
  const parts = cond.split(/\band\b/i).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    if (part === "screen" || part === "all") continue;
    if (part === "print") return false;
    const maxW = /^\(\s*max-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/i.exec(part);
    if (maxW) {
      if (!(ctx.viewportWidth <= Number(maxW[1]))) return false;
      continue;
    }
    const minW = /^\(\s*min-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/i.exec(part);
    if (minW) {
      if (!(ctx.viewportWidth >= Number(minW[1]))) return false;
      continue;
    }
    const maxH = /^\(\s*max-height\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/i.exec(part);
    if (maxH) {
      const vh = ctx.viewportHeight ?? 900;
      if (!(vh <= Number(maxH[1]))) return false;
      continue;
    }
    const minH = /^\(\s*min-height\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/i.exec(part);
    if (minH) {
      const vh = ctx.viewportHeight ?? 900;
      if (!(vh >= Number(minH[1]))) return false;
      continue;
    }
    if (/^\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)$/i.test(part)) {
      if (!ctx.reducedMotion) return false;
      continue;
    }
    if (/^\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)$/i.test(part)) {
      if (ctx.reducedMotion) return false;
      continue;
    }
    // Unsupported media query (e.g., prefers-contrast, hover: none) -> conservatively false
    return false;
  }
  return true;
}

function matchCompound(compound: string, node: VirtualNode): [number, number, number] | null {
  let i = 0;
  let a = 0;
  let b = 0;
  let c = 0;
  const nodeClasses = new Set(node.classes || []);
  const nodeAttrs = node.attrs || {};

  while (i < compound.length) {
    const ch = compound[i]!;
    if (ch === "#") {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(compound.slice(i));
      if (!m) return null;
      if (node.id !== m[1]) return null;
      a += 1;
      i += m[0].length;
    } else if (ch === ".") {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(compound.slice(i));
      if (!m) return null;
      if (!nodeClasses.has(m[1]!)) return null;
      b += 1;
      i += m[0].length;
    } else if (ch === "[") {
      const end = compound.indexOf("]", i);
      if (end < 0) return null;
      const inner = compound.slice(i + 1, end).trim();
      const attrM = /^([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?$/.exec(inner);
      if (!attrM) return null;
      const attrName = attrM[1]!;
      const expected = attrM[2] ?? attrM[3] ?? attrM[4];
      if (!Object.prototype.hasOwnProperty.call(nodeAttrs, attrName)) return null;
      if (expected !== undefined && nodeAttrs[attrName] !== expected) return null;
      b += 1;
      i = end + 1;
    } else if (ch === ":") {
      if (compound.startsWith(":not(", i)) {
        let depth = 1;
        let j = i + 5;
        while (j < compound.length && depth > 0) {
          if (compound[j] === "(") depth++;
          else if (compound[j] === ")") depth--;
          j++;
        }
        const innerSel = compound.slice(i + 5, j - 1).trim();
        const innerSpec = matchCompound(innerSel, node);
        if (innerSpec !== null) return null;
        // Per CSS Selectors spec, :not() adds specificity of its argument
        const argSpec = computeCompoundSpecificity(innerSel);
        a += argSpec[0];
        b += argSpec[1];
        c += argSpec[2];
        i = j;
      } else {
        // Pseudo-class or pseudo-element (:hover, :focus, ::after, etc.) does not match base state
        return null;
      }
    } else if (ch === "*") {
      i += 1;
    } else {
      const m = /^([a-zA-Z][a-zA-Z0-9_-]*)/.exec(compound.slice(i));
      if (!m) return null;
      if (node.tag.toLowerCase() !== m[1]!.toLowerCase()) return null;
      c += 1;
      i += m[0].length;
    }
  }
  return [a, b, c];
}

function computeCompoundSpecificity(compound: string): [number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  const tokens = compound.match(/#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]|^[a-zA-Z][a-zA-Z0-9_-]*/g) || [];
  for (const t of tokens) {
    if (t.startsWith("#")) a += 1;
    else if (t.startsWith(".") || t.startsWith("[")) b += 1;
    else c += 1;
  }
  return [a, b, c];
}

function tokenizeComplexSelector(selector: string): Array<{ compound: string; combinator: " " | ">" | null }> | null {
  const out: Array<{ compound: string; combinator: " " | ">" | null }> = [];
  let cur = "";
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  let pendingComb: " " | ">" | null = null;

  const flush = () => {
    const trimmed = cur.trim();
    if (trimmed) {
      out.push({ compound: trimmed, combinator: pendingComb });
      cur = "";
      pendingComb = null;
    }
  };

  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && selector[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") { paren++; cur += ch; continue; }
    if (ch === ")") { paren = Math.max(0, paren - 1); cur += ch; continue; }
    if (ch === "[") { bracket++; cur += ch; continue; }
    if (ch === "]") { bracket = Math.max(0, bracket - 1); cur += ch; continue; }
    if (paren === 0 && bracket === 0) {
      if (ch === "+" || ch === "~") return null; // Sibling combinators not needed for target checks
      if (ch === ">") {
        flush();
        pendingComb = ">";
        continue;
      }
      if (/\s/.test(ch)) {
        if (cur.trim()) {
          flush();
          pendingComb = " ";
        }
        continue;
      }
    }
    cur += ch;
  }
  flush();
  return out.length > 0 ? out : null;
}

function matchSelectorChain(selector: string, chain: VirtualNode[]): [number, number, number] | null {
  const steps = tokenizeComplexSelector(selector);
  if (!steps) return null;

  const matchFrom = (stepIdx: number, nodeIdx: number): [number, number, number] | null => {
    const step = steps[stepIdx]!;
    const spec = matchCompound(step.compound, chain[nodeIdx]!);
    if (!spec) return null;
    if (stepIdx === 0) return spec;
    const comb = step.combinator;
    if (comb === ">") {
      if (nodeIdx === 0) return null;
      const prev = matchFrom(stepIdx - 1, nodeIdx - 1);
      return prev ? [spec[0] + prev[0], spec[1] + prev[1], spec[2] + prev[2]] : null;
    }
    for (let anc = nodeIdx - 1; anc >= 0; anc--) {
      const prev = matchFrom(stepIdx - 1, anc);
      if (prev) return [spec[0] + prev[0], spec[1] + prev[1], spec[2] + prev[2]];
    }
    return null;
  };

  return matchFrom(steps.length - 1, chain.length - 1);
}

function resolveComputedStyles(
  rules: CssRule[],
  chain: VirtualNode[],
  mediaCtx: MediaContext = { viewportWidth: 1280, reducedMotion: false },
): Record<string, string> {
  interface Candidate {
    value: string;
    important: number;
    spec: [number, number, number];
    order: number;
  }
  const best = new Map<string, Candidate>();
  const isBetter = (next: Candidate, prev: Candidate | undefined): boolean => {
    if (!prev) return true;
    if (next.important !== prev.important) return next.important > prev.important;
    if (next.spec[0] !== prev.spec[0]) return next.spec[0] > prev.spec[0];
    if (next.spec[1] !== prev.spec[1]) return next.spec[1] > prev.spec[1];
    if (next.spec[2] !== prev.spec[2]) return next.spec[2] > prev.spec[2];
    return next.order >= prev.order;
  };

  for (const rule of rules) {
    if (!rule.media.every((m) => matchesMediaCondition(m, mediaCtx))) continue;
    const spec = matchSelectorChain(rule.selector, chain);
    if (!spec) continue;
    for (const d of rule.decls) {
      const cand: Candidate = {
        value: d.value,
        important: d.important ? 1 : 0,
        spec,
        order: rule.order,
      };
      if (isBetter(cand, best.get(d.prop))) {
        best.set(d.prop, cand);
      }
    }
  }

  const out: Record<string, string> = {};
  for (const [k, v] of best.entries()) out[k] = v.value;
  return out;
}

function extractSharedSegmentedHelpersSrc(): string {
  const start = DEFAULT_SHELL_JS.indexOf("const MERU_SEG_RAIL_SELECTOR =");
  const end = DEFAULT_SHELL_JS.indexOf("function createChoiceGroup(");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("Could not locate shared segmented helper block");
  }
  return DEFAULT_SHELL_JS.slice(start, end);
}

// ---------------------------------------------------------------------------
// Harness for MeruLiquidSegmentedRails with real observer/media/timer hooks
// ---------------------------------------------------------------------------
function createSegmentedHarness() {
  const classSrc = extractBlock(DEFAULT_SHELL_JS, "class MeruLiquidSegmentedRails");
  const prefixSrc = extractSharedSegmentedHelpersSrc();
  const computedStyles = new WeakMap<FakeEl, Record<string, string>>();

  let activeElement: FakeEl | null = null;
  const onFocus = (el: FakeEl) => { activeElement = el; };

  const docEl = makeFakeEl("html", onFocus);
  docEl.dataset.surface = "liquid-glass";
  const bodyEl = makeFakeEl("body", onFocus);
  let reducedMotion = false;
  let nowMs = 10_000;
  let nextTimerId = 1;
  const activeTimers = new Map<number, { fn: () => void; ms: number }>();
  let clearedTimers = 0;

  let moCallback: ((records: unknown[]) => void) | null = null;
  let moObserveCalls: Array<{ target: unknown; opts: unknown }> = [];
  let moDisconnected = 0;

  let roCallback: (() => void) | null = null;
  const roObserved = new Set<FakeEl>();
  let roDisconnected = 0;

  const mqlListeners = new Set<() => void>();
  const mql = {
    get matches() { return reducedMotion; },
    addEventListener(ev: string, fn: () => void) { if (ev === "change") mqlListeners.add(fn); },
    removeEventListener(ev: string, fn: () => void) { if (ev === "change") mqlListeners.delete(fn); },
  };

  const winListeners = new Map<string, Array<{ fn: (e?: unknown) => void; once: boolean }>>();
  let rafQueue: Array<{ id: number; cb: () => void }> = [];
  let nextRafId = 1;
  let autoFlushRaf = true;

  const dispatchWindowEvent = (ev: string, payload: Record<string, unknown> = {}) => {
    const list = [...(winListeners.get(ev) || [])];
    for (const entry of list) {
      if (entry.once) {
        const arr = winListeners.get(ev);
        const idx = arr ? arr.indexOf(entry) : -1;
        if (idx >= 0) arr!.splice(idx, 1);
      }
      entry.fn(payload);
    }
  };

  class MockDate extends Date {
    static override now() { return nowMs; }
  }

  const ctx: Record<string, unknown> = {
    WeakMap, Map, Set, Math, Array, String, Boolean,
    Date: MockDate,
    prefersReducedMotion: () => reducedMotion,
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      if (activeTimers.delete(id)) clearedTimers += 1;
    },
    requestAnimationFrame: (cb: () => void) => {
      const id = nextRafId++;
      if (autoFlushRaf) {
        cb();
      } else {
        rafQueue.push({ id, cb });
      }
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    },
    MutationObserver: class {
      constructor(cb: (records: unknown[]) => void) {
        moCallback = cb;
      }
      observe(target: unknown, opts: unknown) {
        moObserveCalls.push({ target, opts });
      }
      disconnect() {
        moDisconnected += 1;
      }
    },
    ResizeObserver: class {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe(el: FakeEl) {
        roObserved.add(el);
      }
      unobserve(el: FakeEl) {
        roObserved.delete(el);
      }
      disconnect() {
        roObserved.clear();
        roDisconnected += 1;
      }
    },
    window: {
      matchMedia: (q: string) => (q.includes("prefers-reduced-motion") ? mql : { matches: false }),
      getComputedStyle: (el: FakeEl) => {
        const override = computedStyles.get(el) || {};
        return {
          display: override.display ?? el.style.display ?? (el.hidden ? "none" : "inline-flex"),
          visibility: override.visibility ?? el.style.visibility ?? "visible",
          pointerEvents: override.pointerEvents ?? el.style.pointerEvents ?? "auto",
        };
      },
      addEventListener: (ev: string, fn: (e?: unknown) => void, opts?: { once?: boolean }) => {
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev)!.push({ fn, once: Boolean(opts && opts.once) });
      },
      removeEventListener: (ev: string, fn: (e?: unknown) => void) => {
        const arr = winListeners.get(ev);
        if (!arr) return;
        const idx = arr.findIndex((entry) => entry.fn === fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
    },
    document: {
      documentElement: docEl,
      body: bodyEl,
      get activeElement() { return activeElement; },
      createElement: (t: string) => makeFakeEl(t, onFocus),
      querySelectorAll: (sel: string) => bodyEl.querySelectorAll(sel),
    },
  };

  vm.runInNewContext(`${prefixSrc}\n${classSrc}\nglobalThis.__rails = new MeruLiquidSegmentedRails();`, ctx);
  const rails = ctx.__rails as {
    enable: () => void;
    disable: () => void;
    syncAll: () => void;
    scheduleSync: () => void;
    _syncRail: (rail: FakeEl, forceAnimate?: boolean) => void;
    _railKey: (rail: FakeEl) => string;
    tracked: Set<FakeEl>;
    lastByKey: Map<string, { left: number; top: number; width: number; height: number; btnKey: string; ts: number }>;
  };

  return {
    classSrc,
    rails,
    docEl,
    bodyEl,
    makeEl: (tag = "div") => makeFakeEl(tag, onFocus),
    setComputedStyle: (el: FakeEl, st: Record<string, string>) => {
      computedStyles.set(el, { ...(computedStyles.get(el) || {}), ...st });
    },
    getActiveElement: () => activeElement,
    setActiveElement: (el: FakeEl | null) => { activeElement = el; },
    setReducedMotion: (v: boolean, fireChange = false) => {
      reducedMotion = v;
      if (fireChange) {
        for (const fn of [...mqlListeners]) fn();
      }
    },
    getMqlListenerCount: () => mqlListeners.size,
    advanceNow: (ms: number) => { nowMs += ms; },
    activeTimers,
    getClearedTimers: () => clearedTimers,
    flushTimersOnce: () => {
      const entries = [...activeTimers.entries()];
      activeTimers.clear();
      for (const [, item] of entries) item.fn();
    },
    winListeners,
    dispatchWindowEvent,
    triggerMutation: (records: unknown[]) => {
      if (!moCallback) throw new Error("MutationObserver not initialized");
      moCallback(records);
    },
    getMoObserveCalls: () => moObserveCalls,
    getMoDisconnected: () => moDisconnected,
    triggerResize: () => {
      if (!roCallback) throw new Error("ResizeObserver not initialized");
      roCallback();
    },
    roObserved,
    getRoDisconnected: () => roDisconnected,
    setAutoFlushRaf: (v: boolean) => { autoFlushRaf = v; },
    getPendingRafCount: () => rafQueue.length,
    flushRaf: () => {
      const list = [...rafQueue];
      rafQueue = [];
      for (const item of list) item.cb();
    },
  };
}

describe("v0.9.6 — Monolithic Obsidian Liquid Glass Modals & Universal Segmented Slider", () => {
  it("1. Real CSS cascade evaluation: monolithic Liquid Glass modals (light/dark/mobile/standard), preserved inspector & attachment preview, [hidden] precedence, and all 5 segmented control rails", () => {
    const rules = parseCssRules(DEFAULT_SHELL_CSS);
    const htmlLgLight: VirtualNode = { tag: "html", attrs: { "data-surface": "liquid-glass", "data-theme": "light" } };
    const htmlLgDark: VirtualNode = { tag: "html", attrs: { "data-surface": "liquid-glass", "data-theme": "dark" } };
    const htmlStdLight: VirtualNode = { tag: "html", attrs: { "data-surface": "standard", "data-theme": "light" } };

    // 1a. Search & Composer monolithic divider removal under Liquid Glass (light & dark, desktop & 360px mobile)
    for (const html of [htmlLgLight, htmlLgDark]) {
      for (const viewportWidth of [1280, 360]) {
        const media: MediaContext = { viewportWidth, reducedMotion: false };
        const searchHeader = resolveComputedStyles(
          rules,
          [html, { tag: "div", classes: ["modal-panel", "search-modal-panel"] }, { tag: "div", classes: ["search-header"] }],
          media,
        );
        expect(searchHeader["border-bottom"]).toBe("none");
        expect(searchHeader["border-top"]).toBe("none");
        expect(searchHeader.background).toBe("transparent");

        const searchFilterBar = resolveComputedStyles(
          rules,
          [
            html,
            { tag: "div", classes: ["modal-panel", "search-modal-panel"] },
            { tag: "div", classes: ["search-filter-slot"] },
            { tag: "div", classes: ["search-filter-bar"] },
          ],
          media,
        );
        expect(searchFilterBar["border-bottom"]).toBe("none");
        expect(searchFilterBar["border-top"]).toBe("none");
        expect(searchFilterBar.background).toBe("transparent");

        const searchFooter = resolveComputedStyles(
          rules,
          [html, { tag: "div", classes: ["modal-panel", "search-modal-panel"] }, { tag: "div", classes: ["search-modal-footer"] }],
          media,
        );
        expect(searchFooter["border-top"]).toBe("none");
        expect(searchFooter["border-bottom"]).toBe("none");
        expect(searchFooter.background).toBe("transparent");

        const composerHeader = resolveComputedStyles(
          rules,
          [html, { tag: "div", classes: ["modal-panel", "composer-panel"] }, { tag: "div", classes: ["composer-header"] }],
          media,
        );
        expect(composerHeader["border-bottom"]).toBe("none");
        expect(composerHeader.background).toBe("transparent");

        const composerFooter = resolveComputedStyles(
          rules,
          [html, { tag: "div", classes: ["modal-panel", "composer-panel"] }, { tag: "div", classes: ["composer-footer"] }],
          media,
        );
        expect(composerFooter["border-top"]).toBe("none");
        expect(composerFooter.background).toBe("transparent");

        // Settings modal header & nav lose dividers across BOTH desktop & mobile 360px
        const settingsHead = resolveComputedStyles(
          rules,
          [html, { tag: "div", classes: ["modal-panel"] }, { tag: "div", classes: ["inspector-head"] }],
          media,
        );
        expect(settingsHead["border-bottom"]).toBe("none");
        expect(settingsHead.background).toBe("transparent");

        const settingsNav = resolveComputedStyles(
          rules,
          [html, { tag: "div", classes: ["modal-panel"] }, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-nav"] }],
          media,
        );
        expect(settingsNav["border-right"]).toBe("none");
        expect(settingsNav["border-bottom"]).toBe("none");
        expect(settingsNav.background).toBe("transparent");
        if (viewportWidth === 360) {
          expect(settingsNav["flex-direction"]).toBe("row");
        }
      }
    }

    // 1b. Standard surface preserves dividers on Search, Composer, Settings (desktop & mobile)
    const stdSearchHeader = resolveComputedStyles(
      rules,
      [htmlStdLight, { tag: "div", classes: ["modal-panel", "search-modal-panel"] }, { tag: "div", classes: ["search-header"] }],
    );
    expect(stdSearchHeader["border-bottom"]).toBe("1px solid var(--meru-rule)");
    const stdComposerFooter = resolveComputedStyles(
      rules,
      [htmlStdLight, { tag: "div", classes: ["modal-panel", "composer-panel"] }, { tag: "div", classes: ["composer-footer"] }],
    );
    expect(stdComposerFooter["border-top"]).toBe("1px solid var(--meru-rule)");
    const stdSettingsNavDesktop = resolveComputedStyles(
      rules,
      [htmlStdLight, { tag: "div", classes: ["modal-panel"] }, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-nav"] }],
      { viewportWidth: 1280, reducedMotion: false },
    );
    expect(stdSettingsNavDesktop["border-right"]).toBe("1px solid var(--meru-rule)");
    const stdSettingsNavMobile = resolveComputedStyles(
      rules,
      [htmlStdLight, { tag: "div", classes: ["modal-panel"] }, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-nav"] }],
      { viewportWidth: 360, reducedMotion: false },
    );
    expect(stdSettingsNavMobile["border-bottom"]).toBe("1px solid var(--meru-rule)");

    // 1c. Right-rail inspector head keeps its divider under Liquid Glass (scoped strictly to .modal-panel > .inspector-head)
    const rightRailInspectorHead = resolveComputedStyles(
      rules,
      [htmlLgLight, { tag: "aside", classes: ["inspector-col"] }, { tag: "div", classes: ["inspector-head"] }],
    );
    expect(rightRailInspectorHead["border-bottom"]).toBe("1px solid var(--meru-rule)");

    // 1d. Attachment preview header intentionally keeps solid surface under Liquid Glass
    const previewHeader = resolveComputedStyles(
      rules,
      [htmlLgDark, { tag: "div", classes: ["modal-panel", "attachment-preview-panel"] }, { tag: "div", classes: ["attachment-preview-header"] }],
    );
    expect(previewHeader.background).toBe("var(--meru-surface)");

    // 1e. Every rail class & button class in JS selectors resolves cleanly in cascade + [hidden] beats display: inline-flex (P2-6)
    const railSelMatch = /const MERU_SEG_RAIL_SELECTOR = "([^"]+)";/.exec(DEFAULT_SHELL_JS);
    const btnSelMatch = /const MERU_SEG_BTN_SELECTOR = "([^"]+)";/.exec(DEFAULT_SHELL_JS);
    expect(railSelMatch).not.toBeNull();
    expect(btnSelMatch).not.toBeNull();
    const railClasses = railSelMatch![1]!.split(",").map((s) => s.trim().replace(/^\./, "")).filter(Boolean);
    const btnClasses = btnSelMatch![1]!.split(",").map((s) => s.trim().replace(/^button\./, "")).filter(Boolean);
    expect(railClasses).toHaveLength(5);
    expect(btnClasses).toHaveLength(5);

    for (let i = 0; i < railClasses.length; i++) {
      const railCls = railClasses[i]!;
      const btnCls = btnClasses[i]!;

      const railLight = resolveComputedStyles(rules, [htmlLgLight, { tag: "div", classes: [railCls] }]);
      const railDark = resolveComputedStyles(rules, [htmlLgDark, { tag: "div", classes: [railCls] }]);
      expect(railLight.position).toBe("relative");
      expect(railLight["border-radius"]).toBe("999px");
      expect(railLight["touch-action"]).toBe("pan-y");
      expect(railDark["box-shadow"]).not.toBe(railLight["box-shadow"]);

      // Visible button in Liquid Glass
      const btnVisible = resolveComputedStyles(
        rules,
        [htmlLgLight, { tag: "div", classes: [railCls] }, { tag: "button", classes: [btnCls] }],
      );
      expect(btnVisible.display).toBe("inline-flex");

      // [hidden] MUST beat display: inline-flex in Liquid Glass (P2-6)
      const btnHiddenLg = resolveComputedStyles(
        rules,
        [htmlLgLight, { tag: "div", classes: [railCls] }, { tag: "button", classes: [btnCls], attrs: { hidden: "" } }],
      );
      expect(btnHiddenLg.display).toBe("none");

      // Fail-closed static active pill when data-seg-ready is absent vs transparent when data-seg-ready="1"
      const activeFallback = resolveComputedStyles(
        rules,
        [htmlLgLight, { tag: "div", classes: [railCls] }, { tag: "button", classes: [btnCls, "active"] }],
      );
      expect(activeFallback.background).toBe("var(--meru-lg-glass-pill)");
      const activeReady = resolveComputedStyles(
        rules,
        [htmlLgLight, { tag: "div", classes: [railCls], attrs: { "data-seg-ready": "1" } }, { tag: "button", classes: [btnCls, "active"] }],
      );
      expect(activeReady.background).toBe("transparent");
      expect(activeReady["box-shadow"]).toBe("none");
    }

    // Standard mode [hidden] on .search-pill-btn & .search-pill-group stays display: none
    expect(
      resolveComputedStyles(rules, [htmlStdLight, { tag: "div", classes: ["search-pill-group"] }, { tag: "button", classes: ["search-pill-btn"], attrs: { hidden: "" } }]).display,
    ).toBe("none");
    expect(
      resolveComputedStyles(rules, [htmlLgLight, { tag: "div", classes: ["search-pill-group"], attrs: { hidden: "" } }]).display,
    ).toBe("none");

    // Sliding thumb visibility & prefers-reduced-motion override
    const thumbLg = resolveComputedStyles(
      rules,
      [htmlLgLight, { tag: "div", classes: ["search-pill-group"], attrs: { "data-seg-ready": "1" } }, { tag: "div", classes: ["meru-seg-thumb"] }],
    );
    expect(thumbLg.display).toBe("block");
    const thumbStd = resolveComputedStyles(
      rules,
      [htmlStdLight, { tag: "div", classes: ["search-pill-group"], attrs: { "data-seg-ready": "1" } }, { tag: "div", classes: ["meru-seg-thumb"] }],
    );
    expect(thumbStd.display).toBe("none");
    const thumbReduced = resolveComputedStyles(
      rules,
      [htmlLgLight, { tag: "div", classes: ["search-pill-group"], attrs: { "data-seg-ready": "1" } }, { tag: "div", classes: ["meru-seg-thumb"] }],
      { viewportWidth: 1280, reducedMotion: true },
    );
    expect(thumbReduced.transition).toBe("none");
  });

  it("2. MeruLiquidSegmentedRails: real MutationObserver-driven sync, mid-glide immunity, SmoothSlots stale skip, multi-pointer isolation, same-row bounds clamping & disable() cleanup", () => {
    const h = createSegmentedHarness();

    // Static guards: no hardcoded 3px drag clamp, no { once: true } on window pointerup/pointercancel
    expect(h.classSrc).not.toContain("rect.width - w - 3");
    expect(h.classSrc).not.toContain("Math.max(3,");
    expect(h.classSrc).not.toMatch(/window\.addEventListener\(["']pointer(?:up|cancel)["'][^)]*once:\s*true/);

    h.setAutoFlushRaf(false);
    h.rails.enable();
    expect(h.getMoObserveCalls()).toHaveLength(1);
    const observeOpts = h.getMoObserveCalls()[0]!.opts as { attributeFilter: string[] };
    expect(observeOpts.attributeFilter).toEqual(
      expect.arrayContaining(["class", "aria-pressed", "aria-checked", "aria-selected", "hidden", "disabled"]),
    );
    // Flush initial enable() scheduleSync
    expect(h.getPendingRafCount()).toBe(1);
    h.flushRaf();

    const makeRail = (activeIdx: number, leftOffset = 10) => {
      const rail = h.makeEl("div");
      rail.className = "kind-filter-group objects-kind-pills";
      rail.dataset.ui = "objects-kind-filter";
      const specs = [
        { key: "all", label: "All", left: leftOffset, top: 3, width: 60 },
        { key: "service", label: "Service", left: leftOffset + 62, top: 3, width: 80 },
        { key: "project", label: "Project", left: leftOffset + 144, top: 3, width: 80, disabled: true },
        { key: "person", label: "Person", left: leftOffset, top: 34, width: 76 },
      ];
      const btns = specs.map((s, idx) => {
        const b = h.makeEl("button");
        b.className = "kind-filter-btn" + (activeIdx === idx ? " active" : "");
        b.dataset.ui = "objects-kind-pill";
        b.dataset.kindFilter = s.key;
        b.textContent = s.label;
        b.offsetLeft = s.left;
        b.offsetTop = s.top;
        b.offsetWidth = s.width;
        b.disabled = Boolean(s.disabled);
        rail.appendChild(b);
        return b;
      });
      return { rail, btns };
    };

    // P2-7: Genuine MutationObserver-driven mount & attribute sync (NEVER calling syncAll() directly!)
    const { rail, btns } = makeRail(0, 10);
    h.bodyEl.appendChild(rail);
    expect(rail.getAttribute("data-seg-ready")).toBeNull();
    h.triggerMutation([{ type: "childList", target: h.bodyEl, addedNodes: [rail], removedNodes: [] }]);
    expect(h.getPendingRafCount()).toBe(1);
    h.flushRaf();

    expect(rail.getAttribute("data-seg-ready")).toBe("1");
    const thumb = rail.firstChild!;
    expect(thumb.classList.contains("meru-seg-thumb")).toBe(true);
    expect(thumb.style.width).toBe("60px");
    expect(thumb.classList.contains("is-gliding")).toBe(false);

    // Self-mutations (thumb/lg-canvas/data-seg-ready) MUST NOT schedule a sync
    h.triggerMutation([
      { type: "childList", target: rail, addedNodes: [thumb], removedNodes: [] },
      { type: "attributes", target: rail, attributeName: "data-seg-ready", addedNodes: [], removedNodes: [] },
      { type: "attributes", target: thumb, attributeName: "class", addedNodes: [], removedNodes: [] },
    ]);
    expect(h.getPendingRafCount()).toBe(0);

    // Toggle active class -> MutationObserver drives glide without calling syncAll() directly
    btns[0]!.classList.remove("active");
    btns[1]!.classList.add("active");
    h.triggerMutation([{ type: "attributes", target: btns[1], attributeName: "class", addedNodes: [], removedNodes: [] }]);
    expect(h.getPendingRafCount()).toBe(1);
    h.flushRaf();
    expect(thumb.classList.contains("is-gliding")).toBe(true);
    expect(thumb.style.transform).toContain("scaleX(1.09) scaleY(0.92)");

    // Switch back to autoFlushRaf for remaining interaction checks
    h.setAutoFlushRaf(true);

    // Unrelated syncAll() mid-glide MUST NOT strip is-gliding or cancel timers
    h.rails.syncAll();
    expect(thumb.classList.contains("is-gliding")).toBe(true);
    expect(thumb.style.transform).toContain("scaleX(1.09) scaleY(0.92)");
    h.flushTimersOnce();
    h.flushTimersOnce();
    expect(thumb.style.transform).toContain("scaleX(1) scaleY(1)");
    expect(thumb.classList.contains("is-gliding")).toBe(false);

    // SmoothSlots stale clones (.meru-slot-stale and [data-meru-stale="1"]) are skipped completely
    const staleWrapByClass = h.makeEl("div");
    staleWrapByClass.className = "meru-slot-stale";
    const staleRailByClass = makeRail(1, 10).rail;
    staleWrapByClass.appendChild(staleRailByClass);
    h.bodyEl.appendChild(staleWrapByClass);

    const staleWrapByAttr = h.makeEl("div");
    staleWrapByAttr.setAttribute("data-meru-stale", "1");
    const staleRailByAttr = makeRail(3, 10).rail;
    staleWrapByAttr.appendChild(staleRailByAttr);
    h.bodyEl.appendChild(staleWrapByAttr);

    h.rails.syncAll();
    h.rails._syncRail(staleRailByClass, true);
    h.rails._syncRail(staleRailByAttr, true);

    for (const sr of [staleRailByClass, staleRailByAttr]) {
      expect(h.rails.tracked.has(sr)).toBe(false);
      expect(sr.getAttribute("data-seg-ready")).toBeNull();
      expect(sr.childNodes.filter((c) => c.classList.contains("meru-seg-thumb"))).toHaveLength(0);
      expect(sr.listeners.size).toBe(0);
    }
    h.bodyEl.removeChild(staleWrapByClass);
    h.bodyEl.removeChild(staleWrapByAttr);

    // Press down inside rail, release outside -> later unpressed hover NEVER hijacks drag
    rail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 80, clientY: 12, pointerId: 7 });
    h.dispatchWindowEvent("pointerup", { pointerId: 7, button: 0 });
    rail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 0, clientX: 200, clientY: 12, pointerId: 7 });
    expect(rail.capturedPointerIds).toEqual([]);
    expect(thumb.classList.contains("is-dragging")).toBe(false);
    expect(h.winListeners.get("pointerup")?.length ?? 0).toBe(0);

    // Multi-pointer isolation: drag with pointerId: 1 ignores pointerId: 2
    rail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 100, clientY: 12, pointerId: 1 });
    rail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 20, clientY: 12, pointerId: 2 });
    rail.dispatchEvent({ type: "pointermove", pointerType: "touch", clientX: 20, clientY: 45, pointerId: 2 });
    expect(rail.capturedPointerIds).toEqual([]);
    expect(thumb.classList.contains("is-dragging")).toBe(false);

    rail.dispatchEvent({ type: "pointermove", pointerType: "touch", clientX: 35, clientY: 12, pointerId: 1 });
    expect(rail.capturedPointerIds).toEqual([1]);
    expect(thumb.classList.contains("is-dragging")).toBe(true);

    rail.dispatchEvent({ type: "pointermove", pointerType: "touch", clientX: 20, clientY: 45, pointerId: 2 });
    rail.dispatchEvent({ type: "pointerup", pointerId: 2 });
    h.dispatchWindowEvent("pointerup", { pointerId: 2 });
    h.dispatchWindowEvent("pointercancel", { pointerId: 2 });
    expect(btns[0]!.clickCount).toBe(0);
    expect(btns[3]!.clickCount).toBe(0);
    expect(thumb.classList.contains("is-dragging")).toBe(true);
    expect(h.winListeners.get("pointerup")?.length).toBe(1);
    expect(h.winListeners.get("pointercancel")?.length).toBe(1);

    h.dispatchWindowEvent("pointerup", { pointerId: 1, button: 0 });
    expect(btns[0]!.clickCount).toBe(1);
    expect(thumb.classList.contains("is-dragging")).toBe(false);
    expect(h.winListeners.get("pointerup")?.length ?? 0).toBe(0);
    expect(h.winListeners.get("pointercancel")?.length ?? 0).toBe(0);

    // Same-row button-bounds clamping + pointercancel abort
    rail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 80, clientY: 12, pointerId: 11 });
    rail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: -60, clientY: 12, pointerId: 11 });
    expect(thumb.style.transform).toContain("translate3d(10px, 3px, 0)");
    rail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 400, clientY: 12, pointerId: 11 });
    expect(thumb.style.transform).toContain("translate3d(72px, 3px, 0)");
    rail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 70, clientY: 50, pointerId: 11 });
    expect(thumb.style.transform).toContain("translate3d(10px, 34px, 0)");
    rail.dispatchEvent({ type: "pointercancel", pointerId: 11 });
    expect(btns[3]!.clickCount).toBe(0);
    expect(thumb.classList.contains("is-dragging")).toBe(false);
    expect(thumb.style.transform).toContain("translate3d(72px, 3px, 0)");

    // disable() disconnects MutationObserver, ResizeObserver, matchMedia listener, removes thumbs & clears lastByKey
    rail.isConnected = false;
    h.rails.syncAll(); // populates lastByKey on disconnect
    expect(h.rails.lastByKey.size).toBeGreaterThan(0);
    const fresh = makeRail(0, 10);
    h.bodyEl.appendChild(fresh.rail);
    h.rails.syncAll();
    h.rails.disable();
    expect(h.getMoDisconnected()).toBe(1);
    expect(h.getRoDisconnected()).toBe(1);
    expect(h.getMqlListenerCount()).toBe(0);
    expect(fresh.rail.getAttribute("data-seg-ready")).toBeNull();
    expect(h.rails.tracked.size).toBe(0);
    expect(h.rails.lastByKey.size).toBe(0);
  });

  it("3. P1 regressions: wrapped multi-row rect hit-testing & vertical drag (P1-1), async removed/hidden/disabled target guard (P1-2), and full gesture lifecycle (P1-3)", () => {
    const h = createSegmentedHarness();
    h.rails.enable();

    // --- P1-1: Wrapped two-row rail (long top-row button vs narrow bottom-row button) ---
    const wrappedRail = h.makeEl("div");
    wrappedRail.className = "kind-filter-group";
    wrappedRail.dataset.ui = "wrapped-rail";
    // Row 1 long button [4, 224] x [3, 30], center=(114, 16.5)
    const longTopBtn = h.makeEl("button");
    longTopBtn.className = "kind-filter-btn";
    longTopBtn.dataset.kindFilter = "long-top";
    longTopBtn.offsetLeft = 4;
    longTopBtn.offsetTop = 3;
    longTopBtn.offsetWidth = 220;
    longTopBtn.offsetHeight = 27;
    // Row 2 narrow button [40, 88] x [34, 61], center=(64, 47.5) — closer center to (64, 25) than longTopBtn!
    const narrowBottomBtn = h.makeEl("button");
    narrowBottomBtn.className = "kind-filter-btn active";
    narrowBottomBtn.dataset.kindFilter = "narrow-bottom";
    narrowBottomBtn.offsetLeft = 40;
    narrowBottomBtn.offsetTop = 34;
    narrowBottomBtn.offsetWidth = 48;
    narrowBottomBtn.offsetHeight = 27;
    // Row 2 second button [92, 160] x [34, 61]
    const bottomRightBtn = h.makeEl("button");
    bottomRightBtn.className = "kind-filter-btn";
    bottomRightBtn.dataset.kindFilter = "bottom-right";
    bottomRightBtn.offsetLeft = 92;
    bottomRightBtn.offsetTop = 34;
    bottomRightBtn.offsetWidth = 68;
    bottomRightBtn.offsetHeight = 27;
    wrappedRail.appendChild(longTopBtn);
    wrappedRail.appendChild(narrowBottomBtn);
    wrappedRail.appendChild(bottomRightBtn);
    h.bodyEl.appendChild(wrappedRail);
    h.rails.syncAll();

    // 1) Drop at (64, 25) lies inside longTopBtn [4, 224] x [3, 30] -> MUST click longTopBtn, NOT narrowBottomBtn!
    wrappedRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 64, clientY: 48, pointerId: 20 });
    // Pure vertical drag (dx=0, dy=-23 > 6) on multi-row rail MUST activate drag!
    wrappedRail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 64, clientY: 25, pointerId: 20 });
    expect(wrappedRail.capturedPointerIds).toEqual([20]);
    wrappedRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 20 });
    expect(longTopBtn.clickCount).toBe(1);
    expect(narrowBottomBtn.clickCount).toBe(0);

    // 2) Same-row horizontal gap hit: pointer at (90, 48) is in gap between narrowBottomBtn [40,88] & bottomRightBtn [92,160] on row 2 -> stays on row 2!
    longTopBtn.classList.add("active");
    narrowBottomBtn.classList.remove("active");
    h.rails.syncAll();
    wrappedRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 110, clientY: 16, pointerId: 21 });
    wrappedRail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 90, clientY: 48, pointerId: 21 });
    wrappedRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 21 });
    expect(narrowBottomBtn.clickCount + bottomRightBtn.clickCount).toBe(1);
    expect(longTopBtn.clickCount).toBe(1);

    // 3) Single-row rail MUST NOT activate on vertical-only drag (preserves touch-action: pan-y scroll)
    const singleRowRail = h.makeEl("div");
    singleRowRail.className = "search-pill-group";
    singleRowRail.dataset.ui = "single-row-rail";
    const s0 = h.makeEl("button");
    s0.className = "search-pill-btn active";
    s0.dataset.searchScope = "all";
    s0.offsetLeft = 3; s0.offsetTop = 3; s0.offsetWidth = 60; s0.offsetHeight = 27;
    const s1 = h.makeEl("button");
    s1.className = "search-pill-btn";
    s1.dataset.searchScope = "realm";
    s1.offsetLeft = 65; s1.offsetTop = 3; s1.offsetWidth = 70; s1.offsetHeight = 27;
    singleRowRail.appendChild(s0);
    singleRowRail.appendChild(s1);
    h.bodyEl.appendChild(singleRowRail);
    h.rails.syncAll();

    singleRowRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 30, clientY: 15, pointerId: 22 });
    singleRowRail.dispatchEvent({ type: "pointermove", pointerType: "touch", clientX: 32, clientY: 55, pointerId: 22 });
    expect(singleRowRail.capturedPointerIds).toEqual([]);
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(false);
    singleRowRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 22 });
    expect(s1.clickCount).toBe(0);

    // --- P1-2: Async removed / hidden / disabled button before commit ---
    const streamRail = h.makeEl("div");
    streamRail.className = "kind-filter-group";
    streamRail.dataset.ui = "realm-kind-filter-group";
    const allBtn = h.makeEl("button");
    allBtn.className = "kind-filter-btn active";
    allBtn.dataset.kind = "all";
    allBtn.offsetLeft = 3; allBtn.offsetTop = 3; allBtn.offsetWidth = 50; allBtn.offsetHeight = 27;
    const claimBtn = h.makeEl("button");
    claimBtn.className = "kind-filter-btn";
    claimBtn.dataset.kind = "claim";
    claimBtn.offsetLeft = 55; claimBtn.offsetTop = 3; claimBtn.offsetWidth = 70; claimBtn.offsetHeight = 27;
    streamRail.appendChild(allBtn);
    streamRail.appendChild(claimBtn);
    h.bodyEl.appendChild(streamRail);
    h.rails.syncAll();
    const streamThumb = streamRail.firstChild!;

    // Case A: claimBtn removed asynchronously while pointer is held
    streamRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 20, clientY: 15, pointerId: 30 });
    streamRail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 90, clientY: 15, pointerId: 30 });
    expect(streamThumb.classList.contains("is-dragging")).toBe(true);
    streamRail.removeChild(claimBtn);
    expect(claimBtn.parentNode).toBeNull();
    streamRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 30 });
    expect(claimBtn.clickCount).toBe(0);
    expect(streamThumb.classList.contains("is-dragging")).toBe(false);
    expect(streamThumb.style.transform).toContain("translate3d(3px, 3px, 0)");

    // Case B: hidden or disabled mid-drag -> no click, snaps back
    streamRail.appendChild(claimBtn);
    streamRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 20, clientY: 15, pointerId: 31 });
    streamRail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 90, clientY: 15, pointerId: 31 });
    claimBtn.hidden = true;
    streamRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 31 });
    expect(claimBtn.clickCount).toBe(0);
    claimBtn.hidden = false;

    streamRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 20, clientY: 15, pointerId: 32 });
    streamRail.dispatchEvent({ type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 90, clientY: 15, pointerId: 32 });
    claimBtn.disabled = true;
    streamRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 32 });
    expect(claimBtn.clickCount).toBe(0);
    claimBtn.disabled = false;

    // --- P1-3: Full gesture lifecycle (window tracking, lostpointercapture, blur, button=2, cleanup release) ---
    // 1) First pointermove already outside rail (dispatched ONLY on window!) MUST start & capture drag
    singleRowRail.capturedPointerIds.length = 0;
    singleRowRail.releasedPointerIds.length = 0;
    singleRowRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 30, clientY: 15, pointerId: 40 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 110, clientY: 15, pointerId: 40 });
    expect(singleRowRail.capturedPointerIds).toEqual([40]);
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(true);
    h.dispatchWindowEvent("pointerup", { type: "pointerup", pointerType: "mouse", button: 0, buttons: 0, pointerId: 40 });
    expect(s1.clickCount).toBe(1);
    expect(singleRowRail.releasedPointerIds).toEqual([40]);
    expect(h.winListeners.get("pointermove")?.length ?? 0).toBe(0);
    expect(h.winListeners.get("blur")?.length ?? 0).toBe(0);

    // 2) lostpointercapture cancels drag & detaches window listeners; later button=2 up NEVER clicks!
    singleRowRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 30, clientY: 15, pointerId: 41 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 110, clientY: 15, pointerId: 41 });
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(true);
    singleRowRail.dispatchEvent({ type: "lostpointercapture", pointerId: 41 });
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(false);
    expect(h.winListeners.get("pointermove")?.length ?? 0).toBe(0);
    expect(h.winListeners.get("pointerup")?.length ?? 0).toBe(0);
    expect(h.winListeners.get("blur")?.length ?? 0).toBe(0);
    h.dispatchWindowEvent("pointerup", { type: "pointerup", pointerType: "mouse", button: 2, buttons: 0, pointerId: 41 });
    expect(s1.clickCount).toBe(1);

    // 3) window blur cancels drag, releases capture & detaches listeners
    singleRowRail.releasedPointerIds.length = 0;
    singleRowRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 30, clientY: 15, pointerId: 42 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 110, clientY: 15, pointerId: 42 });
    h.dispatchWindowEvent("blur", { type: "blur" });
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(false);
    expect(singleRowRail.releasedPointerIds).toEqual([42]);
    expect(h.winListeners.get("pointermove")?.length ?? 0).toBe(0);
    expect(s1.clickCount).toBe(1);

    // 4) Secondary mouse button (button=2) pointerup:
    //    - while primary still held (buttons=1) -> ignored, drag remains active
    //    - when primary not held (buttons=0) -> cancels drag WITHOUT committing
    singleRowRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 30, clientY: 15, pointerId: 43 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 110, clientY: 15, pointerId: 43 });
    h.dispatchWindowEvent("pointerup", { type: "pointerup", pointerType: "mouse", button: 2, buttons: 1, pointerId: 43 });
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(true);
    expect(s1.clickCount).toBe(1);
    h.dispatchWindowEvent("pointerup", { type: "pointerup", pointerType: "mouse", button: 2, buttons: 0, pointerId: 43 });
    expect(singleRowRail.firstChild!.classList.contains("is-dragging")).toBe(false);
    expect(s1.clickCount).toBe(1);

    // 5) Surface toggle to standard (disable()) mid-drag MUST release captured pointer & clear drag classes
    singleRowRail.releasedPointerIds.length = 0;
    singleRowRail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 30, clientY: 15, pointerId: 44 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 110, clientY: 15, pointerId: 44 });
    const thumbBeforeDisable = singleRowRail.firstChild!;
    expect(thumbBeforeDisable.classList.contains("is-dragging")).toBe(true);
    h.rails.disable();
    expect(singleRowRail.releasedPointerIds).toEqual([44]);
    expect(thumbBeforeDisable.classList.contains("is-dragging")).toBe(false);
    expect(thumbBeforeDisable.classList.contains("is-gliding")).toBe(false);
    expect(h.winListeners.get("pointermove")?.length ?? 0).toBe(0);
  });

  it("4. P2 regressions: stale glide timer cancel & live reduced-motion (P2-1), disconnect-timed & scoped cache (P2-2), re-mounted rail drag (P2-3), sidebar/ResizeObserver sync (P2-4), focus sync & tablist arrows (P2-5)", () => {
    const h = createSegmentedHarness();
    h.rails.enable();

    // --- P2-1: Stale glide timers cancelled on drag start + live prefers-reduced-motion toggle ---
    const rail = h.makeEl("div");
    rail.className = "search-pill-group";
    rail.dataset.ui = "glide-drag-rail";
    const b0 = h.makeEl("button");
    b0.className = "search-pill-btn active"; b0.dataset.searchScope = "all";
    b0.offsetLeft = 3; b0.offsetTop = 3; b0.offsetWidth = 50; b0.offsetHeight = 27;
    const b1 = h.makeEl("button");
    b1.className = "search-pill-btn"; b1.dataset.searchScope = "realm";
    b1.offsetLeft = 56; b1.offsetTop = 3; b1.offsetWidth = 60; b1.offsetHeight = 27;
    const b2 = h.makeEl("button");
    b2.className = "search-pill-btn"; b2.dataset.searchScope = "object";
    b2.offsetLeft = 118; b2.offsetTop = 3; b2.offsetWidth = 70; b2.offsetHeight = 27;
    rail.appendChild(b0); rail.appendChild(b1); rail.appendChild(b2);
    h.bodyEl.appendChild(rail);
    h.rails.syncAll();
    const thumb = rail.firstChild!;

    // Trigger click glide from b0 -> b1 (schedules 105ms timer)
    b0.classList.remove("active");
    b1.classList.add("active");
    h.rails.syncAll();
    expect(h.activeTimers.size).toBe(1);

    // Before 105ms elapses, start dragging to b2 (x ~ 153 -> clampedLeft ~ 118px)
    rail.dispatchEvent({ type: "pointerdown", button: 0, clientX: 80, clientY: 15, pointerId: 50 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 153, clientY: 15, pointerId: 50 });
    // Old glide timer MUST be cleared immediately upon drag activation!
    expect(h.activeTimers.size).toBe(0);
    expect(thumb.style.transform).toContain("translate3d(118px, 3px, 0) scaleX(1.09) scaleY(0.92)");

    // Toggle prefers-reduced-motion LIVE while holding drag stationary -> scale MUST drop to 1x1 immediately!
    h.setReducedMotion(true, true);
    expect(thumb.style.transform).toBe("translate3d(118px, 3px, 0) scaleX(1) scaleY(1)");
    // Toggle back to normal motion while still dragging -> stretch restores immediately
    h.setReducedMotion(false, true);
    expect(thumb.style.transform).toBe("translate3d(118px, 3px, 0) scaleX(1.09) scaleY(0.92)");
    rail.dispatchEvent({ type: "pointercancel", pointerId: 50 });

    // Non-dragging mid-glide rail also drops scale & is-gliding immediately on reduced-motion change
    b1.classList.remove("active");
    b2.classList.add("active");
    h.rails.syncAll();
    expect(thumb.classList.contains("is-gliding")).toBe(true);
    h.setReducedMotion(true, true);
    expect(thumb.classList.contains("is-gliding")).toBe(false);
    expect(thumb.style.transform).toContain("scaleX(1) scaleY(1)");
    h.setReducedMotion(false, true);

    // --- P2-2: Disconnection-timed cache (idle >450ms still glides) + scoped _railKey isolation ---
    const makeSettingsLangRail = (activeLang: "zh-CN" | "en") => {
      const modal = h.makeEl("div");
      modal.className = "modal-panel";
      const grid = h.makeEl("div");
      grid.className = "settings-grid";
      const grp = h.makeEl("div");
      grp.className = "meru-choice-group";
      grp.dataset.ui = "settings-lang-choice";
      const zh = h.makeEl("button");
      zh.className = "meru-choice-btn" + (activeLang === "zh-CN" ? " active" : "");
      zh.dataset.choice = "zh-CN"; zh.offsetLeft = 3; zh.offsetTop = 3; zh.offsetWidth = 70; zh.offsetHeight = 27;
      const en = h.makeEl("button");
      en.className = "meru-choice-btn" + (activeLang === "en" ? " active" : "");
      en.dataset.choice = "en"; en.offsetLeft = 75; en.offsetTop = 3; en.offsetWidth = 64; en.offsetHeight = 27;
      grp.appendChild(zh); grp.appendChild(en);
      grid.appendChild(grp);
      modal.appendChild(grid);
      return { modal, grp, zh, en };
    };

    const s1 = makeSettingsLangRail("zh-CN");
    h.bodyEl.appendChild(s1.modal);
    h.rails.syncAll();
    expect(h.rails._railKey(s1.grp)).toBe("settings:settings-lang-choice");

    // Sit idle for 5,000ms (>450ms!) then rerender Settings with English active
    h.advanceNow(5000);
    s1.grp.isConnected = false;
    h.bodyEl.removeChild(s1.modal);
    const s2 = makeSettingsLangRail("en");
    h.bodyEl.appendChild(s2.modal);
    h.rails.syncAll();
    expect(s2.grp.firstChild!.classList.contains("is-gliding")).toBe(true);
    expect(s2.grp.firstChild!.style.transform).toContain("scaleX(1.09) scaleY(0.92)");

    // Disconnect modal, wait 500ms (>450ms AFTER disconnect), reopen with zh-CN -> MUST NOT phantom-glide
    s2.grp.isConnected = false;
    h.bodyEl.removeChild(s2.modal);
    h.rails.syncAll();
    h.advanceNow(500);
    const s3 = makeSettingsLangRail("zh-CN");
    h.bodyEl.appendChild(s3.modal);
    h.rails.syncAll();
    expect(s3.grp.firstChild!.classList.contains("is-gliding")).toBe(false);
    s3.grp.isConnected = false;
    h.bodyEl.removeChild(s3.modal);
    h.rails.syncAll();

    // Search Canvas vs ⌘K Search Modal have distinct scoped _railKey -> ZERO cross-talk!
    const canvasBar = h.makeEl("div");
    canvasBar.className = "search-filter-bar is-canvas";
    const canvasScope = h.makeEl("div");
    canvasScope.className = "search-pill-group";
    canvasScope.dataset.ui = "search-scope-group";
    const cAll = h.makeEl("button");
    cAll.className = "search-pill-btn"; cAll.dataset.searchScope = "all";
    cAll.offsetLeft = 3; cAll.offsetTop = 3; cAll.offsetWidth = 50; cAll.offsetHeight = 27;
    const cRealm = h.makeEl("button");
    cRealm.className = "search-pill-btn active"; cRealm.dataset.searchScope = "realm";
    cRealm.offsetLeft = 55; cRealm.offsetTop = 3; cRealm.offsetWidth = 65; cRealm.offsetHeight = 27;
    canvasScope.appendChild(cAll); canvasScope.appendChild(cRealm);
    canvasBar.appendChild(canvasScope);
    h.bodyEl.appendChild(canvasBar);
    h.rails.syncAll();

    const modalPanel = h.makeEl("div");
    modalPanel.className = "modal-panel search-modal-panel";
    const modalScope = h.makeEl("div");
    modalScope.className = "search-pill-group";
    modalScope.dataset.ui = "search-scope-group";
    const mAll = h.makeEl("button");
    mAll.className = "search-pill-btn active"; mAll.dataset.searchScope = "all";
    mAll.offsetLeft = 3; mAll.offsetTop = 3; mAll.offsetWidth = 50; mAll.offsetHeight = 27;
    const mRealm = h.makeEl("button");
    mRealm.className = "search-pill-btn"; mRealm.dataset.searchScope = "realm";
    mRealm.offsetLeft = 55; mRealm.offsetTop = 3; mRealm.offsetWidth = 65; mRealm.offsetHeight = 27;
    modalScope.appendChild(mAll); modalScope.appendChild(mRealm);
    modalPanel.appendChild(modalScope);
    h.bodyEl.appendChild(modalPanel);
    h.rails.syncAll();

    expect(h.rails._railKey(canvasScope)).toBe("canvas:search-scope-group");
    expect(h.rails._railKey(modalScope)).toBe("search-modal:search-scope-group");
    expect(modalScope.firstChild!.classList.contains("is-gliding")).toBe(false);

    // --- P2-3: Detach -> syncAll() -> re-attach EXACT SAME rail DOM node regains drag ---
    modalScope.isConnected = false;
    modalPanel.removeChild(modalScope);
    h.rails.syncAll();
    expect(modalScope.getAttribute("data-seg-ready")).toBeNull();
    expect(modalScope.childNodes.filter((c) => c.classList.contains("meru-seg-thumb"))).toHaveLength(0);
    expect(modalScope.listeners.get("pointerdown")?.length ?? 0).toBe(0);
    expect(h.rails.tracked.has(modalScope)).toBe(false);

    modalScope.isConnected = true;
    modalPanel.appendChild(modalScope);
    h.rails.syncAll();
    expect(modalScope.getAttribute("data-seg-ready")).toBe("1");
    expect(modalScope.firstChild!.classList.contains("meru-seg-thumb")).toBe(true);
    expect(modalScope.listeners.get("pointerdown")?.length).toBe(1);
    modalScope.dispatchEvent({ type: "pointerdown", button: 0, clientX: 20, clientY: 15, pointerId: 60 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 85, clientY: 15, pointerId: 60 });
    h.dispatchWindowEvent("pointerup", { type: "pointerup", pointerType: "mouse", button: 0, buttons: 0, pointerId: 60 });
    expect(mRealm.clickCount).toBe(1);

    // --- P2-4: Layout-only width change (ResizeObserver + applySidebarWidthVar) ---
    expect(h.roObserved.has(modalScope)).toBe(true);
    // Simulate pure CSS wrap moving active button from top=3 to top=35 (zero DOM/class mutations!)
    mAll.offsetTop = 35;
    h.triggerResize();
    expect(modalScope.firstChild!.style.transform).toBe("translate3d(3px, 35px, 0) scaleX(1) scaleY(1)");

    // Verify applySidebarWidthVar schedules sync cleanly AND has zero TDZ at script boot
    const sidebarFnSrc = [
      "const SIDEBAR_DEFAULT_W = 272; const SIDEBAR_MIN_W = 232; const SIDEBAR_MAX_W = 420;",
      extractBlock(DEFAULT_SHELL_JS, "function clampSidebarWidth("),
      extractBlock(DEFAULT_SHELL_JS, "function applySidebarWidthVar("),
    ].join("\n");
    const rootStyle: Record<string, string> = {};
    let scheduledFromSidebar = 0;
    const sidebarCtx: Record<string, unknown> = {
      Number, Math,
      document: { documentElement: { style: { setProperty: (k: string, v: string) => { rootStyle[k] = v; } } } },
    };
    vm.runInNewContext(
      `${sidebarFnSrc}
       // Boot-time call BEFORE var liquidSegmentedRails initializes must NOT throw TDZ!
       applySidebarWidthVar(272);
       var liquidSegmentedRails = { scheduleSync: () => { globalThis.__syncCount = (globalThis.__syncCount || 0) + 1; } };
       applySidebarWidthVar(320);`,
      sidebarCtx,
    );
    scheduledFromSidebar = Number(sidebarCtx.__syncCount || 0);
    expect(rootStyle["--meru-sidebar-w"]).toBe("320px");
    expect(scheduledFromSidebar).toBe(1);

    // --- P2-5: Focus sync on drag commit in Settings (createChoiceGroup) + roving arrows on governance-tabs & objects-kind-pills ---
    const choiceFnSrc = extractBlock(DEFAULT_SHELL_JS, "function createChoiceGroup(");
    let chosenTheme = "light";
    const choiceCtx: Record<string, unknown> = {
      String,
      document: { createElement: (t: string) => h.makeEl(t) },
    };
    vm.runInNewContext(
      `${choiceFnSrc}\nglobalThis.__group = createChoiceGroup({ uiId: "settings-theme-choice", ariaLabel: "Theme", activeKey: "light", options: [{ key: "light", label: "Light" }, { key: "dark", label: "Dark" }], onChange: (v) => { globalThis.__chosen = v; } });`,
      choiceCtx,
    );
    const themeGroup = choiceCtx.__group as FakeEl;
    const [lightBtn, darkBtn] = themeGroup.childNodes as [FakeEl, FakeEl];
    lightBtn.offsetLeft = 3; lightBtn.offsetTop = 3; lightBtn.offsetWidth = 60; lightBtn.offsetHeight = 27;
    darkBtn.offsetLeft = 65; darkBtn.offsetTop = 3; darkBtn.offsetWidth = 60; darkBtn.offsetHeight = 27;
    h.bodyEl.appendChild(themeGroup);
    h.rails.syncAll();

    // Focus starts on Light (tabIndex=0); drag to Dark -> Dark becomes aria-checked="true", tabIndex=0, AND focused!
    lightBtn.focus();
    expect(h.getActiveElement()).toBe(lightBtn);
    themeGroup.dispatchEvent({ type: "pointerdown", button: 0, clientX: 25, clientY: 15, pointerId: 70 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerType: "mouse", buttons: 1, clientX: 95, clientY: 15, pointerId: 70 });
    h.dispatchWindowEvent("pointerup", { type: "pointerup", pointerType: "mouse", button: 0, buttons: 0, pointerId: 70 });
    chosenTheme = String(choiceCtx.__chosen || "");
    expect(chosenTheme).toBe("dark");
    expect(darkBtn.getAttribute("aria-checked")).toBe("true");
    expect(darkBtn.tabIndex).toBe(0);
    expect(lightBtn.tabIndex).toBe(-1);
    expect(h.getActiveElement()).toBe(darkBtn);

    // Governance tabs & objects-kind-pills keyboard ArrowRight / ArrowLeft / Home / End roving focus
    const sharedHelpersSrc = extractSharedSegmentedHelpersSrc();
    const govSrc = extractBlock(DEFAULT_SHELL_JS, "function buildRulesSection(");
    let govFocused: FakeEl | null = null;
    const govState = {
      activeRealmPath: "/ops",
      realmGuidanceTab: "binding",
      focusedEntryId: null,
      realmMethodologies: [],
      realmGovernanceStats: { bindingCount: 1, methodologyCount: 1, overBudget: false, pendingProposalsCount: 0, staleProposalsCount: 0 },
      brief: { realm: { path: "/ops" }, applicableGuidance: { digest: "g1:abc" }, middleMind: { realmRules: [], scopedObjectRules: [] } },
    };
    const govCtx: Record<string, unknown> = {
      Array, String, Boolean, Math, Number, Set, Map,
      state: govState,
      st: (k: string) => k,
      fmtCount: (n: number) => String(n),
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      openEntryInCenter: () => {},
      document: { createElement: (t: string) => makeFakeEl(t, (el) => { govFocused = el; }), activeElement: null },
    };
    vm.runInNewContext(`${sharedHelpersSrc}\n${govSrc}\nglobalThis.__sec = buildRulesSection([]);`, govCtx);
    const govSec = govCtx.__sec as FakeEl;
    const govTabs = govSec.querySelectorAll("button.governance-tab-btn");
    const govPanel = govSec.querySelector('[data-ui="governance-tab-panel"]')!;
    expect(govTabs).toHaveLength(2);
    expect(govTabs[0]!.tabIndex).toBe(0);
    expect(govTabs[1]!.tabIndex).toBe(-1);
    expect(govTabs[0]!.getAttribute("id")).toBe("realm-section-gov-tab-binding");
    expect(govTabs[1]!.getAttribute("id")).toBe("realm-section-gov-tab-methodology");
    expect(govTabs[0]!.getAttribute("aria-controls")).toBe("realm-section-gov-panel");
    expect(govTabs[1]!.getAttribute("aria-controls")).toBe("realm-section-gov-panel");
    expect(govPanel.getAttribute("id")).toBe("realm-section-gov-panel");
    expect(govPanel.getAttribute("aria-labelledby")).toBe("realm-section-gov-tab-binding");
    let prevented = false;
    govTabs[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(govState.realmGuidanceTab).toBe("methodology");
    expect(govTabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(govTabs[1]!.tabIndex).toBe(0);
    expect(govTabs[0]!.tabIndex).toBe(-1);
    expect(govPanel.getAttribute("aria-labelledby")).toBe("realm-section-gov-tab-methodology");
    expect(govFocused).toBe(govTabs[1]);

    govTabs[1]!.dispatchEvent({ type: "keydown", key: "Home", preventDefault: () => {} });
    expect(govState.realmGuidanceTab).toBe("binding");
    expect(govTabs[0]!.tabIndex).toBe(0);
    expect(govPanel.getAttribute("aria-labelledby")).toBe("realm-section-gov-tab-binding");
    expect(govFocused).toBe(govTabs[0]);

    // Execute buildObjectsSection() in VM to verify runtime ArrowRight/ArrowLeft/Home/End roving focus on objects-kind-pills
    const objDirSrc = extractBlock(DEFAULT_SHELL_JS, "function buildObjectsSection(");
    let objFocused: FakeEl | null = null;
    const objState = {
      activeRealmPath: "/ops",
      objectFilter: "",
      objectsFilterKeepMounted: false,
      objectKindFilter: "all",
      realmObjects: [
        { id: "o1", ref: "service:api", kind: "service", name: "api", scope: "" },
        { id: "o2", ref: "person:alice", kind: "person", name: "alice", scope: "" },
      ],
      objectScopeCache: new Map(),
      objectAliasesCache: new Map(),
    };
    const objCtx: Record<string, unknown> = {
      Array, String, Boolean, Math, Number, Map, Set,
      state: objState,
      st: (k: string) => k,
      fmtNum: (n: number) => String(n),
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      normalizeObjectKind: (k: string) => String(k || "other").toLowerCase(),
      objectKindLabel: (k: string) => k,
      sortObjectKindGroups: (g: unknown[]) => g,
      iconForObjectKind: () => makeFakeEl("svg"),
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      makeIconBtn: () => makeFakeEl("button"),
      openCreateObjectModal: () => {},
      selectObjectByRef: () => {},
      renderObjectKindIcon: () => makeFakeEl("svg"),
      formatRelativeTime: () => "1m",
      document: { createElement: (t: string) => makeFakeEl(t, (el) => { objFocused = el; }), activeElement: null },
    };
    vm.runInNewContext(`${sharedHelpersSrc}\n${objDirSrc}\nglobalThis.__objSec = buildObjectsSection();`, objCtx);
    const objSec = objCtx.__objSec as FakeEl;
    const objPillsRail = objSec.querySelector('[data-ui="objects-kind-pills"]')!;
    const objDirHost = objSec.querySelector('[data-ui="objects-directory-groups"]')!;
    expect(objPillsRail.getAttribute("aria-label")).toBe("objectsKindFilterLabel");
    expect(objDirHost.getAttribute("role")).toBe("tabpanel");
    expect(objDirHost.getAttribute("id")).toBe("realm-objects-dir-panel");
    expect(objDirHost.getAttribute("aria-labelledby")).toBe("realm-objects-dir-tab-all");
    const objPills = objSec.querySelectorAll("button.objects-kind-pill");
    expect(objPills.length).toBeGreaterThanOrEqual(3);
    expect(objPills[0]!.getAttribute("role")).toBe("tab");
    expect(objPills[0]!.getAttribute("aria-controls")).toBe("realm-objects-dir-panel");
    expect(objPills[0]!.tabIndex).toBe(0);
    expect(objPills[1]!.tabIndex).toBe(-1);
    let objPrevented = false;
    objPills[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => { objPrevented = true; } });
    expect(objPrevented).toBe(true);
    expect(objPills[1]!.getAttribute("aria-selected")).toBe("true");
    expect(objPills[1]!.tabIndex).toBe(0);
    expect(objPills[0]!.tabIndex).toBe(-1);
    expect(objDirHost.getAttribute("aria-labelledby")).toBe(objPills[1]!.getAttribute("id"));
    expect(objFocused).toBe(objPills[1]);
    objPills[1]!.dispatchEvent({ type: "keydown", key: "End", preventDefault: () => {} });
    expect(objPills[objPills.length - 1]!.getAttribute("aria-selected")).toBe("true");
    expect(objDirHost.getAttribute("aria-labelledby")).toBe(objPills[objPills.length - 1]!.getAttribute("id"));
    expect(objFocused).toBe(objPills[objPills.length - 1]);
    objPills[objPills.length - 1]!.dispatchEvent({ type: "keydown", key: "ArrowLeft", preventDefault: () => {} });
    expect(objFocused).toBe(objPills[objPills.length - 2]);
  });

  it("5. Enforces v0.9.8 release parity, hard budgets (Schema v18, deterministic 0-diff policy.ts & ui-assets.ts hashes, TOP_LEVEL_HELP 30, SKILL.md 25), CI drift gate order, ui-shell sync & OSS hygiene", async () => {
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
    }

    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## [0.9.8] - 2026-12-16");
    expect(changelog).toContain("## [0.9.7] - 2026-12-15");
    expect(changelog).toContain("## [0.9.6] - 2026-12-14");
    expect(changelog).toContain("## [0.9.5] - 2026-12-11");
    expect(changelog.indexOf("## [0.9.6] - 2026-12-14")).toBeLessThan(
      changelog.indexOf("## [0.9.5] - 2026-12-11"),
    );

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
    expect(readme).toContain("- **`v0.9.6`**:");
    expect(readme).toContain("- **`v0.9.7`**:");
    expect(readme).toContain("- **`v0.9.8`**:");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("已知局限（`v0.9.8`）");
    expect(readmeZh).toContain("已交付能力演进（`v0.2.0` → `v0.9.8`）");
    expect(readmeZh).toContain("- **`v0.9.6`**：");
    expect(readmeZh).toContain("- **`v0.9.7`**：");
    expect(readmeZh).toContain("- **`v0.9.8`**：");

    expect(fs.readFileSync(path.resolve("ARCHITECTURE.md"), "utf8")).toContain("(`v0.9.6`)");
    expect(fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8")).toContain("(`v0.9.6`)");

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n").length;
    expect(skillLines).toBe(25);

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBe(30);

    // P2-8: Deterministic SHA-256 baseline check (NEVER skips on shallow clones without git tags!)
    const sha256File = (rel: string) =>
      crypto.createHash("sha256").update(fs.readFileSync(path.resolve(rel))).digest("hex");
    expect(sha256File("src/policy.ts")).toBe(BASELINE_POLICY_SHA256);
    expect(sha256File("src/server/ui-assets.ts")).toBe(BASELINE_UI_ASSETS_SHA256);

    // Also cross-check git diff against baseline commit 85b6004 when available locally
    const hasBaseline = await execFileAsync("git", ["cat-file", "-e", `${V095_BASELINE_COMMIT}^{commit}`]).catch(() => null);
    if (hasBaseline) {
      const { stdout: policyDiff } = await execFileAsync("git", [
        "diff",
        V095_BASELINE_COMMIT,
        "--",
        "src/policy.ts",
        "src/server/ui-assets.ts",
      ]);
      expect(policyDiff).toBe("");
    }

    // P2-8: CI must check committed UI assets BEFORE pnpm build overwrites them
    const ciYml = fs.readFileSync(path.resolve(".github/workflows/ci.yml"), "utf8");
    const checkAssetIdx = ciYml.indexOf("node scripts/generate-ui-assets.mjs --check");
    const pnpmBuildIdx = ciYml.indexOf("pnpm build");
    expect(checkAssetIdx).toBeGreaterThan(-1);
    expect(pnpmBuildIdx).toBeGreaterThan(-1);
    expect(checkAssetIdx).toBeLessThan(pnpmBuildIdx);

    const { stdout: uiCheck } = await execFileAsync(process.execPath, [
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiCheck).toContain("in sync");

    const { stdout: ossCheck } = await execFileAsync(process.execPath, [
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossCheck).toContain("PASSED");

    // Zero UI emojis and zero raw HTML sinks in Studio shell JS
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_JS).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(/);
  });

  it("6. Regresses touch capture & multiline touch-action, live reflow hit-test, Settings language focus preservation, cross-realm cache isolation, and Composer single tab stop", () => {
    // 6a. Real CSS cascade: single-row rail keeps touch-action: pan-y, multiline rail gets touch-action: none
    const cssRules = parseCssRules(DEFAULT_SHELL_CSS);
    const singleTouch = resolveComputedStyles(
      cssRules,
      [
        { tag: "html", attrs: { "data-surface": "liquid-glass" } },
        { tag: "div", classes: ["search-pill-group"] },
      ],
      { viewportWidth: 1280, reducedMotion: false },
    );
    expect(singleTouch["touch-action"]).toBe("pan-y");
    const wrappedTouch = resolveComputedStyles(
      cssRules,
      [
        { tag: "html", attrs: { "data-surface": "liquid-glass" } },
        { tag: "div", classes: ["search-pill-group"], attrs: { "data-seg-multiline": "1" } },
      ],
      { viewportWidth: 320, reducedMotion: false },
    );
    expect(wrappedTouch["touch-action"]).toBe("none");

    // 6b. Touch drag ignores child-button bubbled lostpointercapture while honoring rail-level capture loss
    const h = createSegmentedHarness();
    const { rails, bodyEl, makeEl } = h;
    rails.enable();

    const makeBtn = (rail: FakeEl, key: string, left: number, top: number, width: number, active = false) => {
      const b = makeEl("button");
      b.className = "search-pill-btn" + (active ? " active" : "");
      b.dataset.searchKind = key;
      b.offsetLeft = left;
      b.offsetTop = top;
      b.offsetWidth = width;
      b.offsetHeight = 27;
      b.setAttribute("aria-pressed", String(active));
      rail.appendChild(b);
      return b;
    };

    const touchRail = makeEl("div");
    touchRail.className = "search-pill-group";
    touchRail.dataset.ui = "touch-test-rail";
    touchRail.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 33 });
    const tAll = makeBtn(touchRail, "all", 3, 3, 60, true);
    const tDec = makeBtn(touchRail, "decision", 65, 3, 80, false);
    const tFind = makeBtn(touchRail, "finding", 147, 3, 80, false);
    bodyEl.appendChild(touchRail);
    rails.syncAll();
    expect(touchRail.getAttribute("data-seg-multiline")).toBeNull();

    // Touch drag across single-row rail: child button fires bubbled lostpointercapture when rail captures
    touchRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 11, pointerType: "touch", clientX: 25, clientY: 16 });
    touchRail.dispatchEvent({ type: "pointermove", pointerId: 11, pointerType: "touch", clientX: 100, clientY: 16 });
    expect(touchRail.capturedPointerIds).toContain(11);
    // Bubbled lostpointercapture from child button tAll MUST NOT cancel the rail's active capture
    touchRail.dispatchEvent({ type: "lostpointercapture", pointerId: 11, target: tAll });
    touchRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 11, pointerType: "touch", clientX: 100, clientY: 16 });
    expect(tDec.clickCount).toBe(1);

    // Genuine rail-level lostpointercapture (target === touchRail) MUST still cancel drag
    touchRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 12, pointerType: "touch", clientX: 25, clientY: 16 });
    touchRail.dispatchEvent({ type: "pointermove", pointerId: 12, pointerType: "touch", clientX: 185, clientY: 16 });
    touchRail.dispatchEvent({ type: "lostpointercapture", pointerId: 12, target: touchRail });
    touchRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 12, pointerType: "touch", clientX: 185, clientY: 16 });
    expect(tFind.clickCount).toBe(0);

    // 6c. Wrapped multi-row rail gets data-seg-multiline="1" before pointerdown, cleared on disable()
    const wrapRail = makeEl("div");
    wrapRail.className = "search-pill-group";
    wrapRail.dataset.ui = "wrapped-touch-rail";
    wrapRail.getBoundingClientRect = () => ({ left: 0, top: 0, width: 180, height: 66 });
    const wAll = makeBtn(wrapRail, "all", 3, 3, 70, true);
    makeBtn(wrapRail, "rule", 75, 3, 70, false);
    const wProp = makeBtn(wrapRail, "proposal", 3, 33, 80, false);
    bodyEl.appendChild(wrapRail);
    rails.syncAll();
    expect(wrapRail.getAttribute("data-seg-multiline")).toBe("1");

    // Vertical touch drag from row 1 (All) to row 2 (Proposal) with bubbled lostpointercapture
    wrapRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 15, pointerType: "touch", clientX: 35, clientY: 16 });
    wrapRail.dispatchEvent({ type: "pointermove", pointerId: 15, pointerType: "touch", clientX: 35, clientY: 46 });
    wrapRail.dispatchEvent({ type: "lostpointercapture", pointerId: 15, target: wAll });
    wrapRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 15, pointerType: "touch", clientX: 35, clientY: 46 });
    expect(wProp.clickCount).toBe(1);

    // 6d. Live reflow during mouse drag: hiding preceding Rules shifts Proposals under stationary pointer
    const reflowRail = makeEl("div");
    reflowRail.className = "search-pill-group";
    reflowRail.dataset.ui = "reflow-drag-rail";
    reflowRail.getBoundingClientRect = () => ({ left: 0, top: 0, width: 420, height: 33 });
    makeBtn(reflowRail, "all", 3, 3, 60, true);
    const rRule = makeBtn(reflowRail, "rule", 65, 3, 70, false);
    const rFind = makeBtn(reflowRail, "finding", 137, 3, 70, false);
    const rProp = makeBtn(reflowRail, "proposal", 209, 3, 70, false);
    bodyEl.appendChild(reflowRail);
    rails.syncAll();

    reflowRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 20, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    reflowRail.dispatchEvent({ type: "pointermove", pointerId: 20, pointerType: "mouse", buttons: 1, clientX: 170, clientY: 16 });
    // Hide preceding Rules button and shift remaining buttons left so Proposals now sits at x=137..207 under pointer x=170
    rRule.hidden = true;
    rFind.offsetLeft = 65;
    rProp.offsetLeft = 137;
    rails.syncAll();
    const rThumb = reflowRail.querySelector(".meru-seg-thumb")!;
    expect(rThumb.style.transform).toContain("translate3d(");
    // Release WITHOUT moving pointer: must commit Proposals, NOT stale Findings
    reflowRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 20, pointerType: "mouse", clientX: 170, clientY: 16 });
    expect(rProp.clickCount).toBe(1);
    expect(rFind.clickCount).toBe(0);

    // Synchronous reflow right before pointerup (before rAF syncAll) also resolves current bounds
    rRule.hidden = false;
    rRule.offsetLeft = 65;
    rFind.offsetLeft = 137;
    rProp.offsetLeft = 209;
    rails.syncAll();
    reflowRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 21, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    reflowRail.dispatchEvent({ type: "pointermove", pointerId: 21, pointerType: "mouse", buttons: 1, clientX: 170, clientY: 16 });
    rRule.hidden = true;
    rFind.offsetLeft = 65;
    rProp.offsetLeft = 137;
    reflowRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 21, pointerType: "mouse", clientX: 170, clientY: 16 });
    expect(rProp.clickCount).toBe(2);
    expect(rFind.clickCount).toBe(0);

    // 6e. Cross-realm cache isolation: navigating / -> /team MUST NOT replay /'s thumb animation
    const rootRail = makeEl("div");
    rootRail.className = "kind-filter-group";
    rootRail.dataset.ui = "realm-kind-filter-group";
    rootRail.dataset.segContext = "realm:/";
    makeBtn(rootRail, "all", 3, 3, 40, false);
    makeBtn(rootRail, "finding", 45, 3, 88, true);
    bodyEl.appendChild(rootRail);
    rails.syncAll();
    expect(rails._railKey(rootRail)).toBe("main:realm:/:realm-kind-filter-group");

    // Disconnect / rail and mount /team rail with All selected at x=3
    rootRail.isConnected = false;
    bodyEl.removeChild(rootRail);
    const teamRail = makeEl("div");
    teamRail.className = "kind-filter-group";
    teamRail.dataset.ui = "realm-kind-filter-group";
    teamRail.dataset.segContext = "realm:/team";
    makeBtn(teamRail, "all", 3, 3, 40, true);
    makeBtn(teamRail, "finding", 45, 3, 88, false);
    bodyEl.appendChild(teamRail);
    rails.syncAll();
    expect(rails._railKey(teamRail)).toBe("main:realm:/team:realm-kind-filter-group");
    const teamThumb = teamRail.querySelector(".meru-seg-thumb")!;
    expect(teamThumb.classList.contains("is-gliding")).toBe(false);
    expect(teamThumb.style.transform).toContain("translate3d(3px, 3px, 0)");

    // disable() strips data-seg-multiline cleanly
    rails.disable();
    expect(wrapRail.getAttribute("data-seg-multiline")).toBeNull();

    // 6f. Settings language keyboard switch preserves focus on the selected radio inside the rebuilt modal
    const modalLayer = makeFakeEl("div");
    let modalFocused: FakeEl | null = null;
    const modalDoc = {
      createElement: (t: string) =>
        makeFakeEl(t, (el) => {
          modalFocused = el;
          modalDoc.activeElement = el;
        }),
      activeElement: null as FakeEl | null,
    };
    const modalState: Record<string, unknown> = {
      modal: "settings",
      whoami: { actor: "matthew" },
      lang: "en",
      settingsTab: "appearance",
      activeRealmPath: "/",
      search: { scrollTop: 0 },
      attachmentPreview: null,
    };
    const choiceGroupSrc = extractBlock(DEFAULT_SHELL_JS, "function createChoiceGroup(");
    const modalKeySrc = extractBlock(DEFAULT_SHELL_JS, "function currentModalKey(");
    const renderModalLayerSrc = extractBlock(DEFAULT_SHELL_JS, "function renderModalLayer(");
    const modalCtx: Record<string, unknown> = {
      Array, String, Boolean, Number, Math,
      state: modalState,
      document: modalDoc,
      renderedModalKey: "",
      lastAnimatedModalType: null,
      activeSearchModalUpdater: null,
      getModalLayer: () => modalLayer,
      clearEl: (el: FakeEl) => {
        for (const c of el.childNodes) c.parentNode = null;
        el.childNodes.length = 0;
        if (modalDoc.activeElement && !modalLayer.contains(modalDoc.activeElement)) {
          modalDoc.activeElement = null;
        }
      },
      renderModal: () => {
        const panel = modalDoc.createElement("div");
        panel.className = "modal-panel";
        const grp = (modalCtx.createChoiceGroup as (opts: Record<string, unknown>) => FakeEl)({
          uiId: "settings-lang-choice",
          ariaLabel: "Language",
          activeKey: modalState.lang,
          options: [
            { key: "zh-CN", label: "简体中文" },
            { key: "en", label: "English" },
          ],
          onChange: (val: string) => {
            modalState.lang = val;
            (modalCtx.renderModalLayer as (f?: boolean) => void)(true);
          },
        });
        panel.appendChild(grp);
        return panel;
      },
    };
    vm.runInNewContext(`${choiceGroupSrc}\n${modalKeySrc}\n${renderModalLayerSrc}\nrenderModalLayer(true);`, modalCtx);
    const enRadio = modalLayer.querySelectorAll("button.meru-choice-btn").find((b) => b.dataset.choice === "en")!;
    enRadio.focus();
    expect(modalFocused).toBe(enRadio);
    enRadio.dispatchEvent({ type: "keydown", key: "ArrowLeft", preventDefault: () => {} });
    expect(modalState.lang).toBe("zh-CN");
    const rebuiltZhRadio = modalLayer.querySelectorAll("button.meru-choice-btn").find((b) => b.dataset.choice === "zh-CN")!;
    expect(rebuiltZhRadio).toBeDefined();
    expect(rebuiltZhRadio).not.toBe(enRadio);
    expect(modalDoc.activeElement).toBe(rebuiltZhRadio);

    // 6g. Composer kind-switcher radio group uses roving tabIndex (single tab stop) and updates on selection/keys
    const composerStart = DEFAULT_SHELL_JS.indexOf('const kindSwitcher = document.createElement("div");');
    const composerEnd = DEFAULT_SHELL_JS.indexOf("foot.appendChild(kindSwitcher);", composerStart);
    expect(composerStart).toBeGreaterThan(-1);
    expect(composerEnd).toBeGreaterThan(composerStart);
    const composerBlock = DEFAULT_SHELL_JS.slice(composerStart, composerEnd);
    let compFocused: FakeEl | null = null;
    const compState = { writeKind: "finding", writeSupersedes: [] as string[] };
    const compCtx: Record<string, unknown> = {
      Array, String, Boolean, Number, Math,
      isResolvingProposal: false,
      composerRealm: "/demo",
      state: compState,
      st: (k: string) => k,
      titleInp: { placeholder: "" },
      composerTitlePlaceholderForKind: (k: string) => `title:${k}`,
      kindMeta: (k: string) => ({ icon: () => makeFakeEl("svg"), label: k }),
      document: { createElement: (t: string) => makeFakeEl(t, (el) => { compFocused = el; }) },
    };
    vm.runInNewContext(`${composerBlock}\nglobalThis.__kindSwitcher = kindSwitcher;`, compCtx);
    const kSw = compCtx.__kindSwitcher as FakeEl;
    const kBtns = kSw.querySelectorAll("button.kind-switcher-btn");
    expect(kBtns.length).toBe(3);
    expect(kBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    kBtns[0]!.dispatchEvent({ type: "keydown", key: "End", preventDefault: () => {} });
    expect(compState.writeKind).toBe("proposal");
    expect(kBtns.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(compFocused).toBe(kBtns[2]);
    kBtns[2]!.dispatchEvent({ type: "keydown", key: "Home", preventDefault: () => {} });
    expect(compState.writeKind).toBe("finding");
    expect(kBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    expect(compFocused).toBe(kBtns[0]);
    kBtns[1]!.dispatchEvent({ type: "click" });
    expect(compState.writeKind).toBe("decision");
    expect(kBtns.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    expect(kSw.dataset.segContext).toBe("composer:write:/demo");

    // Proposal-resolution Composer segContext includes proposal ID and target realm (zero cross-realm replay)
    const makeResolveCtx = (realm: string, propId: string) => {
      const c: Record<string, unknown> = {
        Array, String, Boolean, Number, Math,
        isResolvingProposal: true,
        composerRealm: realm,
        state: { writeKind: "decision", writeSupersedes: [propId] },
        st: (k: string) => k,
        titleInp: { placeholder: "" },
        composerTitlePlaceholderForKind: (k: string) => `title:${k}`,
        kindMeta: (k: string) => ({ icon: () => makeFakeEl("svg"), label: k }),
        document: { createElement: (t: string) => makeFakeEl(t) },
      };
      vm.runInNewContext(`${composerBlock}\nglobalThis.__kindSwitcher = kindSwitcher;`, c);
      return (c.__kindSwitcher as FakeEl).dataset.segContext;
    };
    expect(makeResolveCtx("/", "rec_prop_a")).toBe("composer:resolve:rec_prop_a:/");
    expect(makeResolveCtx("/child", "rec_prop_b")).toBe("composer:resolve:rec_prop_b:/child");
    expect(makeResolveCtx("/", "rec_prop_a")).not.toBe(makeResolveCtx("/child", "rec_prop_a"));
    for (const kb of kBtns) {
      expect(kb.getAttribute("role")).toBe("radio");
      expect(kb.getAttribute("aria-pressed")).toBeNull();
    }
  });

  it("7. Stage-2 unified redesign: roving keyboard + Search Tab trap + ARIA tabpanels, visibility/jitter drag latch, style/inert/button ResizeObserver, Search segContext & in-place context snap, and responsive Settings CSS", () => {
    const sharedHelpersSrc = extractSharedSegmentedHelpersSrc();

    // --- Pillar 1A: Search filter bar (standard & liquid-glass) roving tabIndex, ArrowRight/Left/Home/End stopPropagation, Up/Down pass-through, and segContext ---
    const buildSearchBarSrc = extractBlock(DEFAULT_SHELL_JS, "function buildSearchFilterBar(");
    const getObjRefSrc = extractBlock(DEFAULT_SHELL_JS, "function getSearchTargetObjectRef(");
    const getRealmPathSrc = extractBlock(DEFAULT_SHELL_JS, "function getSearchTargetRealmPath(");
    const getEffTargetSrc = extractBlock(DEFAULT_SHELL_JS, "function getEffectiveSearchTarget(");
    const getEffScopeSrc = extractBlock(DEFAULT_SHELL_JS, "function getEffectiveSearchScope(");

    let searchFocused: FakeEl | null = null;
    const searchDocEl = makeFakeEl("html");
    searchDocEl.dataset.surface = "standard";
    const searchDoc = {
      documentElement: searchDocEl,
      activeElement: null as FakeEl | null,
      createElement: (t: string) =>
        makeFakeEl(t, (el) => {
          searchFocused = el;
          searchDoc.activeElement = el;
        }),
      querySelectorAll: () => [],
    };
    const searchState = {
      q: "",
      scope: "all",
      kind: "all",
      history: false,
      seabed: false,
      objectOnly: false,
      activeIndex: -1,
      targetRealmPath: "/",
      targetObjectRef: "service:api",
      scopedObjectRef: "service:api",
    };
    const searchGlobalState = {
      activeRealmPath: "/",
      selectedObject: { ref: "service:api" },
      previousObject: null,
      search: searchState,
      canvasSearch: {
        q: "",
        scope: "realm",
        kind: "proposal",
        history: false,
        seabed: false,
        targetRealmPath: "/",
        targetObjectRef: null,
        scopedObjectRef: null,
      },
    };
    const searchCtx: Record<string, unknown> = {
      Array, String, Boolean, Number, Math, Map, Set, Object,
      state: searchGlobalState,
      st: (k: string) => k,
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      document: searchDoc,
      syncUrlFromState: () => {},
      runCanvasSearch: () => {},
      notifyCanvasSearchSurface: () => {},
      scheduleGlobalSearch: () => {},
      notifyPaletteSearchSurface: () => {},
    };
    vm.runInNewContext(
      `${sharedHelpersSrc}\n${getObjRefSrc}\n${getRealmPathSrc}\n${getEffTargetSrc}\n${getEffScopeSrc}\n${buildSearchBarSrc}
       globalThis.__bar = buildSearchFilterBar({ isCanvas: false, searchState: state.search });
       globalThis.__canvasBar = buildSearchFilterBar({ isCanvas: true, searchState: state.canvasSearch });`,
      searchCtx,
    );

    const searchHost = makeFakeEl("div");
    let parentReceivedArrowRight = 0;
    let parentReceivedArrowDown = 0;
    searchHost.addEventListener("keydown", (ev) => {
      const k = (ev as { key?: string }).key;
      if (k === "ArrowRight") parentReceivedArrowRight += 1;
      if (k === "ArrowDown") parentReceivedArrowDown += 1;
    });
    const searchBar = searchCtx.__bar as FakeEl & { update: () => void };
    searchHost.appendChild(searchBar);

    const scopeGroup = searchBar.querySelector('[data-ui="search-scope-group"]')!;
    const kindGroup = searchBar.querySelector('[data-ui="search-kind-group"]')!;
    const scopeBtns = scopeGroup.querySelectorAll("button.search-pill-btn");
    const kindBtns = kindGroup.querySelectorAll("button.search-pill-btn");

    // Works in standard mode: exactly 1 tab stop per rail
    expect(scopeBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    expect(kindBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    // Search segContext reflects effective realm + object and stays stable across scope changes
    expect(scopeGroup.dataset.segContext).toBe("search:/|service:api");
    expect(kindGroup.dataset.segContext).toBe("search:/|service:api");

    // ArrowRight on Kind "All" moves selection & focus to "Rule" and stops propagation before Search modal handler
    kindBtns[0]!.focus();
    let kindArrowPrevented = false;
    kindBtns[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => { kindArrowPrevented = true; } });
    expect(kindArrowPrevented).toBe(true);
    expect(parentReceivedArrowRight).toBe(0);
    expect(searchState.kind).toBe("rule");
    expect(searchFocused).toBe(kindBtns[1]);
    expect(kindBtns.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1, -1]);

    // End / Home / ArrowLeft wrap cleanly
    kindBtns[1]!.dispatchEvent({ type: "keydown", key: "End", preventDefault: () => {} });
    expect(searchState.kind).toBe("proposal");
    expect(searchFocused).toBe(kindBtns[4]);
    expect(kindBtns.map((b) => b.tabIndex)).toEqual([-1, -1, -1, -1, 0]);
    kindBtns[4]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => {} });
    expect(searchState.kind).toBe("all");
    expect(searchFocused).toBe(kindBtns[0]);
    expect(kindBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1, -1]);

    // ArrowDown MUST bubble to Search modal result-list navigation (NOT consumed by horizontal filter rail!)
    kindBtns[0]!.dispatchEvent({ type: "keydown", key: "ArrowDown", preventDefault: () => {} });
    expect(parentReceivedArrowDown).toBe(1);
    expect(searchState.kind).toBe("all");

    // Scope changes all -> realm -> object -> all keep segContext identical
    scopeBtns[0]!.focus();
    scopeBtns[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => {} });
    expect(searchState.scope).toBe("realm");
    expect(scopeGroup.dataset.segContext).toBe("search:/|service:api");
    scopeBtns[1]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => {} });
    expect(searchState.scope).toBe("object");
    expect(scopeGroup.dataset.segContext).toBe("search:/|service:api");
    scopeBtns[2]!.dispatchEvent({ type: "keydown", key: "Home", preventDefault: () => {} });
    expect(searchState.scope).toBe("all");
    expect(scopeGroup.dataset.segContext).toBe("search:/|service:api");

    // When active option becomes disabled, syncRailRovingTabIndex falls back to first eligible WITHOUT mutating selection
    kindBtns[0]!.disabled = true;
    searchBar.update();
    expect(searchState.kind).toBe("all");
    expect(kindBtns[0]!.classList.contains("active")).toBe(true);
    expect(kindBtns.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
    kindBtns[0]!.disabled = false;
    searchBar.update();

    // --- Pillar 1B: Realm Entries, Actor History & Governance Banner/Object tabpanel ARIA ---
    const entriesSrc = extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection(");
    let entriesFocused: FakeEl | null = null;
    const entriesState: Record<string, unknown> = {
      activeRealmPath: "/demo",
      entryKindFilter: "all",
      entrySearchFilter: "",
      showLedgerHistory: false,
      realmEntries: [
        { id: "e1", kind: "finding", title: "F1", body: "b", realmPath: "/demo", createdAt: "2026-12-14T00:00:00Z" },
      ],
      realmEntriesLoading: false,
      realmEntriesError: null,
      realmEntriesHasMore: false,
      realmEntriesTotal: 1,
      realmEntriesLoadedKind: "all",
      realmEntriesLoadedHistory: false,
      navEpoch: 1,
      serverChangeGen: 1,
      focusedEntryId: null,
      brief: { realm: { path: "/demo", entryCount: 1 }, middleMind: { entries: [] } },
      realmSearch: { status: "idle", seq: 0, items: [] },
    };
    const entriesCtx: Record<string, unknown> = {
      Array, String, Boolean, Number, Math, Map, Set, Promise,
      state: entriesState,
      st: (k: string) => k,
      fmtNum: (n: number) => String(n),
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      isRuleAsset: () => false,
      kindMeta: (k: string) => ({ icon: () => makeFakeEl("svg"), label: k }),
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      makeIconBtn: () => makeFakeEl("button"),
      loadRealmEntries: () => Promise.resolve({ stale: false }),
      resetRealmSearch: () => {},
      cancelPendingRealmSearchTimer: () => {},
      isImeComposingEvent: () => false,
      openEntryInCenter: () => {},
      openComposerModal: () => {},
      buildRulesWhisperBanner: () => null,
      getFilteredRealmEntries: () => entriesState.realmEntries,
      buildStudioEntryRow: (item: { id: string; title?: string }) => {
        const r = makeFakeEl("div");
        r.dataset.entryId = item.id;
        r.textContent = item.title || item.id;
        return r;
      },
      getWorkspaceScrollEl: () => makeFakeEl("div"),
      isSearchServerStale: () => false,
      isRealmSearchStale: () => false,
      meetsAutoSearchMinQuery: (q: string) => q.length >= 2,
      activeRealmSearchUpdater: null,
      formatRelativeTime: () => "1m",
      syncRealmKindFilterButtons: null,
      applyRealmEntriesTransition: null,
      document: { createElement: (t: string) => makeFakeEl(t, (el) => { entriesFocused = el; }), activeElement: null },
    };
    vm.runInNewContext(`${sharedHelpersSrc}\n${entriesSrc}\nglobalThis.__sec = buildEntriesSection(state.realmEntries, [], { subtreeConclusions: [] });`, entriesCtx);
    const entriesSec = entriesCtx.__sec as FakeEl;
    const realmKindRail = entriesSec.querySelector('[data-ui="realm-kind-filter-group"]')!;
    const realmKindBtns = realmKindRail.querySelectorAll("button.kind-filter-btn");
    expect(realmKindBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1]);
    realmKindBtns[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => {} });
    expect(entriesState.entryKindFilter).toBe("finding");
    expect(entriesFocused).toBe(realmKindBtns[1]);
    expect(realmKindBtns.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1]);

    // Actor history filter group gets role="group", aria-label, single tab stop, and ArrowRight nav
    const actorSrc = extractBlock(DEFAULT_SHELL_JS, "function populateActorHistorySection(");
    let actorFocused: FakeEl | null = null;
    const actorAa = {
      actorId: "matthew",
      kindFilter: "all",
      status: "ready",
      revalidating: false,
      items: [],
      hasMore: false,
      nextCursor: null,
      desiredCount: 20,
      error: null,
      syncedChangeGen: 1,
    };
    const actorHistSec = makeFakeEl("section");
    const actorCtx: Record<string, unknown> = {
      Array, String, Boolean, Number, Math, Map, Set, Promise, parseInt,
      state: { actorActivity: actorAa },
      ACTOR_ACTIVITY_PAGE_SIZE: 20,
      actorFilterPointerDown: false,
      st: (k: string) => k,
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      captureActorHistoryFocus: () => null,
      restoreActorHistoryFocus: () => {},
      getFilteredActorActivityItems: () => [],
      hydrateActorActivityPageInPlace: () => {
        (actorCtx.populateActorHistorySection as (s: FakeEl, a: typeof actorAa) => void)(actorHistSec, actorAa);
        return true;
      },
      render: () => {},
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      requestActorActivitySync: () => Promise.resolve(),
      document: { createElement: (t: string) => makeFakeEl(t, (el) => { actorFocused = el; }), activeElement: null },
    };
    vm.runInNewContext(`${sharedHelpersSrc}\n${actorSrc}`, actorCtx);
    (actorCtx.populateActorHistorySection as (s: FakeEl, a: typeof actorAa) => void)(actorHistSec, actorAa);
    const actorRail = actorHistSec.querySelector('[data-ui="actor-kind-filter-group"]')!;
    expect(actorRail.getAttribute("role")).toBe("group");
    expect(actorRail.getAttribute("aria-label")).toBe("composerKindLabel");
    const actorBtns = actorRail.querySelectorAll("button.kind-filter-btn");
    expect(actorBtns.map((b) => b.tabIndex)).toEqual([0, -1, -1, -1, -1, -1, -1]);
    actorBtns[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => {} });
    expect(actorAa.kindFilter).toBe("decision");
    expect(actorFocused).toBe(actorBtns[1]);
    expect(actorBtns.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1, -1, -1, -1]);

    // Governance banner tablist uses distinct "realm-banner-gov" prefix with aria-controls & aria-labelledby
    const bannerSrc = extractBlock(DEFAULT_SHELL_JS, "function buildRulesWhisperBanner(");
    const bannerState = {
      activeRealmPath: "/demo",
      rulesBannerExpanded: true,
      realmGuidanceTab: "binding",
      focusedEntryId: null,
      realmMethodologies: [],
      realmGovernanceStats: { bindingCount: 1, methodologyCount: 1, overBudget: false, pendingProposalsCount: 0, staleProposalsCount: 0 },
      brief: { realm: { path: "/demo" }, applicableGuidance: { digest: "g1:abc" }, middleMind: { realmRules: [], scopedObjectRules: [] } },
    };
    const bannerCtx: Record<string, unknown> = {
      Array, String, Boolean, Number, Math, Map, Set,
      state: bannerState,
      st: (k: string) => k,
      fmtNum: (n: number) => String(n),
      clearEl: (el: FakeEl) => { el.childNodes.length = 0; },
      ICONS: new Proxy({}, { get: () => () => makeFakeEl("svg") }),
      openEntryInCenter: () => {},
      document: { createElement: (t: string) => makeFakeEl(t), activeElement: null },
    };
    vm.runInNewContext(`${sharedHelpersSrc}\n${bannerSrc}\nglobalThis.__banner = buildRulesWhisperBanner([]);`, bannerCtx);
    const bannerEl = bannerCtx.__banner as FakeEl;
    const bannerTabs = bannerEl.querySelectorAll("button.governance-tab-btn");
    const bannerPanel = bannerEl.querySelector('[data-ui="governance-tab-panel"]')!;
    expect(bannerTabs).toHaveLength(2);
    expect(bannerTabs[0]!.getAttribute("id")).toBe("realm-banner-gov-tab-binding");
    expect(bannerTabs[0]!.getAttribute("aria-controls")).toBe("realm-banner-gov-panel");
    expect(bannerPanel.getAttribute("id")).toBe("realm-banner-gov-panel");
    expect(bannerPanel.getAttribute("aria-labelledby")).toBe("realm-banner-gov-tab-binding");
    bannerTabs[0]!.dispatchEvent({ type: "keydown", key: "ArrowRight", preventDefault: () => {} });
    expect(bannerPanel.getAttribute("aria-labelledby")).toBe("realm-banner-gov-tab-methodology");

    // Search modal Tab trap skips tabIndex === -1 pills & renderModalLayer preserves .search-pill-btn focus
    const searchKeydownAnchor = DEFAULT_SHELL_JS.indexOf('panel.dataset.ui = "search-modal-panel"');
    expect(searchKeydownAnchor).toBeGreaterThan(-1);
    const searchPanelKeydown = extractBlock(DEFAULT_SHELL_JS.slice(searchKeydownAnchor), 'panel.addEventListener("keydown",');
    expect(searchPanelKeydown).toContain('button:not([disabled]):not([tabindex="-1"])');
    expect(searchPanelKeydown).toContain("el.tabIndex < 0");
    expect(DEFAULT_SHELL_JS).toContain('kind: "search-scope"');
    expect(DEFAULT_SHELL_JS).toContain('kind: "search-kind"');

    // Keyboard vs pointer eligibility: pointer-events: none allows keyboard focus, rejects pointer drag; inert rejects both
    const eligCtx: Record<string, unknown> = {
      Array, String, Boolean, Number,
      window: {
        getComputedStyle: (el: FakeEl) => ({
          display: el.style.display || "inline-flex",
          visibility: el.style.visibility || "visible",
          pointerEvents: el.style.pointerEvents || "auto",
        }),
      },
    };
    vm.runInNewContext(
      `${sharedHelpersSrc}\nglobalThis.__kb = isSegButtonKeyboardEligible;\nglobalThis.__ptr = isSegButtonPointerEligible;`,
      eligCtx,
    );
    const kbEligible = eligCtx.__kb as (b: FakeEl) => boolean;
    const ptrEligible = eligCtx.__ptr as (b: FakeEl) => boolean;
    const peBtn = makeFakeEl("button");
    peBtn.style.pointerEvents = "none";
    expect(kbEligible(peBtn)).toBe(true);
    expect(ptrEligible(peBtn)).toBe(false);
    const inertBtn = makeFakeEl("button");
    inertBtn.inert = true;
    expect(kbEligible(inertBtn)).toBe(false);
    expect(ptrEligible(inertBtn)).toBe(false);
    const detachedBtn = makeFakeEl("button");
    detachedBtn.isConnected = false;
    detachedBtn.offsetWidth = 0;
    expect(kbEligible(detachedBtn)).toBe(true);
    expect(ptrEligible(detachedBtn)).toBe(false);

    // --- Pillar 2: visibility: hidden drag cancel + 1px post-invalidation jitter latch + both-hidden data-seg-ready clear ---
    const h = createSegmentedHarness();
    h.rails.enable();

    const visRail = h.makeEl("div");
    visRail.className = "search-pill-group search-kind-group";
    visRail.dataset.ui = "search-kind-group";
    visRail.dataset.segContext = "search:/|";
    visRail.getBoundingClientRect = () => ({ left: 0, top: 0, width: 510, height: 35 });

    const makePill = (key: string, left: number, width: number, active = false) => {
      const b = h.makeEl("button");
      b.className = "search-pill-btn" + (active ? " active" : "");
      b.dataset.searchKind = key;
      b.offsetLeft = left;
      b.offsetTop = 3;
      b.offsetWidth = width;
      b.offsetHeight = 27;
      b.setAttribute("aria-pressed", String(active));
      visRail.appendChild(b);
      return b;
    };
    const vAll = makePill("all", 3, 50, true);
    const vRule = makePill("rule", 55, 60, false);
    const vDec = makePill("decision", 117, 70, false);
    const vFind = makePill("finding", 189, 58, false);
    const vProp = makePill("proposal", 249, 76, false);
    h.bodyEl.appendChild(visRail);
    h.rails.syncAll();

    // 2a. Mouse drag All -> Proposal, hide Proposal via visibility: hidden while holding, release -> ZERO clicks!
    visRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 101, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerId: 101, pointerType: "mouse", buttons: 1, clientX: 285, clientY: 16 });
    vProp.style.visibility = "hidden";
    h.rails.syncAll();
    h.dispatchWindowEvent("pointerup", { type: "pointerup", button: 0, pointerId: 101, pointerType: "mouse", clientX: 285, clientY: 16 });
    expect(vProp.clickCount).toBe(0);
    expect(vFind.clickCount).toBe(0);

    // 2b. Touch drag All -> Proposal + visibility: hidden + 1px jitter AFTER _syncRail -> latched, NEVER clicks neighbor Finding!
    vProp.style.visibility = "visible";
    h.rails.syncAll();
    visRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 102, pointerType: "touch", clientX: 25, clientY: 16 });
    visRail.dispatchEvent({ type: "pointermove", pointerId: 102, pointerType: "touch", clientX: 285, clientY: 16 });
    vProp.style.visibility = "hidden";
    h.rails.syncAll();
    // 1px pointer jitter while holding after invalidation
    visRail.dispatchEvent({ type: "pointermove", pointerId: 102, pointerType: "touch", clientX: 284, clientY: 16 });
    visRail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 102, pointerType: "touch", clientX: 284, clientY: 16 });
    expect(vProp.clickCount).toBe(0);
    expect(vFind.clickCount).toBe(0);

    // 2c. 1px jitter BEFORE _syncRail runs (synchronous visibility: hidden -> 1px move -> release) -> STILL latches & NEVER clicks neighbor!
    vProp.style.visibility = "visible";
    h.rails.syncAll();
    visRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 103, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerId: 103, pointerType: "mouse", buttons: 1, clientX: 285, clientY: 16 });
    vProp.style.visibility = "hidden";
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerId: 103, pointerType: "mouse", buttons: 1, clientX: 284, clientY: 16 });
    h.dispatchWindowEvent("pointerup", { type: "pointerup", button: 0, pointerId: 103, pointerType: "mouse", clientX: 284, clientY: 16 });
    expect(vProp.clickCount).toBe(0);
    expect(vFind.clickCount).toBe(0);

    // 2d. Next pointerdown clears latch and commits cleanly on live Finding
    visRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 104, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerId: 104, pointerType: "mouse", buttons: 1, clientX: 215, clientY: 16 });
    h.dispatchWindowEvent("pointerup", { type: "pointerup", button: 0, pointerId: 104, pointerType: "mouse", clientX: 215, clientY: 16 });
    expect(vFind.clickCount).toBe(1);

    // 2e. Both active AND drag target hidden simultaneously during drag -> immediately clears data-seg-ready before release!
    vProp.style.visibility = "visible";
    h.rails.syncAll();
    expect(visRail.getAttribute("data-seg-ready")).toBe("1");
    visRail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 105, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    h.dispatchWindowEvent("pointermove", { type: "pointermove", pointerId: 105, pointerType: "mouse", buttons: 1, clientX: 285, clientY: 16 });
    vAll.style.visibility = "hidden";
    vProp.style.visibility = "hidden";
    h.rails.syncAll();
    expect(visRail.getAttribute("data-seg-ready")).toBeNull();
    h.dispatchWindowEvent("pointerup", { type: "pointerup", button: 0, pointerId: 105, pointerType: "mouse", clientX: 285, clientY: 16 });
    expect(vProp.clickCount).toBe(0);
    vAll.style.visibility = "visible";
    vProp.style.visibility = "visible";
    h.rails.syncAll();

    // --- Pillar 3: style & inert MutationObserver + fixed-size rail child marginLeft shift + direct button ResizeObserver ---
    const moOpts = h.getMoObserveCalls()[0]!.opts as { attributeFilter: string[] };
    expect(moOpts.attributeFilter).toEqual(expect.arrayContaining(["style", "inert"]));
    // Direct child buttons (including a disabled sibling) are observed by ResizeObserver
    vRule.disabled = true;
    h.rails.syncAll();
    expect(h.roObserved.has(visRail)).toBe(true);
    expect(h.roObserved.has(vAll)).toBe(true);
    expect(h.roObserved.has(vRule)).toBe(true);
    expect(h.roObserved.has(vProp)).toBe(true);
    vRule.disabled = false;

    // Select Proposal at x=249, then add marginLeft: 30px on earlier Rule button shifting Proposal to x=279 on fixed 510x35 rail
    vAll.classList.remove("active");
    vAll.setAttribute("aria-pressed", "false");
    vProp.classList.add("active");
    vProp.setAttribute("aria-pressed", "true");
    h.rails.syncAll();
    h.flushTimersOnce();
    h.flushTimersOnce();
    const vThumb = visRail.firstChild!;
    expect(vThumb.style.transform).toContain("translate3d(249px, 3px, 0)");

    h.setAutoFlushRaf(false);
    // Unrelated style mutation outside any rail MUST NOT schedule rAF
    const outsideLeaf = h.makeEl("span");
    h.bodyEl.appendChild(outsideLeaf);
    h.triggerMutation([{ type: "attributes", target: outsideLeaf, attributeName: "style", addedNodes: [], removedNodes: [] }]);
    expect(h.getPendingRafCount()).toBe(0);
    h.bodyEl.removeChild(outsideLeaf);

    // Style mutation on earlier sibling button inside fixed-size rail MUST schedule rAF & move thumb to 279px!
    vRule.style.marginLeft = "30px";
    vProp.offsetLeft = 279;
    h.triggerMutation([{ type: "attributes", target: vRule, attributeName: "style", addedNodes: [], removedNodes: [] }]);
    expect(h.getPendingRafCount()).toBe(1);
    h.flushRaf();
    expect(vThumb.style.transform).toBe("translate3d(279px, 3px, 0) scaleX(1) scaleY(1)");
    h.setAutoFlushRaf(true);

    // --- Pillar 4: Search segContext cross-realm isolation & in-place context change snap ---
    const canvasRoot = h.makeEl("div");
    canvasRoot.className = "search-filter-bar is-canvas";
    const rootSearchKind = h.makeEl("div");
    rootSearchKind.className = "search-pill-group search-kind-group";
    rootSearchKind.dataset.ui = "search-kind-group";
    rootSearchKind.dataset.segContext = "search:/|";
    const rkDec = h.makeEl("button");
    rkDec.className = "search-pill-btn"; rkDec.dataset.searchKind = "decision"; rkDec.offsetLeft = 99; rkDec.offsetWidth = 70;
    const rkProp = h.makeEl("button");
    rkProp.className = "search-pill-btn active"; rkProp.dataset.searchKind = "proposal"; rkProp.offsetLeft = 250; rkProp.offsetWidth = 76;
    rootSearchKind.appendChild(rkDec);
    rootSearchKind.appendChild(rkProp);
    canvasRoot.appendChild(rootSearchKind);
    h.bodyEl.appendChild(canvasRoot);
    h.rails.syncAll();
    expect(h.rails._railKey(rootSearchKind)).toBe("canvas:search:/|:search-kind-group");

    // Navigate to /fixture with Decision active -> distinct cache key -> zero replay!
    rootSearchKind.isConnected = false;
    h.bodyEl.removeChild(canvasRoot);
    const canvasFix = h.makeEl("div");
    canvasFix.className = "search-filter-bar is-canvas";
    const fixSearchKind = h.makeEl("div");
    fixSearchKind.className = "search-pill-group search-kind-group";
    fixSearchKind.dataset.ui = "search-kind-group";
    fixSearchKind.dataset.segContext = "search:/fixture|";
    const fkDec = h.makeEl("button");
    fkDec.className = "search-pill-btn active"; fkDec.dataset.searchKind = "decision"; fkDec.offsetLeft = 99; fkDec.offsetWidth = 70;
    const fkProp = h.makeEl("button");
    fkProp.className = "search-pill-btn"; fkProp.dataset.searchKind = "proposal"; fkProp.offsetLeft = 250; fkProp.offsetWidth = 76;
    fixSearchKind.appendChild(fkDec);
    fixSearchKind.appendChild(fkProp);
    canvasFix.appendChild(fixSearchKind);
    h.bodyEl.appendChild(canvasFix);
    h.rails.syncAll();
    expect(h.rails._railKey(fixSearchKind)).toBe("canvas:search:/fixture|:search-kind-group");
    expect(fixSearchKind.firstChild!.classList.contains("is-gliding")).toBe(false);

    // Navigate back to / -> root thumb snaps at 250px without replaying /fixture's 99px!
    fixSearchKind.isConnected = false;
    h.bodyEl.removeChild(canvasFix);
    const canvasRootBack = h.makeEl("div");
    canvasRootBack.className = "search-filter-bar is-canvas";
    const rootBackKind = h.makeEl("div");
    rootBackKind.className = "search-pill-group search-kind-group";
    rootBackKind.dataset.ui = "search-kind-group";
    rootBackKind.dataset.segContext = "search:/|";
    const rbkDec = h.makeEl("button");
    rbkDec.className = "search-pill-btn"; rbkDec.dataset.searchKind = "decision"; rbkDec.offsetLeft = 99; rbkDec.offsetWidth = 70;
    const rbkProp = h.makeEl("button");
    rbkProp.className = "search-pill-btn active"; rbkProp.dataset.searchKind = "proposal"; rbkProp.offsetLeft = 250; rbkProp.offsetWidth = 76;
    rootBackKind.appendChild(rbkDec);
    rootBackKind.appendChild(rbkProp);
    canvasRootBack.appendChild(rootBackKind);
    h.bodyEl.appendChild(canvasRootBack);
    h.rails.syncAll();
    expect(rootBackKind.firstChild!.classList.contains("is-gliding")).toBe(false);
    expect(rootBackKind.firstChild!.style.transform).toBe("translate3d(250px, 3px, 0) scaleX(1) scaleY(1)");

    // In-place segContext change on SAME mounted rail snaps instead of gliding across contexts
    rootBackKind.dataset.segContext = "search:/fixture|";
    rbkProp.classList.remove("active");
    rbkDec.classList.add("active");
    h.rails.syncAll();
    expect(rootBackKind.firstChild!.classList.contains("is-gliding")).toBe(false);
    expect(rootBackKind.firstChild!.style.transform).toBe("translate3d(99px, 3px, 0) scaleX(1) scaleY(1)");

    // Removing the last rail still triggers _pruneDisconnected and unobserves child buttons
    h.setAutoFlushRaf(false);
    visRail.isConnected = false;
    h.bodyEl.removeChild(visRail);
    rootBackKind.isConnected = false;
    h.bodyEl.removeChild(canvasRootBack);
    h.triggerMutation([{ type: "childList", target: h.bodyEl, addedNodes: [], removedNodes: [canvasRootBack] }]);
    expect(h.getPendingRafCount()).toBe(1);
    h.flushRaf();
    expect(h.roObserved.has(visRail)).toBe(false);
    expect(h.roObserved.has(vAll)).toBe(false);
    expect(h.roObserved.has(vProp)).toBe(false);

    // --- Pillar 5: Responsive shrinkable + scrollable Settings modal CSS cascade (Liquid Glass scoped; Standard 100% baseline-unchanged) ---
    const cssRules = parseCssRules(DEFAULT_SHELL_CSS);
    const lgPanelChain: VirtualNode[] = [
      { tag: "html", attrs: { "data-surface": "liquid-glass", "data-theme": "light" } },
      { tag: "div", classes: ["modal-panel"] },
    ];
    const stdPanelChain: VirtualNode[] = [
      { tag: "html", attrs: { "data-surface": "standard", "data-theme": "light" } },
      { tag: "div", classes: ["modal-panel"] },
    ];

    // Global .modal-panel keeps 76vh cap unchanged on both surfaces
    expect(resolveComputedStyles(cssRules, lgPanelChain, { viewportWidth: 1280, viewportHeight: 800, reducedMotion: false })["max-height"]).toBe("76vh");
    expect(resolveComputedStyles(cssRules, stdPanelChain, { viewportWidth: 1280, viewportHeight: 800, reducedMotion: false })["max-height"]).toBe("76vh");

    // Liquid Glass Desktop 1280x800: 300px floor preserved, flex shrinkable, scrollable pane & nav
    const lgGridDesk = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }], { viewportWidth: 1280, viewportHeight: 800, reducedMotion: false });
    expect(lgGridDesk["min-height"]).toBe("300px");
    expect(lgGridDesk.flex).toBe("1 1 auto");
    expect(lgGridDesk.overflow).toBe("hidden");
    const lgPaneDesk = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-pane"] }], { viewportWidth: 1280, viewportHeight: 800, reducedMotion: false });
    expect(lgPaneDesk["min-height"]).toBe("0");
    expect(lgPaneDesk["overflow-y"]).toBe("auto");
    expect(lgPaneDesk["overscroll-behavior"]).toBe("contain");
    const lgNavDesk = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-nav"] }], { viewportWidth: 1280, viewportHeight: 800, reducedMotion: false });
    expect(lgNavDesk["min-height"]).toBe("0");
    expect(lgNavDesk["overflow-y"]).toBe("auto");

    // Liquid Glass Short desktop window 900x400: grid min-height shrinks to 0 so Shortcuts scroll cleanly
    const lgGridShort = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }], { viewportWidth: 900, viewportHeight: 400, reducedMotion: false });
    expect(lgGridShort["min-height"]).toBe("0");
    expect(lgGridShort.flex).toBe("1 1 auto");

    // Liquid Glass Narrow 320px & 360px: grid shrinks cleanly, nav never clips vertically, setting-row stacks
    for (const vw of [320, 360]) {
      const media: MediaContext = { viewportWidth: vw, viewportHeight: 600, reducedMotion: false };
      const gridMob = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }], media);
      expect(gridMob["grid-template-columns"]).toBe("1fr");
      expect(gridMob["grid-template-rows"]).toBe("auto minmax(0, 1fr)");
      expect(gridMob["min-height"]).toBe("0");
      const navMob = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-nav"] }], media);
      expect(navMob["flex-direction"]).toBe("row");
      expect(navMob["overflow-x"]).toBe("auto");
      expect(navMob["overflow-y"]).toBe("visible");
      const rowMob = resolveComputedStyles(cssRules, [...lgPanelChain, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-pane"] }, { tag: "div", classes: ["setting-row"] }], media);
      expect(rowMob["flex-direction"]).toBe("column");
      expect(rowMob["align-items"]).toBe("flex-start");
      expect(rowMob.gap).toBe("8px");
    }

    // Standard surface stays 100% baseline-unchanged at 320x600 (no overflow-y override, horizontal setting-row)
    const stdPaneMob = resolveComputedStyles(cssRules, [...stdPanelChain, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-pane"] }], { viewportWidth: 320, viewportHeight: 600, reducedMotion: false });
    expect(stdPaneMob["overflow-y"]).toBeUndefined();
    const stdRowMob = resolveComputedStyles(cssRules, [...stdPanelChain, { tag: "div", classes: ["settings-grid"] }, { tag: "div", classes: ["settings-pane"] }, { tag: "div", classes: ["setting-row"] }], { viewportWidth: 320, viewportHeight: 600, reducedMotion: false });
    expect(stdRowMob["flex-direction"]).toBeUndefined();
  });

  it("8. R4 regressions: active-drag refresh defer hook, disabled-selected roving tabindex reconciliation, and Settings modal focus containment", () => {
    // 8a. hasActiveDrag() tracks active pointer drag and clears on finish / disable; disabling selected option reconciles tabIndex
    const h = createSegmentedHarness();
    const { rails, bodyEl, makeEl } = h;
    rails.enable();
    const rail = makeEl("div");
    rail.className = "search-pill-group";
    rail.dataset.ui = "r4-drag-rail";
    rail.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 33 });
    const makeBtn = (key: string, left: number, active: boolean) => {
      const b = makeEl("button");
      b.className = "search-pill-btn" + (active ? " active" : "");
      b.dataset.searchKind = key;
      b.offsetLeft = left;
      b.offsetTop = 3;
      b.offsetWidth = 70;
      b.offsetHeight = 27;
      b.tabIndex = active ? 0 : -1;
      b.setAttribute("aria-pressed", String(active));
      rail.appendChild(b);
      return b;
    };
    const bAll = makeBtn("all", 3, false);
    const bDec = makeBtn("decision", 75, true);
    const bFind = makeBtn("finding", 147, false);
    bodyEl.appendChild(rail);
    rails.syncAll();

    expect((rails as unknown as { hasActiveDrag: () => boolean }).hasActiveDrag()).toBe(false);
    rail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 31, pointerType: "mouse", buttons: 1, clientX: 100, clientY: 16 });
    expect((rails as unknown as { hasActiveDrag: () => boolean }).hasActiveDrag()).toBe(true);
    rail.dispatchEvent({ type: "pointermove", pointerId: 31, pointerType: "mouse", buttons: 1, clientX: 175, clientY: 16 });
    expect((rails as unknown as { hasActiveDrag: () => boolean }).hasActiveDrag()).toBe(true);
    rail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 31, pointerType: "mouse", clientX: 175, clientY: 16 });
    expect((rails as unknown as { hasActiveDrag: () => boolean }).hasActiveDrag()).toBe(false);
    expect(bFind.clickCount).toBe(1);

    // Disabling the currently selected segment immediately moves tabIndex=0 to an enabled option via _syncRail
    expect(bDec.tabIndex).toBe(0);
    expect(bAll.tabIndex).toBe(-1);
    bDec.disabled = true;
    rails.syncAll();
    expect(bDec.tabIndex).toBe(-1);
    expect(bAll.tabIndex).toBe(0);
    rails.disable();

    // 8b. Always-on keyboard roving observer, active-drag + in-flight entries deferral, live syncer, Settings scrollable pane & inert-safe focus restore
    expect(DEFAULT_SHELL_JS).toContain("function isSegRailDragActive()");
    expect(DEFAULT_SHELL_JS).toContain("function isEntriesTransitionInFlight()");
    expect(DEFAULT_SHELL_JS).toContain("let activeRealmKindFilterSyncer = null;");
    expect(DEFAULT_SHELL_JS).toContain("function startSegKeyboardRovingObserver()");
    expect(DEFAULT_SHELL_JS).toContain("isSegRailDragActive()");
    expect(DEFAULT_SHELL_JS).toContain("lastSettingsOpenerEl");
    expect(DEFAULT_SHELL_JS).toContain('!el.closest("[inert], [hidden]")');
    expect(DEFAULT_SHELL_JS).toContain('[data-ui="sidebar-toggle-btn"]');
    expect(DEFAULT_SHELL_JS).toContain('pane.setAttribute("role", "region")');
  });

  it("9. R6 regressions: same-target drop focus handoff, Composer wrap at 320px, shared modal Tab trap & Settings scroll preservation", () => {
    const h = createSegmentedHarness();
    const { rails, bodyEl, makeEl } = h;
    rails.enable();
    const rail = makeEl("div");
    rail.className = "kind-switcher";
    rail.dataset.ui = "r6-same-drop-rail";
    rail.setAttribute("role", "radiogroup");
    rail.getBoundingClientRect = () => ({ left: 0, top: 0, width: 270, height: 33 });
    let focusedBtn: unknown = null;
    const makeBtn = (key: string, left: number, active: boolean) => {
      const b = makeEl("button");
      b.className = "kind-switcher-btn" + (active ? " active" : "");
      b.dataset.kind = key;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(active));
      b.offsetLeft = left;
      b.offsetTop = 3;
      b.offsetWidth = 84;
      b.offsetHeight = 27;
      b.tabIndex = active ? 0 : -1;
      b.focus = () => {
        focusedBtn = b;
      };
      rail.appendChild(b);
      return b;
    };
    const bFind = makeBtn("finding", 3, false);
    const bDec = makeBtn("decision", 91, false);
    const bProp = makeBtn("proposal", 179, true);
    bodyEl.appendChild(rail);
    rails.syncAll();

    // Drag from Finding back onto already-selected Proposal: no redundant click, focus hands off to Proposal
    focusedBtn = bFind;
    rail.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 41, pointerType: "mouse", buttons: 1, clientX: 25, clientY: 16 });
    rail.dispatchEvent({ type: "pointermove", pointerId: 41, pointerType: "mouse", buttons: 1, clientX: 215, clientY: 16 });
    rail.dispatchEvent({ type: "pointerup", button: 0, pointerId: 41, pointerType: "mouse", clientX: 215, clientY: 16 });
    expect(bProp.clickCount).toBe(0);
    expect(focusedBtn).toBe(bProp);
    rails.disable();

    // Composer .kind-switcher wraps within footer width
    const cssRules = parseCssRules(DEFAULT_SHELL_CSS);
    const kindSw = resolveComputedStyles(cssRules, [{ tag: "div", classes: ["kind-switcher"] }], {
      viewportWidth: 320,
      viewportHeight: 568,
      reducedMotion: false,
    });
    expect(kindSw["flex-wrap"]).toBe("wrap");
    expect(kindSw["max-width"]).toBe("100%");

    // Shared modal modality, Settings scroll restoration + reveal, and Object filter transition finally drain
    expect(DEFAULT_SHELL_JS).toContain("preservedSettingsScrollTop");
    expect(DEFAULT_SHELL_JS).toContain('nextFocusEl.scrollIntoView({ block: "nearest", inline: "nearest" })');
    expect(DEFAULT_SHELL_JS).toContain("syncBackgroundModalInert(true)");
    expect(DEFAULT_SHELL_JS).toContain("syncBackgroundModalInert(false)");
    expect(DEFAULT_SHELL_JS).toContain('document.querySelector("#meru-modal-layer .modal-panel")');
    expect(DEFAULT_SHELL_JS).toContain("const loadRes = await loadObjectEntries(targetRef, true, { clearOnFailure: true });");
  });
});
