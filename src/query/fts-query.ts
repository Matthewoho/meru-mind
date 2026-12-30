import {
  findValidAliasSpansInText,
  isValidCalendarDate,
} from "../format/inactive-badges.js";
import type { DateWindowSpec } from "../ports.js";

const CJK_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/** Single source of truth for ASCII alphanumeric word characters (aligned with SQLite FTS5 unicode61, where `_` is a separator). */
export const ASCII_WORD_CLASS = "A-Za-z0-9";
/** Strict delimiter boundary class preserved for colon-only identifiers (e.g., `service:order-db`, `redis:6380`). */
export const IDENTIFIER_STRICT_BOUNDARY_CLASS = "A-Za-z0-9:/-";
/** Boundary class for pure hyphen identifiers (e.g., `agent-worker` != `agent-worker-bridge`, while matching `service:order-db` and `/foo/agent-worker`). */
export const HYPHEN_IDENTIFIER_BOUNDARY_CLASS = "A-Za-z0-9-";
/** Left delimiter boundary class for slash/path identifiers (`foo/bar`, `/baz/qux`, `repo:org/name`); `-` MUST stay LAST so it is literal, never a range operator. */
const SLASH_IDENTIFIER_LEFT_BOUNDARY_CLASS = "A-Za-z0-9:/\\uFF0F-";
/** Superset character class for 1-char passage seam padding in SeaEngine (never creates a false boundary). */
export const PASSAGE_SEAM_WORD_RE = /[A-Za-z0-9_:/-]/;

const FULLWIDTH_DELIM_SPLIT_RE = /([\uFF1A\uFE55\uFE13\uFF0F]+)/;
const FULLWIDTH_COLON_VARIANTS_RE = /[\uFF1A\uFE55\uFE13]/g;
const ALL_FULLWIDTH_DELIM_RE = /[\uFF1A\uFE55\uFE13\uFF0F]/g;

/**
 * Replaces fullwidth CJK colon/slash punctuation (`：` U+FF1A, `﹕` U+FE55, `︓` U+FE13, `／` U+FF0F)
 * 1:1 with an ASCII space for SQLite FTS5 indexing (where `:`, `/`, and spaces are all token separators).
 */
export function replaceFullwidthDelimiterPunctuation(text: string): string {
  return text.replace(ALL_FULLWIDTH_DELIM_RE, " ");
}

/**
 * Applies NFKC (and optional non-kana combining-diacritic stripping) while preserving
 * fullwidth delimiter provenance:
 * - Fullwidth colons (`：` U+FF1A, `﹕` U+FE55, `︓` U+FE13) stay canonical `\uFF1A` (never folded to ASCII `:`)
 * - Fullwidth slash (`／` U+FF0F) stays `\uFF0F` (never folded to ASCII `/`)
 *
 * Preserving provenance lets matching and highlighting simultaneously:
 * 1. Treat prose labels (`DBA：redis:6381`, `告警：order-db`) as word boundaries (never fusing into ASCII `:`/`/`), AND
 * 2. Match interior/leading fullwidth identifiers (`redis：6379`, `foo／bar`, `目录：／baz／qux`) with exact 1:1 UTF-16 offsets.
 */
export function normalizePreservingFullwidthDelimiters(
  text: string,
  stripDiacritics = false,
): string {
  const foldChunk = (chunk: string): string =>
    stripDiacritics
      ? chunk
          .normalize("NFD")
          .replace(DIACRITIC_STRIP_KEEP_KANA_RE, "")
          .normalize("NFKC")
      : chunk.normalize("NFKC");
  if (!FULLWIDTH_DELIM_SPLIT_RE.test(text)) {
    return foldChunk(text);
  }
  return text
    .split(FULLWIDTH_DELIM_SPLIT_RE)
    .map((part, idx) =>
      idx % 2 === 1
        ? part.replace(FULLWIDTH_COLON_VARIANTS_RE, "\uFF1A")
        : foldChunk(part),
    )
    .join("");
}

/**
 * Normalizes mixed CJK + Latin text for SQLite FTS5 unicode61:
 * - Preserves Latin/numeric words and exact word boundaries.
 * - Inserts spaces at CJK <-> Latin/digit boundaries so tokens never fuse.
 * - For contiguous CJK runs (Han/Hiragana/Katakana/Hangul):
 *   - L === 1: emits the single character (e.g. "锁").
 *   - L >= 2: emits overlapping 2-char bigram tokens plus the trailing character
 *     (e.g. "发布平台" -> "发布 布平 平台 台") for single-token posting lookups
 *     with zero cross-punctuation false positives.
 */
export function normalizeForFts(text: string): string {
  return replaceFullwidthDelimiterPunctuation(text)
    .normalize("NFKC")
    .replace(CJK_RUN_RE, (run) => {
      const chars = Array.from(run);
      if (chars.length === 1) {
        return ` ${chars[0]!} `;
      }
      const tokens: string[] = [];
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.push(`${chars[i]!}${chars[i + 1]!}`);
      }
      tokens.push(chars[chars.length - 1]!);
      return ` ${tokens.join(" ")} `;
    })
    .replace(/\s+/g, " ")
    .trim();
}

const EN_STOPWORDS = new Set([
  "find",
  "search",
  "about",
  "related",
  "show",
  "list",
  "get",
  "what",
  "is",
  "are",
  "the",
  "for",
  "of",
  "in",
  "on",
  "to",
  "with",
  "check",
  "look",
  "lookup",
  "query",
  "please",
  "tell",
  "me",
  "a",
  "an",
  "how",
  "why",
  "when",
  "where",
  "who",
  "which",
  "can",
  "could",
  "should",
  "would",
  "may",
  "do",
  "does",
  "did",
  "was",
  "were",
  "be",
  "been",
  "being",
  "i",
  "we",
  "you",
  "my",
  "our",
  "this",
  "that",
  "it",
  "its",
]);

/** Unambiguous CJK question modal patterns stripped BEFORE bigram generation (longest-first; never strips standalone negations like 不能/不要). */
const CJK_QUESTION_MODALS: readonly string[] = [
  "可不可以",
  "能不能",
  "要不要",
  "是不是",
  "行不行",
  "有没有",
  "是否",
];

/** Standalone length-1 CJK particles dropped ONLY when separated and >=1 concrete concept remains */
const CJK_STANDALONE_PARTICLES = new Set([
  "把",
  "从",
  "的",
  "了",
  "吗",
  "呢",
  "啊",
  "在",
  "里",
  "给",
  "被",
  "将",
]);

/** Complete 2-char CJK filler bigrams filtered ONLY after generating overlapping bigrams from intact segments */
const CJK_BIGRAM_STOPWORDS = new Set([
  "什么",
  "为什",
  "上次",
  "现在",
  "已经",
  "关于",
  "相关",
  "一下",
  "查一",
  "查找",
  "搜索",
  "查询",
  "帮我",
  "请问",
  "看看",
  "有没",
  "怎么",
  "如何",
  "哪些",
  "可以",
  "应该",
  "需要",
  "还是",
  "或者",
  "以及",
  "的是",
  "了吗",
  "了没",
]);

const SEGMENT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|(?<![A-Za-z0-9:/-])\/[A-Za-z0-9_]+(?:[-/:.][A-Za-z0-9_]+)*|[A-Za-z0-9_]+(?:(?::\/\/|[-/:.])[A-Za-z0-9_]+)*/gu;

export const CJK_COVERAGE_THRESHOLD = 0.75;
/** Max total inserted CJK characters allowed between ordered >=2-char blocks in an intact CJK run (v0.9.2). */
export const CJK_COMPOUND_MAX_INSERTIONS = 4;

export interface ConceptTextEvaluation {
  /** Continuous coverage score in [0, 1] (bigram ratio for CJK, 0 or 1 for non-CJK) */
  ratio: number;
  /** Unified coverage verdict (bigram ratio >= threshold OR bounded ordered CJK compound alignment) */
  covered: boolean;
  /** Active structural units matched (non-seam CJK bigrams, or 0/1 for non-CJK/alias). */
  matchedUnits?: number;
  /** Total active structural units (non-seam CJK bigrams, or 1 for non-CJK/alias). */
  totalUnits?: number;
}

export interface SearchAliasExpansionInput {
  /** Exact matched alias text (segmented out before CJK/Latin concept building). */
  matchedAlias: string;
  /** Alternative surface forms (canonical name, normalized name, other explicit non-path aliases). */
  alternatives: string[];
  /** Optional resolved visible object ID for bounded object-linked candidate recall. */
  objectId?: string;
  /** Optional canonical object ref (`<kind>:<name>`). */
  objectRef?: string;
}

