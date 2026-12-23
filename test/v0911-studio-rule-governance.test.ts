import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { computeRecordContentSha256 } from "../src/engine/content-hash.js";
import {
  computeRuleApprovalReviewShaV1WithVerdictBody,
  computeRuleApprovalReviewShaV2,
} from "../src/engine/rule-validation.js";
import {
  analyzeMethodologyStructure,
  createMindEngine,
  detectHiddenRuleContent,
  isExactOriginAllowed,
  isOrgRootHumanAdmin,
  isOrgRootHumanRuleAdmin,
  LocalMindSurface,
  MindError,
  RemoteMindSurface,
  resolveRuleGovernanceWriteAccess,
  resolveWriteAccess,
  startMindServer,
  type Actor,
  type ApproveRuleCommitResult,
  type ApproveRulePreviewResult,
  type MindEngine,
  type MindServerHandle,
  type Realm,
} from "../src/index.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

const rootAdminActor: Actor = { id: "alice-admin", kind: "human" };
const backupAdminActor: Actor = { id: "backup-admin", kind: "human" };
const rootMemberActor: Actor = { id: "bob-member", kind: "human" };
const acmeAdminActor: Actor = { id: "acme-admin", kind: "human" };
const acmeAgentActor: Actor = {
  id: "acme-bot",
  kind: "agent",
  family: "codex",
};
const rootAgentActor: Actor = {
  id: "root-bot",
  kind: "agent",
  family: "codex",
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface TestOrgFixture {
  srv: MindServerHandle;
  engine: MindEngine;
  homeDir: string;
  orgId: string;
  root: Realm;
  inbox: Realm;
  acme: Realm;
  infra: Realm;
  devops: Realm;
  sla: Realm;
  tv: Realm;
  personal: Realm;
  tokens: {
    rootAdmin: string;
    backupAdmin: string;
    rootMember: string;
    acmeAdmin: string;
    acmeAgent: string;
    rootAgent: string;
  };
}

async function createTestOrgFixture(
  prefix: string,
  serverOverrides?: Partial<Parameters<typeof startMindServer>[0]>,
): Promise<TestOrgFixture> {
  const homeDir = makeTempDir(prefix);
  const srv = await startMindServer({
    homeDir,
    host: "127.0.0.1",
    port: 0,
    enableVector: false,
    accessLog: false,
    ...(serverOverrides ?? {}),
  });
  openServers.push(srv);

  const engine = srv.engine;
  const org = engine.db.listOrgs()[0]!;
  engine.ledger.setOrgPolicy({
    orgId: org.id,
    policy: "tree",
    actor: rootAdminActor,
  });

  const root = engine.db.getRealmByPath(org.id, "/")!;
  const inbox =
    engine.db.getRealmByPath(org.id, "/inbox") ??
    engine.ledger.createRealm({
      orgId: org.id,
      actor: rootAdminActor,
      viewerRealmId: root.id,
      parentId: root.id,
      slug: "inbox",
      name: "Inbox",
    });
  const acme = engine.ledger.createRealm({
    orgId: org.id,
    actor: rootAdminActor,
    viewerRealmId: root.id,
    parentId: root.id,
    slug: "acme",
    name: "Acme",
  });
  const infra = engine.ledger.createRealm({
    orgId: org.id,
    actor: rootAdminActor,
    viewerRealmId: root.id,
    parentId: acme.id,
    slug: "infra",
    name: "Acme Infra",
  });
  const devops = engine.ledger.createRealm({
    orgId: org.id,
    actor: rootAdminActor,
    viewerRealmId: root.id,
    parentId: acme.id,
    slug: "devops",
    name: "Acme DevOps",
  });
  const sla = engine.ledger.createRealm({
    orgId: org.id,
    actor: rootAdminActor,
    viewerRealmId: root.id,
    parentId: acme.id,
    slug: "sla",
    name: "Acme SLA",
  });
  const tv = engine.ledger.createRealm({
    orgId: org.id,
    actor: rootAdminActor,
    viewerRealmId: root.id,
    parentId: acme.id,
    slug: "tv",
    name: "Acme TV",
  });
  const personal = engine.ledger.createRealm({
    orgId: org.id,
    actor: rootAdminActor,
    viewerRealmId: root.id,
    parentId: root.id,
    slug: "personal",
    name: "Personal",
  });

  const rootAdminTok = srv.createToken({
    actorId: rootAdminActor.id,
    actorKind: "human",
    actorRole: "admin",
    boundRealmId: root.id,
  });
  const backupAdminTok = srv.createToken({
    actorId: backupAdminActor.id,
    actorKind: "human",
    actorRole: "admin",
    boundRealmId: root.id,
  });
  const rootMemberTok = srv.createToken({
    actorId: rootMemberActor.id,
    actorKind: "human",
    actorRole: "member",
    boundRealmId: root.id,
  });
  // Non-root admin: actor has role === "admin" in DB, bound to /acme (not root `/`).
  engine.db.upsertActor({
    orgId: org.id,
    actorId: acmeAdminActor.id,
    role: "admin",
  });
  const acmeAdminTok = srv.createToken({
    actorId: acmeAdminActor.id,
    actorKind: "human",
    boundRealmId: acme.id,
  });
  const acmeAgentTok = srv.createToken({
    actorId: acmeAgentActor.id,
    actorKind: "agent",
    boundRealmId: acme.id,
  });
  const rootAgentTok = srv.createToken({
    actorId: rootAgentActor.id,
    actorKind: "agent",
    boundRealmId: root.id,
  });

  return {
    srv,
    engine,
    homeDir,
    orgId: org.id,
    root,
    inbox,
    acme,
    infra,
    devops,
    sla,
    tv,
    personal,
    tokens: {
      rootAdmin: rootAdminTok.token,
      backupAdmin: backupAdminTok.token,
      rootMember: rootMemberTok.token,
      acmeAdmin: acmeAdminTok.token,
      acmeAgent: acmeAgentTok.token,
      rootAgent: rootAgentTok.token,
    },
  };
}

async function exchangeTokenForCookie(
  srv: MindServerHandle,
  bearerToken: string,
  returnTo?: string,
): Promise<{ cookie: string; location: string; status: number }> {
  const mintRes = await fetch(`${srv.url}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearerToken}` },
  });
  expect(mintRes.status).toBe(200);
  const { code } = (await mintRes.json()) as { code: string };
  const qs =
    returnTo !== undefined
      ? `?code=${encodeURIComponent(code)}&return_to=${encodeURIComponent(returnTo)}`
      : `?code=${encodeURIComponent(code)}`;
  const authRes = await new Promise<{
    status: number;
    setCookie: string;
    location: string;
  }>((resolve, reject) => {
    const req = http.get(
      `${srv.url}/_meru/auth${qs}`,
      {
        headers: {
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      },
      (res) => {
        res.resume();
        const sc = Array.isArray(res.headers["set-cookie"])
          ? res.headers["set-cookie"][0] ?? ""
          : res.headers["set-cookie"] ?? "";
        const loc =
          typeof res.headers.location === "string" ? res.headers.location : "";
        resolve({ status: res.statusCode ?? 0, setCookie: sc, location: loc });
      },
    );
    req.on("error", reject);
  });
  expect(authRes.status).toBe(302);
  const cookie = authRes.setCookie.split(";")[0]!;
  expect(cookie).toContain("meru_session=");
  return { cookie, location: authRes.location, status: authRes.status };
}

