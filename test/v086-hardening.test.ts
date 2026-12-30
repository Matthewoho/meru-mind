import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { registerMeruIsoMsFunction } from "../src/adapters/sqlite-db.js";
import {
  buildSnippet,
  computeHighlightRanges,
  createMindEngine,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
  formatBriefMarkdown,
  formatShellSafeArg,
  formatShowMarkdown,
  isProposalWithinRecentWindow,
  parseStrictSqlCompatibleIsoMs,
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
    // Control/bidi chars MUST be escaped as \uXXXX in error messages (zero raw ESC/bidi to terminal)
    let escErrMsg = "";
    try {
      assertValidObjectRefParts("service", "bad\u001b[2J\u202ename");
    } catch (err) {
      escErrMsg = (err as Error).message;
    }
    expect(escErrMsg).toContain('Invalid object name "bad\\u001b[2J\\u202ename"');
    expect(escErrMsg).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);

    let printableErrMsg = "";
    try {
      assertValidObjectRefParts("service", "foo//bar");
    } catch (err) {
      printableErrMsg = (err as Error).message;
    }
    expect(printableErrMsg).toContain('Invalid object name "foo//bar"');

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
      // P1 strict ISO-8601 JS-vs-SQL parser parity fixtures
      {
        id: "rec_fix_sep1_noniso",
        label: "non-ISO 'Sep 1 2026' (created 2d ago -> NULL in both JS & SQL -> fallback createdAt -> recent)",
        occurredAt: "Sep 1 2026",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_slash_noniso",
        label: "non-ISO '2026/09/01' (created 2d ago -> NULL in both JS & SQL -> fallback createdAt -> recent)",
        occurredAt: "2026/09/01",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_nocolon_tz",
        label: "colon-less offset '2026-09-01T00:00:00+0800' (NULL in both JS & SQL -> fallback createdAt -> recent)",
        occurredAt: "2026-09-01T00:00:00+0800",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_julian_2099",
        label: "bare year '2099' (must NOT parse as Julian Day 2099 in SQLite -> fallback createdAt -> recent)",
        occurredAt: "2099",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_space_notz_old",
        label: "timezone-less space '2026-09-01 00:00:00' (UTC in both JS & SQL -> older)",
        occurredAt: "2026-09-01 00:00:00",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_t_notz_old",
        label: "timezone-less T '2026-09-01T00:00:00' (UTC in both JS & SQL -> older)",
        occurredAt: "2026-09-01T00:00:00",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_date_only_old",
        label: "date-only '2026-09-01' (UTC midnight in both JS & SQL -> older)",
        occurredAt: "2026-09-01",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_hhmm_old",
        label: "HH:MM without seconds '2026-09-01T12:34' (UTC in both JS & SQL -> older)",
        occurredAt: "2026-09-01T12:34",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: false,
      },
      {
        id: "rec_fix_feb31_invalid",
        label: "invalid calendar rollover '2026-02-31' (NULL in both JS & SQL -> fallback createdAt -> recent)",
        occurredAt: "2026-02-31",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_future2099_z",
        label: "future '2099-01-01T00:00:00Z' (created 2d ago -> clamped to createdAt -> recent)",
        occurredAt: "2099-01-01T00:00:00Z",
        createdAt: iso(nowMs - 2 * dayMs),
        expectRecent: true,
      },
      {
        id: "rec_fix_notz_utc_boundary",
        label: "timezone-less UTC 29d 20h ago (recent in UTC even on UTC+8 hosts!)",
        occurredAt: iso(nowMs - (29 * dayMs + 20 * 3600 * 1000))
          .slice(0, 19)
          .replace("T", " "),
        createdAt: iso(nowMs - 1 * dayMs),
        expectRecent: true,
      },
    ];

    // Direct strict parser invariants (no local-TZ drift, rejects non-ISO / Julian / rollover / >±14:59)
    expect(parseStrictSqlCompatibleIsoMs("Sep 1 2026")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("2026/09/01")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("2026-09-01T00:00:00+0800")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("2099")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("2026-02-31")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("2026-09-01T24:00:00Z")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("now")).toBeNull();
    expect(parseStrictSqlCompatibleIsoMs("2026-09-01 00:00:00")).toBe(
      Date.UTC(2026, 8, 1, 0, 0, 0),
    );
    expect(parseStrictSqlCompatibleIsoMs("2026-09-01T00:00:00")).toBe(
      Date.UTC(2026, 8, 1, 0, 0, 0),
    );
    expect(parseStrictSqlCompatibleIsoMs("2026-09-01")).toBe(
      Date.UTC(2026, 8, 1, 0, 0, 0),
    );
    expect(parseStrictSqlCompatibleIsoMs("2026-09-01T12:34")).toBe(
      Date.UTC(2026, 8, 1, 12, 34, 0),
    );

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
      engine.db.insertEntryObject({
        entryId: f.id,
        orgId: org.id,
        objectId: svcObj.id,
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

    // Live end-to-end parity across show <object>, Realm Brief (listPendingHumanQuestions) & countPendingQuestionsByRealm
    const liveObjectShown = await engine.sea.show({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      ref: "service:scheduler",
    });
    if (liveObjectShown.refType !== "object") throw new Error("expected object");
    const liveBrief = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: engRealm.id,
      target: "/eng",
    });
    const liveSqlCount =
      engine.db.countPendingQuestionsByRealm({ realmIds: [engRealm.id] }).get(engRealm.id) ??
      0;
    expect(liveObjectShown.card.recentProposals.totalCount).toBe(
      liveBrief.upperLedger.recentProposals.totalCount,
    );
    expect(liveObjectShown.card.recentProposals.olderCount).toBe(
      liveBrief.upperLedger.recentProposals.olderCount,
    );
    expect(liveObjectShown.card.recentProposals.totalCount).toBe(liveSqlCount);
    expect(liveObjectShown.card.recentProposals.items.map((x) => x.id)).toEqual(
      liveBrief.upperLedger.recentProposals.items.slice(0, 5).map((x) => x.id),
    );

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

    const recentDate = new Date(
      Date.now() - 2 * 24 * 60 * 60 * 1000,
    ).toISOString();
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

  it("5. Shared-vector parity between server formatShellSafeArg and Studio VM posixShellQuote + full-width container-math Objects grid CSS", () => {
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
      let started = false;
      let inSingle = false;
      let inDouble = false;
      let escaped = false;
      for (let i = scanFrom; i < src.length; i++) {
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
          if (started && braceDepth === 0) {
            return src.slice(start, i + 1);
          }
        }
      }
      throw new Error(`unterminated block for ${anchor}`);
    }

    const cliCmdBlock = extractBlock(
      DEFAULT_SHELL_JS,
      "function buildCreateObjectCliCommand(",
    );
    const api = vm.runInNewContext(
      `${cliCmdBlock}\n({ buildCreateObjectCliCommand })`,
      {},
    ) as {
      buildCreateObjectCliCommand: (
        r: string,
        k: string,
        n: string,
        p?: string,
      ) => string;
    };

    const extractNameArg = (cmd: string): string => {
      const idx = cmd.indexOf("--name ");
      if (idx !== -1) return cmd.slice(idx + "--name ".length);
      const eqIdx = cmd.indexOf("--name=");
      if (eqIdx !== -1) return cmd.slice(eqIdx + "--name=".length);
      throw new Error(`missing --name in: ${cmd}`);
    };

    // Shared vectors checked across BOTH server formatShellSafeArg AND browser VM posixShellQuote
    const sharedVectors: Array<{ input: string; expected: string }> = [
      { input: "api\u001b[2Jname", expected: "'api[2Jname'" },
      { input: "bell\u0007here", expected: "bellhere" },
      { input: "del\u007fchar", expected: "delchar" },
      { input: "c1\u0085ctrl", expected: "c1ctrl" },
      { input: "line\u2028sep", expected: "'line sep'" },
      { input: "bidi\u202eoverride", expected: "bidioverride" },
      { input: "iso\u2066isolate\u2069", expected: "isoisolate" },
      { input: "a\nb", expected: "'a b'" },
      { input: "-rf", expected: "'-rf'" },
      { input: "👨‍👩‍👧", expected: "'👨‍👩‍👧'" },
      { input: "⚠️", expected: "'⚠️'" },
      { input: "می\u200cخواهم", expected: "'می\u200cخواهم'" },
    ];

    for (const vec of sharedVectors) {
      const serverOut = formatShellSafeArg(vec.input);
      const clientCmd = api.buildCreateObjectCliCommand(
        "/ops",
        "service",
        vec.input,
        "",
      );
      const clientOut = extractNameArg(clientCmd);
      expect(serverOut, `server formatShellSafeArg(${JSON.stringify(vec.input)})`).toBe(
        vec.expected,
      );
      expect(clientOut, `client posixShellQuote(${JSON.stringify(vec.input)})`).toBe(
        vec.expected,
      );
      // Neither side may emit any forbidden control/bidi char
      expect(serverOut).not.toMatch(
        /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/,
      );
      expect(clientCmd).not.toMatch(
        /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/,
      );
    }

    // CSS invariants: full-width .objects-directory + container-math .objects-compact-grid + zero @media overrides
    expect(DEFAULT_SHELL_CSS).not.toMatch(/\.objects-directory\s*\{[^}]*max-width/s);
    const gridMatch = /\.objects-compact-grid\s*\{([^}]*)\}/.exec(DEFAULT_SHELL_CSS);
    expect(gridMatch).not.toBeNull();
    expect(gridMatch![1]).toContain(
      "repeat(auto-fill, minmax(min(100%, max(385px, calc((100% - 60px) / 4))), 1fr))",
    );
    const mediaBlocks =
      DEFAULT_SHELL_CSS.match(/@media[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    for (const block of mediaBlocks) {
      expect(block).not.toContain(".objects-compact-grid");
    }
    expect(DEFAULT_SHELL_CSS).toMatch(
      /@media\s*\(max-width:\s*560px\)\s*\{[^}]*\.object-dir-ident/s,
    );
  });

  it("6. MindPulse VM tooltip deduplication removes duplicate middot segments for nested AND non-nested idle browser sessions", () => {
    interface MiniEl {
      tagName: string;
      className: string;
      textContent: string;
      title: string;
      tabIndex: number;
      type?: string;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      children: MiniEl[];
      classList: {
        add: (...cls: string[]) => void;
        remove: (...cls: string[]) => void;
        contains: (cls: string) => boolean;
      };
      appendChild: (c: MiniEl) => MiniEl;
      setAttribute: (k: string, v: string) => void;
      addEventListener: () => void;
      querySelectorAll: (sel: string) => MiniEl[];
      querySelector: (sel: string) => MiniEl | null;
      offsetWidth: number;
    }

    const makeEl = (tag: string): MiniEl => {
      const el: MiniEl = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        title: "",
        tabIndex: -1,
        dataset: {},
        attrs: {},
        children: [],
        offsetWidth: 0,
        classList: {
          add(...cls) {
            const set = new Set(el.className.split(/\s+/).filter(Boolean));
            for (const c of cls) set.add(c);
            el.className = Array.from(set).join(" ");
          },
          remove(...cls) {
            const set = new Set(el.className.split(/\s+/).filter(Boolean));
            for (const c of cls) set.delete(c);
            el.className = Array.from(set).join(" ");
          },
          contains(cls) {
            return el.className.split(/\s+/).includes(cls);
          },
        },
        appendChild(c) {
          el.children.push(c);
          return c;
        },
        setAttribute(k, v) {
          el.attrs[k] = v;
        },
        addEventListener() {},
        querySelectorAll(sel) {
          const out: MiniEl[] = [];
          const attrMatch = /^\[([a-z-]+)="([^"]+)"\]$/.exec(sel);
          const walk = (node: MiniEl) => {
            for (const ch of node.children) {
              if (attrMatch) {
                const attrName = attrMatch[1]!;
                const want = attrMatch[2]!;
                if (attrName.startsWith("data-")) {
                  const camel = attrName
                    .slice(5)
                    .replace(/-([a-z])/g, (_, x: string) => x.toUpperCase());
                  if (ch.dataset[camel] === want) out.push(ch);
                } else if (ch.attrs[attrName] === want) {
                  out.push(ch);
                }
              } else if (sel.startsWith(".")) {
                if (ch.classList.contains(sel.slice(1))) out.push(ch);
              }
              walk(ch);
            }
          };
          walk(el);
          return out;
        },
        querySelector(sel) {
          return el.querySelectorAll(sel)[0] ?? null;
        },
      };
      return el;
    };

    const extractBlock = (src: string, anchor: string): string => {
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
      throw new Error(`unterminated block for ${anchor}`);
    };

    const nowIso = new Date().toISOString();
    const idleBrowserPulse = {
      sessionId: "ps_idle_browser",
      actorId: "matthew",
      actorDisplayName: "Matthew",
      actorKind: "human",
      clientHint: "browser",
      realmPath: "/",
      online: true,
      active: true,
      heartbeat: true,
      state: "observing",
      turnPhase: "none",
      note: null,
      keys: [],
      trail: [],
      lastWrite: null,
      activity: null,
      lastActionAt: nowIso,
      lastSeenAt: nowIso,
      ageSeconds: 2,
    };

    const state: Record<string, unknown> = {
      lang: "zh-CN",
      whoami: {
        org: { name: "Acme Root" },
        actor: { id: "matthew", kind: "human", displayName: "Matthew" },
      },
      realms: [{ id: "r_root", path: "/", name: "Acme Root", parentId: null }],
      pulses: [idleBrowserPulse],
      inFlight: [
        {
          key: "ENG-42",
          label: "ENG-42",
          hasCollision: false,
          workingRoots: 1,
          realms: ["/ops"],
          participants: [
            {
              sessionId: "ps_flight_1",
              actorId: "bot",
              actorDisplayName: "Bot",
              actorKind: "agent",
              clientHint: "codex",
              realmPath: "/ops",
              online: true,
              active: true,
              heartbeat: true,
              state: "working",
              keys: ["ENG-42"],
              note: null,
              trail: [],
              lastWrite: null,
              activity: null,
              lastActionAt: nowIso,
              lastSeenAt: nowIso,
            },
          ],
        },
      ],
      presenceCollapsed: false,
      presenceMode: "people",
      collapsedActorIds: new Set<string>(),
      actorVisibleCounts: new Map<string, number>(),
      presenceScrollTop: 0,
      selfPulseSessionId: "ps_idle_browser",
      presenceHovered: false,
      popover: null,
      pendingPulsePatch: null,
    };

    const bundle = [
      'const SVG_NS = "http://www.w3.org/2000/svg";',
      "const ACTOR_SESSION_PAGE_SIZE = 5;",
      "const PULSE_ONLINE_WINDOW_MS = 90_000;",
      "const PULSE_ACTIVE_WINDOW_MS = 15 * 60_000;",
      "const PULSE_TURN_ENDED_WINDOW_MS = 24 * 60 * 60_000;",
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
      extractBlock(DEFAULT_SHELL_JS, "function buildPresencePane("),
      "({ dedupTooltipParts, buildPresencePane })",
    ].join("\n\n");

    const api = vm.runInNewContext(bundle, {
      state,
      document: {
        createElement: (tag: string) => makeEl(tag),
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
      },
      rectOf: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      pointRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      createIconSwitch: () => makeEl("div"),
      renderPopoverLayer: () => {},
      flushPendingPulsePatch: () => {},
      Date,
    }) as {
      dedupTooltipParts: (parts: Array<string | null | undefined>) => string;
      buildPresencePane: () => MiniEl;
    };

    const assertNoDuplicateSegments = (title: string, label: string) => {
      expect(title.length, `${label} title should be non-empty`).toBeGreaterThan(0);
      const segments = title.split(" · ").map((s) => s.trim());
      expect(new Set(segments).size, `${label} has duplicate tooltip segment in "${title}"`).toBe(
        segments.length,
      );
    };

    // 1. Nested idle browser session (in People mode, actor expanded)
    state.presenceMode = "people";
    const peoplePane = api.buildPresencePane();
    const nestedBrowserRow = peoplePane.querySelector(
      '[data-session-id="ps_idle_browser"]',
    )!;
    expect(nestedBrowserRow).not.toBeNull();
    assertNoDuplicateSegments(nestedBrowserRow.title, "nested idle browser session");

    // Actor group header row also has zero duplicate segments
    const actorHeaderRow = peoplePane.querySelector('[data-actor-id="matthew"]')!;
    expect(actorHeaderRow).not.toBeNull();
    assertNoDuplicateSegments(actorHeaderRow.title, "actor group header");

    // 2. Non-nested idle browser session (in Tasks / in-flight mode, unkeyed section)
    state.presenceMode = "in-flight";
    const flightPane = api.buildPresencePane();
    const flatBrowserRow = flightPane.querySelector(
      '[data-session-id="ps_idle_browser"]',
    )!;
    expect(flatBrowserRow).not.toBeNull();
    assertNoDuplicateSegments(flatBrowserRow.title, "non-nested idle browser session");

    // Work-flight row whose lead participant's primaryText equals w.key has zero duplicate ENG-42
    const flightRow = flightPane.querySelector('[data-work-key="ENG-42"]')!;
    expect(flightRow).not.toBeNull();
    assertNoDuplicateSegments(flightRow.title, "work-flight row");
  });

  it("7. Exhaustive JS-vs-SQLite ISO-8601 fuzz matrix: 0 mismatches and 0ms drift across lowercase z, tz whitespace, sub-ms rounding, rollovers & non-ISO inputs", () => {
    const memDb = new DatabaseSync(":memory:");
    try {
      registerMeruIsoMsFunction(memDb);
      const stmt = memDb.prepare(
        `WITH v(x) AS (SELECT ?) SELECT meru_iso_ms(v.x) AS ts FROM v`,
      );

      // Direct spot checks for sub-ms rounding, whitespace, long fractions, and year-9999 UTC rollover
      const spotCases = [
        "2026-10-16T20:02:02z",
        "2026-10-16T20:02:02 Z",
        "2026-10-16T20:02:02   +08:00",
        "2026-10-16T20:02:02\t-05:30",
        "2026-10-16T20:02:02.1234Z",
        "2026-10-16T20:02:02.1235Z",
        "2026-10-16T20:02:02.1239Z",
        "2026-10-16T20:02:02.0035Z",
        "2026-10-16T20:02:02.9999Z",
        "2026-12-17T00:00:01.0004999999999999Z",
        "9999-12-31T23:59:59-01:00",
        "0000-01-01T00:00:00+01:00",
        "2026-10-16T20:02:02\u000b",
        "2026-10-16T20:02:02\f",
        "2026-10-16t20:02:02Z",
      ];
      for (const c of spotCases) {
        const sqlRow = stmt.get(c) as { ts: number | null };
        const sqlMs = sqlRow.ts === null ? null : Number(sqlRow.ts);
        const jsMs = parseStrictSqlCompatibleIsoMs(c);
        expect(jsMs, `spot parity mismatch on ${JSON.stringify(c)}`).toBe(sqlMs);
      }

      // Cartesian fuzz matrix across dates × seps × times × tz-spaces × timezones × outer whitespace
      const dates = [
        "2026-10-16",
        "2024-02-29",
        "2026-02-29",
        "2026-02-31",
        "2026-04-31",
        "2026-13-01",
        "0050-01-01",
        "2099-01-01",
        "2026/09/01",
        "Sep 1 2026",
        "2099",
        "now",
      ];
      const seps = ["", "T", "t", " ", "  ", "\t"];
      const times = [
        "",
        "00:00",
        "12:34",
        "23:59:59",
        "24:00:00",
        "20:02:02.1",
        "20:02:02.1234",
        "20:02:02.1235",
        "20:02:02.1239",
        "20:02:02.0035",
        "20:02:02.9999",
        "20:02:02.",
        "12:60:00",
      ];
      const tzSpaces = ["", " ", "\t", "\n", "\u000b"];
      const tzs = [
        "",
        "Z",
        "z",
        "+00:00",
        "-00:00",
        "+08:00",
        "-05:30",
        "+14:59",
        "+15:00",
        "+0800",
        "+08:60",
        " garbage",
      ];
      const wraps: Array<[string, string]> = [
        ["", ""],
        [" ", " "],
        ["\t", "\n"],
        ["\u000b", "\f"],
      ];

      let checked = 0;
      const mismatches: Array<{ s: string; sqlMs: number | null; jsMs: number | null }> = [];
      for (const d of dates) {
        for (const sep of seps) {
          for (const tm of times) {
            if (sep === "" && tm !== "") continue;
            for (const tzSp of tzSpaces) {
              if (tm === "" && tzSp !== "") continue;
              for (const tz of tzs) {
                if (tm === "" && tz !== "" && tz !== "Z" && tz !== "z" && tz !== "+08:00") {
                  continue;
                }
                const [pre, post] = wraps[checked % wraps.length]!;
                const candidate = `${pre}${d}${sep}${tm}${tzSp}${tz}${post}`;
                checked += 1;
                const sqlRow = stmt.get(candidate) as { ts: number | null };
                const sqlMs = sqlRow.ts === null ? null : Number(sqlRow.ts);
                const jsMs = parseStrictSqlCompatibleIsoMs(candidate);
                if (sqlMs !== jsMs && mismatches.length < 10) {
                  mismatches.push({ s: candidate, sqlMs, jsMs });
                }
              }
            }
          }
        }
      }

      expect(checked).toBeGreaterThan(5000);
      expect(mismatches).toEqual([]);
    } finally {
      memDb.close();
    }
  });
});
