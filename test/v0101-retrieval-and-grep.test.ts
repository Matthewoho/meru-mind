import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  anyTextMatchesGrep,
  buildSnippetWithMeta,
  collectSanitizedPayloadStrings,
  createAuthToken,
  createMindEngine,
  extractSanitizedPayloadLines,
  foldWithOffsetMap,
  formatGrepMarkdown,
  formatGrepMessage,
  formatSearchMarkdown,
  LocalMindSurface,
  matchBlocksWithGrep,
  MindError,
  MindPulseStore,
  parseGrepPatterns,
  RemoteMindSurface,
  RULE_SUBTYPE_METHODOLOGY,
  sliceCenteredMatchLine,
  startMindServer,
  withLivePulse,
  type Actor,
  type GrepResult,
  type MindEngine,
  type MindServerHandle,
  type Principal,
  type RecordKind,
} from "../src/index.js";
import { createMindMcpServer } from "../src/mcp.js";
import { findRelatedActiveForEcho } from "../src/engine/surface-write.js";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

const HUMAN_ACTOR: Actor = { id: "alice", kind: "human" };
const AGENT_ACTOR: Actor = { id: "agent-lab", kind: "agent", family: "codex" };

const VALID_METHODOLOGY_BODY = [
  "## When to use",
  "When executing a staging or production rollout with METH_SECRET_BODY_888.",
  "## Steps",
  "1. Check commit digest and 雪崩回滚预案.",
  "2. Verify readback after deployment.",
  "## Definition of Done",
  "Verified live status and recorded execution finding.",
  "## Controlled References",
  "runbooks/release.md",
].join("\n");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];
const openRawServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function addRecord(
  engine: MindEngine,
  params: {
    targetRealmId: string;
    viewerRealmId: string;
    kind: RecordKind;
    extKind?: string | null;
    title: string;
    body?: string;
    payload?: Record<string, unknown>;
    appliesWhen?: string | null;
    actor?: Actor;
    occurredAt?: string | null;
    sensitivity?: "public" | "internal" | "secret";
    objectIds?: string[];
    refs?: string[];
  },
) {
  return engine.ledger.appendRecord({
    actor: params.actor ?? AGENT_ACTOR,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    kind: params.kind,
    ...(params.kind === "decision"
      ? { appliesWhen: params.appliesWhen ?? "When this policy applies" }
      : {}),
    extKind: params.extKind,
    title: params.title,
    payload: params.payload ?? { body: params.body ?? "" },
    occurredAt: params.occurredAt,
    sensitivity: params.sensitivity,
    objectIds: params.objectIds,
    refs: params.refs,
  });
}

afterEach(async () => {
  while (openRawServers.length > 0) {
    const rawSrv = openRawServers.pop()!;
    await new Promise<void>((resolve) => rawSrv.close(() => resolve()));
  }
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

// ============================================================================
// 1. Weak-Tail Fix, Exhaustive Pagination Property & Write-Echo Protection
// ============================================================================

describe("v0.10.1 Search Bug Fixes: Weak-Tail Preservation, Pagination & Write-Echo", () => {
  it("1. Preserves weak tail leads below strong hits, paginates cleanly to exhaustion, and excludes weak leads from surface-write relatedActive", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-weak-tail-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "WeakTailOrg",
      policy: "open",
    });

    // Create 5 strong hits (cover all 3 concepts) and 4 weak hits (cover only 1 of 3 concepts)
    const strongIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `WT_ALPHA WT_BETA WT_GAMMA strong record ${i}`,
        body: `Complete coverage of WT_ALPHA, WT_BETA, and WT_GAMMA (${i}).`,
        occurredAt: `2026-12-1${i}T10:00:00.000Z`,
      });
      strongIds.push(r.id);
    }

    const weakIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `WT_ALPHA partial lead ${i}`,
        body: `Mentions only WT_ALPHA without the other concepts (${i}).`,
        occurredAt: `2026-12-2${i}T10:00:00.000Z`,
      });
      weakIds.push(r.id);
    }

    const singleShot = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "WT_ALPHA WT_BETA WT_GAMMA",
      limit: 20,
    });
    expect("evidenceState" in singleShot).toBe(false);
    expect("strongCount" in singleShot).toBe(false);
    expect("weakCount" in singleShot).toBe(false);
    expect(singleShot.totalMatched).toBe(9);
    expect(singleShot.items).toHaveLength(9);
    expect(singleShot.matchedTerms).toEqual([
      { term: "WT_BETA", docCount: 5 },
      { term: "WT_GAMMA", docCount: 5 },
      { term: "WT_ALPHA", docCount: 9 },
    ]);
    expect(singleShot.absentTerms).toBeUndefined();

    // First 5 are full-coverage hits, last 4 are partial tail leads
    const firstFive = singleShot.items.slice(0, 5);
    const lastFour = singleShot.items.slice(5);
    expect(singleShot.items.every((i) => !("strength" in i))).toBe(true);
    expect(new Set(firstFive.map((i) => i.id))).toEqual(new Set(strongIds));
    expect(new Set(lastFour.map((i) => i.id))).toEqual(new Set(weakIds));

    // Property test: paginate with limit=3 to exhaustion -> exact union, zero duplicates, exact order
    const pagedItems: typeof singleShot.items = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      const page = await engine.sea.search({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        query: "WT_ALPHA WT_BETA WT_GAMMA",
        limit: 3,
        cursor,
      });
      pages += 1;
      expect(page.totalMatched).toBe(9);
      expect(page.matchedTerms).toEqual(singleShot.matchedTerms);
      pagedItems.push(...page.items);
      if (!page.nextCursor) {
        expect(page.omittedCount).toBe(0);
        break;
      }
      cursor = page.nextCursor;
      expect(pages).toBeLessThan(10);
    }

    expect(pages).toBe(3);
    expect(pagedItems).toHaveLength(9);
    expect(new Set(pagedItems.map((i) => i.id)).size).toBe(9);
    expect(pagedItems.map((i) => i.id)).toEqual(
      singleShot.items.map((i) => i.id),
    );

    // surface-write relatedActive echo MUST exclude weak tail leads even when strong < limit
    const singleStrong = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ECHO_ONE ECHO_TWO ECHO_THREE strong existing",
      body: "Covers ECHO_ONE ECHO_TWO ECHO_THREE",
    });
    const weakEchoNoise = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ECHO_ONE weak tail lead only",
      body: "Mentions only ECHO_ONE",
    });
    const newlyWritten = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ECHO_ONE ECHO_TWO ECHO_THREE newly written",
      body: "Fresh finding",
    });

    const echo = await findRelatedActiveForEcho({
      sea: engine.sea,
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      newRecord: newlyWritten,
      limit: 3,
    });
    expect(echo.map((e) => e.id)).toContain(singleStrong.id);
    expect(echo.map((e) => e.id)).not.toContain(weakEchoNoise.id);
    expect(echo.map((e) => e.id)).not.toContain(newlyWritten.id);
  });

  it("2. --sort recent keeps filtering weak hits and surfaces filteredWeakCount even when strong results exist", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-recent-weak-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "RecentWeakOrg",
      policy: "open",
    });

    const strongRec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "REC_A REC_B REC_C strong",
      body: "Has REC_A REC_B REC_C",
      occurredAt: "2026-12-10T10:00:00.000Z",
    });
    const weakRec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "REC_A weak only",
      body: "Only REC_A",
      occurredAt: "2026-12-20T10:00:00.000Z",
    });

    const res = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "REC_A REC_B REC_C",
      sort: "recent",
    });
    expect(res.items.map((i) => i.id)).toEqual([strongRec.id]);
    expect(res.items.map((i) => i.id)).not.toContain(weakRec.id);
    expect("strongCount" in res).toBe(false);
    expect("weakCount" in res).toBe(false);
    expect(res.filteredWeakCount).toBe(1);
  });
});

// ============================================================================
// 2. Snippet-Length Accounting Fix (Short Body + Long Indexed Attachment)
// ============================================================================

describe("v0.10.1 Snippet-Length Accounting & Markdown Formatting", () => {
  it("3. Uses passage.totalLen for contentChars on both record and seabed attachment passages (never shownChars > contentChars)", async () => {
    const homeDir = makeTempDir("meru-v0101-snippet-len-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SnippetLenOrg",
      policy: "open",
    });

    // Short 80-char record body + >3000-char indexed .md attachment -> previously produced [228/80 chars]!
    const shortBody = "Short summary pointing to the attached full incident audit report.";
    const rec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Incident audit pointer",
      body: shortBody,
    });
    const longAttText =
      `${"Background audit section line with repeated filler details.\n".repeat(45)}` +
      `CRITICAL_ATTACHMENT_NEEDLE_771: exact root cause verified across 42 nodes.\n` +
      `${"Closing appendix notes and verification logs.\n".repeat(20)}`;
    engine.db.insertEntryBlob({
      id: "att_sniplen_rec01",
      orgId: org.id,
      entryId: rec.id,
      ordinal: 0,
      storageKey: "blobs/rec-audit.md",
      filename: "rec-audit.md",
      mime: "text/markdown",
      channel: "file",
      bytes: Buffer.byteLength(longAttText, "utf8"),
      sha256: "c".repeat(64),
      companionText: "Incident audit report",
      bodyText: longAttText,
      createdBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    // Short seabed entry + >3000-char indexed .md attachment
    const shortSeaText = "Short raw note referencing attached log dump.";
    const sea = await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "evidence",
      text: shortSeaText,
    });
    const longSeaAtt =
      `${"Raw telemetry log preamble lines.\n".repeat(55)}` +
      `SEABED_ATTACHMENT_NEEDLE_882: latency spike traced to egress proxy.\n` +
      `${"Trailing telemetry metrics.\n".repeat(25)}`;
    engine.db.insertEntryBlob({
      id: "att_sniplen_sea01",
      orgId: org.id,
      entryId: sea.id,
      ordinal: 0,
      storageKey: "blobs/sea-dump.md",
      filename: "sea-dump.md",
      mime: "text/markdown",
      channel: "file",
      bytes: Buffer.byteLength(longSeaAtt, "utf8"),
      sha256: "d".repeat(64),
      companionText: "Telemetry dump",
      bodyText: longSeaAtt,
      createdBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    await engine.sea.rebuild();

    const recSearch = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "CRITICAL_ATTACHMENT_NEEDLE_771",
      limit: 5,
    });
    const recHit = recSearch.items.find((i) => i.id === rec.id);
    expect(recHit).toBeDefined();
    expect(recHit!.truncated).toBe(true);
    expect(recHit!.shownChars).toBeGreaterThan(shortBody.length);
    expect(recHit!.contentChars).toBeGreaterThan(longAttText.length);
    expect(recHit!.shownChars).toBeLessThanOrEqual(recHit!.contentChars);

    const seaSearch = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "SEABED_ATTACHMENT_NEEDLE_882",
      limit: 5,
    });
    const seaHit = seaSearch.items.find((i) => i.id === sea.id);
    expect(seaHit).toBeDefined();
    expect(seaHit!.truncated).toBe(true);
    expect(seaHit!.shownChars).toBeGreaterThan(shortSeaText.length);
    expect(seaHit!.contentChars).toBeGreaterThan(longSeaAtt.length);
    expect(seaHit!.shownChars).toBeLessThanOrEqual(seaHit!.contentChars);
  });

  it("4. Formats # Search strong+weak breakdown header & honest grep coverage messages across active, --history, zero-hit, and capped states", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-md-headers-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "MdHeaderOrg",
      policy: "open",
    });

    await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "HDR_ALPHA HDR_BETA HDR_GAMMA full decision",
      body: "Covers HDR_ALPHA HDR_BETA HDR_GAMMA cleanly.",
    });
    await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "HDR_ALPHA partial weak lead",
      body: "Mentions only HDR_ALPHA.",
    });

    // Full + partial search -> factual `> Terms:` line shows per-term docCount, zero [weak] / [missing: ...]
    const mixedSearch = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "HDR_ALPHA HDR_BETA HDR_GAMMA",
      limit: 10,
    });
    const mixedMd = formatSearchMarkdown(mixedSearch);
    expect(mixedMd).toContain(
      "> Terms: matched `HDR_BETA` (1), `HDR_GAMMA` (1), `HDR_ALPHA` (2)",
    );
    expect(mixedMd).not.toContain("strong +");
    expect(mixedMd).not.toContain("[weak]");
    expect(mixedMd).not.toContain("[missing:");
    expect(mixedMd).not.toContain("More matches (title index:");

    // Exact-coverage search -> factual `> Terms:` line, zero quality-tier labels
    const strongOnly = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      query: "HDR_BETA HDR_GAMMA",
      limit: 10,
    });
    const strongMd = formatSearchMarkdown(strongOnly);
    expect(strongMd).toContain(
      "> Terms: matched `HDR_BETA` (1), `HDR_GAMMA` (1)",
    );
    expect(strongMd).not.toContain("strong +");

    // Honest grep coverage messages across all 4 combinations
    const activeHitMsg = formatGrepMessage({
      totalMatched: 3,
      scannedEntries: 100,
      scanComplete: true,
      includeHistory: false,
    });
    expect(activeHitMsg).toContain("active visible entries + indexed text");
    expect(activeHitMsg).toContain("history & unindexed attachments not scanned");

    const historyHitMsg = formatGrepMessage({
      totalMatched: 3,
      scannedEntries: 150,
      scanComplete: true,
      includeHistory: true,
    });
    expect(historyHitMsg).toContain("active+historical visible entries + indexed text");
    expect(historyHitMsg).toContain("unindexed attachments not scanned");
    expect(historyHitMsg).not.toContain("history &");

    const zeroActiveMsg = formatGrepMessage({
      totalMatched: 0,
      scannedEntries: 100,
      scanComplete: true,
      includeHistory: false,
    });
    expect(zeroActiveMsg).toContain("no auto alias expansion");
    expect(zeroActiveMsg).toContain("--history");
    expect(zeroActiveMsg).toContain("meru-mind search");

    const cappedZeroMsg = formatGrepMessage({
      totalMatched: 0,
      scannedEntries: 25000,
      scanComplete: false,
      includeHistory: true,
    });
    expect(cappedZeroMsg).toContain("scan incomplete");

    // Grep Markdown renders honest > **Scope**: line on BOTH non-empty and empty results
    const grepHit = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "HDR_GAMMA",
    });
    const grepHitMd = formatGrepMarkdown(grepHit);
    expect(grepHitMd).toContain("> **Scope**:");
    expect(grepHitMd).toContain("history & unindexed attachments not scanned");

    const grepMiss = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ZZZ_NOT_PRESENT_999",
    });
    const grepMissMd = formatGrepMarkdown(grepMiss);
    expect(grepMissMd).toContain("> **Scope**:");
    expect(grepMissMd).toContain("no auto alias expansion");
  });

  it("5. Whole-string grep prefilter preserves exact L<n> line numbers across multi-key payloads", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-grep-prefilter-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "PrefilterLineOrg",
      policy: "open",
    });

    const payload = {
      body: "body line 1\nbody line 2\nbody line 3",
      notes: "notes line 4\nPREFILTER_L5_TARGET exact match\nnotes line 6",
    };
    const rec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Multi-key payload line numbering",
      payload,
    });

    // Helper unit check: collectSanitizedPayloadStrings order matches extractSanitizedPayloadLines
    const leafStrings = collectSanitizedPayloadStrings(payload);
    expect(leafStrings).toHaveLength(2);
    expect(anyTextMatchesGrep(leafStrings, parseGrepPatterns("PREFILTER_L5_TARGET"))).toBe(true);
    expect(anyTextMatchesGrep(leafStrings, parseGrepPatterns("NOT_IN_PAYLOAD_999"))).toBe(false);

    // Hit in second key (`notes` line 2) MUST report line 5 (3 body lines + 2), never line 2!
    const gr = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "PREFILTER_L5_TARGET",
      context: 1,
    });
    const hit = gr.items.find((i) => i.id === rec.id);
    expect(hit).toBeDefined();
    expect(hit!.lines[0]?.line).toBe(5);
    expect(hit!.lines[0]?.contextBefore).toEqual(["notes line 4"]);
    expect(hit!.lines[0]?.contextAfter).toEqual(["notes line 6"]);
  });
});

