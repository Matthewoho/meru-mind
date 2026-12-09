import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSnippet,
  buildSnippetWithMeta,
  computeHighlightRanges,
  createAuthToken,
  createMindEngine,
  formatBriefMarkdown,
  formatShowMarkdown,
  isAllowedSupersedeKind,
  isProposalWithinRecentWindow,
  LocalMindSurface,
  MAX_ACTOR_DISPLAY_NAME_CHARS,
  MindPulseStore,
  PULSE_SNAPSHOT_VERSION,
  RECENT_PROPOSAL_WINDOW_DAYS,
  RECENT_PROPOSAL_WINDOW_MS,
  sanitizeActorDisplayName,
  startMindServer,
  stripMarkdownForSnippet,
  type Actor,
  type MindEngine,
  type MindServerHandle,
  type Principal,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const cliBin = path.resolve("dist/cli.js");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const humanLead: Actor = { id: "lead", kind: "human", role: "admin" };
const agentBot: Actor = { id: "worker-bot", kind: "agent", family: "claude" };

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

describe("v0.8.5 Wave 1 Kernel (C1-C3)", () => {
  it("C1: unified 30-day Recent Proposals semantics across Object Card, Realm Brief, child counts, and Markdown", async () => {
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    const dayMs = 24 * 60 * 60 * 1000;

    // 1. Shared helper semantics: exact 30d boundary + occurredAt priority over createdAt
    expect(RECENT_PROPOSAL_WINDOW_DAYS).toBe(30);
    expect(RECENT_PROPOSAL_WINDOW_MS).toBe(30 * dayMs);
    expect(
      isProposalWithinRecentWindow(
        {
          occurredAt: new Date(nowMs - 3 * dayMs).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      isProposalWithinRecentWindow(
        {
          occurredAt: new Date(nowMs - 30 * dayMs).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      isProposalWithinRecentWindow(
        {
          occurredAt: new Date(nowMs - 30 * dayMs - 1000).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      ),
    ).toBe(false);
    // Imported historical proposal: createdAt is today, occurredAt is 45 days ago -> older!
    expect(
      isProposalWithinRecentWindow(
        {
          occurredAt: new Date(nowMs - 45 * dayMs).toISOString(),
          createdAt: new Date(nowMs).toISOString(),
        },
        nowMs,
      ),
    ).toBe(false);
    // Null occurredAt falls back to createdAt
    expect(
      isProposalWithinRecentWindow(
        {
          occurredAt: null,
          createdAt: new Date(nowMs - 3 * dayMs).toISOString(),
        },
        nowMs,
      ),
    ).toBe(true);

    // 2. End-to-end Object Card + Realm Brief + Markdown
    const homeDir = makeTempDir("meru-v085-c1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ProposalOrg",
      policy: "open",
    });
    const engRealm = engine.ledger.createRealm({
      actor: humanLead,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Engineering",
    });
    const quietRealm = engine.ledger.createRealm({
      actor: humanLead,
      orgId: org.id,
      parentId: engRealm.id,
      slug: "quiet",
      name: "Quiet",
    });

    const gwObj = engine.objects.createObject({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      targetRealmRef: engRealm.path,
      kind: "service",
      name: "gateway",
    });
    const legacyObj = engine.objects.createObject({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      targetRealmRef: engRealm.path,
      kind: "service",
      name: "legacy",
    });
    const cleanObj = engine.objects.createObject({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      targetRealmRef: engRealm.path,
      kind: "service",
      name: "clean",
    });
    const busyObj = engine.objects.createObject({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      targetRealmRef: engRealm.path,
      kind: "service",
      name: "busy",
    });

    const liveNow = Date.now();
    const isoDaysAgo = (d: number) => new Date(liveNow - d * dayMs).toISOString();

    const activeDec = await engine.ledger.appendRecord({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      kind: "decision",
      title: "Gateway enforces TLS 1.3",
      payload: { body: "Mandatory TLS 1.3 on edge listeners." },
      objectIds: [gwObj.id],
      occurredAt: isoDaysAgo(2),
    });

    // Normal proposals WITHOUT payload.requiresHuman (dead gate removed!)
    const propRecent1 = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Adopt adaptive concurrency limits",
      payload: { body: "Proposal from 3 days ago." },
      objectIds: [gwObj.id],
      occurredAt: isoDaysAgo(3),
    });
    const propRecent2 = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Split healthcheck endpoint",
      payload: { body: "Proposal from 10 days ago." },
      objectIds: [gwObj.id],
      occurredAt: isoDaysAgo(10),
    });

    // Historical proposals: createdAt is now, occurredAt is 45d and 60d ago -> must fold into olderCount!
    const propOld1 = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Historical proposal 45d ago",
      payload: { body: "Imported historical proposal." },
      objectIds: [gwObj.id],
      occurredAt: isoDaysAgo(45),
    });
    const propOld2 = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Historical proposal 60d ago",
      payload: { body: "Older imported proposal." },
      objectIds: [gwObj.id],
      occurredAt: isoDaysAgo(60),
    });

    // Settled by verdict (must be excluded from BOTH recent & olderCount)
    const propSettled = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Already settled proposal",
      payload: { body: "Settled by verdict." },
      objectIds: [gwObj.id],
      occurredAt: isoDaysAgo(4),
    });
    await engine.ledger.appendRecord({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      kind: "verdict",
      title: "Approve settled proposal",
      payload: { proposalId: propSettled.id, decision: "approved" },
      refs: [propSettled.id],
      occurredAt: isoDaysAgo(3),
    });

    // Secret proposal (must be excluded from BOTH Object Card and Realm Brief)
    await engine.ledger.appendRecord({
      actor: humanLead,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Secret proposal",
      payload: { body: "Top secret." },
      objectIds: [gwObj.id],
      sensitivity: "secret",
      occurredAt: isoDaysAgo(1),
    });

    // Legacy object with ONLY 1 older proposal (>30d)
    await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      kind: "proposal",
      title: "Old legacy proposal",
      payload: { body: "45 days old." },
      objectIds: [legacyObj.id],
      occurredAt: isoDaysAgo(45),
    });

    // Check Object Card for service:gateway
    const gwShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      ref: "service:gateway",
    });
    expect(gwShown.refType).toBe("object");
    if (gwShown.refType !== "object") throw new Error("expected object");

    expect(gwShown.card.recentProposals.items.map((x) => x.id)).toEqual([
      propRecent1.id,
      propRecent2.id,
    ]);
    expect(gwShown.card.recentProposals.totalCount).toBe(2);
    expect(gwShown.card.recentProposals.olderCount).toBe(2);
    expect(gwShown.card.recentProposals.windowDays).toBe(30);
    // Backward-compatible mirror
    expect(gwShown.card.pendingDecisions).toEqual(gwShown.card.recentProposals);
    // Older proposals must NOT leak into items
    expect(gwShown.card.recentProposals.items.map((x) => x.id)).not.toContain(
      propOld1.id,
    );
    expect(gwShown.card.recentProposals.items.map((x) => x.id)).not.toContain(
      propOld2.id,
    );
    expect(gwShown.card.activeDecisions.items.map((x) => x.id)).toEqual([
      activeDec.id,
    ]);

    const gwMd = formatShowMarkdown(gwShown);
    expect(gwMd).not.toContain("待拍板");
    const idxDecisions = gwMd.indexOf("## 现行决定 (1/1)");
    const idxProposals = gwMd.indexOf("## 近期提议 (2/2)");
    expect(idxDecisions).toBeGreaterThan(0);
    expect(idxProposals).toBeGreaterThan(idxDecisions);
    expect(gwMd).toContain(
      "另有 2 条 30 天前的提议未被取代 · `meru-mind ls service:gateway --kind proposal`",
    );

    // Check Object Card when totalCount === 0 && olderCount > 0 (service:legacy)
    const legacyShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      ref: "service:legacy",
    });
    if (legacyShown.refType !== "object") throw new Error("expected object");
    expect(legacyShown.card.recentProposals.totalCount).toBe(0);
    expect(legacyShown.card.recentProposals.items).toHaveLength(0);
    expect(legacyShown.card.recentProposals.olderCount).toBe(1);
    const legacyMd = formatShowMarkdown(legacyShown);
    expect(legacyMd).not.toContain("待拍板");
    expect(legacyMd).toContain("\n## 近期提议\n");
    expect(legacyMd).not.toContain("## 近期提议 (0/0)");
    expect(legacyMd).toContain(
      "另有 1 条 30 天前的提议未被取代 · `meru-mind ls service:legacy --kind proposal`",
    );
    expect(legacyMd).not.toContain("- _(none)_");

    // Check Object Card when totalCount === 0 && olderCount === 0 (service:clean)
    const cleanShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      ref: "service:clean",
    });
    const cleanMd = formatShowMarkdown(cleanShown);
    expect(cleanMd).not.toContain("近期提议");
    expect(cleanMd).not.toContain("待拍板");

    // Check Realm Brief for /eng (consistent without requiresHuman!)
    const engBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      target: "/eng",
    });
    expect(engBrief.upperLedger.recentProposals.items.map((x) => x.id)).toEqual([
      propRecent1.id,
      propRecent2.id,
    ]);
    expect(engBrief.upperLedger.recentProposals.totalCount).toBe(2);
    expect(engBrief.upperLedger.recentProposals.olderCount).toBe(3); // propOld1, propOld2, legacy old proposal
    expect(engBrief.upperLedger.recentProposals.windowDays).toBe(30);
    expect(engBrief.upperLedger.pendingQuestions).toEqual(
      engBrief.upperLedger.recentProposals,
    );

    const engBriefMd = formatBriefMarkdown(engBrief);
    expect(engBriefMd).toContain("## Recent Proposals (2/2, omitted: 0)");
    expect(engBriefMd).not.toContain("## Pending Proposals");
    expect(engBriefMd).toContain(
      "- _(3 older proposal(s) >30d not shown; run `meru-mind ls /eng --kind proposal`)_",
    );

    // Check parent brief child realm pendingQuestions count matches recent count (2, excluding older)
    const rootBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      target: "/",
    });
    const engChild = rootBrief.middleMind.childSummaries.items.find(
      (c) => c.realmPath === "/eng",
    );
    expect(engChild?.pendingQuestions).toBe(2);

    // Check Realm Brief omits Recent Proposals completely when totalCount === 0 && olderCount === 0
    const quietBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: quietRealm.id,
      target: "/eng/quiet",
    });
    expect(quietBrief.upperLedger.recentProposals.totalCount).toBe(0);
    expect(quietBrief.upperLedger.recentProposals.olderCount).toBe(0);
    const quietBriefMd = formatBriefMarkdown(quietBrief);
    expect(quietBriefMd).not.toContain("## Recent Proposals");
    expect(quietBriefMd).not.toContain("## Pending Proposals");

    // Check Object Card >5 recent proposals cap & +N more hint (service:busy)
    for (let i = 1; i <= 7; i += 1) {
      await engine.ledger.appendRecord({
        actor: agentBot,
        viewerRealmId: engRealm.id,
        kind: "proposal",
        title: `Busy proposal #${i}`,
        payload: { body: `Proposal ${i}` },
        objectIds: [busyObj.id],
        occurredAt: isoDaysAgo(i),
      });
    }
    const busyShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      ref: "service:busy",
    });
    if (busyShown.refType !== "object") throw new Error("expected object");
    expect(busyShown.card.recentProposals.items).toHaveLength(5);
    expect(busyShown.card.recentProposals.totalCount).toBe(7);
    const busyMd = formatShowMarkdown(busyShown);
    expect(busyMd).toContain("## 近期提议 (5/7)");
    expect(busyMd).toContain(
      "... (+2 more; inspect: `meru-mind ls service:busy --kind proposal`)",
    );
  });

  it("C2: finding->proposal closure, SKILL.md budget, related-proposal write hint, and markdown-free snippets with exact highlight offsets", async () => {
    // 1. Directional supersede rules & SKILL.md 25-line budget
    expect(isAllowedSupersedeKind("finding", "proposal")).toBe(true);
    expect(isAllowedSupersedeKind("finding", "claim")).toBe(true);
    expect(isAllowedSupersedeKind("decision", "proposal")).toBe(true);
    expect(isAllowedSupersedeKind("proposal", "finding")).toBe(false);
    expect(isAllowedSupersedeKind("proposal", "decision")).toBe(false);
    expect(isAllowedSupersedeKind("finding", "decision")).toBe(false);
    expect(isAllowedSupersedeKind("finding", "rule")).toBe(false);

    const skillLines = fs
      .readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8")
      .trimEnd()
      .split("\n");
    expect(skillLines.length).toBeLessThanOrEqual(25);
    expect(skillLines[19]).toMatch(/`finding` (?:superseding|over) `claim`\/`proposal`/);

    const homeDir = makeTempDir("meru-v085-c2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "ClosureOrg",
      policy: "open",
    });
    const opsRealm = engine.ledger.createRealm({
      actor: humanLead,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
    });
    const cacheObj = engine.objects.createObject({
      actor: humanLead,
      viewerRealmId: opsRealm.id,
      kind: "service",
      name: "cache-tier",
    });

    const prop = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      kind: "proposal",
      title: "Cache tier warm standby rollout plan",
      payload: { body: "Propose enabling warm standby on cache tier." },
      objectIds: [cacheObj.id],
    });

    // 2. Related-proposal write hint via LocalMindSurface (without --supersedes)
    const botSurface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org.id,
        actor: agentBot,
        boundRealmId: opsRealm.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });

    const unlinkedWrite = await botSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Cache tier warm standby rollout verification",
      body: "Verified standby failover latency is 12ms.",
      about: ["service:cache-tier"],
    });
    expect(unlinkedWrite.relatedActive?.some((r) => r.id === prop.id)).toBe(true);
    expect(unlinkedWrite.proposalHint).toContain(prop.id);
    expect(unlinkedWrite.proposalHint).toContain(`--supersedes ${prop.id}`);

    // Secret write MUST NOT emit proposalHint
    const secretWrite = await botSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Cache tier warm standby secret note",
      body: "Sensitive credentials note.",
      sensitivity: "secret",
    });
    expect(secretWrite.proposalHint).toBeUndefined();

    // Claim write MUST NOT emit proposalHint (claim cannot supersede proposal)
    const claimWrite = await botSurface.write({
      in: "/ops",
      kind: "claim",
      title: "Cache tier warm standby rollout claim",
      body: "Initial hypothesis about warm standby latency.",
    });
    expect(claimWrite.proposalHint).toBeUndefined();

    // CLI write (Markdown & JSON) surfaces proposalHint cleanly with --no-warnings
    const { stdout: cliMdOut } = await execFileAsync(process.execPath, [
      "--no-warnings",
      cliBin,
      "--home",
      homeDir,
      "write",
      "--in",
      "/ops",
      "--kind",
      "finding",
      "--title",
      "Cache tier warm standby rollout dry-run",
      "--body",
      "Dry-run completed cleanly.",
    ]);
    expect(cliMdOut).toContain(`Related active proposal: ${prop.id}`);
    expect(cliMdOut).toContain(`--supersedes ${prop.id}`);

    // 3. Closing proposal with finding --supersedes <prop.id> succeeds & clears Recent Proposals
    const closingFinding = await botSurface.write({
      in: "/ops",
      kind: "finding",
      title: "Cache tier warm standby rolled out and closed",
      body: "Standby is live in production; closing initial rollout proposal.",
      about: ["service:cache-tier"],
      supersedes: [prop.id],
    });
    expect(closingFinding.record.status).toBe("active");
    expect(closingFinding.proposalHint).toBeUndefined();
    expect(engine.db.getRecord(prop.id)?.status).toBe("superseded");
    expect(engine.db.getRecord(prop.id)?.supersededById).toBe(
      closingFinding.record.id,
    );

    const briefAfterClose = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      target: "/ops",
    });
    expect(briefAfterClose.upperLedger.recentProposals.totalCount).toBe(0);

    const objAfterClose = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      ref: "service:cache-tier",
    });
    if (objAfterClose.refType !== "object") throw new Error("expected object");
    expect(objAfterClose.card.recentProposals.totalCount).toBe(0);

    // Disallowed supersede error message accurately states finding -> claim/proposal
    await expect(
      engine.ledger.appendRecord({
        actor: agentBot,
        viewerRealmId: opsRealm.id,
        kind: "proposal",
        title: "Invalid reverse supersede",
        supersedesIds: [closingFinding.record.id],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("finding -> claim/proposal"),
    });

    // 4. Markdown-free snippets + exact highlight offsets + zero raw JSON dump
    const rawMd = [
      "<!-- internal html comment -->",
      "## Rollout Architecture",
      "> Always verify **PaymentGateway** via [Runbook](https://example.com/runbook) before cutover.",
      "- First check __idempotent__ `retry_policy` and foo__bar identifier",
      "1. Remove ~~deprecated~~ flag",
      "```ts",
      "const backoffMs = 250;",
      "```",
    ].join("\n");

    const stripped = buildSnippet({ text: rawMd, maxLen: 400 });
    expect(stripped).not.toContain("<!--");
    expect(stripped).not.toContain("##");
    expect(stripped).not.toContain("```");
    expect(stripped).not.toContain("**");
    expect(stripped).not.toContain("~~");
    expect(stripped).not.toContain("`");
    expect(stripped).not.toContain("https://example.com/runbook");
    expect(stripped).toContain("Rollout Architecture");
    expect(stripped).toContain("Always verify PaymentGateway via Runbook before cutover.");
    expect(stripped).toContain("idempotent retry_policy");
    expect(stripped).toContain("foo__bar");
    expect(stripped).toContain("const backoffMs = 250;");
    expect(stripMarkdownForSnippet("> ### - Nested")).toBe("Nested");

    // Store raw markdown record and verify:
    // (a) body & FTS untouched
    // (b) recall snippet is markdown-free
    // (c) computeHighlightRanges offsets match stripped snippet 100% accurately (zero off-by-N!)
    const mdRec = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      kind: "finding",
      title: "Gateway retry guide",
      payload: { body: rawMd },
      objectIds: [cacheObj.id],
    });
    const fullShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      ref: mdRec.id,
      full: true,
    });
    if (fullShown.refType !== "entry") throw new Error("expected entry");
    expect(fullShown.content).toBe(rawMd);

    const recallRes = await engine.sea.recall({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      query: "PaymentGateway backoffMs",
      limit: 5,
    });
    const hit = recallRes.items.find((i) => i.id === mdRec.id);
    expect(hit).toBeDefined();
    expect(hit!.snippet).not.toContain("<!--");
    expect(hit!.snippet).not.toContain("##");
    expect(hit!.snippet).not.toContain("**");
    expect(hit!.snippet).not.toContain("```");
    expect(hit!.snippet).not.toContain("https://example.com/runbook");
    expect(hit!.snippet).toContain("PaymentGateway");
    expect(hit!.snippet).toContain("backoffMs");

    const ranges = computeHighlightRanges(
      hit!.snippet,
      "PaymentGateway backoffMs",
    );
    expect(ranges.length).toBeGreaterThanOrEqual(2);
    const slices = ranges.map(([s, e]) => hit!.snippet.slice(s, e).toLowerCase());
    expect(slices).toContain("paymentgateway");
    expect(slices).toContain("backoffms");
    for (const [s, e] of ranges) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(e).toBeLessThanOrEqual(hit!.snippet.length);
      expect(["paymentgateway", "backoffms"]).toContain(
        hit!.snippet.slice(s, e).toLowerCase(),
      );
    }

    // Also verify buildSnippetWithMeta directly on markdown with concepts
    const directMeta = buildSnippetWithMeta({
      text: rawMd,
      concepts: [{ raw: "PaymentGateway" }, { raw: "backoffMs" }],
      maxLen: 240,
    });
    const directRanges = computeHighlightRanges(
      directMeta.snippet,
      "PaymentGateway backoffMs",
    );
    expect(
      directRanges.map(([s, e]) => directMeta.snippet.slice(s, e).toLowerCase()),
    ).toEqual(["paymentgateway", "backoffms"]);

    // Object Card toSummary MUST NOT dump raw JSON when payload lacks body/summary
    const structuredDec = await engine.ledger.appendRecord({
      actor: humanLead,
      viewerRealmId: opsRealm.id,
      kind: "decision",
      title: "Structured decision without body field",
      payload: {
        contentSha256: "deadbeef1234567890",
        frontmatter: { secretInternal: "omit" },
        rationale: "## Decision\n- **Approved** per [Spec](https://example.com/spec)",
      },
      objectIds: [cacheObj.id],
    });
    const objCard = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      ref: "service:cache-tier",
    });
    if (objCard.refType !== "object") throw new Error("expected object");
    const decSummary = objCard.card.activeDecisions.items.find(
      (d) => d.id === structuredDec.id,
    );
    expect(decSummary).toBeDefined();
    expect(decSummary!.snippet).toBe("Decision Approved per Spec");
    expect(decSummary!.snippet).not.toContain("contentSha256");
    expect(decSummary!.snippet).not.toContain("{");

    // ls snippet is also markdown-free
    const lsRes = await engine.sea.ls({
      actor: agentBot,
      viewerRealmId: opsRealm.id,
      ref: "/ops",
      limit: 20,
    });
    const lsHit = lsRes.items.find((item) => item.id === mdRec.id);
    expect(lsHit).toBeDefined();
    expect(lsHit!.snippet).not.toContain("<!--");
    expect(lsHit!.snippet).not.toContain("##");
    expect(lsHit!.snippet).not.toContain("**");
    expect(lsHit!.snippet).not.toContain("```");
  });

  it("C3: MindPulse propagates sanitized actorDisplayName across declare, observe, Snapshot v3, and GET /v1/pulse", async () => {
    // 1. Sanitization rules
    expect(sanitizeActorDisplayName("  Alex\u202e\n\tRivera  ")).toBe(
      "Alex Rivera",
    );
    expect(sanitizeActorDisplayName("   \x00\u200b  ")).toBeNull();
    expect(sanitizeActorDisplayName("mm_live_abcdef0123456789")).toBeNull();
    expect(sanitizeActorDisplayName(null)).toBeNull();
    const longName = "A".repeat(120);
    expect(sanitizeActorDisplayName(longName)?.length).toBe(
      MAX_ACTOR_DISPLAY_NAME_CHARS,
    );
    // Surrogate-pair safe truncation at char 80
    const emojiEdge = `${"A".repeat(79)}😀Z`;
    const truncatedEmoji = sanitizeActorDisplayName(emojiEdge);
    expect(truncatedEmoji).toBe("A".repeat(79));

    // 2. Unit test MindPulseStore: declare, observe, clear, overlaps, activePeers, Snapshot v3
    const homeDir = makeTempDir("meru-v085-c3-unit-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "PulseOrg",
      policy: "open",
    });

    const store = new MindPulseStore();
    const t0 = Date.parse("2026-11-30T10:00:00.000Z");

    const principalAlice: Principal = {
      tokenId: "tok_alice",
      orgId: org.id,
      actor: {
        id: "alice",
        kind: "human",
        role: "admin",
        displayName: "Alice\r\nLin\u202e",
      },
      boundRealmId: rootRealm.id,
      boundSource: "test",
      authKind: "bearer",
      writeScope: "subtree",
    };
    const principalBot: Principal = {
      tokenId: "tok_bot",
      orgId: org.id,
      actor: {
        id: "coder-bot",
        kind: "agent",
        role: "member",
        displayName: "Coder\tAssistant",
      },
      boundRealmId: rootRealm.id,
      boundSource: "test",
      authKind: "bearer",
      writeScope: "subtree",
    };

    const declared = store.declare({
      db: engine.db,
      principal: principalAlice,
      sessionId: "sess-alice",
      keys: ["service:billing"],
      mode: "working",
      nowMs: t0,
    });
    expect(declared.actorDisplayName).toBe("Alice Lin");

    store.observe({
      db: engine.db,
      principal: principalBot,
      sessionTag: "sess-bot",
      realmId: rootRealm.id,
      actionKind: "write",
      activity: "wrote finding",
      keys: ["service:billing"],
      nowMs: t0 + 1000,
    });

    const listed = store.listVisibleWithNow({
      db: engine.db,
      principal: principalAlice,
      matchKeys: ["service:billing"],
      excludeSessionTag: "sess-alice",
      nowMs: t0 + 2000,
    });
    const aliceEntry = listed.pulses.find((p) => p.actorId === "alice");
    const botEntry = listed.pulses.find((p) => p.actorId === "coder-bot");
    expect(aliceEntry?.actorDisplayName).toBe("Alice Lin");
    expect(botEntry?.actorDisplayName).toBe("Coder Assistant");
    expect(listed.overlaps?.[0]?.actorDisplayName).toBe("Coder Assistant");

    const peers = store.listActivePeersForRealm({
      db: engine.db,
      principal: principalAlice,
      realmId: rootRealm.id,
      excludeSessionTag: "sess-alice",
      nowMs: t0 + 2000,
    });
    expect(peers[0]?.actorDisplayName).toBe("Coder Assistant");

    // Snapshot v3 round-trip preserves actorDisplayName AND backward-loads legacy v3 without field
    const snapPath = path.join(homeDir, "pulse-snapshot.json");
    store.saveSnapshot(snapPath, t0 + 2000);

    const restoredStore = new MindPulseStore();
    expect(restoredStore.loadSnapshot(snapPath, t0 + 3000)).toBe(2);
    const restoredList = restoredStore.listVisible({
      db: engine.db,
      principal: principalAlice,
      nowMs: t0 + 3000,
    });
    expect(
      restoredList.find((p) => p.actorId === "alice")?.actorDisplayName,
    ).toBe("Alice Lin");
    expect(
      restoredList.find((p) => p.actorId === "coder-bot")?.actorDisplayName,
    ).toBe("Coder Assistant");

    // Legacy v3 snapshot missing actorDisplayName defaults safely to null
    const rawSnap = JSON.parse(fs.readFileSync(snapPath, "utf8")) as {
      version: number;
      savedAt: string;
      entries: Array<Record<string, unknown>>;
    };
    expect(rawSnap.version).toBe(PULSE_SNAPSHOT_VERSION);
    for (const e of rawSnap.entries) {
      delete e.actorDisplayName;
    }
    const legacySnapPath = path.join(homeDir, "pulse-legacy-v3.json");
    fs.writeFileSync(legacySnapPath, JSON.stringify(rawSnap), "utf8");
    const legacyStore = new MindPulseStore();
    expect(legacyStore.loadSnapshot(legacySnapPath, t0 + 3000)).toBe(2);
    const legacyList = legacyStore.listVisible({
      db: engine.db,
      principal: principalAlice,
      nowMs: t0 + 3000,
    });
    expect(legacyList.every((p) => p.actorDisplayName === null)).toBe(true);

    // Clearing displayName clears actorDisplayName on subsequent declare/observe (no stale zombie)
    const principalAliceCleared: Principal = {
      ...principalAlice,
      actor: { id: "alice", kind: "human", role: "admin" },
    };
    const redeclared = store.declare({
      db: engine.db,
      principal: principalAliceCleared,
      sessionId: "sess-alice",
      nowMs: t0 + 4000,
    });
    expect(redeclared.actorDisplayName).toBeNull();

    // 3. Live HTTP server integration: token resolution -> POST /v1/pulse & observe -> GET /v1/pulse
    const srvHome = makeTempDir("meru-v085-c3-http-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const srvOrg = srv.engine.db.listOrgs()[0]!;
    const srvRoot = srv.engine.db.getRealmByPath(srvOrg.id, "/")!;
    srv.engine.db.upsertActor({
      orgId: srvOrg.id,
      actorId: "dana",
      role: "admin",
      displayName: "Dana Park",
      createdBy: "system",
    });
    srv.engine.db.upsertActor({
      orgId: srvOrg.id,
      actorId: "triage-bot",
      role: "member",
      displayName: "Triage Agent",
      createdBy: "dana",
    });

    const danaTok = createAuthToken({
      db: srv.engine.db,
      orgId: srvOrg.id,
      actorId: "dana",
      actorKind: "human",
      boundRealmId: srvRoot.id,
      createdBy: "system",
    }).token;
    const botTok = createAuthToken({
      db: srv.engine.db,
      orgId: srvOrg.id,
      actorId: "triage-bot",
      actorKind: "agent",
      boundRealmId: srvRoot.id,
      createdBy: "dana",
    }).token;

    // Declare via POST /v1/pulse
    const postRes = await fetch(`${srv.url}/v1/pulse`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${danaTok}`,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "dana-main",
      },
      body: JSON.stringify({
        realmRef: "/",
        mode: "working",
        note: "Reviewing v0.8.5",
      }),
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as {
      actorId: string;
      actorDisplayName: string | null;
    };
    expect(postJson.actorId).toBe("dana");
    expect(postJson.actorDisplayName).toBe("Dana Park");

    // Passive observe() via POST /v1/write with bot token
    const writeRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botTok}`,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "bot-main",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Heartbeat smoke check",
        body: "All checks green.",
      }),
    });
    expect(writeRes.status).toBe(200);

    // GET /v1/pulse returns actorDisplayName for both declared and passively observed sessions
    const getRes = await fetch(`${srv.url}/v1/pulse`, {
      headers: { Authorization: `Bearer ${danaTok}` },
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      pulses: Array<{ actorId: string; actorDisplayName: string | null }>;
    };
    expect(
      getJson.pulses.find((p) => p.actorId === "dana")?.actorDisplayName,
    ).toBe("Dana Park");
    expect(
      getJson.pulses.find((p) => p.actorId === "triage-bot")?.actorDisplayName,
    ).toBe("Triage Agent");
  });
});