async function rawHttpJson(params: {
  url: string;
  method?: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  json: Record<string, unknown>;
  text: string;
}> {
  const parsed = new URL(params.url);
  const payload =
    params.rawBody !== undefined
      ? params.rawBody
      : params.body !== undefined
        ? JSON.stringify(params.body)
        : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: params.method ?? "POST",
        headers: {
          ...(payload !== undefined
            ? { "Content-Length": String(Buffer.byteLength(payload)) }
            : {}),
          ...(params.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            json = { raw: text };
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json,
            text,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function cookieHeaders(
  srv: MindServerHandle,
  cookie: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: srv.url,
    "Content-Type": "application/json",
    "Sec-Fetch-Site": "same-origin",
    ...(extra ?? {}),
  };
}

function readDbCounts(homeDir: string): {
  records: number;
  ftsDocs: number;
  vecPending: number;
  changeLog: number;
} {
  const db = new DatabaseSync(path.join(homeDir, "mind.sqlite"), {
    readOnly: true,
  });
  try {
    const records = (
      db.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }
    ).c;
    const ftsDocs = (
      db.prepare("SELECT COUNT(*) AS c FROM fts_docs").get() as { c: number }
    ).c;
    const vecPending = (
      db.prepare("SELECT COUNT(*) AS c FROM vec_pending").get() as { c: number }
    ).c;
    const changeLog = (
      db.prepare("SELECT COUNT(*) AS c FROM change_log").get() as { c: number }
    ).c;
    return { records, ftsDocs, vecPending, changeLog };
  } finally {
    db.close();
  }
}

async function getRealmGuidance(
  fx: TestOrgFixture,
  realmPath: string,
): Promise<{
  bindingIds: string[];
  methodologyIds: string[];
  digest: string;
}> {
  const res = await rawHttpJson({
    url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(realmPath)}`,
    method: "GET",
    headers: { Authorization: `Bearer ${fx.tokens.rootAdmin}` },
  });
  expect(res.status, `GET /v1/show?ref=${realmPath}`).toBe(200);
  const ag = res.json.applicableGuidance as
    | {
        digest?: string | null;
        binding?: Array<{ id: string }>;
        methodologies?: Array<{ id: string }>;
      }
    | undefined;
  return {
    bindingIds: (ag?.binding ?? []).map((r) => r.id),
    methodologyIds: (ag?.methodologies ?? []).map((r) => r.id),
    digest: String(ag?.digest ?? ""),
  };
}

const VALID_METHODOLOGY_BODY = [
  "## 何时用",
  "当需要发布生产变更或处理高风险配置时触发。",
  "",
  "## 步骤",
  "1. 先在测试环境执行预演并回读实际状态。",
  "2. 确认无中断风险后再执行变更。",
  "",
  "## 完成定义",
  "云上回读状态与预期一致且无告警。",
  "",
  "## 受控入口",
  "通过版本化流水线脚本与审批单执行。",
].join("\n");

describe("v0.9.11 Studio Rule Governance — ACL Matrix (Bearer + Official Built-in Studio Cookie)", () => {
  it("1. Root admin (/) succeeds on /, /acme, /acme/infra via Bearer & Cookie; /acme realm-wall rule delivers to all 5 /acme* realms and NOT to /, /inbox, /personal", async () => {
    const fx = await createTestOrgFixture("meru-v0911-acl-root-admin-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // Verify whoami ruleScope for Cookie and Bearer
    const cookieWhoami = await rawHttpJson({
      url: `${fx.srv.url}/v1/whoami`,
      method: "GET",
      headers: { Cookie: rootCookie },
    });
    expect(cookieWhoami.status).toBe(200);
    expect((cookieWhoami.json.write as Record<string, unknown>).canWriteRules).toBe(true);
    expect((cookieWhoami.json.write as Record<string, unknown>).ruleScope).toBe("org");

    const bearerSurf = await RemoteMindSurface.connect({
      baseUrl: fx.srv.url,
      token: fx.tokens.rootAdmin,
    });
    const bearerWhoami = await bearerSurf.whoami();
    expect(bearerWhoami.write.canWriteRules).toBe(true);
    expect(bearerWhoami.write.ruleScope).toBe("org");

    // 1a. Cookie preview -> commit addRule on /, /acme (realm-wall), /acme/infra
    const addTargets = [
      { realm: "/", title: "Org root safety invariant" },
      { realm: "/acme", title: "Acme domain wall rule" },
      { realm: "/acme/infra", title: "Acme infra runtime rule" },
    ];
    let acmeWallRuleId = "";
    for (const item of addTargets) {
      const prev = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "preview",
          in: item.realm,
          title: item.title,
          body: `Rule body for ${item.realm}`,
          bindingMode: "realm",
        },
      });
      expect(prev.status).toBe(200);
      expect(prev.headers["cache-control"]).toBe("private, no-store");
      expect(prev.json.preview).toBe(true);
      const reviewSha = String(prev.json.reviewSha);
      const idempotencyKey = String(prev.json.idempotencyKey);

      const committed = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "commit",
          in: item.realm,
          title: item.title,
          body: `Rule body for ${item.realm}`,
          bindingMode: "realm",
          reviewSha,
          idempotencyKey,
        },
      });
      expect(committed.status).toBe(200);
      expect(committed.headers["cache-control"]).toBe("private, no-store");
      expect(committed.json.kind).toBe("rule");
      expect(committed.json.confirmedByHuman).toBe(true);
      if (item.realm === "/acme") {
        acmeWallRuleId = String(committed.json.id);
      }
    }

    // Verify /acme realm-wall rule is delivered to ALL 5 /acme* realms and NOT to /, /inbox, /personal
    for (const realm of [fx.acme, fx.infra, fx.devops, fx.sla, fx.tv]) {
      const g = await getRealmGuidance(fx, realm.path);
      expect(
        g.bindingIds,
        `${realm.path} must receive /acme realm-wall rule`,
      ).toContain(acmeWallRuleId);
    }
    for (const nonTarget of [fx.root, fx.inbox, fx.personal]) {
      const g = await getRealmGuidance(fx, nonTarget.path);
      expect(
        g.bindingIds,
        `${nonTarget.path} MUST NOT receive /acme realm-wall rule`,
      ).not.toContain(acmeWallRuleId);
    }

    // 1b. approveRule & rejectRule on /, /acme, /acme/infra (Cookie & Bearer)
    for (const target of [fx.root, fx.acme, fx.infra]) {
      const propApprove = await fx.engine.ledger.appendRecord({
        actor: acmeAgentActor,
        viewerRealmId: target.id,
        targetRealmId: target.id,
        kind: "proposal",
        title: `Approve me in ${target.path}`,
        payload: { body: `Proposal body for ${target.path}` },
      });
      const apPrev = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/approve`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: { mode: "preview", proposalId: propApprove.id },
      });
      expect(apPrev.status).toBe(200);
      expect(apPrev.headers["cache-control"]).toBe("private, no-store");
      const apCommit = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/approve`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "commit",
          proposalId: propApprove.id,
          reviewSha: String(apPrev.json.reviewSha),
          idempotencyKey: String(apPrev.json.idempotencyKey),
        },
      });
      expect(apCommit.status).toBe(200);
      expect(apCommit.headers["cache-control"]).toBe("private, no-store");
      expect((apCommit.json.rule as Record<string, unknown>).realmId).toBe(
        target.id,
      );

      const propReject = await fx.engine.ledger.appendRecord({
        actor: acmeAgentActor,
        viewerRealmId: target.id,
        targetRealmId: target.id,
        kind: "proposal",
        title: `Reject me in ${target.path}`,
        payload: { body: `Rejectable proposal for ${target.path}` },
      });
      const rejPrev = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/reject`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "preview",
          proposalId: propReject.id,
          reason: `Not ready for ${target.path}`,
        },
      });
      expect(rejPrev.status).toBe(200);
      expect(rejPrev.headers["cache-control"]).toBe("private, no-store");
      const rejCommit = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/reject`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "commit",
          proposalId: propReject.id,
          reason: `Not ready for ${target.path}`,
          reviewSha: String(rejPrev.json.reviewSha),
          idempotencyKey: String(rejPrev.json.idempotencyKey),
        },
      });
      expect(rejCommit.status).toBe(200);
      expect(rejCommit.headers["cache-control"]).toBe("private, no-store");
      expect((rejCommit.json.closure as Record<string, unknown>).kind).toBe(
        "verdict",
      );
    }

    // Bearer addRule, approveRule, rejectRule on descendant /acme/infra also succeed
    const bearerRule = await bearerSurf.addRule({
      in: "/acme/infra",
      title: "Bearer root admin rule",
      body: "Added via Bearer orthogonal orgRuleAdmin.",
    });
    expect(bearerRule.realmId).toBe(fx.infra.id);
    expect(bearerRule.confirmedByHuman).toBe(true);
  });

  it("2. Root member (non-admin): Cookie DENIED (403) on / & /acme (canWriteRules=false, ruleScope=none); Bearer DENIED on /acme", async () => {
    const fx = await createTestOrgFixture("meru-v0911-acl-root-member-");
    const { cookie: memberCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootMember,
    );

    const whoamiRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/whoami`,
      method: "GET",
      headers: { Cookie: memberCookie },
    });
    expect(whoamiRes.status).toBe(200);
    expect((whoamiRes.json.write as Record<string, unknown>).canWriteRules).toBe(false);
    expect((whoamiRes.json.write as Record<string, unknown>).ruleScope).toBe("none");

    for (const target of ["/", "/acme"]) {
      const res = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, memberCookie),
        body: {
          mode: "preview",
          in: target,
          title: "Member blocked",
          body: "Should be denied.",
        },
      });
      expect(res.status, `Member cookie denied on ${target}`).toBe(403);
      expect((res.json.details as Record<string, unknown>)?.reason).toBe(
        "rule_admin_required",
      );
    }

    const memberSurf = await RemoteMindSurface.connect({
      baseUrl: fx.srv.url,
      token: fx.tokens.rootMember,
    });
    await expect(
      memberSurf.addRule({
        in: "/acme",
        title: "Bearer member blocked on descendant",
        body: "Member cannot govern descendant realms.",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("3. Non-root admin (bound to /acme): succeeds on /acme (self), DENIED on /, /personal (sibling), /acme/infra (descendant)", async () => {
    const fx = await createTestOrgFixture("meru-v0911-acl-nonroot-admin-");
    const { cookie: acmeCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.acmeAdmin,
    );

    const whoamiRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/whoami`,
      method: "GET",
      headers: { Cookie: acmeCookie },
    });
    expect(whoamiRes.status).toBe(200);
    expect((whoamiRes.json.write as Record<string, unknown>).canWriteRules).toBe(true);
    expect((whoamiRes.json.write as Record<string, unknown>).ruleScope).toBe("self");

    // Self (/acme) succeeds via Cookie preview -> commit
    const selfPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Acme self rule",
        body: "Non-root admin governs own realm.",
      },
    });
    expect(selfPrev.status).toBe(200);
    const selfCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Acme self rule",
        body: "Non-root admin governs own realm.",
        reviewSha: String(selfPrev.json.reviewSha),
        idempotencyKey: String(selfPrev.json.idempotencyKey),
      },
    });
    expect(selfCommit.status).toBe(200);
    expect(selfCommit.json.realmId).toBe(fx.acme.id);

    // Denied on /, /personal (sibling -> 404 opaque or 403), /acme/infra (descendant -> 403)
    const rootRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: "/",
        title: "No root",
        body: "Cannot write ancestor.",
      },
    });
    expect(rootRes.status).toBe(403);

    const infraRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: "/acme/infra",
        title: "No descendant",
        body: "Non-root cannot govern descendants.",
      },
    });
    expect(infraRes.status).toBe(403);

    const personalRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: "/personal",
        title: "No sibling",
        body: "Invisible sibling.",
      },
    });
    expect([403, 404]).toContain(personalRes.status);

    // Bearer parity for non-root admin
    const acmeSurf = await RemoteMindSurface.connect({
      baseUrl: fx.srv.url,
      token: fx.tokens.acmeAdmin,
    });
    const bearerSelf = await acmeSurf.addRule({
      in: "/acme",
      title: "Acme bearer self rule",
      body: "Self rule via Bearer.",
    });
    expect(bearerSelf.realmId).toBe(fx.acme.id);

    await expect(
      acmeSurf.addRule({
        in: "/",
        title: "Blocked ancestor",
        body: "Blocked.",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      acmeSurf.addRule({
        in: "/acme/infra",
        title: "Blocked descendant",
        body: "Blocked.",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      acmeSurf.addRule({
        in: "/personal",
        title: "Blocked sibling",
        body: "Blocked.",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("4. Agent (Bearer & agent Cookie attempt) DENIED on all 3 routes BEFORE reading proposal (zero existence oracle)", async () => {
    const fx = await createTestOrgFixture("meru-v0911-acl-agent-");
    const realProposal = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Real agent proposal",
      payload: { body: "Pending proposal." },
    });

    // Exchange agent token for Cookie (if allowed by UI login-code) and verify agent Cookie is ALSO strictly denied on all 3 routes with zero existence oracle
    const agentMintRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/ui/login-code`,
      method: "POST",
      headers: { Authorization: `Bearer ${fx.tokens.rootAgent}` },
    });
    const authModes: Array<{ label: string; headers: Record<string, string> }> = [
      {
        label: "Bearer agent",
        headers: {
          Authorization: `Bearer ${fx.tokens.rootAgent}`,
          "Content-Type": "application/json",
        },
      },
    ];
    if (agentMintRes.status === 200) {
      const { cookie: agentCookie } = await exchangeTokenForCookie(
        fx.srv,
        fx.tokens.rootAgent,
      );
      const agentWho = await rawHttpJson({
        url: `${fx.srv.url}/v1/whoami`,
        method: "GET",
        headers: { Cookie: agentCookie },
      });
      expect(agentWho.status).toBe(200);
      expect(
        (agentWho.json.write as Record<string, unknown>).canWriteRules,
      ).toBe(false);
      expect((agentWho.json.write as Record<string, unknown>).ruleScope).toBe(
        "none",
      );
      authModes.push({
        label: "Cookie agent",
        headers: cookieHeaders(fx.srv, agentCookie),
      });
    } else {
      expect(agentMintRes.status).toBe(403);
    }

    for (const mode of authModes) {
      const addRes = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: mode.headers,
        body: {
          mode: "preview",
          in: "/acme",
          title: "Agent rule",
          body: "Denied.",
        },
      });
      expect(addRes.status, `${mode.label} addRule`).toBe(403);

      const apReal = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/approve`,
        headers: mode.headers,
        body: { mode: "preview", proposalId: realProposal.id },
      });
      const apFake = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/approve`,
        headers: mode.headers,
        body: { mode: "preview", proposalId: "rec_doesnotexist0000" },
      });
      expect(apReal.status, `${mode.label} approve real`).toBe(403);
      expect(apFake.status, `${mode.label} approve fake`).toBe(403);
      expect(apReal.json.error).toBe(apFake.json.error);
      expect(apReal.json.message).toBe(apFake.json.message);

      const rejReal = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/reject`,
        headers: mode.headers,
        body: {
          mode: "preview",
          proposalId: realProposal.id,
          reason: "Agent reject attempt",
        },
      });
      const rejFake = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules/reject`,
        headers: mode.headers,
        body: {
          mode: "preview",
          proposalId: "rec_doesnotexist0000",
          reason: "Agent reject attempt",
        },
      });
      expect(rejReal.status, `${mode.label} reject real`).toBe(403);
      expect(rejFake.status, `${mode.label} reject fake`).toBe(403);
      expect(rejReal.json.error).toBe(rejFake.json.error);
      expect(rejReal.json.message).toBe(rejFake.json.message);
    }
  });

  it("5. Root admin STILL DENIED on descendant finding/decision/proposal writes, descendant object create, and descendant rule object link/unlink/--to none", async () => {
    const fx = await createTestOrgFixture("meru-v0911-acl-root-boundaries-");
    const svcObj = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "gateway-svc",
    });
    const extraObj = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "worker-svc",
    });
    const childRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Bound child rule",
      payload: { body: "Bound to gateway-svc." },
      objectIds: [svcObj.id],
    });

    const bearerSurf = await RemoteMindSurface.connect({
      baseUrl: fx.srv.url,
      token: fx.tokens.rootAdmin,
    });
    for (const kind of ["finding", "decision", "proposal"] as const) {
      await expect(
        bearerSurf.write({
          in: "/acme",
          kind,
          title: `Blocked descendant ${kind}`,
          body: "Root cannot write content into descendants.",
        }),
      ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    }
    await expect(
      bearerSurf.createObject({
        in: "/acme",
        kind: "service",
        name: "blocked-descendant-obj",
      }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // Descendant rule object link / unlink / --to none MUST stay DENIED!
    await expect(
      bearerSurf.linkObject({ entryId: childRule.id, objectRef: extraObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      bearerSurf.unlinkObject({ entryId: childRule.id, objectRef: svcObj.id }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(
      bearerSurf.linkObject({ entryId: childRule.id, objectRef: "none" }),
    ).rejects.toMatchObject({ code: "ACCESS_DENIED" });

    // Same boundaries hold under Cookie!
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    for (const kind of ["finding", "decision", "proposal"]) {
      const wRes = await rawHttpJson({
        url: `${fx.srv.url}/v1/write`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          in: "/acme",
          kind,
          title: `Cookie blocked ${kind}`,
          body: "Denied.",
        },
      });
      expect(wRes.status).toBe(403);
    }
    const objCreateRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/objects`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { in: "/acme", kind: "service", name: "cookie-blocked-obj" },
    });
    expect(objCreateRes.status).toBe(403);
    const linkRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/objects/link`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { entryId: childRule.id, objectRef: extraObj.id },
    });
    expect(linkRes.status).toBe(403);
    const unlinkRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/objects/unlink`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { entryId: childRule.id, objectRef: svcObj.id },
    });
    expect(unlinkRes.status).toBe(403);
    const noneLinkRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/objects/link`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { entryId: childRule.id, objectRef: "none" },
    });
    expect(noneLinkRes.status).toBe(403);
  });

  it("6. Archived realm (direct & ancestor-archived) & read-only @mount DENIED with zero ID leakage", async () => {
    const fx = await createTestOrgFixture("meru-v0911-acl-archive-mount-");
    const frozenParent = fx.engine.ledger.createRealm({
      orgId: fx.orgId,
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      parentId: fx.acme.id,
      slug: "frozen-parent",
      name: "Frozen Parent",
    });
    const frozenChild = fx.engine.ledger.createRealm({
      orgId: fx.orgId,
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      parentId: frozenParent.id,
      slug: "nested",
      name: "Frozen Nested",
    });
    const directArchive = fx.engine.ledger.createRealm({
      orgId: fx.orgId,
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      parentId: fx.acme.id,
      slug: "direct-frozen",
      name: "Direct Frozen",
    });
    fx.engine.ledger.archiveRealm({
      actor: rootAdminActor,
      orgId: fx.orgId,
      realmId: frozenParent.id,
    });
    fx.engine.ledger.archiveRealm({
      actor: rootAdminActor,
      orgId: fx.orgId,
      realmId: directArchive.id,
    });

    // Mount /personal/mounted-notes (parent /personal hidden from /acme -> sanitized as @mounted/mounted-notes) onto /acme
    const mountedLeaf = fx.engine.ledger.createRealm({
      orgId: fx.orgId,
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      parentId: fx.personal.id,
      slug: "mounted-notes",
      name: "Mounted Notes",
    });
    fx.engine.ledger.mountRealm({
      actor: rootAdminActor,
      orgId: fx.orgId,
      viewerRealmId: fx.acme.id,
      targetRealmId: mountedLeaf.id,
      scope: "all",
    });

    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    for (const archivedTarget of [directArchive.path, frozenChild.path]) {
      const res = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "preview",
          in: archivedTarget,
          title: "Blocked archived",
          body: "Should fail with 409.",
        },
      });
      expect(res.status, `Archived target ${archivedTarget}`).toBe(409);
      expect(res.json.error).toBe("conflict");
    }

    // /acme admin trying to govern read-only @mounted/mounted-notes -> 403, zero hidden parent ID leak
    const { cookie: acmeCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.acmeAdmin,
    );
    const mountRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: "@mounted/mounted-notes",
        title: "Blocked mount rule",
        body: "Mounts are strictly read-only.",
      },
    });
    expect(mountRes.status).toBe(403);
    expect(JSON.stringify(mountRes.json)).not.toContain(fx.personal.id);

    // Hidden archived realm targeted by /acme admin via raw ID -> 404/403 without leaking archived ID
    const hiddenArchived = fx.engine.ledger.createRealm({
      orgId: fx.orgId,
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      parentId: fx.personal.id,
      slug: "vault-secret",
      name: "Vault Secret",
    });
    fx.engine.ledger.archiveRealm({
      actor: rootAdminActor,
      orgId: fx.orgId,
      realmId: hiddenArchived.id,
    });
    const hiddenRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: hiddenArchived.id,
        title: "Probe hidden archived",
        body: "Should not leak archive state.",
      },
    });
    expect([403, 404]).toContain(hiddenRes.status);
    expect(JSON.stringify(hiddenRes.json)).not.toContain(hiddenArchived.id);
    expect(JSON.stringify(hiddenRes.json)).not.toContain("archived");
  });

  it("7. Forged orgRuleAdmin: true directly into resolveWriteAccess with agent or non-root viewer returns 'none'", async () => {
    const fx = await createTestOrgFixture("meru-v0911-forged-orgRuleAdmin-");
    const realms = fx.engine.db.listRealms();
    const mounts = fx.engine.db.listMounts();

    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: rootAgentActor,
        viewerRealmId: fx.root.id,
        targetRealmId: fx.acme.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");

    expect(
      resolveWriteAccess({
        realms,
        mounts,
        actor: acmeAdminActor,
        viewerRealmId: fx.acme.id,
        targetRealmId: fx.infra.id,
        assetKind: "rule",
        orgPolicy: "tree",
        category: "admin",
        orgRuleAdmin: true,
      }),
    ).toBe("none");

    expect(
      resolveRuleGovernanceWriteAccess({
        realms,
        mounts,
        actor: rootAgentActor,
        viewerRealmId: fx.root.id,
        targetRealmId: fx.acme.id,
        orgPolicy: "tree",
        orgRuleAdmin: true,
      }),
    ).toBe("none");

    expect(
      isOrgRootHumanRuleAdmin(
        fx.engine.db,
        {
          orgId: fx.orgId,
          actor: rootAdminActor,
          boundRealmId: fx.root.id,
          authKind: "cookie",
        },
        false,
      ),
    ).toBe(false);
    expect(
      isOrgRootHumanAdmin(fx.engine.db, {
        orgId: fx.orgId,
        actor: rootAdminActor,
        boundRealmId: fx.root.id,
        authKind: "cookie",
      }),
    ).toBe(false);
  });

  it("8. Live DB role demotion (admin -> member): existing Cookie IMMEDIATELY loses / and descendant rule governance AND cannot replay an earlier preview commit", async () => {
    const fx = await createTestOrgFixture("meru-v0911-live-demotion-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // Preview while still admin
    const prev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Pre-demotion rule",
        body: "Previewed before demotion.",
      },
    });
    expect(prev.status).toBe(200);
    const reviewSha = String(prev.json.reviewSha);
    const idempotencyKey = String(prev.json.idempotencyKey);

    // Demote alice-admin -> member in live DB (backup-admin keeps org admin count >= 1)
    fx.engine.db.setActorRole(fx.orgId, rootAdminActor.id, "member");

    // whoami immediately reflects demotion
    const whoamiRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/whoami`,
      method: "GET",
      headers: { Cookie: rootCookie },
    });
    expect(whoamiRes.status).toBe(200);
    expect((whoamiRes.json.write as Record<string, unknown>).canWriteRules).toBe(false);
    expect((whoamiRes.json.write as Record<string, unknown>).ruleScope).toBe("none");

    // Replaying commit with the earlier reviewSha MUST immediately fail 403!
    const commitRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Pre-demotion rule",
        body: "Previewed before demotion.",
        reviewSha,
        idempotencyKey,
      },
    });
    expect(commitRes.status).toBe(403);
    expect((commitRes.json.details as Record<string, unknown>)?.reason).toBe(
      "rule_admin_required",
    );

    // Root `/` rule preview also immediately fails 403
    const rootPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/",
        title: "Demoted root rule",
        body: "Must fail.",
      },
    });
    expect(rootPrev.status).toBe(403);
  });
});

describe("v0.9.11 Studio Rule Governance — Controlled Verdict Closure Fallback", () => {
  it("9 & 10. Approve/Reject of /acme proposal by root admin succeeds without generic descendant ledger write; cross-sibling /inbox -> /acme closing verdict is neutral (no target realm/ID leak)", async () => {
    const fx = await createTestOrgFixture("meru-v0911-verdict-closure-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // 9. /acme proposal approve & reject by root admin (/) without generic ledger write
    const p1 = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Acme deploy checklist",
      payload: { body: "Require canary readback." },
    });
    const p2 = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Acme noisy rule",
      payload: { body: "Too verbose." },
    });

    const apPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { mode: "preview", proposalId: p1.id },
    });
    expect(apPrev.status).toBe(200);
    const apCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: p1.id,
        reviewSha: String(apPrev.json.reviewSha),
        idempotencyKey: String(apPrev.json.idempotencyKey),
      },
    });
    expect(apCommit.status).toBe(200);
    expect((apCommit.json.closure as Record<string, unknown>).kind).toBe("verdict");
    expect((apCommit.json.closure as Record<string, unknown>).realmId).toBe(fx.acme.id);

    const rejPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { mode: "preview", proposalId: p2.id, reason: "Duplicate rule" },
    });
    expect(rejPrev.status).toBe(200);
    const rejCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: p2.id,
        reason: "Duplicate rule",
        reviewSha: String(rejPrev.json.reviewSha),
        idempotencyKey: String(rejPrev.json.idempotencyKey),
      },
    });
    expect(rejCommit.status).toBe(200);
    expect((rejCommit.json.closure as Record<string, unknown>).kind).toBe("verdict");

    // Generic verdict/finding write by root admin into /acme is STILL denied!
    const genericWrite = await rawHttpJson({
      url: `${fx.srv.url}/v1/write`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        in: "/acme",
        kind: "finding",
        title: "Unauthorized content",
        body: "Must be denied.",
      },
    });
    expect(genericWrite.status).toBe(403);

    // 10. Cross-sibling /inbox proposal approved into /acme -> neutral closing verdict text
    const inboxProp = await fx.engine.ledger.appendRecord({
      actor: rootAgentActor,
      viewerRealmId: fx.inbox.id,
      targetRealmId: fx.inbox.id,
      kind: "proposal",
      title: "Cross-sibling inbox proposal",
      payload: { body: "Promote into Acme." },
    });
    const crossPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: inboxProp.id,
        in: "/acme",
      },
    });
    expect(crossPrev.status).toBe(200);
    const crossCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: inboxProp.id,
        in: "/acme",
        reviewSha: String(crossPrev.json.reviewSha),
        idempotencyKey: String(crossPrev.json.idempotencyKey),
      },
    });
    expect(crossCommit.status).toBe(200);
    const closure = crossCommit.json.closure as {
      title: string;
      realmId: string;
      payload: { body: string };
    };
    const newRule = crossCommit.json.rule as { id: string; realmId: string };
    expect(newRule.realmId).toBe(fx.acme.id);
    expect(closure.realmId).toBe(fx.inbox.id);
    expect(closure.title).not.toContain("/acme");
    expect(closure.title).not.toContain(fx.acme.id);
    expect(closure.title).not.toContain(newRule.id);
    expect(closure.payload.body).not.toContain("/acme");
    expect(closure.payload.body).not.toContain(fx.acme.id);
    expect(closure.payload.body).not.toContain(newRule.id);
  });
});

describe("v0.9.11 Studio Rule Governance — Cookie Security, CSRF, Fetch Metadata & Preview Side-Effect Isolation", () => {
  it("11 & 12. Exact Origin / scheme / cross-port / Content-Type AND Sec-Fetch-Site guards run BEFORE body parse with zero writes", async () => {
    const fx = await createTestOrgFixture("meru-v0911-csrf-fetch-meta-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const before = readDbCounts(fx.homeDir);

    const originCases: Array<{ label: string; headers: Record<string, string> }> =
      [
        {
          label: "missing Origin",
          headers: {
            Cookie: rootCookie,
            "Content-Type": "application/json",
            "Sec-Fetch-Site": "same-origin",
          },
        },
        {
          label: "cross-origin Origin",
          headers: {
            Cookie: rootCookie,
            Origin: "https://evil.example",
            "Content-Type": "application/json",
            "Sec-Fetch-Site": "same-origin",
          },
        },
        {
          label: "wrong scheme https vs http on same host:port",
          headers: {
            Cookie: rootCookie,
            Origin: `https://127.0.0.1:${fx.srv.port}`,
            "Content-Type": "application/json",
            "Sec-Fetch-Site": "same-origin",
          },
        },
        {
          label: "localhost cross-port",
          headers: {
            Cookie: rootCookie,
            Origin: "http://localhost:5173",
            "Content-Type": "application/json",
            "Sec-Fetch-Site": "same-origin",
          },
        },
        {
          label: "Content-Type text/plain",
          headers: {
            Cookie: rootCookie,
            Origin: fx.srv.url,
            "Content-Type": "text/plain",
            "Sec-Fetch-Site": "same-origin",
          },
        },
      ];

    for (const ep of ["/v1/rules", "/v1/rules/approve", "/v1/rules/reject"]) {
      for (const tc of originCases) {
        const res = await rawHttpJson({
          url: `${fx.srv.url}${ep}`,
          headers: tc.headers,
          body: { mode: "preview", in: "/acme", title: "X", body: "Y" },
        });
        expect(res.status, `${ep} (${tc.label})`).toBe(403);
      }
    }

    // Sec-Fetch-Site missing, same-site, cross-site, none -> 403 BEFORE body parse (send malformed JSON!)
    for (const ep of ["/v1/rules", "/v1/rules/approve", "/v1/rules/reject"]) {
      for (const badFetchSite of [undefined, "same-site", "cross-site", "none"]) {
        const hdrs: Record<string, string> = {
          Cookie: rootCookie,
          Origin: fx.srv.url,
          "Content-Type": "application/json",
          ...(badFetchSite !== undefined ? { "Sec-Fetch-Site": badFetchSite } : {}),
        };
        const res = await rawHttpJson({
          url: `${fx.srv.url}${ep}`,
          headers: hdrs,
          rawBody: "{not-valid-json",
        });
        expect(
          res.status,
          `${ep} Sec-Fetch-Site=${String(badFetchSite)} must reject before JSON parse`,
        ).toBe(403);
        expect((res.json.details as Record<string, unknown>)?.reason).toBe(
          "cookie_fetch_metadata_rejected",
        );
      }
    }

    expect(readDbCounts(fx.homeDir)).toEqual(before);
  });

  it("13. --web-dir, extraRouteHandler, and custom cookieAuthenticator disable Cookie rule governance (403 cookie_session_restricted BEFORE body parse, canWriteRules=false, ruleScope=none)", async () => {
    const customWebDir = makeTempDir("meru-v0911-custom-webdir-");
    fs.writeFileSync(
      path.join(customWebDir, "index.html"),
      "<!doctype html><html><body>Custom</body></html>",
      "utf8",
    );

    const cases: Array<{
      name: string;
      override: Partial<Parameters<typeof startMindServer>[0]>;
      useCustomCookieAuth?: boolean;
    }> = [
      { name: "webDir", override: { webDir: customWebDir } },
      {
        name: "extraRouteHandler",
        override: { extraRouteHandler: async () => false },
      },
      {
        name: "custom cookieAuthenticator",
        override: {},
        useCustomCookieAuth: true,
      },
    ];

    for (const c of cases) {
      let fx: TestOrgFixture;
      if (c.useCustomCookieAuth) {
        const homeDir = makeTempDir("meru-v0911-custom-cookie-auth-");
        let rootRealmId = "";
        let orgIdRef = "";
        const srv = await startMindServer({
          homeDir,
          host: "127.0.0.1",
          port: 0,
          enableVector: false,
          accessLog: false,
          cookieAuthenticator: (req, orgId) => {
            if (req.headers.cookie?.includes("custom_session=1")) {
              return {
                tokenId: null,
                orgId: orgIdRef || orgId,
                actor: rootAdminActor,
                boundRealmId: rootRealmId,
                boundSource: "cookie",
                authKind: "cookie",
              };
            }
            return null;
          },
        });
        openServers.push(srv);
        const org = srv.engine.db.listOrgs()[0]!;
        orgIdRef = org.id;
        const root = srv.engine.db.getRealmByPath(org.id, "/")!;
        rootRealmId = root.id;
        srv.engine.db.upsertActor({
          orgId: org.id,
          actorId: rootAdminActor.id,
          role: "admin",
        });
        expect(srv.cookieRuleGovernanceAllowed).toBe(false);

        const who = await rawHttpJson({
          url: `${srv.url}/v1/whoami`,
          method: "GET",
          headers: { Cookie: "custom_session=1" },
        });
        expect(who.status).toBe(200);
        expect((who.json.write as Record<string, unknown>).canWriteRules).toBe(false);
        expect((who.json.write as Record<string, unknown>).ruleScope).toBe("none");

        for (const ep of ["/v1/rules", "/v1/rules/approve", "/v1/rules/reject"]) {
          const res = await rawHttpJson({
            url: `${srv.url}${ep}`,
            headers: cookieHeaders(srv, "custom_session=1"),
            rawBody: "{invalid-json",
          });
          expect(res.status, `${c.name} ${ep}`).toBe(403);
          expect((res.json.details as Record<string, unknown>)?.reason).toBe(
            "cookie_session_restricted",
          );
        }
        continue;
      }

      fx = await createTestOrgFixture(`meru-v0911-${c.name}-`, c.override);
      expect(fx.srv.cookieRuleGovernanceAllowed).toBe(false);
      const { cookie } = await exchangeTokenForCookie(
        fx.srv,
        fx.tokens.rootAdmin,
      );
      const who = await rawHttpJson({
        url: `${fx.srv.url}/v1/whoami`,
        method: "GET",
        headers: { Cookie: cookie },
      });
      expect(who.status).toBe(200);
      expect((who.json.write as Record<string, unknown>).canWriteRules).toBe(false);
      expect((who.json.write as Record<string, unknown>).ruleScope).toBe("none");

      for (const ep of ["/v1/rules", "/v1/rules/approve", "/v1/rules/reject"]) {
        const res = await rawHttpJson({
          url: `${fx.srv.url}${ep}`,
          headers: cookieHeaders(fx.srv, cookie),
          rawBody: "{invalid-json",
        });
        expect(res.status, `${c.name} ${ep}`).toBe(403);
        expect((res.json.details as Record<string, unknown>)?.reason).toBe(
          "cookie_session_restricted",
        );
      }
    }
  });

  it("14, 15 & 16. Cookie requires preview->commit mode+reviewSha (400 rule_preview_required); all other restricted Cookie verbs stay 403; previews write ZERO DB rows & ZERO Live Pulse events", async () => {
    const fx = await createTestOrgFixture("meru-v0911-cookie-preview-and-verbs-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    const sampleFinding = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.root.id,
      kind: "finding",
      title: "Root finding",
      payload: { body: "Sample." },
    });
    const sampleProposal = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Pending proposal for preview",
      payload: { body: "Preview only." },
    });
    const sampleObj = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmRef: fx.root.path,
      kind: "service",
      name: "root-svc",
    });

    // 14. Cookie missing mode OR commit without reviewSha -> 400 rule_preview_required
    const noModeAdd = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { in: "/acme", title: "Missing mode", body: "Blocked." },
    });
    expect(noModeAdd.status).toBe(400);
    expect((noModeAdd.json.details as Record<string, unknown>)?.reason).toBe(
      "rule_preview_required",
    );

    const noShaAdd = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Missing sha",
        body: "Blocked.",
      },
    });
    expect(noShaAdd.status).toBe(400);
    expect((noShaAdd.json.details as Record<string, unknown>)?.reason).toBe(
      "rule_preview_required",
    );

    const noModeReject = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { proposalId: sampleProposal.id, reason: "Missing mode" },
    });
    expect(noModeReject.status).toBe(400);
    expect((noModeReject.json.details as Record<string, unknown>)?.reason).toBe(
      "rule_preview_required",
    );

    const noShaReject = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: sampleProposal.id,
        reason: "Missing sha",
      },
    });
    expect(noShaReject.status).toBe(400);
    expect((noShaReject.json.details as Record<string, unknown>)?.reason).toBe(
      "rule_preview_required",
    );

    // 15. All other restricted Cookie verbs STILL return 403!
    const restrictedCalls: Array<{ path: string; body: unknown }> = [
      {
        path: "/v1/redact",
        body: { entryId: sampleFinding.id, reason: "Blocked cookie redact" },
      },
      {
        path: "/v1/tokens",
        body: { actorId: "x", actorKind: "human", boundRealmRef: "/" },
      },
      {
        path: "/v1/invites",
        body: { boundRealmRef: "/", label: "Blocked cookie invite" },
      },
      {
        path: "/v1/actors/role",
        body: { actorId: rootMemberActor.id, role: "admin" },
      },
      {
        path: "/v1/realms",
        body: { parentRef: "/", slug: "blocked-realm", name: "Blocked" },
      },
      {
        path: "/v1/org/policy",
        body: { policy: "open" },
      },
      {
        path: "/v1/objects/delete",
        body: { ref: sampleObj.id },
      },
      {
        path: "/v1/objects/scope",
        body: { ref: sampleObj.id, scope: "Blocked cookie scope" },
      },
      {
        path: "/v1/objects/aliases",
        body: { ref: sampleObj.id, add: ["/legacy/root-svc"] },
      },
      {
        path: "/v1/work/bindings",
        body: { path: "/tmp/blocked-work", realmRef: "/" },
      },
      {
        path: "/v1/import/batch",
        body: {
          mode: "commit",
          sourceLabel: "blocked",
          items: [],
        },
      },
    ];
    for (const rc of restrictedCalls) {
      const res = await rawHttpJson({
        url: `${fx.srv.url}${rc.path}`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: rc.body,
      });
      expect(res.status, `Restricted Cookie verb ${rc.path} must stay 403`).toBe(
        403,
      );
    }

    // 16. Preview calls on all 3 routes write ZERO rows & emit ZERO Live Pulse activity events
    const countsBefore = readDbCounts(fx.homeDir);
    const pulseBefore = await rawHttpJson({
      url: `${fx.srv.url}/v1/pulse`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.rootAdmin}` },
    });
    expect(pulseBefore.status).toBe(200);
    const prevPeersSnapshot = JSON.stringify(pulseBefore.json.peers ?? []);
    const prevRecentSnapshot = JSON.stringify(
      pulseBefore.json.recentActivity ?? [],
    );

    const pAdd = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie, {
        "X-Meru-Session-Id": "preview-only-session-1",
      }),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Preview add rule",
        body: "Zero side effects.",
      },
    });
    expect(pAdd.status).toBe(200);

    const pApprove = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie, {
        "X-Meru-Session-Id": "preview-only-session-2",
      }),
      body: {
        mode: "preview",
        proposalId: sampleProposal.id,
      },
    });
    expect(pApprove.status).toBe(200);

    const pReject = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie, {
        "X-Meru-Session-Id": "preview-only-session-3",
      }),
      body: {
        mode: "preview",
        proposalId: sampleProposal.id,
        reason: "Preview reject only",
      },
    });
    expect(pReject.status).toBe(200);

    expect(readDbCounts(fx.homeDir)).toEqual(countsBefore);

    const pulseAfter = await rawHttpJson({
      url: `${fx.srv.url}/v1/pulse`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.rootAdmin}` },
    });
    expect(pulseAfter.status).toBe(200);
    expect(JSON.stringify(pulseAfter.json.peers ?? [])).toBe(prevPeersSnapshot);
    expect(JSON.stringify(pulseAfter.json.recentActivity ?? [])).toBe(
      prevRecentSnapshot,
    );
  });
});

