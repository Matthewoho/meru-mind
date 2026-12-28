import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { marked } from "marked";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalMindSurface,
  RemoteMindSurface,
  RULE_SUBTYPE_METHODOLOGY,
  collectDoctorGovernanceContext,
  collectWallRules,
  computeRecordContentSha256,
  computeRuleApprovalReviewSha,
  computeRuleApprovalReviewShaV1,
  computeRuleApprovalReviewShaV1WithVerdictBody,
  createMindEngine,
  createVisibilityHelpers,
  formatRuleApproveMarkdown,
  isAllowedSupersedeKind,
  isBindingRule,
  isMethodologyRule,
  resolveAccessScope,
  restoreWritablePermissions,
  runRealmDoctor,
  startMindServer,
  type Actor,
  type ApproveRuleCommitResult,
  type ApproveRulePreviewResult,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

const VALID_METHODOLOGY_ZH = [
  "## 何时用",
  "遇到反复出现的问题或架构取舍时使用。",
  "## 步骤",
  "1. 从这一个抽象到这一类。",
  "2. 找到结构根因。",
  "3. 设计让这一类不存在的防线。",
  "4. 最后修眼前这一个。",
  "## 完成定义",
  "输出结构防线并验证不再复发。",
  "## 受控入口",
  "无外部可执行入口（纯思考框架）。",
].join("\n");

const VALID_METHODOLOGY_EN = [
  "## When to use",
  "When preparing a production release.",
  "## Steps",
  "1. Verify commit SHA and image digest.",
  "2. Submit the build for approval.",
  "## Definition of Done",
  "Build ID recorded and awaiting human approval.",
  "## Controlled References",
  "opsworker/services/_docs/release-sop.md",
].join("\n");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function httpGetNoRedirect(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.resume();
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers }),
      );
    });
    req.on("error", reject);
  });
}

async function mintCookieSession(
  srv: MindServerHandle,
  humanToken: string,
): Promise<string> {
  const mintResp = await fetch(`${srv.url}/v1/ui/login-code`, {
    method: "POST",
    headers: { Authorization: `Bearer ${humanToken}` },
  });
  expect(mintResp.status).toBe(200);
  const { loginUrl } = (await mintResp.json()) as { loginUrl: string };
  const authResp = await httpGetNoRedirect(loginUrl, {
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
  });
  expect(authResp.status).toBe(302);
  const rawCookie = authResp.headers["set-cookie"];
  const first = Array.isArray(rawCookie) ? (rawCookie[0] ?? "") : (rawCookie ?? "");
  return first.split(";")[0]!;
}