export interface SearchConcept {
  raw: string;
  ftsPhrase: string;
  /** Retained terms for matching (2-char bigrams for CJK len>=3, [raw] for len 1-2 or non-CJK) */
  terms: string[];
  /** Present on CJK concepts: intact non-filler character runs (after stopword/modal masking) used for coherence & absent-span detection. */
  cjkRuns?: string[];
  /** Optional branch-and-bound pre-filter needles (e.g. longest subtoken for multi-word snake_case concepts) */
  prefilterTerms?: string[];
  /** Boundary-aware regex for non-CJK concepts (reused by snippet span matcher so display matches scoring) */
  matchRegex?: RegExp;
  /** FTS5 expression for this concept: `"t"`, `"c"*`, or `("b1" OR "b2" ...)` */
  ftsGroupExpr: string;
  isCjk: boolean;
  isIdentifier: boolean;
  /** Present on alias-bridged concepts: resolved visible object ID. */
  aliasObjectId?: string;
  /** Present on alias-bridged concepts: resolved canonical object ref. */
  aliasObjectRef?: string;
  /** Present on alias-bridged concepts: expanded lexical surface variants. */
  aliasVariants?: string[];
  /** Continuous coverage score in [0, 1]; optional pre-lowercased text and per-term IDF*coh weights */
  scoreText(
    text: string,
    lowerText?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): number;
  /** Single-pass evaluation returning both continuous ratio and unified coverage verdict */
  evaluateText(
    text: string,
    lowerText?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): ConceptTextEvaluation;
  /** Covered per unified coverage rule (>= 0.75 or ordered CJK compound for intact L>=4 runs; 1.0 for non-CJK) */
  matchText(
    text: string,
    lowerText?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): boolean;
  /** Present on identifier concepts: true iff the identifier pattern occurs without strict boundaries (used to reject vector lookalike collisions). */
  matchesUnbounded?(text: string): boolean;
}

export interface DateConcept {
  raw: string;
  year: number | null;
  month: number;
  day: number;
  /** Canonical display label, e.g. "2026-10-10" or "10-10" */
  label: string;
  /** ±1 calendar day UTC window spec */
  window: DateWindowSpec;
  /** Canonical FTS5 OR expression covering padded/unpadded ISO, ISO-T prefix, and Chinese 日/号 prefix phrases */
  ftsLiteralExpr: string;
  /** True iff occurredAt UTC date prefix falls within ±1 calendar day */
  matchOccurredAt(occurredAt: string | null): boolean;
  /** True iff body/title text matches any literal variant accepted by ftsLiteralExpr */
  matchLiteralText(text: string): boolean;
}

export interface ParsedSearchQuery {
  concepts: SearchConcept[];
  /** Pass 1 (AND across all concepts; multi-bigram CJK uses OR inside parenthesized group) */
  ftsAndExpression: string | null;
  /** Pass 2 (OR across all concepts/bigrams) */
  ftsOrExpression: string | null;
  /** Backward-compatible alias for ftsOrExpression */
  ftsExpression: string | null;
  hasIdentifiers: boolean;
  /** Present ONLY when parseSearchQuery is called with { extractDates: true } */
  dateConcepts?: DateConcept[];
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcYmd(ms: number): string {
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function formatUtcMd(ms: number): string {
  const dt = new Date(ms);
  return `${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/**
 * Canonical FTS5 literal expression for a parsed date concept:
 * - Full Cartesian product of padded/unpadded month & day
 * - ISO numeric + ISO timestamp T-prefix (`"2026 10 10t"*`) when year is specified
 * - Chinese `YYYY 年 M 月 D 日/号*` (when year specified) + `M 月 D 日/号*` (always),
 *   using FTS5 prefix-phrase idiom to match contiguous `"10月10日上线"` and `日`↔`号`.
 */
export function buildDateLiteralFtsExpr(dc: {
  year: number | null;
  month: number;
  day: number;
}): string {
  const mVariants = Array.from(new Set([String(dc.month), pad2(dc.month)]));
  const dVariants = Array.from(new Set([String(dc.day), pad2(dc.day)]));
  const clauses: string[] = [];
  const seen = new Set<string>();
  const add = (expr: string) => {
    if (!seen.has(expr)) {
      seen.add(expr);
      clauses.push(expr);
    }
  };

  if (dc.year !== null) {
    const y = String(dc.year);
    for (const m of mVariants) {
      for (const d of dVariants) {
        add(`"${y} ${m} ${d}"`);
        add(`"${y} ${m} ${d}t"*`);
        add(`"${y} 年 ${m} 月 ${d} 日"*`);
        add(`"${y} 年 ${m} 月 ${d} 号"*`);
      }
    }
  }
  for (const m of mVariants) {
    for (const d of dVariants) {
      add(`"${m} 月 ${d} 日"*`);
      add(`"${m} 月 ${d} 号"*`);
    }
  }

  return clauses.join(" OR ");
}

function makeDateConcept(
  raw: string,
  year: number | null,
  month: number,
  day: number,
): DateConcept {
  const DAY_MS = 86_400_000;
  let window: DateWindowSpec;
  let matchOccurredAt: (occurredAt: string | null) => boolean;

  if (year !== null) {
    const centerMs = Date.UTC(year, month - 1, day);
    const startDate = formatUtcYmd(centerMs - DAY_MS);
    const endDate = formatUtcYmd(centerMs + DAY_MS);
    window = { startDate, endDate };
    matchOccurredAt = (occurredAt: string | null): boolean => {
      if (!occurredAt || occurredAt.length < 10) return false;
      const prefix = occurredAt.slice(0, 10);
      return prefix >= startDate && prefix <= endDate;
    };
  } else {
    const mdSet = new Set<string>();
    for (const refYear of [2024, 2025]) {
      if (!isValidCalendarDate(refYear, month, day)) continue;
      const centerMs = Date.UTC(refYear, month - 1, day);
      mdSet.add(formatUtcMd(centerMs - DAY_MS));
      mdSet.add(formatUtcMd(centerMs));
      mdSet.add(formatUtcMd(centerMs + DAY_MS));
    }
    const monthDays = Array.from(mdSet).sort();
    window = { monthDays };
    matchOccurredAt = (occurredAt: string | null): boolean => {
      if (!occurredAt || occurredAt.length < 10) return false;
      return mdSet.has(occurredAt.slice(5, 10));
    };
  }

  const label =
    year !== null
      ? `${year}-${pad2(month)}-${pad2(day)}`
      : `${pad2(month)}-${pad2(day)}`;
  const ftsLiteralExpr = buildDateLiteralFtsExpr({ year, month, day });

  const mPat = month < 10 ? `0?${month}` : String(month);
  const dPat = day < 10 ? `0?${day}` : String(day);

  const isoBodyRe =
    year !== null
      ? new RegExp(
          `(?<!\\d)${year}[-/\\uFF0F.\\s]${mPat}[-/\\uFF0F.\\s]${dPat}(?!\\d)`,
          "i",
        )
      : null;
  const cnFullBodyRe =
    year !== null
      ? new RegExp(`(?<!\\d)${year}\\s*年\\s*${mPat}\\s*月\\s*${dPat}\\s*[日号]`)
      : null;
  const cnMdBodyRe = new RegExp(
    `(?<!\\d)${mPat}\\s*月\\s*${dPat}\\s*[日号]`,
    "g",
  );
  const numericMdBodyRe =
    year === null
      ? new RegExp(
          `(?<!\\d)${mPat}[-/\\uFF0F]${dPat}(?!\\d|[-/\\uFF0F]\\d)`,
        )
      : null;

  const matchLiteralText = (text: string): boolean => {
    if (!text) return false;
    if (year !== null) {
      if (isoBodyRe!.test(text)) return true;
      if (cnFullBodyRe!.test(text)) return true;
      cnMdBodyRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = cnMdBodyRe.exec(text)) !== null) {
        const before = text.slice(Math.max(0, m.index - 12), m.index);
        const yearPrefix = /(\d{4})\s*年\s*$/.exec(before);
        if (yearPrefix && Number.parseInt(yearPrefix[1]!, 10) !== year) {
          continue;
        }
        return true;
      }
      return false;
    }
    cnMdBodyRe.lastIndex = 0;
    if (cnMdBodyRe.test(text)) return true;
    if (numericMdBodyRe!.test(text)) return true;
    return false;
  };

  return {
    raw,
    year,
    month,
    day,
    label,
    window,
    ftsLiteralExpr,
    matchOccurredAt,
    matchLiteralText,
  };
}

const QUERY_ISO_DATE_RE =
  /(?<![A-Za-z0-9_./:-])(\d{4})-(\d{1,2})-(\d{1,2})(?![A-Za-z0-9_/-]|[.:][A-Za-z0-9_/-])/g;
const QUERY_CN_FULL_DATE_RE =
  /(?<![0-9])(\d{4})年(\d{1,2})月(\d{1,2})[日号]/g;
const QUERY_CN_MD_DATE_RE = /(?<![0-9])(\d{1,2})月(\d{1,2})[日号]/g;

function extractDateConceptsFromQuery(rawQuery: string): {
  strippedQuery: string;
  dateConcepts: DateConcept[];
} {
  const found: Array<{ index: number; concept: DateConcept }> = [];
  const seenLabels = new Set<string>();
  let working = rawQuery;

  working = working.replace(
    QUERY_ISO_DATE_RE,
    (match, yStr: string, mStr: string, dStr: string, offset: number) => {
      const year = Number.parseInt(yStr, 10);
      const month = Number.parseInt(mStr, 10);
      const day = Number.parseInt(dStr, 10);
      if (!isValidCalendarDate(year, month, day)) return match;
      const dc = makeDateConcept(match, year, month, day);
      if (!seenLabels.has(dc.label)) {
        seenLabels.add(dc.label);
        found.push({ index: offset, concept: dc });
      }
      return " ";
    },
  );

  working = working.replace(
    QUERY_CN_FULL_DATE_RE,
    (match, yStr: string, mStr: string, dStr: string, offset: number) => {
      const year = Number.parseInt(yStr, 10);
      const month = Number.parseInt(mStr, 10);
      const day = Number.parseInt(dStr, 10);
      if (!isValidCalendarDate(year, month, day)) return match;
      const dc = makeDateConcept(match, year, month, day);
      if (!seenLabels.has(dc.label)) {
        seenLabels.add(dc.label);
        found.push({ index: offset, concept: dc });
      }
      return " ";
    },
  );

  working = working.replace(
    QUERY_CN_MD_DATE_RE,
    (match, mStr: string, dStr: string, offset: number) => {
      const month = Number.parseInt(mStr, 10);
      const day = Number.parseInt(dStr, 10);
      if (!isValidCalendarDate(2024, month, day)) return match;
      const dc = makeDateConcept(match, null, month, day);
      if (!seenLabels.has(dc.label)) {
        seenLabels.add(dc.label);
        found.push({ index: offset, concept: dc });
      }
      return " ";
    },
  );

  found.sort((a, b) => a.index - b.index);
  return {
    strippedQuery: working,
    dateConcepts: found.map((f) => f.concept),
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function quoteFtsPhrase(phrase: string): string {
  return `"${phrase.replace(/"/g, '""')}"`;
}

