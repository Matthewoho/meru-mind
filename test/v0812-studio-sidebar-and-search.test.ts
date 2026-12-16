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
  LocalMindSurface,
  MERU_MIND_VERSION,
  PULSE_SNAPSHOT_VERSION,
  startMindServer,
  type Actor,
  type MindServerHandle,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { createSurfaceMcpServer } from "../src/server/mcp-http.js";
import { CLIENT_JS_SOURCE } from "../src/server/ui-assets.js";
import {
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
} from "../src/server/ui-shell.generated.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing marker: ${marker}`);
  let searchFrom = start + marker.length;
  const isFnDecl = marker.startsWith("function ") || marker.startsWith("async function ");
  const openParenIdx = isFnDecl && marker.includes("(") ? start + marker.indexOf("(") : -1;
  if (openParenIdx >= 0) {
    let pDepth = 0;
    for (let i = openParenIdx; i < source.length; i += 1) {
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
  const openIdx = source.indexOf("{", searchFrom);
  if (openIdx < 0) throw new Error(`Missing opening brace for: ${marker}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "\\") escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") escaped = true;
      else if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed block for: ${marker}`);
}

function extractCssRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, "m");
  const m = re.exec(css);
  if (!m) throw new Error(`Missing CSS rule for selector: ${selector}`);
  return m[1]!;
}

