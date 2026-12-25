import crypto from "node:crypto";
import { compareByteOrder, parseStrictInt } from "../query/params.js";
import { isRuleAsset } from "../rule-semantics.js";
import {
  MindError,
  type GrepItem,
  type GrepMatchLine,
  type GrepResult,
  type GrepSort,
  type OrgPolicy,
} from "../types.js";
import { parseStrictSqlCompatibleIsoMs } from "./proposals.js";

export const GREP_MAX_PATTERN_CHARS = 256;
export const GREP_MAX_ALTERNATIVES = 16;
export const GREP_MIN_TERM_CODEPOINTS = 2;
export const GREP_MAX_LINE_CODEPOINTS = 160;
export const GREP_MAX_LINES_PER_ENTRY = 2;
export const GREP_MAX_CONTEXT = 2;
export const GREP_DEFAULT_LIMIT = 20;
export const GREP_MAX_LIMIT = 200;
export const GREP_MAX_PAGE_BYTES = 48 * 1024;
export const GREP_MAX_SCANNED_ENTRIES = 25_000;
export const GREP_MAX_SCANNED_BYTES = 80 * 1024 * 1024;
export const GREP_YIELD_INTERVAL = 250;

export const LITERAL_METACHAR_NOTICE =
  "Matched literally (not regex); | and \\| split OR alternatives. Use --literal for a literal pipe.";

const GREP_CURSOR_RE = /^g1:(\d+):([0-9a-f]{16})$/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
// Covers all Unicode combining marks (\p{M}) plus halfwidth katakana voice marks (U+FF9E/U+FF9F)
// whose NFKD starts with a non-starter (proven exhaustive across U+0080..U+10FFFF).
const COMBINING_NON_STARTER_CANDIDATE_RE = /[\p{M}\uFF9E\uFF9F]/u;
// Canonical reordering requires >=2 consecutive combining-mark candidates;
// V8/ICU NFKC quadratic stall only occurs on long consecutive runs (>=16).
const MULTI_COMBINING_MARK_RE = /[\p{M}\uFF9E\uFF9F]{2,}/u;
const MAX_UNICODE_CACHE = 4096;
const LINEAR_NFKC_THRESHOLD_CHARS = 256;
const ASYNC_UNICODE_YIELD_CHUNK = 4096;
const LONG_COMBINING_RUN_LEN = 16;

/**
 * Fast O(N) charCode-guarded check for >=16 consecutive combining-mark candidates.
 * Skips ASCII (<0x0300) and CJK Unified Ideographs (0x4E00..0x9FFF) without touching
 * Unicode property RegExp tables, so normal English/Chinese corpus scans stay at native speed.
 */
export function hasLongCombiningRun(text: string): boolean {
  if (text.length < LINEAR_NFKC_THRESHOLD_CHARS) return false;
  let streak = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x0300 || (c >= 0x4e00 && c <= 0x9fff)) {
      streak = 0;
      continue;
    }
    let ch: string;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      ch = text.slice(i, i + 2);
      i += 1;
    } else {
      ch = text[i]!;
    }
    if (COMBINING_NON_STARTER_CANDIDATE_RE.test(ch)) {
      streak += 1;
      if (streak >= LONG_COMBINING_RUN_LEN) return true;
    } else {
      streak = 0;
    }
  }
  return false;
}
// Bounded linear-time regex-construct detector (zero nested quantifiers / zero ReDoS).
const REGEX_METACHAR_RE =
  /(?<!\\)(?:\.[*+]|\\[bdwsBDWS]|\^|\$|\[\^?[^\]\r\n]+\]|\([^)\r\n]+\)|\{\d+(?:,\d*)?\})/;
const CONTROL_CHAR_STRIP_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SINGLE_LINE_CTRL_RE = /[\r\n\t\x00-\x1f\x7f]+/g;

const GREP_RESULTS_WITH_SEABED_MATCH = new WeakSet<GrepResult>();

/** Records that a GrepResult had at least one seabed match anywhere in the full scan (even off-page). */
export function markGrepResultHasSeabedMatch(res: GrepResult): void {
  GREP_RESULTS_WITH_SEABED_MATCH.add(res);
}

/** Authoritative check for whether a GrepResult matched any seabed entry across the entire scan. */
export function grepResultHasSeabedMatch(res: GrepResult): boolean {
  return GREP_RESULTS_WITH_SEABED_MATCH.has(res);
}

export interface GrepNeedle {
  label: string;
  folded: string;
}

export interface ParsedGrepPattern {
  raw: string;
  literal: boolean;
  caseSensitive: boolean;
  patterns: string[];
  needles: GrepNeedle[];
  literalMetacharNotice?: string;
}

export interface FoldedOffsetMap {
  folded: string;
  /** Inclusive start UTF-16 index in the source line for each UTF-16 index in `folded`. */
  startMap: number[];
  /** Exclusive end UTF-16 index in the source line for each UTF-16 index in `folded`. */
  endMap: number[];
}

export interface GrepTextBlock {
  source: GrepMatchLine["source"];
  lines: string[];
  attachmentId?: string;
  filename?: string;
  attachmentPart?: GrepMatchLine["attachmentPart"];
}

export interface GrepEntryMatchResult {
  matchedPatterns: string[];
  totalMatchLines: number;
  lines: GrepMatchLine[];
}

export interface GrepCursorScopeInput {
  viewerRealmId: string;
  policy: OrgPolicy;
  candidateLedgerIds: string[];
  candidateSeabedIds: string[];
  pattern: string;
  literal: boolean;
  caseSensitive: boolean;
  sort: GrepSort;
  in: string | null;
  about: string | null;
  kind: string | null;
  since: string | null;
  until: string | null;
  history: boolean;
  includeDescendantSeabed: boolean;
  maxScannedEntries: number;
  maxScannedBytes: number;
}

export interface RankedGrepCandidate {
  item: GrepItem;
  bucket: number;
  kindPriority: number;
  occMs: number | null;
  createdMs: number | null;
  thingId: string | null;
}

function detachBoundedString(s: string): string {
  return s.length === 0 ? "" : Buffer.from(s, "utf8").toString("utf8");
}

const unicodeSwapCache = new Map<string, boolean>();
const unicodeStarterCache = new Map<string, boolean>();
const unicodeNfkdCache = new Map<string, string>();
const unicodeComposeCache = new Map<string, string>();

function isSwappedByNfd(a: string, b: string): boolean {
  if (a === b) return false;
  const key = `${a}\0${b}`;
  const cached = unicodeSwapCache.get(key);
  if (cached !== undefined) return cached;
  if (unicodeSwapCache.size >= MAX_UNICODE_CACHE) unicodeSwapCache.clear();
  const swapped = `${a}${b}`.normalize("NFD") === `${b}${a}`;
  unicodeSwapCache.set(key, swapped);
  return swapped;
}

function isStarterCp(cp: string): boolean {
  const code = cp.codePointAt(0)!;
  if (code < 0x80) return true;
  const cached = unicodeStarterCache.get(cp);
  if (cached !== undefined) return cached;
  if (unicodeStarterCache.size >= MAX_UNICODE_CACHE) unicodeStarterCache.clear();
  // Exact UAX #15 CCC === 0 test on an NFD-decomposed code point:
  // CCC(\u0301)=230, CCC(\u0334)=1 -> non-starters always swap with at least one of them.
  const starter = !isSwappedByNfd("\u0301", cp) && !isSwappedByNfd(cp, "\u0334");
  unicodeStarterCache.set(cp, starter);
  return starter;
}

function nfkdCp(cp: string): string {
  const cached = unicodeNfkdCache.get(cp);
  if (cached !== undefined) return cached;
  if (unicodeNfkdCache.size >= MAX_UNICODE_CACHE) unicodeNfkdCache.clear();
  const decomp = cp.normalize("NFKD");
  unicodeNfkdCache.set(cp, decomp);
  return decomp;
}

function tryComposePair(a: string, b: string): string {
  const key = `${a}\0${b}`;
  const cached = unicodeComposeCache.get(key);
  if (cached !== undefined) return cached;
  if (unicodeComposeCache.size >= MAX_UNICODE_CACHE) unicodeComposeCache.clear();
  const pair = `${a}${b}`.normalize("NFC");
  const firstCp = pair.codePointAt(0)!;
  const firstLen = firstCp > 0xffff ? 2 : 1;
  const composed = pair.length === firstLen ? pair : "";
  unicodeComposeCache.set(key, composed);
  return composed;
}

interface TaggedNfkcUnit {
  cp: string;
  origStart: number;
  origEnd: number;
}