export interface DiacriticFoldMap {
  folded: string;
  startMap: number[];
  endMap: number[];
}

const COMBINING_MARK_SINGLE_RE = /^[\p{Mn}\uFF9E\uFF9F]$/u;
const DIACRITIC_STRIP_KEEP_KANA_RE = /(?![\u3099\u309A])\p{Mn}/gu;

/**
 * Folds non-kana combining diacritics + NFKC while preserving exact half-open
 * UTF-16 source ranges `[startMap[mStart], endMap[mEnd - 1]]` for every
 * UTF-16 code unit emitted into `folded`.
 *
 * Groups each base code point with any immediately following `\p{Mn}` combining
 * marks into one source cluster so trailing combining marks (`e\u0301`),
 * surrogate pairs (`😀`), NFKC ligatures (`ﬁ` -> `fi`), and Japanese kana
 * voicing marks (`\u3099`/`\u309A`, e.g. `が`) all map with exact UTF-16 fidelity.
 */
export function buildDiacriticFoldMap(text: string): DiacriticFoldMap {
  const parts: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];

  for (let i = 0; i < text.length; ) {
    const clusterStart = i;
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;

    while (i < text.length) {
      const nextCp = text.codePointAt(i)!;
      const nextStep = nextCp > 0xffff ? 2 : 1;
      const nextCh = text.slice(i, i + nextStep);
      if (!COMBINING_MARK_SINGLE_RE.test(nextCh)) break;
      i += nextStep;
    }

    const clusterEnd = i;
    const cluster = text.slice(clusterStart, clusterEnd);
    const foldedCluster = normalizePreservingFullwidthDelimiters(cluster, true);

    if (foldedCluster.length > 0) {
      parts.push(foldedCluster);
      for (let j = 0; j < foldedCluster.length; j += 1) {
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

export function formatCjkFtsTerm(term: string): string {
  const chars = Array.from(term);
  if (chars.length === 1) {
    return `${quoteFtsPhrase(term)}*`;
  }
  return quoteFtsPhrase(term);
}

function generateOverlappingBigrams(segment: string): string[] {
  const chars = Array.from(segment);
  if (chars.length <= 2) return [segment];
  const bigrams: string[] = [];
  for (let i = 0; i <= chars.length - 2; i += 1) {
    bigrams.push(`${chars[i]!}${chars[i + 1]!}`);
  }
  return bigrams;
}

interface CjkExtractedInfo {
  terms: string[];
  runs: string[];
  hasMask: boolean;
}

/**
 * Splits a contiguous CJK run on unambiguous question modals and stopword bigrams before generating
 * overlapping bigrams so stopword/modal removal never leaves cross-boundary seam garbage
 * (e.g. `"怎么发生产"` -> `["发生", "生产"]`, `"能不能开海外加速"` -> `["开海", "海外", "外加", "加速"]`,
 * never `"么发"` or `"能开"`). Single-character leftover runs are kept unless they are standalone particles.
 */
function extractCjkNonFillerInfo(segment: string): CjkExtractedInfo {
  const chars = Array.from(segment);
  if (chars.length === 1) {
    if (CJK_STANDALONE_PARTICLES.has(segment)) {
      return { terms: [], runs: [], hasMask: true };
    }
    return { terms: [segment], runs: [segment], hasMask: false };
  }
  const masked = new Array<boolean>(chars.length).fill(false);
  let hasMask = false;

  // 1. Mask unambiguous CJK question modal patterns (longest-first, e.g. 可不可以, 能不能, 是否)
  for (let i = 0; i < chars.length; i += 1) {
    for (const modal of CJK_QUESTION_MODALS) {
      const mChars = Array.from(modal);
      const mLen = mChars.length;
      if (i + mLen > chars.length) continue;
      let match = true;
      for (let k = 0; k < mLen; k += 1) {
        if (chars[i + k] !== mChars[k]) {
          match = false;
          break;
        }
      }
      if (match) {
        for (let k = 0; k < mLen; k += 1) {
          masked[i + k] = true;
        }
        hasMask = true;
        break;
      }
    }
  }

  // 2. Mask 2-char CJK stopword bigrams
  if (chars.length === 2) {
    if (!hasMask && CJK_BIGRAM_STOPWORDS.has(segment)) {
      return { terms: [], runs: [], hasMask: true };
    }
  } else {
    for (let i = 0; i <= chars.length - 2; i += 1) {
      if (CJK_BIGRAM_STOPWORDS.has(`${chars[i]!}${chars[i + 1]!}`)) {
        masked[i] = true;
        masked[i + 1] = true;
        hasMask = true;
      }
    }
  }

  const terms: string[] = [];
  const runs: string[] = [];
  const seen = new Set<string>();
  let runStart = -1;
  const flushRun = (end: number): void => {
    if (runStart < 0) return;
    const len = end - runStart;
    if (len === 1) {
      const ch = chars[runStart]!;
      if (!CJK_STANDALONE_PARTICLES.has(ch)) {
        runs.push(ch);
        if (!seen.has(ch)) {
          seen.add(ch);
          terms.push(ch);
        }
      }
    } else if (len >= 2) {
      runs.push(chars.slice(runStart, end).join(""));
      for (let j = runStart; j <= end - 2; j += 1) {
        const bg = `${chars[j]!}${chars[j + 1]!}`;
        if (!seen.has(bg)) {
          seen.add(bg);
          terms.push(bg);
        }
      }
    }
    runStart = -1;
  };
  for (let i = 0; i < chars.length; i += 1) {
    if (masked[i]) {
      flushRun(i);
    } else if (runStart < 0) {
      runStart = i;
    }
  }
  flushRun(chars.length);
  return { terms, runs, hasMask };
}

function extractCjkNonFillerTerms(segment: string): string[] {
  return extractCjkNonFillerInfo(segment).terms;
}

function isCjkCodePoint(cp: number, ch: string): boolean {
  if (cp < 0x1100) return false;
  if (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0x3041 && cp <= 0x3096) ||
    (cp >= 0x30a1 && cp <= 0x30fa)
  ) {
    return true;
  }
  return CJK_CHAR_RE.test(ch);
}

/**
 * Supplemental ordered compound coverage for intact CJK runs (L >= 4, untouched by stopword masking):
 * checks whether `qChars` can be partitioned into contiguous blocks of length >= 2 that appear
 * in-order, non-overlapping, inside a SINGLE contiguous CJK run in `lowerText`, with at most
 * `CJK_COMPOUND_MAX_INSERTIONS` total inserted CJK characters between blocks.
 * Any non-CJK character (whitespace, newline `\n`, punctuation, Latin/digit) immediately terminates
 * the candidate run so cross-field stitching and punctuation-bridged false positives never trigger.
 */
function matchesOrderedCjkCompound(
  lowerText: string,
  qChars: readonly string[],
  qBigrams: readonly string[],
  qPrefixUtf16: Int32Array,
  firstBigram: string,
  lastBigram: string,
  firstCharUtf16Len: number,
): boolean {
  const qLen = qChars.length;
  if (qLen < 4) return false;

  const firstPos = lowerText.indexOf(firstBigram, 0);
  if (firstPos === -1) return false;

  const lastIdx = qLen - 2;
  const lastMinDelta = qPrefixUtf16[lastIdx]!;
  const lastMaxDelta = lastMinDelta + CJK_COMPOUND_MAX_INSERTIONS * 2;
  let lastBgPos = lowerText.indexOf(lastBigram, firstPos + lastMinDelta);
  if (lastBgPos === -1) return false;

  // Necessary-condition theorem (O(L)): because every block has length >= 2,
  // every character position m in 0..qLen-1 must belong to at least one present
  // bigram (`bgPresent[m-1] || bgPresent[m]`).
  const bgCount = qLen - 1;
  const bgPresent = new Uint8Array(bgCount);
  bgPresent[0] = 1;
  bgPresent[lastIdx] = 1;
  const bgCache = new Map<string, number>();
  bgCache.set(firstBigram, 1);
  bgCache.set(lastBigram, 1);
  const interiorSearchStart = firstPos + firstCharUtf16Len;
  for (let m = 1; m < lastIdx; m += 1) {
    const bg = qBigrams[m]!;
    let present = bgCache.get(bg);
    if (present === undefined) {
      present = lowerText.indexOf(bg, interiorSearchStart) !== -1 ? 1 : 0;
      bgCache.set(bg, present);
    }
    bgPresent[m] = present;
    if (present === 0 && bgPresent[m - 1] === 0) {
      return false;
    }
  }

  // Mandatory interior anchor: any present bigram adjacent to an absent bigram MUST
  // appear at character offset [m, m + CJK_COMPOUND_MAX_INSERTIONS] in every valid match.
  let extraAnchor:
    | {
        idx: number;
        bg: string;
        c0: string;
        c1: string;
        minDelta: number;
        maxDelta: number;
        pos: number;
      }
    | null = null;
  for (let m = lastIdx - 1; m >= 1; m -= 1) {
    if (
      bgPresent[m] === 1 &&
      (bgPresent[m - 1] === 0 || bgPresent[m + 1] === 0)
    ) {
      const bg = qBigrams[m]!;
      const minDelta = qPrefixUtf16[m]!;
      const maxDelta = minDelta + CJK_COMPOUND_MAX_INSERTIONS * 2;
      const anchorPos = lowerText.indexOf(bg, firstPos + minDelta);
      if (anchorPos === -1) return false;
      if (
        !extraAnchor ||
        (bg !== firstBigram && extraAnchor.bg === firstBigram) ||
        anchorPos > extraAnchor.pos
      ) {
        extraAnchor = {
          idx: m,
          bg,
          c0: qChars[m]!,
          c1: qChars[m + 1]!,
          minDelta,
          maxDelta,
          pos: anchorPos,
        };
      }
    }
  }

  const maxWindow = qLen + CJK_COMPOUND_MAX_INSERTIONS;
  const ready = new Uint8Array(qLen + 1);
  const windowChars: string[] = [];
  const qLast0 = qChars[lastIdx]!;
  const qLast1 = qChars[lastIdx + 1]!;
  let pos = firstPos;

  while (pos !== -1) {
    if (lastBgPos < pos + lastMinDelta) {
      lastBgPos = lowerText.indexOf(lastBigram, pos + lastMinDelta);
      if (lastBgPos === -1) return false;
    }
    if (lastBgPos - pos > lastMaxDelta) {
      const jumpTo = Math.max(pos + firstCharUtf16Len, lastBgPos - lastMaxDelta);
      pos = lowerText.indexOf(firstBigram, jumpTo);
      continue;
    }
    if (extraAnchor) {
      if (extraAnchor.pos < pos + extraAnchor.minDelta) {
        extraAnchor.pos = lowerText.indexOf(
          extraAnchor.bg,
          pos + extraAnchor.minDelta,
        );
        if (extraAnchor.pos === -1) return false;
      }
      if (extraAnchor.pos - pos > extraAnchor.maxDelta) {
        const jumpTo = Math.max(
          pos + firstCharUtf16Len,
          extraAnchor.pos - extraAnchor.maxDelta,
        );
        pos = lowerText.indexOf(firstBigram, jumpTo);
        continue;
      }
    }

    windowChars.length = 0;
    let cursor = pos;
    while (cursor < lowerText.length && windowChars.length < maxWindow) {
      const cp = lowerText.codePointAt(cursor)!;
      const ch = String.fromCodePoint(cp);
      if (!isCjkCodePoint(cp, ch)) break;
      windowChars.push(ch);
      cursor += cp > 0xffff ? 2 : 1;
    }

    const wLen = windowChars.length;
    if (wLen >= qLen) {
      let hasTailBigram = false;
      for (let t = lastIdx; t <= wLen - 2; t += 1) {
        if (windowChars[t] === qLast0 && windowChars[t + 1] === qLast1) {
          hasTailBigram = true;
          break;
        }
      }
      if (hasTailBigram && extraAnchor) {
        let hasExtra = false;
        const maxT = Math.min(
          wLen - 2,
          extraAnchor.idx + CJK_COMPOUND_MAX_INSERTIONS,
        );
        for (let t = extraAnchor.idx; t <= maxT; t += 1) {
          if (
            windowChars[t] === extraAnchor.c0 &&
            windowChars[t + 1] === extraAnchor.c1
          ) {
            hasExtra = true;
            break;
          }
        }
        if (!hasExtra) hasTailBigram = false;
      }
      if (hasTailBigram) {
        ready.fill(0);
        // Initial >=2-char block matches windowChars[0..1] === qChars[0..1] with gap 0.
        ready[2] = 1;
        for (let i = 2; i < qLen; i += 1) {
          const mask = ready[i]!;
          if (mask === 0) {
            if (ready[i + 1] === 0) break;
            continue;
          }
          const qc = qChars[i]!;
          const canStartBlock = i + 2 <= qLen;
          const qNext = canStartBlock ? qChars[i + 1]! : "";
          for (let g = 0; g <= CJK_COMPOUND_MAX_INSERTIONS; g += 1) {
            if ((mask & (1 << g)) === 0) continue;
            // Extend the current (>=2-char) block by 1 char with zero additional gap.
            const tExtend = i + g;
            if (tExtend < wLen && windowChars[tExtend] === qc) {
              ready[i + 1] = ready[i + 1]! | (1 << g);
            }
            // Close the current block and open a new >=2-char block after >=1 inserted CJK char.
            if (canStartBlock) {
              for (let g2 = g + 1; g2 <= CJK_COMPOUND_MAX_INSERTIONS; g2 += 1) {
                const tStart = i + g2;
                if (tStart + 1 >= wLen) break;
                if (
                  windowChars[tStart] === qc &&
                  windowChars[tStart + 1] === qNext
                ) {
                  ready[i + 2] = ready[i + 2]! | (1 << g2);
                }
              }
            }
          }
        }
        if (ready[qLen] !== 0) {
          return true;
        }
      }
    }

    pos = lowerText.indexOf(firstBigram, pos + firstCharUtf16Len);
  }
  return false;
}

function makeCjkConcept(raw: string): SearchConcept | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const chars = Array.from(trimmed);

  const extracted = extractCjkNonFillerInfo(trimmed);
  const hasStopwordMask = extracted.hasMask;

  let terms: string[];
  let cjkRuns: string[];
  if (chars.length <= 2) {
    terms = [trimmed];
    cjkRuns = [trimmed];
  } else if (extracted.terms.length > 0) {
    terms = extracted.terms;
    cjkRuns = extracted.runs;
  } else {
    terms = Array.from(new Set(generateOverlappingBigrams(trimmed)));
    cjkRuns = [trimmed];
  }

  const ftsPhrase = terms.join(" ");
  const lowerRaw = trimmed.toLowerCase();
  const lowerChars = Array.from(lowerRaw);
  const canTryCompoundCoverage = lowerChars.length >= 4 && !hasStopwordMask;
  const compoundBigrams: string[] = [];
  const compoundPrefixUtf16 = canTryCompoundCoverage
    ? new Int32Array(lowerChars.length)
    : new Int32Array(0);
  if (canTryCompoundCoverage) {
    for (let i = 0; i < lowerChars.length - 1; i += 1) {
      compoundBigrams.push(`${lowerChars[i]!}${lowerChars[i + 1]!}`);
    }
    for (let i = 1; i < lowerChars.length; i += 1) {
      compoundPrefixUtf16[i] =
        compoundPrefixUtf16[i - 1]! + lowerChars[i - 1]!.length;
    }
  }
  const firstBigram = canTryCompoundCoverage ? compoundBigrams[0]! : "";
  const lastBigram = canTryCompoundCoverage
    ? compoundBigrams[compoundBigrams.length - 1]!
    : "";
  const firstCharUtf16Len = canTryCompoundCoverage ? lowerChars[0]!.length : 1;
  const lowerTerms = terms.map((t) => t.toLowerCase());
  const ftsTokens = terms.map((t) => formatCjkFtsTerm(t));
  const ftsGroupExpr =
    ftsTokens.length === 1 ? ftsTokens[0]! : `(${ftsTokens.join(" OR ")})`;

  // For long CJK concepts (>64 unique terms), index 2-code-unit bigrams (packed 32-bit UTF-16)
  // and 1-code-unit leftovers in O(docLen) with zero substring allocations, checking only rare
  // non-BMP surrogate-pair bigrams (e.g. `𠮷`) via `includes` so a single surrogate char or
  // 1-char leftover NEVER drops the entire query off the fast path.
  let termIdxByPair: Map<number, number> | null = null;
  let termIdxBySingle: Map<number, number> | null = null;
  let extraTermIndices: number[] = [];
  let seenEpoch: Int32Array | null = null;
  let curEpoch = 0;
  let cachedWeightsRef: ReadonlyMap<string, number> | null = null;
  let cachedWeightsSize = -1;
  let cachedWeightsArr: Float64Array | null = null;
  let cachedTotalWeight = 0;
  let cachedActiveTermCount = lowerTerms.length;
  if (lowerTerms.length > 64) {
    const pairMap = new Map<number, number>();
    const singleMap = new Map<number, number>();
    const extras: number[] = [];
    for (let i = 0; i < lowerTerms.length; i += 1) {
      const t = lowerTerms[i]!;
      if (t.length === 2) {
        const key = (t.charCodeAt(0) << 16) | t.charCodeAt(1);
        if (!pairMap.has(key)) {
          pairMap.set(key, i);
        } else {
          extras.push(i);
        }
      } else if (t.length === 1) {
        const key = t.charCodeAt(0);
        if (!singleMap.has(key)) {
          singleMap.set(key, i);
        } else {
          extras.push(i);
        }
      } else {
        extras.push(i);
      }
    }
    if (pairMap.size > 0 || singleMap.size > 0) {
      termIdxByPair = pairMap.size > 0 ? pairMap : null;
      termIdxBySingle = singleMap.size > 0 ? singleMap : null;
      extraTermIndices = extras;
      seenEpoch = new Int32Array(lowerTerms.length);
    }
  }

  const evaluateBigramMatchesFast = (
    lowerText: string,
    termWeights?: ReadonlyMap<string, number>,
  ): {
    matchedCount: number;
    matchedActiveCount: number;
    activeTermCount: number;
    matchedWeight: number;
    totalWeight: number;
  } | null => {
    if ((!termIdxByPair && !termIdxBySingle) || !seenEpoch) return null;
    const useWeights = Boolean(termWeights && termWeights.size > 0);
    let weightsArr: Float64Array | null = null;
    let totalWeight = lowerTerms.length;
    let activeTermCount = lowerTerms.length;
    if (useWeights && termWeights) {
      if (
        cachedWeightsRef !== termWeights ||
        cachedWeightsSize !== termWeights.size ||
        !cachedWeightsArr
      ) {
        const arr = new Float64Array(lowerTerms.length);
        let tw = 0;
        let act = 0;
        for (let i = 0; i < lowerTerms.length; i += 1) {
          const w =
            termWeights.get(terms[i]!) ?? termWeights.get(lowerTerms[i]!) ?? 1;
          arr[i] = w;
          tw += w;
          if (w > 0) act += 1;
        }
        cachedWeightsRef = termWeights;
        cachedWeightsSize = termWeights.size;
        cachedWeightsArr = arr;
        cachedTotalWeight = tw;
        cachedActiveTermCount = act;
      }
      weightsArr = cachedWeightsArr;
      totalWeight = cachedTotalWeight;
      activeTermCount = cachedActiveTermCount;
    }

    curEpoch += 1;
    if (curEpoch >= 0x7fffffff) {
      seenEpoch.fill(0);
      curEpoch = 1;
    }
    const epoch = curEpoch;
    let matchedCount = 0;
    let matchedActiveCount = 0;
    let matchedWeight = 0;
    const len = lowerText.length;
    if (termIdxByPair && !termIdxBySingle) {
      for (let p = 0; p < len - 1; p += 1) {
        const key =
          (lowerText.charCodeAt(p) << 16) | lowerText.charCodeAt(p + 1);
        const idx = termIdxByPair.get(key);
        if (idx !== undefined && seenEpoch[idx] !== epoch) {
          seenEpoch[idx] = epoch;
          matchedCount += 1;
          const w = weightsArr ? weightsArr[idx]! : 1;
          if (w > 0) matchedActiveCount += 1;
          matchedWeight += w;
        }
      }
    } else {
      for (let p = 0; p < len; p += 1) {
        const c0 = lowerText.charCodeAt(p);
        if (termIdxByPair && p < len - 1) {
          const key = (c0 << 16) | lowerText.charCodeAt(p + 1);
          const idx = termIdxByPair.get(key);
          if (idx !== undefined && seenEpoch[idx] !== epoch) {
            seenEpoch[idx] = epoch;
            matchedCount += 1;
            const w = weightsArr ? weightsArr[idx]! : 1;
            if (w > 0) matchedActiveCount += 1;
            matchedWeight += w;
          }
        }
        if (termIdxBySingle) {
          const sIdx = termIdxBySingle.get(c0);
          if (sIdx !== undefined && seenEpoch[sIdx] !== epoch) {
            seenEpoch[sIdx] = epoch;
            matchedCount += 1;
            const w = weightsArr ? weightsArr[sIdx]! : 1;
            if (w > 0) matchedActiveCount += 1;
            matchedWeight += w;
          }
        }
      }
    }
    for (let ei = 0; ei < extraTermIndices.length; ei += 1) {
      const idx = extraTermIndices[ei]!;
      if (seenEpoch[idx] !== epoch && lowerText.includes(lowerTerms[idx]!)) {
        seenEpoch[idx] = epoch;
        matchedCount += 1;
        const w = weightsArr ? weightsArr[idx]! : 1;
        if (w > 0) matchedActiveCount += 1;
        matchedWeight += w;
      }
    }
    return {
      matchedCount,
      matchedActiveCount,
      activeTermCount,
      matchedWeight,
      totalWeight,
    };
  };

  const scoreText = (
    text: string,
    preLower?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): number => {
    const lowerText = preLower ?? text.toLowerCase();
    if (lowerText.includes(lowerRaw)) {
      return 1.0;
    }
    if (lowerTerms.length === 1) {
      return lowerText.includes(lowerTerms[0]!) ? 1.0 : 0.0;
    }
    const fast = evaluateBigramMatchesFast(lowerText, termWeights);
    if (fast) {
      return fast.totalWeight > 0 ? fast.matchedWeight / fast.totalWeight : 0.0;
    }
    if (termWeights && termWeights.size > 0) {
      let matchedWeight = 0;
      let totalWeight = 0;
      for (let i = 0; i < lowerTerms.length; i += 1) {
        const bg = lowerTerms[i]!;
        const w = termWeights.get(terms[i]!) ?? termWeights.get(bg) ?? 1;
        totalWeight += w;
        if (lowerText.includes(bg)) {
          matchedWeight += w;
        }
      }
      return totalWeight > 0 ? matchedWeight / totalWeight : 0.0;
    }
    let matched = 0;
    for (const bg of lowerTerms) {
      if (lowerText.includes(bg)) {
        matched += 1;
      }
    }
    return matched / lowerTerms.length;
  };

  const countActiveUnits = (
    termWeights?: ReadonlyMap<string, number>,
  ): number => {
    if (!termWeights || termWeights.size === 0) return lowerTerms.length;
    let active = 0;
    for (let i = 0; i < lowerTerms.length; i += 1) {
      const w =
        termWeights.get(terms[i]!) ?? termWeights.get(lowerTerms[i]!) ?? 1;
      if (w > 0) active += 1;
    }
    return active > 0 ? active : lowerTerms.length;
  };

  const evaluateText = (
    text: string,
    preLower?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): ConceptTextEvaluation => {
    const lowerText = preLower ?? text.toLowerCase();
    if (lowerText.includes(lowerRaw)) {
      const totalUnits = countActiveUnits(termWeights);
      return {
        ratio: 1.0,
        covered: true,
        matchedUnits: totalUnits,
        totalUnits,
      };
    }
    if (lowerTerms.length === 1) {
      const hit = lowerText.includes(lowerTerms[0]!);
      return {
        ratio: hit ? 1.0 : 0.0,
        covered: hit,
        matchedUnits: hit ? 1 : 0,
        totalUnits: 1,
      };
    }
    let matchedCount = 0;
    let matchedActiveCount = 0;
    let activeTermCount = lowerTerms.length;
    let matchedWeight = 0;
    let totalWeight = 0;
    const useWeights = Boolean(termWeights && termWeights.size > 0);
    const fast = evaluateBigramMatchesFast(lowerText, termWeights);
    if (fast) {
      matchedCount = fast.matchedCount;
      matchedActiveCount = fast.matchedActiveCount;
      activeTermCount = fast.activeTermCount;
      matchedWeight = fast.matchedWeight;
      totalWeight = fast.totalWeight;
    } else {
      activeTermCount = 0;
      for (let i = 0; i < lowerTerms.length; i += 1) {
        const bg = lowerTerms[i]!;
        const w = useWeights
          ? (termWeights!.get(terms[i]!) ?? termWeights!.get(bg) ?? 1)
          : 1;
        if (w > 0) activeTermCount += 1;
        totalWeight += w;
        if (lowerText.includes(bg)) {
          matchedCount += 1;
          if (w > 0) matchedActiveCount += 1;
          matchedWeight += w;
        }
      }
    }
    const structuralDenom =
      useWeights && activeTermCount > 0 ? activeTermCount : lowerTerms.length;
    const structuralMatched =
      useWeights && activeTermCount > 0 ? matchedActiveCount : matchedCount;
    const structuralRatio = matchedCount / lowerTerms.length;
    const ratio =
      useWeights && totalWeight > 0
        ? matchedWeight / totalWeight
        : structuralRatio;
    // Full-concept `covered` status stays strictly unweighted over all `lowerTerms.length`
    // (or bounded ordered CJK compound alignment) so zero-weighted interior seam bigrams
    // NEVER promote reverse-order partial hits (`规范指导双站` vs `双站规范`) to Tier 3,
    // while `ratio` still excludes `w === 0` internal df=0 seams from scoring dilution.
    if (structuralRatio >= CJK_COVERAGE_THRESHOLD) {
      return {
        ratio,
        covered: true,
        matchedUnits: structuralMatched,
        totalUnits: structuralDenom,
      };
    }
    if (canTryCompoundCoverage && matchedCount > 0) {
      const compoundHit = matchesOrderedCjkCompound(
        lowerText,
        lowerChars,
        compoundBigrams,
        compoundPrefixUtf16,
        firstBigram,
        lastBigram,
        firstCharUtf16Len,
      );
      return {
        ratio,
        covered: compoundHit,
        matchedUnits: compoundHit ? structuralDenom : structuralMatched,
        totalUnits: structuralDenom,
      };
    }
    return {
      ratio,
      covered: false,
      matchedUnits: structuralMatched,
      totalUnits: structuralDenom,
    };
  };

  return {
    raw: trimmed,
    ftsPhrase,
    terms,
    cjkRuns,
    ftsGroupExpr,
    isCjk: true,
    isIdentifier: false,
    scoreText,
    evaluateText,
    matchText: (
      text: string,
      preLower?: string,
      termWeights?: ReadonlyMap<string, number>,
    ) => evaluateText(text, preLower, termWeights).covered,
  };
}

function makeNonCjkConcept(raw: string): SearchConcept | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Per-concept 3-category identifier classification (v0.5.1 Option X + v0.9.7 Cycle-2):
  // 1. Slash/path (`hasSlash`: `foo/bar`, `/baz/qux`, `api/v2/auth`, `repo:org/name`):
  //    interior `/` matches `[/\uFF0F]`, interior `:` matches `[:\uFF1A]`,
  //    boundaries block `[A-Za-z0-9:/\uFF0F-]` (`-` LAST so it is literal, never a range).
  // 2. Colon-only (`hasColon && !hasSlash`: `redis:6380`, `service:order-db`):
  //    interior `:` matches `[:\uFF1A]`,
  //    boundaries block `[A-Za-z0-9:/-]` (NO `\uFF0F`, NO `\uFF1A` — prose labels split cleanly).
  // 3. Pure hyphen (`!hasColon && !hasSlash && hasHyphen`: `order-db`, `agent-worker`):
  //    boundaries block `[A-Za-z0-9-]`.
  // Plain words & pure snake_case / dotted compounds split on `[^A-Za-z0-9]+`, matching FTS5 unicode61 100%.
  const hasSlash = trimmed.includes("/");
  const hasColon = trimmed.includes(":");
  const hasHyphen = trimmed.includes("-");
  const isIdentifier = hasSlash || hasColon || hasHyphen;
  const ftsTokens = trimmed
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (ftsTokens.length === 0) return null;
  const ftsPhrase = ftsTokens.join(" ");

  const longestFtsToken = (): string => {
    let longest = ftsTokens[0]!;
    for (let i = 1; i < ftsTokens.length; i += 1) {
      if (ftsTokens[i]!.length > longest.length) {
        longest = ftsTokens[i]!;
      }
    }
    return longest;
  };

  let boundaryRe: RegExp;
  let looseIdentRe: RegExp | undefined;
  let prefilterTerms: string[] | undefined;
  if (isIdentifier) {
    // Always seed prefilterTerms with the longest ASCII alphanumeric subtoken so
    // any indexOf prefilter covers fullwidth-delimiter variants (`foo／bar`, `redis：6379`).
    prefilterTerms = [longestFtsToken()];
    if (hasSlash) {
      const identPattern = Array.from(trimmed)
        .map((ch) =>
          ch === ":"
            ? "[:\\uFF1A]"
            : ch === "/"
              ? "[/\\uFF0F]"
              : escapeRegExp(ch),
        )
        .join("");
      looseIdentRe = new RegExp(identPattern, "i");
      // Share delimiter classification with query normalization (`parseSearchQuery`):
      // - Left boundary allows URL scheme separator `://` (so `docs.example.com/path` matches inside `https://docs.example.com/path`)
      //   and otherwise blocks `[A-Za-z0-9:/\uFF0F-]` (so both `prefix/api/v1`, `prefix／api/v1`, and leading root `目录：／baz／qux` stay distinct from relative `api/v1` / `baz/qux`, while `/baz/qux` still matches `目录：／baz／qux`).
      // - Right boundary blocks `[A-Za-z0-9:/-]` and only treats trailing fullwidth `／` as a path continuation when followed by `[A-Za-z0-9_]` (so `api/v1／health` stays isolated while `发布说明：api/v1／上线记录` matches & highlights).
      boundaryRe = new RegExp(
        `(?:(?<=://)|(?<![${SLASH_IDENTIFIER_LEFT_BOUNDARY_CLASS}]))${identPattern}(?![${IDENTIFIER_STRICT_BOUNDARY_CLASS}])(?!\\uFF0F[A-Za-z0-9_])`,
        "i",
      );
    } else if (hasColon) {
      const identPattern = Array.from(trimmed)
        .map((ch) => (ch === ":" ? "[:\\uFF1A]" : escapeRegExp(ch)))
        .join("");
      looseIdentRe = new RegExp(identPattern, "i");
      boundaryRe = new RegExp(
        `(?<![${IDENTIFIER_STRICT_BOUNDARY_CLASS}])${identPattern}(?![${IDENTIFIER_STRICT_BOUNDARY_CLASS}])`,
        "i",
      );
    } else {
      const identPattern = escapeRegExp(trimmed);
      looseIdentRe = new RegExp(identPattern, "i");
      boundaryRe = new RegExp(
        `(?<![${HYPHEN_IDENTIFIER_BOUNDARY_CLASS}])${identPattern}(?![${HYPHEN_IDENTIFIER_BOUNDARY_CLASS}])`,
        "i",
      );
    }
  } else if (ftsTokens.length === 1) {
    boundaryRe = new RegExp(
      `(?<![${ASCII_WORD_CLASS}])${escapeRegExp(ftsTokens[0]!)}(?![${ASCII_WORD_CLASS}])`,
      "i",
    );
    prefilterTerms = [ftsTokens[0]!];
  } else {
    const phrasePattern = ftsTokens
      .map(escapeRegExp)
      .join(`[^${ASCII_WORD_CLASS}]+`);
    boundaryRe = new RegExp(
      `(?<![${ASCII_WORD_CLASS}])${phrasePattern}(?![${ASCII_WORD_CLASS}])`,
      "i",
    );
    // Longest subtoken is guaranteed present in any window matching the full multi-token phrase
    // (even when separators differ, e.g. MODEL_MANAGER_SERVER_ADDRESS vs model-manager-server-address).
    prefilterTerms = [longestFtsToken()];
  }

  const testText = (text: string): boolean => {
    const candidate = /[^\x00-\x7f]/.test(text)
      ? normalizePreservingFullwidthDelimiters(text, true)
      : text;
    return boundaryRe.test(candidate);
  };
  const matchesUnbounded = looseIdentRe
    ? (text: string): boolean => {
        const candidate = /[^\x00-\x7f]/.test(text)
          ? normalizePreservingFullwidthDelimiters(text, true)
          : text;
        return looseIdentRe.test(candidate);
      }
    : undefined;
  const evaluateText = (text: string): ConceptTextEvaluation => {
    const hit = testText(text);
    return {
      ratio: hit ? 1.0 : 0.0,
      covered: hit,
      matchedUnits: hit ? 1 : 0,
      totalUnits: 1,
    };
  };
  const scoreText = (text: string): number => (testText(text) ? 1.0 : 0.0);

  return {
    raw: trimmed,
    ftsPhrase,
    terms: [trimmed],
    ...(prefilterTerms ? { prefilterTerms } : {}),
    matchRegex: boundaryRe,
    ftsGroupExpr: quoteFtsPhrase(ftsPhrase),
    isCjk: false,
    isIdentifier,
    scoreText,
    evaluateText,
    matchText: testText,
    ...(matchesUnbounded ? { matchesUnbounded } : {}),
  };
}

