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
  type PulseEntry,
  type PulseListResult,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix = "meru-v0817-studio-"): string {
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

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start === -1) {
    throw new Error(`Marker not found: ${marker}`);
  }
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
  if (braceStart === -1) {
    throw new Error(`Opening brace not found for: ${marker}`);
  }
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
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unclosed block for: ${marker}`);
}

interface MiniEl {
  tagName: string;
  className: string;
  type: string;
  title: string;
  value: string;
  maxLength: number;
  autocomplete: string;
  placeholder: string;
  disabled: boolean;
  hidden: boolean;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  childNodes: MiniEl[];
  parentElement: MiniEl | null;
  listeners: Record<string, Array<(ev?: unknown) => unknown>>;
  _text: string;
  textContent: string;
  firstChild: MiniEl | null;
  appendChild: (child: MiniEl) => MiniEl;
  removeChild: (child: MiniEl) => MiniEl;
  remove: () => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (ev: string, fn: (ev?: unknown) => unknown) => void;
  click: () => Promise<void>;
  querySelector: (sel: string) => MiniEl | null;
  querySelectorAll: (sel: string) => MiniEl[];
}

function createMiniDom() {
  const matchesSimpleSelector = (el: MiniEl, sel: string): boolean => {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    const parts = trimmed.split(/\s+/);
    if (parts.length > 1) {
      if (!matchesSimpleSelector(el, parts[parts.length - 1]!)) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        let found = false;
        while (cur) {
          if (matchesSimpleSelector(cur, parts[i]!)) {
            found = true;
            cur = cur.parentElement;
            break;
          }
          cur = cur.parentElement;
        }
        if (!found) return false;
      }
      return true;
    }
    const dataUiMatch = /^\[data-ui="([^"]+)"\]$/.exec(trimmed);
    if (dataUiMatch) return el.dataset.ui === dataUiMatch[1];
    if (trimmed.startsWith(".")) {
      const cls = trimmed.slice(1);
      return el.className.split(/\s+/).includes(cls);
    }
    return el.tagName.toLowerCase() === trimmed.toLowerCase();
  };

  const makeEl = (tag: string): MiniEl => {
    const el: MiniEl = {
      tagName: tag.toUpperCase(),
      className: "",
      type: "",
      title: "",
      value: "",
      maxLength: 0,
      autocomplete: "",
      placeholder: "",
      disabled: false,
      hidden: false,
      style: {},
      dataset: {},
      attrs: {},
      childNodes: [],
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
      get firstChild(): MiniEl | null {
        return this.childNodes[0] ?? null;
      },
      appendChild(child: MiniEl): MiniEl {
        if (child.tagName === "#FRAGMENT") {
          for (const grand of child.childNodes) {
            grand.parentElement = this;
            this.childNodes.push(grand);
          }
          child.childNodes = [];
          return child;
        }
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
      },
      removeChild(child: MiniEl): MiniEl {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentElement = null;
        }
        return child;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.removeChild(this);
        }
      },
      setAttribute(k: string, v: string) {
        this.attrs[k] = String(v);
      },
      getAttribute(k: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null;
      },
      addEventListener(ev: string, fn: (ev?: unknown) => unknown) {
        if (!this.listeners[ev]) this.listeners[ev] = [];
        this.listeners[ev]!.push(fn);
      },
      async click() {
        const handlers = this.listeners.click || [];
        for (const h of handlers) {
          await h({ stopPropagation() {}, preventDefault() {} });
        }
      },
      querySelector(sel: string): MiniEl | null {
        const all = this.querySelectorAll(sel);
        return all[0] ?? null;
      },
      querySelectorAll(sel: string): MiniEl[] {
        const out: MiniEl[] = [];
        const walk = (node: MiniEl) => {
          for (const child of node.childNodes) {
            if (matchesSimpleSelector(child, sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  };

  const body = makeEl("body");
  const doc = {
    body,
    visibilityState: "visible",
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    createDocumentFragment: () => makeEl("#fragment"),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    getElementById: (id: string) => body.querySelectorAll("*").find((x) => x.attrs.id === id) ?? null,
    addEventListener: () => {},
  };
  return { doc, body, makeEl };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe("v0.8.17 — Studio Per-Tab Session Isolation, Honest Cursor vs Trail Display, Live Navigation Sync & Human Stealth Toggle", () => {
  it("1. P1-3 Client SDK generates unique per-document-instance X-Meru-Session-Id in memory (zero sessionStorage inheritance across window.open), handles WS pulse_refresh, and exposes setCursor/endSessionKeepalive/updatePulseVisibility", async () => {
    const clientModuleCode =
      CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "") + "\n;({ createMindClient })";

    // 1A. Even when sessionStorage is pre-populated (simulating window.open opener clone),
    // createMindClient() NEVER reads or writes sessionStorage and issues distinct IDs per instance!
    const store = new Map<string, string>([
      ["meru_studio_tab_session_id", "web-ffffffffffff"],
    ]);
    let sessionStorageReads = 0;
    let sessionStorageWrites = 0;
    let rngSeed = 0xa0;
    const callsA: Array<{ url: string; init: RequestInit }> = [];
    const wsListeners: Record<string, Array<(ev: unknown) => void>> = {};
    const vmA = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      Uint8Array,
      setTimeout,
      clearTimeout,
      WebSocket: class FakeWS {
        static OPEN = 1;
        readyState = 1;
        send() {}
        close() {}
        addEventListener(ev: string, fn: (e: unknown) => void) {
          if (!wsListeners[ev]) wsListeners[ev] = [];
          wsListeners[ev]!.push(fn);
        }
      },
      crypto: {
        getRandomValues: (arr: Uint8Array) => {
          for (let i = 0; i < arr.length; i += 1) arr[i] = (rngSeed + i) & 0xff;
          rngSeed += 16;
          return arr;
        },
      },
      sessionStorage: {
        getItem: (k: string) => {
          sessionStorageReads += 1;
          return store.get(k) ?? null;
        },
        setItem: (k: string, v: string) => {
          sessionStorageWrites += 1;
          store.set(k, v);
        },
      },
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:", host: "127.0.0.1:3800" } },
      fetch: async (url: string, init?: RequestInit) => {
        callsA.push({ url, init: init ?? {} });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, pulseVisibility: "private" }),
        };
      },
    }) as {
      createMindClient: (opts?: Record<string, unknown>) => {
        pump: {
          start: (seq?: number) => void;
          stop: () => void;
          subscribe: (fn: (snap: Record<string, unknown>) => void) => () => void;
        };
        show: (ref: string) => Promise<unknown>;
        pulse: {
          setCursor: (realmRef: string, cursorRef?: string | null, clientHint?: string) => Promise<unknown>;
          setFocus: (focus: string[], note?: string | null, realmRef?: string, clientHint?: string) => Promise<unknown>;
          endSessionKeepalive: () => void;
        };
        profile: {
          updateDisplayName: (name: string | null) => Promise<unknown>;
          updatePulseVisibility: (v: "scoped" | "private") => Promise<{ pulseVisibility: string }>;
        };
      };
    };

    const client1 = vmA.createMindClient({ baseUrl: "http://127.0.0.1:3800" });
    const client2 = vmA.createMindClient({ baseUrl: "http://127.0.0.1:3800" });
    expect(sessionStorageReads).toBe(0);
    expect(sessionStorageWrites).toBe(0);

    await client1.show("rec_123");
    await client2.pulse.setCursor("/acme/sla", "rec_123");
    await client2.pulse.setCursor("/acme/sla", null);
    await client2.pulse.setFocus(["/"], null, "/", "browser");
    await client2.profile.updatePulseVisibility("private");
    client2.pulse.endSessionKeepalive();

    expect(callsA).toHaveLength(6);

    // Client 1 and Client 2 have distinct web-<12 hex> IDs (neither inherits sessionStorage!)
    const sidClient1 = (callsA[0]!.init.headers as Record<string, string>)["X-Meru-Session-Id"];
    const sidClient2 = (callsA[1]!.init.headers as Record<string, string>)["X-Meru-Session-Id"];
    expect(sidClient1).toBe("web-a0a1a2a3a4a5");
    expect(sidClient2).toBe("web-b0b1b2b3b4b5");
    expect(sidClient1).not.toBe(sidClient2);
    expect(sidClient1).not.toBe("web-ffffffffffff");
    expect(sidClient2).not.toBe("web-ffffffffffff");

    // Every apiRequest on client2 shares client2's exact session ID and X-Meru-Client: browser
    for (const call of callsA.slice(1, 5)) {
      const hdrs = call.init.headers as Record<string, string>;
      expect(hdrs["X-Meru-Session-Id"]).toBe("web-b0b1b2b3b4b5");
      expect(hdrs["X-Meru-Client"]).toBe("browser");
      expect(hdrs.Accept).toBe("application/json");
    }

    // setCursor with cursorRef sends strictly { realmRef, clientHint, cursorRef } (zero note/keys/mode/focus)
    const cursorWithRefBody = JSON.parse(String(callsA[1]!.init.body)) as Record<string, unknown>;
    expect(cursorWithRefBody).toEqual({
      realmRef: "/acme/sla",
      cursorRef: "rec_123",
      clientHint: "browser",
    });
    expect("note" in cursorWithRefBody).toBe(false);
    expect("keys" in cursorWithRefBody).toBe(false);
    expect("mode" in cursorWithRefBody).toBe(false);
    expect("focus" in cursorWithRefBody).toBe(false);

    // setCursor with null omits cursorRef completely
    const cursorRealmOnlyBody = JSON.parse(String(callsA[2]!.init.body)) as Record<string, unknown>;
    expect(cursorRealmOnlyBody).toEqual({
      realmRef: "/acme/sla",
      clientHint: "browser",
    });
    expect("cursorRef" in cursorRealmOnlyBody).toBe(false);

    // setFocus remains backward-compatible
    expect(JSON.parse(String(callsA[3]!.init.body))).toEqual({
      focus: ["/"],
      note: null,
      realmRef: "/",
      clientHint: "browser",
    });

    // profile.updatePulseVisibility sends POST /v1/me/profile { pulseVisibility }
    expect(new URL(callsA[4]!.url).pathname).toBe("/v1/me/profile");
    expect(JSON.parse(String(callsA[4]!.init.body))).toEqual({ pulseVisibility: "private" });

    // endSessionKeepalive sends keepalive POST /v1/pulse { event: "session_end" } with client2's own session ID
    expect(callsA[5]!.url).toBe("http://127.0.0.1:3800/v1/pulse");
    expect(callsA[5]!.init.method).toBe("POST");
    expect(callsA[5]!.init.credentials).toBe("same-origin");
    expect((callsA[5]!.init as Record<string, unknown>).keepalive).toBe(true);
    const keepaliveHdrs = callsA[5]!.init.headers as Record<string, string>;
    expect(keepaliveHdrs["Content-Type"]).toBe("application/json");
    expect(keepaliveHdrs["X-Meru-Session-Id"]).toBe("web-b0b1b2b3b4b5");
    expect(keepaliveHdrs["X-Meru-Client"]).toBe("browser");
    expect(JSON.parse(String(callsA[5]!.init.body))).toEqual({ event: "session_end" });

    // 1B. WS pulse_refresh advances pulseRefreshSeq and clears lastFrames without replaying old frames
    const pumpSnapshots: Array<Record<string, unknown>> = [];
    client1.pump.subscribe((s) => pumpSnapshots.push({ ...s }));
    client1.pump.start(0);
    for (const fn of wsListeners.message || []) {
      fn({ data: JSON.stringify({ type: "frames", generation: 1, frames: [{ seq: 5 }] }) });
    }
    expect(pumpSnapshots.at(-1)?.lastFrames).toHaveLength(1);
    for (const fn of wsListeners.message || []) {
      fn({ data: JSON.stringify({ type: "pulse_refresh" }) });
    }
    const refreshSnap = pumpSnapshots.at(-1)!;
    expect(refreshSnap.pulseRefreshSeq).toBe(1);
    expect(refreshSnap.lastFrames).toEqual([]);
    client1.pump.stop();

    // 1C. Missing crypto & throwing sessionStorage still fall back cleanly to Math.random web-<12 hex> ID
    const callsB: Array<{ init: RequestInit }> = [];
    const vmB = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      sessionStorage: {
        getItem: () => {
          throw new Error("SecurityError: private mode");
        },
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      },
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:", host: "127.0.0.1:3800" } },
      fetch: async (_url: string, init?: RequestInit) => {
        callsB.push({ init: init ?? {} });
        return { ok: true, status: 200, text: async () => JSON.stringify({}) };
      },
    }) as {
      createMindClient: (opts?: Record<string, unknown>) => {
        whoami: () => Promise<unknown>;
        pulse: { list: () => Promise<unknown> };
      };
    };

    const fallbackClient = vmB.createMindClient({ baseUrl: "http://127.0.0.1:3800" });
    await fallbackClient.whoami();
    await fallbackClient.pulse.list();
    const sid1 = (callsB[0]!.init.headers as Record<string, string>)["X-Meru-Session-Id"];
    const sid2 = (callsB[1]!.init.headers as Record<string, string>)["X-Meru-Session-Id"];
    expect(sid1).toMatch(/^web-[0-9a-f]{12}$/);
    expect(sid2).toBe(sid1);
  });

  it("2. buildStudioCursorPayload always reports exact child realm + openEntry/selectedObject (never blanks to /, zero note/keys/mode)", () => {
    const bundle = [
      extractBlock(DEFAULT_SHELL_JS, "function buildStudioCursorPayload("),
      "({ buildStudioCursorPayload })",
    ].join("\n\n");

    const state: Record<string, unknown> = {
      whoami: { org: { policy: "tree" }, bound: { realmPath: "/" } },
      activeRealmPath: "/acme/sla",
      openEntry: null,
      selectedObject: null,
    };
    const api = vm.runInNewContext(bundle, { state }) as {
      buildStudioCursorPayload: (preferred?: string) => Record<string, unknown>;
    };

    // Child realm browsing sends actual child realm, cursorRef null
    const realmOnly = api.buildStudioCursorPayload("/acme/sla");
    expect(realmOnly).toEqual({ realmRef: "/acme/sla", cursorRef: null });
    expect(Object.keys(realmOnly).sort()).toEqual(["cursorRef", "realmRef"]);

    // Selected object reports its owning child realm + object ref
    state.selectedObject = { ref: "project:atlas", realmPath: "/acme/platform" };
    expect(api.buildStudioCursorPayload("/")).toEqual({
      realmRef: "/acme/platform",
      cursorRef: "project:atlas",
    });

    // Open entry takes priority over selectedObject and reports entry's realmPath + entry ID
    state.openEntry = { id: "rec_doc_a", realmPath: "/acme/devops" };
    expect(api.buildStudioCursorPayload("/")).toEqual({
      realmRef: "/acme/devops",
      cursorRef: "rec_doc_a",
    });

    // Fallback to activeRealmPath when openEntry.realmPath is missing
    state.openEntry = { id: "rec_doc_b", realmPath: "" };
    expect(api.buildStudioCursorPayload()).toEqual({
      realmRef: "/acme/sla",
      cursorRef: "rec_doc_b",
    });
  });

  it("3. Honest cursor vs trail display: navigate-away never resurrects old trail/keys, cursor.targetRef matches trail item, and Actor Live separates Now (cursor) vs Recent (trail)", async () => {
    const { doc } = createMiniDom();
    const openedEntries: Array<{ id: string; opts: unknown }> = [];
    const selectedObjects: Array<{ ref: string; openInsp: boolean }> = [];
    const selectedRealms: string[] = [];

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      "const OBJECT_TAG_CHIP_RE = /^[a-z][a-z0-9_-]*:[^\\s]+$/i;",
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB ="),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS ="),
      extractBlock(DEFAULT_SHELL_JS, "function shortSessionHandle("),
      extractBlock(DEFAULT_SHELL_JS, "function isBrowserSession("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionClientBucketKey("),
      extractBlock(DEFAULT_SHELL_JS, "function countSessionClientBuckets("),
      extractBlock(DEFAULT_SHELL_JS, "function formatActorLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionClientName("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionDisplayLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function realmDisplayName("),
      extractBlock(DEFAULT_SHELL_JS, "function formatHumanRealmPath("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseActionMeta("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionKind("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRecordKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRawKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseActionDetail("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseItemText("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionActivityText("),
      extractBlock(DEFAULT_SHELL_JS, "function resolveCursorDisplayText("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionCardPrimaryTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionPrimaryText("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionTimestamp("),
      extractBlock(DEFAULT_SHELL_JS, "function formatCompactActionTime("),
      extractBlock(DEFAULT_SHELL_JS, "function isTurnEndedSession("),
      extractBlock(DEFAULT_SHELL_JS, "function isPassiveMemorySession("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionDotTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseAge("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionStateBadge("),
      extractBlock(DEFAULT_SHELL_JS, "function isSameTrailItem("),
      extractBlock(DEFAULT_SHELL_JS, "function buildActorLiveSectionBody("),
      extractBlock(DEFAULT_SHELL_JS, "function buildPopoverTrailList("),
      extractBlock(DEFAULT_SHELL_JS, "function buildPopoverSessionItem("),
      "({ resolveCursorDisplayText, getSessionCardPrimaryTitle, getSessionPrimaryText, getSessionActionKind, buildActorLiveSectionBody, buildPopoverSessionItem })",
    ].join("\n\n");

    const nowIso = new Date().toISOString();
    const state: Record<string, unknown> = {
      lang: "zh-CN",
      activeRealmPath: "/",
      realms: [
        { id: "r_root", path: "/", name: "Workspace" },
        { id: "r_sla", path: "/acme/sla", name: "SLA" },
      ],
    };

    const api = vm.runInNewContext(bundle, {
      state,
      document: doc,
      makeMeruSubLogo: () => doc.createElement("svg"),
      isPulseServerStale: () => false,
      formatStamp: (iso: string) => iso,
      selectRealm: (rp: string) => {
        selectedRealms.push(rp);
      },
      openEntryInCenter: (id: string, opts: unknown) => {
        openedEntries.push({ id, opts });
      },
      selectObjectByRef: (ref: string, openInsp: boolean) => {
        selectedObjects.push({ ref, openInsp });
      },
      closePopover: () => {},
      Date,
    }) as {
      resolveCursorDisplayText: (s: Record<string, unknown>) => string;
      getSessionCardPrimaryTitle: (s: Record<string, unknown>) => string;
      getSessionPrimaryText: (s: Record<string, unknown>, opts?: Record<string, unknown>) => string;
      getSessionActionKind: (s: Record<string, unknown>) => string;
      buildActorLiveSectionBody: (aa: Record<string, unknown>, pulses: Array<Record<string, unknown>>) => MiniEl;
      buildPopoverSessionItem: (s: Record<string, unknown>, opts?: Record<string, unknown>) => MiniEl;
    };

    // Case 3A: Navigated away to /acme/sla (realm-only cursor), stale keys + stale trail[0] read_entry "Doc A"
    const navigatedAwaySession: Record<string, unknown> = {
      sessionId: "ps_tab1",
      actorId: "alice",
      actorDisplayName: "Alice",
      actorKind: "human",
      clientHint: "browser",
      mode: "observing",
      online: true,
      active: true,
      heartbeat: true,
      realmPath: "/",
      cursor: { realmId: "r_sla", realmPath: "/acme/sla", at: nowIso },
      keys: ["project:atlas"],
      note: null,
      trail: [
        {
          realmId: "r_root",
          realmPath: "/",
          at: nowIso,
          kind: "read",
          targetRef: "rec_a",
          summary: 'reading "Doc A"',
          detail: { op: "read_entry", title: "Doc A" },
          keys: [],
        },
      ],
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };

    // ZH: MUST display "正在浏览 /acme/sla" — NOT "Doc A" and NOT "project:atlas"!
    expect(api.resolveCursorDisplayText(navigatedAwaySession)).toBe("正在浏览 /acme/sla");
    expect(api.getSessionCardPrimaryTitle(navigatedAwaySession)).toBe("正在浏览 /acme/sla");
    expect(api.getSessionPrimaryText(navigatedAwaySession)).toBe("正在浏览 /acme/sla");
    expect(api.getSessionActionKind(navigatedAwaySession)).toBe("browser");

    // Popover session card uses cursor realm for primary title AND realm jump button
    const popCard = api.buildPopoverSessionItem(navigatedAwaySession, { showActor: false });
    expect(popCard.querySelector('[data-ui="popover-session-primary"]')?.textContent).toBe("正在浏览 /acme/sla");
    expect(popCard.querySelector(".popover-session-realm")?.title).toBe("/acme/sla");

    // EN check
    state.lang = "en";
    expect(api.getSessionCardPrimaryTitle(navigatedAwaySession)).toBe("Browsing /acme/sla");
    state.lang = "zh-CN";

    // Case 3B: cursor.targetRef === "rec_a" resolves to matching trail item's localized text ("阅读记录：「Doc A」")
    const readingDocASession = {
      ...navigatedAwaySession,
      cursor: { realmId: "r_sla", realmPath: "/acme/sla", at: nowIso, targetRef: "rec_a" },
    };
    expect(api.resolveCursorDisplayText(readingDocASession)).toBe("阅读记录：「Doc A」");
    expect(api.getSessionCardPrimaryTitle(readingDocASession)).toBe("阅读记录：「Doc A」");
    expect(api.getSessionActionKind(readingDocASession)).toBe("read");

    state.lang = "en";
    expect(api.getSessionCardPrimaryTitle(readingDocASession)).toBe('reading "Doc A"');
    state.lang = "zh-CN";

    // Case 3C: cursor.targetRef is an object ref with no matching trail item -> inspecting object text
    const inspectingObjSession = {
      ...navigatedAwaySession,
      cursor: { realmId: "r_sla", realmPath: "/acme/sla", at: nowIso, targetRef: "service:gateway" },
    };
    expect(api.resolveCursorDisplayText(inspectingObjSession)).toBe("查看对象 service:gateway");
    expect(api.getSessionActionKind(inspectingObjSession)).toBe("object");

    // Case 3D: buildActorLiveSectionBody renders separate [data-ui="actor-live-cursor"] ("此刻") and [data-ui="actor-live-trail-row"] ("最近")
    const host1 = doc.createElement("div");
    host1.appendChild(api.buildActorLiveSectionBody({ actorId: "alice" }, [navigatedAwaySession]));
    const realmBtn1 = host1.querySelector('[data-ui="actor-session-realm"]');
    expect(realmBtn1?.textContent).toBe("/acme/sla");
    const cursorRow1 = host1.querySelector('[data-ui="actor-live-cursor"]');
    expect(cursorRow1).not.toBeNull();
    expect(cursorRow1?.tagName).toBe("DIV"); // realm-only cursor is non-button div
    expect(cursorRow1?.textContent).toContain("正在浏览 /acme/sla");
    const trailRows1 = host1.querySelectorAll('[data-ui="actor-live-trail-row"]');
    expect(trailRows1).toHaveLength(1);
    expect(trailRows1[0]?.textContent).toContain("阅读记录：「Doc A」");
    const sublabels1 = host1.querySelectorAll(".actor-live-sublabel").map((el) => el.textContent);
    expect(sublabels1).toEqual(["此刻", "最近"]);

    // Case 3E: clickable cursor when cursor.targetRef is an entry (`rec_a`) or object (`service:gateway`)
    const host2 = doc.createElement("div");
    host2.appendChild(api.buildActorLiveSectionBody({ actorId: "alice" }, [readingDocASession, inspectingObjSession]));
    const cursorRows2 = host2.querySelectorAll('[data-ui="actor-live-cursor"]');
    expect(cursorRows2).toHaveLength(2);
    expect(cursorRows2[0]?.tagName).toBe("BUTTON");
    expect(cursorRows2[1]?.tagName).toBe("BUTTON");
    await cursorRows2[0]!.click();
    await cursorRows2[1]!.click();
    expect(openedEntries).toEqual([{ id: "rec_a", opts: { fromActor: true } }]);
    expect(selectedObjects).toEqual([{ ref: "service:gateway", openInsp: false }]);

    // Case 3F: When cursor === null (working agent without cursor), NEVER render [data-ui="actor-live-cursor"] or promote trail[0] as "Now"!
    const noCursorAgentSession = {
      ...navigatedAwaySession,
      sessionId: "ps_agent",
      actorKind: "agent",
      mode: "working",
      cursor: null,
      note: "Auditing SLA alerts",
    };
    expect(api.getSessionCardPrimaryTitle(noCursorAgentSession)).toBe("Auditing SLA alerts");
    const host3 = doc.createElement("div");
    host3.appendChild(api.buildActorLiveSectionBody({ actorId: "alice" }, [noCursorAgentSession]));
    expect(host3.querySelector('[data-ui="actor-live-cursor"]')).toBeNull();
    expect(host3.querySelectorAll('[data-ui="actor-live-trail-row"]')).toHaveLength(1);
    expect(host3.querySelectorAll(".actor-live-sublabel").map((el) => el.textContent)).toEqual(["最近"]);

    // Clicking session realm button jumps to cursor realm
    await realmBtn1!.click();
    expect(selectedRealms).toEqual(["/acme/sla"]);
  });

  it("4. Real navigation transitions (openEntryInCenter, selectObjectByRef, closeReaderToList, openActorActivityInCenter) sync cursor & pulse list immediately and bypass hover-freeze for self", async () => {
    const { doc } = createMiniDom();

    const bundle = [
      "let selfCursorSyncSeq = 0;",
      "let activeCanvasSearchUpdater = null;",
      "const ACTOR_ACTIVITY_PAGE_SIZE = 20;",
      extractBlock(DEFAULT_SHELL_JS, "function applyPulsePayload("),
      extractBlock(DEFAULT_SHELL_JS, "function buildStudioCursorPayload("),
      extractBlock(DEFAULT_SHELL_JS, "function mergeSelfPulseEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function syncStudioSelfCursor("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef("),
      extractBlock(DEFAULT_SHELL_JS, "async function openEntryInCenter("),
      extractBlock(DEFAULT_SHELL_JS, "function closeReaderToList("),
      extractBlock(DEFAULT_SHELL_JS, "function getActorLivePulses("),
      extractBlock(DEFAULT_SHELL_JS, "async function openActorActivityInCenter("),
      "({ applyPulsePayload, syncStudioSelfCursor, selectObjectByRef, openEntryInCenter, closeReaderToList, openActorActivityInCenter, getActorLivePulses })",
    ].join("\n\n");

    const setCursorCalls: Array<{ realmRef: string; cursorRef: string | null; clientHint: string }> = [];
    let pulseListCallCount = 0;
    let updateActorLiveCount = 0;
    let updatePresenceCount = 0;
    const nowIso = new Date().toISOString();

    let serverSelfPulse: Record<string, unknown> = {
      sessionId: "ps_self_tab",
      actorId: "alice",
      actorKind: "human",
      mode: "observing",
      realmPath: "/acme/sla",
      cursor: { realmId: "r_sla", realmPath: "/acme/sla", at: nowIso },
      online: true,
      active: true,
      heartbeat: true,
      trail: [],
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };

    const state: Record<string, unknown> = {
      whoami: { actor: { id: "alice", kind: "human", displayName: "Alice" } },
      activeRealmPath: "/acme/sla",
      realms: [{ id: "r_sla", path: "/acme/sla", name: "SLA" }],
      navEpoch: 1,
      serverChangeGen: 1,
      pulseSyncedChangeGen: 1,
      pulseListSeq: 0,
      selfPulseSessionId: "ps_self_tab",
      pulses: [serverSelfPulse],
      inFlight: [],
      unkeyedCount: 0,
      pendingPulsePatch: null,
      presenceHovered: false,
      popover: null,
      presenceMode: "people",
      presenceModeInitialized: true,
      presenceModeUserSet: false,
      canvasSearch: { active: false, q: "" },
      openEntry: null,
      selectedObject: null,
      selectedObjectActivePeers: [],
      previousObject: null,
      actorActivity: null,
      focusedEntryId: null,
      focusedEntry: null,
      focusedObjectRef: null,
      selectedChain: null,
      railCliCommand: null,
      readerObjectError: null,
      readerView: "md",
      inspectorOpen: false,
      inspectorPinned: false,
      unfiledTriageOpen: false,
      objectEntries: [],
      objectScopeCache: new Map(),
      objectAliasesCache: new Map(),
      realmSyncedChangeGen: 1,
      realmEntries: [],
    };

    const client = {
      show: async (ref: string) => {
        if (ref === "service:gateway") {
          return {
            refType: "object",
            card: { ref: "service:gateway", realmPath: "/acme/infra", object: { id: "obj_1" } },
            activePeers: [],
          };
        }
        return null;
      },
      pulse: {
        setCursor: async (realmRef: string, cursorRef: string | null, clientHint = "browser") => {
          setCursorCalls.push({ realmRef, cursorRef, clientHint });
          serverSelfPulse = {
            ...serverSelfPulse,
            realmPath: realmRef,
            cursor: {
              realmId: "r_x",
              realmPath: realmRef,
              at: new Date().toISOString(),
              ...(cursorRef ? { targetRef: cursorRef } : {}),
            },
          };
          return { ...serverSelfPulse, sessionTag: null, overlaps: [], unkeyedPeers: 0 };
        },
        list: async () => {
          pulseListCallCount += 1;
          return {
            pulses: [serverSelfPulse],
            inFlight: [],
            unkeyedCount: 1,
          };
        },
      },
    };

    const api = vm.runInNewContext(bundle, {
      state,
      client,
      document: doc,
      window: { innerWidth: 1280 },
      isPresencePaneHovered: () => Boolean(state.presenceHovered),
      recomputePulseFreshness: () => {},
      recomputeLocalPulseFreshness: () => {},
      updateActorLiveSectionInPlace: () => {
        updateActorLiveCount += 1;
      },
      updatePresencePanel: () => {
        updatePresenceCount += 1;
      },
      advanceNavEpoch: () => {
        state.navEpoch = Number(state.navEpoch) + 1;
        return state.navEpoch;
      },
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      loadObjectEntries: async () => ({ ok: true, stale: false }),
      invalidateSearchGeneration: () => {},
      teardownStudioReader: () => {},
      teardownObjectNarrativeMarkdown: () => {},
      revealObjectInSidebar: () => {},
      cacheObjectScopesFromBriefAndRealm: () => {},
      resetObjectStreamSearch: () => {},
      syncUrlFromState: () => {},
      render: () => {},
      renderWithNav: () => {},
      showToast: () => {},
      fetchFlatEntry: async (entryId: string) => ({
        flat: { id: entryId, realmPath: "/acme/devops", title: "Release Note", body: "body" },
        chainRes: null,
      }),
      pickInitialReaderView: () => "md",
      expandAncestorsForPath: () => {},
      closePopover: () => {},
      normalizeActorKey: (id: string) => String(id || "").trim().toLowerCase(),
      comparePulsesByActionTime: () => 0,
      hydrateActorActivityPageInPlace: () => false,
      requestActorActivitySync: async () => true,
      st: (k: string) => k,
      Date,
    }) as {
      applyPulsePayload: (res: Record<string, unknown>, deferIfHovered?: boolean, gen?: number) => void;
      selectObjectByRef: (ref: string, openInsp?: boolean, opts?: Record<string, unknown>) => Promise<boolean>;
      openEntryInCenter: (entryId: string, opts?: Record<string, unknown>) => Promise<void>;
      closeReaderToList: (opts?: Record<string, unknown>) => void;
      openActorActivityInCenter: (actorId: string, opts?: Record<string, unknown>) => Promise<boolean>;
    };

    // 4A. Opening an object immediately triggers setCursor + pulse.list and updates state.pulses self cursor
    await api.selectObjectByRef("service:gateway", false);
    await flushMicrotasks();
    expect(setCursorCalls.at(-1)).toEqual({
      realmRef: "/acme/infra",
      cursorRef: "service:gateway",
      clientHint: "browser",
    });
    expect(((state.pulses as Array<Record<string, unknown>>)[0]!.cursor as Record<string, unknown>).targetRef).toBe("service:gateway");
    expect(pulseListCallCount).toBe(1);

    // 4B. Opening an entry immediately triggers setCursor with entry ID + entry realmPath
    await api.openEntryInCenter("rec_release_1");
    await flushMicrotasks();
    expect(setCursorCalls.at(-1)).toEqual({
      realmRef: "/acme/devops",
      cursorRef: "rec_release_1",
      clientHint: "browser",
    });
    expect(((state.pulses as Array<Record<string, unknown>>)[0]!.cursor as Record<string, unknown>).targetRef).toBe("rec_release_1");
    expect(pulseListCallCount).toBe(2);

    // 4C. Closing reader returns to previousObject (service:gateway) and immediately updates cursor back!
    api.closeReaderToList();
    await flushMicrotasks();
    expect(setCursorCalls.at(-1)).toEqual({
      realmRef: "/acme/infra",
      cursorRef: "service:gateway",
      clientHint: "browser",
    });
    expect(pulseListCallCount).toBe(3);

    // Closing reader when no previousObject clears cursorRef back to activeRealmPath
    state.selectedObject = null;
    state.previousObject = null;
    state.openEntry = { id: "rec_temp", realmPath: "/acme/sla" };
    api.closeReaderToList({ ignorePreviousObject: true });
    await flushMicrotasks();
    expect(setCursorCalls.at(-1)).toEqual({
      realmRef: "/acme/sla",
      cursorRef: null,
      clientHint: "browser",
    });
    expect(pulseListCallCount).toBe(4);

    // 4D. Hover-freeze carve-out for self in applyPulsePayload:
    // While presenceHovered=true, peer updates stay deferred in pendingPulsePatch,
    // BUT self session (matching selfPulseSessionId) updates in state.pulses AND refreshes actor live section!
    state.presenceHovered = true;
    state.actorActivity = { actorId: "alice" };
    const beforeLiveUpdates = updateActorLiveCount;
    const peerPulse = {
      sessionId: "ps_peer_1",
      actorId: "peer-bot",
      realmPath: "/acme/sla",
      cursor: null,
    };
    const updatedSelfFromPoll = {
      ...serverSelfPulse,
      cursor: { realmId: "r_sla", realmPath: "/acme/sla", at: nowIso, targetRef: "rec_fresh_poll" },
    };
    api.applyPulsePayload({ pulses: [updatedSelfFromPoll, peerPulse], inFlight: [], unkeyedCount: 2 }, true, 1);
    // Deferred payload kept for hover release, peer NOT yet merged into state.pulses
    expect(state.pendingPulsePatch).not.toBeNull();
    expect((state.pulses as Array<{ sessionId: string }>).some((p) => p.sessionId === "ps_peer_1")).toBe(false);
    // Self session IS updated immediately despite presenceHovered=true!
    expect(
      ((state.pulses as Array<Record<string, unknown>>).find((p) => p.sessionId === "ps_self_tab")!.cursor as Record<string, unknown>).targetRef,
    ).toBe("rec_fresh_poll");
    expect(updateActorLiveCount).toBeGreaterThan(beforeLiveUpdates);

    // 4E. openActorActivityInCenter immediately flushes pendingPulsePatch AND fires fresh client.pulse.list() even while hovered!
    const listBeforeOpenActor = pulseListCallCount;
    const presenceBeforeOpenActor = updatePresenceCount;
    await api.openActorActivityInCenter("alice");
    await flushMicrotasks();
    expect(state.pendingPulsePatch).toBeNull();
    expect(pulseListCallCount).toBe(listBeforeOpenActor + 1);
    expect(updatePresenceCount).toBeGreaterThan(presenceBeforeOpenActor);
  });

  it("5. Avatar popover renders Private browsing switch ONLY for human (hidden for agent), updates aria-checked & dock stealth badge, and reverts on error", async () => {
    const { doc, body } = createMiniDom();

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB ="),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS ="),
      extractBlock(DEFAULT_SHELL_JS, "function syncDockStealthBadge("),
      extractBlock(DEFAULT_SHELL_JS, "function renderPopover("),
      "({ ICONS, syncDockStealthBadge, renderPopover })",
    ].join("\n\n");

    // Mount dock profile trigger structure matching buildSidebar()
    const profileTrigger = doc.createElement("button");
    profileTrigger.dataset.ui = "profile-trigger";
    const avWrap = doc.createElement("span");
    avWrap.className = "avatar-wrap";
    const avCircle = doc.createElement("span");
    avCircle.className = "avatar-circle";
    avCircle.textContent = "A";
    avWrap.appendChild(avCircle);
    profileTrigger.appendChild(avWrap);
    body.appendChild(profileTrigger);

    const apiCalls: string[] = [];
    const toasts: string[] = [];
    let failNextCall = false;
    let renderPopoverCount = 0;
    let pulseListCalls = 0;

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      whoami: {
        actor: { id: "alice", kind: "human", role: "admin", displayName: "Alice" },
      },
      popover: { kind: "profile" },
      pulseListSeq: 0,
      serverChangeGen: 1,
    };

    const client = {
      profile: {
        updateDisplayName: async (displayName: string | null) => ({ displayName, role: "admin" }),
        updatePulseVisibility: async (pulseVisibility: "scoped" | "private") => {
          apiCalls.push(pulseVisibility);
          if (failNextCall) {
            failNextCall = false;
            throw new Error("network down");
          }
          return { actorId: "alice", displayName: "Alice", role: "admin", pulseVisibility };
        },
      },
      pulse: {
        list: async () => {
          pulseListCalls += 1;
          return { pulses: [], inFlight: [], unkeyedCount: 0 };
        },
      },
      pump: { stop: () => {} },
      logout: async () => {},
    };

    const api = vm.runInNewContext(bundle, {
      state,
      client,
      document: doc,
      makeMeruSubLogo: () => doc.createElement("svg"),
      renderPopoverLayer: () => {
        renderPopoverCount += 1;
      },
      positionPopoverElement: () => {},
      closePopover: () => {},
      teardownStudioReader: () => {},
      applyPulsePayload: () => {},
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      render: () => {},
      showToast: (msg: string) => {
        toasts.push(msg);
      },
    }) as {
      renderPopover: () => MiniEl | null;
      syncDockStealthBadge: () => void;
    };

    // 5A. Human actor sees the switch, initially unchecked ("scoped"), zero dock badge
    const pop1 = api.renderPopover()!;
    const toggle1 = pop1.querySelector('[data-ui="profile-pulse-visibility-toggle"]');
    expect(toggle1).not.toBeNull();
    expect(toggle1?.getAttribute("role")).toBe("switch");
    expect(toggle1?.getAttribute("aria-checked")).toBe("false");
    expect(toggle1?.textContent).toContain("隐身浏览");
    expect(body.querySelector('[data-ui="dock-stealth-badge"]')).toBeNull();

    // 5B. Click to turn ON -> calls updatePulseVisibility("private"), updates state + dock badge + popover + pulse.list
    await toggle1!.click();
    await flushMicrotasks();
    expect(apiCalls).toEqual(["private"]);
    expect((state.whoami as Record<string, unknown>).pulseVisibility).toBe("private");
    expect(renderPopoverCount).toBe(1);
    expect(pulseListCalls).toBe(1);
    const badgeAfterOn = body.querySelector('[data-ui="dock-stealth-badge"]');
    expect(badgeAfterOn).not.toBeNull();
    expect(badgeAfterOn?.querySelector("svg")).not.toBeNull();
    expect(toasts.at(-1)).toBe("已开启隐身浏览");

    // Re-rendered popover reflects aria-checked="true"
    const pop2 = api.renderPopover()!;
    const toggle2 = pop2.querySelector('[data-ui="profile-pulse-visibility-toggle"]')!;
    expect(toggle2.getAttribute("aria-checked")).toBe("true");

    // 5C. Click to turn OFF -> calls updatePulseVisibility("scoped"), unmounts dock badge
    await toggle2.click();
    await flushMicrotasks();
    expect(apiCalls).toEqual(["private", "scoped"]);
    expect((state.whoami as Record<string, unknown>).pulseVisibility).toBeUndefined();
    expect(body.querySelector('[data-ui="dock-stealth-badge"]')).toBeNull();
    expect(toasts.at(-1)).toBe("已关闭隐身浏览");

    // 5D. Error path reverts aria-checked and shows error toast
    const pop3 = api.renderPopover()!;
    const toggle3 = pop3.querySelector('[data-ui="profile-pulse-visibility-toggle"]')!;
    failNextCall = true;
    await toggle3.click();
    await flushMicrotasks();
    expect(toggle3.disabled).toBe(false);
    expect(toggle3.getAttribute("aria-checked")).toBe("false");
    expect((state.whoami as Record<string, unknown>).pulseVisibility).toBeUndefined();
    expect(toasts.at(-1)).toBe("network down");

    // 5E. Agent actor NEVER sees the Private browsing toggle
    state.whoami = { actor: { id: "worker-bot", kind: "agent", role: "member" } };
    const agentPop = api.renderPopover()!;
    expect(agentPop.querySelector('[data-ui="profile-pulse-visibility-toggle"]')).toBeNull();
  });

  it("6. pagehide triggers keepalive session_end (unless noPulse=true), and live HTTP integration verifies per-tab session unification, stealth profile persistence & instant tab teardown", async () => {
    // 6A. Static & hygiene verification on generated bundle + pagehide listener presence
    const { stdout } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(stdout).toContain("in sync");

    const forbiddenSinks = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_JS).not.toMatch(/makeSvg\([^)]*,\s*2\.\d+\s*\)/);
    expect(() => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, ""))).not.toThrow();

    // Verify pagehide wiring in DEFAULT_SHELL_JS
    expect(DEFAULT_SHELL_JS).toContain('window.addEventListener("pagehide"');
    expect(DEFAULT_SHELL_JS).toContain("client.pulse.endSessionKeepalive()");
    for (const cssMarker of [
      ".dock-stealth-badge",
      ".profile-stealth-item",
      ".profile-switch-track",
      ".profile-switch-thumb",
      ".actor-live-cursor-group",
      ".actor-cursor-row",
      ".actor-live-sublabel",
    ]) {
      expect(DEFAULT_SHELL_CSS, `missing CSS marker ${cssMarker}`).toContain(cssMarker);
    }

    // Verify pagehide listener behavior directly via extracted listener snippet
    const pagehideMarker = 'window.addEventListener("pagehide", () => {';
    const pagehideIdx = DEFAULT_SHELL_JS.indexOf(pagehideMarker);
    expect(pagehideIdx).toBeGreaterThan(-1);
    const pagehideSnippet = DEFAULT_SHELL_JS.slice(pagehideIdx, DEFAULT_SHELL_JS.indexOf("});", pagehideIdx) + 3);
    const handlers: Array<() => void> = [];
    let endSessionCalls = 0;
    const phState: { whoami: { noPulse?: boolean } | null } = { whoami: { noPulse: false } };
    vm.runInNewContext(pagehideSnippet, {
      window: { addEventListener: (_ev: string, fn: () => void) => handlers.push(fn) },
      state: phState,
      client: { pulse: { endSessionKeepalive: () => { endSessionCalls += 1; } } },
    });
    expect(handlers).toHaveLength(1);
    handlers[0]!();
    expect(endSessionCalls).toBe(1);
    phState.whoami = { noPulse: true };
    handlers[0]!();
    expect(endSessionCalls).toBe(1); // skipped when noPulse=true
    phState.whoami = null;
    handlers[0]!();
    expect(endSessionCalls).toBe(1); // skipped when signed out

    // 6B. Live HTTP integration against real startMindServer with createMindClient() from CLIENT_JS_SOURCE!
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-live-client-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.createRealm({ parentRef: "/", slug: "sla", name: "SLA", scope: "SLA" });
    const slaTok = await admin.createToken({
      actorId: "sla-bot",
      actorKind: "agent",
      boundRealmRef: "/sla",
      writeScope: "self",
    });
    const slaWriter = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: slaTok.token,
    });
    const slaDoc = await slaWriter.write({
      in: "/sla",
      kind: "finding",
      title: "Latency spike root cause",
      body: "DNS resolver saturation.",
      about: ["none"],
    });

    const cookie = await mintCookieHeader(srv.url, rootTok.token);
    const clientModuleCode =
      CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "") + "\n;({ createMindClient })";

    const spawnTabClient = (tabStorage: Map<string, string>) => {
      const tabVm = vm.runInNewContext(clientModuleCode, {
        URL,
        URLSearchParams,
        AbortController,
        Uint8Array,
        crypto: globalThis.crypto,
        sessionStorage: {
          getItem: (k: string) => tabStorage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            tabStorage.set(k, v);
          },
        },
        HTMLElement: class {},
        customElements: { get: () => true, define: () => {} },
        window: { location: { origin: srv.url, protocol: "http:", host: new URL(srv.url).host } },
        fetch: (url: string, init?: RequestInit) =>
          globalThis.fetch(url, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string> | undefined),
              Cookie: cookie,
              Origin: srv.url,
            },
          }),
      }) as {
        createMindClient: (opts: { baseUrl: string }) => {
          whoami: () => Promise<{ pulseVisibility?: string }>;
          show: (ref: string) => Promise<unknown>;
          pulse: {
            list: () => Promise<PulseListResult>;
            setCursor: (realmRef: string, cursorRef?: string | null) => Promise<PulseEntry>;
            endSessionKeepalive: () => void;
          };
          profile: {
            updatePulseVisibility: (v: "scoped" | "private") => Promise<{ pulseVisibility: string }>;
          };
        };
      };
      return tabVm.createMindClient({ baseUrl: srv.url });
    };

    // Simulate window.open cloning parent's sessionStorage into child tab — both tabs MUST still get distinct IDs!
    const sharedClonedStorage = new Map<string, string>([
      ["meru_studio_tab_session_id", "web-010203040506"],
    ]);
    const tab1 = spawnTabClient(sharedClonedStorage);
    const tab2 = spawnTabClient(new Map(sharedClonedStorage));
    expect(sharedClonedStorage.get("meru_studio_tab_session_id")).toBe("web-010203040506");

    // Tab 1 reads slaDoc via passive GET /v1/show AND explicitly declares cursor via setCursor -> exact same session slot!
    await tab1.show(slaDoc.record.id);
    const tab1Pulse = await tab1.pulse.setCursor("/sla", slaDoc.record.id);
    expect(tab1Pulse.clientHint).toBe("browser");
    expect(tab1Pulse.cursor?.realmPath).toBe("/sla");
    expect(tab1Pulse.cursor?.targetRef).toBe(slaDoc.record.id);
    expect(tab1Pulse.trail.some((t) => t.targetRef === slaDoc.record.id)).toBe(true);

    // Tab 2 (even with cloned sessionStorage) opens root realm independently -> two distinct browser sessions!
    const tab2Pulse = await tab2.pulse.setCursor("/", null);
    expect(tab2Pulse.sessionId).not.toBe(tab1Pulse.sessionId);

    const listBoth = await tab1.pulse.list();
    const aliceSessions = listBoth.pulses.filter((p) => p.actorId === "alice");
    expect(aliceSessions).toHaveLength(2);

    // Human stealth toggle round-trips via /v1/me/profile and persists in /v1/whoami
    const setPriv = await tab1.profile.updatePulseVisibility("private");
    expect(setPriv.pulseVisibility).toBe("private");
    expect((await tab1.whoami()).pulseVisibility).toBe("private");

    const setScoped = await tab1.profile.updatePulseVisibility("scoped");
    expect(setScoped.pulseVisibility).toBe("scoped");
    expect((await tab1.whoami()).pulseVisibility).toBeUndefined();

    // Closing child Tab 2 via endSessionKeepalive removes ONLY Tab 2's session while parent Tab 1 stays alive!
    tab2.pulse.endSessionKeepalive();
    await flushMicrotasks();
    // Poll briefly for async keepalive fetch to settle on loopback
    let afterClose = await tab1.pulse.list();
    for (let i = 0; i < 10 && afterClose.pulses.some((p) => p.sessionId === tab2Pulse.sessionId); i += 1) {
      await flushMicrotasks();
      afterClose = await tab1.pulse.list();
    }
    const remainingIds = afterClose.pulses.map((p) => p.sessionId);
    expect(remainingIds).not.toContain(tab2Pulse.sessionId);
    expect(remainingIds).toContain(tab1Pulse.sessionId);
  });

  it("7. P1-2 Part B: hover-freeze & open popover NEVER hold back stealth removals/redactions, and WS pulseRefreshSeq triggers immediate studioPulseListPollTick without bumping serverChangeGen", async () => {
    const bundle = [
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionTimestamp("),
      extractBlock(DEFAULT_SHELL_JS, "function comparePulsesByActionTime("),
      extractBlock(DEFAULT_SHELL_JS, "function isTurnEndedSession("),
      extractBlock(DEFAULT_SHELL_JS, "function groupPulsesByActor("),
      extractBlock(DEFAULT_SHELL_JS, "function applyPulsePayload("),
      "({ applyPulsePayload, groupPulsesByActor })",
    ].join("\n\n");

    const nowIso = new Date().toISOString();
    const aliceFull = {
      sessionId: "ps_alice",
      actorId: "alice",
      actorKind: "human",
      clientHint: "browser",
      mode: "working",
      realmPath: "/eng",
      cursor: { realmId: "r_eng", realmPath: "/eng", at: nowIso, targetRef: "rec_secret_read" },
      online: true,
      active: true,
      heartbeat: true,
      keys: ["service:auth"],
      note: null,
      trail: [
        { realmId: "r_eng", realmPath: "/eng", at: nowIso, kind: "read", targetRef: "rec_secret_read", summary: 'reading "Private Doc"', keys: [] },
        { realmId: "r_eng", realmPath: "/eng", at: nowIso, kind: "write", targetRef: "rec_write_1", summary: 'wrote finding "Fix"', keys: ["service:auth"] },
      ],
      lastWrite: { realmId: "r_eng", realmPath: "/eng", at: nowIso, kind: "write", targetRef: "rec_write_1", summary: 'wrote finding "Fix"', keys: ["service:auth"] },
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };
    const bobPeer = {
      sessionId: "ps_bob",
      actorId: "bob",
      actorKind: "agent",
      clientHint: "codex",
      mode: "observing",
      realmPath: "/eng",
      cursor: { realmId: "r_eng", realmPath: "/eng", at: nowIso },
      online: true,
      active: true,
      heartbeat: true,
      keys: [],
      note: null,
      trail: [],
      lastWrite: null,
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };

    const state: Record<string, unknown> = {
      pulses: [aliceFull, bobPeer],
      inFlight: [{ key: "service:auth", label: "service:auth", participants: [aliceFull] }],
      unkeyedCount: 1,
      pendingPulsePatch: null,
      presenceHovered: true,
      popover: {
        kind: "member-card",
        singleSession: true,
        pulse: aliceFull,
        group: { actorId: "alice", actorKind: "human", online: true, active: true, sessions: [aliceFull] },
      },
      selfPulseSessionId: null,
      presenceMode: "people",
      presenceModeInitialized: true,
      presenceModeUserSet: false,
      serverChangeGen: 1,
      pulseSyncedChangeGen: 1,
    };

    let updatePresenceCount = 0;
    let updateActorLiveCount = 0;
    let renderPopoverCount = 0;
    let closePopoverCount = 0;

    const api = vm.runInNewContext(bundle, {
      state,
      isPresencePaneHovered: () => Boolean(state.presenceHovered),
      recomputePulseFreshness: () => {},
      recomputeLocalPulseFreshness: () => {},
      updatePresencePanel: () => {
        updatePresenceCount += 1;
      },
      updateActorLiveSectionInPlace: () => {
        updateActorLiveCount += 1;
      },
      renderPopoverLayer: () => {
        renderPopoverCount += 1;
      },
      closePopover: () => {
        closePopoverCount += 1;
        state.popover = null;
      },
      Date,
    }) as {
      applyPulsePayload: (res: Record<string, unknown>, deferIfHovered?: boolean, gen?: number) => { deferred: boolean; revokedOrShrank: boolean };
    };

    // 7A. Alice switches to private (write remains, cursor/read trail/online stripped) while peer is hovered + inspecting Alice's member-card!
    // Additive peer charlie arrives in the same payload -> charlie stays deferred, Alice shrinks IMMEDIATELY!
    const aliceRedacted = {
      ...aliceFull,
      cursor: null,
      online: false,
      heartbeat: false,
      trail: [aliceFull.trail[1]!],
    };
    const charlieAdditive = {
      ...bobPeer,
      sessionId: "ps_charlie",
      actorId: "charlie",
    };

    const resShrink = api.applyPulsePayload(
      {
        pulses: [charlieAdditive, aliceRedacted, bobPeer],
        inFlight: [{ key: "service:auth", label: "service:auth", participants: [aliceRedacted] }],
        unkeyedCount: 2,
      },
      true,
      1,
    );
    expect(resShrink).toEqual({ deferred: true, revokedOrShrank: true });
    // Order preserved, additive charlie NOT injected yet, Alice redacted immediately in state.pulses & popover!
    expect((state.pulses as Array<{ sessionId: string }>).map((p) => p.sessionId)).toEqual(["ps_alice", "ps_bob"]);
    const updatedAlice = (state.pulses as Array<Record<string, unknown>>)[0]!;
    expect(updatedAlice.cursor).toBeNull();
    expect(updatedAlice.online).toBe(false);
    expect(updatedAlice.trail).toHaveLength(1);
    expect(JSON.stringify(state.pulses)).not.toContain("Private Doc");
    expect(((state.popover as Record<string, unknown>).pulse as Record<string, unknown>).cursor).toBeNull();
    expect(updatePresenceCount).toBe(1);
    expect(renderPopoverCount).toBe(1);
    expect(updateActorLiveCount).toBe(1);
    expect(closePopoverCount).toBe(0);
    expect(state.pendingPulsePatch).not.toBeNull();

    // 7B. Alice disappears completely (e.g. went private with no writes / session ended) while hovered + popover open -> IMMEDIATELY dropped & popover closed!
    const resDrop = api.applyPulsePayload(
      {
        pulses: [charlieAdditive, bobPeer],
        inFlight: [],
        unkeyedCount: 2,
      },
      true,
      1,
    );
    expect(resDrop).toEqual({ deferred: true, revokedOrShrank: true });
    expect((state.pulses as Array<{ sessionId: string }>).map((p) => p.sessionId)).toEqual(["ps_bob"]);
    expect(state.inFlight).toEqual([]);
    expect(closePopoverCount).toBe(1);
    expect(state.popover).toBeNull();
    expect(updatePresenceCount).toBe(2);

    // 7C. Verify client.pump.subscribe handler invokes studioPulseListPollTick on pulseRefreshSeq advance without incrementing serverChangeGen
    const subSnippet = extractBlock(DEFAULT_SHELL_JS, "client.pump.subscribe((snap) =>") + ");";
    let capturedSub: ((snap: Record<string, unknown>) => void) | null = null;
    let pollTicks = 0;
    let refreshCalls = 0;
    const subState: Record<string, unknown> = {
      pumpStatus: "ws",
      pumpGeneration: 1,
      pumpCursorSeq: 5,
      pumpPulseRefreshSeq: 0,
      serverChangeGen: 3,
      whoami: { actor: { id: "bob" } },
      actorActivity: null,
      openEntry: null,
    };
    vm.runInNewContext(subSnippet, {
      client: { pump: { subscribe: (fn: (snap: Record<string, unknown>) => void) => { capturedSub = fn; } } },
      state: subState,
      document: { querySelector: () => null },
      st: (k: string) => k,
      realtimeStatusLabel: (s: string) => s,
      render: () => {},
      advanceNavEpoch: () => {},
      revalidateOpenEntryOnWsChange: async () => {},
      refreshAll: async () => { refreshCalls += 1; },
      studioPulseListPollTick: async () => { pollTicks += 1; },
    });
    expect(capturedSub).not.toBeNull();
    capturedSub!({ status: "ws", generation: 1, cursorSeq: 5, lastFrames: [], pulseRefreshSeq: 1 });
    expect(pollTicks).toBe(1);
    expect(refreshCalls).toBe(0);
    expect(subState.serverChangeGen).toBe(3);
  });

  it("8. P1-4: popstate (Browser Back / Forward) synchronizes cursor cleanly across object exit, object re-entry, and reader exit without duplicate POSTs", async () => {
    const bundle = [
      "let selfCursorSyncSeq = 0;",
      "let activeCanvasSearchUpdater = null;",
      "const ACTOR_ACTIVITY_PAGE_SIZE = 20;",
      extractBlock(DEFAULT_SHELL_JS, "function buildStudioCursorPayload("),
      extractBlock(DEFAULT_SHELL_JS, "function mergeSelfPulseEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function syncStudioSelfCursor("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef("),
      extractBlock(DEFAULT_SHELL_JS, "function closeReaderToList("),
      extractBlock(DEFAULT_SHELL_JS, "async function applyUrlStateFromLocation("),
      "({ applyUrlStateFromLocation })",
    ].join("\n\n");

    const setCursorCalls: Array<{ realmRef: string; cursorRef: string | null }> = [];
    let currentParsedUrl: Record<string, unknown> = {
      realmPath: "/acme/sla",
      tab: "entries",
      entryId: null,
      objectRef: null,
      actorId: null,
      searchQuery: "",
    };

    const state: Record<string, unknown> = {
      whoami: { actor: { id: "alice", kind: "human" } },
      activeRealmPath: "/acme/sla",
      activeTab: "entries",
      unfiledTriageOpen: false,
      realms: [{ id: "r_sla", path: "/acme/sla", name: "SLA" }],
      navEpoch: 1,
      serverChangeGen: 1,
      pulseSyncedChangeGen: 1,
      pulseListSeq: 0,
      selfPulseSessionId: "ps_tab",
      pulses: [],
      inFlight: [],
      unkeyedCount: 0,
      pendingPulsePatch: null,
      presenceHovered: false,
      popover: null,
      canvasSearch: { active: false, q: "" },
      openEntry: null,
      selectedObject: { ref: "service:gateway", realmPath: "/acme/infra" },
      selectedObjectActivePeers: [],
      previousObject: null,
      focusedObjectRef: "service:gateway",
      actorActivity: null,
      inspectorOpen: false,
      inspectorPinned: false,
      objectEntries: [],
      objectScopeCache: new Map(),
      objectAliasesCache: new Map(),
      realmSyncedChangeGen: 1,
      realmEntries: [],
    };

    const client = {
      show: async (ref: string) => ({
        refType: "object",
        card: { ref, realmPath: "/acme/infra", object: { id: "obj_gw" } },
        activePeers: [],
      }),
      pulse: {
        setCursor: async (realmRef: string, cursorRef: string | null) => {
          setCursorCalls.push({ realmRef, cursorRef });
          return { sessionId: "ps_tab", realmPath: realmRef, cursor: { realmPath: realmRef, ...(cursorRef ? { targetRef: cursorRef } : {}) } };
        },
        list: async () => ({ pulses: [], inFlight: [], unkeyedCount: 0 }),
      },
    };

    const api = vm.runInNewContext(bundle, {
      state,
      client,
      window: { innerWidth: 1280 },
      parseUrlState: () => currentParsedUrl,
      hydrateCanvasSearchFromUrl: () => false,
      selectRealm: async () => {},
      openEntryInCenter: async () => {},
      openActorActivityInCenter: async () => {},
      closeActorActivityView: () => {},
      advanceNavEpoch: () => {
        state.navEpoch = Number(state.navEpoch) + 1;
        return state.navEpoch;
      },
      teardownObjectNarrativeMarkdown: () => {},
      teardownStudioReader: () => {},
      prepareUnderlyingSurfaceRevalidationIfStale: () => null,
      render: () => {},
      renderWithNav: () => {},
      syncUrlFromState: () => {},
      startWorkspaceNavProgress: () => 1,
      stopWorkspaceNavProgress: () => {},
      loadObjectEntries: async () => ({ ok: true, stale: false }),
      invalidateSearchGeneration: () => {},
      revealObjectInSidebar: () => {},
      cacheObjectScopesFromBriefAndRealm: () => {},
      resetObjectStreamSearch: () => {},
      showToast: () => {},
      applyPulsePayload: () => {},
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      recomputeLocalPulseFreshness: () => {},
      isPresencePaneHovered: () => false,
      normalizeActorKey: (s: string) => String(s || "").toLowerCase(),
      st: (k: string) => k,
      Date,
    }) as {
      applyUrlStateFromLocation: () => Promise<void>;
    };

    // 8A. Browser Back from object page (?object=service:gateway) -> realm list (/acme/sla)
    await api.applyUrlStateFromLocation();
    await flushMicrotasks();
    expect(state.selectedObject).toBeNull();
    expect(setCursorCalls).toEqual([{ realmRef: "/acme/sla", cursorRef: null }]);

    // 8B. Browser Forward back to object page (?object=service:gateway) -> EXACTLY ONE cursor sync!
    currentParsedUrl = { ...currentParsedUrl, objectRef: "service:gateway" };
    await api.applyUrlStateFromLocation();
    await flushMicrotasks();
    expect((state.selectedObject as Record<string, unknown>)?.ref).toBe("service:gateway");
    expect(setCursorCalls).toEqual([
      { realmRef: "/acme/sla", cursorRef: null },
      { realmRef: "/acme/infra", cursorRef: "service:gateway" },
    ]);

    // 8C. Browser Back from open entry reader to realm list -> EXACTLY ONE cursor sync!
    state.selectedObject = null;
    state.openEntry = { id: "rec_1", realmPath: "/acme/sla" };
    currentParsedUrl = { ...currentParsedUrl, objectRef: null, entryId: null };
    await api.applyUrlStateFromLocation();
    await flushMicrotasks();
    expect(state.openEntry).toBeNull();
    expect(setCursorCalls).toEqual([
      { realmRef: "/acme/sla", cursorRef: null },
      { realmRef: "/acme/infra", cursorRef: "service:gateway" },
      { realmRef: "/acme/sla", cursorRef: null },
    ]);
  });

  it("9. P1-5: browser session ALWAYS displays live cursor as primary title even after an in-tab write switches mode to 'working'", () => {
    const bundle = [
      "const OBJECT_TAG_CHIP_RE = /^[a-z][a-z0-9_-]*:[^\\s]+$/i;",
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB ="),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function isBrowserSession("),
      extractBlock(DEFAULT_SHELL_JS, "function formatActorLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionClientName("),
      extractBlock(DEFAULT_SHELL_JS, "function realmDisplayName("),
      extractBlock(DEFAULT_SHELL_JS, "function formatHumanRealmPath("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionKind("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRecordKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRawKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseActionDetail("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseItemText("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionActivityText("),
      extractBlock(DEFAULT_SHELL_JS, "function resolveCursorDisplayText("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionCardPrimaryTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionPrimaryText("),
      "({ getSessionCardPrimaryTitle, getSessionPrimaryText, getSessionActionKind })",
    ].join("\n\n");

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      realms: [
        { id: "r_root", path: "/", name: "Workspace" },
        { id: "r_sla", path: "/acme/sla", name: "SLA" },
      ],
    };
    const api = vm.runInNewContext(bundle, { state }) as {
      getSessionCardPrimaryTitle: (s: Record<string, unknown>) => string;
      getSessionPrimaryText: (s: Record<string, unknown>) => string;
      getSessionActionKind: (s: Record<string, unknown>) => string;
    };

    const nowIso = new Date().toISOString();
    // Browser tab wrote on service:qa-gateway (so mode="working" & keys=["service:qa-gateway"]),
    // then navigated away to /acme/sla (realm-only cursor).
    const browserAfterWrite: Record<string, unknown> = {
      sessionId: "ps_web_write",
      actorId: "alice",
      actorKind: "human",
      clientHint: "browser",
      mode: "working",
      online: true,
      active: true,
      heartbeat: true,
      realmPath: "/acme/sla",
      cursor: { realmId: "r_sla", realmPath: "/acme/sla", at: nowIso },
      keys: ["service:qa-gateway"],
      note: null,
      trail: [
        {
          realmId: "r_eng",
          realmPath: "/eng",
          at: nowIso,
          kind: "write",
          targetRef: "rec_w1",
          summary: 'wrote finding "QA Gateway check"',
          detail: { op: "write_entry", recordKind: "finding", title: "QA Gateway check" },
          keys: ["service:qa-gateway"],
        },
      ],
      lastWrite: {
        realmId: "r_eng",
        realmPath: "/eng",
        at: nowIso,
        kind: "write",
        targetRef: "rec_w1",
        summary: 'wrote finding "QA Gateway check"',
        detail: { op: "write_entry", recordKind: "finding", title: "QA Gateway check" },
        keys: ["service:qa-gateway"],
      },
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };

    expect(api.getSessionCardPrimaryTitle(browserAfterWrite)).toBe("正在浏览 /acme/sla");
    expect(api.getSessionPrimaryText(browserAfterWrite)).toBe("正在浏览 /acme/sla");
    expect(api.getSessionActionKind(browserAfterWrite)).toBe("browser");

    state.lang = "en";
    expect(api.getSessionCardPrimaryTitle(browserAfterWrite)).toBe("Browsing /acme/sla");
    state.lang = "zh-CN";

    // Non-browser working agent keeps its work key as primary title (zero regression for CLI/MCP agents)
    const workingAgent = {
      ...browserAfterWrite,
      sessionId: "ps_codex_write",
      actorKind: "agent",
      clientHint: "codex",
    };
    expect(api.getSessionCardPrimaryTitle(workingAgent)).toBe("service:qa-gateway");
    expect(api.getSessionPrimaryText(workingAgent)).toBe("service:qa-gateway");
    expect(api.getSessionActionKind(workingAgent)).toBe("write");
  });

  it("10. R2 P1-2: pulse_refresh / applyPulsePayload immediately clears newly-private peer from Realm 'Active here', Inspector Mode 2/3 'Active Peers', and Object active peers (both unhovered and hovered)", async () => {
    const { doc: document, body: root } = createMiniDom();

    const bundle = [
      "const OBJECT_TAG_CHIP_RE = /^[a-z][a-z0-9_-]*:[^\\s]+$/i;",
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB ="),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "function makeSvg("),
      extractBlock(DEFAULT_SHELL_JS, "const ICONS ="),
      extractBlock(DEFAULT_SHELL_JS, "function clearEl("),
      extractBlock(DEFAULT_SHELL_JS, "function fmtNum("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseAge("),
      extractBlock(DEFAULT_SHELL_JS, "function shortSessionHandle("),
      extractBlock(DEFAULT_SHELL_JS, "function isBrowserSession("),
      extractBlock(DEFAULT_SHELL_JS, "function formatActorLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatSessionClientName("),
      extractBlock(DEFAULT_SHELL_JS, "function realmDisplayName("),
      extractBlock(DEFAULT_SHELL_JS, "function formatHumanRealmPath("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionKind("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRecordKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseRawKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function formatPulseActionDetail("),
      extractBlock(DEFAULT_SHELL_JS, "function pulseItemText("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionActivityText("),
      extractBlock(DEFAULT_SHELL_JS, "function resolveCursorDisplayText("),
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
      extractBlock(DEFAULT_SHELL_JS, "function groupPulsesByActor("),
      extractBlock(DEFAULT_SHELL_JS, "function isPulseServerStale("),
      extractBlock(DEFAULT_SHELL_JS, "function peerMatchesObjectCard("),
      extractBlock(DEFAULT_SHELL_JS, "function reconcileSelectedObjectActivePeers("),
      extractBlock(DEFAULT_SHELL_JS, "function getObjectActivePeers("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectSignalBarEl("),
      extractBlock(DEFAULT_SHELL_JS, "function buildObjectPeersPanelEl("),
      extractBlock(DEFAULT_SHELL_JS, "function buildRealmPeersBarEl("),
      extractBlock(DEFAULT_SHELL_JS, "function buildInspectorEntryPeersSectionEl("),
      extractBlock(DEFAULT_SHELL_JS, "function buildInspectorRealmPeersSectionEl("),
      extractBlock(DEFAULT_SHELL_JS, "function updateContextualPeerViewsInPlace("),
      extractBlock(DEFAULT_SHELL_JS, "function applyPulsePayload("),
      extractBlock(DEFAULT_SHELL_JS, "async function studioPulseListPollTick("),
      "({ applyPulsePayload, studioPulseListPollTick, updateContextualPeerViewsInPlace, buildRealmPeersBarEl, buildInspectorRealmPeersSectionEl, buildInspectorEntryPeersSectionEl, buildObjectSignalBarEl, buildObjectPeersPanelEl })",
    ].join("\n\n");

    const nowIso = new Date().toISOString();
    const bobPulse = {
      sessionId: "ps_bob",
      actorId: "bob",
      actorKind: "human",
      clientHint: "browser",
      realmId: "r_eng",
      realmPath: "/eng",
      cursor: { realmId: "r_eng", realmPath: "/eng", at: nowIso },
      keys: [],
      focus: [],
      note: null,
      trail: [],
      lastWrite: null,
      mode: "observing",
      state: "active",
      online: true,
      active: true,
      heartbeat: true,
      ageSeconds: 1,
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };
    const alicePulse = {
      sessionId: "ps_alice",
      actorId: "alice",
      actorDisplayName: "Alice",
      actorKind: "human",
      clientHint: "browser",
      realmId: "r_eng",
      realmPath: "/eng",
      cursor: { realmId: "r_eng", realmPath: "/eng", at: nowIso, targetRef: "service:gateway" },
      keys: ["service:gateway"],
      focus: ["rec_e1"],
      note: null,
      trail: [],
      lastWrite: null,
      mode: "observing",
      state: "active",
      online: true,
      active: true,
      heartbeat: true,
      ageSeconds: 2,
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
    };

    const state: Record<string, unknown> = {
      lang: "en",
      whoami: { actor: { id: "bob", kind: "human" } },
      pulseListSeq: 0,
      activeRealmPath: "/eng",
      realms: [{ id: "r_eng", path: "/eng", name: "Eng" }],
      selfPulseSessionId: "ps_bob",
      pulses: [bobPulse, alicePulse],
      inFlight: [],
      unkeyedCount: 0,
      serverChangeGen: 1,
      pulseSyncedChangeGen: 1,
      presenceHovered: false,
      popover: null,
      pendingPulsePatch: null,
      presenceModeInitialized: true,
      presenceModeUserSet: true,
      openEntry: { id: "rec_e1", realmPath: "/eng" },
      selectedEntry: null,
      selectedObject: {
        ref: "service:gateway",
        kind: "service",
        name: "gateway",
        realmPath: "/eng",
        rules: [],
        unfiledMentionsCount: 0,
      },
      selectedObjectActivePeers: [
        {
          ...alicePulse,
          matchedKeys: ["service:gateway"],
        },
      ],
      objectRulesExpanded: false,
      objectPeersExpanded: true,
      objectMentionsExpanded: false,
    };

    // Mount all 5 contextual peer hosts into our mini DOM
    const realmHost = document.createElement("div");
    realmHost.dataset.ui = "realm-peers-host";
    const inspectorRealmHost = document.createElement("div");
    inspectorRealmHost.dataset.ui = "inspector-realm-peers-host";
    const inspectorEntryHost = document.createElement("div");
    inspectorEntryHost.dataset.ui = "inspector-entry-peers-host";
    const objectSignalHost = document.createElement("div");
    objectSignalHost.dataset.ui = "object-signal-bar-host";
    const objectPeersHost = document.createElement("div");
    objectPeersHost.dataset.ui = "object-peers-host";
    root.appendChild(realmHost);
    root.appendChild(inspectorRealmHost);
    root.appendChild(inspectorEntryHost);
    root.appendChild(objectSignalHost);
    root.appendChild(objectPeersHost);

    let mockPulseListResult: Record<string, unknown> = {
      pulses: [bobPulse],
      inFlight: [],
      unkeyedCount: 0,
    };

    const api = vm.runInNewContext(bundle, {
      SVG_NS: "http://www.w3.org/2000/svg",
      state,
      document,
      client: {
        pulse: {
          list: async () => mockPulseListResult,
        },
      },
      recomputePulseFreshness: () => {},
      recomputeLocalPulseFreshness: () => {},
      isPresencePaneHovered: () => Boolean(state.presenceHovered),
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      closePopover: () => {
        state.popover = null;
      },
      renderPopoverLayer: () => {},
      render: () => {},
      rectOf: () => ({ left: 0, top: 0, width: 10, height: 10 }),
      loadObjectMentions: async () => {},
    }) as {
      applyPulsePayload: (
        res: Record<string, unknown>,
        deferIfHovered?: boolean,
        syncedGen?: number,
      ) => { deferred: boolean; revokedOrShrank: boolean };
      studioPulseListPollTick: () => Promise<void>;
      updateContextualPeerViewsInPlace: () => void;
    };

    // Initial render: Alice is visible in ALL contextual peer surfaces
    api.updateContextualPeerViewsInPlace();
    expect(root.querySelector('[data-ui="realm-peers-bar"]')?.textContent).toContain("Alice");
    expect(realmHost.hidden).toBe(false);
    expect(root.querySelector('[data-ui="inspector-realm-peers"]')?.textContent).toContain("Alice");
    expect(inspectorRealmHost.hidden).toBe(false);
    expect(root.querySelector('[data-ui="inspector-entry-peers"]')?.textContent).toContain("Alice");
    expect(inspectorEntryHost.hidden).toBe(false);
    expect(root.querySelector('[data-ui="signal-peers-btn"]')?.textContent).toContain("1");
    expect(objectSignalHost.hidden).toBe(false);
    expect(root.querySelector('[data-ui="object-peers-panel"]')?.textContent).toContain("Alice");
    expect(objectPeersHost.hidden).toBe(false);

    // Part A (unhovered pulse_refresh -> studioPulseListPollTick): Alice switches to private -> vanishes from GET /v1/pulse.
    // studioPulseListPollTick MUST immediately clear Alice from ALL contextual surfaces!
    mockPulseListResult = { pulses: [bobPulse], inFlight: [], unkeyedCount: 0 };
    await api.studioPulseListPollTick();
    expect(state.selectedObjectActivePeers).toEqual([]);
    expect(root.querySelector('[data-ui="realm-peers-bar"]')).toBeNull();
    expect(realmHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="inspector-realm-peers"]')).toBeNull();
    expect(inspectorRealmHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="inspector-entry-peers"]')).toBeNull();
    expect(inspectorEntryHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="signal-peers-btn"]')).toBeNull();
    expect(objectSignalHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="object-peers-panel"]')).toBeNull();
    expect(objectPeersHost.hidden).toBe(true);

    // Part B (hovered Presence pane): Alice re-appears, Bob hovers Presence pane, then Alice switches to private.
    // Hover-deferred applyPulsePayload(res, true) MUST still immediately revoke Alice from ALL contextual surfaces!
    state.pulses = [bobPulse, alicePulse];
    state.selectedObjectActivePeers = [{ ...alicePulse, matchedKeys: ["service:gateway"] }];
    api.updateContextualPeerViewsInPlace();
    expect(root.querySelector('[data-ui="realm-peers-bar"]')?.textContent).toContain("Alice");
    expect(root.querySelector('[data-ui="inspector-realm-peers"]')?.textContent).toContain("Alice");
    expect(root.querySelector('[data-ui="object-peers-panel"]')?.textContent).toContain("Alice");

    state.presenceHovered = true;
    const resHovered = api.applyPulsePayload(
      { pulses: [bobPulse], inFlight: [], unkeyedCount: 0 },
      true,
      1,
    );
    expect(resHovered.deferred).toBe(true);
    expect(resHovered.revokedOrShrank).toBe(true);
    expect(state.selectedObjectActivePeers).toEqual([]);
    expect(root.querySelector('[data-ui="realm-peers-bar"]')).toBeNull();
    expect(realmHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="inspector-realm-peers"]')).toBeNull();
    expect(inspectorRealmHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="inspector-entry-peers"]')).toBeNull();
    expect(inspectorEntryHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="signal-peers-btn"]')).toBeNull();
    expect(objectSignalHost.hidden).toBe(true);
    expect(root.querySelector('[data-ui="object-peers-panel"]')).toBeNull();
    expect(objectPeersHost.hidden).toBe(true);
  });

  it("11. Search viewport clears target cursor so manual reopen from search results records a fresh read above search", async () => {
    const bundle = [
      "let selfCursorSyncSeq = 0;",
      "let pendingCursorSyncPromise = null;",
      extractBlock(DEFAULT_SHELL_JS, "function buildStudioCursorPayload("),
      extractBlock(DEFAULT_SHELL_JS, "function mergeSelfPulseEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function syncStudioSelfCursor("),
      extractBlock(DEFAULT_SHELL_JS, "async function openEntryInCenter("),
      "({ buildStudioCursorPayload, syncStudioSelfCursor, openEntryInCenter })",
    ].join("\n\n");

    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v0817-search-reopen-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.createRealm({ parentRef: "/", slug: "eng", name: "Engineering", scope: "Engineering" });
    const engTok = await admin.createToken({
      actorId: "eng-bot",
      actorKind: "agent",
      boundRealmRef: "/eng",
      writeScope: "self",
    });
    const engWriter = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: engTok.token,
    });
    const recA = await engWriter.write({
      in: "/eng",
      kind: "finding",
      title: "Alpha Cache Protocol",
      body: "Alpha cache protocol details for search reopen verification.",
      about: ["none"],
    });

    const cookie = await mintCookieHeader(srv.url, rootTok.token);
    const clientModuleCode =
      CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "") + "\n;({ createMindClient })";
    const tabVm = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      Uint8Array,
      crypto: globalThis.crypto,
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      window: { location: { origin: srv.url, protocol: "http:", host: new URL(srv.url).host } },
      fetch: (url: string, init?: RequestInit) =>
        globalThis.fetch(url, {
          ...init,
          headers: {
            ...((init?.headers as Record<string, string>) || {}),
            Cookie: cookie,
            Origin: srv.url,
          },
        }),
    }) as {
      createMindClient: (opts: { baseUrl: string }) => {
        show: (ref: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
        search: (query: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
        pulse: {
          list: () => Promise<PulseListResult>;
          setCursor: (
            realmRef: string,
            cursorRef?: string | null,
            clientHint?: string,
            cursorSeq?: number,
          ) => Promise<PulseEntry>;
        };
      };
    };
    const tabClient = tabVm.createMindClient({ baseUrl: srv.url });

    const state: Record<string, unknown> = {
      whoami: { actor: { id: "alice", kind: "human" }, noPulse: false },
      activeRealmPath: "/eng",
      realms: [{ id: "r_eng", path: "/eng", name: "Engineering" }],
      openEntry: null,
      selectedObject: null,
      previousObject: null,
      actorActivity: null,
      modal: null,
      canvasSearch: { active: false },
      navEpoch: 0,
      serverChangeGen: 0,
      pulseListSeq: 0,
      pulses: [],
      pendingPulsePatch: null,
      presenceHovered: false,
      popover: null,
      selfPulseSessionId: null,
    };
    const api = vm.runInNewContext(bundle, {
      state,
      client: tabClient,
      document: { querySelector: () => null },
      window: { innerWidth: 1280 },
      advanceNavEpoch: () => {
        state.navEpoch = Number(state.navEpoch) + 1;
        return state.navEpoch;
      },
      startWorkspaceNavProgress: () => null,
      stopWorkspaceNavProgress: () => {},
      fetchFlatEntry: async (id: string) => {
        const res = await tabClient.show(id, { full: true });
        const rec = (res as { entry: { record: Record<string, unknown> } }).entry.record;
        return { flat: { id: rec.id, title: rec.title, realmPath: "/eng", body: "" }, chainRes: null };
      },
      pickInitialReaderView: () => "md",
      expandAncestorsForPath: () => {},
      syncUrlFromState: () => {},
      render: () => {},
      renderWithNav: () => {},
      showToast: () => {},
      isPresencePaneHovered: () => false,
      updatePresencePanel: () => {},
      updateActorLiveSectionInPlace: () => {},
      updateContextualPeerViewsInPlace: () => {},
      recomputeLocalPulseFreshness: () => {},
      applyPulsePayload: () => {},
      Date,
    }) as {
      buildStudioCursorPayload: (r?: string) => { realmRef: string; cursorRef: string | null };
      syncStudioSelfCursor: (opts?: Record<string, unknown>) => Promise<unknown>;
      openEntryInCenter: (id: string, opts?: Record<string, unknown>) => Promise<void>;
    };

    // 1. Open entry A -> records initial read A and sets cursor to recA.id
    await api.openEntryInCenter(recA.record.id);
    await flushMicrotasks();
    const afterFirstOpen = (await tabClient.pulse.list()).pulses.find((p) => p.actorId === "alice")!;
    expect(afterFirstOpen.cursor?.targetRef).toBe(recA.record.id);
    expect(afterFirstOpen.trail[0]?.kind).toBe("read");
    expect(afterFirstOpen.trail[0]?.targetRef).toBe(recA.record.id);
    const firstReadAt = afterFirstOpen.trail[0]!.at;

    // 2. Open search palette while A is open -> payload becomes realm-only & syncs cursor clear
    state.modal = "search";
    expect(api.buildStudioCursorPayload()).toEqual({ realmRef: "/eng", cursorRef: null });
    const clearSync = api.syncStudioSelfCursor({ refreshList: false });
    await tabClient.search("Alpha", { in: "/eng" });

    // 3. Manually click result A from search palette -> awaits clearSync, re-fetches A, records fresh read A ABOVE search!
    state.modal = null;
    await new Promise((r) => setTimeout(r, 15));
    await api.openEntryInCenter(recA.record.id, { fromSearch: true });
    await clearSync;
    await flushMicrotasks();

    const afterManualReopen = (await tabClient.pulse.list()).pulses.find((p) => p.actorId === "alice")!;
    expect(afterManualReopen.cursor?.targetRef).toBe(recA.record.id);
    expect(afterManualReopen.trail[0]?.kind).toBe("read");
    expect(afterManualReopen.trail[0]?.targetRef).toBe(recA.record.id);
    expect(Date.parse(afterManualReopen.trail[0]!.at)).toBeGreaterThan(Date.parse(firstReadAt));
    expect(afterManualReopen.trail[1]?.kind).toBe("search");
  });

  it("12. Studio end-to-end: real fetchFlatEntry + openEntryInCenter + revalidateOpenEntryOnWsChange handle global search reopen, Canvas global search reopen, confidential search reopen, and silent WS revalidation", async () => {
    const dir = makeTempDir("meru-v0817-studio-reopen-all-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootTok.token,
    });
    await admin.createRealm({ parentRef: "/", slug: "meru", name: "Meru" });
    await admin.createRealm({ parentRef: "/meru", slug: "mind", name: "Mind" });
    const mindTok = await admin.createToken({
      actorId: "mind-seed",
      actorKind: "agent",
      boundRealmRef: "/meru/mind",
    });
    const mindSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: mindTok.token,
    });
    const pubA = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "STUDIO_GLOBAL_REOPEN_PUB_A",
      body: "Public body A",
    });
    const confC = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "STUDIO_CONFIDENTIAL_REOPEN_C",
      body: "Confidential body C",
      sensitivity: "confidential",
    });
    await mindSurf.close();
    await admin.close();

    srv.pulseStore.removeAllForActor(srv.orgId, "matthew");
    const cookieHeader = await mintCookieHeader(srv.url, rootTok.token);

    const bundle = [
      "var pendingCursorSyncPromise = null;",
      "var selfCursorSyncSeq = 0;",
      extractBlock(DEFAULT_SHELL_JS, "function buildStudioCursorPayload("),
      extractBlock(DEFAULT_SHELL_JS, "function mergeSelfPulseEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function syncStudioSelfCursor("),
      extractBlock(DEFAULT_SHELL_JS, "async function fetchFlatEntry("),
      extractBlock(DEFAULT_SHELL_JS, "async function openEntryInCenter("),
      extractBlock(DEFAULT_SHELL_JS, "async function revalidateOpenEntryOnWsChange("),
      "({ buildStudioCursorPayload, syncStudioSelfCursor, fetchFlatEntry, openEntryInCenter, revalidateOpenEntryOnWsChange })",
    ].join("\n\n");

    const makeStudioTab = () => {
      const seenRevalidateHeaders: string[] = [];
      const tabVm = vm.runInNewContext(
        `${CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "")}\n;({ createMindClient })`,
        {
          URL,
          URLSearchParams,
          AbortController,
          Uint8Array,
          crypto: globalThis.crypto,
          HTMLElement: class {},
          customElements: { get: () => true, define: () => {} },
          window: { location: { origin: srv.url, host: new URL(srv.url).host, protocol: "http:" } },
          fetch: async (url: string, init?: RequestInit) => {
            const headers = new Headers(init?.headers ?? {});
            headers.set("Cookie", cookieHeader);
            headers.set("Origin", srv.url);
            seenRevalidateHeaders.push(headers.get("X-Meru-Pulse-Revalidate") ?? "");
            return globalThis.fetch(url, { ...init, headers });
          },
          setTimeout,
          clearTimeout,
          Promise,
          Date,
          Math,
          String,
          Array,
          Object,
          JSON,
          encodeURIComponent,
        },
      ) as {
        createMindClient: (opts: { baseUrl: string }) => {
          show: (ref: string, params?: Record<string, unknown>, reqOpts?: Record<string, unknown>) => Promise<unknown>;
          chain: (id: string) => Promise<unknown>;
          search: (q: string, params?: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>;
          pulse: {
            list: () => Promise<PulseListResult>;
            setCursor: (
              realmRef: string,
              cursorRef?: string | null,
              clientHint?: string,
              cursorSeq?: number,
            ) => Promise<PulseEntry>;
          };
        };
      };
      const tabClient = tabVm.createMindClient({ baseUrl: srv.url });
      const state: Record<string, unknown> = {
        whoami: { actor: { id: "matthew", kind: "human" }, noPulse: false },
        activeRealmPath: "/meru/mind",
        realms: [
          { id: "r_root", path: "/", name: "Root" },
          { id: "r_meru", path: "/meru", name: "Meru" },
          { id: "r_mind", path: "/meru/mind", name: "Mind" },
        ],
        openEntry: null,
        selectedObject: null,
        previousObject: null,
        actorActivity: null,
        modal: null,
        canvasSearch: { active: false },
        navEpoch: 0,
        serverChangeGen: 0,
        readerRevalidateSeq: 0,
        pulseListSeq: 0,
        pulses: [],
        pendingPulsePatch: null,
        presenceHovered: false,
        popover: null,
        selfPulseSessionId: null,
      };
      const api = vm.runInNewContext(bundle, {
        state,
        client: tabClient,
        document: { querySelector: () => null },
        window: { innerWidth: 1280 },
        advanceNavEpoch: () => {
          state.navEpoch = Number(state.navEpoch) + 1;
          return state.navEpoch;
        },
        startWorkspaceNavProgress: () => null,
        stopWorkspaceNavProgress: () => {},
        pickInitialReaderView: () => "md",
        expandAncestorsForPath: () => {},
        syncUrlFromState: () => {},
        render: () => {},
        renderWithNav: () => {},
        showToast: () => {},
        closeReaderToList: () => {},
        entryObjectLinkSignature: () => "",
        st: (k: string) => k,
        isPresencePaneHovered: () => false,
        updatePresencePanel: () => {},
        updateActorLiveSectionInPlace: () => {},
        updateContextualPeerViewsInPlace: () => {},
        recomputeLocalPulseFreshness: () => {},
        applyPulsePayload: () => {},
        Date,
      }) as {
        buildStudioCursorPayload: (r?: string) => { realmRef: string; cursorRef: string | null };
        syncStudioSelfCursor: (opts?: Record<string, unknown>) => Promise<unknown>;
        openEntryInCenter: (id: string, opts?: Record<string, unknown>) => Promise<void>;
        revalidateOpenEntryOnWsChange: (id: string) => Promise<void>;
      };
      return { tabClient, state, api, seenRevalidateHeaders };
    };

    // 1. Global Search Modal (scope = all -> lands in `/` bucket) reopen of `/meru/mind` public entry A
    {
      const { tabClient, state, api } = makeStudioTab();
      await api.openEntryInCenter(pubA.record.id);
      await flushMicrotasks();
      const firstRow = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      const firstAt = firstRow.trail[0]!.at;

      await new Promise((r) => setTimeout(r, 15));
      state.modal = "search";
      const clearSync = api.syncStudioSelfCursor({ refreshList: false });
      await tabClient.search("STUDIO_GLOBAL_REOPEN_PUB_A");

      await new Promise((r) => setTimeout(r, 15));
      state.modal = null;
      await api.openEntryInCenter(pubA.record.id, { fromSearch: true });
      await clearSync;
      await flushMicrotasks();

      const afterRow = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      expect(afterRow.cursor?.targetRef).toBe(pubA.record.id);
      expect(afterRow.trail[0]?.kind).toBe("read");
      expect(afterRow.trail[0]?.targetRef).toBe(pubA.record.id);
      expect(afterRow.trail[1]?.kind).toBe("search");
      expect(Date.parse(afterRow.trail[0]!.at)).toBeGreaterThan(Date.parse(afterRow.trail[1]!.at));
      expect(Date.parse(afterRow.trail[0]!.at)).toBeGreaterThan(Date.parse(firstAt));
    }

    // 2. Canvas Global Search (`?q=...` at `/`) reopen of `/meru/mind` public entry A
    {
      const { tabClient, state, api } = makeStudioTab();
      await api.openEntryInCenter(pubA.record.id);
      await flushMicrotasks();
      const firstRow = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      const firstAt = firstRow.trail[0]!.at;

      await new Promise((r) => setTimeout(r, 15));
      state.activeRealmPath = "/";
      state.openEntry = null;
      state.canvasSearch = { active: true, q: "STUDIO_GLOBAL_REOPEN_PUB_A" };
      const clearSync = api.syncStudioSelfCursor({ refreshList: false });
      await tabClient.search("STUDIO_GLOBAL_REOPEN_PUB_A");

      await new Promise((r) => setTimeout(r, 15));
      await api.openEntryInCenter(pubA.record.id, { fromSearch: true });
      await clearSync;
      await flushMicrotasks();

      const afterRow = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      expect(afterRow.cursor?.targetRef).toBe(pubA.record.id);
      expect(afterRow.trail[0]?.kind).toBe("read");
      expect(afterRow.trail[0]?.targetRef).toBe(pubA.record.id);
      expect(afterRow.trail[1]?.kind).toBe("search");
      expect(Date.parse(afterRow.trail[0]!.at)).toBeGreaterThan(Date.parse(afterRow.trail[1]!.at));
      expect(Date.parse(afterRow.trail[0]!.at)).toBeGreaterThan(Date.parse(firstAt));
    }

    // 3. Confidential entry C in `/meru/mind` -> same-realm search -> silent WS revalidation vs manual reopen
    {
      const { tabClient, state, api, seenRevalidateHeaders } = makeStudioTab();
      await api.openEntryInCenter(confC.record.id);
      await flushMicrotasks();
      const firstRow = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      expect(firstRow.cursor?.targetRef).toBeUndefined();
      expect(firstRow.trail[0]?.kind).toBe("read");
      expect(firstRow.trail[0]?.targetRef).toBeUndefined();
      const firstAt = firstRow.trail[0]!.at;

      await new Promise((r) => setTimeout(r, 15));
      state.modal = "search";
      const clearSync = api.syncStudioSelfCursor({ refreshList: false });
      await tabClient.search("STUDIO_CONFIDENTIAL_REOPEN_C", { in: "/meru/mind" });
      await clearSync;

      // 3a. Background WS revalidation sends X-Meru-Pulse-Revalidate: 1 and keeps search at trail[0]!
      await new Promise((r) => setTimeout(r, 15));
      seenRevalidateHeaders.length = 0;
      await api.revalidateOpenEntryOnWsChange(confC.record.id);
      expect(seenRevalidateHeaders).toContain("1");
      const afterWsReval = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      expect(afterWsReval.trail[0]?.kind).toBe("search");
      expect(afterWsReval.trail[1]?.kind).toBe("read");
      expect(afterWsReval.trail[1]?.targetRef).toBeUndefined();
      expect(afterWsReval.trail[1]?.at).toBe(firstAt);

      // 3b. Manual foreground click from search results (NO X-Meru-Pulse-Revalidate) promotes fresh redacted read above search!
      await new Promise((r) => setTimeout(r, 15));
      state.modal = null;
      await api.openEntryInCenter(confC.record.id, { fromSearch: true });
      await flushMicrotasks();
      const afterManual = (await tabClient.pulse.list()).pulses.find(
        (p) => p.sessionId === state.selfPulseSessionId,
      )!;
      expect(afterManual.cursor?.targetRef).toBeUndefined();
      expect(afterManual.trail[0]?.kind).toBe("read");
      expect(afterManual.trail[0]?.targetRef).toBeUndefined();
      expect(afterManual.trail[1]?.kind).toBe("search");
      expect(Date.parse(afterManual.trail[0]!.at)).toBeGreaterThan(Date.parse(afterManual.trail[1]!.at));
      expect(Date.parse(afterManual.trail[0]!.at)).toBeGreaterThan(Date.parse(firstAt));
    }
  });

  it("13. S2R3 P1 #1: in-flight selectObjectByRef NEVER resurrects revoked peers when WS pulse_refresh or applyPulsePayload lands mid-request (both applied and fail-closed orderings)", async () => {
    const bundle = [
      extractBlock(DEFAULT_SHELL_JS, "function peerMatchesObjectCard("),
      extractBlock(DEFAULT_SHELL_JS, "function reconcileSelectedObjectActivePeers("),
      extractBlock(DEFAULT_SHELL_JS, "function getObjectActivePeers("),
      extractBlock(DEFAULT_SHELL_JS, "function applyPulsePayload("),
      extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef("),
      "({ applyPulsePayload, selectObjectByRef, getObjectActivePeers })",
    ].join("\n\n");

    const nowIso = new Date().toISOString();
    const card = {
      ref: "service:billing",
      kind: "service",
      name: "billing",
      realmPath: "/eng",
      object: { id: "obj_billing", kind: "service", name: "billing", realmPath: "/eng" },
      rules: [],
    };
    const revokedPeer = {
      sessionId: "ps_revoked_alice",
      actorId: "alice",
      actorKind: "human",
      active: true,
      online: true,
      keys: ["service:billing"],
      focus: [],
      cursor: { realmPath: "/eng", targetRef: "service:billing", at: nowIso },
      trail: [],
      lastSeenAt: nowIso,
      ageSeconds: 0,
    };
    const allowedPeer = {
      sessionId: "ps_allowed_bob",
      actorId: "bob",
      actorKind: "agent",
      active: true,
      online: true,
      keys: ["service:billing"],
      focus: [],
      cursor: { realmPath: "/eng", targetRef: "service:billing", at: nowIso },
      trail: [],
      lastSeenAt: nowIso,
      ageSeconds: 0,
    };

    const runOrdering = async (ordering: "applied-during-show" | "refresh-pending-during-show") => {
      let resolveShow!: (val: unknown) => void;
      const showPromise = new Promise((r) => {
        resolveShow = r;
      });
      const state: Record<string, unknown> = {
        whoami: { actor: { id: "viewer", kind: "human" }, noPulse: false },
        activeRealmPath: "/eng",
        navEpoch: 1,
        serverChangeGen: 1,
        pumpPulseRefreshSeq: 0,
        pulseApplySeq: 0,
        pulseAppliedRefreshSeq: 0,
        latestAuthoritativePulseById: null,
        pulseSyncedChangeGen: 1,
        pulses: [revokedPeer, allowedPeer],
        inFlight: [],
        unkeyedCount: 0,
        presenceHovered: false,
        popover: null,
        pendingPulsePatch: null,
        selfPulseSessionId: "ps_self",
        selectedObject: null,
        selectedObjectActivePeers: [],
        previousObject: null,
        openEntry: null,
        canvasSearch: { active: false },
        objectScopeCache: new Map(),
        objectAliasesCache: new Map(),
        objectEntries: [],
        objectEntriesDesiredCount: 25,
        objectMentionsItemStatus: new Map(),
      };

      const api = vm.runInNewContext(bundle, {
        state,
        client: {
          show: () => showPromise,
        },
        advanceNavEpoch: () => {
          state.navEpoch = Number(state.navEpoch) + 1;
          return state.navEpoch;
        },
        startWorkspaceNavProgress: () => null,
        stopWorkspaceNavProgress: () => {},
        loadObjectEntries: async () => ({ ok: true }),
        invalidateSearchGeneration: () => {},
        teardownStudioReader: () => {},
        teardownObjectNarrativeMarkdown: () => {},
        revealObjectInSidebar: () => {},
        cacheObjectScopesFromBriefAndRealm: () => {},
        resetObjectStreamSearch: () => {},
        syncUrlFromState: () => {},
        render: () => {},
        renderWithNav: () => {},
        showToast: () => {},
        syncStudioSelfCursor: async () => {},
        isPresencePaneHovered: () => false,
        recomputePulseFreshness: () => {},
        recomputeLocalPulseFreshness: () => {},
        updatePresencePanel: () => {},
        updateActorLiveSectionInPlace: () => {},
        updateContextualPeerViewsInPlace: () => {},
        Date,
      }) as {
        applyPulsePayload: (
          res: Record<string, unknown>,
          defer?: boolean,
          gen?: number,
          refreshSeq?: number,
        ) => unknown;
        selectObjectByRef: (ref: string, open?: boolean, opts?: Record<string, unknown>) => Promise<boolean>;
        getObjectActivePeers: (c: Record<string, unknown>) => Array<{ sessionId: string }>;
      };

      // Start slow GET /v1/show?ref=service:billing BEFORE privacy revocation
      const navPromise = api.selectObjectByRef("service:billing", false);
      await flushMicrotasks();

      // Peer toggles private -> WS pulse_refresh arrives while /v1/show is still in flight!
      state.pumpPulseRefreshSeq = 1;
      if (ordering === "applied-during-show") {
        // Ordering A: follow-up GET /v1/pulse finishes BEFORE stale /v1/show returns
        api.applyPulsePayload({ pulses: [allowedPeer], inFlight: [], unkeyedCount: 0 }, true, 1, 1);
      }

      // Now stale /v1/show response (generated pre-revocation!) returns with revokedPeer!
      resolveShow({
        refType: "object",
        card,
        activePeers: [revokedPeer, allowedPeer],
      });
      await navPromise;

      if (ordering === "applied-during-show") {
        // Revoked peer MUST be stripped immediately; allowedPeer remains!
        const peers = api.getObjectActivePeers(card);
        expect(peers.map((p) => p.sessionId)).toEqual(["ps_allowed_bob"]);
      } else {
        // Ordering B: follow-up GET /v1/pulse hasn't landed yet -> BOTH selectedObjectActivePeers
        // AND getObjectActivePeers(card) fail closed to [] (zero stale state.pulses fallback flash)!
        expect(state.selectedObjectActivePeers).toEqual([]);
        expect(api.getObjectActivePeers(card)).toEqual([]);
        // Once follow-up GET /v1/pulse lands, ONLY allowedPeer appears (revokedPeer NEVER resurrects!)
        api.applyPulsePayload({ pulses: [allowedPeer], inFlight: [], unkeyedCount: 0 }, true, 1, 1);
        const peers = api.getObjectActivePeers(card);
        expect(peers.map((p) => p.sessionId)).toEqual(["ps_allowed_bob"]);
      }
    };

    await runOrdering("applied-during-show");
    await runOrdering("refresh-pending-during-show");
  });
});