async function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      !k.startsWith("MERU_MIND_")
    ) {
      cleanEnv[k] = v;
    }
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_BIN, ...args],
      { env: cleanEnv, timeout: 15000 },
    );
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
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
    const dir = tempDirs.pop()!;
    restoreWritablePermissions(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.9.5 Slice 1b — Methodology Subtype, --reclassify & Atomic Proposal Approve/Reject", () => {
  it("1. rule add --methodology & binding validation (local + HTTP /v1/rules, code points, 4 headings, strict subtype, idempotency, warn-only budgets)", async () => {
    const homeDir = makeTempDir("meru-v095-1b-add-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    const humanTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const cookiePair = await mintCookieSession(srv, humanTok.token);
    const remote = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: humanTok.token,
    });

    await remote.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Ops",
      scope: "Operations",
    });

    // Valid ZH methodology (## 受控入口) and EN methodology (## Controlled References)
    const methZh = await remote.addRule({
      in: "/",
      subtype: RULE_SUBTYPE_METHODOLOGY,
      title: "当遇到反复出现的问题 → 四步上层抽象思考法",
      body: VALID_METHODOLOGY_ZH,
    });
    expect(methZh.kind).toBe("rule");
    expect(methZh.extKind).toBe(RULE_SUBTYPE_METHODOLOGY);
    expect(isMethodologyRule(methZh)).toBe(true);
    expect(isBindingRule(methZh)).toBe(false);

    const methEn = await remote.addRule({
      in: "/ops",
      subtype: RULE_SUBTYPE_METHODOLOGY,
      title: "When releasing to prod -> controlled release flow",
      body: VALID_METHODOLOGY_EN,
    });
    expect(methEn.extKind).toBe(RULE_SUBTYPE_METHODOLOGY);

    // Valid alternate heading names: ## 受控引用 & ## DoD
    const methAlt = await remote.addRule({
      in: "/ops",
      subtype: RULE_SUBTYPE_METHODOLOGY,
      title: "When reviewing -> checklist",
      body: [
        "## When to Use",
        "Reviewing PRs",
        "## steps",
        "1. Read diff.",
        "## DoD",
        "All checks pass.",
        "## 受控引用",
        "docs/review.md",
      ].join("\n"),
    });
    expect(methAlt.extKind).toBe(RULE_SUBTYPE_METHODOLOGY);

    // Missing section heading fails (and headings inside fenced code blocks do NOT count!)
    const missingHeadingRes = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        subtype: RULE_SUBTYPE_METHODOLOGY,
        title: "Incomplete methodology",
        body: "## 何时用\nAlways\n```md\n## 步骤\n## 完成定义\n## 受控入口\n```",
      }),
    });
    expect(missingHeadingRes.status).toBe(400);
    const missingBody = (await missingHeadingRes.json()) as {
      error: string;
      message: string;
    };
    expect(missingBody.error).toBe("invalid_input");
    expect(missingBody.message).toMatch(/missing required/i);

    // Methodology length bounds: 160 emoji code points PASSES (UTF-16 length = 320!), 161 FAILS; >96 warns
    const emoji160 = "🚀".repeat(160);
    expect(emoji160.length).toBe(320);
    const meth160 = await remote.addRule({
      in: "/ops",
      subtype: RULE_SUBTYPE_METHODOLOGY,
      title: emoji160,
      body: VALID_METHODOLOGY_ZH,
    });
    expect(meth160.extKind).toBe(RULE_SUBTYPE_METHODOLOGY);
    expect(meth160.budgetWarnings?.some((w) => w.includes("advisory <= 96"))).toBe(
      true,
    );

    await expect(
      remote.addRule({
        in: "/ops",
        subtype: RULE_SUBTYPE_METHODOLOGY,
        title: "🚀".repeat(161),
        body: VALID_METHODOLOGY_ZH,
      }),
    ).rejects.toThrow(/160/);

    // Methodology body > 6000 warns, > 8000 fails
    const body6100 = `${VALID_METHODOLOGY_ZH}\n${"a".repeat(6050)}`;
    const methLong = await remote.addRule({
      in: "/ops",
      subtype: RULE_SUBTYPE_METHODOLOGY,
      title: "Long methodology advisory",
      body: body6100,
    });
    expect(
      methLong.budgetWarnings?.some((w) => w.includes("advisory <= 6000")),
    ).toBe(true);

    await expect(
      remote.addRule({
        in: "/ops",
        subtype: RULE_SUBTYPE_METHODOLOGY,
        title: "Too long methodology",
        body: `${VALID_METHODOLOGY_ZH}\n${"x".repeat(8001)}`,
      }),
    ).rejects.toThrow(/8000/);

    // Strict HTTP subtype validation: null, "", "bogus", 123 MUST return 400 (NEVER silently downgrade to binding!)
    for (const badSubtype of [null, "", "bogus", "binding", 123, {}]) {
      const r = await fetch(`${srv.url}/v1/rules`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          in: "/",
          subtype: badSubtype,
          title: "Should reject bad subtype",
          body: "Must not create a binding rule.",
        }),
      });
      expect(r.status, `subtype=${JSON.stringify(badSubtype)}`).toBe(400);
      const j = (await r.json()) as { error: string };
      expect(j.error).toBe("invalid_input");
    }

    // Non-boolean reclassify returns 400
    const badReclassify = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Bad reclassify",
        body: "Body",
        reclassify: "yes",
      }),
    });
    expect(badReclassify.status).toBe(400);

    // Cookie on POST /v1/rules returns 403
    const cookieAdd = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        title: "Cookie forbidden",
        body: "Must return 403",
      }),
    });
    expect(cookieAdd.status).toBe(403);

    // Binding rule validation: title >120 fails, multi-line title fails, body >1200 fails, secret fails, 652-char body PASSES!
    await expect(
      remote.addRule({
        in: "/",
        title: "A".repeat(121),
        body: "Short body.",
      }),
    ).rejects.toThrow(/120/);
    await expect(
      remote.addRule({
        in: "/",
        title: "Line 1\nLine 2",
        body: "Short body.",
      }),
    ).rejects.toThrow(/single line/i);
    await expect(
      remote.addRule({
        in: "/",
        title: "Valid title",
        body: "b".repeat(1201),
      }),
    ).rejects.toThrow(/1200/);
    await expect(
      remote.addRule({
        in: "/",
        title: "Secret rule disallowed",
        body: "Should fail.",
        sensitivity: "secret",
      }),
    ).rejects.toThrow(/secret/i);

    // /meru's 652-char binding rule body MUST succeed (with advisory >400 warning)
    const body652 = "规".repeat(652);
    const rule652 = await remote.addRule({
      in: "/ops",
      title: "652-char binding rule must pass",
      body: body652,
    });
    expect(isBindingRule(rule652)).toBe(true);
    expect(
      rule652.budgetWarnings?.some((w) => w.includes("advisory <= 400")),
    ).toBe(true);

    // Idempotency key with same key + different subtype MUST fail with IDEMPOTENCY_MISMATCH (409)
    const idem1 = await remote.addRule({
      in: "/ops",
      title: "Idempotent rule",
      body: VALID_METHODOLOGY_ZH,
      idempotencyKey: "idem-subtype-check-1",
    });
    expect(isBindingRule(idem1)).toBe(true);
    const idemConflict = await fetch(`${srv.url}/v1/rules`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/ops",
        subtype: RULE_SUBTYPE_METHODOLOGY,
        title: "Idempotent rule",
        body: VALID_METHODOLOGY_ZH,
        idempotencyKey: "idem-subtype-check-1",
      }),
    });
    expect(idemConflict.status).toBe(409);
    expect(((await idemConflict.json()) as { error: string }).error).toBe(
      "idempotency_mismatch",
    );

    // Warn-only root binding budget: >4 advisory, >7 over-budget, NEVER hard-blocks!
    // (Note: methZh in "/" is a methodology, so it must NOT count toward rootUnboundOwn!)
    for (let i = 1; i <= 8; i += 1) {
      const r = await remote.addRule({
        in: "/",
        title: `Root binding rule #${i}`,
        body: `Must obey root invariant #${i}.`,
      });
      expect(r.ruleBudget?.rootUnboundOwn).toBe(i);
      expect(r.ruleBudget?.own).toBe(i);
      expect(r.ruleBudget?.ownLimit).toBe(7);
      if (i <= 4) {
        expect(r.budgetWarnings ?? []).toEqual([]);
      } else if (i <= 7) {
        expect(
          r.budgetWarnings?.some((w) => w.includes("advisory > 4")),
        ).toBe(true);
      } else {
        expect(
          r.budgetWarnings?.some((w) => w.includes("over budget > 7")),
        ).toBe(true);
      }
    }
  });

  it("2. Same-subtype supersedes enforced by default; explicit --reclassify downgrades binding -> methodology and preserves chain", async () => {
    const homeDir = makeTempDir("meru-v095-1b-reclassify-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ReclassifyOrg",
      policy: "tree",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const surface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: human,
        boundRealmId: rootRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    // Seed a "/" binding rule (just like Four-Step Thinking rec_65ba556c039a4b27)
    const fourStepBinding = await surface.addRule({
      in: "/",
      title: "问题先走四步上层抽象思考",
      body: "碰到 bug 或取舍时先走四步上层抽象思考法。",
    });
    expect(isBindingRule(fourStepBinding)).toBe(true);

    // Attempt cross-subtype supersede WITHOUT --reclassify -> MUST fail with accurate try: hint preserving --methodology!
    let caughtErr: unknown;
    try {
      await surface.addRule({
        in: "/",
        subtype: RULE_SUBTYPE_METHODOLOGY,
        supersedes: [fourStepBinding.id],
        title: "当遇到 bug、事故或架构取舍 → 四步上层抽象思考法",
        body: VALID_METHODOLOGY_ZH,
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeDefined();
    const errObj = caughtErr as {
      code?: string;
      message?: string;
      details?: { reason?: string; try?: string };
    };
    expect(errObj.code).toBe("INVALID_INPUT");
    expect(errObj.details?.reason).toBe("rule_subtype_mismatch");
    expect(errObj.details?.try).toContain("--methodology");
    expect(errObj.details?.try).toContain("--reclassify");

    // Reclassify binding -> methodology WITH explicit reclassify: true -> SUCCEEDS!
    const fourStepMeth = await surface.addRule({
      in: "/",
      subtype: RULE_SUBTYPE_METHODOLOGY,
      reclassify: true,
      supersedes: [fourStepBinding.id],
      title: "当遇到 bug、事故或架构取舍 → 四步上层抽象思考法",
      body: VALID_METHODOLOGY_ZH,
    });
    expect(isMethodologyRule(fourStepMeth)).toBe(true);
    expect(fourStepMeth.supersedesIds).toEqual([fourStepBinding.id]);

    // Old binding rule is superseded and chain is intact
    const oldReloaded = engine.db.getRecord(fourStepBinding.id)!;
    expect(oldReloaded.status).toBe("superseded");
    expect(oldReloaded.supersededById).toBe(fourStepMeth.id);

    // Wall rules in "/" now have 0 binding rules (old binding superseded, new methodology excluded!)
    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: rootRealm.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const vis = createVisibilityHelpers({
      db: engine.db,
      realms,
      mounts,
      actor: human,
      viewerRealmId: rootRealm.id,
      scope,
    });
    const wall = collectWallRules({
      db: engine.db,
      realms,
      orgId: org.id,
      targetRealmId: rootRealm.id,
      scope,
      vis,
      sanitizedVisibleObjects: [],
    });
    expect(wall).toEqual([]);

    // Reverse direction: methodology -> binding without --reclassify fails; with --reclassify succeeds!
    await expect(
      surface.addRule({
        in: "/",
        supersedes: [fourStepMeth.id],
        title: "Promoted back to binding rule",
        body: "Must obey unconditionally.",
      }),
    ).rejects.toThrow(/--reclassify/);

    const promotedBack = await surface.addRule({
      in: "/",
      reclassify: true,
      supersedes: [fourStepMeth.id],
      title: "Promoted back to binding rule",
      body: "Must obey unconditionally.",
    });
    expect(isBindingRule(promotedBack)).toBe(true);
    expect(promotedBack.supersedesIds).toEqual([fourStepMeth.id]);
    expect(engine.db.getRecord(fourStepMeth.id)!.supersededById).toBe(
      promotedBack.id,
    );
  });

  it("3. Atomic rule approve: preview (0 writes), object link invalidates reviewSha (409 review_stale), invisible-binding guard, exact replay, concurrent conflict, and rollback on 2nd-write fault", async () => {
    const homeDir = makeTempDir("meru-v095-1b-approve-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    const rootHumanTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const rootHuman2Tok = srv.createToken({
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
    });
    const rootSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootHumanTok.token,
    });
    const rootSurf2 = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: rootHuman2Tok.token,
    });
    await rootSurf.setOrgPolicy({ policy: "tree" });

    const realmA = await rootSurf.createRealm({
      parentRef: "/",
      slug: "team-a",
      name: "Team A",
      scope: "Team A",
    });
    const realmB = await rootSurf.createRealm({
      parentRef: "/",
      slug: "team-b",
      name: "Team B",
      scope: "Team B",
    });

    const teamAHumanTok = srv.createToken({
      actorId: "bob",
      actorKind: "human",
      boundRealmId: realmA.id,
    });
    const teamAAgentTok = srv.createToken({
      actorId: "agent-a",
      actorKind: "agent",
      boundRealmId: realmA.id,
    });
    const teamBHumanTok = srv.createToken({
      actorId: "carol",
      actorKind: "human",
      boundRealmId: realmB.id,
    });
    const teamASurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: teamAHumanTok.token,
    });
    const teamAAgent = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: teamAAgentTok.token,
    });
    const teamBSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: teamBHumanTok.token,
    });

    const apiObj = (
      await teamASurf.createObject({
        in: "/team-a",
        kind: "service",
        name: "api",
      })
    ).object;
    const workerObj = (
      await teamASurf.createObject({
        in: "/team-a",
        kind: "service",
        name: "worker",
      })
    ).object;
    const hiddenObjB = (
      await teamBSurf.createObject({
        in: "/team-b",
        kind: "service",
        name: "secret-b",
      })
    ).object;

    // (A) Preview -> object link mutates bindings -> stale reviewSha rejected with 409 review_stale!
    const prop1 = (
      await teamAAgent.write({
        in: "/team-a",
        kind: "proposal",
        title: "API deploys must verify digest",
        body: "Always verify immutable image digest before deploying service:api.",
        about: ["service:api"],
      })
    ).record;

    const beforeRecordsCount = srv.engine.db.listAllRecords().length;
    const preview1 = (await teamASurf.approveRule({
      mode: "preview",
      proposalId: prop1.id,
    })) as ApproveRulePreviewResult;
    expect(preview1.preview).toBe(true);
    expect(preview1.reviewSha).toMatch(/^[0-9a-f]{64}$/);
    expect(preview1.isRealmWall).toBe(false);
    expect(preview1.bindings.objectIds).toEqual([apiObj.id]);
    expect(preview1.confirmCommand).toContain("--sha ");
    // Zero DB writes on preview!
    expect(srv.engine.db.listAllRecords().length).toBe(beforeRecordsCount);

    // Agent adds another object link AFTER human previewed!
    await teamAAgent.linkObject({
      entryId: prop1.id,
      objectRef: workerObj.id,
    });

    const staleRes = await fetch(`${srv.url}/v1/rules/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teamAHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "commit",
        proposalId: prop1.id,
        reviewSha: preview1.reviewSha.slice(0, 16),
      }),
    });
    expect(staleRes.status).toBe(409);
    const staleJson = (await staleRes.json()) as {
      error: string;
      details?: { reason?: string };
      try?: string;
    };
    expect(staleJson.error).toBe("conflict");
    expect(staleJson.details?.reason).toBe("review_stale");
    expect(staleJson.try).toContain("--preview");

    // Re-preview picks up new bindings and changes reviewSha
    const preview1b = (await teamASurf.approveRule({
      mode: "preview",
      proposalId: prop1.id,
    })) as ApproveRulePreviewResult;
    expect(preview1b.reviewSha).not.toBe(preview1.reviewSha);
    expect(preview1b.bindings.objectIds).toEqual([apiObj.id, workerObj.id].sort());

    // (B) Invisible-binding guard: proposal in /team-a linked by root admin to hidden /team-b object!
    // Bob (bound to /team-a) CANNOT see hiddenObjB -> MUST be refused on preview & commit!
    const propHiddenBound = (
      await teamAAgent.write({
        in: "/team-a",
        kind: "proposal",
        title: "Partially visible proposal",
        body: "Must never flatten hidden binding into a wall rule.",
      })
    ).record;
    // Link directly to hiddenObjB in /team-b (as org-root human admin)
    await rootSurf.linkObject({
      entryId: propHiddenBound.id,
      objectRef: hiddenObjB.id,
    });

    const hiddenPreviewRes = await fetch(`${srv.url}/v1/rules/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teamAHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "preview",
        proposalId: propHiddenBound.id,
      }),
    });
    expect(hiddenPreviewRes.status).toBe(403);
    const hiddenPreviewJson = (await hiddenPreviewRes.json()) as {
      details?: { reason?: string };
    };
    expect(hiddenPreviewJson.details?.reason).toBe("invisible_proposal_binding");

    // (C) Exact replay + concurrent/different-intent conflict + expectedHead CAS on revision!
    const existingRootRule = await rootSurf.addRule({
      in: "/",
      title: "Root CI invariant v1",
      body: "All merges must pass unit tests.",
    });
    const rootProposal = (
      await rootSurf.write({
        in: "/",
        kind: "proposal",
        title: "Root CI invariant v2",
        body: "All merges must pass unit tests and static gates.",
        about: ["none"],
      })
    ).record;

    // Preview revision of existingRootRule
    const revPreview = (await rootSurf.approveRule({
      mode: "preview",
      proposalId: rootProposal.id,
      supersedes: [existingRootRule.id],
      expectedHead: existingRootRule.id,
    })) as ApproveRulePreviewResult;
    expect(revPreview.preview).toBe(true);
    expect(revPreview.supersedes).toHaveLength(1);
    expect(revPreview.supersedes[0]!.id).toBe(existingRootRule.id);

    // expectedHead: null MUST be rejected when supersedes is non-empty!
    const badExpHead = await fetch(`${srv.url}/v1/rules/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "commit",
        proposalId: rootProposal.id,
        supersedes: [existingRootRule.id],
        expectedHead: null,
        reviewSha: revPreview.reviewSha,
      }),
    });
    expect(badExpHead.status).toBe(409);

    // Commit by Human 1 (matthew)
    const revCommit = (await rootSurf.approveRule({
      mode: "commit",
      proposalId: rootProposal.id,
      supersedes: [existingRootRule.id],
      expectedHead: existingRootRule.id,
      reviewSha: revPreview.reviewSha.slice(0, 14),
    })) as ApproveRuleCommitResult;
    expect(revCommit.preview).toBe(false);
    expect(revCommit.replayed).toBe(false);
    expect(revCommit.rule.supersedesIds).toEqual([existingRootRule.id]);
    expect(revCommit.rule.refs).toContain(rootProposal.id);
    expect(revCommit.closure.kind).toBe("verdict");
    expect(revCommit.closure.supersedesIds).toEqual([rootProposal.id]);

    // Exact replay by SAME human (matthew) even though BOTH rootProposal and existingRootRule are now superseded!
    const replayRes = (await rootSurf.approveRule({
      mode: "commit",
      proposalId: rootProposal.id,
      supersedes: [existingRootRule.id],
      expectedHead: existingRootRule.id,
      reviewSha: revPreview.reviewSha.slice(0, 14),
    })) as ApproveRuleCommitResult;
    expect(replayRes.replayed).toBe(true);
    expect(replayRes.ruleId).toBe(revCommit.ruleId);
    expect(replayRes.closureId).toBe(revCommit.closureId);

    // Second human (alice) attempting to approve the same proposal MUST get 409 CONFLICT!
    const secondHumanRes = await fetch(`${srv.url}/v1/rules/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootHuman2Tok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "commit",
        proposalId: rootProposal.id,
        supersedes: [existingRootRule.id],
        expectedHead: existingRootRule.id,
        reviewSha: revPreview.reviewSha,
      }),
    });
    expect(secondHumanRes.status).toBe(409);

    // Same human with DIFFERENT intent (changed title) MUST get 409 CONFLICT!
    const diffIntentRes = await fetch(`${srv.url}/v1/rules/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rootHumanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        mode: "commit",
        proposalId: rootProposal.id,
        title: "Different title after approval",
        supersedes: [existingRootRule.id],
        reviewSha: revPreview.reviewSha,
      }),
    });
    expect(diffIntentRes.status).toBe(409);

    // Strictly 1 new rule referencing rootProposal and 1 verdict superseding rootProposal!
    const allRecs = srv.engine.db.listAllRecords();
    const rulesFromProp = allRecs.filter(
      (r) => r.kind === "rule" && r.refs.includes(rootProposal.id),
    );
    const verdictsForProp = allRecs.filter(
      (r) => r.kind === "verdict" && r.supersedesIds.includes(rootProposal.id),
    );
    expect(rulesFromProp).toHaveLength(1);
    expect(verdictsForProp).toHaveLength(1);

    // (D) Forced fault on 2nd write (verdict insert) MUST roll back entire BEGIN IMMEDIATE transaction!
    const propFault = (
      await teamAAgent.write({
        in: "/team-a",
        kind: "proposal",
        title: "Atomicity rollback test",
        body: "If verdict insert fails, rule insert must roll back completely.",
      })
    ).record;
    const faultPreview = (await teamASurf.approveRule({
      mode: "preview",
      proposalId: propFault.id,
    })) as ApproveRulePreviewResult;

    const seqBeforeFault = srv.engine.db.getLatestChangeLogSeq(srv.orgId);
    const origInsertRecord = srv.engine.db.insertRecord.bind(srv.engine.db);
    let injected = false;
    srv.engine.db.insertRecord = (rec) => {
      if (rec.kind === "verdict" && !injected) {
        injected = true;
        throw new Error("Simulated SQLite fault on 2nd write (verdict)");
      }
      return origInsertRecord(rec);
    };
    try {
      await expect(
        teamASurf.approveRule({
          mode: "commit",
          proposalId: propFault.id,
          reviewSha: faultPreview.reviewSha,
        }),
      ).rejects.toThrow(/Simulated SQLite fault|invalid_input/i);
    } finally {
      srv.engine.db.insertRecord = origInsertRecord;
    }
    expect(injected).toBe(true);

    // Verify complete rollback: 0 rules written for propFault, proposal STILL active & unsuperseded, 0 change_log rows added!
    const rulesForFault = srv.engine.db
      .listAllRecords()
      .filter((r) => r.kind === "rule" && r.refs.includes(propFault.id));
    expect(rulesForFault).toHaveLength(0);
    const reloadedPropFault = srv.engine.db.getRecord(propFault.id)!;
    expect(reloadedPropFault.status).toBe("active");
    expect(reloadedPropFault.supersededById).toBeNull();
    expect(srv.engine.db.getLatestChangeLogSeq(srv.orgId)).toBe(seqBeforeFault);
    // Keep reference to rootSurf2 used
    expect(rootSurf2.mode).toBe("remote");
  });

  it("4. 6-spot closure check for approve & reject (attachment NOT copied, realm & object recentProposals cleared, unfiledCount stable, changes log, cross-realm verdict placement)", async () => {
    const homeDir = makeTempDir("meru-v095-1b-6spot-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    const humanTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const agentTok = srv.createToken({
      actorId: "agent-worker",
      actorKind: "agent",
    });
    const humanSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: humanTok.token,
    });
    const agentSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: agentTok.token,
    });

    await humanSurf.createRealm({
      parentRef: "/",
      slug: "ops",
      name: "Ops",
      scope: "Ops",
    });
    await humanSurf.createObject({
      in: "/ops",
      kind: "service",
      name: "gateway",
    });

    // Upload an attachment onto an object-bound proposal in /ops
    const attBytes = Buffer.from("Evidence screenshot payload for proposal\n", "utf8");
    const attSha = crypto.createHash("sha256").update(attBytes).digest("hex");
    const ticket = await agentSurf.createUploadTicket({
      filename: "evidence.txt",
      mime: "text/plain",
      bytes: attBytes.length,
      sha256: attSha,
    });
    const putResp = await fetch(ticket.uploadUrl, {
      method: "PUT",
      headers: {
        ...ticket.headers,
        "Content-Length": String(attBytes.length),
      },
      body: attBytes,
    });
    expect(putResp.status).toBe(200);

    const boundProp = (
      await agentSurf.write({
        in: "/ops",
        kind: "proposal",
        title: "Gateway must enforce TLS 1.3",
        body: "Reject TLS < 1.3 on gateway ingress.",
        about: ["service:gateway"],
        attachments: [
          { uploadId: ticket.uploadId, caption: "TLS audit report" },
        ],
      })
    ).record;

    // Verify proposal appears in BOTH realm brief recentProposals/pendingQuestions AND object card recentProposals/pendingDecisions
    const briefBefore = await humanSurf.show({ ref: "/ops" });
    expect(briefBefore.refType).toBe("realm");
    if (briefBefore.refType === "realm") {
      expect(
        briefBefore.brief.upperLedger.recentProposals.items.map((p) => p.id),
      ).toContain(boundProp.id);
      expect(
        briefBefore.brief.upperLedger.pendingQuestions.items.map((p) => p.id),
      ).toContain(boundProp.id);
    }
    const objBefore = await humanSurf.show({ ref: "service:gateway" });
    expect(objBefore.refType).toBe("object");
    if (objBefore.refType === "object") {
      expect(
        objBefore.card.recentProposals.items.map((p) => p.id),
      ).toContain(boundProp.id);
      expect(
        objBefore.card.pendingDecisions.items.map((p) => p.id),
      ).toContain(boundProp.id);
    }

    // Preview & approve boundProp (with attachment)
    const boundPreview = (await humanSurf.approveRule({
      mode: "preview",
      proposalId: boundProp.id,
    })) as ApproveRulePreviewResult;
    expect(boundPreview.reviewedAttachments).toHaveLength(1);
    expect(boundPreview.reviewedAttachments[0]!.sha256).toBe(attSha);

    const seqBeforeApprove = srv.engine.db.getLatestChangeLogSeq(srv.orgId);
    const boundCommit = (await humanSurf.approveRule({
      mode: "commit",
      proposalId: boundProp.id,
      reviewSha: boundPreview.reviewSha,
    })) as ApproveRuleCommitResult;

    // Spot 1: Proposal readable by ID with supersededById === closureId
    const propShow = await humanSurf.show({ ref: boundProp.id });
    expect(propShow.refType).toBe("entry");
    if (propShow.refType === "entry") {
      expect(propShow.entry.record?.status).toBe("superseded");
      expect(propShow.entry.record?.supersededById).toBe(boundCommit.closureId);
    }

    // Spot 2: New rule predecessor is ONLY old rule (here []), refs contains proposalId, attachments NOT copied!
    expect(boundCommit.rule.supersedesIds).toEqual([]);
    expect(boundCommit.rule.refs).toContain(boundProp.id);
    expect(
      srv.engine.db.listEntryBlobsByEntryId(boundCommit.ruleId, false),
    ).toEqual([]);
    expect(
      srv.engine.db.listEntryBlobsByEntryId(boundProp.id, false),
    ).toHaveLength(1);

    // Spot 3: Proposal disappears from realm recentProposals/pendingQuestions AND object recentProposals/pendingDecisions
    const briefAfter = await humanSurf.show({ ref: "/ops" });
    if (briefAfter.refType === "realm") {
      expect(
        briefAfter.brief.upperLedger.recentProposals.items.map((p) => p.id),
      ).not.toContain(boundProp.id);
      expect(
        briefAfter.brief.upperLedger.pendingQuestions.items.map((p) => p.id),
      ).not.toContain(boundProp.id);
    }
    const objAfter = await humanSurf.show({ ref: "service:gateway" });
    if (objAfter.refType === "object") {
      expect(
        objAfter.card.recentProposals.items.map((p) => p.id),
      ).not.toContain(boundProp.id);
      expect(
        objAfter.card.pendingDecisions.items.map((p) => p.id),
      ).not.toContain(boundProp.id);
    }

    // Spot 5: changes log records BOTH new rule and closing verdict under same approving human!
    const changesAfter = await humanSurf.changes({ sinceSeq: seqBeforeApprove });
    const ruleChange = changesAfter.entries.find(
      (c) => c.entityId === boundCommit.ruleId,
    );
    const closureChange = changesAfter.entries.find(
      (c) => c.entityId === boundCommit.closureId,
    );
    expect(ruleChange?.actorId).toBe("matthew");
    expect(closureChange?.actorId).toBe("matthew");

    // Spot 4: Unbound root proposal approval AND rejection MUST NOT inflate unfiledCount (aboutExplicitNone: true)!
    const rootBriefBefore = await humanSurf.show({ ref: "/" });
    const unfiledBefore =
      rootBriefBefore.refType === "realm"
        ? (rootBriefBefore.brief.unfiledCount ?? 0)
        : 0;

    // Unbound proposal in "/" (note: proposals written without --about ARE unfiled until superseded;
    // once superseded by verdict with aboutExplicitNone: true, net unfiledCount MUST return to baseline <= unfiledBefore!)
    const unboundApproveProp = (
      await agentSurf.write({
        in: "/",
        kind: "proposal",
        title: "Root wall rule proposal",
        body: "Always log production changes.",
      })
    ).record;
    const unboundPrev = (await humanSurf.approveRule({
      mode: "preview",
      proposalId: unboundApproveProp.id,
    })) as ApproveRulePreviewResult;
    expect(unboundPrev.isRealmWall).toBe(true);
    const unboundCommit = (await humanSurf.approveRule({
      mode: "commit",
      proposalId: unboundApproveProp.id,
      reviewSha: unboundPrev.reviewSha,
    })) as ApproveRuleCommitResult;
    expect(unboundCommit.closure.aboutExplicitNone).toBe(true);

    const rootBriefAfterApprove = await humanSurf.show({ ref: "/" });
    const unfiledAfterApprove =
      rootBriefAfterApprove.refType === "realm"
        ? (rootBriefAfterApprove.brief.unfiledCount ?? 0)
        : -1;
    expect(unfiledAfterApprove).toBe(unfiledBefore);

    // Spot 6: rule reject closes unbound proposal cleanly with 0 rules written & unfiledCount unchanged!
    const unboundRejectProp = (
      await agentSurf.write({
        in: "/",
        kind: "proposal",
        title: "Noisy proposal to reject",
        body: "Not needed.",
      })
    ).record;
    const rulesBeforeReject = srv.engine.db
      .listAllRecords()
      .filter((r) => r.kind === "rule").length;

    const rejectRes = await humanSurf.rejectRule({
      proposalId: unboundRejectProp.id,
      reason: "Out of scope for global root rules.",
    });
    expect(rejectRes.replayed).toBe(false);
    expect(rejectRes.closure.kind).toBe("verdict");
    expect(rejectRes.closure.payload.outcome).toBe("rejected");
    expect(rejectRes.closure.aboutExplicitNone).toBe(true);
    expect(
      srv.engine.db.getRecord(unboundRejectProp.id)!.supersededById,
    ).toBe(rejectRes.closureId);
    expect(
      srv.engine.db.listAllRecords().filter((r) => r.kind === "rule").length,
    ).toBe(rulesBeforeReject);

    // Exact replay on reject returns replayed: true
    const rejectReplay = await humanSurf.rejectRule({
      proposalId: unboundRejectProp.id,
      reason: "Out of scope for global root rules.",
    });
    expect(rejectReplay.replayed).toBe(true);
    expect(rejectReplay.closureId).toBe(rejectRes.closureId);

    // Different reason on already-rejected proposal -> 409 CONFLICT
    const rejectDiffReason = await fetch(`${srv.url}/v1/rules/reject`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        proposalId: unboundRejectProp.id,
        reason: "Different reason",
      }),
    });
    expect(rejectDiffReason.status).toBe(409);

    const rootBriefAfterReject = await humanSurf.show({ ref: "/" });
    if (rootBriefAfterReject.refType === "realm") {
      expect(rootBriefAfterReject.brief.unfiledCount ?? 0).toBe(unfiledBefore);
      expect(
        rootBriefAfterReject.brief.upperLedger.recentProposals.items.map(
          (p) => p.id,
        ),
      ).not.toContain(unboundRejectProp.id);
    }

    // Cross-realm approval (open mode): proposal in /ops promoted to / -> rule in /, verdict in /ops!
    const crossProp = (
      await agentSurf.write({
        in: "/ops",
        kind: "proposal",
        title: "Cross-realm global rule",
        body: "Never commit credentials.",
      })
    ).record;
    const crossPrev = (await humanSurf.approveRule({
      mode: "preview",
      proposalId: crossProp.id,
      in: "/",
    })) as ApproveRulePreviewResult;
    expect(crossPrev.proposalRealmPath).toBe("/ops");
    expect(crossPrev.targetRealmPath).toBe("/");
    const crossCommit = (await humanSurf.approveRule({
      mode: "commit",
      proposalId: crossProp.id,
      in: "/",
      reviewSha: crossPrev.reviewSha,
    })) as ApproveRuleCommitResult;
    expect(crossCommit.rule.realmId).toBe(crossPrev.targetRealmId);
    expect(crossCommit.closure.realmId).toBe(crossPrev.proposalRealmId);
    expect(crossCommit.closure.refs).toContain(crossCommit.ruleId);
    const opsAfterCross = await humanSurf.show({ ref: "/ops" });
    if (opsAfterCross.refType === "realm") {
      expect(
        opsAfterCross.brief.upperLedger.recentProposals.items.map((p) => p.id),
      ).not.toContain(crossProp.id);
    }
  });

  it("5. Security boundaries: isAllowedSupersedeKind unchanged, ordinary verdict->proposal rejected, Cookie 403 zero-oracle on approve/reject, agent forged verdict has zero effect", async () => {
    // 5a. isAllowedSupersedeKind strictly unchanged
    expect(isAllowedSupersedeKind("verdict", "proposal")).toBe(false);
    expect(isAllowedSupersedeKind("verdict", "rule")).toBe(false);
    expect(isAllowedSupersedeKind("rule", "verdict")).toBe(false);
    expect(isAllowedSupersedeKind("rule", "rule")).toBe(true);

    const homeDir = makeTempDir("meru-v095-1b-sec-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);
    const rootRealmId = srv.engine.db
      .listRealms(srv.orgId)
      .find((r) => r.parentId === null)!.id;

    const humanTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const agentTok = srv.createToken({
      actorId: "agent-1",
      actorKind: "agent",
    });
    const cookiePair = await mintCookieSession(srv, humanTok.token);
    const agentSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: agentTok.token,
    });

    const prop = (
      await agentSurf.write({
        in: "/",
        kind: "proposal",
        title: "Proposal for security test",
        body: "Must not be superseded by ordinary verdict write.",
      })
    ).record;

    // 5b. Ordinary write --kind verdict --supersedes <proposal> MUST STILL FAIL!
    await expect(
      agentSurf.write({
        in: "/",
        kind: "verdict",
        title: "Illegal verdict supersede",
        body: "Attempting to bypass controlled closure.",
        supersedes: [prop.id],
      }),
    ).rejects.toThrow(/cannot supersede/i);

    // 5c. Cookie on /v1/rules/approve (preview & commit) AND /v1/rules/reject returns 403 even for nonexistent IDs (zero oracle!)
    for (const [ep, body] of [
      ["/v1/rules/approve", { mode: "preview", proposalId: "rec_does_not_exist_12345" }],
      ["/v1/rules/approve", { mode: "commit", proposalId: "rec_does_not_exist_12345", reviewSha: "0123456789abcdef" }],
      ["/v1/rules/approve", { mode: "preview", proposalId: prop.id }],
      ["/v1/rules/reject", { proposalId: "rec_does_not_exist_12345", reason: "nope" }],
      ["/v1/rules/reject", { proposalId: prop.id, reason: "nope" }],
    ] as const) {
      const r = await fetch(`${srv.url}${ep}`, {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          Origin: srv.url,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(r.status, `cookie ${ep} ${JSON.stringify(body)}`).toBe(403);
      const j = (await r.json()) as { error: string; try?: string };
      expect(j.error).toBe("forbidden");
      expect(j.try).toContain("meru-mind rule");
    }

    // 5d. Agent Bearer token on approve & reject gets 403
    for (const [ep, body] of [
      ["/v1/rules/approve", { mode: "preview", proposalId: prop.id }],
      ["/v1/rules/reject", { proposalId: prop.id, reason: "agent attempt" }],
    ] as const) {
      const r = await fetch(`${srv.url}${ep}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentTok.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(r.status, `agent ${ep}`).toBe(403);
    }

    // 5e. Agent forging a verdict with payload { outcome: "approved", ruleId: ... } has ZERO effect on isBindingRule / collectWallRules / doctor!
    const forgedVerdict = await srv.engine.ledger.appendRecord({
      actor: { id: "agent-1", kind: "agent" },
      viewerRealmId: rootRealmId,
      kind: "verdict",
      title: "Approved rule rec_forged",
      payload: {
        body: "Forged approval",
        proposalId: prop.id,
        outcome: "approved",
        ruleId: "rec_forged_does_not_exist",
      },
      refs: [prop.id],
    });
    expect(isBindingRule(forgedVerdict)).toBe(false);

    const realms = srv.engine.db.listRealms();
    const mounts = srv.engine.db.listMounts();
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: rootRealmId,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const vis = createVisibilityHelpers({
      db: srv.engine.db,
      realms,
      mounts,
      actor: { id: "agent-1", kind: "agent" },
      viewerRealmId: rootRealmId,
      scope,
    });
    const wall = collectWallRules({
      db: srv.engine.db,
      realms,
      orgId: srv.orgId,
      targetRealmId: rootRealmId,
      scope,
      vis,
      sanitizedVisibleObjects: [],
    });
    expect(wall).toEqual([]);

    // Seed 20 conclusions so doctor evaluates zero_rules_org, proving the forged verdict is NOT counted as a binding rule!
    for (let i = 0; i < 20; i += 1) {
      await srv.engine.ledger.appendRecord({
        actor: { id: "agent-1", kind: "agent" },
        viewerRealmId: rootRealmId,
        kind: "finding",
        title: `Finding ${i}`,
        payload: { body: `Observation ${i}` },
      });
    }
    const humanSurfSec = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: humanTok.token,
    });
    const tree = await humanSurfSec.tree({ depth: "all" });
    const docReport = runRealmDoctor(tree);
    expect(docReport.summary.totalDirectRules).toBe(0);
    expect(docReport.findings.some((f) => f.code === "zero_rules_org")).toBe(
      true,
    );

    // 5f. THREAT_MODEL.md explicitly lists approve & reject in Cookie boundary
    const threatModel = fs.readFileSync(
      path.resolve(import.meta.dirname, "..", "THREAT_MODEL.md"),
      "utf8",
    );
    expect(threatModel).toContain("/v1/rules/approve");
    expect(threatModel).toContain("/v1/rules/reject");
  });

  it("6. Local & Remote CLI parity: rule add --methodology/--reclassify, rule approve (non-TTY preview -> --sha commit), rule reject, help budget <= 30", async () => {
    // 6a. Help gates
    const topHelp = await runCli(["--help"]);
    expect(topHelp.code).toBe(0);
    expect(topHelp.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(30);

    const ruleHelp = await runCli(["rule", "--help"]);
    expect(ruleHelp.code).toBe(0);
    expect(ruleHelp.stdout).toContain("approve");
    expect(ruleHelp.stdout).toContain("reject");
    expect(ruleHelp.stdout).toContain("--methodology");
    expect(ruleHelp.stdout).toContain("--reclassify");

    // 6b. Local CLI flow
    const localHome = makeTempDir("meru-v095-1b-cli-local-");
    const initRes = await runCli([
      "admin",
      "init",
      "--home",
      localHome,
      "--org",
      "CliLocalOrg",
      "--policy",
      "open",
      "--as-human",
    ]);
    expect(initRes.code).toBe(0);

    const addBinding = await runCli([
      "rule",
      "add",
      "--home",
      localHome,
      "--in",
      "/",
      "--title",
      "Old binding rule",
      "--body",
      "Must be reclassified.",
      "--as-human",
      "--json",
    ]);
    expect(addBinding.code).toBe(0);
    const oldRule = JSON.parse(addBinding.stdout) as { id: string };

    // Local CLI rule add --methodology --reclassify
    const addMeth = await runCli([
      "rule",
      "add",
      "--home",
      localHome,
      "--in",
      "/",
      "--methodology",
      "--reclassify",
      "--supersedes",
      oldRule.id,
      "--title",
      "When debugging -> structured methodology",
      "--body",
      VALID_METHODOLOGY_ZH,
      "--as-human",
      "--json",
    ]);
    expect(addMeth.code).toBe(0);
    const newMeth = JSON.parse(addMeth.stdout) as { id: string; extKind: string };
    expect(newMeth.extKind).toBe(RULE_SUBTYPE_METHODOLOGY);

    // Local CLI write proposal -> non-TTY rule approve without --sha previews (0 writes!) -> commit with --sha!
    const writeProp = await runCli([
      "write",
      "--home",
      localHome,
      "--in",
      "/",
      "--kind",
      "proposal",
      "--title",
      "CLI approved rule",
      "--body",
      "Never skip CI.",
      "--json",
    ]);
    expect(writeProp.code).toBe(0);
    const cliProp = JSON.parse(writeProp.stdout) as { id: string };

    // Non-TTY without --sha MUST default to preview with 0 writes!
    const previewCli = await runCli([
      "rule",
      "approve",
      cliProp.id,
      "--home",
      localHome,
      "--expect-head",
      "none",
      "--as-human",
      "--json",
    ]);
    expect(previewCli.code).toBe(0);
    const prevJson = JSON.parse(previewCli.stdout) as ApproveRulePreviewResult;
    expect(prevJson.preview).toBe(true);
    expect(prevJson.expectedHead).toBeNull();
    expect(prevJson.confirmCommand).toContain("--expect-head none");
    expect(prevJson.confirmCommand).toContain("--sha ");
    expect(prevJson.confirmCommand).toContain("--as-human");

    const commitCli = await runCli([
      "rule",
      "approve",
      cliProp.id,
      "--home",
      localHome,
      "--sha",
      prevJson.reviewSha.slice(0, 16),
      "--expect-head",
      "none",
      "--as-human",
      "--json",
    ]);
    expect(commitCli.code).toBe(0);
    const commitJson = JSON.parse(commitCli.stdout) as ApproveRuleCommitResult;
    expect(commitJson.preview).toBe(false);
    expect(commitJson.replayed).toBe(false);
    expect(commitJson.ruleId).toMatch(/^rec_/);
    expect(commitJson.closureId).toMatch(/^rec_/);

    // Local CLI rule reject
    const writeProp2 = await runCli([
      "write",
      "--home",
      localHome,
      "--in",
      "/",
      "--kind",
      "proposal",
      "--title",
      "CLI rejected proposal",
      "--body",
      "Reject me.",
      "--json",
    ]);
    expect(writeProp2.code).toBe(0);
    const cliProp2 = JSON.parse(writeProp2.stdout) as { id: string };
    const rejectCli = await runCli([
      "rule",
      "reject",
      cliProp2.id,
      "--home",
      localHome,
      "--reason",
      "Not needed",
      "--as-human",
      "--json",
    ]);
    expect(rejectCli.code).toBe(0);
    const rejectJson = JSON.parse(rejectCli.stdout) as {
      proposalId: string;
      closureId: string;
      replayed: boolean;
    };
    expect(rejectJson.proposalId).toBe(cliProp2.id);
    expect(rejectJson.replayed).toBe(false);

    // 6c. Remote CLI flow (and rejecting --as-human on remote CLI!)
    const remoteHome = makeTempDir("meru-v095-1b-cli-remote-");
    const srv = await startMindServer({
      homeDir: remoteHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);
    const humanTok = srv.createToken({
      actorId: "matthew",
      actorKind: "human",
      actorRole: "admin",
    });
    const remoteEnv = {
      MERU_MIND_URL: srv.url,
      MERU_MIND_TOKEN: humanTok.token,
    };

    const remotePropRes = await runCli(
      [
        "write",
        "--in",
        "/",
        "--kind",
        "proposal",
        "--title",
        "Remote approved methodology",
        "--body",
        VALID_METHODOLOGY_EN,
        "--json",
      ],
      remoteEnv,
    );
    expect(remotePropRes.code).toBe(0);
    const remoteProp = JSON.parse(remotePropRes.stdout) as { id: string };

    // Remote CLI MUST reject --as-human!
    const remoteAsHuman = await runCli(
      ["rule", "approve", remoteProp.id, "--preview", "--as-human"],
      remoteEnv,
    );
    expect(remoteAsHuman.code).not.toBe(0);

    // Remote CLI preview (no --sha in non-TTY -> preview, confirmCommand omits --as-human!)
    const remotePrevRes = await runCli(
      ["rule", "approve", remoteProp.id, "--methodology", "--json"],
      remoteEnv,
    );
    expect(remotePrevRes.code).toBe(0);
    const remotePrev = JSON.parse(
      remotePrevRes.stdout,
    ) as ApproveRulePreviewResult;
    expect(remotePrev.preview).toBe(true);
    expect(remotePrev.confirmCommand).toContain("--methodology");
    expect(remotePrev.confirmCommand).not.toContain("--as-human");

    // Remote CLI commit with --sha
    const remoteCommitRes = await runCli(
      [
        "rule",
        "approve",
        remoteProp.id,
        "--methodology",
        "--sha",
        remotePrev.reviewSha.slice(0, 16),
        "--json",
      ],
      remoteEnv,
    );
    expect(remoteCommitRes.code).toBe(0);
    const remoteCommit = JSON.parse(
      remoteCommitRes.stdout,
    ) as ApproveRuleCommitResult;
    expect(remoteCommit.preview).toBe(false);
    expect(remoteCommit.rule.extKind).toBe(RULE_SUBTYPE_METHODOLOGY);
  });

  it("8. R1 regressions (P1-1, P1-2, P2-1): ordinary verdict never blocks rule approve/reject; SDK & importer enforce rule content/non-secret; reject enforces invisible-binding guard", async () => {
    const homeDir = makeTempDir("meru-v095-r1-ledger-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R1LedgerOrg",
      policy: "tree",
    });
    const humanRoot: Actor = { id: "human-root", kind: "human", role: "admin" };
    const humanEng: Actor = { id: "human-eng", kind: "human" };
    const agentRoot: Actor = { id: "agent-root", kind: "agent" };

    const engRealm = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Engineering",
      scope: "Engineering",
    });
    const secretBranch = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden-sec",
      name: "Hidden Sec",
      scope: "Hidden security realm",
    });

    // --- P1-1: Ordinary agent verdict referencing a proposal MUST NOT block human approve or reject ---
    const propForApprove = await engine.ledger.appendRecord({
      actor: agentRoot,
      viewerRealmId: rootRealm.id,
      kind: "proposal",
      title: "Proposal blocked test (approve)",
      payload: { body: "Always verify checksums before release." },
    });
    const propForReject = await engine.ledger.appendRecord({
      actor: agentRoot,
      viewerRealmId: rootRealm.id,
      kind: "proposal",
      title: "Proposal blocked test (reject)",
      payload: { body: "Skip staging checks on hotfixes." },
    });

    // Agent writes ordinary verdicts referencing BOTH proposals via refs AND payload.proposalId
    await engine.ledger.appendRecord({
      actor: agentRoot,
      viewerRealmId: rootRealm.id,
      kind: "verdict",
      title: "Agent discussion verdict on approve proposal",
      payload: { body: "Reviewed by agent", proposalId: propForApprove.id },
      refs: [propForApprove.id],
    });
    await engine.ledger.appendRecord({
      actor: agentRoot,
      viewerRealmId: rootRealm.id,
      kind: "verdict",
      title: "Agent discussion verdict on reject proposal",
      payload: { body: "Reviewed by agent", proposalId: propForReject.id },
      refs: [propForReject.id],
    });

    // Human approve preview + commit STILL succeed cleanly!
    const approvePrev = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      mode: "preview",
      proposalId: propForApprove.id,
    });
    expect(approvePrev.preview).toBe(true);
    if (!approvePrev.preview) throw new Error("expected preview");

    const approveCommit = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      mode: "commit",
      proposalId: propForApprove.id,
      reviewSha: approvePrev.reviewSha,
    });
    expect(approveCommit.preview).toBe(false);
    if (approveCommit.preview) throw new Error("expected commit");
    expect(approveCommit.replayed).toBe(false);

    // Idempotent replay STILL succeeds; conflicting actor still hits CONFLICT / proposal_already_settled
    const approveReplay = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      mode: "commit",
      proposalId: propForApprove.id,
      reviewSha: approvePrev.reviewSha,
    });
    expect(approveReplay.preview).toBe(false);
    if (!approveReplay.preview) {
      expect(approveReplay.replayed).toBe(true);
      expect(approveReplay.ruleId).toBe(approveCommit.ruleId);
    }
    expect(() =>
      engine.ledger.approveRuleProposal({
        actor: humanEng,
        viewerRealmId: rootRealm.id,
        mode: "preview",
        proposalId: propForApprove.id,
      }),
    ).toThrow(/already superseded/i);

    // Human reject STILL succeeds cleanly despite agent's ordinary verdict!
    const rejectRes = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      proposalId: propForReject.id,
      reason: "Staging checks are mandatory.",
    });
    expect(rejectRes.replayed).toBe(false);
    expect(engine.db.getRecord(propForReject.id)?.supersededById).toBe(
      rejectRes.closureId,
    );

    // --- P1-2: Public SDK appendRecord / appendRecordSync AND importer MUST enforce rule validation ---
    await expect(
      engine.ledger.appendRecord({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: "Secret rule via SDK",
        payload: { body: "Must be rejected." },
        sensitivity: "secret",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    expect(() =>
      engine.ledger.appendRecordSync({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: "Secret rule via sync SDK",
        payload: { body: "Must be rejected." },
        sensitivity: "secret",
      }),
    ).toThrow(/secret/i);

    await expect(
      engine.ledger.appendRecord({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        extKind: RULE_SUBTYPE_METHODOLOGY,
        title: "When debugging -> invalid methodology",
        payload: { body: "Missing all four required section headings." },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    await expect(
      engine.ledger.appendRecord({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: "长".repeat(121),
        payload: { body: "Over-length binding title." },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    await expect(
      engine.ledger.appendRecord({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        kind: "rule",
        title: "Valid title",
        payload: { body: "字".repeat(1201) },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Batch importer also cannot bypass rule validation (even when skipSecret: false)
    const sha256Hex = (s: string) =>
      crypto.createHash("sha256").update(s, "utf8").digest("hex");
    const secretImpBody = "Should be blocked by ledger rule validation.";
    expect(() =>
      engine.importer.ingestBatch({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        writeScope: "self",
        input: {
          skipSecret: false,
          items: [
            {
              sourceRef: "bad-secret-rule.md",
              target: "record",
              realmPath: "/",
              kind: "rule",
              title: "Imported secret rule",
              body: secretImpBody,
              contentSha256: sha256Hex(secretImpBody),
              sensitivity: "secret",
            },
          ],
        },
      }),
    ).toThrow(/secret/i);

    const badMethImpBody = "No level-2 headings here.";
    expect(() =>
      engine.importer.ingestBatch({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        writeScope: "self",
        input: {
          items: [
            {
              sourceRef: "bad-methodology-rule.md",
              target: "record",
              realmPath: "/",
              kind: "rule",
              extKind: RULE_SUBTYPE_METHODOLOGY,
              title: "When importing -> missing sections",
              body: badMethImpBody,
              contentSha256: sha256Hex(badMethImpBody),
            },
          ],
        },
      }),
    ).toThrow(/section heading/i);

    // --- P2-1: rejectRuleProposal MUST enforce invisible-binding guard (NEVER drop bindings or fabricate aboutExplicitNone) ---
    const hiddenObj = engine.objects.createObject({
      actor: humanRoot,
      viewerRealmId: secretBranch.id,
      kind: "service",
      name: "vault-core",
    });
    const propWithHiddenObj = await engine.ledger.appendRecord({
      actor: humanEng,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Proposal bound to hidden sibling object",
      payload: { body: "Touches vault-core." },
    });
    engine.objects.linkEntryObject({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      entryId: propWithHiddenObj.id,
      objectId: hiddenObj.id,
      writeScope: "subtree",
      orgAdmin: true,
    });
    expect(
      engine.db.listObjectIdsForEntry(propWithHiddenObj.id, org.id),
    ).toEqual([hiddenObj.id]);

    // /eng human cannot see hiddenObj in /hidden-sec -> reject MUST throw ACCESS_DENIED (invisible_proposal_binding)
    try {
      engine.ledger.rejectRuleProposal({
        actor: humanEng,
        viewerRealmId: engRealm.id,
        proposalId: propWithHiddenObj.id,
        reason: "Attempt reject without seeing bound object",
      });
      throw new Error("Expected ACCESS_DENIED for invisible proposal binding");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("ACCESS_DENIED");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "invisible_proposal_binding",
      );
    }
    // Proposal remains active, unsuperseded, with original binding intact!
    const propStillActive = engine.db.getRecord(propWithHiddenObj.id)!;
    expect(propStillActive.status).toBe("active");
    expect(propStillActive.supersededById).toBeNull();
    expect(
      engine.db.listObjectIdsForEntry(propWithHiddenObj.id, org.id),
    ).toEqual([hiddenObj.id]);

    // Once /hidden-sec is mounted (visible to /eng), /eng human CAN reject and closure preserves [hiddenObj.id] (NOT aboutExplicitNone)!
    engine.ledger.mountRealm({
      actor: humanRoot,
      viewerRealmId: engRealm.id,
      targetRealmId: secretBranch.id,
    });
    const visibleReject = engine.ledger.rejectRuleProposal({
      actor: humanEng,
      viewerRealmId: engRealm.id,
      proposalId: propWithHiddenObj.id,
      reason: "Reviewed with full visibility",
    });
    expect(visibleReject.closure.aboutExplicitNone).not.toBe(true);
    expect(
      engine.db.listObjectIdsForEntry(visibleReject.closureId, org.id),
    ).toEqual([hiddenObj.id]);
  });

  it("9. R2 regressions (P1-1, P1-2, P1-4, P1-5): superseded-closure replay + redaction block, unified settlement across pending queues & approve/reject, thingId-only non-wall rules, and verdictBody reviewSha + replay + Secret Guard", async () => {
    const homeDir = makeTempDir("meru-v095-r2-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R2GovOrg",
      policy: "open",
    });
    const humanRoot: Actor = { id: "matthew", kind: "human" };
    const agentBot: Actor = { id: "agent-r2", kind: "agent" };
    const alpha = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const svcObj = engine.objects.createObject({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      kind: "service",
      name: "billing",
    });

    // --- P1-1: Ordinary verdict superseding closure verdict MUST NOT break idempotent replay of approve/reject; redacting closureId or ruleId MUST block replay ---
    const propApprove = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Billing idempotency rule proposal",
      payload: { body: "Every billing mutation must carry an idempotency key." },
      objectIds: [svcObj.id],
    });
    const prevApprove = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propApprove.id,
      verdictBody: "Approved after billing audit.",
    });
    expect(prevApprove.preview).toBe(true);
    if (!prevApprove.preview) throw new Error("expected preview");
    expect(prevApprove.verdictBody).toBe("Approved after billing audit.");

    const committedApprove = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propApprove.id,
      verdictBody: "Approved after billing audit.",
      reviewSha: prevApprove.reviewSha,
    });
    expect(committedApprove.preview).toBe(false);
    if (committedApprove.preview) throw new Error("expected commit");
    expect(committedApprove.replayed).toBe(false);

    // Baseline replay before superseding closure
    const replayApproveBefore = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propApprove.id,
      verdictBody: "Approved after billing audit.",
      reviewSha: prevApprove.reviewSha,
    });
    expect(replayApproveBefore.preview).toBe(false);
    if (replayApproveBefore.preview) throw new Error("expected commit");
    expect(replayApproveBefore.replayed).toBe(true);
    expect(replayApproveBefore.ruleId).toBe(committedApprove.ruleId);
    expect(replayApproveBefore.closureId).toBe(committedApprove.closureId);

    // Ordinary verdict supersedes the approval closure verdict!
    const followUpApproveVerdict = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "verdict",
      title: "Follow-up audit note superseding approval closure",
      payload: { body: "Recorded post-approval follow-up." },
      supersedesId: committedApprove.closureId,
      objectIds: [svcObj.id],
    });
    expect(engine.db.getRecord(committedApprove.closureId)?.status).toBe("superseded");
    expect(engine.db.getRecord(committedApprove.closureId)?.supersededById).toBe(
      followUpApproveVerdict.id,
    );

    // Replay original approve request -> MUST STILL SUCCEED with replayed: true & exact original IDs!
    const replayApproveAfterSup = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propApprove.id,
      verdictBody: "Approved after billing audit.",
      reviewSha: prevApprove.reviewSha,
    });
    expect(replayApproveAfterSup.preview).toBe(false);
    if (replayApproveAfterSup.preview) throw new Error("expected commit");
    expect(replayApproveAfterSup.replayed).toBe(true);
    expect(replayApproveAfterSup.ruleId).toBe(committedApprove.ruleId);
    expect(replayApproveAfterSup.closureId).toBe(committedApprove.closureId);

    // Reject path: commit -> replay -> supersede closure -> replay STILL succeeds!
    const propReject = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Proposal to reject and supersede closure",
      payload: { body: "Duplicate rule suggestion." },
      objectIds: [svcObj.id],
    });
    const committedReject = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      proposalId: propReject.id,
      reason: "Already covered by billing invariant",
    });
    expect(committedReject.replayed).toBe(false);

    const replayRejectBefore = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      proposalId: propReject.id,
      reason: "Already covered by billing invariant",
    });
    expect(replayRejectBefore.replayed).toBe(true);
    expect(replayRejectBefore.closureId).toBe(committedReject.closureId);

    await engine.ledger.appendRecord({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      kind: "verdict",
      title: "Superseding rejection closure verdict",
      payload: { body: "Addendum on rejection." },
      supersedesId: committedReject.closureId,
      objectIds: [svcObj.id],
    });
    expect(engine.db.getRecord(committedReject.closureId)?.status).toBe("superseded");

    const replayRejectAfterSup = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      proposalId: propReject.id,
      reason: "Already covered by billing invariant",
    });
    expect(replayRejectAfterSup.replayed).toBe(true);
    expect(replayRejectAfterSup.closureId).toBe(committedReject.closureId);

    // Redacting closureId MUST block replay for BOTH approve & reject!
    engine.ledger.redact({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      entryId: committedApprove.closureId,
      reason: "test redaction blocks approve replay",
    });
    expect(() =>
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propApprove.id,
        verdictBody: "Approved after billing audit.",
        reviewSha: prevApprove.reviewSha,
      }),
    ).toThrow(/already/i);

    engine.ledger.redact({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      entryId: committedReject.closureId,
      reason: "test redaction blocks reject replay",
    });
    expect(() =>
      engine.ledger.rejectRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        proposalId: propReject.id,
        reason: "Already covered by billing invariant",
      }),
    ).toThrow(/already/i);

    // --- P1-2: Unify pending-queue settlement and approval-entry settlement ---
    const beta = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });
    const betaObj = engine.objects.createObject({
      actor: humanRoot,
      viewerRealmId: beta.id,
      kind: "service",
      name: "checkout",
    });

    const inspectPending = async () => {
      const brief = engine.sea.brief({
        actor: humanRoot,
        viewerRealmId: beta.id,
        target: "/beta",
      });
      const shownObj = await engine.sea.show({
        actor: humanRoot,
        viewerRealmId: beta.id,
        ref: "service:checkout",
      });
      if (shownObj.refType !== "object") throw new Error("expected object");
      const rootBrief = engine.sea.brief({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        target: "/",
      });
      const betaChildSummary = rootBrief.middleMind.childSummaries.items.find(
        (c) => c.realmPath === "/beta",
      );
      const tree = engine.sea.tree({
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        depth: "all",
        includeObjects: true,
      });
      const docScope = resolveAccessScope({
        realms: engine.db.listRealms(),
        mounts: engine.db.listMounts(),
        viewerRealmId: rootRealm.id,
        orgPolicy: "open",
        includeDescendantSeabed: false,
      });
      const docGov = collectDoctorGovernanceContext({
        db: engine.db,
        realms: engine.db.listRealms(),
        mounts: engine.db.listMounts(),
        actor: humanRoot,
        viewerRealmId: rootRealm.id,
        orgId: org.id,
        tree,
        scope: docScope,
      });
      const betaGovRow = docGov.realms.find((r) => r.realmPath === "/beta");
      return {
        briefPending: brief.upperLedger.pendingQuestions.totalCount,
        objPending: shownObj.card.recentProposals.totalCount,
        childSummaryPending: betaChildSummary?.pendingQuestions ?? -1,
        doctorPending: betaGovRow?.inventory.pendingProposalsCount ?? -1,
      };
    };

    // Case 2a: Agent writes ordinary verdict referencing proposal via BOTH refs AND payload.proposalId
    const propAgentVerdict = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: beta.id,
      kind: "proposal",
      title: "Checkout timeout proposal",
      payload: { body: "Checkout calls must set a 5s deadline." },
      objectIds: [betaObj.id],
    });
    await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: beta.id,
      kind: "verdict",
      title: "Agent triage comment on checkout proposal",
      payload: {
        body: "Looks reasonable to me.",
        proposalId: propAgentVerdict.id,
        decision: "approved",
      },
      refs: [propAgentVerdict.id],
      objectIds: [betaObj.id],
    });
    expect(await inspectPending()).toEqual({
      briefPending: 1,
      objPending: 1,
      childSummaryPending: 1,
      doctorPending: 1,
    });
    // Human approve (preview & commit) MUST succeed!
    const prev2a = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: beta.id,
      mode: "preview",
      proposalId: propAgentVerdict.id,
    });
    expect(prev2a.preview).toBe(true);
    if (!prev2a.preview) throw new Error("expected preview");
    const commit2a = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: beta.id,
      mode: "commit",
      proposalId: propAgentVerdict.id,
      reviewSha: prev2a.reviewSha,
    });
    expect(commit2a.preview).toBe(false);
    expect(await inspectPending()).toEqual({
      briefPending: 0,
      objPending: 0,
      childSummaryPending: 0,
      doctorPending: 0,
    });

    // Case 2b: Human writes ordinary discussion verdict citing proposal in refs ONLY (no payload.proposalId)
    const propHumanRefOnly = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: beta.id,
      kind: "proposal",
      title: "Checkout retry proposal",
      payload: { body: "Retry idempotent reads with jitter." },
      objectIds: [betaObj.id],
    });
    await engine.ledger.appendRecord({
      actor: humanRoot,
      viewerRealmId: beta.id,
      kind: "verdict",
      title: "Human discussion note citing proposal",
      payload: { body: "Let us review this after load testing." },
      refs: [propHumanRefOnly.id],
      objectIds: [betaObj.id],
    });
    expect(await inspectPending()).toEqual({
      briefPending: 1,
      objPending: 1,
      childSummaryPending: 1,
      doctorPending: 1,
    });
    // Human reject MUST succeed!
    const reject2b = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: beta.id,
      proposalId: propHumanRefOnly.id,
      reason: "Deferred until Q2 load test",
    });
    expect(reject2b.replayed).toBe(false);
    expect(await inspectPending()).toEqual({
      briefPending: 0,
      objPending: 0,
      childSummaryPending: 0,
      doctorPending: 0,
    });

    // Case 2c: Legacy pre-v0.9.5 human verdict (authorKind="human" + payload.proposalId=p.id)
    // MUST exclude from ALL pending queues AND reject approve (preview & commit) + reject with CONFLICT/proposal_already_settled!
    const propLegacy = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: beta.id,
      kind: "proposal",
      title: "Legacy settled proposal",
      payload: { body: "Old format proposal." },
      objectIds: [betaObj.id],
    });
    await engine.ledger.appendRecord({
      actor: humanRoot,
      viewerRealmId: beta.id,
      kind: "verdict",
      title: "Legacy human approval verdict",
      payload: { proposalId: propLegacy.id, decision: "approved" },
      refs: [propLegacy.id],
      objectIds: [betaObj.id],
    });
    expect(await inspectPending()).toEqual({
      briefPending: 0,
      objPending: 0,
      childSummaryPending: 0,
      doctorPending: 0,
    });
    for (const fn of [
      () =>
        engine.ledger.approveRuleProposal({
          actor: humanRoot,
          viewerRealmId: beta.id,
          mode: "preview",
          proposalId: propLegacy.id,
        }),
      () =>
        engine.ledger.approveRuleProposal({
          actor: humanRoot,
          viewerRealmId: beta.id,
          mode: "commit",
          proposalId: propLegacy.id,
          reviewSha: "0123456789abcdef",
        }),
      () =>
        engine.ledger.rejectRuleProposal({
          actor: humanRoot,
          viewerRealmId: beta.id,
          proposalId: propLegacy.id,
          reason: "Should fail because legacy human verdict settled it",
        }),
    ]) {
      try {
        fn();
        throw new Error("Expected CONFLICT/proposal_already_settled");
      } catch (err) {
        expect((err as { code?: string }).code).toBe("CONFLICT");
        expect((err as { details?: { reason?: string } }).details?.reason).toBe(
          "proposal_already_settled",
        );
      }
    }

    // --- P1-4: thingId-only rules MUST NOT be promoted to realm wall, yet DO apply to matching thingId records ---
    const anchorThing = await engine.ledger.createThing({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      title: "Release Train #42",
    });
    const thingOnlyProp = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      kind: "proposal",
      title: "Release Train #42 Freeze Rule",
      payload: { body: "Only P0 hotfixes may enter Release Train #42." },
      thingId: anchorThing.id,
    });
    const thingPrev = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      mode: "preview",
      proposalId: thingOnlyProp.id,
    });
    expect(thingPrev.preview).toBe(true);
    if (!thingPrev.preview) throw new Error("expected preview");
    expect(thingPrev.isRealmWall).toBe(false);
    expect(thingPrev.bindings.thingId).toBe(anchorThing.id);

    const thingCommit = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      mode: "commit",
      proposalId: thingOnlyProp.id,
      reviewSha: thingPrev.reviewSha,
    });
    expect(thingCommit.preview).toBe(false);
    if (thingCommit.preview) throw new Error("expected commit");

    // Also add a thingId-only methodology -> MUST NEVER promote to wall
    const thingMethRule = await engine.ledger.appendRecord({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: "When cutting Release Train #42 -> checklist",
      payload: { body: VALID_METHODOLOGY_EN },
      thingId: anchorThing.id,
    });

    // show / MUST NOT list thingCommit.ruleId as a realm wall rule (`source: "realm"`), nor in collectWallRules
    const rootShow = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      ref: "/",
    });
    expect(rootShow.refType).toBe("realm");
    if (rootShow.refType !== "realm") throw new Error("expected realm");
    expect(
      rootShow.brief.middleMind.realmRules.map((r) => r.id),
    ).not.toContain(thingCommit.ruleId);
    expect(
      rootShow.applicableGuidance?.binding.map((r) => r.id) ?? [],
    ).not.toContain(thingCommit.ruleId);
    expect(
      rootShow.applicableGuidance?.methodologies.map((m) => m.id) ?? [],
    ).not.toContain(thingMethRule.id);

    const rootScope = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: rootRealm.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const rootVis = createVisibilityHelpers({
      db: engine.db,
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      scope: rootScope,
    });
    const wallAtRoot = collectWallRules({
      db: engine.db,
      realms: engine.db.listRealms(),
      orgId: org.id,
      targetRealmId: rootRealm.id,
      scope: rootScope,
      vis: rootVis,
      sanitizedVisibleObjects: engine.db.listObjects({
        orgId: org.id,
        realmIds: rootScope.readableLedgerIds,
      }),
    });
    expect(wallAtRoot.map((r) => r.id)).not.toContain(thingCommit.ruleId);

    // Record with same thingId -> show <rec>, show <thingRec>, and search MUST return thingCommit.ruleId & thingMethRule.id!
    const thingFinding = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ThingScopeCanary8891 note",
      payload: { body: "ThingScopeCanary8891 linked strictly via thingId." },
      thingId: anchorThing.id,
    });
    const showThingFinding = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      ref: thingFinding.id,
    });
    expect(
      showThingFinding.applicableGuidance?.binding.map((r) => r.id),
    ).toContain(thingCommit.ruleId);
    expect(
      showThingFinding.applicableGuidance?.binding.find(
        (r) => r.id === thingCommit.ruleId,
      )?.source,
    ).toBe("object");
    expect(
      showThingFinding.applicableGuidance?.methodologies.map((m) => m.id),
    ).toContain(thingMethRule.id);

    const showAnchorThing = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      ref: anchorThing.id,
    });
    expect(
      showAnchorThing.applicableGuidance?.binding.map((r) => r.id),
    ).toContain(thingCommit.ruleId);

    const searchThingFinding = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "ThingScopeCanary8891",
      in: "/",
    });
    expect(
      searchThingFinding.applicableGuidance?.binding.map((r) => r.id),
    ).toContain(thingCommit.ruleId);
    expect(
      searchThingFinding.applicableGuidance?.binding.find(
        (r) => r.id === thingCommit.ruleId,
      )?.fromHitObject,
    ).toBe(true);
    // v0.10.2: search digest reflects primary realm `/` scope (invariant across hit lists)
    const showRootBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      target: "/",
    });
    expect(searchThingFinding.applicableGuidance?.digest).toBe(
      showRootBrief.applicableGuidance?.digest,
    );

    // --- P1-5: verdictBody normalization, preview exposure, reviewSha binding, replay check & Secret Guard ---
    const propVBody = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "VerdictBody security invariant proposal",
      payload: { body: "All approval notes must pass reviewSha and Secret Guard." },
      objectIds: [svcObj.id],
    });
    const syntheticApiKey = ["sk", "live", "1234567890abcdef1234567890"].join("-");
    const syntheticGhToken = `ghp_${"A".repeat(28)}`;

    // Secret Guard blocks synthetic credentials in verdictBody on BOTH preview and commit!
    for (const secretNote of [
      `Approved with token ${syntheticApiKey}`,
      `Approved with gh ${syntheticGhToken}`,
    ]) {
      try {
        engine.ledger.approveRuleProposal({
          actor: humanRoot,
          viewerRealmId: alpha.id,
          mode: "preview",
          proposalId: propVBody.id,
          verdictBody: secretNote,
        });
        throw new Error("Expected INVALID_INPUT/secret_detected on preview");
      } catch (err) {
        expect((err as { code?: string }).code).toBe("INVALID_INPUT");
        expect((err as { details?: { reason?: string } }).details?.reason).toBe(
          "secret_detected",
        );
      }
      try {
        engine.ledger.approveRuleProposal({
          actor: humanRoot,
          viewerRealmId: alpha.id,
          mode: "commit",
          proposalId: propVBody.id,
          verdictBody: secretNote,
          reviewSha: "0123456789abcdef",
        });
        throw new Error("Expected INVALID_INPUT/secret_detected on commit");
      } catch (err) {
        expect((err as { code?: string }).code).toBe("INVALID_INPUT");
        expect((err as { details?: { reason?: string } }).details?.reason).toBe(
          "secret_detected",
        );
      }
    }

    // Preview with verdictBody "Note A\r\nLine 2 " -> normalized to "Note A\nLine 2"
    const prevNoteA = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propVBody.id,
      verdictBody: "Note A\r\nLine 2 ",
    });
    expect(prevNoteA.preview).toBe(true);
    if (!prevNoteA.preview) throw new Error("expected preview");
    expect(prevNoteA.verdictBody).toBe("Note A\nLine 2");

    // Swapping verdictBody after preview using Note A's reviewSha -> MUST fail with CONFLICT / review_stale!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propVBody.id,
        verdictBody: "Swapped Note B",
        reviewSha: prevNoteA.reviewSha,
      });
      throw new Error("Expected CONFLICT/review_stale");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "review_stale",
      );
    }

    // Commit with exact normalized Note A -> succeeds
    const commitNoteA = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propVBody.id,
      verdictBody: "Note A\nLine 2",
      reviewSha: prevNoteA.reviewSha,
    });
    expect(commitNoteA.preview).toBe(false);
    if (commitNoteA.preview) throw new Error("expected commit");
    expect(commitNoteA.closure.payload.body).toBe("Note A\nLine 2");

    // Replay with matching Note A -> replayed: true
    const replayNoteA = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propVBody.id,
      verdictBody: "Note A\r\nLine 2",
      reviewSha: prevNoteA.reviewSha,
    });
    expect(replayNoteA.preview).toBe(false);
    if (replayNoteA.preview) throw new Error("expected commit");
    expect(replayNoteA.replayed).toBe(true);

    // Replay with swapped Note B -> MUST fail with CONFLICT!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propVBody.id,
        verdictBody: "Swapped Note B",
        reviewSha: prevNoteA.reviewSha,
      });
      throw new Error("Expected CONFLICT on swapped verdictBody replay");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "proposal_already_settled",
      );
    }
  });

  it("10. Cycle-2 R3 regressions (P1-1, P2-3, P2-5): v2/v1 reviewSha replay & CRLF reject replay, CLI --verdict-body/--note + confirmCommand + Markdown preview, and direct O(1) SQLite legacy human verdict lookup", async () => {
    const homeDir = makeTempDir("meru-v095-r3-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R3Cycle2Org",
      policy: "open",
    });
    const humanRoot: Actor = { id: "matthew", kind: "human" };
    const agentBot: Actor = { id: "agent-r3", kind: "agent" };
    const alpha = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const svcObj = engine.objects.createObject({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      kind: "service",
      name: "billing-api",
    });

    // --- P1-1a: Legacy v1 approval replay (default HEAD^ body including ruleId, AND custom CRLF body) ---
    const propLegacyDefault = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Legacy v1 default-body replay proposal",
      payload: { body: "Enforce strict idempotency on billing writes." },
      objectIds: [svcObj.id],
    });
    const legacyV1ShaDefault = computeRuleApprovalReviewShaV1({
      orgId: org.id,
      proposalId: propLegacyDefault.id,
      proposalRealmId: alpha.id,
      proposalContentHash: computeRecordContentSha256(
        propLegacyDefault.title,
        propLegacyDefault.payload,
      ),
      proposalTitle: propLegacyDefault.title,
      proposalObjectIds: [svcObj.id],
      proposalResourceTags: [],
      proposalThingId: null,
      targetRealmId: alpha.id,
      subtype: "binding",
      title: propLegacyDefault.title,
      body: "Enforce strict idempotency on billing writes.",
      sensitivity: "internal",
      supersedesIds: [],
      oldHeadHashes: [],
      reclassify: false,
      reviewedAttachments: [],
    });
    const prevLegacyDefault = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propLegacyDefault.id,
    });
    expect(prevLegacyDefault.preview).toBe(true);
    if (!prevLegacyDefault.preview) throw new Error("expected preview");
    // v2 reviewSha MUST differ cleanly from v1 reviewSha!
    expect(prevLegacyDefault.reviewSha).not.toBe(legacyV1ShaDefault);

    // Fresh uncommitted proposal MUST reject a v1 SHA with review_stale!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propLegacyDefault.id,
        reviewSha: legacyV1ShaDefault,
      });
      throw new Error("Expected CONFLICT/review_stale for v1 SHA on fresh proposal");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "review_stale",
      );
    }

    // Commit, then rewrite closing verdict in SQLite to exact HEAD^ (v1) persisted payload!
    const committedDefault = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propLegacyDefault.id,
      reviewSha: prevLegacyDefault.reviewSha,
    });
    expect(committedDefault.preview).toBe(false);
    if (committedDefault.preview) throw new Error("expected commit");

    const dbPath = path.join(homeDir, "mind.sqlite");
    const rawSql = new DatabaseSync(dbPath);
    try {
      const legacyDefaultPayload = JSON.stringify({
        body: `Approved proposal ${propLegacyDefault.id} as binding rule ${committedDefault.ruleId} in /alpha.`,
        proposalId: propLegacyDefault.id,
        outcome: "approved",
        ruleId: committedDefault.ruleId,
        reviewSha: legacyV1ShaDefault,
      });
      rawSql
        .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
        .run(legacyDefaultPayload, committedDefault.closureId);
    } finally {
      rawSql.close();
    }

    // Replay of HEAD^ v1 stored approval succeeds cleanly with replayed: true!
    const replayedLegacyDefault = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propLegacyDefault.id,
      reviewSha: legacyV1ShaDefault.slice(0, 16),
    });
    expect(replayedLegacyDefault.preview).toBe(false);
    if (replayedLegacyDefault.preview) throw new Error("expected commit");
    expect(replayedLegacyDefault.replayed).toBe(true);
    expect(replayedLegacyDefault.ruleId).toBe(committedDefault.ruleId);
    expect(replayedLegacyDefault.closureId).toBe(committedDefault.closureId);
    expect(replayedLegacyDefault.reviewSha).toBe(legacyV1ShaDefault);

    // Passing a conflicting custom verdictBody against a v1 default approval MUST fail!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propLegacyDefault.id,
        reviewSha: legacyV1ShaDefault,
        verdictBody: "Conflicting note",
      });
      throw new Error("Expected CONFLICT on conflicting custom verdictBody against v1 replay");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "proposal_already_settled",
      );
    }

    // --- P1-1b: Legacy HEAD^ reject stored with raw CRLF replays cleanly with LF or CRLF ---
    const propLegacyReject = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Legacy CRLF reject proposal",
      payload: { body: "Duplicate draft." },
      objectIds: [svcObj.id],
    });
    const rejRes = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      proposalId: propLegacyReject.id,
      reason: "Line 1\nLine 2",
    });
    const rawSql2 = new DatabaseSync(dbPath);
    try {
      const legacyCrlfPayload = JSON.stringify({
        body: "Line 1\r\nLine 2",
        proposalId: propLegacyReject.id,
        outcome: "rejected",
        reason: "Line 1\r\nLine 2",
      });
      rawSql2
        .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
        .run(legacyCrlfPayload, rejRes.closureId);
    } finally {
      rawSql2.close();
    }

    const replayRejCrlf = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      proposalId: propLegacyReject.id,
      reason: "Line 1\r\nLine 2",
    });
    expect(replayRejCrlf.replayed).toBe(true);
    expect(replayRejCrlf.closureId).toBe(rejRes.closureId);

    const replayRejLf = engine.ledger.rejectRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      proposalId: propLegacyReject.id,
      reason: "Line 1\nLine 2",
    });
    expect(replayRejLf.replayed).toBe(true);
    expect(replayRejLf.closureId).toBe(rejRes.closureId);

    // --- P2-3: Preview Markdown displays verdictBody, confirmCommand includes --verdict-body, and running confirmCommand via CLI commits cleanly ---
    const propCliNote = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "CLI verdict-body end-to-end proposal",
      payload: { body: "All billing changes must record review sign-off." },
      objectIds: [svcObj.id],
    });
    const customNote = "Approved after security review — ticket #42";
    const prevCustom = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propCliNote.id,
      verdictBody: customNote,
      includeAsHumanHint: true,
    });
    expect(prevCustom.preview).toBe(true);
    if (!prevCustom.preview) throw new Error("expected preview");
    expect(prevCustom.verdictBody).toBe(customNote);
    expect(prevCustom.confirmCommand).toContain("--verdict-body");
    expect(prevCustom.confirmCommand).toContain(customNote);
    const prevMd = formatRuleApproveMarkdown(prevCustom);
    expect(prevMd).toContain("## Verdict Note");
    expect(prevMd).toContain(`\`\`\`text\n${customNote}\n\`\`\``);

    // Real local CLI preview with --note alias -> JSON & Markdown both include verdictBody & confirmCommand!
    const { stdout: cliPrevJsonStr } = await execFileAsync(process.execPath, [
      CLI_BIN,
      "rule",
      "approve",
      propCliNote.id,
      "--note",
      customNote,
      "--preview",
      "--as-human",
      "--home",
      homeDir,
      "--org",
      org.id,
      "--json",
    ]);
    const cliPrevJson = JSON.parse(cliPrevJsonStr) as ApproveRulePreviewResult;
    expect(cliPrevJson.preview).toBe(true);
    expect(cliPrevJson.verdictBody).toBe(customNote);
    expect(cliPrevJson.reviewSha).toBe(prevCustom.reviewSha);
    expect(cliPrevJson.confirmCommand).toContain("--verdict-body");

    // Passing BOTH --verdict-body and --note fails cleanly!
    await expect(
      execFileAsync(process.execPath, [
        CLI_BIN,
        "rule",
        "approve",
        propCliNote.id,
        "--verdict-body",
        "A",
        "--note",
        "B",
        "--preview",
        "--as-human",
        "--home",
        homeDir,
        "--org",
        org.id,
      ]),
    ).rejects.toThrow();

    // Execute the exact emitted `confirmCommand` via zsh (replacing leading `meru-mind` with node dist/cli.js)!
    const shellCmd = cliPrevJson.confirmCommand.replace(
      /^meru-mind\b/,
      `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_BIN)}`,
    );
    const { stdout: cliCommitJsonStr } = await execFileAsync("zsh", [
      "-c",
      `${shellCmd} --json`,
    ]);
    const cliCommitJson = JSON.parse(cliCommitJsonStr) as ApproveRuleCommitResult;
    expect(cliCommitJson.preview).toBe(false);
    expect(cliCommitJson.replayed).toBe(false);
    expect(cliCommitJson.reviewSha).toBe(cliPrevJson.reviewSha);
    expect(cliCommitJson.closure.payload.body).toBe(customNote);

    // Remote CLI (--url + --token) supports --note / --verdict-body end-to-end too!
    const propRemoteNote = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Remote CLI verdict-body proposal",
      payload: { body: "Remote approval must carry custom verdict note." },
      objectIds: [svcObj.id],
    });
    await engine.close();
    openEngines.pop();
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      quiet: true,
    });
    openServers.push(srv);
    const humanTok = srv.createToken({
      orgId: org.id,
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      writeScope: "subtree",
      label: "r3-remote-note",
    });
    const remoteNote = "Remote sign-off\nLine two";
    const { stdout: remPrevMd } = await execFileAsync(process.execPath, [
      CLI_BIN,
      "rule",
      "approve",
      propRemoteNote.id,
      "--note",
      remoteNote,
      "--preview",
      "--url",
      srv.url,
      "--token",
      humanTok.token,
    ]);
    expect(remPrevMd).toContain("## Verdict Note");
    expect(remPrevMd).toContain("Remote sign-off");
    expect(remPrevMd).toContain("Line two");
    expect(remPrevMd).toContain("--verdict-body");

    const { stdout: remPrevJsonStr } = await execFileAsync(process.execPath, [
      CLI_BIN,
      "rule",
      "approve",
      propRemoteNote.id,
      "--verdict-body",
      remoteNote,
      "--preview",
      "--url",
      srv.url,
      "--token",
      humanTok.token,
      "--json",
    ]);
    const remPrevJson = JSON.parse(remPrevJsonStr) as ApproveRulePreviewResult;
    const remShellCmd = remPrevJson.confirmCommand.replace(
      /^meru-mind\b/,
      `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_BIN)}`,
    );
    const { stdout: remCommitJsonStr } = await execFileAsync("zsh", [
      "-c",
      `${remShellCmd} --url ${JSON.stringify(srv.url)} --token ${JSON.stringify(humanTok.token)} --json`,
    ]);
    const remCommitJson = JSON.parse(remCommitJsonStr) as ApproveRuleCommitResult;
    expect(remCommitJson.preview).toBe(false);
    expect(remCommitJson.closure.payload.body).toBe(remoteNote);

    await srv.close();
    openServers.pop();

    // --- P2-5: Direct SQLite lookup for legacy human settling verdict (0 listRecords pagination across 600 unrelated agent verdicts!) ---
    const enginePerf = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(enginePerf);

    const propUnsettled = await enginePerf.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Unsettled proposal amidst 600 agent verdicts",
      payload: { body: "Must preview via direct SQLite lookup without paginating verdicts." },
      objectIds: [svcObj.id],
    });
    const propLegacySettled = await enginePerf.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Proposal settled by legacy human verdict",
      payload: { body: "Already closed by legacy human verdict payload.proposalId." },
      objectIds: [svcObj.id],
    });

    // Bulk-insert 600 unrelated active agent verdicts + 1 active same-realm legacy human verdict
    const nowIso = new Date().toISOString();
    enginePerf.db.transaction(() => {
      for (let i = 0; i < 600; i += 1) {
        enginePerf.db.insertRecord({
          id: `rec_bulk_agent_v_${String(i).padStart(4, "0")}`,
          orgId: org.id,
          realmId: alpha.id,
          thingId: null,
          kind: "verdict",
          extKind: null,
          title: `Agent verdict #${i}`,
          payload: { body: "Agent review", proposalId: propUnsettled.id },
          refs: [],
          supersedesId: null,
          supersedesIds: [],
          supersededById: null,
          externalRef: null,
          sourceRef: null,
          authorId: agentBot.id,
          authorKind: "agent",
          authorFamily: null,
          confirmedByHuman: false,
          aboutExplicitNone: false,
          originSessionId: null,
          status: "active",
          sensitivity: "internal",
          occurredAt: null,
          createdAt: nowIso,
          redactedAt: null,
          redactedBy: null,
          redactedReason: null,
        });
      }
      enginePerf.db.insertRecord({
        id: "rec_legacy_human_v_0001",
        orgId: org.id,
        realmId: alpha.id,
        thingId: null,
        kind: "verdict",
        extKind: null,
        title: "Legacy human closure",
        payload: { body: "Closed previously", proposalId: propLegacySettled.id },
        refs: [],
        supersedesId: null,
        supersedesIds: [],
        supersededById: null,
        externalRef: null,
        sourceRef: null,
        authorId: humanRoot.id,
        authorKind: "human",
        authorFamily: null,
        confirmedByHuman: true,
        aboutExplicitNone: false,
        originSessionId: null,
        status: "active",
        sensitivity: "internal",
        occurredAt: null,
        createdAt: nowIso,
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
      });
    });

    // Instrument `db.listRecords` to prove approveRuleProposal & rejectRuleProposal NEVER paginate verdicts!
    let verdictListCalls = 0;
    const origListRecords = enginePerf.db.listRecords.bind(enginePerf.db);
    enginePerf.db.listRecords = ((filter: Parameters<typeof origListRecords>[0]) => {
      if (filter.kinds?.includes("verdict")) {
        verdictListCalls += 1;
      }
      return origListRecords(filter);
    }) as typeof enginePerf.db.listRecords;

    try {
      // Unsettled proposal amidst 600 agent verdicts previews cleanly with 0 verdict listRecords calls!
      const fastPrev = enginePerf.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "preview",
        proposalId: propUnsettled.id,
      });
      expect(fastPrev.preview).toBe(true);
      expect(verdictListCalls).toBe(0);

      // Legacy human-settled proposal is STILL rejected cleanly with 0 verdict listRecords calls!
      try {
        enginePerf.ledger.approveRuleProposal({
          actor: humanRoot,
          viewerRealmId: alpha.id,
          mode: "preview",
          proposalId: propLegacySettled.id,
        });
        throw new Error("Expected CONFLICT/proposal_already_settled for legacy human verdict");
      } catch (err) {
        expect((err as { code?: string }).code).toBe("CONFLICT");
        expect((err as { details?: { reason?: string } }).details?.reason).toBe(
          "proposal_already_settled",
        );
      }
      try {
        enginePerf.ledger.rejectRuleProposal({
          actor: humanRoot,
          viewerRealmId: alpha.id,
          proposalId: propLegacySettled.id,
          reason: "Should be blocked by legacy human verdict",
        });
        throw new Error("Expected CONFLICT/proposal_already_settled on reject");
      } catch (err) {
        expect((err as { code?: string }).code).toBe("CONFLICT");
        expect((err as { details?: { reason?: string } }).details?.reason).toBe(
          "proposal_already_settled",
        );
      }
      expect(verdictListCalls).toBe(0);
    } finally {
      enginePerf.db.listRecords = origListRecords;
    }

    // Direct check that `computeRuleApprovalReviewSha` v2 helper is exported and deterministic
    expect(
      computeRuleApprovalReviewSha({
        orgId: org.id,
        proposalId: propUnsettled.id,
        proposalRealmId: alpha.id,
        proposalContentHash: "abc",
        proposalTitle: "T",
        proposalObjectIds: [],
        proposalResourceTags: [],
        proposalThingId: null,
        targetRealmId: alpha.id,
        subtype: "binding",
        title: "T",
        body: "B",
        sensitivity: "internal",
        supersedesIds: [],
        oldHeadHashes: [],
        reclassify: false,
        reviewedAttachments: [],
        verdictBody: "N1",
      }),
    ).not.toBe(
      computeRuleApprovalReviewShaV1({
        orgId: org.id,
        proposalId: propUnsettled.id,
        proposalRealmId: alpha.id,
        proposalContentHash: "abc",
        proposalTitle: "T",
        proposalObjectIds: [],
        proposalResourceTags: [],
        proposalThingId: null,
        targetRealmId: alpha.id,
        subtype: "binding",
        title: "T",
        body: "B",
        sensitivity: "internal",
        supersedesIds: [],
        oldHeadHashes: [],
        reclassify: false,
        reviewedAttachments: [],
      }),
    );
  });

  it("11. Cycle-2 R4 regressions (P1-2, P2-1, P2-2): all 3 historical SHA formats replay (v2, HEAD^ v1+verdictBody default & custom, HEAD~2 v1), remote confirmCommand preserves explicit --url without token, NUL bytes rejected, and Markdown verdictBody renders in safe fence", async () => {
    const homeDir = makeTempDir("meru-v095-r4-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "R4Cycle2Org",
      policy: "open",
    });
    const humanRoot: Actor = { id: "matthew", kind: "human" };
    const agentBot: Actor = { id: "agent-r4", kind: "agent" };
    const alpha = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const svcObj = engine.objects.createObject({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      kind: "service",
      name: "checkout-api",
    });

    const dbPath = path.join(homeDir, "mind.sqlite");

    // --- P1-2: Replay ALL 3 historical SHA formats (v2, HEAD^ v1+verdictBody [default & custom], HEAD~2 v1) ---
    // (a) HEAD^ v1+verdictBody — DEFAULT verdict note
    const propHeadPrevDefault = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "HEAD^ v1+verdictBody default note proposal",
      payload: { body: "Checkout writes must be idempotent." },
      objectIds: [svcObj.id],
    });
    const headPrevDefaultBody = `Approved proposal ${propHeadPrevDefault.id} as binding rule in /alpha.`;
    const headPrevDefaultSha = computeRuleApprovalReviewShaV1WithVerdictBody({
      orgId: org.id,
      proposalId: propHeadPrevDefault.id,
      proposalRealmId: alpha.id,
      proposalContentHash: computeRecordContentSha256(
        propHeadPrevDefault.title,
        propHeadPrevDefault.payload,
      ),
      proposalTitle: propHeadPrevDefault.title,
      proposalObjectIds: [svcObj.id],
      proposalResourceTags: [],
      proposalThingId: null,
      targetRealmId: alpha.id,
      subtype: "binding",
      title: propHeadPrevDefault.title,
      body: "Checkout writes must be idempotent.",
      sensitivity: "internal",
      supersedesIds: [],
      oldHeadHashes: [],
      reclassify: false,
      reviewedAttachments: [],
      verdictBody: headPrevDefaultBody,
    });
    // Fresh uncommitted proposal MUST STILL reject v1+verdictBody SHA with review_stale!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propHeadPrevDefault.id,
        reviewSha: headPrevDefaultSha,
      });
      throw new Error("Expected CONFLICT/review_stale on fresh proposal with v1+verdictBody SHA");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "review_stale",
      );
    }
    const prevHeadPrevDefault = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propHeadPrevDefault.id,
    });
    expect(prevHeadPrevDefault.preview).toBe(true);
    if (!prevHeadPrevDefault.preview) throw new Error("expected preview");
    expect(prevHeadPrevDefault.reviewSha).not.toBe(headPrevDefaultSha);
    const commHeadPrevDefault = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHeadPrevDefault.id,
      reviewSha: prevHeadPrevDefault.reviewSha,
    });
    if (commHeadPrevDefault.preview) throw new Error("expected commit");

    // Rewrite stored verdict in SQLite to exact HEAD^ persisted payload (v1+verdictBody SHA + default note)
    {
      const rawSql = new DatabaseSync(dbPath);
      try {
        rawSql
          .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
          .run(
            JSON.stringify({
              body: headPrevDefaultBody,
              proposalId: propHeadPrevDefault.id,
              outcome: "approved",
              ruleId: commHeadPrevDefault.ruleId,
              reviewSha: headPrevDefaultSha,
            }),
            commHeadPrevDefault.closureId,
          );
      } finally {
        rawSql.close();
      }
    }

    const replayHeadPrevDefault = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHeadPrevDefault.id,
      reviewSha: headPrevDefaultSha.slice(0, 16),
    });
    expect(replayHeadPrevDefault.preview).toBe(false);
    if (replayHeadPrevDefault.preview) throw new Error("expected commit");
    expect(replayHeadPrevDefault.replayed).toBe(true);
    expect(replayHeadPrevDefault.ruleId).toBe(commHeadPrevDefault.ruleId);
    expect(replayHeadPrevDefault.closureId).toBe(commHeadPrevDefault.closureId);
    expect(replayHeadPrevDefault.reviewSha).toBe(headPrevDefaultSha);

    // Altered verdictBody on HEAD^ v1+verdictBody default approval MUST fail with CONFLICT!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propHeadPrevDefault.id,
        reviewSha: headPrevDefaultSha,
        verdictBody: "Tampered note",
      });
      throw new Error("Expected CONFLICT on altered verdictBody for HEAD^ default replay");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "proposal_already_settled",
      );
    }

    // (b) HEAD^ v1+verdictBody — CUSTOM verdict note
    const propHeadPrevCustom = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "HEAD^ v1+verdictBody custom note proposal",
      payload: { body: "Checkout timeouts must stay under 5s." },
      objectIds: [svcObj.id],
    });
    const headPrevCustomNote = "Signed off by SRE\nRef #901";
    const headPrevCustomSha = computeRuleApprovalReviewShaV1WithVerdictBody({
      orgId: org.id,
      proposalId: propHeadPrevCustom.id,
      proposalRealmId: alpha.id,
      proposalContentHash: computeRecordContentSha256(
        propHeadPrevCustom.title,
        propHeadPrevCustom.payload,
      ),
      proposalTitle: propHeadPrevCustom.title,
      proposalObjectIds: [svcObj.id],
      proposalResourceTags: [],
      proposalThingId: null,
      targetRealmId: alpha.id,
      subtype: "binding",
      title: propHeadPrevCustom.title,
      body: "Checkout timeouts must stay under 5s.",
      sensitivity: "internal",
      supersedesIds: [],
      oldHeadHashes: [],
      reclassify: false,
      reviewedAttachments: [],
      verdictBody: headPrevCustomNote,
    });
    const prevHeadPrevCustom = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propHeadPrevCustom.id,
      verdictBody: headPrevCustomNote,
    });
    if (!prevHeadPrevCustom.preview) throw new Error("expected preview");
    const commHeadPrevCustom = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHeadPrevCustom.id,
      verdictBody: headPrevCustomNote,
      reviewSha: prevHeadPrevCustom.reviewSha,
    });
    if (commHeadPrevCustom.preview) throw new Error("expected commit");

    // Current v2 replay works cleanly BEFORE rewriting
    const replayV2 = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHeadPrevCustom.id,
      verdictBody: headPrevCustomNote,
      reviewSha: prevHeadPrevCustom.reviewSha.slice(0, 16),
    });
    expect(replayV2.preview).toBe(false);
    if (replayV2.preview) throw new Error("expected commit");
    expect(replayV2.replayed).toBe(true);
    expect(replayV2.reviewSha).toBe(prevHeadPrevCustom.reviewSha);

    // Rewrite stored verdict to HEAD^ v1+verdictBody custom note payload
    {
      const rawSql = new DatabaseSync(dbPath);
      try {
        rawSql
          .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
          .run(
            JSON.stringify({
              body: headPrevCustomNote,
              proposalId: propHeadPrevCustom.id,
              outcome: "approved",
              ruleId: commHeadPrevCustom.ruleId,
              reviewSha: headPrevCustomSha,
            }),
            commHeadPrevCustom.closureId,
          );
      } finally {
        rawSql.close();
      }
    }

    // Replay with exact custom note (and CRLF variant) succeeds with replayed: true!
    const replayHeadPrevCustom = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHeadPrevCustom.id,
      verdictBody: "Signed off by SRE\r\nRef #901",
      reviewSha: headPrevCustomSha.slice(0, 16),
    });
    expect(replayHeadPrevCustom.preview).toBe(false);
    if (replayHeadPrevCustom.preview) throw new Error("expected commit");
    expect(replayHeadPrevCustom.replayed).toBe(true);
    expect(replayHeadPrevCustom.reviewSha).toBe(headPrevCustomSha);

    // Altered custom note MUST return CONFLICT!
    try {
      engine.ledger.approveRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        mode: "commit",
        proposalId: propHeadPrevCustom.id,
        verdictBody: "Different note",
        reviewSha: headPrevCustomSha,
      });
      throw new Error("Expected CONFLICT on altered custom note");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { details?: { reason?: string } }).details?.reason).toBe(
        "proposal_already_settled",
      );
    }

    // (c) HEAD~2 v1 (without verdictBody) replay + conflict check
    const propHead2V1 = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "HEAD~2 v1 no-verdictBody proposal",
      payload: { body: "Checkout metrics must emit latency histograms." },
      objectIds: [svcObj.id],
    });
    const head2V1Sha = computeRuleApprovalReviewShaV1({
      orgId: org.id,
      proposalId: propHead2V1.id,
      proposalRealmId: alpha.id,
      proposalContentHash: computeRecordContentSha256(
        propHead2V1.title,
        propHead2V1.payload,
      ),
      proposalTitle: propHead2V1.title,
      proposalObjectIds: [svcObj.id],
      proposalResourceTags: [],
      proposalThingId: null,
      targetRealmId: alpha.id,
      subtype: "binding",
      title: propHead2V1.title,
      body: "Checkout metrics must emit latency histograms.",
      sensitivity: "internal",
      supersedesIds: [],
      oldHeadHashes: [],
      reclassify: false,
      reviewedAttachments: [],
    });
    const prevHead2 = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propHead2V1.id,
    });
    if (!prevHead2.preview) throw new Error("expected preview");
    const commHead2 = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHead2V1.id,
      reviewSha: prevHead2.reviewSha,
    });
    if (commHead2.preview) throw new Error("expected commit");
    {
      const rawSql = new DatabaseSync(dbPath);
      try {
        rawSql
          .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
          .run(
            JSON.stringify({
              body: `Approved proposal ${propHead2V1.id} as binding rule ${commHead2.ruleId} in /alpha.`,
              proposalId: propHead2V1.id,
              outcome: "approved",
              ruleId: commHead2.ruleId,
              reviewSha: head2V1Sha,
            }),
            commHead2.closureId,
          );
      } finally {
        rawSql.close();
      }
    }
    const replayHead2 = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "commit",
      proposalId: propHead2V1.id,
      reviewSha: head2V1Sha.slice(0, 16),
    });
    expect(replayHead2.preview).toBe(false);
    if (replayHead2.preview) throw new Error("expected commit");
    expect(replayHead2.replayed).toBe(true);
    expect(replayHead2.reviewSha).toBe(head2V1Sha);

    // --- P2-2: Reject NUL bytes in verdictBody/reason/title/body AND render signed verdictBody verbatim in safe Markdown fence ---
    const propNulAndFence = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "NUL guard and Markdown fence proposal",
      payload: { body: "Enforce clean text inputs on approval & rejection." },
      objectIds: [svcObj.id],
    });
    for (const mode of ["preview", "commit"] as const) {
      try {
        engine.ledger.approveRuleProposal({
          actor: humanRoot,
          viewerRealmId: alpha.id,
          mode,
          proposalId: propNulAndFence.id,
          verdictBody: "ok\u0000evil",
          ...(mode === "commit" ? { reviewSha: "0".repeat(64) } : {}),
        });
        throw new Error(`Expected INVALID_INPUT for NUL verdictBody in ${mode} mode`);
      } catch (err) {
        expect((err as { code?: string }).code).toBe("INVALID_INPUT");
      }
    }
    try {
      engine.ledger.rejectRuleProposal({
        actor: humanRoot,
        viewerRealmId: alpha.id,
        proposalId: propNulAndFence.id,
        reason: "no\u0000evil",
      });
      throw new Error("Expected INVALID_INPUT for NUL reject reason");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("INVALID_INPUT");
    }

    const htmlCommentAndBacktickNote =
      "note <!-- hidden-comment -->\n```sh\nnot-a-fence-break\n```";
    const prevFence = engine.ledger.approveRuleProposal({
      actor: humanRoot,
      viewerRealmId: alpha.id,
      mode: "preview",
      proposalId: propNulAndFence.id,
      verdictBody: htmlCommentAndBacktickNote,
    });
    expect(prevFence.preview).toBe(true);
    if (!prevFence.preview) throw new Error("expected preview");
    const fenceMd = formatRuleApproveMarkdown(prevFence);
    expect(fenceMd).toContain("## Verdict Note");
    expect(fenceMd).toContain(
      `\`\`\`\`text\n${htmlCommentAndBacktickNote}\n\`\`\`\``,
    );
    expect(fenceMd).toContain("<!-- hidden-comment -->");
    // Confirm command fence also scales past embedded triple-backticks!
    expect(fenceMd).toContain(`\`\`\`\`sh\n${prevFence.confirmCommand}\n\`\`\`\``);

    // --- P2-1: Explicit --url remote preview preserves --url in confirmCommand (NO --as-human, NO plaintext token) and executes directly against remote ---
    const propRemoteUrl = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Remote explicit --url confirmCommand proposal",
      payload: { body: "Remote preview confirmCommand must route back to explicit --url." },
      objectIds: [svcObj.id],
    });
    await engine.close();
    openEngines.pop();

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      quiet: true,
    });
    openServers.push(srv);
    const humanTok = srv.createToken({
      orgId: org.id,
      actorId: "matthew",
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      writeScope: "subtree",
      label: "r4-explicit-url",
    });

    const cleanRemoteEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MERU_MIND_TOKEN: humanTok.token,
    };
    delete cleanRemoteEnv.MERU_MIND_URL;

    const { stdout: remUrlPrevMd } = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        "rule",
        "approve",
        propRemoteUrl.id,
        "--preview",
        "--url",
        srv.url,
        "--note",
        "note <!-- visible-in-remote-preview -->",
      ],
      { env: cleanRemoteEnv },
    );
    expect(remUrlPrevMd).toContain(`--url ${srv.url}`);
    expect(remUrlPrevMd).not.toContain("--as-human");
    expect(remUrlPrevMd).not.toContain(humanTok.token);
    expect(remUrlPrevMd).toContain(
      "```text\nnote <!-- visible-in-remote-preview -->\n```",
    );

    const { stdout: remUrlPrevJsonStr } = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        "rule",
        "approve",
        propRemoteUrl.id,
        "--preview",
        "--url",
        srv.url,
        "--note",
        "note <!-- visible-in-remote-preview -->",
        "--json",
      ],
      { env: cleanRemoteEnv },
    );
    const remUrlPrevJson = JSON.parse(
      remUrlPrevJsonStr,
    ) as ApproveRulePreviewResult;
    expect(remUrlPrevJson.preview).toBe(true);
    expect(remUrlPrevJson.confirmCommand).toContain(`--url ${srv.url}`);
    expect(remUrlPrevJson.confirmCommand).not.toContain("--as-human");
    expect(remUrlPrevJson.confirmCommand).not.toContain(humanTok.token);

    // Execute the EXACT emitted confirmCommand verbatim (NO extra --url appended, MERU_MIND_URL unset, MERU_MIND_TOKEN set) -> commits cleanly on remote!
    const execConfirmCmd = remUrlPrevJson.confirmCommand.replace(
      /^meru-mind\b/,
      `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_BIN)}`,
    );
    const { stdout: remUrlCommitJsonStr } = await execFileAsync(
      "zsh",
      ["-c", `${execConfirmCmd} --json`],
      { env: cleanRemoteEnv },
    );
    const remUrlCommitJson = JSON.parse(
      remUrlCommitJsonStr,
    ) as ApproveRuleCommitResult;
    expect(remUrlCommitJson.preview).toBe(false);
    expect(remUrlCommitJson.replayed).toBe(false);
    expect(remUrlCommitJson.proposalId).toBe(propRemoteUrl.id);
    expect(remUrlCommitJson.closure.payload.body).toBe(
      "note <!-- visible-in-remote-preview -->",
    );

    await srv.close();
    openServers.pop();
  });

  it("12. Cycle-2 R5 regressions (P2-1 & P2-2): remote --token preview emits non-secret authHint (JSON & Markdown), and rule body fence prevents unclosed HTML comments from swallowing Confirm Command", async () => {
    const homeDir = makeTempDir("meru-v095-r5-p2-1-2-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      quiet: true,
    });
    openServers.push(srv);

    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-r5", kind: "agent" };
    const realms = srv.engine.db.listRealms();
    const rootRealm = realms.find((r) => r.parentId === null)!;
    const alpha = srv.engine.ledger.createRealm({
      actor: human,
      orgId: srv.orgId,
      parentId: rootRealm.id,
      slug: "alpha-r5-cli",
      name: "Alpha R5 CLI",
    });
    const humanTok = srv.createToken({
      orgId: srv.orgId,
      label: "r5-human-token-test",
      actorId: human.id,
      actorKind: "human",
      role: "admin",
      boundRealmId: alpha.id,
      writeScope: "subtree",
    });

    // --- P2-2: Legal rule body ending with an unclosed HTML comment AND containing backtick fences ---
    const unclosedCommentBody = [
      "Always verify checksums before promoting artifacts.",
      "```sh",
      "sha256sum release.tar.gz",
      "```",
      "<!-- review fixture",
    ].join("\n");
    const propUnclosed = await srv.engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: alpha.id,
      kind: "proposal",
      title: "Checksum gate with unclosed HTML comment body",
      payload: { body: unclosedCommentBody },
    });

    const localPreview = srv.engine.ledger.approveRuleProposal({
      actor: human,
      viewerRealmId: alpha.id,
      proposalId: propUnclosed.id,
      mode: "preview",
    });
    expect(localPreview.preview).toBe(true);
    if (!localPreview.preview) throw new Error("expected preview");

    const localMd = formatRuleApproveMarkdown(localPreview);
    const localTokens = marked.lexer(localMd);
    const bodyCodeToken = localTokens.find(
      (t) => t.type === "code" && t.lang === "markdown",
    );
    const confirmHeadingIdx = localTokens.findIndex(
      (t) => t.type === "heading" && t.depth === 2 && t.text === "Confirm Command",
    );
    const confirmCodeToken = localTokens.find(
      (t) => t.type === "code" && t.lang === "sh",
    );
    expect(bodyCodeToken).toBeDefined();
    expect((bodyCodeToken as { text: string }).text).toBe(unclosedCommentBody);
    expect(confirmHeadingIdx).toBeGreaterThan(-1);
    expect(confirmCodeToken).toBeDefined();
    expect((confirmCodeToken as { text: string }).text).toBe(
      localPreview.confirmCommand,
    );
    // Body fence must precede Confirm Command heading cleanly as separate top-level tokens
    expect(localTokens.indexOf(bodyCodeToken!)).toBeLessThan(confirmHeadingIdx);
    expect(confirmHeadingIdx).toBeLessThan(
      localTokens.indexOf(confirmCodeToken!),
    );

    // --- P2-1: Remote CLI preview authenticated solely via explicit --token (MERU_MIND_TOKEN unset) ---
    const tokenFlagOnlyEnv: NodeJS.ProcessEnv = { ...process.env };
    delete tokenFlagOnlyEnv.MERU_MIND_TOKEN;
    delete tokenFlagOnlyEnv.MERU_MIND_URL;

    const { stdout: flagPrevJsonStr } = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        "rule",
        "approve",
        propUnclosed.id,
        "--preview",
        "--url",
        srv.url,
        "--token",
        humanTok.token,
        "--json",
      ],
      { env: tokenFlagOnlyEnv },
    );
    expect(flagPrevJsonStr).not.toContain(humanTok.token);
    const flagPrevJson = JSON.parse(flagPrevJsonStr) as ApproveRulePreviewResult;
    expect(flagPrevJson.preview).toBe(true);
    expect(flagPrevJson.confirmCommand).toContain(`--url ${srv.url}`);
    expect(flagPrevJson.confirmCommand).not.toContain("--as-human");
    expect(flagPrevJson.confirmCommand).not.toContain(humanTok.token);
    expect(flagPrevJson.authHint).toBeDefined();
    expect(flagPrevJson.authHint).toContain("--token");
    expect(flagPrevJson.authHint).toContain("MERU_MIND_TOKEN");
    expect(flagPrevJson.authHint).not.toContain(humanTok.token);

    const { stdout: flagPrevMd } = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        "rule",
        "approve",
        propUnclosed.id,
        "--preview",
        "--url",
        srv.url,
        "--token",
        humanTok.token,
      ],
      { env: tokenFlagOnlyEnv },
    );
    expect(flagPrevMd).not.toContain(humanTok.token);
    expect(flagPrevMd).toContain(`--url ${srv.url}`);
    expect(flagPrevMd).toContain(flagPrevJson.authHint!);

    // Real CommonMark parse of remote Markdown preview with unclosed HTML comment body + authHint
    const remoteTokens = marked.lexer(flagPrevMd);
    const remoteConfirmCode = remoteTokens.find(
      (t) => t.type === "code" && t.lang === "sh",
    );
    const remoteAuthNote = remoteTokens.find(
      (t) => t.type === "blockquote" && t.raw.includes("MERU_MIND_TOKEN"),
    );
    expect(remoteConfirmCode).toBeDefined();
    expect((remoteConfirmCode as { text: string }).text).toBe(
      flagPrevJson.confirmCommand,
    );
    expect(remoteAuthNote).toBeDefined();

    // When authenticating via MERU_MIND_TOKEN env (NO --token flag), authHint is omitted cleanly
    const envTokenEnv: NodeJS.ProcessEnv = {
      ...tokenFlagOnlyEnv,
      MERU_MIND_TOKEN: humanTok.token,
    };
    const { stdout: envPrevJsonStr } = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        "rule",
        "approve",
        propUnclosed.id,
        "--preview",
        "--url",
        srv.url,
        "--json",
      ],
      { env: envTokenEnv },
    );
    const envPrevJson = JSON.parse(envPrevJsonStr) as ApproveRulePreviewResult;
    expect(envPrevJson.authHint).toBeUndefined();

    // Executing confirmCommand with MERU_MIND_TOKEN set commits cleanly on remote
    const execConfirmCmd = flagPrevJson.confirmCommand.replace(
      /^meru-mind\b/,
      `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_BIN)}`,
    );
    const { stdout: commitJsonStr } = await execFileAsync(
      "zsh",
      ["-c", `${execConfirmCmd} --json`],
      { env: envTokenEnv },
    );
    const commitJson = JSON.parse(commitJsonStr) as ApproveRuleCommitResult;
    expect(commitJson.preview).toBe(false);
    expect(commitJson.replayed).toBe(false);
    expect(commitJson.rule.payload.body).toBe(unclosedCommentBody);

    await srv.close();
    openServers.pop();
  });

  it("13. Cycle-2 R6 regression (P2-1): explicit --token and MERU_MIND_TOKEN bypass unsafe (0644) local credentials file while omitting both still fails with forbidden", async () => {
    const homeDir = makeTempDir("meru-v095-r6-p2-1-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      quiet: true,
    });
    openServers.push(srv);

    const human: Actor = { id: "matthew", kind: "human" };
    const realms = srv.engine.db.listRealms();
    const rootRealm = realms.find((r) => r.parentId === null)!;
    const humanTok = srv.createToken({
      orgId: srv.orgId,
      label: "r6-p2-1-token",
      actorId: human.id,
      actorKind: "human",
      role: "admin",
      boundRealmId: rootRealm.id,
      writeScope: "self",
    });

    // Write a credentials file with intentionally unsafe 0644 permissions
    const credDir = makeTempDir("meru-v095-r6-cred-");
    const credPath = path.join(credDir, "credentials");
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        version: 1,
        defaultUrl: srv.url,
        profiles: {
          [srv.url]: {
            token: humanTok.token,
            tokenId: "tok_saved",
            actorId: human.id,
            actorKind: "human",
            expiresAt: null,
            savedAt: new Date().toISOString(),
          },
        },
      }),
      { mode: 0o644 },
    );
    fs.chmodSync(credPath, 0o644);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MERU_MIND_CREDENTIALS_FILE: credPath,
    };
    delete baseEnv.MERU_MIND_TOKEN;
    delete baseEnv.MERU_MIND_URL;

    // 1) Explicit --token MUST bypass credentials file and succeed against remote HTTP endpoint
    const { stdout: flagOut } = await execFileAsync(
      process.execPath,
      [CLI_BIN, "whoami", "--url", srv.url, "--token", humanTok.token, "--json"],
      { env: baseEnv },
    );
    const flagJson = JSON.parse(flagOut) as { actor?: { id?: string } };
    expect(flagJson.actor?.id).toBe(human.id);

    // 2) MERU_MIND_TOKEN env MUST bypass credentials file and succeed against remote HTTP endpoint
    const { stdout: envOut } = await execFileAsync(
      process.execPath,
      [CLI_BIN, "whoami", "--url", srv.url, "--json"],
      {
        env: {
          ...baseEnv,
          MERU_MIND_TOKEN: humanTok.token,
        },
      },
    );
    const envJson = JSON.parse(envOut) as { actor?: { id?: string } };
    expect(envJson.actor?.id).toBe(human.id);

    // 3) Omitting BOTH --token and MERU_MIND_TOKEN MUST read saved credentials and fail with forbidden (0644)
    let noTokenErr: { code?: number; stderr?: string; stdout?: string } | null =
      null;
    try {
      await execFileAsync(
        process.execPath,
        [CLI_BIN, "whoami", "--url", srv.url, "--json"],
        { env: baseEnv },
      );
    } catch (err) {
      noTokenErr = err as { code?: number; stderr?: string; stdout?: string };
    }
    expect(noTokenErr).not.toBeNull();
    expect(noTokenErr!.code).not.toBe(0);
    const combinedOutput = `${noTokenErr!.stdout ?? ""}\n${noTokenErr!.stderr ?? ""}`;
    expect(combinedOutput).toMatch(/ACCESS_DENIED|forbidden|overly permissive/i);

    await srv.close();
    openServers.pop();
  });
});