const MAX_ALIAS_EXPANSION_VARIANTS = 12;

function segmentAliasExpansionsFromQuery(
  query: string,
  expansions: readonly SearchAliasExpansionInput[],
): {
  strippedQuery: string;
  matched: Array<{ index: number; expansion: SearchAliasExpansionInput }>;
} {
  interface SpanHit {
    start: number;
    end: number;
    expansion: SearchAliasExpansionInput;
    key: string;
  }
  const allHits: SpanHit[] = [];
  for (const exp of expansions) {
    const aliasText = normalizePreservingFullwidthDelimiters(
      exp.matchedAlias.trim(),
    );
    if (!aliasText) continue;
    const spans = findValidAliasSpansInText(query, aliasText);
    for (const span of spans) {
      if (span.end > span.start) {
        allHits.push({
          start: span.start,
          end: span.end,
          expansion: exp,
          key: aliasText.toLowerCase(),
        });
      }
    }
  }
  if (allHits.length === 0) {
    return { strippedQuery: query, matched: [] };
  }

  // Prefer longest match first on overlapping spans, then earliest offset.
  allHits.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      a.start - b.start ||
      a.key.localeCompare(b.key),
  );
  const chosen: SpanHit[] = [];
  for (const hit of allHits) {
    const overlaps = chosen.some(
      (c) => hit.start < c.end && hit.end > c.start,
    );
    if (!overlaps) {
      chosen.push(hit);
    }
  }
  chosen.sort((a, b) => a.start - b.start);

  // Replace matched spans with spaces so residual CJK/Latin runs stay cleanly separated.
  const parts: string[] = [];
  let cursor = 0;
  const matched: Array<{ index: number; expansion: SearchAliasExpansionInput }> =
    [];
  const seenKey = new Set<string>();
  for (const hit of chosen) {
    parts.push(query.slice(cursor, hit.start));
    parts.push(" ");
    cursor = hit.end;
    const dedupKey = hit.expansion.objectId ?? hit.key;
    if (!seenKey.has(dedupKey)) {
      seenKey.add(dedupKey);
      matched.push({ index: hit.start, expansion: hit.expansion });
    }
  }
  parts.push(query.slice(cursor));

  return {
    strippedQuery: parts.join(""),
    matched,
  };
}

