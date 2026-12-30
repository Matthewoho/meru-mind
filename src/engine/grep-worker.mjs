import { parentPort } from "node:worker_threads";
import { RE2JS } from "re2js";

/**
 * Pure-ESM single-worker RE2JS batch executor.
 * Intentionally imports ONLY `node:worker_threads` and `re2js` so it executes identically
 * from `src/engine/grep-worker.mjs` (Vitest/tsx) and `dist/engine/grep-worker.mjs` (Node/Docker).
 */

const MAX_CACHED_PLANS = 64;
const MAX_CHUNKED_LINE_BYTES = 80 * 1024 * 1024;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const COMBINING_NON_STARTER_CANDIDATE_RE = /[\p{M}\uFF9E\uFF9F]/u;
const LINEAR_NFKC_THRESHOLD_CHARS = 256;
const LONG_COMBINING_RUN_LEN = 16;
const MAX_UNICODE_CACHE = 4096;

/** @type {Map<string, RE2JS[]>} */
const planCache = new Map();

/**
 * @type {null | {
 *   batchId: number;
 *   planKey: string;
 *   caseSensitive: boolean;
 *   branchPatterns: string[];
 *   entryIdx: number;
 *   blockIdx: number;
 *   lineIdx: number;
 *   candidateBranchMask: number | undefined;
 *   linesAlreadyNfkc: boolean;
 *   totalChunks: number;
 *   totalBytes: number;
 *   receivedBytes: number;
 *   chunks: string[];
 * }}
 */
let activeChunked = null;

function clearActiveChunked() {
  if (activeChunked) {
    activeChunked.chunks.length = 0;
    activeChunked = null;
  }
}

/** @type {Map<string, boolean>} */
const swapCache = new Map();
/** @type {Map<string, boolean>} */
const starterCache = new Map();
/** @type {Map<string, string>} */
const nfkdCache = new Map();
/** @type {Map<string, string>} */
const composeCache = new Map();

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSwappedByNfd(a, b) {
  if (a === b) return false;
  const key = `${a}\0${b}`;
  const cached = swapCache.get(key);
  if (cached !== undefined) return cached;
  if (swapCache.size >= MAX_UNICODE_CACHE) swapCache.clear();
  const swapped = `${a}${b}`.normalize("NFD") === `${b}${a}`;
  swapCache.set(key, swapped);
  return swapped;
}

/**
 * @param {string} cp
 * @returns {boolean}
 */
function isStarterCp(cp) {
  const code = cp.codePointAt(0);
  if (code !== undefined && code < 0x80) return true;
  const cached = starterCache.get(cp);
  if (cached !== undefined) return cached;
  if (starterCache.size >= MAX_UNICODE_CACHE) starterCache.clear();
  const starter = !isSwappedByNfd("\u0301", cp) && !isSwappedByNfd(cp, "\u0334");
  starterCache.set(cp, starter);
  return starter;
}

/**
 * @param {string} cp
 * @returns {string}
 */
function nfkdCp(cp) {
  const cached = nfkdCache.get(cp);
  if (cached !== undefined) return cached;
  if (nfkdCache.size >= MAX_UNICODE_CACHE) nfkdCache.clear();
  const decomp = cp.normalize("NFKD");
  nfkdCache.set(cp, decomp);
  return decomp;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {string}
 */
function tryComposePair(a, b) {
  const key = `${a}\0${b}`;
  const cached = composeCache.get(key);
  if (cached !== undefined) return cached;
  if (composeCache.size >= MAX_UNICODE_CACHE) composeCache.clear();
  const pair = `${a}${b}`.normalize("NFC");
  const firstCp = pair.codePointAt(0) ?? 0;
  const firstLen = firstCp > 0xffff ? 2 : 1;
  const composed = pair.length === firstLen ? pair : "";
  composeCache.set(key, composed);
  return composed;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function hasLongCombiningRun(text) {
  if (text.length < LINEAR_NFKC_THRESHOLD_CHARS) return false;
  let streak = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x0300 || (c >= 0x4e00 && c <= 0x9fff)) {
      streak = 0;
      continue;
    }
    let ch;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      ch = text.slice(i, i + 2);
      i += 1;
    } else {
      ch = text[i];
    }
    if (ch !== undefined && COMBINING_NON_STARTER_CANDIDATE_RE.test(ch)) {
      streak += 1;
      if (streak >= LONG_COMBINING_RUN_LEN) return true;
    } else {
      streak = 0;
    }
  }
  return false;
}