interface LinearNfkcFoldOutput {
  folded: string;
  partStarts: number[];
  partEnds: number[];
}

function bucketSortNonStarterRun(
  units: TaggedNfkcUnit[],
  runStart: number,
  runEnd: number,
): void {
  if (runEnd - runStart <= 1) return;
  const uniq: string[] = [];
  const seen = new Set<string>();
  for (let k = runStart; k < runEnd; k += 1) {
    const c = units[k]!.cp;
    if (!seen.has(c)) {
      seen.add(c);
      uniq.push(c);
    }
  }
  if (uniq.length <= 1) return;
  uniq.sort((a, b) =>
    isSwappedByNfd(a, b) ? 1 : isSwappedByNfd(b, a) ? -1 : 0,
  );
  const rankMap = new Map<string, number>();
  let maxRank = 0;
  rankMap.set(uniq[0]!, 0);
  for (let u = 1; u < uniq.length; u += 1) {
    if (isSwappedByNfd(uniq[u]!, uniq[u - 1]!)) {
      maxRank += 1;
    }
    rankMap.set(uniq[u]!, maxRank);
  }
  if (maxRank === 0) return;
  const buckets: TaggedNfkcUnit[][] = Array.from(
    { length: maxRank + 1 },
    () => [],
  );
  for (let k = runStart; k < runEnd; k += 1) {
    const unit = units[k]!;
    buckets[rankMap.get(unit.cp)!]!.push(unit);
  }
  let dst = runStart;
  for (let b = 0; b <= maxRank; b += 1) {
    const arr = buckets[b]!;
    for (let x = 0; x < arr.length; x += 1) {
      units[dst] = arr[x]!;
      dst += 1;
    }
  }
}

/**
 * Linear-time O(N + U log U) UAX #15 NFKC + case folding using CCC-rank bucket sort.
 * Avoids V8/ICU's quadratic combining-mark reordering stall on pathological runs while
 * remaining byte-for-byte identical to `text.normalize("NFKC")` + optional `.toLowerCase()`.
 */
function linearTimeNfkcFoldSync(
  text: string,
  caseSensitive: boolean,
  needOffsets: boolean,
): LinearNfkcFoldOutput {
  const units: TaggedNfkcUnit[] = [];
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    if (code < 0x80) {
      units.push({ cp: ch, origStart: i, origEnd: i + step });
    } else {
      const decomp = nfkdCp(ch);
      for (let j = 0; j < decomp.length; ) {
        const dCode = decomp.codePointAt(j)!;
        const dStep = dCode > 0xffff ? 2 : 1;
        units.push({
          cp: decomp.slice(j, j + dStep),
          origStart: i,
          origEnd: i + step,
        });
        j += dStep;
      }
    }
    i += step;
  }

  for (let runStart = 0; runStart < units.length; ) {
    if (isStarterCp(units[runStart]!.cp)) {
      runStart += 1;
      continue;
    }
    let runEnd = runStart + 1;
    while (runEnd < units.length && !isStarterCp(units[runEnd]!.cp)) {
      runEnd += 1;
    }
    bucketSortNonStarterRun(units, runStart, runEnd);
    runStart = runEnd;
  }

  const composed: TaggedNfkcUnit[] = [];
  let starterIdx = -1;
  let lastBlockedMark: string | null = null;
  for (let i = 0; i < units.length; i += 1) {
    const u = units[i]!;
    const starter = isStarterCp(u.cp);
    const blocked =
      lastBlockedMark !== null &&
      (starter || !isSwappedByNfd(u.cp, lastBlockedMark));
    if (starterIdx >= 0 && !blocked) {
      const merged = tryComposePair(composed[starterIdx]!.cp, u.cp);
      if (merged) {
        composed[starterIdx] = {
          cp: merged,
          origStart: Math.min(composed[starterIdx]!.origStart, u.origStart),
          origEnd: Math.max(composed[starterIdx]!.origEnd, u.origEnd),
        };
        continue;
      }
    }
    if (starter) {
      starterIdx = composed.length;
      lastBlockedMark = null;
      composed.push({ cp: u.cp, origStart: u.origStart, origEnd: u.origEnd });
    } else {
      lastBlockedMark = u.cp;
      composed.push({ cp: u.cp, origStart: u.origStart, origEnd: u.origEnd });
    }
  }

  const foldedParts: string[] = [];
  const partStarts: number[] = [];
  const partEnds: number[] = [];
  for (let i = 0; i < composed.length; i += 1) {
    const u = composed[i]!;
    const foldedCh = caseSensitive ? u.cp : u.cp.toLowerCase();
    if (foldedCh.length > 0) {
      foldedParts.push(foldedCh);
      if (needOffsets) {
        for (let k = 0; k < foldedCh.length; k += 1) {
          partStarts.push(u.origStart);
          partEnds.push(u.origEnd);
        }
      }
    }
  }
  return { folded: foldedParts.join(""), partStarts, partEnds };
}

/**
 * Interruptible async version of `linearTimeNfkcFoldSync` that calls `yieldIfNeeded`
 * every `ASYNC_UNICODE_YIELD_CHUNK` units so arbitrarily long lines never stall the event loop.
 */
async function linearTimeNfkcFoldAsync(
  text: string,
  caseSensitive: boolean,
  needOffsets: boolean,
  yieldIfNeeded: () => Promise<void>,
): Promise<LinearNfkcFoldOutput> {
  const units: TaggedNfkcUnit[] = [];
  let ops = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    if (code < 0x80) {
      units.push({ cp: ch, origStart: i, origEnd: i + step });
    } else {
      const decomp = nfkdCp(ch);
      for (let j = 0; j < decomp.length; ) {
        const dCode = decomp.codePointAt(j)!;
        const dStep = dCode > 0xffff ? 2 : 1;
        units.push({
          cp: decomp.slice(j, j + dStep),
          origStart: i,
          origEnd: i + step,
        });
        j += dStep;
      }
    }
    i += step;
    ops += 1;
    if (ops >= ASYNC_UNICODE_YIELD_CHUNK) {
      ops = 0;
      await yieldIfNeeded();
    }
  }

  for (let runStart = 0; runStart < units.length; ) {
    if (isStarterCp(units[runStart]!.cp)) {
      runStart += 1;
      ops += 1;
      if (ops >= ASYNC_UNICODE_YIELD_CHUNK) {
        ops = 0;
        await yieldIfNeeded();
      }
      continue;
    }
    let runEnd = runStart + 1;
    while (runEnd < units.length && !isStarterCp(units[runEnd]!.cp)) {
      runEnd += 1;
    }
    bucketSortNonStarterRun(units, runStart, runEnd);
    ops += runEnd - runStart;
    if (ops >= ASYNC_UNICODE_YIELD_CHUNK) {
      ops = 0;
      await yieldIfNeeded();
    }
    runStart = runEnd;
  }

  const composed: TaggedNfkcUnit[] = [];
  let starterIdx = -1;
  let lastBlockedMark: string | null = null;
  for (let i = 0; i < units.length; i += 1) {
    const u = units[i]!;
    const starter = isStarterCp(u.cp);
    const blocked =
      lastBlockedMark !== null &&
      (starter || !isSwappedByNfd(u.cp, lastBlockedMark));
    if (starterIdx >= 0 && !blocked) {
      const merged = tryComposePair(composed[starterIdx]!.cp, u.cp);
      if (merged) {
        composed[starterIdx] = {
          cp: merged,
          origStart: Math.min(composed[starterIdx]!.origStart, u.origStart),
          origEnd: Math.max(composed[starterIdx]!.origEnd, u.origEnd),
        };
        ops += 1;
        if (ops >= ASYNC_UNICODE_YIELD_CHUNK) {
          ops = 0;
          await yieldIfNeeded();
        }
        continue;
      }
    }
    if (starter) {
      starterIdx = composed.length;
      lastBlockedMark = null;
      composed.push({ cp: u.cp, origStart: u.origStart, origEnd: u.origEnd });
    } else {
      lastBlockedMark = u.cp;
      composed.push({ cp: u.cp, origStart: u.origStart, origEnd: u.origEnd });
    }
    ops += 1;
    if (ops >= ASYNC_UNICODE_YIELD_CHUNK) {
      ops = 0;
      await yieldIfNeeded();
    }
  }

  const foldedParts: string[] = [];
  const partStarts: number[] = [];
  const partEnds: number[] = [];
  for (let i = 0; i < composed.length; i += 1) {
    const u = composed[i]!;
    const foldedCh = caseSensitive ? u.cp : u.cp.toLowerCase();
    if (foldedCh.length > 0) {
      foldedParts.push(foldedCh);
      if (needOffsets) {
        for (let k = 0; k < foldedCh.length; k += 1) {
          partStarts.push(u.origStart);
          partEnds.push(u.origEnd);
        }
      }
    }
    ops += 1;
    if (ops >= ASYNC_UNICODE_YIELD_CHUNK) {
      ops = 0;
      await yieldIfNeeded();
    }
  }
  return { folded: foldedParts.join(""), partStarts, partEnds };
}

