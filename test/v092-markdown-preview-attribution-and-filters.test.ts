import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Lexer } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildContentCspHeader,
  buildContentDisposition,
  downloadTicketTtlSec,
  findLexicalMatchedAttachments,
  MAX_MARKDOWN_PREVIEW_BYTES,
  MAX_MATCHED_ATTACHMENTS_PER_ITEM,
  resolvePreviewMode,
  toAttachmentCard,
  tokenizeLikeFts5Unicode61,
} from "../src/engine/attachments.js";
import {
  buildRecordFtsBody,
  buildSnippetWithMeta,
  windowText,
} from "../src/format/snippet.js";
import {
  CLIENT_JS_SOURCE,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  formatRecallMarkdown,
  formatSearchMarkdown,
  LocalMindSurface,
  MARKDOWN_JS_SOURCE,
  MERU_MIND_VERSION,
  parseSearchQuery,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  type Actor,
  type AttachmentStoragePort,
  type EmbedderPort,
  type EntryAttachmentRecord,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import {
  buildDiacriticFoldMap,
  CJK_COMPOUND_MAX_INSERTIONS,
} from "../src/query/fts-query.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";
import { ChangeWakeBus } from "../src/server/pump.js";
import { attachPumpWebSocketServer } from "../src/server/ws-pump.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const openEngines: MindEngine[] = [];

const humanAlice: Actor = { id: "alice", kind: "human" };
const agentBot: Actor = { id: "worker-bot", kind: "agent", family: "codex" };

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Buf(buf: Buffer | string): string {
  return crypto
    .createHash("sha256")
    .update(typeof buf === "string" ? Buffer.from(buf, "utf8") : buf)
    .digest("hex");
}

function rmTreeForce(target: string): void {
  if (!fs.existsSync(target)) return;
  const restoreWritable = (p: string) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) {
      fs.chmodSync(p, 0o700);
      for (const entry of fs.readdirSync(p)) {
        restoreWritable(path.join(p, entry));
      }
    } else if (!st.isSymbolicLink()) {
      fs.chmodSync(p, 0o600);
    }
  };
  try {
    restoreWritable(target);
  } catch {
    // best-effort chmod before rmSync
  }
  fs.rmSync(target, { recursive: true, force: true });
}

async function runCli(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.MERU_MIND_URL;
  delete cleanEnv.MERU_MIND_TOKEN;
  delete cleanEnv.MERU_MIND_HOME;
  delete cleanEnv.MERU_MIND_ORG_ID;
  delete cleanEnv.MERU_MIND_VIEWER_REALM_ID;
  delete cleanEnv.MERU_MIND_PUBLIC_URL;
  delete cleanEnv.MERU_MIND_CONTENT_URL;
  delete cleanEnv.MERU_MIND_DEFAULT_ABOUT;
  delete cleanEnv.MERU_MIND_STRICT_ABOUT;
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete cleanEnv[k];
      else cleanEnv[k] = v;
    }
  }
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

async function uploadAttachmentHttp(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: Buffer | string;
}): Promise<string> {
  const buf = Buffer.isBuffer(params.content)
    ? params.content
    : Buffer.from(params.content, "utf8");
  const sha = sha256Buf(buf);
  const initRes = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: buf.length,
      sha256: sha,
    }),
  });
  expect(initRes.status).toBe(200);
  const initJson = (await initRes.json()) as {
    uploadId: string;
    uploadUrl: string;
  };
  const putRes = await fetch(initJson.uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": params.mime,
      "Content-Length": String(buf.length),
    },
    body: new Uint8Array(buf),
  });
  expect(putRes.status).toBe(200);
  return initJson.uploadId;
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
  title: string;
  value: string;
  href: string;
  src: string;
  rel: string;
  target: string;
  placeholder: string;
  disabled: boolean;
  hidden: boolean;
  tabIndex: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  childNodes: FakeEl[];
  children: FakeEl[];
  parentElement: FakeEl | null;
  listeners: Record<string, Array<(ev?: unknown) => unknown>>;
  _text: string;
  textContent: string;
  readonly firstChild: FakeEl | null;
  readonly childElementCount: number;
  shadowRoot: FakeEl | null;
  enableMermaid?: boolean;
  theme?: string;
  source?: string;
  teardownCalled?: boolean;
  teardown?: () => void;
  attachShadow: (opts?: unknown) => FakeEl;
  appendChild: (child: FakeEl) => FakeEl;
  removeChild: (child: FakeEl) => FakeEl;
  replaceChildren: (...nodes: FakeEl[]) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (ev: string, fn: (ev?: unknown) => unknown) => void;
  click: () => void;
  focus: () => void;
  scrollIntoView: () => void;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
}