/**
 * @param {string[]} units
 * @param {number} runStart
 * @param {number} runEnd
 */
function bucketSortRun(units, runStart, runEnd) {
  if (runEnd - runStart <= 1) return;
  /** @type {string[]} */
  const uniq = [];
  const seen = new Set();
  for (let k = runStart; k < runEnd; k += 1) {
    const c = units[k];
    if (c !== undefined && !seen.has(c)) {
      seen.add(c);
      uniq.push(c);
    }
  }
  if (uniq.length <= 1) return;
  uniq.sort((a, b) => (isSwappedByNfd(a, b) ? 1 : isSwappedByNfd(b, a) ? -1 : 0));
  /** @type {Map<string, number>} */
  const rankMap = new Map();
  let maxRank = 0;
  rankMap.set(uniq[0], 0);
  for (let u = 1; u < uniq.length; u += 1) {
    if (isSwappedByNfd(uniq[u], uniq[u - 1])) maxRank += 1;
    rankMap.set(uniq[u], maxRank);
  }
  if (maxRank === 0) return;
  /** @type {string[][]} */
  const buckets = Array.from({ length: maxRank + 1 }, () => []);
  for (let k = runStart; k < runEnd; k += 1) {
    const c = units[k];
    const r = rankMap.get(c) ?? 0;
    buckets[r].push(c);
  }
  let dst = runStart;
  for (let b = 0; b <= maxRank; b += 1) {
    const arr = buckets[b];
    for (let x = 0; x < arr.length; x += 1) {
      units[dst] = arr[x];
      dst += 1;
    }
  }
}

/**
 * @param {string} text
 * @returns {string}
 */
function linearNfkc(text) {
  /** @type {string[]} */
  const units = [];
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i) ?? 0;
    const step = code > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);
    if (code < 0x80) {
      units.push(ch);
    } else {
      const decomp = nfkdCp(ch);
      for (let j = 0; j < decomp.length; ) {
        const dCode = decomp.codePointAt(j) ?? 0;
        const dStep = dCode > 0xffff ? 2 : 1;
        units.push(decomp.slice(j, j + dStep));
        j += dStep;
      }
    }
    i += step;
  }

  for (let runStart = 0; runStart < units.length; ) {
    if (isStarterCp(units[runStart])) {
      runStart += 1;
      continue;
    }
    let runEnd = runStart + 1;
    while (runEnd < units.length && !isStarterCp(units[runEnd])) {
      runEnd += 1;
    }
    bucketSortRun(units, runStart, runEnd);
    runStart = runEnd;
  }

  /** @type {string[]} */
  const composed = [];
  let starterIdx = -1;
  /** @type {string | null} */
  let lastBlockedMark = null;
  for (let i = 0; i < units.length; i += 1) {
    const cp = units[i];
    const starter = isStarterCp(cp);
    const blocked =
      lastBlockedMark !== null &&
      (starter || !isSwappedByNfd(cp, lastBlockedMark));
    if (starterIdx >= 0 && !blocked) {
      const merged = tryComposePair(composed[starterIdx], cp);
      if (merged) {
        composed[starterIdx] = merged;
        continue;
      }
    }
    if (starter) {
      starterIdx = composed.length;
      lastBlockedMark = null;
      composed.push(cp);
    } else {
      lastBlockedMark = cp;
      composed.push(cp);
    }
  }
  return composed.join("");
}

/**
 * @param {string} line
 * @returns {string}
 */
function fastNfkc(line) {
  if (!NON_ASCII_RE.test(line)) return line;
  if (hasLongCombiningRun(line)) return linearNfkc(line);
  return line.normalize("NFKC");
}

/**
 * @param {string} planKey
 * @param {boolean} caseSensitive
 * @param {string[]} branchPatterns
 * @returns {RE2JS[]}
 */
function getCompiledBranches(planKey, caseSensitive, branchPatterns) {
  const cached = planCache.get(planKey);
  if (cached) {
    planCache.delete(planKey);
    planCache.set(planKey, cached);
    return cached;
  }
  const flags = caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE;
  const compiled = branchPatterns.map((p) => RE2JS.compile(p, flags));
  if (planCache.size >= MAX_CACHED_PLANS) {
    const oldestKey = planCache.keys().next().value;
    if (oldestKey !== undefined) planCache.delete(oldestKey);
  }
  planCache.set(planKey, compiled);
  return compiled;
}

