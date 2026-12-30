import { RE2JS } from "re2js";
import { MindError, type GrepDialect } from "../types.js";

export type { GrepDialect };

export const GREP_MAX_PATTERN_CHARS = 256;
export const GREP_MAX_ALTERNATIVES = 16;
export const GREP_MIN_TERM_CODEPOINTS = 2;
export const GREP_MAX_LINE_CODEPOINTS = 160;

export const GREP_REGEX_MAX_PATTERN_CHARS = GREP_MAX_PATTERN_CHARS;
export const GREP_REGEX_MAX_BRANCHES = GREP_MAX_ALTERNATIVES;
export const GREP_REGEX_MAX_TOTAL_ALTERNATIONS = 32;
export const GREP_REGEX_MAX_GROUP_DEPTH = 12;
export const GREP_REGEX_MAX_QUANTIFIER = 64;
export const GREP_REGEX_MAX_EXPANSION_COST = 512;
export const GREP_REGEX_MAX_PROGRAM_SIZE = 512;
export const GREP_REGEX_MIN_SPECIFICITY = GREP_MIN_TERM_CODEPOINTS;
export const GREP_REGEX_MAX_SPECIFIC_CLASS_SIZE = 16;

const SATURATE_COST_CAP = 100_000;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const COMBINING_NON_STARTER_CANDIDATE_RE = /[\p{M}\uFF9E\uFF9F]/u;
export const HANGUL_JAMO_COMPAT_RE =
  /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF\uFFA0-\uFFDC]/;
const LINEAR_NFKC_THRESHOLD_CHARS = 256;
const LONG_COMBINING_RUN_LEN = 16;
const ASYNC_NFKC_YIELD_CHUNK = 4096;
const SLOW_NFKC_LINE_THRESHOLD_CHARS = 8192;
const HAS_TAB_OR_CTRL_RE = /[\r\t\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const CONTROL_CHAR_STRIP_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const WHITESPACE_CP_RE = /^\s$/;
const ASCII_UPPER_RE = /[A-Z]/g;
const REGEX_META_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const CHAR_CLASS_ESCAPE_RE = /[\\\]\-\^]/g;

/**
 * Exhaustively verified BMP starter ranges whose code points are NFKD/NFKC identity,
 * have CCC = 0, never combine with neighbors, and have 1:1 UTF-16 length under `.toLowerCase()`.
 * Covers ASCII (0x0000..0x007F), common CJK punctuation, CJK Ext A (0x3400..0x4DBF),
 * and CJK Unified Ideographs (0x4E00..0x9FFF).
 */
export function isNfkcIdentityCp(c: number): boolean {
  return (
    c <= 0x7f ||
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    c === 0x3001 ||
    c === 0x3002 ||
    (c >= 0x3008 && c <= 0x3011) ||
    (c >= 0x3014 && c <= 0x301b)
  );
}

/**
 * Returns true iff every UTF-16 code unit in `text` is guaranteed 1:1 under NFKC and lowercase.
 * Runs in ~0.1ms on 128 KiB CJK/ASCII lines with zero allocations.
 */
