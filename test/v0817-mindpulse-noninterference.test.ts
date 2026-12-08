import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_JS_SOURCE,
  MAX_TRAIL_ITEMS_PER_NAMESPACE,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  setActorPulseVisibility,
  startMindServer,
  type MindServerHandle,
  type Principal,
  type PulseActionDetail,
  type PulseDeclareResult,
  type PulseEntry,
  type PulseEventKind,
  type PulseListResult,
  type PulseMode,
  type PulseTrailItem,
} from "../src/index.js";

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

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Deterministic Mulberry32 PRNG for reproducible property-based fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: ReadonlyArray<T>): T {
  return items[Math.floor(rng() * items.length)]!;
}

type RealmKey =
  | "root"
  | "a"
  | "aSub"
  | "aOther"
  | "b"
  | "bShared"
  | "c"
  | "cVault";

interface NormalizedTrailItem {
  realmPath: string;
  at: string;
  kind: PulseTrailItem["kind"];
  summary: string;
  targetRef: string | null;
  keys: string[];
}

interface NormalizedProjection {
  exists: boolean;
  realmPath?: string;
  lastSeenAt?: string;
  ageSeconds?: number;
  online?: boolean;
  active?: boolean;
  heartbeat?: boolean;
  state?: PulseEntry["state"];
  mode?: PulseEntry["mode"];
  turnEndedAt?: string | null;
  note?: string | null;
  focus?: string[];
  keys?: string[];
  activity?: string | null;
  lastActionAt?: string | null;
  cursor?: {
    realmPath: string;
    at: string;
    targetRef: string | null;
  } | null;
  trail?: NormalizedTrailItem[];
  lastWrite?: NormalizedTrailItem | null;
}

function normalizeTrailItem(item: PulseTrailItem): NormalizedTrailItem {
  return {
    realmPath: item.realmPath,
    at: item.at,
    kind: item.kind,
    summary: item.summary,
    targetRef: item.targetRef ?? null,
    keys: [...item.keys],
  };
}

function normalizeProjection(row: PulseEntry | undefined): NormalizedProjection {
  if (!row) return { exists: false };
  return {
    exists: true,
    realmPath: row.realmPath,
    lastSeenAt: row.lastSeenAt,
    ageSeconds: row.ageSeconds,
    online: row.online,
    active: row.active,
    heartbeat: row.heartbeat,
    state: row.state,
    mode: row.mode,
    turnEndedAt: row.turnEndedAt,
    note: row.note,
    focus: [...row.focus],
    keys: [...row.keys],
    activity: row.activity,
    lastActionAt: row.lastActionAt,
    cursor: row.cursor
      ? {
          realmPath: row.cursor.realmPath,
          at: row.cursor.at,
          targetRef: row.cursor.targetRef ?? null,
        }
      : null,
    trail: row.trail.map(normalizeTrailItem),
    lastWrite: row.lastWrite ? normalizeTrailItem(row.lastWrite) : null,
  };
}

type TraceAction =
  | {
      kind: "observe_read_ledger";
      atMs: number;
      realmKey: RealmKey;
      title: string;
      targetRef: string;
      updateCursor: boolean;
    }
  | {
      kind: "observe_read_drive";
      atMs: number;
      realmKey: RealmKey;
      fileName: string;
      updateCursor: boolean;
    }
  | {
      kind: "observe_search";
      atMs: number;
      realmKey: RealmKey;
      query: string;
    }
  | {
      kind: "observe_write_ledger";
      atMs: number;
      realmKey: RealmKey;
      title: string;
      targetRef: string;
    }
  | {
      kind: "observe_write_drive";
      atMs: number;
      realmKey: RealmKey;
      fileName: string;
    }
  | {
      kind: "cookie_cursor";
      atMs: number;
      realmKey: RealmKey;
      cursorRef: string | null;
      cursorAssetClass: "ledger" | "drive";
    }
  | {
      kind: "bearer_declare";
      atMs: number;
      homeRealmKey: RealmKey;
      event?: PulseEventKind;
      mode?: PulseMode;
      note?: string | null;
      keys?: string[];
    };

interface SubjectProfile {
  name: string;
  principal: Principal;
  boundKey: RealmKey;
  isPrivateHuman: boolean;
  homeRealmKey: RealmKey;
  readableRealms: RealmKey[];
  writableRealms: RealmKey[];
}

interface ViewerProfile {
  name: string;
  principal: Principal;
  ledgerRealms: ReadonlySet<RealmKey>;
  driveRealms: ReadonlySet<RealmKey>;
  ancestorOfSubject: (subjectBound: RealmKey) => boolean;
}