async function runCliOnce(args: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--no-warnings", path.resolve("dist/cli.js"), ...args],
      { timeout: 15_000 },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.8.12 — Studio Sidebar Polish, Full-Power Search & Release Invariants", () => {
  it("1. client.search() AbortSignal pass-through (zero signal query leak), includeDescendantSeabed normalization, CJK highlights & live /v1/search filters/pagination", async () => {
    // 1A. Unit/VM verification of CLIENT_JS_SOURCE createMindClient().search()
    const capturedCalls: Array<{ url: string; signal?: AbortSignal }> = [];
    const clientModuleCode =
      CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "") +
      "\n;({ createMindClient, computeHighlightRanges })";

    const vmApi = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      window: { location: { origin: "http://127.0.0.1:3800", protocol: "http:", host: "127.0.0.1:3800" } },
      fetch: async (url: string, init?: RequestInit) => {
        capturedCalls.push({ url, signal: init?.signal ?? undefined });
        if (init?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              query: "回滚",
              items: [
                {
                  id: "rec_hl_1",
                  title: "ENG-1378 回滚预案",
                  snippet: "紧急回滚步骤与灰度开关",
                },
              ],
              nextCursor: null,
            }),
        };
      },
    }) as {
      createMindClient: (opts?: Record<string, unknown>) => {
        search: (
          q: string,
          params?: Record<string, unknown>,
          opts?: { signal?: AbortSignal },
        ) => Promise<{
          items: Array<{ id: string }>;
          highlights: Record<
            string,
            { titleRanges: Array<[number, number]>; snippetRanges: Array<[number, number]> }
          >;
        }>;
      };
      computeHighlightRanges: (text: string, q: string) => Array<[number, number]>;
    };

    const mockClient = vmApi.createMindClient({ baseUrl: "http://127.0.0.1:3800" });
    const ac = new AbortController();
    const res = await mockClient.search(
      "ENG-1378 回滚",
      {
        in: "/ops",
        kind: "decision",
        history: true,
        includeDescendantSeabed: true,
        signal: "MUST_NEVER_LEAK",
        limit: 20,
      },
      { signal: ac.signal },
    );

    expect(capturedCalls).toHaveLength(1);
    const parsedUrl = new URL(capturedCalls[0]!.url);
    expect(parsedUrl.pathname).toBe("/v1/search");
    expect(parsedUrl.searchParams.get("query")).toBe("ENG-1378 回滚");
    expect(parsedUrl.searchParams.get("in")).toBe("/ops");
    expect(parsedUrl.searchParams.get("kind")).toBe("decision");
    expect(parsedUrl.searchParams.get("history")).toBe("true");
    expect(parsedUrl.searchParams.get("include_descendant_seabed")).toBe("true");
    expect(parsedUrl.searchParams.has("includeDescendantSeabed")).toBe(false);
    expect(parsedUrl.searchParams.has("signal")).toBe(false);
    expect(capturedCalls[0]!.signal).toBe(ac.signal);

    // Highlight ranges for mixed Latin + 2-char CJK + 1-char CJK + 3+-char CJK
    expect(res.highlights["rec_hl_1"]?.titleRanges.length).toBeGreaterThanOrEqual(2);
    expect(vmApi.computeHighlightRanges("紧急回滚步骤", "回")).toEqual([[2, 3]]);
    expect(vmApi.computeHighlightRanges("紧急回滚步骤", "回滚")).toEqual([[2, 4]]);
    expect(vmApi.computeHighlightRanges("紧急回滚预案步骤", "回滚预案")).toEqual([[2, 6]]);
    expect(vmApi.computeHighlightRanges("ENG-1378 回滚说明", "ENG-1378 回滚")).toEqual([
      [0, 8],
      [9, 11],
    ]);

    // Pre-aborted signal rejects cleanly with AbortError without leaking query param
    const abortedAc = new AbortController();
    abortedAc.abort();
    await expect(
      mockClient.search("timeout", { includeDescendantSeabed: false }, { signal: abortedAc.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    const abortedUrl = new URL(capturedCalls[1]!.url);
    expect(abortedUrl.searchParams.get("include_descendant_seabed")).toBe("false");
    expect(abortedUrl.searchParams.has("signal")).toBe(false);

    // 1B. Live /v1/search HTTP verification with in, about, kind, history, include_descendant_seabed, and cursor
    const homeDir = makeTempDir("meru-v0812-live-search-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const engine = srv.engine;
    const org = engine.db.listOrgs()[0]!;
    const rootRealm = engine.db.getRealmByPath(org.id, "/")!;
    const human: Actor = { id: "alice", kind: "human" };
    engine.ledger.setOrgPolicy({ actor: human, orgId: org.id, policy: "tree" });

    const engRealm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Engineering",
    });
    const apiRealm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: engRealm.id,
      slug: "api",
      name: "API",
    });
    const opsRealm = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });

    const payObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: apiRealm.id,
      kind: "service",
      name: "pay-gateway",
    });
    const payObjRef = `${payObj.kind}:${payObj.name}`;
    expect(payObjRef).toBe("service:pay-gateway");

    // Write records across realms, kinds, objects, and supersede chain
    const oldFinding = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: apiRealm.id,
      kind: "finding",
      title: "Latency spike legacy note",
      payload: { body: "quantumflux legacy timeout baseline before pool tuning" },
      objectIds: [payObj.id],
    });
    const newDecision = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: apiRealm.id,
      kind: "decision",
      title: "Raise connection pool limit",
      payload: { body: "quantumflux tuned connection pool timeout to 45s" },
      objectIds: [payObj.id],
      supersedesIds: [oldFinding.id],
    });
    const extraFindings: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const f = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: apiRealm.id,
        kind: "finding",
        title: `Pool metric sample ${i}`,
        payload: { body: `quantumflux observation batch ${i} for pagination check` },
        objectIds: [payObj.id],
      });
      extraFindings.push(f.id);
    }
    const opsFinding = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: opsRealm.id,
      kind: "finding",
      title: "Ops failover drill",
      payload: { body: "quantumflux unrelated ops drill note" },
    });

    // Add a descendant seabed raw artifact in /eng/api
    const rawEntry = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: apiRealm.id,
      kind: "evidence",
      topicId: "api-trace",
      text: "quantumflux seabed raw trace dump in descendant realm",
    });

    const tokenRes = srv.createToken({
      actorId: human.id,
      actorKind: "human",
      boundRealmId: rootRealm.id,
    });

    const liveClientVm = vm.runInNewContext(clientModuleCode, {
      URL,
      URLSearchParams,
      AbortController,
      HTMLElement: class {},
      customElements: { get: () => true, define: () => {} },
      window: { location: { origin: srv.url, protocol: "http:", host: new URL(srv.url).host } },
      fetch: (url: string, init?: RequestInit) =>
        fetch(url, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            Authorization: `Bearer ${tokenRes.token}`,
          },
        }),
    }) as {
      createMindClient: (opts?: Record<string, unknown>) => {
        search: (
          q: string,
          params?: Record<string, unknown>,
          opts?: { signal?: AbortSignal },
        ) => Promise<{
          items: Array<{ id: string; kind: string; realmPath: string; status?: string }>;
          nextCursor: string | null;
        }>;
      };
    };

    const liveClient = liveClientVm.createMindClient({ baseUrl: srv.url });

    // in=/eng searches subtree (/eng/api) and excludes /ops
    const engSubtreeRes = await liveClient.search("quantumflux", { in: "/eng", limit: 20 });
    const engIds = engSubtreeRes.items.map((x) => x.id);
    expect(engIds).toContain(newDecision.id);
    expect(engIds).not.toContain(opsFinding.id);
    expect(engIds).not.toContain(oldFinding.id); // superseded excluded by default
    expect(engIds).not.toContain(rawEntry.id); // descendant seabed excluded by default

    // about=service:pay-gateway + kind=decision
    const aboutDecRes = await liveClient.search("quantumflux", {
      about: payObjRef,
      kind: "decision",
      limit: 20,
    });
    expect(aboutDecRes.items.map((x) => x.id)).toEqual([newDecision.id]);

    // history=true recovers superseded finding
    const histRes = await liveClient.search("quantumflux", {
      about: payObjRef,
      history: true,
      limit: 20,
    });
    expect(histRes.items.map((x) => x.id)).toContain(oldFinding.id);

    // includeDescendantSeabed=true surfaces descendant seabed entry
    const seabedRes = await liveClient.search("quantumflux", {
      in: "/eng",
      includeDescendantSeabed: true,
      limit: 20,
    });
    expect(seabedRes.items.map((x) => x.id)).toContain(rawEntry.id);

    // cursor pagination traverses all 5 active records on pay-gateway without duplicates
    const page1 = await liveClient.search("quantumflux", {
      about: payObjRef,
      limit: 2,
    });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await liveClient.search("quantumflux", {
      about: payObjRef,
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBeTruthy();

    const page3 = await liveClient.search("quantumflux", {
      about: payObjRef,
      limit: 2,
      cursor: page2.nextCursor!,
    });
    const allPagedIds = [
      ...page1.items.map((x) => x.id),
      ...page2.items.map((x) => x.id),
      ...page3.items.map((x) => x.id),
    ];
    expect(new Set(allPagedIds).size).toBe(allPagedIds.length);
    expect(allPagedIds).toHaveLength(5);
    expect(allPagedIds).toContain(newDecision.id);
    for (const id of extraFindings) {
      expect(allPagedIds).toContain(id);
    }
  });

  it("2. Sidebar UI/UX contracts: 272px width, zero <12px in sidebar/presence (.profile-role-badge stays 11px), resize/collapse, .nav-subtree chevron rotation, revealObjectInSidebar & reduced motion", () => {
    expect(DEFAULT_SHELL_CSS).toContain("--meru-sidebar-w: 272px;");
    expect(DEFAULT_SHELL_CSS).toContain(".sidebar-resize-handle");
    expect(DEFAULT_SHELL_CSS).toContain(".studio-shell.sidebar-collapsed");
    expect(DEFAULT_SHELL_CSS).toContain(".nav-subtree");
    expect(DEFAULT_SHELL_CSS).toContain("rotate(90deg)");
    expect(DEFAULT_SHELL_CSS).toContain("prefers-reduced-motion: reduce");

    // Preserve .profile-role-badge at 11px (v0.6.2 contract)
    const badgeBody = extractCssRuleBody(DEFAULT_SHELL_CSS, ".profile-role-badge");
    expect(badgeBody).toMatch(/font-size:\s*11px/);

    // Verify zero sub-12px font-size declarations on sidebar & presence selectors
    const sidebarPresenceSelectorRe =
      /(?:^|\n)([^{}\n]*\.(?:studio-sidebar|sidebar-|realm-(?!peers-)|obj-kind-|obj-forest-|presence-|actor-|nav-group-)[^{}\n]*)\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = sidebarPresenceSelectorRe.exec(DEFAULT_SHELL_CSS)) !== null) {
      const sel = m[1]!.trim();
      const body = m[2]!;
      const fsMatch = /font-size:\s*([0-9.]+)px/.exec(body);
      if (fsMatch) {
        const px = Number(fsMatch[1]);
        expect(px, `sub-12px font-size (${px}px) on sidebar/presence selector "${sel}"`).toBeGreaterThanOrEqual(12);
      }
    }

    // JS sidebar contracts
    for (const marker of [
      "sidebar-toggle-btn",
      "sidebar-collapsed",
      "sidebar-resize-handle",
      "meru-studio-sidebar-w",
      "revealObjectInSidebar",
      "patchSubtree",
      'dataset.ui = "realm-chevron"',
      "updatePresencePanel",
      "syncSidebarAccessibility",
      "closeMobileNav",
      "if (isExpanded) {",
      "replaceSidebarInPlace()",
    ]) {
      expect(DEFAULT_SHELL_JS, `missing sidebar marker: ${marker}`).toContain(marker);
    }

    // 2B. Behavioral VM test: toggleRealmCollapsed / toggleObjectKindExpanded / toggleObjectNodeExpanded
    // MUST use targeted patchSubtree() WITHOUT invoking render() or replaceSidebarInPlace()!
    const sidebarToggleBundle = [
      "const SUBTREE_LARGE_THRESHOLD = 40;",
      extractBlock(DEFAULT_SHELL_JS, "function toggleRealmCollapsed("),
      extractBlock(DEFAULT_SHELL_JS, "function toggleObjectKindExpanded("),
      extractBlock(DEFAULT_SHELL_JS, "function toggleObjectNodeExpanded("),
      "({ toggleRealmCollapsed, toggleObjectKindExpanded, toggleObjectNodeExpanded })",
    ].join("\n\n");

    type MockBtn = {
      attrs: Record<string, string>;
      classes: Set<string>;
      title: string;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | undefined;
      classList: { toggle: (c: string, f?: boolean) => void };
    };
    const makeMockBtn = (): MockBtn => {
      const attrs: Record<string, string> = {};
      const classes = new Set<string>();
      return {
        attrs,
        classes,
        title: "",
        setAttribute(k: string, v: string) {
          attrs[k] = String(v);
        },
        getAttribute(k: string) {
          return attrs[k];
        },
        classList: {
          toggle(c: string, f?: boolean) {
            if (f === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (f) {
              classes.add(c);
            } else {
              classes.delete(c);
            }
          },
        },
      };
    };

    const realmChevBtn = makeMockBtn();
    const realmSelectBtn = makeMockBtn();
    const realmRowEl = {
      querySelector: (sel: string) =>
        sel.includes("realm-chevron") ? realmChevBtn : sel.includes("realm-select-btn") ? realmSelectBtn : null,
    };
    const realmItemEl = {
      querySelector: (sel: string) => (sel.includes(".realm-row") ? realmRowEl : null),
    };

    const kindBtn = makeMockBtn();
    const kindGroupEl = {
      querySelector: (sel: string) => (sel.includes("sidebar-object-kind") ? kindBtn : null),
    };

    const objChevBtn = makeMockBtn();
    const objSelectBtn = makeMockBtn();
    const objRowEl = {
      querySelector: (sel: string) =>
        sel.includes("object-node-chevron")
          ? objChevBtn
          : sel.includes("obj-forest-select-btn")
            ? objSelectBtn
            : null,
    };
    const objItemEl = {
      querySelector: (sel: string) => (sel.includes(".obj-forest-row") ? objRowEl : null),
    };

    let renderCalls = 0;
    let replaceSidebarCalls = 0;
    const patchCalls: Array<{ container: unknown; key: string; expanded: boolean }> = [];

    const sidebarToggleState = {
      collapsedRealmIds: new Set<string>(),
      expandedObjectKinds: new Set<string>(),
      expandedObjectNodeIds: new Set<string>(),
      selectedObject: null,
      previousObject: null,
    };

    const sidebarFns = vm.runInNewContext(sidebarToggleBundle, {
      state: sidebarToggleState,
      CSS: { escape: (s: string) => s },
      document: {
        querySelector: (sel: string) => {
          if (sel.includes('data-realm-item="rlm_eng"')) return realmItemEl;
          if (sel.includes('data-object-kind-group="service"')) return kindGroupEl;
          if (sel.includes('data-object-item="obj_gw"')) return objItemEl;
          return null;
        },
        createDocumentFragment: () => ({ appendChild: () => {} }),
      },
      ensureCollapsedRealmsLoaded: () => {},
      persistCollapsedRealms: () => {},
      ensureExpandedObjectKindsLoaded: () => {},
      persistExpandedObjectKinds: () => {},
      getActiveRealmPathSet: () => new Set<string>(["/"]),
      findRealmTreeNodeById: (id: string) =>
        id === "rlm_eng"
          ? { node: { realm: { id: "rlm_eng", path: "/eng" }, children: [] }, effectiveDepth: 0 }
          : null,
      populateRealmRowRightMeta: () => {},
      countRealmDescendants: () => 2,
      buildRealmTreeItem: () => ({}),
      groupObjectForestByKind: () => [{ kind: "service", roots: [], totalCount: 3 }],
      objectKindLabel: (k: string) => k,
      buildObjectKindSubtreeInner: () => ({}),
      findObjectTreeNodeById: (id: string) =>
        id === "obj_gw"
          ? {
              node: {
                object: { id: "obj_gw", kind: "service", name: "edge-gateway" },
                children: [{ object: { id: "obj_sub", kind: "service", name: "edge-sub" }, children: [] }],
              },
              effectiveDepth: 0,
            }
          : null,
      getCanonicalRefForObject: (o: { kind: string; name: string }) => `${o.kind}:${o.name}`,
      populateObjectRowRightMeta: () => {},
      buildObjectForestItem: () => ({}),
      countObjectSubtree: () => 2,
      st: (k: string) => k,
      render: () => {
        renderCalls += 1;
      },
      replaceSidebarInPlace: () => {
        replaceSidebarCalls += 1;
      },
      patchSubtree: (container: unknown, key: string, expanded: boolean) => {
        patchCalls.push({ container, key, expanded });
      },
    }) as {
      toggleRealmCollapsed: (id: string) => void;
      toggleObjectKindExpanded: (kind: string) => void;
      toggleObjectNodeExpanded: (id: string) => void;
    };

    sidebarFns.toggleRealmCollapsed("rlm_eng");
    expect(renderCalls).toBe(0);
    expect(replaceSidebarCalls).toBe(0);
    expect(patchCalls).toEqual([{ container: realmItemEl, key: "realm:rlm_eng", expanded: false }]);
    expect(realmChevBtn.getAttribute("aria-expanded")).toBe("false");

    sidebarFns.toggleRealmCollapsed("rlm_eng");
    expect(renderCalls).toBe(0);
    expect(replaceSidebarCalls).toBe(0);
    expect(patchCalls[1]).toEqual({ container: realmItemEl, key: "realm:rlm_eng", expanded: true });
    expect(realmChevBtn.getAttribute("aria-expanded")).toBe("true");

    sidebarFns.toggleObjectKindExpanded("service");
    expect(renderCalls).toBe(0);
    expect(replaceSidebarCalls).toBe(0);
    expect(patchCalls[2]).toEqual({ container: kindGroupEl, key: "kind:service", expanded: true });
    expect(kindBtn.getAttribute("aria-expanded")).toBe("true");

    sidebarFns.toggleObjectNodeExpanded("obj_gw");
    expect(renderCalls).toBe(0);
    expect(replaceSidebarCalls).toBe(0);
    expect(patchCalls[3]).toEqual({ container: objItemEl, key: "obj:obj_gw", expanded: true });
    expect(objChevBtn.getAttribute("aria-expanded")).toBe("true");

    // 2C. Behavioral VM test: syncSidebarAccessibility & closeMobileNav breakpoint-specific aria-expanded, inert & focus return
    const a11yBundle = [
      extractBlock(DEFAULT_SHELL_JS, "function syncSidebarAccessibility("),
      extractBlock(DEFAULT_SHELL_JS, "function closeMobileNav("),
      "({ syncSidebarAccessibility, closeMobileNav })",
    ].join("\n\n");

    const asideInnerBtn = { id: "aside-btn" };
    const mockAside = {
      inert: false,
      attrs: {} as Record<string, string>,
      setAttribute(k: string, v: string) {
        this.attrs[k] = String(v);
      },
      contains(el: unknown) {
        return el === asideInnerBtn;
      },
    };
    let toggleFocusedCount = 0;
    const mockToggleBtn = {
      title: "",
      attrs: {} as Record<string, string>,
      setAttribute(k: string, v: string) {
        this.attrs[k] = String(v);
      },
      focus() {
        toggleFocusedCount += 1;
        mockDoc.activeElement = mockToggleBtn;
      },
    };
    const shellClasses = new Set<string>();
    const mockShell = {
      classList: {
        remove: (c: string) => shellClasses.delete(c),
        add: (c: string) => shellClasses.add(c),
      },
      querySelector: (sel: string) => {
        if (sel === ".studio-sidebar") return mockAside;
        if (sel === '[data-ui="sidebar-toggle-btn"]') return mockToggleBtn;
        return null;
      },
    };
    const mockBody = { tagName: "BODY" };
    const mockDoc: {
      body: unknown;
      activeElement: unknown;
      querySelector: (sel: string) => unknown;
    } = {
      body: mockBody,
      activeElement: mockBody,
      querySelector: (sel: string) => (sel === ".studio-shell" ? mockShell : null),
    };
    const mockWin = { innerWidth: 1280 };
    const a11yState = { sidebarCollapsed: false, mobileNavOpen: false };
    const a11yFns = vm.runInNewContext(a11yBundle, {
      state: a11yState,
      window: mockWin,
      document: mockDoc,
      st: (k: string) => k,
    }) as {
      syncSidebarAccessibility: (shell?: unknown, opts?: Record<string, unknown>) => void;
      closeMobileNav: (opts?: Record<string, unknown>) => boolean;
    };

    // Desktop expanded
    a11yFns.syncSidebarAccessibility(mockShell);
    expect(mockAside.inert).toBe(false);
    expect(mockAside.attrs["aria-hidden"]).toBe("false");
    expect(mockToggleBtn.attrs["aria-expanded"]).toBe("true");

    // Desktop collapsed
    a11yState.sidebarCollapsed = true;
    a11yFns.syncSidebarAccessibility(mockShell);
    expect(mockAside.inert).toBe(true);
    expect(mockAside.attrs["aria-hidden"]).toBe("true");
    expect(mockToggleBtn.attrs["aria-expanded"]).toBe("false");

    // Narrow to 780px mobile viewport while desktop was collapsed, then open drawer
    mockWin.innerWidth = 780;
    a11yState.mobileNavOpen = true;
    shellClasses.add("mobile-nav-open");
    a11yFns.syncSidebarAccessibility(mockShell);
    expect(mockAside.inert).toBe(false);
    expect(mockAside.attrs["aria-hidden"]).toBe("false");
    expect(mockToggleBtn.attrs["aria-expanded"]).toBe("true");

    // Close mobile drawer while focus is inside sidebar -> inert=true, aria-expanded="false", focus returns to toggle
    mockDoc.activeElement = asideInnerBtn;
    const closed = a11yFns.closeMobileNav({ returnFocus: true });
    expect(closed).toBe(true);
    expect(a11yState.mobileNavOpen).toBe(false);
    expect(shellClasses.has("mobile-nav-open")).toBe(false);
    expect(mockAside.inert).toBe(true);
    expect(mockAside.attrs["aria-hidden"]).toBe("true");
    expect(mockToggleBtn.attrs["aria-expanded"]).toBe("false");
    expect(toggleFocusedCount).toBe(1);
    expect(mockDoc.activeElement).toBe(mockToggleBtn);
  });

  it("3. Search UI/UX contracts & VM behavior: copy, IME guards, min-query, immediate abort/seq & stale gating, draft/canvas isolation, route-first Back scope, zero unsafe sinks/select/emoji & asset sync", async () => {
    // 3A. Generated assets strictly in sync
    const { stdout: syncOut } = await execFileAsync(process.execPath, [
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(syncOut).toContain("in sync");

    // 3B. Strict syntax + zero unsafe DOM sinks + zero <select> + zero colorful UI emojis
    expect(() =>
      new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, "")),
    ).not.toThrow();
    const forbiddenSinks =
      /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/createElement\s*\(\s*["']select["']\s*\)/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(DEFAULT_SHELL_CSS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

    // 3C. Search copy, IME, concurrency, filter controls, keyboard nav, Canvas & scoped search markers
    for (const marker of [
      "搜索记录、对象、识界…",
      "Search entries, objects, realms...",
      "Meta+K Control+K",
      "isMacPlatform",
      "Ctrl K",
      "compositionstart",
      "compositionend",
      "isImeComposingEvent",
      "ev?.isComposing",
      "ev?.keyCode === 229",
      "meetsAutoSearchMinQuery",
      "AbortController",
      "AbortError",
      "createEmptySearchState",
      "canvasSearch",
      "invalidateSearchGeneration",
      "isSearchResultStale",
      "search-filter-bar",
      "search-scope-group",
      "search-kind-group",
      "search-objects-only-chip",
      "search-toggle-history",
      "search-toggle-seabed",
      "search-loading-bar",
      "search-modal-load-more",
      "search-modal-footer",
      "search-promote-canvas-btn",
      "studio-search-listbox",
      "aria-activedescendant",
      "ArrowDown",
      "ArrowUp",
      "canvas-search-view",
      "canvas-search-query-chip",
      "canvas-search-close",
      "canvas-search-load-more",
      "object-stream-search-toggle",
      "object-stream-search-input",
      "object-search-load-more",
      "realm-entries-search-input",
      "realm-search-load-more",
      "entry-realm-tag",
      "sidebar-search-objects-btn",
      "matchVisibleObjectsForPalette",
      "search-object-row",
      "formatSearchScopeSummary",
      "renderSearchEntryResults",
      "search-scope-banner",
      "getRenderViewKey",
    ]) {
      expect(DEFAULT_SHELL_JS, `missing search JS marker: ${marker}`).toContain(marker);
    }

    // 3C-2. IME guard placement: isImeComposingEvent MUST be the first statement before Escape/ArrowDown/Enter
    // in palette, window, realm-entries, and object-stream keydown handlers
    const paletteKeydown = extractBlock(
      DEFAULT_SHELL_JS.slice(DEFAULT_SHELL_JS.indexOf('panel.dataset.ui = "search-modal-panel"')),
      'panel.addEventListener("keydown",',
    );
    expect(paletteKeydown.indexOf("isImeComposingEvent")).toBeGreaterThan(-1);
    expect(paletteKeydown.indexOf("isImeComposingEvent")).toBeLessThan(paletteKeydown.indexOf('"Escape"'));
    expect(paletteKeydown.indexOf("isImeComposingEvent")).toBeLessThan(paletteKeydown.indexOf('"ArrowDown"'));
    expect(paletteKeydown.indexOf("isImeComposingEvent")).toBeLessThan(paletteKeydown.indexOf('"Enter"'));

    const windowKeydown = extractBlock(DEFAULT_SHELL_JS, 'window.addEventListener("keydown",');
    expect(windowKeydown.indexOf("isImeComposingEvent")).toBeGreaterThan(-1);
    expect(windowKeydown.indexOf("isImeComposingEvent")).toBeLessThan(windowKeydown.indexOf('"Escape"'));

    const realmKeydown = extractBlock(
      DEFAULT_SHELL_JS.slice(DEFAULT_SHELL_JS.indexOf('searchInp.dataset.ui = "realm-entries-search-input"')),
      'searchInp.addEventListener("keydown",',
    );
    expect(realmKeydown.indexOf("isImeComposingEvent")).toBeGreaterThan(-1);
    expect(realmKeydown.indexOf("isImeComposingEvent")).toBeLessThan(realmKeydown.indexOf('"Escape"'));

    const objectKeydown = extractBlock(
      DEFAULT_SHELL_JS.slice(DEFAULT_SHELL_JS.indexOf('streamSearchInp.dataset.ui = "object-stream-search-input"')),
      'streamSearchInp.addEventListener("keydown",',
    );
    expect(objectKeydown.indexOf("isImeComposingEvent")).toBeGreaterThan(-1);
    expect(objectKeydown.indexOf("isImeComposingEvent")).toBeLessThan(objectKeydown.indexOf('"Escape"'));

    // 3D. Monochrome mark.meru-hl (replaces off-palette amber) & borderless flat search rows & strong trigger border
    const hlBody = extractCssRuleBody(DEFAULT_SHELL_CSS, "mark.meru-hl");
    expect(hlBody).toContain("var(--meru-data-tint)");
    expect(hlBody).not.toContain("245, 158, 11");

    const triggerBody = extractCssRuleBody(DEFAULT_SHELL_CSS, ".search-trigger");
    expect(triggerBody).toContain("var(--meru-border-strong)");

    const rowBody = extractCssRuleBody(DEFAULT_SHELL_CSS, ".search-result-row");
    expect(rowBody).toMatch(/border:\s*none/);

    expect(DEFAULT_SHELL_CSS).toContain(".search-loading-bar::after");
    expect(DEFAULT_SHELL_CSS).toContain(".search-filter-bar");
    expect(DEFAULT_SHELL_CSS).toContain(".canvas-search-query-chip");
    expect(DEFAULT_SHELL_CSS).toContain(".nav-group-actions");
    expect(DEFAULT_SHELL_CSS).toContain(".object-stream-controls");

    // 3E. VM behavioral execution: min-query, IME helper, immediate abort/seq & stale gating (P1-1),
    // palette draft vs committed canvas isolation (P1-2), route-first scope hydration (P1-3), URL round-trip
    const vmBundle = [
      'const SEARCH_CJK_RE = /[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]/u;',
      "let globalImeComposing = false;",
      "let globalSearchDebounceTimer = null;",
      "let activeCanvasSearchUpdater = null;",
      "let activeSearchModalUpdater = null;",
      extractBlock(DEFAULT_SHELL_JS, "function isImeComposingEvent("),
      extractBlock(DEFAULT_SHELL_JS, "function meetsAutoSearchMinQuery("),
      extractBlock(DEFAULT_SHELL_JS, "function createEmptySearchState("),
      extractBlock(DEFAULT_SHELL_JS, "function createInitialSearchState("),
      extractBlock(DEFAULT_SHELL_JS, "function syncLegacySearchFields("),
      extractBlock(DEFAULT_SHELL_JS, "function getSearchTargetObjectRef("),
      extractBlock(DEFAULT_SHELL_JS, "function getSearchTargetRealmPath("),
      extractBlock(DEFAULT_SHELL_JS, "function getEffectiveSearchTarget("),
      extractBlock(DEFAULT_SHELL_JS, "function getEffectiveSearchScope("),
      extractBlock(DEFAULT_SHELL_JS, "function buildSearchApiParams("),
      extractBlock(DEFAULT_SHELL_JS, "function buildSearchSignature("),
      extractBlock(DEFAULT_SHELL_JS, "function isSearchResultStale("),
      extractBlock(DEFAULT_SHELL_JS, "function cancelPendingSearchTimer("),
      extractBlock(DEFAULT_SHELL_JS, "function abortInFlightSearch("),
      extractBlock(DEFAULT_SHELL_JS, "function invalidateSearchGeneration("),
      extractBlock(DEFAULT_SHELL_JS, "function notifyPaletteSearchSurface("),
      extractBlock(DEFAULT_SHELL_JS, "function notifyCanvasSearchSurface("),
      extractBlock(DEFAULT_SHELL_JS, "function resetSearchChannel("),
      extractBlock(DEFAULT_SHELL_JS, "function scheduleSearchChannel("),
      extractBlock(DEFAULT_SHELL_JS, "async function loadMoreSearchChannel("),
      extractBlock(DEFAULT_SHELL_JS, "function scheduleGlobalSearch("),
      extractBlock(DEFAULT_SHELL_JS, "function runCanvasSearch("),
      extractBlock(DEFAULT_SHELL_JS, "function promoteSearchToCanvas("),
      extractBlock(DEFAULT_SHELL_JS, "function exitCanvasSearch("),
      extractBlock(DEFAULT_SHELL_JS, "function hydrateCanvasSearchFromUrl("),
      extractBlock(DEFAULT_SHELL_JS, "function normalizeTabParam("),
      extractBlock(DEFAULT_SHELL_JS, "function isReservedShellPath("),
      extractBlock(DEFAULT_SHELL_JS, "function normalizeRealmPathname("),
      extractBlock(DEFAULT_SHELL_JS, "function parseUrlState("),
      extractBlock(DEFAULT_SHELL_JS, "function buildUrlFromState("),
      extractBlock(DEFAULT_SHELL_JS, "function getFilteredRealmEntries("),
      extractBlock(DEFAULT_SHELL_JS, "function getVisibleListEntries("),
      extractBlock(DEFAULT_SHELL_JS, "function getRenderViewKey("),
      `({
        setGlobalIme: (v) => { globalImeComposing = Boolean(v); },
        setUpdaters: (p, c) => { activeSearchModalUpdater = p; activeCanvasSearchUpdater = c; },
        isImeComposingEvent,
        meetsAutoSearchMinQuery,
        createEmptySearchState,
        createInitialSearchState,
        buildSearchSignature,
        isSearchResultStale,
        scheduleGlobalSearch,
        loadMoreSearchChannel,
        runCanvasSearch,
        promoteSearchToCanvas,
        exitCanvasSearch,
        hydrateCanvasSearchFromUrl,
        parseUrlState,
        buildUrlFromState,
        getVisibleListEntries,
        getRenderViewKey,
      })`,
    ].join("\n\n");

    const mockLocation = {
      pathname: "/eng",
      search: "?q=timeout&searchScope=realm&searchKind=decision&searchHistory=1&searchSeabed=1&entry=rec_99",
    };
    const pendingSearchRequests: Array<{
      query: string;
      params: Record<string, unknown>;
      signal?: AbortSignal;
      resolve: (val: unknown) => void;
    }> = [];
    let paletteNotifies = 0;
    let canvasNotifies = 0;

    const mockState: Record<string, unknown> = {
      activeRealmPath: "/eng",
      activeTab: "entries",
      realms: [{ path: "/" }, { path: "/eng" }],
      unfiledTriageOpen: false,
      selectedObject: null,
      previousObject: null,
      openEntry: null,
      focusedEntryId: null,
      focusedEntry: null,
      selectedChain: null,
      readerView: "md",
      realmEntries: [],
      entrySearchFilter: "",
      entryKindFilter: "all",
      objectEntries: [],
      objectStreamSearchQuery: "",
      objectStreamSearch: { items: [] },
      realmSearch: { items: [] },
      inboxEntries: [],
      brief: null,
      modal: "search",
      search: {},
      canvasSearch: {},
    };
    const helpers = vm.runInNewContext(vmBundle, {
      state: mockState,
      window: { location: mockLocation },
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      kindMeta: (k: string) => ({ key: k }),
      st: (k: string) => k,
      teardownStudioReader: () => {},
      closeModal: () => {
        mockState.modal = null;
      },
      syncUrlFromState: () => {},
      render: () => {},
      client: {
        search: (query: string, params: Record<string, unknown>, opts?: { signal?: AbortSignal }) =>
          new Promise((resolve) => {
            pendingSearchRequests.push({ query, params, signal: opts?.signal, resolve });
          }),
        show: async () => null,
      },
    }) as {
      setGlobalIme: (v: boolean) => void;
      setUpdaters: (p: () => void, c: () => boolean) => void;
      isImeComposingEvent: (ev: Record<string, unknown>, localFlag?: boolean) => boolean;
      meetsAutoSearchMinQuery: (q: string) => boolean;
      createEmptySearchState: () => Record<string, unknown>;
      createInitialSearchState: () => Record<string, unknown>;
      buildSearchSignature: (s: Record<string, unknown>) => string;
      isSearchResultStale: (s: Record<string, unknown>) => boolean;
      scheduleGlobalSearch: (opts?: Record<string, unknown>) => void;
      loadMoreSearchChannel: (
        s: Record<string, unknown>,
        notifyFn: () => void,
        opts?: Record<string, unknown>,
      ) => Promise<void>;
      runCanvasSearch: (opts?: Record<string, unknown>) => void;
      promoteSearchToCanvas: () => void;
      exitCanvasSearch: () => void;
      hydrateCanvasSearchFromUrl: (
        parsed: Record<string, unknown>,
        resolvedContext?: Record<string, unknown>,
      ) => boolean;
      parseUrlState: () => Record<string, unknown>;
      buildUrlFromState: () => string;
      getVisibleListEntries: () => Array<{ id: string }>;
      getRenderViewKey: () => string;
    };

    mockState.search = helpers.createEmptySearchState();
    mockState.canvasSearch = helpers.createEmptySearchState();
    helpers.setUpdaters(
      () => {
        paletteNotifies += 1;
      },
      () => {
        canvasNotifies += 1;
        return true;
      },
    );

    // IME helper behavior
    expect(helpers.isImeComposingEvent({ key: "Escape", isComposing: false, keyCode: 27 }, false)).toBe(false);
    expect(helpers.isImeComposingEvent({ key: "ArrowDown", isComposing: true }, false)).toBe(true);
    expect(helpers.isImeComposingEvent({ key: "Escape", keyCode: 229 }, false)).toBe(true);
    expect(helpers.isImeComposingEvent({ key: "Escape" }, true)).toBe(true);
    helpers.setGlobalIme(true);
    expect(helpers.isImeComposingEvent({ key: "ArrowDown", isComposing: false }, false)).toBe(true);
    helpers.setGlobalIme(false);

    // Min-query guard tests
    expect(helpers.meetsAutoSearchMinQuery("")).toBe(false);
    expect(helpers.meetsAutoSearchMinQuery("   ")).toBe(false);
    expect(helpers.meetsAutoSearchMinQuery("a")).toBe(false);
    expect(helpers.meetsAutoSearchMinQuery("ab")).toBe(true);
    expect(helpers.meetsAutoSearchMinQuery("发")).toBe(true);
    expect(helpers.meetsAutoSearchMinQuery("ENG-1378 回滚")).toBe(true);

    // URL parsing & round-trip with ?q= + filters + entry using state.canvasSearch
    const parsed = helpers.parseUrlState();
    expect(parsed.realmPath).toBe("/eng");
    expect(parsed.searchQuery).toBe("timeout");
    expect(parsed.searchScope).toBe("realm");
    expect(parsed.searchKind).toBe("decision");
    expect(parsed.searchHistory).toBe(true);
    expect(parsed.searchSeabed).toBe(true);
    expect(parsed.entryId).toBe("rec_99");

    mockState.canvasSearch = {
      ...helpers.createEmptySearchState(),
      q: "timeout",
      scope: "realm",
      kind: "decision",
      history: true,
      seabed: true,
      active: true,
      targetRealmPath: "/eng",
      items: [{ id: "rec_hit_1" }, { id: "rec_hit_2" }],
    };
    mockState.openEntry = { id: "rec_99" };

    const rebuiltUrl = helpers.buildUrlFromState();
    expect(rebuiltUrl).toBe(
      "/eng?q=timeout&searchScope=realm&searchKind=decision&searchHistory=1&searchSeabed=1&entry=rec_99",
    );
    expect(helpers.getVisibleListEntries().map((x) => x.id)).toEqual(["rec_hit_1", "rec_hit_2"]);
    expect(helpers.getRenderViewKey()).toContain("search:timeout");

    // P1-2: Editing palette draft MUST NOT overwrite committed Canvas search or URL or trigger Canvas updater
    canvasNotifies = 0;
    const draft = mockState.search as Record<string, unknown>;
    draft.q = "idempotency";
    draft.scope = "all";
    helpers.scheduleGlobalSearch({ immediate: false });
    expect((mockState.canvasSearch as Record<string, unknown>).q).toBe("timeout");
    expect((mockState.canvasSearch as Record<string, unknown>).scope).toBe("realm");
    expect(helpers.buildUrlFromState()).toContain("q=timeout");
    expect(canvasNotifies).toBe(0);

    // P1-1: Immediate abort + seq invalidation BEFORE 220ms debounce fires
    pendingSearchRequests.length = 0;
    draft.q = "rollback";
    helpers.scheduleGlobalSearch({ immediate: true });
    expect(pendingSearchRequests).toHaveLength(1);
    const req1 = pendingSearchRequests[0]!;
    const seqAfterReq1 = draft.seq as number;
    expect(req1.signal?.aborted).toBe(false);

    // User types new query while rollback is still in flight -> MUST abort req1 and bump seq IMMEDIATELY!
    draft.q = "zzabsolutelynomatches";
    helpers.scheduleGlobalSearch({ immediate: false });
    expect(req1.signal?.aborted).toBe(true);
    expect(draft.seq as number).toBeGreaterThan(seqAfterReq1);
    expect(draft.status).toBe("loading");

    // Even if req1 resolves late, it MUST NOT overwrite items or turn off loading
    req1.resolve({ items: [{ id: "rec_stale_1" }], nextCursor: "cur_1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(draft.items).toEqual([]);
    expect(draft.status).toBe("loading");

    // Stale-signature gating blocks pagination until fresh results match currentSignature
    draft.q = "rollback";
    draft.executedQuery = "rollback";
    draft.executedSignature = helpers.buildSearchSignature(draft);
    draft.items = [{ id: "rec_rb_1" }];
    draft.nextCursor = "cur_next";
    draft.hasMore = true;
    draft.status = "done";
    expect(helpers.isSearchResultStale(draft)).toBe(false);

    draft.q = "zzabsolutelynomatches";
    expect(helpers.isSearchResultStale(draft)).toBe(true);
    const reqCountBeforeStalePaginate = pendingSearchRequests.length;
    await helpers.loadMoreSearchChannel(draft, () => {}, { limit: 20 });
    expect(pendingSearchRequests.length).toBe(reqCountBeforeStalePaginate);

    // Short query (< 2 Latin chars) immediately clears stale items and resets status to idle
    draft.q = "z";
    helpers.scheduleGlobalSearch({ immediate: false });
    expect(draft.items).toEqual([]);
    expect(draft.status).toBe("idle");
    expect(draft.executedSignature).toBe("");

    // Promoting palette draft commits into state.canvasSearch
    draft.q = "idempotency";
    draft.scope = "realm";
    draft.kind = "finding";
    mockState.openEntry = null;
    helpers.promoteSearchToCanvas();
    expect((mockState.canvasSearch as Record<string, unknown>).active).toBe(true);
    expect((mockState.canvasSearch as Record<string, unknown>).q).toBe("idempotency");
    expect((mockState.canvasSearch as Record<string, unknown>).scope).toBe("realm");
    expect((mockState.canvasSearch as Record<string, unknown>).kind).toBe("finding");
    expect(helpers.buildUrlFromState()).toBe("/eng?q=idempotency&searchScope=realm&searchKind=finding");

    // P1-3: Route-first object scope hydration MUST send destination object (edge-gateway), NOT left object (payments-api)
    pendingSearchRequests.length = 0;
    mockState.selectedObject = { ref: "service:payments-api" };
    (mockState.canvasSearch as Record<string, unknown>).active = false;
    helpers.hydrateCanvasSearchFromUrl(
      {
        realmPath: "/",
        objectRef: "service:edge-gateway",
        searchQuery: "rollback",
        searchScope: "object",
        searchKind: "all",
        searchHistory: false,
        searchSeabed: false,
      },
      { realmPath: "/", objectRef: "service:edge-gateway" },
    );
    expect(pendingSearchRequests).toHaveLength(1);
    expect(pendingSearchRequests[0]!.params.about).toBe("service:edge-gateway");
    // R2 P1 guard: buildUrlFromState MUST prefer committed canvasSearch targetObjectRef over stale selectedObject
    expect(helpers.buildUrlFromState()).toContain("object=service%3Aedge-gateway");
    expect(helpers.buildUrlFromState()).not.toContain("payments-api");

    // Unified navEpoch navigation-generation guard: applyUrlStateFromLocation advances navEpoch & selectObjectByRef checks myNavEpoch !== state.navEpoch
    const applyUrlFn = extractBlock(DEFAULT_SHELL_JS, "async function applyUrlStateFromLocation(");
    expect(applyUrlFn).toContain("const myNavEpoch = advanceNavEpoch();");
    expect(applyUrlFn).toContain("expectedNavEpoch: myNavEpoch");
    const selectObjFn = extractBlock(DEFAULT_SHELL_JS, "async function selectObjectByRef(");
    expect(selectObjFn).toContain("myNavEpoch !== state.navEpoch");

    // R2/R3 P2 debounce cancellation guard: closeModal cancels pending search debounce timer and reverts unexecuted draft
    const closeModalFn = extractBlock(DEFAULT_SHELL_JS, "function closeModal(");
    expect(closeModalFn).toContain("cancelPendingSearchTimer(state.search)");
    expect(closeModalFn).toContain('state.search.q = state.search.executedQuery || ""');

    // Exiting canvas search clears ?q and search params cleanly
    mockState.selectedObject = null;
    helpers.exitCanvasSearch();
    mockState.openEntry = null;
    expect(helpers.buildUrlFromState()).toBe("/eng");
    expect(helpers.getRenderViewKey()).not.toContain("search:");
    expect(paletteNotifies).toBeGreaterThan(0);
  });

  it("4. v0.8.12 release invariants: version parity, Schema v17 (31 tables, 37 indexes, 0 sqlite_stat%), MCP 7 tools <= 6000, TOP_LEVEL_HELP <= 30, SKILL.md 25 lines unchanged & OSS hygiene", async () => {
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
      const content = fs.readFileSync(path.resolve(rel), "utf8");
      expect(content).toContain("ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.9.8}");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.5");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.3");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.2");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.1");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.9.0");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.17");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.16");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.13");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.12");
      expect(content).not.toContain("MERU_MIND_TAG:-v0.8.11");
    }

    expect(fs.readFileSync(path.resolve("CHANGELOG.md"), "utf8")).toContain(
      "## [0.8.12] - 2026-12-04",
    );
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain(
      "Known Limitations (`v0.9.8`)",
    );
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.12`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.13`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.16`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.17`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.0`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.1`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.2`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.3`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.4`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.5`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.9.6`**:");
    expect(fs.readFileSync(path.resolve("README.md"), "utf8")).toContain("- **`v0.8.14`**:");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain(
      "已知局限（`v0.9.8`）",
    );
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.12`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.13`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.16`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.17`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.0`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.1`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.2`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.3`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.4`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.5`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.9.6`**：");
    expect(fs.readFileSync(path.resolve("README.zh-CN.md"), "utf8")).toContain("- **`v0.8.14`**：");

    // Schema v17, 31 tables, 37 indexes, 0 sqlite_stat%
    const schemaHome = makeTempDir("meru-v0812-schema-");
    const srv = await startMindServer({
      homeDir: schemaHome,
      host: "127.0.0.1",
      port: 0,
      demo: true,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const db = new DatabaseSync(path.join(schemaHome, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const schemaRow = db
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number };
      const coreTables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const coreIndexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const statTables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sqlite_stat%'",
        )
        .all() as Array<{ name: string }>;
      expect(schemaRow.v).toBe(18);
      expect(coreTables.length).toBe(33);
      expect(coreIndexes.length).toBe(38);
      expect(statTables.length).toBe(0);
    } finally {
      db.close();
    }

    // MCP strictly 7 tools <= 6000 wire JSON chars (stdio + HTTP)
    const mcpHome = makeTempDir("meru-v0812-mcp-");
    const localMcp = await createMindMcpServer({
      homeDir: mcpHome,
      actorId: "budget-agent",
    });
    const [lt1, lt2] = InMemoryTransport.createLinkedPair();
    await localMcp.server.connect(lt1);
    const localClient = new Client({ name: "v0812-local", version: "1.0.0" });
    await localClient.connect(lt2);
    const localTools = (await localClient.listTools()).tools;
    await localClient.close();
    await localMcp.server.close();
    await localMcp.engine.close();

    const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const httpSurface = new LocalMindSurface({
      engine: srv.engine,
      principal: {
        tokenId: null,
        orgId: srv.orgId,
        actor: { id: "budget-agent", kind: "agent" },
        boundRealmId: root.id,
        boundSource: "token",
        authKind: "bearer",
      },
      wakeBus: srv.wakeBus,
      ownsEngine: false,
    });
    const httpMcp = createSurfaceMcpServer(httpSurface);
    const [ht1, ht2] = InMemoryTransport.createLinkedPair();
    await httpMcp.connect(ht1);
    const httpClient = new Client({ name: "v0812-http", version: "1.0.0" });
    await httpClient.connect(ht2);
    const httpTools = (await httpClient.listTools()).tools;
    await httpClient.close();
    await httpMcp.close();

    expect(localTools.length).toBe(7);
    expect(httpTools.length).toBe(7);
    expect(JSON.stringify(localTools).length).toBeLessThanOrEqual(6000);
    expect(JSON.stringify(httpTools).length).toBeLessThanOrEqual(6000);

    // TOP_LEVEL_HELP <= 30 lines
    const helpRes = await runCliOnce(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    // skills/meru-mind/SKILL.md strictly 25 lines
    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n").length;
    expect(skillLines).toBe(25);

    // OSS hygiene check passes cleanly
    const { stdout: ossOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/check-oss.mjs"),
    ]);
    expect(ossOut).toContain("PASSED");
  });
});