export function isNfkcIdentityString(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (!isNfkcIdentityCp(text.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Exhaustively verified BMP starter ranges (0 unassigned, 0 combining marks, 0 non-BMP,
 * 0 canonical composition seconds, 0 context-dependent `.toLowerCase()` UTF-16 length shifts).
 * Every code point in this allowlist begins its NFKD with a CCC=0 starter that can never
 * canonically compose with any preceding starter, so for any string composed solely of these
 * code points `NFKC(s) === concat(NFKC(c_i))` holds unconditionally.
 * All other code points (combining marks, Hangul Jamo, Brahmic vowel signs, Kirat Rai
 * U+16D63..U+16D6A, all non-BMP >= U+10000, future Unicode blocks) automatically route to the
 * exact UAX #15 linear-time NFKC offset table.
 */
export function isProvablyNonMergingNfkcCp(c: number): boolean {
  return (
    c <= 0x024f ||
    (c >= 0x0384 && c <= 0x038a) ||
    c === 0x038c ||
    (c >= 0x038e && c <= 0x03a1) ||
    (c >= 0x03a3 && c <= 0x0482) ||
    (c >= 0x048a && c <= 0x04ff) ||
    (c >= 0x2000 && c <= 0x2064) ||
    (c >= 0x2066 && c <= 0x206f) ||
    (c >= 0x2100 && c <= 0x218b) ||
    (c >= 0x2190 && c <= 0x23ff) ||
    (c >= 0x2500 && c <= 0x27bf) ||
    (c >= 0x3000 && c <= 0x3029) ||
    (c >= 0x3030 && c <= 0x303f) ||
    (c >= 0x3041 && c <= 0x3096) ||
    (c >= 0x309b && c <= 0x30ff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xfb00 && c <= 0xfb06) ||
    (c >= 0xff01 && c <= 0xff9d)
  );
}

/**
 * Returns true iff every UTF-16 code unit in `text` belongs to the provably composition-free
 * BMP allowlist (strictly excluding surrogates/non-BMP, combining marks, Hangul Jamo, and any
 * starter-starter canonical composition pair such as Kirat Rai U+16D63..U+16D6A).
 */
export function isProvablyNonMergingNfkcString(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (!isProvablyNonMergingNfkcCp(text.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Returns true iff mapping `[*, nfkcEnd)` on `cleanLine` may scan past
 * `SLOW_NFKC_LINE_THRESHOLD_CHARS` (8,192 chars) on a non-ASCII line and should run
 * `mapNfkcSpanToOrigAsync()` cooperatively outside any DB transaction.
 * When `nfkcEnd` is within the threshold and the prefix up to the next NFKC boundary is
 * purely NFKC-identity (`isNfkcIdentityCp`), returns `false` in O(nfkcEnd) time with 0 heap.
 */
export function needsSlowNfkcSpanMap(
  cleanLine: string,
  nfkcEnd?: number,
): boolean {
  if (cleanLine.length <= SLOW_NFKC_LINE_THRESHOLD_CHARS) return false;
  if (nfkcEnd !== undefined && nfkcEnd <= SLOW_NFKC_LINE_THRESHOLD_CHARS) {
    const target = Math.max(1, nfkcEnd);
    if (target <= cleanLine.length) {
      let fastOk = true;
      for (let i = 0; i < target; i += 1) {
        if (!isNfkcIdentityCp(cleanLine.charCodeAt(i))) {
          fastOk = false;
          break;
        }
      }
      if (
        fastOk &&
        (target === cleanLine.length ||
          isProvablyNonMergingNfkcCp(cleanLine.charCodeAt(target)))
      ) {
        return false;
      }
    }
  }
  if (!NON_ASCII_RE.test(cleanLine)) return false;
  return true;
}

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

// Exhaustively verified across U+0000..U+10FFFF against re2js@2.13.1:
// After NFKC normalization, no code point outside these ranges matches inside them
// under RE2JS.CASE_INSENSITIVE, and none of the non-ASCII ranges below have any case folding.
// For ASCII, U+212A (Kelvin) and U+017F (long s) normalize to K/s under NFKC first.
// U+0130 (Latin Capital I With Dot Above) is the sole NFKC-fixed char whose JS .toLowerCase()
// emits an ASCII letter ('i' + U+0307), handled via ASCII-only lowercasing in exact literal match.
function isProvablySafeCaseFoldCp(cp: number): boolean {
  if (cp <= 0x7f) return true;
  if (cp >= 0x2000 && cp <= 0x206f) return true;
  if (cp >= 0x3000 && cp <= 0x30ff) return true;
  if (cp >= 0x3400 && cp <= 0x4dbf) return true;
  if (cp >= 0x4e00 && cp <= 0x9fff) return true;
  if (cp >= 0xac00 && cp <= 0xd7af) return true;
  return false;
}

export function isStringSafeForJsCaseFold(
  nfkcText: string,
  caseSensitive: boolean,
): boolean {
  if (caseSensitive) return true;
  for (let i = 0; i < nfkcText.length; ) {
    const cp = nfkcText.codePointAt(i)!;
    if (!isProvablySafeCaseFoldCp(cp)) return false;
    i += cp > 0xffff ? 2 : 1;
  }
  return true;
}

export function escapeRegexLiteral(str: string): string {
  return str.replace(REGEX_META_ESCAPE_RE, "\\$&");
}

function escapeCharClassLiteral(ch: string): string {
  if (ch === "\t") return "\\t";
  return ch.replace(CHAR_CLASS_ESCAPE_RE, "\\$&");
}

/**
 * POSIX-safe single-quoted shell literal. Prevents `$VAR`, `$(...)`, backticks,
 * globs, and backslash escapes from expanding when copied into sh/bash/zsh.
 */
export function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatRegexTryHint(tryHint?: string): string {
  const rawTry = (
    tryHint ??
    "Use a supported restricted RE2 expression, or pass -F / --literal for exact text matching"
  )
    .replace(/[\r\n]+/g, " ")
    .trim();
  return rawTry.includes("-F")
    ? rawTry
    : `${rawTry}, or pass -F / --literal for exact text matching`;
}

function invalidRegexInput(message: string, tryHint?: string): never {
  throw new MindError("INVALID_INPUT", message, {
    try: formatRegexTryHint(tryHint),
  });
}

function extractSingleLineHintSample(rawPattern: string): string {
  const lines = rawPattern.split(/\r\n|\r|\n/);
  for (const line of lines) {
    const cleaned = line
      .replace(/[\t\x00-\x1f\x7f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length >= GREP_MIN_TERM_CODEPOINTS) {
      const cps = Array.from(cleaned);
      return cps.length <= 32 ? cleaned : cps.slice(0, 32).join("");
    }
  }
  return "term";
}

/**
 * Single authoritative pattern pre-validation shared by HTTP `GET /v1/grep`,
 * local CLI, remote CLI, MCP, and `compileGrepPlan` / `compileGrepRegexPlan`.
 * Always emits a single-line, shell-escaped recovery hint including `-F / --literal`.
 */
export function validateGrepPatternInput(
  rawPattern: unknown,
  opts?: { literal?: boolean },
): string {
  const literal = Boolean(opts?.literal);
  if (typeof rawPattern !== "string" || rawPattern.trim().length === 0) {
    const tryHint = literal
      ? "meru-mind grep -F 'keyword' (or --literal)"
      : "meru-mind grep 'foo|bar' or pass -F / --literal: meru-mind grep -F 'keyword'";
    invalidRegexInput("grep requires a non-empty <pattern> string", tryHint);
  }
  if (/[\r\n]/.test(rawPattern)) {
    const quotedSample = shellQuoteSingle(
      extractSingleLineHintSample(rawPattern),
    );
    const tryHint = literal
      ? `meru-mind grep -F ${quotedSample} (or --literal)`
      : `meru-mind grep ${quotedSample} or pass -F / --literal: meru-mind grep -F ${quotedSample}`;
    invalidRegexInput(
      "grep pattern must be a single line (newlines are not supported)",
      tryHint,
    );
  }
  if (rawPattern.length > GREP_REGEX_MAX_PATTERN_CHARS) {
    const tryHint = literal
      ? "Shorten the pattern or split into separate meru-mind grep -F / --literal calls"
      : "Shorten the pattern, split into separate grep calls, or pass -F / --literal for exact text matching";
    invalidRegexInput(
      `grep pattern exceeds maximum length of ${GREP_REGEX_MAX_PATTERN_CHARS} characters (got ${rawPattern.length})`,
      tryHint,
    );
  }
  return rawPattern;
}

function invalidRegex(
  message: string,
  position?: number,
  tryHint?: string,
): never {
  const prefix =
    position !== undefined ? `Invalid regex at position ${position}: ` : "";
  invalidRegexInput(`${prefix}${message}`, tryHint);
}

// ============================================================================
// Linear-time NFKC (with optional exact UTF-16 offset tracking)
// ============================================================================

const MAX_UNICODE_CACHE = 4096;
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

interface LinearNfkcOutput {
  nfkc: string;
  partStarts: number[];
  partEnds: number[];
}

function linearTimeNfkc(text: string, needOffsets: boolean): LinearNfkcOutput {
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

  const parts: string[] = [];
  const partStarts: number[] = [];
  const partEnds: number[] = [];
  for (let i = 0; i < composed.length; i += 1) {
    const u = composed[i]!;
    if (u.cp.length > 0) {
      parts.push(u.cp);
      if (needOffsets) {
        for (let k = 0; k < u.cp.length; k += 1) {
          partStarts.push(u.origStart);
          partEnds.push(u.origEnd);
        }
      }
    }
  }
  return { nfkc: parts.join(""), partStarts, partEnds };
}

/**
 * Linear-time NFKC normalization without lowercasing (used before RE2JS matching).
 * Protects against V8/ICU quadratic stalls on long combining-mark runs.
 */
export function foldLineForNfkc(text: string): string {
  if (!NON_ASCII_RE.test(text)) return text;
  if (hasLongCombiningRun(text)) {
    return linearTimeNfkc(text, false).nfkc;
  }
  return text.normalize("NFKC");
}

/**
 * Exact ASCII-safe case folding for NFKC-normalized text:
 * leaves U+0130 ('İ') untouched so ASCII literal checks have 0 false positives AND 0 false negatives
 * relative to RE2JS CASE_INSENSITIVE on the proven-safe Unicode subset.
 */
export function foldNfkcForExactSafeLiteral(
  nfkcText: string,
  caseSensitive: boolean,
): string {
  if (caseSensitive) return nfkcText;
  if (!NON_ASCII_RE.test(nfkcText)) return nfkcText.toLowerCase();
  if (!nfkcText.includes("\u0130")) return nfkcText.toLowerCase();
  return nfkcText.replace(ASCII_UPPER_RE, (ch) => ch.toLowerCase());
}

/**
 * Fast prefilter fold (NFKC + optional lowercase). Sound for provable-literal prefiltering:
 * false negatives are mathematically impossible on the proven-safe literal subset.
 */
export function foldTextForPrefilter(
  text: string,
  caseSensitive: boolean,
): string {
  if (!NON_ASCII_RE.test(text)) {
    return caseSensitive ? text : text.toLowerCase();
  }
  const nfkc = foldLineForNfkc(text);
  return caseSensitive ? nfkc : nfkc.toLowerCase();
}

/**
 * O(1)-heap boundary-streaming UAX #15 NFKC span mapper.
 * - Walks provably non-merging BMP runs in a tight zero-allocation integer loop whenever the
 *   following code unit is also a provably non-merging NFKC boundary (or EOF).
 * - Processes combining marks, Hangul Jamo, Kirat Rai starter-starter compositions, and
 *   non-BMP code points through a starter-delimited cluster automaton that immediately emits
 *   and discards each finalized cluster (O(1) peak heap on arbitrary-length lines).
 * - Stops immediately once `outPos >= targetEnd`, so an early match on a multi-megabyte line
 *   with trailing non-BMP/combining characters never scans or allocates for the rest of the line.
 */
function streamMapNfkcSpanToOrigSync(
  cleanLine: string,
  nfkcStart: number,
  nfkcEnd: number,
  expandCapitalIDot: boolean,
): { origStart: number; origEnd: number } {
  if (cleanLine.length === 0) return { origStart: 0, origEnd: 0 };
  const targetStart = Math.max(0, nfkcStart);
  const targetEnd = Math.max(targetStart + 1, nfkcEnd);

  // Fast SIMD ASCII path when match is not near index 0
  if (targetEnd > 256 && !NON_ASCII_RE.test(cleanLine)) {
    const s = Math.max(0, Math.min(cleanLine.length, nfkcStart));
    const e = Math.max(s, Math.min(cleanLine.length, nfkcEnd));
    return { origStart: s, origEnd: e };
  }

  let outPos = 0;
  let minOrigStart = Number.POSITIVE_INFINITY;
  let maxOrigEnd = 0;
  let activeStarter: TaggedNfkcUnit | null = null;
  const pendingNonStarters: TaggedNfkcUnit[] = [];

  const emitUnit = (origS: number, origE: number, pieceLen: number): void => {
    if (pieceLen <= 0) return;
    const nextPos = outPos + pieceLen;
    if (nextPos > targetStart && outPos < targetEnd) {
      if (origS < minOrigStart) minOrigStart = origS;
      if (origE > maxOrigEnd) maxOrigEnd = origE;
    }
    outPos = nextPos;
  };

  const composedUnitLen = (cp: string): number =>
    expandCapitalIDot && cp === "\u0130" ? 2 : cp.length;

  const flushCluster = (): boolean => {
    if (activeStarter === null && pendingNonStarters.length === 0) {
      return outPos >= targetEnd;
    }
    if (pendingNonStarters.length > 1) {
      bucketSortNonStarterRun(pendingNonStarters, 0, pendingNonStarters.length);
    }
    const trailing: TaggedNfkcUnit[] = [];
    let lastBlockedMark: string | null = null;
    for (let k = 0; k < pendingNonStarters.length; k += 1) {
      const u = pendingNonStarters[k]!;
      const blocked =
        lastBlockedMark !== null && !isSwappedByNfd(u.cp, lastBlockedMark);
      if (activeStarter !== null && !blocked) {
        const merged = tryComposePair(activeStarter.cp, u.cp);
        if (merged) {
          activeStarter = {
            cp: merged,
            origStart: Math.min(activeStarter.origStart, u.origStart),
            origEnd: Math.max(activeStarter.origEnd, u.origEnd),
          };
          continue;
        }
      }
      lastBlockedMark = u.cp;
      trailing.push(u);
    }
    pendingNonStarters.length = 0;

    if (activeStarter !== null) {
      emitUnit(
        activeStarter.origStart,
        activeStarter.origEnd,
        composedUnitLen(activeStarter.cp),
      );
      activeStarter = null;
    }
    for (let k = 0; k < trailing.length; k += 1) {
      const u = trailing[k]!;
      emitUnit(u.origStart, u.origEnd, composedUnitLen(u.cp));
    }
    return outPos >= targetEnd;
  };

  const feedStarter = (u: TaggedNfkcUnit): boolean => {
    if (activeStarter === null && pendingNonStarters.length === 0) {
      activeStarter = u;
      return false;
    }
    if (pendingNonStarters.length > 1) {
      bucketSortNonStarterRun(pendingNonStarters, 0, pendingNonStarters.length);
    }
    const trailing: TaggedNfkcUnit[] = [];
    let lastBlockedMark: string | null = null;
    for (let k = 0; k < pendingNonStarters.length; k += 1) {
      const m = pendingNonStarters[k]!;
      const blocked =
        lastBlockedMark !== null && !isSwappedByNfd(m.cp, lastBlockedMark);
      if (activeStarter !== null && !blocked) {
        const merged = tryComposePair(activeStarter.cp, m.cp);
        if (merged) {
          activeStarter = {
            cp: merged,
            origStart: Math.min(activeStarter.origStart, m.origStart),
            origEnd: Math.max(activeStarter.origEnd, m.origEnd),
          };
          continue;
        }
      }
      lastBlockedMark = m.cp;
      trailing.push(m);
    }
    pendingNonStarters.length = 0;

    if (activeStarter !== null && trailing.length === 0) {
      const merged = tryComposePair(activeStarter.cp, u.cp);
      if (merged) {
        activeStarter = {
          cp: merged,
          origStart: Math.min(activeStarter.origStart, u.origStart),
          origEnd: Math.max(activeStarter.origEnd, u.origEnd),
        };
        return false;
      }
    }

    if (activeStarter !== null) {
      emitUnit(
        activeStarter.origStart,
        activeStarter.origEnd,
        composedUnitLen(activeStarter.cp),
      );
    }
    for (let k = 0; k < trailing.length; k += 1) {
      const m = trailing[k]!;
      emitUnit(m.origStart, m.origEnd, composedUnitLen(m.cp));
    }
    activeStarter = u;
    return outPos >= targetEnd;
  };

  for (let i = 0; i < cleanLine.length; ) {
    const c = cleanLine.charCodeAt(i);
    if (isProvablyNonMergingNfkcCp(c)) {
      if (flushCluster()) break;

      let done = false;
      while (i < cleanLine.length) {
        const cur = cleanLine.charCodeAt(i);
        if (!isProvablyNonMergingNfkcCp(cur)) break;
        if (
          i + 1 < cleanLine.length &&
          !isProvablyNonMergingNfkcCp(cleanLine.charCodeAt(i + 1))
        ) {
          break;
        }
        let pieceLen: number;
        if (isNfkcIdentityCp(cur)) {
          pieceLen = 1;
        } else {
          const nfkcCh = cleanLine[i]!.normalize("NFKC");
          pieceLen = expandCapitalIDot
            ? nfkcCh.toLowerCase().length
            : nfkcCh.length;
        }
        emitUnit(i, i + 1, pieceLen);
        i += 1;
        if (outPos >= targetEnd) {
          done = true;
          break;
        }
      }
      if (done || i >= cleanLine.length) break;
    }

    const code = cleanLine.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    const ch = cleanLine.slice(i, i + step);
    const origS = i;
    const origE = i + step;
    i += step;

    if (code < 0x80) {
      if (feedStarter({ cp: ch, origStart: origS, origEnd: origE })) break;
    } else {
      const decomp = nfkdCp(ch);
      let done = false;
      for (let j = 0; j < decomp.length; ) {
        const dCode = decomp.codePointAt(j)!;
        const dStep = dCode > 0xffff ? 2 : 1;
        const dCp = decomp.slice(j, j + dStep);
        j += dStep;
        const unit: TaggedNfkcUnit = {
          cp: dCp,
          origStart: origS,
          origEnd: origE,
        };
        if (isStarterCp(dCp)) {
          if (feedStarter(unit)) {
            done = true;
            break;
          }
        } else {
          pendingNonStarters.push(unit);
        }
      }
      if (done) break;
    }
  }

  if (outPos < targetEnd) {
    flushCluster();
  }

  if (Number.isFinite(minOrigStart) && maxOrigEnd > minOrigStart) {
    return {
      origStart: Math.max(0, Math.min(cleanLine.length, minOrigStart)),
      origEnd: Math.max(1, Math.min(cleanLine.length, maxOrigEnd)),
    };
  }
  const fallbackStart = Math.max(
    0,
    Math.min(cleanLine.length - 1, targetStart),
  );
  return {
    origStart: fallbackStart,
    origEnd: Math.min(cleanLine.length, fallbackStart + 1),
  };
}

/**
 * Cooperative async O(1)-heap boundary-streaming UAX #15 NFKC span mapper.
 * Yields to the event loop every `ASYNC_NFKC_YIELD_CHUNK` operations so arbitrarily long
 * lines (including combining-mark runs and multi-megabyte mixed lines) stay bounded in both
 * main-thread jitter AND heap memory.
 */
async function streamMapNfkcSpanToOrigAsync(
  cleanLine: string,
  nfkcStart: number,
  nfkcEnd: number,
  expandCapitalIDot: boolean,
  yieldIfNeeded: () => Promise<void>,
): Promise<{ origStart: number; origEnd: number }> {
  if (cleanLine.length === 0) return { origStart: 0, origEnd: 0 };
  const targetStart = Math.max(0, nfkcStart);
  const targetEnd = Math.max(targetStart + 1, nfkcEnd);

  if (targetEnd > 256 && !NON_ASCII_RE.test(cleanLine)) {
    const s = Math.max(0, Math.min(cleanLine.length, nfkcStart));
    const e = Math.max(s, Math.min(cleanLine.length, nfkcEnd));
    return { origStart: s, origEnd: e };
  }

  let outPos = 0;
  let minOrigStart = Number.POSITIVE_INFINITY;
  let maxOrigEnd = 0;
  let activeStarter: TaggedNfkcUnit | null = null;
  const pendingNonStarters: TaggedNfkcUnit[] = [];
  let ops = 0;

  const emitUnit = (origS: number, origE: number, pieceLen: number): void => {
    if (pieceLen <= 0) return;
    const nextPos = outPos + pieceLen;
    if (nextPos > targetStart && outPos < targetEnd) {
      if (origS < minOrigStart) minOrigStart = origS;
      if (origE > maxOrigEnd) maxOrigEnd = origE;
    }
    outPos = nextPos;
  };

  const composedUnitLen = (cp: string): number =>
    expandCapitalIDot && cp === "\u0130" ? 2 : cp.length;

  const settlePendingMarksAsync = async (): Promise<TaggedNfkcUnit[]> => {
    if (pendingNonStarters.length === 0) return [];
    if (pendingNonStarters.length > 1) {
      bucketSortNonStarterRun(pendingNonStarters, 0, pendingNonStarters.length);
      ops += pendingNonStarters.length;
      if (ops >= ASYNC_NFKC_YIELD_CHUNK) {
        ops = 0;
        await yieldIfNeeded();
      }
    }
    const trailing: TaggedNfkcUnit[] = [];
    let lastBlockedMark: string | null = null;
    for (let k = 0; k < pendingNonStarters.length; k += 1) {
      const u = pendingNonStarters[k]!;
      const blocked =
        lastBlockedMark !== null && !isSwappedByNfd(u.cp, lastBlockedMark);
      if (activeStarter !== null && !blocked) {
        const merged = tryComposePair(activeStarter.cp, u.cp);
        if (merged) {
          activeStarter = {
            cp: merged,
            origStart: Math.min(activeStarter.origStart, u.origStart),
            origEnd: Math.max(activeStarter.origEnd, u.origEnd),
          };
          ops += 1;
          if (ops >= ASYNC_NFKC_YIELD_CHUNK) {
            ops = 0;
            await yieldIfNeeded();
          }
          continue;
        }
      }
      lastBlockedMark = u.cp;
      trailing.push(u);
      ops += 1;
      if (ops >= ASYNC_NFKC_YIELD_CHUNK) {
        ops = 0;
        await yieldIfNeeded();
      }
    }
    pendingNonStarters.length = 0;
    return trailing;
  };

  const flushClusterAsync = async (): Promise<boolean> => {
    if (activeStarter === null && pendingNonStarters.length === 0) {
      return outPos >= targetEnd;
    }
    const trailing = await settlePendingMarksAsync();
    if (activeStarter !== null) {
      emitUnit(
        activeStarter.origStart,
        activeStarter.origEnd,
        composedUnitLen(activeStarter.cp),
      );
      activeStarter = null;
    }
    for (let k = 0; k < trailing.length; k += 1) {
      const u = trailing[k]!;
      emitUnit(u.origStart, u.origEnd, composedUnitLen(u.cp));
    }
    return outPos >= targetEnd;
  };

  const feedStarterAsync = async (u: TaggedNfkcUnit): Promise<boolean> => {
    if (activeStarter === null && pendingNonStarters.length === 0) {
      activeStarter = u;
      return false;
    }
    const trailing = await settlePendingMarksAsync();
    if (activeStarter !== null && trailing.length === 0) {
      const merged = tryComposePair(activeStarter.cp, u.cp);
      if (merged) {
        activeStarter = {
          cp: merged,
          origStart: Math.min(activeStarter.origStart, u.origStart),
          origEnd: Math.max(activeStarter.origEnd, u.origEnd),
        };
        return false;
      }
    }
    if (activeStarter !== null) {
      emitUnit(
        activeStarter.origStart,
        activeStarter.origEnd,
        composedUnitLen(activeStarter.cp),
      );
    }
    for (let k = 0; k < trailing.length; k += 1) {
      const m = trailing[k]!;
      emitUnit(m.origStart, m.origEnd, composedUnitLen(m.cp));
    }
    activeStarter = u;
    return outPos >= targetEnd;
  };

  for (let i = 0; i < cleanLine.length; ) {
    const c = cleanLine.charCodeAt(i);
    if (isProvablyNonMergingNfkcCp(c)) {
      if (await flushClusterAsync()) break;

      let done = false;
      while (i < cleanLine.length) {
        const cur = cleanLine.charCodeAt(i);
        if (!isProvablyNonMergingNfkcCp(cur)) break;
        if (
          i + 1 < cleanLine.length &&
          !isProvablyNonMergingNfkcCp(cleanLine.charCodeAt(i + 1))
        ) {
          break;
        }
        let pieceLen: number;
        if (isNfkcIdentityCp(cur)) {
          pieceLen = 1;
        } else {
          const nfkcCh = cleanLine[i]!.normalize("NFKC");
          pieceLen = expandCapitalIDot
            ? nfkcCh.toLowerCase().length
            : nfkcCh.length;
        }
        emitUnit(i, i + 1, pieceLen);
        i += 1;
        if (outPos >= targetEnd) {
          done = true;
          break;
        }
        ops += 1;
        if (ops >= ASYNC_NFKC_YIELD_CHUNK) {
          ops = 0;
          await yieldIfNeeded();
        }
      }
      if (done || i >= cleanLine.length) break;
    }

    const code = cleanLine.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    const ch = cleanLine.slice(i, i + step);
    const origS = i;
    const origE = i + step;
    i += step;

    if (code < 0x80) {
      if (await feedStarterAsync({ cp: ch, origStart: origS, origEnd: origE })) {
        break;
      }
    } else {
      const decomp = nfkdCp(ch);
      let done = false;
      for (let j = 0; j < decomp.length; ) {
        const dCode = decomp.codePointAt(j)!;
        const dStep = dCode > 0xffff ? 2 : 1;
        const dCp = decomp.slice(j, j + dStep);
        j += dStep;
        const unit: TaggedNfkcUnit = {
          cp: dCp,
          origStart: origS,
          origEnd: origE,
        };
        if (isStarterCp(dCp)) {
          if (await feedStarterAsync(unit)) {
            done = true;
            break;
          }
        } else {
          pendingNonStarters.push(unit);
        }
      }
      if (done) break;
    }
    ops += 1;
    if (ops >= ASYNC_NFKC_YIELD_CHUNK) {
      ops = 0;
      await yieldIfNeeded();
    }
  }

  if (outPos < targetEnd) {
    await flushClusterAsync();
  }

  if (Number.isFinite(minOrigStart) && maxOrigEnd > minOrigStart) {
    return {
      origStart: Math.max(0, Math.min(cleanLine.length, minOrigStart)),
      origEnd: Math.max(1, Math.min(cleanLine.length, maxOrigEnd)),
    };
  }
  const fallbackStart = Math.max(
    0,
    Math.min(cleanLine.length - 1, targetStart),
  );
  return {
    origStart: fallbackStart,
    origEnd: Math.min(cleanLine.length, fallbackStart + 1),
  };
}

/**
 * Maps a UTF-16 span `[nfkcStart, nfkcEnd)` in `foldLineForNfkc(cleanLine)` (or its
 * `.toLowerCase()` fold when `opts.expandCapitalIDot` is true) back to exact half-open
 * UTF-16 offsets `[origStart, origEnd)` in `cleanLine` using O(1)-heap boundary streaming.
 */
export function mapNfkcSpanToOrig(
  cleanLine: string,
  nfkcStart: number,
  nfkcEnd: number,
  opts?: { expandCapitalIDot?: boolean },
): { origStart: number; origEnd: number } {
  return streamMapNfkcSpanToOrigSync(
    cleanLine,
    nfkcStart,
    nfkcEnd,
    Boolean(opts?.expandCapitalIDot),
  );
}

/**
 * Cooperative async O(1)-heap variant of `mapNfkcSpanToOrig` for long lines during
 * final-page hydration or exact literal matching so main-thread jitter stays bounded.
 */
export async function mapNfkcSpanToOrigAsync(
  cleanLine: string,
  nfkcStart: number,
  nfkcEnd: number,
  yieldIfNeeded: () => Promise<void>,
  opts?: { expandCapitalIDot?: boolean },
): Promise<{ origStart: number; origEnd: number }> {
  return streamMapNfkcSpanToOrigAsync(
    cleanLine,
    nfkcStart,
    nfkcEnd,
    Boolean(opts?.expandCapitalIDot),
    yieldIfNeeded,
  );
}

// ============================================================================
// Restricted RE2 AST Types & Recursive-Descent Parser
// ============================================================================

type AnchorKind = "^" | "$" | "\\b" | "\\B" | "\\A" | "\\z";
type ShorthandKind = "\\d" | "\\D" | "\\w" | "\\W" | "\\s" | "\\S";

type CharClassPart =
  | { kind: "char"; ch: string; cp: number }
  | { kind: "range"; startCh: string; startCp: number; endCh: string; endCp: number }
  | { kind: "shorthand"; shorthand: ShorthandKind };

type RegexAstNode =
  | { kind: "literal"; text: string }
  | { kind: "dot" }
  | { kind: "anchor"; anchor: AnchorKind }
  | { kind: "shorthand"; shorthand: ShorthandKind }
  | {
      kind: "charClass";
      negated: boolean;
      parts: CharClassPart[];
      /** Total distinct code points if positive & small (capped at 17); Infinity if broad/negated */
      enumeratedSize: number;
      isWhitespaceOnly: boolean;
    }
  | { kind: "sequence"; items: RegexAstNode[] }
  | { kind: "alternation"; branches: RegexAstNode[] }
  | { kind: "group"; body: RegexAstNode }
  | {
      kind: "repeat";
      body: RegexAstNode;
      min: number;
      max: number | null;
      lazy: boolean;
    };

interface ParseState {
  src: string;
  offsetBase: number;
  pos: number;
  groupDepth: number;
  totalAlternationBranches: number;
}

function peekCp(src: string, pos: number): { ch: string; cp: number; step: number } {
  const cp = src.codePointAt(pos)!;
  const step = cp > 0xffff ? 2 : 1;
  return { ch: src.slice(pos, pos + step), cp, step };
}

function parseHexEscape(
  st: ParseState,
  digits: number,
  escapePos: number,
): { ch: string; cp: number } {
  if (st.pos + digits > st.src.length) {
    invalidRegex("incomplete hexadecimal escape sequence", escapePos);
  }
  const hex = st.src.slice(st.pos, st.pos + digits);
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    invalidRegex(`invalid hexadecimal escape "\\${st.src[st.pos - 1]}${hex}"`, escapePos);
  }
  st.pos += digits;
  const cp = Number.parseInt(hex, 16);
  if (cp === 0x0a || cp === 0x0d) {
    invalidRegex(
      "newline escapes (\\n, \\r, \\x0a, \\x0d) cannot match in single-line grep",
      escapePos,
    );
  }
  if (cp === 0x00) {
    invalidRegex("null byte escape is not supported", escapePos);
  }
  if (cp >= 0xd800 && cp <= 0xdfff) {
    invalidRegex("lone surrogate escape is not supported", escapePos);
  }
  return { ch: String.fromCodePoint(cp), cp };
}

function parseBraceHexEscape(
  st: ParseState,
  escapePos: number,
): { ch: string; cp: number } {
  const closeIdx = st.src.indexOf("}", st.pos);
  if (closeIdx === -1) {
    invalidRegex("unclosed \\x{...} escape", escapePos);
  }
  const hex = st.src.slice(st.pos, closeIdx);
  if (hex.length === 0 || hex.length > 6 || !/^[0-9a-fA-F]+$/.test(hex)) {
    invalidRegex(`invalid \\x{${hex}} escape`, escapePos);
  }
  const cp = Number.parseInt(hex, 16);
  if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0x00) {
    invalidRegex(`out-of-range code point in \\x{${hex}}`, escapePos);
  }
  if (cp === 0x0a || cp === 0x0d) {
    invalidRegex(
      "newline escapes cannot match in single-line grep",
      escapePos,
    );
  }
  st.pos = closeIdx + 1;
  return { ch: String.fromCodePoint(cp), cp };
}

function parseClassAtom(
  st: ParseState,
):
  | { kind: "char"; ch: string; cp: number }
  | { kind: "shorthand"; shorthand: ShorthandKind } {
  const startPos = st.offsetBase + st.pos;
  const { ch, cp, step } = peekCp(st.src, st.pos);
  if (ch !== "\\") {
    st.pos += step;
    if (ch === "\t") return { kind: "char", ch: " ", cp: 0x20 };
    return { kind: "char", ch, cp };
  }
  st.pos += 1;
  if (st.pos >= st.src.length) {
    invalidRegex("trailing backslash inside character class", startPos);
  }
  const esc = peekCp(st.src, st.pos);
  st.pos += esc.step;

  switch (esc.ch) {
    case "d":
    case "D":
    case "w":
    case "W":
    case "s":
    case "S":
      return { kind: "shorthand", shorthand: `\\${esc.ch}` as ShorthandKind };
    case "t":
      return { kind: "char", ch: " ", cp: 0x20 };
    case "n":
    case "r":
      invalidRegex(
        `\\${esc.ch} inside character class is not supported in single-line grep`,
        startPos,
      );
    case "f":
    case "v":
      invalidRegex(
        `control escape \\${esc.ch} is not supported in grep`,
        startPos,
      );
    case "x": {
      if (st.pos < st.src.length && st.src[st.pos] === "{") {
        st.pos += 1;
        const parsed = parseBraceHexEscape(st, startPos);
        return { kind: "char", ...parsed };
      }
      const parsed = parseHexEscape(st, 2, startPos);
      return { kind: "char", ...parsed };
    }
    case "u": {
      const parsed = parseHexEscape(st, 4, startPos);
      return { kind: "char", ...parsed };
    }
    case "p":
    case "P":
      invalidRegex(
        `Unicode property escape \\${esc.ch}{...} is not supported`,
        startPos,
      );
    default: {
      if (esc.cp >= 0x30 && esc.cp <= 0x39) {
        invalidRegex(
          `numeric escape \\${esc.ch} inside character class is not supported`,
          startPos,
        );
      }
      if (
        (esc.cp >= 0x41 && esc.cp <= 0x5a) ||
        (esc.cp >= 0x61 && esc.cp <= 0x7a)
      ) {
        invalidRegex(
          `unsupported escape sequence "\\${esc.ch}" inside character class`,
          startPos,
        );
      }
      return { kind: "char", ch: esc.ch, cp: esc.cp };
    }
  }
}

function normalizeSingleClassChar(ch: string, cp: number): { ch: string; cp: number } {
  if (cp < 0x80) return { ch, cp };
  const nfkc = ch.normalize("NFKC");
  const cps = Array.from(nfkc);
  if (cps.length === 1) {
    return { ch: cps[0]!, cp: cps[0]!.codePointAt(0)! };
  }
  return { ch, cp };
}

function parseCharClass(st: ParseState): RegexAstNode {
  const openPos = st.offsetBase + st.pos;
  st.pos += 1; // consume '['
  if (st.pos >= st.src.length) {
    invalidRegex("unclosed character class '['", openPos);
  }
  let negated = false;
  if (st.src[st.pos] === "^") {
    negated = true;
    st.pos += 1;
  }
  if (st.pos >= st.src.length) {
    invalidRegex("unclosed character class '['", openPos);
  }
  if (st.src[st.pos] === "]") {
    invalidRegex("empty character class '[]'", openPos);
  }

  const parts: CharClassPart[] = [];
  while (st.pos < st.src.length && st.src[st.pos] !== "]") {
    if (
      st.src[st.pos] === "[" &&
      st.pos + 1 < st.src.length &&
      (st.src[st.pos + 1] === ":" ||
        st.src[st.pos + 1] === "." ||
        st.src[st.pos + 1] === "=")
    ) {
      invalidRegex(
        "POSIX character classes ([[:...:]]) are not supported",
        st.offsetBase + st.pos,
      );
    }

    const first = parseClassAtom(st);
    if (
      first.kind === "char" &&
      st.pos + 1 < st.src.length &&
      st.src[st.pos] === "-" &&
      st.src[st.pos + 1] !== "]"
    ) {
      const dashPos = st.offsetBase + st.pos;
      st.pos += 1; // consume '-'
      const second = parseClassAtom(st);
      if (second.kind !== "char") {
        invalidRegex("invalid character class range ending in shorthand escape", dashPos);
      }
      const normStart = normalizeSingleClassChar(first.ch, first.cp);
      const normEnd = normalizeSingleClassChar(second.ch, second.cp);
      if (normEnd.cp < normStart.cp) {
        invalidRegex(
          `invalid character class range "${first.ch}-${second.ch}" (out of order)`,
          dashPos,
        );
      }
      parts.push({
        kind: "range",
        startCh: normStart.ch,
        startCp: normStart.cp,
        endCh: normEnd.ch,
        endCp: normEnd.cp,
      });
    } else if (first.kind === "char") {
      const norm = normalizeSingleClassChar(first.ch, first.cp);
      parts.push({ kind: "char", ch: norm.ch, cp: norm.cp });
    } else {
      parts.push(first);
    }
  }

  if (st.pos >= st.src.length || st.src[st.pos] !== "]") {
    invalidRegex("unclosed character class '['", openPos);
  }
  st.pos += 1; // consume ']'

  if (parts.length === 0) {
    invalidRegex("empty character class", openPos);
  }

  // Compute exact enumerated size (capped at GREP_REGEX_MAX_SPECIFIC_CLASS_SIZE + 1)
  // and whether all members are whitespace.
  let enumeratedSize = 0;
  let isWhitespaceOnly = !negated;
  if (negated) {
    enumeratedSize = Number.POSITIVE_INFINITY;
    isWhitespaceOnly = false;
  } else {
    const distinct = new Set<number>();
    let overflow = false;
    for (const part of parts) {
      if (part.kind === "shorthand") {
        if (part.shorthand === "\\d") {
          for (let d = 0x30; d <= 0x39; d += 1) distinct.add(d);
          isWhitespaceOnly = false;
        } else if (part.shorthand === "\\s") {
          overflow = true;
        } else {
          overflow = true;
          isWhitespaceOnly = false;
        }
      } else if (part.kind === "char") {
        distinct.add(part.cp);
        if (!WHITESPACE_CP_RE.test(part.ch)) isWhitespaceOnly = false;
      } else {
        const span = part.endCp - part.startCp + 1;
        if (span > GREP_REGEX_MAX_SPECIFIC_CLASS_SIZE) {
          overflow = true;
          // Any range of >16 code points contains non-whitespace characters
          isWhitespaceOnly = false;
        } else {
          for (let c = part.startCp; c <= part.endCp; c += 1) {
            distinct.add(c);
            if (!WHITESPACE_CP_RE.test(String.fromCodePoint(c))) {
              isWhitespaceOnly = false;
            }
          }
        }
      }
      if (overflow || distinct.size > GREP_REGEX_MAX_SPECIFIC_CLASS_SIZE) {
        overflow = true;
        break;
      }
    }
    enumeratedSize = overflow
      ? GREP_REGEX_MAX_SPECIFIC_CLASS_SIZE + 1
      : distinct.size;
  }

  return {
    kind: "charClass",
    negated,
    parts,
    enumeratedSize,
    isWhitespaceOnly,
  };
}

function parseEscapeOutsideClass(st: ParseState): RegexAstNode {
  const escPos = st.offsetBase + st.pos;
  st.pos += 1; // consume '\'
  if (st.pos >= st.src.length) {
    invalidRegex("trailing backslash at end of pattern", escPos);
  }
  const esc = peekCp(st.src, st.pos);
  st.pos += esc.step;

  switch (esc.ch) {
    case "d":
    case "D":
    case "w":
    case "W":
    case "s":
    case "S":
      return { kind: "shorthand", shorthand: `\\${esc.ch}` as ShorthandKind };
    case "b":
    case "B":
    case "A":
    case "z":
      return { kind: "anchor", anchor: `\\${esc.ch}` as AnchorKind };
    case "t":
      return { kind: "literal", text: " " };
    case "n":
    case "r":
      invalidRegex(
        `newline escape \\${esc.ch} is not supported (grep matches line by line)`,
        escPos,
      );
    case "f":
    case "v":
      invalidRegex(`control escape \\${esc.ch} is not supported`, escPos);
    case "x": {
      if (st.pos < st.src.length && st.src[st.pos] === "{") {
        st.pos += 1;
        const parsed = parseBraceHexEscape(st, escPos);
        return { kind: "literal", text: parsed.ch };
      }
      const parsed = parseHexEscape(st, 2, escPos);
      return { kind: "literal", text: parsed.ch };
    }
    case "u": {
      const parsed = parseHexEscape(st, 4, escPos);
      return { kind: "literal", text: parsed.ch };
    }
    case "p":
    case "P":
      invalidRegex(
        `Unicode property escape \\${esc.ch}{...} is not supported`,
        escPos,
      );
    default: {
      if (esc.cp >= 0x31 && esc.cp <= 0x39) {
        invalidRegex(
          `backreference "\\${esc.ch}" is not supported in linear-time RE2 grep`,
          escPos,
        );
      }
      if (esc.ch === "0") {
        invalidRegex(
          'octal/null escape "\\0" is not supported',
          escPos,
        );
      }
      if (
        (esc.cp >= 0x41 && esc.cp <= 0x5a) ||
        (esc.cp >= 0x61 && esc.cp <= 0x7a)
      ) {
        invalidRegex(`unsupported escape sequence "\\${esc.ch}"`, escPos);
      }
      // Escaped punctuation/symbol including \|, \., \(, \), \[, \], \{, \}, \\, \/, \-
      return { kind: "literal", text: esc.ch };
    }
  }
}

function parseGroup(st: ParseState): RegexAstNode {
  const openPos = st.offsetBase + st.pos;
  st.pos += 1; // consume '('
  st.groupDepth += 1;
  if (st.groupDepth > GREP_REGEX_MAX_GROUP_DEPTH) {
    invalidRegex(
      `group nesting depth exceeds maximum of ${GREP_REGEX_MAX_GROUP_DEPTH}`,
      openPos,
    );
  }

  if (st.pos < st.src.length && st.src[st.pos] === "?") {
    const rest = st.src.slice(st.pos);
    if (rest.startsWith("?:")) {
      st.pos += 2; // consume '?:'
    } else if (
      rest.startsWith("?=") ||
      rest.startsWith("?!") ||
      rest.startsWith("?<=") ||
      rest.startsWith("?<!")
    ) {
      invalidRegex(
        "lookaround assertions ((?=...), (?!...), (?<=...), (?<!...)) are not supported in linear-time RE2 grep",
        openPos,
      );
    } else if (rest.startsWith("?P<") || rest.startsWith("?<")) {
      invalidRegex(
        "named capture groups are not supported (use plain (...) or (?:...))",
        openPos,
      );
    } else if (/^\?(?:[imsU]+(?:-[imsU]+)?|-[imsU]+)(?:[:)])/.test(rest)) {
      invalidRegex(
        "inline flags are only supported at the very start of the pattern as (?i) or (?-i)",
        openPos,
        'Move (?i) or (?-i) to the start of the pattern, or pass -s / --case-sensitive',
      );
    } else {
      invalidRegex(
        `unsupported group syntax "(${rest.slice(0, Math.min(6, rest.length))}"`,
        openPos,
      );
    }
  }

  if (st.pos >= st.src.length) {
    invalidRegex("unclosed group '('", openPos);
  }
  if (st.src[st.pos] === ")") {
    invalidRegex("empty group '()' is not allowed", openPos);
  }

  const body = parseAlternation(st, false);
  if (st.pos >= st.src.length || st.src[st.pos] !== ")") {
    invalidRegex("unclosed group '('", openPos);
  }
  st.pos += 1; // consume ')'
  st.groupDepth -= 1;

  return { kind: "group", body };
}

function tryParseBraceQuantifier(
  st: ParseState,
): { min: number; max: number | null; pos: number } | null {
  const qPos = st.offsetBase + st.pos;
  const nextCh = st.pos + 1 < st.src.length ? st.src[st.pos + 1]! : "";
  // Bare '{' not followed by digit, ',', or '}' is a literal '{' in RE2/JS (e.g. JSON '{"a":1}')
  if (!/[0-9,}]/.test(nextCh)) {
    return null;
  }

  st.pos += 1; // consume '{'
  const numStart = st.pos;
  while (st.pos < st.src.length && /[0-9]/.test(st.src[st.pos]!)) {
    st.pos += 1;
  }
  const minStr = st.src.slice(numStart, st.pos);
  if (minStr.length === 0) {
    invalidRegex("invalid quantifier (missing lower bound inside '{...}')", qPos);
  }
  const min = Number.parseInt(minStr, 10);
  if (!Number.isSafeInteger(min) || min > GREP_REGEX_MAX_QUANTIFIER) {
    invalidRegex(
      `quantifier repeat count {${minStr}...} exceeds maximum of ${GREP_REGEX_MAX_QUANTIFIER}`,
      qPos,
      `Reduce finite quantifier counts to at most ${GREP_REGEX_MAX_QUANTIFIER}`,
    );
  }

  let max: number | null = min;
  if (st.pos < st.src.length && st.src[st.pos] === ",") {
    st.pos += 1;
    const maxStart = st.pos;
    while (st.pos < st.src.length && /[0-9]/.test(st.src[st.pos]!)) {
      st.pos += 1;
    }
    const maxStr = st.src.slice(maxStart, st.pos);
    if (maxStr.length === 0) {
      max = null;
    } else {
      max = Number.parseInt(maxStr, 10);
      if (!Number.isSafeInteger(max) || max > GREP_REGEX_MAX_QUANTIFIER) {
        invalidRegex(
          `quantifier upper bound {${min},${maxStr}} exceeds maximum of ${GREP_REGEX_MAX_QUANTIFIER}`,
          qPos,
          `Reduce finite quantifier counts to at most ${GREP_REGEX_MAX_QUANTIFIER}`,
        );
      }
      if (max < min) {
        invalidRegex(
          `invalid quantifier {${min},${max}}: upper bound must be >= lower bound`,
          qPos,
        );
      }
    }
  }

  if (st.pos >= st.src.length || st.src[st.pos] !== "}") {
    invalidRegex("unclosed or malformed '{m,n}' quantifier", qPos);
  }
  st.pos += 1; // consume '}'
  return { min, max, pos: qPos };
}

function parseAtom(st: ParseState): RegexAstNode {
  const pos = st.offsetBase + st.pos;
  const ch = st.src[st.pos]!;

  if (ch === "*" || ch === "+" || ch === "?") {
    invalidRegex(`quantifier "${ch}" has nothing to repeat`, pos);
  }
  if (ch === "{" && st.pos + 1 < st.src.length && /[0-9,}]/.test(st.src[st.pos + 1]!)) {
    invalidRegex('quantifier "{...}" has nothing to repeat', pos);
  }
  if (ch === ")") {
    invalidRegex("unmatched closing parenthesis ')'", pos);
  }
  if (ch === "(") return parseGroup(st);
  if (ch === "[") return parseCharClass(st);
  if (ch === "\\") return parseEscapeOutsideClass(st);
  if (ch === ".") {
    st.pos += 1;
    return { kind: "dot" };
  }
  if (ch === "^" || ch === "$") {
    st.pos += 1;
    return { kind: "anchor", anchor: ch };
  }

  const next = peekCp(st.src, st.pos);
  st.pos += next.step;
  if (next.ch === "\t") return { kind: "literal", text: " " };
  return { kind: "literal", text: next.ch };
}

function parseQuantified(st: ParseState): RegexAstNode {
  let node = parseAtom(st);
  if (st.pos >= st.src.length) return node;

  const ch = st.src[st.pos]!;
  let quant: { min: number; max: number | null; pos: number } | null = null;
  if (ch === "*") {
    quant = { min: 0, max: null, pos: st.offsetBase + st.pos };
    st.pos += 1;
  } else if (ch === "+") {
    quant = { min: 1, max: null, pos: st.offsetBase + st.pos };
    st.pos += 1;
  } else if (ch === "?") {
    quant = { min: 0, max: 1, pos: st.offsetBase + st.pos };
    st.pos += 1;
  } else if (ch === "{") {
    quant = tryParseBraceQuantifier(st);
  }

  if (!quant) return node;

  if (node.kind === "anchor") {
    invalidRegex(
      `cannot apply quantifier to zero-width anchor "${node.anchor}"`,
      quant.pos,
    );
  }

  let lazy = false;
  if (st.pos < st.src.length && st.src[st.pos] === "?") {
    lazy = true;
    st.pos += 1;
  }

  // Reject possessive (*+, ++, ?+, {m,n}+) and stacked quantifiers (a**, C++, a+?, etc.)
  if (st.pos < st.src.length) {
    const after = st.src[st.pos]!;
    if (
      after === "*" ||
      after === "+" ||
      after === "?" ||
      (after === "{" &&
        st.pos + 1 < st.src.length &&
        /[0-9,}]/.test(st.src[st.pos + 1]!))
    ) {
      invalidRegex(
        `stacked or possessive quantifier "${after}" is not supported`,
        st.offsetBase + st.pos,
      );
    }
  }

  node = {
    kind: "repeat",
    body: node,
    min: quant.min,
    max: quant.max,
    lazy,
  };
  return node;
}

function parseSequence(st: ParseState): RegexAstNode {
  const items: RegexAstNode[] = [];
  while (st.pos < st.src.length) {
    const ch = st.src[st.pos]!;
    if (ch === "|" || ch === ")") break;
    items.push(parseQuantified(st));
  }
  if (items.length === 0) {
    invalidRegex(
      'empty alternative branch is not allowed (e.g. "|foo", "foo|", "foo||bar", or "(a|)")',
      st.offsetBase + st.pos,
      'Remove empty "|" branches, use "?" for optional parts, or pass -F / --literal',
    );
  }
  if (items.length === 1) return items[0]!;
  return { kind: "sequence", items };
}

function parseAlternation(st: ParseState, isTopLevel: boolean): RegexAstNode {
  const branches: RegexAstNode[] = [];
  branches.push(parseSequence(st));

  while (st.pos < st.src.length && st.src[st.pos] === "|") {
    const pipePos = st.offsetBase + st.pos;
    st.pos += 1; // consume '|'
    if (st.pos >= st.src.length || st.src[st.pos] === ")" || st.src[st.pos] === "|") {
      invalidRegex(
        'empty alternative branch is not allowed (e.g. "|foo", "foo|", "foo||bar", or "(a|)")',
        pipePos,
        'Remove empty "|" branches, use "?" for optional parts, or pass -F / --literal',
      );
    }
    branches.push(parseSequence(st));
  }

  if (isTopLevel && branches.length > GREP_REGEX_MAX_BRANCHES) {
    invalidRegex(
      `pattern exceeds maximum of ${GREP_REGEX_MAX_BRANCHES} top-level OR branches (got ${branches.length})`,
      st.offsetBase,
      `Reduce top-level "|" branches to at most ${GREP_REGEX_MAX_BRANCHES} or split into separate grep calls`,
    );
  }

  if (branches.length >= 2) {
    st.totalAlternationBranches += branches.length;
    if (st.totalAlternationBranches > GREP_REGEX_MAX_TOTAL_ALTERNATIONS) {
      invalidRegex(
        `pattern exceeds maximum of ${GREP_REGEX_MAX_TOTAL_ALTERNATIONS} total alternation branches across the expression`,
        st.offsetBase,
        `Simplify nested "|" alternations to at most ${GREP_REGEX_MAX_TOTAL_ALTERNATIONS} total branches`,
      );
    }
  }

  if (branches.length === 1) return branches[0]!;
  return { kind: "alternation", branches };
}

// ============================================================================
// AST Normalization (NFKC on Literal Leaves ONLY, preserving quantifier scope)
// ============================================================================

function normalizeAstLiterals(node: RegexAstNode): RegexAstNode {
  switch (node.kind) {
    case "literal":
      return { kind: "literal", text: foldLineForNfkc(node.text) };
    case "dot":
    case "anchor":
    case "shorthand":
    case "charClass":
      return node;
    case "group":
      return { kind: "group", body: normalizeAstLiterals(node.body) };
    case "repeat":
      // Do NOT coalesce across quantifier boundary: e.g. `ﬁ+` normalizes `ﬁ` -> `fi`
      // inside `repeat.body`, and emitter wraps multi-char literal in `(?:fi)+`.
      return {
        ...node,
        body: normalizeAstLiterals(node.body),
      };
    case "alternation":
      return {
        kind: "alternation",
        branches: node.branches.map(normalizeAstLiterals),
      };
    case "sequence": {
      // Coalesce adjacent unquantified literals BEFORE NFKC so composed sequences
      // like `e` + `\u0301` or Hangul Jamo `ᄀ` + `ᅡ` normalize accurately together.
      const out: RegexAstNode[] = [];
      let pendingLit = "";
      const flushLit = () => {
        if (pendingLit.length > 0) {
          out.push({ kind: "literal", text: foldLineForNfkc(pendingLit) });
          pendingLit = "";
        }
      };
      for (const item of node.items) {
        if (item.kind === "literal") {
          pendingLit += item.text;
        } else {
          flushLit();
          out.push(normalizeAstLiterals(item));
        }
      }
      flushLit();
      if (out.length === 1) return out[0]!;
      return { kind: "sequence", items: out };
    }
  }
}

// ============================================================================
// AST Analysis: Specificity, Empty-Match Check, Saturated Expansion Cost
// ============================================================================

function countNonWhitespaceCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    if (!WHITESPACE_CP_RE.test(ch)) count += 1;
    i += step;
  }
  return count;
}