function makeAliasConcept(exp: SearchAliasExpansionInput): SearchConcept | null {
  const raw = exp.matchedAlias.trim();
  if (!raw) return null;

  const variants: string[] = [];
  const seenVar = new Set<string>();
  for (const candidate of [raw, ...exp.alternatives]) {
    const cleaned = candidate.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenVar.has(key)) continue;
    seenVar.add(key);
    variants.push(cleaned);
    if (variants.length >= MAX_ALIAS_EXPANSION_VARIANTS) break;
  }
  if (variants.length === 0) return null;

  const variantEvaluators: Array<{
    subConcepts: SearchConcept[];
  }> = [];
  const ftsClauses: string[] = [];
  const seenFts = new Set<string>();
  const allTerms: string[] = [];
  const seenTerms = new Set<string>();
  const allPrefilterTerms: string[] = [];
  const seenPrefilter = new Set<string>();

  const pushTerm = (t: string): void => {
    const trimmed = t.trim();
    if (!trimmed) return;
    const k = trimmed.toLowerCase();
    if (seenTerms.has(k)) return;
    seenTerms.add(k);
    allTerms.push(trimmed);
  };
  const pushPrefilter = (t: string): void => {
    const trimmed = t.trim();
    if (!trimmed) return;
    const k = trimmed.toLowerCase();
    if (seenPrefilter.has(k)) return;
    seenPrefilter.add(k);
    allPrefilterTerms.push(trimmed);
  };

  for (const v of variants) {
    const parsed = parseSearchQuery(v);
    if (parsed.concepts.length === 0 || !parsed.ftsAndExpression) continue;
    variantEvaluators.push({ subConcepts: parsed.concepts });
    const clause =
      parsed.concepts.length > 1
        ? `(${parsed.ftsAndExpression})`
        : parsed.ftsAndExpression;
    if (!seenFts.has(clause)) {
      seenFts.add(clause);
      ftsClauses.push(clause);
    }
    pushTerm(v);
    for (const sc of parsed.concepts) {
      pushTerm(sc.raw);
      for (const st of sc.terms) pushTerm(st);
      for (const pt of sc.prefilterTerms ?? sc.terms) pushPrefilter(pt);
    }
  }

  if (variantEvaluators.length === 0 || ftsClauses.length === 0) {
    return null;
  }

  const ftsGroupExpr =
    ftsClauses.length === 1 ? ftsClauses[0]! : `(${ftsClauses.join(" OR ")})`;

  const evaluateText = (
    text: string,
    preLower?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): ConceptTextEvaluation => {
    const lowerText = preLower ?? text.toLowerCase();
    let bestRatio = 0;
    for (const ve of variantEvaluators) {
      if (ve.subConcepts.length === 1) {
        const ev = ve.subConcepts[0]!.evaluateText(text, lowerText, termWeights);
        if (ev.covered) {
          return { ratio: 1.0, covered: true, matchedUnits: 1, totalUnits: 1 };
        }
        if (ev.ratio > bestRatio) {
          bestRatio = ev.ratio;
        }
      } else {
        let allCovered = true;
        for (const sc of ve.subConcepts) {
          if (!sc.evaluateText(text, lowerText, termWeights).covered) {
            allCovered = false;
            break;
          }
        }
        if (allCovered) {
          return { ratio: 1.0, covered: true, matchedUnits: 1, totalUnits: 1 };
        }
      }
    }
    return { ratio: bestRatio, covered: false, matchedUnits: 0, totalUnits: 1 };
  };

  const scoreText = (
    text: string,
    preLower?: string,
    termWeights?: ReadonlyMap<string, number>,
  ): number => evaluateText(text, preLower, termWeights).ratio;

  const primarySubConcepts = variantEvaluators[0]?.subConcepts ?? [];
  const primaryIdentifierConcept =
    primarySubConcepts.length === 1 && primarySubConcepts[0]!.isIdentifier
      ? primarySubConcepts[0]!
      : null;

  return {
    raw,
    ftsPhrase: raw,
    terms: allTerms,
    ...(allPrefilterTerms.length > 0
      ? { prefilterTerms: allPrefilterTerms }
      : {}),
    ftsGroupExpr,
    isCjk: false,
    isIdentifier: primaryIdentifierConcept !== null,
    ...(exp.objectId ? { aliasObjectId: exp.objectId } : {}),
    ...(exp.objectRef ? { aliasObjectRef: exp.objectRef } : {}),
    aliasVariants: variants,
    scoreText,
    evaluateText,
    matchText: (
      text: string,
      preLower?: string,
      termWeights?: ReadonlyMap<string, number>,
    ) => evaluateText(text, preLower, termWeights).covered,
    ...(primaryIdentifierConcept?.matchesUnbounded
      ? { matchesUnbounded: primaryIdentifierConcept.matchesUnbounded }
      : {}),
  };
}