function createFakeDom() {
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

  const makeEl = (tag: string): FakeEl => {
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
      title: "",
      value: "",
      href: "",
      src: "",
      rel: "",
      target: "",
      placeholder: "",
      disabled: false,
      hidden: false,
      tabIndex: 0,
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
      get textContent(): string {
        if (this.childNodes.length === 0) return this._text;
        return this._text + this.childNodes.map((c) => c.textContent).join("");
      },
      set textContent(v: string) {
        this._text = String(v ?? "");
        this.childNodes = [];
      },
      get firstChild(): FakeEl | null {
        return this.childNodes[0] ?? null;
      },
      get childElementCount(): number {
        return this.childNodes.length;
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
      addEventListener(ev: string, fn: (ev?: unknown) => unknown) {
        if (!this.listeners[ev]) this.listeners[ev] = [];
        this.listeners[ev]!.push(fn);
      },
      click() {
        for (const fn of this.listeners.click ?? []) {
          fn({
            currentTarget: this,
            target: this,
            preventDefault() {},
            stopPropagation() {},
          });
        }
      },
      focus() {},
      scrollIntoView() {},
      querySelector(sel: string): FakeEl | null {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel: string): FakeEl[] {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const c of node.childNodes) {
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
  const documentElement = makeEl("html");
  documentElement.dataset.theme = "light";
  const doc = {
    body,
    documentElement,
    activeElement: null as FakeEl | null,
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createTextNode: (text: string) => {
      const n = makeEl("#text");
      n._text = String(text ?? "");
      return n;
    },
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    contains: () => true,
  };
  return { doc, body, makeEl };
}

function makeDummyStoragePort(): AttachmentStoragePort {
  return {
    kind: "s3",
    signUpload: ({ uploadId, tmpKey }) => ({
      uploadId: uploadId ?? "upl_stub",
      method: "PUT",
      url: `https://storage.example.com/upload/${tmpKey}`,
      headers: {},
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    promote: async () => {},
    signDownload: ({ attId }) =>
      `https://storage.example.com/download/${attId}`,
    delete: async () => true,
    sweepTmp: async () => 0,
    directOrigins: () => ["https://storage.example.com"],
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmTreeForce(tempDirs.pop()!);
  }
});

describe("v0.9.2 — Bounded .md Preview, Lexical Attachment Attribution, Unified Kind Filters, CJK Compound Ranking & Scrollbar Stability", () => {
  it("Gate 1: Version 0.9.8 parity, hard budgets (Schema v18, 0-diff policy.ts vs HEAD, MCP 7 tools <= 6000 & stdio/HTTP deep equality, TOP_LEVEL_HELP <= 30, SKILL.md 25) & OSS hygiene", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(18);
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    // 1a. Version parity across package.json, src/version.ts, Compose, docs, CHANGELOG, READMEs, THREAT_MODEL, ARCHITECTURE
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
      expect(txt).not.toContain("MERU_MIND_TAG:-v0.9.1");
    }

    const changelog = fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## [0.9.8] - 2026-12-16");
    expect(changelog).toContain("## [0.9.7] - 2026-12-15");
    expect(changelog).toContain("## [0.9.6] - 2026-12-14");
    expect(changelog).toContain("## [0.9.5] - 2026-12-11");
    expect(changelog).toContain("## [0.9.4] - 2026-12-10");
    expect(changelog).toContain("## [0.9.3] - 2026-12-10");
    expect(changelog).toContain("## [0.9.2] - 2026-12-09");
    expect(changelog).toContain("## [0.9.1] - 2026-12-09");
    expect(changelog).toContain("## [0.9.0] - 2026-12-08");
    expect(changelog).toContain("MAX_MARKDOWN_PREVIEW_BYTES");
    expect(changelog).toContain("matchedAttachments");
    expect(changelog).toContain("CJK_COMPOUND_MAX_INSERTIONS");
    expect(changelog).toContain("scrollbar-gutter: stable");

    const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
    expect(readme).toContain("Known Limitations (`v0.9.8`)");
    expect(readme).toContain("Shipped Capabilities (`v0.2.0` → `v0.9.8`)");
    expect(readme).toContain("- **`v0.9.1`**:");
    expect(readme).toContain("- **`v0.9.2`**:");
    expect(readme).toContain("- **`v0.9.3`**:");
    expect(readme).toContain("- **`v0.9.4`**:");
    expect(readme).toContain("- **`v0.9.5`**:");
    expect(readme).toContain("- **`v0.9.6`**:");
    expect(readme).toContain("- **`v0.9.7`**:");
    expect(readme).toContain("- **`v0.9.8`**:");
    expect(readme).toContain("256 KiB");

    const readmeZh = fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8");
    expect(readmeZh).toContain("已知局限（`v0.9.8`）");
    expect(readmeZh).toContain("已交付能力演进（`v0.2.0` → `v0.9.8`）");
    expect(readmeZh).toContain("- **`v0.9.1`**：");
    expect(readmeZh).toContain("- **`v0.9.2`**：");
    expect(readmeZh).toContain("- **`v0.9.3`**：");
    expect(readmeZh).toContain("- **`v0.9.4`**：");
    expect(readmeZh).toContain("- **`v0.9.5`**：");
    expect(readmeZh).toContain("- **`v0.9.6`**：");
    expect(readmeZh).toContain("- **`v0.9.7`**：");
    expect(readmeZh).toContain("- **`v0.9.8`**：");
    expect(readmeZh).toContain("256 KiB");

    const threatModel = fs.readFileSync(path.resolve("THREAT_MODEL.md"), "utf8");
    expect(threatModel).toContain("(`v0.9.2`)");
    expect(threatModel).toContain("Content-Disposition: attachment");
    expect(threatModel).toContain("matchedAttachments");
    expect(threatModel).toContain("CJK_COMPOUND_MAX_INSERTIONS");

    const architecture = fs.readFileSync(
      path.resolve("ARCHITECTURE.md"),
      "utf8",
    );
    expect(architecture).toContain("`v0.9.2`");
    expect(architecture).toContain("SearchConcept.evaluateText()");
    expect(architecture).toContain("matchedAttachments");

    // 1b. Live server /v1/health + Schema v18 unchanged (33 core tables, 38 core indexes, 0 sqlite_stat%)
    const homeDir = makeTempDir("meru-v092-gate1-");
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

    // 1c. src/policy.ts 0-byte diff vs HEAD
    const { stdout: policyDiffHead } = await execFileAsync("git", [
      "diff",
      "HEAD",
      "--",
      "src/policy.ts",
    ]);
    expect(policyDiffHead).toBe("");

    // 1d. CLI --version, TOP_LEVEL_HELP <= 30 lines, SKILL.md === 25 lines
    const cliVer = await runCli(["--version"]);
    expect(cliVer.exitCode).toBe(0);
    expect(cliVer.stdout.trim()).toContain("0.9.8");

    const cliSource = fs.readFileSync(path.resolve("src/cli.ts"), "utf8");
    const helpMatch = /const TOP_LEVEL_HELP = `([\s\S]*?)`;/.exec(cliSource);
    expect(helpMatch).not.toBeNull();
    expect(helpMatch![1]!.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const liveHelp = await runCli(["--help"]);
    expect(liveHelp.exitCode).toBe(0);
    expect(liveHelp.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(
      30,
    );

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n");
    expect(skillLines).toHaveLength(25);

    // 1e. MCP strictly 7 tools <= 6000 chars + stdio/HTTP deep equality
    const mcpHome = makeTempDir("meru-v092-mcp-eq-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "v092-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v092-stdio", version: "1.0.0" });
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
        actor: { id: "v092-agent", kind: "agent" },
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(surface);
    const [rt1, rt2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(rt1);
    const httpClient = new Client({ name: "v092-http", version: "1.0.0" });
    await httpClient.connect(rt2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();
    await surface.close();

    expect(localTools).toHaveLength(7);
    expect(httpTools).toHaveLength(7);
    expect(localTools).toEqual(httpTools);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    // 1f. UI assets sync & OSS hygiene check
    const { stdout: uiCheckOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(uiCheckOut).toContain("in sync");

    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
    expect(ossOut).toContain("0 issues");
  });

  it("Gate 2: Bounded same-origin .md inline preview (unit, HTTP capability matrix, raw endpoint headers & Studio VM streaming/XSS/abort/fallback)", async () => {
    // 2a. Unit tests for resolvePreviewMode, TTL, Content-Disposition, CSP & toAttachmentCard
    expect(MAX_MARKDOWN_PREVIEW_BYTES).toBe(262_144);
    expect(
      resolvePreviewMode("text/markdown", "file", false, {
        bytes: 0,
        markdownPreviewAllowed: true,
      }),
    ).toBe("markdown");
    expect(
      resolvePreviewMode("text/markdown", "file", false, {
        bytes: 262_144,
        markdownPreviewAllowed: true,
      }),
    ).toBe("markdown");
    expect(
      resolvePreviewMode("text/markdown", "file", true, {
        bytes: 262_145,
        markdownPreviewAllowed: true,
      }),
    ).toBe("download");
    expect(
      resolvePreviewMode("text/markdown", "file", true, {
        bytes: 0,
        markdownPreviewAllowed: false,
      }),
    ).toBe("download");
    expect(
      resolvePreviewMode("text/markdown", "file", true, {
        bytes: 262_144,
        markdownPreviewAllowed: false,
      }),
    ).toBe("download");
    expect(
      resolvePreviewMode("text/markdown", "file", true, {
        bytes: -1,
        markdownPreviewAllowed: true,
      }),
    ).toBe("download");
    expect(
      resolvePreviewMode("text/markdown", "file", true, {
        bytes: 12.5,
        markdownPreviewAllowed: true,
      }),
    ).toBe("download");
    expect(resolvePreviewMode("text/markdown", "file", true)).toBe("download");

    expect(downloadTicketTtlSec("file", "markdown")).toBe(60);
    expect(buildContentDisposition("notes.md", "markdown")).toMatch(
      /^attachment;\s*filename="notes\.md"/,
    );
    const mdCsp = buildContentCspHeader(
      "file",
      "markdown",
      "http://127.0.0.1:3800",
    );
    expect(mdCsp).toContain("sandbox;");
    expect(mdCsp).toContain("default-src 'none'");
    expect(mdCsp).not.toContain("allow-scripts");
    expect(mdCsp).not.toContain("allow-same-origin");

    const sampleBlob: EntryAttachmentRecord = {
      id: "att_md_unit",
      orgId: "org_1",
      entryType: "record",
      entryId: "rec_1",
      ordinal: 0,
      storageKey: "k1",
      filename: "guide.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 262_144,
      sha256: "a".repeat(64),
      companionText: "Guide doc",
      createdAt: "2026-12-09T00:00:00.000Z",
      redactedAt: null,
      purgedAt: null,
    };
    expect(toAttachmentCard(sampleBlob, false, true).previewMode).toBe(
      "markdown",
    );
    expect(toAttachmentCard(sampleBlob, true, false).previewMode).toBe(
      "download",
    );
    expect(
      toAttachmentCard({ ...sampleBlob, bytes: 262_145 }, true, true)
        .previewMode,
    ).toBe("download");

    // 2b. HTTP server markdownPreviewAllowed capability matrix
    const loopHome = makeTempDir("meru-v092-md-loop-");
    const loopSrv = await startMindServer({
      homeDir: loopHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
      contentBaseUrl: null,
    });
    openServers.push(loopSrv);
    expect(loopSrv.markdownPreviewAllowed).toBe(true);

    const splitHome = makeTempDir("meru-v092-md-split-");
    const splitSrv = await startMindServer({
      homeDir: splitHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: "https://app.example.com",
      contentBaseUrl: "https://files.example.com",
    });
    openServers.push(splitSrv);
    expect(splitSrv.markdownPreviewAllowed).toBe(false);

    const customHome = makeTempDir("meru-v092-md-custom-");
    const customSrv = await startMindServer({
      homeDir: customHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
      contentBaseUrl: null,
      attachmentStorage: makeDummyStoragePort(),
    });
    openServers.push(customSrv);
    expect(customSrv.markdownPreviewAllowed).toBe(false);

    const badPubHome = makeTempDir("meru-v092-md-badpub-");
    const badPubSrv = await startMindServer({
      homeDir: badPubHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: "not-a-valid-url",
      contentBaseUrl: null,
    });
    openServers.push(badPubSrv);
    expect(badPubSrv.markdownPreviewAllowed).toBe(false);

    // 2c. Live HTTP upload, show card, ticket & raw /_meru/content/:id headers
    const rootRealm = loopSrv.engine.db.getRealmByPath(loopSrv.orgId, "/")!;
    const tok = loopSrv.createToken({
      actorId: "md-tester",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    const exactLimitContent = Buffer.concat([
      Buffer.from("# Exact 256 KiB\n", "utf8"),
      Buffer.alloc(262_144 - Buffer.byteLength("# Exact 256 KiB\n", "utf8"), "a"),
    ]);
    expect(exactLimitContent.length).toBe(262_144);
    const overLimitContent = Buffer.concat([
      exactLimitContent,
      Buffer.from("x", "utf8"),
    ]);
    expect(overLimitContent.length).toBe(262_145);

    const uplSmall = await uploadAttachmentHttp({
      srvUrl: loopSrv.url,
      token: tok.token,
      filename: "bounded-ok.md",
      mime: "text/markdown",
      content: exactLimitContent,
    });
    const uplBig = await uploadAttachmentHttp({
      srvUrl: loopSrv.url,
      token: tok.token,
      filename: "oversize.md",
      mime: "text/markdown",
      content: overLimitContent,
    });

    const writeRes = await fetch(`${loopSrv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Markdown preview boundary verification",
        body: "Contains exact 256 KiB and 256 KiB + 1 byte markdown attachments.",
        about: ["none"],
        attachments: [
          { uploadId: uplSmall, caption: "Exact 256 KiB markdown" },
          { uploadId: uplBig, caption: "Oversize 256 KiB + 1B markdown" },
        ],
      }),
    });
    expect(writeRes.status).toBe(200);
    const written = (await writeRes.json()) as { record: { id: string } };
    const writtenId = written.record.id;
    expect(writtenId).toMatch(/^rec_/);

    const showRes = await fetch(
      `${loopSrv.url}/v1/show?ref=${encodeURIComponent(writtenId)}`,
      { headers: { Authorization: `Bearer ${tok.token}` } },
    );
    expect(showRes.status).toBe(200);
    const showJson = (await showRes.json()) as {
      refType: string;
      entry: {
        attachments: Array<{
          id: string;
          filename: string;
          bytes: number;
          previewMode: string;
        }>;
      };
    };
    const okCard = showJson.entry.attachments.find(
      (a) => a.filename === "bounded-ok.md",
    )!;
    const bigCard = showJson.entry.attachments.find(
      (a) => a.filename === "oversize.md",
    )!;
    expect(okCard.previewMode).toBe("markdown");
    expect(bigCard.previewMode).toBe("download");

    // Ticket without ?download=true -> previewMode: "markdown"; with ?download=true -> "download"
    const ticketRes = await fetch(
      `${loopSrv.url}/v1/attachments/${okCard.id}/ticket`,
      { headers: { Authorization: `Bearer ${tok.token}` } },
    );
    expect(ticketRes.status).toBe(200);
    const ticketJson = (await ticketRes.json()) as {
      url: string;
      previewMode: string;
      bytes: number;
    };
    expect(ticketJson.previewMode).toBe("markdown");
    expect(ticketJson.bytes).toBe(262_144);

    const dlTicketRes = await fetch(
      `${loopSrv.url}/v1/attachments/${okCard.id}/ticket?download=true`,
      { headers: { Authorization: `Bearer ${tok.token}` } },
    );
    expect(dlTicketRes.status).toBe(200);
    const dlTicketJson = (await dlTicketRes.json()) as {
      url: string;
      previewMode: string;
    };
    expect(dlTicketJson.previewMode).toBe("download");

    // Raw /_meru/content/:id response headers for markdown preview ticket
    const rawRes = await fetch(ticketJson.url, {
      credentials: "omit",
      redirect: "error",
    });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    const rawCsp = rawRes.headers.get("content-security-policy") ?? "";
    expect(rawCsp).toContain("sandbox");
    expect(rawCsp).toContain("default-src 'none'");
    expect(rawCsp).not.toContain("allow-scripts");
    expect(rawCsp).not.toContain("allow-same-origin");
    expect(rawRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rawRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(rawRes.headers.get("cache-control")).toBe("private, no-store");
    expect(rawRes.headers.get("x-frame-options")).toBeNull();
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());
    expect(rawBuf.length).toBe(262_144);

    // 2d. Studio VM tests: openAttachmentByClick, renderModal, streaming cap, Mermaid OFF, XSS neutralization, abort/clear & fail-closed fallback
    const { doc, body, makeEl } = createFakeDom();
    const modalLayer = makeEl("div");
    modalLayer.id = "meru-modal-layer";
    body.appendChild(modalLayer);

    const fetchCalls: Array<{ url: string; opts: Record<string, unknown> }> = [];
    let mockFetchImpl: (
      url: string,
      opts?: Record<string, unknown>,
    ) => Promise<unknown> = async () => {
      throw new Error("unconfigured mockFetch");
    };
    let nextTicketResp: Record<string, unknown> = {};
    const triggeredDownloads: Array<{ url: string; filename: string }> = [];
    let renderModalLayerCalls = 0;

    const vmState: Record<string, unknown> = {
      lang: "en",
      navEpoch: 1,
      modal: null,
      attachmentPreview: null,
      attachmentLoadingIds: new Set<string>(),
      attachmentTicketSeq: 0,
      attachmentMarkdownAbort: null,
      attachmentMarkdownFetchSeq: 0,
      openEntry: { id: "rec_md_1", includeDescendantSeabed: false },
    };

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      document: doc,
      window: {
        location: { origin: "http://127.0.0.1:3800" },
      },
      URL,
      Event,
      AbortController,
      TextDecoder,
      Uint8Array,
      MAX_MARKDOWN_PREVIEW_BYTES: 262_144,
      activeSearchModalUpdater: null,
      fetch: (url: string, opts?: Record<string, unknown>) => {
        fetchCalls.push({ url, opts: opts ?? {} });
        return mockFetchImpl(url, opts);
      },
      client: {
        attachments: {
          ticket: async () => nextTicketResp,
        },
      },
      st: (k: string) => k,
      formatBytes: (n: number) => `${n} B`,
      iconForAttachment: () => makeEl("svg"),
      ICONS: {
        download: () => makeEl("svg"),
        externalLink: () => makeEl("svg"),
        close: () => makeEl("svg"),
      },
      makeIconBtn: (
        icon: FakeEl,
        label: string,
        onClick: (ev?: unknown) => void,
        extraClass?: string,
      ) => {
        const btn = makeEl("button");
        btn.type = "button";
        btn.title = label;
        btn.className = extraClass || "";
        btn.appendChild(icon);
        btn.addEventListener("click", onClick);
        return btn;
      },
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      closePopover: () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      triggerAttachmentDownload: (url: string, filename: string) => {
        triggeredDownloads.push({ url, filename });
      },
      renderModalLayer: () => {
        renderModalLayerCalls += 1;
      },
      requestAnimationFrame: (fn: () => void) => fn(),
      render: () => {},
    };

    const studioVmCode = [
      extractBlock(DEFAULT_SHELL_JS, "function isSafeAttachmentUrl("),
      extractBlock(DEFAULT_SHELL_JS, "function teardownAttachmentPreviewMedia("),
      extractBlock(DEFAULT_SHELL_JS, "function invalidateAttachmentPreview("),
      extractBlock(DEFAULT_SHELL_JS, "async function requestAttachmentTicket("),
      extractBlock(DEFAULT_SHELL_JS, "async function downloadAttachmentByClick("),
      extractBlock(DEFAULT_SHELL_JS, "async function openAttachmentByClick("),
      extractBlock(DEFAULT_SHELL_JS, "function closeModal("),
      extractBlock(DEFAULT_SHELL_JS, "function renderModal("),
    ].join("\n\n");
    vm.runInNewContext(studioVmCode, vmSandbox);

    const openClick = vmSandbox.openAttachmentByClick as (
      att: Record<string, unknown>,
      entryId: string,
    ) => Promise<void>;
    const renderModalFn = vmSandbox.renderModal as () => FakeEl | null;
    const closeModalFn = vmSandbox.closeModal as (opts?: unknown) => void;
    const invalidateFn = vmSandbox.invalidateAttachmentPreview as (
      entryId?: string | null,
    ) => void;

    // 2d-i. Fail-closed download fallback on cross-origin URL and oversize bytes > 262144
    nextTicketResp = {
      url: "https://other-origin.example/_meru/content/att_x?t=sig",
      previewMode: "markdown",
      mime: "text/markdown",
      filename: "cross.md",
      bytes: 128,
    };
    await openClick(
      { id: "att_x", filename: "cross.md", mime: "text/markdown", bytes: 128 },
      "rec_md_1",
    );
    expect(renderModalLayerCalls).toBe(0);
    expect(vmState.modal).toBeNull();
    expect(triggeredDownloads).toHaveLength(1);
    expect(triggeredDownloads[0]!.filename).toBe("cross.md");

    nextTicketResp = {
      url: "http://127.0.0.1:3800/_meru/content/att_big?t=sig",
      previewMode: "markdown",
      mime: "text/markdown",
      filename: "too-big.md",
      bytes: 262_145,
    };
    await openClick(
      {
        id: "att_big",
        filename: "too-big.md",
        mime: "text/markdown",
        bytes: 262_145,
      },
      "rec_md_1",
    );
    expect(renderModalLayerCalls).toBe(0);
    expect(triggeredDownloads).toHaveLength(2);

    // 2d-ii. Valid same-origin .md opens modal, fetches with credentials:"omit", redirect:"error", cache:"no-store", Mermaid OFF
    const hostileMdPayload = [
      "# Safe Heading",
      "",
      '<script>window.__xss=1</script>',
      "",
      '<img src="x" onerror="alert(1)">',
      "",
      "[evil](javascript:alert(1)) and [ok](https://example.com)",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
    ].join("\n");
    const hostileBytes = new TextEncoder().encode(hostileMdPayload);

    mockFetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === "content-length" ? String(hostileBytes.byteLength) : null) },
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (!sent) {
                sent = true;
                return { done: false, value: hostileBytes };
              }
              return { done: true, value: undefined };
            },
            cancel: async () => {},
          };
        },
      },
    });

    nextTicketResp = {
      url: "http://127.0.0.1:3800/_meru/content/att_ok?t=sig",
      previewMode: "markdown",
      mime: "text/markdown",
      filename: "hostile.md",
      bytes: hostileBytes.byteLength,
    };
    await openClick(
      {
        id: "att_ok",
        filename: "hostile.md",
        mime: "text/markdown",
        bytes: hostileBytes.byteLength,
      },
      "rec_md_1",
    );
    expect(renderModalLayerCalls).toBe(1);
    expect(vmState.modal).toBe("attachment-preview");

    modalLayer.replaceChildren();
    const renderedModal = renderModalFn()!;
    expect(renderedModal).not.toBeNull();
    modalLayer.appendChild(renderedModal);
    await flushMicrotasks();

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.opts.credentials).toBe("omit");
    expect(fetchCalls[0]!.opts.redirect).toBe("error");
    expect(fetchCalls[0]!.opts.cache).toBe("no-store");
    expect(fetchCalls[0]!.opts.signal).toBeDefined();

    const mdEl = modalLayer.querySelector('[data-ui="attachment-preview-markdown"]');
    expect(mdEl).not.toBeNull();
    expect(mdEl!.enableMermaid).toBe(false);
    expect(mdEl!.getAttribute("data-mermaid")).toBe("off");
    expect(mdEl!.source).toBe(hostileMdPayload);

    // 2d-iii. Verify real MARKDOWN_JS_SOURCE mountSafeMarkdown neutralizes hostile payload with Mermaid OFF
    const mdSandboxDom = createFakeDom();
    const mdModCode =
      MARKDOWN_JS_SOURCE.replace(/^import\s+.*$/gm, "").replace(
        /\bexport\s+/g,
        "",
      ) + "\n;({ mountSafeMarkdown })";
    const mdApi = vm.runInNewContext(mdModCode, {
      Lexer,
      document: mdSandboxDom.doc,
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:" } },
      URL,
      ShadowRoot: function ShadowRoot() {},
      IntersectionObserver: undefined,
      navigator: {},
      setTimeout,
      clearTimeout,
    }) as {
      mountSafeMarkdown: (
        container: FakeEl,
        source: string,
        opts?: { enableMermaid?: boolean },
      ) => { teardown: () => void };
    };
    const mdHost = mdSandboxDom.makeEl("div");
    mdApi.mountSafeMarkdown(mdHost, hostileMdPayload, { enableMermaid: false });
    const shadow = mdHost.shadowRoot!;
    expect(shadow.querySelectorAll("script")).toHaveLength(0);
    expect(shadow.querySelectorAll("img")).toHaveLength(0);
    expect(shadow.querySelectorAll("iframe")).toHaveLength(0);
    const links = shadow.querySelectorAll("a");
    expect(links.some((a) => /^javascript:/i.test(a.href || a.getAttribute("href") || ""))).toBe(false);
    expect(links.some((a) => a.href === "https://example.com" || a.getAttribute("href") === "https://example.com")).toBe(true);
    expect(shadow.textContent).toContain("Safe Heading");
    expect(shadow.textContent).toContain("<script>window.__xss=1</script>");
    expect(shadow.textContent).toContain("graph TD");

    // 2d-iv. Streaming 256 KiB byte cap (chunked stream without Content-Length exceeding 262,144 bytes)
    let readerCancelled = false;
    let streamSignalAborted = false;
    mockFetchImpl = async (_url, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      sig?.addEventListener("abort", () => {
        streamSignalAborted = true;
      });
      let chunkIdx = 0;
      const chunks = [
        new Uint8Array(150_000).fill(65),
        new Uint8Array(112_145).fill(66), // sum = 262,145 > 262,144!
      ];
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              if (chunkIdx < chunks.length) {
                return { done: false, value: chunks[chunkIdx++] };
              }
              return { done: true, value: undefined };
            },
            cancel: async () => {
              readerCancelled = true;
            },
          }),
        },
      };
    };
    modalLayer.replaceChildren();
    const modalStreamCap = renderModalFn()!;
    modalLayer.appendChild(modalStreamCap);
    await flushMicrotasks();
    expect(readerCancelled).toBe(true);
    expect(streamSignalAborted).toBe(true);
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-markdown"]'),
    ).toBeNull();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-too-large"]'),
    ).not.toBeNull();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-fallback-download"]'),
    ).not.toBeNull();

    // 2d-v. Abort & clear on closeModal, navigation (navEpoch), and redaction (invalidateAttachmentPreview)
    // First test closeModal during in-flight fetch + mounted markdown teardown
    let resolveInflightFetch: ((v: unknown) => void) | null = null;
    let closeAbortFired = false;
    mockFetchImpl = (_url, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      sig?.addEventListener("abort", () => {
        closeAbortFired = true;
      });
      return new Promise((resolve) => {
        resolveInflightFetch = resolve;
      });
    };
    modalLayer.replaceChildren();
    const modalForClose = renderModalFn()!;
    modalLayer.appendChild(modalForClose);
    expect(vmState.attachmentMarkdownAbort).not.toBeNull();
    closeModalFn();
    expect(closeAbortFired).toBe(true);
    expect(vmState.attachmentMarkdownAbort).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();
    const makeStreamingMdResponse = (bytes: Uint8Array) => ({
      ok: true,
      status: 200,
      headers: {
        get: (k: string) =>
          k.toLowerCase() === "content-length" ? String(bytes.byteLength) : null,
      },
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (!sent) {
                sent = true;
                return { done: false, value: bytes };
              }
              return { done: true, value: undefined };
            },
            cancel: async () => {},
          };
        },
      },
    });
    // Late response after closeModal must be ignored cleanly
    resolveInflightFetch!(makeStreamingMdResponse(hostileBytes));
    await flushMicrotasks();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-markdown"]'),
    ).toBeNull();

    // Test navigation epoch change during in-flight fetch ignores late response
    vmState.modal = "attachment-preview";
    vmState.attachmentPreview = {
      entryId: "rec_md_1",
      attachment: { id: "att_ok", filename: "hostile.md", mime: "text/markdown", bytes: hostileBytes.byteLength },
      ticket: { url: "http://127.0.0.1:3800/_meru/content/att_ok?t=sig", previewMode: "markdown", mime: "text/markdown", filename: "hostile.md", bytes: hostileBytes.byteLength },
    };
    let resolveNavFetch: ((v: unknown) => void) | null = null;
    mockFetchImpl = () =>
      new Promise((resolve) => {
        resolveNavFetch = resolve;
      });
    modalLayer.replaceChildren();
    const modalForNav = renderModalFn()!;
    modalLayer.appendChild(modalForNav);
    vmState.navEpoch = Number(vmState.navEpoch) + 1;
    resolveNavFetch!(makeStreamingMdResponse(hostileBytes));
    await flushMicrotasks();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-markdown"]'),
    ).toBeNull();

    // Test redaction via invalidateAttachmentPreview(entryId): tears down mounted <meru-markdown> & clears DOM + aborts in-flight fetch
    mockFetchImpl = async () => makeStreamingMdResponse(hostileBytes);
    modalLayer.replaceChildren();
    const modalForRedact = renderModalFn()!;
    modalLayer.appendChild(modalForRedact);
    await flushMicrotasks();
    const mountedMd = modalLayer.querySelector(
      '[data-ui="attachment-preview-markdown"]',
    )!;
    expect(mountedMd).not.toBeNull();
    expect(mountedMd.source).toBe(hostileMdPayload);
    invalidateFn("rec_md_1");
    expect(mountedMd.teardownCalled).toBe(true);
    expect(mountedMd.source).toBe("");
    const mdStage = modalLayer.querySelector(
      '[data-ui="attachment-markdown-stage"]',
    );
    expect(mdStage!.childNodes).toHaveLength(0);
  });

  it("Gate 3: Verifiable bounded lexical matchedAttachments (priority, cap <= 3, FTS-only, zero fabrication, visibility/redaction guards, Markdown & Studio VM)", async () => {
    // 3a. Unit tests for findLexicalMatchedAttachments
    expect(MAX_MATCHED_ATTACHMENTS_PER_ITEM).toBe(3);
    const makeAtt = (
      id: string,
      ordinal: number,
      filename: string,
      companionText: string,
      redactedAt: string | null = null,
    ): EntryAttachmentRecord => ({
      id,
      orgId: "org_1",
      entryType: "record",
      entryId: "rec_1",
      ordinal,
      storageKey: `k_${id}`,
      filename,
      mime: "text/plain",
      channel: "file",
      bytes: 32,
      sha256: "b".repeat(64),
      companionText,
      createdAt: "2026-12-09T00:00:00.000Z",
      redactedAt,
      purgedAt: null,
    });

    const unitBlobs = [
      makeAtt("att_cap1", 0, "notes-a.txt", "Observability quasar metrics summary"),
      makeAtt("att_cap2", 1, "notes-b.txt", "Backup quasar runbook"),
      makeAtt("att_fn1", 2, "quasar-topology.md", "General architecture"),
      makeAtt("att_both", 3, "quasar-final.md", "Official quasar rollout plan"),
      makeAtt("att_redacted", 4, "quasar-deleted.md", "quasar secret", "2026-12-09T01:00:00.000Z"),
      makeAtt("att_nomatch", 5, "unrelated.txt", "Nothing relevant here"),
    ];
    const unitMatched = findLexicalMatchedAttachments("quasar", unitBlobs);
    expect(unitMatched).toEqual([
      { id: "att_both", filename: "quasar-final.md", matchedIn: "both" },
      { id: "att_fn1", filename: "quasar-topology.md", matchedIn: "filename" },
      { id: "att_cap1", filename: "notes-a.txt", matchedIn: "caption" },
    ]);
    expect(unitMatched).toHaveLength(3);

    // 3b. End-to-end HTTP + SeaEngine (with deterministic stub EmbedderPort for vector-only test!)
    const homeDir = makeTempDir("meru-v092-gate3-");
    const stubEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      async embed(text: string): Promise<Float32Array | null> {
        // Assign identical high-similarity vector for the vector-only probe and its target record,
        // orthogonal vector for everything else.
        if (
          text.includes("Vector semantic beacon") ||
          text.includes("nebula-vector-only-query")
        ) {
          return new Float32Array([1, 0, 0, 0]);
        }
        return new Float32Array([0, 1, 0, 0]);
      },
    };
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: stubEmbedder,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const engine = srv.engine;
    const orgId = srv.orgId;
    const rootRealm = engine.db.getRealmByPath(orgId, "/")!;
    engine.ledger.setOrgPolicy({
      actor: humanAlice,
      orgId,
      policy: "tree",
    });
    const alphaRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const betaRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });
    const alphaTok = srv.createToken({
      actorId: "alpha-agent",
      actorKind: "agent",
      boundRealmId: alphaRealm.id,
    });
    const betaTok = srv.createToken({
      actorId: "beta-agent",
      actorKind: "agent",
      boundRealmId: betaRealm.id,
    });

    const writeEntryWithAtts = async (params: {
      token: string;
      inRealm: string;
      title: string;
      body: string;
      files: Array<{ filename: string; content: string; caption: string }>;
    }): Promise<string> => {
      const attachments: Array<{ uploadId: string; caption: string }> = [];
      for (const f of params.files) {
        const uploadId = await uploadAttachmentHttp({
          srvUrl: srv.url,
          token: params.token,
          filename: f.filename,
          mime: f.filename.endsWith(".md") ? "text/markdown" : "text/plain",
          content: f.content,
        });
        attachments.push({ uploadId, caption: f.caption });
      }
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: params.inRealm,
          kind: "finding",
          title: params.title,
          body: params.body,
          about: ["none"],
          attachments,
        }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { record: { id: string } }).record.id;
    };

    // Entry 1: 4 matching attachments (1 both, 1 filename, 2 caption) + 1 non-matching
    const recMulti = await writeEntryWithAtts({
      token: alphaTok.token,
      inRealm: "/alpha",
      title: "Rollout checklist overview",
      body: "Main document body has generic status notes.",
      files: [
        {
          filename: "notes-caption-1.txt",
          content: "c1",
          caption: "First zephyrlog diagnostics caption",
        },
        {
          filename: "notes-caption-2.txt",
          content: "c2",
          caption: "Second zephyrlog trace caption",
        },
        {
          filename: "zephyrlog-`raw`.md",
          content: "# topology",
          caption: "Topology diagram without keyword",
        },
        {
          filename: "zephyrlog-master.md",
          content: "# master",
          caption: "Authoritative zephyrlog specification",
        },
        {
          filename: "unrelated.txt",
          content: "x",
          caption: "Plain memo",
        },
      ],
    });

    // Entry 2: body-only match (attachment does NOT match query)
    const recBodyOnly = await writeEntryWithAtts({
      token: alphaTok.token,
      inRealm: "/alpha",
      title: "Body mentions zephyrlog directly",
      body: "Only the body mentions zephyrlog and the attachment is unrelated.",
      files: [
        {
          filename: "plain-summary.txt",
          content: "hello",
          caption: "Unrelated appendix",
        },
      ],
    });

    // Entry 3: vector-only hit (attachment exists, query has zero lexical overlap with title/body/attachments)
    const recVectorOnly = await writeEntryWithAtts({
      token: alphaTok.token,
      inRealm: "/alpha",
      title: "Vector semantic beacon",
      body: "Semantic beacon entry with unrelated wording.",
      files: [
        {
          filename: "beacon-appendix.txt",
          content: "beacon",
          caption: "Beacon metadata",
        },
      ],
    });

    // Entry 4: cross-realm sibling in /beta matching zephyrlog (invisible to /alpha viewer)
    await writeEntryWithAtts({
      token: betaTok.token,
      inRealm: "/beta",
      title: "Beta private entry",
      body: "Beta notes",
      files: [
        {
          filename: "zephyrlog-beta-secret.md",
          content: "beta",
          caption: "zephyrlog beta only",
        },
      ],
    });

    // Entry 5: secret entry in /alpha (rejected attachments by policy, still verify secret exclusion)
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      targetRealmId: alphaRealm.id,
      kind: "finding",
      title: "Secret zephyrlog record",
      payload: { body: "zephyrlog sealed" },
      sensitivity: "secret",
    });

    await engine.sea.syncEmbeddings();

    // FTS search for "zephyrlog" as /alpha viewer
    const ftsSearch = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "zephyrlog",
      limit: 20,
    });
    const multiHit = ftsSearch.items.find((i) => i.id === recMulti);
    expect(multiHit).toBeDefined();
    expect(multiHit!.matchedAttachments).toHaveLength(3);
    expect(multiHit!.matchedAttachments!.map((m) => m.matchedIn)).toEqual([
      "both",
      "filename",
      "caption",
    ]);
    expect(multiHit!.matchedAttachments![0]!.filename).toBe(
      "zephyrlog-master.md",
    );
    expect(multiHit!.matchedAttachments![1]!.filename).toBe(
      "zephyrlog-`raw`.md",
    );
    expect(multiHit!.matchedAttachments![2]!.filename).toBe(
      "notes-caption-1.txt",
    );

    // Body-only hit omits matchedAttachments
    const bodyHit = ftsSearch.items.find((i) => i.id === recBodyOnly);
    expect(bodyHit).toBeDefined();
    expect(bodyHit!.matchedAttachments).toBeUndefined();

    // Cross-realm /beta and secret entries never appear
    expect(
      ftsSearch.items.some((i) =>
        (i.matchedAttachments ?? []).some((m) =>
          m.filename.includes("beta-secret"),
        ),
      ),
    ).toBe(false);
    expect(
      ftsSearch.items.some((i) => i.title.includes("Secret zephyrlog")),
    ).toBe(false);

    // Exact-ID search omits matchedAttachments
    const exactIdSearch = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: recMulti,
      limit: 10,
    });
    const exactHit = exactIdSearch.items.find((i) => i.id === recMulti);
    expect(exactHit).toBeDefined();
    expect(exactHit!.matchedBy).not.toContain("fts");
    for (const it of exactIdSearch.items) {
      expect(it.matchedAttachments).toBeUndefined();
    }

    // Filter-only recall omits matchedAttachments
    const filterOnlyRecall = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "",
      kind: ["finding"],
      limit: 20,
    });
    for (const it of filterOnlyRecall.items) {
      expect(it.matchedAttachments).toBeUndefined();
    }

    // Vector-only hit omits matchedAttachments (zero fabrication!)
    const vecSearch = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "nebula-vector-only-query",
      limit: 10,
    });
    const vecHit = vecSearch.items.find((i) => i.id === recVectorOnly);
    expect(vecHit).toBeDefined();
    expect(vecHit!.matchedBy).toContain("vector");
    expect(vecHit!.matchedBy).not.toContain("fts");
    expect(vecHit!.matchedAttachments).toBeUndefined();

    // Markdown formatting renders safe code-span matched attachments line (escaping backticks in filename!)
    const searchMd = formatSearchMarkdown(ftsSearch);
    expect(searchMd).toContain("  - Matched attachments: ");
    expect(searchMd).toContain("`zephyrlog-master.md` (both)");
    expect(searchMd).toContain("``zephyrlog-`raw`.md`` (filename)");
    expect(searchMd).toContain("`notes-caption-1.txt` (caption)");

    const recallRes = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "zephyrlog",
      limit: 20,
    });
    const recallMd = formatRecallMarkdown(recallRes);
    expect(recallMd).toContain("  - Matched attachments: ");
    expect(recallMd).toContain("`zephyrlog-master.md` (both)");

    // Redacting recMulti removes matchedAttachments (and entry disappears / never exposes attachment hints)
    await engine.ledger.redact({
      actor: humanAlice,
      viewerRealmId: alphaRealm.id,
      entryId: recMulti,
      reason: "v0.9.2 matchedAttachments redaction gate",
    });
    const afterRedactSearch = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: alphaRealm.id,
      query: "zephyrlog",
      history: true,
      limit: 20,
    });
    const redactedHit = afterRedactSearch.items.find((i) => i.id === recMulti);
    if (redactedHit) {
      expect(redactedHit.matchedAttachments).toBeUndefined();
    }

    // 3c. Studio VM test: renderSearchEntryResults & buildStudioEntryRow render [data-ui="search-matched-attachment"]
    const { doc, makeEl } = createFakeDom();
    const studioSearchSandbox: Record<string, unknown> = {
      state: {
        lang: "en",
        search: { activeIndex: 0 },
      },
      document: doc,
      ICONS: {
        paperclip: () => makeEl("svg"),
        clock: () => makeEl("svg"),
        alert: () => makeEl("svg"),
      },
      st: (k: string, arg?: unknown) =>
        k === "attachmentMatchedHint"
          ? `Matched attachment: ${String(arg ?? "")}`
          : k,
      kindMeta: () => ({
        key: "finding",
        label: "Finding",
        icon: () => makeEl("svg"),
      }),
      statusMeta: () => ({
        key: "active",
        label: "Active",
        notable: false,
      }),
      formatAuthorName: () => "alice",
      formatRelativeTime: () => "today",
      relTime: () => "today",
      shortTime: () => "12:00",
      formatStamp: (v: string) => v,
      compactRealmLabel: (r: string) => r,
      getEntryObjectChips: () => [],
      applyHighlightRanges: (text: string) => doc.createTextNode(text),
      formatSearchDateMeta: () => ({ text: "2026-12-09", undated: false }),
      formatSearchScopeSummary: () => null,
      formatEntryDisplayTitle: (item: { title: string }) => item.title,
      appendHighlightedText: (el: FakeEl, text: string) => {
        el.textContent = text;
      },
      isEntryRowInactive: () => false,
      buildAttachmentCountBadge: (count: number) => {
        if (!count) return null;
        const b = makeEl("span");
        b.dataset.ui = "attachment-count-badge";
        b.textContent = String(count);
        return b;
      },
      renderEntryObjectChips: () => null,
      updateSearchActiveDescendant: () => {},
    };
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function renderSearchEntryResults("),
        extractBlock(DEFAULT_SHELL_JS, "function buildStudioEntryRow("),
      ].join("\n\n"),
      studioSearchSandbox,
    );

    const renderSearchFn = studioSearchSandbox.renderSearchEntryResults as (
      bodyEl: FakeEl,
      results: { items: Array<Record<string, unknown>>; query: string },
      onSelect: (id: string) => void,
      opts: Record<string, unknown>,
    ) => void;
    const buildRowFn = studioSearchSandbox.buildStudioEntryRow as (
      item: Record<string, unknown>,
      opts?: Record<string, unknown>,
    ) => FakeEl;

    const paletteBody = makeEl("div");
    renderSearchFn(
      paletteBody,
      {
        query: "zephyrlog",
        items: [
          {
            id: "rec_1",
            kind: "finding",
            status: "active",
            title: "Has matched attachments",
            snippet: "Matched snippet",
            realmPath: "/alpha",
            attachmentCount: 4,
            matchedAttachments: [
              { id: "att_1", filename: "zephyrlog-master.md", matchedIn: "both" },
              { id: "att_2", filename: "zephyrlog-raw.md", matchedIn: "filename" },
            ],
          },
          {
            id: "rec_2",
            kind: "finding",
            status: "retracted",
            redactedAt: "2026-12-09T01:00:00.000Z",
            title: "[REDACTED]",
            matchedAttachments: [
              { id: "att_3", filename: "should-never-render.md", matchedIn: "filename" },
            ],
          },
        ],
      },
      () => {},
      {},
    );
    const searchHints = paletteBody.querySelectorAll(
      '[data-ui="search-matched-attachment"]',
    );
    expect(searchHints).toHaveLength(1);
    expect(searchHints[0]!.textContent).toContain("zephyrlog-master.md");
    expect(searchHints[0]!.textContent).toContain("+1");
    expect(searchHints[0]!.dataset.matchCount).toBe("2");

    const canvasRow = buildRowFn({
      id: "rec_1",
      kind: "finding",
      status: "active",
      title: "Canvas row with matched attachment",
      snippet: "Snippet",
      realmPath: "/alpha",
      matchedAttachments: [
        { id: "att_1", filename: "zephyrlog-master.md", matchedIn: "caption" },
      ],
    });
    const rowHint = canvasRow.querySelector(
      '[data-ui="search-matched-attachment"]',
    );
    expect(rowHint).not.toBeNull();
    expect(rowHint!.textContent).toContain("zephyrlog-master.md");
  });

  it("Gate 4: Unified persistent 全部 | 发现 | 决定 | 提议 filters on Realm entries & Object stream + server-side repeated ?kind= pagination", async () => {
    const homeDir = makeTempDir("meru-v092-gate4-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const engine = srv.engine;
    const orgId = srv.orgId;
    const rootRealm = engine.db.getRealmByPath(orgId, "/")!;
    const realm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId,
      parentId: rootRealm.id,
      slug: "filter-lab",
      name: "Filter Lab",
    });
    const obj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realm.id,
      targetRealmId: realm.id,
      kind: "project",
      name: "filter-proj",
    });
    const tok = srv.createToken({
      actorId: "filter-agent",
      actorKind: "agent",
      boundRealmId: realm.id,
    });

    // Seed 2 older proposals + 2 decisions + 28 newer findings attached to BOTH /filter-lab and project:filter-proj
    // so proposals sit strictly on page 2 (offset >= 25) of unfiltered limit=25 listings!
    const proposalIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const rec = await engine.ledger.appendRecord({
        actor: agentBot,
        viewerRealmId: realm.id,
        targetRealmId: realm.id,
        kind: "proposal",
        title: `Page2 proposal #${i + 1}`,
        payload: { body: `filterlabtoken proposal body ${i + 1}` },
        objectIds: [obj.id],
        occurredAt: `2026-11-01T00:0${i}:00.000Z`,
      });
      proposalIds.push(rec.id);
    }
    const decisionIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const rec = await engine.ledger.appendRecord({
        actor: agentBot,
        viewerRealmId: realm.id,
        targetRealmId: realm.id,
        kind: "decision",
        title: `Page2 decision #${i + 1}`,
        payload: { body: `filterlabtoken decision body ${i + 1}` },
        objectIds: [obj.id],
        occurredAt: `2026-11-02T00:0${i}:00.000Z`,
      });
      decisionIds.push(rec.id);
    }
    for (let i = 0; i < 28; i += 1) {
      const day = String(1 + Math.floor(i / 24)).padStart(2, "0");
      const hr = String(i % 24).padStart(2, "0");
      await engine.ledger.appendRecord({
        actor: agentBot,
        viewerRealmId: realm.id,
        targetRealmId: realm.id,
        kind: "finding",
        title: `Recent finding #${i + 1}`,
        payload: { body: `filterlabtoken finding body ${i + 1}` },
        objectIds: [obj.id],
        occurredAt: `2026-12-${day}T${hr}:00:00.000Z`,
      });
    }

    const authHeaders = { Authorization: `Bearer ${tok.token}` };

    // 4a. Realm entries pagination proof: page 1 unfiltered has 0 proposals; ?kind=proposal returns both on page 1!
    const realmUnfilteredRes = await fetch(
      `${srv.url}/v1/ls?ref=${encodeURIComponent("/filter-lab")}&only=entries&limit=25`,
      { headers: authHeaders },
    );
    expect(realmUnfilteredRes.status).toBe(200);
    const realmUnfiltered = (await realmUnfilteredRes.json()) as {
      items: Array<{ id: string; kind: string }>;
      nextCursor?: string | null;
    };
    expect(realmUnfiltered.items).toHaveLength(25);
    expect(realmUnfiltered.nextCursor).toBeTruthy();
    expect(
      realmUnfiltered.items.filter((i) => i.kind === "proposal"),
    ).toHaveLength(0);

    const realmProposalRes = await fetch(
      `${srv.url}/v1/ls?ref=${encodeURIComponent("/filter-lab")}&only=entries&limit=25&kind=proposal`,
      { headers: authHeaders },
    );
    expect(realmProposalRes.status).toBe(200);
    const realmProposals = (await realmProposalRes.json()) as {
      items: Array<{ id: string; kind: string }>;
    };
    expect(realmProposals.items.map((i) => i.id).sort()).toEqual(
      [...proposalIds].sort(),
    );

    // Repeated ?kind=decision&kind=proposal on GET /v1/ls
    const realmMultiKindRes = await fetch(
      `${srv.url}/v1/ls?ref=${encodeURIComponent("/filter-lab")}&only=entries&limit=25&kind=decision&kind=proposal`,
      { headers: authHeaders },
    );
    expect(realmMultiKindRes.status).toBe(200);
    const realmMultiKind = (await realmMultiKindRes.json()) as {
      items: Array<{ id: string; kind: string }>;
    };
    expect(realmMultiKind.items.map((i) => i.id).sort()).toEqual(
      [...decisionIds, ...proposalIds].sort(),
    );
    expect(realmMultiKind.items.every((i) => i.kind !== "finding")).toBe(true);

    // Repeated ?kind=decision&kind=proposal on GET /v1/search
    const searchMultiKindRes = await fetch(
      `${srv.url}/v1/search?query=filterlabtoken&in=${encodeURIComponent("/filter-lab")}&kind=decision&kind=proposal&limit=25`,
      { headers: authHeaders },
    );
    expect(searchMultiKindRes.status).toBe(200);
    const searchMultiKind = (await searchMultiKindRes.json()) as {
      items: Array<{ id: string; kind: string }>;
    };
    expect(searchMultiKind.items.map((i) => i.id).sort()).toEqual(
      [...decisionIds, ...proposalIds].sort(),
    );

    // 4b. Object record stream pagination proof: page 1 unfiltered has 0 proposals; ?kind=proposal returns both on page 1!
    const objUnfilteredRes = await fetch(
      `${srv.url}/v1/ls?ref=${encodeURIComponent("project:filter-proj")}&only=entries&limit=25`,
      { headers: authHeaders },
    );
    expect(objUnfilteredRes.status).toBe(200);
    const objUnfiltered = (await objUnfilteredRes.json()) as {
      items: Array<{ id: string; kind: string }>;
      nextCursor?: string | null;
    };
    expect(objUnfiltered.items).toHaveLength(25);
    expect(objUnfiltered.nextCursor).toBeTruthy();
    expect(objUnfiltered.items.filter((i) => i.kind === "proposal")).toHaveLength(
      0,
    );

    const objProposalRes = await fetch(
      `${srv.url}/v1/ls?ref=${encodeURIComponent("project:filter-proj")}&only=entries&limit=25&kind=proposal`,
      { headers: authHeaders },
    );
    expect(objProposalRes.status).toBe(200);
    const objProposals = (await objProposalRes.json()) as {
      items: Array<{ id: string; kind: string }>;
    };
    expect(objProposals.items.map((i) => i.id).sort()).toEqual(
      [...proposalIds].sort(),
    );

    // 4c. Studio VM tests for [data-ui="realm-kind-filter-group"], [data-ui="object-kind-filter-group"], & [data-ui="object-stream-kind-filter-chip"]
    const { doc, makeEl } = createFakeDom();
    const lsApiCalls: Array<Record<string, unknown>> = [];
    const loadObjectEntriesCalls: Array<{ ref: string; reset: boolean; kind: string }> = [];

    const studioState: Record<string, unknown> = {
      lang: "zh-CN",
      activeRealmPath: "/filter-lab",
      entriesReqSeq: 0,
      entryKindFilter: "all",
      entrySearchFilter: "",
      showLedgerHistory: false,
      realmEntries: [
        {
          id: "rec_f1",
          kind: "finding",
          status: "active",
          title: "Only finding loaded on page 1",
          realmPath: "/filter-lab",
        },
      ],
      realmEntriesDesiredCount: 25,
      realmEntriesTotal: 32,
      realmEntriesCursor: "cur_1",
      realmEntriesHasMore: true,
      realmEntriesLoadingMore: false,
      realmEntriesRevalidating: false,
      realmSyncedChangeGen: 1,
      serverChangeGen: 1,
      realmSearch: { active: false, q: "", results: null, loading: false, error: null },
      whoami: {
        org: { policy: "open" },
        bound: { realmPath: "/filter-lab" },
        actor: { id: "alice", kind: "human" },
      },
      realms: [
        { id: "r_root", path: "/", parentId: null, archivedAt: null },
        { id: "r_fl", path: "/filter-lab", parentId: "r_root", archivedAt: null },
      ],
      selectedObject: {
        id: obj.id,
        ref: "project:filter-proj",
        kind: "project",
        name: "filter-proj",
        realmPath: "/filter-lab",
        scope: "Filter scope",
        state: "active",
        aliases: [],
        parents: [],
        children: [],
        decisions: [],
        recentProposals: [],
        olderProposalCount: 0,
        rules: [],
        narrative: null,
        mentionsCount: 0,
        entryCount: 32,
      },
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
      objectEntries: [
        {
          id: "rec_f1",
          kind: "finding",
          status: "active",
          title: "Only finding loaded on page 1",
          realmPath: "/filter-lab",
        },
      ],
      objectEntriesTotal: 32,
      objectEntriesDesiredCount: 25,
      objectEntriesCursor: "cur_obj_1",
      objectEntriesHasMore: true,
      objectEntriesLoadingMore: false,
      objectStreamSearchQuery: "",
      objectStreamSearchOpen: false,
      objectStreamSearch: { active: false, q: "", results: null, loading: false, error: null },
      pulses: [],
      selfPulseSessionId: null,
    };

    const filterVmSandbox: Record<string, unknown> = {
      state: studioState,
      document: doc,
      window: { innerWidth: 1280 },
      requestAnimationFrame: (fn: () => void) => fn(),
      client: {
        ls: async (params: Record<string, unknown>) => {
          lsApiCalls.push({ ...params });
          return {
            items:
              params.kind === "proposal"
                ? [{ id: "rec_p1", kind: "proposal", status: "active", title: "Server-fetched proposal" }]
                : studioState.realmEntries,
            total: params.kind === "proposal" ? 2 : 32,
            nextCursor: null,
            hasMore: false,
          };
        },
      },
      st: (k: string) => {
        const dict: Record<string, string> = {
          kindAll: "全部",
          composerKindLabel: "类型筛选",
          objSecRecordStream: "记录流",
          objStreamFilterClear: "清除筛选",
          objStreamFilterProposals: "仅看提议",
          clearFilter: "清除筛选",
        };
        return dict[k] ?? k;
      },
      kindMeta: (k: string) => {
        const labels: Record<string, string> = {
          finding: "发现",
          decision: "决定",
          proposal: "提议",
          claim: "主张",
          verdict: "裁决",
          rule: "规矩",
          thing: "事项",
        };
        return {
          key: k,
          label: labels[k] ?? k,
          icon: () => makeEl("svg"),
        };
      },
      ICONS: new Proxy(
        {},
        {
          get: () => () => makeEl("svg"),
        },
      ),
      makeIconBtn: (icon: FakeEl, label: string, onClick: () => void) => {
        const b = makeEl("button");
        b.title = label;
        b.appendChild(icon);
        b.addEventListener("click", onClick);
        return b;
      },
      makeMeruSubLogo: () => makeEl("svg"),
      createIconSwitch: () => makeEl("div"),
      teardownObjectNarrativeMarkdown: () => {},
      teardownStudioReader: () => {},
      getObjectActivePeers: () => [],
      getVisibleListEntries: () => studioState.realmEntries,
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.textContent = item.title || item.id;
        return row;
      },
      buildObjectBriefSummaryRow: (item: { title: string }) => {
        const r = makeEl("div");
        r.textContent = item.title;
        return r;
      },
      buildRealmPeersStrip: () => null,
      buildRulesWhisperBanner: () => null,
      buildObjectPeersDrawer: () => null,
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      isEntryRowInactive: () => false,
      formatEntryDisplayTitle: (item: { title: string }) => item.title,
      relTime: () => "today",
      fmtNum: (n: number) => String(n),
      getFilteredRealmEntries: () => {
        const list = (studioState.realmEntries as Array<{ kind?: string }>) ?? [];
        const f = String(studioState.entryKindFilter || "all");
        return list.filter((x) => x.kind !== "rule" && (f === "all" || x.kind === f));
      },
      renderSearchEntryResults: () => {},
      resetRealmSearch: () => {},
      runRealmEntriesSearch: () => {},
      runObjectStreamSearch: () => {},
      clearObjectStreamSearch: () => {},
      objectIconForKind: () => makeEl("svg"),
      iconForObjectKind: () => makeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      statusMeta: () => ({ key: "active", label: "Active", notable: false }),
      getEntryObjectChips: () => [],
      formatRelativeTime: () => "today",
      formatStamp: (v: string) => v,
      formatAuthorName: () => "alice",
      looksLikeHtmlDoc: () => false,
      isRealmArchivedInTree: () => false,
      isPulseRealmWritable: () => true,
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      canResolveProposalEntry: () => false,
      extractProposalAboutRefs: () => [],
      render: () => {},
      syncUrlFromState: () => {},
      selectRealm: () => {},
      selectObjectByRef: () => {},
      openEntryInCenter: () => {},
      openWriteModal: () => {},
      openEditObjectModal: () => {},
      openObjectCreateModal: () => {},
      loadObjectEntries: async (ref: string, reset: boolean) => {
        loadObjectEntriesCalls.push({
          ref,
          reset,
          kind: String(studioState.objectEntryKindFilter),
        });
        return { ok: true, stale: false };
      },
      loadObjectMentions: async () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      activeStudioMarkdownEl: null,
      activeObjectNarrativeMarkdownEl: null,
    };

    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      ].join("\n\n"),
      filterVmSandbox,
    );

    const buildEntriesSectionFn = filterVmSandbox.buildEntriesSection as (
      rules: unknown[],
      rc: Record<string, unknown>,
    ) => FakeEl;
    const buildObjectPageFn = filterVmSandbox.buildObjectPage as () => FakeEl;

    // Realm entries: even with ONLY 1 finding loaded, all 4 core pills (全部/发现/决定/提议) render persistently!
    const realmSec = buildEntriesSectionFn([], {
      directEntries: 32,
      subtreeEntries: 32,
    });
    const realmGroup = realmSec.querySelector(
      '[data-ui="realm-kind-filter-group"]',
    );
    expect(realmGroup).not.toBeNull();
    const realmBtns = realmGroup!.querySelectorAll("button.kind-filter-btn");
    expect(realmBtns.map((b) => b.dataset.kind)).toEqual([
      "all",
      "finding",
      "decision",
      "proposal",
    ]);
    expect(realmBtns.map((b) => b.textContent)).toEqual([
      "全部",
      "发现",
      "决定",
      "提议",
    ]);

    // Clicking "proposal" pill fires server-side client.ls(..., { kind: "proposal" })!
    const realmProposalBtn = realmBtns.find(
      (b) => b.dataset.kind === "proposal",
    )!;
    realmProposalBtn.click();
    await flushMicrotasks();
    expect(studioState.entryKindFilter).toBe("proposal");
    expect(lsApiCalls).toHaveLength(1);
    expect(lsApiCalls[0]!.kind).toBe("proposal");

    // Object page: persistent [data-ui="object-kind-filter-group"] with 4 core pills, zero duplicate chip for core kinds
    const objPageAll = buildObjectPageFn();
    const objGroup = objPageAll.querySelector(
      '[data-ui="object-kind-filter-group"]',
    );
    expect(objGroup).not.toBeNull();
    const objBtns = objGroup!.querySelectorAll("button.kind-filter-btn");
    expect(objBtns.map((b) => b.dataset.kind)).toEqual([
      "all",
      "finding",
      "decision",
      "proposal",
    ]);
    expect(objBtns.map((b) => b.textContent)).toEqual([
      "全部",
      "发现",
      "决定",
      "提议",
    ]);
    expect(
      objPageAll.querySelector('[data-ui="object-stream-kind-filter-chip"]'),
    ).toBeNull();

    // Clicking Object "proposal" pill calls loadObjectEntries with kind="proposal", and core kind keeps chip absent
    objBtns.find((b) => b.dataset.kind === "proposal")!.click();
    await flushMicrotasks();
    expect(studioState.objectEntryKindFilter).toBe("proposal");
    expect(loadObjectEntriesCalls).toEqual([
      { ref: "project:filter-proj", reset: true, kind: "proposal" },
    ]);
    const objPageProp = buildObjectPageFn();
    const activePropBtn = objPageProp.querySelector(
      '[data-ui="object-kind-filter-group"] button[data-kind="proposal"]',
    );
    expect(activePropBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(
      objPageProp.querySelector('[data-ui="object-stream-kind-filter-chip"]'),
    ).toBeNull();

    // Non-core kind fallback chip ([data-ui="object-stream-kind-filter-chip"]) renders when kind is e.g. "thing"
    studioState.objectEntryKindFilter = "thing";
    const objPageThing = buildObjectPageFn();
    const fallbackChip = objPageThing.querySelector(
      '[data-ui="object-stream-kind-filter-chip"]',
    );
    expect(fallbackChip).not.toBeNull();
    expect(fallbackChip!.dataset.filterKind).toBe("thing");
  });

  it("Gate 5: CJK ordered compound coverage ranking, boundary table, snippet unity & long-doc sliding-window branch-and-bound parity", async () => {
    // 5a. Boundary table unit tests on SearchConcept.evaluateText / matchText & CJK_COMPOUND_MAX_INSERTIONS
    expect(CJK_COMPOUND_MAX_INSERTIONS).toBe(4);

    const evalSingle = (query: string, text: string) => {
      const parsed = parseSearchQuery(query);
      expect(parsed.concepts).toHaveLength(1);
      const c = parsed.concepts[0]!;
      const ev = c.evaluateText(text, text.toLowerCase());
      expect(c.matchText(text, text.toLowerCase())).toBe(ev.covered);
      return ev;
    };

    // L=1 / L=2 / L=3 unchanged
    expect(evalSingle("双", "双站").covered).toBe(true);
    expect(evalSingle("双站", "双站规范").covered).toBe(true);
    expect(evalSingle("双站", "双发站").covered).toBe(false);
    expect(evalSingle("双站规", "双站发布规").covered).toBe(false);
    expect(evalSingle("双站规", "双站规范").covered).toBe(true);

    // L=4 ("双站规范")
    const evOrdered = evalSingle("双站规范", "双站发布规范");
    expect(evOrdered.covered).toBe(true);
    expect(evOrdered.ratio).toBeCloseTo(2 / 3, 6);

    const evReversed = evalSingle("双站规范", "规范指导双站");
    expect(evReversed.covered).toBe(false);
    expect(evReversed.ratio).toBeCloseTo(2 / 3, 6);

    expect(evalSingle("双站规范", "双站\n规范").covered).toBe(false);
    expect(evalSingle("双站规范", "双站、规范").covered).toBe(false);
    expect(evalSingle("双站规范", "双站 规范").covered).toBe(false);
    expect(evalSingle("双站规范", "双站12规范").covered).toBe(false);

    // Duplicate-block non-overlapping guard ("双站双站")
    expect(evalSingle("双站双站", "双站").covered).toBe(false);
    expect(evalSingle("双站双站", "双站发双站").covered).toBe(true);

    // L=5 ("风控策略库")
    expect(evalSingle("风控策略库", "风控与策略介绍").covered).toBe(false);
    expect(evalSingle("风控策略库", "风控中心策略库").covered).toBe(true);

    // L=6 ("双站发布规范"): 4 insertions OK vs 5 insertions rejected
    expect(evalSingle("双站发布规范", "双站管理发布流程规范").covered).toBe(
      true,
    );
    expect(evalSingle("双站发布规范", "双站管理与发布流程规范").covered).toBe(
      false,
    );

    // Supplementary Han surrogate-pair code point (𠮷, U+20BB7)
    expect(evalSingle("𠮷野规范", "𠮷野发布规范").covered).toBe(true);
    expect(evalSingle("𠮷野规范", "规范指导𠮷野").covered).toBe(false);

    // Stopword-masked CJK query unaffected (e.g. "什么双站规范" masks "什么" -> terms are ["双站", "站规", "规范"])
    const stopParsed = parseSearchQuery("什么双站规范");
    expect(stopParsed.concepts).toHaveLength(1);
    expect(stopParsed.concepts[0]!.evaluateText("双站发布规范").covered).toBe(
      false,
    );
    expect(stopParsed.concepts[0]!.evaluateText("双站规范").covered).toBe(true);

    // snippet.ts unified matchText coverage prefers ordered compound over reversed decoy
    const qDual = parseSearchQuery("双站规范");
    const snipText =
      "前置段落提到规范指导双站但词序颠倒属于干扰内容。" +
      "填充说明文本用于拉远距离避免两处同时落在单段摘要窗口内。".repeat(12) +
      "正式结论确认双站发布规范与长期治理方案已经落地生效。";
    const snipMeta = buildSnippetWithMeta({
      text: snipText,
      concepts: qDual.concepts,
      maxLen: 120,
    });
    expect(snipMeta.snippet).toContain("双站发布规范");

    // 5b. Real scenario reproduction (vector disabled): 12-09 decision titled
    // "2026-12-09 Northstar 双站发布规范与长期治理方案 v1（定稿确认版）" ranks #1 ABOVE
    // 12-01 decision whose body mentions literal "双站规范" only in an attached/referenced filename!
    const homeDir = makeTempDir("meru-v092-gate5-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SearchRankOrg",
      policy: "open",
    });
    const opsRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "devops",
      name: "DevOps",
    });

    const olderBodyDec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "decision",
      title: "2026-12-01 历史环境迁移方案",
      payload: {
        body: "早期调研阶段附带草稿文件 `双站规范-草案.md`，后续流程待定。",
      },
      occurredAt: "2026-12-01T10:00:00.000Z",
    });
    const newerTitleDec = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "decision",
      title: "2026-12-09 Northstar 双站发布规范与长期治理方案 v1（定稿确认版）",
      payload: {
        body: "确定多环境统一发布门禁、双站发布规范细则、回滚标准与长期治理责任分工。",
      },
      occurredAt: "2026-12-09T10:00:00.000Z",
    });

    const ftsSpy = vi.spyOn(engine.db, "searchFtsUnified");
    try {
      const rankRes = await engine.sea.search({
        actor: agentBot,
        viewerRealmId: opsRealm.id,
        query: "双站规范",
        limit: 10,
      });
      expect(rankRes.items.length).toBeGreaterThanOrEqual(2);
      expect(rankRes.items[0]!.id).toBe(newerTitleDec.id);
      const newerIdx = rankRes.items.findIndex((i) => i.id === newerTitleDec.id);
      const olderIdx = rankRes.items.findIndex((i) => i.id === olderBodyDec.id);
      expect(newerIdx).toBe(0);
      expect(olderIdx).toBeGreaterThan(newerIdx);
      // Single-FTS-query budget preserved!
      expect(ftsSpy).toHaveBeenCalledTimes(1);
    } finally {
      ftsSpy.mockRestore();
    }

    // 5c. Long-doc (>5 sliding windows, W=2000, stride=1000) branch-and-bound parity,
    // exact 1000/2000 seam placement & title\nbody joint scoring
    const longRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "longdoc",
      name: "LongDoc",
    });
    const padBlock = "无关背景日志记录条目用于填充固定步长滑窗长度。".repeat(35); // ~770 chars each
    const filler = (len: number) => "甲乙丙丁戊己庚辛壬癸".repeat(Math.ceil(len / 10)).slice(0, len);

    // Doc A: reversed decoy in Window 0 + ordered compound "双站发布规范" in Window 6 (offset ~6400, > 5 windows)
    const docABody =
      "窗口零倒序干扰：规范指导双站。" +
      filler(6400 - "窗口零倒序干扰：规范指导双站。".length) +
      "窗口六命中标记：双站发布规范终稿条款。" +
      filler(1200);
    expect(docABody.length).toBeGreaterThan(7500);

    // Doc B: ONLY reversed decoy in Window 0 (identical length, no ordered compound anywhere)
    const docBBody =
      "窗口零倒序干扰：规范指导双站。" +
      filler(docABody.length - "窗口零倒序干扰：规范指导双站。".length);

    // Doc C: exact 2000-char seam placement — "双站发布规范" straddles index 2000 (1998..2004),
    // split across Window 0 [0,2000) & Window 2 [2000,4000), intact strictly inside Window 1 [1000,3000)!
    const seamTarget = "双站发布规范";
    const docCBody =
      filler(1998) +
      seamTarget +
      "接缝二千完整命中标记" +
      filler(5600);
    expect(docCBody.slice(1998, 2004)).toBe(seamTarget);

    // Doc D: exact 1000-char seam placement — "双站发布规范" straddles index 1000 (998..1004),
    // intact strictly inside Window 0 [0,2000)!
    const docDBody =
      filler(998) +
      seamTarget +
      "接缝一千完整命中标记" +
      filler(6600);
    expect(docDBody.slice(998, 1004)).toBe(seamTarget);

    // Doc E: title\nbody cross-field boundary — title ends with "双站", body starts with "规范":
    // newline MUST terminate CJK run so ordered compound does NOT falsely cover title\nbody!
    const docEBody = "规范开头的正文内容但跨字段不可拼接。" + padBlock.repeat(10);

    // Doc F: title has ordered compound "双站发布规范" (covered=true, ratio=2/3) + Window 6 has exact "双站规范" (ratio=1.0)
    const docFBody =
      filler(6400) + "窗口六精确词条：双站规范全匹配。" + filler(1200);

    const recDocB = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: longRealm.id,
      targetRealmId: longRealm.id,
      kind: "finding",
      title: "长文对照组仅含倒序干扰",
      payload: { body: docBBody },
      occurredAt: "2026-12-09T12:00:00.000Z", // newer than Doc A to prove coverage beats recency!
    });
    const recDocA = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: longRealm.id,
      targetRealmId: longRealm.id,
      kind: "finding",
      title: "长文实验组窗口六有序复合命中",
      payload: { body: docABody },
      occurredAt: "2026-12-08T12:00:00.000Z",
    });
    const recDocC = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: longRealm.id,
      targetRealmId: longRealm.id,
      kind: "finding",
      title: "长文接缝二千测试",
      payload: { body: docCBody },
      occurredAt: "2026-12-08T11:00:00.000Z",
    });
    const recDocD = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: longRealm.id,
      targetRealmId: longRealm.id,
      kind: "finding",
      title: "长文接缝一千测试",
      payload: { body: docDBody },
      occurredAt: "2026-12-08T10:00:00.000Z",
    });
    const recDocE = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: longRealm.id,
      targetRealmId: longRealm.id,
      kind: "finding",
      title: "跨字段标题末尾双站",
      payload: { body: docEBody },
      occurredAt: "2026-12-09T13:00:00.000Z", // newest! Must still rank BELOW covered docs!
    });
    const recDocF = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: longRealm.id,
      targetRealmId: longRealm.id,
      kind: "finding",
      title: "标题含双站发布规范正文有精确命中",
      payload: { body: docFBody },
      occurredAt: "2026-12-07T10:00:00.000Z",
    });

    // Brute-force reference evaluator for W=2000, stride=1000
    const bruteForceBestWindow = (title: string, body: string, query: string) => {
      const c = parseSearchQuery(query).concepts[0]!;
      const numWindows = Math.max(1, Math.ceil((body.length - 2000) / 1000) + 1);
      const titleEv = c.evaluateText(title, title.toLowerCase());
      const needsTitleUnion = titleEv.ratio > 0 && c.isCjk;
      let best = { covered: -1, ratio: -1, start: 0, end: 2000 };
      for (let w = 0; w < numWindows; w += 1) {
        const start = w * 1000;
        const end = Math.min(body.length, start + 2000);
        const slice = body.slice(start, end);
        const ev = needsTitleUnion
          ? c.evaluateText(`${title}\n${slice}`, `${title}\n${slice}`.toLowerCase())
          : c.evaluateText(slice, slice.toLowerCase());
        const coveredFlag = ev.covered ? 1 : 0;
        const ratio = Math.max(titleEv.ratio, ev.ratio);
        if (
          coveredFlag > best.covered ||
          (coveredFlag === best.covered && ratio > best.ratio) ||
          (coveredFlag === best.covered && ratio === best.ratio && start < best.start)
        ) {
          best = { covered: coveredFlag, ratio, start, end };
        }
      }
      return best;
    };

    const bfA = bruteForceBestWindow("长文实验组窗口六有序复合命中", docABody, "双站规范");
    expect(bfA.covered).toBe(1);
    expect(bfA.start).toBe(5000); // Window 5 [5000,7000) is the earliest window containing offset 6400!
    const bfB = bruteForceBestWindow("长文对照组仅含倒序干扰", docBBody, "双站规范");
    expect(bfB.covered).toBe(0);
    const bfC = bruteForceBestWindow("长文接缝二千测试", docCBody, "双站规范");
    expect(bfC.covered).toBe(1);
    expect(bfC.start).toBe(1000);
    const bfD = bruteForceBestWindow("长文接缝一千测试", docDBody, "双站规范");
    expect(bfD.covered).toBe(1);
    expect(bfD.start).toBe(0);
    const bfE = bruteForceBestWindow("跨字段标题末尾双站", docEBody, "双站规范");
    expect(bfE.covered).toBe(0);
    const bfF = bruteForceBestWindow("标题含双站发布规范正文有精确命中", docFBody, "双站规范");
    expect(bfF.covered).toBe(1);
    expect(bfF.ratio).toBe(1.0);
    expect(bfF.start).toBe(5000);

    const longFtsSpy = vi.spyOn(engine.db, "searchFtsUnified");
    try {
      const longRes = await engine.sea.search({
        actor: agentBot,
        viewerRealmId: longRealm.id,
        in: "/longdoc",
        query: "双站规范",
        limit: 20,
      });
      // Single-FTS-query budget held on long-doc batch too!
      expect(longFtsSpy).toHaveBeenCalledTimes(1);

      const rankOf = (id: string) => longRes.items.findIndex((i) => i.id === id);
      const itemOf = (id: string) => longRes.items.find((i) => i.id === id)!;

      // Doc F (title covered + exact body ratio 1.0) ranks #1;
      // Covered body docs (A, C, D) ALL outrank uncovered newer decoys (B, E)!
      expect(rankOf(recDocF.id)).toBe(0);
      expect(rankOf(recDocA.id)).toBeGreaterThanOrEqual(0);
      expect(rankOf(recDocC.id)).toBeGreaterThanOrEqual(0);
      expect(rankOf(recDocD.id)).toBeGreaterThanOrEqual(0);
      expect(rankOf(recDocB.id)).toBeGreaterThanOrEqual(0);
      expect(rankOf(recDocE.id)).toBeGreaterThanOrEqual(0);

      for (const coveredId of [recDocF.id, recDocA.id, recDocC.id, recDocD.id]) {
        for (const uncoveredId of [recDocB.id, recDocE.id]) {
          expect(rankOf(coveredId)).toBeLessThan(rankOf(uncoveredId));
        }
      }

      // Chosen passage snippets match brute-force winning windows!
      expect(itemOf(recDocA.id).snippet).toContain("双站发布规范");
      expect(itemOf(recDocC.id).snippet).toContain("接缝二千完整命中标记");
      expect(itemOf(recDocD.id).snippet).toContain("接缝一千完整命中标记");
      expect(itemOf(recDocF.id).snippet).toContain("双站规范全匹配");
    } finally {
      longFtsSpy.mockRestore();
    }
  });

  it("Gate 6: Desktop Studio scrollbar-gutter CSS rules (v0.9.3 expanded) & Studio asset hygiene", () => {
    const rawCss = fs.readFileSync(
      path.resolve("src/ui/shell/styles.css"),
      "utf8",
    );
    const workspaceBlockRe =
      /@media\s*\(\s*width\s*>\s*780px\s*\)\s*\{\s*\.workspace-scroll\s*\{\s*scrollbar-gutter:\s*stable;\s*\}\s*\}/;
    const secondaryBlockRe =
      /@media\s*\(\s*width\s*>\s*780px\s*\)\s*\{\s*\.reader-scroll,\s*\.modal-body,\s*\.attachment-stage-markdown\s*\{\s*scrollbar-gutter:\s*stable;\s*\}\s*\}/;

    expect(rawCss).toMatch(workspaceBlockRe);
    expect(DEFAULT_SHELL_CSS).toMatch(workspaceBlockRe);
    expect(rawCss).toMatch(secondaryBlockRe);
    expect(DEFAULT_SHELL_CSS).toMatch(secondaryBlockRe);

    // Ensure scrollbar-gutter appears ONLY in the 2 intentional desktop @media (width > 780px) rules
    // (.workspace-scroll and .reader-scroll, .modal-body, .attachment-stage-markdown),
    // still excluding .sidebar-scroll, .presence-scroll, .inspector-scroll, .picker-option-list, and narrow viewports!
    const rawOccurrences = rawCss.match(/scrollbar-gutter\s*:/g) ?? [];
    const genOccurrences =
      DEFAULT_SHELL_CSS.match(/scrollbar-gutter\s*:/g) ?? [];
    expect(rawOccurrences).toHaveLength(2);
    expect(genOccurrences).toHaveLength(2);

    for (const forbiddenSelector of [
      ".sidebar-scroll",
      ".presence-scroll",
      ".inspector-scroll",
      ".picker-option-list",
    ]) {
      const selRe = new RegExp(
        `${forbiddenSelector.replace(".", "\\.")}[^{]*\\{[^}]*scrollbar-gutter`,
        "s",
      );
      expect(rawCss).not.toMatch(selRe);
      expect(DEFAULT_SHELL_CSS).not.toMatch(selRe);
    }

    // Standard Studio JS/CSS hygiene checks
    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toContain("allow-same-origin");
    expect(DEFAULT_SHELL_JS).not.toMatch(
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u,
    );
    expect(DEFAULT_SHELL_CSS).not.toMatch(
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u,
    );
    expect(
      () => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, "")),
    ).not.toThrow();
  });

  it("R1 Regression (P1-1 & P2-1): Markdown preview WS invalidation, serverChangeGen guard, immediate show settlement ahead of slow chain & no-reader fail-closed fallback", async () => {
    const { doc, body, makeEl } = createFakeDom();
    const modalLayer = makeEl("div");
    modalLayer.id = "meru-modal-layer";
    body.appendChild(modalLayer);

    const payloadBytes = new TextEncoder().encode("# Sensitive Release Spec\n");
    const makeStreamRes = (bytes: Uint8Array) => ({
      ok: true,
      status: 200,
      headers: {
        get: (k: string) =>
          k.toLowerCase() === "content-length" ? String(bytes.byteLength) : null,
      },
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (!sent) {
                sent = true;
                return { done: false, value: bytes };
              }
              return { done: true, value: undefined };
            },
            cancel: async () => {},
          };
        },
      },
    });

    let mockFetchImpl: (
      url: string,
      opts?: Record<string, unknown>,
    ) => Promise<unknown> = async () => makeStreamRes(payloadBytes);
    let capturedPumpSub: ((snap: Record<string, unknown>) => void) | null = null;
    let showImpl: (id: string) => Promise<unknown> = async () => ({
      refType: "entry",
      entry: { kind: "record", record: { id: "rec_md_ws", status: "active" }, realmPath: "/" },
      content: "ok",
    });
    let chainImpl: (id: string) => Promise<unknown> = async () => null;
    let closePreviewCalls: Array<string | null> = [];

    const vmState: Record<string, unknown> = {
      lang: "en",
      navEpoch: 1,
      serverChangeGen: 10,
      pumpStatus: "ws",
      pumpGeneration: 1,
      pumpCursorSeq: 1,
      pumpPulseRefreshSeq: 0,
      modal: "attachment-preview",
      attachmentPreview: {
        entryId: "rec_md_ws",
        attachment: {
          id: "att_ws_1",
          filename: "spec.md",
          mime: "text/markdown",
          bytes: payloadBytes.byteLength,
        },
        ticket: {
          url: "http://127.0.0.1:3800/_meru/content/att_ws_1?t=sig",
          previewMode: "markdown",
          mime: "text/markdown",
          filename: "spec.md",
          bytes: payloadBytes.byteLength,
        },
      },
      attachmentLoadingIds: new Set<string>(),
      attachmentTicketSeq: 0,
      attachmentMarkdownAbort: null,
      attachmentMarkdownFetchSeq: 0,
      openEntry: {
        id: "rec_md_ws",
        title: "Spec",
        body: "Old body",
        status: "active",
        redactedAt: null,
        updatedAt: "2026-12-09T00:00:00.000Z",
        attachments: [{ id: "att_ws_1", filename: "spec.md" }],
        includeDescendantSeabed: false,
      },
      focusedEntry: null,
      selectedChain: null,
      readerRevalidateSeq: 0,
      readerSyncedChangeGen: 10,
      readerSyncedEntryId: "rec_md_ws",
      readerRevalidatingError: null,
      actorActivity: null,
    };

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      document: doc,
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:" } },
      URL,
      Event,
      AbortController,
      TextDecoder,
      Uint8Array,
      MAX_MARKDOWN_PREVIEW_BYTES: 262_144,
      activeSearchModalUpdater: null,
      fetch: (url: string, opts?: Record<string, unknown>) =>
        mockFetchImpl(url, opts),
      client: {
        show: (id: string) => showImpl(id),
        chain: (id: string) => chainImpl(id),
        pump: {
          subscribe: (fn: (snap: Record<string, unknown>) => void) => {
            capturedPumpSub = fn;
          },
        },
      },
      st: (k: string) => k,
      realtimeStatusLabel: (s: string) => s,
      formatBytes: (n: number) => `${n} B`,
      iconForAttachment: () => makeEl("svg"),
      ICONS: {
        download: () => makeEl("svg"),
        externalLink: () => makeEl("svg"),
        close: () => makeEl("svg"),
      },
      makeIconBtn: (icon: FakeEl, label: string, onClick: () => void, cls?: string) => {
        const b = makeEl("button");
        b.type = "button";
        b.title = label;
        b.className = cls || "";
        b.appendChild(icon);
        b.addEventListener("click", onClick);
        return b;
      },
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      closePopover: () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      triggerAttachmentDownload: () => {},
      downloadAttachmentByClick: async () => {},
      renderModalLayer: () => {
        modalLayer.replaceChildren();
      },
      render: () => {},
      advanceNavEpoch: () => {
        vmState.navEpoch = Number(vmState.navEpoch) + 1;
      },
      closeReaderToList: () => {
        vmState.openEntry = null;
      },
      entryObjectLinkSignature: () => "",
      entryAttachmentsSignature: (e: { attachments?: Array<{ id: string }> }) =>
        (e?.attachments ?? []).map((a) => a.id).join(","),
      revalidateFocusedEntryOnWsChange: async () => {},
      refreshAll: async () => {},
      studioPulseListPollTick: async () => {},
      requestAnimationFrame: (fn: () => void) => fn(),
    };

    const wsSubBlock = extractBlock(
      DEFAULT_SHELL_JS,
      "client.pump.subscribe((snap) =>",
    );
    const vmCode = [
      extractBlock(DEFAULT_SHELL_JS, "function isSafeAttachmentUrl("),
      extractBlock(DEFAULT_SHELL_JS, "function teardownAttachmentPreviewMedia("),
      extractBlock(DEFAULT_SHELL_JS, "function invalidateAttachmentPreview("),
      extractBlock(DEFAULT_SHELL_JS, "function closeAttachmentPreviewIfStale("),
      extractBlock(DEFAULT_SHELL_JS, "function closeModal("),
      extractBlock(DEFAULT_SHELL_JS, "function renderModal("),
      extractBlock(DEFAULT_SHELL_JS, "async function fetchFlatEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateOpenEntryOnWsChange("),
      `${wsSubBlock});`,
    ].join("\n\n");
    vm.runInNewContext(vmCode, vmSandbox);

    const origCloseIfStale = vmSandbox.closeAttachmentPreviewIfStale as (
      id?: string | null,
    ) => void;
    vmSandbox.closeAttachmentPreviewIfStale = (id?: string | null) => {
      closePreviewCalls.push(id ?? null);
      origCloseIfStale(id);
    };

    const renderModalFn = vmSandbox.renderModal as () => FakeEl | null;
    const revalOpenFn = vmSandbox.revalidateOpenEntryOnWsChange as (
      id: string,
    ) => Promise<void>;
    expect(capturedPumpSub).not.toBeNull();

    // (a) P2-1: Missing res.body / getReader() fails closed WITHOUT calling arrayBuffer()
    let arrayBufferCalls = 0;
    let noReaderAborted = false;
    mockFetchImpl = async (_url, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      sig?.addEventListener("abort", () => {
        noReaderAborted = true;
      });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: null,
        arrayBuffer: async () => {
          arrayBufferCalls += 1;
          return payloadBytes.buffer;
        },
      };
    };
    modalLayer.replaceChildren();
    modalLayer.appendChild(renderModalFn()!);
    await flushMicrotasks();
    expect(arrayBufferCalls).toBe(0);
    expect(noReaderAborted).toBe(true);
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-markdown"]'),
    ).toBeNull();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-error"]'),
    ).not.toBeNull();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-fallback-download"]'),
    ).not.toBeNull();

    // (b) P1-1a: In-flight Markdown fetch aborted & preview closed IMMEDIATELY on WS frame while async revalidation is pending
    let resolveInflightMd: ((v: unknown) => void) | null = null;
    let wsAbortFired = false;
    mockFetchImpl = (_url, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      sig?.addEventListener("abort", () => {
        wsAbortFired = true;
      });
      return new Promise((resolve) => {
        resolveInflightMd = resolve;
      });
    };
    // Keep show pending so async revalidation has NOT settled when WS frame fires
    showImpl = () => new Promise(() => {});
    const seqBeforeWs = Number(vmState.attachmentMarkdownFetchSeq);
    modalLayer.replaceChildren();
    modalLayer.appendChild(renderModalFn()!);
    expect(vmState.attachmentMarkdownAbort).not.toBeNull();

    capturedPumpSub!({
      status: "ws",
      generation: 1,
      cursorSeq: 2,
      lastFrames: [{ seq: 2 }],
      pulseRefreshSeq: 0,
    });
    expect(vmState.serverChangeGen).toBe(11);
    expect(wsAbortFired).toBe(true);
    expect(vmState.attachmentMarkdownAbort).toBeNull();
    expect(Number(vmState.attachmentMarkdownFetchSeq)).toBeGreaterThan(seqBeforeWs);
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // Even if the stale fetch somehow resolves afterwards, <meru-markdown> must NEVER mount
    resolveInflightMd!(makeStreamRes(payloadBytes));
    await flushMicrotasks();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-markdown"]'),
    ).toBeNull();

    // (c) P1-1b: Direct serverChangeGen bump during in-flight fetch blocks late mount via isStillCurrent()
    vmState.modal = "attachment-preview";
    vmState.attachmentPreview = {
      entryId: "rec_md_ws",
      attachment: {
        id: "att_ws_1",
        filename: "spec.md",
        mime: "text/markdown",
        bytes: payloadBytes.byteLength,
      },
      ticket: {
        url: "http://127.0.0.1:3800/_meru/content/att_ws_1?t=sig",
        previewMode: "markdown",
        mime: "text/markdown",
        filename: "spec.md",
        bytes: payloadBytes.byteLength,
      },
    };
    let resolveGenFetch: ((v: unknown) => void) | null = null;
    mockFetchImpl = () =>
      new Promise((resolve) => {
        resolveGenFetch = resolve;
      });
    modalLayer.replaceChildren();
    modalLayer.appendChild(renderModalFn()!);
    vmState.serverChangeGen = Number(vmState.serverChangeGen) + 1;
    resolveGenFetch!(makeStreamRes(payloadBytes));
    await flushMicrotasks();
    expect(
      modalLayer.querySelector('[data-ui="attachment-preview-markdown"]'),
    ).toBeNull();

    // (d) P1-1c: Slow client.chain() NEVER blocks closing preview when client.show() returns redacted OR rejects 404
    const resetOpenPreview = () => {
      closePreviewCalls = [];
      vmState.openEntry = {
        id: "rec_md_ws",
        title: "Spec",
        body: "Old body",
        status: "active",
        redactedAt: null,
        updatedAt: "2026-12-09T00:00:00.000Z",
        attachments: [{ id: "att_ws_1", filename: "spec.md" }],
        includeDescendantSeabed: false,
      };
      vmState.modal = "attachment-preview";
      vmState.attachmentPreview = {
        entryId: "rec_md_ws",
        attachment: { id: "att_ws_1", filename: "spec.md", mime: "text/markdown", bytes: 10 },
        ticket: { url: "http://127.0.0.1:3800/_meru/content/att_ws_1?t=sig", previewMode: "markdown", mime: "text/markdown", filename: "spec.md", bytes: 10 },
      };
    };

    // d-1: show resolves redacted while chain hangs
    resetOpenPreview();
    let resolveSlowChain1: ((v: unknown) => void) | null = null;
    chainImpl = () =>
      new Promise((resolve) => {
        resolveSlowChain1 = resolve;
      });
    showImpl = async () => ({
      refType: "entry",
      entry: {
        kind: "record",
        record: {
          id: "rec_md_ws",
          title: "[REDACTED]",
          status: "retracted",
          redactedAt: "2026-12-09T03:00:00.000Z",
        },
        realmPath: "/",
        attachments: [],
      },
      content: "",
    });
    const revalPromise1 = revalOpenFn("rec_md_ws");
    await flushMicrotasks(4);
    expect(closePreviewCalls).toContain("rec_md_ws");
    expect(vmState.modal).toBeNull();
    resolveSlowChain1!(null);
    await revalPromise1;

    // d-2: show rejects 404 while chain hangs
    resetOpenPreview();
    let resolveSlowChain2: ((v: unknown) => void) | null = null;
    chainImpl = () =>
      new Promise((resolve) => {
        resolveSlowChain2 = resolve;
      });
    showImpl = async () => {
      const err = new Error("Not found") as Error & { status?: number };
      err.status = 404;
      throw err;
    };
    const revalPromise2 = revalOpenFn("rec_md_ws");
    await flushMicrotasks(4);
    expect(closePreviewCalls).toContain("rec_md_ws");
    expect(vmState.modal).toBeNull();
    resolveSlowChain2!(null);
    await revalPromise2;
  });

  it("R1 Regression (P1-2): matchedAttachments SQLite FTS5 unicode61 tokenizer parity (diacritics, boundaries, identifiers, dates & real SeaEngine.search)", async () => {
    // Unit verification of tokenizeLikeFts5Unicode61 & findLexicalMatchedAttachments
    expect(tokenizeLikeFts5Unicode61("prédeploy")).toEqual(["predeploy"]);
    expect(tokenizeLikeFts5Unicode61("café.md")).toEqual(["cafe", "md"]);
    expect(tokenizeLikeFts5Unicode61("café-worker.md")).toEqual([
      "cafe",
      "worker",
      "md",
    ]);

    const makeAtt = (
      id: string,
      ordinal: number,
      filename: string,
      companionText: string,
    ): EntryAttachmentRecord => ({
      id,
      orgId: "org_1",
      entryType: "record",
      entryId: "rec_u1",
      ordinal,
      storageKey: `k_${id}`,
      filename,
      mime: "text/markdown",
      channel: "file",
      bytes: 64,
      sha256: "c".repeat(64),
      companionText,
      createdAt: "2026-12-09T00:00:00.000Z",
      redactedAt: null,
      purgedAt: null,
    });

    // Diacritic boundary: deploy must NOT match prédeploy; cafe MUST match café.md
    expect(
      findLexicalMatchedAttachments("deploy", [
        makeAtt("att_pre", 0, "prédeploy-notes.md", "Routine prédeploy verification"),
      ]),
    ).toEqual([]);
    expect(
      findLexicalMatchedAttachments("cafe", [
        makeAtt("att_cafe", 0, "café.md", "Neighborhood guide"),
      ]),
    ).toEqual([{ id: "att_cafe", filename: "café.md", matchedIn: "filename" }]);

    // Strict identifier isolation on diacritic-folded text
    expect(
      findLexicalMatchedAttachments("agent-worker", [
        makeAtt("att_bridge", 0, "agent-worker-bridge.md", "Bridge service"),
      ]),
    ).toEqual([]);
    expect(
      findLexicalMatchedAttachments("cafe-worker", [
        makeAtt("att_cw", 0, "café-worker.md", "Worker spec"),
      ]),
    ).toEqual([{ id: "att_cw", filename: "café-worker.md", matchedIn: "filename" }]);

    // CJK 1-char prefix vs 2-char exact token & date phrase token/prefix parity
    expect(
      findLexicalMatchedAttachments("锁", [
        makeAtt("att_lock", 0, "死锁排查.md", "排查说明"),
      ]),
    ).toEqual([{ id: "att_lock", filename: "死锁排查.md", matchedIn: "filename" }]);
    expect(
      findLexicalMatchedAttachments("双站", [
        makeAtt("att_split", 0, "双_站.md", "双-站"),
      ]),
    ).toEqual([]);
    expect(
      findLexicalMatchedAttachments("2026-10-10", [
        makeAtt("att_dt_ok", 0, "notes.md", "2026年10月10日上线验证"),
        makeAtt("att_dt_bad", 1, "foo2026-10-10bar.md", "foo2026-10-10bar"),
      ]),
    ).toEqual([{ id: "att_dt_ok", filename: "notes.md", matchedIn: "caption" }]);

    // Real in-memory SeaEngine.search end-to-end proof for BOTH directions
    const homeDir = makeTempDir("meru-v092-p12-fts-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "fts-parity-agent",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    const writeWithAtt = async (
      title: string,
      body: string,
      filename: string,
      caption: string,
    ): Promise<string> => {
      const uploadId = await uploadAttachmentHttp({
        srvUrl: srv.url,
        token: tok.token,
        filename,
        mime: "text/markdown",
        content: "# doc\n",
      });
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title,
          body,
          about: ["none"],
          attachments: [{ uploadId, caption }],
        }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { record: { id: string } }).record.id;
    };

    const recPredeploy = await writeWithAtt(
      "Deploy runbook",
      "Standard deploy procedure for production.",
      "checklist.md",
      "Checklist for prédeploy checks",
    );
    const recCafe = await writeWithAtt(
      "Local amenities",
      "General neighborhood summary without keyword.",
      "café.md",
      "Opening hours and notes",
    );

    const deploySearch = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "deploy",
      limit: 10,
    });
    const deployHit = deploySearch.items.find((i) => i.id === recPredeploy);
    expect(deployHit).toBeDefined();
    expect(deployHit!.matchedAttachments).toBeUndefined();

    const cafeSearch = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "cafe",
      limit: 10,
    });
    const cafeHit = cafeSearch.items.find((i) => i.id === recCafe);
    expect(cafeHit).toBeDefined();
    expect(cafeHit!.matchedAttachments).toHaveLength(1);
    expect(cafeHit!.matchedAttachments![0]!.filename).toBe("café.md");
    expect(cafeHit!.matchedAttachments![0]!.matchedIn).toBe("filename");
  });

  it("R1 Regression (P1-3, P1-4 & P2-3): Realm/Object kind-switch loading & error states, canonical kind filtering with extKind, and stale load-more race guard", async () => {
    const { doc, makeEl } = createFakeDom();
    type Deferred<T> = {
      promise: Promise<T>;
      resolve: (v: T) => void;
      reject: (e: unknown) => void;
    };
    const makeDeferred = <T,>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    let lsHandler: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      total: 0,
      nextCursor: null,
    });

    const vmState: Record<string, unknown> = {
      lang: "en",
      navEpoch: 1,
      serverChangeGen: 1,
      activeRealmPath: "/filter-lab",
      activeTab: "entries",
      canvasSearch: { active: false },
      unfiledTriageOpen: false,
      actorActivity: null,
      entriesReqSeq: 0,
      entryKindFilter: "all",
      entrySearchFilter: "",
      showLedgerHistory: false,
      realmEntries: [
        {
          id: "rec_ext_finding",
          kind: "finding",
          extKind: "postmortem",
          status: "active",
          title: "Postmortem with custom extKind",
          realmPath: "/filter-lab",
        },
        {
          id: "rec_ext_claim",
          kind: "claim",
          extKind: "hypothesis",
          status: "active",
          title: "Hypothesis claim",
          realmPath: "/filter-lab",
        },
      ],
      realmEntriesLoadedKind: "all",
      realmEntriesLoading: false,
      realmEntriesError: null,
      realmEntriesDesiredCount: 25,
      realmEntriesTotal: 2,
      realmEntriesCursor: "cur_r1",
      realmEntriesHasMore: true,
      realmEntriesLoadingMore: false,
      realmEntriesRevalidating: false,
      realmSyncedChangeGen: 1,
      realmSearch: { active: false, status: "idle", items: [], highlights: {} },
      whoami: {
        org: { policy: "open" },
        bound: { realmPath: "/filter-lab" },
        actor: { id: "alice", kind: "human" },
      },
      realms: [{ id: "r_fl", path: "/filter-lab", parentId: null, archivedAt: null }],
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
      objectEntries: [
        {
          id: "rec_obj_f1",
          kind: "finding",
          extKind: "postmortem",
          status: "active",
          title: "Object finding row",
          realmPath: "/filter-lab",
        },
      ],
      objectEntriesLoadedKind: "all",
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectEntriesTotal: 10,
      objectEntriesDesiredCount: 25,
      objectEntriesCursor: "cur_o1",
      objectEntriesHasMore: true,
      objectEntriesLoadingMore: false,
      objectEntriesReqSeq: 0,
      objectRevalidating: false,
      objectLoadError: null,
      objectSyncedChangeGen: 1,
      objectStreamSearchQuery: "",
      objectStreamSearchOpen: false,
      objectStreamSearch: { active: false, status: "idle", items: [], highlights: {} },
      pulses: [],
      selfPulseSessionId: null,
    };

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      document: doc,
      window: { innerWidth: 1280 },
      requestAnimationFrame: (fn: () => void) => fn(),
      activeRealmSearchUpdater: null,
      activeObjectStreamSearchUpdater: null,
      client: {
        ls: (params: Record<string, unknown>) => lsHandler(params),
      },
      st: (k: string) => k,
      kindMeta: (k: string) => ({
        key: k,
        label: k,
        icon: () => makeEl("svg"),
      }),
      ICONS: new Proxy({}, { get: () => () => makeEl("svg") }),
      makeIconBtn: (icon: FakeEl, label: string, onClick: () => void) => {
        const b = makeEl("button");
        b.title = label;
        b.appendChild(icon);
        b.addEventListener("click", onClick);
        return b;
      },
      makeMeruSubLogo: () => makeEl("svg"),
      createIconSwitch: () => makeEl("div"),
      teardownObjectNarrativeMarkdown: () => {},
      teardownStudioReader: () => {},
      getObjectActivePeers: () => [],
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.dataset.entryId = item.id;
        row.textContent = item.title || item.id;
        return row;
      },
      buildObjectBriefSummaryRow: (item: { title: string }) => {
        const r = makeEl("div");
        r.textContent = item.title;
        return r;
      },
      buildRealmPeersStrip: () => null,
      buildRulesWhisperBanner: () => null,
      buildObjectPeersDrawer: () => null,
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      isEntryRowInactive: () => false,
      formatEntryDisplayTitle: (item: { title: string }) => item.title,
      relTime: () => "today",
      fmtNum: (n: number) => String(n),
      renderSearchEntryResults: () => {},
      resetRealmSearch: () => {},
      runRealmEntriesSearch: () => {},
      runObjectStreamSearch: () => {},
      resetObjectStreamSearch: () => {},
      isObjectStreamSearchStale: () => false,
      isSearchServerStale: () => false,
      meetsAutoSearchMinQuery: () => true,
      objectIconForKind: () => makeEl("svg"),
      iconForObjectKind: () => makeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      statusMeta: () => ({ key: "active", label: "Active", notable: false }),
      getEntryObjectChips: () => [],
      formatRelativeTime: () => "today",
      formatStamp: (v: string) => v,
      formatAuthorName: () => "alice",
      looksLikeHtmlDoc: () => false,
      isRealmArchivedInTree: () => false,
      isPulseRealmWritable: () => true,
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      canResolveProposalEntry: () => false,
      extractProposalAboutRefs: () => [],
      render: () => {},
      syncUrlFromState: () => {},
      selectObjectByRef: () => {},
      openEntryInCenter: () => {},
      openWriteModal: () => {},
      openEditObjectModal: () => {},
      openObjectCreateModal: () => {},
      loadObjectMentions: async () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      activeStudioMarkdownEl: null,
      activeObjectNarrativeMarkdownEl: null,
    };

    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
        extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadObjectEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      ].join("\n\n"),
      vmSandbox,
    );

    const getFilteredFn = vmSandbox.getFilteredRealmEntries as () => Array<{ id: string }>;
    const getVisibleFn = vmSandbox.getVisibleListEntries as () => Array<{ id: string }>;
    const buildEntriesFn = vmSandbox.buildEntriesSection as (
      rules: unknown[],
      rc: Record<string, unknown>,
    ) => FakeEl;
    const buildObjectFn = vmSandbox.buildObjectPage as () => FakeEl;

    // 1. P1-4: Canonical kind filtering preserves records with custom extKind & builds presentKinds from canonical kind
    vmState.entryKindFilter = "finding";
    vmState.realmEntriesLoadedKind = "finding";
    expect(getFilteredFn().map((x) => x.id)).toEqual(["rec_ext_finding"]);
    vmState.entryKindFilter = "all";
    vmState.realmEntriesLoadedKind = "all";
    const secWithClaim = buildEntriesFn([], { directEntries: 2, subtreeConclusions: 2 });
    const realmKindsRendered = secWithClaim
      .querySelectorAll('[data-ui="realm-kind-filter-group"] button.kind-filter-btn')
      .map((b) => b.dataset.kind);
    expect(realmKindsRendered).toContain("claim");

    // 2. P1-3 (Realm): switching kind immediately clears stale rows, renders loading, handles failure without resurrecting stale rows, and Retry recovers
    const pendingRealmKind = makeDeferred<unknown>();
    lsHandler = () => pendingRealmKind.promise;
    secWithClaim
      .querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="proposal"]')!
      .click();
    expect(vmState.realmEntries).toEqual([]);
    expect(vmState.realmEntriesLoading).toBe(true);
    expect(getVisibleFn()).toEqual([]);
    const secRealmLoading = buildEntriesFn([], { directEntries: 2, subtreeConclusions: 0 });
    expect(secRealmLoading.querySelector('[data-ui="realm-entries-loading"]')).not.toBeNull();
    expect(secRealmLoading.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    pendingRealmKind.reject(new Error("realm 503"));
    await flushMicrotasks();
    expect(vmState.realmEntriesLoading).toBe(false);
    expect(vmState.realmEntriesError).toBe("realm 503");
    expect(vmState.realmEntries).toEqual([]);
    expect(getVisibleFn()).toEqual([]);
    const secRealmErr = buildEntriesFn([], { directEntries: 2, subtreeConclusions: 0 });
    expect(secRealmErr.querySelector('[data-ui="realm-entries-error"]')).not.toBeNull();
    expect(secRealmErr.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    lsHandler = async () => ({
      items: [
        { id: "rec_prop_ok", kind: "proposal", status: "active", title: "Recovered proposal" },
      ],
      total: 5,
      nextCursor: "cur_prop_2",
    });
    secRealmErr.querySelector('[data-ui="realm-entries-retry"]')!.click();
    await flushMicrotasks();
    expect(vmState.realmEntriesError).toBeNull();
    expect(vmState.realmEntriesLoadedKind).toBe("proposal");
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_prop_ok"]);

    // 3. P2-3 (Realm): stale load-more completion MUST NOT clear newer load-more busy flag
    const realmLoadMore1 = makeDeferred<unknown>();
    const realmLoadMore2 = makeDeferred<unknown>();
    let realmLmCount = 0;
    lsHandler = (params) => {
      if (params.cursor) {
        realmLmCount += 1;
        return realmLmCount === 1 ? realmLoadMore1.promise : realmLoadMore2.promise;
      }
      return Promise.resolve({
        items: [{ id: "rec_dec_1", kind: "decision", status: "active", title: "Dec 1" }],
        total: 10,
        nextCursor: "cur_dec_2",
      });
    };
    const secForRealmRace1 = buildEntriesFn([], { directEntries: 10, subtreeConclusions: 10 });
    secForRealmRace1.querySelector('[data-ui="load-more-entries"]')!.click();
    expect(vmState.realmEntriesLoadingMore).toBe(true);
    // Switch kind to decision -> clears busy flag & loads page 1 with hasMore=true
    secForRealmRace1
      .querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="decision"]')!
      .click();
    await flushMicrotasks();
    expect(vmState.realmEntriesLoadingMore).toBe(false);
    const secForRealmRace2 = buildEntriesFn([], { directEntries: 10, subtreeConclusions: 10 });
    secForRealmRace2.querySelector('[data-ui="load-more-entries"]')!.click();
    expect(vmState.realmEntriesLoadingMore).toBe(true);
    // Settle stale Load More #1 -> busy flag MUST remain true!
    realmLoadMore1.resolve({ items: [{ id: "rec_stale_p" }], nextCursor: null });
    await flushMicrotasks();
    expect(vmState.realmEntriesLoadingMore).toBe(true);
    // Settle current Load More #2 -> busy flag clears cleanly!
    realmLoadMore2.resolve({
      items: [{ id: "rec_dec_2", kind: "decision", status: "active", title: "Dec 2" }],
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(vmState.realmEntriesLoadingMore).toBe(false);

    // 4. P1-3 & P2-3 (Object): same invariants on Object stream
    vmState.selectedObject = {
      id: "obj_1",
      ref: "project:filter-proj",
      kind: "project",
      name: "filter-proj",
      realmPath: "/filter-lab",
      scope: "Scope",
      state: "active",
      aliases: [],
      parents: [],
      children: [],
      decisions: [],
      recentProposals: [],
      olderProposalCount: 0,
      rules: [],
      narrative: null,
      mentionsCount: 0,
      entryCount: 10,
    };
    const objPage1 = buildObjectFn();
    const pendingObjKind = makeDeferred<unknown>();
    lsHandler = () => pendingObjKind.promise;
    objPage1
      .querySelector('[data-ui="object-kind-filter-group"] button[data-kind="proposal"]')!
      .click();
    expect(vmState.objectEntries).toEqual([]);
    expect(vmState.objectEntriesLoading).toBe(true);
    expect(getVisibleFn()).toEqual([]);
    const objLoadingPage = buildObjectFn();
    expect(objLoadingPage.querySelector('[data-ui="object-stream-loading"]')).not.toBeNull();
    expect(objLoadingPage.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    pendingObjKind.reject(new Error("object stream 503"));
    await flushMicrotasks();
    expect(vmState.objectEntriesLoading).toBe(false);
    expect(vmState.objectEntriesError).toBe("object stream 503");
    expect(vmState.objectEntries).toEqual([]);
    expect(getVisibleFn()).toEqual([]);
    const objErrPage = buildObjectFn();
    expect(objErrPage.querySelector('[data-ui="object-stream-error"]')).not.toBeNull();
    expect(objErrPage.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    lsHandler = async () => ({
      items: [{ id: "rec_obj_p1", kind: "proposal", status: "active", title: "Obj prop 1" }],
      total: 10,
      nextCursor: "cur_obj_p2",
    });
    objErrPage.querySelector('[data-ui="object-stream-retry"]')!.click();
    await flushMicrotasks();
    expect(vmState.objectEntriesError).toBeNull();
    expect(vmState.objectEntriesLoadedKind).toBe("proposal");
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_obj_p1"]);

    // Object stale load-more race
    const objLm1 = makeDeferred<unknown>();
    const objLm2 = makeDeferred<unknown>();
    let objLmCount = 0;
    lsHandler = (params) => {
      if (params.cursor) {
        objLmCount += 1;
        return objLmCount === 1 ? objLm1.promise : objLm2.promise;
      }
      return Promise.resolve({
        items: [{ id: "rec_obj_d1", kind: "decision", status: "active", title: "Obj dec 1" }],
        total: 10,
        nextCursor: "cur_obj_d2",
      });
    };
    const objRacePage1 = buildObjectFn();
    objRacePage1.querySelector('[data-ui="object-load-more-entries"]')!.click();
    expect(vmState.objectEntriesLoadingMore).toBe(true);
    objRacePage1
      .querySelector('[data-ui="object-kind-filter-group"] button[data-kind="decision"]')!
      .click();
    await flushMicrotasks();
    expect(vmState.objectEntriesLoadingMore).toBe(false);
    const objRacePage2 = buildObjectFn();
    objRacePage2.querySelector('[data-ui="object-load-more-entries"]')!.click();
    expect(vmState.objectEntriesLoadingMore).toBe(true);
    objLm1.resolve({ items: [{ id: "rec_obj_stale" }], nextCursor: null });
    await flushMicrotasks();
    expect(vmState.objectEntriesLoadingMore).toBe(true);
    objLm2.resolve({
      items: [{ id: "rec_obj_d2", kind: "decision", status: "active", title: "Obj dec 2" }],
      nextCursor: null,
    });
    await flushMicrotasks();
    expect(vmState.objectEntriesLoadingMore).toBe(false);
  });

  it("R1 Regression (P1-5, P2-2 & P2-5): Branch-and-bound seam-pad parity (right 1998 & left 999), snippet 10-decoy CJK anchor, and repeated CJK prefix < 15ms benchmark + oracle parity", async () => {
    // 1. P1-5: Right-seam (foo at 1998) & Left-seam (foo at 999) mixed-query branch-and-bound differential parity
    const homeDir = makeTempDir("meru-v092-p15-seam-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SeamParityOrg",
      policy: "open",
    });
    const seamRealm = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "seam",
      name: "Seam",
    });

    const pad = (len: number) => "甲乙丙丁戊己庚辛壬癸".repeat(Math.ceil(len / 10)).slice(0, len);
    const ftsBodyPrefixLen = buildRecordFtsBody({ body: "" }).length; // "body: ".length === 6
    const rightPrefix = "右缝首窗命中：双站发布规范 alpha ";
    const rightGap = 1998 - ftsBodyPrefixLen - rightPrefix.length;
    const rightMidPrefix = "右缝五窗倒序干扰：规范指导双站 alpha foo ";
    const docRightSeamBody =
      rightPrefix +
      pad(rightGap) +
      "foo" +
      pad(5100 - 2001) +
      rightMidPrefix +
      pad(1200);
    const rightFtsBody = buildRecordFtsBody({ body: docRightSeamBody });
    expect(rightFtsBody.slice(1998, 2001)).toBe("foo");
    expect(rightFtsBody.length).toBeGreaterThan(6000);

    // Left-seam: foo at exact FTS body offset 999..1002 (straddles Window 1 left seam at 1000 via 1-char leftWordPad!)
    // Window 1 [1000,3000) has left-padded `foo` at 999..1002 AND `双站发布规范 alpha` at 2500
    // (outside Window 0 [0,2000)!), while Window 5 has reversed decoy!
    const leftWin1Hit = " 左缝二窗命中：双站发布规范 alpha ";
    const docLeftSeamBody =
      pad(999 - ftsBodyPrefixLen) +
      "foo" +
      pad(2500 - 1002) +
      leftWin1Hit +
      pad(5100 - 2500 - leftWin1Hit.length) +
      "左缝五窗倒序干扰：规范指导双站 alpha foo " +
      pad(1200);
    const leftFtsBody = buildRecordFtsBody({ body: docLeftSeamBody });
    expect(leftFtsBody.slice(999, 1002)).toBe("foo");
    expect(leftFtsBody.length).toBeGreaterThan(6000);

    // Newer uncovered control doc (only reversed decoy + alpha + foo, no ordered compound anywhere)
    const docUncoveredBody =
      "对照组倒序干扰：规范指导双站 alpha foo " + pad(6200);

    const recRight = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: seamRealm.id,
      targetRealmId: seamRealm.id,
      kind: "finding",
      title: "右接缝混合查询验证",
      payload: { body: docRightSeamBody },
      occurredAt: "2026-12-08T10:00:00.000Z",
    });
    const recLeft = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: seamRealm.id,
      targetRealmId: seamRealm.id,
      kind: "finding",
      title: "左接缝混合查询验证",
      payload: { body: docLeftSeamBody },
      occurredAt: "2026-12-08T09:00:00.000Z",
    });
    const recControl = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: seamRealm.id,
      targetRealmId: seamRealm.id,
      kind: "finding",
      title: "对照组仅倒序干扰",
      payload: { body: docUncoveredBody },
      occurredAt: "2026-12-09T12:00:00.000Z", // newer -> must rank BELOW both covered seam docs!
    });

    // Exhaustive reference oracle for W=2000, stride=1000 with 1-char non-CJK seam padding
    const exhaustiveBest = (body: string, query: string) => {
      const parsed = parseSearchQuery(query);
      const seamRe = /[A-Za-z0-9_:/-]/;
      const numWindows = Math.max(1, Math.ceil((body.length - 2000) / 1000) + 1);
      const bodyLower = body.toLowerCase();
      let best = { all: -1, score: -1, cov: -1, start: 0 };
      for (let w = 0; w < numWindows; w += 1) {
        const start = w * 1000;
        const end = Math.min(body.length, start + 2000);
        const slice = body.slice(start, end);
        const sliceLower = bodyLower.slice(start, end);
        const lp =
          start > 0 && seamRe.test(slice[0]!) && seamRe.test(body[start - 1]!)
            ? body[start - 1]!
            : "";
        const rp =
          end < body.length &&
          seamRe.test(slice[slice.length - 1]!) &&
          seamRe.test(body[end]!)
            ? body[end]!
            : "";
        const bSlice = lp || rp ? `${lp}${slice}${rp}` : slice;
        let cov = 0;
        let score = 0;
        for (const c of parsed.concepts) {
          const ev = c.isCjk
            ? c.evaluateText(slice, sliceLower)
            : c.evaluateText(bSlice);
          score += ev.ratio;
          if (ev.covered) cov += 1;
        }
        const all = cov === parsed.concepts.length ? 1 : 0;
        if (
          all > best.all ||
          (all === best.all && score > best.score) ||
          (all === best.all && score === best.score && cov > best.cov) ||
          (all === best.all &&
            score === best.score &&
            cov === best.cov &&
            start < best.start)
        ) {
          best = { all, score, cov, start };
        }
      }
      return best;
    };

    expect(exhaustiveBest(rightFtsBody, "双站规范 alpha foo")).toMatchObject({
      all: 1,
      start: 0,
    });
    expect(exhaustiveBest(leftFtsBody, "双站规范 alpha foo")).toMatchObject({
      all: 1,
      start: 1000,
    });
    expect(
      exhaustiveBest(buildRecordFtsBody({ body: docUncoveredBody }), "双站规范 alpha foo").all,
    ).toBe(0);

    const seamSearch = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: seamRealm.id,
      in: "/seam",
      query: "双站规范 alpha foo",
      limit: 10,
    });
    const idxRight = seamSearch.items.findIndex((i) => i.id === recRight.id);
    const idxLeft = seamSearch.items.findIndex((i) => i.id === recLeft.id);
    const idxCtrl = seamSearch.items.findIndex((i) => i.id === recControl.id);
    expect(idxRight).toBeGreaterThanOrEqual(0);
    expect(idxLeft).toBeGreaterThanOrEqual(0);
    expect(idxCtrl).toBeGreaterThanOrEqual(0);
    expect(idxRight).toBeLessThan(idxCtrl);
    expect(idxLeft).toBeLessThan(idxCtrl);
    expect(seamSearch.items[idxRight]!.snippet).toContain("右缝首窗命中");
    expect(seamSearch.items[idxLeft]!.snippet).toContain("左缝二窗命中");

    // 2. P2-2: 10 early `规范─双站` decoys followed by `双站发布规范` anchors snippet cleanly with zero `[+双站规范]` tail tag
    const qDual = parseSearchQuery("双站规范");
    const tenDecoys = Array.from(
      { length: 10 },
      (_, idx) => `第${idx + 1}段提到规范─双站仅为干扰项。`,
    ).join("");
    const decoyText =
      tenDecoys +
      pad(420) +
      "最终定稿章节明确双站发布规范已经正式生效执行。";
    const decoySnip = buildSnippetWithMeta({
      text: decoyText,
      concepts: qDual.concepts,
      maxLen: 140,
    });
    expect(decoySnip.snippet).toContain("双站发布规范");
    expect(decoySnip.snippet).not.toContain("[+双站规范]");

    // 3. P2-5: Repeated CJK prefix O(W*L) benchmark (< 15 ms avg over 5 evals) + brute-force reference oracle parity
    const cjkCharRe =
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const bruteForceCompound = (lowerText: string, qChars: string[]): boolean => {
      const qLen = qChars.length;
      if (qLen < 4) return false;
      const maxWin = qLen + CJK_COMPOUND_MAX_INSERTIONS;
      const firstBg = `${qChars[0]!}${qChars[1]!}`;
      let pos = lowerText.indexOf(firstBg, 0);
      while (pos !== -1) {
        const win: string[] = [];
        let cur = pos;
        while (cur < lowerText.length && win.length < maxWin) {
          const cp = lowerText.codePointAt(cur)!;
          const ch = String.fromCodePoint(cp);
          if (!cjkCharRe.test(ch)) break;
          win.push(ch);
          cur += cp > 0xffff ? 2 : 1;
        }
        if (win.length >= qLen) {
          const ready = new Uint8Array(qLen + 1);
          ready[2] = 1;
          for (let i = 2; i < qLen; i += 1) {
            const mask = ready[i]!;
            if (mask === 0) continue;
            for (let g = 0; g <= CJK_COMPOUND_MAX_INSERTIONS; g += 1) {
              if ((mask & (1 << g)) === 0) continue;
              if (i + g < win.length && win[i + g] === qChars[i]) {
                ready[i + 1] = ready[i + 1]! | (1 << g);
              }
              if (i + 2 <= qLen) {
                for (let g2 = g + 1; g2 <= CJK_COMPOUND_MAX_INSERTIONS; g2 += 1) {
                  if (i + g2 + 1 >= win.length) break;
                  if (win[i + g2] === qChars[i] && win[i + g2 + 1] === qChars[i + 1]) {
                    ready[i + 2] = ready[i + 2]! | (1 << g2);
                  }
                }
              }
            }
          }
          if (ready[qLen] !== 0) return true;
        }
        pos = lowerText.indexOf(firstBg, pos + qChars[0]!.length);
      }
      return false;
    };

    const advQuery = `${"甲乙".repeat(118)}丙丁戊己`; // 240 chars, 6 unique bigrams
    const advConcept = parseSearchQuery(advQuery).concepts[0]!;
    expect(Array.from(advQuery)).toHaveLength(240);
    // 2,000-char adversarial window with repeated prefix & missing interior join bigrams (ratio < 0.75 -> exercises compound DP!)
    const advWindowMiss = `${"甲乙".repeat(994)}庚丙丁辛壬癸子丑戊己`; // 2,000 chars, 6 insertions -> false
    const advWindowHit = `${"甲乙".repeat(995)}庚丙丁辛戊己`; // 1,996 chars, 2 insertions -> true
    const advWindowMissLower = advWindowMiss.toLowerCase();
    const advWindowHitLower = advWindowHit.toLowerCase();

    const tStart = performance.now();
    for (let r = 0; r < 5; r += 1) {
      expect(advConcept.evaluateText(advWindowMiss, advWindowMissLower).covered).toBe(false);
    }
    const avgMs = (performance.now() - tStart) / 5;
    expect(avgMs).toBeLessThan(15);
    expect(advConcept.evaluateText(advWindowHit, advWindowHitLower).covered).toBe(true);

    // Differential parity against brute-force oracle on 120 planted + surrogate + boundary cases
    const alph = ["甲", "乙", "丙", "丁", "戊", "己", "𠮷", "野"];
    let seed = 20261209;
    const nextRand = (n: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % n;
    };
    for (let i = 0; i < 120; i += 1) {
      const qLen = 4 + nextRand(6);
      const qChars = Array.from({ length: qLen }, () => alph[nextRand(alph.length)]!);
      const qStr = qChars.join("");
      const parsed = parseSearchQuery(qStr);
      if (parsed.concepts.length !== 1) continue;
      const c = parsed.concepts[0]!;
      const cut = 2 + nextRand(Math.max(1, qLen - 3));
      const gap = nextRand(6);
      let text = `${qChars[0]!}${qChars[1]!}庚${qChars.slice(0, cut).join("")}`;
      for (let g = 0; g < gap; g += 1) {
        text += nextRand(10) === 0 ? "、" : alph[nextRand(alph.length)]!;
      }
      text += qChars.slice(cut).join("");
      const lower = text.toLowerCase();
      const ev = c.evaluateText(text, lower);
      const expectedCovered =
        ev.ratio >= 0.75 || bruteForceCompound(lower, Array.from(qStr.toLowerCase()));
      expect(ev.covered).toBe(expectedCovered);
    }
  });

  it("R2 Regression (P1-1 & P2-2): Unified preview freshness (pre-ticket WS race, WS/long-poll resetSeq & implicit reset) and unrelated media preservation", async () => {
    // 1. CLIENT_JS_SOURCE pump emits incrementing resetSeq & clears lastFrames on WS reset AND long-poll resetRequired
    const clientModuleCode =
      CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "") + "\n;({ createMindClient })";

    const wsListeners: Record<string, Array<(ev: unknown) => void>> = {};
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      constructor(_url: string) {}
      addEventListener(ev: string, fn: (ev: unknown) => void) {
        if (!wsListeners[ev]) wsListeners[ev] = [];
        wsListeners[ev]!.push(fn);
      }
      send(_data: string) {}
      close() {}
    }

    const clientVm = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      WebSocket: MockWebSocket,
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      setTimeout,
      clearTimeout,
      window: { location: { protocol: "http:", host: "127.0.0.1:3800", origin: "http://127.0.0.1:3800" } },
      fetch: async () => ({ ok: true, status: 200, text: async () => "{}" }),
    }) as {
      createMindClient: (opts?: Record<string, unknown>) => {
        pump: {
          start: (seq?: number) => void;
          stop: () => void;
          subscribe: (fn: (s: Record<string, unknown>) => void) => () => void;
          getSnapshot: () => Record<string, unknown>;
        };
      };
    };

    const wsClient = clientVm.createMindClient({ baseUrl: "http://127.0.0.1:3800" });
    const wsSnaps: Array<Record<string, unknown>> = [];
    wsClient.pump.subscribe((s) => wsSnaps.push({ ...s }));
    wsClient.pump.start(0);
    for (const fn of wsListeners.message || []) {
      fn({ data: JSON.stringify({ type: "frames", generation: 1, frames: [{ seq: 3, entityType: "record", entityId: "rec_x" }] }) });
    }
    expect(wsSnaps.at(-1)?.lastFrames).toHaveLength(1);
    expect(wsSnaps.at(-1)?.resetSeq).toBe(0);
    for (const fn of wsListeners.message || []) {
      fn({ data: JSON.stringify({ type: "reset", generation: 2, latestSeq: 10 }) });
    }
    expect(wsSnaps.at(-1)?.resetSeq).toBe(1);
    expect(wsSnaps.at(-1)?.lastFrames).toEqual([]);
    expect(wsSnaps.at(-1)?.generation).toBe(2);
    expect(wsSnaps.at(-1)?.cursorSeq).toBe(10);
    wsClient.pump.stop();

    // Long-poll resetRequired increments resetSeq and clears lastFrames
    let lpPollCalls = 0;
    const lpClientVm = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      setTimeout,
      clearTimeout,
      window: { location: { protocol: "http:", host: "127.0.0.1:3800", origin: "http://127.0.0.1:3800" } },
      fetch: async (_url: string, init?: { signal?: AbortSignal }) => {
        lpPollCalls += 1;
        if (lpPollCalls === 1) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                generation: 3,
                latestSeq: 22,
                topologyVersion: 2,
                resetRequired: true,
                entries: [],
              }),
          };
        }
        return new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            rej(e);
          });
        });
      },
    }) as {
      createMindClient: (opts?: Record<string, unknown>) => {
        pump: {
          start: (seq?: number) => void;
          stop: () => void;
          subscribe: (fn: (s: Record<string, unknown>) => void) => () => void;
        };
      };
    };
    const lpClient = lpClientVm.createMindClient({ baseUrl: "http://127.0.0.1:3800" });
    const lpSnaps: Array<Record<string, unknown>> = [];
    lpClient.pump.subscribe((s) => lpSnaps.push({ ...s }));
    lpClient.pump.start(5);
    await flushMicrotasks(4);
    const lpResetSnap = lpSnaps.find((s) => Number(s.resetSeq || 0) >= 1);
    expect(lpResetSnap).toBeDefined();
    expect(lpResetSnap!.resetSeq).toBe(1);
    expect(lpResetSnap!.lastFrames).toEqual([]);
    expect(lpResetSnap!.generation).toBe(3);
    expect(lpResetSnap!.cursorSeq).toBe(22);
    lpClient.pump.stop();

    // 2. Studio VM: delayed ticket + WS change frame, WS reset (explicit + implicit), and unrelated media preservation
    const { doc, makeEl } = createFakeDom();
    const modalLayer = makeEl("div");
    modalLayer.id = "meru-modal-layer";
    doc.body.appendChild(modalLayer);

    const mdBytes = new TextEncoder().encode("# Sensitive Spec\n\nLive body.");
    const makeStreamRes = (bytes: Uint8Array) => {
      let sent = false;
      return {
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k.toLowerCase() === "content-length" ? String(bytes.byteLength) : null) },
        body: {
          getReader: () => ({
            read: async () => {
              if (!sent) {
                sent = true;
                return { done: false, value: bytes };
              }
              return { done: true, value: undefined };
            },
            cancel: async () => {},
          }),
          cancel: async () => {},
        },
      };
    };

    type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
    const makeDeferred = <T,>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    let capturedPumpSub: ((snap: Record<string, unknown>) => void) | null = null;
    let ticketImpl: (attId: string) => Promise<unknown> = async () => null;
    let mockFetchImpl: (url: string, opts?: Record<string, unknown>) => Promise<unknown> = async () =>
      makeStreamRes(mdBytes);
    let revalOpenCalls = 0;
    let refreshAllCalls = 0;

    const vmState: Record<string, unknown> = {
      lang: "en",
      navEpoch: 1,
      serverChangeGen: 10,
      pumpStatus: "ws",
      pumpGeneration: 1,
      pumpCursorSeq: 5,
      pumpPulseRefreshSeq: 0,
      pumpResetSeq: 0,
      whoami: { actor: { id: "alice", kind: "human" } },
      actorActivity: { syncDirty: false },
      openEntry: {
        id: "rec_current",
        title: "Current Entry",
        body: "Body",
        status: "active",
        redactedAt: null,
        attachments: [
          { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
          { id: "att_audio_1", filename: "clip.mp3", mime: "audio/mpeg", bytes: 4096 },
          { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
        ],
        includeDescendantSeabed: false,
      },
      focusedEntry: null,
      modal: null,
      attachmentPreview: null,
      pendingAttachmentPreview: null,
      previewFreshnessGen: 0,
      attachmentLoadingIds: new Set<string>(),
      attachmentTicketSeq: 0,
      attachmentMarkdownAbort: null,
      attachmentMarkdownFetchSeq: 0,
      focusedRevalGen: 0,
    };

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      document: doc,
      window: {
        location: { origin: "http://127.0.0.1:3800", protocol: "http:" },
        dispatchEvent: () => {},
      },
      Event,
      URL,
      AbortController,
      TextDecoder,
      Uint8Array,
      MAX_MARKDOWN_PREVIEW_BYTES,
      fetch: (url: string, opts?: Record<string, unknown>) => mockFetchImpl(url, opts),
      client: {
        attachments: { ticket: (attId: string) => ticketImpl(attId) },
        pump: {
          subscribe: (fn: (snap: Record<string, unknown>) => void) => {
            capturedPumpSub = fn;
            return () => {};
          },
        },
      },
      st: (k: string) => k,
      formatBytes: (n: number) => `${n} B`,
      iconForAttachment: () => makeEl("svg"),
      activeSearchModalUpdater: null,
      realtimeStatusLabel: (s: string) => s,
      ICONS: new Proxy({}, { get: () => () => makeEl("svg") }),
      makeIconBtn: (icon: FakeEl, label: string, onClick: () => void) => {
        const b = makeEl("button");
        b.title = label;
        b.appendChild(icon);
        b.addEventListener("click", onClick);
        return b;
      },
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      closePopover: () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      triggerAttachmentDownload: () => {},
      downloadAttachmentByClick: async () => {},
      renderModalLayer: () => {
        modalLayer.replaceChildren();
        const renderModalFn = vmSandbox.renderModal as () => FakeEl | null;
        const m = renderModalFn();
        if (m) modalLayer.appendChild(m);
      },
      render: () => {},
      advanceNavEpoch: () => {
        vmState.navEpoch = Number(vmState.navEpoch) + 1;
      },
      revalidateOpenEntryOnWsChange: async () => {
        revalOpenCalls += 1;
        // Held revalidation (never settles synchronously)
        return new Promise(() => {});
      },
      revalidateFocusedEntryOnWsChange: async () => {},
      refreshAll: async () => {
        refreshAllCalls += 1;
      },
      studioPulseListPollTick: async () => {},
      requestAnimationFrame: (fn: () => void) => fn(),
    };

    const wsSubBlock = extractBlock(DEFAULT_SHELL_JS, "client.pump.subscribe((snap) =>");
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isSafeAttachmentUrl("),
        extractBlock(DEFAULT_SHELL_JS, "function teardownAttachmentPreviewMedia("),
        extractBlock(DEFAULT_SHELL_JS, "function framesCouldAffectPreview("),
        extractBlock(DEFAULT_SHELL_JS, "function invalidateAttachmentPreview("),
        extractBlock(DEFAULT_SHELL_JS, "function closeAttachmentPreviewIfStale("),
        extractBlock(DEFAULT_SHELL_JS, "async function requestAttachmentTicket("),
        extractBlock(DEFAULT_SHELL_JS, "async function openAttachmentByClick("),
        extractBlock(DEFAULT_SHELL_JS, "function closeModal("),
        extractBlock(DEFAULT_SHELL_JS, "function renderModal("),
        `${wsSubBlock});`,
      ].join("\n\n"),
      vmSandbox,
    );

    const openClick = vmSandbox.openAttachmentByClick as (
      att: Record<string, unknown>,
      entryId: string,
    ) => Promise<void>;
    expect(capturedPumpSub).not.toBeNull();

    // (a) Delayed Markdown ticket + WS change frame while ticket pending + held revalidation -> old ticket MUST NOT open modal!
    const pendingMdTicket = makeDeferred<unknown>();
    ticketImpl = () => pendingMdTicket.promise;
    const clickP1 = openClick(
      { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
      "rec_current",
    );
    expect(vmState.pendingAttachmentPreview).not.toBeNull();
    const seqBeforeChange = Number(vmState.attachmentTicketSeq);
    capturedPumpSub!({
      status: "ws",
      generation: 1,
      cursorSeq: 6,
      resetSeq: 0,
      lastFrames: [{ seq: 6, entityType: "record", entityId: "rec_current", op: "redact" }],
      pulseRefreshSeq: 0,
    });
    expect(Number(vmState.attachmentTicketSeq)).toBeGreaterThan(seqBeforeChange);
    expect(vmState.serverChangeGen).toBe(11);
    pendingMdTicket.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_md_1?t=old",
      mime: "text/markdown",
      filename: "spec.md",
      bytes: mdBytes.byteLength,
      previewMode: "markdown",
    });
    await clickP1;
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();
    expect(vmState.pendingAttachmentPreview).toBeNull();

    // (b) WS explicit reset (empty lastFrames + resetSeq advance) invalidates pending ticket AND open Markdown preview
    const pendingResetTicket = makeDeferred<unknown>();
    ticketImpl = () => pendingResetTicket.promise;
    const clickP2 = openClick(
      { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
      "rec_current",
    );
    const revalBeforeReset = revalOpenCalls;
    const refreshBeforeReset = refreshAllCalls;
    capturedPumpSub!({
      status: "ws",
      generation: 1,
      cursorSeq: 6,
      resetSeq: 1,
      lastFrames: [],
      pulseRefreshSeq: 0,
    });
    expect(revalOpenCalls).toBe(revalBeforeReset + 1);
    expect(refreshAllCalls).toBe(refreshBeforeReset + 1);
    pendingResetTicket.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_md_1?t=reset1",
      mime: "text/markdown",
      filename: "spec.md",
      bytes: mdBytes.byteLength,
      previewMode: "markdown",
    });
    await clickP2;
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // Open Markdown preview with held fetch, then fire WS implicit reset (generation jump, no resetSeq advance) -> aborts & closes immediately
    let resetAborted = false;
    mockFetchImpl = (_url, opts) => {
      const sig = opts?.signal as AbortSignal | undefined;
      sig?.addEventListener("abort", () => {
        resetAborted = true;
      });
      return new Promise(() => {});
    };
    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_md_1?t=live",
      mime: "text/markdown",
      filename: "spec.md",
      bytes: mdBytes.byteLength,
      previewMode: "markdown",
    });
    await openClick(
      { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
      "rec_current",
    );
    expect(vmState.modal).toBe("attachment-preview");
    expect(
      (vmState.attachmentPreview as { freshnessGen: number }).freshnessGen,
    ).toBe(vmState.previewFreshnessGen);
    capturedPumpSub!({
      status: "ws",
      generation: 2, // generation changed with empty lastFrames -> implicit reset!
      cursorSeq: 0,
      lastFrames: [],
      pulseRefreshSeq: 0,
    });
    expect(resetAborted).toBe(true);
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // (c) P2-2: Unrelated WS frame (entityType: "record", entityId: "rec_other", op: "write") MUST NOT close open audio/image previews on rec_current!
    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_audio_1?t=aud",
      mime: "audio/mpeg",
      filename: "clip.mp3",
      bytes: 4096,
      previewMode: "audio",
    });
    await openClick(
      { id: "att_audio_1", filename: "clip.mp3", mime: "audio/mpeg", bytes: 4096 },
      "rec_current",
    );
    expect(vmState.modal).toBe("attachment-preview");
    capturedPumpSub!({
      status: "ws",
      generation: 2,
      cursorSeq: 7,
      resetSeq: 1,
      lastFrames: [{ seq: 7, entityType: "record", entityId: "rec_other", op: "write" }],
      pulseRefreshSeq: 0,
    });
    expect(vmState.modal).toBe("attachment-preview");
    expect((vmState.attachmentPreview as { attachment: { id: string } }).attachment.id).toBe("att_audio_1");

    // Image preview also preserved across unrelated record write, then closed on ACL/realm change
    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_img_1?t=img",
      mime: "image/png",
      filename: "diagram.png",
      bytes: 2048,
      previewMode: "image",
    });
    await openClick(
      { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
      "rec_current",
    );
    expect(vmState.modal).toBe("attachment-preview");
    capturedPumpSub!({
      status: "ws",
      generation: 2,
      cursorSeq: 8,
      resetSeq: 1,
      lastFrames: [{ seq: 8, entityType: "record", entityId: "rec_unrelated_2", op: "write" }],
      pulseRefreshSeq: 0,
    });
    expect(vmState.modal).toBe("attachment-preview");
    expect((vmState.attachmentPreview as { attachment: { id: string } }).attachment.id).toBe("att_img_1");

    // Realm/ACL frame closes open image preview fail-closed
    capturedPumpSub!({
      status: "ws",
      generation: 2,
      cursorSeq: 9,
      resetSeq: 1,
      lastFrames: [{ seq: 9, entityType: "realm", entityId: "r_root", op: "archive" }],
      pulseRefreshSeq: 0,
    });
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // Unrelated WS frame during an in-flight Markdown fetch preserves modal AND finishes rendering
    const pendingMdStream = makeDeferred<unknown>();
    mockFetchImpl = () => pendingMdStream.promise;
    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_md_1?t=stream-ok",
      mime: "text/markdown",
      filename: "spec.md",
      bytes: mdBytes.byteLength,
      previewMode: "markdown",
    });
    await openClick(
      { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
      "rec_current",
    );
    expect(vmState.modal).toBe("attachment-preview");
    capturedPumpSub!({
      status: "ws",
      generation: 2,
      cursorSeq: 10,
      resetSeq: 1,
      lastFrames: [{ seq: 10, entityType: "record", entityId: "rec_other_3", op: "write" }],
      pulseRefreshSeq: 0,
    });
    expect(vmState.modal).toBe("attachment-preview");
    pendingMdStream.resolve(makeStreamRes(mdBytes));
    await flushMicrotasks();
    expect(vmState.modal).toBe("attachment-preview");
    expect(modalLayer.querySelector('[data-ui="attachment-preview-markdown"]')).not.toBeNull();
  });

  it("R2 Regression (P1-2): Real SQLite FTS5 unicode61 DbPort.matchFtsTexts parity (nộte.md, PUA \\uE000deploy.md, OR.md, café.md, prédeploy & mixed identifier)", async () => {
    const homeDir = makeTempDir("meru-v092-r2-p12-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "r2-fts-agent",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    // Direct DbPort.matchFtsTexts probe rollback & error safety
    expect(srv.engine.db.matchFtsTexts).toBeDefined();
    expect([...srv.engine.db.matchFtsTexts!('"note"', ["nộte.md", "note.md"])]).toEqual([1]);
    expect([...srv.engine.db.matchFtsTexts!('"deploy"', ["\uE000deploy.md", "deploy.md"])]).toEqual([1]);
    expect([...srv.engine.db.matchFtsTexts!('"OR"', ["OR.md", "other.md"])]).toEqual([0]);
    expect([...srv.engine.db.matchFtsTexts!('"broken" AND (', ["anything"])]).toEqual([]);

    // Pure-JS fallback removes FTS_OPERATOR_ONLY_RE drop & keeps PUA as token char
    const makeAtt = (id: string, filename: string, companionText: string): EntryAttachmentRecord => ({
      id,
      orgId: srv.orgId,
      entryType: "record",
      entryId: "rec_unit",
      ordinal: 0,
      storageKey: `k_${id}`,
      filename,
      mime: "text/markdown",
      channel: "file",
      bytes: 16,
      sha256: "d".repeat(64),
      companionText,
      createdAt: "2026-12-09T00:00:00.000Z",
      redactedAt: null,
      purgedAt: null,
    });
    expect(findLexicalMatchedAttachments("OR", [makeAtt("a1", "OR.md", "Logic gate")])).toEqual([
      { id: "a1", filename: "OR.md", matchedIn: "filename" },
    ]);
    expect(
      findLexicalMatchedAttachments("deploy", [makeAtt("a2", "\uE000deploy.md", "General doc")]),
    ).toEqual([]);

    const writeWithAtt = async (
      title: string,
      body: string,
      filename: string,
      caption: string,
    ): Promise<string> => {
      const uploadId = await uploadAttachmentHttp({
        srvUrl: srv.url,
        token: tok.token,
        filename,
        mime: "text/markdown",
        content: "# attachment\n",
      });
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title,
          body,
          about: ["none"],
          attachments: [{ uploadId, caption }],
        }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { record: { id: string } }).record.id;
    };

    const recStackedDiacritic = await writeWithAtt(
      "Note verification",
      "Body explicitly contains the plain English word note.",
      "nộte.md",
      "Vietnamese stacked diacritic filename",
    );
    const recPuaDeploy = await writeWithAtt(
      "Deploy PUA check",
      "Body explicitly mentions deploy steps.",
      "\uE000deploy.md",
      "Private use area prefix check",
    );
    const recOrAtt = await writeWithAtt(
      "Boolean gate table",
      "Truth table summary for hardware logic.",
      "OR.md",
      "Gate specification sheet",
    );
    const recCafeAtt = await writeWithAtt(
      "Local guide",
      "Neighborhood directory without keyword.",
      "café.md",
      "Hours and menu",
    );
    const recPredeployCap = await writeWithAtt(
      "Deploy checklist",
      "Production deploy verification guide.",
      "checklist.md",
      "Checklist for prédeploy checks",
    );
    const recMixedBridge = await writeWithAtt(
      "Deploy bridge notes",
      "Standard deploy checklist.",
      "agent-worker-bridge.md",
      "Bridge relay spec",
    );

    // 1. `note` + `nộte.md` -> matchedAttachments MUST be undefined
    const noteRes = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "note",
      limit: 10,
    });
    const noteHit = noteRes.items.find((i) => i.id === recStackedDiacritic);
    expect(noteHit).toBeDefined();
    expect(noteHit!.matchedAttachments).toBeUndefined();

    // 2. `deploy` + `\uE000deploy.md` & `prédeploy` -> matchedAttachments MUST be undefined for both
    const deployRes = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "deploy",
      limit: 10,
    });
    const puaHit = deployRes.items.find((i) => i.id === recPuaDeploy);
    expect(puaHit).toBeDefined();
    expect(puaHit!.matchedAttachments).toBeUndefined();
    const preHit = deployRes.items.find((i) => i.id === recPredeployCap);
    expect(preHit).toBeDefined();
    expect(preHit!.matchedAttachments).toBeUndefined();

    // 3. `OR` + `OR.md` -> matchedAttachments MUST report OR.md (filename)
    const orRes = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "OR",
      limit: 10,
    });
    const orHit = orRes.items.find((i) => i.id === recOrAtt);
    expect(orHit).toBeDefined();
    expect(orHit!.matchedAttachments).toEqual([
      expect.objectContaining({ filename: "OR.md", matchedIn: "filename" }),
    ]);

    // 4. `cafe` + `café.md` -> matchedAttachments MUST report café.md (filename)
    const cafeRes = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "cafe",
      limit: 10,
    });
    const cafeHit = cafeRes.items.find((i) => i.id === recCafeAtt);
    expect(cafeHit).toBeDefined();
    expect(cafeHit!.matchedAttachments).toEqual([
      expect.objectContaining({ filename: "café.md", matchedIn: "filename" }),
    ]);

    // 5. Mixed query `deploy agent-worker` + `agent-worker-bridge.md` -> must NOT over-attribute bridge
    const mixedRes = await srv.engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "deploy agent-worker",
      limit: 10,
    });
    const mixedHit = mixedRes.items.find((i) => i.id === recMixedBridge);
    expect(mixedHit).toBeDefined();
    expect(mixedHit!.matchedAttachments).toBeUndefined();
  });

  it("R2 Regression (P1-3 & P2-1): Scoped search signature staleness/retry on Realm & Object and load-more reset owner", async () => {
    const { doc, makeEl } = createFakeDom();
    type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
    const makeDeferred = <T,>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    let lsHandler: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
      items: [],
      total: 0,
      nextCursor: null,
    });
    const searchCalls: Array<{ query: string; params: Record<string, unknown> }> = [];
    let searchHandler: (
      query: string,
      params: Record<string, unknown>,
    ) => Promise<unknown> = async () => ({ items: [], highlights: {}, nextCursor: null });

    const vmState: Record<string, unknown> = {
      lang: "en",
      navEpoch: 1,
      serverChangeGen: 1,
      activeRealmPath: "/filter-lab",
      activeTab: "entries",
      canvasSearch: { active: false },
      unfiledTriageOpen: false,
      actorActivity: null,
      entriesReqSeq: 0,
      entryKindFilter: "finding",
      entrySearchFilter: "atlas",
      showLedgerHistory: false,
      realmEntries: [
        { id: "rec_f1", kind: "finding", status: "active", title: "Finding 1", realmPath: "/filter-lab" },
      ],
      realmEntriesLoadedKind: "finding",
      realmEntriesLoading: false,
      realmEntriesError: null,
      realmEntriesDesiredCount: 25,
      realmEntriesTotal: 10,
      realmEntriesCursor: "cur_r1",
      realmEntriesHasMore: true,
      realmEntriesLoadingMore: false,
      realmEntriesLoadMoreSeq: 0,
      realmEntriesRevalidating: false,
      realmSyncedChangeGen: 1,
      realmSearch: {
        seq: 1,
        items: [{ id: "rec_f_atlas", kind: "finding", status: "active", title: "Atlas finding hit", realmPath: "/filter-lab" }],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        status: "done",
        error: null,
        executedQuery: "atlas",
        executedSignature: "atlas|/filter-lab|finding|0|1",
        syncedChangeGen: 1,
        targetKey: "/filter-lab",
        abortController: null,
        loadMoreAbortController: null,
        debounceTimer: null,
      },
      whoami: {
        org: { policy: "open" },
        bound: { realmPath: "/filter-lab" },
        actor: { id: "alice", kind: "human" },
      },
      realms: [{ id: "r_fl", path: "/filter-lab", parentId: null, archivedAt: null }],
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
      objectEntryKindFilter: "finding",
      objectEntries: [
        { id: "rec_obj_f1", kind: "finding", status: "active", title: "Obj finding 1", realmPath: "/filter-lab" },
      ],
      objectEntriesLoadedKind: "finding",
      objectEntriesLoading: false,
      objectEntriesError: null,
      objectEntriesTotal: 10,
      objectEntriesDesiredCount: 25,
      objectEntriesCursor: "cur_o1",
      objectEntriesHasMore: true,
      objectEntriesLoadingMore: false,
      objectEntriesLoadMoreSeq: 0,
      objectEntriesReqSeq: 0,
      objectRevalidating: false,
      objectLoadError: null,
      objectSyncedChangeGen: 1,
      objectStreamSearchQuery: "atlas",
      objectStreamSearchOpen: true,
      objectStreamSearch: {
        seq: 1,
        items: [{ id: "rec_obj_f_atlas", kind: "finding", status: "active", title: "Obj Atlas finding hit", realmPath: "/filter-lab" }],
        highlights: {},
        nextCursor: null,
        hasMore: false,
        status: "done",
        error: null,
        executedQuery: "atlas",
        executedSignature: "atlas|project:filter-proj|finding|0|1",
        syncedChangeGen: 1,
        targetKey: "project:filter-proj",
        abortController: null,
        loadMoreAbortController: null,
        debounceTimer: null,
      },
      pulses: [],
      selfPulseSessionId: null,
    };

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      document: doc,
      window: { innerWidth: 1280 },
      AbortController,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (fn: () => void) => fn(),
      realmSearchDebounceTimer: null,
      objectStreamSearchDebounceTimer: null,
      activeRealmSearchUpdater: null,
      activeObjectStreamSearchUpdater: null,
      client: {
        ls: (params: Record<string, unknown>) => lsHandler(params),
        search: (query: string, params: Record<string, unknown>) => {
          searchCalls.push({ query, params });
          return searchHandler(query, params);
        },
      },
      st: (k: string) => k,
      kindMeta: (k: string) => ({ key: k, label: k, icon: () => makeEl("svg") }),
      ICONS: new Proxy({}, { get: () => () => makeEl("svg") }),
      makeIconBtn: (icon: FakeEl, label: string, onClick: () => void) => {
        const b = makeEl("button");
        b.title = label;
        b.appendChild(icon);
        b.addEventListener("click", onClick);
        return b;
      },
      makeMeruSubLogo: () => makeEl("svg"),
      createIconSwitch: () => makeEl("div"),
      teardownObjectNarrativeMarkdown: () => {},
      teardownStudioReader: () => {},
      getObjectActivePeers: () => [],
      buildStudioEntryRow: (item: { id: string; title: string }) => {
        const row = makeEl("div");
        row.dataset.ui = "studio-entry-row";
        row.dataset.entryId = item.id;
        row.textContent = item.title || item.id;
        return row;
      },
      buildObjectBriefSummaryRow: (item: { title: string }) => {
        const r = makeEl("div");
        r.textContent = item.title;
        return r;
      },
      buildRealmPeersStrip: () => null,
      buildRulesWhisperBanner: () => null,
      buildObjectPeersDrawer: () => null,
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      isEntryRowInactive: () => false,
      formatEntryDisplayTitle: (item: { title: string }) => item.title,
      relTime: () => "today",
      fmtNum: (n: number) => String(n),
      renderSearchEntryResults: () => {},
      meetsAutoSearchMinQuery: (q: string) => q.trim().length >= 2,
      objectIconForKind: () => makeEl("svg"),
      iconForObjectKind: () => makeEl("svg"),
      objectKindLabel: (k: string) => k,
      objectStateLabel: (s: string) => s,
      statusMeta: () => ({ key: "active", label: "Active", notable: false }),
      getEntryObjectChips: () => [],
      formatRelativeTime: () => "today",
      formatStamp: (v: string) => v,
      formatAuthorName: () => "alice",
      looksLikeHtmlDoc: () => false,
      isRealmArchivedInTree: () => false,
      isPulseRealmWritable: () => true,
      formatFreshnessSummary: () => "",
      canCookieWriteInRealm: () => true,
      canResolveProposalEntry: () => false,
      extractProposalAboutRefs: () => [],
      render: () => {},
      syncUrlFromState: () => {},
      selectObjectByRef: () => {},
      openEntryInCenter: () => {},
      openWriteModal: () => {},
      openEditObjectModal: () => {},
      openObjectCreateModal: () => {},
      loadObjectMentions: async () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      activeStudioMarkdownEl: null,
      activeObjectNarrativeMarkdownEl: null,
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
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectStreamSearchSignature("),
        extractBlock(DEFAULT_SHELL_JS, "function isObjectStreamSearchStale("),
        extractBlock(DEFAULT_SHELL_JS, "function cancelPendingObjectStreamSearchTimer("),
        extractBlock(DEFAULT_SHELL_JS, "function abortInFlightObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function resetObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function scheduleObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function runObjectStreamSearch("),
        extractBlock(DEFAULT_SHELL_JS, "function isRuleAsset("),
        extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadRealmEntries("),
        extractBlock(DEFAULT_SHELL_JS, "async function loadObjectEntries("),
        extractBlock(DEFAULT_SHELL_JS, "function buildEntriesSection("),
        extractBlock(DEFAULT_SHELL_JS, "function buildObjectPage("),
      ].join("\n\n"),
      vmSandbox,
    );

    const getVisibleFn = vmSandbox.getVisibleListEntries as () => Array<{ id: string }>;
    const loadRealmFn = vmSandbox.loadRealmEntries as (
      realmPath: string,
      reset?: boolean,
      opts?: Record<string, unknown>,
    ) => Promise<{ ok: boolean; stale: boolean }>;
    const loadObjectFn = vmSandbox.loadObjectEntries as (
      objRef: string,
      reset?: boolean,
      opts?: Record<string, unknown>,
    ) => Promise<{ ok: boolean; stale: boolean }>;
    const buildEntriesFn = vmSandbox.buildEntriesSection as (
      rules: unknown[],
      rc: Record<string, unknown>,
    ) => FakeEl;
    const buildObjectFn = vmSandbox.buildObjectPage as () => FakeEl;

    // 1. P1-3 (Realm scoped search): Finding "atlas" active -> switch kind to Decision -> old Finding rows vanish, loading renders, error clears stale rows & Retry recovers
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_f_atlas"]);
    const secInit = buildEntriesFn([], { directEntries: 5, subtreeConclusions: 5 });
    expect(secInit.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(1);

    const pendingRealmSearch = makeDeferred<unknown>();
    searchHandler = () => pendingRealmSearch.promise;
    secInit.querySelector('[data-ui="realm-kind-filter-group"] button[data-kind="decision"]')!.click();
    expect(getVisibleFn()).toEqual([]);
    const secLoading = buildEntriesFn([], { directEntries: 5, subtreeConclusions: 5 });
    expect(secLoading.querySelector('[data-ui="realm-search-loading"]')).not.toBeNull();
    expect(secLoading.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    pendingRealmSearch.reject(new Error("realm search 503"));
    await flushMicrotasks();
    expect((vmState.realmSearch as { items: unknown[]; status: string }).items).toEqual([]);
    expect((vmState.realmSearch as { status: string }).status).toBe("error");
    expect(getVisibleFn()).toEqual([]);
    const secErr = buildEntriesFn([], { directEntries: 5, subtreeConclusions: 5 });
    expect(secErr.querySelector('[data-ui="realm-search-error"]')).not.toBeNull();
    expect(secErr.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    const realmRetryBtn = secErr.querySelector('[data-ui="realm-search-retry"]');
    expect(realmRetryBtn).not.toBeNull();

    const searchCountBeforeRetry = searchCalls.length;
    searchHandler = async () => ({
      items: [{ id: "rec_d_atlas", kind: "decision", status: "active", title: "Atlas decision hit", realmPath: "/filter-lab" }],
      highlights: {},
      nextCursor: null,
    });
    realmRetryBtn!.click();
    await flushMicrotasks();
    expect(searchCalls.length).toBe(searchCountBeforeRetry + 1);
    expect(searchCalls.at(-1)!.params.kind).toBe("decision");
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_d_atlas"]);

    // 2. P1-3 (Object stream scoped search): same invariants
    vmState.selectedObject = {
      id: "obj_1",
      ref: "project:filter-proj",
      kind: "project",
      name: "filter-proj",
      realmPath: "/filter-lab",
      scope: "Scope",
      state: "active",
      aliases: [],
      parents: [],
      children: [],
      decisions: [],
      recentProposals: [],
      olderProposalCount: 0,
      rules: [],
      narrative: null,
      mentionsCount: 0,
      entryCount: 10,
    };
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_obj_f_atlas"]);
    const objInit = buildObjectFn();
    const pendingObjSearch = makeDeferred<unknown>();
    searchHandler = () => pendingObjSearch.promise;
    objInit.querySelector('[data-ui="object-kind-filter-group"] button[data-kind="decision"]')!.click();
    expect(getVisibleFn()).toEqual([]);
    const objLoading = buildObjectFn();
    expect(objLoading.querySelector('[data-ui="object-search-loading"]')).not.toBeNull();
    expect(objLoading.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);

    pendingObjSearch.reject(new Error("object search 503"));
    await flushMicrotasks();
    expect((vmState.objectStreamSearch as { items: unknown[]; status: string }).items).toEqual([]);
    expect((vmState.objectStreamSearch as { status: string }).status).toBe("error");
    expect(getVisibleFn()).toEqual([]);
    const objErr = buildObjectFn();
    expect(objErr.querySelector('[data-ui="object-search-error"]')).not.toBeNull();
    expect(objErr.querySelectorAll('[data-ui="studio-entry-row"]')).toHaveLength(0);
    const objRetryBtn = objErr.querySelector('[data-ui="object-search-retry"]');
    expect(objRetryBtn).not.toBeNull();

    const objSearchCountBeforeRetry = searchCalls.length;
    searchHandler = async () => ({
      items: [{ id: "rec_obj_d_atlas", kind: "decision", status: "active", title: "Obj Atlas decision hit", realmPath: "/filter-lab" }],
      highlights: {},
      nextCursor: null,
    });
    objRetryBtn!.click();
    await flushMicrotasks();
    expect(searchCalls.length).toBe(objSearchCountBeforeRetry + 1);
    expect(searchCalls.at(-1)!.params.kind).toBe("decision");
    expect(getVisibleFn().map((x) => x.id)).toEqual(["rec_obj_d_atlas"]);

    // 3. P2-1 (Realm load-more reset owner): Load More followed by same-kind reset refresh MUST NOT leave Show More stuck disabled
    vmState.selectedObject = null;
    vmState.entrySearchFilter = "";
    vmState.entryKindFilter = "decision";
    vmState.realmEntriesLoadedKind = "decision";
    vmState.realmEntries = [{ id: "rec_d_1", kind: "decision", status: "active", title: "D1", realmPath: "/filter-lab" }];
    vmState.realmEntriesCursor = "cur_d1";
    vmState.realmEntriesHasMore = true;
    vmState.realmEntriesLoading = false;
    vmState.realmEntriesError = null;
    vmState.realmEntriesLoadingMore = false;

    const realmLmPending = makeDeferred<unknown>();
    lsHandler = (params) => {
      if (params.cursor === "cur_d1") return realmLmPending.promise;
      return Promise.resolve({
        items: [{ id: "rec_d_fresh", kind: "decision", status: "active", title: "D fresh", realmPath: "/filter-lab" }],
        total: 30,
        nextCursor: "cur_d_fresh_2",
      });
    };
    const secLm1 = buildEntriesFn([], { directEntries: 30, subtreeConclusions: 30 });
    secLm1.querySelector('[data-ui="load-more-entries"]')!.click();
    expect(vmState.realmEntriesLoadingMore).toBe(true);

    // Same-kind first-page reset refresh runs while Load More is in flight
    const realmResetRes = await loadRealmFn("/filter-lab", true);
    expect(realmResetRes).toEqual({ ok: true, stale: false });
    expect(vmState.realmEntriesLoadingMore).toBe(false);
    const secAfterReset = buildEntriesFn([], { directEntries: 30, subtreeConclusions: 30 });
    const newRealmShowMore = secAfterReset.querySelector('[data-ui="load-more-entries"]');
    expect(newRealmShowMore).not.toBeNull();
    expect(newRealmShowMore!.disabled).toBe(false);

    // Late settlement of stale Load More does not corrupt state or re-disable
    realmLmPending.resolve({ items: [{ id: "rec_d_stale" }], nextCursor: null });
    await flushMicrotasks();
    expect(vmState.realmEntriesLoadingMore).toBe(false);
    expect((vmState.realmEntries as Array<{ id: string }>).map((x) => x.id)).toEqual(["rec_d_fresh"]);

    // 4. P2-1 (Object load-more reset owner): exact same guarantee
    vmState.selectedObject = {
      id: "obj_1",
      ref: "project:filter-proj",
      kind: "project",
      name: "filter-proj",
      realmPath: "/filter-lab",
      scope: "Scope",
      state: "active",
      aliases: [],
      parents: [],
      children: [],
      decisions: [],
      recentProposals: [],
      olderProposalCount: 0,
      rules: [],
      narrative: null,
      mentionsCount: 0,
      entryCount: 30,
    };
    vmState.objectStreamSearchQuery = "";
    vmState.objectEntryKindFilter = "decision";
    vmState.objectEntriesLoadedKind = "decision";
    vmState.objectEntries = [{ id: "rec_od_1", kind: "decision", status: "active", title: "OD1", realmPath: "/filter-lab" }];
    vmState.objectEntriesCursor = "cur_od1";
    vmState.objectEntriesHasMore = true;
    vmState.objectEntriesLoading = false;
    vmState.objectEntriesError = null;
    vmState.objectEntriesLoadingMore = false;

    const objLmPending = makeDeferred<unknown>();
    lsHandler = (params) => {
      if (params.cursor === "cur_od1") return objLmPending.promise;
      return Promise.resolve({
        items: [{ id: "rec_od_fresh", kind: "decision", status: "active", title: "OD fresh", realmPath: "/filter-lab" }],
        total: 30,
        nextCursor: "cur_od_fresh_2",
      });
    };
    const objLmPage1 = buildObjectFn();
    objLmPage1.querySelector('[data-ui="object-load-more-entries"]')!.click();
    expect(vmState.objectEntriesLoadingMore).toBe(true);

    const objResetRes = await loadObjectFn("project:filter-proj", true);
    expect(objResetRes).toEqual({ ok: true, stale: false });
    expect(vmState.objectEntriesLoadingMore).toBe(false);
    const objAfterReset = buildObjectFn();
    const newObjShowMore = objAfterReset.querySelector('[data-ui="object-load-more-entries"]');
    expect(newObjShowMore).not.toBeNull();
    expect(newObjShowMore!.disabled).toBe(false);

    objLmPending.resolve({ items: [{ id: "rec_od_stale" }], nextCursor: null });
    await flushMicrotasks();
    expect(vmState.objectEntriesLoadingMore).toBe(false);
    expect((vmState.objectEntries as Array<{ id: string }>).map((x) => x.id)).toEqual(["rec_od_fresh"]);
  });

  it("R2 Regression (P1-4 & P2-3): Underscore-delimited prefilter soundness (_foo_) on >6k docs & diacritic-aware snippet anchoring (cafe -> café)", async () => {
    // 1. P1-4: _foo_ sets prefilterTerms = ["foo"] and matches long-doc standalone `foo` past offset 4000
    const parsedUnder = parseSearchQuery("_foo_");
    expect(parsedUnder.concepts).toHaveLength(1);
    expect(parsedUnder.concepts[0]!.prefilterTerms).toEqual(["foo"]);

    const homeDir = makeTempDir("meru-v092-r2-p14-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "UnderscoreParityOrg",
      policy: "open",
    });
    const r = engine.ledger.createRealm({
      actor: humanAlice,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "under",
      name: "Under",
    });

    const pad = (len: number) => "甲乙丙丁戊己庚辛壬癸".repeat(Math.ceil(len / 10)).slice(0, len);
    // Doc A: standalone `foo` + `双站发布规范 alpha` ONLY after offset 4500 (>6000 chars total, NO literal `_foo_` anywhere!)
    const bodyLateFoo =
      "前置无关段落：" +
      pad(4500) +
      " 尾窗命中双站发布规范 alpha 与独立词 foo 收尾 " +
      pad(1800);
    // Doc B: newer uncovered decoy with reversed CJK `规范指导双站` + `alpha` + `foo`
    const bodyDecoy =
      "对照组倒序：规范指导双站 alpha foo " + pad(6300);

    expect(buildRecordFtsBody({ body: bodyLateFoo }).length).toBeGreaterThan(6000);
    expect(bodyLateFoo).not.toContain("_foo_");

    const recLateFoo = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: r.id,
      targetRealmId: r.id,
      kind: "finding",
      title: "长文尾窗独立词命中",
      payload: { body: bodyLateFoo },
      occurredAt: "2026-12-08T08:00:00.000Z",
    });
    const recDecoy = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: r.id,
      targetRealmId: r.id,
      kind: "finding",
      title: "对照组仅倒序",
      payload: { body: bodyDecoy },
      occurredAt: "2026-12-09T12:00:00.000Z", // newer -> must rank BELOW covered doc!
    });

    // Exhaustive reference oracle parity for BOTH `_foo_` and mixed `双站规范 alpha _foo_`
    const exhaustiveCoverage = (body: string, query: string): boolean => {
      const parsed = parseSearchQuery(query);
      const seamRe = /[A-Za-z0-9_:/-]/;
      const numWindows = Math.max(1, Math.ceil((body.length - 2000) / 1000) + 1);
      const bodyLower = body.toLowerCase();
      for (let w = 0; w < numWindows; w += 1) {
        const start = w * 1000;
        const end = Math.min(body.length, start + 2000);
        const slice = body.slice(start, end);
        const sliceLower = bodyLower.slice(start, end);
        const lp =
          start > 0 && seamRe.test(slice[0]!) && seamRe.test(body[start - 1]!)
            ? body[start - 1]!
            : "";
        const rp =
          end < body.length &&
          seamRe.test(slice[slice.length - 1]!) &&
          seamRe.test(body[end]!)
            ? body[end]!
            : "";
        const bSlice = lp || rp ? `${lp}${slice}${rp}` : slice;
        const allCov = parsed.concepts.every((c) =>
          (c.isCjk ? c.evaluateText(slice, sliceLower) : c.evaluateText(bSlice)).covered,
        );
        if (allCov) return true;
      }
      return false;
    };

    const lateFtsBody = buildRecordFtsBody({ body: bodyLateFoo });
    const decoyFtsBody = buildRecordFtsBody({ body: bodyDecoy });
    expect(exhaustiveCoverage(lateFtsBody, "_foo_")).toBe(true);
    expect(exhaustiveCoverage(lateFtsBody, "双站规范 alpha _foo_")).toBe(true);
    expect(exhaustiveCoverage(decoyFtsBody, "双站规范 alpha _foo_")).toBe(false);

    const singleRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: r.id,
      in: "/under",
      query: "_foo_",
      limit: 10,
    });
    const singleHit = singleRes.items.find((i) => i.id === recLateFoo.id);
    expect(singleHit).toBeDefined();
    expect(singleHit!.snippet).toContain("foo");

    const mixedRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: r.id,
      in: "/under",
      query: "双站规范 alpha _foo_",
      limit: 10,
    });
    const idxLate = mixedRes.items.findIndex((i) => i.id === recLateFoo.id);
    const idxDecoy = mixedRes.items.findIndex((i) => i.id === recDecoy.id);
    expect(idxLate).toBeGreaterThanOrEqual(0);
    expect(idxDecoy).toBeGreaterThanOrEqual(0);
    expect(idxLate).toBeLessThan(idxDecoy);
    expect(mixedRes.items[idxLate]!.snippet).toContain("尾窗命中双站发布规范");

    // 2. P2-3: Diacritic-aware snippet span anchoring (`cafe` -> `café` past offset 500, NFC & NFD, plus 2-segment & negative control)
    const filler = "General background notes about architecture and planning. ".repeat(12);
    expect(filler.length).toBeGreaterThan(500);
    const qCafe = parseSearchQuery("cafe");

    const nfcSnip = buildSnippetWithMeta({
      text: `${filler}Recommended stop: the corner café serves espresso all afternoon.`,
      concepts: qCafe.concepts,
      maxLen: 140,
    });
    expect(nfcSnip.snippet).toContain("café");

    const nfdSnip = buildSnippetWithMeta({
      text: `${filler}Recommended stop: the corner cafe\u0301 serves espresso all afternoon.`,
      concepts: qCafe.concepts,
      maxLen: 140,
    });
    expect(nfdSnip.snippet).toContain("cafe\u0301");

    const qMulti = parseSearchQuery("alpha cafe");
    const multiSnip = buildSnippetWithMeta({
      text: `Initial alpha milestone landed early. ${filler}Later team met at the quiet café nearby.`,
      concepts: qMulti.concepts,
      maxLen: 160,
    });
    expect(multiSnip.snippet).toContain("alpha");
    expect(multiSnip.snippet).toContain("café");

    // Negative control: `cafe` must NOT false-anchor on boundary-violating `decafé`
    const negSnip = buildSnippetWithMeta({
      text: `START_MARKER ${filler}Routine decafé verification note at tail.`,
      concepts: qCafe.concepts,
      maxLen: 140,
    });
    expect(negSnip.snippet).toContain("START_MARKER");
    expect(negSnip.snippet).not.toContain("decafé");
  });

  it("Stage-2 Attribution Suite: Per-concept single-tx SQLite FTS5 batch probe, single-occurrence identifier verification, operator parity & CJK bigram granularity", async () => {
    const homeDir = makeTempDir("meru-v092-stage2-attr-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const tok = srv.createToken({
      actorId: "stage2-attr-agent",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    // 1. Direct matchFtsTextsBatch: single-tx rollback isolation across consecutive batches, empty-slot alignment, dedup & per-expr invalid syntax fail-closed
    expect(srv.engine.db.matchFtsTextsBatch).toBeDefined();
    const batch1 = srv.engine.db.matchFtsTextsBatch!(
      ['"alpha"', '"beta"', '"alpha"', '"broken" AND ('],
      ["", "alpha one", "beta two", "alpha beta"],
    );
    expect(batch1).toHaveLength(4);
    expect([...batch1[0]!]).toEqual([1, 3]);
    expect([...batch1[1]!]).toEqual([2, 3]);
    expect([...batch1[2]!]).toEqual([1, 3]);
    expect([...batch1[3]!]).toEqual([]);
    // Second consecutive batch MUST see zero leaked rows from batch 1
    const batch2 = srv.engine.db.matchFtsTextsBatch!(
      ['"alpha"', '"gamma"'],
      ["gamma only", "delta"],
    );
    expect(batch2).toHaveLength(2);
    expect([...batch2[0]!]).toEqual([]);
    expect([...batch2[1]!]).toEqual([0]);

    const makeAtt = (
      id: string,
      ordinal: number,
      filename: string,
      companionText: string,
    ): EntryAttachmentRecord => ({
      id,
      orgId: srv.orgId,
      entryType: "record",
      entryId: "rec_s2_unit",
      ordinal,
      storageKey: `k_${id}`,
      filename,
      mime: "text/markdown",
      channel: "file",
      bytes: 32,
      sha256: "e".repeat(64),
      companionText,
      createdAt: "2026-12-09T00:00:00.000Z",
      redactedAt: null,
      purgedAt: null,
    });

    const batchOpts = {
      matchFtsTextsBatch: (exprs: readonly string[], texts: readonly string[]) =>
        srv.engine.db.matchFtsTextsBatch!(exprs, texts),
    };

    // 2. Operator words preserved (`deploy OR`, `deploy AND`, `deploy NOT`), stopword-only `the`, punctuation-only `!!!`
    expect(
      findLexicalMatchedAttachments(
        "deploy OR",
        [makeAtt("a_or", 0, "OR.md", "Logic gate")],
        undefined,
        batchOpts,
      ),
    ).toEqual([{ id: "a_or", filename: "OR.md", matchedIn: "filename" }]);
    expect(
      findLexicalMatchedAttachments(
        "deploy AND",
        [makeAtt("a_and", 0, "AND.md", "Logic gate")],
        undefined,
        batchOpts,
      ),
    ).toEqual([{ id: "a_and", filename: "AND.md", matchedIn: "filename" }]);
    expect(
      findLexicalMatchedAttachments(
        "deploy NOT",
        [makeAtt("a_not", 0, "NOT.md", "Logic gate")],
        undefined,
        batchOpts,
      ),
    ).toEqual([{ id: "a_not", filename: "NOT.md", matchedIn: "filename" }]);
    expect(
      findLexicalMatchedAttachments(
        "the",
        [makeAtt("a_the", 0, "the.md", "Article reference")],
        undefined,
        batchOpts,
      ),
    ).toEqual([{ id: "a_the", filename: "the.md", matchedIn: "filename" }]);
    expect(
      findLexicalMatchedAttachments(
        "!!!",
        [makeAtt("a_bang", 0, "!!!.md", "Bang punctuation")],
        undefined,
        batchOpts,
      ),
    ).toEqual([]);
    // Pure-JS fallback agrees on operator words & punctuation-only
    expect(
      findLexicalMatchedAttachments("deploy OR", [
        makeAtt("a_or_js", 0, "OR.md", "Logic gate"),
      ]),
    ).toEqual([{ id: "a_or_js", filename: "OR.md", matchedIn: "filename" }]);
    expect(
      findLexicalMatchedAttachments("!!!", [
        makeAtt("a_bang_js", 0, "!!!.md", "Bang punctuation"),
      ]),
    ).toEqual([]);

    // 3. Single-occurrence identifier conjunction: zero cross-concept & zero cross-occurrence borrowing
    // (a) `agent-worker deploy-bridge` vs `\uE000agent-worker deploy-bridge-extra.md` -> []
    expect(
      findLexicalMatchedAttachments(
        "agent-worker deploy-bridge",
        [makeAtt("a_cross_c", 0, "\uE000agent-worker deploy-bridge-extra.md", "No match here")],
        undefined,
        batchOpts,
      ),
    ).toEqual([]);
    expect(
      findLexicalMatchedAttachments("agent-worker deploy-bridge", [
        makeAtt("a_cross_c_js", 0, "\uE000agent-worker deploy-bridge-extra.md", "No match here"),
      ]),
    ).toEqual([]);

    // (b) `note-id` vs `"note id nộte-id"`, `"note_id_nộte-id"`, `"note-id-\uE000nộte-id"` -> []; `cafe-api` vs `"foo,café-api,bar"` -> matched!
    expect(
      findLexicalMatchedAttachments(
        "note-id",
        [
          makeAtt("a_cross_occ_1", 0, "doc.md", "note id nộte-id"),
          makeAtt("a_cross_occ_2", 1, "doc2.md", "note_id_nộte-id"),
          makeAtt("a_cross_occ_3", 2, "doc3.md", "note-id-\uE000nộte-id"),
        ],
        undefined,
        batchOpts,
      ),
    ).toEqual([]);
    expect(
      findLexicalMatchedAttachments(
        "cafe-api",
        [makeAtt("a_cafe_api", 0, "menu.md", "foo,café-api,bar")],
        undefined,
        batchOpts,
      ),
    ).toEqual([{ id: "a_cafe_api", filename: "menu.md", matchedIn: "caption" }]);

    // (c) `a-b` and `a/b` share SQLite `"a b"` probe yet remain strictly isolated by their own regexes
    expect(
      findLexicalMatchedAttachments(
        "a-b",
        [makeAtt("a_slash_only", 0, "spec.md", "Use route a/b here")],
        undefined,
        batchOpts,
      ),
    ).toEqual([]);
    expect(
      findLexicalMatchedAttachments(
        "a/b",
        [makeAtt("a_dash_only", 0, "spec.md", "Use flag a-b here")],
        undefined,
        batchOpts,
      ),
    ).toEqual([]);
    const sharedProbeRanked = findLexicalMatchedAttachments(
      "a-b a/b",
      [
        makeAtt("a_only_dash", 0, "only-dash.md", "Mentions a-b only"),
        makeAtt("a_both_ids", 1, "both-ids.md", "Mentions both a-b and a/b"),
      ],
      undefined,
      batchOpts,
    );
    expect(sharedProbeRanked.map((m) => m.id)).toEqual([
      "a_both_ids",
      "a_only_dash",
    ]);

    // 4. Zero JS fallback ranking inflation: `note deploy` against 4 attachments with `nộte deploy.md` as 4th ordinal
    const noInflateRanked = findLexicalMatchedAttachments(
      "note deploy",
      [
        makeAtt("a_d0", 0, "deploy-alpha.md", "Routine checklist"),
        makeAtt("a_d1", 1, "deploy-beta.md", "Routine checklist"),
        makeAtt("a_d2", 2, "deploy-gamma.md", "Routine checklist"),
        makeAtt("a_d3_stacked", 3, "nộte deploy.md", "Routine checklist"),
      ],
      3,
      batchOpts,
    );
    expect(noInflateRanked.map((m) => m.id)).toEqual(["a_d0", "a_d1", "a_d2"]);

    // 5. CJK multi-bigram ranking granularity: `发布平台 deploy` ranks 3-bigram `发布平台.md` strictly above 1-bigram `发布.md`
    const cjkRanked = findLexicalMatchedAttachments(
      "发布平台 deploy",
      [
        makeAtt("a_cjk_1bg", 0, "发布.md", "General overview"),
        makeAtt("a_cjk_3bg", 1, "发布平台.md", "General overview"),
      ],
      undefined,
      batchOpts,
    );
    expect(cjkRanked.map((m) => m.id)).toEqual(["a_cjk_3bg", "a_cjk_1bg"]);

    // 6. Real SeaEngine.search end-to-end verification (with SqliteDb.matchFtsTextsBatch wired)
    const writeWithAtts = async (
      title: string,
      body: string,
      atts: Array<{ filename: string; caption: string }>,
    ): Promise<string> => {
      const uploaded: Array<{ uploadId: string; caption: string }> = [];
      for (const a of atts) {
        const uploadId = await uploadAttachmentHttp({
          srvUrl: srv.url,
          token: tok.token,
          filename: a.filename,
          mime: "text/markdown",
          content: "# stage2\n",
        });
        uploaded.push({ uploadId, caption: a.caption });
      }
      const res = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title,
          body,
          about: ["none"],
          attachments: uploaded,
        }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { record: { id: string } }).record.id;
    };

    const recDeployOr = await writeWithAtts(
      "Deploy OR gates",
      "Routine deploy pipeline notes.",
      [{ filename: "OR.md", caption: "Boolean gate" }],
    );
    const recDeployAnd = await writeWithAtts(
      "Deploy AND gates",
      "Routine deploy pipeline notes.",
      [{ filename: "AND.md", caption: "Boolean gate" }],
    );
    const recDeployNot = await writeWithAtts(
      "Deploy NOT gates",
      "Routine deploy pipeline notes.",
      [{ filename: "NOT.md", caption: "Boolean gate" }],
    );
    const recCrossConcept = await writeWithAtts(
      "Cross concept guard",
      "Body explicitly references agent-worker and deploy-bridge.",
      [
        {
          filename: "\uE000agent-worker deploy-bridge-extra.md",
          caption: "Must not attribute",
        },
      ],
    );
    const recCrossOcc = await writeWithAtts(
      "Cross occurrence guard",
      "Body explicitly references note-id.",
      [{ filename: "refs.md", caption: "note id nộte-id" }],
    );
    const recCafeApi = await writeWithAtts(
      "Cafe API spec",
      "Service catalog overview.",
      [{ filename: "catalog.md", caption: "foo,café-api,bar" }],
    );
    const recNoInflate = await writeWithAtts(
      "Deploy ranking parity",
      "Body mentions note and deploy.",
      [
        { filename: "deploy-0.md", caption: "Ordinal zero" },
        { filename: "deploy-1.md", caption: "Ordinal one" },
        { filename: "deploy-2.md", caption: "Ordinal two" },
        { filename: "nộte deploy.md", caption: "Ordinal three stacked" },
      ],
    );
    const recCjkGranular = await writeWithAtts(
      "CJK bigram ranking",
      "Platform deploy guide.",
      [
        { filename: "发布.md", caption: "Partial match" },
        { filename: "发布平台.md", caption: "Full three-bigram match" },
      ],
    );

    const searchOne = async (q: string, id: string) => {
      const res = await srv.engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: q,
        limit: 20,
      });
      const hit = res.items.find((i) => i.id === id);
      expect(hit).toBeDefined();
      return hit!;
    };

    expect((await searchOne("deploy OR", recDeployOr)).matchedAttachments).toEqual([
      expect.objectContaining({ filename: "OR.md", matchedIn: "filename" }),
    ]);
    expect((await searchOne("deploy AND", recDeployAnd)).matchedAttachments).toEqual([
      expect.objectContaining({ filename: "AND.md", matchedIn: "filename" }),
    ]);
    expect((await searchOne("deploy NOT", recDeployNot)).matchedAttachments).toEqual([
      expect.objectContaining({ filename: "NOT.md", matchedIn: "filename" }),
    ]);
    expect(
      (await searchOne("agent-worker deploy-bridge", recCrossConcept))
        .matchedAttachments,
    ).toBeUndefined();
    expect(
      (await searchOne("note-id", recCrossOcc)).matchedAttachments,
    ).toBeUndefined();
    expect(
      (await searchOne("cafe-api", recCafeApi)).matchedAttachments,
    ).toEqual([
      expect.objectContaining({ filename: "catalog.md", matchedIn: "caption" }),
    ]);
    expect(
      (await searchOne("note deploy", recNoInflate)).matchedAttachments!.map(
        (m) => m.filename,
      ),
    ).toEqual(["deploy-0.md", "deploy-1.md", "deploy-2.md"]);
    expect(
      (await searchOne("发布平台 deploy", recCjkGranular)).matchedAttachments!.map(
        (m) => m.filename,
      ),
    ).toEqual(["发布平台.md", "发布.md"]);
  });

  it("Stage-2 Freshness Suite: Strict allowlist framesCouldAffectPreview, direct-attachment parent tracking, independent pending/open evaluation & previewFreshnessGen", async () => {
    const { doc, body, makeEl } = createFakeDom();
    const modalLayer = makeEl("div");
    modalLayer.id = "meru-modal-layer";
    body.appendChild(modalLayer);

    type Deferred<T> = {
      promise: Promise<T>;
      resolve: (v: T) => void;
      reject: (e: unknown) => void;
    };
    const makeDeferred = <T,>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const mdBytes = new TextEncoder().encode("# Stage-2 Live Markdown\n");
    const makeStreamRes = (bytes: Uint8Array) => ({
      ok: true,
      status: 200,
      headers: {
        get: (k: string) =>
          k.toLowerCase() === "content-length" ? String(bytes.byteLength) : null,
      },
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => {
              if (!sent) {
                sent = true;
                return { done: false, value: bytes };
              }
              return { done: true, value: undefined };
            },
            cancel: async () => {},
          };
        },
      },
    });

    let capturedPumpSub: ((snap: Record<string, unknown>) => void) | null = null;
    let ticketImpl: (attId: string) => Promise<unknown> = async () => ({});
    let mockFetchImpl: (url: string, opts?: Record<string, unknown>) => Promise<unknown> =
      async () => makeStreamRes(mdBytes);

    const vmState: Record<string, unknown> = {
      lang: "en",
      navEpoch: 1,
      serverChangeGen: 1,
      previewFreshnessGen: 0,
      pumpStatus: "ws",
      pumpGeneration: 1,
      pumpCursorSeq: 1,
      pumpPulseRefreshSeq: 0,
      pumpResetSeq: 0,
      whoami: { actor: { id: "alice", kind: "human" } },
      actorActivity: { syncDirty: false },
      openEntry: null,
      focusedEntry: null,
      modal: null,
      attachmentPreview: null,
      pendingAttachmentPreview: null,
      attachmentLoadingIds: new Set<string>(),
      attachmentTicketSeq: 0,
      attachmentMarkdownAbort: null,
      attachmentMarkdownFetchSeq: 0,
      focusedRevalGen: 0,
    };

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      document: doc,
      window: {
        location: { origin: "http://127.0.0.1:3800", protocol: "http:" },
        dispatchEvent: () => {},
      },
      Event,
      URL,
      AbortController,
      TextDecoder,
      Uint8Array,
      MAX_MARKDOWN_PREVIEW_BYTES,
      fetch: (url: string, opts?: Record<string, unknown>) =>
        mockFetchImpl(url, opts),
      client: {
        attachments: { ticket: (attId: string) => ticketImpl(attId) },
        pump: {
          subscribe: (fn: (snap: Record<string, unknown>) => void) => {
            capturedPumpSub = fn;
            return () => {};
          },
        },
      },
      st: (k: string) => k,
      formatBytes: (n: number) => `${n} B`,
      iconForAttachment: () => makeEl("svg"),
      activeSearchModalUpdater: null,
      realtimeStatusLabel: (s: string) => s,
      ICONS: new Proxy({}, { get: () => () => makeEl("svg") }),
      makeIconBtn: (icon: FakeEl, label: string, onClick: () => void) => {
        const b = makeEl("button");
        b.title = label;
        b.appendChild(icon);
        b.addEventListener("click", onClick);
        return b;
      },
      clearEl: (el: FakeEl) => {
        while (el.firstChild) el.removeChild(el.firstChild);
      },
      closePopover: () => {},
      showToast: () => {},
      loadMarkdownTools: async () => ({}),
      triggerAttachmentDownload: () => {},
      downloadAttachmentByClick: async () => {},
      renderModalLayer: () => {
        modalLayer.replaceChildren();
        const renderModalFn = vmSandbox.renderModal as () => FakeEl | null;
        const m = renderModalFn();
        if (m) modalLayer.appendChild(m);
      },
      render: () => {},
      advanceNavEpoch: () => {
        vmState.navEpoch = Number(vmState.navEpoch) + 1;
      },
      revalidateOpenEntryOnWsChange: async () => new Promise(() => {}),
      revalidateFocusedEntryOnWsChange: async () => {},
      refreshAll: async () => {},
      studioPulseListPollTick: async () => {},
      requestAnimationFrame: (fn: () => void) => fn(),
    };

    const wsSubBlock = extractBlock(
      DEFAULT_SHELL_JS,
      "client.pump.subscribe((snap) =>",
    );
    vm.runInNewContext(
      [
        extractBlock(DEFAULT_SHELL_JS, "function isSafeAttachmentUrl("),
        extractBlock(DEFAULT_SHELL_JS, "function teardownAttachmentPreviewMedia("),
        extractBlock(DEFAULT_SHELL_JS, "function framesCouldAffectPreview("),
        extractBlock(DEFAULT_SHELL_JS, "function invalidateAttachmentPreview("),
        extractBlock(DEFAULT_SHELL_JS, "function closeAttachmentPreviewIfStale("),
        extractBlock(DEFAULT_SHELL_JS, "async function requestAttachmentTicket("),
        extractBlock(DEFAULT_SHELL_JS, "async function openAttachmentByClick("),
        extractBlock(DEFAULT_SHELL_JS, "function closeModal("),
        extractBlock(DEFAULT_SHELL_JS, "function renderModal("),
        `${wsSubBlock});`,
      ].join("\n\n"),
      vmSandbox,
    );

    const openClick = vmSandbox.openAttachmentByClick as (
      att: Record<string, unknown>,
      entryId: string,
      triggerEl?: FakeEl | null,
      opts?: Record<string, unknown>,
    ) => Promise<void>;
    const closeIfStale = vmSandbox.closeAttachmentPreviewIfStale as (
      entryId?: string | null,
      opts?: Record<string, unknown>,
    ) => void;
    let cursorSeq = 2;
    const emitFrames = (frames: unknown[]) => {
      cursorSeq += 1;
      capturedPumpSub!({
        status: "ws",
        generation: 1,
        cursorSeq,
        resetSeq: 0,
        lastFrames: frames,
        pulseRefreshSeq: 0,
      });
    };

    // 1. Direct attachment view WITH parentEntryId (`rec_p1`): parent WS frame closes modal & invalidates pending ticket; unrelated create preserves it
    vmState.openEntry = {
      id: "att_direct_1",
      parentEntryId: "rec_p1",
      kind: "attachment",
      status: "active",
      redactedAt: null,
      attachments: [{ id: "att_direct_1", filename: "shot.png", mime: "image/png", bytes: 512 }],
    };
    // 1a. Pending ticket on direct attachment invalidated by parent frame (`rec_p1`)
    const pendingDirect1 = makeDeferred<unknown>();
    ticketImpl = () => pendingDirect1.promise;
    const pDirect1 = openClick(
      { id: "att_direct_1", filename: "shot.png", mime: "image/png", bytes: 512 },
      "att_direct_1",
    );
    expect(
      (vmState.pendingAttachmentPreview as { targetIds: string[]; hasResolvedParent: boolean }),
    ).toMatchObject({
      hasResolvedParent: true,
      targetIds: expect.arrayContaining(["att_direct_1", "rec_p1"]),
    });
    emitFrames([{ seq: cursorSeq + 1, entityType: "record", op: "redact", entityId: "rec_p1" }]);
    pendingDirect1.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_direct_1?t=p1",
      mime: "image/png",
      filename: "shot.png",
      bytes: 512,
      previewMode: "image",
    });
    await pDirect1;
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // 1b. Open modal on direct attachment preserved on unrelated `create`, then closed by parent `rec_p1` frame
    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_direct_1?t=p2",
      mime: "image/png",
      filename: "shot.png",
      bytes: 512,
      previewMode: "image",
    });
    await openClick(
      { id: "att_direct_1", filename: "shot.png", mime: "image/png", bytes: 512 },
      "att_direct_1",
    );
    expect(vmState.modal).toBe("attachment-preview");
    emitFrames([{ seq: cursorSeq + 1, entityType: "record", op: "create", entityId: "rec_other" }]);
    expect(vmState.modal).toBe("attachment-preview");
    emitFrames([{ seq: cursorSeq + 1, entityType: "record", op: "create", entityId: "rec_p1" }]);
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // 1c. Direct attachment view MISSING parentEntryId fails closed on ANY frame (even unrelated `record` `create`)
    vmState.openEntry = {
      id: "att_orphan_1",
      parentEntryId: null,
      kind: "attachment",
      status: "active",
      redactedAt: null,
      attachments: [{ id: "att_orphan_1", filename: "shot.png", mime: "image/png", bytes: 512 }],
    };
    const pendingOrphan = makeDeferred<unknown>();
    ticketImpl = () => pendingOrphan.promise;
    const pOrphan = openClick(
      { id: "att_orphan_1", filename: "shot.png", mime: "image/png", bytes: 512 },
      "att_orphan_1",
    );
    expect((vmState.pendingAttachmentPreview as { hasResolvedParent: boolean }).hasResolvedParent).toBe(false);
    emitFrames([{ seq: cursorSeq + 1, entityType: "record", op: "create", entityId: "rec_other" }]);
    pendingOrphan.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_orphan_1?t=o1",
      mime: "image/png",
      filename: "shot.png",
      bytes: 512,
      previewMode: "image",
    });
    await pOrphan;
    expect(vmState.modal).toBeNull();

    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_orphan_1?t=o2",
      mime: "image/png",
      filename: "shot.png",
      bytes: 512,
      previewMode: "image",
    });
    await openClick(
      { id: "att_orphan_1", filename: "shot.png", mime: "image/png", bytes: 512 },
      "att_orphan_1",
    );
    expect(vmState.modal).toBe("attachment-preview");
    emitFrames([{ seq: cursorSeq + 1, entityType: "record", op: "create", entityId: "rec_other" }]);
    expect(vmState.modal).toBeNull();

    // 2. Strict allowlist: mount / realm / supersede / malformed frames invalidate BOTH pending ticket AND open modal
    vmState.openEntry = {
      id: "rec_current",
      status: "active",
      redactedAt: null,
      attachments: [
        { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
        { id: "att_audio_1", filename: "clip.mp3", mime: "audio/mpeg", bytes: 4096 },
        { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
      ],
    };

    const failClosedFrames: Array<{ label: string; frame: unknown }> = [
      { label: "mount unmount_realm", frame: { seq: 101, entityType: "mount", op: "unmount_realm", entityId: "m_1" } },
      { label: "realm archive_realm", frame: { seq: 102, entityType: "realm", op: "archive_realm", entityId: "r_1" } },
      { label: "record supersede", frame: { seq: 103, entityType: "record", op: "supersede", entityId: "rec_new" } },
      { label: "malformed null frame", frame: null },
      { label: "malformed missing op", frame: { seq: 104, entityType: "record", entityId: "rec_other" } },
    ];

    for (const tc of failClosedFrames) {
      // Pending ticket fails closed
      const d = makeDeferred<unknown>();
      ticketImpl = () => d.promise;
      const p = openClick(
        { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
        "rec_current",
      );
      emitFrames([tc.frame]);
      d.resolve({
        url: `http://127.0.0.1:3800/_meru/content/att_img_1?t=${encodeURIComponent(tc.label)}`,
        mime: "image/png",
        filename: "diagram.png",
        bytes: 2048,
        previewMode: "image",
      });
      await p;
      expect(vmState.modal, `pending should reject on ${tc.label}`).toBeNull();

      // Open modal fails closed
      ticketImpl = async () => ({
        url: `http://127.0.0.1:3800/_meru/content/att_img_1?t=open_${encodeURIComponent(tc.label)}`,
        mime: "image/png",
        filename: "diagram.png",
        bytes: 2048,
        previewMode: "image",
      });
      await openClick(
        { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
        "rec_current",
      );
      expect(vmState.modal).toBe("attachment-preview");
      emitFrames([tc.frame]);
      expect(vmState.modal, `open modal should close on ${tc.label}`).toBeNull();
    }

    // 3. Unrelated `record` `create` frame during pending Markdown ticket AND during streaming Markdown fetch AND during open audio/image preview preserves everything; subsequent parent change closes cleanly!
    const pendingMdTicket = makeDeferred<unknown>();
    const pendingMdFetch = makeDeferred<unknown>();
    ticketImpl = () => pendingMdTicket.promise;
    mockFetchImpl = () => pendingMdFetch.promise;

    const pMd = openClick(
      { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: mdBytes.byteLength },
      "rec_current",
    );
    const seqBeforeUnrelated = Number(vmState.attachmentTicketSeq);
    const freshGenBefore = Number(vmState.previewFreshnessGen);
    emitFrames([{ seq: 201, entityType: "record", op: "create", entityId: "rec_other_1" }]);
    expect(Number(vmState.attachmentTicketSeq)).toBe(seqBeforeUnrelated);
    expect(Number(vmState.previewFreshnessGen)).toBe(freshGenBefore);

    pendingMdTicket.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_md_1?t=s2md",
      mime: "text/markdown",
      filename: "spec.md",
      bytes: mdBytes.byteLength,
      previewMode: "markdown",
    });
    await pMd;
    expect(vmState.modal).toBe("attachment-preview");

    // Another unrelated `record` `create` during streaming Markdown fetch MUST NOT abort or discard render
    emitFrames([{ seq: 202, entityType: "record", op: "create", entityId: "rec_other_2" }]);
    expect(vmState.modal).toBe("attachment-preview");
    pendingMdFetch.resolve(makeStreamRes(mdBytes));
    await flushMicrotasks();
    expect(vmState.modal).toBe("attachment-preview");
    expect(modalLayer.querySelector('[data-ui="attachment-preview-markdown"]')).not.toBeNull();

    // Parent change in a mixed batch DOES close the modal immediately
    emitFrames([
      { seq: 203, entityType: "record", op: "create", entityId: "rec_other_3" },
      { seq: 204, entityType: "record", op: "redact", entityId: "rec_current" },
    ]);
    expect(vmState.modal).toBeNull();
    expect(vmState.attachmentPreview).toBeNull();

    // Audio & Image previews also survive unrelated `record` `create` and close on parent change
    for (const media of [
      { id: "att_audio_1", filename: "clip.mp3", mime: "audio/mpeg", bytes: 4096, mode: "audio" },
      { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048, mode: "image" },
    ]) {
      ticketImpl = async () => ({
        url: `http://127.0.0.1:3800/_meru/content/${media.id}?t=media`,
        mime: media.mime,
        filename: media.filename,
        bytes: media.bytes,
        previewMode: media.mode,
      });
      await openClick(media, "rec_current");
      expect(vmState.modal).toBe("attachment-preview");
      emitFrames([{ seq: 210, entityType: "record", op: "create", entityId: "rec_other_media" }]);
      expect(vmState.modal).toBe("attachment-preview");
      emitFrames([{ seq: 211, entityType: "record", op: "redact", entityId: "rec_current" }]);
      expect(vmState.modal).toBeNull();
    }

    // 4. `closeAttachmentPreviewIfStale("rec_other")` MUST NOT bump `attachmentTicketSeq` for a pending ticket on `"rec_current"`
    const pendingProtected = makeDeferred<unknown>();
    ticketImpl = () => pendingProtected.promise;
    const pProtected = openClick(
      { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
      "rec_current",
    );
    const seqWhilePending = Number(vmState.attachmentTicketSeq);
    closeIfStale("rec_other");
    expect(Number(vmState.attachmentTicketSeq)).toBe(seqWhilePending);
    pendingProtected.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_img_1?t=protected",
      mime: "image/png",
      filename: "diagram.png",
      bytes: 2048,
      previewMode: "image",
    });
    await pProtected;
    expect(vmState.modal).toBe("attachment-preview");
    expect((vmState.attachmentPreview as { attachment: { id: string } }).attachment.id).toBe("att_img_1");

    // 5. Independent evaluation: closing an affected open modal on `rec_old` MUST NOT clobber an unaffected pending ticket on `rec_current`
    vmState.modal = "attachment-preview";
    vmState.attachmentPreview = {
      entryId: "rec_old",
      parentEntryId: null,
      targetIds: ["att_old_1", "rec_old"],
      hasResolvedParent: true,
      freshnessGen: Number(vmState.previewFreshnessGen),
      attachment: { id: "att_old_1", filename: "old.png", mime: "image/png", bytes: 128 },
      ticket: { url: "http://127.0.0.1:3800/_meru/content/att_old_1?t=old", previewMode: "image", mime: "image/png", filename: "old.png", bytes: 128 },
    };
    const pendingNew = makeDeferred<unknown>();
    ticketImpl = () => pendingNew.promise;
    const pNew = openClick(
      { id: "att_audio_1", filename: "clip.mp3", mime: "audio/mpeg", bytes: 4096 },
      "rec_current",
    );
    const seqForNew = Number(vmState.attachmentTicketSeq);
    // Frame targeting `rec_old` closes open modal without bumping `attachmentTicketSeq` for `rec_current`!
    emitFrames([{ seq: 300, entityType: "record", op: "create", entityId: "rec_old" }]);
    expect(vmState.modal).toBeNull();
    expect(Number(vmState.attachmentTicketSeq)).toBe(seqForNew);
    pendingNew.resolve({
      url: "http://127.0.0.1:3800/_meru/content/att_audio_1?t=new",
      mime: "audio/mpeg",
      filename: "clip.mp3",
      bytes: 4096,
      previewMode: "audio",
    });
    await pNew;
    expect(vmState.modal).toBe("attachment-preview");
    expect((vmState.attachmentPreview as { attachment: { id: string } }).attachment.id).toBe("att_audio_1");
  });

  it("Stage-2 Snippet Suite: Exact folded UTF-16 offset map for multi-word diacritics, decoys, surrogate pairs, combining marks, NFKC ligatures, kana voicing & windowText({ around })", () => {
    // 1. Exact UTF-16 slice assertions on buildDiacriticFoldMap
    const emojiNfd = "😀 cafe\u0301 noir";
    const emojiMap = buildDiacriticFoldMap(emojiNfd);
    expect(emojiMap.folded).toBe("😀 cafe noir");
    expect(emojiMap.startMap.length).toBe(emojiMap.folded.length);
    expect(emojiMap.endMap.length).toBe(emojiMap.folded.length);

    const cnIdx = emojiMap.folded.indexOf("cafe noir");
    expect(cnIdx).toBeGreaterThan(0);
    expect(
      emojiNfd.slice(
        emojiMap.startMap[cnIdx]!,
        emojiMap.endMap[cnIdx + "cafe noir".length - 1]!,
      ),
    ).toBe("cafe\u0301 noir");

    // Trailing combining mark stays fused with base character
    const cIdx = emojiMap.folded.indexOf("cafe");
    expect(
      emojiNfd.slice(
        emojiMap.startMap[cIdx]!,
        emojiMap.endMap[cIdx + "cafe".length - 1]!,
      ),
    ).toBe("cafe\u0301");

    // NFKC ligature `ﬁle` -> `file` maps back to exact original `ﬁle`
    const ligText = "prefix ﬁle suffix";
    const ligMap = buildDiacriticFoldMap(ligText);
    expect(ligMap.folded).toBe("prefix file suffix");
    const fIdx = ligMap.folded.indexOf("file");
    expect(
      ligText.slice(
        ligMap.startMap[fIdx]!,
        ligMap.endMap[fIdx + "file".length - 1]!,
      ),
    ).toBe("ﬁle");

    // Japanese kana voicing marks (`\u3099`/`\u309A`) preserved intact (`が` != `か`)
    const kanaMap = buildDiacriticFoldMap("が か\u3099 ぱ");
    expect(kanaMap.folded).toBe("が が ぱ");
    expect(kanaMap.folded).not.toContain("か");

    // 2. `cafe.noir` against 720+ char filler + "café noir" WITH early ASCII decoy `"cafe"` alone
    const filler720 = "Long architectural planning background paragraph. ".repeat(16);
    expect(filler720.length).toBeGreaterThan(720);
    const qCafeNoir = parseSearchQuery("cafe.noir");
    const decoyText = `Early cafe mention alone without companion word. ${filler720}Final destination: 😀 café noir roastery.`;

    const snipCafeNoir = buildSnippetWithMeta({
      text: decoyText,
      concepts: qCafeNoir.concepts,
      maxLen: 140,
    });
    expect(snipCafeNoir.snippet).toContain("café noir");
    expect(snipCafeNoir.snippet).not.toContain("Early cafe mention");

    // 3. 2-segment split + NFKC ligature + NFD combining mark anchoring
    const qAlphaFile = parseSearchQuery("alpha file");
    const ligDoc = `Early alpha milestone complete. ${filler720}Tail archival ﬁle verified.`;
    const snipLig = buildSnippetWithMeta({
      text: ligDoc,
      concepts: qAlphaFile.concepts,
      maxLen: 160,
    });
    expect(snipLig.snippet).toContain("alpha");
    expect(snipLig.snippet).toContain("ﬁle");

    const nfdEmojiDoc = `Early cafe decoy alone. ${filler720}Tail stop: 😀 cafe\u0301 noir open late.`;
    const snipEmojiNfd = buildSnippetWithMeta({
      text: nfdEmojiDoc,
      concepts: qCafeNoir.concepts,
      maxLen: 140,
    });
    expect(snipEmojiNfd.snippet).toContain("cafe\u0301 noir");

    // 4. Kana voicing negative control: query `か` must NOT anchor on distant `が`
    const qKa = parseSearchQuery("か");
    const kanaDoc = `START_KANA ${filler720}末尾にがだけがある段落。`;
    const snipKana = buildSnippetWithMeta({
      text: kanaDoc,
      concepts: qKa.concepts,
      maxLen: 140,
    });
    expect(snipKana.snippet).toContain("START_KANA");
    expect(snipKana.snippet).not.toContain("末尾にが");

    // 5. `windowText({ around })` benefits identically (both with aroundConcepts and plain around)
    const winCafeNoir = windowText({
      text: nfdEmojiDoc,
      around: "cafe.noir",
      aroundConcepts: qCafeNoir.concepts,
      limit: 140,
    });
    expect(winCafeNoir.aroundMatched).toBe(true);
    expect(winCafeNoir.slice).toContain("cafe\u0301 noir");

    const winLig = windowText({
      text: ligDoc,
      around: "file",
      limit: 120,
    });
    expect(winLig.aroundMatched).toBe(true);
    expect(winLig.slice).toContain("ﬁle");
  });

  it("Stage-2 R1 Regressions (P1-1, P1-2, P2-1, P2-2, P2-3): malformed WS/long-poll batches & non-string entityId fail-closed, unrelated create survives 503 revalidation, overlapping identifier attribution, plain windowText dotted phrases & canonically equivalent voiced kana", async () => {
    // 1. P1-1a: Transport-level malformed WS (`frames: [null]`, non-array `frames`) and long-poll (`entries: [null]`) emit resetSeq instead of throwing or silently dropping
    const emitted: Array<Record<string, unknown>> = [];
    let wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
    let pollResponses: Array<Record<string, unknown>> = [];
    let pollIdx = 0;

    class MockWs {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        wsHandlers = {};
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        (wsHandlers[type] ??= []).push(fn);
      }
      send() {}
      close() {}
    }

    const clientSandbox: Record<string, unknown> = {
      URL,
      URLSearchParams,
      AbortController,
      WebSocket: MockWs,
      HTMLElement: class {},
      customElements: { get: () => null, define: () => {} },
      setTimeout,
      clearTimeout,
      console,
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:", host: "127.0.0.1:3800" } },
      fetch: async () => {
        const body = pollResponses[pollIdx++] ?? { entries: [], latestSeq: 5, generation: 1 };
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    };
    const clientCode = CLIENT_JS_SOURCE.replace(
      /\bexport\s+(?=(?:class|function|const|let|var)\b)/g,
      "",
    );
    vm.runInNewContext(`${clientCode}\nthis.createMindClient = createMindClient;`, clientSandbox);
    const mc = (clientSandbox.createMindClient as (o: Record<string, unknown>) => {
      pump: { subscribe: (fn: (s: Record<string, unknown>) => void) => () => void; start: (n: number) => void; stop: () => void };
    })({ baseUrl: "http://127.0.0.1:3800" });

    mc.pump.subscribe((snap) => emitted.push({ ...snap }));
    mc.pump.start(1);
    await new Promise((r) => setTimeout(r, 10));
    const triggerMsg = (payload: unknown) => {
      for (const fn of wsHandlers.message ?? []) fn({ data: JSON.stringify(payload) });
    };
    const resetBefore = emitted.reduce((mx, s) => Math.max(mx, Number(s.resetSeq ?? 0)), 0);
    // Malformed [null] frame MUST NOT throw and MUST advance resetSeq
    expect(() => triggerMsg({ type: "frames", generation: 1, frames: [null] })).not.toThrow();
    const resetAfterNull = emitted.reduce((mx, s) => Math.max(mx, Number(s.resetSeq ?? 0)), 0);
    expect(resetAfterNull).toBeGreaterThan(resetBefore);
    // Non-array frames MUST advance resetSeq
    expect(() => triggerMsg({ type: "frames", generation: 1, frames: "bad" })).not.toThrow();
    const resetAfterNonArray = emitted.reduce((mx, s) => Math.max(mx, Number(s.resetSeq ?? 0)), 0);
    expect(resetAfterNonArray).toBeGreaterThan(resetAfterNull);
    // JSON `null`, invalid JSON, and non-finite `seq` (`Infinity` via JSON parse/object) MUST NOT throw and MUST emit fail-closed resetSeq without poisoning cursorSeq
    expect(() => triggerMsg(null)).not.toThrow();
    const resetAfterJsonNull = emitted.reduce((mx, s) => Math.max(mx, Number(s.resetSeq ?? 0)), 0);
    expect(resetAfterJsonNull).toBeGreaterThan(resetAfterNonArray);
    expect(() => {
      for (const fn of wsHandlers.message ?? []) fn({ data: "{invalid-json" });
    }).not.toThrow();
    const resetAfterInvalidJson = emitted.reduce((mx, s) => Math.max(mx, Number(s.resetSeq ?? 0)), 0);
    expect(resetAfterInvalidJson).toBeGreaterThan(resetAfterJsonNull);
    expect(() => {
      for (const fn of wsHandlers.message ?? []) {
        fn({ data: '{"type":"frames","generation":1,"frames":[{"seq":1e309}]}' });
      }
    }).not.toThrow();
    const resetAfterInfSeq = emitted.reduce((mx, s) => Math.max(mx, Number(s.resetSeq ?? 0)), 0);
    expect(resetAfterInfSeq).toBeGreaterThan(resetAfterInvalidJson);
    expect(emitted.every((s) => Number.isFinite(Number(s.cursorSeq ?? 0)))).toBe(true);
    mc.pump.stop();

    // Long-poll malformed [null] entry emits resetSeq live without recursive stop() re-entry
    const lpEmitted: Array<Record<string, unknown>> = [];
    pollResponses = [{ entries: [null], latestSeq: 7, generation: 1 }];
    pollIdx = 0;
    const lpSandbox: Record<string, unknown> = {
      ...clientSandbox,
      WebSocket: undefined,
    };
    vm.runInNewContext(`${clientCode}\nthis.createMindClient = createMindClient;`, lpSandbox);
    const mcLp = (lpSandbox.createMindClient as (o: Record<string, unknown>) => {
      pump: { subscribe: (fn: (s: Record<string, unknown>) => void) => () => void; start: (n: number) => void; stop: () => void };
    })({ baseUrl: "http://127.0.0.1:3800" });
    let lpStopped = false;
    mcLp.pump.subscribe((snap) => {
      lpEmitted.push({ ...snap });
      if (!lpStopped && Number(snap.resetSeq ?? 0) > 0) {
        lpStopped = true;
        queueMicrotask(() => mcLp.pump.stop());
      }
    });
    mcLp.pump.start(1);
    await new Promise((r) => setTimeout(r, 30));
    if (!lpStopped) mcLp.pump.stop();
    expect(lpEmitted.some((s) => Number(s.resetSeq ?? 0) >= 1)).toBe(true);

    // 2. P1-1b & P1-2: Studio VM strict non-string entityId rejection (`17`, `{}`) + unrelated `record/create/rec_other` with HTTP 503 reader does NOT cancel open preview or pending Markdown ticket
    const makeEl = (tag: string): FakeEl => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
      const classes = new Set<string>();
      const el: FakeEl = {
        tagName: tag.toUpperCase(),
        id: "",
        className: "",
        textContent: "",
        title: "",
        disabled: false,
        dataset: {},
        style: {},
        children: [],
        parentNode: null,
        classList: {
          add: (...cs: string[]) => cs.forEach((c) => classes.add(c)),
          remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)),
          toggle: (c: string, f?: boolean) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => { attrs.delete(k); },
        appendChild: (child: FakeEl) => {
          child.parentNode = el;
          el.children.push(child);
          return child;
        },
        removeChild: (child: FakeEl) => {
          const i = el.children.indexOf(child);
          if (i >= 0) el.children.splice(i, 1);
          child.parentNode = null;
          return child;
        },
        get firstChild() { return el.children[0] ?? null; },
        addEventListener: (t: string, fn: (...a: unknown[]) => void) => { (listeners.get(t) ?? listeners.set(t, []).get(t)!).push(fn); },
        querySelector: () => null,
        querySelectorAll: () => [],
      } as unknown as FakeEl;
      return el;
    };
    const modalLayer = makeEl("div");
    modalLayer.id = "meru-modal-layer";
    const vmState: Record<string, unknown> = {
      navEpoch: 1,
      serverChangeGen: 0,
      previewFreshnessGen: 0,
      pumpGeneration: 1,
      pumpCursorSeq: 1,
      pumpResetSeq: 0,
      pumpPulseRefreshSeq: 0,
      pumpStatus: "ws",
      attachmentTicketSeq: 0,
      attachmentMarkdownFetchSeq: 0,
      attachmentMarkdownAbort: null,
      attachmentLoadingIds: new Set<string>(),
      pendingAttachmentPreview: null,
      attachmentPreview: null,
      modal: null,
      openEntry: {
        id: "rec_current",
        status: "active",
        redactedAt: null,
        attachments: [
          { id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 },
          { id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: 64 },
        ],
      },
      focusedEntry: null,
      focusedRevalidateSeq: 0,
      focusedRevalGen: 0,
      focusedSyncedChangeGen: -1,
      focusedSyncedEntryId: null,
      focusedRevalidatingError: null,
      pumpTopologyVersion: null,
      readerRevalidateSeq: 0,
      readerSyncedChangeGen: 0,
      readerSyncedEntryId: "rec_current",
      readerRevalidatingError: null,
      selectedChain: null,
      actorActivity: null,
      whoami: { actorId: "matthew" },
      popover: null,
    };

    let pumpListener: ((s: Record<string, unknown>) => void) | null = null;
    let ticketImpl: (attId: string) => Promise<unknown> = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_img_1?t=ok",
      mime: "image/png",
      filename: "diagram.png",
      bytes: 2048,
      previewMode: "image",
    });
    let showCalls = 0;

    const vmSandbox: Record<string, unknown> = {
      state: vmState,
      MAX_MARKDOWN_PREVIEW_BYTES: 262144,
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:" } },
      document: {
        documentElement: { dataset: { theme: "dark" } },
        body: makeEl("body"),
        createElement: (tag: string) => makeEl(tag),
        querySelector: (sel: string) => (sel === "#meru-modal-layer" ? modalLayer : null),
        querySelectorAll: () => [],
      },
      URL,
      AbortController,
      TextDecoder,
      Uint8Array,
      Set,
      Array,
      CSS: { escape: (s: string) => s },
      ICONS: new Proxy({}, { get: () => () => makeEl("svg") }),
      iconForAttachment: () => makeEl("svg"),
      formatBytes: (n: number) => `${n} B`,
      st: (k: string) => k,
      clearEl: (el: FakeEl) => { el.children = []; el.textContent = ""; },
      makeIconBtn: (_ico: unknown, lbl: string, onClick: () => void) => {
        const b = makeEl("button");
        b.title = lbl;
        b.addEventListener("click", onClick);
        return b;
      },
      isSafeAttachmentUrl: (u: string) => typeof u === "string" && u.startsWith("http://127.0.0.1:3800/"),
      formatAttachmentBytes: (n: number) => `${n} B`,
      closePopover: () => {},
      loadMarkdownTools: async () => ({}),
      triggerAttachmentDownload: () => {},
      downloadAttachmentByClick: async () => {},
      renderModalLayer: () => {
        modalLayer.children = [];
        if (vmState.modal === "attachment-preview" && typeof vmSandbox.renderModal === "function") {
          const m = (vmSandbox.renderModal as () => FakeEl | null)();
          if (m) modalLayer.appendChild(m);
        }
      },
      requestAnimationFrame: (fn: () => void) => fn(),
      showToast: () => {},
      advanceNavEpoch: () => { vmState.navEpoch = Number(vmState.navEpoch) + 1; return vmState.navEpoch; },
      closeReaderToList: () => {},
      entryObjectLinkSignature: () => "",
      entryAttachmentsSignature: () => "",
      render: () => {
        if (vmState.modal === "attachment-preview" && typeof vmSandbox.renderModal === "function") {
          (vmSandbox.renderModal as () => void)();
        } else {
          modalLayer.children = [];
        }
      },
      refreshAll: async () => {},
      studioPulseListPollTick: async () => {},
      realtimeStatusLabel: (s: string) => s,
      closeModal: () => {
        if (typeof vmSandbox.clearAttachmentMarkdownDom === "function") {
          (vmSandbox.clearAttachmentMarkdownDom as () => void)();
        }
        vmState.modal = null;
        vmState.attachmentPreview = null;
        modalLayer.children = [];
      },
      client: {
        attachments: { ticket: (attId: string) => ticketImpl(attId) },
        show: async () => {
          showCalls += 1;
          const err = new Error("Service Unavailable") as Error & { status?: number };
          err.status = 503;
          throw err;
        },
        chain: async () => null,
        pump: { subscribe: (fn: (s: Record<string, unknown>) => void) => { pumpListener = fn; } },
      },
      console,
    };

    const subIdx = DEFAULT_SHELL_JS.indexOf("client.pump.subscribe((snap) => {");
    const subEnd = DEFAULT_SHELL_JS.indexOf("\nconst PULSE_LIST_POLL_MS", subIdx);
    const bundle = [
      extractBlock(DEFAULT_SHELL_JS, "function isSafeAttachmentUrl("),
      extractBlock(DEFAULT_SHELL_JS, "function teardownAttachmentPreviewMedia("),
      extractBlock(DEFAULT_SHELL_JS, "function framesCouldAffectPreview("),
      extractBlock(DEFAULT_SHELL_JS, "function invalidateAttachmentPreview("),
      extractBlock(DEFAULT_SHELL_JS, "function closeAttachmentPreviewIfStale("),
      extractBlock(DEFAULT_SHELL_JS, "async function requestAttachmentTicket("),
      extractBlock(DEFAULT_SHELL_JS, "async function openAttachmentByClick("),
      extractBlock(DEFAULT_SHELL_JS, "async function fetchFlatEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateOpenEntryOnWsChange("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateFocusedEntryOnWsChange("),
      extractBlock(DEFAULT_SHELL_JS, "function renderModal("),
      DEFAULT_SHELL_JS.slice(subIdx, subEnd),
    ].join("\n\n");
    vm.runInNewContext(bundle, vmSandbox);

    const openClick = vmSandbox.openAttachmentByClick as (
      att: Record<string, unknown>,
      entryId: string,
    ) => Promise<void>;
    const framesCheck = vmSandbox.framesCouldAffectPreview as (
      frames: unknown,
      target: unknown,
      isReset?: boolean,
    ) => boolean;

    // Non-string entityId (`17`, `{}`) MUST fail closed (return true)
    const sampleTarget = { hasResolvedParent: true, targetIds: ["att_img_1", "rec_current"] };
    expect(framesCheck([{ seq: 1, entityType: "record", op: "create", entityId: 17 }], sampleTarget, false)).toBe(true);
    expect(framesCheck([{ seq: 2, entityType: "record", op: "create", entityId: {} }], sampleTarget, false)).toBe(true);
    expect(framesCheck([{ seq: 3, entityType: 123, op: "create", entityId: "rec_other" }], sampleTarget, false)).toBe(true);

    // Open image preview on rec_current AND start a pending Markdown ticket on rec_current
    await openClick({ id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 }, "rec_current");
    expect(vmState.modal).toBe("attachment-preview");
    let resolvePendingMd!: (v: unknown) => void;
    const pendingMdPromise = new Promise<unknown>((r) => { resolvePendingMd = r; });
    ticketImpl = () => pendingMdPromise;
    const pPending = openClick({ id: "att_md_1", filename: "spec.md", mime: "text/markdown", bytes: 64 }, "rec_current");
    const seqBefore = Number(vmState.attachmentTicketSeq);
    const freshBefore = Number(vmState.previewFreshnessGen);

    // Deliver unrelated record/create/rec_other; even though client.show would return 503, subscriber MUST skip revalidation on untouched rec_current!
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 5,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 5, entityType: "record", op: "create", entityId: "rec_other" }],
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(showCalls).toBe(0);
    expect(vmState.modal).toBe("attachment-preview");
    expect(Number(vmState.attachmentTicketSeq)).toBe(seqBefore);
    expect(Number(vmState.previewFreshnessGen)).toBe(freshBefore);
    resolvePendingMd({
      url: "http://127.0.0.1:3800/_meru/content/att_md_1?t=ok",
      mime: "text/markdown",
      filename: "spec.md",
      bytes: 64,
      previewMode: "markdown",
    });
    await pPending;

    // 3. P2-1: Overlapping identifier occurrence (`note_-_note` in `\uE000note_-_note_-_note`) attributed cleanly by real HTTP write + search
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meru-s2r1-"));
    const srv = await startMindServer({
      homeDir: tmpDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      quiet: true,
    });
    try {
      const tok = srv.createToken({ actorId: "matthew", actorKind: "human", label: "s2r1" });
      const uploadId = await uploadAttachmentHttp({
        srvUrl: srv.url,
        token: tok.token,
        filename: "overlap.txt",
        mime: "text/plain",
        content: "overlap\n",
      });
      const wRes = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title: "Overlapping identifier test",
          body: "Body context for overlapping identifier test.",
          about: ["none"],
          attachments: [{ uploadId, caption: "\uE000note_-_note_-_note" }],
        }),
      });
      expect(wRes.status).toBe(200);
      const recId = ((await wRes.json()) as { record: { id: string } }).record.id;

      const sRes = await fetch(`${srv.url}/v1/search?query=${encodeURIComponent("note_-_note")}`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(sRes.status).toBe(200);
      const sJson = (await sRes.json()) as {
        items: Array<{ id: string; matchedAttachments?: Array<{ filename: string; matchedIn: string }> }>;
      };
      const hit = sJson.items.find((x) => x.id === recId);
      expect(hit).toBeDefined();
      expect(hit?.matchedAttachments?.map((a) => a.filename)).toContain("overlap.txt");
      expect(hit?.matchedAttachments?.[0]?.matchedIn).toBe("caption");
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4. P2-2: Plain `windowText({ around: "cafe.noir" })` (without aroundConcepts) anchors past early `cafe` decoy
    const filler720 = "Long architectural planning background paragraph. ".repeat(16);
    const plainDotDoc = `Early cafe decoy alone. ${filler720}Tail target: 😀 cafe\u0301 noir\u0301 verified.`;
    const winPlainDot = windowText({
      text: plainDotDoc,
      around: "cafe.noir",
      limit: 140,
    });
    expect(winPlainDot.aroundMatched).toBe(true);
    expect(winPlainDot.slice).toContain("cafe\u0301 noir\u0301");

    // 5. P2-3: Canonically equivalent voiced kana (`か\u3099` for `が`, half-width `ｶﾞ` for `ガ`, and `か` negative control)
    const kanaNfdDoc = `START_MARKER ${filler720}末尾に か\u3099 があります。`;
    const winGaNfd = windowText({
      text: kanaNfdDoc,
      around: "が",
      aroundConcepts: parseSearchQuery("が").concepts,
      limit: 100,
    });
    expect(winGaNfd.aroundMatched).toBe(true);
    expect(winGaNfd.slice).toContain("か\u3099");

    const winKaNeg = windowText({
      text: kanaNfdDoc,
      around: "か",
      aroundConcepts: parseSearchQuery("か").concepts,
      limit: 100,
    });
    expect(winKaNeg.aroundMatched).toBe(false);

    const halfWidthDoc = `START_HW ${filler720}末尾に ｶﾞ があります。`;
    const winHwGa = windowText({
      text: halfWidthDoc,
      around: "ガ",
      aroundConcepts: parseSearchQuery("ガ").concepts,
      limit: 100,
    });
    expect(winHwGa.aroundMatched).toBe(true);
    expect(winHwGa.slice).toContain("ｶﾞ");

    // 6. Stage-2 R2 regressions:
    // 6a. `redact(rec_current)` held pending -> `create(rec_other)` arrives -> pending request fails 503 -> MUST wipe stale reader content and set readerRevalidatingError!
    let rejectHeldShow!: (e: Error) => void;
    let showMode: "held-503" | "ok" = "held-503";
    (vmSandbox.client as { show: () => Promise<unknown> }).show = () => {
      showCalls += 1;
      if (showMode === "held-503") {
        return new Promise((_res, rej) => {
          rejectHeldShow = rej;
        });
      }
      return Promise.resolve({
        refType: "entry",
        entry: {
          kind: "record",
          realmPath: "/",
          record: { id: "rec_focused_1", kind: "finding", status: "active", title: "Recovered Title", redactedAt: null },
        },
        content: "Recovered body",
        attachments: [],
      });
    };
    vmState.openEntry = {
      id: "rec_current",
      title: "Secret Before Redact",
      body: "Sensitive body",
      status: "active",
      redactedAt: null,
      attachments: [{ id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 }],
    };
    vmState.focusedEntry = null;
    vmState.readerSyncedEntryId = "rec_current";
    vmState.readerSyncedChangeGen = Number(vmState.serverChangeGen);
    vmState.readerRevalidatingError = null;
    vmState.pumpTopologyVersion = 1;

    // Deliver redact(rec_current) -> starts held revalidation
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 10,
      topologyVersion: 1,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 10, entityType: "record", op: "redact", entityId: "rec_current" }],
    });
    // While revalidation is still pending, deliver unrelated create(rec_other)
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 11,
      topologyVersion: 1,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 11, entityType: "record", op: "create", entityId: "rec_other_2" }],
    });
    // Now reject the held revalidation with HTTP 503
    const err503 = new Error("Service Unavailable") as Error & { status?: number };
    err503.status = 503;
    rejectHeldShow(err503);
    await new Promise((r) => setTimeout(r, 15));
    expect((vmState.openEntry as { title: string; body: string }).title).toBe("");
    expect((vmState.openEntry as { title: string; body: string }).body).toBe("");
    expect(vmState.readerRevalidatingError).toBeTruthy();

    // 6b. Focused-entry recovery after 503 blanking on the NEXT unrelated frame
    vmState.openEntry = null;
    vmState.focusedEntry = {
      id: "rec_focused_1",
      title: "Initial Focused",
      body: "Initial body",
      status: "active",
      redactedAt: null,
      attachments: [],
    };
    vmState.focusedSyncedEntryId = "rec_focused_1";
    vmState.focusedSyncedChangeGen = Number(vmState.serverChangeGen);
    vmState.focusedRevalidatingError = null;
    showMode = "held-503";
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 12,
      topologyVersion: 1,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 12, entityType: "record", op: "redact", entityId: "rec_focused_1" }],
    });
    rejectHeldShow(err503);
    await new Promise((r) => setTimeout(r, 15));
    expect((vmState.focusedEntry as { title: string }).title).toBe("");
    expect(vmState.focusedRevalidatingError).toBeTruthy();
    // Next unrelated create MUST trigger focused recovery and restore content
    showMode = "ok";
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 13,
      topologyVersion: 1,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 13, entityType: "record", op: "create", entityId: "rec_other_3" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((vmState.focusedEntry as { title: string }).title).toBe("Recovered Title");
    expect(vmState.focusedRevalidatingError).toBeNull();

    // 6c. Topology version change (1 -> 2) with empty lastFrames AND alongside unrelated create MUST close open preview
    vmState.openEntry = {
      id: "rec_topo",
      title: "Topo Entry",
      body: "Body",
      status: "active",
      redactedAt: null,
      attachments: [{ id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 }],
    };
    vmState.readerRevalidatingError = null;
    ticketImpl = async () => ({
      url: "http://127.0.0.1:3800/_meru/content/att_img_1?t=topo1",
      mime: "image/png",
      filename: "diagram.png",
      bytes: 2048,
      previewMode: "image",
    });
    await openClick({ id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 }, "rec_topo");
    expect(vmState.modal).toBe("attachment-preview");
    // Empty frames + topologyVersion 1 -> 2
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 13,
      topologyVersion: 2,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [],
    });
    expect(vmState.modal).toBeNull();

    // Unrelated create + topologyVersion 2 -> 3
    await openClick({ id: "att_img_1", filename: "diagram.png", mime: "image/png", bytes: 2048 }, "rec_topo");
    expect(vmState.modal).toBe("attachment-preview");
    pumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 14,
      topologyVersion: 3,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 14, entityType: "record", op: "create", entityId: "rec_other_4" }],
    });
    expect(vmState.modal).toBeNull();

    // 6d. P2-1: 260 rejected `\uE000a-b` decoys before one valid `a-b` MUST NOT lose attribution
    const manyDecoys = `${"\uE000a-b ".repeat(260)}a-b`;
    const attMany = {
      id: "att_many_decoys",
      orgId: "org_1",
      entryType: "record" as const,
      entryId: "rec_1",
      ordinal: 0,
      filename: "report.txt",
      mime: "text/plain",
      channel: "file" as const,
      bytes: 10,
      sha256: "b".repeat(64),
      storageKey: "k_many",
      companionText: manyDecoys,
      createdBy: "matthew",
      createdAt: "2026-12-09T00:00:00Z",
      redactedAt: null,
    };
    const tmpManyDir = fs.mkdtempSync(path.join(os.tmpdir(), "meru-s2r2-many-"));
    try {
      const engMany = await createMindEngine({ homeDir: tmpManyDir, enableVector: false });
      const hitsMany = findLexicalMatchedAttachments("a-b", [attMany], 3, {
        matchFtsTextsBatch: (exprs, texts) => engMany.db.matchFtsTextsBatch!(exprs, texts),
      });
      expect(hitsMany.map((h) => h.id)).toEqual(["att_many_decoys"]);
      engMany.close();
    } finally {
      fs.rmSync(tmpManyDir, { recursive: true, force: true });
    }

    // 6e. P2-2: Multi-window 2-segment snippet for `alpha beta が` and `alpha beta ガ` on distant decomposed `か\u3099` and half-width `ｶﾞ`
    const twoSegDecomp = `alpha beta start. ${filler720}kana tail か\u3099 verified.`;
    const snipTwoGa = buildSnippetWithMeta({
      text: twoSegDecomp,
      concepts: parseSearchQuery("alpha beta が").concepts,
      maxLen: 140,
    });
    expect(snipTwoGa.snippet).toContain("alpha beta");
    expect(snipTwoGa.snippet).toContain("か\u3099");

    const twoSegHw = `alpha beta start. ${filler720}kana tail ｶﾞ verified.`;
    const snipTwoHwGa = buildSnippetWithMeta({
      text: twoSegHw,
      concepts: parseSearchQuery("alpha beta ガ").concepts,
      maxLen: 140,
    });
    expect(snipTwoHwGa.snippet).toContain("alpha beta");
    expect(snipTwoHwGa.snippet).toContain("ｶﾞ");
  });

  it("Stage-2 R3 Final 4-Item Regressions (P1-1 cursor preservation, P1-2 selectRealm 503 focused recovery, P2-1 WS empty-frame topologyVersion delivery, P2-2 handshakeTimer cleanup on stop)", async () => {
    const clientCode = CLIENT_JS_SOURCE.replace(
      /\bexport\s+(?=(?:class|function|const|let|var)\b)/g,
      "",
    );

    // 1. P1-1 & P2-2: WS unknown/malformed frames preserve cursorSeq === 10, AND stop() clears handshakeTimer without leaving timers or falling back to long-poll
    const scheduled = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
    let nextTimerId = 1;
    let wsHandlers: Record<string, Array<(ev: unknown) => void>> = {};
    class SilentNeverOpenWs {
      static OPEN = 1;
      readyState = 0;
      constructor() {
        wsHandlers = {};
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        (wsHandlers[type] ??= []).push(fn);
      }
      send() {}
      close() {
        // Deliberately emits no close event (matches Stage-2 R3 P2-2 fixture)
      }
    }
    const wsSandbox: Record<string, unknown> = {
      URL,
      URLSearchParams,
      AbortController,
      WebSocket: SilentNeverOpenWs,
      HTMLElement: class {},
      customElements: { get: () => null, define: () => {} },
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        scheduled.set(id, { fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id: number) => {
        const rec = scheduled.get(id);
        if (rec) rec.cleared = true;
      },
      console,
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:", host: "127.0.0.1:3800" } },
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ entries: [], latestSeq: 10, generation: 1 }),
        text: async () => JSON.stringify({ entries: [], latestSeq: 10, generation: 1 }),
      }),
    };
    vm.runInNewContext(`${clientCode}\nthis.createMindClient = createMindClient;`, wsSandbox);
    const mcWs = (wsSandbox.createMindClient as (o: Record<string, unknown>) => {
      pump: {
        getSnapshot: () => Record<string, unknown>;
        subscribe: (fn: (s: Record<string, unknown>) => void) => () => void;
        start: (n: number) => void;
        stop: () => void;
      };
    })({ baseUrl: "http://127.0.0.1:3800" });

    mcWs.pump.start(10);
    expect(mcWs.pump.getSnapshot().cursorSeq).toBe(10);
    const sendWsRaw = (raw: string) => {
      for (const fn of wsHandlers.message ?? []) fn({ data: raw });
    };
    const r0 = Number(mcWs.pump.getSnapshot().resetSeq ?? 0);
    // Unknown WS message with hostile latestSeq MUST NOT overwrite cursorSeq
    sendWsRaw(JSON.stringify({ type: "unknown_future_msg", latestSeq: Number.MAX_SAFE_INTEGER }));
    expect(Number(mcWs.pump.getSnapshot().resetSeq)).toBe(r0 + 1);
    expect(mcWs.pump.getSnapshot().cursorSeq).toBe(10);
    // Malformed frames with hostile latestSeq MUST NOT overwrite cursorSeq
    sendWsRaw(JSON.stringify({ type: "frames", generation: 1, latestSeq: Number.MAX_SAFE_INTEGER, frames: [null] }));
    expect(Number(mcWs.pump.getSnapshot().resetSeq)).toBe(r0 + 2);
    expect(mcWs.pump.getSnapshot().cursorSeq).toBe(10);
    // Reset with invalid negative latestSeq MUST NOT overwrite cursorSeq
    sendWsRaw(JSON.stringify({ type: "reset", generation: 1, latestSeq: -1 }));
    expect(Number(mcWs.pump.getSnapshot().resetSeq)).toBe(r0 + 3);
    expect(mcWs.pump.getSnapshot().cursorSeq).toBe(10);

    // P2-2: Handshake timer must be cleared by stop(), and even a late callback invocation cannot revive long-poll
    const handshakeTimersBeforeStop = Array.from(scheduled.values()).filter((t) => !t.cleared);
    expect(handshakeTimersBeforeStop.length).toBe(1);
    mcWs.pump.stop();
    expect(Array.from(scheduled.values()).filter((t) => !t.cleared).length).toBe(0);
    // Simulate late timer callback after stop()
    const countBeforeLateFire = scheduled.size;
    handshakeTimersBeforeStop[0]!.fn();
    expect(mcWs.pump.getSnapshot().status).toBe("disconnected");
    expect(scheduled.size).toBe(countBeforeLateFire);

    // P1-1 long-poll: malformed [null] with MAX_SAFE_INTEGER, plus empty entries with Infinity / -1 latestSeq MUST preserve cursorSeq === 10 AND bump resetSeq on every single one
    const lpPayloads: Array<Record<string, unknown>> = [
      { entries: [null], latestSeq: Number.MAX_SAFE_INTEGER, generation: 1 },
      { entries: [], latestSeq: Infinity, generation: 1 },
      { entries: [], latestSeq: -1, generation: 1 },
    ];
    let lpCallIdx = 0;
    const lpSnapshots: Array<Record<string, unknown>> = [];
    const lpSandbox: Record<string, unknown> = {
      URL,
      URLSearchParams,
      AbortController,
      WebSocket: undefined,
      HTMLElement: class {},
      customElements: { get: () => null, define: () => {} },
      setTimeout,
      clearTimeout,
      console,
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:", host: "127.0.0.1:3800" } },
      fetch: async () => {
        const idx = lpCallIdx++;
        const body = lpPayloads[idx] ?? { entries: [], latestSeq: 10, generation: 1 };
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    };
    vm.runInNewContext(`${clientCode}\nthis.createMindClient = createMindClient;`, lpSandbox);
    const mcLp = (lpSandbox.createMindClient as (o: Record<string, unknown>) => {
      pump: {
        getSnapshot: () => Record<string, unknown>;
        subscribe: (fn: (s: Record<string, unknown>) => void) => () => void;
        start: (n: number) => void;
        stop: () => void;
      };
    })({ baseUrl: "http://127.0.0.1:3800" });
    let lpDone = false;
    mcLp.pump.subscribe((snap) => {
      lpSnapshots.push({ ...snap });
      if (!lpDone && Number(snap.resetSeq ?? 0) >= 3) {
        lpDone = true;
        queueMicrotask(() => mcLp.pump.stop());
      }
    });
    mcLp.pump.start(10);
    await new Promise((r) => setTimeout(r, 40));
    if (!lpDone) mcLp.pump.stop();
    expect(Number(mcLp.pump.getSnapshot().resetSeq)).toBeGreaterThanOrEqual(3);
    expect(lpSnapshots.every((s) => s.cursorSeq === 10)).toBe(true);

    // 2. P1-2: `selectRealm` background 503 on focused entry MUST set focusedRevalidatingError so subsequent unrelated create recovers it
    let srShowCalls = 0;
    let srShowFail503 = true;
    let srPumpListener: ((s: Record<string, unknown>) => void) | null = null;
    const srState: Record<string, unknown> = {
      activeRealmPath: "/",
      activeTab: "entries",
      navEpoch: 1,
      realmLoadSeq: 0,
      selectRealmSeq: 0,
      bgRefreshSeq: 0,
      foregroundRealmInFlight: 0,
      pulseListSeq: 0,
      serverChangeGen: 2,
      previewFreshnessGen: 0,
      pumpGeneration: 1,
      pumpCursorSeq: 5,
      pumpTopologyVersion: 1,
      pumpResetSeq: 0,
      pumpPulseRefreshSeq: 0,
      pumpStatus: "ws",
      openEntry: null,
      focusedEntry: {
        id: "rec_sr_focus",
        title: "Stale Title Before 503",
        body: "Stale Body",
        snippet: "Stale Snippet",
        status: "active",
        redactedAt: null,
        attachments: [{ id: "att_1", filename: "a.md", mime: "text/markdown", bytes: 10 }],
      },
      focusedEntryId: "rec_sr_focus",
      focusedRevalidateSeq: 0,
      focusedRevalGen: 0,
      focusedSyncedEntryId: "rec_sr_focus",
      focusedSyncedChangeGen: 1, // 1 generation behind serverChangeGen === 2
      focusedRevalidatingError: null,
      readerRevalidateSeq: 0,
      readerSyncedEntryId: null,
      readerSyncedChangeGen: -1,
      readerRevalidatingError: null,
      selectedChain: null,
      selectedObject: null,
      actorActivity: null,
      canvasSearch: { active: false },
      realmEntries: [],
      realmEntriesRevalidating: false,
      unfiledTriageOpen: false,
      brief: null,
      realmObjects: [],
      whoami: { actorId: "matthew", noPulse: true },
      presenceHovered: false,
      popover: null,
      modal: null,
      attachmentPreview: null,
      pendingAttachmentPreview: null,
      attachmentTicketSeq: 0,
      attachmentMarkdownFetchSeq: 0,
      attachmentMarkdownAbort: null,
      attachmentLoadingIds: new Set<string>(),
    };
    const srSandbox: Record<string, unknown> = {
      state: srState,
      document: { querySelector: () => null, querySelectorAll: () => [] },
      CSS: { escape: (s: string) => s },
      Set,
      Array,
      Date,
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      expandAncestorsForPath: () => {},
      teardownStudioReader: () => {},
      cancelActiveTabInkAnim: () => {},
      normalizeTabParam: (t: unknown) => t,
      st: (k: string) => k,
      render: () => {},
      replaceSidebarInPlace: () => {},
      closeAttachmentPreviewIfStale: () => {},
      stripChainAttachmentCounts: (c: unknown) => c,
      entryAttachmentsSignature: (e: { attachments?: unknown[] } | null) =>
        JSON.stringify((e?.attachments ?? []).map((a) => (a as { id?: string }).id)),
      entryObjectLinkSignature: () => "",
      cacheObjectScopesFromBriefAndRealm: () => {},
      loadRealmEntries: async () => ({ ok: true }),
      loadUnfiledEntries: async () => {},
      syncStudioSelfCursor: async () => {},
      applyPulsePayload: () => ({ revokedOrShrank: false }),
      isPresencePaneHovered: () => false,
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      updateContextualPeerViewsInPlace: () => {},
      syncUrlFromState: () => {},
      closeReaderToList: () => {},
      advanceNavEpoch: () => ++(srState.navEpoch as number),
      invalidateAttachmentPreview: () => {},
      refreshAll: async () => {},
      studioPulseListPollTick: async () => {},
      realtimeStatusLabel: (s: string) => s,
      console,
      client: {
        brief: async () => ({ refType: "realm", brief: { realm: { path: "/" }, rules: [], activeDecisions: [], recentMessages: [] } }),
        ls: async () => ({ objects: [], items: [] }),
        pulse: { list: async () => ({ peers: [] }) },
        chain: async () => null,
        show: async () => {
          srShowCalls += 1;
          if (srShowFail503) {
            const err = new Error("Service Unavailable") as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          return {
            refType: "entry",
            entry: {
              kind: "record",
              realmPath: "/",
              record: {
                id: "rec_sr_focus",
                kind: "finding",
                status: "active",
                title: "Recovered From SelectRealm 503",
                redactedAt: null,
              },
            },
            content: "Fresh recovered body",
            attachments: [],
          };
        },
        pump: {
          subscribe: (fn: (s: Record<string, unknown>) => void) => {
            srPumpListener = fn;
          },
        },
      },
    };
    const subIdx = DEFAULT_SHELL_JS.indexOf("client.pump.subscribe((snap) => {");
    const subEnd = DEFAULT_SHELL_JS.indexOf("\nconst PULSE_LIST_POLL_MS", subIdx);
    const srBundle = [
      extractBlock(DEFAULT_SHELL_JS, "function framesCouldAffectPreview("),
      extractBlock(DEFAULT_SHELL_JS, "async function fetchFlatEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectRealm("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateOpenEntryOnWsChange("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateFocusedEntryOnWsChange("),
      DEFAULT_SHELL_JS.slice(subIdx, subEnd),
    ].join("\n\n");
    vm.runInNewContext(srBundle, srSandbox);
    await (srSandbox.selectRealm as (p: string, tab: unknown, o?: Record<string, unknown>) => Promise<void>)("/", null, {
      background: true,
      silent: true,
      skipUrlSync: true,
      skipCursorSync: true,
    });
    expect(srShowCalls).toBe(1);
    expect((srState.focusedEntry as { title: string }).title).toBe("");
    expect((srState.focusedEntry as { attachments: unknown[] }).attachments).toEqual([]);
    expect(srState.focusedRevalidatingError).toBeTruthy();

    // Now make reads succeed and deliver an unrelated create -> focused entry MUST recover automatically
    srShowFail503 = false;
    srPumpListener!({
      status: "ws",
      generation: 1,
      cursorSeq: 6,
      topologyVersion: 1,
      resetSeq: 0,
      pulseRefreshSeq: 0,
      lastFrames: [{ seq: 6, entityType: "record", op: "create", entityId: "rec_other_unrelated" }],
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(srShowCalls).toBe(2);
    expect((srState.focusedEntry as { title: string }).title).toBe("Recovered From SelectRealm 503");
    expect(srState.focusedRevalidatingError).toBeNull();

    // 3. P2-1: `attachPumpWebSocketServer` emits a WS `frames` update when `topologyVersion` advances with 0 visible frames
    const tmpWsDir = fs.mkdtempSync(path.join(os.tmpdir(), "meru-s2r3-ws-topo-"));
    try {
      const eng = await createMindEngine({ homeDir: tmpWsDir, enableVector: false });
      try {
        const { org, rootRealm } = eng.ledger.createOrg({ name: "WsTopoOrg", policy: "tree" });
        const orgId = org.id;
        const adminActor: Actor = { id: "admin_1", kind: "human", name: "Admin", role: "admin" };
        const visRealm = eng.ledger.createRealm({
          orgId,
          parentId: rootRealm.id,
          slug: "visible",
          name: "Visible",
          actor: adminActor,
        });

        const wakeBus = new ChangeWakeBus();
        const fakeHttpServer = new EventEmitter();
        const memberPrincipal = {
          orgId,
          actor: { id: "member_1", kind: "human" as const, name: "Member" },
          boundRealmId: visRealm.id,
          boundSource: "token" as const,
          authKind: "cookie" as const,
        };
        const detachWs = attachPumpWebSocketServer({
          httpServer: fakeHttpServer as unknown as http.Server,
          db: eng.db,
          wakeBus,
          orgId,
          authenticateCookie: () => memberPrincipal,
        });

        const receivedChunks: Buffer[] = [];
        class FakeWsSocket extends EventEmitter {
          destroyed = false;
          writable = true;
          writableLength = 0;
          write(chunk: string | Buffer, cb?: () => void) {
            receivedChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
            if (cb) cb();
            return true;
          }
          end(chunk?: string | Buffer) {
            if (chunk) this.write(chunk);
            this.writable = false;
            return this;
          }
          destroy() {
            this.destroyed = true;
            this.writable = false;
            this.emit("close");
            return this;
          }
        }
        const sock = new FakeWsSocket();
        const wsKey = crypto.randomBytes(16).toString("base64");
        fakeHttpServer.emit(
          "upgrade",
          {
            url: "/v1/ws",
            headers: {
              host: "127.0.0.1:3800",
              origin: "http://127.0.0.1:3800",
              "sec-websocket-key": wsKey,
            },
          },
          sock,
          Buffer.alloc(0),
        );

        const encodeMaskedClientText = (obj: unknown): Buffer => {
          const payload = Buffer.from(JSON.stringify(obj), "utf8");
          const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
          const masked = Buffer.alloc(payload.length);
          for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
          if (payload.length < 126) {
            return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
          }
          const hdr = Buffer.alloc(4);
          hdr[0] = 0x81;
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(payload.length, 2);
          return Buffer.concat([hdr, mask, masked]);
        };

        const parseServerTextFrames = (): Array<Record<string, unknown>> => {
          const all = Buffer.concat(receivedChunks);
          const sep = all.indexOf("\r\n\r\n");
          if (sep < 0) return [];
          let off = sep + 4;
          const out: Array<Record<string, unknown>> = [];
          while (off + 2 <= all.length) {
            const opcode = all[off]! & 0x0f;
            let len = all[off + 1]! & 0x7f;
            off += 2;
            if (len === 126) {
              if (off + 2 > all.length) break;
              len = all.readUInt16BE(off);
              off += 2;
            }
            if (off + len > all.length) break;
            if (opcode === 0x1) {
              out.push(JSON.parse(all.subarray(off, off + len).toString("utf8")) as Record<string, unknown>);
            }
            off += len;
          }
          return out;
        };

        // Send hello -> expect welcome with initial topologyVersion
        sock.emit("data", encodeMaskedClientText({ type: "hello", generation: eng.db.getChangeLogGeneration(), sinceSeq: eng.db.getLatestChangeLogSeq(orgId) }));
        await new Promise((r) => setTimeout(r, 25));
        const framesAfterHello = parseServerTextFrames();
        const welcomeMsg = framesAfterHello.find((m) => m.type === "welcome");
        expect(welcomeMsg).toBeDefined();
        const initialTopoVer = Number(welcomeMsg!.topologyVersion);

        // Create hidden sibling realm (bumps topologyVersion, 0 visible frames for member) and wake org bus
        const hiddenRealm = eng.ledger.createRealm({
          orgId,
          parentId: rootRealm.id,
          slug: "hidden-sibling",
          name: "Hidden Sibling",
          actor: adminActor,
        });
        const newTopoVer = eng.db.getTopologyVersion();
        expect(newTopoVer).toBeGreaterThan(initialTopoVer);
        wakeBus.notifyEvents([{ seq: eng.db.getLatestChangeLogSeq(orgId), orgId, realmId: "__org__" }]);
        await new Promise((r) => setTimeout(r, 25));

        const framesAfterTopo = parseServerTextFrames();
        const topoFrame = framesAfterTopo.find(
          (m) => m.type === "frames" && Number(m.topologyVersion) === newTopoVer,
        );
        expect(hiddenRealm.id).toBeTruthy();
        expect(topoFrame).toBeDefined();
        expect(topoFrame?.frames).toEqual([]);

        detachWs();
        sock.destroy();
      } finally {
        eng.close();
      }
    } finally {
      fs.rmSync(tmpWsDir, { recursive: true, force: true });
    }
  });
});
