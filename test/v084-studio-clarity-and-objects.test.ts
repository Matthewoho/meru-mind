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
  let braceDepth = 0;
  let bracketDepth = 0;
  let started = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble)) {
      escaped = true;
      continue;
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

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.4 C5 & C6 — MindPulse 10s Decoupled Poll, 5 Clarity Fixes, 26-Icon Pack, Custom Categories & Linear Objects Directory", () => {
  it("C5: Decoupled 10s pulse poll + 40s self-heartbeat, local freshness recompute, initial-only tab selection, honest dots, icon-text alignment & plain-language tooltips", () => {
    // 1. Decoupled polling constants, monotonic pulseListSeq, popover guard & noPulse skip
    expect(DEFAULT_SHELL_JS).toContain("const PULSE_LIST_POLL_MS = 10_000;");
    expect(DEFAULT_SHELL_JS).toContain("const PULSE_SELF_HEARTBEAT_MS = 40_000;");
    expect(DEFAULT_SHELL_JS).toContain("async function studioPulseListPollTick()");
    expect(DEFAULT_SHELL_JS).toContain("async function studioPulseSelfHeartbeatTick()");
    expect(DEFAULT_SHELL_JS).toContain("const reqSeq = ++state.pulseListSeq;");
    expect(DEFAULT_SHELL_JS).toContain("if (reqSeq !== state.pulseListSeq) return;");
    expect(DEFAULT_SHELL_JS).toContain("if (!state.presenceHovered && !state.popover)");
    expect(DEFAULT_SHELL_JS).toContain("state.whoami.noPulse === true");
    expect(DEFAULT_SHELL_JS).toContain("state.whoami?.noPulse !== true");
    expect(DEFAULT_SHELL_JS).toContain("}, PULSE_LIST_POLL_MS);");
    expect(DEFAULT_SHELL_JS).toContain("}, PULSE_SELF_HEARTBEAT_MS);");

    // 2. Contradictory empty-state banner removed above unkeyed sessions
    expect(DEFAULT_SHELL_JS).not.toContain('hint.dataset.ui = "presence-no-active-tasks"');

    // 3. Honest status dots CSS: amber reserved EXCLUSIVELY for collision, turn-ended is hollow ring, passive is hollow muted dot
    expect(DEFAULT_SHELL_CSS).toContain(".status-dot.collision");
    expect(DEFAULT_SHELL_CSS).toContain(".status-dot.working");
    expect(DEFAULT_SHELL_CSS).toContain(".status-dot.passive");
    expect(DEFAULT_SHELL_CSS).toContain(".status-dot.turn-ended");
    expect(DEFAULT_SHELL_CSS).not.toContain(".status-dot.paused");
    const amberMatches = DEFAULT_SHELL_CSS.match(/#d97706/g) || [];
    expect(amberMatches.length).toBe(1);

    // 4. Plain-language tooltips & narrative/rule labels (ZH + EN)
    for (const marker of [
      'unfiledTooltip: () => "Not linked to any object"',
      'unfiledTooltip: () => "未关联到任何对象"',
      'inboxTooltip: "No realm assigned yet"',
      'inboxTooltip: "未指定识界，待归类"',
      'mentionsTooltip: "Mentioned in text, not yet linked"',
      'mentionsTooltip: "正文提到了它但还没关联"',
      'mentionsApproxTooltip: "Mentioned in text, not yet linked · Last 90 days only"',
      'mentionsApproxTooltip: "正文提到了它但还没关联 · 仅统计近 90 天"',
      'narrativeNonBinding: "AI Summary"',
      'narrativeNonBinding: "AI 摘要"',
      'narrativeNonBindingTooltip: "Agent 自动生成，不具约束力"',
      'freshnessSoftStale: "Newer entries"',
      'freshnessSoftStale: "有新记录"',
      'ruleGroupWall: "Realm rules"',
      'ruleGroupWall: "识界规矩"',
      'ruleGroupWith: "Related object rules"',
      'ruleGroupWith: "关联对象规矩"',
      'dotPassive: "近期查/写记忆（无实时心跳）"',
      'dotPassive: "Recent memory activity (no live heartbeat)"',
    ]) {
      expect(DEFAULT_SHELL_JS).toContain(marker);
    }

    // 5. Execute extracted helpers in VM to verify exact runtime behavior
    const bundle = [
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      "const PULSE_ONLINE_WINDOW_MS = 90_000;",
      "const PULSE_ACTIVE_WINDOW_MS = 15 * 60_000;",
      "const PULSE_TURN_ENDED_WINDOW_MS = 24 * 60 * 60_000;",
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionTimestamp("),
      extractBlock(DEFAULT_SHELL_JS, "function comparePulsesByActionTime("),
      extractBlock(DEFAULT_SHELL_JS, "function getSessionActionKind("),
      extractBlock(DEFAULT_SHELL_JS, "function isTurnEndedSession("),
      extractBlock(DEFAULT_SHELL_JS, "function isPassiveMemorySession("),
      extractBlock(DEFAULT_SHELL_JS, "function sessionDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function groupDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function groupDotTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function workGroupDotClass("),
      extractBlock(DEFAULT_SHELL_JS, "function workGroupDotTitle("),
      extractBlock(DEFAULT_SHELL_JS, "function recomputePulseFreshness("),
      extractBlock(DEFAULT_SHELL_JS, "function recomputeLocalPulseFreshness("),
      extractBlock(DEFAULT_SHELL_JS, "function groupPulsesByActor("),
      extractBlock(DEFAULT_SHELL_JS, "function applyPulsePayload("),
      "({ getSessionActionKind, isTurnEndedSession, isPassiveMemorySession, sessionDotClass, groupDotClass, groupDotTitle, workGroupDotClass, workGroupDotTitle, recomputePulseFreshness, groupPulsesByActor, applyPulsePayload })",
    ].join("\n\n");

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      pulses: [],
      inFlight: [],
      unkeyedCount: 0,
      presenceHovered: false,
      popover: null,
      pendingPulsePatch: null,
      presenceMode: "people",
      presenceModeInitialized: false,
      presenceModeUserSet: false,
    };

    const api = vm.runInNewContext(bundle, { state }) as {
      getSessionActionKind: (s: Record<string, unknown>) => string;
      sessionDotClass: (s: Record<string, unknown>) => string;
      groupDotClass: (g: Record<string, unknown>) => string;
      groupDotTitle: (g: Record<string, unknown>) => string;
      workGroupDotClass: (w: Record<string, unknown>, p?: Array<Record<string, unknown>>) => string;
      workGroupDotTitle: (w: Record<string, unknown>, p?: Array<Record<string, unknown>>) => string;
      isPassiveMemorySession: (s: Record<string, unknown>) => boolean;
      recomputePulseFreshness: (list: Array<Record<string, unknown>>, nowMs: number) => void;
      groupPulsesByActor: (pulses: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
      applyPulsePayload: (res: Record<string, unknown>, deferIfHovered?: boolean) => void;
    };

    // Icon-text alignment: note takes precedence over an older unrelated search trail
    expect(
      api.getSessionActionKind({
        note: "Triage alert batch #42",
        trail: [{ kind: "search", summary: "searching logs" }],
      }),
    ).toBe("note");
    expect(
      api.getSessionActionKind({
        note: null,
        trail: [{ kind: "search", summary: "searching logs" }],
      }),
    ).toBe("search");
    expect(
      api.getSessionActionKind({
        note: null,
        trail: [],
        lastWrite: { kind: "write", summary: "wrote decision" },
      }),
    ).toBe("write");

    // Honest status dot classification
    expect(api.sessionDotClass({ online: true, actorKind: "human", mode: "observing", state: "active" })).toBe("status-dot");
    expect(api.sessionDotClass({ online: true, actorKind: "agent", mode: "working", state: "working" })).toBe("status-dot working");
    expect(api.sessionDotClass({ online: false, heartbeat: false, active: true, state: "active", trail: [{ kind: "read", summary: "show /ops" }] })).toBe("status-dot passive");
    expect(api.isPassiveMemorySession({ online: false, heartbeat: false, active: true, state: "active", trail: [{ kind: "read", summary: "show /ops" }] })).toBe(true);
    expect(api.sessionDotClass({ online: false, heartbeat: true, state: "turn_ended" })).toBe("status-dot turn-ended");
    expect(api.sessionDotClass({ online: false, heartbeat: true, state: "silent", active: false })).toBe("status-dot idle");

    // Local relative-time & online/active recomputation (including fresh turn_ended <= 90s!)
    const t0 = Date.parse("2026-11-30T12:00:00.000Z");
    const samples: Array<Record<string, unknown>> = [
      { sessionId: "s1", lastSeenAt: "2026-11-30T11:59:30.000Z", heartbeat: true, online: true, active: true, ageSeconds: 0 },
      { sessionId: "s2", lastSeenAt: "2026-11-30T11:57:00.000Z", heartbeat: true, online: true, active: true, ageSeconds: 0 },
      { sessionId: "s3", lastSeenAt: "2026-11-30T11:58:00.000Z", heartbeat: false, online: false, active: true, ageSeconds: 0 },
      {
        sessionId: "s4-ended",
        actorId: "worker-ended",
        actorKind: "agent",
        lastSeenAt: "2026-11-30T11:59:55.000Z",
        heartbeat: true,
        mode: "working",
        state: "turn_ended",
        online: false,
        active: true,
        ageSeconds: 0,
      },
      {
        sessionId: "s5-ended-2h",
        actorId: "worker-ended-old",
        actorKind: "agent",
        lastSeenAt: "2026-11-30T10:00:00.000Z",
        heartbeat: true,
        mode: "working",
        state: "turn_ended",
        online: false,
        active: true,
        ageSeconds: 0,
      },
    ];
    api.recomputePulseFreshness(samples, t0);
    expect(samples[0]!.ageSeconds).toBe(30);
    expect(samples[0]!.online).toBe(true);
    expect(samples[1]!.ageSeconds).toBe(180);
    expect(samples[1]!.online).toBe(false);
    expect(samples[1]!.active).toBe(true);
    expect(samples[2]!.ageSeconds).toBe(120);
    expect(samples[2]!.online).toBe(false);
    expect(samples[2]!.active).toBe(true);

    // T1 regression: fresh turn_ended (age=5s <= 90s, heartbeat=true, mode="working") MUST keep online=false
    // and render hollow cyan turn-ended dot in BOTH People actor group header AND In-flight work row!
    const freshTurnEnded = samples[3]!;
    expect(freshTurnEnded.ageSeconds).toBe(5);
    expect(freshTurnEnded.online).toBe(false);
    expect(freshTurnEnded.active).toBe(true);
    expect(samples[4]!.online).toBe(false);
    expect(samples[4]!.active).toBe(true); // turn_ended stays active within 24h window

    const [endedActorGroup] = api.groupPulsesByActor([freshTurnEnded]);
    expect(endedActorGroup!.online).toBe(false);
    expect(api.groupDotClass(endedActorGroup!)).toBe("status-dot turn-ended");
    expect(api.groupDotTitle(endedActorGroup!)).toBe("本回合已结束");
    const endedWorkGroup = { key: "work:linear:ENG-42", hasCollision: false, participants: [freshTurnEnded] };
    expect(api.workGroupDotClass(endedWorkGroup, [freshTurnEnded])).toBe("status-dot turn-ended");
    expect(api.workGroupDotTitle(endedWorkGroup, [freshTurnEnded])).toBe("本回合已结束");

    // Defensive guard: even if a turn_ended session arrives with stale online=true, dot helpers NEVER show working
    const staleTurnEnded = { ...freshTurnEnded, online: true };
    expect(api.groupDotClass({ online: true, active: true, sessions: [staleTurnEnded] })).toBe("status-dot turn-ended");
    expect(api.groupDotTitle({ online: true, active: true, sessions: [staleTurnEnded] })).toBe("本回合已结束");
    expect(api.workGroupDotClass({ hasCollision: false, participants: [staleTurnEnded] }, [staleTurnEnded])).toBe("status-dot turn-ended");
    expect(api.workGroupDotTitle({ hasCollision: false, participants: [staleTurnEnded] }, [staleTurnEnded])).toBe("本回合已结束");

    // Initial-only presence mode selection: background polls NEVER flip the tab
    api.applyPulsePayload({ pulses: [], inFlight: [], unkeyedCount: 0 }, false);
    expect(state.presenceMode).toBe("people");
    expect(state.presenceModeInitialized).toBe(true);

    // Subsequent background poll arrives with an in-flight task -> MUST stay on "people"!
    api.applyPulsePayload({ pulses: [], inFlight: [{ key: "ENG-42", participants: [] }], unkeyedCount: 0 }, true);
    expect(state.presenceMode).toBe("people");

    // Open popover protection: background poll defers payload while popover is open (even when not hovered)
    state.popover = { kind: "member-card" };
    state.presenceHovered = false;
    const deferredPayload = { pulses: [freshTurnEnded], inFlight: [], unkeyedCount: 1 };
    api.applyPulsePayload(deferredPayload, true);
    expect(state.pendingPulsePatch).toBe(deferredPayload);
    expect(state.pulses).toEqual([]);
    state.popover = null;
  });

  it("C6: 26+ monochrome linear SVG icon pack, smart semantic matcher, custom category labels, full-width container-math Objects directory & zero-403 creation flow", async () => {
    const { stdout } = await execFileAsync(process.execPath, [
      "--no-warnings",
      path.resolve("scripts/generate-ui-assets.mjs"),
      "--check",
    ]);
    expect(stdout).toContain("in sync");

    // Zero dangerous sinks, zero <select>, zero colorful emojis
    const forbiddenSinks = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\s*\(|document\.write\s*\(/;
    expect(DEFAULT_SHELL_JS).not.toMatch(forbiddenSinks);
    expect(CLIENT_JS_SOURCE).not.toMatch(forbiddenSinks);
    expect(DEFAULT_SHELL_JS).not.toMatch(/createElement\s*\(\s*["']select["']\s*\)/);
    expect(DEFAULT_SHELL_JS).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(() => new vm.Script(DEFAULT_SHELL_JS.replace(/^import\s+.*$/gm, ""))).not.toThrow();

    // Old unbounded 11-column grid removed; full-width container-math hairline directory present
    expect(DEFAULT_SHELL_JS).not.toContain("object-chip-grid");
    expect(DEFAULT_SHELL_CSS).not.toContain(".object-chip-grid");
    expect(DEFAULT_SHELL_CSS).not.toMatch(/\.objects-directory\s*\{[^}]*max-width/s);
    const compactGridRule = /\.objects-compact-grid\s*\{([^}]*)\}/.exec(DEFAULT_SHELL_CSS);
    expect(compactGridRule).not.toBeNull();
    expect(compactGridRule![1]).toContain("auto-fill");
    expect(compactGridRule![1]).toContain("360px");
    expect(compactGridRule![1]).toContain("/ 4");
    const mediaBlocks = DEFAULT_SHELL_CSS.match(/@media[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    for (const block of mediaBlocks) {
      expect(block).not.toContain(".objects-compact-grid");
    }
    expect(DEFAULT_SHELL_CSS).toMatch(/\.object-dir-ident\s*\{[^}]*max-width:\s*42%;/s);
    expect(DEFAULT_SHELL_JS).toContain("renderObjectsDirectory");
    expect(DEFAULT_SHELL_JS).toContain("objects-detail-list");
    expect(DEFAULT_SHELL_JS).toContain("objects-compact-grid");
    expect(DEFAULT_SHELL_JS).toContain("create-object-modal");
    expect(DEFAULT_SHELL_JS).toContain("create-object-cli-fallback");
    expect(CLIENT_JS_SOURCE).toContain('apiRequest("POST", "/v1/objects", { body: input })');

    // Execute icon & label helpers in VM
    const iconBundle = [
      extractBlock(DEFAULT_SHELL_JS, "const VOCAB = {"),
      'const state = { lang: "zh-CN" };',
      extractBlock(DEFAULT_SHELL_JS, "function st("),
      extractBlock(DEFAULT_SHELL_JS, "const OBJECT_KIND_ICONS = {"),
      extractBlock(DEFAULT_SHELL_JS, "const OBJECT_KIND_MATCH_RULES = ["),
      extractBlock(DEFAULT_SHELL_JS, "function resolveObjectIconKey("),
      extractBlock(DEFAULT_SHELL_JS, "const OBJECT_KIND_VOCAB_KEY = {"),
      extractBlock(DEFAULT_SHELL_JS, "function formatCustomKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function objectKindLabel("),
      extractBlock(DEFAULT_SHELL_JS, "function buildCreateObjectCliCommand("),
      "({ state, OBJECT_KIND_ICONS, resolveObjectIconKey, objectKindLabel, buildCreateObjectCliCommand })",
    ].join("\n\n");

    const iconsApi = vm.runInNewContext(iconBundle, {}) as {
      state: { lang: string };
      OBJECT_KIND_ICONS: Record<string, unknown[]>;
      resolveObjectIconKey: (k: string) => string;
      objectKindLabel: (k: string) => string;
      buildCreateObjectCliCommand: (r: string, k: string, n: string, p?: string) => string;
    };

    // 26 canonical categories + 1 default object icon = 27 icons
    expect(Object.keys(iconsApi.OBJECT_KIND_ICONS).length).toBeGreaterThanOrEqual(27);
    const canonicalKinds = [
      "project", "service", "person", "repo", "env", "database", "cluster",
      "domain", "vendor", "account", "team", "channel", "workflow", "model",
      "agent", "incident", "tool", "doc", "queue", "storage", "network",
      "key", "metric", "app", "feature", "region",
    ];
    for (const ck of canonicalKinds) {
      expect(iconsApi.resolveObjectIconKey(ck)).toBe(ck);
      expect(iconsApi.objectKindLabel(ck)).toBeTruthy();
    }

    // Smart semantic keyword matcher on custom agent-invented slugs
    expect(iconsApi.resolveObjectIconKey("pg-cluster")).toBe("cluster");
    expect(iconsApi.resolveObjectIconKey("k8s-node")).toBe("cluster");
    expect(iconsApi.resolveObjectIconKey("prod-pg")).toBe("database");
    expect(iconsApi.resolveObjectIconKey("redis-cache")).toBe("database");
    expect(iconsApi.resolveObjectIconKey("cloud-account")).toBe("account");
    expect(iconsApi.resolveObjectIconKey("lark-channel")).toBe("channel");
    expect(iconsApi.resolveObjectIconKey("llm-model")).toBe("model");
    expect(iconsApi.resolveObjectIconKey("ci-pipeline")).toBe("workflow");
    expect(iconsApi.resolveObjectIconKey("ops-bot")).toBe("agent");
    expect(iconsApi.resolveObjectIconKey("s3-bucket")).toBe("storage");
    expect(iconsApi.resolveObjectIconKey("api-gateway")).toBe("network");
    expect(iconsApi.resolveObjectIconKey("tls-cert")).toBe("key");
    expect(iconsApi.resolveObjectIconKey("slo-monitor")).toBe("metric");
    expect(iconsApi.resolveObjectIconKey("ios-client")).toBe("app");
    expect(iconsApi.resolveObjectIconKey("gpu-pool")).toBe("object");

    // Clean custom label formatting + bilingual canonical labels
    expect(iconsApi.objectKindLabel("cluster")).toBe("集群");
    expect(iconsApi.objectKindLabel("database")).toBe("数据库");
    expect(iconsApi.objectKindLabel("gpu-pool")).toBe("Gpu Pool");
    expect(iconsApi.objectKindLabel("k8s-node")).toBe("K8S Node");
    iconsApi.state.lang = "en";
    expect(iconsApi.objectKindLabel("cluster")).toBe("Cluster");
    expect(iconsApi.objectKindLabel("database")).toBe("Database");

    // Read-only CLI fallback command formatting (POSIX single-quoting + leading-dash flag safety)
    expect(iconsApi.buildCreateObjectCliCommand("/ops/infra", "pg-cluster", "primary-db", "")).toBe(
      "meru-mind object create --in /ops/infra --kind pg-cluster --name primary-db",
    );
    expect(iconsApi.buildCreateObjectCliCommand("/ops/infra", "service", "api", "project:core")).toBe(
      "meru-mind object create --in /ops/infra --kind service --name api --parent project:core",
    );
    expect(iconsApi.buildCreateObjectCliCommand("/ops", "service", "cost$5", "")).toBe(
      "meru-mind object create --in /ops --kind service --name 'cost$5'",
    );
    expect(iconsApi.buildCreateObjectCliCommand("/ops", "service", "$(id)", "")).toBe(
      "meru-mind object create --in /ops --kind service --name '$(id)'",
    );
    expect(iconsApi.buildCreateObjectCliCommand("/ops", "service", "`whoami`", "a'b")).toBe(
      "meru-mind object create --in /ops --kind service --name '`whoami`' --parent 'a'\\''b'",
    );
    expect(iconsApi.buildCreateObjectCliCommand("/ops", "service", "-leading", "-parent")).toBe(
      "meru-mind object create --in /ops --kind service --name='-leading' --parent='-parent'",
    );

    // Live HTTP test: Cookie POST /v1/objects creates a custom-kind object in a writable realm with 200 OK
    const srv = await startMindServer({
      homeDir: makeTempDir("meru-v084-c6-custom-kind-"),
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

    const cookie = await mintCookieHeader(srv.url, rootTok.token);
    const createRes = await fetch(`${srv.url}/v1/objects`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        kind: "pg-cluster",
        name: "primary-db",
      }),
    });
    expect(createRes.status).toBe(200);
    const createdJson = (await createRes.json()) as {
      created: boolean;
      object: { kind: string; name: string };
    };
    expect(createdJson.created).toBe(true);
    expect(createdJson.object.kind).toBe("pg-cluster");
    expect(createdJson.object.name).toBe("primary-db");
  });
});