/**
 * Evaluates all branches in `evalMask` against a single raw line, optionally extracting the
 * earliest/longest NFKC match span across matching branches. Shared by both normal batches
 * and chunked single-line execution so regex semantics are 100% identical.
 *
 * @param {RE2JS[]} branches
 * @param {number} evalMask
 * @param {string} rawLine
 * @param {boolean} linesAlreadyNfkc
 * @param {(lineBranchMask: number) => boolean} shouldComputeSpan
 * @returns {null | { branchMask: number; span: null | { start: number; end: number } }}
 */
function matchSingleLine(
  branches,
  evalMask,
  rawLine,
  linesAlreadyNfkc,
  shouldComputeSpan,
) {
  if (!rawLine || rawLine.length === 0) return null;
  const line = linesAlreadyNfkc ? rawLine : fastNfkc(rawLine);
  const branchCount = branches.length;

  let lineBranchMask = 0;
  for (let bIdx = 0; bIdx < branchCount; bIdx += 1) {
    if (((evalMask >>> bIdx) & 1) === 0) continue;
    if (branches[bIdx].test(line)) {
      lineBranchMask |= 1 << bIdx;
    }
  }
  if (lineBranchMask === 0) return null;

  if (!shouldComputeSpan(lineBranchMask)) {
    return { branchMask: lineBranchMask, span: null };
  }

  let bestStart = Number.POSITIVE_INFINITY;
  let bestEnd = 0;
  for (let bIdx = 0; bIdx < branchCount; bIdx += 1) {
    if (((lineBranchMask >>> bIdx) & 1) === 0) continue;
    const matcher = branches[bIdx].matcher(line);
    if (matcher.find()) {
      const s = matcher.start();
      const e = matcher.end();
      if (s < bestStart || (s === bestStart && e > bestEnd)) {
        bestStart = s;
        bestEnd = e;
      }
    }
  }
  if (!Number.isFinite(bestStart)) {
    bestStart = 0;
    bestEnd = Math.min(line.length, 1);
  }
  return {
    branchMask: lineBranchMask,
    span: { start: bestStart, end: bestEnd },
  };
}

