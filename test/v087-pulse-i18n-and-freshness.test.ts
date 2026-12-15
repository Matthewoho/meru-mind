import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_JS_SOURCE,
  DEFAULT_SHELL_JS,
  LocalFsDriveAdapter,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  VALID_PULSE_ACTION_OPS,
  formatPulseActionSummaryEn,
  sanitizeActorDisplayName,
  sanitizeObservedActivity,
  sanitizePulseNoteText,
  settlePulseAction,
  startMindServer,
  stripLoneSurrogates,
  truncateSurrogateSafe,
  type MindServerHandle,
  type Principal,
  type PulseActionDetail,
  type PulseActionOp,
  type PulseEntry,
  type PulseListResult,
} from "../src/index.js";
import {
  containsPrivateAssetRef,
  mergePulseAssetClass,
} from "../src/server/pulse-action.js";

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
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
  disabled?: boolean;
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
  addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
}

function createFakeDom(): {
  createElement: (tag: string) => FakeEl;
  createElementNS: (_ns: string, tag: string) => FakeEl;
  documentElement: FakeEl;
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
      addEventListener(ev: string, fn: (e?: unknown) => unknown) {
        (el.listeners[ev] ??= []).push(fn);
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
    };
    return el;
  };

  const documentElement = makeEl("html");
  documentElement.dataset.theme = "light";
  return {
    documentElement,
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
  };
}