function fastFoldText(text: string, caseSensitive: boolean): string {
  if (!NON_ASCII_RE.test(text)) {
    return caseSensitive ? text : text.toLowerCase();
  }
  if (hasLongCombiningRun(text)) {
    return linearTimeNfkcFoldSync(text, caseSensitive, false).folded;
  }
  const nfkc = text.normalize("NFKC");
  return caseSensitive ? nfkc : nfkc.toLowerCase();
}

async function fastFoldTextAsync(
  text: string,
  caseSensitive: boolean,
  yieldIfNeeded: () => Promise<void>,
): Promise<string> {
  if (!NON_ASCII_RE.test(text)) {
    if (text.length >= ASYNC_UNICODE_YIELD_CHUNK * 8) {
      await yieldIfNeeded();
    }
    return caseSensitive ? text : text.toLowerCase();
  }
  if (hasLongCombiningRun(text)) {
    const res = await linearTimeNfkcFoldAsync(
      text,
      caseSensitive,
      false,
      yieldIfNeeded,
    );
    return res.folded;
  }
  if (text.length >= ASYNC_UNICODE_YIELD_CHUNK * 4) {
    await yieldIfNeeded();
  }
  const nfkc = text.normalize("NFKC");
  return caseSensitive ? nfkc : nfkc.toLowerCase();
}

function extractFoldSpanFromOffsetTable(
  out: LinearNfkcFoldOutput,
  foldStart: number,
  foldLen: number,
  fallback: { origStart: number; origEnd: number },
): { origStart: number; origEnd: number } {
  const endLimit = Math.min(out.partStarts.length, foldStart + foldLen);
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (let k = foldStart; k < endLimit; k += 1) {
    const s = out.partStarts[k];
    const e = out.partEnds[k];
    if (s !== undefined && s < minStart) minStart = s;
    if (e !== undefined && e > maxEnd) maxEnd = e;
  }
  if (Number.isFinite(minStart) && maxEnd > minStart) {
    return { origStart: minStart, origEnd: maxEnd };
  }
  return fallback;
}

export function parseGrepSort(raw: GrepSort | string | undefined): GrepSort {
  if (raw === undefined) return "relevance";
  if (raw === "relevance" || raw === "recent") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid --sort value "${String(raw)}". Allowed values: relevance, recent`,
    { try: 'meru-mind grep "<pattern>" --sort recent' },
  );
}

export function parseGrepContext(raw: number | undefined): number {
  if (raw === undefined) return 0;
  if (!Number.isInteger(raw) || raw < 0 || raw > GREP_MAX_CONTEXT) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid context value "${String(raw)}": expected integer 0..${GREP_MAX_CONTEXT}`,
      { try: 'meru-mind grep "<pattern>" -C 1' },
    );
  }
  return raw;
}

/**
 * Parses a literal or `|`/`\|`-alternated grep pattern BEFORE NFKC normalization.
 * - Rejects empty/whitespace-only patterns, multi-line patterns, >256 chars,
 *   empty OR alternatives, >16 alternatives, or <2 Unicode code-point terms.
 * - Normalizes each alternative via standard NFKC (so `：` matches `:`, `ＣＤＮ` matches `cdn`).
 * - Emits a helpful `literalMetacharNotice` when regex-like syntax appears outside `--literal`.
 */
export function parseGrepPatterns(
  rawPattern: string,
  opts?: { literal?: boolean; caseSensitive?: boolean },
): ParsedGrepPattern {
  if (typeof rawPattern !== "string" || rawPattern.trim().length === 0) {
    throw new MindError(
      "INVALID_INPUT",
      "grep requires a non-empty <pattern> string",
      { try: 'meru-mind grep "keyword"' },
    );
  }
  if (/[\r\n]/.test(rawPattern)) {
    throw new MindError(
      "INVALID_INPUT",
      "grep pattern must be a single line (newlines are not supported)",
      { try: 'meru-mind grep "term1|term2"' },
    );
  }
  if (rawPattern.length > GREP_MAX_PATTERN_CHARS) {
    throw new MindError(
      "INVALID_INPUT",
      `grep pattern exceeds maximum length of ${GREP_MAX_PATTERN_CHARS} characters (got ${rawPattern.length})`,
      { try: "Shorten the pattern or split into separate grep calls" },
    );
  }

  const literal = Boolean(opts?.literal);
  const caseSensitive = Boolean(opts?.caseSensitive);

  let rawAlternatives: string[];
  if (literal) {
    rawAlternatives = [rawPattern];
  } else {
    rawAlternatives = [];
    let cur = "";
    for (let i = 0; i < rawPattern.length; ) {
      const ch = rawPattern[i]!;
      if (
        ch === "\\" &&
        i + 1 < rawPattern.length &&
        rawPattern[i + 1] === "|"
      ) {
        rawAlternatives.push(cur);
        cur = "";
        i += 2;
        continue;
      }
      if (ch === "|") {
        rawAlternatives.push(cur);
        cur = "";
        i += 1;
        continue;
      }
      cur += ch;
      i += 1;
    }
    rawAlternatives.push(cur);
  }

  for (const alt of rawAlternatives) {
    if (alt.length === 0 || alt.trim().length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        'grep pattern contains an empty OR alternative (e.g. "|foo", "foo|", or "foo||bar")',
        {
          try: 'meru-mind grep "term1|term2" (or pass --literal to match a literal pipe)',
        },
      );
    }
  }

  if (rawAlternatives.length > GREP_MAX_ALTERNATIVES) {
    throw new MindError(
      "INVALID_INPUT",
      `grep pattern exceeds maximum of ${GREP_MAX_ALTERNATIVES} OR alternatives (got ${rawAlternatives.length})`,
      { try: "Reduce OR alternatives to at most 16 or split into separate grep calls" },
    );
  }

  const needles: GrepNeedle[] = [];
  const patterns: string[] = [];
  const seenFolded = new Set<string>();

  for (const alt of rawAlternatives) {
    // Normalize literal tabs identically to `sanitizeSingleLineControlChars` / `anyTextMatchesGrep`
    // so searching a pattern containing `\t` matches source text containing `\t`.
    const normalizedAlt = alt.replace(/\t/g, " ");
    const nfkc = normalizedAlt.normalize("NFKC");
    const folded = caseSensitive ? nfkc : nfkc.toLowerCase();
    const cpLen = Array.from(folded).length;
    if (cpLen < GREP_MIN_TERM_CODEPOINTS) {
      throw new MindError(
        "INVALID_INPUT",
        `grep pattern alternative "${alt}" must be at least ${GREP_MIN_TERM_CODEPOINTS} characters long`,
        {
          try: 'Use a more specific pattern of at least 2 characters, e.g. meru-mind grep "keyword"',
        },
      );
    }
    if (!seenFolded.has(folded)) {
      seenFolded.add(folded);
      patterns.push(normalizedAlt);
      needles.push({ label: normalizedAlt, folded });
    }
  }

  const hasRegexMeta =
    !literal && rawAlternatives.some((alt) => REGEX_METACHAR_RE.test(alt));

  return {
    raw: rawPattern,
    literal,
    caseSensitive,
    patterns,
    needles,
    ...(hasRegexMeta ? { literalMetacharNotice: LITERAL_METACHAR_NOTICE } : {}),
  };
}

/**
 * Strips raw `\r`, `\n`, and ASCII control characters from a single rendered grep line,
 * replacing tabs with spaces while preserving visible spacing inside code/prose lines.
 */
export function sanitizeSingleLineControlChars(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\t/g, " ")
    .replace(CONTROL_CHAR_STRIP_RE, "");
}

/**
 * Produces a single-line control-char-free title/excerpt truncated to `maxCodePoints`
 * Unicode code points (including trailing `…` when truncated).
 */