if (parentPort) {
  parentPort.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "shutdown") {
      clearActiveChunked();
      parentPort?.close();
      return;
    }

    if (msg.type === "line_abort") {
      if (activeChunked && activeChunked.batchId === msg.batchId) {
        clearActiveChunked();
      }
      parentPort?.postMessage({ type: "line_aborted", batchId: msg.batchId });
      return;
    }

    if (msg.type === "line_start") {
      const {
        batchId,
        planKey,
        caseSensitive,
        branchPatterns,
        entryIdx,
        blockIdx,
        lineIdx,
        candidateBranchMask,
        linesAlreadyNfkc,
        totalChunks,
        totalBytes,
      } = msg;
      clearActiveChunked();
      if (
        !Number.isInteger(totalChunks) ||
        totalChunks <= 0 ||
        !Number.isInteger(totalBytes) ||
        totalBytes < 0 ||
        totalBytes > MAX_CHUNKED_LINE_BYTES
      ) {
        parentPort?.postMessage({
          type: "error",
          batchId,
          message: `Invalid chunked line transfer metadata (chunks=${String(totalChunks)}, bytes=${String(totalBytes)})`,
        });
        return;
      }
      activeChunked = {
        batchId,
        planKey,
        caseSensitive: Boolean(caseSensitive),
        branchPatterns,
        entryIdx,
        blockIdx,
        lineIdx: Number.isInteger(lineIdx) && lineIdx > 0 ? lineIdx : 0,
        candidateBranchMask,
        linesAlreadyNfkc: Boolean(linesAlreadyNfkc),
        totalChunks,
        totalBytes,
        receivedBytes: 0,
        chunks: [],
      };
      parentPort?.postMessage({
        type: "line_ack",
        batchId,
        nextChunkIndex: 0,
      });
      return;
    }

    if (msg.type === "line_chunk") {
      const { batchId, chunkIndex, chunk } = msg;
      if (!activeChunked || activeChunked.batchId !== batchId) {
        return;
      }
      if (
        chunkIndex !== activeChunked.chunks.length ||
        typeof chunk !== "string"
      ) {
        clearActiveChunked();
        parentPort?.postMessage({
          type: "error",
          batchId,
          message: `Out-of-order or invalid line chunk (expected ${String(chunkIndex)})`,
        });
        return;
      }
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (activeChunked.receivedBytes + chunkBytes > MAX_CHUNKED_LINE_BYTES) {
        clearActiveChunked();
        parentPort?.postMessage({
          type: "error",
          batchId,
          message: `Chunked line exceeded maximum ${MAX_CHUNKED_LINE_BYTES} byte limit`,
        });
        return;
      }
      activeChunked.chunks.push(chunk);
      activeChunked.receivedBytes += chunkBytes;

      if (activeChunked.chunks.length < activeChunked.totalChunks) {
        parentPort?.postMessage({
          type: "line_ack",
          batchId,
          nextChunkIndex: activeChunked.chunks.length,
        });
        return;
      }

      const job = activeChunked;
      activeChunked = null;
      let fullLine = "";
      try {
        fullLine = job.chunks.join("");
      } finally {
        job.chunks.length = 0;
      }

      try {
        const branches = getCompiledBranches(
          job.planKey,
          job.caseSensitive,
          job.branchPatterns,
        );
        const branchCount = branches.length;
        const fullMask =
          branchCount >= 31 ? 0x7fffffff : (1 << branchCount) - 1;
        const evalMask =
          job.candidateBranchMask !== undefined
            ? job.candidateBranchMask & fullMask
            : fullMask;
        const results = [];
        if (evalMask !== 0 && fullLine.length > 0) {
          const matched = matchSingleLine(
            branches,
            evalMask,
            fullLine,
            job.linesAlreadyNfkc,
            () => true,
          );
          if (matched && matched.span) {
            results.push({
              entryIdx: job.entryIdx,
              blockIdx: job.blockIdx,
              matchedBranchMask: matched.branchMask,
              totalMatchLines: 1,
              hits: [
                {
                  lineIdx: job.lineIdx,
                  branchMask: matched.branchMask,
                  start: matched.span.start,
                  end: matched.span.end,
                },
              ],
            });
          }
        }
        fullLine = "";
        parentPort?.postMessage({ type: "result", batchId: job.batchId, results });
      } catch (err) {
        fullLine = "";
        const message = err instanceof Error ? err.message : String(err);
        parentPort?.postMessage({ type: "error", batchId: job.batchId, message });
      }
      return;
    }

    if (msg.type !== "batch") return;

    clearActiveChunked();

    const {
      batchId,
      planKey,
      caseSensitive,
      branchPatterns,
      items,
      allHits,
      linesAlreadyNfkc,
    } = msg;

    try {
      const branches = getCompiledBranches(
        planKey,
        Boolean(caseSensitive),
        branchPatterns,
      );
      const branchCount = branches.length;
      const fullMask = branchCount >= 31 ? 0x7fffffff : (1 << branchCount) - 1;
      const results = [];

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const lines = item.lines;
        if (!lines || lines.length === 0) continue;
        const evalMask =
          item.candidateBranchMask !== undefined
            ? item.candidateBranchMask & fullMask
            : fullMask;
        if (evalMask === 0) continue;

        const lineOffset =
          Number.isInteger(item.lineOffset) && item.lineOffset > 0
            ? item.lineOffset
            : 0;
        let matchedBranchMask = 0;
        let totalMatchLines = 0;
        let seenSpanBranchMask = 0;
        const hits = [];

        for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
          const rawLine = lines[lineIdx];
          if (!rawLine || rawLine.length === 0) continue;

          const matched = matchSingleLine(
            branches,
            evalMask,
            rawLine,
            Boolean(linesAlreadyNfkc),
            (lineBranchMask) =>
              Boolean(allHits) ||
              hits.length < 2 ||
              (lineBranchMask & ~seenSpanBranchMask) !== 0,
          );
          if (!matched) continue;

          totalMatchLines += 1;
          matchedBranchMask |= matched.branchMask;

          if (matched.span) {
            seenSpanBranchMask |= matched.branchMask;
            hits.push({
              lineIdx: lineOffset + lineIdx,
              branchMask: matched.branchMask,
              start: matched.span.start,
              end: matched.span.end,
            });
          }
        }

        if (totalMatchLines > 0) {
          results.push({
            entryIdx: item.entryIdx,
            blockIdx: item.blockIdx,
            matchedBranchMask,
            totalMatchLines,
            hits,
          });
        }
      }

      parentPort?.postMessage({ type: "result", batchId, results });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      parentPort?.postMessage({ type: "error", batchId, message });
    }
  });
}