// ============================================================================
// 4. Agent-Native Literal/OR grep — Parsing, Differential, Ranking, Zero-Oracle & Caps
// ============================================================================

describe("v0.10.1 Agent-Native Literal/OR grep", () => {
  it("6. Pattern parser & helper unit tests: | and \\| alternation, --literal, rejections, metachar notice, NFKC offset slicing & payload leaf extraction", () => {
    // v0.10.4: `|` splits top-level regex OR branches; `\|` matches a literal pipe
    const p1 = parseGrepPatterns("alpha|beta\\|gamma");
    expect(p1.dialect).toBe("re2-v1");
    expect(p1.patterns).toEqual(["alpha", "beta\\|gamma"]);
    expect(p1.needles.map((n) => n.folded)).toEqual(["alpha", "beta|gamma"]);

    // Deduplication preserves first-seen label
    const dedup = parseGrepPatterns("CDN|cdn|ＣＤＮ");
    expect(dedup.patterns).toEqual(["CDN"]);
    expect(dedup.needles).toEqual([{ label: "CDN", folded: "cdn" }]);

    // Case-sensitive preserves distinct cases
    const cs = parseGrepPatterns("CDN|cdn", { caseSensitive: true });
    expect(cs.patterns).toEqual(["CDN", "cdn"]);

    // Literal mode preserves literal pipe & regex metacharacters under fixed-v1
    const lit = parseGrepPatterns("a|b.*", { literal: true });
    expect(lit.dialect).toBe("fixed-v1");
    expect(lit.patterns).toEqual(["a|b.*"]);

    // v0.10.4: valid restricted RE2 patterns compile cleanly (zero silent fallback)
    for (const pat of [
      "foo.*bar",
      "foo.+bar",
      "\\bexact\\b",
      "\\d{3}",
      "^start",
      "end$",
      "foo.*(group|other)",
    ]) {
      const parsed = parseGrepPatterns(pat);
      expect(parsed.dialect).toBe("re2-v1");
      expect(parsed.canUseExactLiteralFastPath).toBe(false);
    }
    // Pure literal wrapped in group optimizes cleanly onto the exact literal fast path
    expect(parseGrepPatterns("(group)").canUseExactLiteralFastPath).toBe(true);
    // Overly broad / catastrophic patterns are rejected strictly with MindError("INVALID_INPUT")
    for (const tooBroad of ["[a-z]+", "((((a+)+)+)+)+$"]) {
      expect(() => parseGrepPatterns(tooBroad), `reject "${tooBroad}"`).toThrow(
        MindError,
      );
    }

    // Invalid inputs rejected with MindError("INVALID_INPUT")
    const invalidPatterns = [
      "",
      "   ",
      "line1\nline2",
      "x".repeat(257),
      "|foo",
      "foo|",
      "foo||bar",
      "a|valid",
      "x",
      Array.from({ length: 17 }, (_, i) => `t${i}`).join("|"),
    ];
    for (const bad of invalidPatterns) {
      expect(() => parseGrepPatterns(bad), `reject "${bad}"`).toThrow(
        MindError,
      );
    }

    // NFKC offset map & centered slicing across length-changing ligature `ﬁ` -> `fi`
    const ligPrefix = "ﬁ".repeat(120); // 120 code points, expands to 240 chars under NFKC!
    const ligSuffix = "z".repeat(120);
    const ligLine = `${ligPrefix}TARGET_NEEDLE${ligSuffix}`;
    const foldMap = foldWithOffsetMap(ligLine, false);
    const foldIdx = foldMap.folded.indexOf("target_needle");
    expect(foldIdx).toBe(240); // 120 * 2
    const origStart = foldMap.startMap[foldIdx]!;
    const origEnd = foldMap.endMap[foldIdx + "target_needle".length - 1]!;
    expect(ligLine.slice(origStart, origEnd)).toBe("TARGET_NEEDLE");
    const sliced = sliceCenteredMatchLine(ligLine, origStart, origEnd, 160);
    expect(Array.from(sliced).length).toBeLessThanOrEqual(160);
    expect(sliced).toContain("TARGET_NEEDLE");
    expect(sliced.startsWith("…")).toBe(true);
    expect(sliced.endsWith("…")).toBe(true);

    // Payload leaf extraction never emits JSON keys
    const leafLines = extractSanitizedPayloadLines({
      body: "first line\nsecond line",
      summary: "summary value",
      nested: { secretKeyName: "nested leaf", count: 42, arr: ["arr leaf"] },
    });
    expect(leafLines).toEqual([
      "first line",
      "second line",
      "summary value",
      "nested leaf",
      "arr leaf",
    ]);
    expect(leafLines.join("\n")).not.toContain("secretKeyName");
    expect(leafLines.join("\n")).not.toContain("body");
  });

  it("7. Fullwidth/NFKC, quotes/backslashes, non-matching JSON keys, decision appliesWhen, indexed attachments, minified 10k-char JSON & context -C", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-grep-diff-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "GrepDiffOrg",
      policy: "open",
    });

    const nfkcRec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ＣＤＮ 节点核查",
      payload: {
        body: '状态：完成\nQuoted path: "C:\\\\srv\\\\edge\\\\conf.json"\nplain tail',
        detail: "no field name match",
      },
    });

    const appliesRec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "Edge routing decision",
      appliesWhen: "When traffic enters APPLIES_WHEN_MARKER_404 POPs",
      body: "Standard routing body.",
    });

    const minifiedJson = `{"padA":"${"a".repeat(5000)}","needle":"MINIFIED_JSON_NEEDLE_777","padB":"${"b".repeat(5000)}"}`;
    const minifiedRec = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Huge minified payload",
      body: minifiedJson,
    });

    const attParent = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Attachment host record",
      body: "See attached markdown report.",
    });
    const attBody = [
      "Line 1 header",
      "Line 2 context before",
      "Line 3 ATT_TEXT_NEEDLE_555 exact hit",
      "Line 4 context after",
      "Line 5 footer",
    ].join("\n");
    engine.db.insertEntryBlob({
      id: "att_grepbody01",
      orgId: org.id,
      entryId: attParent.id,
      ordinal: 0,
      storageKey: "blobs/report.md",
      filename: "report.md",
      mime: "text/markdown",
      channel: "file",
      bytes: Buffer.byteLength(attBody, "utf8"),
      sha256: "c".repeat(64),
      companionText: "Monthly audit caption",
      bodyText: attBody,
      createdBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    // Fullwidth <-> halfwidth NFKC parity (ＣＤＮ <-> cdn, 状态：完成 <-> 状态:完成)
    const cdnRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "cdn",
    });
    expect(cdnRes.items.map((i) => i.id)).toEqual([nfkcRec.id]);
    expect(cdnRes.items[0]!.lines[0]!.source).toBe("title");

    const colonRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "状态:完成",
    });
    expect(colonRes.items.map((i) => i.id)).toEqual([nfkcRec.id]);
    expect(colonRes.items[0]!.lines[0]!.line).toBe(1);

    // Quotes & backslashes match literally under -F / literal mode
    const quoteBackslashRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: '"C:\\\\srv\\\\edge',
      literal: true,
    });
    expect(quoteBackslashRes.items.map((i) => i.id)).toEqual([nfkcRec.id]);

    // JSON field names "body" / "detail" MUST NOT falsely match records whose values don't contain them
    const bodyKeyRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "detail",
    });
    expect(bodyKeyRes.items).toHaveLength(0);
    const bodyKey2 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "body",
    });
    // Only appliesRec contains literal "body" in "Standard routing body." — NOT nfkcRec/minifiedRec/attParent!
    expect(bodyKey2.items.map((i) => i.id)).toEqual([appliesRec.id]);

    // Decision appliesWhen matched with source === "applies_when"
    const appliesRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "APPLIES_WHEN_MARKER_404",
    });
    expect(appliesRes.items.map((i) => i.id)).toEqual([appliesRec.id]);
    expect(appliesRes.items[0]!.lines[0]!.source).toBe("applies_when");

    // 10,000-char minified JSON line truncates cleanly to <= 160 Unicode chars centered on needle
    const minRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "MINIFIED_JSON_NEEDLE_777",
    });
    expect(minRes.items.map((i) => i.id)).toEqual([minifiedRec.id]);
    const minLineText = minRes.items[0]!.lines[0]!.text;
    expect(Array.from(minLineText).length).toBeLessThanOrEqual(160);
    expect(minLineText).toContain("MINIFIED_JSON_NEEDLE_777");
    expect(minLineText.startsWith("…")).toBe(true);
    expect(minLineText.endsWith("…")).toBe(true);

    // Indexed attachment body match reports attachmentId, filename, 1-based line number & -C context
    const attRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ATT_TEXT_NEEDLE_555",
      context: 1,
    });
    expect(attRes.items.map((i) => i.id)).toEqual([attParent.id]);
    const attLine = attRes.items[0]!.lines[0]!;
    expect(attLine.source).toBe("attachment");
    expect(attLine.attachmentId).toBe("att_grepbody01");
    expect(attLine.filename).toBe("report.md");
    expect(attLine.line).toBe(3);
    expect(attLine.contextBefore).toEqual(["Line 2 context before"]);
    expect(attLine.contextAfter).toEqual(["Line 4 context after"]);
    expect(attRes.attachmentCoverage).toBe("extracted-text-only");
  });

  it("8. Ranking order (conclusions > receipts > seabed; distinct OR hits DESC; rule > decision > finding > proposal; --sort recent) & cursor staleness", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-grep-rank-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "GrepRankOrg",
      policy: "open",
    });

    // Seabed (newest, matches BOTH alternatives — still Bucket 0!)
    const seaBoth = await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "evidence",
      text: "RK_ALT1 and RK_ALT2 newest raw material",
      occurredAt: "2026-12-24T12:00:00.000Z",
    });
    // Receipt (very new, matches BOTH alternatives — Bucket 1!)
    const receiptBoth = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "receipt",
      title: "Patrol receipt RK_ALT1 RK_ALT2",
      body: "Long patrol log with RK_ALT1 and RK_ALT2",
      occurredAt: "2026-12-23T12:00:00.000Z",
      refs: [seaBoth.id],
    });
    // Proposal matching BOTH alternatives (Bucket 2, 2 patterns -> beats 1-pattern rule!)
    const propBoth = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "proposal",
      title: "Proposal matching both RK_ALT1 and RK_ALT2",
      body: "Covers both alternatives.",
      occurredAt: "2026-12-10T12:00:00.000Z",
    });
    // Single-pattern Bucket 2 items: rule > decision > finding
    const ruleOne = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Rule with RK_ALT1",
      body: "Standing rule body.",
      occurredAt: "2026-12-11T12:00:00.000Z",
    });
    const decOne = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "Decision with RK_ALT1",
      body: "Standing decision body.",
      occurredAt: "2026-12-12T12:00:00.000Z",
    });
    const findOne = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Finding with RK_ALT1",
      body: "Finding body.",
      occurredAt: "2026-12-13T12:00:00.000Z",
    });

    const relRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "RK_ALT1|RK_ALT2",
      limit: 20,
    });
    expect(relRes.items.map((i) => i.id)).toEqual([
      propBoth.id, // Bucket 2, 2 distinct patterns
      ruleOne.id, // Bucket 2, 1 pattern, rule (6)
      decOne.id, // Bucket 2, 1 pattern, decision (5)
      findOne.id, // Bucket 2, 1 pattern, finding (4)
      receiptBoth.id, // Bucket 1 (receipt)
      seaBoth.id, // Bucket 0 (seabed)
    ]);
    expect(relRes.countsByKind).toEqual({
      decision: 1,
      evidence: 1,
      finding: 1,
      proposal: 1,
      receipt: 1,
      rule: 1,
    });

    // --sort recent orders strictly by occurredAt DESC regardless of bucket
    const recentRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "RK_ALT1|RK_ALT2",
      sort: "recent",
      limit: 20,
    });
    expect(recentRes.items.map((i) => i.id)).toEqual([
      seaBoth.id,
      receiptBoth.id,
      findOne.id,
      decOne.id,
      ruleOne.id,
      propBoth.id,
    ]);

    // Cursor pagination + scope mismatch + stale cursor detection
    const page1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "RK_ALT1|RK_ALT2",
      limit: 2,
    });
    expect(page1.items.map((i) => i.id)).toEqual([propBoth.id, ruleOne.id]);
    expect(page1.nextCursor).toMatch(/^g2:2:[0-9a-f]{16}$/);

    const page2 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "RK_ALT1|RK_ALT2",
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.items.map((i) => i.id)).toEqual([decOne.id, findOne.id]);

    // Changing pattern with existing cursor -> cursor_scope_mismatch
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "RK_ALT1",
        limit: 2,
        cursor: page1.nextCursor!,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "cursor_scope_mismatch" },
    });

    // Writing a new record invalidates the old cursor -> cursor_stale
    await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Fresh mutation",
      body: "Bumps scoped retrieval revision.",
    });
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "RK_ALT1|RK_ALT2",
        limit: 2,
        cursor: page1.nextCursor!,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "cursor_stale" },
    });
  });

  it("9. Opus Strict Visibility & Zero-Oracle Proof: hidden realm, secret record, redacted record, sanitized hidden ref & methodology body leak ZERO bytes or counts", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-grep-oracle-"),
      enableVector: false,
    });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "TreeOracleOrg",
      policy: "tree",
    });
    const branchA = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "branch-a",
      name: "Branch A",
    });
    const branchB = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "branch-b",
      name: "Branch B",
    });

    // Hidden record in sibling branchB (invisible to viewer bound to branchA!)
    const hiddenB = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: branchB.id,
      viewerRealmId: branchB.id,
      kind: "decision",
      title: "Hidden sibling decision HIDDEN_BRANCH_B_CANARY",
      body: "Confidential sibling secret text.",
    });

    // Secret record in branchA (excluded from grep!)
    await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: branchA.id,
      viewerRealmId: branchA.id,
      kind: "finding",
      title: "Secret record SECRET_REC_IN_A_CANARY",
      body: "Secret payload value.",
      sensitivity: "secret",
    });

    // Redacted record in branchA (excluded from grep!)
    const toRedact = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: branchA.id,
      viewerRealmId: branchA.id,
      kind: "finding",
      title: "Redacted record REDACTED_REC_CANARY",
      body: "Soon redacted.",
    });
    engine.ledger.redact({
      actor: HUMAN_ACTOR,
      viewerRealmId: branchA.id,
      entryId: toRedact.id,
      reason: "test redaction",
    });

    // Visible record in branchA carrying a hidden ref inside payload.proposalId (MUST be stripped by sanitizeRecord BEFORE grep!)
    await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: branchA.id,
      viewerRealmId: branchA.id,
      kind: "finding",
      title: "Visible record with sanitized ref",
      payload: {
        body: "Normal visible body text.",
        proposalId: hiddenB.id,
      },
    });

    // Methodology in branchA: body contains METH_SECRET_BODY_888, title does NOT
    const methA = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: branchA.id,
      viewerRealmId: branchA.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: "Branch A 发布方法论",
      body: VALID_METHODOLOGY_BODY,
    });

    const stripEchoedPattern = (res: GrepResult) => {
      const { pattern: _p, patterns: _ps, ...rest } = res;
      return JSON.stringify(rest);
    };

    const baseline = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: branchA.id,
      pattern: "TOTALLY_NONEXISTENT_CANARY_999",
    });
    expect(baseline.totalMatched).toBe(0);
    expect(baseline.scanComplete).toBe(true);
    expect(baseline.scannedEntries).toBe(2); // ONLY the 2 visible non-secret non-redacted entries in branchA!

    // Probing hidden sibling record ID, sibling text, secret record, redacted record, and methodology body
    // MUST return strictly byte-identical responses modulo echoed pattern/patterns!
    for (const probe of [
      hiddenB.id,
      "HIDDEN_BRANCH_B_CANARY",
      "SECRET_REC_IN_A_CANARY",
      "REDACTED_REC_CANARY",
      "METH_SECRET_BODY_888",
    ]) {
      const res = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: branchA.id,
        pattern: probe,
      });
      expect(stripEchoedPattern(res), `zero-oracle check for ${probe}`).toBe(
        stripEchoedPattern(baseline),
      );
    }

    // Methodology title itself IS still grep-discoverable (source: "title" only)
    const methTitleHit = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: branchA.id,
      pattern: "发布方法论",
    });
    expect(methTitleHit.items.map((i) => i.id)).toEqual([methA.id]);
    expect(methTitleHit.items[0]!.lines).toHaveLength(1);
    expect(methTitleHit.items[0]!.lines[0]!.source).toBe("title");
  });

  it("10. Event-loop non-starvation yield, scanComplete: false priority cap & exact-boundary visibility cap", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-grep-cap-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "GrepCapOrg",
      policy: "open",
    });

    // 3 conclusions, 3 receipts, 4 seabed (total 10 visible) + 2 secret (invisible)
    const concIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "decision",
        title: `CAP_NEEDLE decision ${i}`,
        body: `Decision ${i}`,
      });
      concIds.push(r.id);
    }
    for (let i = 0; i < 3; i += 1) {
      await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "receipt",
        title: `CAP_NEEDLE receipt ${i}`,
        body: `Receipt ${i}`,
        refs: [concIds[0]!],
      });
    }
    for (let i = 0; i < 4; i += 1) {
      await engine.ledger.captureSeabed({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "evidence",
        text: `CAP_NEEDLE seabed ${i}`,
      });
    }
    for (let i = 0; i < 2; i += 1) {
      await addRecord(engine, {
        actor: HUMAN_ACTOR,
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `CAP_NEEDLE secret ${i}`,
        body: `Secret ${i}`,
        sensitivity: "secret",
      });
    }

    // Tight cap of 5 entries: Phase 1 conclusions (3) + 2 receipts scanned; seabed dropped first; scanComplete=false!
    const capped = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "CAP_NEEDLE",
      maxScannedEntries: 5,
    });
    expect(capped.scannedEntries).toBe(5);
    expect(capped.scanComplete).toBe(false);
    expect(capped.totalMatched).toBe(5);
    expect(capped.message).toContain("at least 5");
    expect(capped.message).toContain("scan cap reached");
    // All 3 conclusions MUST be preserved when budget runs out
    for (const cid of concIds) {
      expect(capped.items.map((i) => i.id)).toContain(cid);
    }
    expect(capped.items.every((i) => i.sourceType === "record")).toBe(true);

    // Exact boundary (cap === 10 visible entries, ignoring the 2 secret entries) -> scanComplete: true!
    const exactCap = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "CAP_NEEDLE",
      maxScannedEntries: 10,
    });
    expect(exactCap.scannedEntries).toBe(10);
    expect(exactCap.scanComplete).toBe(true);
    expect(exactCap.totalMatched).toBe(10);

    // 0-match capped message
    const zeroCapped = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "UNMATCHED_CAP_XYZ",
      maxScannedEntries: 5,
    });
    expect(zeroCapped.totalMatched).toBe(0);
    expect(zeroCapped.scanComplete).toBe(false);
    expect(zeroCapped.message).toContain("scan incomplete");

    // Event-loop non-starvation: seed 300 entries so yield threshold (250) fires at least once
    // and verify a concurrent setImmediate probe runs BEFORE grep finishes!
    for (let i = 0; i < 300; i += 1) {
      await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `YIELD_BATCH_${i}`,
        body: `Body for yield non-starvation probe ${i}`,
      });
    }
    let ticksDuringGrep = 0;
    let grepDone = false;
    const grepPromise = engine.sea
      .grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "YIELD_BATCH_299",
      })
      .then((res) => {
        grepDone = true;
        return res;
      });
    const probeTick = () => {
      if (!grepDone) {
        ticksDuringGrep += 1;
        setImmediate(probeTick);
      }
    };
    setImmediate(probeTick);
    const yieldRes = await grepPromise;
    expect(yieldRes.items).toHaveLength(1);
    expect(yieldRes.scanComplete).toBe(true);
    expect(ticksDuringGrep).toBeGreaterThanOrEqual(1);
  });

  it("11. 48 KiB serialized-lines page cap truncates cleanly with nextCursor & supports --about/--kind/--history/--literal", async () => {
    const engine = await createMindEngine({
      homeDir: makeTempDir("meru-v0101-grep-bytecap-"),
      enableVector: false,
    });
    openEngines.push(engine);
    const { rootRealm } = engine.ledger.createOrg({
      name: "GrepByteCapOrg",
      policy: "open",
    });

    const svcObj = engine.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "edge-proxy",
    });

    // Insert 80 records with 2 context-rich 155-char lines each (with -C 2 -> ~1.1 KB of serialized lines per item -> >48 KiB across 80 items!)
    const pad = "x".repeat(130);
    const allIds: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      const r = await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `ByteCap item ${i}`,
        body: [
          `ctx-b2-${pad}`,
          `ctx-b1-${pad}`,
          `PIPE|NEEDLE_CAP ${pad} #1-${i}`,
          `ctx-a1-${pad}`,
          `ctx-a2-${pad}`,
          `PIPE|NEEDLE_CAP ${pad} #2-${i}`,
          `ctx-a3-${pad}`,
          `ctx-a4-${pad}`,
        ].join("\n"),
        ...(i < 3 ? { objectIds: [svcObj.id] } : {}),
      });
      allIds.push(r.id);
    }

    // Literal pipe search with limit=200 & context=2 must trigger 48 KiB cap before returning all 80 items
    const p1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "PIPE|NEEDLE_CAP",
      literal: true,
      context: 2,
      limit: 200,
    });
    expect(p1.totalMatched).toBe(80);
    expect(p1.items.length).toBeGreaterThan(0);
    expect(p1.items.length).toBeLessThan(80);
    expect(p1.nextCursor).toMatch(/^g2:\d+:[0-9a-f]{16}$/);
    const p1Bytes = p1.items.reduce(
      (sum, it) => sum + Buffer.byteLength(JSON.stringify(it.lines), "utf8"),
      0,
    );
    expect(p1Bytes).toBeLessThanOrEqual(48 * 1024);

    // Walk remaining pages to exhaustion -> exact union of all 80 items, zero duplicates
    const seen = new Set(p1.items.map((i) => i.id));
    let cursor = p1.nextCursor;
    while (cursor) {
      const next = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        pattern: "PIPE|NEEDLE_CAP",
        literal: true,
        context: 2,
        limit: 200,
        cursor,
      });
      for (const it of next.items) {
        expect(seen.has(it.id)).toBe(false);
        seen.add(it.id);
      }
      cursor = next.nextCursor;
    }
    expect(seen).toEqual(new Set(allIds));

    // --about narrows strictly to the 3 linked records
    const aboutRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "PIPE|NEEDLE_CAP",
      literal: true,
      about: "service:edge-proxy",
    });
    expect(aboutRes.totalMatched).toBe(3);
    expect(aboutRes.scannedEntries).toBe(3);
    expect(aboutRes.about).toBe("service:edge-proxy");
  });
});