/**
 * Parses a mixed CJK + English + identifier query into concrete search concepts and staged FTS5 expressions.
 * Kept pure (zero Node/SQLite imports) so it works identically in Node 22 and future Cloudflare Workers / DO runtimes.
 */
export function parseSearchQuery(
  rawQuery: string,
  options?: {
    extractDates?: boolean;
    aliasExpansions?: readonly SearchAliasExpansionInput[];
  },
): ParsedSearchQuery {
  // Resolve fullwidth slash/colon provenance on the query side BEFORE segmentation:
  // 1. Interior `\uFF0F` (`foo／bar`, `org／name`) and leading root `\uFF0F` of a multi-segment path
  //    (`目录：／baz／qux`, `路径／foo/bar`) fold to `/`; prose `\uFF0F` (`地址／redis:6380`) becomes space.
  // 2. Interior `\uFF1A` folds to `:` only when bridging an ASCII segment to a trailing segment that
  //    contains no subsequent colon (`repo：org／name` -> `repo:org/name`, `地址 redis：6379` -> `redis:6379`,
  //    while `DBA：redis：6381` -> `DBA redis:6381` and `DBA：redis:6381` -> `DBA redis:6381`).
  const normalizedRaw = normalizePreservingFullwidthDelimiters(rawQuery)
    .replace(
      /(?<=[A-Za-z0-9_])\uFF0F(?=[A-Za-z0-9_])|(?<![A-Za-z0-9_:/-])\uFF0F(?=[A-Za-z0-9_]+(?:[-.][A-Za-z0-9_]+)*[/\uFF0F][A-Za-z0-9_])/g,
      "/",
    )
    .replace(/\uFF0F/g, " ")
    .replace(
      /(?<=[A-Za-z0-9_])\uFF1A(?=[A-Za-z0-9_](?![A-Za-z0-9_./-]*[:\uFF1A]))/g,
      ":",
    )
    .replace(/\uFF1A/g, " ");
  const wantDates = options?.extractDates === true;
  let queryForSegments = normalizedRaw;
  let dateConcepts: DateConcept[] = [];
  if (wantDates) {
    const extracted = extractDateConceptsFromQuery(normalizedRaw);
    queryForSegments = extracted.strippedQuery;
    dateConcepts = extracted.dateConcepts;
  }

  // Segment out uniquely matched visible object aliases BEFORE CJK whole-phrase concept building
  // so `"老胡昨天说了啥"` splits cleanly into `"老胡"` (alias concept) + `"昨天说了啥"` (residual).
  const aliasPositioned: Array<{ index: number; concept: SearchConcept }> = [];
  if (options?.aliasExpansions && options.aliasExpansions.length > 0) {
    const seg = segmentAliasExpansionsFromQuery(
      queryForSegments,
      options.aliasExpansions,
    );
    queryForSegments = seg.strippedQuery;
    for (const m of seg.matched) {
      const aliasConcept = makeAliasConcept(m.expansion);
      if (aliasConcept) {
        aliasPositioned.push({ index: m.index, concept: aliasConcept });
      }
    }
  }

  const rawSegmentsWithPos: Array<{ index: number; seg: string }> = [];
  const segRe = new RegExp(SEGMENT_RE.source, SEGMENT_RE.flags);
  let segMatch: RegExpExecArray | null;
  while ((segMatch = segRe.exec(queryForSegments)) !== null) {
    rawSegmentsWithPos.push({ index: segMatch.index, seg: segMatch[0]! });
  }

  if (rawSegmentsWithPos.length === 0 && aliasPositioned.length === 0) {
    return {
      concepts: [],
      ftsAndExpression: null,
      ftsOrExpression: null,
      ftsExpression: null,
      hasIdentifiers: false,
      ...(wantDates ? { dateConcepts } : {}),
    };
  }

  const concreteRaw: Array<{ index: number; seg: string }> = [];
  const fallbackRaw: Array<{ index: number; seg: string }> = [];

  for (const item of rawSegmentsWithPos) {
    fallbackRaw.push(item);
    if (CJK_CHAR_RE.test(item.seg)) {
      if (extractCjkNonFillerTerms(item.seg).length > 0) {
        concreteRaw.push(item);
      }
    } else {
      if (!EN_STOPWORDS.has(item.seg.toLowerCase())) {
        concreteRaw.push(item);
      }
    }
  }

  const chosen =
    concreteRaw.length > 0
      ? concreteRaw
      : dateConcepts.length > 0 || aliasPositioned.length > 0
        ? []
        : fallbackRaw;
  const seen = new Set<string>(
    aliasPositioned.map((a) => a.concept.raw.toLowerCase()),
  );
  const positionedConcepts: Array<{ index: number; concept: SearchConcept }> = [
    ...aliasPositioned,
  ];
  for (const { index, seg: raw } of chosen) {
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const concept = CJK_CHAR_RE.test(raw)
      ? makeCjkConcept(raw)
      : makeNonCjkConcept(raw);
    if (concept) {
      positionedConcepts.push({ index, concept });
    }
  }
  positionedConcepts.sort((a, b) => a.index - b.index);
  const concepts = positionedConcepts.map((p) => p.concept);

  if (concepts.length === 0) {
    return {
      concepts: [],
      ftsAndExpression: null,
      ftsOrExpression: null,
      ftsExpression: null,
      hasIdentifiers: false,
      ...(wantDates ? { dateConcepts } : {}),
    };
  }

  const ftsAndExpression =
    concepts.length === 1
      ? concepts[0]!.ftsGroupExpr
      : concepts.map((c) => c.ftsGroupExpr).join(" AND ");

  const orClauses: string[] = [];
  const seenOr = new Set<string>();
  for (const c of concepts) {
    if (c.aliasVariants && c.aliasVariants.length > 0) {
      if (!seenOr.has(c.ftsGroupExpr)) {
        seenOr.add(c.ftsGroupExpr);
        orClauses.push(c.ftsGroupExpr);
      }
    } else if (c.isCjk) {
      for (const t of c.terms) {
        const tokenExpr = formatCjkFtsTerm(t);
        if (!seenOr.has(tokenExpr)) {
          seenOr.add(tokenExpr);
          orClauses.push(tokenExpr);
        }
      }
    } else {
      const phrase = quoteFtsPhrase(c.ftsPhrase);
      if (!seenOr.has(phrase)) {
        seenOr.add(phrase);
        orClauses.push(phrase);
      }
    }
  }
  const ftsOrExpression = orClauses.join(" OR ");

  return {
    concepts,
    ftsAndExpression,
    ftsOrExpression,
    ftsExpression: ftsOrExpression,
    hasIdentifiers: concepts.some((c) => c.isIdentifier),
    ...(wantDates ? { dateConcepts } : {}),
  };
}

