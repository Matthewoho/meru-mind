import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_JS_SOURCE,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  LocalMindSurface,
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";
import { SqliteDb } from "../src/adapters/sqlite-db.js";
import { ObjectEngine } from "../src/engine/objects.js";
import { SeaEngine } from "../src/engine/sea.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rmTreeForce(target: string): void {
  if (!fs.existsSync(target)) return;
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

async function runCli(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.MERU_MIND_URL;
  delete cleanEnv.MERU_MIND_TOKEN;
  delete cleanEnv.MERU_MIND_HOME;
  delete cleanEnv.MERU_MIND_ORG_ID;
  delete cleanEnv.MERU_MIND_VIEWER_REALM_ID;
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", path.resolve("dist/cli.js"), ...args],
      { env: cleanEnv, maxBuffer: 8 * 1024 * 1024 },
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

function makeDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 8));
  }
}

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`Marker not found: ${marker}`);
  let searchFrom = start + marker.length;
  if (marker.endsWith("(")) {
    let pDepth = 1;
    for (let i = searchFrom; i < source.length; i += 1) {
      const ch = source[i]!;
      if (ch === "(") pDepth += 1;
      else if (ch === ")") {
        pDepth -= 1;
        if (pDepth === 0) {
          searchFrom = i + 1;
          break;
        }
      }
    }
  }
  const braceStart = source.indexOf("{", searchFrom);
  if (braceStart === -1) throw new Error(`Opening brace not found: ${marker}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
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
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inSingle && !inDouble && !inTemplate) {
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
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed block: ${marker}`);
}

interface ListenerEntry {
  fn: (ev?: unknown) => unknown;
  once: boolean;
}

interface FakeEl {
  tagName: string;
  id: string;
  className: string;
  classList: {
    add: (...cls: string[]) => void;
    remove: (...cls: string[]) => void;
    toggle: (cls: string, force?: boolean) => boolean;
    contains: (cls: string) => boolean;
  };
  type: string;
  role: string;
  title: string;
  value: string;
  checked: boolean;
  href: string;
  src: string;
  rel: string;
  target: string;
  placeholder: string;
  disabled: boolean;
  hidden: boolean;
  tabIndex: number;
  scrollTop: number;
  complete: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  childNodes: FakeEl[];
  children: FakeEl[];
  parentElement: FakeEl | null;
  listeners: Record<string, ListenerEntry[]>;
  _text: string;
  _rectHeight: number | null;
  _reflowCount: number;
  focusCalls: Array<{ opts?: { preventScroll?: boolean } }>;
  selectionCalls: Array<[number, number]>;
  scrollIntoViewCalls: Array<unknown>;
  textContent: string;
  readonly firstChild: FakeEl | null;
  readonly childElementCount: number;
  readonly isConnected: boolean;
  readonly offsetWidth: number;
  shadowRoot: FakeEl | null;
  enableMermaid?: boolean;
  theme?: string;
  source?: string;
  teardownCalled?: boolean;
  teardown?: () => void;
  _syncRulesPanel?: (expanded: boolean) => void;
  attachShadow: (opts?: unknown) => FakeEl;
  appendChild: (child: FakeEl) => FakeEl;
  removeChild: (child: FakeEl) => FakeEl;
  replaceChildren: (...nodes: FakeEl[]) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (
    ev: string,
    fn: (ev?: unknown) => unknown,
    opts?: { once?: boolean } | boolean,
  ) => void;
  dispatch: (ev: string, payload?: Record<string, unknown>) => void;
  click: () => void;
  focus: (opts?: { preventScroll?: boolean }) => void;
  setSelectionRange: (start: number, end: number) => void;
  scrollIntoView: (opts?: unknown) => void;
  getBoundingClientRect: () => {
    height: number;
    width: number;
    top: number;
    left: number;
    bottom: number;
    right: number;
  };
  closest: (sel: string) => FakeEl | null;
  contains: (target: FakeEl | null) => boolean;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
}

function createFakeDom(opts?: { cachedImages?: boolean }) {
  const toCamel = (k: string) =>
    k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

  const matchesToken = (el: FakeEl, token: string): boolean => {
    const attrRe = /\[([^=\]]+)(?:="([^"]*)")?\]/g;
    const attrs: Array<{ key: string; val?: string }> = [];
    const base = token.replace(attrRe, (_, k: string, v?: string) => {
      attrs.push({ key: k, val: v });
      return "";
    });
    if (base) {
      if (base.startsWith("#")) {
        if (el.id !== base.slice(1)) return false;
      } else {
        const dotParts = base.split(".");
        const tagPart = dotParts[0]!;
        const classes = dotParts.slice(1).filter(Boolean);
        if (
          tagPart &&
          tagPart !== "*" &&
          el.tagName.toLowerCase() !== tagPart.toLowerCase()
        ) {
          return false;
        }
        if (classes.length > 0) {
          const elClasses = el.className.split(/\s+/).filter(Boolean);
          for (const c of classes) {
            if (!elClasses.includes(c)) return false;
          }
        }
      }
    }
    for (const a of attrs) {
      const actual = a.key.startsWith("data-")
        ? (el.dataset[toCamel(a.key.slice(5))] ?? el.attrs[a.key])
        : el.attrs[a.key];
      if (a.val !== undefined) {
        if (actual !== a.val) return false;
      } else if (actual === undefined) {
        return false;
      }
    }
    return true;
  };

  const matchesSelector = (el: FakeEl, sel: string): boolean => {
    const alts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    for (const alt of alts) {
      const parts = alt.split(/\s+/).filter(Boolean);
      if (parts.length === 0) continue;
      if (!matchesToken(el, parts[parts.length - 1]!)) continue;
      let cur = el.parentElement;
      let allMatched = true;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        let matched = false;
        while (cur) {
          if (matchesToken(cur, parts[i]!)) {
            matched = true;
            cur = cur.parentElement;
            break;
          }
          cur = cur.parentElement;
        }
        if (!matched) {
          allMatched = false;
          break;
        }
      }
      if (allMatched) return true;
    }
    return false;
  };

  const bodyRef: { current: FakeEl | null } = { current: null };
  const docRef: {
    activeElement: FakeEl | null;
  } = { activeElement: null };

  const makeEl = (tag: string): FakeEl => {
    let imgSrc = "";
    const el: FakeEl = {
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      classList: {
        add(...cls: string[]) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const c of cls) if (c) set.add(c);
          el.className = [...set].join(" ");
        },
        remove(...cls: string[]) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          el.className = [...set].join(" ");
        },
        toggle(cls: string, force?: boolean) {
          const set = new Set(el.className.split(/\s+/).filter(Boolean));
          const has = set.has(cls);
          const next = force !== undefined ? Boolean(force) : !has;
          if (next) set.add(cls);
          else set.delete(cls);
          el.className = [...set].join(" ");
          return next;
        },
        contains(cls: string) {
          return el.className.split(/\s+/).filter(Boolean).includes(cls);
        },
      },
      type: "",
      role: "",
      title: "",
      value: "",
      checked: false,
      href: "",
      get src(): string {
        return imgSrc;
      },
      set src(v: string) {
        imgSrc = String(v ?? "");
        if (this.tagName === "IMG" && opts?.cachedImages) {
          this.complete = true;
        }
      },
      rel: "",
      target: "",
      placeholder: "",
      disabled: false,
      hidden: false,
      tabIndex: 0,
      scrollTop: 0,
      complete: false,
      selectionStart: null,
      selectionEnd: null,
      style: {},
      dataset: {},
      attrs: {},
      childNodes: [],
      get children(): FakeEl[] {
        return this.childNodes;
      },
      parentElement: null,
      listeners: {},
      _text: "",
      _rectHeight: null,
      _reflowCount: 0,
      focusCalls: [],
      selectionCalls: [],
      scrollIntoViewCalls: [],
      get textContent(): string {
        if (this.childNodes.length === 0) return this._text;
        return this._text + this.childNodes.map((c) => c.textContent).join("");
      },
      set textContent(v: string) {
        this._text = String(v ?? "");
        for (const c of this.childNodes) c.parentElement = null;
        this.childNodes = [];
      },
      get firstChild(): FakeEl | null {
        return this.childNodes[0] ?? null;
      },
      get childElementCount(): number {
        return this.childNodes.length;
      },
      get isConnected(): boolean {
        let cur: FakeEl | null = this;
        while (cur) {
          if (cur === bodyRef.current) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      get offsetWidth(): number {
        this._reflowCount += 1;
        return 640;
      },
      shadowRoot: null,
      attachShadow() {
        const sr = makeEl("#shadow-root");
        this.shadowRoot = sr;
        return sr;
      },
      appendChild(child: FakeEl): FakeEl {
        if (child.parentElement) {
          child.parentElement.removeChild(child);
        }
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
      },
      removeChild(child: FakeEl): FakeEl {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentElement = null;
        }
        return child;
      },
      replaceChildren(...nodes: FakeEl[]) {
        for (const c of this.childNodes) c.parentElement = null;
        this.childNodes = [];
        this._text = "";
        for (const n of nodes) this.appendChild(n);
      },
      setAttribute(k: string, v: string) {
        const val = String(v);
        this.attrs[k] = val;
        if (k === "id") this.id = val;
        else if (k === "class") this.className = val;
        else if (k === "href") this.href = val;
        else if (k === "src") this.src = val;
        else if (k.startsWith("data-")) {
          this.dataset[toCamel(k.slice(5))] = val;
        }
      },
      getAttribute(k: string) {
        if (Object.prototype.hasOwnProperty.call(this.attrs, k)) {
          return this.attrs[k]!;
        }
        if (k.startsWith("data-")) {
          const camel = toCamel(k.slice(5));
          if (camel in this.dataset) return this.dataset[camel]!;
        }
        return null;
      },
      removeAttribute(k: string) {
        delete this.attrs[k];
        if (k === "src") this.src = "";
        if (k === "href") this.href = "";
      },
      addEventListener(
        ev: string,
        fn: (ev?: unknown) => unknown,
        lOpts?: { once?: boolean } | boolean,
      ) {
        if (!this.listeners[ev]) this.listeners[ev] = [];
        const once = typeof lOpts === "object" && lOpts !== null ? Boolean(lOpts.once) : false;
        this.listeners[ev]!.push({ fn, once });
      },
      dispatch(ev: string, payload?: Record<string, unknown>) {
        const entries = (this.listeners[ev] ?? []).slice();
        for (const entry of entries) {
          if (entry.once) {
            const arr = this.listeners[ev];
            if (arr) {
              const i = arr.indexOf(entry);
              if (i >= 0) arr.splice(i, 1);
            }
          }
          entry.fn({
            currentTarget: this,
            target: this,
            preventDefault() {},
            stopPropagation() {},
            ...(payload ?? {}),
          });
        }
      },
      click() {
        this.dispatch("click");
      },
      focus(fOpts?: { preventScroll?: boolean }) {
        this.focusCalls.push({ opts: fOpts });
        docRef.activeElement = this;
        // Simulate real browser scroll jump when preventScroll is NOT true
        if (!fOpts?.preventScroll) {
          const scroller = this.closest(".workspace-scroll");
          if (scroller) scroller.scrollTop = 0;
        }
      },
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionCalls.push([start, end]);
      },
      scrollIntoView(sOpts?: unknown) {
        this.scrollIntoViewCalls.push(sOpts);
      },
      getBoundingClientRect() {
        const parsedMin = parseInt(this.style.minHeight || "0", 10) || 0;
        const h =
          this._rectHeight !== null
            ? Math.max(this._rectHeight, parsedMin)
            : Math.max(parsedMin, this.childNodes.length > 0 ? 280 : 0);
        return { height: h, width: 640, top: 0, left: 0, bottom: h, right: 640 };
      },
      closest(sel: string): FakeEl | null {
        let cur: FakeEl | null = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(target: FakeEl | null): boolean {
        let cur: FakeEl | null = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelector(sel: string): FakeEl | null {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string): FakeEl[] {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const c of node.childNodes || []) {
            if (!c || !c.dataset) continue;
            if (matchesSelector(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    if (tag.toLowerCase() === "meru-markdown") {
      el.teardownCalled = false;
      el.teardown = () => {
        el.teardownCalled = true;
      };
    }
    return el;
  };

  const body = makeEl("body");
  bodyRef.current = body;
  const documentElement = makeEl("html");
  documentElement.dataset.theme = "light";

  const doc = {
    body,
    documentElement,
    get activeElement() {
      return docRef.activeElement;
    },
    set activeElement(v: FakeEl | null) {
      docRef.activeElement = v;
    },
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl("#fragment"),
    createTextNode: (text: string) => {
      const n = makeEl("#text");
      n._text = String(text ?? "");
      return n;
    },
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    contains: (node: FakeEl | null) => {
      if (!node) return false;
      let cur: FakeEl | null = node;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentElement;
      }
      return false;
    },
  };
  return { doc, body, makeEl };
}

function makeIconsProxy(makeEl: (tag: string) => FakeEl) {
  return new Proxy(
    {},
    {
      get: () => () => makeEl("svg"),
    },
  );
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmTreeForce(tempDirs.pop()!);
  }
});