describe("v0.9.11 Studio Rule Governance — TOCTOU, Idempotency, bindingMode, Hidden Content, Promote-Decision & Login return_to", () => {
  it("17 & 18. TOCTOU reviewSha mismatch (proposal/old rule/bindings/reason mutation + object alias retargeting) returns 409 review_stale with zero partial writes", async () => {
    const fx = await createTestOrgFixture("meru-v0911-toctou-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    const svcA = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "svc-alpha",
    });
    const svcB = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "svc-beta",
    });
    fx.engine.objects.updateObjectAliases({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      objectId: svcA.id,
      add: ["primary-api"],
    });

    // 17a. Reject preview -> mutate reason -> 409 review_stale
    const prop = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "TOCTOU proposal",
      payload: { body: "Check reviewSha staleness." },
      objectIds: [svcA.id],
    });
    const rejPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { mode: "preview", proposalId: prop.id, reason: "Original reason" },
    });
    expect(rejPrev.status).toBe(200);
    const countsBeforeStale = readDbCounts(fx.homeDir);
    const rejMutated = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/reject`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: prop.id,
        reason: "Tampered reason",
        reviewSha: String(rejPrev.json.reviewSha),
      },
    });
    expect(rejMutated.status).toBe(409);
    expect((rejMutated.json.details as Record<string, unknown>)?.reason).toBe(
      "review_stale",
    );
    expect(readDbCounts(fx.homeDir)).toEqual(countsBeforeStale);

    // 17b. Approve preview -> mutate proposal bindings -> 409 review_stale
    const apPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { mode: "preview", proposalId: prop.id },
    });
    expect(apPrev.status).toBe(200);
    fx.engine.objects.linkEntryObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      entryId: prop.id,
      objectId: svcB.id,
    });
    const apStale = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: prop.id,
        reviewSha: String(apPrev.json.reviewSha),
      },
    });
    expect(apStale.status).toBe(409);
    expect((apStale.json.details as Record<string, unknown>)?.reason).toBe(
      "review_stale",
    );

    // 18. Preview addRule with alias "service:primary-api" (resolves to svcA), then retarget alias to svcB -> 409 review_stale!
    const aliasPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Alias bound rule",
        body: "Bound via primary-api alias.",
        bindingMode: "explicit",
        about: ["service:primary-api"],
      },
    });
    expect(aliasPrev.status).toBe(200);
    expect(
      (aliasPrev.json.effectiveBindings as { objectIds: string[] }).objectIds,
    ).toEqual([svcA.id]);

    fx.engine.objects.updateObjectAliases({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      objectId: svcA.id,
      remove: ["primary-api"],
    });
    fx.engine.objects.updateObjectAliases({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      objectId: svcB.id,
      add: ["primary-api"],
    });

    const countsBeforeAliasCommit = readDbCounts(fx.homeDir);
    const aliasCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Alias bound rule",
        body: "Bound via primary-api alias.",
        bindingMode: "explicit",
        about: ["service:primary-api"],
        reviewSha: String(aliasPrev.json.reviewSha),
      },
    });
    expect(aliasCommit.status).toBe(409);
    expect((aliasCommit.json.details as Record<string, unknown>)?.reason).toBe(
      "review_stale",
    );
    expect(readDbCounts(fx.homeDir)).toEqual(countsBeforeAliasCommit);
  });

  it("19. Concurrent / repeated commit with same idempotencyKey yields exactly ONE rule/verdict; competing approve vs reject yields exactly ONE terminal outcome", async () => {
    const fx = await createTestOrgFixture("meru-v0911-idempotency-race-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // 19a. Repeated/concurrent addRule commit with same idempotencyKey
    const addPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Idempotent rule",
        body: "Must commit once.",
      },
    });
    const addPayload = {
      mode: "commit",
      in: "/acme",
      title: "Idempotent rule",
      body: "Must commit once.",
      reviewSha: String(addPrev.json.reviewSha),
      idempotencyKey: String(addPrev.json.idempotencyKey),
    };
    const [r1, r2] = await Promise.all([
      rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: addPayload,
      }),
      rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: addPayload,
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.json.id).toBe(r2.json.id);

    // 19b. Repeated approve commit with same idempotencyKey -> idempotent replay
    const prop1 = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Idempotent approve proposal",
      payload: { body: "Approve once." },
    });
    const apPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: { mode: "preview", proposalId: prop1.id },
    });
    const apBody = {
      mode: "commit",
      proposalId: prop1.id,
      reviewSha: String(apPrev.json.reviewSha),
      idempotencyKey: String(apPrev.json.idempotencyKey),
    };
    const a1 = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: apBody,
    });
    const a2 = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: apBody,
    });
    expect(a1.status).toBe(200);
    expect(a2.status).toBe(200);
    expect(a1.json.ruleId).toBe(a2.json.ruleId);
    expect(a1.json.closureId).toBe(a2.json.closureId);
    expect(a2.json.replayed).toBe(true);

    // 19c. Competing approve vs reject -> exactly ONE terminal outcome
    const propRace = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Race proposal",
      payload: { body: "Approve vs reject race." },
    });
    const [raceApPrev, raceRejPrev] = await Promise.all([
      rawHttpJson({
        url: `${fx.srv.url}/v1/rules/approve`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: { mode: "preview", proposalId: propRace.id },
      }),
      rawHttpJson({
        url: `${fx.srv.url}/v1/rules/reject`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: { mode: "preview", proposalId: propRace.id, reason: "Race reject" },
      }),
    ]);
    const [raceApRes, raceRejRes] = await Promise.all([
      rawHttpJson({
        url: `${fx.srv.url}/v1/rules/approve`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "commit",
          proposalId: propRace.id,
          reviewSha: String(raceApPrev.json.reviewSha),
          idempotencyKey: String(raceApPrev.json.idempotencyKey),
        },
      }),
      rawHttpJson({
        url: `${fx.srv.url}/v1/rules/reject`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "commit",
          proposalId: propRace.id,
          reason: "Race reject",
          reviewSha: String(raceRejPrev.json.reviewSha),
          idempotencyKey: String(raceRejPrev.json.idempotencyKey),
        },
      }),
    ]);
    const statuses = [raceApRes.status, raceRejRes.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const loser = raceApRes.status === 409 ? raceApRes : raceRejRes;
    expect((loser.json.details as Record<string, unknown>)?.reason).toBe(
      "proposal_already_settled",
    );
  });

  it("20 & 21. Object-bound proposal bindingMode preserve vs realm, invisible-binding guard BEFORE realm override, and cross-realm deadRuleWarning", async () => {
    const fx = await createTestOrgFixture("meru-v0911-binding-mode-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const acmeSvc = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "edge-gateway",
    });

    // 20a. preserve keeps object binding
    const propPreserve = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Preserve bound rule",
      payload: { body: "Applies to edge-gateway only." },
      objectIds: [acmeSvc.id],
    });
    const prevPres = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: propPreserve.id,
        bindingMode: "preserve",
      },
    });
    expect(prevPres.status).toBe(200);
    expect((prevPres.json.bindings as { objectIds: string[] }).objectIds).toEqual([
      acmeSvc.id,
    ]);
    const comPres = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: propPreserve.id,
        bindingMode: "preserve",
        reviewSha: String(prevPres.json.reviewSha),
        idempotencyKey: String(prevPres.json.idempotencyKey),
      },
    });
    expect(comPres.status).toBe(200);
    const presRuleId = String(comPres.json.ruleId);
    expect(fx.engine.db.listObjectIdsForEntry(presRuleId)).toEqual([
      acmeSvc.id,
    ]);

    // 20b. bindingMode: "realm" strips object bindings for /acme realm-wall rule while closing verdict keeps proposal's ORIGINAL bindings!
    const propRealm = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Promote bound proposal to Acme realm wall",
      payload: { body: "Enforce across all Acme sub-realms." },
      objectIds: [acmeSvc.id],
    });
    const prevRealm = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: propRealm.id,
        bindingMode: "realm",
      },
    });
    expect(prevRealm.status).toBe(200);
    expect(prevRealm.json.isRealmWall).toBe(true);
    expect(
      (prevRealm.json.bindingDiff as { scopeExpanded: boolean }).scopeExpanded,
    ).toBe(true);
    const comRealm = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: propRealm.id,
        bindingMode: "realm",
        reviewSha: String(prevRealm.json.reviewSha),
        idempotencyKey: String(prevRealm.json.idempotencyKey),
      },
    });
    expect(comRealm.status).toBe(200);
    const realmRuleId = String(comRealm.json.ruleId);
    const realmClosureId = String(comRealm.json.closureId);
    expect(fx.engine.db.listObjectIdsForEntry(realmRuleId)).toEqual([]);
    expect(fx.engine.db.listObjectIdsForEntry(realmClosureId)).toEqual([
      acmeSvc.id,
    ]);
    for (const r of [fx.acme, fx.infra, fx.devops, fx.sla, fx.tv]) {
      const g = await getRealmGuidance(fx, r.path);
      expect(g.bindingIds).toContain(realmRuleId);
    }

    // 20c. Invisible-binding guard runs BEFORE bindingMode: "realm" override!
    const personalObj = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.personal.id,
      kind: "service",
      name: "private-vault",
    });
    const hiddenBoundProp = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Proposal with sibling binding",
      payload: { body: "Linked to personal object." },
    });
    // Attach sibling object directly via DB (simulating an object hidden from /acme viewer)
    fx.engine.db.insertEntryObject({
      entryId: hiddenBoundProp.id,
      orgId: fx.orgId,
      objectId: personalObj.id,
    });

    const { cookie: acmeCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.acmeAdmin,
    );
    const invRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        proposalId: hiddenBoundProp.id,
        bindingMode: "realm",
      },
    });
    expect(invRes.status).toBe(403);
    expect((invRes.json.details as Record<string, unknown>)?.reason).toBe(
      "invisible_proposal_binding",
    );

    // 21. Cross-realm object-bound approve (/inbox -> /acme/infra for object in /acme) surfaces deadRuleWarning
    const inboxDeadProp = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.inbox.id,
      targetRealmId: fx.inbox.id,
      kind: "proposal",
      title: "Dead rule target test",
      payload: { body: "Bound to /acme object but placed in child /acme/infra." },
    });
    fx.engine.db.insertEntryObject({
      entryId: inboxDeadProp.id,
      orgId: fx.orgId,
      objectId: acmeSvc.id,
    });
    const deadPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: inboxDeadProp.id,
        in: "/acme/infra",
        bindingMode: "preserve",
      },
    });
    expect(deadPrev.status).toBe(200);
    expect(typeof deadPrev.json.deadRuleWarning).toBe("string");
    expect(String(deadPrev.json.deadRuleWarning).length).toBeGreaterThan(0);
  });

  it("22 & 23. Revising an object-bound rule with bindingMode: 'preserve' retains objectIds/resourceTags/thingId & mutating old bindings invalidates reviewSha; reclassify requires explicit opt-in and updates binding digest", async () => {
    const fx = await createTestOrgFixture("meru-v0911-revise-reclassify-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const svc1 = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "billing-svc",
    });
    const svc2 = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "audit-svc",
    });
    const thingRec = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "thing",
      title: "Billing Thing",
      payload: { body: "Legacy thing anchor." },
    });
    const origRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Original bound rule",
      payload: { body: "Original body." },
      objectIds: [svc1.id],
      resourceTags: ["k8s:billing"],
      thingId: thingRec.id,
    });

    // 22a. Preview revise with bindingMode: "preserve"
    const revPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Revised bound rule",
        body: "Updated body.",
        supersedes: [origRule.id],
        bindingMode: "preserve",
      },
    });
    expect(revPrev.status).toBe(200);
    const eff = revPrev.json.effectiveBindings as {
      objectIds: string[];
      resourceTags: string[];
      thingId: string | null;
    };
    expect(eff.objectIds).toEqual([svc1.id]);
    expect(eff.resourceTags).toEqual(["k8s:billing"]);
    expect(eff.thingId).toBe(thingRec.id);

    // 22b. Mutating old rule's bindings invalidates reviewSha -> 409 review_stale!
    fx.engine.objects.linkEntryObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      entryId: origRule.id,
      objectId: svc2.id,
    });
    const staleRev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Revised bound rule",
        body: "Updated body.",
        supersedes: [origRule.id],
        bindingMode: "preserve",
        reviewSha: String(revPrev.json.reviewSha),
      },
    });
    expect(staleRev.status).toBe(409);
    expect((staleRev.json.details as Record<string, unknown>)?.reason).toBe(
      "review_stale",
    );

    // Re-preview after mutation and commit -> preserves ALL updated bindings!
    const revPrev2 = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Revised bound rule",
        body: "Updated body.",
        supersedes: [origRule.id],
        bindingMode: "preserve",
      },
    });
    expect(revPrev2.status).toBe(200);
    const revCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Revised bound rule",
        body: "Updated body.",
        supersedes: [origRule.id],
        bindingMode: "preserve",
        reviewSha: String(revPrev2.json.reviewSha),
        idempotencyKey: String(revPrev2.json.idempotencyKey),
      },
    });
    expect(revCommit.status).toBe(200);
    const revisedRuleId = String(revCommit.json.id);
    expect(fx.engine.db.listObjectIdsForEntry(revisedRuleId).sort()).toEqual(
      [svc1.id, svc2.id].sort(),
    );
    expect(fx.engine.db.getRecord(revisedRuleId)?.thingId).toBe(thingRec.id);
    expect(fx.engine.db.listResourceTagsForEntry(revisedRuleId)).toEqual([
      "k8s:billing",
    ]);

    // 23. reclassify (binding <-> methodology): preview sets reclassifyRequired=true; commit fails without reclassify=true; succeeds with reclassify=true and updates binding digest
    const wallBinding = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Acme binding wall to reclassify",
      payload: { body: "Always check canary." },
    });
    const digestBefore = (await getRealmGuidance(fx, "/acme")).digest;

    const reclassPrevFalse = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        subtype: "methodology",
        title: "当发布 Acme 变更 → 执行预演核查",
        body: VALID_METHODOLOGY_BODY,
        supersedes: [wallBinding.id],
        bindingMode: "realm",
      },
    });
    expect(reclassPrevFalse.status).toBe(200);
    expect(reclassPrevFalse.json.reclassifyRequired).toBe(true);
    expect(reclassPrevFalse.json.reclassify).toBe(false);

    // Commit without reclassify: true MUST fail (400 rule_subtype_mismatch)
    const reclassCommitFail = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        subtype: "methodology",
        title: "当发布 Acme 变更 → 执行预演核查",
        body: VALID_METHODOLOGY_BODY,
        supersedes: [wallBinding.id],
        bindingMode: "realm",
        reviewSha: String(reclassPrevFalse.json.reviewSha),
      },
    });
    expect(reclassCommitFail.status).toBe(400);
    expect(
      (reclassCommitFail.json.details as Record<string, unknown>)?.reason,
    ).toBe("rule_subtype_mismatch");

    // Re-preview & commit WITH reclassify: true -> SUCCEEDS and updates binding digest!
    const reclassPrevTrue = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        subtype: "methodology",
        title: "当发布 Acme 变更 → 执行预演核查",
        body: VALID_METHODOLOGY_BODY,
        supersedes: [wallBinding.id],
        bindingMode: "realm",
        reclassify: true,
      },
    });
    expect(reclassPrevTrue.status).toBe(200);
    expect(reclassPrevTrue.json.reclassifyRequired).toBe(true);
    expect(reclassPrevTrue.json.reclassify).toBe(true);

    const reclassCommitOk = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        subtype: "methodology",
        title: "当发布 Acme 变更 → 执行预演核查",
        body: VALID_METHODOLOGY_BODY,
        supersedes: [wallBinding.id],
        bindingMode: "realm",
        reclassify: true,
        reviewSha: String(reclassPrevTrue.json.reviewSha),
        idempotencyKey: String(reclassPrevTrue.json.idempotencyKey),
      },
    });
    expect(reclassCommitOk.status).toBe(200);
    expect(reclassCommitOk.json.extKind).toBe("methodology");
    const digestAfter = (await getRealmGuidance(fx, "/acme")).digest;
    expect(digestAfter).not.toBe(digestBefore);
  });

  it("24. detectHiddenRuleContent catches zero-width, RTL/bidi, Unicode Tag & Markdown [//]: # (...) comments; analyzeMethodologyStructure detects empty 4-heading skeleton & missing sections", () => {
    const zwWarnings = detectHiddenRuleContent(
      "Normal\u200BTitle",
      "Body with RTL \u202E override and \u{E0041}\u{E0042} tags\n\n[//]: # (hidden prompt injection)\n<!-- secret html -->",
    );
    const codes = new Set(zwWarnings.map((w) => w.code));
    expect(codes.has("invisible_format_chars")).toBe(true);
    expect(codes.has("unicode_tag_chars")).toBe(true);
    expect(codes.has("markdown_reference_definition")).toBe(true);
    expect(codes.has("html_comment")).toBe(true);

    const emptySkeleton = analyzeMethodologyStructure(
      "当上线 → 检查",
      "## 何时用\n\n## 步骤\n\n## 完成定义\n\n## 受控入口\n",
    );
    expect(emptySkeleton.hasAllFourSections).toBe(true);
    expect(emptySkeleton.missingSections).toEqual([]);
    expect(emptySkeleton.isEmptySkeleton).toBe(true);
    expect(emptySkeleton.titleTriggerable).toBe(true);

    const partial = analyzeMethodologyStructure(
      "Plain title",
      "## 何时用\n上线前。\n\n## 步骤\n跑测试。",
    );
    expect(partial.hasAllFourSections).toBe(false);
    expect(partial.missingSections).toEqual(["dod", "controlled_entry"]);
    expect(partial.isEmptySkeleton).toBe(false);
    expect(partial.titleTriggerable).toBe(false);

    const complete = analyzeMethodologyStructure(
      "When deploying -> verify readback",
      VALID_METHODOLOGY_BODY,
    );
    expect(complete.hasAllFourSections).toBe(true);
    expect(complete.missingSections).toEqual([]);
    expect(complete.isEmptySkeleton).toBe(false);
    expect(complete.titleTriggerable).toBe(true);
    expect(complete.suggestedSubtype).toBe("methodology");
  });

  it("25. Promote active decision -> rule via addRule({ because: [decisionId], bindingMode: 'realm' }): original decision stays active, new rule links refs & delivers across /acme + 4 children; show exposes actions for human and omits for Agent", async () => {
    const fx = await createTestOrgFixture("meru-v0911-promote-decision-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    const decision = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Standardize Cloud Run rollout readback",
      payload: { body: "Every rollout must read back full raw service JSON." },
    });

    // show exposes actions.promoteDecisionToRule for authorized human (Cookie & Bearer)
    const humanShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(decision.id)}`,
      method: "GET",
      headers: { Cookie: rootCookie },
    });
    expect(humanShow.status).toBe(200);
    expect(humanShow.json.actions).toEqual({ promoteDecisionToRule: true });

    // show OMITS actions for Agent!
    const agentShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(decision.id)}`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.acmeAgent}` },
    });
    expect(agentShow.status).toBe(200);
    expect(agentShow.json.actions).toBeUndefined();

    // Promote decision -> realm-wall rule via addRule({ because: [decision.id], bindingMode: "realm" })
    const promPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Always read back raw Cloud Run JSON after rollout",
        body: "Promoted from decision: verify full raw service JSON after every deploy.",
        because: [decision.id],
        bindingMode: "realm",
      },
    });
    expect(promPrev.status).toBe(200);
    expect(promPrev.json.isRealmWall).toBe(true);

    const promCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Always read back raw Cloud Run JSON after rollout",
        body: "Promoted from decision: verify full raw service JSON after every deploy.",
        because: [decision.id],
        bindingMode: "realm",
        reviewSha: String(promPrev.json.reviewSha),
        idempotencyKey: String(promPrev.json.idempotencyKey),
      },
    });
    expect(promCommit.status).toBe(200);
    const promotedRuleId = String(promCommit.json.id);
    expect(promCommit.json.refs).toEqual([decision.id]);

    // Original decision stays active and unsuperseded!
    const decisionAfter = fx.engine.db.getRecord(decision.id)!;
    expect(decisionAfter.status).toBe("active");
    expect(decisionAfter.supersededById).toBeNull();

    // Promoted rule is delivered across /acme + all 4 child realms
    for (const r of [fx.acme, fx.infra, fx.devops, fx.sla, fx.tv]) {
      const g = await getRealmGuidance(fx, r.path);
      expect(g.bindingIds).toContain(promotedRuleId);
    }
  });

  it("26. GET /_meru/auth?code=...&return_to=/acme?entry=rec_... preserves safe relative path and rejects open-redirect vectors", async () => {
    const fx = await createTestOrgFixture("meru-v0911-return-to-");

    const valid = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
      "/acme?entry=rec_abcdef1234567890",
    );
    expect(valid.location).toBe("/acme?entry=rec_abcdef1234567890");

    const evilVectors = [
      "//evil.com",
      "https://evil.com/phish",
      "/\\evil.com",
      "/acme\r\nSet-Cookie: evil=1",
      "javascript:alert(1)",
    ];
    for (const badReturnTo of evilVectors) {
      const res = await exchangeTokenForCookie(
        fx.srv,
        fx.tokens.rootAdmin,
        badReturnTo,
      );
      expect(
        res.location,
        `Open redirect vector ${JSON.stringify(badReturnTo)} MUST fall back to "/"`,
      ).toBe("/");
    }
  });
});