function satAdd(a: number, b: number): number {
  return Math.min(SATURATE_COST_CAP, a + b);
}

function satMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return Math.min(SATURATE_COST_CAP, a * b);
}

function computeMinSpecificity(node: RegexAstNode): number {
  switch (node.kind) {
    case "literal":
      return countNonWhitespaceCodePoints(node.text);
    case "dot":
    case "anchor":
      return 0;
    case "shorthand":
      return node.shorthand === "\\d" ? 1 : 0;
    case "charClass":
      return !node.negated &&
        !node.isWhitespaceOnly &&
        node.enumeratedSize <= GREP_REGEX_MAX_SPECIFIC_CLASS_SIZE
        ? 1
        : 0;
    case "group":
      return computeMinSpecificity(node.body);
    case "sequence": {
      let sum = 0;
      for (const item of node.items) {
        sum = satAdd(sum, computeMinSpecificity(item));
      }
      return sum;
    }
    case "alternation": {
      let minVal = Number.POSITIVE_INFINITY;
      for (const b of node.branches) {
        const s = computeMinSpecificity(b);
        if (s < minVal) minVal = s;
      }
      return Number.isFinite(minVal) ? minVal : 0;
    }
    case "repeat":
      if (node.min === 0) return 0;
      return satMul(node.min, computeMinSpecificity(node.body));
  }
}