describe("v0.9.3 — Studio Anti-Flash Scoped Transitions, Safe Reader Return & Craft Polish", () => {
  it("Gate 1: Version 0.9.8 parity, hard budgets (Schema v18, 0-diff policy.ts vs HEAD, MCP 7 tools <= 6000 & stdio/HTTP equality, TOP_LEVEL_HELP <= 30, SKILL.md 25), ui-assets sync & OSS hygiene", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    const pkg = JSON.parse(
      fs.readFileSync(path.resolve("package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe("0.9.8");
    expect(MERU_MIND_VERSION).toBe("0.9.8");
    expect(fs.readFileSync(path.resolve("src/version.ts"), "utf8")).toContain(
      'return "0.9.8"',
    );

    for (const rel of [
      "deploy/docker-compose.yml",
      "deploy/docker-compose.oidc-pocketid.yml",
      "deploy/docker-compose.oidc-dex.yml",
      "docs/deployment-and-frontend.md",
    ]) {
      const txt = fs.readFileSync(path.resolve(rel), "utf8");
      expect(txt).toContain(
        "ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.8}",
      );
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.5");
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.2");
    }

    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## [0.9.8] - 2026-12-16");
    expect(changelog).toContain("## [0.9.7] - 2026-12-15");
    expect(changelog).toContain("## [0.9.6] - 2026-12-14");
    expect(changelog).toContain("## [0.9.5] - 2026-12-11");
    expect(changelog).toContain("## [0.9.4] - 2026-12-10");
    expect(changelog).toContain("## [0.9.3] - 2026-12-10");
    expect(changelog).toContain("## [0.9.2] - 2026-12-09");
    expect(changelog.indexOf("## [0.9.3] - 2026-12-10")).toBeLessThan(
      changelog.indexOf("## [0.9.2] - 2026-12-09"),
    );
    expect(changelog).toContain(".meru-loading-delayed");
    expect(changelog).toContain("closeReaderToList");
    expect(changelog).toContain("--meru-surface-active");

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
    expect(readme).toContain("- **`v0.9.2`**:");
    expect(readme).toContain("- **`v0.9.3`**:");
    expect(readme).toContain("- **`v0.9.4`**:");
    expect(readme).toContain("- **`v0.9.5`**:");
    expect(readme).toContain("- **`v0.9.6`**:");
    expect(readme).toContain("- **`v0.9.7`**:");
    expect(readme).toContain("- **`v0.9.8`**:");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("已知局限（`v0.9.8`）");
    expect(readmeZh).toContain("已交付能力演进（`v0.2.0` → `v0.9.8`）");
    expect(readmeZh).toContain("- **`v0.9.2`**：");
    expect(readmeZh).toContain("- **`v0.9.3`**：");
    expect(readmeZh).toContain("- **`v0.9.4`**：");
    expect(readmeZh).toContain("- **`v0.9.5`**：");
    expect(readmeZh).toContain("- **`v0.9.6`**：");
    expect(readmeZh).toContain("- **`v0.9.7`**：");
    expect(readmeZh).toContain("- **`v0.9.8`**：");

    const threatModel = fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8");
    expect(threatModel).toContain("(`v0.9.3`)");
    expect(threatModel).toContain("(`v0.9.2`)");

    const architecture = fs.readFileSync(path.resolve("ARCHITECTURE.md"), "utf8");
    expect(architecture).toContain("`v0.9.3`");
    expect(architecture).toContain("`v0.9.2`");

    // Live server /v1/health + Schema v18 (33 core tables / 38 core indexes / 0 sqlite_stat%)
    const homeDir = makeTempDir("meru-v093-gate1-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const healthRes = await fetch(`${srv.url}/v1/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      version: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.version).toBe("0.9.8");

    const dbCheck = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const schemaRow = dbCheck
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = dbCheck
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const coreIndexes = dbCheck
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const statTables = dbCheck
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all();
      expect(schemaRow.v).toBe(18);
      expect(coreTables).toHaveLength(33);
      expect(coreIndexes).toHaveLength(38);
      expect(statTables).toHaveLength(0);
    } finally {
      dbCheck.close();
    }

    // src/policy.ts 0-byte diff vs HEAD
    const { stdout: policyDiffHead } = await execFileAsync("git", [
      "diff",
      "HEAD",
      "--",
      "src/policy.ts",
    ]);
    expect(policyDiffHead).toBe("");

    // CLI --version, TOP_LEVEL_HELP <= 30 lines, SKILL.md === 25 lines
    const cliVer = await runCli(["--version"]);
    expect(cliVer.exitCode).toBe(0);
    expect(cliVer.stdout.trim()).toContain("0.9.8");

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const liveHelp = await runCli(["--help"]);
    expect(liveHelp.exitCode).toBe(0);
    expect(liveHelp.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n");
    expect(skillLines).toHaveLength(25);

    // MCP strictly 7 tools (4355 <= 6000 chars) + stdio/HTTP deep equality
    const mcpHome = makeTempDir("meru-v093-mcp-eq-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "v093-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v093-stdio", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const surface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: null,
        orgId: srv.orgId,
        actor: { id: "v093-agent", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(surface);
    const [rt1, rt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(rt1);
    const httpClient = new Client({ name: "v093-http", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();
    await surface.close();

    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools).toEqual(httpTools);
    expect(JSON.stringify(localTools).length).toBe(4355);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    // generate-ui-assets --check & check-oss.mjs
    const { stdout: uiSyncOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiSyncOut).toContain("in sync");

    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
    expect(ossOut).toContain("0 issues");

    // Studio JS/CSS hygiene checks
    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toContain("allow-same-origin");
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_CSS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(
      () => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, "")),
    ).not.toThrow();
  });

  it("Gate 2: CSS Craft & Motion Contracts — tokens, 120ms delayed loading, overlays, dark HTML stage, overflow-x, desktop scrollbar-gutter, :active, 17 :focus-visible & reduced-motion", () => {
    const rawCss = fs.readFileSync(
      path.resolve("src/ui/shell/styles.css"),
      "utf8",
    );
    expect(DEFAULT_SHELL_CSS).toBe(rawCss);

    // 2a. --meru-surface-active defined in both Light (:root) and Dark (html[data-theme="dark"])
    const rootBlock = extractBlock(rawCss, ":root");
    const darkBlock = extractBlock(rawCss, 'html[data-theme="dark"]');
    expect(rootBlock).toMatch(/--meru-surface-active:\s*rgba\(/);
    expect(darkBlock).toMatch(/--meru-surface-active:\s*rgba\(/);

    // 2b. Zero undefined --meru-* tokens referenced anywhere in styles.css
    const definedTokens = new Set(
      Array.from(rawCss.matchAll(/(--meru-[a-z0-9-]+)\s*:/g)).map((m) => m[1]!),
    );
    const usedTokens = new Set(
      Array.from(rawCss.matchAll(/var\(\s*(--meru-[a-z0-9-]+)/g)).map((m) => m[1]!),
    );
    const undefinedTokens = Array.from(usedTokens).filter((t) => !definedTokens.has(t));
    expect(undefinedTokens).toEqual([]);

    // 2c. 120ms delayed loading + step-end reduced-motion override
    expect(rawCss).toMatch(/@keyframes\s+meruDelayedReveal\s*\{/);
    expect(rawCss).toMatch(
      /\.meru-loading-delayed\s*\{\s*animation:\s*meruDelayedReveal\s+140ms\s+ease\s+120ms\s+both;\s*\}/,
    );

    // 2d. Modal, popover, and image enter classes
    expect(rawCss).toMatch(/@keyframes\s+meruBackdropEnter\s*\{/);
    expect(rawCss).toMatch(/@keyframes\s+meruModalEnter\s*\{/);
    expect(rawCss).toMatch(/@keyframes\s+meruPopoverEnter\s*\{/);
    expect(rawCss).toMatch(/\.meru-backdrop-enter\s*\{\s*animation:\s*meruBackdropEnter\s+130ms\s+ease-out;\s*\}/);
    expect(rawCss).toMatch(/\.meru-modal-enter\s*\{\s*animation:\s*meruModalEnter\s+160ms\s+/);
    expect(rawCss).toMatch(/\.meru-popover-enter\s*\{\s*animation:\s*meruPopoverEnter\s+130ms\s+/);
    expect(rawCss).toMatch(/\.attachment-preview-img\s*\{[^}]*transition:\s*opacity\s+150ms\s+ease-out;/s);
    expect(rawCss).toMatch(/\.attachment-preview-img\.is-loading-img\s*\{\s*opacity:\s*0;\s*\}/);

    // 2e. HTML stage & iframe preload background uses var(--meru-surface) (no #ffffff white flash in dark mode)
    const htmlStageBlock = extractBlock(rawCss, ".attachment-stage-html {");
    expect(htmlStageBlock).toContain("background: var(--meru-surface);");
    expect(htmlStageBlock).not.toContain("#ffffff");
    const htmlIframeBlock = extractBlock(rawCss, ".attachment-html-iframe {");
    expect(htmlIframeBlock).toContain("background: var(--meru-surface);");
    expect(htmlIframeBlock).not.toContain("#ffffff");

    // 2f. .workspace-scroll overflow-x: hidden & desktop scrollbar-gutter expansion (exact 2 rules)
    const wsScrollBlock = extractBlock(rawCss, ".workspace-scroll {");
    expect(wsScrollBlock).toContain("overflow-x: hidden;");
    expect(wsScrollBlock).toContain("overflow-y: auto;");

    expect(rawCss).toMatch(
      /@media\s*\(\s*width\s*>\s*780px\s*\)\s*\{\s*\.workspace-scroll\s*\{\s*scrollbar-gutter:\s*stable;\s*\}\s*\}/,
    );
    expect(rawCss).toMatch(
      /@media\s*\(\s*width\s*>\s*780px\s*\)\s*\{\s*\.reader-scroll,\s*\.modal-body,\s*\.attachment-stage-markdown\s*\{\s*scrollbar-gutter:\s*stable;\s*\}\s*\}/,
    );
    expect(rawCss.match(/scrollbar-gutter\s*:/g) ?? []).toHaveLength(2);
    for (const forbidden of [
      ".sidebar-scroll",
      ".presence-scroll",
      ".inspector-scroll",
      ".picker-option-list",
    ]) {
      const re = new RegExp(
        `${forbidden.replace(".", "\\.")}[^{]*\\{[^}]*scrollbar-gutter`,
        "s",
      );
      expect(rawCss).not.toMatch(re);
    }

    // 2g. Tactile :active feedback across buttons & pills
    for (const activeSel of [
      ".small-btn:not(:disabled):active",
      ".meru-icon-btn:not(:disabled):active",
      ".kind-filter-btn:not(:disabled):active",
      ".signal-pill:not(:disabled):active",
      ".meru-btn:not(.primary):not(:disabled):active",
      ".meru-btn.primary:not(:disabled):active",
      ".meru-btn.secondary:not(:disabled):active",
      '.load-more-pill:not(:disabled):not([aria-disabled="true"]):active',
      ".search-pill-btn:not(:disabled):active",
      ".attachment-chip:not(:disabled):not(.is-loading):active",
    ]) {
      expect(rawCss, `missing :active selector ${activeSel}`).toContain(activeSel);
    }

    // 2h. All 17 newly covered :focus-visible selectors
    const focusVisibleSelectors = [
      ".presence-collapse-btn:focus-visible",
      ".reader-back-btn:focus-visible",
      ".prop-value-btn:focus-visible",
      ".rail-ref-chip:focus-visible",
      ".chain-node:focus-visible",
      ".popover-sibling-row:focus-visible",
      ".popover-session-realm:focus-visible",
      ".menu-item:focus-visible",
      ".search-promote-btn:focus-visible",
      ".canvas-search-query-chip:focus-visible",
      ".canvas-search-entity-chip:focus-visible",
      ".settings-nav-btn:focus-visible",
      ".object-mention-main:focus-visible",
      ".unfiled-row-body-btn:focus-visible",
      ".actor-context-chip:focus-visible",
      ".actor-trail-row.is-clickable:focus-visible",
      ".actor-history-chip:focus-visible",
    ];
    expect(focusVisibleSelectors).toHaveLength(17);
    for (const sel of focusVisibleSelectors) {
      expect(rawCss, `missing :focus-visible selector ${sel}`).toContain(sel);
    }

    // 2i. Complete @media (prefers-reduced-motion: reduce) coverage
    const reducedBlock = extractBlock(rawCss, "@media (prefers-reduced-motion: reduce)");
    for (const reducedTarget of [
      ".meru-panel-enter",
      ".meru-backdrop-enter",
      ".meru-modal-enter",
      ".meru-popover-enter",
      ".meru-toast",
      ".reader-canvas",
      ".profile-switch-thumb",
      ".attachment-preview-img",
      ".rules-whisper-chev",
      ".rules-whisper-chev > svg",
    ]) {
      expect(reducedBlock, `missing reduced-motion selector ${reducedTarget}`).toContain(
        reducedTarget,
      );
    }
    expect(reducedBlock).toMatch(
      /\.meru-loading-delayed\s*\{\s*animation:\s*meruDelayedReveal\s+1ms\s+step-end\s+120ms\s+both\s*!important;\s*\}/,
    );
  });

  it("Gate 3a: Realm Entries — original-DOM anti-flash, slot min-height hold, 120ms delayed loading, out-of-order races (finding->decision->proposal & ABA finding->decision->finding), Load More/history/search interleaving & WS/503 immunity", async () => {
    const { doc, body, makeEl } = createFakeDom();
    const wsScroll = makeEl("div");
    wsScroll.className = "workspace-scroll";
    body.appendChild(wsScroll);

    let fullRenderCalls = 0;
    let lsHandler: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      total: 0,
      nextCursor: null,
    });
    let searchHandler: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      highlights: {},
      nextCursor: null,
    });
    const lsCalls: Array<Record<string, unknown>> = [];
    const searchCalls: Array<Record<string, unknown>> = [];

    const vmState: Record<string, unknown> = {
      activeRealmPath: "/eng",
      activeTab: "entries",
      navEpoch: 1,
      serverChangeGen: 10,
      realmSyncedChangeGen: 10,
      entriesReqSeq: 0,
      entryKindFilter: "all",
      entrySearchFilter: "",
      showLedgerHistory: false,
      realmEntries: [
        { id: "rec_init_f", kind: "finding", status: "active", title: "Initial Finding", realmPath: "/eng" },
        { id: "rec_init_d", kind: "decision", status: "active", title: "Initial Decision", realmPath: "/eng" },
      ],
      realmEntriesLoadedKind: "all",
      realmEntriesLoadedHistory: false,
      realmEntriesLoading: false,
      realmEntriesRevalidating: false,
      realmEntriesError: null,
      realmEntriesTotal: 2,
      realmEntriesCursor: "cur_init",
      realmEntriesHasMore: true,
      realmEntriesDesiredCount: 25,
      realmEntriesLoadingMore: false,
      realmEntriesLoadMoreSeq: 0,
      selectedObject: null,
      actorActivity: null,
      openEntry: null,
      canvasSearch: { active: false, q: "" },
      realmSearch: {
        seq: 0,
        status: "idle",
        error: null,
        items: [],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        executedQuery: "",
        executedSignature: "",
        syncedChangeGen: -1,
        targetKey: null,
        abortController: null,
      },
    };

    let clearListWrapCalls = 0;
    let trackedListWrap: FakeEl | null = null;
    const clearEl = (el: FakeEl) => {
      if (el === trackedListWrap) clearListWrapCalls += 1;
      while (el.firstChild) el.removeChild(el.firstChild);
    };

    const vmSandbox: Record<string, unknown> = {
      document: doc,
      window: { location: { origin: "http://127.0.0.1:3800" } },
      state: vmState,
      AbortController,
      setTimeout,
      clearTimeout,
      activeRealmSearchUpdater: null,
      realmSearchDebounceTimer: null,
      client: {
        ls: (params: Record<string, unknown>) => {
          lsCalls.push({ ...params });
          return lsHandler(params);
        },
        search: (params: Record<string, unknown>) => {
          searchCalls.push({ ...params });
          return searchHandler(params);
        },
      },
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
        const b = makeEl("button");
        b.type = "button";
        b.className = cls;
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      isImeComposingEvent: () => false,
      meetsAutoSearchMinQuery: (q: string) => String(q || "").trim().length >= 2,
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.dataset.entryId = item.id;
        row.textContent = item.title || item.id;
        return row;
      },
      buildRealmPeersStrip: () => null,
      buildRulesWhisperBanner: () => null,
      clearEl,
      fmtNum: (n: number) => String(n),
      render: () => {
        fullRenderCalls += 1;
      },
      openWriteModal: () => {},
      showToast: () => {},
      selectRealm: async () => {},
      syncRealmTabBadge: () => {},
    };

    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isSearchServerStale("),
        extractBlock(DEFAULT_SHELL_JS, "function buildRealmSearchSignature("),
        extractBlock(DEFAULT_SHELL_JS, "function isRealmSearchStale("),
        extractBlock(DEFAULT_SHELL_JS, "function cancelPendingRealmSearchTimer("),
        extractBlock(DEFAULT_SHELL_JS, "function abortInFlightRealmSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function resetRealmSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function scheduleRealmSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function runRealmEntriesSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
        extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
      ].join("\n\n"),
      vmSandbox,
    );

    const buildEntriesFn = vmSandbox.buildEntriesSection as (
      rules: unknown[],
      rc: Record<string, unknown>,
    ) => FakeEl;
    const getVisibleFn = vmSandbox.getVisibleListEntries as () => Array<{ id: string }>;
    const scheduleRealmSearchFn = vmSandbox.scheduleRealmSearch as (
      opts?: Record<string, unknown>,
    ) => void;

    // Initial load without prior content MUST NOT add .meru-loading-delayed
    vmState.realmEntriesLoading = true;
    vmState.realmEntries = [];
    const initLoadingSec = buildEntriesFn([], { directEntries: 2, subtreeConclusions: 2 });
    const initLoadingNode = initLoadingSec.querySelector('[data-ui="realm-entries-loading"]');
    expect(initLoadingNode).not.toBeNull();
    expect(initLoadingNode!.classList.contains("meru-loading-delayed")).toBe(false);

    // Mount populated section in .workspace-scroll
    vmState.realmEntriesLoading = false;
    vmState.realmEntries = [
      { id: "rec_init_f", kind: "finding", status: "active", title: "Initial Finding", realmPath: "/eng" },
      { id: "rec_init_d", kind: "decision", status: "active", title: "Initial Decision", realmPath: "/eng" },
    ];
    const sec = buildEntriesFn([], { directEntries: 2, subtreeConclusions: 2 });
    wsScroll.appendChild(sec);
    const listWrap = sec.childNodes[sec.childNodes.length - 1]!;
    listWrap._rectHeight = 320;
    trackedListWrap = listWrap;

    const btnAll = sec.querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="all"]')!;
    const btnFinding = sec.querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="finding"]')!;
    const btnDecision = sec.querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="decision"]')!;
    const btnProposal = sec.querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="proposal"]')!;
    const histCb = sec.querySelector('[data-ui="entries-history-toggle"]')!;

    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(2);
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_init_f", "rec_init_d"]);

    // 1. Out-of-order race #1: finding -> decision -> proposal
    const defFinding1 = makeDeferred<unknown>();
    const defDecision1 = makeDeferred<unknown>();
    const defProposal1 = makeDeferred<unknown>();
    lsHandler = (p) => {
      if (p.kind === "finding") return defFinding1.promise;
      if (p.kind === "decision") return defDecision1.promise;
      return defProposal1.promise;
    };

    btnFinding.click();
    // Inspect ORIGINAL clicked section DOM immediately!
    expect(fullRenderCalls).toBe(0);
    expect(sec.querySelector('button[data-kind="finding"]')).toBe(btnFinding);
    expect(btnFinding.classList.contains("active")).toBe(true);
    expect(btnFinding.getAttribute("aria-pressed")).toBe("true");
    expect(btnAll.classList.contains("active")).toBe(false);
    expect(btnAll.getAttribute("aria-pressed")).toBe("false");
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    expect(getVisibleFn()).toEqual([]);
    expect(listWrap.style.minHeight).toBe("320px");
    expect(listWrap.getAttribute("aria-busy")).toBe("true");
    const delayedLoadEl = sec.querySelector('[data-ui="realm-entries-loading"]')!;
    expect(delayedLoadEl).not.toBeNull();
    expect(delayedLoadEl.classList.contains("meru-loading-delayed")).toBe(true);

    // Interrupt with decision, then proposal
    btnDecision.click();
    expect(btnDecision.classList.contains("active")).toBe(true);
    expect(btnFinding.classList.contains("active")).toBe(false);
    expect(listWrap.style.minHeight).toBe("320px");

    btnProposal.click();
    expect(btnProposal.classList.contains("active")).toBe(true);
    expect(btnDecision.classList.contains("active")).toBe(false);
    expect(listWrap.style.minHeight).toBe("320px");

    // Settle stale finding & decision BEFORE proposal
    defFinding1.resolve({
      items: [{ id: "rec_stale_f", kind: "finding", status: "active", title: "Stale F" }],
      totalMatched: 1,
      nextCursor: null,
    });
    defDecision1.resolve({
      items: [{ id: "rec_stale_d", kind: "decision", status: "active", title: "Stale D" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    // Neither stale response may release slot hold, clear aria-busy, or paint stale rows
    expect(listWrap.style.minHeight).toBe("320px");
    expect(listWrap.getAttribute("aria-busy")).toBe("true");
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    expect(getVisibleFn()).toEqual([]);

    // Settle winning proposal
    defProposal1.resolve({
      items: [{ id: "rec_win_p", kind: "proposal", status: "active", title: "Winning Proposal" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(fullRenderCalls).toBe(0);
    expect(listWrap.style.minHeight).toBe("");
    expect(listWrap.getAttribute("aria-busy")).toBeNull();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_win_p",
    ]);
    const enteredList1 = sec.querySelector(".entry-list")!;
    expect(enteredList1.classList.contains("meru-panel-enter")).toBe(true);
    expect(sec.querySelector('button[data-kind="proposal"]')).toBe(btnProposal);

    // 2. Out-of-order race #2 (ABA): finding (#A1) -> decision (#B) -> finding (#A2)
    const defA1 = makeDeferred<unknown>();
    const defB = makeDeferred<unknown>();
    const defA2 = makeDeferred<unknown>();
    let fCall = 0;
    lsHandler = (p) => {
      if (p.kind === "finding") {
        fCall += 1;
        return fCall === 1 ? defA1.promise : defA2.promise;
      }
      return defB.promise;
    };

    btnFinding.click();
    btnDecision.click();
    btnFinding.click();

    // Resolve stale #A1 (same kind "finding" as current filter, older reqSeq!)
    defA1.resolve({
      items: [{ id: "rec_aba_stale", kind: "finding", status: "active", title: "ABA Stale" }],
      totalMatched: 1,
      nextCursor: null,
    });
    defB.resolve({
      items: [{ id: "rec_aba_b", kind: "decision", status: "active", title: "ABA B" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(listWrap.getAttribute("aria-busy")).toBe("true");
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // Resolve latest #A2
    defA2.resolve({
      items: [{ id: "rec_aba_fresh", kind: "finding", status: "active", title: "ABA Fresh" }],
      totalMatched: 10,
      nextCursor: "cur_aba_2",
    });
    await flushMicrotasks();
    expect(listWrap.getAttribute("aria-busy")).toBeNull();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_aba_fresh",
    ]);
    expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(true);

    // 3. Load More interleaved with showLedgerHistory toggle, plus clean Load More (NO .meru-panel-enter)
    const defLoadMoreStale = makeDeferred<unknown>();
    const defHistToggle = makeDeferred<unknown>();
    lsHandler = (p) => {
      if (p.cursor) return defLoadMoreStale.promise;
      return defHistToggle.promise;
    };
    sec.querySelector('[data-ui="load-more-entries"]')!.click();
    expect(vmState.realmEntriesLoadingMore).toBe(true);

    // Toggle showLedgerHistory = true while Load More is in flight
    histCb.checked = true;
    histCb.dispatch("change");
    expect(vmState.showLedgerHistory).toBe(true);
    expect(vmState.realmEntriesLoadingMore).toBe(false);
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // Stale Load More resolves -> MUST NOT commit or disturb busy state
    defLoadMoreStale.resolve({
      items: [{ id: "rec_lm_stale", kind: "finding", status: "active", title: "LM Stale" }],
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(listWrap.getAttribute("aria-busy")).toBe("true");
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // History toggle resolves -> commits with .meru-panel-enter and sets realmEntriesLoadedHistory = true
    defHistToggle.resolve({
      items: [{ id: "rec_hist_1", kind: "finding", status: "superseded", title: "Hist 1" }],
      totalMatched: 5,
      nextCursor: "cur_hist_2",
    });
    await flushMicrotasks();
    expect(vmState.realmEntriesLoadedHistory).toBe(true);
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_hist_1",
    ]);
    expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(true);

    // Clean Load More MUST NOT play .meru-panel-enter
    lsHandler = async () => ({
      items: [{ id: "rec_hist_2", kind: "finding", status: "superseded", title: "Hist 2" }],
      totalMatched: 5,
      nextCursor: null,
    });
    sec.querySelector('[data-ui="load-more-entries"]')!.click();
    await flushMicrotasks();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_hist_1",
      "rec_hist_2",
    ]);
    expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);

    // 4. HTTP 503 error immediately releases hold & shows error + Retry without .meru-loading-delayed or .meru-panel-enter
    const defErr503 = makeDeferred<unknown>();
    lsHandler = () => defErr503.promise;
    btnDecision.click();
    expect(sec.querySelector('[data-ui="realm-entries-loading"]')!.classList.contains("meru-loading-delayed")).toBe(
      true,
    );
    defErr503.reject(new Error("HTTP 503"));
    await flushMicrotasks();
    expect(listWrap.style.minHeight).toBe("");
    expect(listWrap.getAttribute("aria-busy")).toBeNull();
    const errNode = sec.querySelector('[data-ui="realm-entries-error"]')!;
    expect(errNode).not.toBeNull();
    expect(errNode.classList.contains("meru-loading-delayed")).toBe(false);
    expect(errNode.classList.contains("meru-panel-enter")).toBe(false);
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // Click Retry -> loading MUST NOT be delayed, recovery MUST NOT animate
    const defRetry = makeDeferred<unknown>();
    lsHandler = () => defRetry.promise;
    sec.querySelector('[data-ui="realm-entries-retry"]')!.click();
    const retryLoadNode = sec.querySelector('[data-ui="realm-entries-loading"]')!;
    expect(retryLoadNode).not.toBeNull();
    expect(retryLoadNode.classList.contains("meru-loading-delayed")).toBe(false);
    defRetry.resolve({
      items: [{ id: "rec_retry_d", kind: "decision", status: "active", title: "Retry Dec" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_retry_d",
    ]);
    expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);

    // 5. WS redact / reset during 120ms pending transition immediately blocks stale commit
    const defBeforeWs = makeDeferred<unknown>();
    lsHandler = () => defBeforeWs.promise;
    btnAll.click();
    expect(sec.querySelector('[data-ui="realm-entries-loading"]')!.classList.contains("meru-loading-delayed")).toBe(
      true,
    );
    // Simulate WS redact/reset invalidation advancing navEpoch & serverChangeGen
    vmState.serverChangeGen = 11;
    vmState.navEpoch = 2;
    vmState.realmEntriesRevalidating = true;
    defBeforeWs.resolve({
      items: [{ id: "rec_redacted_late", kind: "finding", status: "active", title: "Redacted Late" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    // Late pre-WS response MUST NOT paint onto DOM!
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    expect(getVisibleFn()).toEqual([]);

    // Restore clean state on same section for inline search tests
    vmState.realmEntriesRevalidating = false;
    vmState.realmEntriesLoading = false;
    vmState.realmSyncedChangeGen = 11;
    vmState.realmEntries = [
      { id: "rec_base_1", kind: "finding", status: "active", title: "Base 1", realmPath: "/eng" },
    ];
    vmState.realmEntriesLoadedKind = "all";
    vmState.entryKindFilter = "all";

    // 6. Inline search: zero double-render per keystroke, || isStale preserved, visible channel ownership & background silence
    const searchInp = sec.querySelector('[data-ui="realm-entries-search-input"]')!;
    const defSearch1 = makeDeferred<unknown>();
    searchHandler = () => defSearch1.promise;

    clearListWrapCalls = 0;
    searchInp.value = "atlas";
    searchInp.dispatch("input");
    // Exactly ONE list repaint on keystroke (duplicate trailing renderEntriesList removed!)
    expect(clearListWrapCalls).toBe(1);
    expect(sec.querySelector('[data-ui="realm-search-loading"]')).not.toBeNull();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // While search is active, switch kind -> BOTH search & ls fire; ls settles first and MUST NOT hijack visible search channel
    const defLsBehindSearch = makeDeferred<unknown>();
    const defSearchAfterKind = makeDeferred<unknown>();
    lsHandler = () => defLsBehindSearch.promise;
    searchHandler = () => defSearchAfterKind.promise;
    btnDecision.click();
    defLsBehindSearch.resolve({
      items: [{ id: "rec_ls_hidden", kind: "decision", status: "active", title: "Hidden LS" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    // Search channel still owns the slot (loading, not overwritten by ls!)
    expect(sec.querySelector('[data-ui="realm-search-loading"]')).not.toBeNull();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    defSearchAfterKind.resolve({
      items: [{ id: "rec_search_win", kind: "decision", status: "active", title: "Atlas Decision", realmPath: "/eng" }],
      highlights: {},
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_search_win",
    ]);
    expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(true);

    // Verify || isStale signature mismatch hides old hits synchronously
    (vmState.realmSearch as { executedSignature: string }).executedSignature = "mismatched-sig";
    expect(getVisibleFn()).toEqual([]);

    // Verify background search refresh does NOT play .meru-panel-enter
    searchHandler = async () => ({
      items: [{ id: "rec_bg_search", kind: "decision", status: "active", title: "BG Search", realmPath: "/eng" }],
      highlights: {},
      nextCursor: null,
    });
    scheduleRealmSearchFn({ immediate: true, background: true });
    await flushMicrotasks();
    expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_bg_search",
    ]);
    expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);
    expect(fullRenderCalls).toBe(0);
  });

  it("Gate 3b: Object Stream — original-DOM anti-flash, <meru-markdown> Narrative Card identity preservation across kind/history/proposal clicks, races, reduced-motion jump & inline search", async () => {
    const { doc, body, makeEl } = createFakeDom();
    let fullRenderCalls = 0;
    let reducedMotion = false;
    const rafQueue: Array<() => void> = [];

    let lsHandler: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      totalMatched: 0,
      nextCursor: null,
    });
    let searchHandler: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      highlights: {},
      nextCursor: null,
    });

    const card = {
      id: "obj_gate3b",
      ref: "service:auth-api",
      kind: "service",
      name: "auth-api",
      realmPath: "/eng",
      scope: "Authentication gateway",
      state: "active",
      aliases: [],
      parents: [],
      children: [],
      rules: [],
      activeDecisions: { items: [], totalCount: 0 },
      recentProposals: {
        items: [{ id: "rec_p1", title: "Proposal 1", createdAt: "2026-12-09T00:00:00Z" }],
        totalCount: 1,
        olderCount: 2,
      },
      narrativeCard: {
        id: "card_1",
        narrativeMd: "# Auth Gateway\nStable narrative content.",
        settledBy: "alice",
        createdAt: "2026-12-09T00:00:00Z",
      },
      cardFreshness: { status: "fresh", summaryLine: null, reasons: [] },
      unfiledMentionsCount: 0,
    };

    const vmState: Record<string, unknown> = {
      activeRealmPath: "/eng",
      activeTab: "entries",
      navEpoch: 5,
      serverChangeGen: 20,
      objectSyncedChangeGen: 20,
      objectSyncedRef: "service:auth-api",
      objectEntriesReqSeq: 0,
      selectedObject: card,
      previousObject: null,
      openEntry: null,
      actorActivity: null,
      canvasSearch: { active: false, q: "" },
      objectRevalidating: false,
      objectLoadError: null,
      objectEntryKindFilter: "all",
      objectShowHistory: false,
      objectEntries: [
        { id: "rec_obj_f1", kind: "finding", status: "active", title: "Obj Finding 1" },
        { id: "rec_obj_d1", kind: "decision", status: "active", title: "Obj Decision 1" },
      ],
      objectEntriesLoadedKind: "all",
      objectEntriesLoadedHistory: false,
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectEntriesTotal: 2,
      objectEntriesCursor: "cur_obj_1",
      objectEntriesHasMore: true,
      objectEntriesDesiredCount: 25,
      objectEntriesLoadingMore: false,
      objectEntriesLoadMoreSeq: 0,
      objectStreamSearchQuery: "",
      objectStreamSearchOpen: true,
      objectStreamSearch: {
        seq: 0,
        status: "idle",
        error: null,
        items: [],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        executedQuery: "",
        executedSignature: "",
        syncedChangeGen: -1,
        targetKey: null,
        abortController: null,
      },
      objectRulesExpanded: false,
      objectPeersExpanded: false,
      objectMentionsExpanded: false,
      objectMentionsLoading: false,
      objectMentionsItems: [],
      objectDecisionsExpanded: false,
      objectStaleCardExpanded: false,
      objectStaleCardLoading: false,
      objectStaleCardHistoricMd: null,
      objectStaleCardHistoricCardId: null,
      navProgressActive: false,
    };

    let clearStreamWrapCalls = 0;
    let trackedStreamWrap: FakeEl | null = null;
    const clearEl = (el: FakeEl) => {
      if (el === trackedStreamWrap) clearStreamWrapCalls += 1;
      while (el.firstChild) el.removeChild(el.firstChild);
    };

    const vmSandbox: Record<string, unknown> = {
      document: doc,
      window: {
        location: { origin: "http://127.0.0.1:3800" },
        matchMedia: () => ({ matches: reducedMotion }),
      },
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      prefersReducedMotion: () => reducedMotion,
      state: vmState,
      AbortController,
      setTimeout,
      clearTimeout,
      activeObjectStreamSearchUpdater: null,
      objectStreamSearchDebounceTimer: null,
      activeObjectNarrativeMarkdownEl: null,
      client: {
        ls: (params: Record<string, unknown>) => lsHandler(params),
        search: (params: Record<string, unknown>) => searchHandler(params),
      },
      teardownObjectNarrativeMarkdown: () => {},
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
        const b = makeEl("button");
        b.type = "button";
        b.className = cls;
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      isImeComposingEvent: () => false,
      meetsAutoSearchMinQuery: (q: string) => String(q || "").trim().length >= 2,
      getObjectActivePeers: () => [],
      buildObjectSignalBarEl: () => null,
      buildObjectPeersDrawer: () => null,
      buildObjectBriefSummaryRow: (item: { title: string }) => {
        const r = makeEl("div");
        r.textContent = item.title;
        return r;
      },
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.dataset.entryId = item.id;
        row.textContent = item.title || item.id;
        return row;
      },
      clearEl,
      fmtNum: (n: number) => String(n),
      iconForObjectKind: () => makeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      formatRelativeTime: () => "today",
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      render: () => {
        fullRenderCalls += 1;
      },
      selectObjectByRef: async () => true,
      openEntryInCenter: async () => {},
      openWriteModal: () => {},
      openEditObjectModal: () => {},
      loadObjectMentions: async () => {},
      showToast: () => {},
    };

    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isSearchServerStale("),
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectStreamSearchSignature("),
        extractBlock(DEFAULT_SHELL_JS, "function isObjectStreamSearchStale("),
        extractBlock(DEFAULT_SHELL_JS, "function cancelPendingObjectStreamSearchTimer("),
        extractBlock(DEFAULT_SHELL_JS, "function abortInFlightObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function resetObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function scheduleObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function runObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadObjectEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      ].join("\n\n"),
      vmSandbox,
    );

    const buildObjectFn = vmSandbox.buildObjectPage as () => FakeEl;
    const getVisibleFn = vmSandbox.getVisibleListEntries as () => Array<{ id: string }>;

    const page = buildObjectFn();
    body.appendChild(page);

    const origNarrativeMd = page.querySelector('[data-ui="object-narrative-markdown"]')!;
    expect(origNarrativeMd).not.toBeNull();
    const streamWrap = page.querySelector('[data-ui="object-stream-wrap"]')!;
    streamWrap._rectHeight = 300;
    trackedStreamWrap = streamWrap;

    const btnFinding = page.querySelector('[data-ui="object-kind-filter-group"] button[data-kind="finding"]')!;
    const btnDecision = page.querySelector('[data-ui="object-kind-filter-group"] button[data-kind="decision"]')!;
    const btnProposal = page.querySelector('[data-ui="object-kind-filter-group"] button[data-kind="proposal"]')!;
    const histCb = page.querySelector('[data-ui="object-history-toggle"]')!;
    const viewProposalsBtn = page.querySelector('[data-ui="object-view-all-proposals-btn"]')!;
    const streamSec = page.querySelector('[data-section="object-record-stream"]')!;

    // 1. Out-of-order race: finding -> decision -> proposal (via View All Proposals button!)
    const defF = makeDeferred<unknown>();
    const defD = makeDeferred<unknown>();
    const defP = makeDeferred<unknown>();
    lsHandler = (p) => {
      if (p.kind === "finding") return defF.promise;
      if (p.kind === "decision") return defD.promise;
      return defP.promise;
    };

    btnFinding.click();
    expect(fullRenderCalls).toBe(0);
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origNarrativeMd);
    expect(streamWrap.style.minHeight).toBe("300px");
    expect(streamWrap.getAttribute("aria-busy")).toBe("true");
    expect(page.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    expect(getVisibleFn()).toEqual([]);
    expect(
      page.querySelector('[data-ui="object-stream-loading"]')!.classList.contains("meru-loading-delayed"),
    ).toBe(true);

    btnDecision.click();
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origNarrativeMd);

    // Click "View all proposals" -> normal motion schedules smooth scrollIntoView
    reducedMotion = false;
    viewProposalsBtn.click();
    while (rafQueue.length > 0) rafQueue.shift()!();
    expect(streamSec.scrollIntoViewCalls.at(-1)).toEqual({ behavior: "smooth", block: "start" });
    expect(btnProposal.classList.contains("active")).toBe(true);
    expect(btnProposal.getAttribute("aria-pressed")).toBe("true");
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origNarrativeMd);

    // Clicking "View all proposals" again under reduced motion uses behavior: "auto"
    reducedMotion = true;
    viewProposalsBtn.click();
    while (rafQueue.length > 0) rafQueue.shift()!();
    expect(streamSec.scrollIntoViewCalls.at(-1)).toEqual({ behavior: "auto", block: "start" });

    // Stale finding & decision settle first -> ignored
    defF.resolve({ items: [{ id: "rec_obj_stale_f", kind: "finding", status: "active", title: "Stale" }], totalMatched: 1, nextCursor: null });
    defD.resolve({ items: [{ id: "rec_obj_stale_d", kind: "decision", status: "active", title: "Stale" }], totalMatched: 1, nextCursor: null });
    await flushMicrotasks();
    expect(streamWrap.getAttribute("aria-busy")).toBe("true");
    expect(page.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // Proposal wins
    defP.resolve({
      items: [{ id: "rec_obj_win_p", kind: "proposal", status: "active", title: "Win Proposal" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(streamWrap.style.minHeight).toBe("");
    expect(streamWrap.getAttribute("aria-busy")).toBeNull();
    expect(page.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_obj_win_p",
    ]);
    expect(streamWrap.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(true);
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origNarrativeMd);

    // 2. History toggle preserves Narrative Card & updates objectEntriesLoadedHistory
    lsHandler = async () => ({
      items: [{ id: "rec_obj_hist_p", kind: "proposal", status: "superseded", title: "Hist Proposal" }],
      totalMatched: 1,
      nextCursor: null,
    });
    histCb.checked = true;
    histCb.dispatch("change");
    await flushMicrotasks();
    expect(vmState.objectEntriesLoadedHistory).toBe(true);
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origNarrativeMd);
    expect(streamWrap.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(true);

    // 3. Inline Object stream search: single repaint per keystroke + visible channel ownership + || isStale
    const objSearchInp = page.querySelector('[data-ui="object-stream-search-input"]')!;
    const defObjSearch = makeDeferred<unknown>();
    searchHandler = () => defObjSearch.promise;

    clearStreamWrapCalls = 0;
    objSearchInp.value = "gateway";
    objSearchInp.dispatch("input");
    expect(clearStreamWrapCalls).toBe(1);
    expect(page.querySelector('[data-ui="object-search-loading"]')).not.toBeNull();

    const defObjLsHidden = makeDeferred<unknown>();
    const defObjSearch2 = makeDeferred<unknown>();
    lsHandler = () => defObjLsHidden.promise;
    searchHandler = () => defObjSearch2.promise;
    btnDecision.click();
    defObjLsHidden.resolve({
      items: [{ id: "rec_obj_ls_bg", kind: "decision", status: "active", title: "BG LS" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(page.querySelector('[data-ui="object-search-loading"]')).not.toBeNull();

    defObjSearch2.resolve({
      items: [{ id: "rec_obj_search_win", kind: "decision", status: "active", title: "Gateway Dec" }],
      highlights: {},
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(page.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_obj_search_win",
    ]);
    expect(streamWrap.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(true);
    expect(page.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origNarrativeMd);
    expect(fullRenderCalls).toBe(0);
  });

  it("Gate 3c: Actor Activity & Objects Directory — original-DOM anti-flash, slot hold, delayed loading, Retry & zero full render", async () => {
    const { doc, body, makeEl } = createFakeDom();
    let fullRenderCalls = 0;

    // Part A: Actor Activity
    const actorPage = makeEl("main");
    actorPage.dataset.ui = "center-actor-page";
    actorPage.dataset.actorId = "bot-alpha";
    const histSec = makeEl("section");
    histSec.dataset.ui = "actor-history-section";
    actorPage.appendChild(histSec);
    body.appendChild(actorPage);

    let activityHandler: (actorId: string, opts: Record<string, unknown>) => Promise<unknown> =
      async () => ({
        actor: { id: "bot-alpha", displayName: "Bot Alpha", kind: "agent" },
        items: [],
        nextCursor: null,
      });

    const aa: Record<string, unknown> = {
      actorId: "bot-alpha",
      displayName: "Bot Alpha",
      actorKind: "agent",
      kindFilter: "all",
      syncedKind: "all",
      syncedChangeGen: 4,
      status: "done",
      revalidating: false,
      error: null,
      items: [
        {
          id: "rec_a1",
          kind: "finding",
          sourceType: "record",
          title: "Actor Finding 1",
          at: "2026-12-09T10:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: "cur_a1",
      hasMore: true,
      desiredCount: 30,
      syncDirty: false,
      syncInFlight: false,
      syncPromise: null,
      syncDebounceTimer: null,
      pendingFilterAnimate: false,
      pendingDelayedLoading: false,
    };

    const vmState: Record<string, unknown> = {
      serverChangeGen: 4,
      actorActivity: aa,
      openEntry: null,
      selectedObject: null,
      unfiledTriageOpen: false,
      canvasSearch: { active: false, q: "" },
    };

    const actorSandbox: Record<string, unknown> = {
      document: doc,
      CSS: { escape: (s: string) => s },
      state: vmState,
      ACTOR_ACTIVITY_PAGE_SIZE: 30,
      ACTOR_ACTIVITY_REFRESH_PAGE_SIZE: 50,
      ACTOR_ACTIVITY_DEEP_DEBOUNCE_MS: 0,
      actorFilterPointerDown: false,
      actorLiveDeferredWhilePressed: false,
      setTimeout,
      clearTimeout,
      client: {
        actors: {
          activity: (id: string, opts: Record<string, unknown>) => activityHandler(id, opts),
        },
      },
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      normalizeActorKey: (v: string) => String(v || "").trim().toLowerCase(),
      getActorLivePulses: () => [],
      populateActorHeaderIdentity: () => {},
      buildActorLiveSectionBody: () => makeEl("div"),
      captureActorLiveHostFocus: () => null,
      restoreActorLiveHostFocus: () => {},
      captureActorHistoryFocus: () => null,
      restoreActorHistoryFocus: () => {},
      getFilteredActorActivityItems: () => (aa.items as unknown[]) || [],
      formatActorDayBucketLabel: () => "Today",
      formatCompactActionTime: () => "10:00",
      formatStamp: (v: string) => v,
      formatHumanRealmPath: (p: string) => p,
      formatEntryDisplayTitle: (item: { title: string }) => item.title,
      statusMeta: () => ({ key: "active", label: "Active", notable: false }),
      buildAttachmentCountBadge: () => null,
      actorActivityItemsSignature: (items: Array<{ id: string }>) =>
        items.map((x) => x.id).join(","),
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      openEntryInCenter: async () => {},
      selectObjectByRef: async () => {},
      selectRealm: async () => {},
      render: () => {
        fullRenderCalls += 1;
      },
    };

    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isActorActivityActiveCenterView("),
        extractBlock(DEFAULT_SHELL_JS, "function commitActorActivityUiIfVisible("),
        extractBlock(DEFAULT_SHELL_JS, "function requestActorActivitySync("),
        extractBlock(DEFAULT_SHELL_JS, "function runActorActivitySync("),
        extractBlock(DEFAULT_SHELL_JS, "function populateActorHistorySection("),
        extractBlock(DEFAULT_SHELL_JS, "function hydrateActorActivityPageInPlace("),
      ].join("\n\n"),
      actorSandbox,
    );

    const populateHistFn = actorSandbox.populateActorHistorySection as (
      sec: FakeEl,
      a: Record<string, unknown>,
    ) => void;
    const hydrateInPlaceFn = actorSandbox.hydrateActorActivityPageInPlace as () => boolean;

    populateHistFn(histSec, aa);
    const histBody = histSec.querySelector('[data-ui="actor-history-body"]')!;
    histBody._rectHeight = 260;
    const btnDec = histSec.querySelector('[data-ui="actor-kind-filter"][data-kind-filter="decision"]')!;
    const btnFind = histSec.querySelector('[data-ui="actor-kind-filter"][data-kind-filter="finding"]')!;
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]')).toHaveLength(1);

    // Click decision filter -> in-place hold + delayed loading + zero full render
    const defActorDec = makeDeferred<unknown>();
    activityHandler = () => defActorDec.promise;
    btnDec.click();
    expect(fullRenderCalls).toBe(0);
    expect(histSec.querySelector('[data-ui="actor-kind-filter"][data-kind-filter="decision"]')).toBe(
      btnDec,
    );
    expect(btnDec.classList.contains("active")).toBe(true);
    expect(btnDec.getAttribute("aria-pressed")).toBe("true");
    expect(histBody.style.minHeight).toBe("260px");
    expect(histBody.getAttribute("aria-busy")).toBe("true");
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]')).toHaveLength(0);
    const actorLoading = histBody.querySelector('[data-ui="actor-history-loading"]')!;
    expect(actorLoading.classList.contains("meru-loading-delayed")).toBe(true);

    // Resolve -> releases hold, plays .meru-panel-enter ONCE
    defActorDec.resolve({
      actor: { id: "bot-alpha", displayName: "Bot Alpha", kind: "agent" },
      items: [
        {
          id: "rec_a_dec1",
          kind: "decision",
          sourceType: "record",
          title: "Actor Dec 1",
          at: "2026-12-09T11:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(histBody.style.minHeight).toBe("");
    expect(histBody.getAttribute("aria-busy")).toBeNull();
    expect(histBody.classList.contains("meru-panel-enter")).toBe(true);
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_a_dec1",
    ]);

    // Background hydrate / Load More MUST NOT replay .meru-panel-enter
    expect(hydrateInPlaceFn()).toBe(true);
    expect(histBody.classList.contains("meru-panel-enter")).toBe(false);

    // Error -> immediate error box; Retry has NO .meru-loading-delayed & NO .meru-panel-enter
    const defActorErr = makeDeferred<unknown>();
    activityHandler = () => defActorErr.promise;
    btnFind.click();
    defActorErr.reject(new Error("actor 503"));
    await flushMicrotasks();
    const actorErrBox = histBody.querySelector('[data-ui="actor-history-error"]')!;
    expect(actorErrBox).not.toBeNull();
    expect(histBody.classList.contains("meru-panel-enter")).toBe(false);

    const defActorRetry = makeDeferred<unknown>();
    activityHandler = () => defActorRetry.promise;
    actorErrBox.querySelector("button")!.click();
    expect(
      histBody.querySelector('[data-ui="actor-history-loading"]')!.classList.contains("meru-loading-delayed"),
    ).toBe(false);
    defActorRetry.resolve({
      actor: { id: "bot-alpha", displayName: "Bot Alpha", kind: "agent" },
      items: [
        {
          id: "rec_a_f_ok",
          kind: "finding",
          sourceType: "record",
          title: "Recovered Finding",
          at: "2026-12-09T12:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(histBody.classList.contains("meru-panel-enter")).toBe(false);
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_a_f_ok",
    ]);

    // Part B: Objects Directory synchronous tab switching + .meru-panel-enter + zero 120ms delay
    const objDirState: Record<string, unknown> = {
      activeRealmPath: "/eng",
      realmObjects: [
        { id: "o1", ref: "service:api", kind: "service", name: "api", scope: "API gateway", aliases: [] },
        { id: "o2", ref: "service:auth", kind: "service", name: "auth", scope: "Auth", aliases: [] },
        { id: "o3", ref: "project:core", kind: "project", name: "core", scope: "Core", aliases: [] },
        { id: "o4", ref: "project:ui", kind: "project", name: "ui", scope: "UI", aliases: [] },
      ],
      objectScopeCache: new Map(),
      objectAliasesCache: new Map(),
      objectKindFilter: "all",
      objectFilter: "",
    };
    const objDirSandbox: Record<string, unknown> = {
      document: doc,
      state: objDirState,
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      sortObjectKindGroups: <T extends { kind: string }>(arr: T[]) =>
        arr.slice().sort((a, b) => a.kind.localeCompare(b.kind)),
      iconForObjectKind: () => makeEl("svg"),
      objectKindLabel: (k: string) => k,
      fmtNum: (n: number) => String(n),
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void) => {
        const b = makeEl("button");
        b.type = "button";
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      openCreateObjectModal: () => {},
      selectObjectByRef: () => {},
      isObjectInactive: () => false,
      objectStateLabel: (s: string) => s,
      render: () => {
        fullRenderCalls += 1;
      },
    };
    vm.runInNewContext(
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectsSection("),
      objDirSandbox,
    );
    const objSec = (objDirSandbox.buildObjectsSection as () => FakeEl)();
    const objGroups = objSec.querySelector('[data-ui="objects-directory-groups"]')!;
    const svcPill = objSec.querySelector('.objects-kind-pill[data-kind-filter="service"]')!;
    const allPill = objSec.querySelector('.objects-kind-pill[data-kind-filter="all"]')!;
    expect(objGroups.classList.contains("meru-panel-enter")).toBe(false);

    svcPill.click();
    expect(fullRenderCalls).toBe(0);
    expect(objSec.querySelector('.objects-kind-pill[data-kind-filter="service"]')).toBe(svcPill);
    expect(svcPill.classList.contains("active")).toBe(true);
    expect(svcPill.getAttribute("aria-selected")).toBe("true");
    expect(allPill.getAttribute("aria-selected")).toBe("false");
    expect(objGroups.classList.contains("meru-panel-enter")).toBe(true);
    expect(objSec.querySelectorAll('[data-ui="objects-group"]').map((g) => g.dataset.objectKind)).toEqual([
      "service",
    ]);

    // Typing in objects-filter-input filters in place without .meru-panel-enter
    const filterInp = objSec.querySelector('[data-ui="objects-filter-input"]')!;
    filterInp.value = "auth";
    filterInp.dispatch("input");
    expect(objGroups.classList.contains("meru-panel-enter")).toBe(false);
    expect(fullRenderCalls).toBe(0);
  });

  it("Gate 4: closeReaderToList Safe Restore vs Fail-Closed Clear across Actor Activity, Object Page, write invalidation & Canvas search", () => {
    const createHarness = (initialState: Record<string, unknown>) => {
      const calls: Record<string, unknown[][]> = {
        requestActorActivitySync: [],
        selectObjectByRef: [],
        runObjectStreamSearch: [],
        runCanvasSearch: [],
        runRealmEntriesSearch: [],
        selectRealm: [],
        renderWithNav: [],
        render: [],
        teardownStudioReader: [],
        invalidateAttachmentPreview: [],
        syncUrlFromState: [],
        syncStudioSelfCursor: [],
      };
      const sandbox: Record<string, unknown> = {
        state: initialState,
        ACTOR_ACTIVITY_PAGE_SIZE: 30,
        advanceNavEpoch: () => {
          initialState.navEpoch = Number(initialState.navEpoch || 0) + 1;
        },
        invalidateAttachmentPreview: () => calls.invalidateAttachmentPreview!.push([]),
        teardownStudioReader: () => calls.teardownStudioReader!.push([]),
        invalidateSearchGeneration: () => {},
        cancelPendingObjectStreamSearchTimer: () => {},
        abortInFlightObjectStreamSearch: () => {},
        cancelPendingRealmSearchTimer: () => {},
        abortInFlightRealmSearch: () => {},
        syncUrlFromState: (...a: unknown[]) => calls.syncUrlFromState!.push(a),
        render: (...a: unknown[]) => calls.render!.push(a),
        renderWithNav: (...a: unknown[]) => calls.renderWithNav!.push(a),
        syncStudioSelfCursor: (...a: unknown[]) => {
          calls.syncStudioSelfCursor!.push(a);
          return Promise.resolve();
        },
        startWorkspaceNavProgress: () => 1,
        stopWorkspaceNavProgress: () => {},
        requestActorActivitySync: (...a: unknown[]) => {
          calls.requestActorActivitySync!.push(a);
          return Promise.resolve(true);
        },
        runCanvasSearch: (...a: unknown[]) => calls.runCanvasSearch!.push(a),
        runObjectStreamSearch: (...a: unknown[]) => calls.runObjectStreamSearch!.push(a),
        selectObjectByRef: (...a: unknown[]) => {
          calls.selectObjectByRef!.push(a);
          return Promise.resolve(true);
        },
        runRealmEntriesSearch: (...a: unknown[]) => calls.runRealmEntriesSearch!.push(a),
        selectRealm: (...a: unknown[]) => {
          calls.selectRealm!.push(a);
          return Promise.resolve();
        },
      };
      vm.runInNewContext(
        extractBlock(DEFAULT_SHELL_JS, "function closeReaderToList("),
        sandbox,
      );
      return {
        closeReaderToList: sandbox.closeReaderToList as (opts?: Record<string, unknown>) => void,
        calls,
      };
    };

    // 4a. Actor Activity: Clean same-actor/same-kind/same-gen reuse
    const cleanActor = {
      actorId: "bot-1",
      status: "done",
      error: null,
      revalidating: false,
      syncDirty: false,
      syncInFlight: false,
      syncedChangeGen: 7,
      syncedKind: "decision",
      kindFilter: "decision",
      items: [{ id: "rec_keep_1" }, { id: "rec_keep_2" }],
      nextCursor: "cur_2",
      hasMore: true,
      desiredCount: 30,
      pendingFilterAnimate: true,
      pendingDelayedLoading: true,
    };
    const actorCleanState: Record<string, unknown> = {
      navEpoch: 1,
      serverChangeGen: 7,
      openEntry: { id: "rec_keep_1" },
      previousObject: null,
      actorActivity: cleanActor,
      canvasSearch: { active: false, q: "" },
      inspectorPinned: false,
      inspectorOpen: true,
    };
    const hActorClean = createHarness(actorCleanState);
    hActorClean.closeReaderToList();
    expect(cleanActor.items.map((x) => x.id)).toEqual(["rec_keep_1", "rec_keep_2"]);
    expect(cleanActor.status).toBe("done");
    expect(cleanActor.revalidating).toBe(false);
    expect(cleanActor.pendingFilterAnimate).toBe(false);
    expect(cleanActor.pendingDelayedLoading).toBe(false);
    expect(hActorClean.calls.requestActorActivitySync).toHaveLength(0);
    expect(hActorClean.calls.teardownStudioReader).toHaveLength(1);
    expect(hActorClean.calls.invalidateAttachmentPreview).toHaveLength(1);
    expect(hActorClean.calls.syncUrlFromState).toHaveLength(1);
    expect(hActorClean.calls.syncStudioSelfCursor).toHaveLength(1);
    expect(hActorClean.calls.renderWithNav).toEqual([[{ kind: "reader-exit" }]]);
    expect(actorCleanState.restoreListScrollPending).toBe(true);

    // 4b. Actor Activity fail-closed cases: cross-gen, dirty, kind-mismatch
    for (const [label, override] of [
      ["cross-gen", { syncedChangeGen: 6 }],
      ["syncDirty", { syncDirty: true }],
      ["kind-mismatch", { syncedKind: "finding", kindFilter: "decision" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const a = { ...cleanActor, items: [{ id: "rec_x" }], ...override };
      const st: Record<string, unknown> = {
        navEpoch: 1,
        serverChangeGen: 7,
        openEntry: { id: "rec_x" },
        previousObject: null,
        actorActivity: a,
        canvasSearch: { active: false, q: "" },
      };
      const h = createHarness(st);
      h.closeReaderToList();
      expect(a.items, `Actor ${label} must clear cached rows`).toEqual([]);
      expect(a.revalidating, `Actor ${label} must mark revalidating`).toBe(true);
      expect(a.status, `Actor ${label} must mark loading`).toBe("loading");
      expect(h.calls.requestActorActivitySync, `Actor ${label} must revalidate`).toHaveLength(1);
    }

    // 4c. Object Page: Clean same-ref/same-gen/matching kind+history/no search/no mentions/no stale reuse
    const makeObjCard = (ref = "service:billing") => ({
      id: "obj_bill",
      ref,
      kind: "service",
      name: "billing",
      rules: [{ id: "rule_1", title: "Rule 1" }],
      activeDecisions: { items: [{ id: "dec_1" }], totalCount: 1 },
      recentProposals: { items: [], totalCount: 0, olderCount: 0 },
      pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
      narrativeCard: { id: "card_bill", narrativeMd: "# Billing" },
    });
    const makeBaseObjState = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      navEpoch: 2,
      serverChangeGen: 15,
      openEntry: { id: "rec_o1" },
      previousObject: makeObjCard("service:billing"),
      selectedObject: null,
      actorActivity: null,
      canvasSearch: { active: false, q: "" },
      objectSyncedRef: "service:billing",
      objectSyncedChangeGen: 15,
      objectRevalidating: false,
      objectLoadError: null,
      objectEntries: [{ id: "rec_o1" }, { id: "rec_o2" }],
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectEntriesLoadingMore: false,
      objectEntriesLoadedKind: "decision",
      objectEntryKindFilter: "decision",
      objectEntriesLoadedHistory: true,
      objectShowHistory: true,
      objectStreamSearchQuery: "",
      objectStreamSearch: {
        seq: 0,
        items: [],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        executedSignature: "",
        syncedChangeGen: 15,
        status: "idle",
        error: null,
      },
      objectMentionsExpanded: false,
      objectMentionsLoading: false,
      objectStaleCardExpanded: false,
      objectStaleCardLoading: false,
      ...overrides,
    });

    const objCleanState = makeBaseObjState();
    const hObjClean = createHarness(objCleanState);
    hObjClean.closeReaderToList();
    expect((objCleanState.objectEntries as Array<{ id: string }>).map((x) => x.id)).toEqual([
      "rec_o1",
      "rec_o2",
    ]);
    expect((objCleanState.selectedObject as { narrativeCard: unknown }).narrativeCard).not.toBeNull();
    expect((objCleanState.selectedObject as { rules: unknown[] }).rules).toHaveLength(1);
    expect(objCleanState.objectRevalidating).toBe(false);
    expect(hObjClean.calls.selectObjectByRef).toHaveLength(0);

    // 4d. Object Page fail-closed cases: cross-gen, write-invalidated, ref-mismatch, kind-mismatch, history-mismatch, search-active, mentions-expanded, stale-expanded
    for (const [label, override] of [
      ["cross-gen", { objectSyncedChangeGen: 14 }],
      ["write-invalidated", { objectSyncedChangeGen: -1, objectSyncedRef: null }],
      ["ref-mismatch", { objectSyncedRef: "service:other" }],
      ["kind-mismatch", { objectEntriesLoadedKind: "all", objectEntryKindFilter: "decision" }],
      ["history-mismatch", { objectEntriesLoadedHistory: false, objectShowHistory: true }],
      ["search-active", { objectStreamSearchQuery: "invoice" }],
      ["mentions-expanded", { objectMentionsExpanded: true }],
      ["stale-card-expanded", { objectStaleCardExpanded: true }],
    ] as Array<[string, Record<string, unknown>]>) {
      const st = makeBaseObjState(override);
      const h = createHarness(st);
      h.closeReaderToList();
      expect(st.objectEntries, `Object ${label} must clear entries`).toEqual([]);
      expect(
        (st.selectedObject as { narrativeCard: unknown }).narrativeCard,
        `Object ${label} must clear narrativeCard`,
      ).toBeNull();
      expect(
        (st.selectedObject as { rules: unknown[] }).rules,
        `Object ${label} must clear rules`,
      ).toEqual([]);
      expect(st.objectRevalidating, `Object ${label} must mark revalidating`).toBe(true);
      expect(st.objectSyncedChangeGen, `Object ${label} must reset syncedChangeGen`).toBe(-1);
      expect(st.objectSyncedRef, `Object ${label} must reset syncedRef`).toBeNull();
      expect(h.calls.selectObjectByRef, `Object ${label} must revalidate`).toHaveLength(1);
      if (label === "search-active") {
        expect(h.calls.runObjectStreamSearch).toHaveLength(1);
      }
    }

    // 4e. Verify mutation paths actually invalidate objectSyncedChangeGen & objectSyncedRef
    const mutationSrc = extractBlock(
      DEFAULT_SHELL_JS,
      "async function refreshAfterEntryObjectMutation(",
    );
    expect(mutationSrc).toContain("state.objectSyncedChangeGen = -1;");
    expect(mutationSrc).toContain("state.objectSyncedRef = null;");
    const submitSrc = extractBlock(DEFAULT_SHELL_JS, "async function submitComposer(");
    expect(submitSrc).toContain("state.objectSyncedChangeGen = -1;");
    expect(submitSrc).toContain("state.objectSyncedRef = null;");
  });

  it("Gate 5: In-place expandable panels, one-shot modal/popover entrance, attachment preview transitions, objects-filter-input focus restore, Realm Load More scroll preservation & dead readerRevalidatingError cleanup", async () => {
    // 5a. In-place expandable panels: rules-whisper-banner, Object signal-rules-btn & object-decisions-expand
    {
      const { doc, body, makeEl } = createFakeDom();
      let fullRenderCalls = 0;
      const panelState: Record<string, unknown> = {
        rulesBannerExpanded: false,
        objectRulesExpanded: false,
        objectDecisionsExpanded: false,
        objectPeersExpanded: false,
        objectMentionsExpanded: false,
        objectMentionsLoading: false,
        objectMentionsItems: [],
        objectStaleCardExpanded: false,
        objectStaleCardLoading: false,
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 1,
        objectEntries: [],
        objectEntriesLoading: false,
        objectEntriesError: null,
        objectEntriesLoadedKind: "all",
        objectEntryKindFilter: "all",
        objectEntriesLoadedHistory: false,
        objectShowHistory: false,
        objectRevalidating: false,
        objectLoadError: null,
        objectStreamSearchQuery: "",
        objectStreamSearchOpen: false,
        objectStreamSearch: { status: "idle", items: [], error: null },
        selectedObject: {
          id: "obj_p",
          ref: "service:panel-svc",
          kind: "service",
          name: "panel-svc",
          realmPath: "/eng",
          scope: "Panel test",
          state: "active",
          aliases: [],
          parents: [],
          children: [],
          rules: [
            { id: "r1", title: "Wall rule", source: "realm", realmPath: "/eng" },
            { id: "r2", title: "Obj rule", source: "object", realmPath: "/eng" },
          ],
          activeDecisions: {
            items: Array.from({ length: 7 }, (_, i) => ({
              id: `dec_${i + 1}`,
              title: `Decision ${i + 1}`,
              createdAt: "2026-12-09T00:00:00Z",
            })),
            totalCount: 7,
          },
          recentProposals: { items: [], totalCount: 0, olderCount: 0 },
          narrativeCard: {
            id: "nc_panel",
            narrativeMd: "# Stable Narrative",
            settledBy: "alice",
            createdAt: "2026-12-09T00:00:00Z",
          },
          cardFreshness: { status: "fresh", summaryLine: null, reasons: [] },
          unfiledMentionsCount: 0,
        },
      };

      const panelSandbox: Record<string, unknown> = {
        document: doc,
        window: { location: { origin: "http://127.0.0.1:3800" } },
        state: panelState,
        activeObjectStreamSearchUpdater: null,
        activeObjectNarrativeMarkdownEl: null,
        teardownObjectNarrativeMarkdown: () => {},
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        iconForObjectKind: () => makeEl("svg"),
        objectKindLabel: (k: string) => k,
        objectStateLabel: (s: string) => s,
        formatRelativeTime: () => "today",
        formatFreshnessSummary: () => "",
        canCookieWriteInRealm: () => true,
        getObjectActivePeers: () => [],
        buildObjectPeersDrawer: () => null,
        buildObjectBriefSummaryRow: (item: { id: string; title: string }) => {
          const r = makeEl("div");
          r.dataset.ui = "brief-decision-row";
          r.dataset.entryId = item.id;
          r.textContent = item.title;
          return r;
        },
        buildStudioEntryRow: () => makeEl("div"),
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: () => true,
        isSearchServerStale: () => false,
        isObjectStreamSearchStale: () => false,
        openEntryInCenter: async () => {},
        selectObjectByRef: async () => {},
        openWriteModal: () => {},
        openEditObjectModal: () => {},
        loadObjectMentions: async () => {},
        showToast: () => {},
        render: () => {
          fullRenderCalls += 1;
        },
      };

      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function buildRulesWhisperBanner("),
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectSignalBarEl("),
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
        ].join("\n\n"),
        panelSandbox,
      );

      // Rules whisper banner
      const banner = (panelSandbox.buildRulesWhisperBanner as (r: unknown[]) => FakeEl)([
        { id: "rule_1", title: "Never break prod", realmPath: "/eng" },
      ]);
      const toggleBtn = banner.querySelector(".rules-whisper-toggle")!;
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn.classList.contains("is-expanded")).toBe(false);
      expect(banner.querySelector(".rules-whisper-list")).toBeNull();

      toggleBtn.click();
      expect(fullRenderCalls).toBe(0);
      expect(banner.querySelector(".rules-whisper-toggle")).toBe(toggleBtn);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
      expect(toggleBtn.classList.contains("is-expanded")).toBe(true);
      const listEl = banner.querySelector(".rules-whisper-list")!;
      expect(listEl).not.toBeNull();
      expect(listEl.classList.contains("meru-panel-enter")).toBe(true);

      toggleBtn.click();
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn.classList.contains("is-expanded")).toBe(false);
      expect(banner.querySelector(".rules-whisper-list")).toBeNull();

      // Object signal-rules-btn & object-decisions-expand preserve <meru-markdown>
      const objPage = (panelSandbox.buildObjectPage as () => FakeEl)();
      body.appendChild(objPage);
      const origMd = objPage.querySelector('[data-ui="object-narrative-markdown"]')!;
      const rulesBtn = objPage.querySelector('[data-ui="signal-rules-btn"]')!;
      expect(rulesBtn.getAttribute("aria-expanded")).toBe("false");
      expect(objPage.querySelector('[data-ui="object-rules-panel"]')).toBeNull();

      rulesBtn.click();
      expect(fullRenderCalls).toBe(0);
      expect(rulesBtn.getAttribute("aria-expanded")).toBe("true");
      expect(objPage.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origMd);
      const objRulesPanel = objPage.querySelector('[data-ui="object-rules-panel"]')!;
      expect(objRulesPanel).not.toBeNull();
      expect(objRulesPanel.classList.contains("meru-panel-enter")).toBe(true);

      rulesBtn.click();
      expect(rulesBtn.getAttribute("aria-expanded")).toBe("false");
      expect(objPage.querySelector('[data-ui="object-rules-panel"]')).toBeNull();

      const decExpandBtn = objPage.querySelector('[data-ui="object-decisions-expand"]')!;
      const firstRowBefore = objPage.querySelectorAll('[data-ui="brief-decision-row"]')[0]!;
      expect(objPage.querySelectorAll('[data-ui="brief-decision-row"]')).toHaveLength(5);

      decExpandBtn.click();
      expect(fullRenderCalls).toBe(0);
      expect(decExpandBtn.getAttribute("aria-expanded")).toBe("true");
      const rowsAfterExpand = objPage.querySelectorAll('[data-ui="brief-decision-row"]');
      expect(rowsAfterExpand).toHaveLength(7);
      expect(rowsAfterExpand[0]).toBe(firstRowBefore);
      expect(rowsAfterExpand[5]!.classList.contains("meru-panel-enter")).toBe(true);
      expect(rowsAfterExpand[6]!.classList.contains("meru-panel-enter")).toBe(true);
      expect(objPage.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origMd);

      decExpandBtn.click();
      expect(decExpandBtn.getAttribute("aria-expanded")).toBe("false");
      expect(objPage.querySelectorAll('[data-ui="brief-decision-row"]')).toHaveLength(5);
      expect(objPage.querySelector('[data-ui="object-narrative-markdown"]')).toBe(origMd);
    }

    // 5b. One-shot Modal & Popover entrance
    {
      const { doc, body, makeEl } = createFakeDom();
      const popLayer = makeEl("div");
      popLayer.id = "meru-popover-layer";
      const modalLayer = makeEl("div");
      modalLayer.id = "meru-modal-layer";
      body.appendChild(popLayer);
      body.appendChild(modalLayer);

      const orderLog: string[] = [];
      const overlayState: Record<string, unknown> = {
        whoami: { actorId: "alice" },
        lang: "en",
        activeRealmPath: "/eng",
        modal: "settings",
        settingsTab: "profile",
        popover: null,
        search: { scrollTop: 0, items: [] },
        attachmentPreview: null,
        attachmentMarkdownFetchSeq: 0,
        attachmentMarkdownAbort: null,
        pendingPulsePatch: null,
        presenceHovered: false,
      };

      const overlaySandbox: Record<string, unknown> = {
        document: doc,
        Event: class {},
        Date,
        state: overlayState,
        renderedPopoverRef: null,
        lastAnimatedPopoverRef: null,
        renderedModalKey: "",
        lastAnimatedModalType: null,
        renderedPopoverOpenedAt: 0,
        lastSearchOpenerEl: null,
        activeSearchModalUpdater: null,
        globalSearchDebounceTimer: null,
        getPopoverLayer: () => popLayer,
        getModalLayer: () => modalLayer,
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        positionPopoverElement: (pop: FakeEl) => {
          orderLog.push(`position:hasEnter=${pop.classList.contains("meru-popover-enter")}`);
        },
        renderPopover: () => {
          const p = makeEl("div");
          p.className = "popover-card";
          return p;
        },
        renderModal: () => {
          const backdrop = makeEl("div");
          backdrop.className = "modal-backdrop";
          const panel = makeEl("div");
          panel.className = "modal-panel";
          backdrop.appendChild(panel);
          return backdrop;
        },
        teardownAttachmentPreviewMedia: () => {},
        cancelPendingSearchTimer: () => {},
        syncLegacySearchFields: () => {},
        applyPulsePayload: () => {},
        updatePresencePanel: () => {},
      };

      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function renderPopoverLayer("),
          extractBlock(DEFAULT_SHELL_JS, "function closePopover("),
          extractBlock(DEFAULT_SHELL_JS, "function currentModalKey("),
          extractBlock(DEFAULT_SHELL_JS, "function renderModalLayer("),
          extractBlock(DEFAULT_SHELL_JS, "function closeModal("),
        ].join("\n\n"),
        overlaySandbox,
      );

      const renderModalLayerFn = overlaySandbox.renderModalLayer as (force?: boolean) => void;
      const closeModalFn = overlaySandbox.closeModal as () => void;
      const renderPopoverLayerFn = overlaySandbox.renderPopoverLayer as (force?: boolean) => void;
      const closePopoverFn = overlaySandbox.closePopover as () => void;

      // Initial open of settings modal -> plays backdrop + modal enter ONCE
      renderModalLayerFn(true);
      expect(modalLayer.firstChild!.classList.contains("meru-backdrop-enter")).toBe(true);
      expect(modalLayer.querySelector(".modal-panel")!.classList.contains("meru-modal-enter")).toBe(
        true,
      );

      // Switching Settings tab -> modal key changes, but modal type is STILL "settings" -> NO replay!
      overlayState.settingsTab = "shortcuts";
      renderModalLayerFn(false);
      expect(modalLayer.firstChild!.classList.contains("meru-backdrop-enter")).toBe(false);
      expect(modalLayer.querySelector(".modal-panel")!.classList.contains("meru-modal-enter")).toBe(
        false,
      );

      // Forced re-render of same modal -> NO replay!
      renderModalLayerFn(true);
      expect(modalLayer.firstChild!.classList.contains("meru-backdrop-enter")).toBe(false);
      expect(modalLayer.querySelector(".modal-panel")!.classList.contains("meru-modal-enter")).toBe(
        false,
      );

      // Close & re-open -> plays ONCE again
      closeModalFn();
      expect(modalLayer.firstChild).toBeNull();
      overlayState.modal = "settings";
      renderModalLayerFn(true);
      expect(modalLayer.firstChild!.classList.contains("meru-backdrop-enter")).toBe(true);
      expect(modalLayer.querySelector(".modal-panel")!.classList.contains("meru-modal-enter")).toBe(
        true,
      );

      // Popover: positioned BEFORE .meru-popover-enter is added; same popover forced re-render does NOT replay
      const popRef1 = { type: "account", anchor: makeEl("button") };
      overlayState.popover = popRef1;
      renderPopoverLayerFn(true);
      expect(orderLog).toEqual(["position:hasEnter=false"]);
      expect(popLayer.firstChild!.classList.contains("meru-popover-enter")).toBe(true);
      expect(popLayer.firstChild!.style.visibility).toBe("visible");

      renderPopoverLayerFn(true);
      expect(popLayer.firstChild!.classList.contains("meru-popover-enter")).toBe(false);

      closePopoverFn();
      overlayState.popover = { type: "account", anchor: makeEl("button") };
      renderPopoverLayerFn(true);
      expect(popLayer.firstChild!.classList.contains("meru-popover-enter")).toBe(true);
    }

    // 5c. Attachment preview transitions (.md delayed loading + .meru-panel-enter + immediate error; cached & uncached image load/error)
    {
      const runAttachmentModal = async (params: {
        mode: "markdown" | "image";
        cachedImages?: boolean;
        fetchImpl?: (url: string, init?: unknown) => Promise<unknown>;
      }) => {
        const { doc, body, makeEl } = createFakeDom({ cachedImages: params.cachedImages });
        const stObj: Record<string, unknown> = {
          modal: "attachment-preview",
          lang: "en",
          navEpoch: 1,
          serverChangeGen: 1,
          previewFreshnessGen: 1,
          attachmentMarkdownFetchSeq: 0,
          attachmentMarkdownAbort: null,
          attachmentPreview: {
            attachment: {
              id: "att_1",
              filename: params.mode === "markdown" ? "spec.md" : "pic.png",
              mime: params.mode === "markdown" ? "text/markdown" : "image/png",
              bytes: 128,
              caption: "Preview caption",
            },
            ticket: {
              url: `http://127.0.0.1:3800/_meru/content/att_1?t=sig`,
              previewMode: params.mode,
              bytes: 128,
              mime: params.mode === "markdown" ? "text/markdown" : "image/png",
            },
            entryId: "rec_1",
            includeDescendantSeabed: false,
            freshnessGen: 1,
          },
        };
        const sandbox: Record<string, unknown> = {
          document: doc,
          window: { location: { origin: "http://127.0.0.1:3800" } },
          URL,
          Uint8Array,
          TextDecoder,
          AbortController,
          fetch: params.fetchImpl ?? (async () => ({ ok: false, status: 500 })),
          MAX_MARKDOWN_PREVIEW_BYTES: 262144,
          state: stObj,
          ICONS: makeIconsProxy(makeEl),
          st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
          clearEl: (el: FakeEl) => {
            while (el.firstChild) el.removeChild(el.firstChild);
          },
          formatBytes: (n: number) => `${n} B`,
          makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
            const b = makeEl("button");
            b.type = "button";
            b.className = cls;
            b.title = title;
            b.addEventListener("click", onClick);
            return b;
          },
          closeModal: () => {},
          isSafeAttachmentUrl: () => true,
          iconForAttachment: () => makeEl("svg"),
          downloadAttachmentByClick: async () => {},
          loadMarkdownTools: async () => ({}),
        };
        vm.runInNewContext(extractBlock(DEFAULT_SHELL_JS, "function renderModal("), sandbox);
        const modalEl = (sandbox.renderModal as () => FakeEl)();
        body.appendChild(modalEl);
        return modalEl;
      };

      // .md success: .meru-loading-delayed while pending -> .meru-panel-enter when resolved
      const defRead = makeDeferred<{ done: boolean; value?: Uint8Array }>();
      let readStep = 0;
      const mdModalOk = await runAttachmentModal({
        mode: "markdown",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => "12" },
          body: {
            getReader: () => ({
              read: () => {
                readStep += 1;
                if (readStep === 1) return defRead.promise;
                return Promise.resolve({ done: true, value: undefined });
              },
              cancel: async () => {},
            }),
          },
        }),
      });
      const mdLoading = mdModalOk.querySelector('[data-ui="attachment-preview-loading"]')!;
      expect(mdLoading).not.toBeNull();
      expect(mdLoading.classList.contains("meru-loading-delayed")).toBe(true);

      defRead.resolve({ done: false, value: new TextEncoder().encode("# Hello Md\n") });
      await flushMicrotasks();
      const mdBody = mdModalOk.querySelector('[data-ui="attachment-preview-md-body"]')!;
      expect(mdBody).not.toBeNull();
      expect(mdBody.classList.contains("meru-panel-enter")).toBe(true);
      expect(mdModalOk.querySelector('[data-ui="attachment-preview-markdown"]')!.enableMermaid).toBe(
        false,
      );

      // .md HTTP error: immediate error with NO delayed class & NO panel-enter
      const mdModalErr = await runAttachmentModal({
        mode: "markdown",
        fetchImpl: async () => ({ ok: false, status: 500, headers: { get: () => null } }),
      });
      await flushMicrotasks();
      const mdErr = mdModalErr.querySelector('[data-ui="attachment-preview-error"]')!;
      expect(mdErr).not.toBeNull();
      expect(mdErr.classList.contains("meru-loading-delayed")).toBe(false);
      expect(mdModalErr.querySelector(".meru-panel-enter")).toBeNull();

      // Uncached image: starts .is-loading-img -> load removes it
      const imgModalUncached = await runAttachmentModal({ mode: "image", cachedImages: false });
      const imgEl = imgModalUncached.querySelector('[data-ui="attachment-preview-img"]')!;
      expect(imgEl.classList.contains("is-loading-img")).toBe(true);
      imgEl.dispatch("load");
      expect(imgEl.classList.contains("is-loading-img")).toBe(false);

      // Uncached image error: removes .is-loading-img & shows error (never stuck transparent)
      const imgModalErr = await runAttachmentModal({ mode: "image", cachedImages: false });
      const imgErrEl = imgModalErr.querySelector('[data-ui="attachment-preview-img"]')!;
      expect(imgErrEl.classList.contains("is-loading-img")).toBe(true);
      imgErrEl.dispatch("error");
      expect(imgErrEl.classList.contains("is-loading-img")).toBe(false);
      expect(imgModalErr.querySelector('[data-ui="attachment-preview-error"]')).not.toBeNull();

      // Cached image (img.complete === true immediately): NEVER gets .is-loading-img
      const imgModalCached = await runAttachmentModal({ mode: "image", cachedImages: true });
      const imgCachedEl = imgModalCached.querySelector('[data-ui="attachment-preview-img"]')!;
      expect(imgCachedEl.classList.contains("is-loading-img")).toBe(false);
    }

    // 5d. objects-filter-input focus/selection restore in render() & Realm non-search Load More scroll preservation (success & failure)
    {
      const { doc, body, makeEl } = createFakeDom();
      const appEl = makeEl("div");
      appEl.id = "app";
      body.appendChild(appEl);

      const oldInp = makeEl("input");
      oldInp.dataset.ui = "objects-filter-input";
      oldInp.value = "gateway";
      oldInp.selectionStart = 2;
      oldInp.selectionEnd = 6;
      appEl.appendChild(oldInp);
      doc.activeElement = oldInp;

      let newlyMountedInp: FakeEl | null = null;
      const renderState: Record<string, unknown> = {
        whoami: { actorId: "alice" },
        lastWorkspaceViewKey: "realm:/eng:objects",
        mobileNavOpen: false,
        sidebarCollapsed: false,
        inspectorOpen: false,
        restoreListScrollPending: false,
        savedListScrollTop: 0,
        pendingScrollActiveObjectIntoView: false,
        pendingNav: null,
      };
      const renderSandbox: Record<string, unknown> = {
        document: doc,
        app: appEl,
        state: renderState,
        pendingNav: null,
        lastRenderedNavEpoch: 0,
        activeEntranceEl: null,
        deferredRenderPending: false,
        activeTabInkAnim: null,
        isTabInkAnimationRunning: () => false,
        clearActiveEntrance: () => {},
        captureActiveTabInkTransform: () => null,
        cancelAllSubtreeAnimations: () => {},
        getRenderViewKey: () => "realm:/eng:objects",
        prepareUnderlyingSurfaceRevalidationIfStale: () => null,
        captureSidebarFocusKey: () => null,
        restoreSidebarFocusKey: () => {},
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        closeMobileNav: () => {},
        buildWorkspace: () => {
          const w = makeEl("main");
          const inp = makeEl("input");
          inp.dataset.ui = "objects-filter-input";
          inp.value = "gateway";
          newlyMountedInp = inp;
          w.appendChild(inp);
          return w;
        },
        buildInspector: () => makeEl("aside"),
        buildSidebar: () => {
          const s = makeEl("aside");
          s.className = "studio-sidebar";
          return s;
        },
        buildSidebarResizeHandle: () => makeEl("div"),
        buildTopbar: () => makeEl("header"),
        syncSidebarAccessibility: () => {},
        syncTabInkBar: () => {},
        applyWorkspaceNavTransition: () => {},
        renderPopoverLayer: () => {},
        renderModalLayer: () => {},
        renderAuthScreen: () => makeEl("div"),
      };
      vm.runInNewContext(extractBlock(DEFAULT_SHELL_JS, "function render("), renderSandbox);
      (renderSandbox.render as () => void)();

      expect(newlyMountedInp).not.toBeNull();
      expect(newlyMountedInp!.focusCalls).toHaveLength(1);
      expect(newlyMountedInp!.focusCalls[0]!.opts).toEqual({ preventScroll: true });
      expect(newlyMountedInp!.selectionCalls).toEqual([[2, 6]]);

      // Realm non-search Load More scroll preservation (success & failure)
      const wsScroll = makeEl("div");
      wsScroll.className = "workspace-scroll";
      wsScroll.scrollTop = 420;
      body.appendChild(wsScroll);

      const toasts: string[] = [];
      let lmMode: "ok" | "fail" = "ok";
      const lmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 1,
        realmSyncedChangeGen: 1,
        entriesReqSeq: 0,
        entryKindFilter: "all",
        entrySearchFilter: "",
        showLedgerHistory: false,
        realmEntries: [
          { id: "rec_1", kind: "finding", status: "active", title: "One", realmPath: "/eng" },
        ],
        realmEntriesLoadedKind: "all",
        realmEntriesLoadedHistory: false,
        realmEntriesLoading: false,
        realmEntriesRevalidating: false,
        realmEntriesError: null,
        realmEntriesTotal: 30,
        realmEntriesCursor: "cur_1",
        realmEntriesHasMore: true,
        realmEntriesDesiredCount: 25,
        realmEntriesLoadingMore: false,
        realmEntriesLoadMoreSeq: 0,
        realmSearch: { status: "idle", items: [], error: null },
      };
      const lmSandbox: Record<string, unknown> = {
        document: doc,
        state: lmState,
        activeRealmSearchUpdater: null,
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: () => true,
        isSearchServerStale: () => false,
        isRealmSearchStale: () => false,
        buildStudioEntryRow: (item: { id: string; title: string }) => {
          const row = makeEl("div");
          row.dataset.ui = "studio-entry-row";
          row.dataset.entryId = item.id;
          row.textContent = item.title;
          return row;
        },
        buildRealmPeersStrip: () => null,
        buildRulesWhisperBanner: () => null,
        openWriteModal: () => {},
        showToast: (m: string) => toasts.push(m),
        client: {
          ls: async () => {
            if (lmMode === "fail") throw new Error("load more 503");
            return {
              items: [
                { id: "rec_2", kind: "finding", status: "active", title: "Two", realmPath: "/eng" },
              ],
              totalMatched: 30,
              nextCursor: "cur_2",
            };
          },
        },
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
          extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
          extractBlock(DEFAULT_SHELL_JS, "async function loadRealmEntries("),
          extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
        ].join("\n\n"),
        lmSandbox,
      );
      const lmSec = (
        lmSandbox.buildEntriesSection as (r: unknown[], rc: Record<string, unknown>) => FakeEl
      )([], { directEntries: 30, subtreeConclusions: 30 });
      wsScroll.appendChild(lmSec);

      // Success: scrollTop stays 420 & focus uses { preventScroll: true }
      lmMode = "ok";
      lmSec.querySelector('[data-ui="load-more-entries"]')!.click();
      await flushMicrotasks();
      expect(wsScroll.scrollTop).toBe(420);
      const nextLoadMoreBtn = lmSec.querySelector('[data-ui="load-more-entries"]')!;
      expect(nextLoadMoreBtn.focusCalls.at(-1)?.opts).toEqual({ preventScroll: true });
      expect(lmSec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);

      // Failure: scrollTop ALSO stays 420 & toast emitted
      lmMode = "fail";
      nextLoadMoreBtn.click();
      await flushMicrotasks();
      expect(wsScroll.scrollTop).toBe(420);
      expect(toasts).toContain("load more 503");
      expect(lmSec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);
    }

    // 5e. Broken readerRevalidatingError blocks removed from 5 non-reader views while buildDocumentReader keeps real error box + Retry
    for (const nonReaderMarker of [
      "function renderAuthScreen(",
      "function buildObjectPage(",
      "function buildUnfiledTriageView(",
      "function buildActorActivityPage(",
      "function buildWorkspace(",
    ]) {
      const block = extractBlock(DEFAULT_SHELL_JS, nonReaderMarker);
      expect(block, `${nonReaderMarker} must not contain readerRevalidatingError`).not.toContain(
        "readerRevalidatingError",
      );
      expect(block, `${nonReaderMarker} must not render reader-revalidation-error`).not.toContain(
        "reader-revalidation-error",
      );
    }

    const readerBlock = extractBlock(DEFAULT_SHELL_JS, "function buildDocumentReader(");
    expect(readerBlock).toContain("state.readerRevalidatingError");
    expect(readerBlock).toContain("reader-revalidation-error");

    // Functional VM check of real buildDocumentReader error box + Retry
    const { doc, makeEl } = createFakeDom();
    const revalidatedIds: string[] = [];
    const readerSandbox: Record<string, unknown> = {
      document: doc,
      state: {
        activeRealmPath: "/eng",
        navProgressActive: false,
        readerView: "md",
        readerRevalidatingError: "Reader revalidation 503",
        openEntry: {
          id: "rec_reader_err",
          kind: "decision",
          status: "active",
          title: "Critical Decision",
          body: "Secret body",
          realmPath: "/eng",
        },
        canvasSearch: { active: false, q: "" },
        previousObject: null,
        actorActivity: null,
      },
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      statusMeta: () => ({ key: "active", label: "Active", notable: false }),
      looksLikeHtmlDoc: () => false,
      getVisibleListEntries: () => [],
      canResolveProposalEntry: () => false,
      createIconSwitch: () => makeEl("div"),
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void) => {
        const b = makeEl("button");
        b.type = "button";
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      closeReaderToList: () => {},
      revalidateOpenEntryOnWsChange: (id: string) => {
        revalidatedIds.push(id);
        return Promise.resolve();
      },
    };
    vm.runInNewContext(readerBlock, readerSandbox);
    const readerEl = (readerSandbox.buildDocumentReader as () => FakeEl)();
    const readerErrBox = readerEl.querySelector('[data-ui="reader-revalidation-error"]')!;
    expect(readerErrBox).not.toBeNull();
    expect(readerErrBox.getAttribute("role")).toBe("alert");
    expect(readerErrBox.textContent).toContain("Reader revalidation 503");
    readerErrBox.querySelector("button")!.click();
    expect(revalidatedIds).toEqual(["rec_reader_err"]);
  });

  it("R1 Regression (P1-1): Object stream ownership (objectEntriesLoadedRef + deferCommit) prevents Object B rows from appearing under Object A header or getVisibleListEntries()", async () => {
    const { doc, body, makeEl } = createFakeDom();
    const cardA = {
      id: "obj_a",
      ref: "service:alpha",
      kind: "service",
      name: "alpha",
      realmPath: "/eng",
      scope: "Alpha service",
      state: "active",
      aliases: [],
      parents: [],
      children: [],
      rules: [],
      activeDecisions: { items: [], totalCount: 0 },
      recentProposals: { items: [], totalCount: 0, olderCount: 0 },
      narrativeCard: null,
      cardFreshness: { status: "fresh", summaryLine: null, reasons: [] },
      unfiledMentionsCount: 0,
    };
    const cardB = {
      ...cardA,
      id: "obj_b",
      ref: "service:beta",
      name: "beta",
      scope: "Beta service",
    };

    const defShowB = makeDeferred<unknown>();
    const defLsB = makeDeferred<unknown>();

    const vmState: Record<string, unknown> = {
      activeRealmPath: "/eng",
      activeTab: "entries",
      navEpoch: 1,
      serverChangeGen: 5,
      objectSyncedChangeGen: 5,
      objectSyncedRef: "service:alpha",
      objectEntriesReqSeq: 0,
      selectedObject: cardA,
      selectedObjectActivePeers: [],
      previousObject: null,
      openEntry: null,
      actorActivity: null,
      unfiledTriageOpen: false,
      canvasSearch: { active: false, q: "" },
      objectRevalidating: false,
      objectLoadError: null,
      objectEntryKindFilter: "all",
      objectShowHistory: false,
      objectEntries: [
        { id: "rec_a_only", kind: "finding", status: "active", title: "Alpha Only Record" },
      ],
      objectEntriesLoadedRef: "service:alpha",
      objectEntriesLoadedKind: "all",
      objectEntriesLoadedHistory: false,
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectEntriesTotal: 1,
      objectEntriesCursor: null,
      objectEntriesHasMore: false,
      objectEntriesDesiredCount: 25,
      objectEntriesLoadingMore: false,
      objectEntriesLoadMoreSeq: 0,
      objectStreamSearchQuery: "atlas",
      objectStreamSearchOpen: true,
      objectStreamSearch: {
        seq: 1,
        status: "done",
        error: null,
        items: [{ id: "rec_a_hit", kind: "finding", status: "active", title: "Alpha Atlas Hit" }],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        executedQuery: "atlas",
        executedSignature: "atlas|service:alpha|all|0|5",
        syncedChangeGen: 5,
        targetKey: "service:alpha",
        abortController: null,
        loadMoreAbortController: null,
        debounceTimer: null,
      },
      objectRulesExpanded: false,
      objectPeersExpanded: false,
      objectMentionsExpanded: false,
      objectMentionsLoading: false,
      objectMentionsItems: [],
      objectDecisionsExpanded: false,
      objectStaleCardExpanded: false,
      objectStaleCardLoading: false,
      objectStaleCardHistoricMd: null,
      objectStaleCardHistoricCardId: null,
      objectScopeCache: new Map(),
      objectAliasesCache: new Map(),
      pumpPulseRefreshSeq: 0,
      pulseApplySeq: 0,
      pulseAppliedRefreshSeq: 0,
      inspectorPinned: false,
      inspectorOpen: false,
      navProgressActive: false,
    };

    let renderCalls = 0;
    const sandbox: Record<string, unknown> = {
      document: doc,
      window: { location: { origin: "http://127.0.0.1:3800" } },
      state: vmState,
      AbortController,
      setTimeout,
      clearTimeout,
      activeObjectStreamSearchUpdater: null,
      objectStreamSearchDebounceTimer: null,
      activeObjectNarrativeMarkdownEl: null,
      activeCanvasSearchUpdater: null,
      client: {
        show: (ref: string) => {
          if (ref === "service:beta") return defShowB.promise;
          return Promise.resolve({ refType: "object", card: cardA, activePeers: [] });
        },
        ls: (params: Record<string, unknown>) => {
          if (params.ref === "service:beta") return defLsB.promise;
          return Promise.resolve({ items: [], totalMatched: 0, nextCursor: null });
        },
      },
      advanceNavEpoch: () => {
        vmState.navEpoch = (vmState.navEpoch as number) + 1;
        return vmState.navEpoch;
      },
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      invalidateSearchGeneration: () => {},
      invalidateAttachmentPreview: () => {},
      teardownStudioReader: () => {},
      teardownObjectNarrativeMarkdown: () => {},
      revealObjectInSidebar: () => {},
      cacheObjectScopesFromBriefAndRealm: () => {},
      syncUrlFromState: () => {},
      syncStudioSelfCursor: async () => {},
      renderWithNav: () => {
        renderCalls += 1;
      },
      render: () => {
        renderCalls += 1;
      },
      showToast: () => {},
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      fmtNum: (n: number) => String(n),
      iconForObjectKind: () => makeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      formatRelativeTime: () => "today",
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      getObjectActivePeers: () => [],
      buildObjectSignalBarEl: () => null,
      buildObjectPeersPanelEl: () => null,
      buildObjectBriefSummaryRow: () => makeEl("div"),
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.dataset.entryId = item.id;
        row.textContent = item.title;
        return row;
      },
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
        const b = makeEl("button");
        b.type = "button";
        b.className = cls;
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      isImeComposingEvent: () => false,
      meetsAutoSearchMinQuery: (q: string) => String(q || "").trim().length >= 2,
      isSearchServerStale: (s: { syncedChangeGen?: number }) =>
        typeof s?.syncedChangeGen === "number" && s.syncedChangeGen !== vmState.serverChangeGen,
      isObjectStreamSearchStale: () => false,
      openEntryInCenter: async () => {},
      openWriteModal: () => {},
      openEditObjectModal: () => {},
      loadObjectMentions: async () => {},
    };

    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function cancelPendingObjectStreamSearchTimer("),
        extractBlock(DEFAULT_SHELL_JS, "function abortInFlightObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function resetObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadObjectEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef("),
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      ].join("\n\n"),
      sandbox,
    );

    const buildObjectPageFn = sandbox.buildObjectPage as () => FakeEl;
    const selectObjectByRefFn = sandbox.selectObjectByRef as (ref: string) => Promise<boolean>;
    const getVisibleFn = sandbox.getVisibleListEntries as () => Array<{ id: string }>;

    const pageA = buildObjectPageFn();
    body.appendChild(pageA);
    expect(pageA.querySelector('[data-ui="object-page-title"]')!.textContent).toBe("alpha");

    // Start navigation to Object B, resolve B's /v1/ls while holding B's /v1/show
    const navBPromise = selectObjectByRefFn("service:beta");
    defLsB.resolve({
      items: [{ id: "rec_b_only", kind: "decision", status: "active", title: "Beta Only Record" }],
      totalMatched: 1,
      nextCursor: null,
    });
    await flushMicrotasks();

    // Clear A's search while Object A is still mounted
    pageA.querySelector('[data-ui="object-stream-search-clear"]')!.click();
    await flushMicrotasks();

    expect(pageA.querySelector('[data-ui="object-page-title"]')!.textContent).toBe("alpha");
    expect(pageA.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_a_only",
    ]);
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_a_only"]);
    expect(vmState.objectEntriesLoadedRef).toBe("service:alpha");

    // Defense-in-depth: even if objectEntriesLoadedRef mismatches selectedObject.ref, BOTH getVisibleListEntries and renderObjectStreamList hide foreign rows
    const savedRef = vmState.objectEntriesLoadedRef;
    vmState.objectEntriesLoadedRef = "service:beta";
    expect(getVisibleFn()).toEqual([]);
    (sandbox.activeObjectStreamSearchUpdater as (o?: Record<string, unknown>) => void)({ animate: false });
    expect(pageA.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    vmState.objectEntriesLoadedRef = savedRef;

    // Now resolve Object B's /v1/show -> commits cardB + Object B rows atomically
    defShowB.resolve({ refType: "object", card: cardB, activePeers: [] });
    await navBPromise;
    expect(renderCalls).toBeGreaterThanOrEqual(1);
    expect((vmState.selectedObject as { ref: string }).ref).toBe("service:beta");
    expect(vmState.objectEntriesLoadedRef).toBe("service:beta");
    expect((vmState.objectEntries as Array<{ id: string }>).map((x) => x.id)).toEqual(["rec_b_only"]);
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_b_only"]);
  });

  it("R1 Regression (P1-2): WS invalidation + /v1/tree 503 never strands pending Realm/Object transitions and fails closed on populated Realm, Object & Actor Activity views without breaking Reader independence", async () => {
    // Part A: Pending Realm transition + WS invalidation + /v1/tree 503 (both settlement orders) + populated Realm eviction
    {
      const { doc, body, makeEl } = createFakeDom();
      const wsScroll = makeEl("div");
      wsScroll.className = "workspace-scroll";
      body.appendChild(wsScroll);

      let lsHandler: (p: Record<string, unknown>) => Promise<unknown> = async () => ({
        items: [],
        totalMatched: 0,
        nextCursor: null,
      });
      let treeHandler: () => Promise<unknown> = async () => {
        throw new Error("HTTP 503 tree down");
      };
      let renderCalls = 0;

      const vmState: Record<string, unknown> = {
        whoami: { actorId: "alice" },
        realms: [{ id: "r1", path: "/eng" }],
        activeRealmPath: "/eng",
        activeTab: "entries",
        navEpoch: 1,
        serverChangeGen: 10,
        realmSyncedChangeGen: 10,
        selectRealmSeq: 0,
        foregroundRealmInFlight: 0,
        pulseListSeq: 0,
        pumpPulseRefreshSeq: 0,
        entriesReqSeq: 0,
        entryKindFilter: "all",
        entrySearchFilter: "",
        showLedgerHistory: false,
        realmEntries: [
          { id: "rec_revoked_realm", kind: "finding", status: "active", title: "Revoked Realm Entry", realmPath: "/eng" },
        ],
        realmEntriesLoadedKind: "all",
        realmEntriesLoadedHistory: false,
        realmEntriesLoading: false,
        realmEntriesRevalidating: false,
        realmEntriesError: null,
        realmEntriesTotal: 1,
        realmEntriesCursor: null,
        realmEntriesHasMore: false,
        realmEntriesDesiredCount: 25,
        realmEntriesLoadingMore: false,
        realmEntriesLoadMoreSeq: 0,
        realmSearch: { status: "idle", items: [], error: null, syncedChangeGen: 10 },
        selectedObject: null,
        previousObject: null,
        openEntry: null,
        actorActivity: null,
        unfiledTriageOpen: false,
        canvasSearch: { active: false, q: "" },
        brief: { middleMind: { rules: { items: [{ id: "rule_rev", title: "Old Rule" }] } } },
      };

      const sandbox: Record<string, unknown> = {
        document: doc,
        state: vmState,
        activeRealmSearchUpdater: null,
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: () => true,
        isSearchServerStale: (s: { syncedChangeGen?: number }) =>
          typeof s?.syncedChangeGen === "number" && s.syncedChangeGen !== vmState.serverChangeGen,
        isRealmSearchStale: () => false,
        buildStudioEntryRow: (item: { id: string; title: string }) => {
          const row = makeEl("div");
          row.dataset.ui = "studio-entry-row";
          row.dataset.entryId = item.id;
          row.textContent = item.title;
          return row;
        },
        buildRealmPeersStrip: () => null,
        buildRulesWhisperBanner: () => null,
        openWriteModal: () => {},
        ensureCollapsedRealmsLoaded: () => {},
        ensureExpandedObjectKindsLoaded: () => {},
        applyPulsePayload: () => {},
        updatePresencePanel: () => {},
        updateActorLiveSectionInPlace: () => {},
        updateContextualPeerViewsInPlace: () => {},
        render: () => {
          renderCalls += 1;
        },
        client: {
          ls: (p: Record<string, unknown>) => lsHandler(p),
          tree: () => treeHandler(),
          pulse: { list: async () => ({ pulses: [] }) },
        },
      };

      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
          extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
          extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
          extractBlock(DEFAULT_SHELL_JS, "async function loadRealmEntries("),
          extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
          extractBlock(DEFAULT_SHELL_JS, "async function refreshAll("),
        ].join("\n\n"),
        sandbox,
      );

      const buildEntriesFn = sandbox.buildEntriesSection as (r: unknown[], rc: Record<string, unknown>) => FakeEl;
      const refreshAllFn = sandbox.refreshAll as (opts?: Record<string, unknown>) => Promise<void>;
      const getVisibleFn = sandbox.getVisibleListEntries as () => Array<{ id: string }>;

      const sec = buildEntriesFn([], { directEntries: 1, subtreeConclusions: 1 });
      wsScroll.appendChild(sec);
      const listWrap = sec.querySelector(".entry-list")!.parentElement!;
      listWrap._rectHeight = 320;
      const btnDecision = sec.querySelector('button[data-kind="decision"]')!;
      const btnFinding = sec.querySelector('button[data-kind="finding"]')!;

      // Order 1: Start kind switch (ls held) -> WS advances gen -> tree 503 fails -> old ls settles late
      const defLs1 = makeDeferred<unknown>();
      lsHandler = () => defLs1.promise;
      btnDecision.click();
      expect(vmState.realmEntriesLoading).toBe(true);
      expect(listWrap.style.minHeight).toBe("320px");
      expect(listWrap.getAttribute("aria-busy")).toBe("true");

      vmState.serverChangeGen = 11;
      await refreshAllFn({ background: true, skipUrlSync: true });
      defLs1.resolve({
        items: [{ id: "rec_pre_ws", kind: "decision", status: "active", title: "Pre WS" }],
        totalMatched: 1,
        nextCursor: null,
      });
      await flushMicrotasks();

      expect(vmState.realmEntriesLoading).toBe(false);
      expect(vmState.realmEntriesRevalidating).toBe(false);
      expect(vmState.realmEntriesError).toBe("HTTP 503 tree down");
      expect(listWrap.style.minHeight).toBe("");
      expect(listWrap.getAttribute("aria-busy")).toBeNull();
      expect(sec.querySelector('[data-ui="realm-entries-error"]')).not.toBeNull();
      expect(sec.querySelector('[data-ui="realm-entries-retry"]')).not.toBeNull();
      expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
      expect(getVisibleFn()).toEqual([]);

      // Order 2: Start kind switch -> WS advances gen -> old ls settles FIRST while tree is still in flight -> tree 503 rejects
      const defLs2 = makeDeferred<unknown>();
      const defTree2 = makeDeferred<unknown>();
      lsHandler = () => defLs2.promise;
      treeHandler = () => defTree2.promise;
      btnFinding.click();
      expect(vmState.realmEntriesLoading).toBe(true);

      vmState.serverChangeGen = 12;
      const refresh2 = refreshAllFn({ background: true, skipUrlSync: true });
      defLs2.resolve({
        items: [{ id: "rec_pre_ws_2", kind: "finding", status: "active", title: "Pre WS 2" }],
        totalMatched: 1,
        nextCursor: null,
      });
      await flushMicrotasks();
      defTree2.reject(new Error("HTTP 503 order 2"));
      await refresh2;
      await flushMicrotasks();

      expect(vmState.realmEntriesLoading).toBe(false);
      expect(listWrap.style.minHeight).toBe("");
      expect(listWrap.getAttribute("aria-busy")).toBeNull();
      expect(sec.querySelector('[data-ui="realm-entries-error"]')).not.toBeNull();
      expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

      // Populated Realm view + WS redact/reset + /v1/tree 503 -> evicts revoked rows & rules immediately
      vmState.realmEntries = [
        { id: "rec_revoked_live", kind: "finding", status: "active", title: "Revoked Live", realmPath: "/eng" },
      ];
      vmState.realmEntriesLoadedKind = "finding";
      vmState.realmEntriesError = null;
      vmState.realmSyncedChangeGen = 12;
      vmState.brief = { middleMind: { rules: { items: [{ id: "rule_rev_2", title: "Revoked Rule" }] } } };
      (sandbox.activeRealmSearchUpdater as (o?: Record<string, unknown>) => void)({ animate: false });
      expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
        "rec_revoked_live",
      ]);

      treeHandler = async () => {
        throw new Error("HTTP 503 populated realm");
      };
      vmState.serverChangeGen = 13;
      await refreshAllFn({ background: true, skipUrlSync: true });
      expect(vmState.realmEntries).toEqual([]);
      expect((vmState.brief as { middleMind: { rules: { items: unknown[] } } }).middleMind.rules.items).toEqual([]);
      expect(sec.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
      expect(sec.querySelector('[data-ui="realm-entries-error"]')).not.toBeNull();
      expect(getVisibleFn()).toEqual([]);

      // Open Reader independence: when openEntry is open, /v1/tree 503 must NOT clobber openEntry
      const renderBeforeReader = renderCalls;
      vmState.openEntry = { id: "rec_open_ok", title: "Verified Reader", body: "Intact" };
      vmState.serverChangeGen = 14;
      await refreshAllFn({ background: true, skipUrlSync: true });
      expect((vmState.openEntry as { title: string }).title).toBe("Verified Reader");
      expect(renderCalls).toBe(renderBeforeReader);
    }

    // Part B: Pending Object transition + populated Object view + WS invalidation + /v1/tree 503
    {
      const { doc, body, makeEl } = createFakeDom();
      const card = {
        id: "obj_p12",
        ref: "service:payments",
        kind: "service",
        name: "payments",
        realmPath: "/eng",
        scope: "Payments",
        state: "active",
        aliases: [],
        parents: [],
        children: [],
        rules: [{ id: "r_pay", title: "Pay Rule" }],
        activeDecisions: { items: [{ id: "d_pay", title: "Pay Dec" }], totalCount: 1 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: { id: "nc_pay", narrativeMd: "# Sensitive Narrative" },
        cardFreshness: { status: "fresh", summaryLine: null, reasons: [] },
        unfiledMentionsCount: 0,
      };
      const defObjLs = makeDeferred<unknown>();
      const vmState: Record<string, unknown> = {
        whoami: { actorId: "alice" },
        realms: [{ id: "r1", path: "/eng" }],
        activeRealmPath: "/eng",
        activeTab: "entries",
        navEpoch: 2,
        serverChangeGen: 20,
        objectSyncedChangeGen: 20,
        objectSyncedRef: "service:payments",
        selectRealmSeq: 0,
        foregroundRealmInFlight: 0,
        pulseListSeq: 0,
        pumpPulseRefreshSeq: 0,
        objectEntriesReqSeq: 0,
        selectedObject: card,
        previousObject: null,
        openEntry: null,
        actorActivity: null,
        canvasSearch: { active: false, q: "" },
        objectRevalidating: false,
        objectLoadError: null,
        objectEntryKindFilter: "all",
        objectShowHistory: false,
        objectEntries: [{ id: "rec_pay_revoked", kind: "finding", status: "active", title: "Pay Revoked" }],
        objectEntriesLoadedRef: "service:payments",
        objectEntriesLoadedKind: "all",
        objectEntriesLoadedHistory: false,
        objectEntriesLoading: false,
        objectEntriesError: null,
        objectEntriesTotal: 1,
        objectEntriesCursor: null,
        objectEntriesHasMore: false,
        objectEntriesDesiredCount: 25,
        objectEntriesLoadingMore: false,
        objectEntriesLoadMoreSeq: 0,
        objectStreamSearchQuery: "",
        objectStreamSearchOpen: false,
        objectStreamSearch: { status: "idle", items: [], error: null, syncedChangeGen: 20 },
        objectRulesExpanded: false,
        objectPeersExpanded: false,
        objectMentionsExpanded: false,
        objectMentionsLoading: false,
        objectMentionsItems: [],
        objectDecisionsExpanded: false,
        objectStaleCardExpanded: false,
        objectStaleCardLoading: false,
        objectStaleCardHistoricMd: null,
        objectStaleCardHistoricCardId: null,
        navProgressActive: false,
      };
      const sandbox: Record<string, unknown> = {
        document: doc,
        window: { location: { origin: "http://127.0.0.1:3800" } },
        state: vmState,
        activeObjectStreamSearchUpdater: null,
        activeObjectNarrativeMarkdownEl: null,
        teardownObjectNarrativeMarkdown: () => {},
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        iconForObjectKind: () => makeEl("svg"),
        objectKindLabel: (k: string) => k,
        objectStateLabel: (s: string) => s,
        formatRelativeTime: () => "today",
        formatFreshnessSummary: () => "",
        canCookieWriteInRealm: () => true,
        getObjectActivePeers: () => [],
        buildObjectSignalBarEl: () => null,
        buildObjectPeersPanelEl: () => null,
        buildObjectBriefSummaryRow: () => makeEl("div"),
        buildStudioEntryRow: (item: { id: string; title: string }) => {
          const row = makeEl("div");
          row.dataset.ui = "studio-entry-row";
          row.dataset.entryId = item.id;
          row.textContent = item.title;
          return row;
        },
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: () => true,
        isSearchServerStale: () => false,
        isObjectStreamSearchStale: () => false,
        openEntryInCenter: async () => {},
        selectObjectByRef: async () => true,
        openWriteModal: () => {},
        openEditObjectModal: () => {},
        loadObjectMentions: async () => {},
        showToast: () => {},
        ensureCollapsedRealmsLoaded: () => {},
        ensureExpandedObjectKindsLoaded: () => {},
        applyPulsePayload: () => {},
        updatePresencePanel: () => {},
        updateActorLiveSectionInPlace: () => {},
        updateContextualPeerViewsInPlace: () => {},
        render: () => {},
        client: {
          ls: () => defObjLs.promise,
          tree: async () => {
            throw new Error("HTTP 503 object tree");
          },
          pulse: { list: async () => ({ pulses: [] }) },
        },
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
          extractBlock(DEFAULT_SHELL_JS, "async function loadObjectEntries("),
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
          extractBlock(DEFAULT_SHELL_JS, "async function refreshAll("),
        ].join("\n\n"),
        sandbox,
      );

      const page = (sandbox.buildObjectPage as () => FakeEl)();
      body.appendChild(page);
      const streamWrap = page.querySelector('[data-ui="object-stream-wrap"]')!;
      streamWrap._rectHeight = 300;

      // Pending Object kind switch + WS + /v1/tree 503
      page.querySelector('button[data-kind="decision"]')!.click();
      expect(vmState.objectEntriesLoading).toBe(true);
      expect(streamWrap.style.minHeight).toBe("300px");
      expect(streamWrap.getAttribute("aria-busy")).toBe("true");

      vmState.serverChangeGen = 21;
      await (sandbox.refreshAll as (o?: Record<string, unknown>) => Promise<void>)({
        background: true,
        skipUrlSync: true,
      });
      defObjLs.resolve({ items: [{ id: "rec_stale_pay", kind: "decision", title: "Stale" }], nextCursor: null });
      await flushMicrotasks();

      expect(vmState.objectEntriesLoading).toBe(false);
      expect(vmState.objectRevalidating).toBe(false);
      expect(vmState.objectEntries).toEqual([]);
      expect(vmState.objectEntriesLoadedRef).toBeNull();
      expect((vmState.selectedObject as { rules: unknown[]; narrativeCard: unknown }).rules).toEqual([]);
      expect((vmState.selectedObject as { narrativeCard: unknown }).narrativeCard).toBeNull();
      expect(streamWrap.style.minHeight).toBe("");
      expect(streamWrap.getAttribute("aria-busy")).toBeNull();
      expect(page.querySelector('[data-ui="object-stream-error"]')).not.toBeNull();
      expect(page.querySelector('[data-ui="object-stream-retry"]')).not.toBeNull();
      expect((sandbox.getVisibleListEntries as () => unknown[])()).toEqual([]);
    }

    // Part C: Populated Actor Activity view + WS invalidation + /v1/tree 503 -> evicts revoked rows & shows error
    {
      const { doc, body, makeEl } = createFakeDom();
      const actorPage = makeEl("main");
      actorPage.dataset.ui = "center-actor-page";
      actorPage.dataset.actorId = "bot-p12";
      const histSec = makeEl("section");
      histSec.dataset.ui = "actor-history-section";
      actorPage.appendChild(histSec);
      body.appendChild(actorPage);

      const aa: Record<string, unknown> = {
        actorId: "bot-p12",
        displayName: "Bot P12",
        actorKind: "agent",
        kindFilter: "all",
        syncedKind: "all",
        syncedChangeGen: 30,
        status: "done",
        revalidating: false,
        error: null,
        items: [
          {
            id: "rec_actor_revoked",
            kind: "finding",
            sourceType: "record",
            title: "Revoked Actor Row",
            at: "2026-12-09T10:00:00Z",
            realmPath: "/eng",
            about: [],
          },
        ],
        nextCursor: null,
        hasMore: false,
        desiredCount: 30,
        syncDirty: false,
        syncInFlight: false,
        syncPromise: null,
        syncDebounceTimer: null,
        pendingFilterAnimate: false,
        pendingDelayedLoading: false,
      };
      const vmState: Record<string, unknown> = {
        whoami: { actorId: "alice" },
        realms: [{ id: "r1", path: "/eng" }],
        activeRealmPath: "/eng",
        serverChangeGen: 30,
        selectRealmSeq: 0,
        foregroundRealmInFlight: 0,
        pulseListSeq: 0,
        pumpPulseRefreshSeq: 0,
        actorActivity: aa,
        actorActivityReqSeq: 0,
        openEntry: null,
        selectedObject: null,
        previousObject: null,
        unfiledTriageOpen: false,
        canvasSearch: { active: false, q: "" },
      };
      const sandbox: Record<string, unknown> = {
        document: doc,
        CSS: { escape: (s: string) => s },
        state: vmState,
        actorFilterPointerDown: false,
        actorLiveDeferredWhilePressed: false,
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        normalizeActorKey: (v: string) => String(v || "").trim().toLowerCase(),
        getActorLivePulses: () => [],
        populateActorHeaderIdentity: () => {},
        buildActorLiveSectionBody: () => makeEl("div"),
        captureActorLiveHostFocus: () => null,
        restoreActorLiveHostFocus: () => {},
        captureActorHistoryFocus: () => null,
        restoreActorHistoryFocus: () => {},
        getFilteredActorActivityItems: () => (aa.items as unknown[]) || [],
        formatActorDayBucketLabel: () => "Today",
        formatCompactActionTime: () => "10:00",
        formatStamp: (v: string) => v,
        formatHumanRealmPath: (p: string) => p,
        ensureCollapsedRealmsLoaded: () => {},
        ensureExpandedObjectKindsLoaded: () => {},
        applyPulsePayload: () => {},
        updatePresencePanel: () => {},
        updateActorLiveSectionInPlace: () => {},
        updateContextualPeerViewsInPlace: () => {},
        render: () => {},
        client: {
          tree: async () => {
            throw new Error("HTTP 503 actor tree");
          },
          pulse: { list: async () => ({ pulses: [] }) },
        },
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function isActorActivityActiveCenterView("),
          extractBlock(DEFAULT_SHELL_JS, "function commitActorActivityUiIfVisible("),
          extractBlock(DEFAULT_SHELL_JS, "function populateActorHistorySection("),
          extractBlock(DEFAULT_SHELL_JS, "function hydrateActorActivityPageInPlace("),
          extractBlock(DEFAULT_SHELL_JS, "async function refreshAll("),
        ].join("\n\n"),
        sandbox,
      );

      (sandbox.populateActorHistorySection as (sec: FakeEl, a: Record<string, unknown>) => void)(histSec, aa);
      expect(histSec.querySelectorAll('[data-ui="actor-history-row"]')).toHaveLength(1);

      // WS arrives -> advances serverChangeGen & sets syncDirty -> /v1/tree returns 503
      vmState.serverChangeGen = 31;
      aa.syncDirty = true;
      await (sandbox.refreshAll as (o?: Record<string, unknown>) => Promise<void>)({
        background: true,
        skipUrlSync: true,
      });

      expect(aa.items).toEqual([]);
      expect(aa.status).toBe("error");
      expect(aa.revalidating).toBe(false);
      expect(aa.error).toBe("HTTP 503 actor tree");
      expect(histSec.querySelectorAll('[data-ui="actor-history-row"]')).toHaveLength(0);
      expect(histSec.querySelector('[data-ui="actor-history-error"]')).not.toBeNull();
    }
  });

  it("R1 Regression (P1-3): Actor Activity monotonic actorActivityReqSeq rejects ABA stale responses AND stale 503 errors without disturbing Decision #2 hold/busy/animation", async () => {
    const { doc, body, makeEl } = createFakeDom();
    const actorPage = makeEl("main");
    actorPage.dataset.ui = "center-actor-page";
    actorPage.dataset.actorId = "bot-aba";
    const histSec = makeEl("section");
    histSec.dataset.ui = "actor-history-section";
    actorPage.appendChild(histSec);
    body.appendChild(actorPage);

    let activityHandler: (id: string, opts: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      nextCursor: null,
    });
    const aa: Record<string, unknown> = {
      actorId: "bot-aba",
      displayName: "Bot ABA",
      actorKind: "agent",
      kindFilter: "all",
      syncedKind: "all",
      syncedChangeGen: 7,
      status: "done",
      revalidating: false,
      error: null,
      items: [
        {
          id: "rec_init",
          kind: "finding",
          sourceType: "record",
          title: "Initial Row",
          at: "2026-12-09T10:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: null,
      hasMore: false,
      desiredCount: 30,
      syncDirty: false,
      syncInFlight: false,
      syncPromise: null,
      syncDebounceTimer: null,
      pendingFilterAnimate: false,
      pendingDelayedLoading: false,
    };
    const vmState: Record<string, unknown> = {
      serverChangeGen: 7,
      actorActivity: aa,
      actorActivityReqSeq: 0,
      openEntry: null,
      selectedObject: null,
      unfiledTriageOpen: false,
      canvasSearch: { active: false, q: "" },
    };
    const sandbox: Record<string, unknown> = {
      document: doc,
      CSS: { escape: (s: string) => s },
      state: vmState,
      ACTOR_ACTIVITY_PAGE_SIZE: 30,
      ACTOR_ACTIVITY_REFRESH_PAGE_SIZE: 50,
      ACTOR_ACTIVITY_DEEP_DEBOUNCE_MS: 0,
      actorFilterPointerDown: false,
      actorLiveDeferredWhilePressed: false,
      setTimeout,
      clearTimeout,
      client: {
        actors: {
          activity: (id: string, opts: Record<string, unknown>) => activityHandler(id, opts),
        },
      },
      ICONS: makeIconsProxy(makeEl),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      normalizeActorKey: (v: string) => String(v || "").trim().toLowerCase(),
      getActorLivePulses: () => [],
      populateActorHeaderIdentity: () => {},
      buildActorLiveSectionBody: () => makeEl("div"),
      captureActorLiveHostFocus: () => null,
      restoreActorLiveHostFocus: () => {},
      captureActorHistoryFocus: () => null,
      restoreActorHistoryFocus: () => {},
      getFilteredActorActivityItems: () => (aa.items as unknown[]) || [],
      formatActorDayBucketLabel: () => "Today",
      formatCompactActionTime: () => "10:00",
      formatStamp: (v: string) => v,
      formatHumanRealmPath: (p: string) => p,
      actorActivityItemsSignature: (items: Array<{ id: string }>) => items.map((x) => x.id).join(","),
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      openEntryInCenter: async () => {},
      selectObjectByRef: async () => {},
      selectRealm: async () => {},
      render: () => {},
    };
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isActorActivityActiveCenterView("),
        extractBlock(DEFAULT_SHELL_JS, "function commitActorActivityUiIfVisible("),
        extractBlock(DEFAULT_SHELL_JS, "function requestActorActivitySync("),
        extractBlock(DEFAULT_SHELL_JS, "function runActorActivitySync("),
        extractBlock(DEFAULT_SHELL_JS, "function populateActorHistorySection("),
        extractBlock(DEFAULT_SHELL_JS, "function hydrateActorActivityPageInPlace("),
      ].join("\n\n"),
      sandbox,
    );

    (sandbox.populateActorHistorySection as (sec: FakeEl, a: Record<string, unknown>) => void)(histSec, aa);
    const histBody = histSec.querySelector('[data-ui="actor-history-body"]')!;
    histBody._rectHeight = 260;
    const btnDec = histSec.querySelector('[data-ui="actor-kind-filter"][data-kind-filter="decision"]')!;
    const btnFind = histSec.querySelector('[data-ui="actor-kind-filter"][data-kind-filter="finding"]')!;
    const btnAll = histSec.querySelector('[data-ui="actor-kind-filter"][data-kind-filter="all"]')!;

    // Case 1: ABA Decision #1 (held) -> Finding (held) -> Decision #2 (held); Decision #1 resolves with stale row
    const defDec1 = makeDeferred<unknown>();
    const defFind1 = makeDeferred<unknown>();
    const defDec2 = makeDeferred<unknown>();
    let decCalls = 0;
    activityHandler = (_id, opts) => {
      if (opts.kind === "decision") {
        decCalls += 1;
        return decCalls === 1 ? defDec1.promise : defDec2.promise;
      }
      return defFind1.promise;
    };

    btnDec.click();
    btnFind.click();
    btnDec.click();

    defDec1.resolve({
      actor: { id: "bot-aba", displayName: "Bot ABA", kind: "agent" },
      items: [
        {
          id: "rec_aba_stale_dec1",
          kind: "decision",
          sourceType: "record",
          title: "Stale Dec 1",
          at: "2026-12-09T10:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: null,
    });
    await flushMicrotasks();

    expect(aa.items).toEqual([]);
    expect(aa.status).toBe("loading");
    expect(histBody.style.minHeight).toBe("260px");
    expect(histBody.getAttribute("aria-busy")).toBe("true");
    expect(histBody.classList.contains("meru-panel-enter")).toBe(false);
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]')).toHaveLength(0);

    // Resolve winning Decision #2
    defDec2.resolve({
      actor: { id: "bot-aba", displayName: "Bot ABA", kind: "agent" },
      items: [
        {
          id: "rec_aba_win_dec2",
          kind: "decision",
          sourceType: "record",
          title: "Fresh Dec 2",
          at: "2026-12-09T11:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: null,
    });
    await flushMicrotasks();

    expect(histBody.style.minHeight).toBe("");
    expect(histBody.getAttribute("aria-busy")).toBeNull();
    expect(histBody.classList.contains("meru-panel-enter")).toBe(true);
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_aba_win_dec2",
    ]);

    // Case 2: ABA with 503 error on superseded requests MUST NOT paint 503 under the latest held filter
    histBody._rectHeight = 260;
    const defErrDec1 = makeDeferred<unknown>();
    const defErrFind = makeDeferred<unknown>();
    const defErrDec2 = makeDeferred<unknown>();
    let errDecCalls = 0;
    activityHandler = (_id, opts) => {
      if (opts.kind === "decision") {
        errDecCalls += 1;
        return errDecCalls === 1 ? defErrDec1.promise : defErrDec2.promise;
      }
      return defErrFind.promise;
    };

    btnAll.click(); // move away from decision first
    btnDec.click();
    btnFind.click();
    btnDec.click();

    defErrDec1.reject(new Error("HTTP 503 stale dec1"));
    defErrFind.reject(new Error("HTTP 503 stale finding"));
    await flushMicrotasks();

    expect(aa.status).toBe("loading");
    expect(aa.error).toBeNull();
    expect(histBody.querySelector('[data-ui="actor-history-error"]')).toBeNull();
    expect(histBody.style.minHeight).toBe("260px");
    expect(histBody.getAttribute("aria-busy")).toBe("true");
    expect(histBody.classList.contains("meru-panel-enter")).toBe(false);

    defErrDec2.resolve({
      actor: { id: "bot-aba", displayName: "Bot ABA", kind: "agent" },
      items: [
        {
          id: "rec_aba_after_err_win",
          kind: "decision",
          sourceType: "record",
          title: "Recovered Dec 2",
          at: "2026-12-09T12:00:00Z",
          realmPath: "/eng",
          about: [],
        },
      ],
      nextCursor: null,
    });
    await flushMicrotasks();

    expect(histBody.querySelector('[data-ui="actor-history-error"]')).toBeNull();
    expect(histBody.querySelectorAll('[data-ui="actor-history-row"]').map((r) => r.dataset.entryId)).toEqual([
      "rec_aba_after_err_win",
    ]);
  });

  it("R1 Regression (P1-4): Reader return refuses cached reuse while unlink/compose is pending AND after Reader link/unlink succeeds without WS on Actor Activity", async () => {
    // Part A: Pending unlink from Object A -> Back before ack -> triggers Object revalidation (not reused)
    {
      const defUnlink = makeDeferred<unknown>();
      const selectObjectCalls: unknown[][] = [];
      const vmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 15,
        openEntry: { id: "rec_u1", title: "Linked Rec", objectRefs: [{ ref: "service:billing" }] },
        previousObject: {
          id: "obj_bill",
          ref: "service:billing",
          kind: "service",
          name: "billing",
          rules: [{ id: "r1", title: "Rule" }],
          activeDecisions: { items: [{ id: "d1" }], totalCount: 1 },
          recentProposals: { items: [], totalCount: 0, olderCount: 0 },
          pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
          narrativeCard: { id: "nc1", narrativeMd: "# Billing" },
        },
        selectedObject: null,
        actorActivity: null,
        canvasSearch: { active: false, q: "" },
        objectSyncedRef: "service:billing",
        objectSyncedChangeGen: 15,
        objectRevalidating: false,
        objectLoadError: null,
        objectEntries: [{ id: "rec_u1", title: "Linked Rec" }],
        objectEntriesLoadedRef: "service:billing",
        objectEntriesLoading: false,
        objectEntriesError: null,
        objectEntriesLoadingMore: false,
        objectEntriesLoadedKind: "all",
        objectEntryKindFilter: "all",
        objectEntriesLoadedHistory: false,
        objectShowHistory: false,
        objectStreamSearchQuery: "",
        objectStreamSearch: { status: "idle", items: [], error: null, seq: 0 },
        objectMentionsExpanded: false,
        objectMentionsLoading: false,
        objectStaleCardExpanded: false,
        objectStaleCardLoading: false,
        readerObjectMutatingRefs: new Set<string>(),
        readerObjectError: null,
        writeSubmitting: false,
        inspectorPinned: false,
        popover: null,
      };
      const sandbox: Record<string, unknown> = {
        state: vmState,
        ACTOR_ACTIVITY_PAGE_SIZE: 30,
        client: {
          objects: {
            unlink: () => defUnlink.promise,
          },
          brief: async () => ({ refType: "realm", brief: {} }),
        },
        advanceNavEpoch: () => {
          vmState.navEpoch = (vmState.navEpoch as number) + 1;
          return vmState.navEpoch;
        },
        invalidateAttachmentPreview: () => {},
        teardownStudioReader: () => {},
        syncUrlFromState: () => {},
        render: () => {},
        renderWithNav: () => {},
        syncStudioSelfCursor: async () => {},
        startWorkspaceNavProgress: () => 1,
        stopWorkspaceNavProgress: () => {},
        selectObjectByRef: (...a: unknown[]) => {
          selectObjectCalls.push(a);
          return Promise.resolve(true);
        },
        fetchFlatEntry: async () => null,
        loadRealmEntries: async () => ({ ok: true }),
        loadUnfiledEntries: async () => {},
        cacheObjectScopesFromBriefAndRealm: () => {},
        showToast: () => {},
        st: (k: string) => k,
        formatApiErrorByCode: () => "err",
        extractErrorTryCmd: () => null,
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "async function refreshAfterEntryObjectMutation("),
          extractBlock(DEFAULT_SHELL_JS, "async function unlinkReaderEntryObject("),
          extractBlock(DEFAULT_SHELL_JS, "function closeReaderToList("),
        ].join("\n\n"),
        sandbox,
      );

      const unlinkP = (sandbox.unlinkReaderEntryObject as (id: string, ref: string) => Promise<void>)(
        "rec_u1",
        "service:billing",
      );
      expect((vmState.readerObjectMutatingRefs as Set<string>).size).toBe(1);
      expect(vmState.objectSyncedChangeGen).toBe(-1);

      // Press Back while unlink is STILL pending & unacknowledged
      (sandbox.closeReaderToList as () => void)();
      expect(vmState.objectEntries).toEqual([]);
      expect((vmState.selectedObject as { narrativeCard: unknown }).narrativeCard).toBeNull();
      expect(vmState.objectRevalidating).toBe(true);
      expect(selectObjectCalls).toHaveLength(1);

      // Now unlink resolves -> triggers post-ack Object refresh too
      defUnlink.resolve({ ok: true });
      await unlinkP;
      expect((vmState.readerObjectMutatingRefs as Set<string>).size).toBe(0);
      expect(selectObjectCalls.length).toBeGreaterThanOrEqual(2);
    }

    // Part B: Actor Activity + Reader link/unlink succeeds with WS unavailable -> Back MUST revalidate Actor Activity
    {
      const actorSyncCalls: unknown[][] = [];
      const aa = {
        actorId: "bot-mut",
        status: "done",
        error: null,
        revalidating: false,
        syncDirty: false,
        syncInFlight: false,
        syncedChangeGen: 15,
        syncedKind: "all",
        kindFilter: "all",
        items: [{ id: "rec_a1", about: ["service:billing"] }],
        nextCursor: null,
        hasMore: false,
        desiredCount: 30,
      };
      const vmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 15,
        openEntry: { id: "rec_a1", title: "Rec A1" },
        previousObject: null,
        selectedObject: null,
        actorActivity: aa,
        canvasSearch: { active: false, q: "" },
        readerObjectMutatingRefs: new Set<string>(),
        readerObjectError: null,
        writeSubmitting: false,
        unfiledTriageOpen: false,
        unfiledEntriesRealmPath: null,
        inspectorPinned: false,
        popover: null,
      };
      const sandbox: Record<string, unknown> = {
        state: vmState,
        ACTOR_ACTIVITY_PAGE_SIZE: 30,
        client: {
          objects: {
            unlink: async () => ({ ok: true }),
          },
          brief: async () => ({ refType: "realm", brief: {} }),
        },
        advanceNavEpoch: () => {
          vmState.navEpoch = (vmState.navEpoch as number) + 1;
          return vmState.navEpoch;
        },
        invalidateAttachmentPreview: () => {},
        teardownStudioReader: () => {},
        syncUrlFromState: () => {},
        render: () => {},
        renderWithNav: () => {},
        syncStudioSelfCursor: async () => {},
        startWorkspaceNavProgress: () => 1,
        stopWorkspaceNavProgress: () => {},
        requestActorActivitySync: (...a: unknown[]) => {
          actorSyncCalls.push(a);
          return Promise.resolve(true);
        },
        fetchFlatEntry: async () => ({ flat: { id: "rec_a1", objectRefs: [] }, chainRes: null }),
        loadRealmEntries: async () => ({ ok: true }),
        loadUnfiledEntries: async () => {},
        cacheObjectScopesFromBriefAndRealm: () => {},
        showToast: () => {},
        st: (k: string) => k,
        formatApiErrorByCode: () => "err",
        extractErrorTryCmd: () => null,
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "async function refreshAfterEntryObjectMutation("),
          extractBlock(DEFAULT_SHELL_JS, "async function unlinkReaderEntryObject("),
          extractBlock(DEFAULT_SHELL_JS, "function closeReaderToList("),
        ].join("\n\n"),
        sandbox,
      );

      // Unlink completes with WS unavailable (serverChangeGen stays 15!)
      await (sandbox.unlinkReaderEntryObject as (id: string, ref: string) => Promise<void>)(
        "rec_a1",
        "service:billing",
      );
      expect(aa.syncDirty).toBe(true);

      // Back -> MUST NOT reuse stale Actor snapshot!
      (sandbox.closeReaderToList as () => void)();
      expect(aa.items).toEqual([]);
      expect(aa.revalidating).toBe(true);
      expect(actorSyncCalls).toHaveLength(1);
    }

    // Part C: Compose pending (writeSubmitting = true, client.write held) -> invalidates immediately & Back does NOT reuse
    {
      const defWrite = makeDeferred<unknown>();
      const selectObjectCalls: unknown[][] = [];
      const vmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 20,
        openEntry: { id: "rec_open" },
        previousObject: {
          id: "obj_c",
          ref: "service:compose-svc",
          kind: "service",
          name: "compose-svc",
          rules: [{ id: "r1" }],
          activeDecisions: { items: [], totalCount: 0 },
          recentProposals: { items: [], totalCount: 0, olderCount: 0 },
          pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
          narrativeCard: { id: "nc", narrativeMd: "# Compose" },
        },
        selectedObject: null,
        actorActivity: { syncDirty: false },
        canvasSearch: { active: false, q: "" },
        objectSyncedRef: "service:compose-svc",
        objectSyncedChangeGen: 20,
        objectRevalidating: false,
        objectLoadError: null,
        objectEntries: [{ id: "rec_open" }],
        objectEntriesLoadedRef: "service:compose-svc",
        objectEntriesLoading: false,
        objectEntriesError: null,
        objectEntriesLoadingMore: false,
        objectEntriesLoadedKind: "all",
        objectEntryKindFilter: "all",
        objectEntriesLoadedHistory: false,
        objectShowHistory: false,
        objectStreamSearchQuery: "",
        objectStreamSearch: { status: "idle", items: [], error: null, seq: 0 },
        objectMentionsExpanded: false,
        objectMentionsLoading: false,
        objectStaleCardExpanded: false,
        objectStaleCardLoading: false,
        readerObjectMutatingRefs: new Set<string>(),
        writeKind: "decision",
        writeTitle: "New Decision",
        writeBody: "Body",
        writeTargetRealmPath: "/eng",
        writeSupersedes: [],
        writeAbout: ["service:compose-svc"],
        writeSubmitting: false,
        writeError: null,
        inspectorPinned: false,
      };
      const sandbox: Record<string, unknown> = {
        state: vmState,
        ACTOR_ACTIVITY_PAGE_SIZE: 30,
        client: {
          write: () => defWrite.promise,
        },
        advanceNavEpoch: () => {
          vmState.navEpoch = (vmState.navEpoch as number) + 1;
          return vmState.navEpoch;
        },
        invalidateAttachmentPreview: () => {},
        teardownStudioReader: () => {},
        syncUrlFromState: () => {},
        render: () => {},
        renderWithNav: () => {},
        renderModalLayer: () => {},
        closeModal: () => {},
        showToast: () => {},
        st: (k: string) => k,
        refreshAll: async () => {},
        syncStudioSelfCursor: async () => {},
        startWorkspaceNavProgress: () => 1,
        stopWorkspaceNavProgress: () => {},
        selectObjectByRef: (...a: unknown[]) => {
          selectObjectCalls.push(a);
          return Promise.resolve(true);
        },
        parseSecretGuardError: () => null,
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "async function submitComposer("),
          extractBlock(DEFAULT_SHELL_JS, "function closeReaderToList("),
        ].join("\n\n"),
        sandbox,
      );

      void (sandbox.submitComposer as () => Promise<void>)();
      expect(vmState.writeSubmitting).toBe(true);
      expect(vmState.objectSyncedChangeGen).toBe(-1);
      expect((vmState.actorActivity as { syncDirty: boolean }).syncDirty).toBe(true);

      (sandbox.closeReaderToList as () => void)();
      expect(vmState.objectEntries).toEqual([]);
      expect(vmState.objectRevalidating).toBe(true);
      expect(selectObjectCalls).toHaveLength(1);
    }
  });

  it("R1 Regression (P2-1, P2-2 & P2-3): Scoped search Retry/Load-More restart suppress .meru-panel-enter, peer refresh preserves signal-rules-btn focus, focused objects-filter-input survives 4->3 shrink & reduced-motion covers .object-dir-chev", async () => {
    // P2-1a: Realm inline search Retry & Load More generation restart MUST NOT replay .meru-panel-enter
    {
      const { doc, body, makeEl } = createFakeDom();
      const wsScroll = makeEl("div");
      wsScroll.className = "workspace-scroll";
      body.appendChild(wsScroll);

      let searchHandler: (q: string, p: Record<string, unknown>) => Promise<unknown> = async () => ({
        items: [],
        highlights: {},
        nextCursor: null,
      });
      const vmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        activeTab: "entries",
        navEpoch: 1,
        serverChangeGen: 10,
        realmSyncedChangeGen: 10,
        entriesReqSeq: 0,
        entryKindFilter: "all",
        entrySearchFilter: "atlas",
        showLedgerHistory: false,
        realmEntries: [{ id: "rec_1", kind: "finding", status: "active", title: "One", realmPath: "/eng" }],
        realmEntriesLoadedKind: "all",
        realmEntriesLoadedHistory: false,
        realmEntriesLoading: false,
        realmEntriesRevalidating: false,
        realmEntriesError: null,
        realmEntriesTotal: 1,
        realmEntriesCursor: null,
        realmEntriesHasMore: false,
        realmEntriesDesiredCount: 25,
        realmEntriesLoadingMore: false,
        realmEntriesLoadMoreSeq: 0,
        realmSearch: {
          seq: 1,
          status: "error",
          error: "search 503",
          items: [],
          highlights: {},
          nextCursor: null,
          hasMore: false,
          executedQuery: "atlas",
          executedSignature: "",
          syncedChangeGen: -1,
          targetKey: "/eng",
          abortController: null,
          loadMoreAbortController: null,
          debounceTimer: null,
        },
      };
      const sandbox: Record<string, unknown> = {
        document: doc,
        state: vmState,
        AbortController,
        setTimeout,
        clearTimeout,
        activeRealmSearchUpdater: null,
        realmSearchDebounceTimer: null,
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: (q: string) => String(q || "").trim().length >= 2,
        isSearchServerStale: (s: { syncedChangeGen?: number }) =>
          typeof s?.syncedChangeGen === "number" && s.syncedChangeGen !== vmState.serverChangeGen,
        buildStudioEntryRow: (item: { id: string; title: string }) => {
          const row = makeEl("div");
          row.dataset.ui = "studio-entry-row";
          row.dataset.entryId = item.id;
          row.textContent = item.title;
          return row;
        },
        buildRealmPeersStrip: () => null,
        buildRulesWhisperBanner: () => null,
        openWriteModal: () => {},
        client: {
          search: (q: string, p: Record<string, unknown>) => searchHandler(q, p),
          ls: async () => ({ items: [], totalMatched: 0, nextCursor: null }),
        },
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function buildRealmSearchSignature("),
          extractBlock(DEFAULT_SHELL_JS, "function isRealmSearchStale("),
          extractBlock(DEFAULT_SHELL_JS, "function cancelPendingRealmSearchTimer("),
          extractBlock(DEFAULT_SHELL_JS, "function abortInFlightRealmSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function resetRealmSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function scheduleRealmSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function runRealmEntriesSearch("),
          extractBlock(DEFAULT_SHELL_JS, "async function loadMoreRealmEntriesSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
          extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
          extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
        ].join("\n\n"),
        sandbox,
      );

      const sec = (sandbox.buildEntriesSection as (r: unknown[], rc: Record<string, unknown>) => FakeEl)(
        [],
        { directEntries: 1, subtreeConclusions: 1 },
      );
      wsScroll.appendChild(sec);

      // Click Retry -> immediate loading (no delayed) & NO .meru-panel-enter on recovery
      const defRetry = makeDeferred<unknown>();
      searchHandler = () => defRetry.promise;
      sec.querySelector('[data-ui="realm-search-retry"]')!.click();
      expect(
        sec.querySelector('[data-ui="realm-search-loading"]')!.classList.contains("meru-loading-delayed"),
      ).toBe(false);
      defRetry.resolve({
        items: [{ id: "rec_rs_1", kind: "finding", status: "active", title: "Atlas 1", realmPath: "/eng" }],
        highlights: {},
        nextCursor: "cur_rs_2",
      });
      await flushMicrotasks();
      expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);

      // Load More with generation change -> restarts search without .meru-panel-enter
      const defLm = makeDeferred<unknown>();
      const defRestart = makeDeferred<unknown>();
      let lmStep = 0;
      searchHandler = () => {
        lmStep += 1;
        return lmStep === 1 ? defLm.promise : defRestart.promise;
      };
      sec.querySelector('[data-ui="realm-search-load-more"]')!.click();
      vmState.serverChangeGen = 11;
      defLm.resolve({ items: [], highlights: {}, nextCursor: null });
      await flushMicrotasks();
      defRestart.resolve({
        items: [{ id: "rec_rs_fresh", kind: "finding", status: "active", title: "Atlas Fresh", realmPath: "/eng" }],
        highlights: {},
        nextCursor: null,
      });
      await flushMicrotasks();
      expect(sec.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
        "rec_rs_fresh",
      ]);
      expect(sec.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);
    }

    // P2-1b: Object stream search Retry & Load More generation restart MUST NOT replay .meru-panel-enter
    {
      const { doc, body, makeEl } = createFakeDom();
      let searchHandler: (q: string, p: Record<string, unknown>) => Promise<unknown> = async () => ({
        items: [],
        highlights: {},
        nextCursor: null,
      });
      const card = {
        id: "obj_p21",
        ref: "service:search-obj",
        kind: "service",
        name: "search-obj",
        realmPath: "/eng",
        scope: "Search Obj",
        state: "active",
        aliases: [],
        parents: [],
        children: [],
        rules: [],
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
        cardFreshness: { status: "fresh", summaryLine: null, reasons: [] },
        unfiledMentionsCount: 0,
      };
      const vmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 10,
        objectSyncedChangeGen: 10,
        objectSyncedRef: "service:search-obj",
        selectedObject: card,
        objectRevalidating: false,
        objectLoadError: null,
        objectEntryKindFilter: "all",
        objectShowHistory: false,
        objectEntries: [],
        objectEntriesLoadedRef: "service:search-obj",
        objectEntriesLoadedKind: "all",
        objectEntriesLoadedHistory: false,
        objectEntriesLoading: false,
        objectEntriesError: null,
        objectStreamSearchQuery: "token",
        objectStreamSearchOpen: true,
        objectStreamSearch: {
          seq: 1,
          status: "error",
          error: "obj search 503",
          items: [],
          highlights: {},
          nextCursor: null,
          hasMore: false,
          executedQuery: "token",
          executedSignature: "",
          syncedChangeGen: -1,
          targetKey: "service:search-obj",
          abortController: null,
          loadMoreAbortController: null,
          debounceTimer: null,
        },
        objectRulesExpanded: false,
        objectPeersExpanded: false,
        objectMentionsExpanded: false,
        objectMentionsLoading: false,
        objectMentionsItems: [],
        objectDecisionsExpanded: false,
        objectStaleCardExpanded: false,
        objectStaleCardLoading: false,
        objectStaleCardHistoricMd: null,
        objectStaleCardHistoricCardId: null,
        navProgressActive: false,
      };
      const sandbox: Record<string, unknown> = {
        document: doc,
        window: { location: { origin: "http://127.0.0.1:3800" } },
        state: vmState,
        AbortController,
        setTimeout,
        clearTimeout,
        activeObjectStreamSearchUpdater: null,
        objectStreamSearchDebounceTimer: null,
        activeObjectNarrativeMarkdownEl: null,
        teardownObjectNarrativeMarkdown: () => {},
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        iconForObjectKind: () => makeEl("svg"),
        objectKindLabel: (k: string) => k,
        objectStateLabel: (s: string) => s,
        formatRelativeTime: () => "today",
        formatFreshnessSummary: () => "",
        canCookieWriteInRealm: () => true,
        getObjectActivePeers: () => [],
        buildObjectSignalBarEl: () => null,
        buildObjectPeersPanelEl: () => null,
        buildObjectBriefSummaryRow: () => makeEl("div"),
        buildStudioEntryRow: (item: { id: string; title: string }) => {
          const row = makeEl("div");
          row.dataset.ui = "studio-entry-row";
          row.dataset.entryId = item.id;
          row.textContent = item.title;
          return row;
        },
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: (q: string) => String(q || "").trim().length >= 2,
        isSearchServerStale: (s: { syncedChangeGen?: number }) =>
          typeof s?.syncedChangeGen === "number" && s.syncedChangeGen !== vmState.serverChangeGen,
        openEntryInCenter: async () => {},
        selectObjectByRef: async () => true,
        openWriteModal: () => {},
        openEditObjectModal: () => {},
        loadObjectMentions: async () => {},
        showToast: () => {},
        client: {
          search: (q: string, p: Record<string, unknown>) => searchHandler(q, p),
          ls: async () => ({ items: [], totalMatched: 0, nextCursor: null }),
        },
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectStreamSearchSignature("),
          extractBlock(DEFAULT_SHELL_JS, "function isObjectStreamSearchStale("),
          extractBlock(DEFAULT_SHELL_JS, "function cancelPendingObjectStreamSearchTimer("),
          extractBlock(DEFAULT_SHELL_JS, "function abortInFlightObjectStreamSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function resetObjectStreamSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function scheduleObjectStreamSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function runObjectStreamSearch("),
          extractBlock(DEFAULT_SHELL_JS, "async function loadMoreObjectStreamSearch("),
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
        ].join("\n\n"),
        sandbox,
      );

      const page = (sandbox.buildObjectPage as () => FakeEl)();
      body.appendChild(page);

      // Retry recovery MUST NOT animate
      const defObjRetry = makeDeferred<unknown>();
      searchHandler = () => defObjRetry.promise;
      page.querySelector('[data-ui="object-search-retry"]')!.click();
      defObjRetry.resolve({
        items: [{ id: "rec_os_1", kind: "finding", status: "active", title: "Token 1" }],
        highlights: {},
        nextCursor: "cur_os_2",
      });
      await flushMicrotasks();
      expect(page.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);

      // Load More generation restart MUST NOT animate
      const defObjLm = makeDeferred<unknown>();
      const defObjRestart = makeDeferred<unknown>();
      let osStep = 0;
      searchHandler = () => {
        osStep += 1;
        return osStep === 1 ? defObjLm.promise : defObjRestart.promise;
      };
      page.querySelector('[data-ui="object-search-load-more"]')!.click();
      vmState.serverChangeGen = 11;
      defObjLm.resolve({ items: [], highlights: {}, nextCursor: null });
      await flushMicrotasks();
      defObjRestart.resolve({
        items: [{ id: "rec_os_fresh", kind: "finding", status: "active", title: "Token Fresh" }],
        highlights: {},
        nextCursor: null,
      });
      await flushMicrotasks();
      expect(page.querySelectorAll('[data-ui="studio-entry-row"]').map((r) => r.dataset.entryId)).toEqual([
        "rec_os_fresh",
      ]);
      expect(page.querySelector(".entry-list")!.classList.contains("meru-panel-enter")).toBe(false);
    }

    // P2-2a: Peer refresh preserves keyboard focus on signal-rules-btn
    {
      const { doc, body, makeEl } = createFakeDom();
      let peerCount = 1;
      const card = {
        id: "obj_focus",
        ref: "service:focus-svc",
        kind: "service",
        name: "focus-svc",
        realmPath: "/eng",
        scope: "Focus test",
        state: "active",
        aliases: [],
        parents: [],
        children: [],
        rules: [{ id: "r1", title: "Always verify", source: "realm", realmPath: "/eng" }],
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
        cardFreshness: { status: "fresh", summaryLine: null, reasons: [] },
        unfiledMentionsCount: 0,
      };
      const vmState: Record<string, unknown> = {
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 1,
        selectedObject: card,
        openEntry: null,
        selectedEntry: null,
        objectRulesExpanded: false,
        objectPeersExpanded: false,
        objectMentionsExpanded: false,
        objectMentionsLoading: false,
        objectMentionsItems: [],
        objectDecisionsExpanded: false,
        objectStaleCardExpanded: false,
        objectStaleCardLoading: false,
        objectEntries: [],
        objectEntriesLoading: false,
        objectEntriesError: null,
        objectEntriesLoadedKind: "all",
        objectEntryKindFilter: "all",
        objectEntriesLoadedHistory: false,
        objectShowHistory: false,
        objectRevalidating: false,
        objectLoadError: null,
        objectStreamSearchQuery: "",
        objectStreamSearchOpen: false,
        objectStreamSearch: { status: "idle", items: [], error: null },
        navProgressActive: false,
      };
      const sandbox: Record<string, unknown> = {
        document: doc,
        CSS: { escape: (s: string) => s },
        window: { location: { origin: "http://127.0.0.1:3800" } },
        state: vmState,
        activeObjectStreamSearchUpdater: null,
        activeObjectNarrativeMarkdownEl: null,
        teardownObjectNarrativeMarkdown: () => {},
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        fmtNum: (n: number) => String(n),
        iconForObjectKind: () => makeEl("svg"),
        objectKindLabel: (k: string) => k,
        objectStateLabel: (s: string) => s,
        formatRelativeTime: () => "today",
        formatFreshnessSummary: () => "",
        canCookieWriteInRealm: () => true,
        getObjectActivePeers: () =>
          Array.from({ length: peerCount }, (_, i) => ({ sessionId: `s_${i}`, actorId: `a_${i}` })),
        buildObjectPeersPanelEl: () => null,
        buildObjectBriefSummaryRow: () => makeEl("div"),
        buildStudioEntryRow: () => makeEl("div"),
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void, cls = "") => {
          const b = makeEl("button");
          b.type = "button";
          b.className = cls;
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        isImeComposingEvent: () => false,
        meetsAutoSearchMinQuery: () => true,
        isSearchServerStale: () => false,
        isObjectStreamSearchStale: () => false,
        openEntryInCenter: async () => {},
        selectObjectByRef: async () => {},
        openWriteModal: () => {},
        openEditObjectModal: () => {},
        loadObjectMentions: async () => {},
        showToast: () => {},
        render: () => {},
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectSignalBarEl("),
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
          extractBlock(DEFAULT_SHELL_JS, "function updateContextualPeerViewsInPlace("),
        ].join("\n\n"),
        sandbox,
      );

      const page = (sandbox.buildObjectPage as () => FakeEl)();
      body.appendChild(page);
      const oldRulesBtn = page.querySelector('[data-ui="signal-rules-btn"]')!;
      oldRulesBtn.focus();
      oldRulesBtn.click();
      expect(vmState.objectRulesExpanded).toBe(true);
      expect(page.querySelector('[data-ui="object-rules-panel"]')).not.toBeNull();

      // Peer pulse arrives -> replaces signal bar in place
      peerCount = 2;
      (sandbox.updateContextualPeerViewsInPlace as () => void)();
      const newRulesBtn = page.querySelector('[data-ui="signal-rules-btn"]')!;
      expect(newRulesBtn).not.toBe(oldRulesBtn);
      expect(newRulesBtn.getAttribute("aria-expanded")).toBe("true");
      expect(doc.activeElement).toBe(newRulesBtn);
      expect(newRulesBtn.focusCalls).toHaveLength(1);
      expect(newRulesBtn.focusCalls[0]!.opts).toEqual({ preventScroll: true });
    }

    // P2-2b: Live refresh shrinking objects from 4 -> 3 keeps focused objects-filter-input mounted & focused
    {
      const { doc, body, makeEl } = createFakeDom();
      const appEl = makeEl("div");
      appEl.id = "app";
      body.appendChild(appEl);

      const renderState: Record<string, unknown> = {
        whoami: { actorId: "alice" },
        activeRealmPath: "/eng",
        lastWorkspaceViewKey: "realm:/eng:objects",
        mobileNavOpen: false,
        sidebarCollapsed: false,
        inspectorOpen: false,
        restoreListScrollPending: false,
        savedListScrollTop: 0,
        pendingScrollActiveObjectIntoView: false,
        objectFilter: "",
        objectsFilterKeepMounted: false,
        objectKindFilter: "all",
        objectScopeCache: new Map(),
        objectAliasesCache: new Map(),
        realmObjects: [
          { id: "o1", ref: "service:a", kind: "service", name: "a", scope: "", aliases: [] },
          { id: "o2", ref: "service:b", kind: "service", name: "b", scope: "", aliases: [] },
          { id: "o3", ref: "service:c", kind: "service", name: "c", scope: "", aliases: [] },
          { id: "o4", ref: "service:d", kind: "service", name: "d", scope: "", aliases: [] },
        ],
      };
      const sandbox: Record<string, unknown> = {
        document: doc,
        app: appEl,
        state: renderState,
        pendingNav: null,
        lastRenderedNavEpoch: 0,
        activeEntranceEl: null,
        deferredRenderPending: false,
        activeTabInkAnim: null,
        ICONS: makeIconsProxy(makeEl),
        st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
        clearEl: (el: FakeEl) => {
          while (el.firstChild) el.removeChild(el.firstChild);
        },
        sortObjectKindGroups: <T extends { kind: string }>(arr: T[]) => arr,
        iconForObjectKind: () => makeEl("svg"),
        objectKindLabel: (k: string) => k,
        fmtNum: (n: number) => String(n),
        makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void) => {
          const b = makeEl("button");
          b.type = "button";
          b.title = title;
          b.addEventListener("click", onClick);
          return b;
        },
        openCreateObjectModal: () => {},
        selectObjectByRef: () => {},
        isObjectInactive: () => false,
        objectStateLabel: (s: string) => s,
        isTabInkAnimationRunning: () => false,
        clearActiveEntrance: () => {},
        captureActiveTabInkTransform: () => null,
        cancelAllSubtreeAnimations: () => {},
        getRenderViewKey: () => "realm:/eng:objects",
        prepareUnderlyingSurfaceRevalidationIfStale: () => null,
        captureSidebarFocusKey: () => null,
        restoreSidebarFocusKey: () => {},
        closeMobileNav: () => {},
        buildWorkspace: () => (sandbox.buildObjectsSection as () => FakeEl)(),
        buildInspector: () => makeEl("aside"),
        buildSidebar: () => {
          const s = makeEl("aside");
          s.className = "studio-sidebar";
          return s;
        },
        buildSidebarResizeHandle: () => makeEl("div"),
        buildTopbar: () => makeEl("header"),
        syncSidebarAccessibility: () => {},
        syncTabInkBar: () => {},
        applyWorkspaceNavTransition: () => {},
        renderPopoverLayer: () => {},
        renderModalLayer: () => {},
        renderAuthScreen: () => makeEl("div"),
      };
      vm.runInNewContext(
        [
          extractBlock(DEFAULT_SHELL_JS, "function buildObjectsSection("),
          extractBlock(DEFAULT_SHELL_JS, "function render("),
        ].join("\n\n"),
        sandbox,
      );
      const renderFn = sandbox.render as () => void;

      renderFn();
      const inp4 = appEl.querySelector('[data-ui="objects-filter-input"]')!;
      expect(inp4).not.toBeNull();
      inp4.focus();

      // Live refresh shrinks objects from 4 -> 3 with blank query while input is focused
      renderState.realmObjects = (renderState.realmObjects as unknown[]).slice(0, 3);
      renderFn();
      const inp3 = appEl.querySelector('[data-ui="objects-filter-input"]')!;
      expect(inp3).not.toBeNull();
      expect(doc.activeElement).toBe(inp3);
      expect(inp3.focusCalls.at(-1)?.opts).toEqual({ preventScroll: true });
      expect(renderState.objectsFilterKeepMounted).toBe(false);

      // Once blurred, subsequent render with 3 objects & blank query hides the input again
      doc.activeElement = null;
      renderFn();
      expect(appEl.querySelector('[data-ui="objects-filter-input"]')).toBeNull();
    }

    // P2-3: Object Directory chevron selector covered by @media (prefers-reduced-motion: reduce)
    const reducedBlock = extractBlock(DEFAULT_SHELL_CSS, "@media (prefers-reduced-motion: reduce)");
    expect(reducedBlock).toContain(".object-dir-chev");
    expect(reducedBlock).toContain(".object-dir-row:hover .object-dir-chev");
    expect(reducedBlock).toContain("transform: none !important;");
  });

  it("R2 Regression (P1-1 & P1-2): late Object A filter response cannot overwrite committed Object B stream, and Canvas Search clears pathAliasMatch/quick-strip chips & provides Retry after WS invalidation + /v1/tree 503", async () => {
    // 1. R2 P1-1: Open A (All/History) -> start nav to B -> resolve B /v1/ls while holding B /v1/show -> toggle A to Current (hold A /v1/ls) -> resolve B show -> release A late ls -> B stream & keyboard entries remain intact!
    const bShowDef = makeDeferred<unknown>();
    const bLsDef = makeDeferred<unknown>();
    const aLateLsDef = makeDeferred<unknown>();
    const vmState: Record<string, unknown> = {
      navEpoch: 1,
      serverChangeGen: 1,
      pumpPulseRefreshSeq: 0,
      pulseApplySeq: 0,
      pulseAppliedRefreshSeq: 0,
      latestAuthoritativePulseById: null,
      openEntry: null,
      focusedEntry: null,
      focusedEntryId: null,
      focusedObjectRef: "service:obj-a",
      selectedChain: null,
      previousObject: null,
      actorActivity: null,
      unfiledTriageOpen: false,
      canvasSearch: { active: false, seq: 0, items: [] },
      objectStreamSearchQuery: "",
      objectStreamSearch: { status: "idle", items: [], seq: 0 },
      selectedObject: {
        ref: "service:obj-a",
        kind: "service",
        name: "obj-a",
        realmPath: "/",
        object: { id: "obj_a", scope: "Scope A" },
        aliases: [],
        rules: [],
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
        cardFreshness: { status: "fresh" },
      },
      selectedObjectActivePeers: [],
      objectScopeCache: new Map<string, string>(),
      objectAliasesCache: new Map<string, string[]>(),
      objectEntries: [{ id: "rec_a_hist", kind: "finding", status: "superseded", title: "A Hist" }],
      objectEntriesLoadedRef: "service:obj-a",
      objectEntriesLoadedKind: "all",
      objectEntriesLoadedHistory: true,
      objectEntriesLoading: false,
      objectEntriesLoadingMore: false,
      objectEntriesLoadMoreSeq: 0,
      objectEntriesReqSeq: 1,
      objectEntriesTotal: 1,
      objectEntriesCursor: null,
      objectEntriesHasMore: false,
      objectEntriesDesiredCount: 25,
      objectEntriesError: null,
      objectEntryKindFilter: "all",
      objectShowHistory: true,
      objectRevalidating: false,
      objectLoadError: null,
      objectSyncedChangeGen: 1,
      objectSyncedRef: "service:obj-a",
      objectRulesExpanded: false,
      objectPeersExpanded: false,
      objectDecisionsExpanded: false,
      objectStaleCardExpanded: false,
      objectStaleCardLoading: false,
      objectStaleCardHistoricMd: null,
      objectStaleCardHistoricCardId: null,
      objectMentionsExpanded: false,
      objectMentionsLoading: false,
      objectMentionsItems: [],
      objectMentionsTotal: 0,
      objectMentionsSkippedAliases: [],
      objectMentionsApproximate: false,
      objectMentionsItemStatus: new Map(),
      objectMentionsReqSeq: 0,
      inspectorOpen: false,
      inspectorPinned: false,
      railCliCommand: null,
      activeRealmPath: "/",
      whoami: { actorId: "matthew", noPulse: true },
    };
    const sandbox: Record<string, unknown> = {
      state: vmState,
      Array,
      Set,
      Map,
      Math,
      String,
      Boolean,
      Number,
      Promise,
      Date,
      console,
      st: (k: string) => k,
      advanceNavEpoch: () => {
        vmState.navEpoch = Number(vmState.navEpoch) + 1;
        return vmState.navEpoch;
      },
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      invalidateSearchGeneration: () => {},
      invalidateAttachmentPreview: () => {},
      teardownStudioReader: () => {},
      teardownObjectNarrativeMarkdown: () => {},
      revealObjectInSidebar: () => {},
      resetObjectStreamSearch: () => {},
      syncStudioSelfCursor: async () => {},
      syncUrlFromState: () => {},
      renderWithNav: () => {},
      render: () => {},
      showToast: () => {},
      reconcileSelectedObjectActivePeers: () => {},
      getFilteredRealmEntries: () => [],
      client: {
        show: (ref: string) => {
          if (ref === "service:obj-b") return bShowDef.promise;
          return Promise.resolve(null);
        },
        ls: (params: { ref: string; history?: string }) => {
          if (params.ref === "service:obj-b") return bLsDef.promise;
          if (params.ref === "service:obj-a") return aLateLsDef.promise;
          return Promise.resolve({ items: [], total: 0, nextCursor: null });
        },
      },
    };
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadObjectEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef("),
      ].join("\n\n"),
      sandbox,
    );
    const selectObj = sandbox.selectObjectByRef as (ref: string, insp?: boolean, opts?: Record<string, unknown>) => Promise<boolean>;
    const loadObj = sandbox.loadObjectEntries as (ref: string, reset?: boolean, opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    const getVisible = sandbox.getVisibleListEntries as () => Array<{ id: string }>;

    // Start navigating A -> B (holds B show, resolves B ls)
    const navBPromise = selectObj("service:obj-b", false, { skipUrlSync: true, skipCursorSync: true });
    bLsDef.resolve({
      items: [{ id: "rec_b_1", kind: "decision", status: "active", title: "B Decision 1" }],
      total: 1,
      nextCursor: null,
    });
    await flushMicrotasks();

    // While A is still mounted, toggle A from History -> Current and hold A's ls
    vmState.objectShowHistory = false;
    const aTogglePromise = loadObj("service:obj-a", true, { clearOnFailure: true });

    // Commit B's show -> B mounts with rec_b_1
    bShowDef.resolve({
      refType: "object",
      card: {
        ref: "service:obj-b",
        kind: "service",
        name: "obj-b",
        realmPath: "/",
        object: { id: "obj_b", scope: "Scope B" },
        aliases: [],
        rules: [],
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
        cardFreshness: { status: "fresh" },
      },
      activePeers: [],
    });
    await navBPromise;
    expect((vmState.selectedObject as { ref: string }).ref).toBe("service:obj-b");
    expect(vmState.objectEntriesLoadedRef).toBe("service:obj-b");
    expect(getVisible().map((x) => x.id)).toEqual(["rec_b_1"]);

    // Now release A's late /v1/ls response -> MUST be treated as stale and MUST NOT overwrite B's records or ref!
    aLateLsDef.resolve({
      items: [{ id: "rec_a_late", kind: "finding", status: "active", title: "A Late Stale" }],
      total: 1,
      nextCursor: null,
    });
    const aRes = await aTogglePromise;
    expect(aRes.stale).toBe(true);
    expect(vmState.objectEntriesLoadedRef).toBe("service:obj-b");
    expect((vmState.objectEntries as Array<{ id: string }>).map((x) => x.id)).toEqual(["rec_b_1"]);
    expect(getVisible().map((x) => x.id)).toEqual(["rec_b_1"]);

    // 2. R2 P1-2: Canvas Search with record + pathAliasMatch object chip -> WS redact/reset + /v1/tree 503 -> clears pathAliasMatch, hides stale quick-strip chips, and renders Retry button that recovers cleanly!
    const { doc: rootDoc, body: rootBody, makeEl } = createFakeDom();
    let treeFail = true;
    let refreshAllCalls = 0;
    let runCanvasCalls = 0;
    const csState: Record<string, unknown> = {
      serverChangeGen: 2,
      selectRealmSeq: 0,
      foregroundRealmInFlight: 0,
      openEntry: null,
      selectedObject: null,
      actorActivity: null,
      realms: [{ id: "r_root", path: "/", name: "Root", slug: "", scope: "Root scope" }],
      visibleObjects: [
        { id: "obj_cached", canonicalRef: "service:alias-target", kind: "service", name: "alias-target", realmPath: "/", scope: "Cached secret scope" },
      ],
      objectScopeCache: new Map<string, string>(),
      objectAliasesCache: new Map<string, string[]>(),
      activeRealmPath: "/",
      realmEntries: [],
      realmEntriesDesiredCount: 25,
      realmEntriesLoading: false,
      objectEntriesLoading: false,
      canvasSearch: {
        active: true,
        q: "/legacy/alias-target",
        scope: "all",
        kind: "all",
        history: false,
        seabed: false,
        status: "done",
        error: null,
        seq: 1,
        items: [{ id: "rec_cs_1", kind: "finding", title: "Canvas Hit", snippet: "hit", realmPath: "/" }],
        highlights: {},
        scopeSummary: null,
        total: 1,
        nextCursor: null,
        hasMore: false,
        executedQuery: "/legacy/alias-target",
        executedSignature: "sig_old",
        syncedChangeGen: 1, // behind serverChangeGen=2 after WS redact/reset!
        pathAliasMatch: {
          query: "/legacy/alias-target",
          card: {
            ref: "service:alias-target",
            kind: "service",
            name: "alias-target",
            realmPath: "/",
            object: { id: "obj_cached", scope: "Cached secret scope" },
          },
        },
        activeIndex: -1,
      },
      whoami: { actorId: "matthew", noPulse: true },
    };
    const csSandbox: Record<string, unknown> = {
      state: csState,
      document: rootDoc,
      Array,
      Set,
      Map,
      Math,
      String,
      Boolean,
      Number,
      Promise,
      Date,
      console,
      activeCanvasSearchUpdater: null,
      ICONS: makeIconsProxy(makeEl),
      iconForObjectKind: () => makeEl("svg"),
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void) => {
        const b = makeEl("button");
        b.type = "button";
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      st: (k: string) => k,
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
        el.textContent = "";
      },
      renderHighlightedText: (txt: string) => {
        const s = makeEl("span");
        s.textContent = txt;
        return s;
      },
      buildSearchFilterBar: () => {
        const el = makeEl("div");
        (el as unknown as { update: () => void }).update = () => {};
        return Object.assign(el, { el, update: () => {} });
      },
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.dataset.entryId = item.id;
        row.textContent = item.title;
        return row;
      },
      getEffectiveSearchScope: (s: { scope?: string }) => s.scope || "all",
      buildSearchSignature: () => "sig_cur",
      objectKindLabel: (k: string) => k,
      exitCanvasSearch: () => {},
      openSearchModal: () => {},
      invalidateSearchGeneration: () => {},
      selectObjectByRef: async () => {},
      selectRealm: async () => {},
      runCanvasSearch: () => {
        runCanvasCalls += 1;
      },
      loadMoreCanvasSearch: () => {},
      flattenRealmTreeCounts: () => ({}),
      rebuildVisibleObjectIndexes: () => {},
      ensureCollapsedRealmsLoaded: () => {},
      ensureExpandedObjectKindsLoaded: () => {},
      applyPulsePayload: () => {},
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      updateContextualPeerViewsInPlace: () => {},
      render: () => {
        if (typeof csSandbox.activeCanvasSearchUpdater === "function") {
          (csSandbox.activeCanvasSearchUpdater as () => void)();
        }
      },
      client: {
        tree: async () => {
          refreshAllCalls += 1;
          if (treeFail) {
            const err = new Error("tree 503") as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          return { realms: csState.realms, objects: [] };
        },
        pulse: { list: async () => ({ pulses: [] }) },
      },
    };
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isSearchServerStale("),
        extractBlock(DEFAULT_SHELL_JS, "function isSearchResultStale("),
        extractBlock(DEFAULT_SHELL_JS, "function matchVisibleObjectsForPalette("),
        extractBlock(DEFAULT_SHELL_JS, "function matchRealmsForPalette("),
        extractBlock(DEFAULT_SHELL_JS, "function buildCanvasSearchView("),
        extractBlock(DEFAULT_SHELL_JS, "async function refreshAll("),
      ].join("\n\n"),
      csSandbox,
    );
    const canvasEl = (csSandbox.buildCanvasSearchView as () => FakeEl)();
    rootBody.appendChild(canvasEl);

    // Trigger background refreshAll where /v1/tree returns 503:
    // Directory error is owned by treeSyncError (never overwrites record-search cs.error),
    // while stale rows, pathAliasMatch/object chips, and quick-strip are fail-closed hidden with Retry.
    await (csSandbox.refreshAll as (o?: Record<string, unknown>) => Promise<void>)({ background: true, skipUrlSync: true });
    const csObj = csState.canvasSearch as Record<string, unknown>;
    expect(csState.treeSyncError).toBe("tree 503");
    expect(csObj.error).toBeNull();
    expect(canvasEl.querySelector('[data-ui="canvas-search-error"]')).not.toBeNull();
    expect(canvasEl.querySelector('[data-ui="canvas-search-retry"]')).not.toBeNull();
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-object-chip"]')).toHaveLength(0);
    expect(canvasEl.querySelector('[data-ui="canvas-search-quick-strip"]')).toBeNull();
    expect(canvasEl.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    // Clicking Retry independently recovers BOTH directory (/v1/tree via refreshAll) and stale record search (runCanvasSearch)
    treeFail = false;
    const callsBeforeRetry = refreshAllCalls;
    canvasEl.querySelector('[data-ui="canvas-search-retry"]')!.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(refreshAllCalls).toBeGreaterThan(callsBeforeRetry);
    expect(runCanvasCalls).toBeGreaterThan(0);
  });

  it("Stage-2 Structural Suite: independent treeSyncedChangeGen directory freshness, immediate WS eviction on Canvas & ⌘K (normal + objectOnly), tree 503 -> History -> Retry recovery with empty alias/scope invalidation, late tree response immunity & clearScopedSearchCache total cleanup", async () => {
    // 1. Direct clearScopedSearchCache unit checks (P2: clears total & pathAliasMatch when present, does not add total when absent)
    {
      const sb: Record<string, unknown> = { state: { serverChangeGen: 1 } };
      vm.runInNewContext(extractBlock(DEFAULT_SHELL_JS, "function clearScopedSearchCache("), sb);
      const clearFn = sb.clearScopedSearchCache as (s: Record<string, unknown>) => void;
      const withTotal: Record<string, unknown> = {
        items: [{ id: "rec_1" }],
        highlights: { rec_1: ["hit"] },
        scopeSummary: "sum",
        pathAliasMatch: { query: "/old", card: { ref: "service:x" } },
        total: 1,
        nextCursor: "c1",
        hasMore: true,
        executedSignature: "sig",
        syncedChangeGen: 1,
      };
      clearFn(withTotal);
      expect(withTotal.items).toEqual([]);
      expect(withTotal.pathAliasMatch).toBeNull();
      expect(withTotal.total).toBeNull();
      expect(withTotal.syncedChangeGen).toBe(-1);

      const withoutTotal: Record<string, unknown> = {
        items: [{ id: "rec_2" }],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        executedSignature: "sig",
        syncedChangeGen: 1,
      };
      clearFn(withoutTotal);
      expect("total" in withoutTotal).toBe(false);
    }

    // 2. Full integrated WS -> Canvas Search & ⌘K (normal + objectOnly) + tree 503 -> History -> Retry + empty alias/scope + late tree race
    const { doc, body, makeEl } = createFakeDom();
    let pumpListener: ((snap: Record<string, unknown>) => void) | null = null;
    let treeCalls = 0;
    let treeQueue: Array<ReturnType<typeof makeDeferred<unknown>>> = [];
    let pulseQueue: Array<ReturnType<typeof makeDeferred<unknown>>> = [];
    let holdPulse = false;
    let canvasSearchCalls = 0;
    let globalSearchCalls = 0;
    let selectObjectCalls = 0;
    let openEntryCalls = 0;

    const vmState: Record<string, unknown> = {
      serverChangeGen: 1,
      treeSyncedChangeGen: 1,
      treeSyncError: null,
      treeReqSeq: 0,
      selectRealmSeq: 0,
      foregroundRealmInFlight: 0,
      pulseListSeq: 0,
      pumpGeneration: 1,
      pumpCursorSeq: 1,
      pumpTopologyVersion: 1,
      pumpResetSeq: 0,
      pumpPulseRefreshSeq: 0,
      pumpStatus: "ws",
      previewFreshnessGen: 0,
      pendingAttachmentPreview: null,
      attachmentPreview: null,
      attachmentTicketSeq: 0,
      attachmentMarkdownFetchSeq: 0,
      attachmentMarkdownAbort: null,
      modal: null,
      openEntry: null,
      focusedEntry: null,
      selectedObject: null,
      actorActivity: null,
      activeRealmPath: "/",
      activeTab: "entries",
      unfiledTriageOpen: false,
      realmEntries: [],
      realmEntriesDesiredCount: 25,
      realmEntriesLoading: false,
      objectEntries: [],
      objectEntriesDesiredCount: 25,
      objectEntriesLoading: false,
      entrySearchFilter: "",
      objectStreamSearchQuery: "",
      realms: [{ id: "r_1", path: "/alpha", name: "Alpha", slug: "alpha", scope: "Alpha realm" }],
      realmTree: [],
      realmCounts: new Map(),
      visibleObjects: [
        {
          id: "obj_1",
          canonicalRef: "service:alpha-svc",
          kind: "service",
          name: "alpha-svc",
          realmPath: "/alpha",
          scope: "LegacySecretScope",
          aliases: ["old-alias-token"],
        },
      ],
      objectCanonicalRefById: new Map([["obj_1", "service:alpha-svc"]]),
      objectScopeCache: new Map([["obj_1", "LegacySecretScope"]]),
      objectAliasesCache: new Map([["obj_1", ["old-alias-token"]]]),
      objectMetaReqSeq: 0,
      objectMetaFloorSeq: 0,
      objectScopeSeqById: new Map(),
      objectAliasesSeqById: new Map(),
      realmObjects: [],
      brief: null,
      canvasSearch: {
        active: true,
        q: "alpha",
        scope: "all",
        kind: "all",
        history: false,
        seabed: false,
        status: "done",
        error: null,
        seq: 1,
        items: [{ id: "rec_old", kind: "finding", title: "Old Record", snippet: "alpha", realmPath: "/alpha" }],
        highlights: {},
        scopeSummary: null,
        total: 1,
        nextCursor: null,
        hasMore: false,
        executedQuery: "alpha",
        executedSignature: "sig_1",
        syncedChangeGen: 1,
        pathAliasMatch: {
          query: "alpha",
          card: {
            ref: "service:alias-only",
            kind: "service",
            name: "alias-only",
            realmPath: "/alpha",
            object: { id: "obj_alias", scope: "Alias scope" },
          },
        },
        activeIndex: -1,
      },
      search: {
        q: "alpha",
        scope: "all",
        kind: "all",
        history: false,
        seabed: false,
        objectOnly: false,
        status: "done",
        error: null,
        seq: 1,
        items: [{ id: "rec_m_old", kind: "finding", title: "Modal Old Rec", snippet: "alpha", realmPath: "/alpha" }],
        highlights: {},
        scopeSummary: null,
        total: 1,
        nextCursor: null,
        hasMore: false,
        executedQuery: "alpha",
        executedSignature: "sig_m_1",
        syncedChangeGen: 1,
        pathAliasMatch: {
          query: "alpha",
          card: {
            ref: "service:modal-alias",
            kind: "service",
            name: "modal-alias",
            realmPath: "/alpha",
            object: { id: "obj_m_alias", scope: "Modal alias scope" },
          },
        },
        activeIndex: 0,
      },
      whoami: { actorId: "matthew", noPulse: true },
    };

    const sb: Record<string, unknown> = {
      state: vmState,
      document: doc,
      Array,
      Set,
      Map,
      Math,
      String,
      Boolean,
      Number,
      Object,
      Promise,
      Date,
      console,
      activeCanvasSearchUpdater: null,
      activeSearchModalUpdater: null,
      ICONS: makeIconsProxy(makeEl),
      iconForObjectKind: () => makeEl("svg"),
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      st: (k: string, ...a: unknown[]) => (a.length ? `${k}:${a.join(",")}` : k),
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
        el.textContent = "";
      },
      makeIconBtn: (_ico: FakeEl, title: string, onClick: () => void) => {
        const b = makeEl("button");
        b.type = "button";
        b.title = title;
        b.addEventListener("click", onClick);
        return b;
      },
      renderHighlightedText: (txt: string) => {
        const s = makeEl("span");
        s.textContent = txt;
        return s;
      },
      buildSearchFilterBar: () => {
        const el = makeEl("div");
        (el as unknown as { update: () => void }).update = () => {};
        return Object.assign(el, { el, update: () => {} });
      },
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const r = makeEl("div");
        r.dataset.ui = "studio-entry-row";
        r.dataset.entryId = item.id;
        r.textContent = item.title;
        return r;
      },
      renderSearchEntryResults: (
        container: FakeEl,
        payload: { items?: Array<{ id: string; title: string }> },
        onPick?: (entryId: string) => void,
        opts?: {
          registerOption?: (el: FakeEl, fn: () => void) => void;
          onRowCreated?: (el: FakeEl, item: { id: string; title: string }) => void;
        },
      ) => {
        const list = payload?.items || [];
        for (const item of list) {
          const r = makeEl("button");
          r.dataset.ui = (opts?.registerOption || opts?.onRowCreated) ? "search-record-row" : "studio-entry-row";
          r.dataset.entryId = item.id;
          r.textContent = item.title;
          container.appendChild(r);
          if (opts?.onRowCreated) {
            opts.onRowCreated(r, item);
          } else if (opts?.registerOption) {
            opts.registerOption(r, () => {
              if (onPick) onPick(item.id);
              else openEntryCalls += 1;
            });
          }
        }
        return list.length > 0;
      },
      getEffectiveSearchScope: (s: { scope?: string }) => s.scope || "all",
      buildSearchSignature: (s: { q?: string; history?: boolean }) => `${s.q || ""}|${Boolean(s.history)}`,
      objectKindLabel: (k: string) => k,
      realmDisplayName: (r: { name?: string; path?: string }) => r?.name || r?.path || "/",
      fmtNum: (n: number) => String(n),
      formatShortDate: () => "2026-12-10",
      isImeComposingEvent: () => false,
      isMacPlatform: () => true,
      meetsAutoSearchMinQuery: (q: string) => String(q || "").trim().length >= 2,
      makeKbdEl: (k: string) => {
        const el = makeEl("kbd");
        el.textContent = k;
        return el;
      },
      runGlobalSearch: () => {},
      scheduleGlobalSearch: () => {
        globalSearchCalls += 1;
      },
      cancelPendingGlobalSearchTimer: () => {},
      resetGlobalSearchResults: () => {},
      loadMoreGlobalSearch: () => {},
      promoteSearchToCanvas: () => {},
      isSimpleRoundTrippableObject: () => true,
      exitCanvasSearch: () => {},
      openSearchModal: () => {},
      closeModal: () => {},
      invalidateSearchGeneration: () => {},
      selectObjectByRef: async () => {
        selectObjectCalls += 1;
      },
      openEntryInCenter: async () => {
        openEntryCalls += 1;
      },
      selectRealm: async () => {},
      runCanvasSearch: () => {
        canvasSearchCalls += 1;
      },
      loadMoreCanvasSearch: () => {},
      flattenRealmTreeCounts: () => new Map(),
      ensureCollapsedRealmsLoaded: () => {},
      ensureExpandedObjectKindsLoaded: () => {},
      applyPulsePayload: () => {},
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      updateContextualPeerViewsInPlace: () => {},
      realtimeStatusLabel: (s: string) => s,
      studioPulseListPollTick: async () => {},
      render: () => {},
      framesCouldAffectPreview: () => true,
      client: {
        tree: () => {
          treeCalls += 1;
          const d = makeDeferred<unknown>();
          treeQueue.push(d);
          return d.promise;
        },
        pulse: {
          list: () => {
            if (holdPulse) {
              const d = makeDeferred<unknown>();
              pulseQueue.push(d);
              return d.promise;
            }
            return Promise.resolve({ pulses: [] });
          },
        },
        pump: {
          subscribe: (fn: (snap: Record<string, unknown>) => void) => {
            pumpListener = fn;
          },
        },
      },
    };

    const subIdx = DEFAULT_SHELL_JS.indexOf("client.pump.subscribe((snap) => {");
    const subEnd = DEFAULT_SHELL_JS.indexOf("\nconst PULSE_LIST_POLL_MS", subIdx);
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isSearchServerStale("),
        extractBlock(DEFAULT_SHELL_JS, "function isTreeDirectoryFresh("),
        extractBlock(DEFAULT_SHELL_JS, "function isSearchResultStale("),
        extractBlock(DEFAULT_SHELL_JS, "function matchVisibleObjectsForPalette("),
        extractBlock(DEFAULT_SHELL_JS, "function matchRealmsForPalette("),
        extractBlock(DEFAULT_SHELL_JS, "function rebuildVisibleObjectIndexes("),
        extractBlock(DEFAULT_SHELL_JS, "function invalidateObjectMetadataCaches("),
        extractBlock(DEFAULT_SHELL_JS, "function applyObjectMetaUpdate("),
        extractBlock(DEFAULT_SHELL_JS, "function cacheObjectScopesFromBriefAndRealm("),
        extractBlock(DEFAULT_SHELL_JS, "function buildCanvasSearchView("),
        extractBlock(DEFAULT_SHELL_JS, "function renderModal("),
        extractBlock(DEFAULT_SHELL_JS, "async function refreshAll("),
        DEFAULT_SHELL_JS.slice(subIdx, subEnd),
      ].join("\n\n"),
      sb,
    );

    const canvasEl = (sb.buildCanvasSearchView as () => FakeEl)();
    body.appendChild(canvasEl);

    // Initially fresh at gen=1: 1 record, 2 object chips (tree + pathAliasMatch), 1 realm chip
    expect(canvasEl.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(1);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-object-chip"]')).toHaveLength(2);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-realm-chip"]')).toHaveLength(1);

    // Assertion 1: Deliver WS reset via real pump subscriber while /v1/tree is HELD:
    // - SYNCHRONOUS immediate eviction BEFORE promise resolves
    // - Record-search revalidation dispatches IMMEDIATELY in parallel (never gated behind /v1/tree!)
    const canvasCallsBeforeWs = canvasSearchCalls;
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 2,
      topologyVersion: 1,
      resetSeq: 1,
      pulseRefreshSeq: 0,
      lastFrames: [],
    });
    expect(treeCalls).toBe(1);
    expect(canvasSearchCalls).toBe(canvasCallsBeforeWs + 1);
    expect(canvasEl.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-object-chip"]')).toHaveLength(0);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-realm-chip"]')).toHaveLength(0);
    expect(canvasEl.querySelector('[data-ui="canvas-search-count"]')?.textContent).toBe("searchLoading");

    // Stage-2 R1 P2-4 regression: if record search completes with 0 items while /v1/tree is STILL pending,
    // Canvas MUST show searchLoading (NOT premature searchNoMatches)!
    const cs = vmState.canvasSearch as Record<string, unknown>;
    cs.status = "done";
    cs.error = null;
    cs.items = [];
    cs.pathAliasMatch = null;
    cs.syncedChangeGen = vmState.serverChangeGen;
    cs.executedSignature = "alpha|false";
    (sb.activeCanvasSearchUpdater as () => void)();
    expect(canvasEl.querySelector('[data-ui="canvas-search-count"]')?.textContent).toBe("searchLoading");
    expect(canvasEl.querySelector(".empty-state")?.textContent).toBe("searchLoading");
    expect(canvasEl.querySelector('[data-ui="canvas-search-loading-bar"]')?.classList.contains("is-loading")).toBe(true);

    // Assertion 2: Reject held /v1/tree with 503 -> /v1/tree error stays strictly in treeSyncError (NEVER pollutes cs.error!)
    // -> History search succeeds on /v1/search while /v1/tree STILL unavailable -> new record renders, stale directory chips stay 0, Retry stays visible!
    const err503 = new Error("tree 503") as Error & { status?: number };
    err503.status = 503;
    treeQueue.shift()!.reject(err503);
    await flushMicrotasks();
    expect(vmState.treeSyncError).toBe("tree 503");
    expect(cs.error).toBeNull();
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-retry"]')).toHaveLength(1);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-object-chip"]')).toHaveLength(0);

    // Simulate History toggle -> /v1/search succeeds at current gen=2 while treeSyncedChangeGen is still -1 & treeSyncError="tree 503"
    cs.history = true;
    cs.status = "done";
    cs.error = null;
    cs.syncedChangeGen = vmState.serverChangeGen;
    cs.executedSignature = "alpha|true";
    cs.items = [{ id: "rec_hist_fresh", kind: "decision", title: "Fresh History Record", snippet: "alpha", realmPath: "/alpha" }];
    (sb.activeCanvasSearchUpdater as () => void)();

    expect(canvasEl.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(1);
    expect(canvasEl.querySelector('[data-ui="studio-entry-row"]')?.textContent).toContain("Fresh History Record");
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-object-chip"]')).toHaveLength(0);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-realm-chip"]')).toHaveLength(0);
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-retry"]')).toHaveLength(1);

    // Click Retry -> triggers new client.tree() -> resolve with PRODUCTION-SHAPED /v1/tree payload (OMITTED scope & OMITTED aliases, matching sea.ts:3818 & sqlite-db.ts:4587!)
    // Pre-seed stale cache right before tree commit to prove rebuildVisibleObjectIndexes NEVER inherits stale pre-tree metadata!
    (vmState.objectScopeCache as Map<string, string>).set("obj_1", "LegacySecretScope");
    (vmState.objectAliasesCache as Map<string, string[]>).set("obj_1", ["old-alias-token"]);
    const callsBeforeRetry = treeCalls;
    canvasEl.querySelector('[data-ui="canvas-search-retry"]')!.click();
    expect(treeCalls).toBe(callsBeforeRetry + 1);
    const retryTreeDef = treeQueue.shift()!;

    // Assertion 3: Overlap with a newer same-gen tree request that succeeds FIRST, then resolve/reject the older request!
    const olderTreePromise = (sb.refreshAll as (o?: Record<string, unknown>) => Promise<void>)({ background: true, skipUrlSync: true });
    const olderTreeDef = treeQueue.shift()!;
    const newerTreePromise = (sb.refreshAll as (o?: Record<string, unknown>) => Promise<void>)({ background: true, skipUrlSync: true });
    const newerTreeDef = treeQueue.shift()!;

    // Production /v1/tree payload: NO `scope` key and NO `aliases` key!
    newerTreeDef.resolve({
      realms: [{ id: "r_1", path: "/alpha", name: "Alpha", slug: "alpha", scope: "Fresh realm" }],
      realmTree: [],
      objects: [
        {
          id: "obj_1",
          kind: "service",
          name: "alpha-svc",
          realmId: "r_1",
          realmPath: "/alpha",
        },
      ],
    });
    await newerTreePromise;
    expect(vmState.treeSyncError).toBeNull();
    expect(vmState.treeSyncedChangeGen).toBe(vmState.serverChangeGen);
    expect(canvasEl.querySelector('[data-ui="canvas-search-retry"]')).toBeNull();
    expect(canvasEl.querySelectorAll('[data-ui="canvas-search-object-chip"]')).toHaveLength(1);
    // Stage-2 R1 P1-1 regression: removed alias & cleared scope MUST return 0 hits even when production /v1/tree omits both fields!
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("old-alias-token")).toEqual([]);
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacySecretScope")).toEqual([]);

    // Stage-2 R2 P1-A regression: delayed Realm response (started BEFORE clear) arriving AFTER a production /v1/tree commit
    // that omits `scope` MUST STILL be rejected (monotonic floor & per-object seq survive /v1/tree rebuild)!
    const applyMeta = sb.applyObjectMetaUpdate as (id: string, patch: Record<string, unknown>, opts: Record<string, unknown>) => boolean;
    const cacheScopes = sb.cacheObjectScopesFromBriefAndRealm as (opts: Record<string, unknown>) => void;
    const rebuildObjs = sb.rebuildVisibleObjectIndexes as (t: unknown[], f: unknown[], opts?: Record<string, unknown>) => void;
    const delayedRealmSeq = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
    const clearSeq = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
    applyMeta("obj_1", { scope: "" }, { sourceGen: Number(vmState.serverChangeGen), reqSeq: clearSeq });
    // Commit production /v1/tree (omits scope) BOTH with treeMetaSeq < clearSeq and with treeMetaSeq > clearSeq:
    rebuildObjs([], [{ id: "obj_1", kind: "service", name: "alpha-svc", realmId: "r_1", realmPath: "/alpha", aliases: ["live-alias"] }], { metaSeq: clearSeq - 1 });
    cacheScopes({
      sourceGen: Number(vmState.serverChangeGen),
      reqSeq: delayedRealmSeq,
      realmObjects: [{ id: "obj_1", scope: "LegacySecretScope" }],
      brief: { objectIndex: [{ items: [{ id: "obj_1", scope: "LegacySecretScope" }] }] },
    });
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacySecretScope")).toEqual([]);
    const postClearTreeSeq = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
    rebuildObjs([], [{ id: "obj_1", kind: "service", name: "alpha-svc", realmId: "r_1", realmPath: "/alpha", aliases: ["live-alias"] }], { metaSeq: postClearTreeSeq });
    cacheScopes({
      sourceGen: Number(vmState.serverChangeGen),
      reqSeq: delayedRealmSeq,
      realmObjects: [{ id: "obj_1", scope: "LegacySecretScope" }],
      brief: { objectIndex: [{ items: [{ id: "obj_1", scope: "LegacySecretScope" }] }] },
    });
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacySecretScope")).toEqual([]);
    // Older-gen Realm response is also rejected regardless of reqSeq:
    cacheScopes({
      sourceGen: Number(vmState.serverChangeGen) - 1,
      reqSeq: postClearTreeSeq + 5,
      realmObjects: [{ id: "obj_1", scope: "LegacySecretScope" }],
      brief: { objectIndex: [{ items: [{ id: "obj_1", scope: "LegacySecretScope" }] }] },
    });
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacySecretScope")).toEqual([]);
    // Strictly newer Realm response with valid scope applies, and subsequent fresh Realm response omitting scope clears it!
    const freshRealmSeq1 = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
    cacheScopes({
      sourceGen: Number(vmState.serverChangeGen),
      reqSeq: freshRealmSeq1,
      realmObjects: [{ id: "obj_1", scope: "FreshVerifiedScope" }],
      brief: null,
    });
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("FreshVerifiedScope")).toHaveLength(1);
    const freshRealmSeq2 = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
    cacheScopes({
      sourceGen: Number(vmState.serverChangeGen),
      reqSeq: freshRealmSeq2,
      realmObjects: [{ id: "obj_1" }],
      brief: null,
    });
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("FreshVerifiedScope")).toEqual([]);
    // Still-valid alias from /v1/tree remains searchable!
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("live-alias")).toHaveLength(1);

    // Stage-2 R2 P1-B end-to-end in-memory SQLite + SeaEngine.tree({ includeObjects: true }) verification:
    // Zero disk writes (sandbox-safe), proves visibility-scoped aliases survive unrelated WS writes while removed aliases & cleared scopes vanish!
    {
      const memDb = new SqliteDb({ dbPath: ":memory:", enableVector: false });
      try {
        const objEngine = new ObjectEngine(memDb);
        const seaEngine = new SeaEngine(
          memDb,
          null as unknown as ConstructorParameters<typeof SeaEngine>[1],
          null as unknown as ConstructorParameters<typeof SeaEngine>[2],
          null as unknown as ConstructorParameters<typeof SeaEngine>[3],
        );
        const now = new Date().toISOString();
        const org = { id: "org_mem", name: "MemOrg", policy: "tree" as const, createdAt: now };
        memDb.insertOrg(org);
        const rootRealm = { id: "rlm_root", orgId: org.id, parentId: null, slug: "", path: "/", name: "Root", scope: null, archivedAt: null, createdAt: now };
        const alphaRealm = { id: "rlm_alpha", orgId: org.id, parentId: rootRealm.id, slug: "alpha", path: "/alpha", name: "Alpha", scope: null, archivedAt: null, createdAt: now };
        const secretRealm = { id: "rlm_secret", orgId: org.id, parentId: rootRealm.id, slug: "secret", path: "/secret", name: "Secret", scope: null, archivedAt: null, createdAt: now };
        memDb.insertRealm(rootRealm);
        memDb.insertRealm(alphaRealm);
        memDb.insertRealm(secretRealm);
        const humanRoot = { id: "matthew", kind: "human" as const, role: "admin" as const };
        const alphaActor = { id: "agent-alpha", kind: "agent" as const, role: "member" as const };

        const visObj = objEngine.createObject({
          actor: humanRoot,
          viewerRealmId: alphaRealm.id,
          realmRef: "/alpha",
          kind: "service",
          name: "billing-api",
        });
        objEngine.setObjectScope({
          actor: humanRoot,
          viewerRealmId: alphaRealm.id,
          objectId: visObj.id,
          scope: "LegacyScope",
        });
        expect(memDb.getObject(visObj.id)?.scope).toBe("LegacyScope");
        objEngine.updateObjectAliases({
          actor: humanRoot,
          viewerRealmId: alphaRealm.id,
          objectId: visObj.id,
          add: ["live-alias", "old-alias"],
        });
        const hiddenObj = objEngine.createObject({
          actor: humanRoot,
          viewerRealmId: secretRealm.id,
          realmRef: "/secret",
          kind: "service",
          name: "vault-core",
        });
        objEngine.setObjectScope({
          actor: humanRoot,
          viewerRealmId: secretRealm.id,
          objectId: hiddenObj.id,
          scope: "HiddenSecretScope",
        });
        expect(memDb.getObject(hiddenObj.id)?.scope).toBe("HiddenSecretScope");
        objEngine.updateObjectAliases({
          actor: humanRoot,
          viewerRealmId: secretRealm.id,
          objectId: hiddenObj.id,
          add: ["secret-alias"],
        });

        // Initial production tree({ includeObjects: true }) for /alpha actor:
        // - Omits scope (v0.8.0 contract preserved)
        // - Emits explicit aliases ONLY for visible objects (zero leak of /secret sibling)
        const treeBefore = seaEngine.tree({
          actor: alphaActor,
          viewerRealmId: alphaRealm.id,
          includeObjects: true,
        });
        expect(JSON.stringify(treeBefore)).not.toContain("LegacyScope");
        expect(JSON.stringify(treeBefore)).not.toContain("secret-alias");
        expect(JSON.stringify(treeBefore)).not.toContain("vault-core");
        expect(treeBefore.objects.find((o) => o.id === visObj.id)?.aliases).toEqual(["live-alias", "old-alias"]);

        // Now remove "old-alias" (keep "live-alias") and clear scope in real SQLite, then simulate unrelated WS invalidation + fresh /v1/tree:
        objEngine.updateObjectAliases({
          actor: humanRoot,
          viewerRealmId: alphaRealm.id,
          objectId: visObj.id,
          remove: ["old-alias"],
        });
        objEngine.setObjectScope({
          actor: humanRoot,
          viewerRealmId: alphaRealm.id,
          objectId: visObj.id,
          scope: "",
        });
        const treeAfter = seaEngine.tree({
          actor: alphaActor,
          viewerRealmId: alphaRealm.id,
          includeObjects: true,
        });
        expect(treeAfter.objects.find((o) => o.id === visObj.id)?.aliases).toEqual(["live-alias"]);

        // Replay in Studio VM: pre-load closed object's scope & aliases -> unrelated WS invalidation -> feed real treeAfter -> delayed older Realm response!
        const prevRealms = vmState.realms;
        const prevVisible = vmState.visibleObjects;
        vmState.realms = treeAfter.realms;
        const realmBeforeClearSeq = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
        (sb.invalidateObjectMetadataCaches as () => void)();
        const treeAfterSeq = (vmState.objectMetaReqSeq = Number(vmState.objectMetaReqSeq) + 1);
        rebuildObjs(treeAfter.objectTree, treeAfter.objects, { metaSeq: treeAfterSeq });

        // Closed object's still-valid alias MUST match; removed alias, cleared scope & hidden sibling alias MUST return 0 hits!
        expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("live-alias")).toHaveLength(1);
        expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("old-alias")).toEqual([]);
        expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacyScope")).toEqual([]);
        expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("secret-alias")).toEqual([]);

        // Delayed older Realm payload releasing LegacyScope AFTER production tree commit MUST be rejected!
        cacheScopes({
          sourceGen: Number(vmState.serverChangeGen),
          reqSeq: realmBeforeClearSeq,
          realmObjects: [{ id: visObj.id, scope: "LegacyScope" }],
          brief: { objectIndex: [{ items: [{ id: visObj.id, scope: "LegacyScope" }] }] },
        });
        expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacyScope")).toEqual([]);

        // Restore VM fixtures for remaining ⌘K assertions below
        vmState.realms = prevRealms;
        vmState.visibleObjects = prevVisible;
      } finally {
        memDb.close();
      }
    }

    // Now release the superseded older tree requests (one with stale data, one with 503) -> BOTH MUST be ignored!
    retryTreeDef.resolve({
      realms: [{ id: "r_stale", path: "/stale", name: "Stale", slug: "stale", scope: "Stale" }],
      realmTree: [],
      objects: [{ id: "obj_1", kind: "service", name: "alpha-svc", realmId: "r_stale", scope: "LegacySecretScope", aliases: ["old-alias-token"] }],
    });
    olderTreeDef.reject(err503);
    await olderTreePromise;
    await flushMicrotasks();

    expect(vmState.treeSyncError).toBeNull();
    expect(vmState.treeSyncedChangeGen).toBe(vmState.serverChangeGen);
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("old-alias-token")).toEqual([]);
    expect((sb.matchVisibleObjectsForPalette as (q: string) => unknown[])("LegacySecretScope")).toEqual([]);
    expect((vmState.realms as Array<{ path: string }>).map((r) => r.path)).toEqual(["/alpha"]);

    // Real runtime ⌘K modal replay (BOTH normal mode AND objectOnly mode):
    // Mount ⌘K at fresh gen, deliver WS redact/reset -> stale options evicted synchronously and Enter activates NOTHING!
    for (const objectOnlyMode of [false, true]) {
      vmState.modal = "search";
      const s = vmState.search as Record<string, unknown>;
      s.objectOnly = objectOnlyMode;
      s.q = "alpha";
      s.status = "done";
      s.error = null;
      s.syncedChangeGen = vmState.serverChangeGen;
      s.executedQuery = "alpha";
      s.executedSignature = "alpha|false";
      s.items = [{ id: "rec_m_old", kind: "finding", title: "Modal Old Rec", snippet: "alpha", realmPath: "/alpha" }];
      s.pathAliasMatch = {
        query: "alpha",
        card: {
          ref: "service:modal-alias",
          kind: "service",
          name: "modal-alias",
          realmPath: "/alpha",
          object: { id: "obj_m_alias", scope: "Modal alias scope" },
        },
      };
      s.activeIndex = 0;
      const modalEl = (sb.renderModal as () => FakeEl)();
      body.appendChild(modalEl);
      // Before WS invalidation: object rows are present
      expect(modalEl.querySelectorAll('[data-ui="search-object-row"]').length).toBeGreaterThan(0);

      // Deliver WS redact -> synchronous eviction on open ⌘K modal BEFORE /v1/tree settles!
      // In normal mode, scheduleGlobalSearch ALSO dispatches immediately without waiting for /v1/tree!
      const globalCallsBeforeWs = globalSearchCalls;
      const nextCursor = Number(vmState.pumpCursorSeq) + 1;
      pumpListener!({
        status: "ws",
        generation: 1,
        cursorSeq: nextCursor,
        topologyVersion: 1,
        resetSeq: Number(vmState.pumpResetSeq),
        pulseRefreshSeq: 0,
        lastFrames: [{ seq: nextCursor, entityType: "record", op: "redact", entityId: "rec_m_old" }],
      });
      expect(globalSearchCalls).toBe(globalCallsBeforeWs + (objectOnlyMode ? 0 : 1));
      // Stale rows & options MUST already be gone while /v1/tree is still held!
      expect(modalEl.querySelectorAll('[data-ui="search-object-row"]')).toHaveLength(0);
      expect(modalEl.querySelectorAll('[data-ui="search-realm-row"]')).toHaveLength(0);
      expect(modalEl.querySelectorAll('[data-ui="search-record-row"]')).toHaveLength(0);

      // Press Enter inside ⌘K input (listener lives on search-modal-panel) -> MUST NOT activate any stale object/record!
      const searchInp = modalEl.querySelector("#studio-search-input")!;
      const modalPanel = modalEl.querySelector('[data-ui="search-modal-panel"]')!;
      doc.activeElement = searchInp;
      let prevented = false;
      modalPanel.dispatch("keydown", {
        key: "Enter",
        preventDefault: () => { prevented = true; },
        stopPropagation: () => {},
      });
      expect(selectObjectCalls).toBe(0);
      expect(openEntryCalls).toBe(0);
      expect(prevented).toBe(!objectOnlyMode);

      // Reject held /v1/tree with 503 while ⌘K is open:
      // - In normal mode: simulate healthy /v1/search succeeding with hasMore=true -> fresh record renders & Load More stays ENABLED even while directory Retry is pending!
      // - In objectOnly mode: shows inline error + Retry with 0 misleading empty-state -> clicking Retry commits directory IMMEDIATELY even while /v1/pulse stays pending!
      const dFail = treeQueue.shift()!;
      dFail.reject(err503);
      await flushMicrotasks();
      expect(vmState.treeSyncError).toBe("tree 503");
      expect(s.error).toBeNull();
      expect(modalEl.querySelectorAll('[data-ui="search-inline-error"]')).toHaveLength(1);
      expect(modalEl.querySelectorAll('[data-ui="search-modal-retry"]')).toHaveLength(1);
      expect(modalEl.querySelectorAll('[data-ui="search-object-row"]')).toHaveLength(0);

      if (!objectOnlyMode) {
        // Healthy /v1/search completes with hasMore=true while /v1/tree is still 503
        s.status = "done";
        s.error = null;
        s.hasMore = true;
        s.pathAliasMatch = null;
        s.syncedChangeGen = vmState.serverChangeGen;
        s.executedSignature = "alpha|false";
        s.items = [{ id: "rec_m_fresh", kind: "finding", title: "Modal Fresh Rec", snippet: "alpha", realmPath: "/alpha" }];
        (sb.activeSearchModalUpdater as () => void)();
        const loadMoreBeforeRetry = modalEl.querySelector('[data-ui="search-modal-load-more"]')!;
        expect(loadMoreBeforeRetry).not.toBeNull();
        expect(loadMoreBeforeRetry.disabled).toBe(false);

        // Click directory Retry -> while ONLY /v1/tree is pending, fresh record & Load More MUST stay enabled (P1-2 regression!)
        const globalBeforeDirRetry = globalSearchCalls;
        modalEl.querySelector('[data-ui="search-modal-retry"]')!.click();
        expect(globalSearchCalls).toBe(globalBeforeDirRetry);
        const loadMoreDuringDirRetry = modalEl.querySelector('[data-ui="search-modal-load-more"]')!;
        expect(loadMoreDuringDirRetry.disabled).toBe(false);
        expect(modalEl.querySelector(".search-entries-block")?.classList.contains("is-stale-loading")).toBe(false);

        const dRetry = treeQueue.shift()!;
        dRetry.resolve({
          realms: [{ id: "r_1", path: "/alpha", name: "Alpha", slug: "alpha", scope: "Fresh realm" }],
          realmTree: [],
          objects: [{ id: "obj_1", kind: "service", name: "alpha-svc", realmId: "r_1", realmPath: "/alpha" }],
        });
        await flushMicrotasks();
        expect(modalEl.querySelector('[data-ui="search-modal-retry"]')).toBeNull();
        expect(modalEl.querySelectorAll('[data-ui="search-object-row"]')).toHaveLength(1);
      } else {
        expect(modalEl.querySelectorAll(".empty-state")).toHaveLength(0);
        // Stage-2 R1 P1-3 regression: hold /v1/pulse indefinitely during objectOnly directory Retry ->
        // resolving /v1/tree MUST immediately commit treeSyncedChangeGen and render the object row WITHOUT waiting for /v1/pulse!
        holdPulse = true;
        modalEl.querySelector('[data-ui="search-modal-retry"]')!.click();
        const dRetry = treeQueue.shift()!;
        dRetry.resolve({
          realms: [{ id: "r_1", path: "/alpha", name: "Alpha", slug: "alpha", scope: "Fresh realm" }],
          realmTree: [],
          objects: [{ id: "obj_1", kind: "service", name: "alpha-svc", realmId: "r_1", realmPath: "/alpha" }],
        });
        await flushMicrotasks();
        expect(pulseQueue.length).toBeGreaterThan(0);
        expect(vmState.treeSyncedChangeGen).toBe(vmState.serverChangeGen);
        expect(vmState.treeSyncError).toBeNull();
        expect(modalEl.querySelector('[data-ui="search-modal-retry"]')).toBeNull();
        expect(modalEl.querySelectorAll('[data-ui="search-object-row"]')).toHaveLength(1);
        holdPulse = false;
        while (pulseQueue.length > 0) pulseQueue.shift()!.resolve({ pulses: [] });
        await flushMicrotasks();
      }
      body.removeChild(modalEl);
    }
    vmState.modal = null;

    // Concurrent foreground Realm switch (selectRealmSeq changes) while /v1/tree is in-flight MUST still commit global treeSyncedChangeGen so ⌘K/Canvas Search never strand!
    const nextCursor2 = Number(vmState.pumpCursorSeq) + 1;
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: nextCursor2,
      topologyVersion: 1,
      resetSeq: Number(vmState.pumpResetSeq),
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: nextCursor2, entityType: "record", op: "write", entityId: "rec_realm_switch" }],
    });
    vmState.selectRealmSeq = Number(vmState.selectRealmSeq) + 1;
    const dAfterSwitch = treeQueue.shift()!;
    dAfterSwitch.resolve({
      realms: [{ id: "r_1", path: "/alpha", name: "Alpha", slug: "alpha", scope: "Fresh realm" }],
      realmTree: [],
      objects: [{ id: "obj_1", kind: "service", name: "alpha-svc", realmId: "r_1", realmPath: "/alpha", scope: "", aliases: [] }],
    });
    await flushMicrotasks();
    expect(vmState.treeSyncedChangeGen).toBe(vmState.serverChangeGen);
    expect(vmState.treeSyncError).toBeNull();
    expect((sb.isTreeDirectoryFresh as () => boolean)()).toBe(true);
  });
});