export function sanitizeCompactTitle(
  text: string,
  maxCodePoints = 64,
): string {
  const cleaned = text.replace(SINGLE_LINE_CTRL_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const cps = Array.from(cleaned);
  if (cps.length <= maxCodePoints) {
    return detachBoundedString(cleaned);
  }
  const keep = Math.max(1, maxCodePoints - 1);
  return detachBoundedString(`${cps.slice(0, keep).join("").trimEnd()}…`);
}

export function truncateLineCodePoints(
  cleanLine: string,
  maxCodePoints = GREP_MAX_LINE_CODEPOINTS,
): string {
  const cps = Array.from(cleanLine);
  if (cps.length <= maxCodePoints) {
    return detachBoundedString(cleanLine);
  }
  const keep = Math.max(1, maxCodePoints - 1);
  return detachBoundedString(`${cps.slice(0, keep).join("")}…`);
}

/**
 * Maps standard NFKC (+ optional lowercase) folding back to exact half-open UTF-16
 * source cluster offsets `[startMap[k], endMap[k]]` so centered line slicing stays
 * accurate even when NFKC changes string length (`ﬁ` -> `fi`, combining marks, emoji).
 */
export function foldWithOffsetMap(
  line: string,
  caseSensitive: boolean,
): FoldedOffsetMap {
  if (!NON_ASCII_RE.test(line)) {
    const folded = caseSensitive ? line : line.toLowerCase();
    const len = folded.length;
    const startMap = new Array<number>(len);
    const endMap = new Array<number>(len);
    for (let i = 0; i < len; i += 1) {
      startMap[i] = i;
      endMap[i] = i + 1;
    }
    return { folded, startMap, endMap };
  }

  const parts: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];

  for (let i = 0; i < line.length; ) {
    const clusterStart = i;
    const cp = line.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;

    while (i < line.length) {
      const nextCp = line.codePointAt(i)!;
      const nextStep = nextCp > 0xffff ? 2 : 1;
      const nextCh = line.slice(i, i + nextStep);
      if (!COMBINING_NON_STARTER_CANDIDATE_RE.test(nextCh)) break;
      i += nextStep;
    }

    const clusterEnd = i;
    const cluster = line.slice(clusterStart, clusterEnd);
    const foldedCluster = fastFoldText(cluster, caseSensitive);

    if (foldedCluster.length > 0) {
      parts.push(foldedCluster);
      for (let k = 0; k < foldedCluster.length; k += 1) {
        startMap.push(clusterStart);
        endMap.push(clusterEnd);
      }
    }
  }

  return {
    folded: parts.join(""),
    startMap,
    endMap,
  };
}

/**
 * Slices a sanitized single line to at most `maxCodePoints` Unicode code points
 * centered around `[matchStartUtf16, matchEndUtf16)`, adding `…` prefix/suffix
 * whenever truncated so the final output never exceeds `maxCodePoints` code points.
 * Runs in O(maxCodePoints) time and O(maxCodePoints) memory even on multi-megabyte lines.
 */
export function sliceCenteredMatchLine(
  cleanLine: string,
  matchStartUtf16: number,
  matchEndUtf16: number,
  maxCodePoints = GREP_MAX_LINE_CODEPOINTS,
): string {
  if (cleanLine.length <= maxCodePoints) {
    return detachBoundedString(cleanLine);
  }
  let quickCpCount = 0;
  for (let i = 0; i < cleanLine.length && quickCpCount <= maxCodePoints; ) {
    const cp = cleanLine.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    quickCpCount += 1;
  }
  if (quickCpCount <= maxCodePoints) {
    return detachBoundedString(cleanLine);
  }

  const isLowSurrogate = (idx: number): boolean => {
    if (idx <= 0 || idx >= cleanLine.length) return false;
    const cu = cleanLine.charCodeAt(idx);
    const prev = cleanLine.charCodeAt(idx - 1);
    return cu >= 0xdc00 && cu <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff;
  };
  let mStart = Math.max(0, Math.min(cleanLine.length, matchStartUtf16));
  if (isLowSurrogate(mStart)) mStart -= 1;
  let mEnd = Math.max(mStart, Math.min(cleanLine.length, matchEndUtf16));
  if (isLowSurrogate(mEnd)) mEnd += 1;
  if (mEnd === mStart && mEnd < cleanLine.length) {
    const cp = cleanLine.codePointAt(mEnd)!;
    mEnd += cp > 0xffff ? 2 : 1;
  }

  const stepBackward = (
    pos: number,
    count: number,
  ): { pos: number; moved: number } => {
    let p = pos;
    let moved = 0;
    while (p > 0 && moved < count) {
      p -= 1;
      if (isLowSurrogate(p)) p -= 1;
      moved += 1;
    }
    return { pos: p, moved };
  };
  const stepForward = (
    pos: number,
    count: number,
  ): { pos: number; moved: number } => {
    let p = pos;
    let moved = 0;
    while (p < cleanLine.length && moved < count) {
      const cp = cleanLine.codePointAt(p)!;
      p += cp > 0xffff ? 2 : 1;
      moved += 1;
    }
    return { pos: p, moved };
  };

  const innerWithBothEllipses = Math.max(1, maxCodePoints - 2);
  const innerWithOneEllipsis = Math.max(1, maxCodePoints - 1);

  let matchCps = 0;
  for (let p = mStart; p < mEnd && matchCps < innerWithBothEllipses; ) {
    const cp = cleanLine.codePointAt(p)!;
    p += cp > 0xffff ? 2 : 1;
    matchCps += 1;
  }

  let sliceStart: number;
  let sliceEnd: number;

  if (matchCps >= innerWithBothEllipses) {
    sliceStart = mStart;
    const avail =
      sliceStart === 0 ? innerWithOneEllipsis : innerWithBothEllipses;
    const fwd = stepForward(sliceStart, avail);
    sliceEnd = fwd.pos;
    if (sliceEnd === cleanLine.length && sliceStart > 0) {
      sliceStart = stepBackward(sliceEnd, innerWithOneEllipsis).pos;
    }
  } else {
    const padBefore = Math.floor((innerWithBothEllipses - matchCps) / 2);
    const back = stepBackward(mStart, padBefore);
    sliceStart = back.pos;
    if (sliceStart === 0) {
      sliceEnd = stepForward(0, innerWithOneEllipsis).pos;
    } else {
      const remainingAfterStart = innerWithBothEllipses - back.moved;
      const fwd = stepForward(mStart, remainingAfterStart);
      sliceEnd = fwd.pos;
      if (sliceEnd >= cleanLine.length) {
        sliceEnd = cleanLine.length;
        sliceStart = stepBackward(sliceEnd, innerWithOneEllipsis).pos;
      }
    }
  }

  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = sliceEnd < cleanLine.length ? "…" : "";
  return detachBoundedString(
    `${prefix}${cleanLine.slice(sliceStart, sliceEnd)}${suffix}`,
  );
}

/**
 * Iteratively walks a sanitized record payload and extracts ONLY string leaf values
 * in deterministic order (`body` first, then `Object.entries` / array order) without any
 * arbitrary recursion depth cutoff. Never emits JSON field names.
 */
export function collectSanitizedPayloadStrings(
  payload: Record<string, unknown> | null | undefined,
): string[] {
  if (!payload || typeof payload !== "object") return [];
  const strings: string[] = [];
  const stack: Array<{ val: unknown; exitObj?: object }> = [{ val: payload }];
  const activeAncestors = new Set<object>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.exitObj !== undefined) {
      activeAncestors.delete(frame.exitObj);
      continue;
    }
    const val = frame.val;
    if (val === null || val === undefined) continue;
    if (typeof val === "string") {
      if (val.length > 0) strings.push(val);
      continue;
    }
    if (typeof val !== "object") continue;
    if (activeAncestors.has(val)) continue;

    activeAncestors.add(val);
    stack.push({ val: undefined, exitObj: val });

    if (Array.isArray(val)) {
      for (let i = val.length - 1; i >= 0; i -= 1) {
        stack.push({ val: val[i] });
      }
      continue;
    }

    const obj = val as Record<string, unknown>;
    const entries = Object.entries(obj);
    const hasStringBody = typeof obj.body === "string";
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [k, v] = entries[i]!;
      if (k === "body" && hasStringBody) continue;
      stack.push({ val: v });
    }
    if (hasStringBody) {
      stack.push({ val: obj.body });
    }
  }
  return strings;
}

/**
 * Walks a sanitized record payload and extracts ONLY string leaf values split into lines.
 * Never emits JSON field names (e.g. `"body"`, `"summary"`), preventing key-name false positives.
 */
export function extractSanitizedPayloadLines(
  payload: Record<string, unknown> | null | undefined,
): string[] {
  const strings = collectSanitizedPayloadStrings(payload);
  if (strings.length === 0) return [];
  const lines: string[] = [];
  for (let i = 0; i < strings.length; i += 1) {
    const parts = strings[i]!.split(/\r?\n/);
    for (let j = 0; j < parts.length; j += 1) {
      lines.push(parts[j]!);
    }
  }
  return lines;
}