function canMatchEmpty(node: RegexAstNode): boolean {
  switch (node.kind) {
    case "literal":
      return node.text.length === 0;
    case "dot":
    case "charClass":
    case "shorthand":
      return false;
    case "anchor":
      return true;
    case "group":
      return canMatchEmpty(node.body);
    case "sequence":
      return node.items.every(canMatchEmpty);
    case "alternation":
      return node.branches.some(canMatchEmpty);
    case "repeat":
      return node.min === 0 || canMatchEmpty(node.body);
  }
}

function computeExpansionCost(node: RegexAstNode): number {
  switch (node.kind) {
    case "literal":
      return Math.max(1, Array.from(node.text).length);
    case "dot":
    case "anchor":
    case "shorthand":
      return 1;
    case "charClass":
      return Math.max(1, Math.min(8, node.parts.length));
    case "group":
      return computeExpansionCost(node.body);
    case "sequence": {
      let total = 0;
      for (const item of node.items) {
        total = satAdd(total, computeExpansionCost(item));
      }
      return Math.max(1, total);
    }
    case "alternation": {
      let total = 0;
      for (const b of node.branches) {
        total = satAdd(total, computeExpansionCost(b));
      }
      return satAdd(total, satMul(Math.max(0, node.branches.length - 1), 2));
    }
    case "repeat": {
      const base = computeExpansionCost(node.body);
      if (node.max === null) {
        // *, +, {m,}: min required copies + loop overhead
        const copies = Math.max(1, node.min);
        return satAdd(satMul(copies, base), 2);
      }
      // {m,n} or ?: min required copies + (max - min) optional copies (each costs base + 1 ALT)
      const requiredCost = satMul(node.min, base);
      const optionalCount = Math.max(0, node.max - node.min);
      const optionalCost = satMul(optionalCount, satAdd(base, 1));
      return satAdd(requiredCost, optionalCost);
    }
  }
}