describe("v0.8.17 — MindPulse Formal Non-Interference Property Tests (T1)", () => {
  it("Property NI-1: seeded randomized traces across realms (+@mount), ledger/drive, scoped/private stealth, Cookie/Bearer, and turn lifecycle satisfy strict Non-Interference at t, t+91s, t+16m, t+46m, t+25h", async () => {
    const dir = makeTempDir("meru-v0817-ni-prop-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootAdminTok = srv.createToken({
      actorId: "admin-seed",
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootAdminTok.token,
    });

    const realmA = await admin.createRealm({ parentRef: "/", slug: "a", name: "Branch A" });
    const realmASub = await admin.createRealm({ parentRef: "/a", slug: "sub", name: "Branch A Sub" });
    const realmAOther = await admin.createRealm({ parentRef: "/a", slug: "other", name: "Branch A Other" });
    const realmB = await admin.createRealm({ parentRef: "/", slug: "b", name: "Branch B" });
    const realmBShared = await admin.createRealm({
      parentRef: "/b",
      slug: "shared",
      name: "B Shared Ledger",
    });
    const realmC = await admin.createRealm({ parentRef: "/", slug: "c", name: "Branch C" });
    const realmCVault = await admin.createRealm({
      parentRef: "/c",
      slug: "vault",
      name: "C Shared Drive",
    });
    const realmShadowHidden = await admin.createRealm({
      parentRef: "/",
      slug: "z_shadow",
      name: "Shadow Hidden Cursor Sink",
    });
    const realmAShadowHidden = await admin.createRealm({
      parentRef: "/a",
      slug: "z_shadow_a",
      name: "Shadow Hidden Cursor Sink Under A",
    });

    // Mount /b/shared into /a/other as ledger-only, and /c/vault into /a/other as drive-only
    await admin.mountRealm({
      viewerRef: "/a/other",
      targetRef: "/b/shared",
      scope: "ledger",
    });
    await admin.mountRealm({
      viewerRef: "/a/other",
      targetRef: "/c/vault",
      scope: "drive",
    });
    await admin.setOrgPolicy({ policy: "tree" });

    // Seed one real public record per realm for valid Cookie cursorRef targets
    const seedWriter = async (realmPath: string, slug: string, title: string) => {
      const tok = srv.createToken({
        actorId: `seed-${slug}`,
        actorKind: "agent",
        boundRealmId: srv.engine.db.getRealmByPath(org.id, realmPath)!.id,
      });
      const surf = await RemoteMindSurface.connect({ baseUrl: srv.url, token: tok.token });
      const res = await surf.write({ in: realmPath, kind: "finding", title, body: title });
      await surf.close();
      return res.record.id;
    };
    const recByRealm: Record<RealmKey, string> = {
      root: (
        await admin.write({ in: "/", kind: "finding", title: "ROOT_REC", body: "root" })
      ).record.id,
      a: await seedWriter("/a", "a", "A_REC"),
      aSub: await seedWriter("/a/sub", "asub", "ASUB_REC"),
      aOther: await seedWriter("/a/other", "aother", "AOTHER_REC"),
      b: await seedWriter("/b", "b", "B_REC"),
      bShared: await seedWriter("/b/shared", "bshared", "BSHARED_REC"),
      c: await seedWriter("/c", "c", "C_REC"),
      cVault: await seedWriter("/c/vault", "cvault", "CVAULT_REC"),
    };

    const realmIdByKey: Record<RealmKey, string> = {
      root: rootRealm.id,
      a: realmA.id,
      aSub: realmASub.id,
      aOther: realmAOther.id,
      b: realmB.id,
      bShared: realmBShared.id,
      c: realmC.id,
      cVault: realmCVault.id,
    };
    const realmPathByKey: Record<RealmKey, string> = {
      root: "/",
      a: "/a",
      aSub: "/a/sub",
      aOther: "/a/other",
      b: "/b",
      bShared: "/b/shared",
      c: "/c",
      cVault: "/c/vault",
    };
    const allRealmKeys: RealmKey[] = [
      "root",
      "a",
      "aSub",
      "aOther",
      "b",
      "bShared",
      "c",
      "cVault",
    ];

    // Create subject tokens
    const tokCookieScoped = srv.createToken({
      actorId: "human-scoped",
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
    });
    const tokCookiePrivate = srv.createToken({
      actorId: "human-priv-cookie",
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
    });
    setActorPulseVisibility(srv.engine.db, org.id, "human-priv-cookie", "private");

    const tokBearerRoot = srv.createToken({
      actorId: "agent-root",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const tokBearerASubtree = srv.createToken({
      actorId: "agent-a-subtree",
      actorKind: "agent",
      boundRealmId: realmA.id,
      writeScope: "subtree",
    });
    const tokBearerAPrivate = srv.createToken({
      actorId: "human-priv-a",
      actorKind: "human",
      boundRealmId: realmA.id,
      writeScope: "subtree",
    });
    setActorPulseVisibility(srv.engine.db, org.id, "human-priv-a", "private");

    const subjects: SubjectProfile[] = [
      {
        name: "root-cookie-scoped",
        principal: {
          tokenId: tokCookieScoped.record.id,
          orgId: org.id,
          actor: { id: "human-scoped", kind: "human", role: "admin" },
          boundRealmId: rootRealm.id,
          boundSource: "token",
          authKind: "cookie",
        },
        boundKey: "root",
        isPrivateHuman: false,
        homeRealmKey: "root",
        readableRealms: allRealmKeys,
        writableRealms: ["root"],
      },
      {
        name: "root-cookie-private",
        principal: {
          tokenId: tokCookiePrivate.record.id,
          orgId: org.id,
          actor: { id: "human-priv-cookie", kind: "human", role: "admin" },
          boundRealmId: rootRealm.id,
          boundSource: "token",
          authKind: "cookie",
        },
        boundKey: "root",
        isPrivateHuman: true,
        homeRealmKey: "root",
        readableRealms: allRealmKeys,
        writableRealms: ["root"],
      },
      {
        name: "root-bearer-agent",
        principal: {
          tokenId: tokBearerRoot.record.id,
          orgId: org.id,
          actor: { id: "agent-root", kind: "agent" },
          boundRealmId: rootRealm.id,
          boundSource: "token",
          writeScope: "self",
          authKind: "bearer",
        },
        boundKey: "root",
        isPrivateHuman: false,
        homeRealmKey: "root",
        readableRealms: allRealmKeys,
        writableRealms: ["root"],
      },
      {
        name: "a-bearer-subtree-agent",
        principal: {
          tokenId: tokBearerASubtree.record.id,
          orgId: org.id,
          actor: { id: "agent-a-subtree", kind: "agent" },
          boundRealmId: realmA.id,
          boundSource: "token",
          writeScope: "subtree",
          authKind: "bearer",
        },
        boundKey: "a",
        isPrivateHuman: false,
        homeRealmKey: "a",
        readableRealms: ["root", "a", "aSub", "aOther"],
        writableRealms: ["a", "aSub", "aOther"],
      },
      {
        name: "a-bearer-subtree-private-human",
        principal: {
          tokenId: tokBearerAPrivate.record.id,
          orgId: org.id,
          actor: { id: "human-priv-a", kind: "human" },
          boundRealmId: realmA.id,
          boundSource: "token",
          writeScope: "subtree",
          authKind: "bearer",
        },
        boundKey: "a",
        isPrivateHuman: true,
        homeRealmKey: "a",
        readableRealms: ["root", "a", "aSub", "aOther"],
        writableRealms: ["a", "aSub", "aOther"],
      },
    ];

    const tokViewerRoot = srv.createToken({
      actorId: "viewer-root",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
    });
    const tokViewerAOther = srv.createToken({
      actorId: "viewer-a-other",
      actorKind: "agent",
      boundRealmId: realmAOther.id,
    });
    const tokViewerB = srv.createToken({
      actorId: "viewer-b",
      actorKind: "agent",
      boundRealmId: realmB.id,
    });

    const viewers: ViewerProfile[] = [
      {
        name: "viewer-root",
        principal: {
          tokenId: tokViewerRoot.record.id,
          orgId: org.id,
          actor: { id: "viewer-root", kind: "agent" },
          boundRealmId: rootRealm.id,
          boundSource: "token",
          authKind: "bearer",
        },
        ledgerRealms: new Set<RealmKey>(allRealmKeys),
        driveRealms: new Set<RealmKey>(allRealmKeys),
        ancestorOfSubject: (b) => b !== "root",
      },
      {
        name: "viewer-a-other",
        principal: {
          tokenId: tokViewerAOther.record.id,
          orgId: org.id,
          actor: { id: "viewer-a-other", kind: "agent" },
          boundRealmId: realmAOther.id,
          boundSource: "token",
          authKind: "bearer",
        },
        ledgerRealms: new Set<RealmKey>(["root", "a", "aOther", "bShared"]),
        driveRealms: new Set<RealmKey>(["root", "a", "aOther", "cVault"]),
        ancestorOfSubject: () => false,
      },
      {
        name: "viewer-b",
        principal: {
          tokenId: tokViewerB.record.id,
          orgId: org.id,
          actor: { id: "viewer-b", kind: "agent" },
          boundRealmId: realmB.id,
          boundSource: "token",
          authKind: "bearer",
        },
        ledgerRealms: new Set<RealmKey>(["root", "b", "bShared"]),
        driveRealms: new Set<RealmKey>(["root", "b", "bShared"]),
        ancestorOfSubject: () => false,
      },
    ];

    const applyAction = (
      store: MindPulseStore,
      subject: SubjectProfile,
      sessionTag: string,
      action: TraceAction,
    ): void => {
      switch (action.kind) {
        case "observe_read_ledger":
          store.observe({
            db: srv.engine.db,
            principal: subject.principal,
            sessionTag,
            realmId: realmIdByKey[action.realmKey],
            action: { op: "read_entry", title: action.title } as PulseActionDetail,
            targetRef: action.targetRef,
            updateCursor: action.updateCursor,
            nowMs: action.atMs,
          });
          return;
        case "observe_read_drive":
          store.observe({
            db: srv.engine.db,
            principal: subject.principal,
            sessionTag,
            realmId: realmIdByKey[action.realmKey],
            action: { op: "read_file", target: action.fileName } as PulseActionDetail,
            keys: [`file:${action.fileName}`],
            targetRef: `file:${action.fileName}`,
            updateCursor: action.updateCursor,
            nowMs: action.atMs,
          });
          return;
        case "observe_search":
          store.observe({
            db: srv.engine.db,
            principal: subject.principal,
            sessionTag,
            realmId: realmIdByKey[action.realmKey],
            action:
              subject.principal.actor.kind === "human"
                ? ({ op: "search" } as PulseActionDetail)
                : ({ op: "search", query: action.query } as PulseActionDetail),
            nowMs: action.atMs,
          });
          return;
        case "observe_write_ledger":
          store.observe({
            db: srv.engine.db,
            principal: subject.principal,
            sessionTag,
            realmId: realmIdByKey[action.realmKey],
            action: {
              op: "write_entry",
              recordKind: "finding",
              title: action.title,
            } as PulseActionDetail,
            targetRef: action.targetRef,
            nowMs: action.atMs,
          });
          return;
        case "observe_write_drive":
          store.observe({
            db: srv.engine.db,
            principal: subject.principal,
            sessionTag,
            realmId: realmIdByKey[action.realmKey],
            actionKind: "write",
            assetClass: "drive",
            activity: `Updated file:${action.fileName}`,
            keys: [`file:${action.fileName}`],
            targetRef: `file:${action.fileName}`,
            mode: "working",
            nowMs: action.atMs,
          });
          return;
        case "cookie_cursor":
          store.declare({
            db: srv.engine.db,
            principal: subject.principal,
            sessionId: sessionTag,
            realmRef: realmPathByKey[action.realmKey],
            cursorRef: action.cursorRef,
            nowMs: action.atMs,
          });
          return;
        case "bearer_declare":
          store.declare({
            db: srv.engine.db,
            principal: subject.principal,
            sessionId: sessionTag,
            realmRef: realmPathByKey[action.homeRealmKey],
            event: action.event,
            mode: action.mode,
            note: action.note,
            keys: action.keys,
            nowMs: action.atMs,
          });
          return;
      }
    };

    const generateTrace = (
      seed: number,
      subject: SubjectProfile,
      baseMs: number,
    ): TraceAction[] => {
      const rng = mulberry32(seed);
      const isCookie = subject.principal.authKind === "cookie";
      const actionCount = 18 + Math.floor(rng() * 14);
      const trace: TraceAction[] = [];
      let curMs = baseMs;

      for (let step = 0; step < actionCount; step += 1) {
        const jumpRoll = rng();
        if (jumpRoll < 0.65) {
          curMs += 1_000 + Math.floor(rng() * 14_000);
        } else if (jumpRoll < 0.88) {
          curMs += 91_000 + Math.floor(rng() * 30_000);
        } else {
          curMs += (16 + Math.floor(rng() * 20)) * 60_000;
        }

        const opRoll = rng();
        const rKey = pick(rng, subject.readableRealms);
        const wKey = pick(rng, subject.writableRealms);

        if (isCookie) {
          if (opRoll < 0.28) {
            const useRef = rng() < 0.5;
            trace.push({
              kind: "cookie_cursor",
              atMs: curMs,
              realmKey: rKey,
              cursorRef: useRef ? recByRealm[rKey] : null,
              cursorAssetClass: "ledger",
            });
          } else if (opRoll < 0.52) {
            trace.push({
              kind: "observe_read_ledger",
              atMs: curMs,
              realmKey: rKey,
              title: `Entry_${seed}_${step}`,
              targetRef: `rec_${seed}_${step}`,
              updateCursor: false,
            });
          } else if (opRoll < 0.68) {
            trace.push({
              kind: "observe_read_drive",
              atMs: curMs,
              realmKey: rKey,
              fileName: `doc_${seed}_${step}.md`,
              updateCursor: false,
            });
          } else if (opRoll < 0.82) {
            trace.push({
              kind: "observe_search",
              atMs: curMs,
              realmKey: rKey,
              query: `q_${seed}_${step}`,
            });
          } else if (opRoll < 0.92) {
            trace.push({
              kind: "observe_write_ledger",
              atMs: curMs,
              realmKey: wKey,
              title: `Write_${seed}_${step}`,
              targetRef: `rec_w_${seed}_${step}`,
            });
          } else {
            trace.push({
              kind: "observe_write_drive",
              atMs: curMs,
              realmKey: wKey,
              fileName: `spec_${seed}_${step}.md`,
            });
          }
        } else {
          if (opRoll < 0.28) {
            const ev = pick<PulseEventKind | undefined>(rng, [
              "turn_start",
              "heartbeat",
              "turn_end",
              undefined,
            ]);
            const mode = pick<PulseMode | undefined>(rng, ["working", "observing", undefined]);
            const includeNote = rng() < 0.45;
            const includeKey = rng() < 0.4;
            trace.push({
              kind: "bearer_declare",
              atMs: curMs,
              homeRealmKey: subject.homeRealmKey,
              event: ev,
              mode,
              ...(includeNote ? { note: `Task ENG-${100 + (step % 5)}` } : {}),
              ...(includeKey ? { keys: [`ENG-${100 + (step % 5)}`] } : {}),
            });
          } else if (opRoll < 0.5) {
            trace.push({
              kind: "observe_read_ledger",
              atMs: curMs,
              realmKey: rKey,
              title: `Entry_${seed}_${step}`,
              targetRef: `rec_${seed}_${step}`,
              updateCursor: true,
            });
          } else if (opRoll < 0.64) {
            trace.push({
              kind: "observe_read_drive",
              atMs: curMs,
              realmKey: rKey,
              fileName: `doc_${seed}_${step}.md`,
              updateCursor: true,
            });
          } else if (opRoll < 0.76) {
            trace.push({
              kind: "observe_search",
              atMs: curMs,
              realmKey: rKey,
              query: `q_${seed}_${step}`,
            });
          } else if (opRoll < 0.9) {
            trace.push({
              kind: "observe_write_ledger",
              atMs: curMs,
              realmKey: wKey,
              title: `Write_${seed}_${step}`,
              targetRef: `rec_w_${seed}_${step}`,
            });
          } else {
            trace.push({
              kind: "observe_write_drive",
              atMs: curMs,
              realmKey: wKey,
              fileName: `spec_${seed}_${step}.md`,
            });
          }
        }
      }
      return trace;
    };

    const replayShadowForViewer = (
      shadowStore: MindPulseStore,
      subject: SubjectProfile,
      viewer: ViewerProfile,
      sessionTag: string,
      trace: ReadonlyArray<TraceAction>,
    ): void => {
      const legal = viewer.ledgerRealms.has(subject.boundKey);
      const passesStealth =
        viewer.principal.actor.id.toLowerCase() ===
          subject.principal.actor.id.toLowerCase() ||
        viewer.ancestorOfSubject(subject.boundKey);
      const stealth =
        subject.principal.actor.kind === "human" &&
        subject.isPrivateHuman &&
        !passesStealth;
      const behaviorVisible = legal && !stealth;
      const realmOk = (rk: RealmKey, cls: "ledger" | "drive"): boolean =>
        cls === "drive" ? viewer.driveRealms.has(rk) : viewer.ledgerRealms.has(rk);

      let cursorWasVisible = false;
      let hasSubstantiveHomeDecl = false;
      let lastHomeDeclMs: number | null = null;
      let homeTurnEnded = false;

      for (const action of trace) {
        if (action.kind === "cookie_cursor") {
          const vis = realmOk(action.realmKey, action.cursorAssetClass) && behaviorVisible;
          if (vis) {
            applyAction(shadowStore, subject, sessionTag, action);
            cursorWasVisible = true;
          } else if (cursorWasVisible) {
            shadowStore.declare({
              db: srv.engine.db,
              principal: subject.principal,
              sessionId: sessionTag,
              realmRef: "/z_shadow",
              cursorRef: null,
              nowMs: action.atMs,
            });
            cursorWasVisible = false;
          }
          continue;
        }

        if (action.kind === "bearer_declare") {
          const homeReadable = viewer.ledgerRealms.has(action.homeRealmKey);
          if (!homeReadable) continue;
          const isLifecycle =
            action.event === "turn_start" || action.event === "turn_end";
          const isSubstantive =
            Boolean(action.note) ||
            Boolean(action.keys && action.keys.length > 0) ||
            isLifecycle ||
            action.mode === "working";
          const homeTtl = homeTurnEnded ? 24 * 60 * 60_000 : 45 * 60_000;
          const prevDeclLive =
            hasSubstantiveHomeDecl &&
            lastHomeDeclMs !== null &&
            action.atMs - lastHomeDeclMs <= homeTtl;
          if (!stealth || isSubstantive || prevDeclLive) {
            applyAction(shadowStore, subject, sessionTag, action);
            if (isSubstantive || prevDeclLive) {
              hasSubstantiveHomeDecl = true;
              lastHomeDeclMs = action.atMs;
              homeTurnEnded = action.event === "turn_end";
            }
          }
          continue;
        }

        if (action.kind === "observe_read_ledger") {
          const vis = realmOk(action.realmKey, "ledger") && behaviorVisible;
          if (vis) {
            applyAction(shadowStore, subject, sessionTag, action);
            if (action.updateCursor) cursorWasVisible = true;
          } else if (action.updateCursor && cursorWasVisible) {
            const sinkId =
              subject.boundKey === "a"
                ? realmAShadowHidden.id
                : realmShadowHidden.id;
            shadowStore.observe({
              db: srv.engine.db,
              principal: subject.principal,
              sessionTag,
              realmId: sinkId,
              action: null,
              updateCursor: true,
              nowMs: action.atMs,
            });
            cursorWasVisible = false;
          }
          continue;
        }

        if (action.kind === "observe_read_drive") {
          const vis = realmOk(action.realmKey, "drive") && behaviorVisible;
          if (vis) {
            applyAction(shadowStore, subject, sessionTag, action);
            if (action.updateCursor) cursorWasVisible = true;
          } else if (action.updateCursor && cursorWasVisible) {
            const sinkId =
              subject.boundKey === "a"
                ? realmAShadowHidden.id
                : realmShadowHidden.id;
            shadowStore.observe({
              db: srv.engine.db,
              principal: subject.principal,
              sessionTag,
              realmId: sinkId,
              action: null,
              updateCursor: true,
              nowMs: action.atMs,
            });
            cursorWasVisible = false;
          }
          continue;
        }

        if (action.kind === "observe_search") {
          const vis = realmOk(action.realmKey, "ledger") && behaviorVisible;
          if (vis) {
            applyAction(shadowStore, subject, sessionTag, action);
          }
          continue;
        }

        if (action.kind === "observe_write_ledger") {
          const vis = realmOk(action.realmKey, "ledger");
          if (vis) {
            applyAction(shadowStore, subject, sessionTag, action);
          }
          continue;
        }

        if (action.kind === "observe_write_drive") {
          const vis = realmOk(action.realmKey, "drive");
          if (vis) {
            applyAction(shadowStore, subject, sessionTag, action);
          }
          continue;
        }
      }
    };

    const evalOffsetsMs = [
      0,
      91_000,
      16 * 60_000,
      46 * 60_000,
      25 * 60 * 60_000,
    ];
    const baseMs = 1_765_000_000_000;
    const SEEDS_PER_SUBJECT = 12;

    for (let sIdx = 0; sIdx < subjects.length; sIdx += 1) {
      const subject = subjects[sIdx]!;
      for (let round = 0; round < SEEDS_PER_SUBJECT; round += 1) {
        const seed = 817_000 + sIdx * 100 + round;
        const sessionTag = `ni-sess-${seed}`;
        const trace = generateTrace(seed, subject, baseMs);
        const tEnd = trace[trace.length - 1]!.atMs;

        const fullStore = new MindPulseStore();
        for (const action of trace) {
          applyAction(fullStore, subject, sessionTag, action);
        }

        const shadowStores = new Map<string, MindPulseStore>();
        for (const viewer of viewers) {
          const shadow = new MindPulseStore();
          replayShadowForViewer(shadow, subject, viewer, sessionTag, trace);
          shadowStores.set(viewer.name, shadow);
        }

        for (const offsetMs of evalOffsetsMs) {
          const evalMs = tEnd + offsetMs;
          for (const viewer of viewers) {
            const fullRow = fullStore
              .listVisible({
                db: srv.engine.db,
                principal: viewer.principal,
                nowMs: evalMs,
              })
              .find((p) => p.actorId === subject.principal.actor.id);
            const shadowRow = shadowStores
              .get(viewer.name)!
              .listVisible({
                db: srv.engine.db,
                principal: viewer.principal,
                nowMs: evalMs,
              })
              .find((p) => p.actorId === subject.principal.actor.id);

            expect(
              normalizeProjection(fullRow),
              `Non-Interference violation! subject=${subject.name} viewer=${viewer.name} seed=${seed} offsetMs=${offsetMs}`,
            ).toEqual(normalizeProjection(shadowRow));
          }
        }
      }
    }

    await admin.close();
  });

  it("NI-2 (old shared lastSeenMs bug / R3 P1-1): 91s delayed hidden read before cursor POST does NOT advance /acme's lastSeenAt or flip online=true", async () => {
    const dir = makeTempDir("meru-v0817-ni-lastseen-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootTok = srv.createToken({ actorId: "matthew", actorKind: "human", role: "admin", boundRealmId: rootRealm.id });
    const admin = await RemoteMindSurface.connect({ baseUrl: srv.url, token: rootTok.token });
    const acme = await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    const secretBranch = await admin.createRealm({ parentRef: "/", slug: "secret", name: "Secret" });
    await admin.setOrgPolicy({ policy: "tree" });

    const acmeTok = srv.createToken({ actorId: "acme-agent", actorKind: "agent", boundRealmId: acme.id });
    const cookiePrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: org.id,
      actor: { id: "matthew", kind: "human", role: "admin" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "cookie",
    };
    const acmeViewer: Principal = {
      tokenId: acmeTok.record.id,
      orgId: org.id,
      actor: { id: "acme-agent", kind: "agent" },
      boundRealmId: acme.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const t0 = 1_765_100_000_000;
    const fullStore = new MindPulseStore();
    const shadowStore = new MindPulseStore();

    // t0: cursor declared on "/" (visible to /acme)
    for (const st of [fullStore, shadowStore]) {
      st.declare({ db: srv.engine.db, principal: cookiePrincipal, sessionId: "tab-1", realmRef: "/", nowMs: t0 });
    }
    // t0 + 91s: passive hidden read in /secret (BEFORE any cursor POST to /secret!)
    fullStore.observe({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionTag: "tab-1",
      realmId: secretBranch.id,
      action: { op: "read_entry", title: "TOP_SECRET_ROADMAP" },
      targetRef: "rec_secret_1",
      nowMs: t0 + 91_000,
    });

    const evalMs = t0 + 92_000;
    const fullRow = fullStore.listVisible({ db: srv.engine.db, principal: acmeViewer, nowMs: evalMs }).find((p) => p.actorId === "matthew");
    const shadowRow = shadowStore.listVisible({ db: srv.engine.db, principal: acmeViewer, nowMs: evalMs }).find((p) => p.actorId === "matthew");

    expect(fullRow).toBeDefined();
    expect(fullRow!.lastSeenAt).toBe(new Date(t0).toISOString());
    expect(fullRow!.online).toBe(false);
    expect(normalizeProjection(fullRow)).toEqual(normalizeProjection(shadowRow));

    await admin.close();
  });

  it("NI-3 (old shared trail cap bug / R3 P1-2): 51+ hidden realms x 5 reads NEVER evicts visible / trail items", async () => {
    const dir = makeTempDir("meru-v0817-ni-trailcap-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootTok = srv.createToken({ actorId: "matthew", actorKind: "human", role: "admin", boundRealmId: rootRealm.id });
    const admin = await RemoteMindSurface.connect({ baseUrl: srv.url, token: rootTok.token });
    const acme = await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    const hiddenRealms: string[] = [];
    for (let i = 1; i <= 55; i += 1) {
      const r = await admin.createRealm({ parentRef: "/", slug: `hid-${i}`, name: `Hidden ${i}` });
      hiddenRealms.push(r.id);
    }
    await admin.setOrgPolicy({ policy: "tree" });

    const acmeTok = srv.createToken({ actorId: "acme-agent", actorKind: "agent", boundRealmId: acme.id });
    const cookiePrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: org.id,
      actor: { id: "matthew", kind: "human", role: "admin" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "cookie",
    };
    const acmeViewer: Principal = {
      tokenId: acmeTok.record.id,
      orgId: org.id,
      actor: { id: "acme-agent", kind: "agent" },
      boundRealmId: acme.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const t0 = 1_765_200_000_000;
    const fullStore = new MindPulseStore();
    const shadowStore = new MindPulseStore();

    // Seed 5 reads in "/" (visible to /acme)
    for (let k = 1; k <= 5; k += 1) {
      for (const st of [fullStore, shadowStore]) {
        st.observe({
          db: srv.engine.db,
          principal: cookiePrincipal,
          sessionTag: "tab-cap",
          realmId: rootRealm.id,
          action: { op: "read_entry", title: `RootVisible_${k}` },
          targetRef: `rec_root_${k}`,
          nowMs: t0 + k * 1_000,
        });
      }
    }
    // Now read 5 items in EACH of 55 hidden realms (275 > old MAX_STORED_TRAIL_ITEMS=256!)
    let cur = t0 + 10_000;
    for (let rIdx = 0; rIdx < hiddenRealms.length; rIdx += 1) {
      for (let j = 1; j <= 5; j += 1) {
        cur += 100;
        fullStore.observe({
          db: srv.engine.db,
          principal: cookiePrincipal,
          sessionTag: "tab-cap",
          realmId: hiddenRealms[rIdx]!,
          action: { op: "read_entry", title: `Hid_${rIdx}_${j}` },
          targetRef: `rec_hid_${rIdx}_${j}`,
          nowMs: cur,
        });
      }
    }

    const evalMs = cur + 1_000;
    const fullRow = fullStore.listVisible({ db: srv.engine.db, principal: acmeViewer, nowMs: evalMs }).find((p) => p.actorId === "matthew");
    const shadowRow = shadowStore.listVisible({ db: srv.engine.db, principal: acmeViewer, nowMs: evalMs }).find((p) => p.actorId === "matthew");

    expect(fullRow).toBeDefined();
    expect(fullRow!.trail.map((ti) => ti.targetRef)).toEqual([
      "rec_root_5",
      "rec_root_4",
      "rec_root_3",
      "rec_root_2",
      "rec_root_1",
    ]);
    expect(normalizeProjection(fullRow)).toEqual(normalizeProjection(shadowRow));

    await admin.close();
  });

  it("NI-4 (old shared lastWrite & turnPhase bugs): hidden write never overwrites visible lastWrite/mode, and hidden read never clears turn_ended 24h TTL", async () => {
    const dir = makeTempDir("meru-v0817-ni-lw-turn-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootTok = srv.createToken({ actorId: "admin", actorKind: "human", role: "admin", boundRealmId: rootRealm.id });
    const admin = await RemoteMindSurface.connect({ baseUrl: srv.url, token: rootTok.token });
    const ops = await admin.createRealm({ parentRef: "/", slug: "ops", name: "Ops" });
    const opsSub = await admin.createRealm({ parentRef: "/ops", slug: "sub", name: "Ops Sub" });
    const opsOther = await admin.createRealm({ parentRef: "/ops", slug: "other", name: "Ops Other" });
    await admin.setOrgPolicy({ policy: "tree" });

    const opsTok = srv.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmId: ops.id,
      writeScope: "subtree",
    });
    const otherTok = srv.createToken({
      actorId: "other-viewer",
      actorKind: "agent",
      boundRealmId: opsOther.id,
    });

    const opsPrincipal: Principal = {
      tokenId: opsTok.record.id,
      orgId: org.id,
      actor: { id: "ops-agent", kind: "agent" },
      boundRealmId: ops.id,
      boundSource: "token",
      writeScope: "subtree",
      authKind: "bearer",
    };
    const otherViewer: Principal = {
      tokenId: otherTok.record.id,
      orgId: org.id,
      actor: { id: "other-viewer", kind: "agent" },
      boundRealmId: opsOther.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const t0 = 1_765_300_000_000;
    const fullStore = new MindPulseStore();
    const shadowStore = new MindPulseStore();

    // 1. Write in /ops (visible to /ops/other) + turn_end on /ops
    for (const st of [fullStore, shadowStore]) {
      st.declare({
        db: srv.engine.db,
        principal: opsPrincipal,
        sessionId: "ops-s1",
        realmRef: "/ops",
        event: "turn_start",
        mode: "observing",
        nowMs: t0,
      });
      st.observe({
        db: srv.engine.db,
        principal: opsPrincipal,
        sessionTag: "ops-s1",
        realmId: ops.id,
        action: { op: "write_entry", recordKind: "finding", title: "OPS_VISIBLE_WRITE" },
        targetRef: "rec_ops_w1",
        nowMs: t0 + 2_000,
      });
      st.declare({
        db: srv.engine.db,
        principal: opsPrincipal,
        sessionId: "ops-s1",
        realmRef: "/ops",
        event: "turn_end",
        nowMs: t0 + 5_000,
      });
    }

    // 2. Hidden write + hidden read in /ops/sub (invisible to /ops/other!)
    fullStore.observe({
      db: srv.engine.db,
      principal: opsPrincipal,
      sessionTag: "ops-s1",
      realmId: opsSub.id,
      action: { op: "write_entry", recordKind: "finding", title: "OPS_SUB_HIDDEN_WRITE" },
      targetRef: "rec_sub_w1",
      nowMs: t0 + 10_000,
    });
    fullStore.observe({
      db: srv.engine.db,
      principal: opsPrincipal,
      sessionTag: "ops-s1",
      realmId: opsSub.id,
      action: { op: "read_entry", title: "OPS_SUB_HIDDEN_READ" },
      targetRef: "rec_sub_r1",
      nowMs: t0 + 15_000,
    });

    // At t0 + 2h (> 45m STALE_EVICT_MS, < 24h TURN_ENDED_EVICT_MS):
    // /ops/other MUST STILL see turn_ended AND OPS_VISIBLE_WRITE as lastWrite!
    const evalMs = t0 + 2 * 60 * 60_000;
    const fullRow = fullStore.listVisible({ db: srv.engine.db, principal: otherViewer, nowMs: evalMs }).find((p) => p.actorId === "ops-agent");
    const shadowRow = shadowStore.listVisible({ db: srv.engine.db, principal: otherViewer, nowMs: evalMs }).find((p) => p.actorId === "ops-agent");

    expect(fullRow).toBeDefined();
    expect(fullRow!.state).toBe("turn_ended");
    expect(fullRow!.lastWrite?.targetRef).toBe("rec_ops_w1");
    expect(fullRow!.mode).toBe("working");
    expect(normalizeProjection(fullRow)).toEqual(normalizeProjection(shadowRow));

    await admin.close();
  });

  it("NI-5 (R3 P1-3 monotonic cursorSeq): out-of-order delayed Cookie POST with lower cursorSeq does NOT overwrite closed reader cursor (live HTTP + Client SDK + v5 snapshot)", async () => {
    const dir = makeTempDir("meru-v0817-ni-cursorseq-");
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
    const recA = await admin.write({
      in: "/",
      kind: "finding",
      title: "CURSOR_SEQ_ENTRY_A",
      body: "Body A",
    });

    // Mint Cookie session
    const cookie = await mintCookieHeader(srv.url, rootTok.token);

    const postCursor = async (
      realmRef: string,
      cursorRef: string | null,
      cursorSeq?: number,
    ): Promise<PulseDeclareResult> => {
      const body: Record<string, unknown> = { realmRef, clientHint: "browser" };
      if (cursorRef) body.cursorRef = cursorRef;
      if (cursorSeq !== undefined) body.cursorSeq = cursorSeq;
      const res = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: srv.url,
          "Content-Type": "application/json",
          "X-Meru-Session-Id": "tab-seq-1",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as PulseDeclareResult;
    };

    // seq=1: user opens recA
    const p1 = await postCursor("/", recA.record.id, 1);
    expect(p1.cursor?.targetRef).toBe(recA.record.id);

    // seq=2: user immediately closes reader back to realm list (cursorRef=null)
    const p2 = await postCursor("/", null, 2);
    expect(p2.cursor?.realmPath).toBe("/");
    expect(p2.cursor?.targetRef).toBeUndefined();

    // Delayed out-of-order request seq=1 (carrying stale recA!) arrives AFTER seq=2 ->
    // MUST return 200 with CURRENT closed-reader state and NEVER overwrite cursor!
    const pStale = await postCursor("/", recA.record.id, 1);
    expect(pStale.cursor?.realmPath).toBe("/");
    expect(pStale.cursor?.targetRef).toBeUndefined();
    expect(pStale.lastSeenAt).toBe(p2.lastSeenAt);

    // Confirm via GET /v1/pulse
    const listAfterStale = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      })
    ).json()) as PulseListResult;
    const tabRow = listAfterStale.pulses.find(
      (p) => p.sessionId === p2.sessionId,
    );
    expect(tabRow).toBeDefined();
    expect(tabRow!.cursor?.targetRef).toBeUndefined();

    // seq=3: newer seq opens recA again -> accepted!
    const p3 = await postCursor("/", recA.record.id, 3);
    expect(p3.cursor?.targetRef).toBe(recA.record.id);

    // Verify lastCursorSeq persists across v5 snapshot round-trip
    const snapPath = path.join(dir, "seq-v5.json");
    const tSnap = Date.now();
    srv.pulseStore.saveSnapshot(snapPath, tSnap);
    const snapRaw = JSON.parse(fs.readFileSync(snapPath, "utf8")) as {
      version: number;
      entries: Array<{ sessionTag: string; lastCursorSeq: number }>;
    };
    expect(snapRaw.version).toBe(PULSE_SNAPSHOT_VERSION);
    expect(
      snapRaw.entries.find((e) => e.sessionTag === "tab-seq-1")?.lastCursorSeq,
    ).toBe(3);

    const reloaded = new MindPulseStore();
    expect(reloaded.loadSnapshot(snapPath, { db: srv.engine.db, nowMs: tSnap + 1_000 })).toBeGreaterThanOrEqual(1);
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const cookiePrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: srv.orgId,
      actor: { id: "matthew", kind: "human", role: "admin" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "cookie",
    };
    // Delayed seq=2 after snapshot reload MUST still be rejected (lastCursorSeq=3 preserved!)
    const afterReloadStale = reloaded.declare({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionId: "tab-seq-1",
      realmRef: "/",
      cursorRef: null,
      cursorSeq: 2,
      nowMs: tSnap + 5_000,
    });
    expect(afterReloadStale.cursor?.targetRef).toBe(recA.record.id);

    // Verify Client SDK `pulse.setCursor` includes `cursorSeq` only when positive safe integer
    const calls: Array<Record<string, unknown>> = [];
    const sdkCode =
      CLIENT_JS_SOURCE.replace(/\bexport\s+/g, "") + "\n;({ createMindClient })";
    const ctx = vm.createContext({
      fetch: async (_url: string, init?: { body?: string }) => {
        calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return { ok: true, status: 200, text: async () => "{}", json: async () => ({}) };
      },
      crypto: {
        getRandomValues: (arr: Uint8Array) => {
          arr.fill(7);
          return arr;
        },
      },
      URL,
      URLSearchParams,
      AbortController,
      HTMLElement: class {},
      setTimeout,
      clearTimeout,
    });
    const { createMindClient } = vm.runInContext(sdkCode, ctx) as {
      createMindClient: (opts: { baseUrl: string }) => {
        pulse: {
          setCursor: (
            realmRef: string,
            cursorRef?: string | null,
            clientHint?: string,
            cursorSeq?: number,
          ) => Promise<unknown>;
        };
      };
    };
    const sdkClient = createMindClient({ baseUrl: "http://127.0.0.1:1" });
    await sdkClient.pulse.setCursor("/", recA.record.id, "browser", 42);
    await sdkClient.pulse.setCursor("/", null, "browser");
    expect(calls[0]).toEqual({
      realmRef: "/",
      cursorRef: recA.record.id,
      clientHint: "browser",
      cursorSeq: 42,
    });
    expect(calls[1]).toEqual({
      realmRef: "/",
      clientHint: "browser",
    });

    await admin.close();
  });

  it("NI-6 (R3 P2-1 structural WS revalidation): open entry A -> search -> background WS re-read A keeps search at trail head & preserves read A timestamp (record, seabed, confidential, and in-place title edit)", async () => {
    const dir = makeTempDir("meru-v0817-ni-ws-reval-");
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
    const pubRec = await admin.write({
      in: "/",
      kind: "finding",
      title: "WS_REVAL_PUBLIC_TITLE_V1",
      body: "Initial body",
    });
    const confRec = await admin.write({
      in: "/",
      kind: "finding",
      title: "WS_REVAL_CONFIDENTIAL_TITLE",
      body: "Restricted",
      sensitivity: "confidential",
    });
    const pubSeabed = await admin.rawAdd({
      in: "/",
      kind: "evidence",
      text: "Raw seabed evidence for WS revalidation",
    });

    srv.pulseStore.removeAllForActor(srv.orgId, "matthew");

    // Mint Cookie session
    const cookie = await mintCookieHeader(srv.url, rootTok.token);

    const runHttpCase = async (
      tabId: string,
      entryId: string,
      expectedCursorRef: string | undefined,
    ) => {
      // 1. User opens entry via GET /v1/show + declares Cookie cursor via POST /v1/pulse
      const show1 = await fetch(
        `${srv.url}/v1/show?ref=${encodeURIComponent(entryId)}`,
        {
          headers: { Cookie: cookie, "X-Meru-Session-Id": tabId },
        },
      );
      expect(show1.status).toBe(200);
      const curRes = await fetch(`${srv.url}/v1/pulse`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: srv.url,
          "Content-Type": "application/json",
          "X-Meru-Session-Id": tabId,
        },
        body: JSON.stringify({
          realmRef: "/",
          cursorRef: entryId,
          clientHint: "browser",
          cursorSeq: 1,
        }),
      });
      expect(curRes.status).toBe(200);
      const curJson = (await curRes.json()) as PulseDeclareResult;
      expect(curJson.cursor?.targetRef).toBe(expectedCursorRef);
      const readAtBefore = curJson.trail[0]!.at;

      // Wait briefly so any timestamp bump is distinguishable in ISO-8601 ms
      await new Promise((r) => setTimeout(r, 15));

      // 2. User runs a search while entry remains open -> search becomes trail[0]
      const searchRes = await fetch(`${srv.url}/v1/search?query=WS_REVAL&in=/`, {
        headers: { Cookie: cookie, "X-Meru-Session-Id": tabId },
      });
      expect(searchRes.status).toBe(200);

      await new Promise((r) => setTimeout(r, 15));

      // 3. Background WS change triggers `revalidateOpenEntryOnWsChange` -> GET /v1/show?ref=entryId with X-Meru-Pulse-Revalidate: 1
      const show2 = await fetch(
        `${srv.url}/v1/show?ref=${encodeURIComponent(entryId)}`,
        {
          headers: {
            Cookie: cookie,
            "X-Meru-Session-Id": tabId,
            "X-Meru-Pulse-Revalidate": "1",
          },
        },
      );
      expect(show2.status).toBe(200);

      const listRes = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const row = listRes.pulses.find((p) => p.sessionId === curJson.sessionId)!;
      expect(row).toBeDefined();
      expect(row.trail).toHaveLength(2);
      expect(row.trail[0]!.kind).toBe("search");
      expect(row.trail[1]!.kind).toBe("read");
      expect(row.trail[1]!.at).toBe(readAtBefore);
      if (expectedCursorRef) {
        expect(row.trail[1]!.targetRef).toBe(expectedCursorRef);
      } else {
        expect(row.trail[1]!.targetRef).toBeUndefined();
      }
    };

    // Case 1: Public record
    await runHttpCase("tab-ws-pub-rec", pubRec.record.id, pubRec.record.id);
    // Case 2: Public seabed entry (verifies live-pulse.ts now emits targetRef=sea.id!)
    await runHttpCase("tab-ws-pub-sea", pubSeabed.id, pubSeabed.id);
    // Case 3: Confidential record (downgraded to realm-only cursor, no targetRef!)
    await runHttpCase("tab-ws-conf-rec", confRec.record.id, undefined);

    // Case 4: In-place title update during WS revalidation preserves original `at` & keeps `search` at trail[0]!
    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const cookiePrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: srv.orgId,
      actor: { id: "matthew", kind: "human", role: "admin" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "cookie",
    };
    const unitStore = new MindPulseStore();
    const t0 = 1_765_400_000_000;
    unitStore.observe({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionTag: "tab-title-edit",
      realmId: rootRealm.id,
      action: { op: "read_entry", title: "Original Title V1" },
      targetRef: pubRec.record.id,
      nowMs: t0,
    });
    unitStore.declare({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionId: "tab-title-edit",
      realmRef: "/",
      cursorRef: pubRec.record.id,
      cursorSeq: 1,
      nowMs: t0 + 1_000,
    });
    unitStore.observe({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionTag: "tab-title-edit",
      realmId: rootRealm.id,
      action: { op: "search" },
      nowMs: t0 + 5_000,
    });
    // WS re-read observes updated title "Edited Title V2" at t0 + 20s
    unitStore.observe({
      db: srv.engine.db,
      principal: cookiePrincipal,
      sessionTag: "tab-title-edit",
      realmId: rootRealm.id,
      action: { op: "read_entry", title: "Edited Title V2" },
      targetRef: pubRec.record.id,
      revalidating: true,
      nowMs: t0 + 20_000,
    });
    const editedRow = unitStore
      .listVisible({ db: srv.engine.db, principal: cookiePrincipal, nowMs: t0 + 20_000 })
      .find((p) => p.actorId === "matthew")!;
    expect(editedRow.trail).toHaveLength(2);
    expect(editedRow.trail[0]!.kind).toBe("search");
    expect(editedRow.trail[0]!.at).toBe(new Date(t0 + 5_000).toISOString());
    expect(editedRow.trail[1]!.kind).toBe("read");
    expect(editedRow.trail[1]!.summary).toContain("Edited Title V2");
    expect(editedRow.trail[1]!.at).toBe(new Date(t0).toISOString());
    expect(editedRow.lastActionAt).toBe(new Date(t0 + 5_000).toISOString());

    await admin.close();
  });

  it("NI-7: repeated identical X-Meru-Pulse-Note on hidden Bearer reads NEVER advances intentSeenMs/lastSeenAt, and per-namespace trail budget evicts oldest whole session", async () => {
    const dir = makeTempDir("meru-v0817-ni-header-budget-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const org = srv.engine.db.getOrg(srv.orgId)!;
    const rootRealm = srv.engine.db.getRealmByPath(org.id, "/")!;
    const rootTok = srv.createToken({ actorId: "root-bot", actorKind: "agent", boundRealmId: rootRealm.id });
    const adminTok = srv.createToken({ actorId: "admin", actorKind: "human", role: "admin", boundRealmId: rootRealm.id });
    const admin = await RemoteMindSurface.connect({ baseUrl: srv.url, token: adminTok.token });
    const acme = await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    const hidden = await admin.createRealm({ parentRef: "/", slug: "hidden", name: "Hidden" });
    await admin.setOrgPolicy({ policy: "tree" });

    const acmeTok = srv.createToken({ actorId: "acme-viewer", actorKind: "agent", boundRealmId: acme.id });
    const rootBotPrincipal: Principal = {
      tokenId: rootTok.record.id,
      orgId: org.id,
      actor: { id: "root-bot", kind: "agent" },
      boundRealmId: rootRealm.id,
      boundSource: "token",
      authKind: "bearer",
    };
    const acmeViewer: Principal = {
      tokenId: acmeTok.record.id,
      orgId: org.id,
      actor: { id: "acme-viewer", kind: "agent" },
      boundRealmId: acme.id,
      boundSource: "token",
      authKind: "bearer",
    };

    const t0 = 1_765_500_000_000;
    const store = new MindPulseStore();
    // 1. Initial observe carrying X-Meru-Pulse-Note sets declaredMs = intentSeenMs = t0
    store.observe({
      db: srv.engine.db,
      principal: rootBotPrincipal,
      sessionTag: "bot-hdr",
      realmId: rootRealm.id,
      action: { op: "read_entry", title: "Root Init" },
      targetRef: "rec_init",
      pulseNote: "Working on ENG-77",
      nowMs: t0,
    });
    // 2. Repeated hidden read at t0 + 91s carrying the EXACT SAME pulseNote MUST NOT advance intentSeenMs!
    store.observe({
      db: srv.engine.db,
      principal: rootBotPrincipal,
      sessionTag: "bot-hdr",
      realmId: hidden.id,
      action: { op: "read_entry", title: "Hidden Secret" },
      targetRef: "rec_hid_hdr",
      pulseNote: "Working on ENG-77",
      nowMs: t0 + 91_000,
    });

    const acmeRow = store
      .listVisible({ db: srv.engine.db, principal: acmeViewer, nowMs: t0 + 92_000 })
      .find((p) => p.actorId === "root-bot")!;
    expect(acmeRow).toBeDefined();
    expect(acmeRow.note).toBe("Working on ENG-77");
    expect(acmeRow.lastSeenAt).toBe(new Date(t0).toISOString());
    expect(acmeRow.online).toBe(false);

    // 3. Per-namespace stored-trail-items budget (MAX_TRAIL_ITEMS_PER_NAMESPACE = 1024):
    // Create 210 sessions x 5 items each (= 1050 > 1024) in the same namespace ->
    // oldest whole sessions are evicted to keep namespace <= 1024 without ever partially trimming a surviving session!
    expect(MAX_TRAIL_ITEMS_PER_NAMESPACE).toBe(1024);
    const budgetStore = new MindPulseStore();
    for (let s = 0; s < 210; s += 1) {
      for (let i = 0; i < 5; i += 1) {
        budgetStore.observe({
          db: srv.engine.db,
          principal: rootBotPrincipal,
          sessionTag: `budget-s-${s}`,
          realmId: rootRealm.id,
          action: { op: "read_entry", title: `Item_${s}_${i}` },
          targetRef: `rec_b_${s}_${i}`,
          nowMs: t0 + s * 100 + i * 10,
        });
      }
    }
    const surviving = budgetStore.listVisible({
      db: srv.engine.db,
      principal: acmeViewer,
      nowMs: t0 + 30_000,
    });
    // 204 sessions * 5 = 1020 <= 1024 (oldest 6 whole sessions evicted; every survivor retains all 5 items!)
    expect(surviving.length).toBeLessThanOrEqual(Math.floor(MAX_TRAIL_ITEMS_PER_NAMESPACE / 5));
    expect(surviving.some((p) => p.sessionTag === "budget-s-0")).toBe(false);
    expect(surviving.some((p) => p.sessionTag === "budget-s-209")).toBe(true);
    for (const p of surviving) {
      expect(p.trail).toHaveLength(5);
    }

    await admin.close();
  });

  it("NI-8: foreground manual reopens from global/Canvas/confidential search promote fresh read above search, while spoofed X-Meru-Pulse-Revalidate NEVER suppresses new/different/Bearer reads and never leaks HMAC to snapshot", async () => {
    const dir = makeTempDir("meru-v0817-ni-manual-reopen-");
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
    const pubMind = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "MIND_GLOBAL_SEARCH_REOPEN_TARGET",
      body: "Public record in /meru/mind.",
    });
    const unreadPub = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "MIND_UNREAD_SPOOF_GUARD_TARGET",
      body: "Never previously opened by Cookie tab.",
    });
    const conf1 = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "MIND_CONFIDENTIAL_REOPEN_C1",
      body: "Confidential record 1.",
      sensitivity: "confidential",
    });
    const conf2 = await mindSurf.write({
      in: "/meru/mind",
      kind: "finding",
      title: "MIND_CONFIDENTIAL_SPOOF_C2",
      body: "Confidential record 2.",
      sensitivity: "confidential",
    });

    srv.pulseStore.removeAllForActor(srv.orgId, "matthew");
    const cookie = await mintCookieHeader(srv.url, rootTok.token);

    const getTabRow = async (tabId: string): Promise<PulseEntry> => {
      // Trigger a lightweight pulse list via Bearer and find the exact tab via cursor/order
      const list = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const bySid = list.pulses.filter((p) => p.actorId === "matthew");
      expect(bySid.length).toBeGreaterThan(0);
      // Use Cookie pulse declare/list? Better: query via store or match sessionId saved per tab.
      void tabId;
      return bySid[0]!;
    };

    // --- Path 1: Root user opens public entry in /meru/mind -> Global Search (no `in`, lands in `/` bucket) -> manual reopen ---
    {
      const tab = "tab-global-reopen";
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(pubMind.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);
      const cur1 = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: srv.url, "Content-Type": "application/json", "X-Meru-Session-Id": tab },
          body: JSON.stringify({ realmRef: "/meru/mind", cursorRef: pubMind.record.id, cursorSeq: 1 }),
        })
      ).json()) as PulseDeclareResult;
      const firstReadAt = cur1.trail[0]!.at;

      await new Promise((r) => setTimeout(r, 15));
      // Global search (no `in` parameter -> recorded in root `/` read bucket!)
      expect(
        (
          await fetch(`${srv.url}/v1/pulse`, {
            method: "POST",
            headers: { Cookie: cookie, Origin: srv.url, "Content-Type": "application/json", "X-Meru-Session-Id": tab },
            body: JSON.stringify({ realmRef: "/meru/mind", cursorSeq: 2 }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${srv.url}/v1/search?query=MIND_GLOBAL_SEARCH_REOPEN_TARGET`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);

      await new Promise((r) => setTimeout(r, 15));
      // Manual foreground click (NO X-Meru-Pulse-Revalidate header!)
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(pubMind.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);
      const cur2 = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: srv.url, "Content-Type": "application/json", "X-Meru-Session-Id": tab },
          body: JSON.stringify({ realmRef: "/meru/mind", cursorRef: pubMind.record.id, cursorSeq: 3 }),
        })
      ).json()) as PulseDeclareResult;

      expect(cur2.cursor?.targetRef).toBe(pubMind.record.id);
      expect(cur2.trail[0]!.kind).toBe("read");
      expect(cur2.trail[0]!.targetRef).toBe(pubMind.record.id);
      expect(cur2.trail[1]!.kind).toBe("search");
      expect(Date.parse(cur2.trail[0]!.at)).toBeGreaterThan(Date.parse(cur2.trail[1]!.at));
      expect(Date.parse(cur2.trail[0]!.at)).toBeGreaterThan(Date.parse(firstReadAt));
    }

    // --- Path 2: Root user opens confidential entry C1 in /meru/mind -> same-realm search -> manual reopen C1 ---
    {
      const tab = "tab-conf-reopen";
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(conf1.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);
      const cur1 = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: srv.url, "Content-Type": "application/json", "X-Meru-Session-Id": tab },
          body: JSON.stringify({ realmRef: "/meru/mind", cursorRef: conf1.record.id, cursorSeq: 1 }),
        })
      ).json()) as PulseDeclareResult;
      expect(cur1.cursor?.targetRef).toBeUndefined();
      expect(cur1.trail[0]!.kind).toBe("read");
      expect(cur1.trail[0]!.targetRef).toBeUndefined();
      const firstReadAt = cur1.trail[0]!.at;

      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/search?query=MIND_CONFIDENTIAL&in=%2Fmeru%2Fmind`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);

      await new Promise((r) => setTimeout(r, 15));
      // Background WS revalidation of C1 (WITH header) MUST keep search at trail[0] & preserve firstReadAt!
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(conf1.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab, "X-Meru-Pulse-Revalidate": "1" },
          })
        ).status,
      ).toBe(200);
      const afterReval = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const revalRow = afterReval.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      expect(revalRow.trail[0]!.kind).toBe("search");
      expect(revalRow.trail[1]!.kind).toBe("read");
      expect(revalRow.trail[1]!.targetRef).toBeUndefined();
      expect(revalRow.trail[1]!.at).toBe(firstReadAt);

      await new Promise((r) => setTimeout(r, 15));
      // Manual foreground reopen of C1 (NO header) MUST record fresh redacted read ABOVE search!
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(conf1.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);
      const afterManual = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const manualRow = afterManual.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      expect(manualRow.trail[0]!.kind).toBe("read");
      expect(manualRow.trail[0]!.targetRef).toBeUndefined();
      expect(manualRow.trail[1]!.kind).toBe("search");
      expect(Date.parse(manualRow.trail[0]!.at)).toBeGreaterThan(Date.parse(manualRow.trail[1]!.at));
      expect(Date.parse(manualRow.trail[0]!.at)).toBeGreaterThan(Date.parse(firstReadAt));

      // --- Spoof-Resistance Guard 1: Cookie sends X-Meru-Pulse-Revalidate: 1 for DIFFERENT confidential record C2 -> MUST NOT match C1! ---
      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(conf2.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab, "X-Meru-Pulse-Revalidate": "1" },
          })
        ).status,
      ).toBe(200);
      const afterSpoofC2 = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const spoofC2Row = afterSpoofC2.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      expect(spoofC2Row.trail[0]!.kind).toBe("read");
      expect(spoofC2Row.trail[0]!.targetRef).toBeUndefined();
      expect(Date.parse(spoofC2Row.trail[0]!.at)).toBeGreaterThan(
        Date.parse(manualRow.trail[0]!.at),
      );

      // --- Spoof-Resistance Guard 2: Cookie sends X-Meru-Pulse-Revalidate: 1 for brand-new unread public record -> MUST record normally! ---
      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(unreadPub.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab, "X-Meru-Pulse-Revalidate": "1" },
          })
        ).status,
      ).toBe(200);
      const afterSpoofUnread = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const spoofUnreadRow = afterSpoofUnread.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      expect(spoofUnreadRow.trail[0]!.kind).toBe("read");
      expect(spoofUnreadRow.trail[0]!.targetRef).toBe(unreadPub.record.id);

      // --- Snapshot Guard: saveSnapshot NEVER writes internalTargetHmac or active targets to disk ---
      const snapPath = path.join(dir, "no-hmac-snap-v5.json");
      srv.pulseStore.saveSnapshot(snapPath);
      const snapText = fs.readFileSync(snapPath, "utf8");
      expect(snapText).not.toContain("internalTargetHmac");
      expect(snapText).not.toContain("activeReadTarget");
      expect(snapText).not.toContain("activeSearchTarget");

      // --- Spoof-Resistance Guard 2b (S2R3 P1 #2): C1 -> C2 -> spoofed X-Meru-Pulse-Revalidate: 1 back on C1 MUST record fresh read! ---
      // C1 is STILL in the non-expired 5-item bucket, but activeReadTarget moved on (to C2 then unreadPub),
      // so re-reading C1 with spoofed X-Meru-Pulse-Revalidate: 1 MUST NOT preserve C1's old timestamp!
      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(conf1.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab, "X-Meru-Pulse-Revalidate": "1" },
          })
        ).status,
      ).toBe(200);
      const afterSpoofBackToC1 = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const backToC1Row = afterSpoofBackToC1.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      expect(backToC1Row.trail[0]!.kind).toBe("read");
      expect(backToC1Row.trail[0]!.targetRef).toBeUndefined();
      expect(Date.parse(backToC1Row.trail[0]!.at)).toBeGreaterThan(
        Date.parse(spoofUnreadRow.trail[0]!.at),
      );
      expect(Date.parse(backToC1Row.trail[0]!.at)).toBeGreaterThan(
        Date.parse(manualRow.trail[0]!.at),
      );

      // And similarly for public A -> unreadPub -> spoofed revalidation back on pubMind MUST record fresh read!
      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(pubMind.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);
      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(unreadPub.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab },
          })
        ).status,
      ).toBe(200);
      const afterUnreadFg = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const unreadFgAt = afterUnreadFg.pulses.find((p) => p.sessionId === cur1.sessionId)!.trail[0]!.at;
      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(pubMind.record.id)}&full=true`, {
            headers: { Cookie: cookie, "X-Meru-Session-Id": tab, "X-Meru-Pulse-Revalidate": "1" },
          })
        ).status,
      ).toBe(200);
      const afterSpoofBackToPub = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const backToPubRow = afterSpoofBackToPub.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      expect(backToPubRow.trail[0]!.kind).toBe("read");
      expect(backToPubRow.trail[0]!.targetRef).toBe(pubMind.record.id);
      expect(Date.parse(backToPubRow.trail[0]!.at)).toBeGreaterThan(Date.parse(unreadFgAt));

      // --- Confidential Redact Guard: redacting conf1 purges its HMAC-tagged trail item ---
      await admin.redact({ entryId: conf1.record.id, reason: "cleanup" });
      const afterRedact = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const redactRow = afterRedact.pulses.find((p) => p.sessionId === cur1.sessionId)!;
      // Only conf2's redacted read remains (conf1 was purged, search was purged by redact)
      const redactedReads = redactRow.trail.filter((t) => t.kind === "read" && !t.targetRef);
      expect(redactedReads).toHaveLength(1);
      expect(redactedReads[0]!.at).toBe(spoofC2Row.trail[0]!.at);
    }

    // --- Spoof-Resistance Guard 3: Bearer token completely ignores X-Meru-Pulse-Revalidate: 1 ---
    {
      const bTab = "bearer-reval-ignore";
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(pubMind.record.id)}`, {
            headers: { Authorization: `Bearer ${rootTok.token}`, "X-Meru-Session-Id": bTab },
          })
        ).status,
      ).toBe(200);
      const bBefore = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const bRow1 = bBefore.pulses.find((p) => p.sessionTag === bTab)!;
      const bRead1At = bRow1.trail[0]!.at;

      await new Promise((r) => setTimeout(r, 15));
      expect(
        (
          await fetch(`${srv.url}/v1/search?query=MIND_GLOBAL_SEARCH_REOPEN_TARGET&in=%2Fmeru%2Fmind`, {
            headers: { Authorization: `Bearer ${rootTok.token}`, "X-Meru-Session-Id": bTab },
          })
        ).status,
      ).toBe(200);

      await new Promise((r) => setTimeout(r, 15));
      // Bearer passes X-Meru-Pulse-Revalidate: 1 -> MUST be ignored (new read recorded at head!)
      expect(
        (
          await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(pubMind.record.id)}`, {
            headers: {
              Authorization: `Bearer ${rootTok.token}`,
              "X-Meru-Session-Id": bTab,
              "X-Meru-Pulse-Revalidate": "1",
            },
          })
        ).status,
      ).toBe(200);
      const bAfter = (await (
        await fetch(`${srv.url}/v1/pulse`, {
          headers: { Authorization: `Bearer ${rootTok.token}` },
        })
      ).json()) as PulseListResult;
      const bRow2 = bAfter.pulses.find((p) => p.sessionTag === bTab)!;
      expect(bRow2.trail[0]!.kind).toBe("read");
      expect(bRow2.trail[0]!.targetRef).toBe(pubMind.record.id);
      expect(Date.parse(bRow2.trail[0]!.at)).toBeGreaterThan(Date.parse(bRead1At));
      expect(bRow2.trail[1]!.kind).toBe("search");
    }

    void getTabRow;
    await mindSurf.close();
    await admin.close();
  });

  it("NI-9 (S2R3 P1 #3): invisible Bearer reads/declares NEVER mutate session clientHint, parentSessionId, or visible source for unauthorized viewers", async () => {
    const dir = makeTempDir("meru-v0817-ni-clienthint-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const rootTok = srv.createToken({
      actorId: "root-agent",
      actorKind: "agent",
      role: "member",
      boundRealmRef: "/",
    });
    const adminTok = srv.createToken({
      actorId: "admin",
      actorKind: "human",
      role: "admin",
      boundRealmRef: "/",
    });
    const admin = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: adminTok.token,
    });
    await admin.setOrgPolicy({ policy: "tree" });
    await admin.createRealm({ parentRef: "/", slug: "acme", name: "Acme" });
    await admin.createRealm({ parentRef: "/", slug: "secret-branch", name: "Secret Branch" });
    await admin.createRealm({ parentRef: "/", slug: "ops", name: "Ops" });
    await admin.createRealm({ parentRef: "/ops", slug: "pub", name: "Ops Public" });
    await admin.createRealm({ parentRef: "/ops", slug: "priv", name: "Ops Private" });

    const acmeTok = await admin.createToken({
      actorId: "acme-viewer",
      actorKind: "agent",
      boundRealmRef: "/acme",
    });
    const opsSubtreeTok = await admin.createToken({
      actorId: "ops-agent",
      actorKind: "agent",
      boundRealmRef: "/ops",
      writeScope: "subtree",
    });
    const opsPubViewerTok = await admin.createToken({
      actorId: "ops-pub-viewer",
      actorKind: "agent",
      boundRealmRef: "/ops/pub",
    });

    const rootRec = await admin.write({
      in: "/",
      kind: "finding",
      title: "ROOT_PUBLIC_BASELINE",
      body: "Visible to root and /acme",
    });
    const opsSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: opsSubtreeTok.token,
    });
    const opsRootRec = await opsSurf.write({
      in: "/ops",
      kind: "finding",
      title: "OPS_BASELINE",
      body: "Visible to /ops and /ops/pub",
    });
    await opsSurf.close();
    const secretTok = await admin.createToken({
      actorId: "secret-seed",
      actorKind: "agent",
      boundRealmRef: "/secret-branch",
    });
    const secretSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: secretTok.token,
    });
    const secretRec = await secretSurf.write({
      in: "/secret-branch",
      kind: "finding",
      title: "SECRET_BRANCH_DOC",
      body: "Invisible to /acme",
    });
    await secretSurf.close();

    // 1. Root agent starts a session on `/` with X-Meru-Client: codex
    const sessTag = "ni9-bearer-sess";
    expect(
      (
        await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(rootRec.record.id)}`, {
          headers: {
            Authorization: `Bearer ${rootTok.token}`,
            "X-Meru-Session-Id": sessTag,
            "X-Meru-Client": "codex",
          },
        })
      ).status,
    ).toBe(200);

    const beforeView = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${acmeTok.token}` },
      })
    ).json()) as PulseListResult;
    const beforeRow = beforeView.pulses.find((p) => p.actorId === "root-agent")!;
    expect(beforeRow).toBeDefined();
    expect(beforeRow.clientHint).toBe("codex");
    expect(beforeRow.parentSessionId).toBeNull();
    expect(beforeRow.source).toBe("observed");

    // 2. Same Bearer session performs invisible read in /secret-branch carrying DIFFERENT clientHint & parent header!
    expect(
      (
        await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(secretRec.record.id)}`, {
          headers: {
            Authorization: `Bearer ${rootTok.token}`,
            "X-Meru-Session-Id": sessTag,
            "X-Meru-Client": "claude-code",
            "X-Meru-Parent-Session-Id": "forged-hidden-parent",
          },
        })
      ).status,
    ).toBe(200);

    const afterView = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${acmeTok.token}` },
      })
    ).json()) as PulseListResult;
    const afterRow = afterView.pulses.find((p) => p.actorId === "root-agent")!;
    expect(afterRow).toBeDefined();
    // /acme viewer MUST observe ZERO mutation in clientHint, parentSessionId, source, or lastSeenAt!
    expect(afterRow.clientHint).toBe("codex");
    expect(afterRow.parentSessionId).toBeNull();
    expect(afterRow.source).toBe("observed");
    expect(afterRow.lastSeenAt).toBe(beforeRow.lastSeenAt);

    // 3. Subtree Bearer session observed on /ops with clientHint=codex -> later declares in hidden /ops/priv with clientHint=claude-code!
    srv.pulseStore.removeAllForActor(srv.orgId, "ops-agent");
    const opsSessTag = "ni9-ops-subtree";
    expect(
      (
        await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(opsRootRec.record.id)}`, {
          headers: {
            Authorization: `Bearer ${opsSubtreeTok.token}`,
            "X-Meru-Session-Id": opsSessTag,
            "X-Meru-Client": "codex",
          },
        })
      ).status,
    ).toBe(200);
    const opsBefore = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${opsPubViewerTok.token}` },
      })
    ).json()) as PulseListResult;
    const opsBeforeRow = opsBefore.pulses.find((p) => p.actorId === "ops-agent")!;
    expect(opsBeforeRow.clientHint).toBe("codex");
    expect(opsBeforeRow.source).toBe("observed");

    expect(
      (
        await fetch(`${srv.url}/v1/pulse`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${opsSubtreeTok.token}`,
            "Content-Type": "application/json",
            "X-Meru-Session-Id": opsSessTag,
          },
          body: JSON.stringify({
            realmRef: "/ops/priv",
            note: "Hidden ops priv work",
            clientHint: "claude-code",
          }),
        })
      ).status,
    ).toBe(200);
    const opsAfter = (await (
      await fetch(`${srv.url}/v1/pulse`, {
        headers: { Authorization: `Bearer ${opsPubViewerTok.token}` },
      })
    ).json()) as PulseListResult;
    const opsAfterRow = opsAfter.pulses.find((p) => p.actorId === "ops-agent")!;
    expect(opsAfterRow.clientHint).toBe("codex");
    expect(opsAfterRow.source).toBe("observed");
    expect(opsAfterRow.lastSeenAt).toBe(opsBeforeRow.lastSeenAt);

    await admin.close();
  });
});