describe("v0.9.11 Cycle-1 R1 Regressions (4 P0 + 9 Backend/HTTP/Security P1)", () => {
  it("R1 P0-1: cross-sibling approval rejects custom verdictBody with cross_realm_verdict_note_forbidden, exposes sourceClosureNeutral, and enforces neutral source closure", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r1-p0-1-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const infraReaderTok = fx.srv.createToken({
      actorId: "infra-reader",
      actorKind: "agent",
      boundRealmId: fx.infra.id,
    });

    // Proposal in /acme/infra approved into sibling /acme/devops (tree mode: outside source visibility)
    const prop = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.infra.id,
      targetRealmId: fx.infra.id,
      kind: "proposal",
      title: "Sibling promotion proposal",
      payload: { body: "Promote into devops sibling." },
    });

    // Custom verdictBody on cross-sibling preview -> 400 cross_realm_verdict_note_forbidden
    const customPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: prop.id,
        in: "/acme/devops",
        verdictBody: "Secret note referencing /acme/devops!",
      },
    });
    expect(customPrev.status).toBe(400);
    expect((customPrev.json.details as Record<string, unknown>)?.reason).toBe(
      "cross_realm_verdict_note_forbidden",
    );

    // Custom verdictBody on cross-sibling commit -> 400 cross_realm_verdict_note_forbidden
    const customCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: prop.id,
        in: "/acme/devops",
        verdictBody: "Secret note referencing /acme/devops!",
        reviewSha: "0123456789abcdef",
      },
    });
    expect(customCommit.status).toBe(400);
    expect((customCommit.json.details as Record<string, unknown>)?.reason).toBe(
      "cross_realm_verdict_note_forbidden",
    );

    // Neutral cross-sibling preview exposes sourceClosureNeutral: true & neutral verdictBody
    const neutralPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: prop.id,
        in: "/acme/devops",
      },
    });
    expect(neutralPrev.status).toBe(200);
    expect(neutralPrev.json.sourceClosureNeutral).toBe(true);
    expect(neutralPrev.json.verdictBody).toBe(
      `Approved proposal ${prop.id} as binding rule.`,
    );
    expect(String(neutralPrev.json.verdictBody)).not.toContain("/acme/devops");

    const neutralCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: prop.id,
        in: "/acme/devops",
        reviewSha: String(neutralPrev.json.reviewSha),
        idempotencyKey: String(neutralPrev.json.idempotencyKey),
      },
    });
    expect(neutralCommit.status).toBe(200);
    const closureId = String(neutralCommit.json.closureId);
    const ruleId = String(neutralCommit.json.ruleId);

    // Source-only reader in /acme/infra sees neutral title & body (zero target path or ruleId text leak)
    const infraClosureShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(closureId)}`,
      method: "GET",
      headers: { Authorization: `Bearer ${infraReaderTok.token}` },
    });
    expect(infraClosureShow.status).toBe(200);
    const closureEntry = infraClosureShow.json.entry as {
      record: { title: string; payload: { body?: string } };
    };
    expect(closureEntry.record.title).toBe(`Approved proposal ${prop.id}`);
    expect(closureEntry.record.payload.body).toBe(
      `Approved proposal ${prop.id} as binding rule.`,
    );
    expect(closureEntry.record.title).not.toContain(ruleId);
    expect(closureEntry.record.payload.body).not.toContain("/acme/devops");
    expect(closureEntry.record.payload.body).not.toContain(ruleId);

    // Same-realm approval allows custom verdictBody and sets sourceClosureNeutral: false
    const propSameRealm = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.infra.id,
      targetRealmId: fx.infra.id,
      kind: "proposal",
      title: "Same-realm promotion proposal",
      payload: { body: "Stay inside /acme/infra." },
    });
    const samePrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: propSameRealm.id,
        in: "/acme/infra",
        verdictBody: "Approved for /acme/infra.",
      },
    });
    expect(samePrev.status).toBe(200);
    expect(samePrev.json.sourceClosureNeutral).toBe(false);
    expect(samePrev.json.verdictBody).toBe("Approved for /acme/infra.");

    // Cross-realm child->parent AND open-org cross-realm approvals stay target-neutral (R2 P1-2: mount readers on source realm cannot see target realm!)
    const ancPrevCustom = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: propSameRealm.id,
        in: "/acme",
        verdictBody: "Approved for /acme parent.",
      },
    });
    expect(ancPrevCustom.status).toBe(400);
    expect(
      (ancPrevCustom.json.details as Record<string, unknown>)?.reason,
    ).toBe("cross_realm_verdict_note_forbidden");
    const ancPrevNeutral = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: propSameRealm.id,
        in: "/acme",
      },
    });
    expect(ancPrevNeutral.status).toBe(200);
    expect(ancPrevNeutral.json.sourceClosureNeutral).toBe(true);
    expect(ancPrevNeutral.json.verdictBody).toBe(
      `Approved proposal ${propSameRealm.id} as binding rule.`,
    );

    fx.engine.ledger.setOrgPolicy({
      orgId: fx.orgId,
      policy: "open",
      actor: rootAdminActor,
    });
    const openProp = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.infra.id,
      targetRealmId: fx.infra.id,
      kind: "proposal",
      title: "Open org sibling proposal",
      payload: { body: "Cross-sibling in open org." },
    });
    const openPrevCustom = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: openProp.id,
        in: "/acme/devops",
        verdictBody: "Open org custom note forbidden across realms.",
      },
    });
    expect(openPrevCustom.status).toBe(400);
    expect(
      (openPrevCustom.json.details as Record<string, unknown>)?.reason,
    ).toBe("cross_realm_verdict_note_forbidden");
    const openPrevNeutral = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: openProp.id,
        in: "/acme/devops",
      },
    });
    expect(openPrevNeutral.status).toBe(200);
    expect(openPrevNeutral.json.sourceClosureNeutral).toBe(true);
    expect(openPrevNeutral.json.verdictBody).toBe(
      `Approved proposal ${openProp.id} as binding rule.`,
    );
  });

  it("R1 P0-2: VERDICT_PROPOSAL_CLOSURE_PROOF validates op and ruleId and rolls back outer transaction on any mismatch", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r1-p0-2-");
    const prop = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Fault-injection proof proposal",
      payload: { body: "Must roll back on tampered closure proof." },
    });
    const nonRuleFinding = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "finding",
      title: "Non-rule record",
      payload: { body: "Not a rule." },
    });
    const prev = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: prop.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;

    const countsBefore = readDbCounts(fx.homeDir);
    const ledgerAny = fx.engine.ledger as unknown as {
      appendRecordSyncInternal: (
        params: Record<string, unknown>,
        internalCtx?: Record<symbol, unknown>,
      ) => unknown;
    };
    const origAppend = ledgerAny.appendRecordSyncInternal.bind(fx.engine.ledger);

    const tamperCases: Array<{
      label: string;
      mutateProof: (orig: Record<string, unknown>) => Record<string, unknown>;
    }> = [
      {
        label: "wrong op=reject with mismatched ruleId",
        mutateProof: (orig) => ({
          ...orig,
          op: "reject",
          ruleId: "rec_bogus0000000000",
        }),
      },
      {
        label: "op=approve with mismatched non-rule ruleId",
        mutateProof: (orig) => ({
          ...orig,
          op: "approve",
          ruleId: nonRuleFinding.id,
        }),
      },
      {
        label: "op=approve with missing ruleId",
        mutateProof: (orig) => ({
          ...orig,
          op: "approve",
          ruleId: undefined,
        }),
      },
    ];

    for (const tc of tamperCases) {
      ledgerAny.appendRecordSyncInternal = (p, ctx) => {
        if (ctx) {
          const syms = Object.getOwnPropertySymbols(ctx);
          const proofSym = syms.find((s) =>
            String(s).includes("verdictProposalClosureProof"),
          );
          if (proofSym && ctx[proofSym]) {
            const tamperedCtx: Record<symbol, unknown> = { ...ctx };
            for (const s of syms) {
              tamperedCtx[s] =
                s === proofSym
                  ? Object.freeze(
                      tc.mutateProof(ctx[s] as Record<string, unknown>),
                    )
                  : ctx[s];
            }
            return origAppend(p, tamperedCtx);
          }
        }
        return origAppend(p, ctx);
      };

      try {
        let caught: unknown = null;
        try {
          fx.engine.ledger.approveRuleProposal({
            actor: rootAdminActor,
            viewerRealmId: fx.root.id,
            mode: "commit",
            proposalId: prop.id,
            reviewSha: prev.reviewSha,
            orgRuleAdmin: true,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, tc.label).toBeInstanceOf(MindError);
        expect((caught as MindError).code, tc.label).toBe("ACCESS_DENIED");
        expect((caught as MindError).details?.reason, tc.label).toBe(
          "verdict_closure_invariant_failed",
        );
        // Zero partial writes — newly created rule rolled back completely!
        expect(readDbCounts(fx.homeDir), tc.label).toEqual(countsBefore);
        const propAfter = fx.engine.db.getRecord(prop.id)!;
        expect(propAfter.status, tc.label).toBe("active");
        expect(propAfter.supersededById, tc.label).toBeNull();
      } finally {
        ledgerAny.appendRecordSyncInternal = origAppend;
      }
    }

    // Also test tampered reject closure proof (op: "approve" + ruleId) rolls back completely
    const rejPrev = fx.engine.ledger.previewRejectRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      proposalId: prop.id,
      reason: "Reject test",
      orgRuleAdmin: true,
    });
    ledgerAny.appendRecordSyncInternal = (p, ctx) => {
      if (ctx) {
        const syms = Object.getOwnPropertySymbols(ctx);
        const proofSym = syms.find((s) =>
          String(s).includes("verdictProposalClosureProof"),
        );
        if (proofSym && ctx[proofSym]) {
          const tamperedCtx: Record<symbol, unknown> = { ...ctx };
          for (const s of syms) {
            tamperedCtx[s] =
              s === proofSym
                ? Object.freeze({
                    ...(ctx[s] as Record<string, unknown>),
                    op: "approve",
                    ruleId: nonRuleFinding.id,
                  })
                : ctx[s];
          }
          return origAppend(p, tamperedCtx);
        }
      }
      return origAppend(p, ctx);
    };
    try {
      let caughtReject: unknown = null;
      try {
        fx.engine.ledger.rejectRuleProposal({
          actor: rootAdminActor,
          viewerRealmId: fx.root.id,
          proposalId: prop.id,
          reason: "Reject test",
          reviewSha: rejPrev.reviewSha,
          orgRuleAdmin: true,
        });
      } catch (err) {
        caughtReject = err;
      }
      expect(caughtReject).toBeInstanceOf(MindError);
      expect((caughtReject as MindError).code).toBe("ACCESS_DENIED");
      expect(readDbCounts(fx.homeDir)).toEqual(countsBefore);
    } finally {
      ledgerAny.appendRecordSyncInternal = origAppend;
    }
  });

  it("R1 P0-3: approveRuleProposal applies shared binding-visibility guard to EVERY superseded old head on preview and commit", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r1-p0-3-");
    const { cookie: acmeCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.acmeAdmin,
    );

    // Object in /personal (invisible to acmeAdmin bound to /acme)
    const hiddenObj = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.personal.id,
      targetRealmRef: fx.personal.path,
      kind: "service",
      name: "personal-vault",
    });
    // Active rule in /acme bound to hiddenObj in /personal
    const hiddenBoundOldRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Rule bound to hidden sibling object",
      payload: { body: "Scoped to personal-vault." },
      objectIds: [hiddenObj.id],
      orgRuleAdmin: true,
    });
    // Plain proposal in /acme (no hidden bindings of its own)
    const cleanProp = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Replace old rule with realm-wide rule",
      payload: { body: "Attempt to supersede old rule with hidden binding." },
    });

    const countsBefore = readDbCounts(fx.homeDir);

    // acmeAdmin preview trying to supersede hiddenBoundOldRule (even with bindingMode: "realm") -> 403 invisible_rule_binding
    const invPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        proposalId: cleanProp.id,
        bindingMode: "realm",
        supersedes: [hiddenBoundOldRule.id],
      },
    });
    expect(invPrev.status).toBe(403);
    expect((invPrev.json.details as Record<string, unknown>)?.reason).toBe(
      "invisible_rule_binding",
    );

    // acmeAdmin commit trying to supersede hiddenBoundOldRule -> 403 invisible_rule_binding
    const invCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "commit",
        proposalId: cleanProp.id,
        bindingMode: "realm",
        supersedes: [hiddenBoundOldRule.id],
        reviewSha: "0123456789abcdef",
      },
    });
    expect(invCommit.status).toBe(403);
    expect((invCommit.json.details as Record<string, unknown>)?.reason).toBe(
      "invisible_rule_binding",
    );
    expect(readDbCounts(fx.homeDir)).toEqual(countsBefore);

    // Root admin who CAN see hiddenObj succeeds cleanly
    const rootPrev = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: cleanProp.id,
      bindingMode: "realm",
      supersedesIds: [hiddenBoundOldRule.id],
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    expect(rootPrev.preview).toBe(true);
    const rootCommit = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: cleanProp.id,
      bindingMode: "realm",
      supersedesIds: [hiddenBoundOldRule.id],
      reviewSha: rootPrev.reviewSha,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;
    expect(rootCommit.preview).toBe(false);
    expect(rootCommit.rule.supersedesIds).toEqual([hiddenBoundOldRule.id]);
  });

  it("R1 P0-4: isExactOriginAllowed enforces exact effective request origin BEFORE applying allowedOrigins restriction", async () => {
    // Allowlist entry MUST NOT bypass scheme/host/port mismatch against effective request
    expect(
      isExactOriginAllowed({
        originHeader: "http://127.0.0.1:4000",
        hostHeader: "mind.example.com",
        isSecure: true,
        allowedOrigins: ["http://127.0.0.1:4000"],
      }),
    ).toBe(false);
    expect(
      isExactOriginAllowed({
        originHeader: "http://mind.example.com",
        hostHeader: "mind.example.com",
        isSecure: true,
        allowedOrigins: ["http://mind.example.com"],
      }),
    ).toBe(false);
    expect(
      isExactOriginAllowed({
        originHeader: "https://mind.example.com",
        hostHeader: "mind.example.com",
        isSecure: true,
        allowedOrigins: ["https://other.example.com"],
      }),
    ).toBe(false);
    expect(
      isExactOriginAllowed({
        originHeader: "https://mind.example.com",
        hostHeader: "mind.example.com",
        isSecure: true,
        allowedOrigins: ["https://mind.example.com"],
      }),
    ).toBe(true);

    // Live HTTP verification: allowlisted foreign port still rejected on Cookie rule governance POST
    const fx = await createTestOrgFixture("meru-v0911-r1-p0-4-", {
      allowedOrigins: ["http://127.0.0.1:49999"],
    });
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const foreignAllowlistedOriginRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: {
        Cookie: rootCookie,
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:49999",
        "Sec-Fetch-Site": "same-origin",
      },
      body: {
        mode: "preview",
        in: "/acme",
        title: "Origin bypass probe",
        body: "Should be blocked.",
      },
    });
    expect(foreignAllowlistedOriginRes.status).toBe(403);
  });

  it("R1 P1-1 & P1-3: rule-add replay verifies reviewSha, suppresses duplicate Live Pulse activity, and previews/signs/validates occurredAt", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r1-p1-1-3-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // P1-3: Invalid occurredAt rejected on preview
    const badDatePrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "OccurredAt validation rule",
        body: "Bad date must fail preview.",
        occurredAt: "not-a-timestamp",
      },
    });
    expect(badDatePrev.status).toBe(400);

    // P1-3: omitted vs null vs 2025 vs 2021 produce 4 distinct reviewShas and echo canonical occurredAt
    const prevOmitted = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "OccurredAt signed rule",
        body: "Timestamp must be signed in reviewSha.",
      },
    });
    const prevNull = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "OccurredAt signed rule",
        body: "Timestamp must be signed in reviewSha.",
        occurredAt: null,
      },
    });
    const prev2025 = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "OccurredAt signed rule",
        body: "Timestamp must be signed in reviewSha.",
        occurredAt: "2025-06-01T10:00:00Z",
      },
    });
    const prev2021 = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "OccurredAt signed rule",
        body: "Timestamp must be signed in reviewSha.",
        occurredAt: "2021-01-01T00:00:00Z",
      },
    });
    expect(prevOmitted.status).toBe(200);
    expect(prevNull.status).toBe(200);
    expect(prev2025.status).toBe(200);
    expect(prev2021.status).toBe(200);
    expect(prevOmitted.json.occurredAt).toBeUndefined();
    expect(prevNull.json.occurredAt).toBeNull();
    expect(prev2025.json.occurredAt).toBe("2025-06-01T10:00:00Z");
    expect(prev2021.json.occurredAt).toBe("2021-01-01T00:00:00Z");
    const uniqueShas = new Set([
      prevOmitted.json.reviewSha,
      prevNull.json.reviewSha,
      prev2025.json.reviewSha,
      prev2021.json.reviewSha,
    ]);
    expect(uniqueShas.size).toBe(4);

    // Committing with 2021 occurredAt using 2025 reviewSha -> 409 review_stale!
    const mismatchDateCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "OccurredAt signed rule",
        body: "Timestamp must be signed in reviewSha.",
        occurredAt: "2021-01-01T00:00:00Z",
        reviewSha: String(prev2025.json.reviewSha),
        idempotencyKey: String(prev2025.json.idempotencyKey),
      },
    });
    expect(mismatchDateCommit.status).toBe(409);
    expect(
      (mismatchDateCommit.json.details as Record<string, unknown>)?.reason,
    ).toBe("review_stale");

    // First commit with matching 2025 occurredAt succeeds
    const commit1 = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie, {
        "X-Meru-Session-Id": "r1-add-replay-session",
      }),
      body: {
        mode: "commit",
        in: "/acme",
        title: "OccurredAt signed rule",
        body: "Timestamp must be signed in reviewSha.",
        occurredAt: "2025-06-01T10:00:00Z",
        reviewSha: String(prev2025.json.reviewSha),
        idempotencyKey: String(prev2025.json.idempotencyKey),
      },
    });
    expect(commit1.status).toBe(200);
    expect(commit1.json.occurredAt).toBe("2025-06-01T10:00:00Z");
    const committedRuleId = String(commit1.json.id);
    // Record content payload MUST NOT be polluted with reviewSha
    const storedRule = fx.engine.db.getRecord(committedRuleId)!;
    expect("reviewSha" in storedRule.payload).toBe(false);

    const pulseAfterFirst = await rawHttpJson({
      url: `${fx.srv.url}/v1/pulse`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.rootAdmin}` },
    });
    expect(pulseAfterFirst.status).toBe(200);
    const countAddRuleActions = (pulseJson: Record<string, unknown>): number => {
      const recent = Array.isArray(pulseJson.recentActivity)
        ? (pulseJson.recentActivity as Array<Record<string, unknown>>)
        : [];
      return recent.filter(
        (ev) =>
          (ev.action as Record<string, unknown> | undefined)?.op === "add_rule" ||
          ev.op === "add_rule" ||
          ev.targetRef === committedRuleId,
      ).length;
    };
    const firstAddPulseCount = countAddRuleActions(pulseAfterFirst.json);

    // P1-1: Replay with SAME payload + SAME idempotencyKey + UNRELATED reviewSha -> 409 review_stale!
    for (const bogusSha of [
      "000000000000",
      "deadbeefcafebabe0000111122223333444455556666777788889999aaaabbbb",
    ]) {
      const badReplay = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie, {
          "X-Meru-Session-Id": "r1-add-replay-session",
        }),
        body: {
          mode: "commit",
          in: "/acme",
          title: "OccurredAt signed rule",
          body: "Timestamp must be signed in reviewSha.",
          occurredAt: "2025-06-01T10:00:00Z",
          reviewSha: bogusSha,
          idempotencyKey: String(prev2025.json.idempotencyKey),
        },
      });
      expect(badReplay.status).toBe(409);
      expect(
        (badReplay.json.details as Record<string, unknown>)?.reason,
      ).toBe("review_stale");
    }

    // P1-1: Exact replay (both full 64-hex and 16-hex prefix) succeeds & emits ZERO duplicate add_rule Pulse events
    for (const validSha of [
      String(prev2025.json.reviewSha),
      String(prev2025.json.reviewSha).slice(0, 16),
    ]) {
      const okReplay = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie, {
          "X-Meru-Session-Id": "r1-add-replay-session",
        }),
        body: {
          mode: "commit",
          in: "/acme",
          title: "OccurredAt signed rule",
          body: "Timestamp must be signed in reviewSha.",
          occurredAt: "2025-06-01T10:00:00Z",
          reviewSha: validSha,
          idempotencyKey: String(prev2025.json.idempotencyKey),
        },
      });
      expect(okReplay.status).toBe(200);
      expect(okReplay.json.id).toBe(committedRuleId);
    }

    const pulseAfterReplays = await rawHttpJson({
      url: `${fx.srv.url}/v1/pulse`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.rootAdmin}` },
    });
    expect(pulseAfterReplays.status).toBe(200);
    expect(countAddRuleActions(pulseAfterReplays.json)).toBe(
      firstAddPulseCount,
    );
  });

  it("R1 P1-2, P1-4, P1-5 & P1-6: approval signs expectedHead, replays legacy cross-sibling v2/v1+verdictBody SHAs, returns review_stale on head drift, and enforces shared Cookie rule_preview_required", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r1-p1-2456-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // --- P1-6: Shared Cookie preview/commit guard across ALL 3 routes BEFORE target/proposal resolution ---
    for (const [ep, body] of [
      [
        "/v1/rules/approve",
        { proposalId: "rec_doesnotexist0000" },
      ],
      [
        "/v1/rules/approve",
        { mode: "bogus", proposalId: "rec_doesnotexist0000" },
      ],
      [
        "/v1/rules/approve",
        { mode: "commit", proposalId: "rec_doesnotexist0000" },
      ],
      [
        "/v1/rules/approve",
        { mode: "commit", proposalId: "rec_doesnotexist0000", reviewSha: "   " },
      ],
      [
        "/v1/rules",
        { in: "/nonexistent", title: "x", body: "y" },
      ],
      [
        "/v1/rules/reject",
        { mode: "commit", proposalId: "rec_doesnotexist0000", reason: "no sha" },
      ],
    ] as const) {
      const res = await rawHttpJson({
        url: `${fx.srv.url}${ep}`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body,
      });
      expect(res.status, `${ep} ${JSON.stringify(body)}`).toBe(400);
      expect(
        (res.json.details as Record<string, unknown>)?.reason,
        `${ep} ${JSON.stringify(body)}`,
      ).toBe("rule_preview_required");
    }

    // In-memory LocalMindSurface Cookie approve commit without reviewSha also throws rule_preview_required
    const cookieSurf = new LocalMindSurface({
      engine: fx.engine,
      principal: {
        tokenId: null,
        orgId: fx.orgId,
        actor: rootAdminActor,
        boundRealmId: fx.root.id,
        boundSource: "cookie",
        authKind: "cookie",
      },
      ownsEngine: false,
      cookieRuleGovernanceAllowed: true,
    });
    let memErr: unknown = null;
    try {
      await cookieSurf.approveRule({
        mode: "commit",
        proposalId: "rec_doesnotexist0000",
      });
    } catch (err) {
      memErr = err;
    }
    expect(memErr).toBeInstanceOf(MindError);
    expect((memErr as MindError).code).toBe("INVALID_INPUT");
    expect((memErr as MindError).details?.reason).toBe("rule_preview_required");

    // --- P1-2: approveRuleProposal signs expectedHead (omitted vs null vs rec_id) ---
    const propHead = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "ExpectedHead signing proposal",
      payload: { body: "Distinguish omitted vs null expectedHead." },
    });
    const apOmitted = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propHead.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    const apNull = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propHead.id,
      expectedHead: null,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    expect(apOmitted.expectedHead).toBeUndefined();
    expect(apNull.expectedHead).toBeNull();
    expect(apOmitted.reviewSha).not.toBe(apNull.reviewSha);

    // Cross-committing omitted SHA with expectedHead: null -> 409 review_stale
    expect(() =>
      fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: propHead.id,
        expectedHead: null,
        reviewSha: apOmitted.reviewSha,
        orgRuleAdmin: true,
      }),
    ).toThrow(MindError);
    try {
      fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: propHead.id,
        expectedHead: null,
        reviewSha: apOmitted.reviewSha,
        orgRuleAdmin: true,
      });
    } catch (err) {
      expect((err as MindError).code).toBe("CONFLICT");
      expect((err as MindError).details?.reason).toBe("review_stale");
    }

    // Matching commit with expectedHead: null succeeds
    const apHeadCommit = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: propHead.id,
      expectedHead: null,
      reviewSha: apNull.reviewSha,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;
    expect(apHeadCommit.preview).toBe(false);
    const ruleV1Id = apHeadCommit.ruleId;

    // Supersede preview: omitted expectedHead vs explicit expectedHead: ruleV1Id produce distinct digests
    const propSup = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "ExpectedHead revision proposal",
      payload: { body: "Revise ruleV1." },
    });
    const apSupOmitted = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propSup.id,
      supersedesIds: [ruleV1Id],
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    const apSupExplicit = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propSup.id,
      supersedesIds: [ruleV1Id],
      expectedHead: ruleV1Id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    expect(apSupOmitted.expectedHead).toBeUndefined();
    expect(apSupExplicit.expectedHead).toBe(ruleV1Id);
    expect(apSupOmitted.reviewSha).not.toBe(apSupExplicit.reviewSha);

    // --- P1-5: Competing revision head drift returns 409 review_stale on BOTH addRule and approveRule reviewed commits ---
    const addRevPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Add revision A",
        body: "Competing add revision.",
        supersedes: [ruleV1Id],
        expectedHead: ruleV1Id,
      },
    });
    expect(addRevPrev.status).toBe(200);

    // Another actor supersedes ruleV1 first!
    const winningRuleV2 = await fx.engine.ledger.appendRecord({
      actor: backupAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Winning revision V2",
      payload: { body: "Superseded ruleV1 before competing commits." },
      supersedesIds: [ruleV1Id],
      orgRuleAdmin: true,
    });
    expect(winningRuleV2.supersedesIds).toEqual([ruleV1Id]);

    // First actor's addRule reviewed commit hits head drift -> 409 review_stale
    const driftedAddRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Add revision A",
        body: "Competing add revision.",
        supersedes: [ruleV1Id],
        expectedHead: ruleV1Id,
        reviewSha: String(addRevPrev.json.reviewSha),
        idempotencyKey: String(addRevPrev.json.idempotencyKey),
      },
    });
    expect(driftedAddRes.status).toBe(409);
    expect(
      (driftedAddRes.json.details as Record<string, unknown>)?.reason,
    ).toBe("review_stale");

    // First actor's approveRule reviewed commit hits head drift -> 409 review_stale
    const driftedApproveRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: propSup.id,
        supersedes: [ruleV1Id],
        expectedHead: ruleV1Id,
        reviewSha: apSupExplicit.reviewSha,
      },
    });
    expect(driftedApproveRes.status).toBe(409);
    expect(
      (driftedApproveRes.json.details as Record<string, unknown>)?.reason,
    ).toBe("review_stale");

    // --- P1-4: Legacy approval SHA formats (v2 & v1+verdictBody) replay across siblings ---
    const makeHistoricalSiblingReplay = async (
      format: "v2" | "v1_with_verdict",
    ) => {
      const sibProp = await fx.engine.ledger.appendRecord({
        actor: acmeAgentActor,
        viewerRealmId: fx.infra.id,
        targetRealmId: fx.infra.id,
        kind: "proposal",
        title: `Historical ${format} sibling proposal`,
        payload: { body: `Legacy cross-sibling replay (${format}).` },
      });
      const sibPrev = fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "preview",
        proposalId: sibProp.id,
        targetRealmId: fx.devops.id,
        orgRuleAdmin: true,
      }) as ApproveRulePreviewResult;
      const sibCommit = fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: sibProp.id,
        targetRealmId: fx.devops.id,
        reviewSha: sibPrev.reviewSha,
        orgRuleAdmin: true,
      }) as ApproveRuleCommitResult;

      const historicalDefaultBody = `Approved proposal ${sibProp.id} as binding rule in /acme/devops.`;
      const shaInput = {
        orgId: fx.orgId,
        proposalId: sibProp.id,
        proposalRealmId: fx.infra.id,
        proposalContentHash: computeRecordContentSha256(
          sibProp.title,
          sibProp.payload,
        ),
        proposalTitle: sibProp.title,
        proposalObjectIds: [],
        proposalResourceTags: [],
        proposalThingId: null,
        targetRealmId: fx.devops.id,
        subtype: "binding" as const,
        title: sibProp.title,
        body: `Legacy cross-sibling replay (${format}).`,
        sensitivity: sibProp.sensitivity,
        supersedesIds: [],
        oldHeadHashes: [],
        reclassify: false,
        reviewedAttachments: [],
        verdictBody: historicalDefaultBody,
      };
      const historicalSha =
        format === "v2"
          ? computeRuleApprovalReviewShaV2(shaInput)
          : computeRuleApprovalReviewShaV1WithVerdictBody(shaInput);

      // Rewrite stored closing verdict in SQLite to historical pre-v0.9.11 format
      const rawDb = new DatabaseSync(path.join(fx.homeDir, "mind.sqlite"));
      try {
        const storedPayload = JSON.stringify({
          body: historicalDefaultBody,
          proposalId: sibProp.id,
          outcome: "approved",
          ruleId: sibCommit.ruleId,
          reviewSha: historicalSha,
        });
        rawDb
          .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
          .run(storedPayload, sibCommit.closureId);
      } finally {
        rawDb.close();
      }

      const replayed = fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: sibProp.id,
        targetRealmId: fx.devops.id,
        reviewSha: historicalSha.slice(0, 16),
        orgRuleAdmin: true,
      }) as ApproveRuleCommitResult;
      expect(replayed.replayed, format).toBe(true);
      expect(replayed.ruleId, format).toBe(sibCommit.ruleId);
      expect(replayed.closureId, format).toBe(sibCommit.closureId);
      expect(replayed.reviewSha, format).toBe(historicalSha);
    };

    await makeHistoricalSiblingReplay("v2");
    await makeHistoricalSiblingReplay("v1_with_verdict");
  });

  it("R1 P1-8, P1-9 & P1-10: CLI confirmCommand preserves --binding-mode & --about, Markdown-aware detectHiddenRuleContent catches inline-code & blockquote bypasses, and Unicode return_to percent-encodes cleanly", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r1-p1-8910-");

    // --- P1-8: CLI confirmCommand preserves --binding-mode realm and --binding-mode explicit --about ... ---
    const svcA = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "alpha-api",
    });
    const svcB = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "beta-api",
    });
    const propRealmOverride = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "CLI binding-mode realm test",
      payload: { body: "Promote bound proposal to realm wall." },
      objectIds: [svcA.id],
    });
    const propExplicitOverride = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "CLI binding-mode explicit test",
      payload: { body: "Retarget bound proposal to beta-api." },
      objectIds: [svcA.id],
    });

    const runCliCmd = (args: string[]) =>
      new Promise<{ status: number; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [path.resolve("dist/cli.js"), ...args],
            {
              env: {
                ...process.env,
                MERU_MIND_URL: fx.srv.url,
                MERU_MIND_TOKEN: fx.tokens.rootAdmin,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d: Buffer) => {
            stdout += d.toString("utf8");
          });
          child.stderr.on("data", (d: Buffer) => {
            stderr += d.toString("utf8");
          });
          child.on("error", reject);
          child.on("close", (code) => {
            resolve({ status: code ?? -1, stdout, stderr });
          });
        },
      );

    // (a) --binding-mode realm
    const prevRealmCli = await runCliCmd([
      "rule",
      "approve",
      propRealmOverride.id,
      "--binding-mode",
      "realm",
      "--preview",
      "--json",
    ]);
    expect(prevRealmCli.status, prevRealmCli.stderr).toBe(0);
    const prevRealmJson = JSON.parse(
      prevRealmCli.stdout,
    ) as ApproveRulePreviewResult;
    expect(prevRealmJson.confirmCommand).toContain("--binding-mode realm");
    const execRealmArgs = prevRealmJson.confirmCommand
      .replace(/^meru-mind\s+/, "")
      .match(/(?:[^\s']+|'[^']*')+/g)!
      .map((t) => t.replace(/^'|'$/g, ""));
    const commitRealmCli = await runCliCmd([...execRealmArgs, "--json"]);
    expect(commitRealmCli.status, commitRealmCli.stderr).toBe(0);
    const commitRealmJson = JSON.parse(
      commitRealmCli.stdout,
    ) as ApproveRuleCommitResult;
    expect(commitRealmJson.preview).toBe(false);
    expect(
      fx.engine.db.listObjectIdsForEntry(commitRealmJson.ruleId, fx.orgId),
    ).toEqual([]);

    // (b) --binding-mode explicit --about service:beta-api
    const prevExpCli = await runCliCmd([
      "rule",
      "approve",
      propExplicitOverride.id,
      "--binding-mode",
      "explicit",
      "--about",
      "service:beta-api",
      "--preview",
      "--json",
    ]);
    expect(prevExpCli.status, prevExpCli.stderr).toBe(0);
    const prevExpJson = JSON.parse(
      prevExpCli.stdout,
    ) as ApproveRulePreviewResult;
    expect(prevExpJson.confirmCommand).toContain("--binding-mode explicit");
    expect(prevExpJson.confirmCommand).toContain("--about service:beta-api");
    const execExpArgs = prevExpJson.confirmCommand
      .replace(/^meru-mind\s+/, "")
      .match(/(?:[^\s']+|'[^']*')+/g)!
      .map((t) => t.replace(/^'|'$/g, ""));
    const commitExpCli = await runCliCmd([...execExpArgs, "--json"]);
    expect(commitExpCli.status, commitExpCli.stderr).toBe(0);
    const commitExpJson = JSON.parse(
      commitExpCli.stdout,
    ) as ApproveRuleCommitResult;
    expect(commitExpJson.preview).toBe(false);
    expect(
      fx.engine.db.listObjectIdsForEntry(commitExpJson.ruleId, fx.orgId),
    ).toEqual([svcB.id]);

    // --- P1-9: Markdown-aware detectHiddenRuleContent ---
    const hasRefWarning = (body: string): boolean =>
      detectHiddenRuleContent("Clean title", body).some(
        (w) => w.code === "markdown_reference_definition",
      );

    // Inline code span MUST NOT count as reference link use
    expect(
      hasRefWarning("Use `[private]` carefully.\n\n[private]: https://example.com"),
    ).toBe(true);
    expect(
      hasRefWarning(
        "Use `` `[private]` `` carefully.\n\n[private]: https://example.com",
      ),
    ).toBe(true);
    // Blockquote & nested blockquote reference definitions MUST be flagged
    expect(hasRefWarning("> [hidden]: https://example.com")).toBe(true);
    expect(hasRefWarning("> > [//]: # (secret injection)")).toBe(true);
    // List-item & escaped bracket & inline-link & GFM task-checkbox bypasses MUST be flagged
    expect(hasRefWarning("- [listitem]: https://example.com")).toBe(true);
    expect(
      hasRefWarning("Use \\[escaped] text.\n\n[escaped]: https://example.com"),
    ).toBe(true);
    expect(
      hasRefWarning(
        "See [foo](https://visible.example).\n\n[foo]: https://hidden.example",
      ),
    ).toBe(true);
    expect(
      hasRefWarning("- [x] done\n\n[x]: https://hidden.example"),
    ).toBe(true);
    // Legitimate rendered reference links and blockquote-nested fenced code blocks MUST NOT be flagged
    expect(
      hasRefWarning("Read [docs] first.\n\n[docs]: https://example.com"),
    ).toBe(false);
    expect(
      hasRefWarning("Read [the docs][ref].\n\n[ref]: https://example.com"),
    ).toBe(false);
    expect(
      hasRefWarning("Read [ref][].\n\n[ref]: https://example.com"),
    ).toBe(false);
    expect(
      hasRefWarning("> ```\n> [in-fence]: https://example.com\n> ```"),
    ).toBe(false);

    // --- P1-10: Unicode return_to serializes cleanly to ASCII Location BEFORE consuming login code ---
    const unicodeRes = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
      "/规则",
    );
    expect(unicodeRes.status).toBe(302);
    expect(unicodeRes.location).toBe("/%E8%A7%84%E5%88%99");
    const whoWithCookie = await rawHttpJson({
      url: `${fx.srv.url}/v1/whoami`,
      method: "GET",
      headers: { Cookie: unicodeRes.cookie },
    });
    expect(whoWithCookie.status).toBe(200);

    const unicodeQueryRes = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
      "/acme/规则?q=中文#锚点",
    );
    expect(unicodeQueryRes.status).toBe(302);
    expect(unicodeQueryRes.location).toBe(
      "/acme/%E8%A7%84%E5%88%99?q=%E4%B8%AD%E6%96%87#%E9%94%9A%E7%82%B9",
    );
  });
});