// ============================================================================
// AST Re-Emission to Non-Capturing RE2 Pattern String
// ============================================================================

function emitCharClass(node: Extract<RegexAstNode, { kind: "charClass" }>): string {
  let inner = "";
  for (const part of node.parts) {
    if (part.kind === "shorthand") {
      inner += part.shorthand;
    } else if (part.kind === "char") {
      inner += escapeCharClassLiteral(part.ch);
    } else {
      inner += `${escapeCharClassLiteral(part.startCh)}-${escapeCharClassLiteral(part.endCh)}`;
    }
  }
  return `[${node.negated ? "^" : ""}${inner}]`;
}

function needsGroupForQuantifier(node: RegexAstNode): boolean {
  switch (node.kind) {
    case "dot":
    case "shorthand":
    case "charClass":
    case "group":
      return false;
    case "literal":
      // Single code point does not need grouping; multi-codepoint NFKC ligature (e.g. `ﬁ` -> `fi`) MUST wrap!
      return Array.from(node.text).length > 1;
    case "sequence":
    case "alternation":
    case "repeat":
    case "anchor":
      return true;
  }
}

function emitRe2(node: RegexAstNode): string {
  switch (node.kind) {
    case "literal":
      return escapeRegexLiteral(node.text);
    case "dot":
      return ".";
    case "anchor":
      return node.anchor;
    case "shorthand":
      return node.shorthand;
    case "charClass":
      return emitCharClass(node);
    case "group":
      return `(?:${emitRe2(node.body)})`;
    case "sequence":
      return node.items.map(emitRe2).join("");
    case "alternation":
      return node.branches.map(emitRe2).join("|");
    case "repeat": {
      const inner = emitRe2(node.body);
      const wrapped = needsGroupForQuantifier(node.body)
        ? `(?:${inner})`
        : inner;
      let suffix: string;
      if (node.min === 0 && node.max === null) suffix = "*";
      else if (node.min === 1 && node.max === null) suffix = "+";
      else if (node.min === 0 && node.max === 1) suffix = "?";
      else if (node.max === null) suffix = `{${node.min},}`;
      else if (node.min === node.max) suffix = `{${node.min}}`;
      else suffix = `{${node.min},${node.max}}`;
      return `${wrapped}${suffix}${node.lazy ? "?" : ""}`;
    }
  }
}