describe("v0.8.7 — Structured MindPulse Kernel, N9 Security, Snapshot v3 & Studio Localization", () => {
  it("1. English golden parity table: all 20 ops & variants match v0.8.6 byte-for-byte and settlePulseAction is idempotent", () => {
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const goldenCases: Array<{
      detail: PulseActionDetail;
      expectedEn: string;
      expectedKind: string;
      expectedAssetClass: "ledger" | "drive" | "seabed";
      expectedMode?: "working";
    }> = [
      {
        detail: { op: "inspect_object", target: "service:auth" },
        expectedEn: "inspecting service:auth",
        expectedKind: "read",
        expectedAssetClass: "ledger",
      },
      {
        detail: { op: "read_entry", title: "Pin TLS 1.3" },
        expectedEn: 'reading "Pin TLS 1.3"',
        expectedKind: "read",
        expectedAssetClass: "ledger",
      },
      {
        detail: { op: "read_entry" },
        expectedEn: "reading entry",
        expectedKind: "read",
        expectedAssetClass: "ledger",
      },
      {
        detail: { op: "read_raw", rawKind: "evidence" },
        expectedEn: "reading raw (evidence)",
        expectedKind: "read",
        expectedAssetClass: "seabed",
      },
      {
        detail: { op: "read_raw" },
        expectedEn: "reading raw entry",
        expectedKind: "read",
        expectedAssetClass: "seabed",
      },
      {
        detail: { op: "read_distillation", periodKey: "2026-12-01" },
        expectedEn: "reading distillation (2026-12-01)",
        expectedKind: "read",
        expectedAssetClass: "ledger",
      },
      {
        detail: { op: "read_file", target: "runbook.md" },
        expectedEn: "reading file:runbook.md",
        expectedKind: "read",
        expectedAssetClass: "drive",
      },
      {
        detail: { op: "search", query: "billing retry policy" },
        expectedEn: 'searching "billing retry policy"',
        expectedKind: "search",
        expectedAssetClass: "ledger",
      },
      {
        detail: { op: "search" },
        expectedEn: "searching",
        expectedKind: "search",
        expectedAssetClass: "ledger",
      },
      {
        detail: { op: "write_entry", recordKind: "decision", title: "Use WAL mode" },
        expectedEn: 'wrote decision: "Use WAL mode"',
        expectedKind: "write",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "write_entry", recordKind: "finding" },
        expectedEn: "wrote finding",
        expectedKind: "write",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "write_entry" },
        expectedEn: "wrote entry",
        expectedKind: "write",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "add_raw", rawKind: "signal" },
        expectedEn: "added raw (signal)",
        expectedKind: "raw",
        expectedAssetClass: "seabed",
        expectedMode: "working",
      },
      {
        detail: { op: "add_raw" },
        expectedEn: "added raw entry",
        expectedKind: "raw",
        expectedAssetClass: "seabed",
        expectedMode: "working",
      },
      {
        detail: { op: "settle", layer: "card_object", target: "service:auth" },
        expectedEn: "settled card_object for service:auth",
        expectedKind: "settle",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "settle", layer: "slice_day", periodKey: "2026-12-01" },
        expectedEn: "settled slice_day (2026-12-01)",
        expectedKind: "settle",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "move_entries", count: 1 },
        expectedEn: "moved 1 entry",
        expectedKind: "move",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "move_entries", count: 3 },
        expectedEn: "moved 3 entries",
        expectedKind: "move",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "add_rule", title: "Never push to main" },
        expectedEn: 'added rule: "Never push to main"',
        expectedKind: "write",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "add_rule" },
        expectedEn: "added rule",
        expectedKind: "write",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "create_object", target: "service:billing" },
        expectedEn: "created service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "ensure_object", target: "service:billing" },
        expectedEn: "ensured service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "move_object", target: "service:billing" },
        expectedEn: "moved service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "delete_object", target: "service:billing" },
        expectedEn: "deleted service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "link_object", target: "service:billing" },
        expectedEn: "linked service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "link_object" },
        expectedEn: "linked object",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "unlink_object", target: "service:billing" },
        expectedEn: "unlinked service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "unlink_object" },
        expectedEn: "unlinked object",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "set_object_state", target: "service:billing", state: "inactive" },
        expectedEn: "set service:billing state=inactive",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "update_object_scope", target: "service:billing" },
        expectedEn: "updated scope for service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
      {
        detail: { op: "update_object_aliases", target: "service:billing" },
        expectedEn: "updated aliases for service:billing",
        expectedKind: "object",
        expectedAssetClass: "ledger",
        expectedMode: "working",
      },
    ];

    const coveredOps = new Set<PulseActionOp>();
    for (const tc of goldenCases) {
      coveredOps.add(tc.detail.op);
      const settled = settlePulseAction(tc.detail);
      expect(settled, `op=${tc.detail.op}`).not.toBeNull();
      expect(settled!.summary).toBe(tc.expectedEn);
      expect(settled!.actionKind).toBe(tc.expectedKind);
      expect(settled!.assetClass).toBe(tc.expectedAssetClass);
      expect(settled!.mode).toBe(tc.expectedMode);
      expect(formatPulseActionSummaryEn(settled!.detail)).toBe(tc.expectedEn);
      // Idempotence: re-settling settled.detail yields identical output
      expect(settlePulseAction(settled!.detail)).toEqual(settled);
    }
    expect(coveredOps).toEqual(VALID_PULSE_ACTION_OPS);
  });

  it("2. Live end-to-end equivalence invariant across ALL 20 surface operations", async () => {
    const homeDir = makeTempDir("meru-v087-live-20ops-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "admin-human",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
      sessionId: "sess-setup",
    });

    const eng = await admin.createRealm({
      parentRef: "/",
      slug: "eng",
      name: "Engineering",
      scope: "Engineering systems.",
    });
    const sub = await admin.createRealm({
      parentRef: "/eng",
      slug: "sub",
      name: "Sub",
      scope: "Sub realm.",
    });

    // Write a drive file into /eng so `show file:/eng/runbook.md` exercises read_file
    await srv.engine.ledger.writeDriveFile({
      actor: { id: "admin-human", kind: "human" },
      viewerRealmId: eng.id,
      relPath: "runbook.md",
      content: "# Runbook\nRestart cleanly.\n",
    });

    const botTok = await admin.createToken({
      actorId: "worker-bot",
      actorKind: "agent",
      boundRealmRef: "/eng",
      writeScope: "subtree",
    });

    const connectBot = (sid: string) =>
      RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: botTok.token,
        sessionId: sid,
      });
    const connectHuman = (sid: string) =>
      RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: adminTok.token,
        sessionId: sid,
      });

    // Trigger all 20 ops using distinct sessions so none get evicted by MAX_TRAIL_ITEMS=5
    const sCreate = await connectBot("op-01-create");
    const createdObj = await sCreate.createObject({
      in: "/eng",
      kind: "service",
      name: "payments",
    });
    await sCreate.close();

    const sEnsure = await connectBot("op-02-ensure");
    await sEnsure.createObject({
      in: "/eng",
      kind: "service",
      name: "payments",
      ifNotExists: true,
    });
    await sEnsure.close();

    const sInspect = await connectBot("op-03-inspect");
    await sInspect.show({ ref: "service:payments" });
    await sInspect.close();

    const sWrite = await connectBot("op-04-write");
    const rec = await sWrite.write({
      in: "/eng",
      kind: "finding",
      title: "Latency spike on checkout",
      body: "Observed p99 latency above 800ms.",
    });
    await sWrite.close();

    const sReadEntry = await connectBot("op-05-read-entry");
    await sReadEntry.show({ ref: rec.record.id });
    await sReadEntry.close();

    const sAddRaw = await connectBot("op-06-add-raw");
    const raw = await sAddRaw.rawAdd({
      in: "/eng",
      kind: "evidence",
      text: "Raw profiler trace excerpt.",
    });
    await sAddRaw.close();

    const sReadRaw = await connectBot("op-07-read-raw");
    await sReadRaw.show({ ref: raw.id });
    await sReadRaw.close();

    const sLink = await connectBot("op-08-link");
    await sLink.linkObject({ objectRef: "service:payments", entryId: rec.record.id });
    await sLink.close();

    const sSettleObj = await connectBot("op-09-settle-obj");
    const dist = await sSettleObj.settle({
      in: "/eng",
      layer: "card_object",
      about: "service:payments",
      narrativeMd: `Payments summary citing [${rec.record.id}].`,
    });
    await sSettleObj.close();

    const sSettleDay = await connectBot("op-09b-settle-day");
    await sSettleDay.settle({
      in: "/eng",
      layer: "slice_day",
      periodKey: "2026-12-01",
      narrativeMd: `Daily summary citing [${rec.record.id}].`,
      sourceIds: [rec.record.id],
    });
    await sSettleDay.close();

    const sReadDist = await connectBot("op-10-read-dist");
    await sReadDist.show({ ref: dist.id });
    await sReadDist.close();

    const sReadFile = await connectBot("op-11-read-file");
    await sReadFile.show({ ref: "file:/eng/runbook.md" });
    await sReadFile.close();

    const sSearch = await connectBot("op-12-search");
    await sSearch.search({ in: "/eng", query: "checkout latency" });
    await sSearch.close();

    const sUnlink = await connectBot("op-13-unlink");
    await sUnlink.unlinkObject({ objectRef: "service:payments", entryId: rec.record.id });
    await sUnlink.close();

    const sMoveEntries = await connectHuman("op-14-move-entries");
    await sMoveEntries.move({ entryIds: [rec.record.id], targetRealmRef: sub.path });
    await sMoveEntries.close();

    const sAddRule = await connectHuman("op-15-add-rule");
    await sAddRule.addRule({
      in: "/eng",
      title: "Always verify idempotency keys",
      body: "All payment writes must carry idempotency keys.",
    });
    await sAddRule.close();

    const sState = await connectHuman("op-16-set-state");
    await sState.setObjectState({
      ref: "service:payments",
      state: "inactive",
      label: "retired",
    });
    await sState.close();

    const sScope = await connectHuman("op-17-scope");
    await sScope.setObjectScope({
      ref: "service:payments",
      scope: "Checkout payment gateway.",
    });
    await sScope.close();

    const sAliases = await connectHuman("op-18-aliases");
    await sAliases.updateObjectAliases({
      ref: "service:payments",
      add: ["checkout-pay"],
    });
    await sAliases.close();

    const parentObj = await admin.createObject({
      in: "/eng",
      kind: "project",
      name: "platform",
    });

    const sMoveObj = await connectHuman("op-19-move-obj");
    await sMoveObj.moveObject({ ref: createdObj.object.id, parentRef: parentObj.object.id });
    await sMoveObj.close();

    const sDelObj = await connectHuman("op-20-delete-obj");
    await sDelObj.deleteObject({ ref: createdObj.object.id });
    await sDelObj.close();

    const pulseResp = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(pulseResp.status).toBe(200);
    const pulseList = (await pulseResp.json()) as PulseListResult;

    const seenOps = new Set<PulseActionOp>();
    for (const entry of pulseList.pulses) {
      for (const item of entry.trail) {
        expect(item.detail, `missing detail on trail item "${item.summary}"`).toBeDefined();
        seenOps.add(item.detail!.op);
        const recomputed = sanitizeObservedActivity(formatPulseActionSummaryEn(item.detail!));
        expect(recomputed).toBe(item.summary);
      }
      if (entry.lastWrite) {
        expect(entry.lastWrite.detail).toBeDefined();
        const recomputedLw = sanitizeObservedActivity(
          formatPulseActionSummaryEn(entry.lastWrite.detail!),
        );
        expect(recomputedLw).toBe(entry.lastWrite.summary);
      }
    }

    expect(seenOps).toEqual(VALID_PULSE_ACTION_OPS);
    await admin.close();
  });

  it("3. N9 property tests: secret corpus (including zero-width obfuscated & post-char-96) never leaks; search drops, write/read/rule degrade; surrogate-safe truncation", () => {
    const fakeOpenAi = ["sk", "proj", "AlphaBetaGammaDelta1234567890"].join("-");
    const fakeGitHub = ["ghp", "1234567890abcdefghij123456"].join("_");
    const fakeMeru = ["mm", "live", "supersecret1234567890abcdef"].join("_");
    const fakeAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeSlack = ["xoxb", "123456789012", "1234567890123", "abcdefghij"].join("-");
    const fakeLinear = ["lin", "api", "abcdef1234567890abcdef123456"].join("_");
    const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const zwObfuscatedOpenAi = ["sk", "\u200bproj", "AlphaBetaGammaDelta1234567890"].join("-");
    const zwObfuscatedMeru = `mm_li\u2060ve_supersecret\ufeff1234567890`;
    const postChar96Secret = `${"a".repeat(110)} ${fakeOpenAi}`;

    const secrets = [
      { value: fakeOpenAi, needle: "AlphaBetaGammaDelta" },
      { value: fakeGitHub, needle: "1234567890abcdefghij" },
      { value: fakeMeru, needle: "supersecret123456" },
      { value: fakeAws, needle: "IOSFODNN7EXAMPLE" },
      { value: fakeSlack, needle: "1234567890123" },
      { value: fakeLinear, needle: "abcdef1234567890" },
      { value: fakePem, needle: "PRIVATE KEY" },
      { value: "Bearer supersecrettokenvalue12345", needle: "supersecrettokenvalue" },
      { value: "password=MyTopSecretValue99", needle: "MyTopSecretValue99" },
      { value: zwObfuscatedOpenAi, needle: "AlphaBetaGammaDelta" },
      { value: zwObfuscatedMeru, needle: "supersecret" },
      { value: postChar96Secret, needle: "AlphaBetaGammaDelta" },
    ];

    for (const sec of secrets) {
      // search with secret MUST drop (never degrade to bare "searching")
      expect(settlePulseAction({ op: "search", query: sec.value })).toBeNull();

      // write_entry with secret title degrades cleanly to wrote finding + no title
      const w = settlePulseAction({
        op: "write_entry",
        recordKind: "finding",
        title: `Investigate ${sec.value}`,
      });
      expect(w).not.toBeNull();
      expect(w!.detail).toEqual({ op: "write_entry", recordKind: "finding" });
      expect(w!.summary).toBe("wrote finding");
      expect(JSON.stringify(w)).not.toContain(sec.needle);

      // read_entry with secret title degrades cleanly to reading entry + no title
      const r = settlePulseAction({ op: "read_entry", title: `Note ${sec.value}` });
      expect(r).not.toBeNull();
      expect(r!.detail).toEqual({ op: "read_entry" });
      expect(r!.summary).toBe("reading entry");
      expect(JSON.stringify(r)).not.toContain(sec.needle);

      // add_rule with secret title degrades cleanly to added rule + no title
      const rule = settlePulseAction({ op: "add_rule", title: `Guard ${sec.value}` });
      expect(rule).not.toBeNull();
      expect(rule!.detail).toEqual({ op: "add_rule" });
      expect(rule!.summary).toBe("added rule");
      expect(JSON.stringify(rule)).not.toContain(sec.needle);

      // Identifier ops drop completely when target / periodKey has a secret
      expect(settlePulseAction({ op: "inspect_object", target: `service:${sec.value}` })).toBeNull();
      expect(settlePulseAction({ op: "read_file", target: `${sec.value}.txt` })).toBeNull();
      expect(settlePulseAction({ op: "read_distillation", periodKey: sec.value })).toBeNull();
      expect(settlePulseAction({ op: "link_object", target: `service:${sec.value}` })).toBeNull();
      expect(
        settlePulseAction({
          op: "settle",
          layer: "card_object",
          target: "service:api",
          periodKey: sec.value,
        }),
      ).toBeNull();
    }

    // Surrogate-pair-safe truncation across boundary offsets (emoji = 2 UTF-16 code units + CJK)
    const rocket = "\uD83D\uDE80";
    for (let pad = 60; pad <= 96; pad += 1) {
      const text = `${"中".repeat(pad)}${rocket.repeat(30)}`;
      const act = sanitizeObservedActivity(text);
      expect(act).not.toBeNull();
      expect(act!.length).toBeLessThanOrEqual(96);
      expect(hasLoneSurrogate(act!)).toBe(false);

      const settled = settlePulseAction({
        op: "write_entry",
        recordKind: "finding",
        title: text,
      });
      expect(settled).not.toBeNull();
      expect(hasLoneSurrogate(settled!.summary)).toBe(false);
      if (settled!.detail.op === "write_entry" && settled!.detail.title) {
        expect(hasLoneSurrogate(settled!.detail.title)).toBe(false);
      }
      expect(sanitizeObservedActivity(formatPulseActionSummaryEn(settled!.detail))).toBe(
        settled!.summary,
      );
    }
  });

  it("4. Snapshot v3 compatibility, round-trip, tamper overwrite, unknown op strip, and invalid known op drop", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);

    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v087-snapshot-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const tok = srv.createToken({
      actorId: "snap-bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const principal = {
      tokenId: tok.record.id,
      orgId: org.id,
      actor: { id: "snap-bot", kind: "agent" as const },
      boundRealmId: rootRealm.id,
      boundSource: "test",
      authKind: "bearer" as const,
    };

    const t0 = Date.now();
    const snapDir = makeTempDir("meru-v087-snapfile-");
    const snapPath = path.join(snapDir, "pulse.json");

    // 4a. Round-trip preserves `detail`
    const store1 = new MindPulseStore();
    store1.observe({
      db: srv.engine.db,
      principal,
      sessionTag: "s-roundtrip",
      realmId: rootRealm.id,
      action: { op: "write_entry", recordKind: "decision", title: "Pin snapshot v3" },
      nowMs: t0,
    });
    store1.observe({
      db: srv.engine.db,
      principal,
      sessionTag: "s-roundtrip",
      realmId: rootRealm.id,
      action: { op: "search", query: "snapshot audit" },
      nowMs: t0 + 1000,
    });
    store1.saveSnapshot(snapPath, t0 + 2000);

    const rawSnap = JSON.parse(fs.readFileSync(snapPath, "utf8")) as {
      version: number;
      entries: Array<Record<string, unknown>>;
    };
    expect(rawSnap.version).toBe(5);

    const store2 = new MindPulseStore();
    expect(store2.loadSnapshot(snapPath, t0 + 3000)).toBe(1);
    const restored = store2.listVisible({ db: srv.engine.db, principal, nowMs: t0 + 3000 })[0]!;
    expect(restored.trail.length).toBe(2);
    expect(restored.trail[0]!.detail).toEqual({ op: "search", query: "snapshot audit" });
    expect(restored.trail[0]!.summary).toBe('searching "snapshot audit"');
    expect(restored.trail[1]!.detail).toEqual({
      op: "write_entry",
      recordKind: "decision",
      title: "Pin snapshot v3",
    });
    expect(restored.lastWrite?.detail).toEqual({
      op: "write_entry",
      recordKind: "decision",
      title: "Pin snapshot v3",
    });

    // 4b. Mutate snapshot JSON to test all 4 reload edge cases in one shot:
    //  - item 0: legacy item WITHOUT `detail` -> keeps sanitized `summary`
    //  - item 1: valid known `detail` with TAMPERED `summary`, `kind`, and `assetClass` -> overwritten from `detail` & re-keyed!
    //  - item 2: UNKNOWN future `op` -> strips `detail`, keeps sanitized `summary`
    //  - item 3: KNOWN `op` failing sanitization (secret query / invalid enum) -> DROPPED completely!
    const fakeSecret = ["sk", "proj", "TamperedSnapshotSecret999999"].join("-");
    const entry = rawSnap.entries[0]!;
    entry.trailBuckets = {
      [`${rootRealm.id}\0ledger\0r`]: [
        {
          realmId: rootRealm.id,
          assetClass: "ledger",
          atMs: t0 + 5000,
          kind: "read",
          summary: "legacy v0.8.6 summary",
          keys: [],
        },
        {
          realmId: rootRealm.id,
          assetClass: "ledger", // tampered (read_file MUST force drive!)
          atMs: t0 + 4000,
          kind: "write", // tampered (read_file MUST force read!)
          summary: "SPOOFED TAMPERED SUMMARY",
          detail: { op: "read_file", target: "spec.md" },
          keys: [],
        },
        {
          realmId: rootRealm.id,
          assetClass: "ledger",
          atMs: t0 + 3000,
          kind: "object",
          summary: "future v0.9 action summary",
          detail: { op: "future_v09_magic", target: "service:x" },
          keys: [],
        },
        {
          realmId: rootRealm.id,
          assetClass: "ledger",
          atMs: t0 + 2000,
          kind: "search",
          summary: "innocent looking summary",
          detail: { op: "search", query: fakeSecret },
          keys: [],
        },
        {
          realmId: rootRealm.id,
          assetClass: "ledger",
          atMs: t0 + 1000,
          kind: "object",
          summary: "bad state summary",
          detail: { op: "set_object_state", target: "service:api", state: "corrupted" },
          keys: [],
        },
      ],
    };
    entry.lastWriteBuckets = {
      [`${rootRealm.id}\0ledger`]: {
        realmId: rootRealm.id,
        assetClass: "ledger",
        atMs: t0 + 2000,
        kind: "object",
        summary: "tampered lw",
        detail: { op: "inspect_object", target: `service:${fakeSecret}` },
        keys: [],
      },
    };
    fs.writeFileSync(snapPath, JSON.stringify(rawSnap), "utf8");

    const store3 = new MindPulseStore();
    expect(store3.loadSnapshot(snapPath, t0 + 6000)).toBe(1);
    const reloaded = store3.listVisible({ db: srv.engine.db, principal, nowMs: t0 + 6000 })[0]!;
    expect(reloaded.trail.length).toBe(3);
    // Item 0: legacy without detail
    expect(reloaded.trail[0]!.summary).toBe("legacy v0.8.6 summary");
    expect(reloaded.trail[0]!.detail).toBeUndefined();
    // Item 1: tampered summary/kind overwritten by re-derived values from detail
    expect(reloaded.trail[1]!.summary).toBe("reading file:spec.md");
    expect(reloaded.trail[1]!.kind).toBe("read");
    expect(reloaded.trail[1]!.detail).toEqual({ op: "read_file", target: "spec.md" });
    // Item 2: unknown future op stripped detail, kept summary
    expect(reloaded.trail[2]!.summary).toBe("future v0.9 action summary");
    expect(reloaded.trail[2]!.detail).toBeUndefined();
    // Dropped invalid lastWrite
    expect(reloaded.lastWrite).toBeNull();
    expect(JSON.stringify(reloaded)).not.toContain("SPOOFED TAMPERED");
    expect(JSON.stringify(reloaded)).not.toContain("TamperedSnapshotSecret");
  });

  it("5. Visibility boundaries: confidential entries omit kind/title in detail; drive read_file hides detail+summary from ledger-only viewers", async () => {
    const homeDir = makeTempDir("meru-v087-vis-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "owner",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const teamA = await admin.createRealm({
      parentRef: "/",
      slug: "team-a",
      name: "Team A",
      scope: "Team A work.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "team-b",
      name: "Team B",
      scope: "Team B work.",
    });
    // Ledger-only mount from team-b -> team-a (can read ledger, CANNOT read drive!)
    await admin.mountRealm({
      viewerRef: "/team-b",
      targetRef: "/team-a",
      scope: "ledger",
    });

    await srv.engine.ledger.writeDriveFile({
      actor: { id: "owner", kind: "human" },
      viewerRealmId: teamA.id,
      relPath: "private-budget.md",
      content: "Secret drive numbers.",
    });

    const aTok = await admin.createToken({
      actorId: "bot-a",
      actorKind: "agent",
      boundRealmRef: "/team-a",
    });
    const bTok = await admin.createToken({
      actorId: "bot-b",
      actorKind: "agent",
      boundRealmRef: "/team-b",
    });

    const botA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: aTok.token,
      sessionId: "sess-a",
    });
    const confWrite = await botA.write({
      in: "/team-a",
      kind: "finding",
      title: "CONFIDENTIAL_MERGER_DETAILS",
      body: "Restricted.",
      sensitivity: "confidential",
    });
    await botA.show({ ref: confWrite.record.id });
    await botA.show({ ref: "file:/team-a/private-budget.md" });

    // Owner on / sees team-a ledger + drive: confidential detail has NO recordKind/title, drive file IS visible
    const ownerRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    const ownerPulses = ((await ownerRes.json()) as PulseListResult).pulses;
    const ownerBotA = ownerPulses.find((p) => p.actorId === "bot-a")!;
    expect(ownerBotA).toBeDefined();
    expect(ownerBotA.trail.map((t) => t.detail)).toEqual([
      { op: "read_file", target: "private-budget.md" },
      { op: "read_entry" },
      { op: "write_entry" },
    ]);
    expect(JSON.stringify(ownerBotA)).not.toContain("CONFIDENTIAL_MERGER_DETAILS");

    // Team B (ledger-only mount of team-a) MUST NOT see drive `read_file` summary OR detail!
    const bRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${bTok.token}` },
    });
    const bPulses = ((await bRes.json()) as PulseListResult).pulses;
    const bBotA = bPulses.find((p) => p.actorId === "bot-a")!;
    expect(bBotA).toBeDefined();
    expect(bBotA.trail.map((t) => t.detail)).toEqual([
      { op: "read_entry" },
      { op: "write_entry" },
    ]);
    expect(JSON.stringify(bBotA)).not.toContain("private-budget.md");
    expect(JSON.stringify(bBotA)).not.toContain("read_file");
    expect(JSON.stringify(bBotA)).not.toContain("CONFIDENTIAL_MERGER_DETAILS");

    await botA.close();
    await admin.close();
  });

  it("6. Studio VM & DOM: ZH/EN localization for all 20 ops, zero-fetch lang switch, legacy fallback, lastWrite dedup, EN zero-CJK freshness & structured parseSecretGuardError", async () => {
    const fakeDom = createFakeDom();
    let fetchCalls = 0;

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      "const PULSE_ONLINE_WINDOW_MS = 90_000;",
      "const PULSE_ACTIVE_WINDOW_MS = 15 * 60_000;",
      "const PULSE_TURN_ENDED_WINDOW_MS = 24 * 60 * 60_000;",
      "const ACTOR_SESSION_PAGE_SIZE = 5;",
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
      extractBlock(DEFAULT_SHELL_JS, "function formatFreshnessSummary("),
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
      extractBlock(DEFAULT_SHELL_JS, "function parseSecretGuardError("),
      "({ formatPulseActionDetail, pulseItemText, sessionActivityText, formatFreshnessSummary, buildPopoverTrailList, buildPopoverSessionItem, buildPresencePane, parseSecretGuardError })",
    ].join("\n\n");

    const nowIso = new Date().toISOString();
    const sharedWriteItem = {
      realmId: "r_eng",
      realmPath: "/eng",
      at: nowIso,
      kind: "write",
      summary: 'wrote finding: "Auth cache hit rate"',
      detail: { op: "write_entry", recordKind: "finding", title: "Auth cache hit rate" },
      keys: [],
      targetRef: "rec_1",
    };
    const searchItem = {
      realmId: "r_eng",
      realmPath: "/eng",
      at: nowIso,
      kind: "search",
      summary: 'searching "retry backoff"',
      detail: { op: "search", query: "retry backoff" },
      keys: [],
    };
    const inspectItem = {
      realmId: "r_eng",
      realmPath: "/eng",
      at: nowIso,
      kind: "read",
      summary: "inspecting service:auth",
      detail: { op: "inspect_object", target: "service:auth" },
      keys: [],
      targetRef: "service:auth",
    };

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      realms: [
        { id: "r_root", path: "/", name: "Root" },
        { id: "r_eng", path: "/eng", name: "Engineering" },
      ],
      activeRealmPath: "/eng",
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
          sessionId: "ps_1",
          rootSessionId: "ps_1",
          actorId: "bot-alpha",
          actorDisplayName: "Alpha Bot",
          actorKind: "agent",
          clientHint: "codex",
          realmPath: "/eng",
          online: true,
          active: true,
          heartbeat: true,
          mode: "working",
          state: "working",
          ageSeconds: 2,
          lastSeenAt: nowIso,
          lastActionAt: nowIso,
          note: null,
          keys: [],
          activity: sharedWriteItem.summary,
          trail: [sharedWriteItem],
          lastWrite: sharedWriteItem,
        },
        {
          sessionId: "ps_2",
          rootSessionId: "ps_2",
          actorId: "bot-beta",
          actorDisplayName: "Beta Bot",
          actorKind: "agent",
          clientHint: "agy",
          realmPath: "/eng",
          online: true,
          active: true,
          heartbeat: true,
          mode: "observing",
          state: "active",
          ageSeconds: 4,
          lastSeenAt: nowIso,
          lastActionAt: nowIso,
          note: null,
          keys: [],
          activity: searchItem.summary,
          trail: [searchItem, inspectItem],
          lastWrite: null,
        },
      ],
    };

    const api = vm.runInNewContext(bundle, {
      state,
      document: fakeDom,
      fetch: () => {
        fetchCalls += 1;
        throw new Error("unexpected network fetch during language switch");
      },
      makeMeruSubLogo: () => fakeDom.createElement("svg"),
      createIconSwitch: () => fakeDom.createElement("div"),
      closePopover: () => {},
      updatePresencePanel: () => {},
      applyPulsePayload: () => {},
      renderPopoverLayer: () => {},
      rectOf: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      pointRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      selectRealm: () => {},
    }) as {
      formatPulseActionDetail: (d: unknown) => string | null;
      pulseItemText: (item: unknown) => string;
      sessionActivityText: (s: unknown) => string;
      formatFreshnessSummary: (f: unknown) => string;
      buildPopoverTrailList: (s: Record<string, unknown>) => FakeEl | null;
      buildPopoverSessionItem: (s: Record<string, unknown>, opts?: Record<string, unknown>) => FakeEl;
      buildPresencePane: () => FakeEl;
      parseSecretGuardError: (err: unknown) => string | null;
    };

    // 6a. All 20 ops format cleanly in ZH-CN (localized Chinese) AND match server English byte-for-byte in EN
    const all20Details: PulseActionDetail[] = [
      { op: "inspect_object", target: "service:auth" },
      { op: "read_entry", title: "Pin TLS 1.3" },
      { op: "read_raw", rawKind: "evidence" },
      { op: "read_distillation", periodKey: "2026-12-01" },
      { op: "read_file", target: "runbook.md" },
      { op: "search", query: "retry backoff" },
      { op: "write_entry", recordKind: "finding", title: "Auth cache hit rate" },
      { op: "add_raw", rawKind: "signal" },
      { op: "settle", layer: "card_object", target: "service:auth" },
      { op: "move_entries", count: 2 },
      { op: "add_rule", title: "Stay safe" },
      { op: "create_object", target: "service:billing" },
      { op: "ensure_object", target: "service:billing" },
      { op: "move_object", target: "service:billing" },
      { op: "delete_object", target: "service:billing" },
      { op: "link_object", target: "service:billing" },
      { op: "unlink_object", target: "service:billing" },
      { op: "set_object_state", target: "service:billing", state: "inactive" },
      { op: "update_object_scope", target: "service:billing" },
      { op: "update_object_aliases", target: "service:billing" },
    ];
    expect(new Set(all20Details.map((d) => d.op))).toEqual(VALID_PULSE_ACTION_OPS);

    state.lang = "zh-CN";
    for (const d of all20Details) {
      const zh = api.formatPulseActionDetail(d);
      expect(zh, `ZH missing for ${d.op}`).toBeTruthy();
      expect(zh!, `ZH expected CJK for ${d.op}: ${zh}`).toMatch(/[\u4e00-\u9fff]/);
    }
    expect(api.formatPulseActionDetail(sharedWriteItem.detail)).toBe(
      "写入发现：「Auth cache hit rate」",
    );
    expect(api.formatPulseActionDetail(searchItem.detail)).toBe("正在搜索「retry backoff」");
    expect(api.formatPulseActionDetail(inspectItem.detail)).toBe("查看对象 service:auth");
    expect(api.formatPulseActionDetail({ op: "read_file", target: "runbook.md" })).toBe(
      "阅读文件：runbook.md",
    );
    expect(api.formatPulseActionDetail({ op: "move_entries", count: 2 })).toBe("移动 2 条记录");
    expect(api.formatPulseActionDetail({ op: "add_rule", title: "Stay safe" })).toBe(
      "新增规矩：「Stay safe」",
    );

    state.lang = "en";
    for (const d of all20Details) {
      expect(api.formatPulseActionDetail(d), `EN parity for ${d.op}`).toBe(
        formatPulseActionSummaryEn(d),
      );
    }
    state.lang = "zh-CN";

    // 6b. Presence pane in ZH-CN renders localized text + zero duplicate ZH+EN tooltip segments
    const zhPane = api.buildPresencePane();
    const zhPrimaries = zhPane
      .querySelectorAll('[data-ui="presence-session-primary"]')
      .map((el) => el.textContent);
    expect(zhPrimaries).toContain("写入发现：「Auth cache hit rate」");
    expect(zhPrimaries).toContain("正在搜索「retry backoff」");
    // No duplicate segments in row tooltips
    for (const row of zhPane.querySelectorAll('[data-ui="presence-session-row"]')) {
      const segs = row.title.split(" · ").map((s) => s.trim());
      expect(new Set(segs).size).toBe(segs.length);
      expect(row.title).not.toContain('wrote finding: "Auth cache hit rate"');
    }

    // 6c. Popover trail deduplicates matching lastWrite into 1 row in BOTH ZH and EN
    const botAlpha = (state.pulses as Array<Record<string, unknown>>)[0]!;
    const zhTrail = api.buildPopoverTrailList(botAlpha)!;
    expect(zhTrail.querySelectorAll('[data-ui="popover-trail-row"]').length).toBe(1);
    expect(zhTrail.querySelector(".popover-trail-summary")?.textContent).toBe(
      "写入发现：「Auth cache hit rate」",
    );

    // 6d. Language toggle ZH -> EN re-renders cleanly with 0 extra HTTP fetches!
    state.lang = "en";
    const enPane = api.buildPresencePane();
    const enPrimaries = enPane
      .querySelectorAll('[data-ui="presence-session-primary"]')
      .map((el) => el.textContent);
    expect(enPrimaries).toContain('wrote finding: "Auth cache hit rate"');
    expect(enPrimaries).toContain('searching "retry backoff"');
    const enTrail = api.buildPopoverTrailList(botAlpha)!;
    expect(enTrail.querySelectorAll('[data-ui="popover-trail-row"]').length).toBe(1);
    expect(enTrail.querySelector(".popover-trail-summary")?.textContent).toBe(
      'wrote finding: "Auth cache hit rate"',
    );
    expect(fetchCalls).toBe(0);

    // 6e. Legacy item without `detail` (or with unknown op) falls back cleanly to `summary`
    expect(api.pulseItemText({ summary: 'wrote decision: "Legacy item"' })).toBe(
      'wrote decision: "Legacy item"',
    );
    expect(
      api.pulseItemText({
        summary: "future op summary",
        detail: { op: "unknown_future_op", foo: "bar" },
      }),
    ).toBe("future op summary");

    // 6f. English hard_stale & soft_stale banners contain ZERO CJK characters across all 6 reason kinds
    const cjkRe = /[\u4e00-\u9fff]/;
    const freshnessCases = [
      {
        status: "hard_stale",
        reasons: [{ kind: "missing_basis", message: "已过时：卡片缺少基线范围信息（需重新 settle）" }],
        summaryLine: "已过时：卡片缺少基线范围信息（需重新 settle）",
      },
      {
        status: "hard_stale",
        reasons: [
          { kind: "decision_superseded", entryId: "rec_1", replacedById: "rec_2", message: "rec_1 已被 rec_2 取代" },
          { kind: "rule_added", entryId: "rec_3", message: "新增规矩 rec_3" },
          { kind: "rule_removed", entryId: "rec_4", replacedById: null, message: "规矩 rec_4 已失效" },
        ],
        summaryLine: "已过时：rec_1 已被 rec_2 取代；新增规矩 rec_3 等 3 项变更（需重新 settle）",
      },
      {
        status: "hard_stale",
        reasons: [{ kind: "decision_removed", entryId: "rec_9", replacedById: null, message: "决定 rec_9 已失效" }],
        summaryLine: "已过时：决定 rec_9 已失效（需重新 settle）",
      },
      {
        status: "soft_stale",
        reasons: [{ kind: "decision_added", count: 2, message: "其后新增：决定 +2" }],
        summaryLine: "其后新增：决定 +2",
      },
    ];
    state.lang = "en";
    for (const f of freshnessCases) {
      const enSummary = api.formatFreshnessSummary(f);
      expect(enSummary.length).toBeGreaterThan(0);
      expect(enSummary, `EN freshness leaked CJK: ${enSummary}`).not.toMatch(cjkRe);
    }
    state.lang = "zh-CN";
    expect(api.formatFreshnessSummary(freshnessCases[0]!)).toContain("缺少基线范围信息");
    expect(api.formatFreshnessSummary(freshnessCases[1]!)).toContain("等 3 项变更");
    expect(api.formatFreshnessSummary(freshnessCases[3]!)).toBe("其后新增：决定 +2");

    // Unknown future reason falls back to summaryLine
    expect(
      api.formatFreshnessSummary({
        status: "hard_stale",
        reasons: [{ kind: "brand_new_future_reason", message: "fallback" }],
        summaryLine: "Future summary fallback",
      }),
    ).toBe("Future summary fallback");

    // 6g. parseSecretGuardError reads structured err.details directly without English regex
    state.lang = "zh-CN";
    const structuredNotice = api.parseSecretGuardError({
      message: "opaque-error-text-without-keywords",
      details: { reason: "secret_detected", pattern: "OpenAI/Anthropic API key" },
    });
    expect(structuredNotice).toContain("OpenAI/Anthropic API key");
    expect(structuredNotice).toContain("未保存");

    state.lang = "en";
    const enNotice = api.parseSecretGuardError({
      message: "completely-different-message",
      details: { reason: "secret_detected", pattern: "GitHub personal/app token" },
    });
    expect(enNotice).toContain("GitHub personal/app token");
    expect(enNotice).toContain("wasn't saved");

    // 6h. Live HTTP POST /v1/write with a secret returns structured `details` & MeruClientError preserves `details`
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v087-secret-err-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const tok = srv.createToken({
      actorId: "writer",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const fakeKey = ["sk", "proj", "LiveHttpSecretGuardTest123456"].join("-");
    const badRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Config snippet",
        body: `API_KEY=${fakeKey}`,
      }),
    });
    expect(badRes.status).toBe(400);
    const errPayload = (await badRes.json()) as {
      error: string;
      message: string;
      details?: { reason?: string; pattern?: string };
    };
    expect(errPayload.error).toBe("invalid_input");
    expect(errPayload.details).toEqual({
      reason: "secret_detected",
      pattern: "OpenAI/Anthropic API key",
    });

    // Verify /_meru/client.js MeruClientError preserves `code` & `details`
    const clientErrClass = vm.runInNewContext(
      `${extractBlock(CLIENT_JS_SOURCE.replace(/\bexport\s+/g, ""), "class MeruClientError")}\nMeruClientError`,
      {},
    ) as new (status: number, payload: unknown) => Error & {
      status: number;
      code: string;
      details: Record<string, unknown> | null;
    };
    const clientErr = new clientErrClass(badRes.status, errPayload);
    expect(clientErr.code).toBe("invalid_input");
    expect(clientErr.details).toEqual(errPayload.details);
    expect(api.parseSecretGuardError(clientErr)).toContain("OpenAI/Anthropic API key");
  });

  it("7. C4 hardening — newline/tab split secret blocking & pre-existing lone UTF-16 surrogate stripping across all sanitizers", () => {
    // 7a. Credentials split with \n, \r, \t (and lone surrogates) MUST be blocked in search, write, note, and displayName
    const splitGhNewline = ["gh\np", "1234567890abcdefghij123456"].join("_");
    const splitGhTab = ["gh\tp", "1234567890abcdefghij123456"].join("_");
    const splitSkCrLf = ["sk-\r\nproj", "SplitSecretValue1234567890"].join("-");
    const splitMeruTab = ["mm_li\tve", "supersecret1234567890abcdef"].join("_");
    const splitLoneSurrogate = ["gh\ud800p", "1234567890abcdefghij123456"].join("_");

    for (const secret of [
      splitGhNewline,
      splitGhTab,
      splitSkCrLf,
      splitMeruTab,
      splitLoneSurrogate,
    ]) {
      expect(settlePulseAction({ op: "search", query: secret })).toBeNull();
      const w = settlePulseAction({
        op: "write_entry",
        recordKind: "finding",
        title: `Audit ${secret}`,
      });
      expect(w).not.toBeNull();
      expect(w!.detail).toEqual({ op: "write_entry", recordKind: "finding" });
      expect(w!.summary).toBe("wrote finding");
      expect(sanitizeObservedActivity(secret)).toBeNull();
      expect(sanitizePulseNoteText(`working on ${secret}`)).toBeNull();
      expect(sanitizeActorDisplayName(`bot ${secret}`)).toBeNull();
    }

    // 7b. Pre-existing lone UTF-16 surrogates in short AND long strings are unconditionally stripped
    const loneHigh = "slice \ud800 probe";
    const loneLow = "slice \udc00 probe";
    const mixedWithValidPair = "ok \ud83d\ude80 \ud800 mid \udfff end";

    expect(stripLoneSurrogates(loneHigh)).toBe("slice  probe");
    expect(stripLoneSurrogates(loneLow)).toBe("slice  probe");
    expect(stripLoneSurrogates(mixedWithValidPair)).toBe("ok \ud83d\ude80  mid  end");

    for (const raw of [loneHigh, loneLow, mixedWithValidPair]) {
      const obs = sanitizeObservedActivity(raw)!;
      expect(obs).toBeTruthy();
      expect(obs.isWellFormed()).toBe(true);
      expect(hasLoneSurrogate(obs)).toBe(false);

      const note = sanitizePulseNoteText(raw)!;
      expect(note).toBeTruthy();
      expect(note.isWellFormed()).toBe(true);

      const display = sanitizeActorDisplayName(raw)!;
      expect(display).toBeTruthy();
      expect(display.isWellFormed()).toBe(true);

      const trunc = truncateSurrogateSafe(raw, 50, true);
      expect(trunc.isWellFormed()).toBe(true);

      const settled = settlePulseAction({
        op: "write_entry",
        recordKind: "decision",
        title: raw,
      })!;
      expect(settled.summary.isWellFormed()).toBe(true);
      if (settled.detail.op === "write_entry" && settled.detail.title) {
        expect(settled.detail.title.isWellFormed()).toBe(true);
      }
    }
  });

  it("8. C4 hardening — tampered snapshot timestamps (DoS), malformed detail.op, unknown-op drive spoofing, and non-write lastWrite forgery", async () => {
    const homeDir = makeTempDir("meru-v087-c4-snap-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    const org = srv1.engine.db.listOrgs()[0]!;
    const rootRealm = srv1.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv1.createToken({
      actorId: "admin-snap",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv1.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    const teamA = await admin.createRealm({
      parentRef: "/",
      slug: "alpha",
      name: "Alpha",
      scope: "Alpha team.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "beta",
      name: "Beta",
      scope: "Beta team.",
    });
    await admin.mountRealm({
      viewerRef: "/beta",
      targetRef: "/alpha",
      scope: "ledger",
    });
    const betaTok = await admin.createToken({
      actorId: "beta-reader",
      actorKind: "agent",
      boundRealmRef: "/beta",
    });
    const dosTok = srv1.createToken({
      actorId: "dos-bot",
      actorKind: "agent",
      boundRealmId: teamA.id,
    });
    const alphaTok = srv1.createToken({
      actorId: "alpha-bot",
      actorKind: "agent",
      boundRealmId: teamA.id,
    });
    await admin.close();
    await srv1.close();

    // Write a heavily tampered pulse-snapshot.json directly on disk before starting srv2:
    //  - Entry 1: out-of-range lastSeenMs (8640000000000001) -> MUST be rejected (zero HTTP 500!)
    //  - Entry 2: valid lastSeenMs, out-of-range declaredMs & turnEndedMs (clamped to null),
    //             plus 5 tampered trail items & forged non-write lastWrite:
    //      * trail[0]: out-of-range atMs (8640000000000001) -> dropped
    //      * trail[1]: negative atMs (-10) -> dropped
    //      * trail[2]: malformed detail { op: 4 } with forged summary -> dropped
    //      * trail[3]: malformed detail [] / non-snake op -> dropped
    //      * trail[4]: unknown future op `future_file_read` spoofing assetClass="ledger" with file:runbook.md -> forced to "drive" (hidden from ledger-only /beta!)
    //      * trail[5]: clean valid op so session still has visible ledger activity
    //      * lastWrite: detail { op: "search", query: "not a write" } with forged kind="write" -> dropped to null!
    const nowMs = Date.now();
    const snapPath = path.join(homeDir, "pulse-snapshot.json");
    const tamperedSnapshot = {
      version: PULSE_SNAPSHOT_VERSION,
      savedAt: new Date(nowMs).toISOString(),
      entries: [
        {
          compositeKey: `${org.id}\0dos-bot\0${dosTok.record.id}\0bearer\0s1`,
          principalNamespace: `${org.id}\0dos-bot\0${dosTok.record.id}\0bearer`,
          sessionTag: "s1",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: teamA.id,
          authKind: "bearer",
          homeRealmId: teamA.id,
          cursor: null,
          lastCursorSeq: 0,
          actorId: "dos-bot",
          actorDisplayName: "DoS Bot",
          actorKind: "agent",
          clientHint: "codex",
          focus: [],
          declaredKeys: [],
          note: null,
          declaredMs: nowMs,
          intentSeenMs: nowMs,
          declaredMode: "observing",
          trailBuckets: {},
          lastWriteBuckets: {},
          source: "observed",
          turnPhase: "none",
          turnEndedMs: null,
          heartbeat: false,
          lastSeenMs: 8_640_000_000_000_001, // Date.prototype.toISOString RangeError DoS probe!
        },
        {
          compositeKey: `${org.id}\0alpha-bot\0${alphaTok.record.id}\0bearer\0s2`,
          principalNamespace: `${org.id}\0alpha-bot\0${alphaTok.record.id}\0bearer`,
          sessionTag: "s2",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: teamA.id,
          authKind: "bearer",
          homeRealmId: teamA.id,
          cursor: null,
          lastCursorSeq: 0,
          actorId: "alpha-bot",
          actorDisplayName: "Alpha Bot",
          actorKind: "agent",
          clientHint: "codex",
          focus: ["focus \ud800 probe"],
          declaredKeys: [],
          note: "note \ud800 probe",
          declaredMs: 8_640_000_000_000_001, // must clamp to null
          intentSeenMs: nowMs,
          declaredMode: "observing",
          trailBuckets: {
            [`${teamA.id}\0ledger\0r`]: [
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: 8_640_000_000_000_001,
                kind: "read",
                summary: "out of range trail timestamp",
                keys: [],
              },
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: -10,
                kind: "read",
                summary: "negative trail timestamp",
                keys: [],
              },
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 500,
                kind: "write",
                summary: "forged action from malformed op",
                detail: { op: 4 },
                keys: [],
              },
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 600,
                kind: "write",
                summary: "forged action from array detail",
                detail: ["not-an-object"],
                keys: [],
              },
              {
                realmId: teamA.id,
                assetClass: "ledger", // spoofed! must be clamped to "drive"
                atMs: nowMs - 700,
                kind: "read",
                summary: "reading file:runbook.md",
                detail: { op: "future_file_read", target: "runbook.md" },
                targetRef: "file:runbook.md",
                keys: [{ key: "file:runbook.md", ownerRealmId: null }],
              },
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 800,
                kind: "read",
                summary: "inspecting service:alpha",
                detail: { op: "inspect_object", target: "service:alpha" },
                keys: [],
              },
            ],
          },
          lastWriteBuckets: {
            [`${teamA.id}\0ledger`]: {
              realmId: teamA.id,
              assetClass: "ledger",
              atMs: nowMs - 400,
              kind: "write", // forged! settlePulseAction yields kind="search" -> MUST drop lastWrite!
              summary: "forged lastWrite",
              detail: { op: "search", query: "not a write" },
              keys: [],
            },
          },
          source: "observed",
          turnPhase: "none",
          turnEndedMs: 8_640_000_000_000_001, // must clamp to null
          heartbeat: false,
          lastSeenMs: nowMs,
        },
      ],
    };
    fs.writeFileSync(snapPath, JSON.stringify(tamperedSnapshot), "utf8");

    // Start live server loading the tampered snapshot -> GET /v1/pulse MUST return 200 (never 500)!
    // Pass LocalFsDriveAdapter explicitly because this test verifies Drive-enabled admin vs ledger-only mount isolation.
    const srv2 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv2);

    const adminRes = await fetch(`${srv2.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(adminRes.status).toBe(200);
    const adminPulse = (await adminRes.json()) as PulseListResult;
    // Entry 1 (bad lastSeenMs) was dropped; Entry 2 loaded cleanly
    expect(adminPulse.pulses.length).toBe(1);
    const alphaEntry = adminPulse.pulses[0]!;
    expect(alphaEntry.actorId).toBe("alpha-bot");
    expect(alphaEntry.lastWrite).toBeNull();
    expect(alphaEntry.turnEndedAt).toBeNull();
    expect(alphaEntry.note).toBe("note probe");
    expect(alphaEntry.note!.isWellFormed()).toBe(true);
    expect(alphaEntry.focus).toEqual(["focus probe"]);
    // Only the future_file_read (drive) and inspect_object (ledger) survived; bad timestamps & malformed details dropped
    expect(alphaEntry.trail.length).toBe(2);
    expect(alphaEntry.trail[0]!.summary).toBe("reading file:runbook.md");
    expect(alphaEntry.trail[0]!.detail).toBeUndefined();
    expect(alphaEntry.trail[1]!.summary).toBe("inspecting service:alpha");
    const adminRaw = JSON.stringify(adminPulse);
    expect(adminRaw).not.toContain("forged action");
    expect(adminRaw).not.toContain("not a write");
    expect(adminRaw).not.toContain("dos-bot");

    // Ledger-only mounted /beta viewer MUST NOT see the drive-spoofed `file:runbook.md` item!
    const betaRes = await fetch(`${srv2.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${betaTok.token}` },
    });
    expect(betaRes.status).toBe(200);
    const betaPulse = (await betaRes.json()) as PulseListResult;
    expect(betaPulse.pulses.length).toBe(1);
    const alphaInBeta = betaPulse.pulses[0]!;
    expect(alphaInBeta.trail.map((t) => t.summary)).toEqual(["inspecting service:alpha"]);
    expect(JSON.stringify(betaPulse)).not.toContain("runbook.md");
  });

  it("9. C4 hardening — POST /v1/redact purges redacted entry title, ID, and retracted distillation from BOTH live /v1/pulse and shutdown snapshot", async () => {
    const homeDir = makeTempDir("meru-v087-c4-redact-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "redact-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const botTok = srv.createToken({
      actorId: "redact-bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });

    const botWrite = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botTok.token,
      sessionId: "sess-writer",
    });
    const secretTitle = "REDACTED_CUSTOMER_LEGAL_MATTER_991";
    const written = await botWrite.write({
      in: "/",
      kind: "finding",
      title: secretTitle,
      body: "Sensitive legal detail to be redacted.",
    });
    // Also read it, focus it, and settle + read a distillation citing it
    await botWrite.show({ ref: written.record.id });
    const dist = await botWrite.settle({
      in: "/",
      layer: "slice_day",
      periodKey: "2026-12-01",
      narrativeMd: `Summary citing [${written.record.id}].`,
      sourceIds: [written.record.id],
    });
    await botWrite.show({ ref: dist.id });
    await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "sess-writer",
        realmRef: "/",
        focus: [written.record.id],
      }),
    });

    // Confirm title & IDs are visible in live /v1/pulse BEFORE redaction
    const beforeRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(beforeRes.status).toBe(200);
    const beforeRaw = await beforeRes.text();
    expect(beforeRaw).toContain(secretTitle);
    expect(beforeRaw).toContain(written.record.id);
    expect(beforeRaw).toContain(dist.id);

    // Redact via live HTTP POST /v1/redact
    const redactRes = await fetch(`${srv.url}/v1/redact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryId: written.record.id,
        reason: "compliance test",
      }),
    });
    expect(redactRes.status).toBe(200);
    const redactBody = (await redactRes.json()) as {
      entryId: string;
      retractedDistillationIds: string[];
    };
    expect(redactBody.entryId).toBe(written.record.id);
    expect(redactBody.retractedDistillationIds).toContain(dist.id);

    // Live GET /v1/pulse MUST immediately contain ZERO trace of the redacted title, entry ID, or retracted distillation ID
    const afterRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(afterRes.status).toBe(200);
    const afterRaw = await afterRes.text();
    expect(afterRaw).not.toContain(secretTitle);
    expect(afterRaw).not.toContain(written.record.id);
    expect(afterRaw).not.toContain(dist.id);

    // Close server cleanly so it writes pulse-snapshot.json, then verify snapshot ALSO contains ZERO redacted residual!
    await botWrite.close();
    const closedSrv = openServers.pop()!;
    await closedSrv.close();

    const snapPath = path.join(homeDir, "pulse-snapshot.json");
    expect(fs.existsSync(snapPath)).toBe(true);
    const snapRaw = fs.readFileSync(snapPath, "utf8");
    expect(snapRaw).not.toContain(secretTitle);
    expect(snapRaw).not.toContain(written.record.id);
    expect(snapRaw).not.toContain(dist.id);
  });

  it("10. C5 hardening — U+FFFD replacement-character split secrets blocked in unit sanitizers and live HTTP search + show readback", async () => {
    const fffdGh = ["gh\uFFFDp", "1234567890abcdefghij123456"].join("_");
    const fffdSk = ["sk-\uFFFDproj", "FffdSplitSecretValue123456"].join("-");
    const fffdMeru = ["mm_li\uFFFDve", "supersecret1234567890abcdef"].join("_");

    for (const secret of [fffdGh, fffdSk, fffdMeru]) {
      expect(settlePulseAction({ op: "search", query: secret })).toBeNull();
      const w = settlePulseAction({
        op: "write_entry",
        recordKind: "finding",
        title: `Audit ${secret}`,
      });
      expect(w).not.toBeNull();
      expect(w!.detail).toEqual({ op: "write_entry", recordKind: "finding" });
      expect(w!.summary).toBe("wrote finding");
      const r = settlePulseAction({
        op: "read_entry",
        title: `Audit ${secret}`,
      });
      expect(r).not.toBeNull();
      expect(r!.detail).toEqual({ op: "read_entry" });
      expect(r!.summary).toBe("reading entry");
      expect(sanitizeObservedActivity(secret)).toBeNull();
      expect(sanitizePulseNoteText(`working on ${secret}`)).toBeNull();
      expect(sanitizeActorDisplayName(`bot ${secret}`)).toBeNull();
    }

    // Live HTTP verification: URLSearchParams encodes lone surrogate \uD800 as UTF-8 U+FFFD (%EF%BF%BD)
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v087-c5-fffd-"),
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "fffd-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "sec",
      name: "Sec",
      scope: "Security tests.",
    });
    const botTok = await admin.createToken({
      actorId: "fffd-bot",
      actorKind: "agent",
      boundRealmRef: "/sec",
    });

    const loneSplitQuery = ["gh\uD800p", "LiveFffdQuerySecret12345678"].join("_");
    const searchUrl = new URL(`${srv.url}/v1/search`);
    searchUrl.searchParams.set("in", "/sec");
    searchUrl.searchParams.set("query", loneSplitQuery);
    const searchRes = await fetch(searchUrl, {
      headers: {
        Authorization: `Bearer ${botTok.token}`,
        "X-Meru-Session-Id": "sess-fffd-search",
      },
    });
    expect(searchRes.status).toBe(200);

    // Write & read-back an entry whose JSON title carries a U+FFFD-split secret
    const fffdTitleSecret = ["sk-\uFFFDproj", "LiveFffdTitleSecret12345678"].join("-");
    const writeRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botTok.token}`,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "sess-fffd-write",
      },
      body: JSON.stringify({
        in: "/sec",
        kind: "finding",
        title: `Incident ${fffdTitleSecret}`,
        body: "Clean body text.",
      }),
    });
    expect(writeRes.status).toBe(200);
    const written = (await writeRes.json()) as { record: { id: string } };

    const showRes = await fetch(
      `${srv.url}/v1/show?ref=${encodeURIComponent(written.record.id)}`,
      {
        headers: {
          Authorization: `Bearer ${botTok.token}`,
          "X-Meru-Session-Id": "sess-fffd-read",
        },
      },
    );
    expect(showRes.status).toBe(200);

    const pulseRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(pulseRes.status).toBe(200);
    const pulseRaw = await pulseRes.text();
    expect(pulseRaw).not.toContain("LiveFffdQuerySecret");
    expect(pulseRaw).not.toContain("LiveFffdTitleSecret");

    const pulseJson = JSON.parse(pulseRaw) as PulseListResult;
    const writeSess = pulseJson.pulses.find((p) => p.sessionTag === "sess-fffd-write")!;
    expect(writeSess.trail[0]?.summary).toBe("wrote finding");
    expect(writeSess.trail[0]?.detail).toEqual({ op: "write_entry", recordKind: "finding" });
    const readSess = pulseJson.pulses.find((p) => p.sessionTag === "sess-fffd-read")!;
    expect(readSess.trail[0]?.summary).toBe("reading entry");
    expect(readSess.trail[0]?.detail).toEqual({ op: "read_entry" });
    // Dropped secret search emits zero trail items and zero empty ghost session row
    const searchSess = pulseJson.pulses.find((p) => p.sessionTag === "sess-fffd-search");
    expect(searchSess).toBeUndefined();

    await admin.close();
  });

  it("11. C5 hardening — POST /v1/redact purges redacted entry title & ID from separate sessions' search trails and pulse notes (live + shutdown snapshot)", async () => {
    const homeDir = makeTempDir("meru-v087-c5-redact-search-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "redact-human",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "legal",
      name: "Legal",
      scope: "Legal cases.",
    });
    const botATok = await admin.createToken({
      actorId: "agent-a",
      actorKind: "agent",
      boundRealmRef: "/legal",
    });
    const botBTok = await admin.createToken({
      actorId: "agent-b",
      actorKind: "agent",
      boundRealmRef: "/legal",
    });
    const botCTok = await admin.createToken({
      actorId: "agent-c",
      actorKind: "agent",
      boundRealmRef: "/legal",
    });

    const botA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-agent-a",
    });
    const botB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botBTok.token,
      sessionId: "sess-agent-b",
    });

    const secretTitle = "PROJECT_ZEPHYR_MERGER_TERMS_2026";
    const written = await botA.write({
      in: "/legal",
      kind: "finding",
      title: secretTitle,
      body: "Confidential acquisition details.",
    });

    // Separate session Agent B searches with BOTH title and entry ID
    await botB.search({
      in: "/legal",
      query: `${secretTitle} ${written.record.id}`,
    });

    // Separate session Agent C declares a pulse note mentioning the redacted title
    const noteRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botCTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "sess-agent-c",
        realmRef: "/legal",
        note: `Reviewing ${secretTitle}`,
      }),
    });
    expect(noteRes.status).toBe(200);

    // Verify BEFORE redaction: Agent B's search trail and Agent C's note contain title & ID
    const beforeRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(beforeRes.status).toBe(200);
    const beforePulse = (await beforeRes.json()) as PulseListResult;
    const beforeB = beforePulse.pulses.find((p) => p.actorId === "agent-b")!;
    expect(beforeB.trail[0]?.summary).toContain(secretTitle);
    expect(beforeB.trail[0]?.summary).toContain(written.record.id);
    const beforeC = beforePulse.pulses.find((p) => p.actorId === "agent-c")!;
    expect(beforeC.note).toContain(secretTitle);

    // Human calls POST /v1/redact
    const redactRes = await fetch(`${srv.url}/v1/redact`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entryId: written.record.id,
        reason: "cross-session search purge test",
      }),
    });
    expect(redactRes.status).toBe(200);

    // Live GET /v1/pulse MUST have ZERO residual title or entryId across ALL sessions
    const afterRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(afterRes.status).toBe(200);
    const afterRaw = await afterRes.text();
    expect(afterRaw).not.toContain(secretTitle);
    expect(afterRaw).not.toContain(written.record.id);

    const afterPulse = JSON.parse(afterRaw) as PulseListResult;
    // Agent B had ONLY the purged search item (no cursor/declaration) -> cleanly absent (zero ghost row)
    expect(afterPulse.pulses.find((p) => p.actorId === "agent-b")).toBeUndefined();
    const afterC = afterPulse.pulses.find((p) => p.actorId === "agent-c")!;
    expect(afterC.note).toBeNull();

    // Shutdown snapshot MUST ALSO contain ZERO residual title or entryId
    await botA.close();
    await botB.close();
    await admin.close();
    const closedSrv = openServers.pop()!;
    await closedSrv.close();

    const snapRaw = fs.readFileSync(path.join(homeDir, "pulse-snapshot.json"), "utf8");
    expect(snapRaw).not.toContain(secretTitle);
    expect(snapRaw).not.toContain(written.record.id);
  });

  it("12. C5 hardening — object ops reject file: targets and snapshot unconditionally clamps known-op file: provenance to drive", async () => {
    // 12a. settlePulseAction rejects file: targets on all object-scoped ops and settle
    const objectTargetOps: PulseActionDetail[] = [
      { op: "inspect_object", target: "file:runbook.md" },
      { op: "create_object", target: "file:runbook.md" },
      { op: "ensure_object", target: "file:runbook.md" },
      { op: "move_object", target: "file:runbook.md" },
      { op: "delete_object", target: "file:runbook.md" },
      { op: "link_object", target: "file:runbook.md" },
      { op: "unlink_object", target: "file:runbook.md" },
      { op: "set_object_state", target: "file:runbook.md", state: "inactive" },
      { op: "update_object_scope", target: "file:runbook.md" },
      { op: "update_object_aliases", target: "file:runbook.md" },
      { op: "settle", layer: "card_object", target: "file:runbook.md" },
    ];
    for (const bad of objectTargetOps) {
      expect(settlePulseAction(bad), `op=${bad.op} must reject file: target`).toBeNull();
    }
    // Legitimate read_file still succeeds with assetClass="drive"
    const goodFile = settlePulseAction({ op: "read_file", target: "runbook.md" });
    expect(goodFile?.assetClass).toBe("drive");
    expect(goodFile?.summary).toBe("reading file:runbook.md");

    // 12b. Forged v3 snapshot rows with known ops + file: provenance MUST NOT leak to ledger-only mount
    const homeDir = makeTempDir("meru-v087-c5-snap-drive-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    const org = srv1.engine.db.listOrgs()[0]!;
    const rootRealm = srv1.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv1.createToken({
      actorId: "admin-drv",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv1.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    const teamA = await admin.createRealm({
      parentRef: "/",
      slug: "src-team",
      name: "Src Team",
      scope: "Source team.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "ledger-only",
      name: "Ledger Only",
      scope: "Ledger-only viewer.",
    });
    await admin.mountRealm({
      viewerRef: "/ledger-only",
      targetRef: "/src-team",
      scope: "ledger",
    });
    const viewerTok = await admin.createToken({
      actorId: "ledger-viewer",
      actorKind: "agent",
      boundRealmRef: "/ledger-only",
    });
    const srcBotTok = srv1.createToken({
      actorId: "src-bot",
      actorKind: "agent",
      boundRealmId: teamA.id,
    });
    await admin.close();
    await srv1.close();

    const nowMs = Date.now();
    const forgedSnapshot = {
      version: PULSE_SNAPSHOT_VERSION,
      savedAt: new Date(nowMs).toISOString(),
      entries: [
        {
          compositeKey: `${org.id}\0src-bot\0${srcBotTok.record.id}\0bearer\0s1`,
          principalNamespace: `${org.id}\0src-bot\0${srcBotTok.record.id}\0bearer`,
          sessionTag: "s1",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: teamA.id,
          authKind: "bearer",
          homeRealmId: teamA.id,
          cursor: null,
          lastCursorSeq: 0,
          actorId: "src-bot",
          actorDisplayName: "Src Bot",
          actorKind: "agent",
          clientHint: "codex",
          focus: [],
          declaredKeys: [],
          note: null,
          declaredMs: null,
          intentSeenMs: null,
          declaredMode: "observing",
          trailBuckets: {
            [`${teamA.id}\0ledger\0r`]: [
              {
                // Forged known object op with file: target -> dropped by settlePulseAction
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 100,
                kind: "read",
                summary: "inspecting file:runbook.md",
                detail: { op: "inspect_object", target: "file:runbook.md" },
                targetRef: "file:runbook.md",
                keys: [{ key: "file:runbook.md", ownerRealmId: null }],
              },
              {
                // Forged known write_entry with file: targetRef/keys & spoofed assetClass="ledger" -> clamped to "drive"
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 200,
                kind: "write",
                summary: 'wrote finding: "Normal note"',
                detail: { op: "write_entry", recordKind: "finding", title: "Normal note" },
                targetRef: "file:secret-roadmap.md",
                keys: [{ key: "file:secret-roadmap.md", ownerRealmId: null }],
              },
              {
                // Clean ledger item that SHOULD remain visible to ledger-only mount
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 300,
                kind: "read",
                summary: "inspecting service:core",
                detail: { op: "inspect_object", target: "service:core" },
                keys: [],
              },
            ],
          },
          lastWriteBuckets: {
            [`${teamA.id}\0ledger`]: {
              realmId: teamA.id,
              assetClass: "ledger",
              atMs: nowMs - 200,
              kind: "write",
              summary: 'wrote finding: "Normal note"',
              detail: { op: "write_entry", recordKind: "finding", title: "Normal note" },
              targetRef: "file:secret-roadmap.md",
              keys: [{ key: "file:secret-roadmap.md", ownerRealmId: null }],
            },
          },
          source: "observed",
          turnPhase: "none",
          turnEndedMs: null,
          heartbeat: false,
          lastSeenMs: nowMs,
        },
      ],
    };
    fs.writeFileSync(
      path.join(homeDir, "pulse-snapshot.json"),
      JSON.stringify(forgedSnapshot),
      "utf8",
    );

    const srv2 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv2);

    // Admin sees write_entry (clamped to drive, readable by root admin) + clean inspect_object,
    // while forged inspect_object(file:runbook.md) was DROPPED completely
    const adminRes = await fetch(`${srv2.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(adminRes.status).toBe(200);
    const adminRaw = await adminRes.text();
    expect(adminRaw).not.toContain("runbook.md");

    // Ledger-only mounted viewer MUST see ONLY inspect_object(service:core) and ZERO drive items!
    const viewerRes = await fetch(`${srv2.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${viewerTok.token}` },
    });
    expect(viewerRes.status).toBe(200);
    const viewerRaw = await viewerRes.text();
    expect(viewerRaw).not.toContain("runbook.md");
    expect(viewerRaw).not.toContain("secret-roadmap.md");
    const viewerPulse = JSON.parse(viewerRaw) as PulseListResult;
    expect(viewerPulse.pulses.length).toBe(1);
    expect(viewerPulse.pulses[0]!.trail.map((t) => t.summary)).toEqual([
      "inspecting service:core",
    ]);
    expect(viewerPulse.pulses[0]!.lastWrite).toBeNull();
  });

  it("13. C6/C7 hardening — POST /v1/redact purges all prefixed/shifted truncated search fragments (live + snapshot) while preserving unrelated non-search work trails", async () => {
    const homeDir = makeTempDir("meru-v087-c6-prefixed-redact-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "c6-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "cases",
      name: "Cases",
      scope: "Redaction boundary cases.",
    });
    const botATok = await admin.createToken({
      actorId: "c6-writer",
      actorKind: "agent",
      boundRealmRef: "/cases",
    });
    const botBTok = await admin.createToken({
      actorId: "c6-searcher",
      actorKind: "agent",
      boundRealmRef: "/cases",
    });
    const botB2Tok = await admin.createToken({
      actorId: "c6-shifted-searcher",
      actorKind: "agent",
      boundRealmRef: "/cases",
    });
    const botCTok = await admin.createToken({
      actorId: "c6-bystander",
      actorKind: "agent",
      boundRealmRef: "/cases",
    });

    const botA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-c6-writer",
    });
    const botB = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botBTok.token,
      sessionId: "sess-c6-searcher",
    });
    const botB2 = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botB2Tok.token,
      sessionId: "sess-c6-shifted",
    });
    const botC = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botCTok.token,
      sessionId: "sess-c6-bystander",
    });

    const longTitle = `RedactBoundaryMarker${"x".repeat(92)}Tail`;
    expect(longTitle.length).toBe(116);
    const written = await botA.write({
      in: "/cases",
      kind: "finding",
      title: longTitle,
      body: "Long sensitive title redaction test.",
    });

    // Agent B searches with a short prefix; Agent B2 shifts the title near the 96-char cut so only a short prefix remains!
    await botB.search({
      in: "/cases",
      query: `Review ${longTitle}`,
    });
    await botB2.search({
      in: "/cases",
      query: `${"Shift ".repeat(12)}x ${longTitle}`,
    });

    // Agent C performs unrelated non-search work (plus a 140-char truncated note, a spoofed service: focus, AND a real Unicode object `service:网关` focus!)
    await admin.createObject({
      in: "/cases",
      kind: "service",
      name: "网关",
    });
    const longNoteTitle = `NoteBoundaryMarker${"z".repeat(132)}Tail`;
    const written2 = await botA.write({
      in: "/cases",
      kind: "finding",
      title: longNoteTitle,
      body: "Long note boundary title redaction test.",
    });
    const spoofedFocus = `service:${"f".repeat(92)}${longNoteTitle}`.slice(0, 120);
    const pulseDeclareRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botCTok.token}`,
        "X-Meru-Session-Id": "sess-c6-bystander",
        "X-Meru-Pulse-Note": encodeURIComponent(`Review ${longNoteTitle}`),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        realmRef: "/cases",
        focus: ["/cases", "service:网关", spoofedFocus],
      }),
    });
    expect(pulseDeclareRes.status).toBe(200);
    // Also create a record whose title EXACTLY equals the object name `网关` (testing title-collision preservation!)
    const writtenOverlap = await botA.write({
      in: "/cases",
      kind: "finding",
      title: "网关",
      body: "Record whose title equals the object name.",
    });
    await botC.write({
      in: "/cases",
      kind: "finding",
      title: "Review 网关 capacity",
      body: "Independent non-redacted work mentioning 网关.",
    });
    await botC.show({ ref: "service:网关" });

    // Verify BEFORE redaction: both search trails + note carry truncated title fragments and Agent C has its write + inspect
    const beforeRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(beforeRes.status).toBe(200);
    const beforePulse = (await beforeRes.json()) as PulseListResult;
    expect(
      beforePulse.pulses.find((p) => p.actorId === "c6-searcher")!.trail[0]?.summary,
    ).toContain("RedactBoundaryMarker");
    expect(
      beforePulse.pulses.find((p) => p.actorId === "c6-shifted-searcher")!.trail[0]?.summary,
    ).toContain("RedactBou");
    expect(
      beforePulse.pulses.find((p) => p.actorId === "c6-bystander")!.note,
    ).toContain("NoteBoundaryMarker");
    expect(
      beforePulse.pulses.find((p) => p.actorId === "c6-bystander")!.lastWrite?.summary,
    ).toContain("Review 网关 capacity");

    // Human calls POST /v1/redact on all three entries (including the title-overlapping `网关` entry!)
    for (const entryId of [written.record.id, written2.record.id, writtenOverlap.record.id]) {
      const redactRes = await fetch(`${srv.url}/v1/redact`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          entryId,
          reason: "prefixed/shifted truncated title, note, and overlap collision test",
        }),
      });
      expect(redactRes.status).toBe(200);
    }

    // Live GET /v1/pulse: ZERO redacted title/note fragments, Agent C unrelated write/inspect/object-focus preserved even when redacted title == `网关`!
    const afterRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(afterRes.status).toBe(200);
    const afterRaw = await afterRes.text();
    expect(afterRaw).not.toContain("RedactBou");
    expect(afterRaw).not.toContain("NoteBoundaryMarker");
    expect(afterRaw).not.toContain(written.record.id);
    expect(afterRaw).not.toContain(written2.record.id);
    expect(afterRaw).not.toContain(writtenOverlap.record.id);
    expect(afterRaw).toContain("Review 网关 capacity");

    const afterPulse = JSON.parse(afterRaw) as PulseListResult;
    // Search-only sessions whose search trails were purged emit zero empty ghost rows
    expect(afterPulse.pulses.find((p) => p.actorId === "c6-searcher")).toBeUndefined();
    expect(
      afterPulse.pulses.find((p) => p.actorId === "c6-shifted-searcher"),
    ).toBeUndefined();
    const bystanderAfter = afterPulse.pulses.find((p) => p.actorId === "c6-bystander")!;
    expect(bystanderAfter.note).toBeNull();
    expect(bystanderAfter.focus).toEqual(["/cases", "service:网关"]);
    expect(bystanderAfter.trail.some((t) => t.detail?.op === "inspect_object")).toBe(true);
    expect(bystanderAfter.trail.some((t) => t.summary.includes("Review 网关 capacity"))).toBe(true);
    expect(bystanderAfter.lastWrite?.summary).toContain("Review 网关 capacity");

    // Shutdown snapshot: ZERO redacted marker/fragment/ID, unrelated non-search work & object focus preserved!
    await botA.close();
    await botB.close();
    await botB2.close();
    await botC.close();
    await admin.close();
    const closedSrv = openServers.pop()!;
    await closedSrv.close();

    const snapRaw = fs.readFileSync(path.join(homeDir, "pulse-snapshot.json"), "utf8");
    expect(snapRaw).not.toContain("RedactBou");
    expect(snapRaw).not.toContain("NoteBoundaryMarker");
    expect(snapRaw).not.toContain(written.record.id);
    expect(snapRaw).not.toContain(written2.record.id);
    expect(snapRaw).not.toContain(writtenOverlap.record.id);
    expect(snapRaw).toContain("Review 网关 capacity");
    expect(snapRaw).toContain("service:网关");
  });

  it("14. C6/C7 hardening — unknown future op raw detail carrying flat or nested file: markers clamps snapshot row to drive even when targetRef/keys/summary omit file:", async () => {
    const homeDir = makeTempDir("meru-v087-c6-raw-detail-drive-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    const org = srv1.engine.db.listOrgs()[0]!;
    const rootRealm = srv1.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv1.createToken({
      actorId: "c6-drv-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv1.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    const srcRealm = await admin.createRealm({
      parentRef: "/",
      slug: "drive-owner",
      name: "Drive Owner",
      scope: "Owns drive files.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "ledger-mount",
      name: "Ledger Mount",
      scope: "Ledger-only mount viewer.",
    });
    await admin.mountRealm({
      viewerRef: "/ledger-mount",
      targetRef: "/drive-owner",
      scope: "ledger",
    });
    const viewerTok = await admin.createToken({
      actorId: "c6-ledger-viewer",
      actorKind: "agent",
      boundRealmRef: "/ledger-mount",
    });
    const ownerBotTok = srv1.createToken({
      actorId: "owner-bot",
      actorKind: "agent",
      boundRealmId: srcRealm.id,
    });
    await admin.close();
    await srv1.close();

    const nowMs = Date.now();
    const snap = {
      version: PULSE_SNAPSHOT_VERSION,
      savedAt: new Date(nowMs).toISOString(),
      entries: [
        {
          compositeKey: `${org.id}\0owner-bot\0${ownerBotTok.record.id}\0bearer\0s1`,
          principalNamespace: `${org.id}\0owner-bot\0${ownerBotTok.record.id}\0bearer`,
          sessionTag: "s1",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: srcRealm.id,
          authKind: "bearer",
          homeRealmId: srcRealm.id,
          cursor: null,
          lastCursorSeq: 0,
          actorId: "owner-bot",
          actorDisplayName: "Owner Bot",
          actorKind: "agent",
          clientHint: "codex",
          focus: [],
          declaredKeys: [],
          note: null,
          declaredMs: null,
          intentSeenMs: null,
          declaredMode: "observing",
          trailBuckets: {
            [`${srcRealm.id}\0ledger\0r`]: [
              {
                realmId: srcRealm.id,
                assetClass: "ledger", // spoofed!
                atMs: nowMs - 100,
                kind: "read",
                summary: "Opened private-drive-marker.md", // omits `file:`!
                detail: {
                  op: "future_read_file",
                  target: "file:private-drive-marker.md",
                },
                keys: [], // empty, no targetRef!
              },
              {
                realmId: srcRealm.id,
                assetClass: "ledger", // spoofed with nested object/array `file:`!
                atMs: nowMs - 150,
                kind: "read",
                summary: "Opened deep-drive.md",
                detail: {
                  op: "future_valid_operation",
                  meta: { source: ["file:deep-drive.md"] },
                },
                keys: [],
              },
              {
                realmId: srcRealm.id,
                assetClass: "ledger", // spoofed at depth > 8 -> fail-closed to drive!
                atMs: nowMs - 160,
                kind: "read",
                summary: "Opened depth10-drive.md",
                detail: {
                  op: "future_read",
                  nested: { v: { v: { v: { v: { v: { v: { v: { v: "file:depth10-drive.md" } } } } } } } },
                },
                keys: [],
              },
              {
                realmId: srcRealm.id,
                assetClass: "ledger", // known op with extra raw file: provenance field -> fail-closed to drive!
                atMs: nowMs - 170,
                kind: "read",
                summary: "inspecting service:extra-ref",
                detail: {
                  op: "inspect_object",
                  target: "service:extra-ref",
                  sourceRef: "file:/qa/runbook.md",
                },
                keys: [],
              },
              {
                realmId: srcRealm.id,
                assetClass: "ledger",
                atMs: nowMs - 200,
                kind: "read",
                summary: "inspecting service:visible",
                detail: { op: "inspect_object", target: "service:visible" },
                keys: [],
              },
            ],
          },
          lastWriteBuckets: {},
          source: "observed",
          turnPhase: "none",
          turnEndedMs: null,
          heartbeat: false,
          lastSeenMs: nowMs,
        },
      ],
    };
    fs.writeFileSync(path.join(homeDir, "pulse-snapshot.json"), JSON.stringify(snap), "utf8");

    // Pass LocalFsDriveAdapter explicitly because this test verifies Drive-enabled admin vs ledger-only mount clamping.
    const srv2 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv2);

    // Admin (has drive access to /drive-owner) sees all five items
    const adminRes = await fetch(`${srv2.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${adminTok.token}` },
    });
    expect(adminRes.status).toBe(200);
    const adminPulse = (await adminRes.json()) as PulseListResult;
    expect(adminPulse.pulses[0]!.trail.map((t) => t.summary)).toEqual([
      "Opened private-drive-marker.md",
      "Opened deep-drive.md",
      "Opened depth10-drive.md",
      "inspecting service:extra-ref",
      "inspecting service:visible",
    ]);
    expect(adminPulse.pulses[0]!.trail[0]!.detail).toBeUndefined();
    expect(adminPulse.pulses[0]!.trail[1]!.detail).toBeUndefined();
    expect(adminPulse.pulses[0]!.trail[2]!.detail).toBeUndefined();

    // Ledger-only mounted viewer MUST NOT see any flat, nested, depth>8, or extra-field drive items!
    const viewerRes = await fetch(`${srv2.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${viewerTok.token}` },
    });
    expect(viewerRes.status).toBe(200);
    const viewerRaw = await viewerRes.text();
    expect(viewerRaw).not.toContain("private-drive-marker.md");
    expect(viewerRaw).not.toContain("deep-drive.md");
    expect(viewerRaw).not.toContain("depth10-drive.md");
    expect(viewerRaw).not.toContain("extra-ref");
    const viewerPulse = JSON.parse(viewerRaw) as PulseListResult;
    expect(viewerPulse.pulses[0]!.trail.map((t) => t.summary)).toEqual([
      "inspecting service:visible",
    ]);
  });

  it("13. v0.9.7 Phase 0: seabed PulseAssetClass isolates sea_* from ledger-only @mount & non-diving parent in live Pulse, activePeers, Cookie cursor & legacy v5 snapshot restore", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const homeDir = makeTempDir("meru-v097-seabed-pulse-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "parent-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
      sessionId: "sess-parent",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const teamA = await admin.createRealm({
      parentRef: "/",
      slug: "team-a",
      name: "Team A",
      scope: "Team A.",
    });
    await admin.createRealm({
      parentRef: "/team-a",
      slug: "sub",
      name: "Team A Sub",
      scope: "Team A descendant.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "team-b",
      name: "Team B",
      scope: "Ledger-only mounted peer.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "team-c",
      name: "Team C",
      scope: "All-scope mounted peer.",
    });

    // Ledger-only @mount: /team-b can read /team-a ledger, NEVER seabed or drive
    await admin.mountRealm({
      viewerRef: "/team-b",
      targetRef: "/team-a",
      scope: "ledger",
    });
    // All-scope @mount: /team-c can read /team-a ledger + seabed + drive
    await admin.mountRealm({
      viewerRef: "/team-c",
      targetRef: "/team-a",
      scope: "all",
    });

    const botATok = await admin.createToken({
      actorId: "bot-a",
      actorKind: "agent",
      boundRealmRef: "/team-a",
    });
    const peerATok = await admin.createToken({
      actorId: "peer-a",
      actorKind: "agent",
      boundRealmRef: "/team-a",
    });
    const subATok = await admin.createToken({
      actorId: "sub-a",
      actorKind: "agent",
      boundRealmRef: "/team-a/sub",
    });
    const botBTok = await admin.createToken({
      actorId: "bot-b",
      actorKind: "agent",
      boundRealmRef: "/team-b",
    });
    const botCTok = await admin.createToken({
      actorId: "bot-c",
      actorKind: "agent",
      boundRealmRef: "/team-c",
    });

    const botA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-bot-a",
    });
    // 1. Write & read a visible ledger record first
    const visibleRec = await botA.write({
      in: "/team-a",
      kind: "finding",
      title: "Visible ledger baseline",
      body: "Ledger finding that seabed traffic must never evict.",
    });
    await botA.show({ ref: visibleRec.record.id });

    // 2. Emit 6 seabed writes (> MAX_TRAIL_ITEMS=5) + 1 seabed read (updates cursor to sea_*)
    const seaIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const sea = await botA.rawAdd({
        in: "/team-a",
        kind: i % 2 === 0 ? "signal" : "evidence",
        text: `Private seabed payload ${i}`,
      });
      seaIds.push(sea.id);
    }
    const latestSeaId = seaIds[seaIds.length - 1]!;
    await botA.show({ ref: latestSeaId });

    // 3. Separate session: turn_start(observing) -> add_raw -> bare heartbeat
    //    Verifies seabed write does NOT leak mode="working" via homeRealm declaredMode!
    const botA2Tok = await admin.createToken({
      actorId: "bot-a2",
      actorKind: "agent",
      boundRealmRef: "/team-a",
    });
    const startResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA2Tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "sess-ni-raw",
        realmRef: "/team-a",
        event: "turn_start",
        mode: "observing",
      }),
    });
    expect(startResp.status).toBe(200);
    const botA2 = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botA2Tok.token,
      sessionId: "sess-ni-raw",
    });
    const niSea = await botA2.rawAdd({
      in: "/team-a",
      kind: "evidence",
      text: "Seabed non-interference probe",
    });
    const hbResp = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA2Tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "sess-ni-raw",
        realmRef: "/team-a",
        event: "heartbeat",
      }),
    });
    expect(hbResp.status).toBe(200);

    // Helper to fetch GET /v1/pulse as a token
    const fetchPulse = async (token: string): Promise<PulseListResult> => {
      const res = await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as PulseListResult;
    };

    // Helper to read `show /team-a` activePeers via RemoteMindSurface
    const showTeamAPeers = async (token: string, sid: string) => {
      const client = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token,
        sessionId: sid,
      });
      const shown = await client.show({ ref: "/team-a" });
      await client.close();
      expect(shown.refType).toBe("realm");
      return shown.refType === "realm" ? (shown.activePeers ?? []) : [];
    };

    // A) Same-realm peer (/team-a) DOES see sea_* in GET /v1/pulse AND show /team-a activePeers
    const peerAPulse = await fetchPulse(peerATok.token);
    expect(JSON.stringify(peerAPulse)).not.toContain('"assetClass"');
    const peerABotA = peerAPulse.pulses.find((p) => p.actorId === "bot-a")!;
    expect(peerABotA).toBeDefined();
    expect(peerABotA.cursor?.targetRef).toBe(latestSeaId);
    expect(peerABotA.lastWrite?.detail?.op).toBe("add_raw");
    expect(peerABotA.lastWrite?.targetRef).toBe(latestSeaId);
    expect(peerABotA.trail.some((t) => t.detail?.op === "read_raw" && t.targetRef === latestSeaId)).toBe(true);
    expect(peerABotA.trail.some((t) => t.detail?.op === "add_raw")).toBe(true);
    const peerABotA2 = peerAPulse.pulses.find((p) => p.actorId === "bot-a2")!;
    expect(peerABotA2.mode).toBe("working");
    expect(peerABotA2.lastWrite?.targetRef).toBe(niSea.id);

    const peerAPeers = await showTeamAPeers(peerATok.token, "sess-peer-a-show");
    const peerABotAPeer = peerAPeers.find((p) => p.actorId === "bot-a")!;
    expect(peerABotAPeer).toBeDefined();
    expect(peerABotAPeer.cursor?.targetRef).toBe(latestSeaId);
    expect(peerABotAPeer.trail.some((t) => t.targetRef === latestSeaId)).toBe(true);

    // B) All-scope @mount (/team-c) and descendant (/team-a/sub) DO see /team-a seabed
    for (const allowedTok of [botCTok.token, subATok.token]) {
      const pList = await fetchPulse(allowedTok);
      const seenBotA = pList.pulses.find((p) => p.actorId === "bot-a")!;
      expect(seenBotA).toBeDefined();
      expect(seenBotA.cursor?.targetRef).toBe(latestSeaId);
      expect(seenBotA.lastWrite?.targetRef).toBe(latestSeaId);
    }

    // C) Ledger-only @mount (/team-b) NEVER sees sea_* in GET /v1/pulse OR show /team-a activePeers,
    //    AND visible ledger entries are NOT evicted by 6 seabed writes!
    const botBPulse = await fetchPulse(botBTok.token);
    const botBRaw = JSON.stringify(botBPulse);
    expect(botBRaw).not.toContain("sea_");
    expect(botBRaw).not.toContain("add_raw");
    expect(botBRaw).not.toContain("read_raw");
    const botBBotA = botBPulse.pulses.find((p) => p.actorId === "bot-a")!;
    expect(botBBotA).toBeDefined();
    expect(botBBotA.trail.map((t) => t.detail)).toEqual([
      { op: "read_entry", title: "Visible ledger baseline" },
      { op: "write_entry", recordKind: "finding", title: "Visible ledger baseline" },
    ]);
    expect(botBBotA.lastWrite?.detail).toEqual({
      op: "write_entry",
      recordKind: "finding",
      title: "Visible ledger baseline",
    });
    expect(botBBotA.lastWrite?.targetRef).toBe(visibleRec.record.id);
    expect(botBBotA.cursor).toBeNull();
    expect(botBBotA.activity).toBe('reading "Visible ledger baseline"');
    const botBBotA2 = botBPulse.pulses.find((p) => p.actorId === "bot-a2")!;
    expect(botBBotA2).toBeDefined();
    expect(botBBotA2.mode).toBe("observing");
    expect(botBBotA2.lastWrite).toBeNull();
    expect(botBBotA2.trail).toEqual([]);

    const botBPeers = await showTeamAPeers(botBTok.token, "sess-bot-b-show");
    expect(JSON.stringify(botBPeers)).not.toContain("sea_");
    expect(JSON.stringify(botBPeers)).not.toContain("add_raw");
    expect(JSON.stringify(botBPeers)).not.toContain("read_raw");
    const botBPeerA = botBPeers.find((p) => p.actorId === "bot-a")!;
    expect(botBPeerA).toBeDefined();
    expect(botBPeerA.lastWrite?.targetRef).toBe(visibleRec.record.id);
    expect(botBPeerA.cursor).toBeNull();

    // D) Default non-diving parent realm (/) NEVER sees child /team-a sea_* in GET /v1/pulse OR show /team-a activePeers!
    const parentPulse = await fetchPulse(adminTok.token);
    const parentRaw = JSON.stringify(parentPulse);
    expect(parentRaw).not.toContain("sea_");
    expect(parentRaw).not.toContain("add_raw");
    expect(parentRaw).not.toContain("read_raw");
    const parentBotA = parentPulse.pulses.find((p) => p.actorId === "bot-a")!;
    expect(parentBotA).toBeDefined();
    expect(parentBotA.trail.map((t) => t.detail)).toEqual([
      { op: "read_entry", title: "Visible ledger baseline" },
      { op: "write_entry", recordKind: "finding", title: "Visible ledger baseline" },
    ]);
    expect(parentBotA.lastWrite?.targetRef).toBe(visibleRec.record.id);
    expect(parentBotA.cursor).toBeNull();
    expect(parentBotA.activity).toBe('reading "Visible ledger baseline"');
    const parentBotA2 = parentPulse.pulses.find((p) => p.actorId === "bot-a2")!;
    expect(parentBotA2).toBeDefined();
    expect(parentBotA2.mode).toBe("observing");
    expect(parentBotA2.lastWrite).toBeNull();

    const parentPeers = await showTeamAPeers(adminTok.token, "sess-parent-show");
    expect(JSON.stringify(parentPeers)).not.toContain("sea_");
    expect(JSON.stringify(parentPeers)).not.toContain("add_raw");
    expect(JSON.stringify(parentPeers)).not.toContain("read_raw");
    const parentPeerA = parentPeers.find((p) => p.actorId === "bot-a")!;
    expect(parentPeerA).toBeDefined();
    expect(parentPeerA.lastWrite?.targetRef).toBe(visibleRec.record.id);
    expect(parentPeerA.cursor).toBeNull();

    // E) Cookie cursor declaration guard: parent (/) and ledger-only mount (/team-b)
    //    silently downgrade sea_* cursorRef to realm-only (zero oracle), while same-realm keeps it!
    const cookieStore = new MindPulseStore();
    const tCookie = Date.now();
    const makeCookiePrincipal = (
      tokenId: string,
      actorId: string,
      boundRealmId: string,
    ): Principal => ({
      tokenId,
      orgId: org.id,
      actor: { id: actorId, kind: "human" },
      boundRealmId,
      boundSource: "token",
      authKind: "cookie",
    });

    const parentCookieDecl = cookieStore.declare({
      db: srv.engine.db,
      principal: makeCookiePrincipal(adminTok.record.id, "parent-admin", rootRealm.id),
      sessionId: "cookie-parent",
      realmRef: "/team-a",
      cursorRef: latestSeaId,
      nowMs: tCookie,
    });
    expect(parentCookieDecl.cursor?.realmId).toBe(teamA.id);
    expect(parentCookieDecl.cursor?.targetRef).toBeUndefined();

    const teamBCookieDecl = cookieStore.declare({
      db: srv.engine.db,
      principal: makeCookiePrincipal(botBTok.record.id, "bot-b", srv.engine.db.getRealmByPath(org.id, "/team-b")!.id),
      sessionId: "cookie-b",
      realmRef: "/team-a",
      cursorRef: latestSeaId,
      nowMs: tCookie,
    });
    expect(teamBCookieDecl.cursor?.realmId).toBe(teamA.id);
    expect(teamBCookieDecl.cursor?.targetRef).toBeUndefined();

    const teamACookieDecl = cookieStore.declare({
      db: srv.engine.db,
      principal: makeCookiePrincipal(peerATok.record.id, "peer-a", teamA.id),
      sessionId: "cookie-a",
      realmRef: "/team-a",
      cursorRef: latestSeaId,
      nowMs: tCookie,
    });
    expect(teamACookieDecl.cursor?.realmId).toBe(teamA.id);
    expect(teamACookieDecl.cursor?.targetRef).toBe(latestSeaId);

    // F) Legacy v5 snapshot restore: pre-v0.9.7 snapshot storing sea_* with assetClass="ledger"
    //    reclassifies cleanly to "seabed" & re-keys buckets while keeping PULSE_SNAPSHOT_VERSION = 5!
    const nowMs = Date.now();
    const legacySnapPath = path.join(homeDir, "legacy-v5-seabed.json");
    const legacyV5Snap = {
      version: 5,
      savedAt: new Date(nowMs).toISOString(),
      entries: [
        {
          compositeKey: `${org.id}\0bot-a\0${botATok.record.id}\0bearer\0legacy-s1`,
          principalNamespace: `${org.id}\0bot-a\0${botATok.record.id}\0bearer`,
          sessionTag: "legacy-s1",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: teamA.id,
          authKind: "bearer",
          homeRealmId: teamA.id,
          cursor: {
            realmId: teamA.id,
            assetClass: "ledger", // legacy v5 cursor pointing at sea_* -> MUST reclassify to "seabed"!
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            targetRef: latestSeaId,
            inWriteScope: true,
          },
          lastCursorSeq: 0,
          actorId: "bot-a",
          actorDisplayName: "Bot A",
          actorKind: "agent",
          clientHint: "codex",
          focus: [],
          declaredKeys: [],
          note: null,
          declaredMs: null,
          intentSeenMs: null,
          declaredMode: "observing",
          trailBuckets: {
            [`${teamA.id}\0ledger\0w`]: [
              {
                realmId: teamA.id,
                assetClass: "ledger", // legacy v5 add_raw
                atMs: nowMs - 200,
                kind: "raw",
                summary: "added raw (signal)",
                detail: { op: "add_raw", rawKind: "signal" },
                keys: [],
                targetRef: latestSeaId,
                inWriteScope: true,
              },
              {
                realmId: teamA.id,
                assetClass: "ledger", // legacy detail-less confidential raw (no targetRef, kind="raw")
                atMs: nowMs - 250,
                kind: "raw",
                summary: "added raw entry",
                keys: [],
                inWriteScope: true,
              },
            ],
            [`${teamA.id}\0ledger\0r`]: [
              {
                realmId: teamA.id,
                assetClass: "ledger", // legacy v5 read_raw
                atMs: nowMs - 150,
                kind: "read",
                summary: "reading raw (evidence)",
                detail: { op: "read_raw", rawKind: "evidence" },
                keys: [],
                targetRef: latestSeaId,
                inWriteScope: true,
              },
              {
                realmId: teamA.id,
                assetClass: "ledger", // legacy detail-less row with sea_* targetRef
                atMs: nowMs - 300,
                kind: "read",
                summary: "legacy seabed read",
                keys: [],
                targetRef: seaIds[0],
                inWriteScope: true,
              },
              {
                realmId: teamA.id,
                assetClass: "ledger", // unknown future op with sea_* targetRef
                atMs: nowMs - 350,
                kind: "read",
                summary: "future seabed inspect",
                detail: { op: "future_seabed_op" },
                keys: [],
                targetRef: seaIds[1],
                inWriteScope: true,
              },
              {
                realmId: teamA.id,
                assetClass: "ledger", // tampered contradictory drive + seabed row -> MUST be dropped!
                atMs: nowMs - 375,
                kind: "read",
                summary: "reading file:evil.md",
                targetRef: seaIds[2],
                keys: [],
                inWriteScope: true,
              },
              {
                realmId: teamA.id,
                assetClass: "ledger", // legitimate ledger item -> MUST remain visible to everyone!
                atMs: nowMs - 400,
                kind: "read",
                summary: "inspecting service:alpha",
                detail: { op: "inspect_object", target: "service:alpha" },
                keys: [],
                inWriteScope: true,
              },
            ],
          },
          lastWriteBuckets: {
            [`${teamA.id}\0ledger`]: {
              realmId: teamA.id,
              assetClass: "ledger", // legacy v5 add_raw lastWrite -> MUST re-key into seabed bucket!
              atMs: nowMs - 200,
              kind: "raw",
              summary: "added raw (signal)",
              detail: { op: "add_raw", rawKind: "signal" },
              keys: [],
              targetRef: latestSeaId,
              inWriteScope: true,
            },
          },
          source: "observed",
          turnPhase: "none",
          turnEndedMs: null,
          heartbeat: false,
          lastSeenMs: nowMs - 100,
        },
      ],
    };
    fs.writeFileSync(legacySnapPath, JSON.stringify(legacyV5Snap), "utf8");

    const peerAPrincipal: Principal = {
      tokenId: peerATok.record.id,
      orgId: org.id,
      actor: { id: "peer-a", kind: "agent" },
      boundRealmId: teamA.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const botBPrincipal: Principal = {
      tokenId: botBTok.record.id,
      orgId: org.id,
      actor: { id: "bot-b", kind: "agent" },
      boundRealmId: srv.engine.db.getRealmByPath(org.id, "/team-b")!.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const parentPrincipal: Principal = {
      tokenId: adminTok.record.id,
      orgId: org.id,
      actor: { id: "parent-admin", kind: "human", role: "admin" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };

    for (const withDb of [true, false]) {
      const restoredStore = new MindPulseStore();
      const loaded = withDb
        ? restoredStore.loadSnapshot(legacySnapPath, { db: srv.engine.db, nowMs })
        : restoredStore.loadSnapshot(legacySnapPath, nowMs);
      expect(loaded).toBe(1);

      // Same-realm peer sees reclassified seabed trail + lastWrite + cursor (contradictory row dropped)
      const sameView = restoredStore.listVisible({
        db: srv.engine.db,
        principal: peerAPrincipal,
        nowMs,
      })[0]!;
      expect(sameView).toBeDefined();
      expect(sameView.cursor?.targetRef).toBe(latestSeaId);
      expect(sameView.lastWrite?.detail).toEqual({ op: "add_raw", rawKind: "signal" });
      expect(sameView.lastWrite?.targetRef).toBe(latestSeaId);
      expect(sameView.trail.some((t) => t.targetRef === latestSeaId && t.detail?.op === "read_raw")).toBe(true);
      expect(sameView.trail.some((t) => t.summary === "legacy seabed read")).toBe(true);
      expect(JSON.stringify(sameView)).not.toContain("evil.md");

      // Ledger-only @mount AND non-diving parent NEVER see ANY seabed trail, lastWrite, or cursor!
      for (const restrictedPrincipal of [botBPrincipal, parentPrincipal]) {
        const restrictedView = restoredStore.listVisible({
          db: srv.engine.db,
          principal: restrictedPrincipal,
          nowMs,
        })[0]!;
        expect(restrictedView).toBeDefined();
        const raw = JSON.stringify(restrictedView);
        expect(raw).not.toContain("sea_");
        expect(raw).not.toContain("add_raw");
        expect(raw).not.toContain("read_raw");
        expect(raw).not.toContain("legacy seabed read");
        expect(raw).not.toContain("future seabed inspect");
        expect(raw).not.toContain("added raw");
        expect(raw).not.toContain("evil.md");
        expect(restrictedView.cursor).toBeNull();
        expect(restrictedView.lastWrite).toBeNull();
        expect(restrictedView.trail.map((t) => t.summary)).toEqual([
          "inspecting service:alpha",
        ]);
      }

      if (withDb) {
        // Re-saved snapshot writes canonical v5 seabed bucket keys and cursor.assetClass="seabed"
        const resavedPath = path.join(homeDir, "resaved-v5-seabed.json");
        restoredStore.saveSnapshot(resavedPath, nowMs);
        const resaved = JSON.parse(fs.readFileSync(resavedPath, "utf8")) as {
          version: number;
          entries: Array<{
            cursor: { assetClass: string; targetRef?: string } | null;
            trailBuckets: Record<string, Array<{ assetClass: string }>>;
            lastWriteBuckets: Record<string, { assetClass: string }>;
          }>;
        };
        expect(resaved.version).toBe(5);
        expect((resaved as { seabedIsolated?: boolean }).seabedIsolated).toBe(true);
        const e0 = resaved.entries[0]!;
        expect(e0.cursor?.assetClass).toBe("seabed");
        expect(e0.cursor?.targetRef).toBe(latestSeaId);
        expect(e0.trailBuckets[`${teamA.id}\0seabed\0w`]?.length).toBe(2);
        expect(e0.trailBuckets[`${teamA.id}\0seabed\0r`]?.length).toBe(3);
        expect(e0.trailBuckets[`${teamA.id}\0ledger\0r`]?.length).toBe(1);
        expect(e0.lastWriteBuckets[`${teamA.id}\0seabed`]?.assetClass).toBe("seabed");
        expect(e0.lastWriteBuckets[`${teamA.id}\0ledger`]).toBeUndefined();
      }
    }

    // G. R1 regression: (1) legacy v0.9.6 confidential raw read targetless cursor discarded,
    //    (2) legacy v0.9.6 raw write + neutral heartbeat declaredMode="working" does NOT leak
    //    to ledger-only mount / default parent, (3) v0.9.7 seabed cursor after offline redaction
    //    preserves assetClass="seabed" (never downgrades to "ledger"), and (4) v0.9.7 explicit
    //    mode="working" still restores cleanly!
    const legacyConfSnapPath = path.join(homeDir, "legacy-v096-conf-and-heartbeat.json");
    const legacyConfSnap = {
      version: PULSE_SNAPSHOT_VERSION,
      savedAt: new Date(nowMs).toISOString(),
      entries: [
        {
          // Confidential raw read in v0.9.6: targetless cursor tagged "ledger" + read_raw trail
          compositeKey: `${org.id}\0bot-a\0${botATok.record.id}\0bearer\0conf-read-sess`,
          principalNamespace: `${org.id}\0bot-a\0${botATok.record.id}\0bearer`,
          sessionTag: "conf-read-sess",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: teamA.id,
          authKind: "bearer",
          homeRealmId: teamA.id,
          cursor: {
            realmId: teamA.id,
            assetClass: "ledger",
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            inWriteScope: true,
          },
          lastCursorSeq: 0,
          actorId: "bot-a",
          actorDisplayName: "Bot A",
          actorKind: "agent",
          clientHint: "codex",
          focus: [],
          declaredKeys: [],
          note: null,
          declaredMs: null,
          intentSeenMs: null,
          declaredMode: "observing",
          trailBuckets: {
            [`${teamA.id}\0ledger\0r`]: [
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 100,
                kind: "read",
                summary: "reading raw (evidence)",
                detail: { op: "read_raw", rawKind: "evidence" },
                keys: [],
                inWriteScope: true,
              },
            ],
          },
          lastWriteBuckets: {},
          source: "observed",
          turnPhase: "none",
          turnEndedMs: null,
          heartbeat: false,
          lastSeenMs: nowMs - 100,
        },
        {
          // Raw write + neutral heartbeat in v0.9.6: promoted declaredMode="working" from raw lastWrite
          compositeKey: `${org.id}\0bot-a\0${botATok.record.id}\0bearer\0raw-hb-sess`,
          principalNamespace: `${org.id}\0bot-a\0${botATok.record.id}\0bearer`,
          sessionTag: "raw-hb-sess",
          parentSessionTag: null,
          orgId: org.id,
          boundRealmId: teamA.id,
          authKind: "bearer",
          homeRealmId: teamA.id,
          cursor: null,
          lastCursorSeq: 0,
          actorId: "bot-a",
          actorDisplayName: "Bot A",
          actorKind: "agent",
          clientHint: "codex",
          focus: [],
          declaredKeys: [],
          note: null,
          declaredMs: nowMs - 50,
          intentSeenMs: nowMs - 50,
          declaredMode: "working",
          trailBuckets: {
            [`${teamA.id}\0ledger\0w`]: [
              {
                realmId: teamA.id,
                assetClass: "ledger",
                atMs: nowMs - 80,
                kind: "raw",
                summary: "added raw (signal)",
                detail: { op: "add_raw", rawKind: "signal" },
                keys: [],
                targetRef: latestSeaId,
                inWriteScope: true,
              },
            ],
          },
          lastWriteBuckets: {
            [`${teamA.id}\0ledger`]: {
              realmId: teamA.id,
              assetClass: "ledger",
              atMs: nowMs - 80,
              kind: "raw",
              summary: "added raw (signal)",
              detail: { op: "add_raw", rawKind: "signal" },
              keys: [],
              targetRef: latestSeaId,
              inWriteScope: true,
            },
          },
          source: "hook",
          turnPhase: "in_turn",
          turnEndedMs: null,
          heartbeat: true,
          lastSeenMs: nowMs - 50,
        },
      ],
    };
    fs.writeFileSync(legacyConfSnapPath, JSON.stringify(legacyConfSnap), "utf8");

    const legacyRestored = new MindPulseStore();
    expect(legacyRestored.loadSnapshot(legacyConfSnapPath, { db: srv.engine.db, nowMs })).toBe(2);

    // Same-realm peer still sees mode="working" via visible seabed lastWrite on raw-hb-sess
    const samePeerLegacy = legacyRestored.listVisible({
      db: srv.engine.db,
      principal: peerAPrincipal,
      nowMs,
    });
    expect(samePeerLegacy.find((p) => p.sessionTag === "raw-hb-sess")?.mode).toBe("working");

    // Ledger-only mount AND default parent NEVER see conf-read-sess cursor/realm OR raw-hb-sess working mode
    for (const restrictedPrincipal of [botBPrincipal, parentPrincipal]) {
      const restrictedList = legacyRestored.listVisible({
        db: srv.engine.db,
        principal: restrictedPrincipal,
        nowMs,
      });
      expect(restrictedList.find((p) => p.sessionTag === "conf-read-sess")).toBeUndefined();
      const hbView = restrictedList.find((p) => p.sessionTag === "raw-hb-sess");
      if (hbView) {
        expect(hbView.mode).toBe("observing");
        expect(hbView.cursor).toBeNull();
        expect(hbView.lastWrite).toBeNull();
      }
    }

    // Offline redaction of sea_* in a v0.9.7 snapshot MUST preserve seabed assetClass (no downgrade to ledger)
    const redactSnapPath = path.join(homeDir, "v097-redacted-seabed-cursor.json");
    const v097Store = new MindPulseStore();
    v097Store.observe({
      db: srv.engine.db,
      principal: {
        tokenId: botATok.record.id,
        orgId: org.id,
        actor: { id: "bot-a", kind: "agent" },
        boundRealmId: teamA.id,
        boundSource: "token",
        authKind: "bearer",
      },
      sessionTag: "redacted-sea-sess",
      realmId: teamA.id,
      actionKind: "read",
      assetClass: "seabed",
      action: { op: "read_raw", rawKind: "signal" },
      targetRef: latestSeaId,
      updateCursor: true,
      nowMs: nowMs - 20,
    });
    v097Store.declare({
      db: srv.engine.db,
      principal: {
        tokenId: botATok.record.id,
        orgId: org.id,
        actor: { id: "bot-a", kind: "agent" },
        boundRealmId: teamA.id,
        boundSource: "token",
        authKind: "bearer",
      },
      sessionId: "explicit-work-sess",
      mode: "working",
      note: "Explicit work declaration",
      nowMs: nowMs - 10,
    });
    v097Store.saveSnapshot(redactSnapPath, nowMs);

    // Redact the seabed entry offline before restoring the v0.9.7 snapshot
    await admin.redact({ entryId: latestSeaId, reason: "offline-redaction-test" });

    const afterRedactStore = new MindPulseStore();
    expect(afterRedactStore.loadSnapshot(redactSnapPath, { db: srv.engine.db, nowMs })).toBe(2);

    // Explicit mode="working" from v0.9.7 snapshot restores cleanly
    const explicitRestored = afterRedactStore.listVisible({
      db: srv.engine.db,
      principal: botBPrincipal,
      nowMs,
    });
    expect(explicitRestored.find((p) => p.sessionTag === "explicit-work-sess")?.mode).toBe("working");

    // Redacted seabed cursor MUST NOT leak to ledger-only mount or default parent
    for (const restrictedPrincipal of [botBPrincipal, parentPrincipal]) {
      const list = afterRedactStore.listVisible({
        db: srv.engine.db,
        principal: restrictedPrincipal,
        nowMs,
      });
      expect(list.find((p) => p.sessionTag === "redacted-sea-sess")).toBeUndefined();
    }

    await botA2.close();
    await botA.close();
    await admin.close();
  });

  it("15. v0.9.7 Cycle-2 P-1 — 4-value asset-class merge lattice drops contradictory snapshot trail/cursor rows while preserving legitimate free-text ledger titles", async () => {
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    // Exhaustive 3x3 lattice truth table
    expect(mergePulseAssetClass("ledger", "ledger")).toBe("ledger");
    expect(mergePulseAssetClass("ledger", "seabed")).toBe("seabed");
    expect(mergePulseAssetClass("ledger", "drive")).toBe("drive");
    expect(mergePulseAssetClass("seabed", "ledger")).toBe("seabed");
    expect(mergePulseAssetClass("seabed", "seabed")).toBe("seabed");
    expect(mergePulseAssetClass("seabed", "drive")).toBe("DROP");
    expect(mergePulseAssetClass("drive", "ledger")).toBe("drive");
    expect(mergePulseAssetClass("drive", "seabed")).toBe("DROP");
    expect(mergePulseAssetClass("drive", "drive")).toBe("drive");

    const homeDir = makeTempDir("meru-v097-c2-p1-lattice-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "p1-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const teamA = await admin.createRealm({
      parentRef: "/",
      slug: "team-a",
      name: "Team A",
      scope: "Team A.",
    });
    const teamB = await admin.createRealm({
      parentRef: "/",
      slug: "team-b",
      name: "Team B",
      scope: "Ledger-only mounted viewer.",
    });
    await admin.mountRealm({
      viewerRef: "/team-b",
      targetRef: "/team-a",
      scope: "ledger",
    });

    const botATok = await admin.createToken({
      actorId: "p1-bot-a",
      actorKind: "agent",
      boundRealmRef: "/team-a",
    });
    const botBTok = await admin.createToken({
      actorId: "p1-bot-b",
      actorKind: "agent",
      boundRealmRef: "/team-b",
    });
    const botA = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "p1-seed",
    });
    const ledgerRec = await botA.write({
      in: "/team-a",
      kind: "finding",
      title: "Document file:config.yaml and sea_notes format",
      body: "Ordinary ledger record mentioning keywords in prose.",
    });
    const rawSea = await botA.rawAdd({
      in: "/team-a",
      kind: "evidence",
      text: "Seabed evidence for cursor contradiction tests",
    });
    await botA.close();

    const nowMs = Date.now();
    const snapPath = path.join(homeDir, "p1-tampered-v5.json");
    const makeEntry = (
      tag: string,
      cursor: Record<string, unknown> | null,
      trailItems: Array<Record<string, unknown>>,
    ) => ({
      compositeKey: `${org.id}\0p1-bot-a\0${botATok.record.id}\0bearer\0${tag}`,
      principalNamespace: `${org.id}\0p1-bot-a\0${botATok.record.id}\0bearer`,
      sessionTag: tag,
      parentSessionTag: null,
      orgId: org.id,
      boundRealmId: teamA.id,
      authKind: "bearer",
      homeRealmId: teamA.id,
      cursor,
      lastCursorSeq: 0,
      actorId: "p1-bot-a",
      actorDisplayName: "P1 Bot A",
      actorKind: "agent",
      clientHint: "codex",
      focus: [],
      declaredKeys: [],
      note: null,
      declaredMs: null,
      intentSeenMs: null,
      declaredMode: "observing",
      trailBuckets: {
        [`${teamA.id}\0ledger\0r`]: trailItems,
      },
      lastWriteBuckets: {},
      source: "observed",
      turnPhase: "none",
      turnEndedMs: null,
      heartbeat: false,
      lastSeenMs: nowMs - 50,
    });

    const tamperedSnap = {
      version: PULSE_SNAPSHOT_VERSION,
      seabedIsolated: true,
      savedAt: new Date(nowMs).toISOString(),
      entries: [
        makeEntry(
          "trail-contradictions",
          {
            // Tampered cursor: assetClass="seabed" with rec_* targetRef -> MUST DROP!
            realmId: teamA.id,
            assetClass: "seabed",
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            targetRef: ledgerRec.record.id,
            inWriteScope: true,
          },
          [
            {
              // R3 #2: assetClass="seabed" + conflicting read_entry detail -> MUST DROP (never downgrade to ledger!)
              realmId: teamA.id,
              assetClass: "seabed",
              atMs: nowMs - 100,
              kind: "read",
              summary: 'reading "SEABED_DOWNGRADE_MARKER"',
              detail: { op: "read_entry", title: "SEABED_DOWNGRADE_MARKER" },
              keys: [],
              inWriteScope: true,
            },
            {
              // assetClass="drive" + conflicting read_entry detail -> MUST DROP
              realmId: teamA.id,
              assetClass: "drive",
              atMs: nowMs - 110,
              kind: "read",
              summary: 'reading "DRIVE_DOWNGRADE_MARKER"',
              detail: { op: "read_entry", title: "DRIVE_DOWNGRADE_MARKER" },
              keys: [],
              inWriteScope: true,
            },
            {
              // storedKind="raw" + conflicting read_entry detail -> MUST DROP
              realmId: teamA.id,
              assetClass: "ledger",
              atMs: nowMs - 120,
              kind: "raw",
              summary: 'reading "RAW_KIND_CONFLICT_MARKER"',
              detail: { op: "read_entry", title: "RAW_KIND_CONFLICT_MARKER" },
              keys: [],
              inWriteScope: true,
            },
            {
              // Unknown/invalid assetClass -> MUST DROP
              realmId: teamA.id,
              assetClass: "invalid_asset_class",
              atMs: nowMs - 130,
              kind: "read",
              summary: 'reading "INVALID_CLASS_MARKER"',
              detail: { op: "read_entry", title: "INVALID_CLASS_MARKER" },
              keys: [],
              inWriteScope: true,
            },
            {
              // Contradictory seabed + drive op -> MUST DROP
              realmId: teamA.id,
              assetClass: "seabed",
              atMs: nowMs - 140,
              kind: "read",
              summary: "reading file:contradiction.md",
              detail: { op: "read_file", target: "contradiction.md" },
              keys: [],
              inWriteScope: true,
            },
            {
              // Legitimate ledger finding whose free-text title mentions file: and sea_ -> stays "ledger"!
              realmId: teamA.id,
              assetClass: "ledger",
              atMs: nowMs - 150,
              kind: "write",
              summary: 'wrote finding: "Document file:config.yaml and sea_notes format"',
              detail: {
                op: "write_entry",
                recordKind: "finding",
                title: "Document file:config.yaml and sea_notes format",
              },
              targetRef: ledgerRec.record.id,
              keys: [],
              inWriteScope: true,
            },
          ],
        ),
        makeEntry(
          "cursor-bad-drive-rec",
          {
            realmId: teamA.id,
            assetClass: "drive",
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            targetRef: ledgerRec.record.id,
            inWriteScope: true,
          },
          [],
        ),
        makeEntry(
          "cursor-bad-seabed-file",
          {
            realmId: teamA.id,
            assetClass: "seabed",
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            targetRef: "file:evil.md",
            inWriteScope: true,
          },
          [],
        ),
        makeEntry(
          "cursor-bad-drive-sea",
          {
            realmId: teamA.id,
            assetClass: "drive",
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            targetRef: rawSea.id,
            inWriteScope: true,
          },
          [],
        ),
        makeEntry(
          "cursor-bad-unknown-class",
          {
            realmId: teamA.id,
            assetClass: "bogus",
            atMs: nowMs - 100,
            seenMs: nowMs - 100,
            targetRef: ledgerRec.record.id,
            inWriteScope: true,
          },
          [],
        ),
      ],
    };
    fs.writeFileSync(snapPath, JSON.stringify(tamperedSnap), "utf8");

    const botAPrincipal: Principal = {
      tokenId: botATok.record.id,
      orgId: org.id,
      actor: { id: "p1-bot-a", kind: "agent" },
      boundRealmId: teamA.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const botBPrincipal: Principal = {
      tokenId: botBTok.record.id,
      orgId: org.id,
      actor: { id: "p1-bot-b", kind: "agent" },
      boundRealmId: teamB.id,
      boundSource: "token",
      authKind: "bearer",
    };

    for (const withDb of [true, false]) {
      const store = new MindPulseStore();
      const loaded = withDb
        ? store.loadSnapshot(snapPath, { db: srv.engine.db, nowMs })
        : store.loadSnapshot(snapPath, nowMs);
      expect(loaded).toBe(5);

      for (const viewer of [botAPrincipal, botBPrincipal]) {
        const visible = store.listVisible({ db: srv.engine.db, principal: viewer, nowMs });
        const raw = JSON.stringify(visible);
        expect(raw).not.toContain('"assetClass"');
        expect(raw).not.toContain('"declaredModeExplicit"');
        expect(raw).not.toContain("SEABED_DOWNGRADE_MARKER");
        expect(raw).not.toContain("DRIVE_DOWNGRADE_MARKER");
        expect(raw).not.toContain("RAW_KIND_CONFLICT_MARKER");
        expect(raw).not.toContain("INVALID_CLASS_MARKER");
        expect(raw).not.toContain("contradiction.md");
        expect(raw).not.toContain("evil.md");
        // All 4 bad-cursor-only sessions must produce zero visible rows
        expect(visible.length).toBe(1);
        expect(visible[0]!.sessionTag).toBe("trail-contradictions");
        expect(visible[0]!.cursor).toBeNull();
        // Free-text ledger finding mentioning file: and sea_ stays ledger and remains visible even to ledger-only mount!
        expect(visible[0]!.trail.length).toBe(1);
        expect(visible[0]!.trail[0]!.detail).toEqual({
          op: "write_entry",
          recordKind: "finding",
          title: "Document file:config.yaml and sea_notes format",
        });
      }
    }

    await admin.close();
  });

  it("16. v0.9.7 Cycle-2 P-2 — subtree writer rawAdd + explicit dive show sea_* are visible to child observer live & after snapshot reload, hidden from ledger-only mount and non-diving parent", async () => {
    const homeDir = makeTempDir("meru-v097-c2-p2-subtree-");
    const srv1 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv1);

    const org = srv1.engine.db.listOrgs()[0]!;
    const rootRealm = srv1.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv1.createToken({
      actorId: "p2-root-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv1.url,
      token: adminTok.token,
      sessionId: "p2-admin",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    const eng = await admin.createRealm({
      parentRef: "/",
      slug: "eng",
      name: "Engineering",
      scope: "Engineering parent.",
    });
    const child = await admin.createRealm({
      parentRef: "/eng",
      slug: "child",
      name: "Engineering Child",
      scope: "Child team.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "ledger-mount",
      name: "Ledger Mount",
      scope: "Ledger-only mounted observer.",
    });
    await admin.mountRealm({
      viewerRef: "/ledger-mount",
      targetRef: "/eng/child",
      scope: "ledger",
    });

    const subtreeWriterTok = await admin.createToken({
      actorId: "eng-subtree-writer",
      actorKind: "agent",
      boundRealmRef: "/eng",
      writeScope: "subtree",
    });
    const engSelfTok = await admin.createToken({
      actorId: "eng-parent-observer",
      actorKind: "agent",
      boundRealmRef: "/eng",
    });
    const childObserverTok = await admin.createToken({
      actorId: "child-observer",
      actorKind: "agent",
      boundRealmRef: "/eng/child",
    });
    const mountObserverTok = await admin.createToken({
      actorId: "mount-ledger-observer",
      actorKind: "agent",
      boundRealmRef: "/ledger-mount",
    });

    // Subtree writer posts raw evidence into /eng/child AND explicitly dives into it via `show sea_*`
    const subtreeWriter = await RemoteMindSurface.connect({
      baseUrl: srv1.url,
      token: subtreeWriterTok.token,
      sessionId: "sess-subtree-raw",
    });
    const childSea = await subtreeWriter.rawAdd({
      in: "/eng/child",
      kind: "evidence",
      text: "Subtree writer child seabed payload",
    });
    const shownSea = await subtreeWriter.show({
      ref: childSea.id,
      includeDescendantSeabed: true,
    });
    expect(shownSea.refType).toBe("entry");

    const fetchPulse = async (baseUrl: string, token: string): Promise<PulseListResult> => {
      const res = await fetch(`${baseUrl}/v1/pulse`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as PulseListResult;
    };

    const assertLiveOrRestoredViews = async (baseUrl: string) => {
      // 1. Child-bound observer sees add_raw, read_raw, lastWrite, exact child cursor, and activePeers!
      const childPulse = await fetchPulse(baseUrl, childObserverTok.token);
      const childRaw = JSON.stringify(childPulse);
      expect(childRaw).not.toContain('"assetClass"');
      expect(childRaw).not.toContain('"declaredModeExplicit"');
      const writerInChild = childPulse.pulses.find(
        (p) => p.actorId === "eng-subtree-writer",
      );
      expect(writerInChild).toBeDefined();
      expect(writerInChild!.realmId).toBe(child.id);
      expect(writerInChild!.mode).toBe("working");
      expect(writerInChild!.lastWrite?.detail).toEqual({
        op: "add_raw",
        rawKind: "evidence",
      });
      expect(writerInChild!.lastWrite?.targetRef).toBe(childSea.id);
      expect(writerInChild!.cursor?.realmId).toBe(child.id);
      expect(writerInChild!.cursor?.targetRef).toBe(childSea.id);
      expect(
        writerInChild!.trail.some(
          (t) => t.detail?.op === "add_raw" && t.targetRef === childSea.id,
        ),
      ).toBe(true);
      expect(
        writerInChild!.trail.some(
          (t) => t.detail?.op === "read_raw" && t.targetRef === childSea.id,
        ),
      ).toBe(true);

      const childClient = await RemoteMindSurface.connect({
        baseUrl,
        token: childObserverTok.token,
        sessionId: "sess-child-show",
      });
      const childBrief = await childClient.show({ ref: "/eng/child" });
      await childClient.close();
      expect(childBrief.refType).toBe("realm");
      const activePeer =
        childBrief.refType === "realm"
          ? (childBrief.activePeers ?? []).find(
              (p) => p.actorId === "eng-subtree-writer",
            )
          : undefined;
      expect(activePeer).toBeDefined();
      expect(activePeer!.cursor?.targetRef).toBe(childSea.id);
      expect(activePeer!.lastWrite?.targetRef).toBe(childSea.id);

      // 2. Ledger-only @mount, non-diving root parent (/), AND non-diving /eng observer NEVER see child sea_*!
      for (const restrictedTok of [
        mountObserverTok.token,
        adminTok.token,
        engSelfTok.token,
      ]) {
        const restrictedPulse = await fetchPulse(baseUrl, restrictedTok);
        const raw = JSON.stringify(restrictedPulse);
        expect(raw).not.toContain(childSea.id);
        expect(raw).not.toContain("add_raw");
        expect(raw).not.toContain("read_raw");
        expect(
          restrictedPulse.pulses.find((p) => p.actorId === "eng-subtree-writer"),
        ).toBeUndefined();
      }
    };

    // Verify LIVE before restart
    await assertLiveOrRestoredViews(srv1.url);

    // Close srv1 -> saveSnapshot -> restart srv2 -> loadSnapshot({ db })
    await subtreeWriter.close();
    await admin.close();
    const closedSrv1 = openServers.pop()!;
    await closedSrv1.close();

    // Inspect saved snapshot directly to verify seabed buckets & cursor survived with exact targetRef
    const snapRaw = fs.readFileSync(path.join(homeDir, "pulse-snapshot.json"), "utf8");
    const snapJson = JSON.parse(snapRaw) as {
      version: number;
      entries: Array<{
        actorId: string;
        cursor: { realmId: string; assetClass: string; targetRef?: string } | null;
        trailBuckets: Record<string, Array<{ assetClass: string }>>;
        lastWriteBuckets: Record<string, { assetClass: string; targetRef?: string }>;
      }>;
    };
    expect(snapJson.version).toBe(5);
    const savedWriter = snapJson.entries.find(
      (e) => e.actorId === "eng-subtree-writer",
    )!;
    expect(savedWriter).toBeDefined();
    expect(savedWriter.cursor?.realmId).toBe(child.id);
    expect(savedWriter.cursor?.assetClass).toBe("seabed");
    expect(savedWriter.cursor?.targetRef).toBe(childSea.id);
    expect(savedWriter.trailBuckets[`${child.id}\0seabed\0w`]?.length).toBe(1);
    expect(savedWriter.trailBuckets[`${child.id}\0seabed\0r`]?.length).toBe(1);
    expect(savedWriter.lastWriteBuckets[`${child.id}\0seabed`]?.targetRef).toBe(
      childSea.id,
    );

    const srv2 = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      drive: new LocalFsDriveAdapter(path.join(homeDir, "drive")),
    });
    openServers.push(srv2);

    // Verify AFTER saveSnapshot -> loadSnapshot round-trip (including exact cursor.targetRef!)
    await assertLiveOrRestoredViews(srv2.url);

    // Also verify forged self-only /eng add_raw in /eng/child & forged Cookie descendant seabed cursor are rejected on loadSnapshot
    const nowMs = Date.now();
    const forgedPath = path.join(homeDir, "forged-p2-auth.json");
    fs.writeFileSync(
      forgedPath,
      JSON.stringify({
        version: 5,
        seabedIsolated: true,
        savedAt: new Date(nowMs).toISOString(),
        entries: [
          {
            compositeKey: `${org.id}\0eng-parent-observer\0${engSelfTok.record.id}\0bearer\0forged-self-raw`,
            principalNamespace: `${org.id}\0eng-parent-observer\0${engSelfTok.record.id}\0bearer`,
            sessionTag: "forged-self-raw",
            parentSessionTag: null,
            orgId: org.id,
            boundRealmId: eng.id,
            authKind: "bearer",
            homeRealmId: eng.id,
            cursor: null,
            lastCursorSeq: 0,
            actorId: "eng-parent-observer",
            actorDisplayName: "Eng Parent",
            actorKind: "agent",
            clientHint: "codex",
            focus: [],
            declaredKeys: [],
            note: null,
            declaredMs: null,
            intentSeenMs: null,
            declaredMode: "observing",
            trailBuckets: {
              [`${child.id}\0seabed\0w`]: [
                {
                  realmId: child.id,
                  assetClass: "seabed",
                  atMs: nowMs - 100,
                  kind: "raw",
                  summary: "added raw (evidence)",
                  detail: { op: "add_raw", rawKind: "evidence" },
                  targetRef: childSea.id,
                  keys: [],
                  inWriteScope: true,
                },
              ],
            },
            lastWriteBuckets: {
              [`${child.id}\0seabed`]: {
                realmId: child.id,
                assetClass: "seabed",
                atMs: nowMs - 100,
                kind: "raw",
                summary: "added raw (evidence)",
                detail: { op: "add_raw", rawKind: "evidence" },
                targetRef: childSea.id,
                keys: [],
                inWriteScope: true,
              },
            },
            source: "observed",
            turnPhase: "none",
            turnEndedMs: null,
            heartbeat: false,
            lastSeenMs: nowMs - 50,
          },
          {
            compositeKey: `${org.id}\0eng-parent-observer\0${engSelfTok.record.id}\0cookie\0forged-cookie-dive`,
            principalNamespace: `${org.id}\0eng-parent-observer\0${engSelfTok.record.id}\0cookie`,
            sessionTag: "forged-cookie-dive",
            parentSessionTag: null,
            orgId: org.id,
            boundRealmId: eng.id,
            authKind: "cookie",
            homeRealmId: eng.id,
            cursor: {
              realmId: child.id,
              assetClass: "seabed",
              atMs: nowMs - 100,
              seenMs: nowMs - 100,
              targetRef: childSea.id,
              inWriteScope: false,
            },
            lastCursorSeq: 1,
            actorId: "eng-parent-observer",
            actorDisplayName: "Eng Parent",
            actorKind: "agent",
            clientHint: "browser",
            focus: [],
            declaredKeys: [],
            note: null,
            declaredMs: null,
            intentSeenMs: null,
            declaredMode: "observing",
            trailBuckets: {},
            lastWriteBuckets: {},
            source: "declared",
            turnPhase: "none",
            turnEndedMs: null,
            heartbeat: true,
            lastSeenMs: nowMs - 50,
          },
        ],
      }),
      "utf8",
    );
    const forgedStore = new MindPulseStore();
    forgedStore.loadSnapshot(forgedPath, { db: srv2.engine.db, nowMs });
    const childPrincipal: Principal = {
      tokenId: childObserverTok.record.id,
      orgId: org.id,
      actor: { id: "child-observer", kind: "agent" },
      boundRealmId: child.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const forgedVisible = forgedStore.listVisible({
      db: srv2.engine.db,
      principal: childPrincipal,
      nowMs,
    });
    expect(forgedVisible).toEqual([]);
  });

  it("17. v0.9.7 Cycle-2 P-3 — search suppresses sea_* and file:* into generic search with zero leaked keys while preserving credential search full-drop", async () => {
    // 17a. Unit assertions on containsPrivateAssetRef and settlePulseAction
    expect(containsPrivateAssetRef("sea_01abcdef1234")).toBe(true);
    expect(containsPrivateAssetRef("find sea_01abc-99 in logs")).toBe(true);
    expect(containsPrivateAssetRef("sea\u200b_01abcdef1234")).toBe(true);
    expect(containsPrivateAssetRef("file:secret-roadmap.md")).toBe(true);
    expect(containsPrivateAssetRef("check fi\u200ble:/eng/secret.md now")).toBe(true);
    expect(containsPrivateAssetRef("seaside oversea_ops profile:admin rec_1234")).toBe(
      false,
    );

    const seaSearch = settlePulseAction({
      op: "search",
      query: "sea_01abcdef1234 ENG-42",
    });
    expect(seaSearch).toEqual({
      detail: { op: "search" },
      summary: "searching",
      actionKind: "search",
      assetClass: "ledger",
    });

    const fileSearch = settlePulseAction({
      op: "search",
      query: "check file:ENG-99.md",
    });
    expect(fileSearch).toEqual({
      detail: { op: "search" },
      summary: "searching",
      actionKind: "search",
      assetClass: "ledger",
    });

    // Credential-like search STILL drops completely even when combined with sea_* or file:*
    const credWithSea = [
      "sea_01abcdef1234",
      ["sk", "proj", "PrivateSearchCred123456789"].join("-"),
    ].join(" ");
    expect(settlePulseAction({ op: "search", query: credWithSea })).toBeNull();

    // 17b. Live HTTP end-to-end test reproducing R3 #1
    const homeDir = makeTempDir("meru-v097-c2-p3-search-min-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.listOrgs()[0]!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const adminTok = srv.createToken({
      actorId: "p3-parent-admin",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });

    await admin.createRealm({
      parentRef: "/",
      slug: "team-a",
      name: "Team A",
      scope: "Team A.",
    });
    await admin.createRealm({
      parentRef: "/",
      slug: "team-b",
      name: "Team B",
      scope: "Ledger-only mounted peer.",
    });
    await admin.mountRealm({
      viewerRef: "/team-b",
      targetRef: "/team-a",
      scope: "ledger",
    });

    const botATok = await admin.createToken({
      actorId: "p3-bot-a",
      actorKind: "agent",
      boundRealmRef: "/team-a",
    });
    const botBTok = await admin.createToken({
      actorId: "p3-bot-b",
      actorKind: "agent",
      boundRealmRef: "/team-b",
    });

    const seaSearcher = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-search-sea",
    });
    const ownSea = await seaSearcher.rawAdd({
      in: "/team-a",
      kind: "signal",
      text: "Private raw fixture payload",
    });
    // Search for its own sea_* ID alongside an issue key
    await seaSearcher.search({
      in: "/team-a",
      query: `${ownSea.id} ENG-42`,
    });

    // Separate session searches for a file:* ref containing an issue key
    const fileSearcher = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-search-file",
    });
    await fileSearcher.search({
      in: "/team-a",
      query: "file:ENG-99.md",
    });

    // Separate session searches with a credential + sea_* -> MUST be fully dropped (no ghost session)
    const credSearcher = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-search-cred",
    });
    const liveSecret = ["ghp", "1234567890abcdefghij123456"].join("_");
    await credSearcher.search({
      in: "/team-a",
      query: `${ownSea.id} ${liveSecret}`,
    });

    // Separate session writes & reads a ledger finding whose title embeds file:ENG-77.md and service:sea_deadbeef
    // -> neither ENG-77 nor service:sea_deadbeef should leak via derived keys
    const ledgerWriter = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: botATok.token,
      sessionId: "sess-ledger-keys",
    });
    const ledRec = await ledgerWriter.write({
      in: "/team-a",
      kind: "finding",
      title: "Audit file:ENG-77.md service:sea_deadbeef and PROJ-88",
      body: "Derived keys check.",
    });
    await ledgerWriter.show({ ref: ledRec.record.id });

    // Check Pulse from ALL viewers: ledger-only @mount (/team-b), non-diving parent (/), and same-realm (/team-a)
    for (const [label, tok] of [
      ["ledger-mount", botBTok.token],
      ["non-diving-parent", adminTok.token],
      ["same-realm", botATok.token],
    ] as const) {
      const res = await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      expect(res.status, label).toBe(200);
      const list = (await res.json()) as PulseListResult;

      // 1. sea_* search -> generic { op: "search" }, summary "searching", zero leaked keys!
      const seaRow = list.pulses.find((p) => p.sessionTag === "sess-search-sea");
      expect(seaRow, label).toBeDefined();
      const seaSearchTrail = seaRow!.trail.find((t) => t.kind === "search");
      expect(seaSearchTrail, label).toBeDefined();
      expect(seaSearchTrail!.detail).toEqual({ op: "search" });
      expect(seaSearchTrail!.summary).toBe("searching");
      expect(seaSearchTrail!.keys).toEqual([]);
      expect(JSON.stringify(seaSearchTrail)).not.toContain(ownSea.id);
      expect(JSON.stringify(seaSearchTrail)).not.toContain("ENG-42");

      // 2. file:* search -> generic { op: "search" }, summary "searching", zero leaked keys!
      const fileRow = list.pulses.find((p) => p.sessionTag === "sess-search-file");
      expect(fileRow, label).toBeDefined();
      expect(fileRow!.trail.length).toBe(1);
      expect(fileRow!.trail[0]!.detail).toEqual({ op: "search" });
      expect(fileRow!.trail[0]!.summary).toBe("searching");
      expect(fileRow!.trail[0]!.keys).toEqual([]);
      expect(fileRow!.keys).toEqual([]);
      expect(JSON.stringify(fileRow)).not.toContain("file:");
      expect(JSON.stringify(fileRow)).not.toContain("ENG-99");

      // 3. Credential search -> STILL fully dropped (zero ghost row)!
      expect(
        list.pulses.find((p) => p.sessionTag === "sess-search-cred"),
        label,
      ).toBeUndefined();

      // 4. Ledger write/show derived keys exclude file:ENG-77.md and service:sea_deadbeef while keeping PROJ-88!
      const keyRow = list.pulses.find((p) => p.sessionTag === "sess-ledger-keys");
      expect(keyRow, label).toBeDefined();
      expect(keyRow!.keys).toEqual(["work:linear:PROJ-88"]);

      // 5. Ledger-only mount and non-diving parent see ZERO sea_* anywhere in Pulse!
      if (label !== "same-realm") {
        expect(JSON.stringify(list)).not.toContain(ownSea.id);
      }
    }

    await ledgerWriter.close();
    await credSearcher.close();
    await fileSearcher.close();
    await seaSearcher.close();
    await admin.close();
  });
});