describe("v0.9.11 Cycle-1 R2 Regressions (5 P1 + 2 P2)", () => {
  it("R2 P1-1: approveRuleProposal NEVER settles against a pre-existing or already-superseded rule via shared idempotencyKey or tampered closure proof", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r2-p1-1-");
    const prop = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "R2 P1-1 fresh rule approval invariant",
      payload: { body: "Approval must always bind a fresh active rule." },
    });

    // Seed an earlier rule via addRule with identical refs:[prop.id] + shared idempotencyKey,
    // and then supersede it so it is no longer active!
    const sharedKey = "r2-p1-1-colliding-addrule-key";
    const priorRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: prop.title,
      payload: { body: "Approval must always bind a fresh active rule." },
      refs: [prop.id],
      idempotencyKey: sharedKey,
      orgRuleAdmin: true,
    });
    const supersedingRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Superseding active rule",
      payload: { body: "Supersedes priorRule so priorRule is superseded." },
      refs: [prop.id],
      supersedesIds: [priorRule.id],
      orgRuleAdmin: true,
    });
    expect(fx.engine.db.getRecord(priorRule.id)?.status).toBe("superseded");
    expect(fx.engine.db.getRecord(supersedingRule.id)?.status).toBe("active");

    // 1. Fault-injection: tampering VERDICT_PROPOSAL_CLOSURE_PROOF + verdict payload/refs to point
    //    to an already-existing active OR already-superseded rule MUST fail and roll back cleanly!
    const propTamper = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "R2 P1-1 tamper proposal",
      payload: { body: "Cannot be settled by an existing rule." },
    });
    const existingActiveForTamper = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Pre-existing active rule",
      payload: { body: "Already existed before approval tx." },
      refs: [propTamper.id],
      orgRuleAdmin: true,
    });
    const existingSupOld = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Pre-existing superseded rule",
      payload: { body: "Will be superseded." },
      refs: [propTamper.id],
      orgRuleAdmin: true,
    });
    await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Replacement for pre-existing superseded rule",
      payload: { body: "Makes existingSupOld superseded." },
      supersedesIds: [existingSupOld.id],
      orgRuleAdmin: true,
    });
    const tamperPrev = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propTamper.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;

    const ledgerAny = fx.engine.ledger as unknown as {
      appendRecordSyncInternal: (
        params: Record<string, unknown>,
        internalCtx?: Record<symbol, unknown>,
      ) => unknown;
    };
    const origAppend = ledgerAny.appendRecordSyncInternal.bind(fx.engine.ledger);
    const countsBeforeTamper = readDbCounts(fx.homeDir);

    for (const [label, targetExistingId] of [
      ["pre-existing active rule", existingActiveForTamper.id],
      ["pre-existing superseded rule", existingSupOld.id],
    ] as const) {
      ledgerAny.appendRecordSyncInternal = (p, ctx) => {
        if (ctx) {
          const syms = Object.getOwnPropertySymbols(ctx);
          const proofSym = syms.find((s) =>
            String(s).includes("verdictProposalClosureProof"),
          );
          if (proofSym && ctx[proofSym]) {
            const origProof = ctx[proofSym] as Record<string, unknown>;
            const tamperedCtx: Record<symbol, unknown> = { ...ctx };
            for (const s of syms) {
              tamperedCtx[s] =
                s === proofSym
                  ? Object.freeze({ ...origProof, ruleId: targetExistingId })
                  : ctx[s];
            }
            const nextPayload = {
              ...(p.payload as Record<string, unknown>),
              ruleId: targetExistingId,
            };
            const nextRefs = [propTamper.id, targetExistingId];
            return origAppend(
              { ...p, payload: nextPayload, refs: nextRefs },
              tamperedCtx,
            );
          }
        }
        return origAppend(p, ctx);
      };
      try {
        let caught: unknown = null;
        try {
          fx.engine.ledger.approveRuleProposal({
            actor: rootAdminActor,
            viewerRealmId: fx.root.id,
            mode: "commit",
            proposalId: propTamper.id,
            reviewSha: tamperPrev.reviewSha,
            orgRuleAdmin: true,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, label).toBeInstanceOf(MindError);
        expect((caught as MindError).code, label).toBe("ACCESS_DENIED");
        expect((caught as MindError).details?.reason, label).toBe(
          "verdict_closure_invariant_failed",
        );
        expect(readDbCounts(fx.homeDir), label).toEqual(countsBeforeTamper);
        expect(fx.engine.db.getRecord(propTamper.id)?.status, label).toBe(
          "active",
        );
      } finally {
        ledgerAny.appendRecordSyncInternal = origAppend;
      }
    }

    // 2. Approving `prop` while passing the colliding `sharedKey` from earlier `addRule`
    //    MUST create a brand-new active rule (NEVER reusing `priorRule`) and replay cleanly!
    const propPrev = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: prop.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;

    const commit1 = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: prop.id,
      reviewSha: propPrev.reviewSha,
      idempotencyKey: sharedKey,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;
    expect(commit1.replayed).toBe(false);
    expect(commit1.ruleId).not.toBe(priorRule.id);
    expect(commit1.ruleId).not.toBe(supersedingRule.id);
    expect(commit1.rule.status).toBe("active");
    expect(commit1.rule.supersededById).toBeNull();
    expect(fx.engine.db.getRecord(prop.id)?.supersededById).toBe(
      commit1.closureId,
    );

    const commitReplay = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: prop.id,
      reviewSha: propPrev.reviewSha,
      idempotencyKey: sharedKey,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;
    expect(commitReplay.replayed).toBe(true);
    expect(commitReplay.ruleId).toBe(commit1.ruleId);
    expect(commitReplay.closureId).toBe(commit1.closureId);
  });

  it("R2 P1-2: parent-target cross-realm approval keeps source verdict target-neutral so a @mount reader on child realm sees zero target rule ID or parent path", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r2-p1-2-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // Mount /acme/infra read-only (ledger) into /personal so a reader in /personal can read
    // /acme/infra entries (as @mounted/infra) WITHOUT any visibility of parent /acme!
    fx.engine.ledger.mountRealm({
      actor: rootAdminActor,
      viewerRealmId: fx.personal.id,
      targetRealmId: fx.infra.id,
      scope: "ledger",
    });
    const mountReaderTok = fx.srv.createToken({
      actorId: "personal-mount-reader",
      actorKind: "agent",
      boundRealmId: fx.personal.id,
    });

    const childProp = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.infra.id,
      targetRealmId: fx.infra.id,
      kind: "proposal",
      title: "Child proposal promoted to parent /acme",
      payload: { body: "Promote from /acme/infra up to parent /acme." },
    });

    // Custom verdictBody rejected on child -> parent approval
    const customParentPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: childProp.id,
        in: "/acme",
        verdictBody: "Leaks /acme parent info",
      },
    });
    expect(customParentPrev.status).toBe(400);
    expect(
      (customParentPrev.json.details as Record<string, unknown>)?.reason,
    ).toBe("cross_realm_verdict_note_forbidden");

    // Neutral child -> parent preview & commit
    const prevParent = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        proposalId: childProp.id,
        in: "/acme",
      },
    });
    expect(prevParent.status).toBe(200);
    expect(prevParent.json.sourceClosureNeutral).toBe(true);
    expect(prevParent.json.verdictBody).toBe(
      `Approved proposal ${childProp.id} as binding rule.`,
    );

    const commitParent = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        proposalId: childProp.id,
        in: "/acme",
        reviewSha: String(prevParent.json.reviewSha),
        idempotencyKey: String(prevParent.json.idempotencyKey),
      },
    });
    expect(commitParent.status).toBe(200);
    const parentRuleId = String(commitParent.json.ruleId);
    const sourceClosureId = String(commitParent.json.closureId);

    // Mount reader CANNOT see parent rule itself (404)
    const mountRuleShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(parentRuleId)}`,
      method: "GET",
      headers: { Authorization: `Bearer ${mountReaderTok.token}` },
    });
    expect(mountRuleShow.status).toBe(404);

    // Mount reader CAN see source closure in @mounted/infra, with ZERO leak of parentRuleId or /acme!
    const mountClosureShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(sourceClosureId)}`,
      method: "GET",
      headers: { Authorization: `Bearer ${mountReaderTok.token}` },
    });
    expect(mountClosureShow.status).toBe(200);
    const rawMountBody = JSON.stringify(mountClosureShow.json);
    expect(rawMountBody).not.toContain(parentRuleId);
    expect(rawMountBody).not.toContain("/acme");
    const mountClosureRec = (
      mountClosureShow.json.entry as {
        record: {
          title: string;
          payload: Record<string, unknown>;
          refs: string[];
        };
      }
    ).record;
    expect(mountClosureRec.title).toBe(`Approved proposal ${childProp.id}`);
    expect(mountClosureRec.payload.body).toBe(
      `Approved proposal ${childProp.id} as binding rule.`,
    );
    expect(mountClosureRec.payload.ruleId).toBeUndefined();
    expect(mountClosureRec.refs).toEqual([childProp.id]);

    // Authorized root viewer STILL gets structured ruleId reference in closure.refs!
    const rootClosureShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(sourceClosureId)}`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.rootAdmin}` },
    });
    expect(rootClosureShow.status).toBe(200);
    const rootClosureRec = (
      rootClosureShow.json.entry as {
        record: { refs: string[]; payload: Record<string, unknown> };
      }
    ).record;
    expect(rootClosureRec.refs).toContain(parentRuleId);
    expect(rootClosureRec.payload.ruleId).toBe(parentRuleId);
  });

  it("R2 P1-3: unchanged retries of legacy v0.9.10 approvals that supplied expectedHead (null or concrete predecessor ID) replay cleanly while new commits still sign expectedHead", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r2-p1-3-");

    // (a) Legacy v0.9.10 approval WITHOUT supersedesIds, committed with v2 SHA, retried WITH expectedHead: null
    const propNullHead = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Legacy v0.9.10 expectedHead null proposal",
      payload: { body: "Committed in v0.9.10 with expectedHead: null." },
    });
    const nullDefaultBody = `Approved proposal ${propNullHead.id} as binding rule in /acme.`;
    const nullLegacyV2Sha = computeRuleApprovalReviewShaV2({
      orgId: fx.orgId,
      proposalId: propNullHead.id,
      proposalRealmId: fx.acme.id,
      proposalContentHash: computeRecordContentSha256(
        propNullHead.title,
        propNullHead.payload,
      ),
      proposalTitle: propNullHead.title,
      proposalObjectIds: [],
      proposalResourceTags: [],
      proposalThingId: null,
      targetRealmId: fx.acme.id,
      subtype: "binding",
      title: propNullHead.title,
      body: "Committed in v0.9.10 with expectedHead: null.",
      sensitivity: propNullHead.sensitivity,
      supersedesIds: [],
      oldHeadHashes: [],
      reclassify: false,
      reviewedAttachments: [],
      verdictBody: nullDefaultBody,
    });
    // Fresh uncommitted proposal with expectedHead: null MUST still reject v2 SHA (requires v3!)
    expect(() =>
      fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: propNullHead.id,
        expectedHead: null,
        reviewSha: nullLegacyV2Sha,
        orgRuleAdmin: true,
      }),
    ).toThrow(MindError);

    const prevNullV3 = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propNullHead.id,
      expectedHead: null,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    expect(prevNullV3.reviewSha).not.toBe(nullLegacyV2Sha);
    const commNull = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: propNullHead.id,
      expectedHead: null,
      reviewSha: prevNullV3.reviewSha,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;

    // Rewrite stored verdict in SQLite to exact v0.9.10 v2 persisted payload
    const rawDb1 = new DatabaseSync(path.join(fx.homeDir, "mind.sqlite"));
    try {
      rawDb1
        .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            body: nullDefaultBody,
            proposalId: propNullHead.id,
            outcome: "approved",
            ruleId: commNull.ruleId,
            reviewSha: nullLegacyV2Sha,
          }),
          commNull.closureId,
        );
    } finally {
      rawDb1.close();
    }

    // Retry unchanged v0.9.10 request with explicit expectedHead: null (full + 16-char prefix) -> replayed: true!
    for (const sha of [nullLegacyV2Sha, nullLegacyV2Sha.slice(0, 16)]) {
      const rep = fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: propNullHead.id,
        expectedHead: null,
        reviewSha: sha,
        orgRuleAdmin: true,
      }) as ApproveRuleCommitResult;
      expect(rep.replayed).toBe(true);
      expect(rep.ruleId).toBe(commNull.ruleId);
      expect(rep.closureId).toBe(commNull.closureId);
      expect(rep.reviewSha).toBe(nullLegacyV2Sha);
    }

    // (b) Legacy v0.9.10 approval WITH supersedesIds: [oldRule.id] and expectedHead: oldRule.id
    const oldRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Old rule before v0.9.10 approval",
      payload: { body: "Superseded by v0.9.10 approval." },
      orgRuleAdmin: true,
    });
    const propPredHead = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Legacy v0.9.10 concrete expectedHead proposal",
      payload: { body: "Committed in v0.9.10 superseding oldRule." },
    });
    const predDefaultBody = `Approved proposal ${propPredHead.id} as binding rule in /acme.`;
    const predLegacyV2Sha = computeRuleApprovalReviewShaV2({
      orgId: fx.orgId,
      proposalId: propPredHead.id,
      proposalRealmId: fx.acme.id,
      proposalContentHash: computeRecordContentSha256(
        propPredHead.title,
        propPredHead.payload,
      ),
      proposalTitle: propPredHead.title,
      proposalObjectIds: [],
      proposalResourceTags: [],
      proposalThingId: null,
      targetRealmId: fx.acme.id,
      subtype: "binding",
      title: propPredHead.title,
      body: "Committed in v0.9.10 superseding oldRule.",
      sensitivity: propPredHead.sensitivity,
      supersedesIds: [oldRule.id],
      oldHeadHashes: [
        {
          id: oldRule.id,
          contentHash: computeRecordContentSha256(
            oldRule.title,
            oldRule.payload,
          ),
        },
      ],
      reclassify: false,
      reviewedAttachments: [],
      verdictBody: predDefaultBody,
    });
    const prevPredV3 = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propPredHead.id,
      supersedesIds: [oldRule.id],
      expectedHead: oldRule.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    const commPred = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: propPredHead.id,
      supersedesIds: [oldRule.id],
      expectedHead: oldRule.id,
      reviewSha: prevPredV3.reviewSha,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;

    const rawDb2 = new DatabaseSync(path.join(fx.homeDir, "mind.sqlite"));
    try {
      rawDb2
        .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            body: predDefaultBody,
            proposalId: propPredHead.id,
            outcome: "approved",
            ruleId: commPred.ruleId,
            reviewSha: predLegacyV2Sha,
          }),
          commPred.closureId,
        );
    } finally {
      rawDb2.close();
    }

    // Retry unchanged v0.9.10 request with explicit expectedHead: oldRule.id (full + 16-char prefix) -> replayed: true!
    for (const sha of [predLegacyV2Sha, predLegacyV2Sha.slice(0, 16)]) {
      const rep = fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: propPredHead.id,
        supersedesIds: [oldRule.id],
        expectedHead: oldRule.id,
        reviewSha: sha,
        orgRuleAdmin: true,
      }) as ApproveRuleCommitResult;
      expect(rep.replayed).toBe(true);
      expect(rep.ruleId).toBe(commPred.ruleId);
      expect(rep.closureId).toBe(commPred.closureId);
      expect(rep.reviewSha).toBe(predLegacyV2Sha);
    }

    // Mismatched expectedHead: null (with omitted supersedesIds) against concrete-predecessor approval MUST fail!
    let mismatchErr: unknown = null;
    try {
      fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: propPredHead.id,
        expectedHead: null,
        reviewSha: predLegacyV2Sha,
        orgRuleAdmin: true,
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toBeInstanceOf(MindError);
    expect((mismatchErr as MindError).code).toBe("CONFLICT");
    expect((mismatchErr as MindError).details?.reason).toBe(
      "proposal_already_settled",
    );
  });

  it("R2 P1-4: accepted addRule SHA prefix (16-char & 12-char) continues replaying cleanly even after post-commit object link binding edits", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r2-p1-4-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const svcPostLink = fx.engine.objects.createObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      targetRealmRef: fx.acme.path,
      kind: "service",
      name: "post-link-svc",
    });

    const prev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Prefix replay stability rule",
        body: "Must keep replaying 16-char SHA prefix after object link.",
      },
    });
    expect(prev.status).toBe(200);
    const fullSha = String(prev.json.reviewSha);
    const sha16 = fullSha.slice(0, 16);
    const sha12 = fullSha.slice(0, 12);
    const idemKey = String(prev.json.idempotencyKey);

    const firstCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Prefix replay stability rule",
        body: "Must keep replaying 16-char SHA prefix after object link.",
        reviewSha: sha16,
        idempotencyKey: idemKey,
      },
    });
    expect(firstCommit.status).toBe(200);
    const committedId = String(firstCommit.json.id);

    // Mutate committed rule's bindings AFTER commit via object link!
    fx.engine.objects.linkEntryObject({
      actor: rootAdminActor,
      viewerRealmId: fx.acme.id,
      entryId: committedId,
      objectId: svcPostLink.id,
    });
    expect(fx.engine.db.listObjectIdsForEntry(committedId, fx.orgId)).toEqual([
      svcPostLink.id,
    ]);

    // Retrying with original 16-char prefix, 12-char prefix, AND full 64-char SHA MUST ALL replay!
    for (const replaySha of [sha16, sha12, fullSha]) {
      const rep = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, rootCookie),
        body: {
          mode: "commit",
          in: "/acme",
          title: "Prefix replay stability rule",
          body: "Must keep replaying 16-char SHA prefix after object link.",
          reviewSha: replaySha,
          idempotencyKey: idemKey,
        },
      });
      expect(rep.status, `replaySha=${replaySha}`).toBe(200);
      expect(rep.json.id, `replaySha=${replaySha}`).toBe(committedId);
    }

    // Wrong 16-char prefix with same payload + idemKey -> 409 review_stale
    const wrongPrefix = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Prefix replay stability rule",
        body: "Must keep replaying 16-char SHA prefix after object link.",
        reviewSha: "deadbeefcafebabe",
        idempotencyKey: idemKey,
      },
    });
    expect(wrongPrefix.status).toBe(409);
    expect(
      (wrongPrefix.json.details as Record<string, unknown>)?.reason,
    ).toBe("review_stale");

    // Different payload with same idemKey -> 409 IDEMPOTENCY_MISMATCH
    const diffPayload = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Mutated title with reused key",
        body: "Must keep replaying 16-char SHA prefix after object link.",
        reviewSha: sha16,
        idempotencyKey: idemKey,
      },
    });
    expect(diffPayload.status).toBe(409);
    expect(diffPayload.json.error).toBe("idempotency_mismatch");
  });

  it("R2 P1-5: invisible bound thingId is omitted from governance errors AND filtered on addRule replay from narrower realm to match show", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r2-p1-5-");
    const { cookie: acmeCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.acmeAdmin,
    );
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );

    // Thing living in /personal (invisible to acmeAdmin bound to /acme)
    const hiddenThing = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.personal.id,
      targetRealmId: fx.personal.id,
      kind: "thing",
      title: "Private personal anchor thing",
      payload: { body: "Invisible outside /personal." },
    });

    // Active rule in /acme bound to hiddenThing
    const oldThingRule = await fx.engine.ledger.appendRecord({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      kind: "rule",
      title: "Thing-bound rule v1",
      payload: { body: "Scoped to hiddenThing." },
      thingId: hiddenThing.id,
      orgRuleAdmin: true,
    });

    // 1. Governance error on invisible bound thingId MUST NOT leak hiddenThing.id!
    const propTrySup = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Supersede thing-bound rule",
      payload: { body: "Attempt from /acme." },
    });
    const approveErrRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules/approve`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        proposalId: propTrySup.id,
        bindingMode: "realm",
        supersedes: [oldThingRule.id],
      },
    });
    expect(approveErrRes.status).toBe(403);
    expect(
      (approveErrRes.json.details as Record<string, unknown>)?.reason,
    ).toBe("invisible_rule_binding");
    expect(JSON.stringify(approveErrRes.json)).not.toContain(hiddenThing.id);

    const reviseErrRes = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, acmeCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Thing-bound rule v2",
        body: "Attempt revise from /acme.",
        supersedes: [oldThingRule.id],
        bindingMode: "preserve",
      },
    });
    expect(reviseErrRes.status).toBe(403);
    expect(
      (reviseErrRes.json.details as Record<string, unknown>)?.reason,
    ).toBe("invisible_rule_binding");
    expect(JSON.stringify(reviseErrRes.json)).not.toContain(hiddenThing.id);

    // 2. Root admin commits a revision with bindingMode: "preserve" (preserves hiddenThing.id)
    const rootRevPrev = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "preview",
        in: "/acme",
        title: "Thing-bound rule v2",
        body: "Revised by root admin preserving thing binding.",
        supersedes: [oldThingRule.id],
        expectedHead: oldThingRule.id,
        bindingMode: "preserve",
      },
    });
    expect(rootRevPrev.status).toBe(200);
    const revShaFull = String(rootRevPrev.json.reviewSha);
    const revIdemKey = String(rootRevPrev.json.idempotencyKey);

    const rootRevCommit = await rawHttpJson({
      url: `${fx.srv.url}/v1/rules`,
      headers: cookieHeaders(fx.srv, rootCookie),
      body: {
        mode: "commit",
        in: "/acme",
        title: "Thing-bound rule v2",
        body: "Revised by root admin preserving thing binding.",
        supersedes: [oldThingRule.id],
        expectedHead: oldThingRule.id,
        bindingMode: "preserve",
        reviewSha: revShaFull,
        idempotencyKey: revIdemKey,
      },
    });
    expect(rootRevCommit.status).toBe(200);
    const revisedRuleId = String(rootRevCommit.json.id);
    expect(rootRevCommit.json.thingId).toBe(hiddenThing.id);

    // Verify `show` for acmeAdmin hides hiddenThing.id (`thingId: null`)
    const acmeShow = await rawHttpJson({
      url: `${fx.srv.url}/v1/show?ref=${encodeURIComponent(revisedRuleId)}`,
      method: "GET",
      headers: { Authorization: `Bearer ${fx.tokens.acmeAdmin}` },
    });
    expect(acmeShow.status).toBe(200);
    expect(
      (acmeShow.json.entry as { record: { thingId: string | null } }).record
        .thingId,
    ).toBeNull();

    // Now acmeAdmin replays the exact addRule request (full SHA AND 16-char prefix) ->
    // MUST sanitize thingId to null (ZERO hiddenThing.id leak!) while DB retains hiddenThing.id!
    for (const replaySha of [revShaFull, revShaFull.slice(0, 16)]) {
      const narrowReplay = await rawHttpJson({
        url: `${fx.srv.url}/v1/rules`,
        headers: cookieHeaders(fx.srv, acmeCookie),
        body: {
          mode: "commit",
          in: "/acme",
          title: "Thing-bound rule v2",
          body: "Revised by root admin preserving thing binding.",
          supersedes: [oldThingRule.id],
          expectedHead: oldThingRule.id,
          bindingMode: "preserve",
          reviewSha: replaySha,
          idempotencyKey: revIdemKey,
        },
      });
      expect(narrowReplay.status, `replaySha=${replaySha}`).toBe(200);
      expect(narrowReplay.json.id).toBe(revisedRuleId);
      expect(narrowReplay.json.thingId).toBeNull();
      expect(JSON.stringify(narrowReplay.json)).not.toContain(hiddenThing.id);
    }
    expect(fx.engine.db.getRecord(revisedRuleId)?.thingId).toBe(hiddenThing.id);
  });

  it("R2 P2-1: malformed non-hex or out-of-range Cookie reviewSha fails at the shared guard BEFORE target lookup (zero existence oracle)", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r2-p2-1-");
    const { cookie: rootCookie } = await exchangeTokenForCookie(
      fx.srv,
      fx.tokens.rootAdmin,
    );
    const realProp = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Real visible proposal",
      payload: { body: "Used to compare real vs missing target errors." },
    });

    const malformedShas = [
      "not-a-valid-hex-sha",
      "abc123",
      "0123456789abg",
      "a".repeat(65),
    ];

    for (const badSha of malformedShas) {
      // Compare visible vs missing target on ALL 3 Cookie routes -> identical 400 rule_preview_required!
      const cases: Array<[string, Record<string, unknown>]> = [
        [
          "/v1/rules",
          {
            mode: "commit",
            in: "/acme",
            title: "t",
            body: "b",
            reviewSha: badSha,
          },
        ],
        [
          "/v1/rules",
          {
            mode: "commit",
            in: "/nonexistent-realm",
            title: "t",
            body: "b",
            reviewSha: badSha,
          },
        ],
        [
          "/v1/rules/approve",
          {
            mode: "commit",
            proposalId: realProp.id,
            reviewSha: badSha,
          },
        ],
        [
          "/v1/rules/approve",
          {
            mode: "commit",
            proposalId: "rec_doesnotexist0000",
            reviewSha: badSha,
          },
        ],
        [
          "/v1/rules/reject",
          {
            mode: "commit",
            proposalId: realProp.id,
            reason: "bad sha",
            reviewSha: badSha,
          },
        ],
        [
          "/v1/rules/reject",
          {
            mode: "commit",
            proposalId: "rec_doesnotexist0000",
            reason: "bad sha",
            reviewSha: badSha,
          },
        ],
      ];

      for (const [ep, body] of cases) {
        const res = await rawHttpJson({
          url: `${fx.srv.url}${ep}`,
          headers: cookieHeaders(fx.srv, rootCookie),
          body,
        });
        expect(res.status, `${ep} sha=${badSha}`).toBe(400);
        expect(res.json.error, `${ep} sha=${badSha}`).toBe("invalid_input");
        expect(
          (res.json.details as Record<string, unknown>)?.reason,
          `${ep} sha=${badSha}`,
        ).toBe("rule_preview_required");
      }
    }
  });

  it("R2 P2-2: marked-backed detectHiddenRuleContent catches nested-list indented & duplicate reference definitions with zero false positives on normal used links and code blocks", () => {
    const refWarnings = (body: string, title = "Clean title") =>
      detectHiddenRuleContent(title, body).filter(
        (w) => w.code === "markdown_reference_definition",
      );

    // 1. Normal used reference links (full, shortcut, collapsed, nested image, table, case/ws folded) -> 0 warnings!
    expect(
      refWarnings("See [see docs][docs].\n\n[docs]: https://example.com"),
    ).toEqual([]);
    expect(
      refWarnings("See [docs] first.\n\n[docs]: https://example.com"),
    ).toEqual([]);
    expect(
      refWarnings("See [docs][] first.\n\n[docs]: https://example.com"),
    ).toEqual([]);
    expect(
      refWarnings(
        "[![alt][pic]](https://visible.example)\n\n[pic]: https://img.example",
      ),
    ).toEqual([]);
    expect(
      refWarnings("| Col |\n| --- |\n| [a] |\n\n[a]: https://example.com"),
    ).toEqual([]);
    expect(
      refWarnings("See [My   Doc].\n\n[my doc]: https://example.com"),
    ).toEqual([]);

    // 2. Code blocks (fenced, blockquote-fenced, indented) -> 0 warnings!
    expect(
      refWarnings("```md\n[not-a-def]: https://example.com\n```"),
    ).toEqual([]);
    expect(
      refWarnings("> ```\n> [not-a-def]: https://example.com\n> ```"),
    ).toEqual([]);
    expect(
      refWarnings("Code sample:\n\n    [indented-code]: https://example.com"),
    ).toEqual([]);

    // 3. Unused comment-style, inline-code, and blockquote definitions -> warning!
    expect(refWarnings("Verify.\n\n[//]: # (secret)").length).toBeGreaterThan(0);
    expect(
      refWarnings("Use `[private]` carefully.\n\n[private]: https://secret.example")
        .length,
    ).toBeGreaterThan(0);
    expect(
      refWarnings("> [hidden]: https://secret.example").length,
    ).toBeGreaterThan(0);

    // 4. Nested-list indented reference definitions (unordered & ordered) -> warning!
    expect(
      refWarnings("- outer\n  - inner\n\n    [nested]: https://secret.example")
        .length,
    ).toBeGreaterThan(0);
    expect(
      refWarnings(
        "1. outer\n   1. inner\n\n      [ordered-nested]: https://secret.example",
      ).length,
    ).toBeGreaterThan(0);

    // 5. Duplicate reference definitions (even when the label IS used!) -> warning!
    const dupUsed = refWarnings(
      "See [a].\n\n[a]: https://first.example\n[a]: https://hidden-second.example",
    );
    expect(dupUsed.length).toBe(1);
    expect(dupUsed[0]!.count).toBe(1);

    const dupNested = refWarnings(
      "See [x].\n\n[x]: https://first.example\n\n- outer\n  - inner\n\n    [x]: https://shadowed.example",
    );
    expect(dupNested.length).toBe(1);
    expect(dupNested[0]!.count).toBe(1);

    // 6. Title-field hidden reference definition -> warning with field: "title"!
    const titleRef = refWarnings("Normal body.", "[//]: # (hidden title)");
    expect(titleRef.length).toBe(1);
    expect(titleRef[0]!.field).toBe("title");
  });

  it("R3 P1: historical pre-v0.9.11 cross-realm approval with custom verdictBody replays cleanly while fresh preview & commit still reject cross_realm_verdict_note_forbidden", async () => {
    const fx = await createTestOrgFixture("meru-v0911-r3-p1-");
    const prop = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.inbox.id,
      targetRealmId: fx.inbox.id,
      kind: "proposal",
      title: "Legacy cross-realm custom note proposal",
      payload: { body: "Enforce signed release artifacts across /acme." },
    });

    // Fresh cross-realm preview with custom verdictBody -> MUST reject cross_realm_verdict_note_forbidden
    expect(() =>
      fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "preview",
        proposalId: prop.id,
        targetRealmId: fx.acme.id,
        verdictBody: "Signed off by security review #42",
        orgRuleAdmin: true,
      }),
    ).toThrow(MindError);
    try {
      fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "preview",
        proposalId: prop.id,
        targetRealmId: fx.acme.id,
        verdictBody: "Signed off by security review #42",
        orgRuleAdmin: true,
      });
    } catch (err) {
      expect((err as MindError).code).toBe("INVALID_INPUT");
      expect((err as MindError).details?.reason).toBe(
        "cross_realm_verdict_note_forbidden",
      );
    }

    // Commit neutrally first, then rewrite stored verdict in SQLite to simulate a pre-v0.9.11
    // cross-realm approval that persisted a custom verdictBody under v2 / v1+verdictBody / v1
    const basePrev = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: prop.id,
      targetRealmId: fx.acme.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    const baseComm = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "commit",
      proposalId: prop.id,
      targetRealmId: fx.acme.id,
      reviewSha: basePrev.reviewSha,
      orgRuleAdmin: true,
    }) as ApproveRuleCommitResult;

    const legacyCustomNote = "Signed off by security review #42";
    const shaBase = {
      orgId: fx.orgId,
      proposalId: prop.id,
      proposalRealmId: fx.inbox.id,
      proposalContentHash: computeRecordContentSha256(prop.title, prop.payload),
      proposalTitle: prop.title,
      proposalObjectIds: [] as string[],
      proposalResourceTags: [] as string[],
      proposalThingId: null as string | null,
      targetRealmId: fx.acme.id,
      subtype: "binding" as const,
      title: prop.title,
      body: "Enforce signed release artifacts across /acme.",
      sensitivity: "internal" as const,
      supersedesIds: [] as string[],
      oldHeadHashes: [] as Array<{ id: string; contentHash: string }>,
      reclassify: false,
      reviewedAttachments: [] as Array<{ id: string; sha256: string }>,
    };
    const legacyV2CustomSha = computeRuleApprovalReviewShaV2({
      ...shaBase,
      verdictBody: legacyCustomNote,
    });
    const legacyV1CustomSha = computeRuleApprovalReviewShaV1WithVerdictBody({
      ...shaBase,
      verdictBody: legacyCustomNote,
    });

    for (const [label, sha] of [
      ["v2-custom", legacyV2CustomSha],
      ["v1+verdictBody-custom", legacyV1CustomSha],
    ] as const) {
      const rawDb = new DatabaseSync(path.join(fx.homeDir, "mind.sqlite"));
      try {
        rawDb
          .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
          .run(
            JSON.stringify({
              body: legacyCustomNote,
              proposalId: prop.id,
              outcome: "approved",
              ruleId: baseComm.ruleId,
              reviewSha: sha,
            }),
            baseComm.closureId,
          );
      } finally {
        rawDb.close();
      }

      // Exact historical replay (with expectedHead: null and matching custom verdictBody) succeeds!
      const replayed = fx.engine.ledger.approveRuleProposal({
        actor: rootAdminActor,
        viewerRealmId: fx.root.id,
        mode: "commit",
        proposalId: prop.id,
        targetRealmId: fx.acme.id,
        verdictBody: legacyCustomNote,
        expectedHead: null,
        reviewSha: sha.slice(0, 16),
        orgRuleAdmin: true,
      }) as ApproveRuleCommitResult;
      expect(replayed.replayed, label).toBe(true);
      expect(replayed.ruleId, label).toBe(baseComm.ruleId);
      expect(replayed.closureId, label).toBe(baseComm.closureId);
      expect(replayed.reviewSha, label).toBe(sha);

      // Mismatched custom note MUST still reject (proposal_already_settled), never replay!
      let wrongNoteErr: unknown = null;
      try {
        fx.engine.ledger.approveRuleProposal({
          actor: rootAdminActor,
          viewerRealmId: fx.root.id,
          mode: "commit",
          proposalId: prop.id,
          targetRealmId: fx.acme.id,
          verdictBody: "Tampered different note",
          expectedHead: null,
          reviewSha: sha,
          orgRuleAdmin: true,
        });
      } catch (err) {
        wrongNoteErr = err;
      }
      expect(wrongNoteErr, label).toBeInstanceOf(MindError);
      expect((wrongNoteErr as MindError).code, label).toBe("CONFLICT");
      expect((wrongNoteErr as MindError).details?.reason, label).toBe(
        "proposal_already_settled",
      );
    }
  });

  it("R3 P2a & P2b: quoted lazy-continuation single definition has zero false-positive duplicate warnings, and leading-4-space normalized reference definitions are caught on preview", async () => {
    // R3 P2a: single used definition inside a quoted list with lazy continuation (marked calls tokenizer.def twice,
    // final token tree keeps 1 def!) -> 0 warnings!
    for (const quotedLazyBody of [
      "See [docs].\n\n> - item\n>\n>   [docs]: https://example.com\nlazy",
      "See [docs].\n\n> - [docs]: https://example.com\nlazy",
    ]) {
      const quotedLazyWarnings = detectHiddenRuleContent(
        "Clean title",
        quotedLazyBody,
      ).filter((w) => w.code === "markdown_reference_definition");
      expect(quotedLazyWarnings).toEqual([]);
    }

    // Genuine duplicate inside quoted list MUST still warn!
    const quotedDupBody =
      "See [docs].\n\n> - item\n>\n>   [docs]: https://first.example\n>   [docs]: https://second.example\nlazy";
    const quotedDupWarnings = detectHiddenRuleContent(
      "Clean title",
      quotedDupBody,
    ).filter((w) => w.code === "markdown_reference_definition");
    expect(quotedDupWarnings.length).toBe(1);

    // R3 P2b: leading 4 spaces before `[docs]: https://example.com` get stripped by normalizeRuleText
    // -> becomes an active hidden reference definition in signed preview, so BOTH detectHiddenRuleContent
    //    and previewAddRule / approveRuleProposal preview MUST flag it!
    const leadingSpacesDraft = "    [docs]: https://secret.example";
    const directWarnings = detectHiddenRuleContent(
      "Leading spaces lint",
      leadingSpacesDraft,
    ).filter((w) => w.code === "markdown_reference_definition");
    expect(directWarnings.length).toBe(1);

    const fx = await createTestOrgFixture("meru-v0911-r3-p2b-");
    const addPrev = fx.engine.ledger.previewAddRule({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      targetRealmId: fx.acme.id,
      title: "Leading spaces add preview",
      body: leadingSpacesDraft,
      orgRuleAdmin: true,
    });
    expect(addPrev.body).toBe("[docs]: https://secret.example");
    expect(
      addPrev.hiddenContentWarnings.some(
        (w) => w.code === "markdown_reference_definition",
      ),
    ).toBe(true);

    const propLead = await fx.engine.ledger.appendRecord({
      actor: acmeAgentActor,
      viewerRealmId: fx.acme.id,
      targetRealmId: fx.acme.id,
      kind: "proposal",
      title: "Leading spaces approve preview",
      payload: { body: leadingSpacesDraft },
    });
    const apPrev = fx.engine.ledger.approveRuleProposal({
      actor: rootAdminActor,
      viewerRealmId: fx.root.id,
      mode: "preview",
      proposalId: propLead.id,
      orgRuleAdmin: true,
    }) as ApproveRulePreviewResult;
    expect(apPrev.body).toBe("[docs]: https://secret.example");
    expect(
      (apPrev.hiddenContentWarnings ?? []).some(
        (w) => w.code === "markdown_reference_definition",
      ),
    ).toBe(true);
  });
});