export function buildFtsMatchExpression(rawQuery: string): string | null {
  return parseSearchQuery(rawQuery).ftsOrExpression;
}

/**
 * Generates SQL `?` placeholders. Centralized here so future Cloudflare DO adapters
 * (100-bound-parameter limit) can replace IN (...) cleanly from one helper.
 */
export function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * Computes exact highlight character ranges [start, end) in `text` for a search query.
 * Used by v0.4 composable frontend clients so highlight rendering never requires raw HTML from the server.
 */
export function computeHighlightRanges(
  text: string,
  query: string,
): Array<[number, number]> {
  if (!text || !query.trim()) return [];
  const parsed = parseSearchQuery(query);
  const terms: string[] = [];
  for (const c of parsed.concepts) {
    if (c.isCjk) {
      terms.push(c.raw, ...c.terms);
    } else {
      terms.push(c.raw);
    }
  }
  const uniqueTerms = Array.from(new Set(terms.filter((t) => t.length > 0))).sort(
    (a, b) => b.length - a.length,
  );
  if (uniqueTerms.length === 0) return [];

  const lower = text.toLowerCase();
  const rawRanges: Array<[number, number]> = [];
  for (const term of uniqueTerms) {
    const needle = term.toLowerCase();
    let idx = lower.indexOf(needle);
    while (idx !== -1 && rawRanges.length < 64) {
      rawRanges.push([idx, idx + needle.length]);
      idx = lower.indexOf(needle, idx + needle.length);
    }
  }
  if (rawRanges.length === 0) return [];
  rawRanges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const merged: Array<[number, number]> = [];
  for (const [s, e] of rawRanges) {
    const prev = merged[merged.length - 1];
    if (prev && s <= prev[1]) {
      prev[1] = Math.max(prev[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}