const HAS_LINE_CTRL_OR_TAB_RE = /[\r\n\t\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const HAS_TAB_OR_CTRL_RE = /[\r\t\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * Maps a folded-string span `[foldStart, foldStart + foldLen)` back to UTF-16 offsets
 * in `cleanLine` when whole-line NFKC differs from cluster-by-cluster NFKC (e.g., Hangul Jamo
 * after ligature expansions). Uses binary search on prefix NFKC lengths in O(log L) time.
 */
function mapWholeLineFoldSpanToOrig(
  cleanLine: string,
  foldStart: number,
  foldLen: number,
  caseSensitive: boolean,
): { origStart: number; origEnd: number } {
  const targetEnd = foldStart + Math.max(1, foldLen);
  const findOrigIndexForFoldPos = (targetFoldPos: number): number => {
    let lo = 0;
    let hi = cleanLine.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const prefixFoldLen = fastFoldText(
        cleanLine.slice(0, mid),
        caseSensitive,
      ).length;
      if (prefixFoldLen < targetFoldPos) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };
  let origStart = findOrigIndexForFoldPos(foldStart);
  let origEnd = findOrigIndexForFoldPos(targetEnd);
  // Adjust backwards if mid landed inside a multi-codeunit cluster whose prefix folded >= foldStart
  while (
    origStart > 0 &&
    fastFoldText(cleanLine.slice(0, origStart), caseSensitive).length > foldStart
  ) {
    origStart -= 1;
  }
  // Advance origEnd past any trailing combining/Jamo code units that fuse into the same folded length
  while (
    origEnd < cleanLine.length &&
    fastFoldText(cleanLine.slice(0, origEnd + 1), caseSensitive).length <=
      targetEnd
  ) {
    origEnd += 1;
  }
  if (origEnd <= origStart) {
    origEnd = Math.min(cleanLine.length, origStart + 1);
  }
  return {
    origStart: Math.max(0, Math.min(cleanLine.length, origStart)),
    origEnd: Math.max(1, Math.min(cleanLine.length, origEnd)),
  };
}

/**
 * Fast whole-string prefilter using the exact same tab/control sanitization and NFKC/case
 * folding as per-line matching, without splitting text into lines.
 */
export function anyTextMatchesGrep(
  texts: readonly string[],
  parsed: ParsedGrepPattern,
): boolean {
  const needles = parsed.needles;
  if (needles.length === 0 || texts.length === 0) return false;
  for (let i = 0; i < texts.length; i += 1) {
    const raw = texts[i]!;
    if (raw.length === 0) continue;
    const preSanitized = HAS_TAB_OR_CTRL_RE.test(raw)
      ? raw
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, " ")
          .replace(/\t/g, " ")
          .replace(CONTROL_CHAR_STRIP_RE, "")
      : raw;
    const folded = fastFoldText(preSanitized, parsed.caseSensitive);
    for (let nIdx = 0; nIdx < needles.length; nIdx += 1) {
      if (folded.includes(needles[nIdx]!.folded)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Interruptible async prefilter equivalent to `anyTextMatchesGrep`.
 * Yields cleanly on long/combining-mark inputs so a single large record cannot stall the event loop.
 */
export async function anyTextMatchesGrepAsync(
  texts: readonly string[],
  parsed: ParsedGrepPattern,
  yieldIfNeeded: () => Promise<void>,
): Promise<boolean> {
  const needles = parsed.needles;
  if (needles.length === 0 || texts.length === 0) return false;
  for (let i = 0; i < texts.length; i += 1) {
    const raw = texts[i]!;
    if (raw.length === 0) continue;
    const preSanitized = HAS_TAB_OR_CTRL_RE.test(raw)
      ? raw
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, " ")
          .replace(/\t/g, " ")
          .replace(CONTROL_CHAR_STRIP_RE, "")
      : raw;
    const folded =
      preSanitized.length >= ASYNC_UNICODE_YIELD_CHUNK * 4 ||
      hasLongCombiningRun(preSanitized)
        ? await fastFoldTextAsync(
            preSanitized,
            parsed.caseSensitive,
            yieldIfNeeded,
          )
        : fastFoldText(preSanitized, parsed.caseSensitive);
    for (let nIdx = 0; nIdx < needles.length; nIdx += 1) {
      if (folded.includes(needles[nIdx]!.folded)) {
        return true;
      }
    }
  }
  return false;
}

interface CandidateMatchLine {
  blockIdx: number;
  lineIdx: number;
  matchLine: GrepMatchLine;
}

/**
 * Matches all visible text blocks of one entry against `parsed.needles`.
 * Collects the full union of `matchedPatterns` and exact `totalMatchLines`,
 * while capping emitted `lines` at `GREP_MAX_LINES_PER_ENTRY` (2) and preferring
 * distinct OR-alternative coverage in slot 2 when multiple alternatives match.
 */
export function matchBlocksWithGrep(params: {
  blocks: readonly GrepTextBlock[];
  parsed: ParsedGrepPattern;
  context: number;
}): GrepEntryMatchResult | null {
  const { blocks, parsed, context } = params;
  const needles = parsed.needles;
  if (needles.length === 0) return null;

  const entryMatchedSet = new Set<string>();
  let totalMatchLines = 0;
  let slot1: CandidateMatchLine | null = null;
  let slot1Set: Set<string> | null = null;
  let slot2: CandidateMatchLine | null = null;
  let slot2AddsNewPattern = false;

  const buildMatchLine = (
    block: GrepTextBlock,
    lineIdx: number,
    cleanLine: string,
    lineMatched: string[],
    spanStart: number,
    spanEnd: number,
  ): GrepMatchLine => {
    const text = sliceCenteredMatchLine(
      cleanLine,
      spanStart,
      spanEnd,
      GREP_MAX_LINE_CODEPOINTS,
    );
    let contextBefore: string[] | undefined;
    let contextAfter: string[] | undefined;
    if (context > 0 && block.lines.length > 1) {
      const beforeStart = Math.max(0, lineIdx - context);
      if (beforeStart < lineIdx) {
        contextBefore = [];
        for (let i = beforeStart; i < lineIdx; i += 1) {
          contextBefore.push(
            truncateLineCodePoints(
              sanitizeSingleLineControlChars(block.lines[i]!),
              GREP_MAX_LINE_CODEPOINTS,
            ),
          );
        }
      }
      const afterEnd = Math.min(block.lines.length, lineIdx + 1 + context);
      if (lineIdx + 1 < afterEnd) {
        contextAfter = [];
        for (let i = lineIdx + 1; i < afterEnd; i += 1) {
          contextAfter.push(
            truncateLineCodePoints(
              sanitizeSingleLineControlChars(block.lines[i]!),
              GREP_MAX_LINE_CODEPOINTS,
            ),
          );
        }
      }
    }
    return {
      source: block.source,
      ...(block.attachmentId ? { attachmentId: block.attachmentId } : {}),
      ...(block.filename ? { filename: block.filename } : {}),
      ...(block.attachmentPart ? { attachmentPart: block.attachmentPart } : {}),
      line: lineIdx + 1,
      text,
      ...(contextBefore && contextBefore.length > 0 ? { contextBefore } : {}),
      ...(contextAfter && contextAfter.length > 0 ? { contextAfter } : {}),
      matchedPatterns: lineMatched,
    };
  };

  const resolveEarliestMatchSpan = (
    cleanLine: string,
    cleanFold: string,
    matchedNeedles: readonly GrepNeedle[],
  ): { origStart: number; origEnd: number } => {
    const isAsciiLine = !NON_ASCII_RE.test(cleanLine);
    let earliestFoldStart = Number.POSITIVE_INFINITY;
    let earliestNeedle: GrepNeedle | null = null;

    for (let i = 0; i < matchedNeedles.length; i += 1) {
      const needle = matchedNeedles[i]!;
      const fbIdx = cleanFold.indexOf(needle.folded);
      if (fbIdx === -1 || fbIdx >= earliestFoldStart) continue;
      earliestFoldStart = fbIdx;
      earliestNeedle = needle;
    }

    if (!Number.isFinite(earliestFoldStart) || !earliestNeedle) {
      return { origStart: 0, origEnd: Math.min(cleanLine.length, 1) };
    }
    if (isAsciiLine) {
      return {
        origStart: earliestFoldStart,
        origEnd: Math.min(
          cleanLine.length,
          earliestFoldStart + earliestNeedle.folded.length,
        ),
      };
    }
    // Consecutive combining-mark lines (>=2 marks, where canonical reordering can occur)
    // go straight to O(N) exact NFKC offset mapping carrying `earliestFoldStart` so
    // canonical reordering never selects a later occurrence.
    if (MULTI_COMBINING_MARK_RE.test(cleanLine)) {
      const out = linearTimeNfkcFoldSync(
        cleanLine,
        parsed.caseSensitive,
        true,
      );
      return extractFoldSpanFromOffsetTable(
        out,
        earliestFoldStart,
        earliestNeedle.folded.length,
        { origStart: 0, origEnd: Math.min(cleanLine.length, 1) },
      );
    }
    // Non-combining non-ASCII (CJK, ligatures, Hangul Jamo): map via binary search and
    // fall back to exact linear offset mapping if a ligature/Jamo split prevented containment.
    const mapped = mapWholeLineFoldSpanToOrig(
      cleanLine,
      earliestFoldStart,
      earliestNeedle.folded.length,
      parsed.caseSensitive,
    );
    const slice = cleanLine.slice(mapped.origStart, mapped.origEnd);
    if (fastFoldText(slice, parsed.caseSensitive).includes(earliestNeedle.folded)) {
      return mapped;
    }
    const out = linearTimeNfkcFoldSync(cleanLine, parsed.caseSensitive, true);
    return extractFoldSpanFromOffsetTable(
      out,
      earliestFoldStart,
      earliestNeedle.folded.length,
      mapped,
    );
  };

  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const block = blocks[bIdx]!;
    if (block.lines.length === 0) continue;

    for (let lIdx = 0; lIdx < block.lines.length; lIdx += 1) {
      const rawLine = block.lines[lIdx]!;
      if (rawLine.length === 0) continue;

      // Single unified sanitized + folded match detection across every slot (1, 2, 3+).
      // Offset maps are constructed ONLY for lines actually emitted into slot1 or slot2.
      const cleanLine = HAS_LINE_CTRL_OR_TAB_RE.test(rawLine)
        ? sanitizeSingleLineControlChars(rawLine)
        : rawLine;
      const cleanFold = fastFoldText(cleanLine, parsed.caseSensitive);

      const lineMatched: string[] = [];
      const matchedNeedles: GrepNeedle[] = [];
      for (let nIdx = 0; nIdx < needles.length; nIdx += 1) {
        const needle = needles[nIdx]!;
        if (cleanFold.includes(needle.folded)) {
          lineMatched.push(needle.label);
          matchedNeedles.push(needle);
        }
      }

      if (lineMatched.length === 0) continue;
      totalMatchLines += 1;
      for (let i = 0; i < lineMatched.length; i += 1) {
        entryMatchedSet.add(lineMatched[i]!);
      }

      if (slot1 === null) {
        slot1Set = new Set(lineMatched);
        const span = resolveEarliestMatchSpan(
          cleanLine,
          cleanFold,
          matchedNeedles,
        );
        slot1 = {
          blockIdx: bIdx,
          lineIdx: lIdx,
          matchLine: buildMatchLine(
            block,
            lIdx,
            cleanLine,
            lineMatched,
            span.origStart,
            span.origEnd,
          ),
        };
      } else if (slot2 === null) {
        slot2AddsNewPattern = lineMatched.some((p) => !slot1Set!.has(p));
        const span = resolveEarliestMatchSpan(
          cleanLine,
          cleanFold,
          matchedNeedles,
        );
        slot2 = {
          blockIdx: bIdx,
          lineIdx: lIdx,
          matchLine: buildMatchLine(
            block,
            lIdx,
            cleanLine,
            lineMatched,
            span.origStart,
            span.origEnd,
          ),
        };
      } else if (
        !slot2AddsNewPattern &&
        needles.length > 1 &&
        lineMatched.some((p) => !slot1Set!.has(p))
      ) {
        slot2AddsNewPattern = true;
        const span = resolveEarliestMatchSpan(
          cleanLine,
          cleanFold,
          matchedNeedles,
        );
        slot2 = {
          blockIdx: bIdx,
          lineIdx: lIdx,
          matchLine: buildMatchLine(
            block,
            lIdx,
            cleanLine,
            lineMatched,
            span.origStart,
            span.origEnd,
          ),
        };
      }
    }
  }

  if (totalMatchLines === 0 || entryMatchedSet.size === 0) {
    return null;
  }

  // Preserve declared pattern order in `matchedPatterns`
  const matchedPatterns = parsed.patterns.filter((p) => entryMatchedSet.has(p));
  const chosen: CandidateMatchLine[] = [];
  if (slot1) chosen.push(slot1);
  if (slot2) chosen.push(slot2);
  chosen.sort(
    (a, b) => a.blockIdx - b.blockIdx || a.lineIdx - b.lineIdx,
  );

  return {
    matchedPatterns,
    totalMatchLines,
    lines: chosen.slice(0, GREP_MAX_LINES_PER_ENTRY).map((c) => c.matchLine),
  };
}

/**
 * Interruptible async variant of `matchBlocksWithGrep` used by `SeaEngine.grep`.
 * Avoids blocking the serving event loop on single long lines or large combining-mark runs.
 */
export async function matchBlocksWithGrepAsync(params: {
  blocks: readonly GrepTextBlock[];
  parsed: ParsedGrepPattern;
  context: number;
  yieldIfNeeded: () => Promise<void>;
}): Promise<GrepEntryMatchResult | null> {
  const { blocks, parsed, context, yieldIfNeeded } = params;
  const needles = parsed.needles;
  if (needles.length === 0) return null;

  // Fast path: if no line requires interruptible folding and block line count is small,
  // reuse synchronous matcher with zero await overhead on normal entries.
  let needsAsyncPath = false;
  let totalLineCount = 0;
  for (let bIdx = 0; bIdx < blocks.length && !needsAsyncPath; bIdx += 1) {
    const lines = blocks[bIdx]!.lines;
    totalLineCount += lines.length;
    for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
      const ln = lines[lIdx]!;
      if (
        ln.length >= ASYNC_UNICODE_YIELD_CHUNK * 4 ||
        hasLongCombiningRun(ln)
      ) {
        needsAsyncPath = true;
        break;
      }
    }
  }
  if (!needsAsyncPath && totalLineCount < 256) {
    return matchBlocksWithGrep({ blocks, parsed, context });
  }

  const entryMatchedSet = new Set<string>();
  let totalMatchLines = 0;
  let slot1: CandidateMatchLine | null = null;
  let slot1Set: Set<string> | null = null;
  let slot2: CandidateMatchLine | null = null;
  let slot2AddsNewPattern = false;

  const buildMatchLine = (
    block: GrepTextBlock,
    lineIdx: number,
    cleanLine: string,
    lineMatched: string[],
    spanStart: number,
    spanEnd: number,
  ): GrepMatchLine => {
    const text = sliceCenteredMatchLine(
      cleanLine,
      spanStart,
      spanEnd,
      GREP_MAX_LINE_CODEPOINTS,
    );
    let contextBefore: string[] | undefined;
    let contextAfter: string[] | undefined;
    if (context > 0 && block.lines.length > 1) {
      const beforeStart = Math.max(0, lineIdx - context);
      if (beforeStart < lineIdx) {
        contextBefore = [];
        for (let i = beforeStart; i < lineIdx; i += 1) {
          contextBefore.push(
            truncateLineCodePoints(
              sanitizeSingleLineControlChars(block.lines[i]!),
              GREP_MAX_LINE_CODEPOINTS,
            ),
          );
        }
      }
      const afterEnd = Math.min(block.lines.length, lineIdx + 1 + context);
      if (lineIdx + 1 < afterEnd) {
        contextAfter = [];
        for (let i = lineIdx + 1; i < afterEnd; i += 1) {
          contextAfter.push(
            truncateLineCodePoints(
              sanitizeSingleLineControlChars(block.lines[i]!),
              GREP_MAX_LINE_CODEPOINTS,
            ),
          );
        }
      }
    }
    return {
      source: block.source,
      ...(block.attachmentId ? { attachmentId: block.attachmentId } : {}),
      ...(block.filename ? { filename: block.filename } : {}),
      ...(block.attachmentPart ? { attachmentPart: block.attachmentPart } : {}),
      line: lineIdx + 1,
      text,
      ...(contextBefore && contextBefore.length > 0 ? { contextBefore } : {}),
      ...(contextAfter && contextAfter.length > 0 ? { contextAfter } : {}),
      matchedPatterns: lineMatched,
    };
  };

  const resolveEarliestMatchSpanAsync = async (
    cleanLine: string,
    cleanFold: string,
    matchedNeedles: readonly GrepNeedle[],
    precomputedOffsetOut: LinearNfkcFoldOutput | null,
  ): Promise<{ origStart: number; origEnd: number }> => {
    const isAsciiLine = !NON_ASCII_RE.test(cleanLine);
    let earliestFoldStart = Number.POSITIVE_INFINITY;
    let earliestNeedle: GrepNeedle | null = null;

    for (let i = 0; i < matchedNeedles.length; i += 1) {
      const needle = matchedNeedles[i]!;
      const fbIdx = cleanFold.indexOf(needle.folded);
      if (fbIdx === -1 || fbIdx >= earliestFoldStart) continue;
      earliestFoldStart = fbIdx;
      earliestNeedle = needle;
    }

    if (!Number.isFinite(earliestFoldStart) || !earliestNeedle) {
      return { origStart: 0, origEnd: Math.min(cleanLine.length, 1) };
    }
    if (isAsciiLine) {
      return {
        origStart: earliestFoldStart,
        origEnd: Math.min(
          cleanLine.length,
          earliestFoldStart + earliestNeedle.folded.length,
        ),
      };
    }
    if (precomputedOffsetOut) {
      return extractFoldSpanFromOffsetTable(
        precomputedOffsetOut,
        earliestFoldStart,
        earliestNeedle.folded.length,
        { origStart: 0, origEnd: Math.min(cleanLine.length, 1) },
      );
    }
    if (MULTI_COMBINING_MARK_RE.test(cleanLine)) {
      const out = await linearTimeNfkcFoldAsync(
        cleanLine,
        parsed.caseSensitive,
        true,
        yieldIfNeeded,
      );
      return extractFoldSpanFromOffsetTable(
        out,
        earliestFoldStart,
        earliestNeedle.folded.length,
        { origStart: 0, origEnd: Math.min(cleanLine.length, 1) },
      );
    }
    const mapped = mapWholeLineFoldSpanToOrig(
      cleanLine,
      earliestFoldStart,
      earliestNeedle.folded.length,
      parsed.caseSensitive,
    );
    const slice = cleanLine.slice(mapped.origStart, mapped.origEnd);
    if (fastFoldText(slice, parsed.caseSensitive).includes(earliestNeedle.folded)) {
      return mapped;
    }
    const out = await linearTimeNfkcFoldAsync(
      cleanLine,
      parsed.caseSensitive,
      true,
      yieldIfNeeded,
    );
    return extractFoldSpanFromOffsetTable(
      out,
      earliestFoldStart,
      earliestNeedle.folded.length,
      mapped,
    );
  };

  let linesProcessed = 0;
  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const block = blocks[bIdx]!;
    if (block.lines.length === 0) continue;

    for (let lIdx = 0; lIdx < block.lines.length; lIdx += 1) {
      const rawLine = block.lines[lIdx]!;
      if (rawLine.length === 0) continue;

      linesProcessed += 1;
      if (linesProcessed >= 128) {
        linesProcessed = 0;
        await yieldIfNeeded();
      }

      const cleanLine = HAS_LINE_CTRL_OR_TAB_RE.test(rawLine)
        ? sanitizeSingleLineControlChars(rawLine)
        : rawLine;

      const isLongCombining = hasLongCombiningRun(cleanLine);

      let cleanFold: string;
      let precomputedOffsetOut: LinearNfkcFoldOutput | null = null;
      if (isLongCombining) {
        // Compute folded text + offsets in ONE interruptible pass if a slot is still open!
        const needOffsets =
          slot1 === null ||
          slot2 === null ||
          (!slot2AddsNewPattern && needles.length > 1);
        const out = await linearTimeNfkcFoldAsync(
          cleanLine,
          parsed.caseSensitive,
          needOffsets,
          yieldIfNeeded,
        );
        cleanFold = out.folded;
        if (needOffsets) precomputedOffsetOut = out;
      } else {
        cleanFold =
          cleanLine.length >= ASYNC_UNICODE_YIELD_CHUNK * 4
            ? await fastFoldTextAsync(
                cleanLine,
                parsed.caseSensitive,
                yieldIfNeeded,
              )
            : fastFoldText(cleanLine, parsed.caseSensitive);
      }

      const lineMatched: string[] = [];
      const matchedNeedles: GrepNeedle[] = [];
      for (let nIdx = 0; nIdx < needles.length; nIdx += 1) {
        const needle = needles[nIdx]!;
        if (cleanFold.includes(needle.folded)) {
          lineMatched.push(needle.label);
          matchedNeedles.push(needle);
        }
      }

      if (lineMatched.length === 0) continue;
      totalMatchLines += 1;
      for (let i = 0; i < lineMatched.length; i += 1) {
        entryMatchedSet.add(lineMatched[i]!);
      }

      if (slot1 === null) {
        slot1Set = new Set(lineMatched);
        const span = await resolveEarliestMatchSpanAsync(
          cleanLine,
          cleanFold,
          matchedNeedles,
          precomputedOffsetOut,
        );
        slot1 = {
          blockIdx: bIdx,
          lineIdx: lIdx,
          matchLine: buildMatchLine(
            block,
            lIdx,
            cleanLine,
            lineMatched,
            span.origStart,
            span.origEnd,
          ),
        };
      } else if (slot2 === null) {
        slot2AddsNewPattern = lineMatched.some((p) => !slot1Set!.has(p));
        const span = await resolveEarliestMatchSpanAsync(
          cleanLine,
          cleanFold,
          matchedNeedles,
          precomputedOffsetOut,
        );
        slot2 = {
          blockIdx: bIdx,
          lineIdx: lIdx,
          matchLine: buildMatchLine(
            block,
            lIdx,
            cleanLine,
            lineMatched,
            span.origStart,
            span.origEnd,
          ),
        };
      } else if (
        !slot2AddsNewPattern &&
        needles.length > 1 &&
        lineMatched.some((p) => !slot1Set!.has(p))
      ) {
        slot2AddsNewPattern = true;
        const span = await resolveEarliestMatchSpanAsync(
          cleanLine,
          cleanFold,
          matchedNeedles,
          precomputedOffsetOut,
        );
        slot2 = {
          blockIdx: bIdx,
          lineIdx: lIdx,
          matchLine: buildMatchLine(
            block,
            lIdx,
            cleanLine,
            lineMatched,
            span.origStart,
            span.origEnd,
          ),
        };
      }
    }
  }

  if (totalMatchLines === 0 || entryMatchedSet.size === 0) {
    return null;
  }

  const matchedPatterns = parsed.patterns.filter((p) => entryMatchedSet.has(p));
  const chosen: CandidateMatchLine[] = [];
  if (slot1) chosen.push(slot1);
  if (slot2) chosen.push(slot2);
  chosen.sort((a, b) => a.blockIdx - b.blockIdx || a.lineIdx - b.lineIdx);

  return {
    matchedPatterns,
    totalMatchLines,
    lines: chosen.slice(0, GREP_MAX_LINES_PER_ENTRY).map((c) => c.matchLine),
  };
}

/**
 * Dedicated grep ranking table (strictly independent of `record-semantics.ts` `authorityTier`):
 * - Bucket 2 (Conclusions & Rules): rule (6) > decision (5) > finding (4) > proposal/claim/verdict/thing (3)
 * - Bucket 1 (Receipts): receipt (2)
 * - Bucket 0 (Materials): seabed (1)
 */
export function grepKindBucketAndPriority(
  sourceType: "record" | "seabed",
  kind: string,
): { bucket: number; kindPriority: number } {
  if (sourceType === "seabed") {
    return { bucket: 0, kindPriority: 1 };
  }
  if (kind === "receipt") {
    return { bucket: 1, kindPriority: 2 };
  }
  if (isRuleAsset({ kind })) {
    return { bucket: 2, kindPriority: 6 };
  }
  if (kind === "decision") {
    return { bucket: 2, kindPriority: 5 };
  }
  if (kind === "finding") {
    return { bucket: 2, kindPriority: 4 };
  }
  return { bucket: 2, kindPriority: 3 };
}

function compareUtf8ByteOrder(a: string, b: string): number {
  if (a === b) return 0;
  if (!NON_ASCII_RE.test(a) && !NON_ASCII_RE.test(b)) {
    return compareByteOrder(a, b);
  }
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function compareGrepTimeDescIdAsc(
  a: {
    occMs: number | null;
    createdMs: number | null;
    createdAt: string;
    id: string;
  },
  b: {
    occMs: number | null;
    createdMs: number | null;
    createdAt: string;
    id: string;
  },
): number {
  const hasOccA = a.occMs !== null ? 1 : 0;
  const hasOccB = b.occMs !== null ? 1 : 0;
  if (hasOccB !== hasOccA) return hasOccB - hasOccA;
  if (a.occMs !== null && b.occMs !== null && a.occMs !== b.occMs) {
    return b.occMs - a.occMs;
  }
  const hasCreatedA = a.createdMs !== null ? 1 : 0;
  const hasCreatedB = b.createdMs !== null ? 1 : 0;
  if (hasCreatedB !== hasCreatedA) return hasCreatedB - hasCreatedA;
  if (
    a.createdMs !== null &&
    b.createdMs !== null &&
    a.createdMs !== b.createdMs
  ) {
    return b.createdMs - a.createdMs;
  }
  if (a.createdAt !== b.createdAt) {
    return compareUtf8ByteOrder(b.createdAt, a.createdAt);
  }
  return compareUtf8ByteOrder(a.id, b.id);
}

export function compareRankedGrepCandidates(
  a: RankedGrepCandidate,
  b: RankedGrepCandidate,
  sort: GrepSort,
): number {
  if (sort === "relevance") {
    if (b.bucket !== a.bucket) return b.bucket - a.bucket;
    const patDiff =
      b.item.matchedPatterns.length - a.item.matchedPatterns.length;
    if (patDiff !== 0) return patDiff;
    if (b.kindPriority !== a.kindPriority) return b.kindPriority - a.kindPriority;
  }
  return compareGrepTimeDescIdAsc(
    {
      occMs: a.occMs,
      createdMs: a.createdMs,
      createdAt: a.item.createdAt,
      id: a.item.id,
    },
    {
      occMs: b.occMs,
      createdMs: b.createdMs,
      createdAt: b.item.createdAt,
      id: b.item.id,
    },
  );
}

export function toTimeSortMeta(entry: {
  occurredAt: string | null;
  createdAt: string;
}): { occMs: number | null; createdMs: number | null } {
  return {
    occMs: parseStrictSqlCompatibleIsoMs(entry.occurredAt),
    createdMs: parseStrictSqlCompatibleIsoMs(entry.createdAt),
  };
}

export function computeGrepCursorTags(
  input: GrepCursorScopeInput & {
    offset: number;
    scopedRev: string;
    visibleTopologyHash: string;
    allowedEntryIdsHash: string | null;
  },
): { scopeTag: string; revTag: string; binding: string } {
  const scopeCanonical = JSON.stringify({
    v: 1,
    part: "scope",
    mode: "grep",
    offset: input.offset,
    viewerRealmId: input.viewerRealmId,
    policy: input.policy,
    candidateLedgerIds: input.candidateLedgerIds,
    candidateSeabedIds: input.candidateSeabedIds,
    pattern: input.pattern,
    literal: input.literal,
    caseSensitive: input.caseSensitive,
    sort: input.sort,
    in: input.in,
    about: input.about,
    kind: input.kind,
    since: input.since,
    until: input.until,
    history: input.history,
    includeDescendantSeabed: input.includeDescendantSeabed,
    maxScannedEntries: input.maxScannedEntries,
    maxScannedBytes: input.maxScannedBytes,
  });
  const scopeTag = crypto
    .createHash("sha256")
    .update(scopeCanonical)
    .digest("hex")
    .slice(0, 8);
  const revCanonical = JSON.stringify({
    v: 1,
    part: "rev",
    scopedRev: input.scopedRev,
    visibleTopologyHash: input.visibleTopologyHash,
    allowedEntryIdsHash: input.allowedEntryIdsHash,
    scopeTag,
  });
  const revTag = crypto
    .createHash("sha256")
    .update(revCanonical)
    .digest("hex")
    .slice(0, 8);
  return { scopeTag, revTag, binding: `${scopeTag}${revTag}` };
}

export function encodeGrepCursor(offset: number, binding: string): string {
  return `g1:${offset}:${binding}`;
}

export function parseGrepCursorSyntax(
  cursor: string | undefined,
): { offset: number; binding: string } | null {
  if (cursor === undefined || cursor === null || cursor.trim() === "") {
    return null;
  }
  const trimmed = cursor.trim();
  const match = GREP_CURSOR_RE.exec(trimmed);
  if (!match) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid cursor "${cursor}": expected g1:<offset>:<binding> cursor issued by grep`,
      { try: "Restart from page 1 without --cursor" },
    );
  }
  const offset = parseStrictInt("cursor offset", match[1]!, { min: 0 });
  const binding = match[2]!;
  return { offset, binding };
}

export function assertGrepCursorBinding(
  rawCursor: string,
  parsed: { offset: number; binding: string },
  scopeInput: GrepCursorScopeInput,
  revState: {
    scopedRev: string;
    visibleTopologyHash: string;
    allowedEntryIdsHash: string | null;
  },
): void {
  const expected = computeGrepCursorTags({
    ...scopeInput,
    offset: parsed.offset,
    scopedRev: revState.scopedRev,
    visibleTopologyHash: revState.visibleTopologyHash,
    allowedEntryIdsHash: revState.allowedEntryIdsHash,
  });
  if (parsed.binding.slice(0, 8) !== expected.scopeTag) {
    throw new MindError(
      "CONFLICT",
      `Cursor "${rawCursor}" does not match the current grep pattern, filter, offset, or viewer scope`,
      {
        reason: "cursor_scope_mismatch",
        try: "Restart from page 1 without --cursor when changing pattern, filters, or scope",
      },
    );
  }
  if (parsed.binding.slice(8, 16) !== expected.revTag) {
    throw new MindError(
      "CONFLICT",
      `Cursor "${rawCursor}" is stale because the underlying index or visibility changed`,
      {
        reason: "cursor_stale",
        try: "Restart from page 1 without --cursor",
      },
    );
  }
}

export function formatGrepMessage(params: {
  totalMatched: number;
  scannedEntries: number;
  scanComplete: boolean;
  includeHistory?: boolean;
  scanCapReached?: boolean;
  malformedPayloadCount?: number;
}): string {
  const { totalMatched, scannedEntries, scanComplete } = params;
  const includeHistory = Boolean(params.includeHistory);
  const malformedPayloadCount = params.malformedPayloadCount ?? 0;
  const scanCapReached =
    params.scanCapReached ?? (!scanComplete && malformedPayloadCount === 0);

  if (totalMatched === 0) {
    if (scanComplete) {
      return `No literal matches across ${scannedEntries} ${includeHistory ? "active+historical" : "active"} visible entries + indexed text (complete for ${includeHistory ? "visible text; unindexed attachments not scanned" : "active visible text; history & unindexed attachments not scanned"} — literal terms only; try synonyms${includeHistory ? "" : ", --history"}, or meru-mind search).`;
    }
    if (malformedPayloadCount > 0 && !scanCapReached) {
      return `No literal matches across ${scannedEntries} visible entries (scan incomplete: ${malformedPayloadCount} record(s) had malformed stored payload JSON and could not be scanned cleanly).`;
    }
    if (malformedPayloadCount > 0 && scanCapReached) {
      return `No literal matches within scan cap (${scannedEntries} visible entries scanned; scan incomplete: scan cap reached and ${malformedPayloadCount} record(s) had malformed stored payload JSON — narrow with --in, --about, or --kind).`;
    }
    return `No literal matches within scan cap (${scannedEntries} visible entries scanned; scan incomplete — narrow with --in, --about, or --kind, or try meru-mind search).`;
  }
  if (scanComplete) {
    return `Matched ${totalMatched} entries (${scannedEntries} ${includeHistory ? "active+historical" : "active"} visible entries + indexed text scanned, complete; ${includeHistory ? "unindexed attachments not scanned" : "history & unindexed attachments not scanned"}).`;
  }
  if (malformedPayloadCount > 0 && !scanCapReached) {
    return `Matched at least ${totalMatched} entries (${scannedEntries} visible entries scanned; scan incomplete: ${malformedPayloadCount} record(s) had malformed stored payload JSON).`;
  }
  if (malformedPayloadCount > 0 && scanCapReached) {
    return `Matched at least ${totalMatched} entries (${scannedEntries} visible entries scanned; scan incomplete: scan cap reached and ${malformedPayloadCount} record(s) had malformed stored payload JSON — narrow with --in, --about, or --kind).`;
  }
  return `Matched at least ${totalMatched} entries (${scannedEntries} visible entries scanned; scan cap reached — narrow with --in, --about, or --kind).`;
}