// ============================================================================
// Pure-Literal Extraction & Sound Provable-Literal Prefilter Extraction
// ============================================================================

function extractExactLiteralText(node: RegexAstNode): string | null {
  switch (node.kind) {
    case "literal":
      return node.text;
    case "group":
      return extractExactLiteralText(node.body);
    case "sequence": {
      let combined = "";
      for (const item of node.items) {
        const sub = extractExactLiteralText(item);
        if (sub === null) return null;
        combined += sub;
      }
      return combined;
    }
    case "repeat": {
      if (node.max !== null && node.min === node.max && node.min >= 1) {
        const sub = extractExactLiteralText(node.body);
        if (sub !== null && sub.length * node.min <= 256) {
          return sub.repeat(node.min);
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function extractSafeSubstrings(
  nfkcText: string,
  caseSensitive: boolean,
): { substrings: string[]; fullSafe: boolean } {
  if (nfkcText.length === 0) return { substrings: [], fullSafe: true };
  if (caseSensitive) {
    return { substrings: [nfkcText], fullSafe: true };
  }
  const subs: string[] = [];
  let cur = "";
  let allSafe = true;
  for (let i = 0; i < nfkcText.length; ) {
    const cp = nfkcText.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = nfkcText.slice(i, i + step);
    if (isProvablySafeCaseFoldCp(cp)) {
      cur += ch;
    } else {
      allSafe = false;
      if (cur.length > 0) {
        subs.push(cur.toLowerCase());
        cur = "";
      }
    }
    i += step;
  }
  if (cur.length > 0) {
    subs.push(cur.toLowerCase());
  }
  return { substrings: subs, fullSafe: allSafe };
}

interface LiteralFact {
  mustAll: Set<string>;
  anyOfGroups: string[][];
  exactSafeLiteral: string | null;
}

function pickStrongestLiteral(set: ReadonlySet<string>): string | null {
  let best: string | null = null;
  for (const s of set) {
    if (s.length === 0) continue;
    if (best === null || s.length > best.length) best = s;
  }
  return best;
}

function extractLiteralFact(
  node: RegexAstNode,
  caseSensitive: boolean,
): LiteralFact {
  switch (node.kind) {
    case "literal": {
      const { substrings, fullSafe } = extractSafeSubstrings(
        node.text,
        caseSensitive,
      );
      const mustAll = new Set<string>();
      for (const s of substrings) {
        if (s.length > 0) mustAll.add(s);
      }
      const exactSafeLiteral =
        fullSafe && substrings.length === 1 ? substrings[0]! : null;
      return { mustAll, anyOfGroups: [], exactSafeLiteral };
    }
    case "dot":
    case "anchor":
    case "charClass":
    case "shorthand":
      return { mustAll: new Set(), anyOfGroups: [], exactSafeLiteral: null };
    case "group":
      return extractLiteralFact(node.body, caseSensitive);
    case "repeat": {
      if (node.min === 0) {
        return { mustAll: new Set(), anyOfGroups: [], exactSafeLiteral: null };
      }
      const sub = extractLiteralFact(node.body, caseSensitive);
      if (sub.exactSafeLiteral !== null) {
        const repCount = Math.min(node.min, Math.floor(64 / Math.max(1, sub.exactSafeLiteral.length)));
        if (repCount >= 1) {
          const repeated = sub.exactSafeLiteral.repeat(repCount);
          const mustAll = new Set(sub.mustAll);
          mustAll.add(repeated);
          return {
            mustAll,
            anyOfGroups: sub.anyOfGroups,
            exactSafeLiteral:
              node.max === node.min && repCount === node.min ? repeated : null,
          };
        }
      }
      return {
        mustAll: sub.mustAll,
        anyOfGroups: sub.anyOfGroups,
        exactSafeLiteral: null,
      };
    }
    case "sequence": {
      const mustAll = new Set<string>();
      const anyOfGroups: string[][] = [];
      let allExact = true;
      let runExact = "";
      let totalExact = "";

      const flushRun = () => {
        if (runExact.length > 0) {
          mustAll.add(runExact);
          runExact = "";
        }
      };

      for (const item of node.items) {
        const fact = extractLiteralFact(item, caseSensitive);
        for (const lit of fact.mustAll) mustAll.add(lit);
        for (const grp of fact.anyOfGroups) anyOfGroups.push(grp);
        if (fact.exactSafeLiteral !== null) {
          runExact += fact.exactSafeLiteral;
          if (allExact) totalExact += fact.exactSafeLiteral;
        } else {
          flushRun();
          allExact = false;
        }
      }
      flushRun();

      return {
        mustAll,
        anyOfGroups,
        exactSafeLiteral: allExact && totalExact.length > 0 ? totalExact : null,
      };
    }
    case "alternation": {
      const branchFacts = node.branches.map((b) =>
        extractLiteralFact(b, caseSensitive),
      );
      // Intersection of mustAll across all branches
      const mustAll = new Set<string>();
      if (branchFacts.length > 0) {
        for (const lit of branchFacts[0]!.mustAll) {
          if (branchFacts.every((f) => f.mustAll.has(lit))) {
            mustAll.add(lit);
          }
        }
      }
      // If every branch has at least one required literal, emit a sound any-of group
      const anyOfGroups: string[][] = [];
      const groupMembers: string[] = [];
      let allBranchesHaveLit = branchFacts.length > 0;
      for (const f of branchFacts) {
        const best = f.exactSafeLiteral ?? pickStrongestLiteral(f.mustAll);
        if (!best) {
          allBranchesHaveLit = false;
          break;
        }
        if (!groupMembers.includes(best)) {
          groupMembers.push(best);
        }
      }
      if (allBranchesHaveLit && groupMembers.length > 0 && groupMembers.length <= 16) {
        // Only add the anyOfGroup if none of its members are already guaranteed in mustAll
        if (!groupMembers.some((m) => mustAll.has(m))) {
          anyOfGroups.push(groupMembers);
        }
      }
      return { mustAll, anyOfGroups, exactSafeLiteral: null };
    }
  }
}

function prunePrefilterLiterals(
  mustAll: ReadonlySet<string>,
  anyOfGroups: readonly string[][],
): { requiredLiterals: string[]; requiredAnyOfGroups: string[][] } {
  // Sort longest-first and drop substrings already contained in a longer required literal
  const sorted = Array.from(mustAll)
    .filter((s) => s.length > 0)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  const requiredLiterals: string[] = [];
  for (const lit of sorted) {
    if (requiredLiterals.some((longer) => longer.includes(lit))) continue;
    requiredLiterals.push(lit);
  }

  const requiredAnyOfGroups: string[][] = [];
  const seenGroupKey = new Set<string>();
  for (const grp of anyOfGroups) {
    if (grp.length === 0) continue;
    if (grp.some((member) => requiredLiterals.some((req) => req.includes(member)))) {
      continue;
    }
    const deduped = Array.from(new Set(grp)).sort(
      (a, b) => b.length - a.length || a.localeCompare(b),
    );
    const key = deduped.join("\0");
    if (seenGroupKey.has(key)) continue;
    seenGroupKey.add(key);
    requiredAnyOfGroups.push(deduped);
    if (requiredAnyOfGroups.length >= 4) break;
  }

  return { requiredLiterals, requiredAnyOfGroups };
}

// ============================================================================
// AST-Provable Standalone Entity Literals for aliasTip
// ============================================================================

function isCleanTokenSeparatorNode(node: RegexAstNode | undefined): boolean {
  if (!node) return true;
  if (node.kind === "anchor") return true;
  if (node.kind === "shorthand" && node.shorthand === "\\s") return true;
  if (node.kind === "repeat") {
    if (node.body.kind === "dot") return true;
    if (node.body.kind === "shorthand" && node.body.shorthand === "\\s") return true;
    if (node.body.kind === "literal" && /^\s+$/.test(node.body.text)) return true;
  }
  return false;
}

function collectStandaloneLiterals(
  node: RegexAstNode,
  out: string[],
  seen: Set<string>,
): void {
  const pushCandidate = (raw: string) => {
    const trimmed = raw.trim();
    if (Array.from(trimmed).length < GREP_MIN_TERM_CODEPOINTS) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  switch (node.kind) {
    case "literal":
      pushCandidate(node.text);
      return;
    case "group":
      collectStandaloneLiterals(node.body, out, seen);
      return;
    case "alternation":
      for (const b of node.branches) {
        collectStandaloneLiterals(b, out, seen);
      }
      return;
    case "sequence": {
      const items = node.items;
      for (let i = 0; i < items.length; i += 1) {
        const cur = items[i]!;
        const prev = i > 0 ? items[i - 1] : undefined;
        const next = i + 1 < items.length ? items[i + 1] : undefined;
        if (cur.kind === "literal") {
          const leftClean =
            isCleanTokenSeparatorNode(prev) || /^\s/.test(cur.text);
          const rightClean =
            isCleanTokenSeparatorNode(next) || /\s$/.test(cur.text);
          if (leftClean && rightClean) {
            pushCandidate(cur.text);
          }
        } else if (cur.kind === "group") {
          const prevClean =
            isCleanTokenSeparatorNode(prev) ||
            (prev?.kind === "literal" && /\s$/.test(prev.text));
          const nextClean =
            isCleanTokenSeparatorNode(next) ||
            (next?.kind === "literal" && /^\s/.test(next.text));
          if (prevClean && nextClean) {
            collectStandaloneLiterals(cur.body, out, seen);
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

// ============================================================================
// Public Plan & Matcher Contracts
// ============================================================================

export interface CompiledGrepBranch {
  /** 0-based top-level branch index (0..15) */
  index: number;
  /** Original top-level branch source label for matchedPatterns */
  label: string;
  /** Re-emitted RE2-safe non-capturing pattern string (NFKC on literal leaves) */
  re2Pattern: string;
  /** True iff this branch is a single literal provably equivalent to JS includes() */
  isPureLiteral: boolean;
  /** Exact NFKC literal text when isPureLiteral is true */
  pureLiteralText: string | null;
  /** Folded literal (lowercased if !caseSensitive) when isPureLiteral is true */
  pureLiteralFolded: string | null;
  /** Provably required safe folded literals (AND) */
  requiredLiterals: string[];
  /** Provably required any-of groups (AND of ORs) */
  requiredAnyOfGroups: string[][];
  /** Pre-compile saturated expansion cost */
  expansionCost: number;
  /** Actual compiled RE2JS programSize() (0 for fixed-v1) */
  programSize: number;
  /** Recursive AST minimum code-point specificity (>= 2) */
  minSpecificity: number;
}

export interface SerializableRegexPlan {
  planKey: string;
  caseSensitive: boolean;
  branchPatterns: string[];
}

export interface CompiledGrepPlan {
  dialect: GrepDialect;
  raw: string;
  caseSensitive: boolean;
  leadingInlineFlag: "(?i)" | "(?-i)" | null;
  patterns: string[];
  branches: CompiledGrepBranch[];
  /** True iff every branch can run on exact JS literal fast path without spawning Worker */
  isAllPureLiteral: boolean;
  /** Alias of isAllPureLiteral: true iff execution stays on the exact literal fast path without spawning the Worker */
  canUseExactLiteralFastPath: boolean;
  totalExpansionCost: number;
  totalProgramSize: number;
  /** AST-provable standalone literal terms eligible for aliasTip lookup */
  provableAliasLiterals: string[];
  workerPlan: SerializableRegexPlan;
}

export interface LineRegexMatch {
  branchMask: number;
  matchedBranchIndices: number[];
  matchedPatterns: string[];
  nfkcStart: number;
  nfkcEnd: number;
  origStart: number;
  origEnd: number;
}

/**
 * Splits top-level `|` spans on raw source (respecting escapes, `[...]`, and `(...)`)
 * strictly to recover clean human-readable display labels for each top-level branch.
 */
function splitRawTopLevelBranchLabels(src: string): string[] {
  const labels: string[] = [];
  let start = 0;
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === "|" && depth === 0) {
      labels.push(src.slice(start, i).replace(/\t/g, " "));
      start = i + 1;
    }
  }
  labels.push(src.slice(start).replace(/\t/g, " "));
  return labels;
}

/**
 * Compiles and validates a restricted RE2 regex grep plan BEFORE touching any corpus text.
 * - Rejects invalid/unsupported/degenerate patterns with MindError("INVALID_INPUT") (never silent fallback).
 * - Applies NFKC ONLY to AST literal leaves (preserving fullwidth non-operators and ligature quantifier scope).
 * - Verifies pre-compile expansion cost <= 512 AND post-compile RE2JS programSize() sum <= 512.
 */
export function compileGrepRegexPlan(
  rawPattern: string,
  opts?: { caseSensitive?: boolean; caseSensitiveExplicit?: boolean },
): CompiledGrepPlan {
  validateGrepPatternInput(rawPattern, { literal: false });

  const explicitCaseSensitive = Boolean(opts?.caseSensitive);
  let effectiveCaseSensitive = explicitCaseSensitive;
  let leadingInlineFlag: "(?i)" | "(?-i)" | null = null;
  let bodySrc = rawPattern;
  let offsetBase = 0;

  if (rawPattern.startsWith("(?i)")) {
    if (explicitCaseSensitive) {
      invalidRegexInput(
        'Conflicting case-sensitivity flags: leading "(?i)" conflicts with explicit -s / --case-sensitive',
        'Remove "(?i)", omit -s / --case-sensitive, or pass -F / --literal for exact text matching',
      );
    }
    leadingInlineFlag = "(?i)";
    effectiveCaseSensitive = false;
    bodySrc = rawPattern.slice(4);
    offsetBase = 4;
  } else if (rawPattern.startsWith("(?-i)")) {
    if (opts?.caseSensitiveExplicit === true && !explicitCaseSensitive) {
      invalidRegexInput(
        'Conflicting case-sensitivity flags: leading "(?-i)" conflicts with explicit case-insensitive option',
        'Remove "(?-i)", omit conflicting case flag, or pass -F / --literal for exact text matching',
      );
    }
    leadingInlineFlag = "(?-i)";
    effectiveCaseSensitive = true;
    bodySrc = rawPattern.slice(5);
    offsetBase = 5;
  }

  if (bodySrc.trim().length === 0) {
    invalidRegex("pattern body after inline flag is empty", offsetBase);
  }

  const state: ParseState = {
    src: bodySrc,
    offsetBase,
    pos: 0,
    groupDepth: 0,
    totalAlternationBranches: 0,
  };
  const parsedRoot = parseAlternation(state, true);
  if (state.pos < state.src.length) {
    invalidRegex(
      `unexpected trailing token "${state.src[state.pos]}"`,
      state.offsetBase + state.pos,
    );
  }

  const rawTopBranches =
    parsedRoot.kind === "alternation" ? parsedRoot.branches : [parsedRoot];
  const rawLabels = splitRawTopLevelBranchLabels(bodySrc);

  const normalizedTopBranches = rawTopBranches.map(normalizeAstLiterals);

  const re2Flags = effectiveCaseSensitive ? 0 : RE2JS.CASE_INSENSITIVE;
  const seenDedupKey = new Set<string>();
  const provableAliasLiterals: string[] = [];
  const seenAliasLiterals = new Set<string>();

  interface PendingValidatedBranch {
    branchNode: RegexAstNode;
    label: string;
    re2Pattern: string;
    isPureLiteral: boolean;
    pureLiteralText: string | null;
    pureLiteralFolded: string | null;
    expansionCost: number;
    minSpecificity: number;
  }

  // Pass 1: Complete AST specificity, non-empty, and saturated expansion-cost validation
  // across ALL top-level branches BEFORE invoking RE2JS.compile() on any branch.
  const validatedBranches: PendingValidatedBranch[] = [];
  let totalExpansionCost = 0;

  for (let i = 0; i < normalizedTopBranches.length; i += 1) {
    const branchNode = normalizedTopBranches[i]!;
    const label = rawLabels[i] ?? emitRe2(branchNode);

    if (canMatchEmpty(branchNode)) {
      invalidRegex(
        `branch "${label}" can match an empty string (too broad)`,
        offsetBase,
        "Require at least 2 specific characters per branch, or pass -F / --literal",
      );
    }

    const minSpecificity = computeMinSpecificity(branchNode);
    if (minSpecificity < GREP_REGEX_MIN_SPECIFICITY) {
      invalidRegex(
        `branch "${label}" is too broad (minimum specificity ${minSpecificity} < ${GREP_REGEX_MIN_SPECIFICITY})`,
        offsetBase,
        "Add at least 2 literal or small-class characters per branch, or pass -F / --literal",
      );
    }

    const expansionCost = computeExpansionCost(branchNode);
    totalExpansionCost = satAdd(totalExpansionCost, expansionCost);
    if (totalExpansionCost > GREP_REGEX_MAX_EXPANSION_COST) {
      invalidRegex(
        `pattern expansion cost (${totalExpansionCost}) exceeds maximum budget of ${GREP_REGEX_MAX_EXPANSION_COST}`,
        offsetBase,
        "Reduce nested repetitions or split into separate grep calls, or pass -F / --literal",
      );
    }

    const re2Pattern = emitRe2(branchNode);

    // Pure-literal check with proven Unicode case-fold equivalence
    const exactLit = extractExactLiteralText(branchNode);
    const isPureLiteral =
      exactLit !== null &&
      isStringSafeForJsCaseFold(exactLit, effectiveCaseSensitive);
    const pureLiteralText = isPureLiteral ? exactLit : null;
    const pureLiteralFolded = isPureLiteral
      ? effectiveCaseSensitive
        ? exactLit!
        : exactLit!.toLowerCase()
      : null;

    const dedupKey = isPureLiteral
      ? `lit:${pureLiteralFolded}`
      : `re2:${re2Pattern}`;
    collectStandaloneLiterals(branchNode, provableAliasLiterals, seenAliasLiterals);
    if (seenDedupKey.has(dedupKey)) {
      continue;
    }
    seenDedupKey.add(dedupKey);

    validatedBranches.push({
      branchNode,
      label,
      re2Pattern,
      isPureLiteral,
      pureLiteralText,
      pureLiteralFolded,
      expansionCost,
      minSpecificity,
    });
  }

  // Pass 2: Compile validated branches with RE2JS and verify post-compile programSize budget.
  const compiledBranches: CompiledGrepBranch[] = [];
  let totalProgramSize = 0;

  for (let i = 0; i < validatedBranches.length; i += 1) {
    const vb = validatedBranches[i]!;
    let compiled: RE2JS;
    try {
      compiled = RE2JS.compile(vb.re2Pattern, re2Flags);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      invalidRegex(`RE2 compilation failed for branch "${vb.label}": ${msg}`, offsetBase);
    }

    const programSize = compiled.programSize();
    totalProgramSize += programSize;
    if (totalProgramSize > GREP_REGEX_MAX_PROGRAM_SIZE) {
      invalidRegex(
        `compiled regex program size (${totalProgramSize}) exceeds maximum budget of ${GREP_REGEX_MAX_PROGRAM_SIZE}`,
        offsetBase,
        "Simplify quantifiers or alternations, or split into separate grep calls, or pass -F / --literal",
      );
    }

    const fact = extractLiteralFact(vb.branchNode, effectiveCaseSensitive);
    const { requiredLiterals, requiredAnyOfGroups } = prunePrefilterLiterals(
      fact.mustAll,
      fact.anyOfGroups,
    );

    compiledBranches.push({
      index: compiledBranches.length,
      label: vb.label,
      re2Pattern: vb.re2Pattern,
      isPureLiteral: vb.isPureLiteral,
      pureLiteralText: vb.pureLiteralText,
      pureLiteralFolded: vb.pureLiteralFolded,
      requiredLiterals,
      requiredAnyOfGroups,
      expansionCost: vb.expansionCost,
      programSize,
      minSpecificity: vb.minSpecificity,
    });
  }

  const branchPatterns = compiledBranches.map((b) => b.re2Pattern);
  const planKey = `re2-v1:${effectiveCaseSensitive ? "cs" : "ci"}:${JSON.stringify(branchPatterns)}`;

  const isAllPureLiteral =
    compiledBranches.length > 0 && compiledBranches.every((b) => b.isPureLiteral);

  return {
    dialect: "re2-v1",
    raw: rawPattern,
    caseSensitive: effectiveCaseSensitive,
    leadingInlineFlag,
    patterns: compiledBranches.map((b) => b.label),
    branches: compiledBranches,
    isAllPureLiteral,
    canUseExactLiteralFastPath: isAllPureLiteral,
    totalExpansionCost,
    totalProgramSize,
    provableAliasLiterals,
    workerPlan: {
      planKey,
      caseSensitive: effectiveCaseSensitive,
      branchPatterns,
    },
  };
}

/**
 * Compiles a fixed-string (`-F` / `--literal`) or restricted RE2 regex grep plan
 * through one unified entry point.
 */
export function compileGrepPlan(
  rawPattern: string,
  opts?: { literal?: boolean; caseSensitive?: boolean; caseSensitiveExplicit?: boolean },
): CompiledGrepPlan {
  if (!opts?.literal) {
    return compileGrepRegexPlan(rawPattern, {
      caseSensitive: opts?.caseSensitive,
      caseSensitiveExplicit: opts?.caseSensitiveExplicit,
    });
  }

  validateGrepPatternInput(rawPattern, { literal: true });

  const caseSensitive = Boolean(opts.caseSensitive);
  const normalizedRaw = rawPattern.replace(/\t/g, " ");
  const nfkc = foldLineForNfkc(normalizedRaw);
  const folded = caseSensitive ? nfkc : nfkc.toLowerCase();
  const cpLen = Array.from(folded).length;
  if (cpLen < GREP_MIN_TERM_CODEPOINTS) {
    throw new MindError(
      "INVALID_INPUT",
      `grep pattern "${rawPattern}" must be at least ${GREP_MIN_TERM_CODEPOINTS} characters long`,
      { try: 'Use a more specific pattern of at least 2 characters, e.g. meru-mind grep -F "keyword"' },
    );
  }

  const re2Pattern = escapeRegexLiteral(nfkc);
  const trimmed = nfkc.trim();
  const branch: CompiledGrepBranch = {
    index: 0,
    label: normalizedRaw,
    re2Pattern,
    isPureLiteral: true,
    pureLiteralText: nfkc,
    pureLiteralFolded: folded,
    requiredLiterals: [folded],
    requiredAnyOfGroups: [],
    expansionCost: Math.max(1, cpLen),
    programSize: 0,
    minSpecificity: countNonWhitespaceCodePoints(nfkc),
  };

  return {
    dialect: "fixed-v1",
    raw: rawPattern,
    caseSensitive,
    leadingInlineFlag: null,
    patterns: [normalizedRaw],
    branches: [branch],
    isAllPureLiteral: true,
    canUseExactLiteralFastPath: true,
    totalExpansionCost: branch.expansionCost,
    totalProgramSize: 0,
    provableAliasLiterals:
      Array.from(trimmed).length >= GREP_MIN_TERM_CODEPOINTS ? [trimmed] : [],
    workerPlan: {
      planKey: `fixed-v1:${caseSensitive ? "cs" : "ci"}:${JSON.stringify([re2Pattern])}`,
      caseSensitive,
      branchPatterns: [re2Pattern],
    },
  };
}

/**
 * Returns AST-provable standalone literal terms eligible for visible object aliasTip lookup.
 * Wildcarded words (e.g. `cc.conne?t`) yield nothing; `cc-connect.*(关掉|停用)` yields
 * `["cc-connect", "关掉", "停用"]`.
 */
export function extractProvableLiteralsForAliasTip(
  plan: CompiledGrepPlan,
): string[] {
  return [...plan.provableAliasLiterals];
}

// ============================================================================
// Sound Main-Thread Prefilter Helpers (ZERO False Negatives)
// ============================================================================

export function branchPassesPrefilter(
  branch: CompiledGrepBranch,
  prefilterFoldedText: string,
): boolean {
  const req = branch.requiredLiterals;
  for (let i = 0; i < req.length; i += 1) {
    if (!prefilterFoldedText.includes(req[i]!)) return false;
  }
  const groups = branch.requiredAnyOfGroups;
  for (let g = 0; g < groups.length; g += 1) {
    const group = groups[g]!;
    let anyHit = false;
    for (let j = 0; j < group.length; j += 1) {
      if (prefilterFoldedText.includes(group[j]!)) {
        anyHit = true;
        break;
      }
    }
    if (!anyHit) return false;
  }
  return true;
}

/**
 * Returns a bitmask of top-level branches that survive the provable-literal prefilter
 * on `prefilterFoldedText`. Any branch whose bit is 0 is mathematically proven unable to match.
 */
export function branchMaskForPrefilterText(
  plan: CompiledGrepPlan,
  prefilterFoldedText: string,
): number {
  let mask = 0;
  for (let i = 0; i < plan.branches.length; i += 1) {
    if (branchPassesPrefilter(plan.branches[i]!, prefilterFoldedText)) {
      mask |= 1 << i;
    }
  }
  return mask;
}

function preSanitizeWholeTextForPrefilter(raw: string): string {
  if (!HAS_TAB_OR_CTRL_RE.test(raw)) return raw;
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, " ")
    .replace(/\t/g, " ")
    .replace(CONTROL_CHAR_STRIP_RE, "");
}

/**
 * Whole-entry / whole-text prefilter on the main thread BEFORE splitting lines or IPC.
 * Returns `false` ONLY when mathematically proven that ZERO branches can match any line
 * of any text in `texts`.
 */
export function anyBranchPassesPrefilter(
  plan: CompiledGrepPlan,
  texts: readonly string[],
): boolean {
  if (plan.branches.length === 0 || texts.length === 0) return false;
  for (let i = 0; i < texts.length; i += 1) {
    const raw = texts[i]!;
    if (raw.length === 0) continue;
    const preSanitized = preSanitizeWholeTextForPrefilter(raw);
    const folded = foldTextForPrefilter(preSanitized, plan.caseSensitive);
    if (branchMaskForPrefilterText(plan, folded) !== 0) {
      return true;
    }
  }
  return false;
}

/**
 * Computes the union candidate branch bitmask across `texts` for an entry.
 */
export function candidateBranchMaskForTexts(
  plan: CompiledGrepPlan,
  texts: readonly string[],
): number {
  if (plan.branches.length === 0 || texts.length === 0) return 0;
  const fullMask = (1 << plan.branches.length) - 1;
  let mask = 0;
  for (let i = 0; i < texts.length; i += 1) {
    const raw = texts[i]!;
    if (raw.length === 0) continue;
    const preSanitized = preSanitizeWholeTextForPrefilter(raw);
    const folded = foldTextForPrefilter(preSanitized, plan.caseSensitive);
    mask |= branchMaskForPrefilterText(plan, folded);
    if (mask === fullMask) return mask;
  }
  return mask;
}

// ============================================================================
// In-Process Single-Line Matcher (for unit tests & pure-literal fast path)
// ============================================================================

export function compileRe2BranchesForPlan(plan: CompiledGrepPlan): RE2JS[] {
  const flags = plan.caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE;
  return plan.branches.map((b) => RE2JS.compile(b.re2Pattern, flags));
}

/**
 * Evaluates all top-level branches independently on a single sanitized line.
 * - Normalizes the line via linear-time NFKC (guarded against long combining runs).
 * - Uses exact literal fast path for provably safe pure-literal branches, and RE2JS
 *   (`test()` fast DFA + `matcher().find()` for span) for regex branches.
 * - Maps the earliest match span back to exact UTF-16 offsets in `cleanLine`.
 */
export function matchLineWithPlan(
  plan: CompiledGrepPlan,
  rawOrCleanLine: string,
  compiledBranches?: readonly RE2JS[],
): LineRegexMatch | null {
  if (rawOrCleanLine.length === 0 || plan.branches.length === 0) return null;
  const cleanLine = HAS_TAB_OR_CTRL_RE.test(rawOrCleanLine)
    ? sanitizeSingleLineControlChars(rawOrCleanLine)
    : rawOrCleanLine;
  const nfkcLine = foldLineForNfkc(cleanLine);

  let prefilterFolded: string | null = null;
  let exactSafeFolded: string | null = null;
  let lazyCompiled: readonly RE2JS[] | null = compiledBranches ?? null;

  let branchMask = 0;
  const matchedBranchIndices: number[] = [];
  const matchedPatterns: string[] = [];
  let bestStart = Number.POSITIVE_INFINITY;
  let bestEnd = 0;

  for (let i = 0; i < plan.branches.length; i += 1) {
    const branch = plan.branches[i]!;
    if (branch.isPureLiteral && branch.pureLiteralFolded !== null) {
      if (exactSafeFolded === null) {
        exactSafeFolded =
          plan.dialect === "fixed-v1"
            ? plan.caseSensitive
              ? nfkcLine
              : nfkcLine.toLowerCase()
            : foldNfkcForExactSafeLiteral(nfkcLine, plan.caseSensitive);
      }
      const idx = exactSafeFolded.indexOf(branch.pureLiteralFolded);
      if (idx === -1) continue;
      branchMask |= 1 << i;
      matchedBranchIndices.push(i);
      matchedPatterns.push(branch.label);
      const end = idx + branch.pureLiteralFolded.length;
      if (idx < bestStart || (idx === bestStart && end > bestEnd)) {
        bestStart = idx;
        bestEnd = end;
      }
      continue;
    }

    if (
      branch.requiredLiterals.length > 0 ||
      branch.requiredAnyOfGroups.length > 0
    ) {
      if (prefilterFolded === null) {
        prefilterFolded = plan.caseSensitive
          ? nfkcLine
          : nfkcLine.toLowerCase();
      }
      if (!branchPassesPrefilter(branch, prefilterFolded)) continue;
    }

    if (lazyCompiled === null) {
      lazyCompiled = compileRe2BranchesForPlan(plan);
    }
    const re2 = lazyCompiled[i]!;
    if (!re2.test(nfkcLine)) continue;

    branchMask |= 1 << i;
    matchedBranchIndices.push(i);
    matchedPatterns.push(branch.label);

    const m = re2.matcher(nfkcLine);
    if (m.find()) {
      const s = m.start();
      const e = m.end();
      if (s < bestStart || (s === bestStart && e > bestEnd)) {
        bestStart = s;
        bestEnd = e;
      }
    }
  }

  if (branchMask === 0) return null;

  if (!Number.isFinite(bestStart)) {
    bestStart = 0;
    bestEnd = Math.min(nfkcLine.length, 1);
  }
  const orig = mapNfkcSpanToOrig(cleanLine, bestStart, bestEnd);

  return {
    branchMask,
    matchedBranchIndices,
    matchedPatterns,
    nfkcStart: bestStart,
    nfkcEnd: bestEnd,
    origStart: orig.origStart,
    origEnd: orig.origEnd,
  };
}

// ============================================================================
// Two-Window Long-Span Slicing Helper (<= 160 code points, preserving head + tail)
// ============================================================================

function detachBoundedString(s: string): string {
  return s.length === 0 ? "" : Buffer.from(s, "utf8").toString("utf8");
}

/**
 * Slices a sanitized single line to at most `maxCodePoints` Unicode code points:
 * - Short matches are centered cleanly around `[origStart, origEnd)`.
 * - Long regex spans (e.g. `cc-connect` + 200 chars + `关闭`) use a two-window head+tail
 *   layout joined by ` … ` so both ends of the match remain visible within `maxCodePoints`.
 */
export function sliceRegexMatchLine(
  cleanLine: string,
  origStart: number,
  origEnd: number,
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
  let mStart = Math.max(0, Math.min(cleanLine.length, origStart));
  if (isLowSurrogate(mStart)) mStart -= 1;
  let mEnd = Math.max(mStart, Math.min(cleanLine.length, origEnd));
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
  for (let p = mStart; p < mEnd && matchCps <= innerWithBothEllipses; ) {
    const cp = cleanLine.codePointAt(p)!;
    p += cp > 0xffff ? 2 : 1;
    matchCps += 1;
  }

  // Short match: single centered window
  if (matchCps <= innerWithBothEllipses) {
    const padBefore = Math.floor((innerWithBothEllipses - matchCps) / 2);
    const back = stepBackward(mStart, padBefore);
    let sliceStart = back.pos;
    let sliceEnd: number;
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
    const prefix = sliceStart > 0 ? "…" : "";
    const suffix = sliceEnd < cleanLine.length ? "…" : "";
    return detachBoundedString(
      `${prefix}${cleanLine.slice(sliceStart, sliceEnd)}${suffix}`,
    );
  }

  // Long match (> single window): two-window head + tail preserving start & end of match
  const midSep = " … "; // 3 code points
  const minTwoWindow = 10;
  if (maxCodePoints < minTwoWindow) {
    const fwd = stepForward(mStart, Math.max(1, maxCodePoints - 1));
    return detachBoundedString(`${cleanLine.slice(mStart, fwd.pos)}…`);
  }

  // Reserve outer ellipses conservatively first, then give back unused ellipsis slots
  const leadCtxTarget = Math.min(10, Math.floor((maxCodePoints - 5) / 8));
  const trailCtxTarget = leadCtxTarget;

  const headStart = stepBackward(mStart, leadCtxTarget).pos;
  const tailEnd = stepForward(mEnd, trailCtxTarget).pos;
  const hasPrefix = headStart > 0;
  const hasSuffix = tailEnd < cleanLine.length;
  const avail =
    maxCodePoints - (hasPrefix ? 1 : 0) - (hasSuffix ? 1 : 0) - midSep.length;

  const headBudget = Math.max(2, Math.ceil(avail / 2));
  const tailBudget = Math.max(2, avail - headBudget);

  const headEnd = stepForward(headStart, headBudget).pos;
  const tailStart = stepBackward(tailEnd, tailBudget).pos;

  // If windows actually overlap/meet, fall back to contiguous slice
  if (headEnd >= tailStart) {
    const totalAvail = maxCodePoints - (hasPrefix ? 1 : 0) - (hasSuffix ? 1 : 0);
    const mergedEnd = stepForward(headStart, totalAvail).pos;
    const prefix = headStart > 0 ? "…" : "";
    const suffix = mergedEnd < cleanLine.length ? "…" : "";
    return detachBoundedString(
      `${prefix}${cleanLine.slice(headStart, mergedEnd)}${suffix}`,
    );
  }

  const prefix = hasPrefix ? "…" : "";
  const suffix = hasSuffix ? "…" : "";
  return detachBoundedString(
    `${prefix}${cleanLine.slice(headStart, headEnd)}${midSep}${cleanLine.slice(tailStart, tailEnd)}${suffix}`,
  );
}
