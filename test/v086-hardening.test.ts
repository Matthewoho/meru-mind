import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSnippet,
  computeHighlightRanges,
  createMindEngine,
  formatBriefMarkdown,
  formatShellSafeArg,
  formatShowMarkdown,
  isProposalWithinRecentWindow,
  RECENT_PROPOSAL_WINDOW_MS,
  resolveProposalTimestampMs,
  restoreWritablePermissions,
  stripMarkdownForSnippet,
  type Actor,
  type MindEngine,
} from "../src/index.js";
import {
  assertValidObjectRefParts,
  isRoundTrippableObjectRef,
} from "../src/engine/refs.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      restoreWritablePermissions(dir);
    } catch {
      // best effort cleanup for read-only slice dirs
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const humanAdmin: Actor = { id: "alice", kind: "human" };
const agentBot: Actor = { id: "agent-alpha", kind: "agent" };

describe("v0.8.6 — Kernel Hardening (Snippet ReDoS/Code, Shell Args, Monotonic Proposals, Markdown)", () => {
  it("1. stripMarkdownForSnippet truth table (code-aware paired emphasis, fenced code, unclosed HTML comments) + ReDoS linear-time guard", () => {
    const clean = (s: string) =>
      stripMarkdownForSnippet(s).replace(/\s+/g, " ").trim();

    // Truth table from v0.8.6 design review
    expect(clean("__idempotent__ and foo__bar")).toBe(
      "idempotent and foo__bar",
    );
    expect(clean("window.__xss=1")).toBe("window.__xss=1");
    expect(clean("__init__.py")).toBe("__init__.py");
    expect(clean("obj.__dict__")).toBe("obj.__dict__");
    expect(clean("`__init__`")).toBe("__init__");
    expect(
      clean(['```python', 'if __name__ == "__main__":', "    print(2**10)", "```"].join("\n")),
    ).toBe('if __name__ == "__main__": print(2**10)');
    expect(clean("2**10")).toBe("2**10");
    expect(clean("f(*args, **kwargs)")).toBe("f(*args, **kwargs)");
    expect(clean("src/**/*.ts")).toBe("src/**/*.ts");
    expect(clean("这是**重点**内容")).toBe("这是重点内容");
    expect(clean("**a** and __b__ and ~~c~~")).toBe("a and b and c");
    // Known documented limitation: bare prose `__init__` strips as paired emphasis
    expect(clean("__init__")).toBe("init");
    expect(clean("a <!-- never closed")).toBe("a never closed");
    expect(clean("<!-- hidden --> visible")).toBe("visible");

    // Additional code/link/emphasis nesting invariants
    expect(clean("`[link](https://example.com)` and `**not_bold**`")).toBe(
      "[link](https://example.com) and **not_bold**",
    );
    expect(clean("[**Runbook**](https://example.com/runbook)")).toBe("Runbook");
    expect(clean("![  arch diagram  ](https://example.com/a.png)")).toBe(
      "arch diagram",
    );
    expect(
      clean(["~~~sh", "# not a heading", "> not a quote", "- not a list", "~~~"].join("\n")),
    ).toBe("# not a heading > not a quote - not a list");

    // Linear-time ReDoS protection (< 100ms each)
    const redosVectors: Array<{ name: string; input: string }> = [
      { name: "200k open brackets", input: "[".repeat(200_000) },
      { name: "100k image openers", input: "![".repeat(100_000) },
      { name: "100k unclosed html comments", input: "<!--".repeat(100_000) },
      { name: "200k backticks", input: "`".repeat(200_000) },
      { name: "50k broken links with trailing paren", input: "[a](".repeat(50_000) + ")" },
    ];
    for (const vec of redosVectors) {
      const t0 = performance.now();
      const out = stripMarkdownForSnippet(vec.input);
      const elapsed = performance.now() - t0;
      expect(elapsed, `${vec.name} took ${elapsed.toFixed(1)}ms`).toBeLessThan(100);
      if (vec.name.includes("html comments")) {
        expect(out).not.toContain("<!--");
      }
    }

    // Highlight range alignment after markdown stripping
    const snip = buildSnippet({
      text: "Check `window.__xss=1` and **PaymentGateway** in `__init__.py`",
      maxLen: 240,
    });
    expect(snip).toBe("Check window.__xss=1 and PaymentGateway in __init__.py");
    const ranges = computeHighlightRanges(snip, "PaymentGateway __init__");
    const highlighted = ranges.map(([start, end]) => snip.slice(start, end));
    expect(highlighted).toContain("PaymentGateway");
    expect(highlighted).toContain("__init__");
  });

  it("2. formatShellSafeArg cleans control/C1/bidi/invisible chars BEFORE safe-check, preserves ZWJ/ZWNJ/VS16, and widens CONTROL_CHAR_RE", () => {
    // ESC, BEL, DEL, C1, U+2028, U+202E, U+2066 stripped / flattened
    expect(formatShellSafeArg("api\u001b[2Jname")).toBe("'api[2Jname'");
    expect(formatShellSafeArg("bell\u0007here")).toBe("bellhere");
    expect(formatShellSafeArg("del\u007fchar")).toBe("delchar");
    expect(formatShellSafeArg("c1\u0085ctrl")).toBe("c1ctrl");
    expect(formatShellSafeArg("line\u2028sep")).toBe("'line sep'");
    expect(formatShellSafeArg("para\u2029sep")).toBe("'para sep'");
    expect(formatShellSafeArg("bidi\u202eoverride")).toBe("bidioverride");
    expect(formatShellSafeArg("iso\u2066isolate\u2069")).toBe("isoisolate");
    expect(formatShellSafeArg("zwsp\u200b\u061c\u200e\u200f\u2060\ufeffend")).toBe("zwspend");
    expect(formatShellSafeArg("a\nb")).toBe("'a b'");
    expect(formatShellSafeArg("a\r\n\tb")).toBe("'a b'");

    // Emoji ZWJ, VS16, and Persian ZWNJ MUST be preserved intact!
    expect(formatShellSafeArg("👨‍👩‍👧")).toBe("'👨‍👩‍👧'");
    expect(formatShellSafeArg("⚠️")).toBe("'⚠️'");
    expect(formatShellSafeArg("می\u200cخواهم")).toBe("'می\u200cخواهم'");

    // Widened CONTROL_CHAR_RE rejects C1, bidi, and invisible characters in object names
    const forbiddenNames = [
      "bad\u001bname",
      "bad\u0007name",
      "bad\u007fname",
      "bad\u0085name",
      "bad\u009fname",
      "bad\u061cname",
      "bad\u200bname",
      "bad\u200ename",
      "bad\u200fname",
      "bad\u202aname",
      "bad\u202ename",
      "bad\u2060name",
      "bad\u2066name",
      "bad\u2069name",
      "bad\ufeffname",
    ];
    for (const badName of forbiddenNames) {
      expect(isRoundTrippableObjectRef("service", badName), badName).toBe(false);
      expect(() => assertValidObjectRefParts("service", badName)).toThrow(
        /Invalid object name/,
      );
    }
    // Legitimate Unicode/CJK/Persian ZWNJ/emoji names still pass
    expect(isRoundTrippableObjectRef("service", "billing-api")).toBe(true);
    expect(isRoundTrippableObjectRef("service", "支付网关")).toBe(true);
    expect(isRoundTrippableObjectRef("service", "می\u200cخواهم")).toBe(true);
  });

  it("3. Monotonic min(occurredAt, createdAt) proposal window: JS-vs-SQL parity table, resurrection regression & Object Card vs Realm Brief sort parity", async () => {
    const homeDir = makeTempDir("meru-v086-proposals-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "Test Org",
      policy: "open",
    });
    const engRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Engineering",
    });
    const svcObj = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: engRealm.id,
      kind: "service",
      name: "scheduler",
    });

    const dayMs = 24 * 60 * 60 * 1000;
    // Anchor all fixture timestamps in the past relative to wall clock so SQLite unixepoch('now') >= createdAt
    const nowMs = Date.now() - 2 * dayMs;
    const iso = (ms: number) => new Date(ms).toISOString();

    const fixtures: Array<{
      id: string;
      label: string;
      occurredAt: string | null;
      createdAt: string;
      expectRecent: boolean;
    }> = [
      {
        id: "rec_fix_future2099",
        label: "future 2099-01-01 (created 5d ago -> clamped to createdAt -> recent)",
        occurredAt: "2099-01-01T00:00:00.000Z",
        createdAt: iso(nowMs - 5 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_future2099_old",
        label: "future 2099-01-01 (created 31d ago -> clamped to createdAt -> older)",
        occurredAt: "2099-01-01T00:00:00.000Z",
        createdAt: iso(nowMs - 31 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_now_recent",
        label: "literal 'now' (created 3d ago -> clamped to createdAt -> recent)",
        occurredAt: "now",
        createdAt: iso(nowMs - 3 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_now_old",
        label: "literal 'now' (created 35d ago -> clamped to createdAt -> older)",
        occurredAt: "now",
        createdAt: iso(nowMs - 35 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_z_suffix",
        label: "Z suffix 10d ago (created 2d ago -> backdated to 10d ago -> recent)",
        occurredAt: iso(nowMs - 10 * dayMs).replace(/\.\d{3}Z$/, "Z"),
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_tz_offset",
        label: "+08:00 offset 12d ago (created 2d ago -> backdated -> recent)",
        occurredAt: (() => {
          const t = new Date(nowMs - 12 * dayMs + 8 * 3600 * 1000);
          return t.toISOString().replace("Z", "+08:00");
        })(),
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_29d",
        label: "29d ago -> recent",
        occurredAt: iso(nowMs - 29 * dayMs),
        createdAt: iso(nowMs - 1 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_31d",
        label: "31d ago -> older",
        occurredAt: iso(nowMs - 31 * dayMs),
        createdAt: iso(nowMs - 1 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_null_recent",
        label: "null occurredAt (created 4d ago -> recent)",
        occurredAt: null,
        createdAt: iso(nowMs - 4 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_null_old",
        label: "null occurredAt (created 32d ago -> older)",
        occurredAt: null,
        createdAt: iso(nowMs - 32 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_malformed_recent",
        label: "malformed occurredAt (created 6d ago -> falls back to createdAt -> recent)",
        occurredAt: "not-a-valid-timestamp",
        createdAt: iso(nowMs - 6 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_malformed_old",
        label: "malformed occurredAt (created 33d ago -> falls back to createdAt -> older)",
        occurredAt: "not-a-valid-timestamp",
        createdAt: iso(nowMs - 33 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_bad_created",
        label: "unparseable createdAt -> null (not recent in both JS & SQL MIN(x, NULL))",
        occurredAt: iso(nowMs - 1 * dayMs),
        createdAt: "corrupt-created-at",
        expectRecent: false,
      },
    ];

    for (const f of fixtures) {
      engine.db.insertRecord({
        id: f.id,
        orgId: org.id,
        realmId: engRealm.id,
        thingId: null,
        kind: "proposal",
        extKind: null,
        status: "active",
        supersedesIds: [],
        supersededById: null,
        authorId: agentBot.id,
        authorKind: agentBot.kind,
        authorFamily: null,
        confirmedByHuman: false,
        title: f.label,
        payload: { body: f.label },
        refs: [],
        externalRef: null,
        sourceRef: null,
        occurredAt: f.occurredAt,
        originSessionId: null,
        sensitivity: "internal",
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
        createdAt: f.createdAt,
      });
    }

    // Compare JS helper vs SQL listPendingHumanQuestions vs SQL countPendingQuestionsByRealm
    const sqlList = engine.db.listPendingHumanQuestions({
      realmIds: [engRealm.id],
      nowMs,
      limit: 100,
    });
    const sqlCounts = engine.db.countPendingQuestionsByRealm({
      realmIds: [engRealm.id],
      nowMs,
    });
    const sqlRecentIds = new Set(sqlList.items.map((r) => r.id));

    let expectedRecentCount = 0;
    let expectedOlderCount = 0;
    for (const f of fixtures) {
      const jsRecent = isProposalWithinRecentWindow(
        { occurredAt: f.occurredAt, createdAt: f.createdAt },
        nowMs,
        RECENT_PROPOSAL_WINDOW_MS,
      );
      expect(jsRecent, `JS recent mismatch for ${f.id}: ${f.label}`).toBe(f.expectRecent);
      expect(sqlRecentIds.has(f.id), `SQL recent mismatch for ${f.id}: ${f.label}`).toBe(
        f.expectRecent,
      );
      if (f.expectRecent) expectedRecentCount += 1;
      else expectedOlderCount += 1;
    }

    expect(sqlList.total).toBe(expectedRecentCount);
    expect(sqlList.olderCount).toBe(expectedOlderCount);
    expect(sqlCounts.get(engRealm.id) ?? 0).toBe(expectedRecentCount);
    expect(
      resolveProposalTimestampMs({
        occurredAt: iso(nowMs - 1 * dayMs),
        createdAt: "corrupt-created-at",
      }),
    ).toBeNull();

    // Resurrection regression: future-dated proposal (createdAt = T0, occurredAt = T0 + 90d)
    // MUST NOT be recent at createdAt + 31d AND MUST NOT resurrect at occurredAt - 1d!
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const futureOccurredMs = t0 + 90 * dayMs;
    const resRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "resurrection",
      name: "Resurrection Test",
    });
    const resRec = {
      occurredAt: iso(futureOccurredMs),
      createdAt: iso(t0),
    };
    engine.db.insertRecord({
      id: "rec_resurrect_test",
      orgId: org.id,
      realmId: resRealm.id,
      thingId: null,
      kind: "proposal",
      extKind: null,
      status: "active",
      supersedesIds: [],
      supersededById: null,
      authorId: agentBot.id,
      authorKind: agentBot.kind,
      authorFamily: null,
      confirmedByHuman: false,
      title: "Future-dated proposal",
      payload: { body: "Should never resurrect" },
      refs: [],
      externalRef: null,
      sourceRef: null,
      occurredAt: resRec.occurredAt,
      originSessionId: null,
      sensitivity: "internal",
      redactedAt: null,
      redactedBy: null,
      redactedReason: null,
      createdAt: resRec.createdAt,
    });

    for (const checkMs of [t0 + 31 * dayMs, futureOccurredMs - 1 * dayMs]) {
      expect(isProposalWithinRecentWindow(resRec, checkMs)).toBe(false);
      const qRes = engine.db.listPendingHumanQuestions({
        realmIds: [resRealm.id],
        nowMs: checkMs,
      });
      expect(qRes.total).toBe(0);
      expect(qRes.olderCount).toBe(1);
      expect(
        engine.db.countPendingQuestionsByRealm({
          realmIds: [resRealm.id],
          nowMs: checkMs,
        }).get(resRealm.id) ?? 0,
      ).toBe(0);
    }

    // Object Card vs Realm Brief sorting parity: a 2099-dated proposal created earlier
    // MUST NOT pin itself to #1 above a newer proposal!
    const sortRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sort-check",
      name: "Sort Check",
    });
    const sortObj = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: sortRealm.id,
      kind: "service",
      name: "ranker",
    });

    const realNow = Date.now();
    const olderFutureCreated = iso(realNow - 5 * dayMs);
    const newerNormalCreated = iso(realNow - 1 * dayMs);

    engine.db.insertRecord({
      id: "rec_prop_future_early",
      orgId: org.id,
      realmId: sortRealm.id,
      thingId: null,
      kind: "proposal",
      extKind: null,
      status: "active",
      supersedesIds: [],
      supersededById: null,
      authorId: agentBot.id,
      authorKind: agentBot.kind,
      authorFamily: null,
      confirmedByHuman: false,
      title: "Earlier proposal with 2099 occurredAt",
      payload: { body: "Should rank #2, NOT #1" },
      refs: [],
      externalRef: null,
      sourceRef: null,
      occurredAt: "2099-01-01T00:00:00.000Z",
      originSessionId: null,
      sensitivity: "internal",
      redactedAt: null,
      redactedBy: null,
      redactedReason: null,
      createdAt: olderFutureCreated,
    });
    engine.db.insertEntryObject({
      entryId: "rec_prop_future_early",
      orgId: org.id,
      objectId: sortObj.id,
    });

    engine.db.insertRecord({
      id: "rec_prop_newer_real",
      orgId: org.id,
      realmId: sortRealm.id,
      thingId: null,
      kind: "proposal",
      extKind: null,
      status: "active",
      supersedesIds: [],
      supersededById: null,
      authorId: agentBot.id,
      authorKind: agentBot.kind,
      authorFamily: null,
      confirmedByHuman: false,
      title: "Newer real proposal",
      payload: { body: "Should rank #1" },
      refs: [],
      externalRef: null,
      sourceRef: null,
      occurredAt: newerNormalCreated,
      originSessionId: null,
      sensitivity: "internal",
      redactedAt: null,
      redactedBy: null,
      redactedReason: null,
      createdAt: newerNormalCreated,
    });
    engine.db.insertEntryObject({
      entryId: "rec_prop_newer_real",
      orgId: org.id,
      objectId: sortObj.id,
    });

    const cardShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: sortRealm.id,
      ref: "service:ranker",
    });
    if (cardShown.refType !== "object") throw new Error("expected object");
    const brief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: sortRealm.id,
      target: "/sort-check",
    });

    expect(cardShown.card.recentProposals.items.map((x) => x.id)).toEqual([
      "rec_prop_newer_real",
      "rec_prop_future_early",
    ]);
    expect(brief.upperLedger.recentProposals.items.map((x) => x.id)).toEqual([
      "rec_prop_newer_real",
      "rec_prop_future_early",
    ]);

    // Silence unused variable warning while proving svcObj exists
    expect(svcObj.kind).toBe("service");
  });

  it("4. Markdown formatting omits (0/0) when totalCount === 0 && olderCount > 0 across Object Card, Realm Brief & Slice, and adds @ date to Realm Brief proposals", async () => {
    const homeDir = makeTempDir("meru-v086-markdown-");
    const sliceDir = makeTempDir("meru-v086-slice-out-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "Md Org",
      policy: "open",
    });
    const oldRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "legacy",
      name: "Legacy",
    });
    const activeRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "active",
      name: "Active",
    });
    const legacyObj = engine.objects.createObject({
      actor: humanAdmin,
      viewerRealmId: oldRealm.id,
      kind: "service",
      name: "old-svc",
    });

    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: oldRealm.id,
      kind: "proposal",
      title: "Historical proposal",
      payload: { body: "Aged out of 30d window." },
      objectIds: [legacyObj.id],
      occurredAt: oldDate,
    });

    const recentDate = "2026-11-28T08:00:00.000Z";
    const recentProp = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: activeRealm.id,
      kind: "proposal",
      title: "Roll out connection pooling",
      payload: { body: "Proposal body." },
      occurredAt: recentDate,
    });
    const undatedProp = await engine.ledger.appendRecord({
      actor: agentBot,
      viewerRealmId: activeRealm.id,
      kind: "proposal",
      title: "Undated proposal",
      payload: { body: "No occurredAt." },
      occurredAt: null,
    });

    // 1. Object Card (totalCount === 0 && olderCount === 1) -> bare "## 近期提议" (no "(0/0)")
    const legacyCard = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: oldRealm.id,
      ref: "service:old-svc",
    });
    const legacyCardMd = formatShowMarkdown(legacyCard);
    expect(legacyCardMd).toContain("\n## 近期提议\n");
    expect(legacyCardMd).not.toContain("## 近期提议 (0/0)");

    // 2. Realm Brief (totalCount === 0 && olderCount === 1) -> bare "## Recent Proposals" (no "(0/0, omitted: 0)")
    const oldBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: oldRealm.id,
      target: "/legacy",
    });
    const oldBriefMd = formatBriefMarkdown(oldBrief);
    expect(oldBriefMd).toContain("\n## Recent Proposals\n");
    expect(oldBriefMd).not.toContain("## Recent Proposals (0/0");

    // 3. Realm Brief with recent proposals -> includes "@ <date>" matching Active Decisions & Recent Findings
    const activeBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: activeRealm.id,
      target: "/active",
    });
    const activeBriefMd = formatBriefMarkdown(activeBrief);
    expect(activeBriefMd).toContain("## Recent Proposals (2/2, omitted: 0)");
    expect(activeBriefMd).toContain(
      `- [conclusion/proposal] \`${recentProp.id}\` Roll out connection pooling @ ${recentDate}`,
    );
    expect(activeBriefMd).toContain(
      `- [conclusion/proposal] \`${undatedProp.id}\` Undated proposal @ undated`,
    );

    // 4. SliceExporter -> omits "(0/0, omitted: 0)" on /legacy and leaves proposal lines without "@ ..." on /active
    const legacySliceDir = path.join(sliceDir, "legacy");
    const activeSliceDir = path.join(sliceDir, "active");
    await engine.slice.exportSlice({
      actor: agentBot,
      viewerRealmId: oldRealm.id,
      outDir: legacySliceDir,
    });
    const legacySliceMd = fs.readFileSync(
      path.join(legacySliceDir, "BRIEF.md"),
      "utf8",
    );
    expect(legacySliceMd).toContain("\n## Recent Proposals\n");
    expect(legacySliceMd).not.toContain("## Recent Proposals (0/0");

    await engine.slice.exportSlice({
      actor: agentBot,
      viewerRealmId: activeRealm.id,
      outDir: activeSliceDir,
    });
    const activeSliceMd = fs.readFileSync(
      path.join(activeSliceDir, "BRIEF.md"),
      "utf8",
    );
    expect(activeSliceMd).toContain("## Recent Proposals (2/2, omitted: 0)");
    expect(activeSliceMd).toContain(
      `- [${recentProp.id}] Roll out connection pooling`,
    );
    expect(activeSliceMd).not.toContain(
      `- [${recentProp.id}] Roll out connection pooling @`,
    );
  });
});