// ============================================================================
// 5. HTTP / CLI / MCP Integration, Wire Budget & Pre-v0.10.1 404 Fail-Closed
// ============================================================================

describe("v0.10.1 HTTP / CLI / MCP Surface & Wire Budget", () => {
  it("12. HTTP GET /v1/grep, CLI grep & --help (<=30 lines), MCP 7-tool budget (<=6000 wire JSON, <=220/desc), and fail-closed 404 on older servers", async () => {
    const homeDir = makeTempDir("meru-v0101-surface-e2e-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "SurfaceLabOrg",
      policy: "open",
    });

    const target = await addRecord(engine, {
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      title: "海外 CDN 加速合规边界",
      body: "EdgeOne 国际版允许对海外静态资源加速，主站动态接口禁止出海缓存。",
      appliesWhen: "讨论海外用户访问加速或 CDN 策略时",
    });
    for (let i = 0; i < 4; i += 1) {
      await addRecord(engine, {
        targetRealmId: rootRealm.id,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `海外访问延迟巡检 #${i}`,
        body: `例行巡检海外节点延迟记录 #${i}。`,
      });
    }

    const tokenRes = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: AGENT_ACTOR.id,
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: rootRealm.id,
      label: "lab-agent",
      createdBy: HUMAN_ACTOR.id,
    });
    await engine.close();

    // 0) Stdio MCP (before serve acquires exclusive writer lock): strictly 7 tools, <=220 chars/desc, <=6000 wire JSON, mind_search mode="grep"
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = await createMindMcpServer({
      homeDir,
      viewerRealmId: rootRealm.id,
      actorId: AGENT_ACTOR.id,
    });
    const mcpClient = new Client({ name: "v0101-test", version: "1.0.0" });
    await mcp.server.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    try {
      const listed = await mcpClient.listTools();
      expect(listed.tools).toHaveLength(7);
      const wireChars = JSON.stringify(listed.tools).length;
      expect(wireChars).toBeLessThanOrEqual(6000);
      for (const tool of listed.tools) {
        expect((tool.description ?? "").length).toBeLessThanOrEqual(220);
      }

      const mcpGrep = await mcpClient.callTool({
        name: "mind_search",
        arguments: { query: "EdgeOne|出海缓存", mode: "grep", context: 1 },
      });
      expect(mcpGrep.isError).not.toBe(true);
      const text = (
        mcpGrep.content as Array<{ type: string; text?: string }>
      )
        .map((c) => c.text ?? "")
        .join("\n");
      expect(text).toContain(target.id);
      expect(text).toContain("history & unindexed attachments not scanned");
    } finally {
      await mcpClient.close();
      await mcp.server.close();
      await mcp.engine.close();
    }

    const server = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(server);

    // 1) RemoteMindSurface.grep over HTTP
    const remote = new RemoteMindSurface({
      baseUrl: server.url,
      token: tokenRes.token,
    });
    const grepRes = await remote.grep({
      pattern: "EdgeOne|海外加速",
      context: 1,
    });
    expect(grepRes.items.map((i) => i.id)).toContain(target.id);
    expect(grepRes.scanComplete).toBe(true);
    expect(grepRes.message).toContain("active visible entries + indexed text");

    // 2) Real CLI binary: grep + --help line budget (<= 30 lines) + removed --index rejected cleanly
    const cliEnv = {
      ...process.env,
      MERU_MIND_URL: server.url,
      MERU_MIND_TOKEN: tokenRes.token,
    };
    const { stdout: helpOut } = await execFileAsync(
      process.execPath,
      [CLI_BIN, "--help"],
      { env: cliEnv },
    );
    const helpLines = helpOut.trimEnd().split("\n");
    expect(helpLines.length).toBeLessThanOrEqual(30);
    expect(helpOut).toContain("grep");

    const { stdout: cliGrepMd } = await execFileAsync(
      process.execPath,
      [CLI_BIN, "grep", "EdgeOne|出海缓存", "-C", "1"],
      { env: cliEnv },
    );
    expect(cliGrepMd).toContain(target.id);
    expect(cliGrepMd).toContain("EdgeOne");
    expect(cliGrepMd).toContain("> **Scope**:");

    // Removed --index flag must fail cleanly with UNKNOWN_FLAG
    await expect(
      execFileAsync(
        process.execPath,
        [CLI_BIN, "search", "海外", "--index", "40"],
        { env: cliEnv },
      ),
    ).rejects.toThrow();

    // 3) HTTP MCP parity
    const httpMcpClient = new Client({
      name: "v0101-http-mcp-test",
      version: "1.0.0",
    });
    const httpTransport = new StreamableHTTPClientTransport(
      new URL(`${server.url}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${tokenRes.token}` },
        },
      },
    );
    await httpMcpClient.connect(httpTransport);
    try {
      const listed = await httpMcpClient.listTools();
      expect(listed.tools).toHaveLength(7);
      expect(JSON.stringify(listed.tools).length).toBeLessThanOrEqual(6000);
      const res = await httpMcpClient.callTool({
        name: "mind_search",
        arguments: { query: "EdgeOne|出海缓存", mode: "grep" },
      });
      expect(res.isError).not.toBe(true);
      const text = (res.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      expect(text).toContain(target.id);
    } finally {
      await httpMcpClient.close();
    }

    // 4) Pre-v0.10.1 server without /v1/grep (HTTP 404) -> RemoteMindSurface.grep fails closed with INVALID_INPUT
    const oldServer = http.createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", message: "Unknown API route: GET /v1/grep" }));
    });
    openRawServers.push(oldServer);
    await new Promise<void>((resolve) => oldServer.listen(0, "127.0.0.1", resolve));
    const addr = oldServer.address() as { port: number };
    const oldRemote = new RemoteMindSurface({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: tokenRes.token,
    });
    await expect(oldRemote.grep({ pattern: "EdgeOne" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    // Structured domain 404 mentioning /v1/grep MUST remain NOT_FOUND (not misclassified as missing route)
    const domain404Server = http.createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "not_found",
          message: "Resource not found for /v1/grep request",
        }),
      );
    });
    openRawServers.push(domain404Server);
    await new Promise<void>((resolve) =>
      domain404Server.listen(0, "127.0.0.1", resolve),
    );
    const domainAddr = domain404Server.address() as { port: number };
    const domainRemote = new RemoteMindSurface({
      baseUrl: `http://127.0.0.1:${domainAddr.port}`,
      token: tokenRes.token,
    });
    await expect(
      domainRemote.grep({ pattern: "EdgeOne" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("13. C1R1 Blind-QA Regressions: in-flight policy revocation, off-page seabed pulse suppression, slot-full tab parity, methodology/whitespace snippet accounting, strict byte cap, bounded --about hydration, Hangul Jamo fallback, and attachment part labels", async () => {
    const homeDir = makeTempDir("meru-v0101-c1r1-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "C1R1RegOrg",
      policy: "open",
    });
    const alphaRealm = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const betaRealm = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    // P1-3: Slot-full tab sanitization equivalence (ab|a b on ["ab", "ab", "ab a\tb"])
    const tabParsed = parseGrepPatterns("ab|a b");
    const tabRes = matchBlocksWithGrep({
      blocks: [{ source: "body", lines: ["ab", "ab", "ab a\tb"] }],
      parsed: tabParsed,
      context: 0,
    });
    expect(tabRes).not.toBeNull();
    expect(tabRes!.matchedPatterns).toEqual(["ab", "a b"]);
    expect(tabRes!.totalMatchLines).toBe(3);
    expect(tabRes!.lines).toHaveLength(2);
    expect(tabRes!.lines[1]?.line).toBe(3);
    expect(tabRes!.lines[1]?.matchedPatterns).toEqual(["ab", "a b"]);
    expect(anyTextMatchesGrep(["only a\tb here"], tabParsed)).toBe(true);

    // P2-3: Hangul Jamo fallback after 500 ligatures must slice around the actual match
    const hangulLine = `${"ﬁ".repeat(500)}\u1100\u1161하`;
    const hangulRes = matchBlocksWithGrep({
      blocks: [{ source: "body", lines: [hangulLine] }],
      parsed: parseGrepPatterns("가하"),
      context: 0,
    });
    expect(hangulRes).not.toBeNull();
    expect(hangulRes!.lines[0]?.text).toContain("\u1100\u1161하");

    // P1-4 & P2-5: Methodology body length NOT exposed; whitespace body + long title NOT inverted
    const methTitle = "DEPLOY_METH_LEN_TEST 触发标题";
    const methRec = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "rule",
      extKind: RULE_SUBTYPE_METHODOLOGY,
      title: methTitle,
      body: VALID_METHODOLOGY_BODY,
    });
    const longTitle = `WHITESPACE_BODY_TEST ${"A".repeat(260)}`;
    const wsRec = await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: longTitle,
      payload: { body: " " },
    });
    const methSearch = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      query: "DEPLOY_METH_LEN_TEST",
    });
    const methHit = methSearch.items.find((i) => i.id === methRec.id);
    expect(methHit?.shownChars).toBe(0);
    expect(methHit?.contentChars).toBe(methTitle.length);
    expect(methHit?.truncated).toBe(false);

    const wsSearch = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      query: "WHITESPACE_BODY_TEST",
    });
    const wsHit = wsSearch.items.find((i) => i.id === wsRec.id);
    expect(wsHit).toBeDefined();
    expect(wsHit!.shownChars).toBeLessThanOrEqual(wsHit!.contentChars);
    expect(wsHit!.contentChars).toBeGreaterThanOrEqual(longTitle.length);

    // P2-4: Attachment filename, caption, and body produce distinct attachmentPart & Markdown labels
    const attPartRec = await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Attachment part test",
      body: "No needle in body.",
    });
    engine.db.insertEntryBlob({
      id: "att_part_01",
      orgId: org.id,
      entryId: attPartRec.id,
      ordinal: 0,
      storageKey: "blobs/part.md",
      filename: "PART_MARK_77.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 64,
      sha256: "f".repeat(64),
      companionText: "Caption with PART_MARK_77",
      bodyText: "Line 1\nBody line 2 with PART_MARK_77",
      createdBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    const attPartGrep = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      pattern: "PART_MARK_77",
    });
    const attPartHit = attPartGrep.items.find((i) => i.id === attPartRec.id);
    expect(attPartHit?.lines[0]?.attachmentPart).toBe("filename");
    expect(attPartHit?.lines[1]?.attachmentPart).toBe("caption");
    const attPartMd = formatGrepMarkdown(attPartGrep);
    expect(attPartMd).toContain("filename:");
    expect(attPartMd).toContain("caption L1:");

    // P2-1: Prospective byte cap rejects oversized single entry and marks scanComplete: false
    const capRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      pattern: "Attachment",
      maxScannedBytes: 8,
    });
    expect(capRes.totalMatched).toBe(0);
    expect(capRes.scannedEntries).toBe(0);
    expect(capRes.scanComplete).toBe(false);

    // P1-2: Live-pulse suppresses pattern/keys when seabed match is off-page (limit: 1) OR scan is capped
    await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "ENG-1234 finding match",
      body: "Ledger hit for ENG-1234.",
    });
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      targetRealmId: alphaRealm.id,
      kind: "evidence",
      text: "Seabed hit for ENG-1234.",
    });
    const pulseStore = new MindPulseStore();
    const alphaTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: AGENT_ACTOR.id,
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: alphaRealm.id,
      label: "alpha-c1r1",
      createdBy: HUMAN_ACTOR.id,
    });
    const alphaPrincipal: Principal = {
      orgId: org.id,
      actor: AGENT_ACTOR,
      actorRole: "member",
      boundRealmId: alphaRealm.id,
      authKind: "bearer",
      tokenId: alphaTok.record.id,
      writeScope: "self",
      noPulse: false,
      strictAbout: false,
      requireAbout: false,
    };
    const pulsed = withLivePulse(
      new LocalMindSurface({ engine, principal: alphaPrincipal }),
      { db: engine.db, principal: alphaPrincipal, pulseStore },
    );
    const offPageSeabedRes = await pulsed.grep({
      pattern: "ENG-1234",
      in: "/alpha",
      limit: 1,
    });
    expect(offPageSeabedRes.items).toHaveLength(1);
    expect(offPageSeabedRes.items[0]?.sourceType).toBe("record");
    expect(offPageSeabedRes.countsByKind?.evidence).toBe(1);
    const pulseEvents = pulseStore.listVisible({
      db: engine.db,
      principal: alphaPrincipal,
    });
    expect(pulseEvents.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(pulseEvents)).not.toContain("ENG-1234");

    // P2-2: --about path uses bounded 100-row hydration
    const svcObj = engine.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: alphaRealm.id,
      kind: "service",
      name: "bounded-svc",
    });
    for (let i = 0; i < 105; i += 1) {
      await addRecord(engine, {
        targetRealmId: alphaRealm.id,
        viewerRealmId: alphaRealm.id,
        kind: "finding",
        title: `BOUNDED_ABOUT_MARK ${i}`,
        body: `Fixture ${i}`,
        objectIds: [svcObj.id],
        occurredAt: "2026-12-15T00:00:00.000Z",
      });
    }
    const batchSizes: number[] = [];
    const origGetRecs = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      batchSizes.push(ids.length);
      return origGetRecs(ids);
    };
    try {
      const aboutBounded = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        pattern: "BOUNDED_ABOUT_MARK",
        about: "service:bounded-svc",
        maxScannedEntries: 1,
      });
      expect(aboutBounded.scannedEntries).toBe(1);
      expect(Math.max(...batchSizes)).toBeLessThanOrEqual(100);
    } finally {
      engine.db.getRecordsByIds = origGetRecs;
    }

    // P1-1: In-flight org policy switch (open -> tree) during a yield revokes sibling realm access
    await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "BETA_SIBLING_SECRET_991",
      body: "Sibling realm data BETA_SIBLING_SECRET_991.",
    });
    const localAlpha = new LocalMindSurface({
      engine,
      principal: alphaPrincipal,
    });
    // Trigger org policy switch open -> tree on the first event-loop yield during the grep scan
    let flipped = false;
    const origGetRecs2 = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      const res = origGetRecs2(ids);
      if (!flipped) {
        flipped = true;
        setImmediate(() => {
          engine.db.updateOrgPolicy(org.id, "tree");
        });
      }
      return res;
    };
    try {
      const revokedRes = await localAlpha.grep({
        pattern: "BETA_SIBLING_SECRET_991",
      });
      expect(flipped).toBe(true);
      expect(revokedRes.totalMatched).toBe(0);
      expect(revokedRes.items).toHaveLength(0);
    } finally {
      engine.db.getRecordsByIds = origGetRecs2;
    }
  });

  it("14. C1R2 Blind-QA Regressions: off-page artifact/signal pulse suppression, mid-scan bearer revocation, --in cited-ref move revocation, root open->tree cursor invalidation, metadata-only --about eligibility, UTC+id ASC scan order, newline title prefilter & Greek sigma excerpt, and structured vs bare 404 decoding", async () => {
    const homeDir = makeTempDir("meru-v0101-c1r2-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "C1R2RegOrg",
      policy: "open",
    });
    const alphaRealm = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const betaRealm = engine.ledger.createRealm({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta",
    });

    // P2-4a: Newline inside stored title matches space in fixed-v1 prefilter & line matcher
    const nlTitleRec = await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "ALPHA\nBETA",
      body: "Body without keywords.",
    });
    const nlTitleRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      pattern: "ALPHA BETA",
      literal: true,
    });
    expect(nlTitleRes.items.map((i) => i.id)).toContain(nlTitleRec.id);

    // P2-4b: Fixed-string Greek final sigma (`AΣ ` -> `aς`, ` AΣA` -> ` aσa`) centers excerpt on `AΣA`, not `AΣ`
    const greekLine = `AΣ ${"x".repeat(250)} AΣA`;
    const greekRes = matchBlocksWithGrep({
      blocks: [{ source: "body", lines: [greekLine] }],
      parsed: parseGrepPatterns("aσ", { literal: true }),
      context: 0,
    });
    expect(greekRes).not.toBeNull();
    expect(greekRes!.lines[0]?.text).toContain("AΣA");

    // P2-3: Capped scan order uses parsed UTC timestamps (03:00Z beats 10:00+08:00 = 02:00Z) & id ASC tie-break
    const olderOffsetRec = await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "UTC_ORDER_PROBE older offset",
      body: "UTC_ORDER_PROBE",
      occurredAt: "2026-12-20T10:00:00+08:00", // 02:00Z
    });
    const newerUtcRec = await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "UTC_ORDER_PROBE newer utc",
      body: "UTC_ORDER_PROBE",
      occurredAt: "2026-12-20T03:00:00Z", // 03:00Z (1h newer!)
    });
    const utcCapRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      pattern: "UTC_ORDER_PROBE",
      in: "/alpha",
      since: "2026-12-20T00:00:00Z",
      until: "2026-12-20T12:00:00Z",
      maxScannedEntries: 1,
    });
    expect(utcCapRes.items.map((i) => i.id)).toEqual([newerUtcRec.id]);
    expect(utcCapRes.items.map((i) => i.id)).not.toContain(olderOffsetRec.id);

    // P1-1: Off-page `artifact` and `signal` seabed matches MUST suppress Pulse pattern & work keys
    await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "PUBLIC_HIT_111 finding",
      body: "Ledger hit PUBLIC_HIT_111.",
    });
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      targetRealmId: alphaRealm.id,
      kind: "artifact",
      text: "Artifact hit ENG-7777.",
    });
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      targetRealmId: alphaRealm.id,
      kind: "signal",
      text: "Signal hit ENG-8888.",
    });
    const alphaTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: AGENT_ACTOR.id,
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: alphaRealm.id,
      label: "alpha-c1r2",
      createdBy: HUMAN_ACTOR.id,
    });
    const alphaPrincipal: Principal = {
      orgId: org.id,
      actor: AGENT_ACTOR,
      actorRole: "member",
      boundRealmId: alphaRealm.id,
      authKind: "bearer",
      tokenId: alphaTok.record.id,
      writeScope: "self",
      noPulse: false,
      strictAbout: false,
      requireAbout: false,
    };
    const pulseStore = new MindPulseStore();
    const pulsed = withLivePulse(
      new LocalMindSurface({ engine, principal: alphaPrincipal }),
      { db: engine.db, principal: alphaPrincipal, pulseStore },
    );
    const artRes = await pulsed.grep({
      pattern: "PUBLIC_HIT_111|ENG-7777",
      in: "/alpha",
      limit: 1,
    });
    expect(artRes.items).toHaveLength(1);
    expect(artRes.items[0]?.sourceType).toBe("record");
    const sigRes = await pulsed.grep({
      pattern: "PUBLIC_HIT_111|ENG-8888",
      in: "/alpha",
      limit: 1,
    });
    expect(sigRes.items).toHaveLength(1);
    const pulsesJson = JSON.stringify(
      pulseStore.listVisible({ db: engine.db, principal: alphaPrincipal }),
    );
    expect(pulsesJson).not.toContain("ENG-7777");
    expect(pulsesJson).not.toContain("ENG-8888");

    // P2-2: --about eligibility checks use metadata-only queries (0 full getRecordsByIds calls for eligibility;
    // with 105 links and maxScannedEntries=1, getRecordsByIds is called ONLY once for batch 1 <= 100!)
    const metaSvc = engine.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: alphaRealm.id,
      kind: "service",
      name: "meta-only-svc",
    });
    for (let i = 0; i < 105; i += 1) {
      await addRecord(engine, {
        targetRealmId: alphaRealm.id,
        viewerRealmId: alphaRealm.id,
        kind: "finding",
        title: `META_ABOUT_ITEM ${i}`,
        body: `Fixture ${i}`,
        objectIds: [metaSvc.id],
      });
    }
    const fullHydrateCalls: number[] = [];
    const origGetRecs = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      fullHydrateCalls.push(ids.length);
      return origGetRecs(ids);
    };
    try {
      const aboutRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        pattern: "META_ABOUT_ITEM",
        about: "service:meta-only-svc",
        maxScannedEntries: 1,
      });
      expect(aboutRes.scannedEntries).toBe(1);
      // Bounded scan batch hydrates at most `maxScannedEntries + 1` (2 rows: 1 scanned + 1 cap sentinel),
      // followed by Option B final-page secondary hydration of only the 1 final-page item;
      // ZERO full-text hydrations for `--about` eligibility, cited refs, or governance.
      expect(fullHydrateCalls).toEqual([2, 1]);
    } finally {
      engine.db.getRecordsByIds = origGetRecs;
    }

    // P2-1: Root open -> tree switch invalidates an in-flight cursor even when readable realm sets stay unchanged
    const rootTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: HUMAN_ACTOR.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      label: "root-c1r2",
      createdBy: HUMAN_ACTOR.id,
    });
    const rootPrincipal: Principal = {
      orgId: org.id,
      actor: HUMAN_ACTOR,
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      authKind: "bearer",
      tokenId: rootTok.record.id,
      writeScope: "subtree",
      noPulse: false,
      strictAbout: false,
      requireAbout: false,
    };
    const localRoot = new LocalMindSurface({
      engine,
      principal: rootPrincipal,
    });
    const rootPage1 = await localRoot.grep({
      pattern: "META_ABOUT_ITEM",
      limit: 1,
    });
    expect(rootPage1.nextCursor).toBeTruthy();
    engine.db.updateOrgPolicy(org.id, "tree");
    await expect(
      localRoot.grep({
        pattern: "META_ABOUT_ITEM",
        limit: 1,
        cursor: rootPage1.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // P1-3: Moving a root record cited by `/alpha` into hidden `/beta` mid-scan revokes its visibility
    const citedRootRec = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Root cited target",
      body: "Root target body.",
    });
    await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Alpha citing root record",
      body: "Cites root record via payload.sourceId.",
      payload: { sourceId: citedRootRec.id },
      refs: [citedRootRec.id],
    });
    const preMoveRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      pattern: citedRootRec.id,
      in: "/alpha",
    });
    expect(preMoveRes.totalMatched).toBe(1);
    let movedCited = false;
    const origGetRecsMove = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      const res = origGetRecsMove(ids);
      if (!movedCited) {
        movedCited = true;
        setImmediate(() => {
          engine.ledger.moveEntries({
            actor: HUMAN_ACTOR,
            orgId: org.id,
            entryIds: [citedRootRec.id],
            targetRealmId: betaRealm.id,
          });
        });
      }
      return res;
    };
    try {
      const moveCheckRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        pattern: citedRootRec.id,
        in: "/alpha",
      });
      expect(movedCited).toBe(true);
      expect(moveCheckRes.totalMatched).toBe(0);
      expect(moveCheckRes.items).toHaveLength(0);
    } finally {
      engine.db.getRecordsByIds = origGetRecsMove;
    }

    // P1-2: Revoking bearer token mid-scan during an async yield rejects LocalMindSurface.grep with ACCESS_DENIED
    const revocableTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: AGENT_ACTOR.id,
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: alphaRealm.id,
      label: "revocable-c1r2",
      createdBy: HUMAN_ACTOR.id,
    });
    const revocablePrincipal: Principal = {
      orgId: org.id,
      actor: AGENT_ACTOR,
      actorRole: "member",
      boundRealmId: alphaRealm.id,
      authKind: "bearer",
      tokenId: revocableTok.record.id,
      writeScope: "self",
      noPulse: false,
      strictAbout: false,
      requireAbout: false,
    };
    const revocableSurface = new LocalMindSurface({
      engine,
      principal: revocablePrincipal,
    });
    let revokedMidScan = false;
    const origGetRecsRev = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      const res = origGetRecsRev(ids);
      if (!revokedMidScan) {
        revokedMidScan = true;
        setImmediate(() => {
          engine.db.revokeToken(
            org.id,
            revocableTok.record.id,
            new Date().toISOString(),
          );
        });
      }
      return res;
    };
    try {
      await expect(
        revocableSurface.grep({ pattern: "META_ABOUT_ITEM" }),
      ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
      expect(revokedMidScan).toBe(true);
    } finally {
      engine.db.getRecordsByIds = origGetRecsRev;
    }

    // P2-5: Structured domain 404 {error:"not_found", message:"Not Found"} stays NOT_FOUND;
    // bare transport HTTP 404 converts to INVALID_INPUT
    const structured404Srv = http.createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", message: "Not Found" }));
    });
    const bare404Srv = http.createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });
    openRawServers.push(structured404Srv, bare404Srv);
    await new Promise<void>((resolve) =>
      structured404Srv.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) =>
      bare404Srv.listen(0, "127.0.0.1", resolve),
    );
    const sAddr = structured404Srv.address() as { port: number };
    const bAddr = bare404Srv.address() as { port: number };
    await expect(
      new RemoteMindSurface({
        baseUrl: `http://127.0.0.1:${sAddr.port}`,
        token: alphaTok.token,
      }).grep({ pattern: "EdgeOne" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      new RemoteMindSurface({
        baseUrl: `http://127.0.0.1:${bAddr.port}`,
        token: alphaTok.token,
      }).grep({ pattern: "EdgeOne" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("15. Cycle 2 Structural Invariants: metadata-only thing:/ref/governance hydration, invalid created_at sort parity, 25-level payload traversal, malformed JSON honesty, sanitized search passage, 241-char snippet bound, tab pattern parity, 200-mark combining cluster, cap-bound cursor, oversized attachment skip, post-await search auth, and repeated CLI --kind", async () => {
    const homeDir = makeTempDir("meru-v0101-c2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "C2InvariantsOrg",
      policy: "tree",
    });
    const alphaRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      name: "Alpha",
      slug: "alpha",
      actor: HUMAN_ACTOR,
    });
    const betaRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      name: "Beta",
      slug: "beta",
      actor: HUMAN_ACTOR,
    });

    // 1. Invariant 1: End-to-end zero excess full-row hydration across `--about thing:`,
    //    200 cited refs, and governance when maxScannedEntries = 1
    const thingAnchor = await engine.ledger.appendRecord({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      targetRealmId: alphaRealm.id,
      kind: "thing",
      title: "Thing Anchor Alpha",
      externalRef: "thing:c2-anchor",
      occurredAt: "2026-12-23T00:00:00Z",
      payload: { body: "Thing anchor body." },
    });
    const citedRefIds: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      const r = await addRecord(engine, {
        targetRealmId: alphaRealm.id,
        viewerRealmId: alphaRealm.id,
        kind: "finding",
        title: `Cited target ${i}`,
        body: `Body ${i}`,
      });
      citedRefIds.push(r.id);
    }
    for (let i = 0; i < 105; i += 1) {
      await engine.ledger.appendRecord({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        targetRealmId: alphaRealm.id,
        kind: "finding",
        thingId: thingAnchor.id,
        title: `THING_BOUNDED_ITEM ${i}`,
        payload: { body: `Linked to thing ${i}` },
        refs: i === 104 ? citedRefIds : [],
        occurredAt: `2026-12-24T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      });
    }

    let findByExtRefCalls = 0;
    let nonRuleListRecordsCalls = 0;
    let singleGetRecordCalls = 0;
    const getRecordsByIdsSizes: number[] = [];
    const origFindByExt = engine.db.findRecordsByExternalRef.bind(engine.db);
    const origListRecs = engine.db.listRecords.bind(engine.db);
    const origGetRec = engine.db.getRecord.bind(engine.db);
    const origGetRecsByIds = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.findRecordsByExternalRef = (...args) => {
      findByExtRefCalls += 1;
      return origFindByExt(...args);
    };
    engine.db.listRecords = (filter) => {
      const isRuleOnly =
        filter.kinds?.length === 1 && filter.kinds[0] === "rule";
      if (!isRuleOnly) nonRuleListRecordsCalls += 1;
      return origListRecs(filter);
    };
    engine.db.getRecord = (id) => {
      singleGetRecordCalls += 1;
      return origGetRec(id);
    };
    engine.db.getRecordsByIds = (ids) => {
      getRecordsByIdsSizes.push(ids.length);
      return origGetRecsByIds(ids);
    };
    try {
      const thingGrep = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        pattern: "THING_BOUNDED_ITEM",
        about: "thing:c2-anchor",
        maxScannedEntries: 1,
      });
      expect(thingGrep.scannedEntries).toBe(1);
      expect(thingGrep.scanComplete).toBe(false);
      expect(thingGrep.totalMatched).toBe(1);
      expect(findByExtRefCalls).toBe(0);
      expect(nonRuleListRecordsCalls).toBe(0);
      expect(singleGetRecordCalls).toBe(0);
      // v0.10.4 Option B: scan batch reads 2 candidate IDs; final-page secondary hydration re-reads only the 1 final-page item
      expect(getRecordsByIdsSizes).toEqual([2, 1]);
    } finally {
      engine.db.findRecordsByExternalRef = origFindByExt;
      engine.db.listRecords = origListRecs;
      engine.db.getRecord = origGetRec;
      engine.db.getRecordsByIds = origGetRecsByIds;
    }

    // 2. Invariant 2: Invalid created_at sort parity between SQLite capped and JS uncapped --sort recent
    const validTsRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "SORT_INVALID_TS valid created_at",
      body: "SORT_INVALID_TS body valid",
      occurredAt: "2026-12-20T00:00:00Z",
    });
    const invalidTsRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "SORT_INVALID_TS invalid created_at",
      body: "SORT_INVALID_TS body invalid",
      occurredAt: "2026-12-20T00:00:00Z",
    });
    const rawSqlite = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawSqlite
        .prepare("UPDATE records SET created_at = ? WHERE id = ?")
        .run("2026-12-25T00:00:00Z", validTsRec.id);
      rawSqlite
        .prepare("UPDATE records SET created_at = ? WHERE id = ?")
        .run("invalid", invalidTsRec.id);
    } finally {
      rawSqlite.close();
    }
    const cappedRecent = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "SORT_INVALID_TS",
      in: "/beta",
      sort: "recent",
      maxScannedEntries: 1,
    });
    const uncappedRecent = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "SORT_INVALID_TS",
      in: "/beta",
      sort: "recent",
    });
    expect(cappedRecent.items[0]?.id).toBe(validTsRec.id);
    expect(uncappedRecent.items[0]?.id).toBe(validTsRec.id);

    // 3. Invariant 3a: Deeply nested payload (25 levels deep) is scanned completely with scanComplete: true
    let deepObj: Record<string, unknown> = { leaf: "DEEP_NESTED_NEEDLE_25" };
    for (let depth = 0; depth < 25; depth += 1) {
      deepObj = { child: deepObj };
    }
    const deepRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "Deep payload record",
      payload: deepObj,
    });
    const deepRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "DEEP_NESTED_NEEDLE_25",
      in: "/beta",
    });
    expect(deepRes.scanComplete).toBe(true);
    expect(deepRes.items.map((i) => i.id)).toContain(deepRec.id);

    // 4. Literal tab in pattern matches literal tab in source + 200-combining-mark cluster excerpt includes hit
    const tabClusterRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "Tab and combining mark test",
      body: `TAB_LEFT\tTAB_RIGHT\n${"a" + "\u0301".repeat(200) + "TERMINAL_Z"}`,
    });
    const tabRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "TAB_LEFT\tTAB_RIGHT",
      in: "/beta",
    });
    expect(tabRes.items.map((i) => i.id)).toContain(tabClusterRec.id);
    const combRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "\u0301TERMINAL_Z",
      in: "/beta",
    });
    expect(combRes.items).toHaveLength(1);
    const combLine = combRes.items[0]!.lines[0]!.text;
    expect(Array.from(combLine).length).toBeLessThanOrEqual(160);
    expect(combLine).toContain("TERMINAL_Z");

    // 5. Cursor binds effective scan caps (maxScannedEntries / maxScannedBytes)
    const capPage1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      pattern: "THING_BOUNDED_ITEM",
      about: "thing:c2-anchor",
      in: "/alpha",
      limit: 1,
      maxScannedEntries: 10,
    });
    expect(capPage1.nextCursor).toBeTruthy();
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        pattern: "THING_BOUNDED_ITEM",
        about: "thing:c2-anchor",
        in: "/alpha",
        limit: 1,
        maxScannedEntries: 5,
        cursor: capPage1.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 6. Single-window snippet never exceeds maxLen or sourceChars (no 243/241 inversion)
    const text241 = `${"a".repeat(30)} WEAK_NEEDLE_WORD ${"b".repeat(193)}`;
    expect(text241.length).toBe(241);
    const snip241 = buildSnippetWithMeta({
      title: "T",
      text: text241,
      maxLen: 240,
      concepts: [
        {
          raw: "WEAK_NEEDLE_WORD",
          terms: ["weak_needle_word"],
          isIdentifier: true,
        },
      ],
    });
    expect(snip241.snippet.length).toBeLessThanOrEqual(240);
    expect(snip241.snippet.length).toBeLessThanOrEqual(snip241.sourceChars);

    // 7. Search passage projection sanitizes hidden sibling refs stripped from clean payload
    const hiddenBetaTarget = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Root target later moved to hidden beta",
      body: "Target body.",
    });
    const longAlphaCiting = await addRecord(engine, {
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "Long alpha record citing moved target",
      body: `${"filler text ".repeat(220)} PASSAGE_MARKER_991 ${"trailing text ".repeat(220)}`,
      payload: {
        body: `${"filler text ".repeat(220)} PASSAGE_MARKER_991 ${"trailing text ".repeat(220)}`,
        sourceId: hiddenBetaTarget.id,
      },
      refs: [hiddenBetaTarget.id],
    });
    engine.ledger.moveEntries({
      actor: HUMAN_ACTOR,
      orgId: org.id,
      entryIds: [hiddenBetaTarget.id],
      targetRealmId: betaRealm.id,
    });
    const searchSanitized = await engine.sea.search({
      actor: AGENT_ACTOR,
      viewerRealmId: alphaRealm.id,
      query: `PASSAGE_MARKER_991 ${hiddenBetaTarget.id}`,
      in: "/alpha",
    });
    const hitItem = searchSanitized.items.find((i) => i.id === longAlphaCiting.id);
    expect(hitItem).toBeDefined();
    expect(hitItem!.snippet).not.toContain(hiddenBetaTarget.id);

    // 7b. C2R1 P2-4: Single-window fallback snippets respect reservedEdgeChars
    const fallback250 = "W".repeat(250);
    const fbSnip = buildSnippetWithMeta({
      title: "T",
      text: fallback250,
      maxLen: 240,
      reservedEdgeChars: 6,
      concepts: [],
    });
    expect(fbSnip.snippet.length).toBeLessThanOrEqual(234);

    // 7c. C2R1 P2-2: Canonically reordered combining marks (q + 200xU+0315 + U+0323 U+0324)
    // keep the matched terminal marks inside the 160-code-point excerpt
    const reorderedLine = `q${"\u0315".repeat(200)}\u0323\u0324`;
    const reorderedRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "Reordered combining marks test",
      body: reorderedLine,
    });
    const reorderedRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "\u0323\u0324",
      in: "/beta",
    });
    const reorderedHit = reorderedRes.items.find((i) => i.id === reorderedRec.id);
    expect(reorderedHit).toBeDefined();
    const reorderedText = reorderedHit!.lines[0]!.text;
    expect(Array.from(reorderedText).length).toBeLessThanOrEqual(160);
    expect(reorderedText).toContain("\u0323");
    expect(reorderedText).toContain("\u0324");

    // 7d. C2R1 P1-2: Object with stateEvidenceId does NOT hydrate full evidence row during `--about` eligibility
    const stateEvRec = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: alphaRealm.id,
      viewerRealmId: alphaRealm.id,
      kind: "finding",
      title: "State evidence record",
      body: "Evidence body",
    });
    const evObj = engine.objects.createObject({
      actor: HUMAN_ACTOR,
      viewerRealmId: alphaRealm.id,
      kind: "service",
      name: "state-ev-svc",
    });
    engine.objects.setObjectState({
      actor: HUMAN_ACTOR,
      viewerRealmId: alphaRealm.id,
      objectId: evObj.id,
      state: "inactive",
      label: "retired",
      because: stateEvRec.id,
    });
    let evHydrateCount = 0;
    const origGetRecsEv = engine.db.getRecordsByIds.bind(engine.db);
    engine.db.getRecordsByIds = (ids) => {
      evHydrateCount += ids.length;
      return origGetRecsEv(ids);
    };
    try {
      const emptyAboutEv = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: alphaRealm.id,
        pattern: "NEVER_MATCHES_EV",
        about: "service:state-ev-svc",
      });
      expect(emptyAboutEv.totalMatched).toBe(0);
      expect(evHydrateCount).toBe(0);
    } finally {
      engine.db.getRecordsByIds = origGetRecsEv;
    }

    // 7e. C2R1 P1-3: Cumulative attachment byte budgeting prevents hydrating beyond remaining maxScannedBytes
    const gammaRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      name: "Gamma",
      slug: "gamma",
      actor: HUMAN_ACTOR,
    });
    const body700 = "B".repeat(700);
    for (let i = 0; i < 3; i += 1) {
      const r = await addRecord(engine, {
        actor: HUMAN_ACTOR,
        targetRealmId: gammaRealm.id,
        viewerRealmId: gammaRealm.id,
        kind: "finding",
        title: `CUM_ATT_${i}`,
        body: "tiny",
      });
      engine.db.insertEntryBlob({
        id: `att_c2_cum_${i}`,
        orgId: org.id,
        entryId: r.id,
        ordinal: 0,
        storageKey: `blobs/cum-${i}.md`,
        filename: `cum-${i}.md`,
        mime: "text/markdown",
        channel: "file",
        bytes: 700,
        sha256: String(i + 1).repeat(64),
        companionText: "700b",
        bodyText: body700,
        createdBy: HUMAN_ACTOR.id,
        createdAt: new Date().toISOString(),
        redactedAt: null,
        purgedAt: null,
      });
    }
    const hydratedAttBytesPerCall: number[] = [];
    const origListBlobsCum = engine.db.listEntryBlobsByEntryIds.bind(engine.db);
    engine.db.listEntryBlobsByEntryIds = (ids, opts) => {
      const m = origListBlobsCum(ids, opts);
      if (opts?.includeBodyText) {
        let callBytes = 0;
        for (const list of m.values()) {
          for (const b of list) {
            callBytes += Buffer.byteLength(b.bodyText ?? "", "utf8");
          }
        }
        hydratedAttBytesPerCall.push(callBytes);
      }
      return m;
    };
    try {
      const cumRes = await engine.sea.grep({
        actor: HUMAN_ACTOR,
        viewerRealmId: gammaRealm.id,
        pattern: "BBBBBB",
        in: "/gamma",
        maxScannedBytes: 1000,
      });
      expect(cumRes.scannedEntries).toBe(1);
      expect(cumRes.scanComplete).toBe(false);
      // v0.10.4 Option B: 1 scan hydration call (700B <= 1000B) + 1 final-page secondary hydration call (700B <= 1000B)
      expect(hydratedAttBytesPerCall).toHaveLength(2);
      for (const callBytes of hydratedAttBytesPerCall) {
        expect(callBytes).toBeLessThanOrEqual(1000);
      }
    } finally {
      engine.db.listEntryBlobsByEntryIds = origListBlobsCum;
    }

    // 8. Oversized attachment body exceeding maxScannedBytes is NOT hydrated from SQLite
    const bigMd = "BIG_ATT_BODY_LINE\n".repeat(1200);
    const bigAttRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "OVERSIZED_ATT_ANCHOR",
      body: "Small body",
    });
    engine.db.insertEntryBlob({
      id: "att_c2_oversized01",
      orgId: org.id,
      entryId: bigAttRec.id,
      ordinal: 0,
      storageKey: "blobs/oversized.md",
      filename: "oversized.md",
      mime: "text/markdown",
      channel: "file",
      bytes: Buffer.byteLength(bigMd, "utf8"),
      sha256: "d".repeat(64),
      companionText: "Large markdown",
      bodyText: bigMd,
      createdBy: AGENT_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    let bodyHydrateCalls = 0;
    const origListBlobs = engine.db.listEntryBlobsByEntryIds.bind(engine.db);
    engine.db.listEntryBlobsByEntryIds = (ids, opts) => {
      if (opts?.includeBodyText) bodyHydrateCalls += 1;
      return origListBlobs(ids, opts);
    };
    try {
      const byteCapRes = await engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: betaRealm.id,
        pattern: "BIG_ATT_BODY_LINE",
        in: "/beta",
        maxScannedBytes: 4096,
      });
      expect(byteCapRes.scanComplete).toBe(false);
      expect(bodyHydrateCalls).toBe(0);
    } finally {
      engine.db.listEntryBlobsByEntryIds = origListBlobs;
    }

    // 9. Malformed (empty string and non-object) persisted payload_json marks scanComplete: false
    //    and reports malformed-payload cause distinct from scan-cap exhaustion
    const corruptRec = await addRecord(engine, {
      targetRealmId: betaRealm.id,
      viewerRealmId: betaRealm.id,
      kind: "finding",
      title: "CORRUPT_PAYLOAD_ROW",
      body: "Before corruption",
    });
    const rawSqlite2 = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawSqlite2.exec("DROP INDEX IF EXISTS idx_records_org_realm_source_id");
      rawSqlite2
        .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
        .run("", corruptRec.id);
    } finally {
      rawSqlite2.close();
    }
    const corruptEmptyRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "NONEXISTENT_CORRUPT_CHECK",
      in: "/beta",
    });
    expect(corruptEmptyRes.scanComplete).toBe(false);
    expect(corruptEmptyRes.message).toContain("malformed stored payload JSON");
    expect(corruptEmptyRes.message).not.toContain("scan cap reached");

    const rawSqlite3 = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawSqlite3
        .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
        .run('["non-object-payload"]', corruptRec.id);
    } finally {
      rawSqlite3.close();
    }
    const corruptRes = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: betaRealm.id,
      pattern: "NONEXISTENT_CORRUPT_CHECK",
      in: "/beta",
    });
    expect(corruptRes.scanComplete).toBe(false);
    expect(corruptRes.message).toContain("malformed stored payload JSON");

    // 10a. C2R1 P1-1: LocalMindSurface.search enforces live scope change (open -> tree) after engine projection
    const scopeHome = makeTempDir("meru-v0101-search-scope-");
    const scopeEng = await createMindEngine({
      homeDir: scopeHome,
      enableVector: false,
    });
    openEngines.push(scopeEng);
    const { org: sOrg, rootRealm: sRoot } = scopeEng.ledger.createOrg({
      name: "SearchScopeShrinkOrg",
      policy: "open",
    });
    const sAlpha = scopeEng.ledger.createRealm({
      orgId: sOrg.id,
      parentId: sRoot.id,
      name: "Alpha",
      slug: "alpha",
      actor: HUMAN_ACTOR,
    });
    const sBeta = scopeEng.ledger.createRealm({
      orgId: sOrg.id,
      parentId: sRoot.id,
      name: "Beta",
      slug: "beta",
      actor: HUMAN_ACTOR,
    });
    await addRecord(scopeEng, {
      actor: HUMAN_ACTOR,
      targetRealmId: sAlpha.id,
      viewerRealmId: sAlpha.id,
      kind: "finding",
      title: "SCOPE_SHRINK_SEARCH alpha",
      body: "Visible in alpha",
    });
    const betaShrinkRec = await addRecord(scopeEng, {
      actor: HUMAN_ACTOR,
      targetRealmId: sBeta.id,
      viewerRealmId: sBeta.id,
      kind: "finding",
      title: "SCOPE_SHRINK_SEARCH beta",
      body: "Visible only in open mode",
    });
    const sTok = createAuthToken({
      db: scopeEng.db,
      orgId: sOrg.id,
      actorId: AGENT_ACTOR.id,
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: sAlpha.id,
      label: "search-shrink-c2",
      createdBy: HUMAN_ACTOR.id,
    });
    const sSurface = new LocalMindSurface({
      engine: scopeEng,
      principal: {
        orgId: sOrg.id,
        actor: AGENT_ACTOR,
        actorRole: "member",
        boundRealmId: sAlpha.id,
        authKind: "bearer",
        tokenId: sTok.record.id,
        writeScope: "self",
        noPulse: false,
        strictAbout: false,
        requireAbout: false,
      },
    });
    let flippedAfterProjection = false;
    const origScopeSeaSearch = scopeEng.sea.search.bind(scopeEng.sea);
    scopeEng.sea.search = async (p) => {
      const out = await origScopeSeaSearch(p);
      if (!flippedAfterProjection) {
        flippedAfterProjection = true;
        scopeEng.db.updateOrgPolicy(sOrg.id, "tree");
      }
      return out;
    };
    try {
      const shrunkSearch = await sSurface.search({
        query: "SCOPE_SHRINK_SEARCH",
      });
      expect(flippedAfterProjection).toBe(true);
      expect(shrunkSearch.items.map((i) => i.id)).not.toContain(
        betaShrinkRec.id,
      );
      expect(shrunkSearch.items).toHaveLength(1);
    } finally {
      scopeEng.sea.search = origScopeSeaSearch;
    }

    // 10. LocalMindSurface.search post-await bearer revocation rejects with ACCESS_DENIED
    const revSearchTok = createAuthToken({
      db: engine.db,
      orgId: org.id,
      actorId: AGENT_ACTOR.id,
      actorKind: "agent",
      actorFamily: "codex",
      boundRealmId: alphaRealm.id,
      label: "revocable-search-c2",
      createdBy: HUMAN_ACTOR.id,
    });
    const revSearchSurface = new LocalMindSurface({
      engine,
      principal: {
        orgId: org.id,
        actor: AGENT_ACTOR,
        actorRole: "member",
        boundRealmId: alphaRealm.id,
        authKind: "bearer",
        tokenId: revSearchTok.record.id,
        writeScope: "self",
        noPulse: false,
        strictAbout: false,
        requireAbout: false,
      },
    });
    const origSeaSearch = engine.sea.search.bind(engine.sea);
    engine.sea.search = async (p) => {
      const out = await origSeaSearch(p);
      engine.db.revokeToken(
        org.id,
        revSearchTok.record.id,
        new Date().toISOString(),
      );
      return out;
    };
    try {
      await expect(
        revSearchSurface.search({ query: "THING_BOUNDED_ITEM" }),
      ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    } finally {
      engine.sea.search = origSeaSearch;
    }

    // 11. CLI repeated --kind parity (--kind decision --kind finding excludes proposal)
    const cliHome = makeTempDir("meru-v0101-cli-multikind-");
    const cliEng = await createMindEngine({ homeDir: cliHome, enableVector: false });
    const cliOrg = cliEng.ledger.createOrg({ name: "CliMultiKind", policy: "open" });
    await addRecord(cliEng, {
      targetRealmId: cliOrg.rootRealm.id,
      viewerRealmId: cliOrg.rootRealm.id,
      kind: "decision",
      title: "MULTI_KIND_TOKEN decision",
      body: "Decision hit",
      appliesWhen: "Always",
    });
    await addRecord(cliEng, {
      targetRealmId: cliOrg.rootRealm.id,
      viewerRealmId: cliOrg.rootRealm.id,
      kind: "finding",
      title: "MULTI_KIND_TOKEN finding",
      body: "Finding hit",
    });
    await addRecord(cliEng, {
      targetRealmId: cliOrg.rootRealm.id,
      viewerRealmId: cliOrg.rootRealm.id,
      kind: "proposal",
      title: "MULTI_KIND_TOKEN proposal",
      body: "Proposal hit",
    });
    await cliEng.close();

    const cliOut = await execFileAsync(
      process.execPath,
      [
        CLI_BIN,
        "--home",
        cliHome,
        "--actor",
        "agent-lab",
        "grep",
        "MULTI_KIND_TOKEN",
        "--kind",
        "decision",
        "--kind",
        "finding",
        "--json",
      ],
      { env: { ...process.env, MERU_MIND_URL: "", MERU_MIND_TOKEN: "" } },
    );
    const parsedCli = JSON.parse(cliOut.stdout) as GrepResult;
    expect(parsedCli.items.map((i) => i.kind).sort()).toEqual([
      "decision",
      "finding",
    ]);
  });

  it("16. C2R2 Blind-QA Regressions: mounted-descendant seabed cap exclusion, atomic per-batch attachment budget snapshot, repeated combining-mark offsets, malformed-payload Markdown labeling, and tight snippet effectiveBudget", async () => {
    const homeDir = makeTempDir("meru-v0101-c2r2-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    // 1. P1-1: Tree-policy root with `all` mount to child, descendant seabed disabled.
    // Two newer child seabed rows must NOT consume SQL LIMIT before an older root match.
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "C2R2RegOrg",
      policy: "tree",
    });
    const childRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      name: "Child",
      slug: "child",
      actor: HUMAN_ACTOR,
    });
    engine.db.insertMount({
      id: "mnt_c2r2_root_child",
      viewerRealmId: rootRealm.id,
      targetRealmId: childRealm.id,
      scope: "all",
      mountedBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
    });

    const olderRootSea = await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "evidence",
      text: "ROOT_SEABED_TARGET_TOKEN older root match",
      occurredAt: "2026-12-01T00:00:00.000Z",
    });
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: childRealm.id,
      targetRealmId: childRealm.id,
      kind: "evidence",
      text: "Newer child seabed entry 1",
      occurredAt: "2026-12-20T00:00:00.000Z",
    });
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: childRealm.id,
      targetRealmId: childRealm.id,
      kind: "evidence",
      text: "Newer child seabed entry 2",
      occurredAt: "2026-12-21T00:00:00.000Z",
    });

    const cap1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ROOT_SEABED_TARGET_TOKEN",
      includeDescendantSeabed: false,
      maxScannedEntries: 1,
    });
    expect(cap1.items.map((i) => i.id)).toEqual([olderRootSea.id]);
    expect(cap1.scanComplete).toBe(true);
    expect(cap1.scannedEntries).toBe(1);

    const cap3 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ROOT_SEABED_TARGET_TOKEN",
      includeDescendantSeabed: false,
      maxScannedEntries: 3,
    });
    expect(cap3.items.map((i) => i.id)).toEqual([olderRootSea.id]);
    expect(cap3.scanComplete).toBe(true);

    // 2. P1-2: Atomic per-batch attachment measure + admit + hydrate inside ONE readTransaction
    // on BOTH record and seabed paths; concurrent backfill before batch admission cannot exceed cap.
    const attHome = makeTempDir("meru-v0101-c2r2-att-");
    const attEng = await createMindEngine({ homeDir: attHome, enableVector: false });
    openEngines.push(attEng);
    const { org: attOrg, rootRealm: attRoot } = attEng.ledger.createOrg({
      name: "C2R2AttOrg",
      policy: "open",
    });
    const recIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await addRecord(attEng, {
        actor: HUMAN_ACTOR,
        targetRealmId: attRoot.id,
        viewerRealmId: attRoot.id,
        kind: "finding",
        title: `ATT_REC_${i}`,
        body: "tiny",
        occurredAt: `2026-12-1${i}T00:00:00.000Z`,
      });
      recIds.push(r.id);
      attEng.db.insertEntryBlob({
        id: `att_c2r2_rec_${i}`,
        orgId: attOrg.id,
        entryId: r.id,
        ordinal: 0,
        storageKey: `blobs/rec_${i}.md`,
        filename: `rec_${i}.md`,
        mime: "text/markdown",
        channel: "file",
        bytes: 700,
        sha256: String(i).repeat(64),
        companionText: "",
        bodyText: `${"X".repeat(680)}ATT_MATCH_${i}`,
        createdBy: HUMAN_ACTOR.id,
        createdAt: new Date().toISOString(),
        redactedAt: null,
        purgedAt: null,
      });
    }
    const seaIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const s = await attEng.ledger.captureSeabed({
        actor: AGENT_ACTOR,
        viewerRealmId: attRoot.id,
        targetRealmId: attRoot.id,
        kind: "evidence",
        text: `SEA_${i}`,
        occurredAt: `2026-12-1${i}T00:00:00.000Z`,
      });
      seaIds.push(s.id);
      attEng.db.insertEntryBlob({
        id: `att_c2r2_sea_${i}`,
        orgId: attOrg.id,
        entryId: s.id,
        ordinal: 0,
        storageKey: `blobs/sea_${i}.md`,
        filename: `sea_${i}.md`,
        mime: "text/markdown",
        channel: "file",
        bytes: 700,
        sha256: String(i + 3).repeat(64),
        companionText: "",
        bodyText: `${"Y".repeat(680)}SEA_MATCH_${i}`,
        createdBy: HUMAN_ACTOR.id,
        createdAt: new Date().toISOString(),
        redactedAt: null,
        purgedAt: null,
      });
    }

    const assertAtomicHydration = async (
      kind: "finding" | "evidence",
      pattern: string,
    ) => {
      let currentTxId = 0;
      let activeTxId = 0;
      const sizeTxIds: number[] = [];
      const hydrateTxIds: number[] = [];
      const hydratedBodyBytesByTx = new Map<number, number>();
      let totalHydratedBodyBytes = 0;

      const origReadTx = attEng.db.readTransaction.bind(attEng.db);
      const origSizes = attEng.db.listEntryBlobBodyTextSizesByEntryIds.bind(attEng.db);
      const origBlobs = attEng.db.listEntryBlobsByEntryIds.bind(attEng.db);

      attEng.db.readTransaction = <T>(fn: () => T): T => {
        const outer = activeTxId;
        const myId = outer === 0 ? (currentTxId += 1) : outer;
        activeTxId = myId;
        try {
          return origReadTx(fn);
        } finally {
          activeTxId = outer;
        }
      };
      attEng.db.listEntryBlobBodyTextSizesByEntryIds = (ids) => {
        sizeTxIds.push(activeTxId);
        return origSizes(ids);
      };
      attEng.db.listEntryBlobsByEntryIds = (ids, opts) => {
        const res = origBlobs(ids, opts);
        const includeBody =
          typeof opts === "boolean" ? true : opts?.includeBodyText !== false;
        if (includeBody) {
          hydrateTxIds.push(activeTxId);
          let txBytes = hydratedBodyBytesByTx.get(activeTxId) ?? 0;
          for (const list of res.values()) {
            for (const b of list) {
              if (typeof b.bodyText === "string") {
                const bytes = Buffer.byteLength(b.bodyText, "utf8");
                txBytes += bytes;
                totalHydratedBodyBytes += bytes;
              }
            }
          }
          hydratedBodyBytesByTx.set(activeTxId, txBytes);
        }
        return res;
      };

      try {
        const out = await attEng.sea.grep({
          actor: AGENT_ACTOR,
          viewerRealmId: attRoot.id,
          pattern,
          kind,
          maxScannedBytes: 1000,
        });
        expect(out.scanComplete).toBe(false);
        expect(out.scanIncompleteReason).toBe("cap");
        // v0.10.4 Option B: scan-phase atomic hydration (tx in sizeTxIds) AND final-page secondary hydration each stay <= maxScannedBytes
        const scanHydrateTxIds = hydrateTxIds.filter((txId) =>
          sizeTxIds.includes(txId),
        );
        expect(scanHydrateTxIds.length).toBeGreaterThanOrEqual(1);
        const scanHydratedBytes = scanHydrateTxIds.reduce(
          (sum, txId) => sum + (hydratedBodyBytesByTx.get(txId) ?? 0),
          0,
        );
        expect(scanHydratedBytes).toBeLessThanOrEqual(1000);
        for (const [, txBytes] of hydratedBodyBytesByTx) {
          expect(txBytes).toBeLessThanOrEqual(1000);
        }
        expect(totalHydratedBodyBytes).toBeGreaterThan(0);
      } finally {
        attEng.db.readTransaction = origReadTx;
        attEng.db.listEntryBlobBodyTextSizesByEntryIds = origSizes;
        attEng.db.listEntryBlobsByEntryIds = origBlobs;
      }
    };

    await assertAtomicHydration("finding", "ATT_MATCH");
    await assertAtomicHydration("evidence", "SEA_MATCH");

    // Backfill a second 700-byte body onto the newest record & seabed entry (total 1,400 > 1,000):
    // neither path may hydrate > 1,000 bytes (must hydrate 0 bytes and stop at cap).
    attEng.db.insertEntryBlob({
      id: "att_c2r2_rec_2_backfill",
      orgId: attOrg.id,
      entryId: recIds[2]!,
      ordinal: 1,
      storageKey: "blobs/rec_2_b.md",
      filename: "rec_2_b.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 700,
      sha256: "a".repeat(64),
      companionText: "",
      bodyText: "Z".repeat(700),
      createdBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    attEng.db.insertEntryBlob({
      id: "att_c2r2_sea_2_backfill",
      orgId: attOrg.id,
      entryId: seaIds[2]!,
      ordinal: 1,
      storageKey: "blobs/sea_2_b.md",
      filename: "sea_2_b.md",
      mime: "text/markdown",
      channel: "file",
      bytes: 700,
      sha256: "b".repeat(64),
      companionText: "",
      bodyText: "W".repeat(700),
      createdBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });
    for (const [kind, pattern] of [
      ["finding", "ATT_MATCH"],
      ["evidence", "SEA_MATCH"],
    ] as const) {
      let hydratedBytes = 0;
      const origBlobs = attEng.db.listEntryBlobsByEntryIds.bind(attEng.db);
      attEng.db.listEntryBlobsByEntryIds = (ids, opts) => {
        const res = origBlobs(ids, opts);
        const includeBody =
          typeof opts === "boolean" ? true : opts?.includeBodyText !== false;
        if (includeBody) {
          for (const list of res.values()) {
            for (const b of list) {
              if (typeof b.bodyText === "string") {
                hydratedBytes += Buffer.byteLength(b.bodyText, "utf8");
              }
            }
          }
        }
        return res;
      };
      try {
        const out = await attEng.sea.grep({
          actor: AGENT_ACTOR,
          viewerRealmId: attRoot.id,
          pattern,
          kind,
          maxScannedBytes: 1000,
        });
        expect(out.scanComplete).toBe(false);
        expect(out.scannedEntries).toBe(0);
        expect(hydratedBytes).toBe(0);
      } finally {
        attEng.db.listEntryBlobsByEntryIds = origBlobs;
      }
    }

    // 3. P2-1: Repeated combining marks after 200 intervening marks must preserve exact occurrence span.
    const repeatedMarksLine = `q\u0323${"\u0315".repeat(200)}\u0324\u0315\u0323`;
    const repeatedMarksMatch = matchBlocksWithGrep({
      blocks: [{ source: "body", lines: [repeatedMarksLine] }],
      parsed: parseGrepPatterns("\u0324\u0323"),
      context: 0,
    });
    expect(repeatedMarksMatch).not.toBeNull();
    const repeatedExcerpt = repeatedMarksMatch!.lines[0]!.text;
    expect(Array.from(repeatedExcerpt).length).toBeLessThanOrEqual(160);
    expect(repeatedExcerpt).toContain("\u0324");
    expect(repeatedExcerpt).toContain("\u0323");

    // 4. P2-2: Default CLI Markdown distinguishes malformed payload JSON from scan cap exhaustion.
    const malformedHome = makeTempDir("meru-v0101-c2r2-malformed-");
    const malEng = await createMindEngine({
      homeDir: malformedHome,
      enableVector: false,
    });
    openEngines.push(malEng);
    const { rootRealm: malRoot } = malEng.ledger.createOrg({
      name: "C2R2MalOrg",
      policy: "open",
    });
    const malRec = await addRecord(malEng, {
      actor: HUMAN_ACTOR,
      targetRealmId: malRoot.id,
      viewerRealmId: malRoot.id,
      kind: "finding",
      title: "MALFORMED_MD_REC",
      body: "Original body",
    });
    const rawMalDb = (
      malEng.db as unknown as {
        rawDb: { exec: (sql: string) => void; prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).rawDb;
    rawMalDb.exec("DROP INDEX IF EXISTS idx_records_org_realm_source_id");
    rawMalDb
      .prepare("UPDATE records SET payload_json = ? WHERE id = ?")
      .run("{invalid", malRec.id);

    const malGrepEmpty = await malEng.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: malRoot.id,
      pattern: "NEVER_MATCHES_ANYTHING_XYZ",
    });
    expect(malGrepEmpty.scanComplete).toBe(false);
    expect(malGrepEmpty.scanIncompleteReason).toBe("malformed_payload");
    const malMd = formatGrepMarkdown(malGrepEmpty);
    expect(malMd).toContain("incomplete: malformed payload JSON");
    expect(malMd).toContain("malformed stored payload JSON");
    expect(malMd).not.toContain("scan cap reached");
    expect(malMd).not.toContain("within scan cap");

    // Cap + malformed payload combined
    await addRecord(malEng, {
      actor: HUMAN_ACTOR,
      targetRealmId: malRoot.id,
      viewerRealmId: malRoot.id,
      kind: "finding",
      title: "SECOND_REC_FOR_CAP",
      body: "Body 2",
      occurredAt: "2020-01-01T00:00:00.000Z",
    });
    const malCapGrep = await malEng.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: malRoot.id,
      pattern: "NEVER_MATCHES_ANYTHING_XYZ",
      maxScannedEntries: 1,
    });
    expect(malCapGrep.scanComplete).toBe(false);
    expect(malCapGrep.scanIncompleteReason).toBe("cap_and_malformed_payload");
    const malCapMd = formatGrepMarkdown(malCapGrep);
    expect(malCapMd).toContain("incomplete: scan cap & malformed payload JSON");
    expect(malCapMd).toContain("scan cap was reached and one or more records had malformed stored payload JSON");

    // 5. P2-3: Snippet ellipses must NEVER exceed effectiveBudget across fallback, single-window, and tight-budget multi-concept modes.
    const tinyFallback = buildSnippetWithMeta({
      text: "tiny",
      maxLen: 40,
      reservedEdgeChars: 39,
    });
    expect(tinyFallback.snippet.length).toBeLessThanOrEqual(1);
    expect(tinyFallback.snippet).toBe("t");

    for (const reserved of [39, 38, 37, 36, 35, 34, 30]) {
      const budget = 40 - reserved;
      const singleWin = buildSnippetWithMeta({
        text: "prefix words before alpha_target and trailing words after",
        maxLen: 40,
        reservedEdgeChars: reserved,
        concepts: [{ raw: "alpha_target", terms: ["alpha_target"] }],
      });
      expect(singleWin.snippet.length).toBeLessThanOrEqual(budget);
      expect(singleWin.snippet.length).toBeGreaterThanOrEqual(1);
    }

    // Even when maxLen >= 80 with uncovered concepts, tight effectiveBudget (< 80) stays bounded <= effectiveBudget
    const multiConceptTight = buildSnippetWithMeta({
      text: `alpha_one ${"filler ".repeat(40)} beta_two`,
      maxLen: 120,
      reservedEdgeChars: 115,
      concepts: [
        { raw: "alpha_one", terms: ["alpha_one"] },
        { raw: "beta_two", terms: ["beta_two"] },
      ],
    });
    expect(multiConceptTight.snippet.length).toBeLessThanOrEqual(5);
    expect(multiConceptTight.snippet.length).toBeGreaterThanOrEqual(1);
  });

  it("17. C2R3 Blind-QA Regressions: excluded-seabed cursor stability + outside-in ref invalidation, 100KB combining-mark event-loop responsiveness, earliest reordered occurrence span, and surrogate-safe 1-unit snippet budget", async () => {
    const homeDir = makeTempDir("meru-v0101-c2r3-reg-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    // 1. P1-1: Excluded descendant mounted seabed activity must NOT invalidate visible root grep cursor,
    // while visible ledger activity outside `--in` MUST still invalidate a child `--in` cursor.
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "C2R3CursorOrg",
      policy: "tree",
    });
    const childRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      name: "Child",
      slug: "child",
      actor: HUMAN_ACTOR,
    });
    engine.db.insertMount({
      id: "mnt_c2r3_root_child",
      viewerRealmId: rootRealm.id,
      targetRealmId: childRealm.id,
      scope: "all",
      mountedBy: HUMAN_ACTOR.id,
      createdAt: new Date().toISOString(),
    });

    const rootRec1 = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ROOT_CURSOR_MATCH 1",
      body: "Root match 1",
      occurredAt: "2026-12-10T00:00:00.000Z",
    });
    const rootRec2 = await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "ROOT_CURSOR_MATCH 2",
      body: "Root match 2",
      occurredAt: "2026-12-11T00:00:00.000Z",
    });

    const page1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ROOT_CURSOR_MATCH",
      includeDescendantSeabed: false,
      limit: 1,
    });
    expect(page1.items.map((i) => i.id)).toEqual([rootRec2.id]);
    expect(page1.nextCursor).toBeTruthy();

    // Add unrelated seabed entry in excluded mounted descendant realm
    await engine.ledger.captureSeabed({
      actor: AGENT_ACTOR,
      viewerRealmId: childRealm.id,
      targetRealmId: childRealm.id,
      kind: "evidence",
      text: "Unrelated child seabed write should NOT stale root cursor",
    });

    // Replaying cursor must succeed and return page 2
    const page2 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      pattern: "ROOT_CURSOR_MATCH",
      includeDescendantSeabed: false,
      limit: 1,
      cursor: page1.nextCursor!,
    });
    expect(page2.items.map((i) => i.id)).toEqual([rootRec1.id]);

    // Meanwhile, visible ledger change outside `--in /child` MUST still invalidate `--in /child` cursor
    await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: childRealm.id,
      viewerRealmId: childRealm.id,
      kind: "finding",
      title: "CHILD_CURSOR_MATCH 1",
      body: `Citing ${rootRec1.id}`,
      refs: [rootRec1.id],
      occurredAt: "2026-12-12T00:00:00.000Z",
    });
    await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: childRealm.id,
      viewerRealmId: childRealm.id,
      kind: "finding",
      title: "CHILD_CURSOR_MATCH 2",
      body: "Second child match",
      occurredAt: "2026-12-13T00:00:00.000Z",
    });
    const childPage1 = await engine.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: rootRealm.id,
      in: "/child",
      pattern: "CHILD_CURSOR_MATCH",
      limit: 1,
    });
    expect(childPage1.nextCursor).toBeTruthy();

    // Write a new record in root (outside `--in /child`, inside caller-visible scope)
    await addRecord(engine, {
      actor: HUMAN_ACTOR,
      targetRealmId: rootRealm.id,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "OUTSIDE_IN_VISIBLE_UPDATE",
      body: "Visible ledger revision bump outside /child",
    });
    await expect(
      engine.sea.grep({
        actor: AGENT_ACTOR,
        viewerRealmId: rootRealm.id,
        in: "/child",
        pattern: "CHILD_CURSOR_MATCH",
        limit: 1,
        cursor: childPage1.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 2. P1-2: 100,001-byte out-of-order combining-mark line must NOT block the event loop for seconds.
    const hostileHome = makeTempDir("meru-v0101-c2r3-hostile-");
    const hostileEng = await createMindEngine({
      homeDir: hostileHome,
      enableVector: false,
    });
    openEngines.push(hostileEng);
    const { rootRealm: hRoot } = hostileEng.ledger.createOrg({
      name: "C2R3HostileUnicodeOrg",
      policy: "open",
    });
    const hostileLine = `q${"\u0315".repeat(25_000)}${"\u0323".repeat(25_000)}`;
    expect(Buffer.byteLength(hostileLine, "utf8")).toBe(100_001);
    const hostileRec = await addRecord(hostileEng, {
      actor: HUMAN_ACTOR,
      targetRealmId: hRoot.id,
      viewerRealmId: hRoot.id,
      kind: "finding",
      title: "HOSTILE_UNICODE_LINE",
      body: hostileLine,
    });

    let maxLagMs = 0;
    let probing = true;
    const probeLoop = (async () => {
      while (probing) {
        const t0 = performance.now();
        await new Promise<void>((resolve) => setImmediate(resolve));
        const lag = performance.now() - t0;
        if (lag > maxLagMs) maxLagMs = lag;
      }
    })();

    const hostileRes = await hostileEng.sea.grep({
      actor: AGENT_ACTOR,
      viewerRealmId: hRoot.id,
      pattern: "\u0323\u0315",
    });
    probing = false;
    await probeLoop;

    expect(hostileRes.items.map((i) => i.id)).toEqual([hostileRec.id]);
    expect(hostileRes.items[0]!.lines[0]!.text.length).toBeGreaterThan(0);
    // Previously blocked the event loop for ~4,670ms; linear CCC bucket sort + async yield keeps max lag tiny.
    expect(maxLagMs).toBeLessThan(250);

    // 3. P2-1: Later literal occurrence in same combining cluster must NOT hijack earlier normalized match.
    const dualOccLine = `q\u0323${"\u0315".repeat(200)}\u0324\u0315\u0323${"\u0315".repeat(400)}\u0324\u0323`;
    const dualOccMatch = matchBlocksWithGrep({
      blocks: [{ source: "body", lines: [dualOccLine] }],
      parsed: parseGrepPatterns("\u0324\u0323"),
      context: 0,
    });
    expect(dualOccMatch).not.toBeNull();
    const dualExcerpt = dualOccMatch!.lines[0]!.text;
    expect(Array.from(dualExcerpt).length).toBeLessThanOrEqual(160);
    // Must center on the FIRST normalized occurrence `[202, 205)` (`\u0324\u0315\u0323`), NOT the later literal `[605, 607)` (`\u0324\u0323`).
    expect(dualExcerpt).toContain("\u0324\u0315\u0323");
    expect(dualExcerpt).not.toContain("\u0324\u0323");

    // 4. P2-2: 1-unit snippet budget must NEVER emit an unpaired UTF-16 surrogate.
    const isWellFormedUtf16 = (s: string): boolean => {
      for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) return false;
          i += 1;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return false;
        }
      }
      return true;
    };

    const emojiFallback1 = buildSnippetWithMeta({
      text: "😀hello world",
      maxLen: 40,
      reservedEdgeChars: 39,
    });
    expect(emojiFallback1.snippet).toBe("");
    expect(isWellFormedUtf16(emojiFallback1.snippet)).toBe(true);

    const emojiMatched1 = buildSnippetWithMeta({
      text: "😀hello world",
      maxLen: 40,
      reservedEdgeChars: 39,
      concepts: [{ raw: "😀hello", terms: ["😀hello"] }],
    });
    expect(emojiMatched1.snippet.length).toBeLessThanOrEqual(1);
    expect(isWellFormedUtf16(emojiMatched1.snippet)).toBe(true);

    for (const reserved of [39, 38, 37, 36, 35, 34]) {
      const budget = 40 - reserved;
      for (const sample of ["😀hello world", "a😀hello world", "😀😀😀hello"]) {
        const fb = buildSnippetWithMeta({
          text: sample,
          maxLen: 40,
          reservedEdgeChars: reserved,
        });
        expect(fb.snippet.length).toBeLessThanOrEqual(budget);
        expect(isWellFormedUtf16(fb.snippet)).toBe(true);

        const matched = buildSnippetWithMeta({
          text: sample,
          maxLen: 40,
          reservedEdgeChars: reserved,
          concepts: [{ raw: "hello", terms: ["hello"] }],
        });
        expect(matched.snippet.length).toBeLessThanOrEqual(budget);
        expect(isWellFormedUtf16(matched.snippet)).toBe(true);
      }
    }
  });
});
